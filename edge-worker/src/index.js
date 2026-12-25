import {
  normalizeAutoDispatchInput,
  rankRoleMatches,
  normalizeIntegrationRegistration,
  resolveProviderDispatch,
  validateCompletionPayload,
  sha256Hex,
  constantTimeEqual,
} from "./orchestrator.js";

const GEMINI_HOST = ["generativelanguage", "googleapis", "com"].join(".");

function buildGeminiUrl(model, action, apiKey) {
  const endpoint = new URL("https://" + GEMINI_HOST);
  endpoint.pathname = "/v1beta/models/" + model + ":" + action;
  endpoint.searchParams.set("key", apiKey);
  return endpoint.toString();
}


async function authenticateIntegration(request, db) {
  const match = (request.headers.get("Authorization") || "").match(/^Bearer\\s+(.+)$/i);
  const token = match ? match[1].trim() : "";
  if (token.length < 32 || token === "undefined" || token === "null") return null;
  const tokenHash = await sha256Hex(token);
  const row = await db.prepare(
    "SELECT integration_id, provider, project_scopes_json, capabilities_json, status FROM integrations WHERE token_sha256 = ? AND status = 'active'"
  ).bind(tokenHash).first();
  if (!row) return null;
  try {
    row.project_scopes = JSON.parse(row.project_scopes_json || "[]");
    row.capabilities = JSON.parse(row.capabilities_json || "[]");
  } catch {
    return null;
  }
  if (!Array.isArray(row.project_scopes) || row.project_scopes.length !== 1 ||
      !Array.isArray(row.capabilities)) return null;
  return row;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    const json = (data, status = 200) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });

    const configuredSecret = typeof env.MASTER_TOKEN === "string" ? env.MASTER_TOKEN.trim() : "";
    const authHeader = request.headers.get("Authorization") || "";
    const match = authHeader.match(/^Bearer\\s+(.+)$/i);
    const token = match ? match[1].trim() : "";
    const isIntegrationRoute = path === "/runs/claim" || path === "/runs/complete";
    const adminAuthenticated =
      configuredSecret.length >= 32 &&
      !!token &&
      token !== "undefined" &&
      token !== "null" &&
      constantTimeEqual(token, configuredSecret);

    if (!adminAuthenticated && !isIntegrationRoute) {
      return new Response("Unauthorized", { status: 401, headers: corsHeaders });
    }

    if (path === "/health") {
      return json({ status: "ok", worker: "seed-edge-brain", db_bound: !!env.DB });
    }

    if (path === "/" && request.method === "GET") {
      return new Response("Seed Edge Brain Active", { status: 200, headers: corsHeaders });
    }

    if (!env.DB) {
      return json({ error: "D1 binding 'DB' is not configured on this Worker" }, 500);
    }

    try {
      if (path === "/bootstrap" && request.method === "POST") {
        await env.DB.batch([
          env.DB.prepare("CREATE TABLE IF NOT EXISTS agent_roles (role_id TEXT PRIMARY KEY, domain TEXT NOT NULL, agent_type TEXT NOT NULL, display_name TEXT NOT NULL, system_prompt TEXT NOT NULL, default_model TEXT DEFAULT 'gemini-2.5-flash', max_concurrency INTEGER DEFAULT 4, updated_at TEXT DEFAULT (datetime('now')))"),
          env.DB.prepare("CREATE TABLE IF NOT EXISTS workspaces (workspace_id TEXT PRIMARY KEY, pair_id TEXT NOT NULL, lane_type TEXT NOT NULL, platform TEXT DEFAULT 'cloudflare', status TEXT DEFAULT 'idle', assigned_role_id TEXT, metadata TEXT DEFAULT '{}', updated_at TEXT DEFAULT (datetime('now')))"),
          env.DB.prepare("CREATE TABLE IF NOT EXISTS agent_runs (run_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, role_id TEXT NOT NULL, parent_run_id TEXT, status TEXT DEFAULT 'queued', input_payload TEXT, output_payload TEXT, lease_expires_at TEXT, created_at TEXT DEFAULT (datetime('now')), completed_at TEXT)"),
          env.DB.prepare("CREATE TABLE IF NOT EXISTS blackboard_events (event_id INTEGER PRIMARY KEY AUTOINCREMENT, workspace_id TEXT NOT NULL, run_id TEXT, role_id TEXT, event_type TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT DEFAULT (datetime('now')))")
        ]);
        return json({ ok: true, bootstrapped: true });
      }

      if (path === "/fleet/status" && request.method === "GET") {
        const [wsCount, roleCount, recentRuns] = await env.DB.batch([
          env.DB.prepare("SELECT COUNT(*) AS count FROM workspaces"),
          env.DB.prepare("SELECT COUNT(*) AS count FROM agent_roles"),
          env.DB.prepare("SELECT run_id, workspace_id, role_id, status, created_at FROM agent_runs ORDER BY created_at DESC LIMIT 20"),
        ]);
        const counts = { workspaces: wsCount.results[0]?.count || 0, agents: roleCount.results[0]?.count || 0, roles: roleCount.results[0]?.count || 0 };
        return json({ ok: true, counts, ...counts, recent_runs: recentRuns.results || [] });
      }

      if (path === "/seed-fleet" && request.method === "POST") {
        const stmts = [];
        for (let i = 1; i <= 18; i++) {
          const pairId = "pair-" + String(i).padStart(2, "0");
          stmts.push(
            env.DB.prepare(
              "INSERT OR REPLACE INTO workspaces (workspace_id, pair_id, lane_type, status, updated_at) VALUES (?, ?, 'primary', 'idle', datetime('now'))"
            ).bind("ws-" + String(i).padStart(2, "0") + "-a", pairId),
            env.DB.prepare(
              "INSERT OR REPLACE INTO workspaces (workspace_id, pair_id, lane_type, status, updated_at) VALUES (?, ?, 'shadow', 'idle', datetime('now'))"
            ).bind("ws-" + String(i).padStart(2, "0") + "-b", pairId)
          );
        }
        await env.DB.batch(stmts);
        return json({ ok: true, seeded: 36, pairs: 18 });
      }

      if (path === "/workspaces/seed" && request.method === "POST") {
        const body = await request.json();
        const items = Array.isArray(body) ? body : body.workspaces || [];
        if (!items.length) return json({ error: "No workspaces provided" }, 400);

        const stmts = items.map((w) =>
          env.DB.prepare(
            "INSERT OR REPLACE INTO workspaces (workspace_id, pair_id, lane_type, status, assigned_role_id, metadata, updated_at) VALUES (?, ?, ?, ?, ?, ?, datetime('now'))"
          ).bind(
            w.workspace_id,
            w.pair_id || "default",
            w.lane || w.lane_type || "primary",
            w.status || "active",
            w.primary_agent_id || w.assigned_role_id || null,
            JSON.stringify({
              title: w.title || w.workspace_id,
              primary_agent_id: w.primary_agent_id || null,
              partner_agent_id: w.partner_agent_id || null,
            })
          )
        );

        for (let i = 0; i < stmts.length; i += 12) {
          await env.DB.batch(stmts.slice(i, i + 12));
        }
        return json({ ok: true, seeded_workspaces: items.length });
      }

      if ((path === "/agents/seed" || path === "/roles/seed") && request.method === "POST") {
        const body = await request.json();
        const roles = Array.isArray(body) ? body : body.agents || body.roles || [];
        if (!roles.length) return json({ error: "No agents/roles array provided" }, 400);

        const stmts = roles.map((r) => {
          const rid = r.agent_id || r.role_id;
          const domain = r.memory_namespace || r.domain || "global";
          const dname = r.role_name || r.display_name || rid;
          const model = r.model || r.default_model || "gemini-2.5-flash";
          const sysPrompt = r.system_prompt || ("You are " + rid + ".");
          return env.DB.prepare(
            "INSERT OR REPLACE INTO agent_roles (role_id, domain, agent_type, display_name, system_prompt, default_model, max_concurrency, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))"
          ).bind(
            rid,
            domain,
            r.agent_type || JSON.stringify(r.allowed_tools || []),
            dname,
            sysPrompt,
            model,
            r.max_concurrency || 4
          );
        });

        for (let i = 0; i < stmts.length; i += 10) {
          await env.DB.batch(stmts.slice(i, i + 10));
        }
        return json({ ok: true, upserted_agents: roles.length });
      }
      if (path === "/swarm/dispatch" && request.method === "POST") {
        const { tasks = [], execute_now = true } = await request.json();
        if (!tasks.length) return json({ error: "Provide a non-empty 'tasks' array" }, 400);

        const createdRuns = [];
        const insertStmts = [];

        for (const t of tasks) {
          const runId = crypto.randomUUID();
          const wsId = t.workspace_id || "ws-01-a";
          const roleId = t.agent_id || t.role_id || "orchestrator";
          createdRuns.push({ run_id: runId, workspace_id: wsId, role_id: roleId, prompt: t.prompt });

          insertStmts.push(
            env.DB.prepare(
              "INSERT INTO agent_runs (run_id, workspace_id, role_id, status, input_payload, lease_expires_at) VALUES (?, ?, ?, ?, ?, datetime('now', '+5 minutes'))"
            ).bind(runId, wsId, roleId, execute_now ? "running" : "queued", JSON.stringify(t.prompt || ""))
          );
        }

        await env.DB.batch(insertStmts);

        if (!execute_now) {
          return json({ ok: true, queued: createdRuns.length, runs: createdRuns });
        }

        const results = await Promise.allSettled(
          createdRuns.map(async (run) => {
            const roleRow = await env.DB.prepare(
              "SELECT system_prompt, default_model FROM agent_roles WHERE role_id = ?"
            )
              .bind(run.role_id)
              .first();

            const sysPrompt = roleRow?.system_prompt || ("You are specialist role: " + run.role_id + ".");
            const model = roleRow?.default_model || "gemini-2.5-flash";
            const geminiEndpoint = buildGeminiUrl(model, "generateContent", env.GEMINI_KEY);

            const geminiRes = await fetch(geminiEndpoint, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                systemInstruction: { parts: [{ text: sysPrompt }] },
                contents: [{ role: "user", parts: [{ text: String(run.prompt) }] }],
              }),
            });

            const geminiData = await geminiRes.json();
            if (!geminiRes.ok) {
              throw new Error(geminiData.error?.message || ("Gemini HTTP " + geminiRes.status));
            }

            const outputText = geminiData?.candidates?.[0]?.content?.parts?.[0]?.text || "";

            await env.DB.batch([
              env.DB.prepare(
                "UPDATE agent_runs SET status = 'completed', output_payload = ?, completed_at = datetime('now') WHERE run_id = ?"
              ).bind(outputText, run.run_id),
              env.DB.prepare(
                "INSERT INTO blackboard_events (workspace_id, run_id, role_id, event_type, payload) VALUES (?, ?, ?, 'agent_output', ?)"
              ).bind(run.workspace_id, run.run_id, run.role_id, outputText),
            ]);

            return { run_id: run.run_id, role_id: run.role_id, workspace_id: run.workspace_id, output: outputText };
          })
        );

        const formatted = results.map((r, idx) =>
          r.status === "fulfilled"
            ? { status: "completed", ...r.value }
            : { status: "failed", run_id: createdRuns[idx].run_id, role_id: createdRuns[idx].role_id, error: r.reason?.message }
        );

        return json({ ok: true, count: formatted.length, results: formatted });
      }

      if (path === "/memory/index-roles" && request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const offset = Number(body.offset || 0);
        const limit = Math.min(Number(body.limit || 25), 50);

        const rowsRes = await env.DB.prepare(
          "SELECT role_id, domain, display_name, system_prompt, default_model FROM agent_roles ORDER BY role_id LIMIT ? OFFSET ?"
        ).bind(limit, offset).all();

        const rows = rowsRes.results || [];
        if (!rows.length) return json({ ok: true, indexed: 0, done: true });

        const texts = rows.map((r) =>
          `Role: ${r.display_name} (${r.role_id}) | Domain: ${r.domain} | Model: ${r.default_model} | Instructions: ${r.system_prompt}`
        );

        const batchUrl = buildGeminiUrl("gemini-embedding-001", "batchEmbedContents", env.GEMINI_KEY);
        const embedRes = await fetch(batchUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            requests: texts.map((t) => ({
              model: "models/gemini-embedding-001",
              content: { parts: [{ text: t }] },
              outputDimensionality: 768,
            })),
          }),
        });

        const embedData = await embedRes.json();
        if (!embedRes.ok || !embedData?.embeddings) {
          throw new Error(embedData.error?.message || "Batch embedding failed");
        }

        const vectors = rows.map((r, i) => ({
          id: "role:" + r.role_id,
          vector: embedData.embeddings[i].values,
          sparseVector: buildSparseVector(texts[i]),
          metadata: {
            type: "agent_role",
            role_id: r.role_id,
            domain: r.domain,
            display_name: r.display_name,
            default_model: r.default_model,
            text: texts[i].slice(0, 500),
          },
        }));

        const upstashRes = await fetch(env.UPSTASH_VECTOR_REST_URL + "/upsert", {
          method: "POST",
          headers: {
            Authorization: "Bearer " + env.UPSTASH_VECTOR_REST_TOKEN,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(vectors),
        });

        const upstashData = await upstashRes.json();
        return json({
          ok: upstashRes.ok,
          indexed: rows.length,
          next_offset: offset + rows.length,
          done: rows.length < limit,
          upstash: upstashData,
        }, upstashRes.ok ? 200 : 502);
      }

      if (path === "/memory/upsert" && request.method === "POST") {
        const { id, text, metadata = {} } = await request.json();
        if (!id || !text) return json({ error: "Both 'id' and 'text' are required" }, 400);

        const vector = await embedText(text, env.GEMINI_KEY);
        const upstashRes = await fetch(env.UPSTASH_VECTOR_REST_URL + "/upsert", {
          method: "POST",
          headers: {
            Authorization: "Bearer " + env.UPSTASH_VECTOR_REST_TOKEN,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ id: String(id), vector, sparseVector: buildSparseVector(text), metadata: { ...metadata, text } }),
        });

        const upstashData = await upstashRes.json();
        return json({ ok: upstashRes.ok, id, upstash: upstashData }, upstashRes.ok ? 200 : 502);
      }

      if (path === "/memory/search" && request.method === "POST") {
        const { query, topK = 5, filter } = await request.json();
        if (!query) return json({ error: "'query' is required" }, 400);

        const vector = await embedText(query, env.GEMINI_KEY);
        const payload = { vector, topK, includeMetadata: true };
        if (filter) payload.filter = filter;

        const upstashRes = await fetch(env.UPSTASH_VECTOR_REST_URL + "/query", {
          method: "POST",
          headers: {
            Authorization: "Bearer " + env.UPSTASH_VECTOR_REST_TOKEN,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
        });

        const upstashData = await upstashRes.json();
        return json({ ok: upstashRes.ok, matches: upstashData.result || upstashData }, upstashRes.ok ? 200 : 502);
      }

      if (path === "/status" && request.method === "GET") {
        const [wsCount, roleCount, recentRuns] = await env.DB.batch([
          env.DB.prepare("SELECT COUNT(*) AS count FROM workspaces"),
          env.DB.prepare("SELECT COUNT(*) AS count FROM agent_roles"),
          env.DB.prepare("SELECT run_id, workspace_id, role_id, status, created_at FROM agent_runs ORDER BY created_at DESC LIMIT 20"),
        ]);

        return json({
          workspaces: wsCount.results[0]?.count || 0,
          roles: roleCount.results[0]?.count || 0,
          recent_runs: recentRuns.results || [],
        });
      }

      return json({ error: "Route not found: " + path }, 404);
    } catch (err) {
      return json({ error: err.message, stack: err.stack }, 500);
    }
  },

  async scheduled(event, env, ctx) {
    if (env.DB) {
      await env.DB.prepare(
        "UPDATE agent_runs SET status = 'queued', lease_expires_at = NULL WHERE status = 'running' AND lease_expires_at < datetime('now')"
      ).run();
    }
  },
};

function buildSparseVector(text) {
  const counts = new Map();
  const tokens = String(text).toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter(Boolean);
  for (const tok of tokens) {
    let h = 2166136261;
    for (let i = 0; i < tok.length; i++) {
      h ^= tok.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    const idx = (h >>> 0) % 30000;
    counts.set(idx, (counts.get(idx) || 0) + 1);
  }
  const entries = Array.from(counts.entries()).sort((a, b) => a[0] - b[0]);
  return {
    indices: entries.map((e) => e[0]),
    values: entries.map((e) => Number((1 + Math.log(e[1])).toFixed(4))),
  };
}

async function embedText(text, geminiKey) {
  const embedEndpoint = buildGeminiUrl("gemini-embedding-001", "embedContent", geminiKey);
  const res = await fetch(embedEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content: { parts: [{ text }] }, outputDimensionality: 768 }),
  });
  const data = await res.json();
  if (!res.ok || !data?.embedding?.values) {
    throw new Error(data.error?.message || "Failed to generate Gemini 768d embedding");
  }
  return data.embedding.values;
}

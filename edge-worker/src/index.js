export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    const jsonResponse = (data, status = 200) =>
      new Response(JSON.stringify(data), {
        status,
        headers: {
          "Content-Type": "application/json",
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Headers": "Authorization, Content-Type",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS"
        }
      });

    if (method === "OPTIONS") {
      return jsonResponse({ ok: true }, 204);
    }

    // Public health check
    if (method === "GET" && path === "/health") {
      return jsonResponse({ status: "online", worker: "seed-edge-brain" });
    }

    // Bearer Auth Guard
    const authHeader = request.headers.get("Authorization") || "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!env.MASTER_TOKEN || token !== env.MASTER_TOKEN) {
      return jsonResponse({ error: "Unauthorized" }, 401);
    }

    try {
      // POST /bootstrap
      if (method === "POST" && path === "/bootstrap") {
        await env.DB.batch([
          env.DB.prepare(`
            CREATE TABLE IF NOT EXISTS workspaces (
              workspace_id TEXT PRIMARY KEY,
              pair_id TEXT NOT NULL,
              lane TEXT NOT NULL,
              title TEXT NOT NULL,
              primary_agent_id TEXT NOT NULL,
              partner_agent_id TEXT NOT NULL,
              status TEXT DEFAULT 'active',
              updated_at TEXT DEFAULT CURRENT_TIMESTAMP
            )
          `),
          env.DB.prepare(`
            CREATE TABLE IF NOT EXISTS agents (
              agent_id TEXT PRIMARY KEY,
              role_name TEXT NOT NULL,
              system_prompt TEXT NOT NULL,
              model TEXT DEFAULT 'gemini-2.5-flash',
              allowed_tools TEXT DEFAULT '[]',
              memory_namespace TEXT DEFAULT 'global',
              updated_at TEXT DEFAULT CURRENT_TIMESTAMP
            )
          `),
          env.DB.prepare(`
            CREATE TABLE IF NOT EXISTS blackboard (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              session_id TEXT NOT NULL,
              workspace_id TEXT,
              agent_id TEXT NOT NULL,
              role TEXT NOT NULL,
              content TEXT NOT NULL,
              created_at TEXT DEFAULT CURRENT_TIMESTAMP
            )
          `),
          env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_workspaces_pair ON workspaces(pair_id)`),
          env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_agents_ns ON agents(memory_namespace)`),
          env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_blackboard_session ON blackboard(session_id, id)`)
        ]);
        return jsonResponse({ ok: true, message: "D1 schema bootstrapped" });
      }

      // POST /workspaces/seed
      if (method === "POST" && path === "/workspaces/seed") {
        const body = await request.json();
        const items = Array.isArray(body) ? body : (body.workspaces || []);
        if (!items.length) return jsonResponse({ error: "No workspaces provided" }, 400);

        const stmt = env.DB.prepare(`
          INSERT INTO workspaces (workspace_id, pair_id, lane, title, primary_agent_id, partner_agent_id, status, updated_at)
          VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, CURRENT_TIMESTAMP)
          ON CONFLICT(workspace_id) DO UPDATE SET
            pair_id = excluded.pair_id,
            lane = excluded.lane,
            title = excluded.title,
            primary_agent_id = excluded.primary_agent_id,
            partner_agent_id = excluded.partner_agent_id,
            status = excluded.status,
            updated_at = CURRENT_TIMESTAMP
        `);

        // Max 10 per batch to stay well under D1 100 bound params (10 * 7 = 70)
        for (let i = 0; i < items.length; i += 10) {
          const chunk = items.slice(i, i + 10);
          await env.DB.batch(
            chunk.map(w =>
              stmt.bind(
                w.workspace_id,
                w.pair_id,
                w.lane,
                w.title,
                w.primary_agent_id,
                w.partner_agent_id,
                w.status || "active"
              )
            )
          );
        }
        return jsonResponse({ ok: true, upserted: items.length });
      }

      // POST /agents/seed
      if (method === "POST" && path === "/agents/seed") {
        const body = await request.json();
        const items = Array.isArray(body) ? body : (body.agents || []);
        if (!items.length) return jsonResponse({ error: "No agents provided" }, 400);
        if (items.length > 20) {
          return jsonResponse({ error: "Chunk size exceeds 20 rows (D1 bound parameter limit)" }, 400);
        }

        const stmt = env.DB.prepare(`
          INSERT INTO agents (agent_id, role_name, system_prompt, model, allowed_tools, memory_namespace, updated_at)
          VALUES (?1, ?2, ?3, ?4, ?5, ?6, CURRENT_TIMESTAMP)
          ON CONFLICT(agent_id) DO UPDATE SET
            role_name = excluded.role_name,
            system_prompt = excluded.system_prompt,
            model = excluded.model,
            allowed_tools = excluded.allowed_tools,
            memory_namespace = excluded.memory_namespace,
            updated_at = CURRENT_TIMESTAMP
        `);

        // 15 rows * 6 params = 90 bound params (< 100 D1 limit)
        for (let i = 0; i < items.length; i += 15) {
          const chunk = items.slice(i, i + 15);
          await env.DB.batch(
            chunk.map(a =>
              stmt.bind(
                a.agent_id,
                a.role_name,
                a.system_prompt,
                a.model || "gemini-2.5-flash",
                typeof a.allowed_tools === "string" ? a.allowed_tools : JSON.stringify(a.allowed_tools || []),
                a.memory_namespace || "global"
              )
            )
          );
        }
        return jsonResponse({ ok: true, upserted: items.length });
      }

      // GET /fleet/status
      if (method === "GET" && path === "/fleet/status") {
        const [wsCount, agCount, bbCount, wsRows, agRows] = await env.DB.batch([
          env.DB.prepare("SELECT COUNT(*) AS count FROM workspaces"),
          env.DB.prepare("SELECT COUNT(*) AS count FROM agents"),
          env.DB.prepare("SELECT COUNT(*) AS count FROM blackboard"),
          env.DB.prepare("SELECT workspace_id, pair_id, lane, title, primary_agent_id, partner_agent_id, status FROM workspaces ORDER BY workspace_id"),
          env.DB.prepare("SELECT agent_id, role_name, model, memory_namespace FROM agents ORDER BY agent_id")
        ]);

        return jsonResponse({
          status: "online",
          counts: {
            workspaces: wsCount.results[0]?.count || 0,
            agents: agCount.results[0]?.count || 0,
            blackboard_entries: bbCount.results[0]?.count || 0
          },
          workspaces: wsRows.results || [],
          agents: agRows.results || []
        });
      }

      // Helper for single agent execution
      const executeAgent = async ({ agent_id, session_id, prompt, workspace_id = null }) => {
        const MAX_TURNS = 12;
        const turnRes = await env.DB.prepare(
          "SELECT COUNT(*) AS turns FROM blackboard WHERE session_id = ?1 AND role = 'assistant'"
        ).bind(session_id).first();

        if ((turnRes?.turns || 0) >= MAX_TURNS) {
          throw new Error(`MAX_TURNS (${MAX_TURNS}) kill-switch triggered for session ${session_id}`);
        }

        const agent = await env.DB.prepare("SELECT * FROM agents WHERE agent_id = ?1").bind(agent_id).first();
        if (!agent) {
          throw new Error(`Agent not found: ${agent_id}`);
        }

        const historyRes = await env.DB.prepare(
          "SELECT agent_id, role, content FROM blackboard WHERE session_id = ?1 ORDER BY id DESC LIMIT 12"
        ).bind(session_id).all();
        const recentHistory = (historyRes.results || []).reverse();

        if (prompt) {
          await env.DB.prepare(
            "INSERT INTO blackboard (session_id, workspace_id, agent_id, role, content) VALUES (?1, ?2, ?3, 'user', ?4)"
          ).bind(session_id, workspace_id, agent_id, prompt).run();
        }

        const contextBlock = recentHistory
          .map(r => `[${r.role.toUpperCase()} | ${r.agent_id}]: ${r.content}`)
          .join("\n");

        const fullPrompt = [
          `SYSTEM ROLE: ${agent.role_name} (${agent.agent_id}) [Namespace: ${agent.memory_namespace}]`,
          `DIRECTIVES: ${agent.system_prompt}`,
          `ALLOWED TOOLS: ${agent.allowed_tools}`,
          contextBlock ? `BLACKBOARD CONTEXT (LAST 12 TURNS):\n${contextBlock}` : "",
          prompt ? `CURRENT TASK:\n${prompt}` : "CURRENT TASK: Review blackboard context and provide your specialist contribution."
        ].filter(Boolean).join("\n\n");

        const model = agent.model || "gemini-2.5-flash";
        const geminiResp = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${env.GEMINI_KEY}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              contents: [{ role: "user", parts: [{ text: fullPrompt }] }]
            })
          }
        );

        if (!geminiResp.ok) {
          const errText = await geminiResp.text();
          throw new Error(`Gemini API error (${geminiResp.status}): ${errText}`);
        }

        const geminiData = await geminiResp.json();
        const reply = geminiData?.candidates?.[0]?.content?.parts?.[0]?.text || "[No response generated]";

        await env.DB.prepare(
          "INSERT INTO blackboard (session_id, workspace_id, agent_id, role, content) VALUES (?1, ?2, ?3, 'assistant', ?4)"
        ).bind(session_id, workspace_id, agent_id, reply).run();

        // Optional Upstash Vector REST sync
        if (env.UPSTASH_VECTOR_REST_URL && env.UPSTASH_VECTOR_REST_TOKEN) {
          try {
            await fetch(`${env.UPSTASH_VECTOR_REST_URL}/upsert-data`, {
              method: "POST",
              headers: {
                Authorization: `Bearer ${env.UPSTASH_VECTOR_REST_TOKEN}`,
                "Content-Type": "application/json"
              },
              body: JSON.stringify({
                id: `${session_id}:${agent_id}:${Date.now()}`,
                data: reply.slice(0, 2000),
                metadata: {
                  session_id,
                  workspace_id,
                  agent_id,
                  namespace: agent.memory_namespace
                }
              })
            });
          } catch (_) {
            // Non-blocking vector sync
          }
        }

        return { agent_id, role_name: agent.role_name, namespace: agent.memory_namespace, reply };
      };

      // POST /agent/dispatch
      if (method === "POST" && path === "/agent/dispatch") {
        const { agent_id, session_id = `sess_${Date.now()}`, prompt, workspace_id = null } = await request.json();
        if (!agent_id) return jsonResponse({ error: "agent_id is required" }, 400);
        const result = await executeAgent({ agent_id, session_id, prompt, workspace_id });
        return jsonResponse({ ok: true, session_id, ...result });
      }

      // POST /pair/dispatch
      if (method === "POST" && path === "/pair/dispatch") {
        const { pair_id, session_id = `pair_${Date.now()}`, prompt } = await request.json();
        if (!pair_id) return jsonResponse({ error: "pair_id is required" }, 400);

        const ws = await env.DB.prepare(
          "SELECT * FROM workspaces WHERE pair_id = ?1 ORDER BY workspace_id LIMIT 1"
        ).bind(pair_id).first();

        if (!ws) return jsonResponse({ error: `Pair not found: ${pair_id}` }, 404);

        const [primaryRes, partnerRes] = await Promise.all([
          executeAgent({
            agent_id: ws.primary_agent_id,
            session_id,
            prompt,
            workspace_id: `${pair_id}_a`
          }),
          executeAgent({
            agent_id: ws.partner_agent_id,
            session_id,
            prompt,
            workspace_id: `${pair_id}_b`
          })
        ]);

        return jsonResponse({
          ok: true,
          pair_id,
          lane: ws.lane,
          session_id,
          primary: primaryRes,
          partner: partnerRes
        });
      }

      return jsonResponse({ error: "Not Found" }, 404);
    } catch (err) {
      return jsonResponse({ ok: false, error: err.message }, 500);
    }
  }
};
// deploy trigger 2026-12-25T04:16:32Z

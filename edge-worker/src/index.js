import { handleSscCompatibilityRoute } from './ssc-compat.js';
function constantTimeEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string" || left.length !== right.length) return false;
  let mismatch = 0;
  for (let i = 0; i < left.length; i++) mismatch |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return mismatch === 0;
}

function isMasterAuthorized(request, env) {
  const token = env?.MASTER_TOKEN;
  if (typeof token !== "string" || token.length < 32) return false;
  const supplied = request.headers.get("Authorization");
  return constantTimeEqual(supplied, `Bearer ${token}`);
}

function sscCompatibilityErrorStatus(error) {
  if (Number.isInteger(error?.status)) return error.status;
  const message = String(error?.message || "");
  if (/configuration_required|identity_not_configured|private_key_(invalid|import_failed)/.test(message)) return 503;
  return 400;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (!isMasterAuthorized(request, env)) {
      return new Response("Unauthorized", { status: 401 });
    }

    if (url.pathname.startsWith("/ssc/")) {
      if (env?.SSC_COMPAT_ENABLED !== "true") {
        return Response.json({ error: "ssc_compatibility_disabled" }, { status: 503 });
      }
      const compatibilityResponse = await handleSscCompatibilityRoute(request, env);
      if (compatibilityResponse) return compatibilityResponse;
    }

    if (request.method === "POST" && url.pathname === "/dispatch") {
      const body = await request.json();
      const taskId = crypto.randomUUID();

      await env.DB.prepare(
        `INSERT INTO blackboard (id, category_tag, priority, payload) VALUES (?, ?, ?, ?)`
      ).bind(taskId, body.category || "GENERAL", body.priority || 5, JSON.stringify(body.payload)).run();

      ctx.waitUntil(pushToUpstash(env, { taskId, category: body.category }));

      if (["SWE_PATCH", "SELF_MODIFY", "CHAOS_TEST"].includes(body.category)) {
        ctx.waitUntil(arbitrateCIDispatch(env, taskId, body.category));
      }

      return Response.json({ status: "QUEUED", taskId });
    }

    if (request.method === "GET" && url.pathname === "/claim") {
      const role = url.searchParams.get("role") || "GENERAL";
      const node = url.searchParams.get("node") || "UNKNOWN";

      const task = await env.DB.prepare(
        `UPDATE blackboard 
         SET status = 'LOCKED', worker_node = ?, updated_at = unixepoch()
         WHERE id = (
           SELECT id FROM blackboard WHERE status = 'PENDING' AND (? = 'ALL' OR category_tag = ?)
           ORDER BY priority DESC, created_at ASC LIMIT 1
         ) RETURNING *`
      ).bind(node, role, role).first();

      return Response.json({ task: task || null });
    }

    if (request.method === "POST" && url.pathname === "/complete") {
      const { taskId, result, nextCategory } = await request.json();

      await env.DB.prepare(
        `UPDATE blackboard SET status = 'DONE', result = ?, updated_at = unixepoch() WHERE id = ?`
      ).bind(JSON.stringify(result), taskId).run();

      if (nextCategory) {
        const nextId = crypto.randomUUID();
        await env.DB.prepare(
          `INSERT INTO blackboard (id, parent_id, category_tag, payload) VALUES (?, ?, ?, ?)`
        ).bind(nextId, taskId, nextCategory, JSON.stringify(result)).run();
      }

      return Response.json({ status: "RECORDED", taskId });
    }

    if (request.method === "POST" && url.pathname === "/infer") {
      const { prompt, system } = await request.json();
      const activeSystem = system || (await env.QUOTA_KV.get("SYSTEM1_ACTIVE_PROMPT")) || "You are an autonomous worker.";
      return await routeFastInference(env, activeSystem, prompt);
    }

    if (request.method === "GET" && url.pathname === "/export-logs") {
      const limit = Number(url.searchParams.get("limit") || 100);
      const { results } = await env.DB.prepare(
        `SELECT id, category_tag, status, payload, result, worker_node, updated_at 
         FROM blackboard 
         WHERE updated_at > unixepoch() - 86400 
         ORDER BY updated_at DESC LIMIT ?`
      ).bind(limit).all();

      ctx.waitUntil(
        env.DB.prepare(`DELETE FROM blackboard WHERE updated_at < unixepoch() - 604800`).run()
      );

      return Response.json({ logs: results });
    }

    if (request.method === "POST" && url.pathname === "/promote-weights") {
      const manifest = await request.json();
      await env.QUOTA_KV.put("SYSTEM1_ACTIVE_PROMPT", manifest.evolved_system_prompt);
      await env.QUOTA_KV.put("SYSTEM1_RULES", JSON.stringify(manifest.distilled_rules));
      return Response.json({ status: "PROMOTED", score: manifest.eval_score });
    }

        if (request.method === "POST" && url.pathname === "/seed-fleet") {
      const pairs = [[1,28],[2,15],[3,22],[4,24],[5,21],[6,10],[7,14],[8,35],[9,19],[11,12],[13,20],[16,27],[17,31],[18,26],[23,34],[25,29],[30,36],[32,33]];
      for (let p = 0; p < pairs.length; p++) {
        const [a, b] = pairs[p];
        await env.DB.prepare("INSERT OR REPLACE INTO workspace_fleet (cat_id, name, pair_id, status, last_ping) VALUES (?, ?, ?, 'ACTIVE', unixepoch())").bind(a, "CAT_" + a, p + 1).run();
        await env.DB.prepare("INSERT OR REPLACE INTO workspace_fleet (cat_id, name, pair_id, status, last_ping) VALUES (?, ?, ?, 'ACTIVE', unixepoch())").bind(b, "CAT_" + b, p + 1).run();
      }
      return Response.json({ seeded: 36, pairs: 18 });
    }
    if (request.method === "GET" && url.pathname === "/fleet-status") {
      const { results } = await env.DB.prepare("SELECT * FROM workspace_fleet ORDER BY cat_id ASC").all();
      const active = results.filter(r => r.status === "ACTIVE").length;
      return Response.json({ total_categories: results.length, active_categories: active, active_pairs: Math.floor(active / 2), healthy: active === 36, workspaces: results });
    }
    
    if (request.method === "POST" && url.pathname === "/memory/upsert") {
      const { id, text, metadata } = await request.json();
      try {
    const vec = await buildHybridVector(env, text);
    const r = await fetch(env.UPSTASH_VECTOR_REST_URL + "/upsert", {
      method: "POST",
      headers: { "Authorization": "Bearer " + env.UPSTASH_VECTOR_REST_TOKEN, "Content-Type": "application/json" },
      body: JSON.stringify({ id: id || crypto.randomUUID(), vector: vec.dense, sparseVector: vec.sparse, data: text, metadata: metadata || {} })
    });
    const txt = await r.text();
    return new Response(txt, { status: r.status, headers: { "Content-Type": "application/json" } });
  } catch (err) {
    return Response.json({ stage: "upsert", error: String(err), stack: err?.stack }, { status: 500 });
  }
    }

    if (request.method === "POST" && url.pathname === "/memory/search") {
      const { query, topK } = await request.json();
      const vec = await buildHybridVector(env, query);
      const r = await fetch(`${env.UPSTASH_VECTOR_REST_URL}/query`, {
        method: "POST",
        headers: { "Authorization": `Bearer ${env.UPSTASH_VECTOR_REST_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ vector: vec.dense, sparseVector: vec.sparse, topK: topK || 5, includeMetadata: true, includeData: true })
      });
      return Response.json(await r.json(), { status: r.status });
    }

    return new Response("Seed Edge Brain Active", { status: 200 });
  },

  async scheduled(event, env, ctx) {
    if (event.cron === "0 3 * * *") {
      await arbitrateCIDispatch(env, "nightly-sleep", "SLEEP_CONSOLIDATE");
    } else {
      await env.DB.prepare(
        `UPDATE blackboard SET status = 'PENDING', worker_node = NULL 
         WHERE status = 'LOCKED' AND updated_at < unixepoch() - 900`
      ).run();
    }
  }
};

async function routeFastInference(env, system, prompt) {
  const now = Math.floor(Date.now() / 1000);
  const { results } = await env.DB.prepare(
    `SELECT provider FROM quota_ledger 
     WHERE used_today < daily_limit AND rate_limited_until < ? 
     ORDER BY health_score DESC, (daily_limit - used_today) DESC`
  ).bind(now).all();

  const endpoints = {
    GROQ: { url: "https://groq.com", key: env.GROQ_KEY, model: "llama-3.3-70b-versatile" },
    CEREBRAS: { url: "https://cerebras.ai", key: env.CEREBRAS_KEY, model: "llama3.3-70b" },
    GEMINI: { url: "https://googleapis.com", key: (env.GEMINI_KEY || "").trim(), model: "gemini-2.5-flash" }
  };

  for (const row of results) {
    const cfg = endpoints[row.provider];
    if (!cfg || !cfg.key) continue;

    const res = await fetch(cfg.url, {
      method: "POST",
      headers: { "Authorization": `Bearer ${cfg.key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: cfg.model,
        messages: [{ role: "system", content: system }, { role: "user", content: prompt }]
      })
    });

    if (res.ok) {
      await env.DB.prepare(`UPDATE quota_ledger SET used_today = used_today + 1 WHERE provider = ?`).bind(row.provider).run();
      const data = await res.json();
      return Response.json({ provider: row.provider, output: data.choices[0].message.content });
    } else if (res.status === 429) {
      await env.DB.prepare(`UPDATE quota_ledger SET rate_limited_until = ? WHERE provider = ?`).bind(now + 300, row.provider).run();
    }
  }
  return new Response("All free inference quotas exhausted", { status: 503 });
}

async function arbitrateCIDispatch(env, taskId, category) {
  const ghRes = await fetch(`https://github.com{env.GH_REPO}/dispatches`, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${env.GH_TOKEN}`,
      "Accept": "application/vnd.github+json",
      "User-Agent": "Seed-Edge-Brain"
    },
    body: JSON.stringify({ event_type: "blackboard_trigger", client_payload: { taskId, category } })
  });

  if (!ghRes.ok && env.GITLAB_TRIGGER_TOKEN) {
    await fetch(`https://gitlab.com{env.GITLAB_PROJECT_ID}/trigger/pipeline`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: env.GITLAB_TRIGGER_TOKEN, ref: "main", variables: { TASK_ID: taskId, CATEGORY: category } })
    });
  }
}

async function pushToUpstash(env, message) {
  if (!env.UPSTASH_URL || !env.UPSTASH_TOKEN) return;
  await fetch(`${env.UPSTASH_URL}/xadd/blackboard:stream/*`, {
    method: "POST",
    headers: { "Authorization": `Bearer ${env.UPSTASH_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(message)
  });
}

async function buildHybridVector(env, text) {
  const gUrl = "https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-001:embedContent?key=" + (env.GEMINI_KEY || "").trim();
  const gRes = await fetch(gUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ content: { parts: [{ text }] }, outputDimensionality: 768 })
  });
  const gData = await gRes.json();
  const dense = gData.embedding.values;

  const words = text.toLowerCase().replace(/[^a-z0-9_]+/g, " ").trim().split(/\s+/);
  const buckets = new Map();
  for (const w of words) {
    let h = 2166136261;
    for (let i = 0; i < w.length; i++) h = Math.imul(h ^ w.charCodeAt(i), 16777619);
    const idx = Math.abs(h) % 50000;
    buckets.set(idx, (buckets.get(idx) || 0) + 1);
  }
  const indices = [...buckets.keys()].sort((a, b) => a - b);
  const values = indices.map(k => buckets.get(k));
  return { dense, sparse: { indices, values } };
}

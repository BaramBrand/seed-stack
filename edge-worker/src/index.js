import {
  normalizeAutoDispatchInput,
  rankRoleMatches,
  normalizeIntegrationRegistration,
  resolveProviderDispatch,
  validateCompletionPayload,
  validateHeartbeatPayload,
  buildProjectResultFilter,
  sanitizeApprovedSummary,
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
  const match = (request.headers.get("Authorization") || "").match(/^Bearer\s+(.+)$/i);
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
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    const token = match ? match[1].trim() : "";
    const isIntegrationRoute = request.method === "POST" &&
      (path === "/runs/claim" || path === "/runs/heartbeat" || path === "/runs/complete");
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

      if (path === "/integrations/register" && request.method === "POST") {
        const registration = normalizeIntegrationRegistration(await request.json());
        const existing = await env.DB.prepare(
          "SELECT integration_id FROM integrations WHERE integration_id = ? OR token_sha256 = ?"
        ).bind(registration.integration_id, registration.token_sha256).first();
        if (existing) return json({ error: "integration_already_registered" }, 409);
        await env.DB.prepare(
          "INSERT INTO integrations (integration_id, provider, token_sha256, project_scopes_json, capabilities_json, status) VALUES (?, ?, ?, ?, ?, 'pending')"
        ).bind(
          registration.integration_id,
          registration.provider,
          registration.token_sha256,
          JSON.stringify(registration.project_scopes),
          JSON.stringify(registration.capabilities)
        ).run();
        return json({
          ok: true,
          integration_id: registration.integration_id,
          provider: registration.provider,
          project_scope: registration.project_scopes[0],
          status: "pending",
          approval_required: true,
        }, 201);
      }

      if (path === "/integrations/approve" && request.method === "POST") {
        const body = await request.json();
        const integrationId = String(body.integration_id || "");
        const approvedBy = String(body.approved_by || "").trim();
        const approvalId = String(body.approval_id || "").trim();
        if (!integrationId || !approvedBy || !approvalId) {
          return json({ error: "integration_approval_fields_required" }, 400);
        }
        const result = await env.DB.prepare(
          "UPDATE integrations SET status = 'active', approved_by = ?, approval_id = ?, approved_at = unixepoch() WHERE integration_id = ? AND status = 'pending'"
        ).bind(approvedBy, approvalId, integrationId).run();
        if ((result.meta?.changes || 0) !== 1) {
          return json({ error: "pending_integration_not_found" }, 404);
        }
        return json({ ok: true, integration_id: integrationId, status: "active", approved_by: approvedBy });
      }

      if (path === "/workspaces/bind" && request.method === "POST") {
        const body = await request.json();
        const projectId = String(body.project_id || "");
        const workspaceId = String(body.workspace_id || "");
        const laneRole = String(body.lane_role || "");
        const enabled = body.enabled === true;
        if (!["ssc-ai-workers", "pcg", "oracle-initiative", "revenue_foundry"].includes(projectId) ||
            !workspaceId || !["primary", "verifier"].includes(laneRole)) {
          return json({ error: "workspace_binding_fields_invalid" }, 400);
        }
        const workspace = await env.DB.prepare(
          "SELECT workspace_id, pair_id, lane_type, status FROM workspaces WHERE workspace_id = ?"
        ).bind(workspaceId).first();
        if (!workspace || workspace.status !== "active") {
          return json({ error: "workspace_not_active" }, 409);
        }
        const pairConflict = await env.DB.prepare(
          "SELECT b.project_id FROM workspace_project_bindings b JOIN workspaces existing ON existing.workspace_id = b.workspace_id WHERE existing.pair_id = ? AND b.project_id <> ? LIMIT 1"
        ).bind(workspace.pair_id, projectId).first();
        if (pairConflict) {
          return json({
            error: "workspace_pair_already_scoped_to_another_project",
            conflicting_project: pairConflict.project_id,
          }, 409);
        }
        const approvalId = String(body.approval_id || "").trim();
        const approvedBy = String(body.approved_by || "").trim();
        if (enabled && (!approvalId || !approvedBy)) {
          return json({ error: "human_approval_required" }, 428);
        }
        const bindingId = "wb_" + projectId + "_" + workspaceId;
        await env.DB.prepare(
          "INSERT INTO workspace_project_bindings (binding_id, project_id, workspace_id, lane_role, enabled, approval_id, approved_by, approved_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(project_id, workspace_id) DO UPDATE SET lane_role = excluded.lane_role, enabled = excluded.enabled, approval_id = excluded.approval_id, approved_by = excluded.approved_by, approved_at = excluded.approved_at"
        ).bind(
          bindingId, projectId, workspaceId, laneRole, enabled ? 1 : 0,
          enabled ? approvalId : null, enabled ? approvedBy : null,
          enabled ? Math.floor(Date.now() / 1000) : null
        ).run();
        return json({
          ok: true,
          binding_id: bindingId,
          project_id: projectId,
          workspace_id: workspaceId,
          pair_id: workspace.pair_id,
          lane_type: workspace.lane_type,
          lane_role: laneRole,
          enabled,
        }, 201);
      }

      if (path === "/swarm/auto-dispatch" && request.method === "POST") {
        const input = normalizeAutoDispatchInput(await request.json());
        if (input.idempotency_key) {
          const previous = await env.DB.prepare(
            "SELECT run_id, project_id, status, role_matches_json FROM orchestrator_runs WHERE idempotency_key = ?"
          ).bind(input.idempotency_key).first();
          if (previous) {
            return json({
              ok: true,
              reused: true,
              run_id: previous.run_id,
              project_id: previous.project_id,
              status: previous.status,
              suggested_roles: JSON.parse(previous.role_matches_json),
            });
          }
        }
        if (!env.GEMINI_KEY || !env.UPSTASH_VECTOR_REST_URL || !env.UPSTASH_VECTOR_REST_TOKEN) {
          return json({ error: "semantic_router_not_configured" }, 503);
        }
        const vector = await embedText(input.prompt, env.GEMINI_KEY);
        if (!Array.isArray(vector) || vector.length !== 768) {
          return json({ error: "semantic_embedding_dimension_invalid" }, 502);
        }
        const searchResponse = await fetch(env.UPSTASH_VECTOR_REST_URL.replace(/\/$/, "") + "/query", {
          method: "POST",
          headers: {
            Authorization: "Bearer " + env.UPSTASH_VECTOR_REST_TOKEN,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            vector,
            sparseVector: buildSparseVector(input.prompt),
            topK: Math.min(10, input.topK * 2),
            includeMetadata: true,
            filter: "type = 'agent_role'",
          }),
        });
        const searchData = await searchResponse.json();
        if (!searchResponse.ok) return json({ error: "semantic_role_search_failed" }, 502);
        const matches = searchData.result || searchData;
        const rawMatches = Array.isArray(matches) ? matches : (matches.matches || []);
        const roleIds = [...new Set(rawMatches
          .map((item) => String(item?.metadata?.role_id || ""))
          .filter((id) => /^[A-Za-z0-9_.:-]{1,128}$/.test(id)))];
        if (!roleIds.length) {
          return json({
            error: "role_index_not_ready",
            detail: "No indexed specialist-role matches were returned. Index role records before routing.",
          }, 503);
        }
        const placeholders = roleIds.map(() => "?").join(",");
        const roleRowsResult = await env.DB.prepare(
          "SELECT DISTINCT r.role_id, r.domain, r.display_name FROM agent_roles r WHERE r.role_id IN (" + placeholders + ") AND EXISTS (SELECT 1 FROM workspaces w WHERE w.assigned_role_id = r.role_id AND w.status = 'active' AND w.lane_type = r.domain)"
        ).bind(...roleIds).all();
        const suggestedRoles = rankRoleMatches(rawMatches, roleRowsResult.results || [], input.topK);
        if (!suggestedRoles.length) {
          return json({ error: "semantic_matches_not_in_live_role_registry" }, 503);
        }
        const runId = "run_" + crypto.randomUUID().replace(/-/g, "");
        await env.DB.prepare(
          "INSERT INTO orchestrator_runs (run_id, project_id, prompt, role_matches_json, status, idempotency_key) VALUES (?, ?, ?, ?, 'awaiting_approval', ?)"
        ).bind(runId, input.project_id, input.prompt, JSON.stringify(suggestedRoles), input.idempotency_key).run();
        return json({
          ok: true,
          run_id: runId,
          project_id: input.project_id,
          status: "awaiting_approval",
          suggested_roles: suggestedRoles,
          next_step: "An owner must enable a project-scoped primary/verifier workspace pair and approve a selected role before dispatch.",
          auto_execution: false,
        }, 202);
      }

      if (path === "/runs/approve" && request.method === "POST") {
        const body = await request.json();
        const runId = String(body.run_id || "");
        const integrationId = String(body.integration_id || "");
        const selectedRoleId = String(body.selected_role_id || "");
        const primaryWorkspaceId = String(body.primary_workspace_id || "");
        const verifierWorkspaceId = String(body.verifier_workspace_id || "");
        const approvalId = String(body.approval_id || "").trim();
        const approvedBy = String(body.approved_by || "").trim();
        if (!runId || !integrationId || !selectedRoleId || !primaryWorkspaceId ||
            !verifierWorkspaceId || !approvalId || !approvedBy) {
          return json({ error: "run_approval_fields_required" }, 400);
        }
        const run = await env.DB.prepare(
          "SELECT * FROM orchestrator_runs WHERE run_id = ?"
        ).bind(runId).first();
        if (!run || run.status !== "awaiting_approval") {
          return json({ error: "run_not_awaiting_approval" }, 409);
        }
        const roleMatches = JSON.parse(run.role_matches_json || "[]");
        if (!roleMatches.some((item) => item.role_id === selectedRoleId)) {
          return json({ error: "selected_role_not_in_recommendations" }, 403);
        }
        const role = await env.DB.prepare(
          "SELECT role_id, domain FROM agent_roles WHERE role_id = ?"
        ).bind(selectedRoleId).first();
        if (!role) return json({ error: "selected_role_not_found" }, 404);
        const integration = await env.DB.prepare(
          "SELECT * FROM integrations WHERE integration_id = ? AND status = 'active'"
        ).bind(integrationId).first();
        if (!integration) return json({ error: "integration_not_active" }, 409);
        const scopes = JSON.parse(integration.project_scopes_json || "[]");
        const capabilities = JSON.parse(integration.capabilities_json || "[]");
        if (!scopes.includes(run.project_id)) {
          return json({ error: "integration_project_scope_mismatch" }, 403);
        }
        if (!capabilities.includes(role.domain) && !capabilities.includes(selectedRoleId)) {
          return json({ error: "integration_capability_mismatch" }, 403);
        }
        const pair = await env.DB.prepare(
          "SELECT p.workspace_id AS primary_workspace_id, v.workspace_id AS verifier_workspace_id, pw.pair_id, pw.lane_type FROM workspace_project_bindings p JOIN workspaces pw ON pw.workspace_id = p.workspace_id JOIN workspace_project_bindings v ON v.project_id = p.project_id AND v.lane_role = 'verifier' AND v.enabled = 1 JOIN workspaces vw ON vw.workspace_id = v.workspace_id WHERE p.project_id = ? AND p.workspace_id = ? AND p.lane_role = 'primary' AND p.enabled = 1 AND v.workspace_id = ? AND pw.pair_id = vw.pair_id AND pw.workspace_id <> vw.workspace_id AND pw.lane_type = vw.lane_type AND pw.lane_type = ? AND pw.assigned_role_id = ? AND json_extract(pw.metadata, '$.partner_agent_id') = vw.assigned_role_id AND pw.status = 'active' AND vw.status = 'active'"
        ).bind(run.project_id, primaryWorkspaceId, verifierWorkspaceId, role.domain, selectedRoleId).first();
        if (!pair) return json({ error: "approved_project_workspace_pair_required" }, 409);
        const updated = await env.DB.prepare(
          "UPDATE orchestrator_runs SET assigned_role_id = ?, primary_workspace_id = ?, verifier_workspace_id = ?, integration_id = ?, status = 'queued', approval_id = ?, approved_by = ?, approved_at = unixepoch(), updated_at = unixepoch() WHERE run_id = ? AND status = 'awaiting_approval'"
        ).bind(
          selectedRoleId, primaryWorkspaceId, verifierWorkspaceId, integrationId,
          approvalId, approvedBy, runId
        ).run();
        if ((updated.meta?.changes || 0) !== 1) return json({ error: "run_approval_conflict" }, 409);
        await env.DB.prepare(
          "INSERT INTO blackboard_events (workspace_id, run_id, role_id, event_type, payload, project_id) VALUES (?, ?, ?, 'run_approved', ?, ?)"
        ).bind(primaryWorkspaceId, runId, selectedRoleId, JSON.stringify({
          verifier_workspace_id: verifierWorkspaceId,
          integration_id: integrationId,
          approval_id: approvalId,
          approved_by: approvedBy,
        }), run.project_id).run();
        return json({ ok: true, run_id: runId, status: "queued", project_id: run.project_id, role_id: selectedRoleId });
      }

      if (path === "/dispatch/webhook" && request.method === "POST") {
        const body = await request.json();
        const runId = String(body.run_id || "");
        const integrationId = String(body.integration_id || "");
        if (!runId || !integrationId) return json({ error: "dispatch_fields_required" }, 400);
        const run = await env.DB.prepare(
          "SELECT * FROM orchestrator_runs WHERE run_id = ?"
        ).bind(runId).first();
        if (!run || run.status !== "queued" || !run.approval_id || !run.approved_by) {
          return json({ error: "approved_queued_run_required" }, 409);
        }
        const integration = await env.DB.prepare(
          "SELECT * FROM integrations WHERE integration_id = ? AND status = 'active'"
        ).bind(integrationId).first();
        if (!integration || integration.integration_id !== run.integration_id ||
            !JSON.parse(integration.project_scopes_json || "[]").includes(run.project_id)) {
          return json({ error: "active_scoped_integration_required" }, 403);
        }
        let target;
        try {
          target = resolveProviderDispatch(integration.provider, env);
        } catch (error) {
          return json({ error: error.message }, 503);
        }
        const dispatchId = "dispatch_" + runId + "_" + integrationId;
        const prior = await env.DB.prepare(
          "SELECT status, external_reference FROM dispatch_outbox WHERE dispatch_id = ?"
        ).bind(dispatchId).first();
        if (prior?.status === "sent" || prior?.status === "poll_only") {
          return json({
            ok: true,
            already_dispatched: true,
            mode: prior.status === "poll_only" ? "poll" : "webhook",
            external_reference: prior.external_reference,
          });
        }
        if (target.mode === "poll") {
          await env.DB.prepare(
            "INSERT INTO dispatch_outbox (dispatch_id, run_id, integration_id, provider, status) VALUES (?, ?, ?, ?, 'poll_only') ON CONFLICT(run_id, integration_id) DO UPDATE SET status = 'poll_only', updated_at = unixepoch()"
          ).bind(dispatchId, runId, integrationId, integration.provider).run();
          return json({
            ok: true,
            mode: "poll",
            run_id: runId,
            provider: integration.provider,
            message: "Notebook workers claim scoped tasks through POST /runs/claim; no inbound webhook is required.",
          }, 202);
        }
        await env.DB.prepare(
          "INSERT INTO dispatch_outbox (dispatch_id, run_id, integration_id, provider, status, attempts) VALUES (?, ?, ?, ?, 'pending', 1) ON CONFLICT(run_id, integration_id) DO UPDATE SET status = 'pending', attempts = dispatch_outbox.attempts + 1, last_error = NULL, updated_at = unixepoch()"
        ).bind(dispatchId, runId, integrationId, integration.provider).run();

        let outboundResponse;
        if (integration.provider === "github") {
          outboundResponse = await fetch(target.url, {
            method: "POST",
            headers: {
              Authorization: target.authHeader,
              Accept: "application/vnd.github+json",
              "X-GitHub-Api-Version": "2022-11-28",
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              event_type: "seed_edge_task",
              client_payload: {
                schema_version: 1,
                run_id: runId,
                integration_id: integrationId,
                edge_brain_url: url.origin,
                project_id: run.project_id,
              },
            }),
          });
        } else if (integration.provider === "gitlab") {
          const form = new URLSearchParams({
            token: String(env.GITLAB_TRIGGER_TOKEN),
            ref: String(env.GITLAB_TRIGGER_REF || "main"),
            "variables[SEED_RUN_ID]": runId,
            "variables[SEED_INTEGRATION_ID]": integrationId,
            "variables[EDGE_BRAIN_URL]": url.origin,
          });
          outboundResponse = await fetch(target.url, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: form.toString(),
          });
        } else {
          outboundResponse = await fetch(target.url, {
            method: "POST",
            headers: { Authorization: target.authHeader, "Content-Type": "application/json" },
            body: JSON.stringify({
              schema_version: 1,
              event_type: "seed_edge_task",
              run_id: runId,
              integration_id: integrationId,
              edge_brain_url: url.origin,
            }),
          });
        }
        // Keep provider response bodies out of D1: never persist an echoed
        // token, task prompt, or untrusted remote response as an external ref.
        await outboundResponse.arrayBuffer();
        if (!outboundResponse.ok) {
          await env.DB.prepare(
            "UPDATE dispatch_outbox SET status = 'failed', last_error = ?, updated_at = unixepoch() WHERE dispatch_id = ?"
          ).bind("provider_http_" + outboundResponse.status, dispatchId).run();
          return json({
            error: "provider_dispatch_failed",
            provider: integration.provider,
            provider_status: outboundResponse.status,
          }, 502);
        }
        await env.DB.prepare(
          "UPDATE dispatch_outbox SET status = 'sent', external_reference = ?, updated_at = unixepoch() WHERE dispatch_id = ?"
        ).bind("http_" + outboundResponse.status, dispatchId).run();
        return json({ ok: true, mode: "webhook", provider: integration.provider, run_id: runId, dispatch_id: dispatchId }, 202);
      }

      if (path === "/runs/claim" && request.method === "POST") {
        const integration = await authenticateIntegration(request, env.DB);
        if (!integration) return json({ error: "integration_unauthorized" }, 401);
        const projectId = integration.project_scopes[0];
        const body = await request.json().catch(() => ({}));
        if (body.project_id && body.project_id !== projectId) {
          return json({ error: "integration_project_scope_mismatch" }, 403);
        }
        const query = body.run_id
          ? "SELECT * FROM orchestrator_runs WHERE run_id = ? AND integration_id = ? AND project_id = ? AND status = 'queued' ORDER BY created_at LIMIT 1"
          : "SELECT * FROM orchestrator_runs WHERE integration_id = ? AND project_id = ? AND status = 'queued' ORDER BY created_at LIMIT 1";
        const candidate = body.run_id
          ? await env.DB.prepare(query).bind(String(body.run_id), integration.integration_id, projectId).first()
          : await env.DB.prepare(query).bind(integration.integration_id, projectId).first();
        if (!candidate) return json({ ok: true, task: null, reason: "no_eligible_task" });
        const leaseToken = crypto.randomUUID() + crypto.randomUUID().replace(/-/g, "");
        const leaseHash = await sha256Hex(leaseToken);
        const leaseGeneration = Number(candidate.lease_generation || 0) + 1;
        const expiresAt = Math.floor(Date.now() / 1000) + 300;
        const claimed = await env.DB.prepare(
          "UPDATE orchestrator_runs SET status = 'running', lease_token_sha256 = ?, lease_generation = ?, lease_expires_at = ?, attempts = attempts + 1, updated_at = unixepoch() WHERE run_id = ? AND integration_id = ? AND status = 'queued'"
        ).bind(leaseHash, leaseGeneration, expiresAt, candidate.run_id, integration.integration_id).run();
        if ((claimed.meta?.changes || 0) !== 1) return json({ error: "task_claim_conflict" }, 409);
        await env.DB.batch([
          env.DB.prepare(
            "INSERT OR IGNORE INTO agent_runs (run_id, workspace_id, role_id, status, input_payload, lease_expires_at, project_id) VALUES (?, ?, ?, 'running', ?, datetime('now', '+5 minutes'), ?)"
          ).bind(candidate.run_id, candidate.primary_workspace_id, candidate.assigned_role_id, JSON.stringify(candidate.prompt), candidate.project_id),
          env.DB.prepare(
            "INSERT INTO blackboard_events (workspace_id, run_id, role_id, event_type, payload, project_id) VALUES (?, ?, ?, 'worker_claimed', ?, ?)"
          ).bind(candidate.primary_workspace_id, candidate.run_id, candidate.assigned_role_id, JSON.stringify({
            integration_id: integration.integration_id,
            lease_generation: leaseGeneration,
            verifier_workspace_id: candidate.verifier_workspace_id,
          }), candidate.project_id),
          env.DB.prepare(
            "UPDATE integrations SET last_seen_at = unixepoch() WHERE integration_id = ?"
          ).bind(integration.integration_id),
        ]);
        return json({
          ok: true,
          task: {
            run_id: candidate.run_id,
            project_id: candidate.project_id,
            prompt: candidate.prompt,
            role_id: candidate.assigned_role_id,
            workspace_id: candidate.primary_workspace_id,
            verifier_workspace_id: candidate.verifier_workspace_id,
          },
          lease: { token: leaseToken, generation: leaseGeneration, expires_at: expiresAt },
        });
      }

      if (path === "/runs/heartbeat" && request.method === "POST") {
        const integration = await authenticateIntegration(request, env.DB);
        if (!integration) return json({ error: "integration_unauthorized" }, 401);
        const heartbeat = validateHeartbeatPayload(await request.json());
        const ownership = await env.DB.prepare(
          "SELECT project_id FROM orchestrator_runs WHERE run_id = ? AND integration_id = ?"
        ).bind(heartbeat.run_id, integration.integration_id).first();
        if (!ownership || !integration.project_scopes.includes(ownership.project_id)) {
          return json({ error: "integration_project_scope_mismatch" }, 403);
        }
        const run = await env.DB.prepare(
          "SELECT status, lease_token_sha256, lease_generation, lease_expires_at FROM orchestrator_runs WHERE run_id = ? AND integration_id = ?"
        ).bind(heartbeat.run_id, integration.integration_id).first();
        if (!run || run.status !== "running") {
          return json({ error: "active_run_lease_not_found" }, 409);
        }
        const now = Math.floor(Date.now() / 1000);
        if (!run.lease_expires_at || Number(run.lease_expires_at) < now) {
          return json({ error: "run_lease_expired" }, 409);
        }
        if (Number(run.lease_generation) !== heartbeat.lease_generation) {
          return json({ error: "lease_generation_invalid" }, 409);
        }
        const suppliedHash = await sha256Hex(heartbeat.lease_token);
        if (!constantTimeEqual(suppliedHash, run.lease_token_sha256 || "")) {
          return json({ error: "run_lease_token_invalid" }, 401);
        }
        const newExpiry = now + 300;
        const renewed = await env.DB.prepare(
          "UPDATE orchestrator_runs SET lease_expires_at = ?, updated_at = unixepoch() WHERE run_id = ? AND integration_id = ? AND status = 'running' AND lease_generation = ? AND lease_token_sha256 = ? AND lease_expires_at >= ?"
        ).bind(
          newExpiry,
          heartbeat.run_id,
          integration.integration_id,
          heartbeat.lease_generation,
          suppliedHash,
          now
        ).run();
        if ((renewed.meta?.changes || 0) !== 1) {
          return json({ error: "lease_heartbeat_conflict" }, 409);
        }
        await env.DB.batch([
          env.DB.prepare(
            "UPDATE agent_runs SET lease_expires_at = datetime(?, 'unixepoch') WHERE run_id = ? AND project_id = ? AND status = 'running'"
          ).bind(newExpiry, heartbeat.run_id, ownership.project_id),
          env.DB.prepare(
            "UPDATE integrations SET last_seen_at = unixepoch() WHERE integration_id = ?"
          ).bind(integration.integration_id),
        ]);
        return json({
          ok: true,
          run_id: heartbeat.run_id,
          lease_generation: heartbeat.lease_generation,
          lease_expires_at: newExpiry,
        });
      }

      if (path === "/runs/complete" && request.method === "POST") {
        const integration = await authenticateIntegration(request, env.DB);
        if (!integration) return json({ error: "integration_unauthorized" }, 401);
        const completion = validateCompletionPayload(await request.json());
        const run = await env.DB.prepare(
          "SELECT * FROM orchestrator_runs WHERE run_id = ? AND integration_id = ?"
        ).bind(completion.run_id, integration.integration_id).first();
        if (!run || run.status !== "running") {
          return json({ error: "active_run_lease_not_found" }, 409);
        }
        if (!integration.project_scopes.includes(run.project_id)) {
          return json({ error: "integration_project_scope_mismatch" }, 403);
        }
        const now = Math.floor(Date.now() / 1000);
        if (!run.lease_expires_at || Number(run.lease_expires_at) < now) {
          return json({ error: "run_lease_expired" }, 409);
        }
        const suppliedHash = await sha256Hex(completion.lease_token);
        if (!constantTimeEqual(suppliedHash, run.lease_token_sha256 || "")) {
          return json({ error: "run_lease_token_invalid" }, 401);
        }
        const outputJson = JSON.stringify(completion.output);
        const outputHash = await sha256Hex(outputJson);
        const updated = await env.DB.prepare(
          "UPDATE orchestrator_runs SET status = 'awaiting_review', output_json = ?, output_sha256 = ?, artifact_url = ?, lease_token_sha256 = NULL, lease_expires_at = NULL, updated_at = unixepoch(), completed_at = unixepoch() WHERE run_id = ? AND status = 'running' AND lease_generation = ?"
        ).bind(outputJson, outputHash, completion.artifact_url, run.run_id, run.lease_generation).run();
        if ((updated.meta?.changes || 0) !== 1) return json({ error: "completion_conflict" }, 409);
        await env.DB.batch([
          env.DB.prepare(
            "UPDATE agent_runs SET status = 'awaiting_review', output_payload = ?, completed_at = datetime('now'), project_id = ? WHERE run_id = ?"
          ).bind(outputJson, run.project_id, run.run_id),
          env.DB.prepare(
            "INSERT INTO blackboard_events (workspace_id, run_id, role_id, event_type, payload, project_id) VALUES (?, ?, ?, 'worker_output_submitted', ?, ?)"
          ).bind(run.primary_workspace_id, run.run_id, run.assigned_role_id, JSON.stringify({
            output_sha256: outputHash,
            artifact_url: completion.artifact_url,
            integration_id: integration.integration_id,
          }), run.project_id),
          env.DB.prepare(
            "UPDATE integrations SET last_seen_at = unixepoch() WHERE integration_id = ?"
          ).bind(integration.integration_id),
        ]);
        return json({
          ok: true,
          run_id: run.run_id,
          status: "awaiting_review",
          output_sha256: outputHash,
          merge_allowed: false,
          deployment_allowed: false,
        }, 202);
      }

      if (path === "/runs/review" && request.method === "POST") {
        const body = await request.json();
        const runId = String(body.run_id || "");
        const decision = String(body.decision || "");
        const reviewedBy = String(body.reviewed_by || "").trim();
        const approvalId = String(body.approval_id || "").trim();
        if (!runId || !["accept", "reject"].includes(decision) || !reviewedBy || !approvalId) {
          return json({ error: "review_fields_invalid" }, 400);
        }
        const status = decision === "accept" ? "completed" : "rejected";
        const run = await env.DB.prepare(
          "SELECT * FROM orchestrator_runs WHERE run_id = ? AND status = 'awaiting_review'"
        ).bind(runId).first();
        if (!run) return json({ error: "run_not_awaiting_review" }, 409);
        const updated = await env.DB.prepare(
          "UPDATE orchestrator_runs SET status = ?, updated_at = unixepoch() WHERE run_id = ? AND status = 'awaiting_review'"
        ).bind(status, runId).run();
        if ((updated.meta?.changes || 0) !== 1) return json({ error: "review_conflict" }, 409);
        await env.DB.batch([
          env.DB.prepare("UPDATE agent_runs SET status = ? WHERE run_id = ?").bind(status, runId),
          env.DB.prepare(
            "INSERT INTO blackboard_events (workspace_id, run_id, role_id, event_type, payload, project_id) VALUES (?, ?, ?, 'human_review_recorded', ?, ?)"
          ).bind(run.primary_workspace_id, runId, run.assigned_role_id, JSON.stringify({
            decision,
            reviewed_by: reviewedBy,
            approval_id: approvalId,
          }), run.project_id),
        ]);
        let memoryIndexed = false;
        if (decision === "accept" &&
            env.GEMINI_KEY &&
            env.UPSTASH_VECTOR_REST_URL &&
            env.UPSTASH_VECTOR_REST_TOKEN) {
          try {
            const output = JSON.parse(run.output_json || "{}");
            const summary = sanitizeApprovedSummary(output.summary);
            if (summary.length >= 8) {
              const memoryText = "Approved project run result: " + summary;
              const vector = await embedText(memoryText, env.GEMINI_KEY);
              if (Array.isArray(vector) && vector.length === 768) {
                const upsertRes = await fetch(env.UPSTASH_VECTOR_REST_URL.replace(/\/$/, "") + "/upsert", {
                  method: "POST",
                  headers: {
                    Authorization: "Bearer " + env.UPSTASH_VECTOR_REST_TOKEN,
                    "Content-Type": "application/json",
                  },
                  body: JSON.stringify({
                    id: "run:" + run.run_id,
                    vector,
                    sparseVector: buildSparseVector(memoryText),
                    metadata: {
                      type: "run_result",
                      project_id: run.project_id,
                      run_id: run.run_id,
                      role_id: run.assigned_role_id,
                      output_sha256: run.output_sha256,
                      approved_by: reviewedBy,
                      summary,
                    },
                  }),
                });
                memoryIndexed = upsertRes.ok;
                await upsertRes.arrayBuffer();
                if (memoryIndexed) {
                  await env.DB.prepare(
                    "INSERT INTO blackboard_events (workspace_id, run_id, role_id, event_type, payload, project_id) VALUES (?, ?, ?, 'approved_result_indexed', ?, ?)"
                  ).bind(run.primary_workspace_id, run.run_id, run.assigned_role_id, JSON.stringify({
                    memory_id: "run:" + run.run_id,
                    output_sha256: run.output_sha256,
                  }), run.project_id).run();
                }
              }
            }
          } catch {
            // D1 remains the authoritative receipt if optional memory indexing fails.
            memoryIndexed = false;
          }
        }
        return json({
          ok: true,
          run_id: runId,
          status,
          reviewed_by: reviewedBy,
          memory_indexed: memoryIndexed,
        });
      }

      if (path === "/swarm/dispatch" && request.method === "POST") {
        return json({
          error: "legacy_direct_dispatch_disabled",
          replacement: "/swarm/auto-dispatch -> /runs/approve -> /dispatch/webhook",
          reason: "The legacy route is not project-scoped and does not provide a verifiable human approval receipt.",
        }, 410);
        /* Legacy implementation retained temporarily for source-history review only.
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
        */
      }

      if (path === "/memory/index-roles" && request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const offset = Number(body.offset || 0);
        const limit = Math.min(Number(body.limit || 25), 50);

        const rowsRes = await env.DB.prepare(
          "SELECT role_id, domain, agent_type, display_name, default_model, max_concurrency FROM agent_roles ORDER BY role_id LIMIT ? OFFSET ?"
        ).bind(limit, offset).all();

        const rows = rowsRes.results || [];
        if (!rows.length) return json({ ok: true, indexed: 0, done: true });

        // Index the role catalogue's public capability metadata only. Do not
        // export full system prompts, which may include project-specific policy.
        const texts = rows.map((r) =>
          `Specialist capability: ${r.display_name} (${r.role_id}) | Domain: ${r.domain} | Type/capabilities: ${String(r.agent_type || "").slice(0, 300)} | Preferred model: ${r.default_model} | Max concurrency: ${r.max_concurrency}`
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

      if (path === "/memory/project-search" && request.method === "POST") {
        const integration = await authenticateIntegration(request, env.DB);
        if (!integration) return json({ error: "integration_unauthorized" }, 401);
        const body = await request.json();
        const query = typeof body.query === "string" ? body.query.trim() : "";
        const topK = body.topK === undefined ? 5 : Number(body.topK);
        if (query.length < 3 || query.length > 4000) {
          return json({ error: "memory_query_length_invalid" }, 400);
        }
        if (!Number.isSafeInteger(topK) || topK < 1 || topK > 10) {
          return json({ error: "top_k_invalid" }, 400);
        }
        if (!env.GEMINI_KEY || !env.UPSTASH_VECTOR_REST_URL || !env.UPSTASH_VECTOR_REST_TOKEN) {
          return json({ error: "project_memory_not_configured" }, 503);
        }
        const projectId = integration.project_scopes[0];
        const vector = await embedText(query, env.GEMINI_KEY);
        if (!Array.isArray(vector) || vector.length !== 768) {
          return json({ error: "semantic_embedding_dimension_invalid" }, 502);
        }
        const upstashRes = await fetch(env.UPSTASH_VECTOR_REST_URL.replace(/\/$/, "") + "/query", {
          method: "POST",
          headers: {
            Authorization: "Bearer " + env.UPSTASH_VECTOR_REST_TOKEN,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            vector,
            sparseVector: buildSparseVector(query),
            topK,
            includeMetadata: true,
            filter: buildProjectResultFilter(projectId),
          }),
        });
        const upstashData = await upstashRes.json();
        if (!upstashRes.ok) {
          return json({ error: "project_memory_query_failed" }, 502);
        }
        return json({
          ok: true,
          project_id: projectId,
          matches: upstashData.result || upstashData,
        });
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
      return json({ error: String(err?.message || "internal_error") }, 500);
    }
  },

  async scheduled(event, env, ctx) {
    if (env.DB) {
      await env.DB.prepare(
        "UPDATE agent_runs SET status = 'queued', lease_expires_at = NULL WHERE status = 'running' AND lease_expires_at < datetime('now')"
      ).run();
      const orchestrationTable = await env.DB.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'orchestrator_runs'"
      ).first();
      if (orchestrationTable) {
        await env.DB.batch([
          env.DB.prepare(
            "UPDATE dispatch_outbox SET status = 'failed', last_error = 'lease_expired_requeue', updated_at = unixepoch() WHERE status = 'sent' AND run_id IN (SELECT run_id FROM orchestrator_runs WHERE status = 'running' AND lease_expires_at < unixepoch())"
          ),
          env.DB.prepare(
            "UPDATE orchestrator_runs SET status = 'queued', lease_token_sha256 = NULL, lease_expires_at = NULL, updated_at = unixepoch() WHERE status = 'running' AND lease_expires_at < unixepoch()"
          ),
        ]);
      }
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

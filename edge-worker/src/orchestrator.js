const PROJECT_IDS = new Set([
  "ssc-ai-workers",
  "pcg",
  "oracle-initiative",
  "revenue_foundry",
]);
const PROVIDERS = new Set(["github", "gitlab", "huggingface", "kaggle", "colab"]);
const INTEGRATION_ID = /^[a-z0-9][a-z0-9._-]{2,63}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const RUN_ID = /^[A-Za-z0-9_-]{8,80}$/;

export function normalizeAutoDispatchInput(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("request_body_invalid");
  }
  const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  if (prompt.length < 8 || prompt.length > 8000) {
    throw new Error("prompt_length_invalid");
  }
  const projectId = String(body.project_id || "");
  if (!PROJECT_IDS.has(projectId)) throw new Error("project_scope_invalid");
  const topK = body.topK === undefined ? 5 : Number(body.topK);
  if (!Number.isSafeInteger(topK) || topK < 1 || topK > 10) {
    throw new Error("top_k_invalid");
  }
  const idempotencyKey = body.idempotency_key === undefined
    ? null
    : String(body.idempotency_key);
  if (idempotencyKey !== null && !/^[A-Za-z0-9._:-]{8,128}$/.test(idempotencyKey)) {
    throw new Error("idempotency_key_invalid");
  }
  return {
    prompt,
    project_id: projectId,
    topK,
    idempotency_key: idempotencyKey,
  };
}

export function rankRoleMatches(matches, roleRows, topK = 5) {
  if (!Array.isArray(matches) || !Array.isArray(roleRows)) return [];
  const roleMap = new Map(roleRows.map((row) => [String(row.role_id), row]));
  const best = new Map();
  for (const match of matches) {
    const id = typeof match?.id === "string" ? match.id : "";
    const metadataRoleId = typeof match?.metadata?.role_id === "string"
      ? match.metadata.role_id
      : "";
    const roleId = id.startsWith("role:") ? id.slice(5) : "";
    const score = Number(match?.score);
    if (!roleId || roleId !== metadataRoleId || !Number.isFinite(score)) continue;
    const row = roleMap.get(roleId);
    if (!row) continue;
    const previous = best.get(roleId);
    if (previous && previous.score >= score) continue;
    best.set(roleId, {
      role_id: roleId,
      domain: String(row.domain || ""),
      display_name: String(row.display_name || roleId),
      score,
    });
  }
  return [...best.values()]
    .sort((a, b) => b.score - a.score || a.role_id.localeCompare(b.role_id))
    .slice(0, Math.max(1, Math.min(10, Number(topK) || 5)));
}

export function normalizeIntegrationRegistration(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("integration_body_invalid");
  }
  const integrationId = String(body.integration_id || "");
  if (!INTEGRATION_ID.test(integrationId)) throw new Error("integration_id_invalid");
  const provider = String(body.provider || "");
  if (!PROVIDERS.has(provider)) throw new Error("integration_provider_invalid");
  const tokenHash = String(body.token_sha256 || "").toLowerCase();
  if (!SHA256.test(tokenHash)) throw new Error("integration_token_hash_invalid");
  const scopes = Array.isArray(body.project_scopes)
    ? [...new Set(body.project_scopes.map(String))]
    : [];
  // An integration identity belongs to exactly one project. Create separate
  // identities for SSC, PCG, ORACLE and Revenue Foundry; never union scopes.
  if (scopes.length !== 1 || scopes.some((scope) => !PROJECT_IDS.has(scope))) {
    throw new Error("integration_scope_invalid");
  }
  const capabilities = Array.isArray(body.capabilities)
    ? [...new Set(body.capabilities.map(String))]
    : [];
  if (capabilities.length < 1 || capabilities.length > 32 ||
      capabilities.some((value) => !/^[a-z0-9][a-z0-9._:-]{1,63}$/.test(value))) {
    throw new Error("integration_capabilities_invalid");
  }
  return {
    integration_id: integrationId,
    provider,
    token_sha256: tokenHash,
    project_scopes: scopes,
    capabilities,
  };
}

export function resolveProviderDispatch(provider, env = {}) {
  if (provider === "kaggle" || provider === "colab") return { mode: "poll" };

  if (provider === "github") {
    const repo = String(env.GH_REPO || "");
    const token = String(env.GH_TOKEN || "");
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9_.-]{1,100}$/.test(repo)) {
      throw new Error("github_repository_invalid");
    }
    if (token.length < 20) throw new Error("github_dispatch_not_configured");
    return {
      mode: "webhook",
      url: "https://api.github.com/repos/" + repo + "/dispatches",
      method: "POST",
      authHeader: "Bearer " + token,
    };
  }

  if (provider === "gitlab") {
    const rawUrl = String(env.GITLAB_TRIGGER_URL || "");
    const token = String(env.GITLAB_TRIGGER_TOKEN || "");
    let url;
    try { url = new URL(rawUrl); } catch { throw new Error("gitlab_trigger_url_invalid"); }
    if (url.protocol !== "https:" || url.hostname !== "gitlab.com" ||
        !/^\/api\/v4\/projects\/[0-9]+\/trigger\/pipeline$/.test(url.pathname) ||
        url.search || url.hash) {
      throw new Error("gitlab_trigger_url_invalid");
    }
    if (token.length < 20) throw new Error("gitlab_dispatch_not_configured");
    return { mode: "webhook", url: url.toString(), method: "POST", authHeader: null };
  }

  if (provider === "huggingface") {
    const rawUrl = String(env.HF_SPACE_EXECUTE_URL || "");
    const token = String(env.HF_SPACE_WEBHOOK_TOKEN || "");
    let url;
    try { url = new URL(rawUrl); } catch { throw new Error("huggingface_execute_url_invalid"); }
    if (url.protocol !== "https:" || !url.hostname.endsWith(".hf.space") ||
        url.pathname !== "/execute" || url.search || url.hash) {
      throw new Error("huggingface_execute_url_invalid");
    }
    if (token.length < 20) throw new Error("huggingface_dispatch_not_configured");
    return {
      mode: "webhook",
      url: url.toString(),
      method: "POST",
      authHeader: "Bearer " + token,
    };
  }

  throw new Error("integration_provider_invalid");
}

export function buildProjectResultFilter(projectId) {
  const scope = String(projectId || "");
  if (!PROJECT_IDS.has(scope)) throw new Error("project_scope_invalid");
  return "type = 'run_result' AND project_id = '" + scope + "'";
}

export function sanitizeApprovedSummary(value) {
  if (typeof value !== "string") return "";
  let summary = value.replace(/[\u0000-\u001F\u007F]/g, " ").replace(/\s+/g, " ").trim();
  const redactions = [
    /\bBearer\s+[A-Za-z0-9._~+\/-]{20,}/gi,
    /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
    /\bsk-[A-Za-z0-9_-]{20,}\b/g,
    /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/g,
    /\bhf_[A-Za-z0-9]{20,}\b/g,
    /\bAIza[A-Za-z0-9_-]{30,}\b/g,
    /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  ];
  for (const pattern of redactions) summary = summary.replace(pattern, "[REDACTED]");
  return summary.slice(0, 2000);
}

export function validateHeartbeatPayload(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("heartbeat_body_invalid");
  }
  const runId = String(body.run_id || "");
  if (!RUN_ID.test(runId)) throw new Error("run_id_invalid");
  const leaseToken = String(body.lease_token || "");
  if (leaseToken.length < 32 || leaseToken.length > 256) {
    throw new Error("lease_token_invalid");
  }
  const generation = Number(body.lease_generation);
  if (!Number.isSafeInteger(generation) || generation < 1) {
    throw new Error("lease_generation_invalid");
  }
  return { run_id: runId, lease_token: leaseToken, lease_generation: generation };
}

export function validateCompletionPayload(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new Error("completion_body_invalid");
  }
  const runId = String(body.run_id || "");
  if (!RUN_ID.test(runId)) throw new Error("run_id_invalid");
  const leaseToken = String(body.lease_token || "");
  if (leaseToken.length < 32 || leaseToken.length > 256) {
    throw new Error("lease_token_invalid");
  }
  if (!body.output || typeof body.output !== "object" || Array.isArray(body.output)) {
    throw new Error("completion_output_invalid");
  }
  const serialized = JSON.stringify(body.output);
  if (serialized.length > 65536) throw new Error("completion_output_too_large");
  let artifactUrl = null;
  if (body.artifact_url !== undefined && body.artifact_url !== null && body.artifact_url !== "") {
    try {
      const parsed = new URL(String(body.artifact_url));
      if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
        throw new Error();
      }
      artifactUrl = parsed.toString();
    } catch {
      throw new Error("artifact_url_invalid");
    }
  }
  return {
    run_id: runId,
    lease_token: leaseToken,
    output: body.output,
    artifact_url: artifactUrl,
  };
}

export async function sha256Hex(value) {
  const bytes = new TextEncoder().encode(String(value));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function constantTimeEqual(left, right) {
  const a = String(left);
  const b = String(right);
  if (a.length !== b.length) return false;
  let result = 0;
  for (let i = 0; i < a.length; i++) result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return result === 0;
}

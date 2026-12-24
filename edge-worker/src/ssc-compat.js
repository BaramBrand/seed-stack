const encoder = new TextEncoder();
const MAX_BODY_BYTES = 32 * 1024;
const MAX_EVIDENCE_BYTES = 20 * 1024;
const WORKER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{2,127}$/;
const NONCE_RE = /^[A-Za-z0-9_-]{16,128}$/;
const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{2,159}$/;
const REVISION_RE = /^[a-f0-9]{40,64}$/;
const TOOL_ALLOWLIST = new Set(['read', 'search', 'write', 'edit', 'test']);
const EVIDENCE_TYPES = new Set(['checkpoint','patch_diff','test_report','security_scan','research_brief','build_report','canary_audit']);
const CATEGORY_KIND = Object.freeze({
  GENERAL: 'research', RESEARCH: 'research', SLEEP_CONSOLIDATE: 'research',
  SWE_PATCH: 'engineering', DOCUMENTATION: 'documentation', DOCS: 'documentation',
  TESTING: 'testing', QA_TEST: 'testing'
});
const KIND_CATEGORY = Object.freeze({ research: 'GENERAL', engineering: 'SWE_PATCH', documentation: 'DOCUMENTATION', testing: 'TESTING' });

function safeObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}
function text(value, field, max = 2000) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max) throw new Error(field + '_invalid');
  return value.trim();
}
function decodePrivateKey(pem) {
  if (typeof pem !== 'string' || pem.length > 8192) throw new Error('ssc_worker_private_key_invalid');
  const match = pem.match(/-----BEGIN PRIVATE KEY-----([\s\S]+?)-----END PRIVATE KEY-----/);
  if (!match) throw new Error('ssc_worker_private_key_invalid');
  const raw = match[1].replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) throw new Error('ssc_worker_private_key_invalid');
  let binary;
  try { binary = atob(raw); } catch { throw new Error('ssc_worker_private_key_invalid'); }
  return Uint8Array.from(binary, c => c.charCodeAt(0));
}
function toBase64Url(value) {
  const bytes = value instanceof ArrayBuffer ? new Uint8Array(value) : value;
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}
function randomNonce() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}
async function sha256Hex(value) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(String(value)));
  return [...new Uint8Array(digest)].map(x => x.toString(16).padStart(2, '0')).join('');
}
async function parseResponse(response) {
  const raw = await response.text();
  let body;
  try { body = raw ? JSON.parse(raw) : {}; } catch { throw new Error('ssc_response_invalid_json'); }
  if (!safeObject(body)) throw new Error('ssc_response_invalid');
  if (response.status === 423) return { blocked: true, reason: String(body.error || body.reason || 'workspace_paused_or_dispatch_disabled') };
  if (!response.ok) {
    const error = new Error(String(body.error || 'ssc_request_failed'));
    error.status = response.status;
    throw error;
  }
  return body;
}
function validateLease(lease, nowMs, requireRun = false) {
  if (!safeObject(lease) || typeof lease.id !== 'string' || lease.id.length < 3 ||
      typeof lease.token !== 'string' || lease.token.length < 32 ||
      !Number.isSafeInteger(Number(lease.generation)) || Number(lease.generation) < 1 ||
      (requireRun && (typeof lease.runId !== 'string' || lease.runId.length < 3))) {
    throw new Error('ssc_lease_required');
  }
  if (lease.expiresAt && (!Number.isFinite(Date.parse(lease.expiresAt)) || Date.parse(lease.expiresAt) <= nowMs)) {
    throw new Error('ssc_lease_expired');
  }
  return {
    id: lease.id, token: lease.token, generation: Number(lease.generation),
    runId: lease.runId || null, expiresAt: lease.expiresAt || null
  };
}
function categoryFromKind(kind) {
  return KIND_CATEGORY[kind] || 'GENERAL';
}
function safeTaskPayload(task) {
  return {
    objective: String(task.objective || task.title || ''),
    description: String(task.description || ''),
    project_id: task.projectId,
    task_kind: task.taskKind,
    source_revision: task.sourceRevision,
    allowed_tools: Array.isArray(task.allowedTools) ? task.allowedTools : [],
    acceptance_criteria: Array.isArray(task.acceptanceCriteria) ? task.acceptanceCriteria : [],
    prohibited_actions: Array.isArray(task.prohibitedActions) ? task.prohibitedActions : [],
    required_data_scopes: Array.isArray(task.requiredDataScopes) ? task.requiredDataScopes : [],
    workspace_type: task.workspaceType, required_capability: task.requiredCapability,
    slot_id: task.slotId, model_id: task.modelId, provider: task.provider
  };
}

/**
 * Opt-in Seed Brain compatibility client. The native blackboard routes remain
 * untouched; callers use /ssc/* to work against the canonical SSC authority.
 */
export async function createSscWorkerBridge(env, { fetchImpl = globalThis.fetch, now = () => Date.now(), nonceFactory = randomNonce } = {}) {
  const rawUrl = String(env?.SSC_COORDINATOR_URL || '').trim();
  if (!rawUrl || typeof fetchImpl !== 'function') throw new Error('ssc_worker_configuration_required');
  const base = new URL(rawUrl);
  if (base.protocol !== 'https:' || base.username || base.password || base.pathname !== '/' || base.search || base.hash) {
    throw new Error('ssc_coordinator_https_origin_required');
  }
  let signingKeyPromise;
  async function signingKey() {
    if (!signingKeyPromise) {
      const workerId = String(env?.SSC_WORKER_ID || '').trim();
      const pem = env?.SSC_WORKER_PRIVATE_KEY_PEM;
      if (!WORKER_ID_RE.test(workerId) || typeof pem !== 'string' || !pem) throw new Error('ssc_worker_identity_not_configured');
      signingKeyPromise = crypto.subtle.importKey('pkcs8', decodePrivateKey(pem), { name: 'Ed25519' }, false, ['sign'])
        .catch(() => { throw new Error('ssc_worker_private_key_import_failed'); });
    }
    return signingKeyPromise;
  }
  async function signedPost(path, payload) {
    const key = await signingKey();
    const workerId = String(env.SSC_WORKER_ID).trim();
    const url = new URL(path, base);
    if (url.origin !== base.origin || !url.pathname.startsWith('/api/worker/')) throw new Error('ssc_endpoint_outside_canonical_worker_api');
    const body = JSON.stringify(payload);
    if (encoder.encode(body).byteLength > MAX_BODY_BYTES) throw new Error('ssc_worker_body_too_large');
    const timestamp = String(Math.floor(now() / 1000));
    const nonce = nonceFactory();
    if (!/^\d{10}$/.test(timestamp) || typeof nonce !== 'string' || !NONCE_RE.test(nonce)) throw new Error('ssc_worker_timestamp_or_nonce_invalid');
    const bodyHash = await sha256Hex(body);
    const canonical = ['SSC-WORKER-REQUEST-V1','POST',url.pathname + url.search,timestamp,nonce,bodyHash].join('\n');
    const signature = toBase64Url(await crypto.subtle.sign('Ed25519', key, encoder.encode(canonical)));
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json', 'cache-control': 'no-store',
        'x-ssc-worker-id': workerId, 'x-ssc-worker-timestamp': timestamp,
        'x-ssc-worker-nonce': nonce, 'x-ssc-worker-signature': signature
      },
      body
    });
    return parseResponse(response);
  }
  function buildProposal(input = {}) {
    const category = String(input.category || 'GENERAL').trim().toUpperCase();
    const taskKind = CATEGORY_KIND[category];
    if (!taskKind) throw new Error('ssc_category_not_allowed');
    const payload = safeObject(input.payload) ? input.payload : { description: String(input.payload || '') };
    const title = text(payload.title || ('Seed Brain ' + category.toLowerCase() + ' proposal'), 'ssc_proposal_title', 180);
    const description = text(payload.description || payload.objective || (typeof input.payload === 'string' ? input.payload : JSON.stringify(input.payload)), 'ssc_proposal_description', 4000);
    const sourceRevision = String(input.sourceRevision || payload.source_revision || payload.sourceRevision || '').trim();
    if (!REVISION_RE.test(sourceRevision)) throw new Error('ssc_source_revision_required');
    const requested = input.requestedTools || payload.requested_tools || payload.allowed_tools ||
      (taskKind === 'engineering' ? ['read','search','write','edit','test'] : taskKind === 'testing' ? ['read','search','test'] : ['read','search']);
    if (!Array.isArray(requested) || requested.length < 1 || requested.length > 5 ||
        requested.some(x => typeof x !== 'string' || !TOOL_ALLOWLIST.has(x)) || new Set(requested).size !== requested.length) {
      throw new Error('ssc_proposal_tool_scope_invalid');
    }
    const sourceTaskId = text(input.sourceTaskId || input.source_task_id || ('seed-brain-' + crypto.randomUUID()), 'ssc_source_task_id', 128);
    if (!TASK_ID_RE.test(sourceTaskId)) throw new Error('ssc_source_task_id_invalid');
    const acceptance = Array.isArray(payload.acceptance_criteria) ? payload.acceptance_criteria :
      ['Return a concise result summary.','Include reproducible evidence and artifact hashes where applicable.','Do not merge, deploy, publish, access secrets or change production pause state.'];
    return {
      sourceTaskId, status: 'pending_approval', requiresHumanApproval: true, autoDispatch: false,
      task: {
        title, description, taskKind, workspaceType: 'agent', requiredCapability: taskKind,
        sourceRevision, allowedTools: [...requested], acceptanceCriteria: acceptance,
        successCriteria: acceptance.join('\n')
      }
    };
  }
  async function dispatch(input = {}) {
    const proposal = buildProposal(input);
    const accessJwt = String(env?.SSC_TASK_API_ACCESS_JWT || '').trim();
    if (!accessJwt) {
      return { status: 'PENDING_APPROVAL', taskId: proposal.sourceTaskId, persisted: false, requiresHumanApproval: true, autoDispatch: false, proposal };
    }
    if (accessJwt.split('.').length !== 3 || accessJwt.length > 8192) throw new Error('ssc_task_api_access_jwt_invalid');
    const projectId = String(env.SSC_PROJECT_ID || 'ssc-ai-workers').trim();
    const assignedAgent = String(env.SSC_AGENT_PROFILE_ID || 'protocols').trim().toLowerCase();
    const allowedProfiles = new Set(['architect','backend','flutter','web','protocols','qa-security','data','quant','research','risk','docs']);
    if (!allowedProfiles.has(assignedAgent)) throw new Error('ssc_agent_profile_invalid');
    const idempotencyKey = 'seed-brain-' + (await sha256Hex(proposal.sourceTaskId)).slice(0, 48);
    const requiredDataScopes = Array.isArray(input.requiredDataScopes)
      ? input.requiredDataScopes
      : (Array.isArray(proposal.task.requiredDataScopes) ? proposal.task.requiredDataScopes : ['public']);
    const requestBody = {
      title: proposal.task.title,
      description: proposal.task.description + '\n\nSeed Brain source task: ' + proposal.sourceTaskId,
      project_id: projectId,
      assigned_agent: assignedAgent,
      task_kind: 'standard',
      execution: {
        workspace_type: proposal.task.workspaceType,
        required_capability: proposal.task.requiredCapability,
        source_revision: proposal.task.sourceRevision,
        acceptance_criteria: proposal.task.acceptanceCriteria,
        allowed_tools: proposal.task.allowedTools,
        required_data_scopes: requiredDataScopes,
        prohibited_actions: ['merge','deploy','publish','secrets','unpause']
      }
    };
    const response = await fetchImpl(new URL('/api/tasks', base), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        'cf-access-jwt-assertion': accessJwt,
        'idempotency-key': idempotencyKey
      },
      body: JSON.stringify(requestBody)
    });
    let canonicalTask = await parseResponse(response);
    if (typeof canonicalTask.task_id === 'string' && canonicalTask.status === 'pending_approval' &&
        canonicalTask.worker_execution !== true) {
      // The coordinator's idempotent replay response is intentionally minimal.
      // Read the authorized task list to verify the already-persisted execution metadata.
      const listResponse = await fetchImpl(new URL('/api/tasks?project_id=' + encodeURIComponent(projectId), base), {
        method: 'GET',
        headers: { 'cache-control': 'no-store', 'cf-access-jwt-assertion': accessJwt }
      });
      const listed = await parseResponse(listResponse);
      const existing = Array.isArray(listed.tasks)
        ? listed.tasks.find(task => task.task_id === canonicalTask.task_id)
        : null;
      if (existing) {
        canonicalTask = {
          ...canonicalTask,
          ...existing,
          worker_execution: Boolean(existing.workspace_type && existing.required_capability &&
            existing.source_revision && existing.success_criteria)
        };
      }
    }
    if (typeof canonicalTask.task_id !== 'string' || canonicalTask.status !== 'pending_approval' ||
        canonicalTask.worker_execution !== true || canonicalTask.required_capability !== proposal.task.requiredCapability ||
        canonicalTask.source_revision !== proposal.task.sourceRevision) {
      throw new Error('ssc_task_api_receipt_invalid');
    }
    return {
      status: 'PENDING_APPROVAL', taskId: canonicalTask.task_id, sourceTaskId: proposal.sourceTaskId,
      canonicalStatus: 'pending_approval', requiresHumanApproval: true, autoDispatch: false,
      persisted: true, canonicalTask
    };
  }
  async function claim(input = {}) {
    const pulled = await signedPost('/api/worker/pull', {});
    if (pulled.blocked) return { status: 'BLOCKED', task: null, reason: pulled.reason };
    if (!pulled.task) return { status: 'IDLE', task: null, reason: String(pulled.reason || 'no_eligible_task') };
    const task = pulled.task;
    const lease = validateLeaseForLegacy(pulled.lease, now());
    if (typeof task.id !== 'string' || typeof task.projectId !== 'string' || typeof task.taskKind !== 'string') throw new Error('ssc_pulled_task_invalid');
    const category = KIND_CATEGORY[task.taskKind];
    if (!category) throw new Error('ssc_pulled_task_kind_invalid');
    const legacyPayload = {
      objective: String(task.objective || task.title || ''), description: String(task.description || ''),
      project_id: task.projectId, task_kind: task.taskKind, source_revision: task.sourceRevision,
      allowed_tools: task.allowedTools || [], acceptance_criteria: task.acceptanceCriteria || [],
      prohibited_actions: task.prohibitedActions || [], required_data_scopes: task.requiredDataScopes || [],
      workspace_type: task.workspaceType, required_capability: task.requiredCapability,
      slot_id: task.slotId, model_id: task.modelId, provider: task.provider
    };
    return {
      status: 'CLAIMED',
      task: { id: task.id, category_tag: category, status: 'LOCKED', priority: 5, payload: JSON.stringify(legacyPayload),
        result: null, worker_node: String(env.SSC_WORKER_ID), parent_id: null, created_at: null, updated_at: null, canonical_status: 'running' },
      lease, runner: pulled.runner || null
    };
  }
  async function heartbeat(input = {}) {
    const taskId = text(input.taskId, 'ssc_task_id', 160);
    const lease = validateLeaseForLegacy(input.lease, now());
    const result = await signedPost('/api/worker/heartbeat', { taskId, leaseId: lease.id, leaseToken: lease.token, leaseGeneration: lease.generation });
    return { status: 'ALIVE', taskId, workerNode: String(env.SSC_WORKER_ID), heartbeatAt: result.heartbeatAt || new Date(now()).toISOString(), canonicalStatus: result.status || 'online', lease: result.lease || null };
  }
  async function complete(input = {}) {
    const taskId = text(input.taskId, 'ssc_task_id', 160);
    if (input.nextCategory) throw new Error('ssc_next_category_not_supported');
    const lease = validateLeaseForLegacy(input.lease, now(), true);
    if (!safeObject(input.result)) throw new Error('ssc_completion_result_invalid');
    const summary = text(input.result.summary || input.result.text || JSON.stringify(input.result), 'ssc_completion_summary', 2000);
    const evidenceType = String(input.result.evidence_type || input.evidenceType || 'build_report');
    if (!EVIDENCE_TYPES.has(evidenceType)) throw new Error('ssc_evidence_type_not_allowed');
    const evidence = safeObject(input.result.evidence) ? input.result.evidence : input.result;
    if (encoder.encode(JSON.stringify(evidence)).byteLength > MAX_EVIDENCE_BYTES) throw new Error('ssc_evidence_too_large');
    const receipt = await signedPost('/api/worker/complete', {
      taskId, leaseId: lease.id, leaseToken: lease.token, leaseGeneration: lease.generation, runId: lease.runId,
      evidenceType, summary, evidence
    });
    if (receipt.taskId !== taskId || receipt.status !== 'awaiting_review' || receipt.reviewStatus !== 'pending') {
      throw new Error('ssc_completion_receipt_invalid');
    }
    return { status: 'RECORDED', taskId, canonicalStatus: 'awaiting_review', reviewStatus: 'pending', approved: false, evidenceId: receipt.evidenceId || null, evidenceUri: receipt.evidenceUri || null };
  }
  return Object.freeze({ dispatch, claim, heartbeat, complete });
}

function validateLeaseForLegacy(lease, nowMs, requireRun = false) {
  if (!safeObject(lease) || typeof lease.id !== 'string' || lease.id.length < 3 ||
      typeof lease.token !== 'string' || lease.token.length < 32 ||
      !Number.isSafeInteger(Number(lease.generation)) || Number(lease.generation) < 1 ||
      (requireRun && (typeof lease.runId !== 'string' || lease.runId.length < 3))) throw new Error('ssc_lease_required');
  if (lease.expiresAt && (!Number.isFinite(Date.parse(lease.expiresAt)) || Date.parse(lease.expiresAt) <= nowMs)) throw new Error('ssc_lease_expired');
  return { id: lease.id, token: lease.token, generation: Number(lease.generation), runId: lease.runId || null, expiresAt: lease.expiresAt || null };
}

function compatibilityErrorStatus(error) {
  if (Number.isInteger(error?.status)) return error.status;
  const message = String(error?.message || "");
  if (/configuration_required|identity_not_configured|private_key_(invalid|import_failed)/.test(message)) return 503;
  return 400;
}

export async function handleSscCompatibilityRoute(request, env, dependencies = {}) {
  const url = new URL(request.url);
  const route = url.pathname;
  if (!route.startsWith('/ssc/')) return null;
  if (request.method === 'GET' && route === '/ssc/claim') {
    try {
      const bridge = await createSscWorkerBridge(env, dependencies);
      return Response.json(await bridge.claim({ role: url.searchParams.get('role'), node: url.searchParams.get('node') }));
    } catch (error) {
      return Response.json({ error: String(error.message || 'ssc_claim_failed') }, { status: compatibilityErrorStatus(error) });
    }
  }
  if (request.method !== 'POST') return Response.json({ error: 'method_not_allowed' }, { status: 405 });
  let body;
  try {
    const raw = await request.text();
    if (encoder.encode(raw).byteLength > 32 * 1024) return Response.json({ error: 'ssc_request_too_large' }, { status: 413 });
    body = raw ? JSON.parse(raw) : {};
    if (!safeObject(body)) throw new Error('ssc_request_invalid');
  } catch (error) {
    return Response.json({ error: String(error.message || 'ssc_request_invalid') }, { status: 400 });
  }
  try {
    const bridge = await createSscWorkerBridge(env, dependencies);
    if (route === '/ssc/dispatch') return Response.json(await bridge.dispatch(body));
    if (route === '/ssc/heartbeat') return Response.json(await bridge.heartbeat(body));
    if (route === '/ssc/complete') return Response.json(await bridge.complete(body));
    return Response.json({ error: 'not_found' }, { status: 404 });
  } catch (error) {
    return Response.json({ error: String(error.message || 'ssc_request_failed') }, { status: error.status || (String(error.message).includes('configuration') ? 503 : 400) });
  }
}

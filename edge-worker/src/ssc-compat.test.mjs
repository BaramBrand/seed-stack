import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, verify, createHash } from "node:crypto";
import { createSscWorkerBridge } from "./ssc-compat.js";

function pem(type, bytes) {
  const encoded = Buffer.from(bytes).toString("base64");
  const lines = encoded.match(/.{1,64}/g).join("\n");
  return `-----BEGIN ${type}-----\n${lines}\n-----END ${type}-----`;
}

function pair() {
  const key = generateKeyPairSync("ed25519");
  return {
    privateKeyPem: key.privateKey.export({ type: "pkcs8", format: "pem" }),
    publicKey: key.publicKey
  };
}

function baseEnv(keys, extra = {}) {
  return {
    SSC_COORDINATOR_URL: "https://ssc.example.test",
    SSC_WORKER_ID: "worker-seed-brain-01",
    SSC_WORKER_PRIVATE_KEY_PEM: keys.privateKeyPem,
    ...extra
  };
}

function makeFetch(respond, calls) {
  return async (url, init) => {
    const parsed = new URL(url);
    calls.push({ url: parsed, init });
    return new Response(JSON.stringify(respond(parsed, init)), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  };
}

test("claim preserves Seed Brain response shape but pulls only from signed SSC endpoint", async () => {
  const keys = pair();
  const calls = [];
  const bridge = await createSscWorkerBridge(baseEnv(keys), {
    now: () => Date.parse("2026-12-24T04:00:00.000Z"),
    nonceFactory: () => "nonce-value-000000000000001",
    fetchImpl: makeFetch(() => ({
      task: {
        id: "ssc-task-001",
        projectId: "ssc-ai-workers",
        title: "Inspect compatibility",
        description: "Review the bridge.",
        objective: "Inspect compatibility",
        acceptanceCriteria: ["Return evidence."],
        allowedTools: ["read", "search", "test"],
        prohibitedActions: ["merge", "deploy", "publish", "secrets", "unpause"],
        requiredDataScopes: ["project"],
        taskKind: "research",
        workspaceType: "agent",
        requiredCapability: "research",
        slotId: "ws-agent-01",
        modelId: "model-01",
        sourceRevision: "0123456789abcdef0123456789abcdef01234567"
      },
      runner: { image: "registry.example/worker@sha256:" + "a".repeat(64), imageDigest: "sha256:" + "a".repeat(64) },
      lease: {
        id: "lease-001",
        token: "l".repeat(48),
        generation: 2,
        expiresAt: "2026-12-24T04:15:00.000Z",
        runId: "run-001",
        attempt: 1
      }
    }), calls)
  });

  const result = await bridge.claim({ role: "ALL", node: "caller-supplied-node" });
  assert.equal(calls[0].url.pathname, "/api/worker/pull");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers["x-ssc-worker-id"], "worker-seed-brain-01");
  assert.equal(JSON.parse(calls[0].init.body).role, undefined);
  assert.equal(result.status, "CLAIMED");
  assert.equal(result.task.id, "ssc-task-001");
  assert.equal(result.task.category_tag, "GENERAL");
  assert.equal(result.task.status, "LOCKED");
  assert.equal(result.task.worker_node, "worker-seed-brain-01");
  assert.equal(result.lease.id, "lease-001");
  assert.equal(result.lease.token, "l".repeat(48));
  assert.equal(result.runner.imageDigest, "sha256:" + "a".repeat(64));

  const signature = Buffer.from(calls[0].init.headers["x-ssc-worker-signature"].replace(/-/g, "+").replace(/_/g, "/"), "base64");
  const canonical = [
    "SSC-WORKER-REQUEST-V1",
    "POST",
    "/api/worker/pull",
    calls[0].init.headers["x-ssc-worker-timestamp"],
    calls[0].init.headers["x-ssc-worker-nonce"],
    createHash("sha256").update(calls[0].init.body).digest("hex")
  ].join("\n");
  assert.equal(verify(null, Buffer.from(canonical), keys.publicKey, signature), true);
});

test("claim returns IDLE without creating a local blackboard record when SSC has no task", async () => {
  const keys = pair();
  const calls = [];
  const bridge = await createSscWorkerBridge(baseEnv(keys), {
    fetchImpl: makeFetch(() => ({ task: null, blocked: false, reason: "no_eligible_task" }), calls)
  });
  const result = await bridge.claim();
  assert.deepEqual(result, { status: "IDLE", task: null, reason: "no_eligible_task" });
  assert.equal(calls.length, 1);
});

test("heartbeat delegates lease ID, token and generation to canonical SSC", async () => {
  const keys = pair();
  const calls = [];
  const bridge = await createSscWorkerBridge(baseEnv(keys), {
    fetchImpl: makeFetch(() => ({
      workerId: "worker-seed-brain-01",
      heartbeatAt: "2026-12-24T04:01:00.000Z",
      status: "online",
      lease: { id: "lease-001", generation: 2, expiresAt: "2026-12-24T04:16:00.000Z" }
    }), calls)
  });
  const result = await bridge.heartbeat({
    taskId: "ssc-task-001",
    lease: { id: "lease-001", token: "l".repeat(48), generation: 2 }
  });
  assert.equal(calls[0].url.pathname, "/api/worker/heartbeat");
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    taskId: "ssc-task-001", leaseId: "lease-001", leaseToken: "l".repeat(48), leaseGeneration: 2
  });
  assert.equal(result.status, "ALIVE");
  assert.equal(result.taskId, "ssc-task-001");
});

test("completion preserves RECORDED response while canonical task awaits review", async () => {
  const keys = pair();
  const calls = [];
  const bridge = await createSscWorkerBridge(baseEnv(keys), {
    fetchImpl: makeFetch(() => ({
      taskId: "ssc-task-001",
      status: "awaiting_review",
      reviewStatus: "pending",
      evidenceId: "evidence-001"
    }), calls)
  });
  const result = await bridge.complete({
    taskId: "ssc-task-001",
    lease: { id: "lease-001", token: "l".repeat(48), generation: 2, runId: "run-001" },
    result: { summary: "Compatibility verified.", evidence_type: "test_report", evidence: { passed: 22, failed: 0 } }
  });
  assert.equal(calls[0].url.pathname, "/api/worker/complete");
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    taskId: "ssc-task-001", leaseId: "lease-001", leaseToken: "l".repeat(48),
    leaseGeneration: 2, runId: "run-001", evidenceType: "test_report",
    summary: "Compatibility verified.", evidence: { passed: 22, failed: 0 }
  });
  assert.equal(result.status, "RECORDED");
  assert.equal(result.canonicalStatus, "awaiting_review");
  assert.equal(result.reviewStatus, "pending");
  assert.equal(result.approved, false);
});

test("completion fails closed without a canonical lease and rejects auto-chain", async () => {
  const keys = pair();
  const calls = [];
  const bridge = await createSscWorkerBridge(baseEnv(keys), { fetchImpl: makeFetch(() => ({}), calls) });
  await assert.rejects(bridge.complete({ taskId: "ssc-task-001", result: { summary: "x", evidence: {} } }), /lease_required/);
  await assert.rejects(bridge.complete({
    taskId: "ssc-task-001",
    lease: { id: "lease-001", token: "l".repeat(48), generation: 2, runId: "run-001" },
    result: { summary: "x", evidence: {} },
    nextCategory: "GENERAL"
  }), /next_category_not_supported/);
  assert.equal(calls.length, 0);
});

test("dispatch without A2A Access identity returns a local proposal and performs no network call", async () => {
  const keys = pair();
  const calls = [];
  const bridge = await createSscWorkerBridge(baseEnv(keys), { fetchImpl: makeFetch(() => ({}), calls) });
  const result = await bridge.dispatch({
    sourceTaskId: "brain-task-001",
    sourceRevision: "0123456789abcdef0123456789abcdef01234567",
    category: "GENERAL",
    payload: { title: "Research task", description: "Collect evidence." }
  });
  assert.equal(result.status, "PENDING_APPROVAL");
  assert.equal(result.persisted, false);
  assert.equal(result.requiresHumanApproval, true);
  assert.equal(result.autoDispatch, false);
  assert.equal(calls.length, 0);
});

test("dispatch persists a complete execution contract through the canonical task API", async () => {
  const keys = pair();
  const calls = [];
  const bridge = await createSscWorkerBridge(baseEnv(keys, { SSC_TASK_API_ACCESS_JWT: "header.payload.signature" }), {
    fetchImpl: makeFetch(() => ({
      task_id: "ssc-a2a-task-001",
      status: "pending_approval",
      worker_execution: true,
      required_capability: "engineering",
      source_revision: "0123456789abcdef0123456789abcdef01234567"
    }), calls)
  });
  const result = await bridge.dispatch({
    sourceTaskId: "brain-task-002",
    sourceRevision: "0123456789abcdef0123456789abcdef01234567",
    category: "SWE_PATCH",
    payload: { title: "Test repair", description: "Fix the regression." },
    requestedTools: ["read", "search", "test"]
  });
  assert.equal(calls[0].url.pathname, "/api/tasks");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers["cf-access-jwt-assertion"], "header.payload.signature");
  assert.ok(calls[0].init.headers["idempotency-key"].startsWith("seed-brain-"));
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.project_id, "ssc-ai-workers");
  assert.equal(body.assigned_agent, "protocols");
  assert.equal(body.task_kind, "standard");
  assert.equal(body.execution.workspace_type, "agent");
  assert.equal(body.execution.required_capability, "engineering");
  assert.equal(body.execution.source_revision, "0123456789abcdef0123456789abcdef01234567");
  assert.deepEqual(body.execution.allowed_tools, ["read", "search", "test"]);
  assert.deepEqual(body.execution.required_data_scopes, ["public"]);
  assert.deepEqual(body.execution.prohibited_actions, ["merge", "deploy", "publish", "secrets", "unpause"]);
  assert.equal(result.status, "PENDING_APPROVAL");
  assert.equal(result.taskId, "ssc-a2a-task-001");
  assert.equal(result.canonicalStatus, "pending_approval");
  assert.equal(result.requiresHumanApproval, true);
  assert.equal(result.autoDispatch, false);
  assert.equal(result.persisted, true);
});

test("dispatch idempotent replay verifies the existing task execution metadata", async () => {
  const keys = pair();
  const calls = [];
  const bridge = await createSscWorkerBridge(baseEnv(keys, { SSC_TASK_API_ACCESS_JWT: "header.payload.signature" }), {
    fetchImpl: makeFetch((url, init) => {
      if (init.method === "POST") return {
        task_id: "ssc-a2a-task-replay", status: "pending_approval"
      };
      return {
        tasks: [{
          task_id: "ssc-a2a-task-replay",
          status: "pending_approval",
          workspace_type: "agent",
          required_capability: "research",
          source_revision: "0123456789abcdef0123456789abcdef01234567",
          success_criteria: "Return a concise result summary."
        }]
      };
    }, calls)
  });
  const result = await bridge.dispatch({
    sourceTaskId: "brain-task-replay",
    sourceRevision: "0123456789abcdef0123456789abcdef01234567",
    category: "GENERAL",
    payload: { title: "Replay research", description: "Check idempotent replay." }
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url.pathname, "/api/tasks");
  assert.equal(calls[1].url.pathname, "/api/tasks");
  assert.equal(calls[1].url.searchParams.get("project_id"), "ssc-ai-workers");
  assert.equal(result.taskId, "ssc-a2a-task-replay");
  assert.equal(result.persisted, true);
});

test("completion accepts evidence exactly at the canonical 20 KiB limit", async () => {
  const keys = pair();
  const calls = [];
  const bridge = await createSscWorkerBridge(baseEnv(keys), {
    fetchImpl: makeFetch(() => ({
      taskId: "ssc-task-001", status: "awaiting_review", reviewStatus: "pending", evidenceId: "evidence-boundary"
    }), calls)
  });
  const lease = { id: "lease-001", token: "l".repeat(48), generation: 2, runId: "run-001" };
  const prefixBytes = new TextEncoder().encode(JSON.stringify({ data: "" })).byteLength;
  const evidence = { data: "x".repeat(20 * 1024 - prefixBytes) };
  assert.equal(new TextEncoder().encode(JSON.stringify(evidence)).byteLength, 20 * 1024);
  const result = await bridge.complete({
    taskId: "ssc-task-001", lease,
    result: { summary: "boundary", evidence_type: "test_report", evidence }
  });
  assert.equal(result.status, "RECORDED");
  assert.equal(calls.length, 1);
});

test("completion rejects evidence above the canonical 20 KiB limit before network I/O", async () => {
  const keys = pair();
  const calls = [];
  const bridge = await createSscWorkerBridge(baseEnv(keys), { fetchImpl: makeFetch(() => ({}), calls) });
  const lease = { id: "lease-001", token: "l".repeat(48), generation: 2, runId: "run-001" };
  const evidence = { data: "x".repeat(20 * 1024) };
  await assert.rejects(bridge.complete({
    taskId: "ssc-task-001", lease,
    result: { summary: "oversized", evidence_type: "test_report", evidence }
  }), /evidence_too_large/);
  assert.equal(calls.length, 0);
});

test("unsupported categories and missing source revisions are rejected without provider calls", async () => {
  const keys = pair();
  const calls = [];
  const bridge = await createSscWorkerBridge(baseEnv(keys), { fetchImpl: makeFetch(() => ({}), calls) });
  await assert.rejects(bridge.dispatch({
    sourceTaskId: "brain-task-003",
    sourceRevision: "0123456789abcdef0123456789abcdef01234567",
    category: "SELF_MODIFY",
    payload: { title: "Self modify", description: "not allowed" }
  }), /category_not_allowed/);
  await assert.rejects(bridge.dispatch({
    sourceTaskId: "brain-task-004",
    category: "GENERAL",
    payload: { title: "Missing revision", description: "no pinned SHA" }
  }), /source_revision_required/);
  assert.equal(calls.length, 0);
});

test("bridge refuses incomplete worker configuration", async () => {
  await assert.rejects(createSscWorkerBridge({}), /ssc_worker_configuration_required/);
});

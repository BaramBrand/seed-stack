import test from "node:test";
import assert from "node:assert/strict";
import worker from "./index.js";
import { sha256Hex } from "./orchestrator.js";

function request(path = "/", token) {
  const headers = {};
  if (token !== undefined) headers.Authorization = `Bearer ${token}`;
  return new Request(`https://seed-edge-brain.test${path}`, { headers });
}

function context() {
  return { waitUntil() {} };
}

test("missing MASTER_TOKEN fails closed even for the literal Bearer undefined value", async () => {
  const response = await worker.fetch(request("/", "undefined"), {}, context());
  assert.equal(response.status, 401);
});

test("missing Authorization header is rejected", async () => {
  const response = await worker.fetch(request("/health"), { MASTER_TOKEN: "x".repeat(40) }, context());
  assert.equal(response.status, 401);
});

test("short configured secrets are rejected", async () => {
  const response = await worker.fetch(request("/", "short"), { MASTER_TOKEN: "short" }, context());
  assert.equal(response.status, 401);
});

test("a valid configured token reaches the Worker handler", async () => {
  const token = "a".repeat(40);
  const response = await worker.fetch(request("/", token), { MASTER_TOKEN: token }, context());
  assert.equal(response.status, 200);
  assert.match(await response.text(), /Seed Edge Brain Active/);
});

const MASTER_TOKEN = "m".repeat(40);
const INTEGRATION_TOKEN = "i".repeat(48);
const LEASE_TOKEN = "l".repeat(48);
const RUN_ID = "run-12345678";

async function makeHeartbeatEnv({ projectId = "pcg", leaseExpiresAt, leaseGeneration = 3 } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const integrationHash = await sha256Hex(INTEGRATION_TOKEN);
  const leaseHash = await sha256Hex(LEASE_TOKEN);
  const calls = { first: [], run: [], batch: 0 };

  const integration = {
    integration_id: "github-pcg-runner",
    provider: "github",
    project_scopes_json: JSON.stringify(["pcg"]),
    capabilities_json: JSON.stringify(["repository_audit"]),
    status: "active",
  };

  const run = {
    status: "running",
    lease_token_sha256: leaseHash,
    lease_generation: leaseGeneration,
    lease_expires_at: leaseExpiresAt ?? now + 300,
  };

  const db = {
    prepare(sql) {
      return {
        bind(...values) {
          return {
            async first() {
              calls.first.push({ sql, values });
              if (sql.includes("FROM integrations WHERE token_sha256 = ?")) {
                assert.equal(values[0], integrationHash);
                return integration;
              }
              if (sql.includes("SELECT project_id FROM orchestrator_runs")) {
                return { project_id: projectId };
              }
              if (sql.includes("SELECT status, lease_token_sha256")) {
                return run;
              }
              throw new Error("unexpected_first_query");
            },
            async run() {
              calls.run.push({ sql, values });
              return { meta: { changes: 1 } };
            },
          };
        },
      };
    },
    async batch(statements) {
      calls.batch += 1;
      assert.equal(statements.length, 2);
      return [];
    },
  };

  return { DB: db, MASTER_TOKEN, calls };
}

function heartbeatRequest(method = "POST", token = INTEGRATION_TOKEN, leaseToken = LEASE_TOKEN, leaseGeneration = 3) {
  return new Request("https://seed-edge-brain.test/runs/heartbeat", {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: method === "POST" ? JSON.stringify({
      run_id: RUN_ID,
      lease_token: leaseToken,
      lease_generation: leaseGeneration,
    }) : undefined,
  });
}

test("project-scoped integration token can renew its own active run lease", async () => {
  const env = await makeHeartbeatEnv();
  const response = await worker.fetch(heartbeatRequest(), env, context());
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.run_id, RUN_ID);
  assert.equal(body.lease_generation, 3);
  assert.equal(typeof body.lease_expires_at, "number");
  assert.equal(env.calls.run.length, 1);
  assert.equal(env.calls.batch, 1);
});

test("project-scoped integration token cannot heartbeat a run owned by another project", async () => {
  const env = await makeHeartbeatEnv({ projectId: "ssc-ai-workers" });
  const response = await worker.fetch(heartbeatRequest(), env, context());
  const body = await response.json();

  assert.equal(response.status, 403);
  assert.equal(body.error, "integration_project_scope_mismatch");
  assert.equal(env.calls.run.length, 0);
  assert.equal(env.calls.batch, 0);
});

test("integration credentials cannot access admin-only review routes", async () => {
  const env = await makeHeartbeatEnv();
  const req = new Request("https://seed-edge-brain.test/runs/review", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${INTEGRATION_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      run_id: RUN_ID,
      decision: "accept",
      reviewed_by: "integration",
      approval_id: "not-a-human-approval",
    }),
  });

  const response = await worker.fetch(req, env, context());
  assert.equal(response.status, 401);
  assert.equal(env.calls.first.length, 0);
});

test("integration credentials are accepted only for POST lifecycle routes", async () => {
  const env = await makeHeartbeatEnv();
  const response = await worker.fetch(heartbeatRequest("GET"), env, context());

  assert.equal(response.status, 401);
  assert.equal(env.calls.first.length, 0);
});


test("unknown integration token cannot reach the heartbeat database path", async () => {
  const env = await makeHeartbeatEnv();
  const response = await worker.fetch(heartbeatRequest("POST", "z".repeat(48)), env, context());

  assert.equal(response.status, 401);
  assert.equal(env.calls.first.length, 1);
  assert.equal(env.calls.run.length, 0);
  assert.equal(env.calls.batch, 0);
});

test("heartbeat rejects a mismatched lease token without renewing the lease", async () => {
  const env = await makeHeartbeatEnv();
  const response = await worker.fetch(heartbeatRequest("POST", INTEGRATION_TOKEN, "x".repeat(48)), env, context());
  const body = await response.json();

  assert.equal(response.status, 401);
  assert.equal(body.error, "run_lease_token_invalid");
  assert.equal(env.calls.run.length, 0);
  assert.equal(env.calls.batch, 0);
});

test("heartbeat rejects an expired lease without renewing it", async () => {
  const env = await makeHeartbeatEnv({ leaseExpiresAt: Math.floor(Date.now() / 1000) - 1 });
  const response = await worker.fetch(heartbeatRequest(), env, context());
  const body = await response.json();

  assert.equal(response.status, 409);
  assert.equal(body.error, "run_lease_expired");
  assert.equal(env.calls.run.length, 0);
  assert.equal(env.calls.batch, 0);
});

test("heartbeat rejects a stale lease generation without renewing it", async () => {
  const env = await makeHeartbeatEnv({ leaseGeneration: 2 });
  const response = await worker.fetch(heartbeatRequest(), env, context());
  const body = await response.json();

  assert.equal(response.status, 409);
  assert.equal(body.error, "lease_generation_invalid");
  assert.equal(env.calls.run.length, 0);
  assert.equal(env.calls.batch, 0);
});

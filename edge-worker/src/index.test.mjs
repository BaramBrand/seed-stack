import test from "node:test";
import assert from "node:assert/strict";
import worker from "./index.js";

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

test("SSC compatibility namespace requires the existing MASTER_TOKEN gate", async () => {
  const response = await worker.fetch(request("/ssc/claim"), { MASTER_TOKEN: "m".repeat(40), SSC_COMPAT_ENABLED: "true" }, context());
  assert.equal(response.status, 401);
});

test("SSC compatibility namespace is disabled unless explicitly enabled", async () => {
  const token = "b".repeat(40);
  const response = await worker.fetch(request("/ssc/claim", token), { MASTER_TOKEN: token }, context());
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error, "ssc_compatibility_disabled");
});

test("enabled SSC compatibility namespace fails closed until its canonical worker identity is configured", async () => {
  const token = "c".repeat(40);
  const response = await worker.fetch(request("/ssc/claim", token), {
    MASTER_TOKEN: token,
    SSC_COMPAT_ENABLED: "true"
  }, context());
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error, "ssc_worker_configuration_required");
});

test("enabled SSC compatibility namespace reports missing worker identity as service unavailable", async () => {
  const token = "d".repeat(40);
  const response = await worker.fetch(request("/ssc/claim", token), {
    MASTER_TOKEN: token,
    SSC_COMPAT_ENABLED: "true",
    SSC_COORDINATOR_URL: "https://ssc.example.test"
  }, context());
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error, "ssc_worker_identity_not_configured");
});

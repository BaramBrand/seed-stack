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

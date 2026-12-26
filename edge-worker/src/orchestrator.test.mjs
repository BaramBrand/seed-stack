import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeAutoDispatchInput,
  rankRoleMatches,
  normalizeIntegrationRegistration,
  resolveProviderDispatch,
  validateCompletionPayload,
  validateHeartbeatPayload,
  buildProjectResultFilter,
  sanitizeApprovedSummary,
} from "./orchestrator.js";

test("auto-dispatch accepts only a bounded prompt and an explicit project scope", () => {
  assert.deepEqual(
    normalizeAutoDispatchInput({
      prompt: "  Review the task router and produce a test plan.  ",
      project_id: "pcg",
      topK: 4,
      idempotency_key: "pcg-router-review-001",
    }),
    {
      prompt: "Review the task router and produce a test plan.",
      project_id: "pcg",
      topK: 4,
      idempotency_key: "pcg-router-review-001",
    },
  );
});

test("auto-dispatch rejects an unknown project and an unbounded topK", () => {
  assert.throws(() => normalizeAutoDispatchInput({
    prompt: "Review the task router and produce a test plan.",
    project_id: "another-project",
  }), /project_scope_invalid/);
  assert.throws(() => normalizeAutoDispatchInput({
    prompt: "Review the task router and produce a test plan.",
    project_id: "pcg",
    topK: 500,
  }), /top_k_invalid/);
});

test("semantic matches are reconciled to current D1 roles and ranked by score", () => {
  const roles = [
    { role_id: "security_auditor", domain: "security", display_name: "Security Auditor" },
    { role_id: "backend_engineer", domain: "engineering", display_name: "Backend Engineer" },
  ];
  const matches = [
    { id: "role:deleted_role", score: 0.99, metadata: { role_id: "deleted_role" } },
    { id: "role:backend_engineer", score: 0.71, metadata: { role_id: "backend_engineer" } },
    { id: "role:security_auditor", score: 0.89, metadata: { role_id: "security_auditor" } },
    { id: "role:backend_engineer", score: 0.60, metadata: { role_id: "backend_engineer" } },
  ];
  assert.deepEqual(rankRoleMatches(matches, roles, 3), [
    { role_id: "security_auditor", domain: "security", display_name: "Security Auditor", score: 0.89 },
    { role_id: "backend_engineer", domain: "engineering", display_name: "Backend Engineer", score: 0.71 },
  ]);
});

test("integration registration requires a hash, explicit project scope and supported provider", () => {
  assert.deepEqual(normalizeIntegrationRegistration({
    integration_id: "github-pcg-runner",
    provider: "github",
    token_sha256: "a".repeat(64),
    project_scopes: ["pcg"],
    capabilities: ["repository_audit"],
  }), {
    integration_id: "github-pcg-runner",
    provider: "github",
    token_sha256: "a".repeat(64),
    project_scopes: ["pcg"],
    capabilities: ["repository_audit"],
  });
  assert.throws(() => normalizeIntegrationRegistration({
    integration_id: "github-pcg-runner",
    provider: "github",
    token_sha256: "not-a-hash",
    project_scopes: ["pcg"],
    capabilities: ["repository_audit"],
  }), /integration_token_hash_invalid/);
  assert.throws(() => normalizeIntegrationRegistration({
    integration_id: "github-pcg-runner",
    provider: "github",
    token_sha256: "a".repeat(64),
    project_scopes: ["pcg", "ssc-ai-workers"],
    capabilities: ["repository_audit"],
  }), /integration_scope_invalid/);
});

test("GitHub dispatch target is fixed to the GitHub API and requires configured owner repo", () => {
  assert.deepEqual(resolveProviderDispatch("github", {
    GH_REPO: "BaramBrand/seed-stack",
    GH_TOKEN: "ghp_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
  }), {
    mode: "webhook",
    url: "https://api.github.com/repos/BaramBrand/seed-stack/dispatches",
    method: "POST",
    authHeader: "Bearer ghp_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
  });
  assert.throws(() => resolveProviderDispatch("github", {
    GH_REPO: "evil.example/steal",
    GH_TOKEN: "ghp_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
  }), /github_repository_invalid/);
});

test("GitLab and Hugging Face targets reject arbitrary hosts; Kaggle and Colab poll", () => {
  assert.throws(() => resolveProviderDispatch("gitlab", {
    GITLAB_TRIGGER_URL: "https://attacker.example/trigger",
    GITLAB_TRIGGER_TOKEN: "ghp_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
  }), /gitlab_trigger_url_invalid/);
  assert.throws(() => resolveProviderDispatch("huggingface", {
    HF_SPACE_EXECUTE_URL: "https://attacker.example/execute",
    HF_SPACE_API_TOKEN: "ghp_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
  }), /huggingface_execute_url_invalid/);
  assert.deepEqual(resolveProviderDispatch("kaggle", {}), { mode: "poll" });
  assert.deepEqual(resolveProviderDispatch("huggingface", {
    HF_SPACE_EXECUTE_URL: "https://seed-brain.hf.space/execute",
    HF_SPACE_WEBHOOK_TOKEN: "hf_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
  }), {
    mode: "webhook",
    url: "https://seed-brain.hf.space/execute",
    method: "POST",
    authHeader: "Bearer hf_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
  });
  assert.deepEqual(resolveProviderDispatch("colab", {}), { mode: "poll" });
});

test("completion callback requires an unexpired lease token and bounded output", () => {
  assert.deepEqual(validateCompletionPayload({
    run_id: "run-12345678",
    lease_token: "l".repeat(40),
    output: { summary: "Tests passed", tests_passed: 12, tests_failed: 0 },
    artifact_url: "https://example.org/artifacts/run-12345678.json",
  }), {
    run_id: "run-12345678",
    lease_token: "l".repeat(40),
    output: { summary: "Tests passed", tests_passed: 12, tests_failed: 0 },
    artifact_url: "https://example.org/artifacts/run-12345678.json",
  });
  assert.throws(() => validateCompletionPayload({
    run_id: "run-12345678",
    lease_token: "short",
    output: { summary: "Tests passed" },
  }), /lease_token_invalid/);
  assert.throws(() => validateCompletionPayload({
    run_id: "run-12345678",
    lease_token: "l".repeat(40),
    output: { summary: "Tests passed" },
    artifact_url: "javascript:alert(1)",
  }), /artifact_url_invalid/);
});

test("heartbeat payload requires a valid run id, unexpired-lease token shape and generation", () => {
  assert.deepEqual(validateHeartbeatPayload({
    run_id: "run-12345678",
    lease_token: "l".repeat(40),
    lease_generation: 2,
  }), {
    run_id: "run-12345678",
    lease_token: "l".repeat(40),
    lease_generation: 2,
  });
  assert.throws(() => validateHeartbeatPayload({
    run_id: "run-12345678",
    lease_token: "short",
    lease_generation: 2,
  }), /lease_token_invalid/);
  assert.throws(() => validateHeartbeatPayload({
    run_id: "run-12345678",
    lease_token: "l".repeat(40),
    lease_generation: 0,
  }), /lease_generation_invalid/);
});

test("project memory filter is restricted to the authenticated project", () => {
  assert.equal(
    buildProjectResultFilter("pcg"),
    "type = 'run_result' AND project_id = 'pcg'",
  );
  assert.throws(() => buildProjectResultFilter("pcg' OR project_id = 'ssc-ai-workers"), /project_scope_invalid/);
});

test("approved run summaries are bounded and redact common bearer/API token forms", () => {
  const summary = sanitizeApprovedSummary(
    "Tests passed. Authorization: Bearer " + "x".repeat(40) +
    " and github token ghp_" + "a".repeat(35),
  );
  assert.ok(summary.length <= 2000);
  assert.ok(!summary.includes("x".repeat(40)));
  assert.ok(!summary.includes("ghp_" + "a".repeat(35)));
  assert.match(summary, /\[REDACTED\]/);
});

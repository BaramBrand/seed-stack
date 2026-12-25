# Seed Edge Brain Orchestration Integration v1 — 2026-12-25

## Scope and current truth

This design connects the existing `seed-edge-brain` Worker, `blackboard_db`, `QUOTA_KV`, and the existing Upstash Hybrid Vector index. It adds an approval-gated orchestration protocol; it does not replace the existing worker or create a second project.

Read-only account verification on 2026-12-25 found:

- Cloudflare Worker `seed-edge-brain` deployed; D1 binding `DB` points to `blackboard_db`; KV binding `QUOTA_KV` is present; existing scheduled triggers remain configured.
- `blackboard_db`: 36 workspaces, 18 pairs, 290 `agent_roles`.
- Each pair has `_a` and `_b` workspaces, with primary/partner role identifiers in metadata. `lane_type` identifies the operational domain, not project authorization.
- `agent_runs`: 0 rows; `blackboard_events`: 0 rows at audit time.
- Upstash index `Seed-semantic-memory`: free Hybrid index, 768 dimensions, 2 vectors at audit time, not 290. Upstash reported monthly cost $0 at that reading.
- The Cloudflare Worker has existing secret names `MASTER_TOKEN`, `GEMINI_KEY`, `UPSTASH_VECTOR_REST_URL`, `UPSTASH_VECTOR_REST_TOKEN`, `GH_TOKEN`, and `GH_REPO`. Secret values were not read or copied. GitLab and Hugging Face dispatch variables were not observed.

**Important:** A pair of workspaces is not, by itself, a project permission boundary. The new `workspace_project_bindings` table provides explicit, project-specific assignments for primary and verifier workspaces. It starts empty and disabled.

## State machine

`awaiting_approval → queued → running → awaiting_review → completed | rejected`

A lease expiry returns a `running` task to `queued`; the lease token is invalidated. A result callback never marks work as approved or deployable. All results enter `awaiting_review`, and a human review endpoint records acceptance or rejection.

## New routes

All administrative routes continue to require the Worker admin `MASTER_TOKEN`. External integrations use their own unique token, stored in D1 only as SHA-256; never distribute `MASTER_TOKEN` to a runner.

| Route | Purpose | Authorization / effect |
|---|---|---|
| `POST /swarm/auto-dispatch` | Embed a prompt, query hybrid role memory, reconcile matches with live D1 roles and create a proposal | Admin; creates `awaiting_approval`, never dispatches |
| `POST /integrations/register` | Register provider, one project scope, capability list and token hash | Admin; creates pending integration |
| `POST /integrations/approve` | Approve a pending integration | Admin plus named approval receipt |
| `POST /workspaces/bind` | Bind one active workspace to one project as primary or verifier | Admin; enabled binding requires approval metadata |
| `POST /runs/approve` | Choose one suggested specialist and an enabled primary/verifier pair in the same pair/domain | Admin; moves proposal to queued |
| `POST /dispatch/webhook` | Trigger an approved queued run on GitHub, GitLab or an owner-configured Hugging Face Space | Admin; idempotent outbox |
| `POST /runs/claim` | Claim the next task for the integration's single project scope | Per-integration bearer token; returns one-time lease token |
| `POST /runs/complete` | Submit output under the current lease | Per-integration token plus lease token; records awaiting-review receipt |
| `POST /runs/review` | Accept or reject a result | Admin plus reviewer and approval identifiers |

The integration identity is restricted to **exactly one** project. Create separate identities for `ssc-ai-workers`, `pcg`, `oracle-initiative`, and `revenue_foundry`; do not register a cross-project token.

## Provider routing

- **GitHub Actions:** `repository_dispatch` event type `seed_edge_task`. Only run ID, integration ID, project ID and Edge URL are sent in the event. The action then claims the task from the Worker using its project-specific `EDGE_INTEGRATION_TOKEN` secret. It does not receive the prompt in the webhook body.
- **GitLab CI:** project pipeline trigger URL must be on `gitlab.com` and match the fixed trigger endpoint path. The trigger token stays in the Worker secret store. The GitLab job claims through the integration token.
- **Hugging Face Spaces:** owner-configured HTTPS endpoint must be a `*.hf.space/execute` URL. Use a separate `HF_SPACE_WEBHOOK_TOKEN` for the Space endpoint. The Space's integration token remains a distinct project-scoped credential for claim and callback.
- **Kaggle and Google Colab:** no inbound webhook is assumed. These workers poll `POST /runs/claim` using a project-specific integration token.
- **Firebase:** frontend state, static hosting and optional display synchronization only. It is not treated as a compute worker or as a substitute for a Cloud Functions runtime.

Provider targets are fixed/validated to reduce SSRF. Arbitrary callback URLs supplied by prompts or task payloads are not accepted as dispatch destinations.

## Provisioning credentials without sharing them

Generate one random token per external integration on the owner's own device. Do not paste token values into ChatGPT, source control, task prompts or public issues.

Example local commands:

```bash
# Generate a unique 256-bit integration token locally.
EDGE_INTEGRATION_TOKEN="$(openssl rand -hex 32)"

# Store the raw token only in the matching provider's protected secret store.
# Send only this digest to the authenticated /integrations/register admin route.
TOKEN_SHA256="$(printf %s "$EDGE_INTEGRATION_TOKEN" | sha256sum | cut -d' ' -f1)"
printf '%s\n' "$TOKEN_SHA256"
```

Register with `integration_id`, `provider`, `token_sha256`, exactly one `project_scopes` item, and narrowly scoped `capabilities`. The integration is pending until explicitly approved. Put the raw token in the matching repository/Space/notebook secret as `EDGE_INTEGRATION_TOKEN`. Never use `MASTER_TOKEN` as an external runner token.

GitHub dispatch needs a repository-scoped GitHub credential in Worker secrets; prefer a fine-grained token restricted to the one target repository and required dispatch permission. The existing names `GH_REPO` and `GH_TOKEN` were observed, but their values and permissions were not inspected. GitLab and Hugging Face require owner-configured secrets before their adapters can dispatch.

## Workspace binding procedure

For a given project and role domain:

1. Select an existing pair whose two workspaces share the same `pair_id` and `lane_type`.
2. Bind one workspace as `primary` and its partner as `verifier` for that project.
3. Enable each binding only with the owner's approval ID and reviewer identity.
4. Approve a run only when the role domain matches the pair's `lane_type` and the integration carries that exact project scope.

No project bindings are pre-seeded by this migration. This prevents the existing shared 36-workspace catalogue from silently becoming a common cross-project permission pool.

## Semantic role indexing

The current vector index had only 2 vectors at audit time. `/swarm/auto-dispatch` deliberately returns `role_index_not_ready` when current role matches cannot be reconciled to `agent_roles`. It does not fall back to invented matches.

The existing `POST /memory/index-roles` endpoint supports batches up to 50. Once the Worker source is deployed and the owner's no-charge embedding quota is confirmed, index offsets 0, 50, 100, 150, 200 and 250. Verify the resulting Upstash vector count and sample role IDs before enabling semantic routing. Do not add paid fallback, subscription, compute or credit usage.

## Migration and deployment

This branch adds `edge-worker/migrations/0001_orchestrator.sql` and registers `migrations_dir = "migrations"` in Wrangler configuration.

The migration is **not applied** by this branch and is **not auto-applied** by the deployment workflow. Before any live deployment, review and apply it manually to the intended database using the existing Wrangler project context:

```bash
cd edge-worker
npx wrangler d1 migrations apply blackboard_db --remote
```

Take a current backup, verify the migration target ID equals `077c254e-3e20-4a35-beda-944873aa93e5`, inspect `d1_migrations`, and verify the new tables are present before publishing the Worker code. Do not apply this migration to SSC Main's `a2a_workspace_registry`.

No public deployment, migration, queue activation, worker enrollment, workspace binding, dispatch, token write, or merge is part of this feature branch.

## Remaining verification

- Run the new Node contract tests and Worker syntax checks in CI.
- Add negative tests for project scope mismatch, wrong pair/domain, wrong integration, stale lease, duplicate completion and idempotent webhook dispatch.
- Apply the migration only after owner approval and database backup/restore check.
- Index the 290 roles within the existing free quota and verify count.
- Register one integration for one project, approve it, bind one pair, run one bounded canary task, and verify its hash/receipt in D1.
- Repeat for GitLab/HF only after their owner-controlled credentials and endpoints are configured.
- Build notebook polling samples for Kaggle/Colab; do not assume incoming webhooks exist.
- Keep Firebase as frontend synchronization only.
- Reconcile the legacy `swarm-hub` scripts and workflow: they currently call `/claim`, `/infer`, `/complete` and use `MASTER_TOKEN`; those routes are not present in the current `edge-worker/src/index.js`. Do not rely on that legacy workflow until it is migrated to the per-integration protocol.

## Cost and safety boundary

No paid provider fallback, paid crawler, external GPU, subscription, credit purchase or billing change is included. The feature adds no per-task zero-dollar runtime gate. Provider quotas remain the owner's existing account settings. No production activation is implied by source changes or green CI.

## Explicit indexing operation

The current Upstash Vector index has only two vectors while D1 has 290 specialist roles. After the Worker update and only after confirming the owner's existing embedding quota is available without charge, the owner can index the catalogue from a trusted local shell:

```bash
cd edge-worker
python3 scripts/index_roles.py --dry-run
EDGE_BRAIN_URL="https://seed-edge-brain.baramhomeless2nd.workers.dev" \
MASTER_TOKEN="$MASTER_TOKEN" \
python3 scripts/index_roles.py --batch-size 50
```

The script is opt-in only, does not run in CI or cron, and sends batches through the existing `POST /memory/index-roles` endpoint. It prints only batch counts and offsets. Do not paste the token into chat, source files or notebook output. After indexing, verify Upstash `vectorCount` and fetch several known `role:<role_id>` entries before relying on semantic routing. The current feature branch does not execute this script and the live index remains at two vectors until an owner explicitly runs it.


## Integration implementation update — 2026-12-25

### Current source additions
- `edge-worker/src/orchestrator.js`: bounded request validation, current-role reconciliation, project-scoped integration registration, provider target allowlists, lease/completion validation and SHA-256 helpers.
- `edge-worker/migrations/0001_orchestrator.sql`: proposal-only schema for workspace-project bindings, per-project integrations, orchestrator runs and dispatch outbox. Not applied.
- `edge-worker/src/index.js`: approval-gated `/swarm/auto-dispatch`, integration registration/approval, disabled-by-default project workspace bindings, `/runs/approve`, provider dispatch, project-scoped `/runs/claim`, lease `/runs/heartbeat`, `/runs/complete` and `/runs/review`.
- Legacy `POST /swarm/dispatch` now returns HTTP 410. That legacy route had no explicit project scope or approval receipt and could execute directly. Use the new proposal → approval → dispatch sequence.
- Semantic suggestions now reconcile to D1 roles that are actually assigned to active workspaces with matching domain/lane. The 36 active workspace assignments and all 36 metadata partner-role references were verified against `agent_roles`; unprovisioned/global roles are not presented as dispatchable.
- Primary/verifier assignment now checks the selected specialist's workspace role ID and its paired metadata partner role ID, the same pair ID, matching domain lane, active workspace state, enabled project bindings and single-project integration scope.
- Lease TTL is 300 seconds. The owner-side runner renews a lease periodically through `POST /runs/heartbeat`; expired leases clear the token and return to queued. A sent outbound delivery is marked retryable when its lease expires.
- Provider response bodies are not stored in the dispatch outbox; only the HTTP status reference is retained.

### External worker adapters
- `swarm-hub/runner.py`: single-task claim/heartbeat/complete client using a project-specific token. Executor subprocess environment removes integration/admin/provider credentials. Default task execution timeout is bounded and configurable.
- `swarm-hub/seed_runner_adapter.py`: intentionally fail-closed placeholder. It is not a real coding engine and raises until an owner-approved isolated adapter is implemented.
- `swarm-hub/worker_loop.py`: opt-in polling worker plus authenticated `POST /execute` wake-up route. Wake-up accepts a run ID only; the task is fetched separately using the project's integration token. The Space remains standby unless both `SEED_RUNNER_ENABLED=true` and `SEED_RUNNER_ADAPTER_READY=true`.
- `swarm-hub/notebook_poll.py`: bounded polling entrypoint for Kaggle/Colab, also disabled unless both enable flags are explicitly true.
- `.github/workflows/swarm-runner.yml`: now event/manual only, no unconditional five-minute Actions cron. It uses `EDGE_BRAIN_URL` and `EDGE_INTEGRATION_TOKEN`, not `MASTER_TOKEN`; enable flags default false.
- `integrations/gitlab/.gitlab-ci.yml`: copyable project trigger template using per-project masked CI variables.
- `integrations/huggingface/`: Docker Space recipe and setup notes for the authenticated wake route; the owner must copy the canonical `swarm-hub` modules into the Space repository root.
- `docs/FIREBASE_HUD_BRIDGE_2026-12-25.md`: Firebase is limited to a read-only HUD/static hosting bridge, not task authority or execution.
- `edge-worker/scripts/index_roles.py`: explicit owner-run, local-shell batch indexer; not a cron or CI job. It uses batches up to 50 and never prints the admin token.

### CI evidence
- Dedicated `Seed Edge Brain Orchestrator Contracts` and `Seed Edge Brain Security Tests` workflows run JavaScript syntax checks, the complete Worker contract tests, Python bytecode compilation, runner credential-isolation tests and HF webhook-auth helper tests.
- CI green at commit `d3be2054bb3a3f4fbcddd334508f98a9e0f27bee` for both workflows; later commits change Docker packaging and docs, and their CI checks must be recorded separately before calling the branch fully green.
- Earlier failing tests caught a stale GitHub token fixture and were corrected; the initial failures remain part of the audit history, not the final test state.

### Outstanding before any live deployment
1. Latest CI for current branch head must complete successfully.
2. Review the complete final diff and independent security review; the draft PR remains unmerged.
3. Back up `blackboard_db`, apply the D1 migration manually only after owner approval, verify exact D1 ID and new schema.
4. Index roles explicitly with the owner-run script, then verify the Upstash vector count and known role IDs. Current live vector count is still two at the last audit.
5. Register one external integration with a unique project token; explicitly approve it. No token value is stored in Git or shared in chat.
6. Bind exactly one primary/verifier pair for that project. No workspace bindings are created automatically by the migration.
7. Implement and verify an isolated execution adapter (gVisor/microVM or equivalent reviewed boundary), pinned image, network allowlist, task-only workspace, no secret exposure, timeouts and artifact receipt.
8. Configure the selected provider secret names and permissions with the owner. A GitLab project and owner-managed Hugging Face Space were not discovered/verified in the linked accounts during this cycle. Kaggle/Colab remain notebook-polling templates only.
9. Execute one canary task in a controlled Developmental target, inspect all D1 run/event records, verify heartbeat/replay/expiry/recovery and project isolation, then obtain human acceptance.
10. No production deployment, unpause, dispatch activation, merge, route activation or public release occurs from this branch.



### Project blackboard and memory isolation hardening
- Added migration `0002_project_scope_hardening.sql`: `agent_runs.project_id` and `blackboard_events.project_id` are first-class indexed columns; a workspace can be bound to only one project; both lanes of a physical pair cannot be split across projects.
- Workspace binding route rejects a pair already assigned to a different project; SQL unique indexes/triggers enforce the same rule below the API.
- Run/claim/completion/review events now stamp the explicit project ID in the first-class event column.
- Role indexing now exports capability metadata only (`role_id`, domain, role type/capabilities, preferred model, concurrency), not the full system prompt.
- Upstash metadata filters use the SQL-like filter string required by the Vector REST API. Role routing uses `type = 'agent_role'`; project memory uses `type = 'run_result' AND project_id = '<the integration's single project>'`.
- Human acceptance of a run is the only path that indexes its bounded summary into project memory. Full output and artifacts remain in D1/R2; the vector receives only a redacted, bounded summary and provenance hash. Indexing failure does not undo the accepted D1 review receipt.
- Added `POST /memory/project-search`, authenticated by a project-specific integration token and filtered to that integration's one project. No caller-supplied filter can widen this search.
- The route contract tests cover project filter injection rejection and common credential-string redaction. The two migrations have a SQLite regression test for project-pair exclusivity, one-project-per-workspace and project-stamped ledgers.


### Final reconciliation — 2026-12-25 08:11 UTC
- Latest source head at this reconciliation: `e9736e6589f07ddca4583ea765d5856e1cebc736`.
- The two dedicated GitHub Actions suites passed on the immediately preceding implementation/documentation head `73ad58d1b347b7be31708a381ce61015084f04ef` (both contracts and security workflows successful). New workflows for `e9736e6` must be polled before calling the current head green.
- Latest PR #3 remains draft, open, unmerged and mergeable. No review or merge was performed.
- A D1 audit verified 32 of 36 active workspace-role rows have both primary and partner roles whose domain matches the physical lane. The remaining four rows are two `global`-domain pairs; these roles have no matching project-independent lane and are excluded from execution recommendations.
- Lease heartbeat now renews both `orchestrator_runs.lease_expires_at` and legacy `agent_runs.lease_expires_at` so the existing five-minute reaper does not falsely mark a still-active run stale.
- Live Upstash index remains at 2 vectors. The indexer has not been run.
- Migrations 0001 and 0002 remain source-only and unapplied; no worker registration, project binding, provider token, webhook, run receipt or execution has been created.


### Free-tier provisioning check — Hugging Face, 2026-12-25
- `hf_whoami` confirms the connected owner account is signed in as `sSCpcg`, non-Pro, with no organization memberships.
- Owner Space listing returned zero existing Spaces.
- The live Spaces hardware catalogue lists `cpu-basic` as 2 vCPU / 16 GB RAM with unit cost USD 0.00/minute; the Jobs catalogue lists CPU Basic as paid, so Jobs are not an acceptable fallback.
- Attempted to create a **private** Docker Space with explicit `cpu-basic`; API rejected with HTTP 402 and stated payment method/billing/PRO was required, advising omit flavor.
- Retried private Docker Space creation with no flavor; API again returned HTTP 402. No repository/Space was created and no payment or plan change occurred.
- Therefore Hugging Face compute is blocked in this account under the actual provisioning API, regardless of the advertised Space hardware table. Keep the HF adapter as source-only. Do not retry with paid hardware or a payment method.
- The connected OpenHands task list is empty; CodeAgent Mobile has no online sessions; JackHamr Forge is stopped. No external coding executor was available for dispatch during this cycle.

### Final source/CI checkpoint — 2026-12-25
- Current branch head: `d66b4e8e798cc984f20b10f56f5453a621a43aff`.
- PR #3 remains draft, open, mergeable and unmerged.
- Dedicated Orchestrator Contracts and Security Tests workflows passed on the latest branch head. Test output: 14/14 Node tests passed; 10/10 Python tests passed, including project-pair migration exclusivity, credential isolation, webhook auth and worker default-disabled behavior.
- The tested Node/Python harness does not prove a deployed Worker ran a task. The live Worker has not been updated, D1 migrations 0001/0002 remain unapplied, Upstash role index still has two vectors, and no integration token/workspace binding/provider dispatch was configured.

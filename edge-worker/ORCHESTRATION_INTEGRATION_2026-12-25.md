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

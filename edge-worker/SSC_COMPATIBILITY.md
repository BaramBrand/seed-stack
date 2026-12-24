# Opt-in SSC Compatibility Bridge

**Status:** source and tests prepared on a feature branch; not deployed or enabled.

## Why this exists

Seed Brain's existing blackboard and inference service remain in place. This adapter adds a separate interface for work that belongs to the canonical SSC task system. It does not clone the local blackboard, create another scheduler, or change the existing native routes.

The routes are deliberately namespaced so the original API remains available:

| Compatibility route | Behavior | Canonical destination |
|---|---|---|
| `GET /ssc/claim?role=...&node=...` | Familiar `CLAIMED` / `IDLE` response with task and lease | Signed `POST /api/worker/pull` |
| `POST /ssc/dispatch` | Creates a complete execution-bearing proposal; never auto-dispatches | Cloudflare Access-authenticated `POST /api/tasks` |
| `POST /ssc/heartbeat` | Familiar `ALIVE` response | Signed `POST /api/worker/heartbeat` |
| `POST /ssc/complete` | Familiar `RECORDED` response | Signed `POST /api/worker/complete`; canonical status is `awaiting_review` |

The existing `/dispatch`, `/claim`, `/infer`, `/complete`, memory and maintenance routes are not replaced or rewritten by this feature.

## Fail-closed activation

Every request remains behind the existing `MASTER_TOKEN` authentication gate. The new namespace is disabled unless the Worker environment explicitly contains:

```text
SSC_COMPAT_ENABLED=true
```

The feature branch does not configure this variable or change any Cloudflare secret. With the flag absent, `/ssc/*` returns HTTP 503 with `ssc_compatibility_disabled`.

## Required canonical worker configuration

Before any real request can succeed, the Seed Brain Worker environment needs owner-managed protected configuration:

| Name | Purpose |
|---|---|
| `SSC_COORDINATOR_URL` | HTTPS origin for the deployed canonical SSC coordinator |
| `SSC_WORKER_ID` | Enrolled SSC identity; proposed ID is `worker-seed-brain-01` |
| `SSC_WORKER_PRIVATE_KEY_PEM` | Ed25519 private key for signed pull, heartbeat and completion; secret only |
| `SSC_TASK_API_ACCESS_JWT` | Optional Cloudflare Access assertion for canonical task proposals; secret only |
| `SSC_PROJECT_ID` | Optional project scope; defaults to `ssc-ai-workers` |
| `SSC_COMPAT_ENABLED` | Explicit opt-in flag; remains disabled until canonical prerequisites are verified |

The public key must be enrolled and approved in the canonical SSC worker registry with approved project/task/tool/data scopes, runtime image digest, host identity and attestation. A key string by itself is not enrollment.

The deployed canonical coordinator must expose the worker endpoints and have the matching worker schema. At present, the deployed coordinator is read-only; its worker routes and migrations are source-only. Therefore the bridge is prepared but cannot successfully pull/complete against the deployed coordinator yet.

## Optional one-shot swarm runner

`swarm-hub/ssc_run_once.py` is an optional one-shot process. It:

1. Calls `GET /ssc/claim` to obtain an SSC-approved task and lease.
2. Sends the task payload to the existing Seed Brain `POST /infer` service.
3. Sends the result and exact lease to `POST /ssc/complete`.
4. Verifies the response says `RECORDED` and canonical `awaiting_review`.

It does not seed, read or claim the native blackboard, create tasks, auto-chain categories, or bypass human approval. It is not a persistent polling daemon and does not currently run a heartbeat loop. Use only for a short, bounded non-production task after the canonical coordinator and worker identity are ready.

Run locally in a controlled environment after configuration:

```sh
python swarm-hub/ssc_run_once.py
```

The runner expects `EDGE_WORKER_URL` and `MASTER_TOKEN` for the Seed Brain Worker. The Worker itself needs the protected `SSC_*` configuration above. No values belong in source files or chat.

## Verification and current limits

- GitHub Actions run **51508793704**, job **159184926898**, SUCCESS on branch commit `57f9e47f3393c7eb72267837ab0705b17e707014`: 16 Node tests passed.
- GitHub Actions run **51509102207**, job **159185933333**, SUCCESS on commit `caa4378be4c1d421d45094ba3ac0d3a0c314625e`: the 16 Node tests and 4 Python runner tests passed.
- A separate existing `.github/workflows/triad-gatekeeper.yml` run has reported failures on feature-branch pushes despite its checked-in push trigger targeting `canary-twin`; GitHub returned no job records for those runs. This remains a separate unresolved repository workflow anomaly.
- No secrets were added, no D1 schema was changed, no Worker was deployed, no native route or blackboard row was modified, no task was claimed, no inference request was sent, and no paid compute was started.

## Required next gates

1. Deploy and verify the canonical SSC coordinator and worker schema through their separate reviewed release process.
2. Enroll and approve `worker-seed-brain-01` with a pinned runtime, host attestation and narrow scopes.
3. Configure the protected secrets and keep `SSC_COMPAT_ENABLED` disabled until those checks pass.
4. Run one harmless non-production task and verify signed pull, lease validity, inference result, signed completion, D1/R2 evidence readback and `awaiting_review`.
5. Keep the existing native Seed Brain routes and database available until a separate, reviewed cutover decision exists.

**This PR is source preparation, not a live cutover or deployment.**


## Canonical task envelope alignment

POST /ssc/dispatch submits to the authenticated canonical POST /api/tasks endpoint, not A2A SendMessage, because the REST task API persists the worker execution envelope. The request carries an idempotency key, assigned_agent=protocols, task_kind=standard, and the capability-specific execution object. It creates a pending-approval task only. Configure SSC_TASK_API_ACCESS_JWT as a protected secret. The legacy SSC_A2A_ACCESS_JWT name is not used. Completion evidence is limited to 20 KiB to match the canonical worker runtime.

---
title: Seed Edge Scoped Worker
emoji: 🛰️
colorFrom: blue
colorTo: purple
sdk: docker
app_port: 7860
pinned: false
---

# Seed Edge Scoped Worker

This Space is a polling adapter for an owner-configured Seed Edge Brain integration.

## Required owner-managed Space variables/secrets

- `EDGE_BRAIN_URL`: HTTPS origin of the deployed Seed Edge Brain Worker.
- `EDGE_INTEGRATION_TOKEN`: unique token for exactly one project scope, registered by SHA-256 digest with Seed Edge Brain.
- `SEED_RUNNER_ENABLED`: keep `false` until an isolated execution adapter has been implemented and approved.
- `SEED_RUNNER_ADAPTER_READY`: keep `false` until the runner's adapter has passed independent checks.
- `SEED_RUNNER_TIMEOUT_SECONDS`: bounded task execution timeout.
- Optional `SEED_RUN_ID`: used only for a specific manually-triggered run.

Do not set `MASTER_TOKEN`, `GH_TOKEN`, `GEMINI_KEY`, or Upstash credentials in the Space. The runner subprocess receives only task/result paths and no integration or provider credentials. The authenticated `POST /execute` endpoint accepts only `run_id` and wakes one queued run; it does not accept arbitrary prompts, commands or artifacts.

To assemble the Space repository, copy the canonical `swarm-hub/worker_loop.py`, `runner.py`, `seed_runner_adapter.py` and `webhook_security.py` files into the Space repository root alongside this Dockerfile. The included `seed_runner_adapter.py` is an intentionally fail-closed placeholder. This Space will report standby and will not claim work unless both enable flags are set to `true`. A real adapter must use an owner-approved isolated runtime. This Docker container alone is not a security sandbox.

No audio/visual consciousness stimulation or human-subject experiment is part of this worker.

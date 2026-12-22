# Seed Stack

Independent research workspace for four macro-architectures:

1. **Stigmergic Blackboard Mesh** (`edge-worker/` + `swarm-hub/`)
2. **Autopoietic Self-Modifying Core** (`.github/workflows/triad-gatekeeper.yml`)
3. **Federated Multi-Cloud Arbitrage Grid** (`edge-worker/src/index.js`)
4. **Bi-Temporal Cognitive Loop** (`sleep-lab/sleep_trainer.py`)

## Current runtime security status

- `seed-edge-brain` is isolated while the authentication boundary is repaired.
- The Worker public `workers.dev` subdomain remains disabled in Wrangler configuration.
- Missing or weak `MASTER_TOKEN` values must fail closed; the token is supplied through the platform's secret binding and never committed.
- Automated canary-to-main promotion has been removed. Tests do not merge or deploy code.
- The Worker has not been qualified for general SSC task dispatch. Signed claims, lease fencing, side-effect-safe completion and evidence readback require separate implementation and tests.

The stack remains a separate project with its own source, task store, tests and release path.

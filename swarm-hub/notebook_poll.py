"""Manual polling entrypoint for Kaggle and Google Colab.

Store EDGE_BRAIN_URL and EDGE_INTEGRATION_TOKEN in the notebook platform's
secret store. Never paste token values into notebook cells or output logs.
The worker remains disabled unless the owner explicitly sets both enable flags.
"""
import os
import time
from runner import run_once


def main():
    if os.environ.get("SEED_RUNNER_ENABLED", "").lower() != "true":
        print("Notebook worker is disabled; no task claimed.")
        return 0
    if os.environ.get("SEED_RUNNER_ADAPTER_READY", "").lower() != "true":
        print("No verified isolated execution adapter; no task claimed.")
        return 0

    poll_seconds = max(30, min(900, int(os.environ.get("SEED_POLL_SECONDS", "60"))))
    max_cycles = max(1, min(1000, int(os.environ.get("SEED_MAX_POLL_CYCLES", "10"))))
    for cycle in range(max_cycles):
        try:
            completed = run_once()
            if completed:
                print("One task submitted for human review.")
            else:
                print("No eligible task in this polling cycle.")
        except Exception:
            # Do not emit prompts, credentials, lease tokens or HTTP bodies.
            print("Notebook worker cycle failed; coordinator lease recovery remains authoritative.")
        if cycle + 1 < max_cycles:
            time.sleep(poll_seconds)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

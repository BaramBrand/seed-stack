"""Optional Hugging Face Space poller for the scoped Seed Edge Brain protocol.

Polling is disabled unless both SEED_RUNNER_ENABLED and
SEED_RUNNER_ADAPTER_READY are explicitly set to true.
"""
import os
import threading
import time
from fastapi import FastAPI
from runner import run_once

app = FastAPI()
POLL_SECONDS = max(30, int(os.environ.get("SEED_POLL_SECONDS", "60")))


def poll_loop():
    while True:
        try:
            run_once()
        except Exception:
            # Do not log request headers, prompts, lease tokens or stack locals.
            print("Seed Edge worker cycle failed; lease recovery remains coordinator-owned.")
        time.sleep(POLL_SECONDS)


@app.on_event("startup")
def start_worker():
    enabled = os.environ.get("SEED_RUNNER_ENABLED", "").lower() == "true"
    adapter_ready = os.environ.get("SEED_RUNNER_ADAPTER_READY", "").lower() == "true"
    if enabled and adapter_ready:
        threading.Thread(target=poll_loop, daemon=True).start()


@app.get("/")
def health():
    enabled = os.environ.get("SEED_RUNNER_ENABLED", "").lower() == "true"
    adapter_ready = os.environ.get("SEED_RUNNER_ADAPTER_READY", "").lower() == "true"
    return {
        "status": "SWARM_HUB_READY" if enabled and adapter_ready else "SWARM_HUB_STANDBY",
        "runner_enabled": enabled,
        "adapter_ready": adapter_ready,
    }

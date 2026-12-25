"""Opt-in Hugging Face Space poller and authenticated wake-up endpoint."""
import os
import threading
import time

from fastapi import BackgroundTasks, FastAPI, Header, HTTPException

from runner import run_once
from webhook_security import authorized_bearer, valid_run_id

app = FastAPI()
POLL_SECONDS = max(30, min(900, int(os.environ.get("SEED_POLL_SECONDS", "60"))))
RUN_LOCK = threading.Lock()


def runner_enabled():
    return (
        os.environ.get("SEED_RUNNER_ENABLED", "").lower() == "true"
        and os.environ.get("SEED_RUNNER_ADAPTER_READY", "").lower() == "true"
    )


def run_dispatched_task(run_id):
    try:
        run_once(run_id)
    except Exception:
        # Do not log prompts, credentials, lease tokens or response bodies.
        print("Dispatched worker cycle failed; coordinator lease recovery remains authoritative.")
    finally:
        RUN_LOCK.release()


def poll_loop():
    while True:
        if runner_enabled() and RUN_LOCK.acquire(blocking=False):
            try:
                run_once()
            except Exception:
                print("Polling worker cycle failed; coordinator lease recovery remains authoritative.")
            finally:
                RUN_LOCK.release()
        time.sleep(POLL_SECONDS)


@app.on_event("startup")
def start_worker():
    # A sleeping Space may not be available for inbound wake-up calls.
    # Polling is opt-in and remains off unless an approved adapter is configured.
    if runner_enabled():
        threading.Thread(target=poll_loop, daemon=True).start()


@app.get("/")
def health():
    return {
        "status": "SWARM_HUB_READY" if runner_enabled() else "SWARM_HUB_STANDBY",
        "runner_enabled": os.environ.get("SEED_RUNNER_ENABLED", "").lower() == "true",
        "adapter_ready": os.environ.get("SEED_RUNNER_ADAPTER_READY", "").lower() == "true",
    }


@app.post("/execute", status_code=202)
def wake_one_run(
    body: dict,
    background_tasks: BackgroundTasks,
    authorization: str | None = Header(default=None),
):
    expected = os.environ.get("HF_SPACE_WEBHOOK_TOKEN", "")
    if not authorized_bearer(authorization, expected):
        raise HTTPException(status_code=401, detail="unauthorized")
    run_id = str(body.get("run_id") or "")
    if not valid_run_id(run_id):
        raise HTTPException(status_code=400, detail="run_id_invalid")
    if not runner_enabled():
        raise HTTPException(status_code=503, detail="runner_standby")
    if not RUN_LOCK.acquire(blocking=False):
        raise HTTPException(status_code=409, detail="worker_busy")
    background_tasks.add_task(run_dispatched_task, run_id)
    return {"accepted": True, "run_id": run_id, "status": "wake_accepted"}

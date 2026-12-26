"""Single-task client for the Seed Edge Brain scoped runner protocol.

The coordinator and lease tokens remain in this parent process. The executor
subprocess gets task input/output paths only and never receives credentials.
"""
import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen


def post_json(url, token, payload, timeout=20):
    body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    request = Request(
        url,
        data=body,
        method="POST",
        headers={
            "Authorization": "Bearer " + token,
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
        },
    )
    try:
        with urlopen(request, timeout=timeout) as response:
            text = response.read(1_000_000).decode("utf-8")
            return response.status, json.loads(text) if text else {}
    except HTTPError as exc:
        # Response bodies can echo request details; never put them in logs.
        raise RuntimeError("edge_http_" + str(exc.code)) from None
    except URLError:
        raise RuntimeError("edge_connection_failed") from None


def execute_with_heartbeats(command, child_env, edge, token, task, lease, timeout_seconds):
    timeout_seconds = max(30, min(3600, int(timeout_seconds)))
    deadline = time.monotonic() + timeout_seconds
    heartbeat_payload = {
        "run_id": task["run_id"],
        "lease_token": lease["token"],
        "lease_generation": int(lease["generation"]),
    }

    with tempfile.TemporaryFile() as stdout_file, tempfile.TemporaryFile() as stderr_file:
        process = subprocess.Popen(
            command,
            cwd=str(Path.cwd()),
            env=child_env,
            stdout=stdout_file,
            stderr=stderr_file,
            text=False,
        )
        try:
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise RuntimeError("execution_adapter_timeout")
                try:
                    return_code = process.wait(timeout=min(45, remaining))
                    break
                except subprocess.TimeoutExpired:
                    status, renewed = post_json(
                        edge + "/runs/heartbeat",
                        token,
                        heartbeat_payload,
                        timeout=15,
                    )
                    if status != 200 or not renewed.get("ok"):
                        raise RuntimeError("lease_heartbeat_failed")
                    if renewed.get("lease_generation") != heartbeat_payload["lease_generation"]:
                        raise RuntimeError("lease_generation_changed")
            if return_code != 0:
                raise RuntimeError("execution_adapter_failed")
        except Exception:
            try:
                process.terminate()
                process.wait(timeout=5)
            except Exception:
                try:
                    process.kill()
                except Exception:
                    pass
            raise


def run_once(requested_run_id=None):
    if os.environ.get("SEED_RUNNER_ENABLED", "").lower() != "true":
        print("Seed runner disabled; no task claimed.")
        return False
    if os.environ.get("SEED_RUNNER_ADAPTER_READY", "").lower() != "true":
        print("No verified execution adapter declared; no task claimed.")
        return False

    edge = os.environ.get("EDGE_BRAIN_URL", "").rstrip("/")
    token = os.environ.get("EDGE_INTEGRATION_TOKEN", "")
    if not edge.startswith("https://") or len(token) < 32:
        raise RuntimeError("edge_url_or_project_integration_token_missing")

    run_id = str(requested_run_id or os.environ.get("SEED_RUN_ID", "")).strip()
    claim_payload = {"run_id": run_id} if run_id else {}
    status, claimed = post_json(edge + "/runs/claim", token, claim_payload)
    if status != 200 or not claimed.get("ok"):
        raise RuntimeError("task_claim_failed")
    task = claimed.get("task")
    lease = claimed.get("lease") or {}
    if not task:
        print("No eligible task.")
        return False
    if not task.get("run_id") or not lease.get("token") or not lease.get("generation"):
        raise RuntimeError("claim_receipt_invalid")

    adapter_file = Path(os.environ.get("SEED_RUNNER_ADAPTER_FILE", "swarm-hub/seed_runner_adapter.py"))
    if not adapter_file.is_file():
        raise RuntimeError("verified_adapter_file_missing")

    with tempfile.TemporaryDirectory(prefix="seed-run-") as directory:
        work = Path(directory)
        task_file = work / "task.json"
        result_file = work / "result.json"
        task_file.write_text(json.dumps(task), encoding="utf-8")

        # The task executor receives only its task file and a result path. It
        # never receives EDGE_INTEGRATION_TOKEN, MASTER_TOKEN or provider tokens.
        child_env = {
            key: value for key, value in os.environ.items()
            if key not in {
                "EDGE_INTEGRATION_TOKEN", "MASTER_TOKEN", "GH_TOKEN",
                "GITLAB_TRIGGER_TOKEN", "HF_SPACE_WEBHOOK_TOKEN",
                "HF_SPACE_API_TOKEN", "UPSTASH_VECTOR_REST_TOKEN",
                "GEMINI_KEY",
            }
        }
        command = [
            sys.executable,
            str(adapter_file),
            str(task_file),
            str(result_file),
        ]
        execute_with_heartbeats(
            command,
            child_env,
            edge,
            token,
            task,
            lease,
            os.environ.get("SEED_RUNNER_TIMEOUT_SECONDS", "240"),
        )
        if not result_file.is_file():
            raise RuntimeError("execution_adapter_result_missing")
        output = json.loads(result_file.read_text(encoding="utf-8"))
        if not isinstance(output, dict):
            raise RuntimeError("execution_adapter_result_invalid")

        artifact_url = output.pop("artifact_url", None)
        callback = {
            "run_id": task["run_id"],
            "lease_token": lease["token"],
            "output": output,
        }
        if artifact_url:
            callback["artifact_url"] = artifact_url
        status, receipt = post_json(edge + "/runs/complete", token, callback)
        if status != 202 or receipt.get("status") != "awaiting_review":
            raise RuntimeError("completion_receipt_invalid")
        print("Task submitted for human review:", task["run_id"])
        return True


def main():
    try:
        run_once()
        return 0
    except Exception as exc:
        # Never print task prompts, lease tokens, request headers or secret values.
        print("Seed runner stopped:", str(exc))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())

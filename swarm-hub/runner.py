"""Single-task client for the Seed Edge Brain scoped runner protocol.

The coordinator token is held only by this parent process. The execution
adapter runs as a subprocess with integration/admin credentials removed.
"""
import json
import os
import subprocess
import sys
import tempfile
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
        detail = exc.read(1000).decode("utf-8", errors="replace")
        raise RuntimeError(f"edge_http_{exc.code}: {detail}") from exc
    except URLError as exc:
        raise RuntimeError("edge_connection_failed") from exc


def run_once():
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

    run_id = os.environ.get("SEED_RUN_ID", "").strip()
    claim_payload = {"run_id": run_id} if run_id else {}
    status, claimed = post_json(edge + "/runs/claim", token, claim_payload)
    if status != 200 or not claimed.get("ok"):
        raise RuntimeError("task_claim_failed")
    task = claimed.get("task")
    lease = claimed.get("lease") or {}
    if not task:
        print("No eligible task.")
        return False
    if not task.get("run_id") or not lease.get("token"):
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
        completed = subprocess.run(
            command,
            cwd=str(Path.cwd()),
            env=child_env,
            timeout=int(os.environ.get("SEED_RUNNER_TIMEOUT_SECONDS", "240")),
            check=False,
            capture_output=True,
            text=True,
        )
        if completed.returncode != 0:
            # Do not include stdout/stderr in logs: they may contain task data.
            raise RuntimeError("execution_adapter_failed")
        if not result_file.is_file():
            raise RuntimeError("execution_adapter_result_missing")
        output = json.loads(result_file.read_text(encoding="utf-8"))
        if not isinstance(output, dict):
            raise RuntimeError("execution_adapter_result_invalid")

        callback = {
            "run_id": task["run_id"],
            "lease_token": lease["token"],
            "output": output,
        }
        artifact_url = output.pop("artifact_url", None)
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

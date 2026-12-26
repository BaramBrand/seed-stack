"""Owner-supplied execution adapter interface.

Replace execute_task() with an approved, isolated executor before enabling
SEED_RUNNER_ADAPTER_READY. Do not place provider or coordinator credentials in
this process. The coordinator token is deliberately withheld by runner.py.
"""
import json
import sys
from pathlib import Path


def execute_task(task):
    raise RuntimeError(
        "No execution engine is configured. Add a reviewed adapter around an "
        "owner-approved isolated runtime before enabling this worker."
    )


def main(task_path, result_path):
    task = json.loads(Path(task_path).read_text(encoding="utf-8"))
    output = execute_task(task)
    if not isinstance(output, dict):
        raise TypeError("execution adapter must return a JSON object")
    Path(result_path).write_text(json.dumps(output), encoding="utf-8")


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit("usage: seed_runner_adapter.py TASK_JSON RESULT_JSON")
    main(sys.argv[1], sys.argv[2])

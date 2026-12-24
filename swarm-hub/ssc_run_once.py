"""Run one SSC-authorized task using Seed Brain's existing inference service.

This optional runner never seeds or claims local blackboard tasks. It uses the
new /ssc compatibility routes for canonical SSC claim/completion and keeps
/infer on the existing owner-managed Seed Brain service.
"""
from __future__ import annotations

import json
import os
from typing import Any, Mapping, Optional

import requests


def _bounded_evidence(provider: Any, output: str, task_id: str, node: str) -> dict[str, Any]:
    evidence: dict[str, Any] = {
        "provider": provider,
        "output": output,
        "source_task_id": task_id,
        "seed_worker_node": node,
    }
    def encoded_size(value: dict[str, Any]) -> int:
        return len(json.dumps(value, separators=(",", ":"), ensure_ascii=False).encode("utf-8"))

    if encoded_size(evidence) <= 20 * 1024:
        return evidence

    original = output
    low, high = 0, len(output)
    while low < high:
        middle = (low + high + 1) // 2
        candidate = {**evidence, "output": original[:middle], "output_truncated": True}
        if encoded_size(candidate) <= 20 * 1024:
            low = middle
        else:
            high = middle - 1
    evidence["output"] = original[:low]
    evidence["output_truncated"] = True
    if encoded_size(evidence) > 20 * 1024:
        raise RuntimeError("ssc_evidence_metadata_too_large")
    return evidence


def run_once(
    env: Optional[Mapping[str, str]] = None,
    session: Any = requests,
    timeout: int = 60,
) -> dict[str, Any]:
    settings = os.environ if env is None else env
    edge_url = str(settings.get("EDGE_WORKER_URL", "")).strip().rstrip("/")
    master_token = str(settings.get("MASTER_TOKEN", ""))
    node = str(settings.get("SSC_SWARM_NODE", "seed-ssc-worker")).strip() or "seed-ssc-worker"

    if not edge_url or not master_token or len(master_token) < 32:
        raise RuntimeError("ssc_runner_configuration_required")

    headers = {
        "Authorization": f"Bearer {master_token}",
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
    }

    claim_response = session.get(
        f"{edge_url}/ssc/claim",
        params={"role": "GENERAL", "node": node},
        headers=headers,
        timeout=timeout,
    )
    claim_response.raise_for_status()
    claim = claim_response.json()

    status = claim.get("status")
    if status in {"IDLE", "BLOCKED"}:
        return {
            "status": status,
            "reason": claim.get("reason", "no_eligible_task"),
            "taskId": None,
        }
    if status != "CLAIMED" or not isinstance(claim.get("task"), dict):
        raise RuntimeError("ssc_claim_response_invalid")

    task = claim["task"]
    lease = claim.get("lease")
    task_id = task.get("id")
    if (
        not isinstance(task_id, str)
        or not isinstance(lease, dict)
        or not isinstance(lease.get("id"), str)
        or not isinstance(lease.get("token"), str)
        or len(lease["token"]) < 32
        or not isinstance(lease.get("generation"), int)
        or lease["generation"] < 1
        or not isinstance(lease.get("runId"), str)
    ):
        raise RuntimeError("ssc_lease_missing")

    payload = task.get("payload")
    if isinstance(payload, str):
        prompt = payload
    else:
        prompt = json.dumps(payload, separators=(",", ":"), ensure_ascii=False)

    inference_body = {"prompt": prompt}
    system_prompt = str(settings.get("SEED_SYSTEM_PROMPT", "")).strip()
    if system_prompt:
        inference_body["system"] = system_prompt

    inference_response = session.post(
        f"{edge_url}/infer",
        headers=headers,
        json=inference_body,
        timeout=timeout,
    )
    inference_response.raise_for_status()
    inference = inference_response.json()
    if not isinstance(inference, dict) or not isinstance(inference.get("output"), str) or not inference["output"].strip():
        raise RuntimeError("seed_inference_response_invalid")

    output = inference["output"].strip()
    task_payload = payload if isinstance(payload, dict) else {}
    task_kind = str(task_payload.get("task_kind", "research")).strip().lower()
    evidence_type = {
        "research": "research_brief",
        "engineering": "build_report",
        "documentation": "checkpoint",
        "testing": "test_report",
    }.get(task_kind, "research_brief")
    completion_body = {
        "taskId": task_id,
        "lease": lease,
        "result": {
            "summary": output[:2000],
            "evidence_type": evidence_type,
            "evidence": _bounded_evidence(inference.get("provider"), output, task_id, node),
        },
    }
    completion_response = session.post(
        f"{edge_url}/ssc/complete",
        headers=headers,
        json=completion_body,
        timeout=timeout,
    )
    completion_response.raise_for_status()
    receipt = completion_response.json()
    if (
        not isinstance(receipt, dict)
        or receipt.get("status") != "RECORDED"
        or receipt.get("taskId") != task_id
        or receipt.get("canonicalStatus") != "awaiting_review"
        or receipt.get("approved") is not False
    ):
        raise RuntimeError("ssc_completion_receipt_invalid")

    return {
        "status": "RECORDED",
        "taskId": task_id,
        "canonicalStatus": "awaiting_review",
        "reviewStatus": receipt.get("reviewStatus", "pending"),
        "evidenceId": receipt.get("evidenceId"),
    }


if __name__ == "__main__":
    print(json.dumps(run_once(), ensure_ascii=False))

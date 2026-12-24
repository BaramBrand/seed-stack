import unittest

from ssc_run_once import run_once


class FakeResponse:
    def __init__(self, payload, status=200):
        self.payload = payload
        self.status_code = status

    def raise_for_status(self):
        if self.status_code >= 400:
            raise RuntimeError("http_" + str(self.status_code))

    def json(self):
        return self.payload


class FakeSession:
    def __init__(self, responses):
        self.responses = list(responses)
        self.calls = []

    def get(self, url, **kwargs):
        self.calls.append(("GET", url, kwargs))
        return self.responses.pop(0)

    def post(self, url, **kwargs):
        self.calls.append(("POST", url, kwargs))
        return self.responses.pop(0)


class SscRunOnceTests(unittest.TestCase):
    def setUp(self):
        self.env = {
            "EDGE_WORKER_URL": "https://seed-edge-brain.example",
            "MASTER_TOKEN": "m" * 40,
            "SSC_SWARM_NODE": "seed-ssc-worker"
        }

    def test_idle_does_not_infer_or_complete(self):
        session = FakeSession([FakeResponse({"status": "IDLE", "task": None, "reason": "no_eligible_task"})])
        result = run_once(self.env, session=session)
        self.assertEqual(result["status"], "IDLE")
        self.assertEqual(len(session.calls), 1)

    def test_one_claimed_task_uses_seed_infer_and_ssc_complete(self):
        lease = {
            "id": "lease-001", "token": "l" * 48, "generation": 2,
            "runId": "run-001", "expiresAt": "2026-12-24T04:15:00Z"
        }
        task = {
            "id": "ssc-task-001", "status": "LOCKED",
            "payload": "{\"objective\":\"inspect adapter\",\"allowed_tools\":[\"read\"]}"
        }
        session = FakeSession([
            FakeResponse({"status": "CLAIMED", "task": task, "lease": lease}),
            FakeResponse({"provider": "OWNER_MODEL", "output": "Evidence-backed result"}),
            FakeResponse({
                "status": "RECORDED", "taskId": "ssc-task-001",
                "canonicalStatus": "awaiting_review", "reviewStatus": "pending", "approved": False
            })
        ])
        result = run_once(self.env, session=session)
        self.assertEqual(result["status"], "RECORDED")
        self.assertEqual([call[0] for call in session.calls], ["GET", "POST", "POST"])
        self.assertTrue(session.calls[1][1].endswith("/infer"))
        self.assertTrue(session.calls[2][1].endswith("/ssc/complete"))
        body = session.calls[2][2]["json"]
        self.assertEqual(body["taskId"], "ssc-task-001")
        self.assertEqual(body["lease"], lease)
        self.assertEqual(body["result"]["evidence_type"], "research_brief")
        self.assertEqual(result["canonicalStatus"], "awaiting_review")

    def test_large_inference_output_is_bounded_to_canonical_evidence_limit(self):
        lease = {
            "id": "lease-001", "token": "l" * 48, "generation": 2,
            "runId": "run-001", "expiresAt": "2026-12-24T04:15:00Z"
        }
        task = {"id": "ssc-task-large", "status": "LOCKED", "payload": '{"task_kind":"research"}'}
        session = FakeSession([
            FakeResponse({"status": "CLAIMED", "task": task, "lease": lease}),
            FakeResponse({"provider": "OWNER_MODEL", "output": "x" * 50000}),
            FakeResponse({
                "status": "RECORDED", "taskId": "ssc-task-large",
                "canonicalStatus": "awaiting_review", "reviewStatus": "pending", "approved": False
            })
        ])
        result = run_once(self.env, session=session)
        evidence = session.calls[2][2]["json"]["result"]["evidence"]
        encoded = __import__("json").dumps(evidence, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        self.assertLessEqual(len(encoded), 20 * 1024)
        self.assertTrue(evidence["output_truncated"])
        self.assertEqual(result["status"], "RECORDED")

    def test_missing_lease_fails_before_inference(self):
        session = FakeSession([FakeResponse({
            "status": "CLAIMED", "task": {"id": "ssc-task-001", "payload": "{}"}, "lease": None
        })])
        with self.assertRaisesRegex(RuntimeError, "ssc_lease_missing"):
            run_once(self.env, session=session)
        self.assertEqual(len(session.calls), 1)

    def test_inference_failure_does_not_complete_task(self):
        lease = {
            "id": "lease-001", "token": "l" * 48, "generation": 2,
            "runId": "run-001", "expiresAt": "2026-12-24T04:15:00Z"
        }
        session = FakeSession([
            FakeResponse({"status": "CLAIMED", "task": {"id": "ssc-task-001", "payload": "{}"}, "lease": lease}),
            FakeResponse({"error": "inference_not_ready"}, status=503)
        ])
        with self.assertRaisesRegex(RuntimeError, "http_503"):
            run_once(self.env, session=session)
        self.assertEqual(len(session.calls), 2)


if __name__ == "__main__":
    unittest.main()

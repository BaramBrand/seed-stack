import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import runner


class RunnerSafetyTests(unittest.TestCase):
    def test_runner_is_disabled_by_default_without_claiming_a_task(self):
        with patch.dict(os.environ, {}, clear=True):
            self.assertFalse(runner.run_once())

    def test_runner_requires_a_declared_adapter_before_claiming(self):
        with patch.dict(os.environ, {
            "SEED_RUNNER_ENABLED": "true",
            "SEED_RUNNER_ADAPTER_READY": "false",
            "EDGE_BRAIN_URL": "https://seed-edge-brain.example",
            "EDGE_INTEGRATION_TOKEN": "x" * 64,
        }, clear=True):
            self.assertFalse(runner.run_once())

    def test_execution_subprocess_never_receives_integration_or_provider_secrets(self):
        with tempfile.TemporaryDirectory() as directory:
            adapter = Path(directory) / "adapter.py"
            adapter.write_text("# owner adapter fixture\n", encoding="utf-8")

            def fake_execute_with_heartbeats(command, child_env, edge, token, task, lease, timeout):
                forbidden = {
                    "EDGE_INTEGRATION_TOKEN",
                    "MASTER_TOKEN",
                    "GH_TOKEN",
                    "GITLAB_TRIGGER_TOKEN",
                    "HF_SPACE_WEBHOOK_TOKEN",
                    "HF_SPACE_API_TOKEN",
                    "UPSTASH_VECTOR_REST_TOKEN",
                    "GEMINI_KEY",
                }
                self.assertTrue(forbidden.isdisjoint(child_env.keys()))
                self.assertEqual(edge, "https://seed-edge-brain.example")
                self.assertEqual(token, "i" * 64)
                self.assertEqual(task["run_id"], "run-12345678")
                self.assertEqual(lease["generation"], 1)
                self.assertEqual(timeout, "240")
                result_path = Path(command[-1])
                result_path.write_text(json.dumps({"summary": "bounded test completed"}), encoding="utf-8")

            responses = [
                (200, {
                    "ok": True,
                    "task": {"run_id": "run-12345678", "project_id": "pcg", "prompt": "safe test prompt"},
                    "lease": {"token": "l" * 48, "generation": 1, "expires_at": 9999999999},
                }),
                (202, {"ok": True, "status": "awaiting_review"}),
            ]

            with patch.dict(os.environ, {
                "SEED_RUNNER_ENABLED": "true",
                "SEED_RUNNER_ADAPTER_READY": "true",
                "EDGE_BRAIN_URL": "https://seed-edge-brain.example",
                "EDGE_INTEGRATION_TOKEN": "i" * 64,
                "MASTER_TOKEN": "m" * 64,
                "GH_TOKEN": "g" * 64,
                "GITLAB_TRIGGER_TOKEN": "t" * 64,
                "HF_SPACE_WEBHOOK_TOKEN": "h" * 64,
                "HF_SPACE_API_TOKEN": "f" * 64,
                "UPSTASH_VECTOR_REST_TOKEN": "u" * 64,
                "GEMINI_KEY": "e" * 64,
                "SEED_RUNNER_ADAPTER_FILE": str(adapter),
            }, clear=True):
                with patch.object(runner, "post_json", side_effect=responses) as mocked_post:
                    with patch.object(runner, "execute_with_heartbeats", side_effect=fake_execute_with_heartbeats):
                        self.assertTrue(runner.run_once())

                self.assertEqual(mocked_post.call_count, 2)
                self.assertTrue(mocked_post.call_args_list[0].args[0].endswith("/runs/claim"))
                self.assertTrue(mocked_post.call_args_list[1].args[0].endswith("/runs/complete"))
                callback = mocked_post.call_args_list[1].args[2]
                self.assertEqual(callback["run_id"], "run-12345678")
                self.assertEqual(callback["lease_token"], "l" * 48)
                self.assertEqual(callback["output"]["summary"], "bounded test completed")


if __name__ == "__main__":
    unittest.main()

import sqlite3
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
MIGRATIONS = ROOT / "edge-worker" / "migrations"


class OrchestratorMigrationTests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.db.execute("PRAGMA foreign_keys = ON")
        self.db.executescript("""
            CREATE TABLE workspaces (
                workspace_id TEXT PRIMARY KEY,
                pair_id TEXT NOT NULL,
                lane_type TEXT NOT NULL,
                status TEXT NOT NULL,
                assigned_role_id TEXT,
                metadata TEXT NOT NULL DEFAULT '{}'
            );
            CREATE TABLE agent_runs (
                run_id TEXT PRIMARY KEY,
                workspace_id TEXT NOT NULL,
                role_id TEXT NOT NULL,
                status TEXT NOT NULL,
                input_payload TEXT,
                lease_expires_at TEXT,
                created_at TEXT DEFAULT (datetime('now')),
                completed_at TEXT
            );
            CREATE TABLE blackboard_events (
                event_id INTEGER PRIMARY KEY AUTOINCREMENT,
                workspace_id TEXT NOT NULL,
                run_id TEXT,
                role_id TEXT,
                event_type TEXT NOT NULL,
                payload TEXT NOT NULL,
                created_at TEXT DEFAULT (datetime('now'))
            );
        """)
        self.db.execute(
            "INSERT INTO workspaces VALUES (?,?,?,?,?,?)",
            ("ws-pcg-a", "pair-01", "security", "active", "security_primary", '{"partner_agent_id":"security_verifier"}'),
        )
        self.db.execute(
            "INSERT INTO workspaces VALUES (?,?,?,?,?,?)",
            ("ws-pcg-b", "pair-01", "security", "active", "security_verifier", '{"partner_agent_id":"security_primary"}'),
        )
        self.db.execute(
            "INSERT INTO workspaces VALUES (?,?,?,?,?,?)",
            ("ws-ssc-a", "pair-02", "engineering", "active", "backend_primary", '{"partner_agent_id":"backend_verifier"}'),
        )
        self.db.executescript((MIGRATIONS / "0001_orchestrator.sql").read_text(encoding="utf-8"))
        self.db.executescript((MIGRATIONS / "0002_project_scope_hardening.sql").read_text(encoding="utf-8"))

    def tearDown(self):
        self.db.close()

    def add_binding(self, binding_id, project, workspace, role):
        self.db.execute(
            "INSERT INTO workspace_project_bindings "
            "(binding_id, project_id, workspace_id, lane_role, enabled) VALUES (?,?,?,?,0)",
            (binding_id, project, workspace, role),
        )

    def test_one_pair_cannot_be_split_across_projects(self):
        self.add_binding("pcg-primary", "pcg", "ws-pcg-a", "primary")
        with self.assertRaises(sqlite3.IntegrityError):
            self.add_binding("ssc-verifier", "ssc-ai-workers", "ws-pcg-b", "verifier")

    def test_one_workspace_cannot_be_reused_by_another_project(self):
        self.add_binding("pcg-primary", "pcg", "ws-pcg-a", "primary")
        with self.assertRaises(sqlite3.IntegrityError):
            self.add_binding("ssc-primary", "ssc-ai-workers", "ws-pcg-a", "primary")

    def test_distinct_pair_can_be_assigned_to_a_different_project(self):
        self.add_binding("pcg-primary", "pcg", "ws-pcg-a", "primary")
        self.add_binding("pcg-verifier", "pcg", "ws-pcg-b", "verifier")
        self.add_binding("ssc-primary", "ssc-ai-workers", "ws-ssc-a", "primary")
        count = self.db.execute(
            "SELECT COUNT(*) FROM workspace_project_bindings"
        ).fetchone()[0]
        self.assertEqual(count, 3)

    def test_enabled_binding_requires_human_approval_receipt(self):
        with self.assertRaises(sqlite3.IntegrityError):
            self.db.execute(
                "INSERT INTO workspace_project_bindings "
                "(binding_id, project_id, workspace_id, lane_role, enabled) VALUES (?,?,?,?,1)",
                ("pcg-enabled", "pcg", "ws-pcg-a", "primary"),
            )

    def test_run_and_event_ledger_have_first_class_project_columns(self):
        self.db.execute(
            "INSERT INTO agent_runs (run_id,workspace_id,role_id,status,project_id) "
            "VALUES ('run-12345678','ws-pcg-a','security_primary','running','pcg')"
        )
        self.db.execute(
            "INSERT INTO blackboard_events (workspace_id,run_id,role_id,event_type,payload,project_id) "
            "VALUES ('ws-pcg-a','run-12345678','security_primary','worker_claimed','{}','pcg')"
        )
        run_project = self.db.execute(
            "SELECT project_id FROM agent_runs WHERE run_id='run-12345678'"
        ).fetchone()[0]
        event_project = self.db.execute(
            "SELECT project_id FROM blackboard_events WHERE run_id='run-12345678'"
        ).fetchone()[0]
        self.assertEqual(run_project, "pcg")
        self.assertEqual(event_project, "pcg")


if __name__ == "__main__":
    unittest.main()

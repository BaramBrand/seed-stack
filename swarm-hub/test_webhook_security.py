import unittest

from webhook_security import authorized_bearer, valid_run_id


class WebhookSecurityTests(unittest.TestCase):
    def test_authorization_requires_exact_bearer_token(self):
        token = "h" * 64
        self.assertTrue(authorized_bearer("Bearer " + token, token))
        self.assertTrue(authorized_bearer("bearer " + token, token))
        self.assertFalse(authorized_bearer("Bearer " + token, "x" * 64))
        self.assertFalse(authorized_bearer("Basic " + token, token))
        self.assertFalse(authorized_bearer(None, token))
        self.assertFalse(authorized_bearer("Bearer " + token, "short"))

    def test_run_id_is_bounded_and_safe(self):
        self.assertTrue(valid_run_id("run-12345678"))
        self.assertTrue(valid_run_id("run_12345678"))
        self.assertFalse(valid_run_id("short"))
        self.assertFalse(valid_run_id("../run-12345678"))
        self.assertFalse(valid_run_id("run-12345678" + "x" * 100))


if __name__ == "__main__":
    unittest.main()

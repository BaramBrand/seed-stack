"""Small standard-library helpers for authenticating HF Space wake-up requests."""
import hmac
import re

RUN_ID_PATTERN = re.compile(r"^[A-Za-z0-9_-]{8,80}$")


def authorized_bearer(header_value, expected_token):
    if not isinstance(expected_token, str) or len(expected_token) < 32:
        return False
    if not isinstance(header_value, str):
        return False
    scheme, separator, supplied = header_value.partition(" ")
    if not separator or scheme.lower() != "bearer":
        return False
    supplied = supplied.strip()
    if not supplied or len(supplied) != len(expected_token):
        return False
    return hmac.compare_digest(supplied, expected_token)


def valid_run_id(value):
    return isinstance(value, str) and RUN_ID_PATTERN.fullmatch(value) is not None

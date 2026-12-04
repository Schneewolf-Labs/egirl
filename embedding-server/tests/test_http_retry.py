"""Tests for http_retry.retry_http (retry with exponential backoff).

Run from the embedding-server directory:
    python3 -m pytest tests/ -v        # or: python3 -m unittest discover tests
"""

import sys
import unittest
from pathlib import Path

import requests

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from http_retry import (  # noqa: E402
    DEFAULT_RETRIES,
    RetryExhaustedError,
    retry_http,
)


def make_response(status_code: int, content: bytes = b"ok") -> requests.Response:
    resp = requests.Response()
    resp.status_code = status_code
    resp._content = content
    return resp


class RecordingSleeper:
    """Stand-in for time.sleep that records requested delays."""

    def __init__(self):
        self.delays: list[float] = []

    def __call__(self, delay: float) -> None:
        self.delays.append(delay)


class RetryHttpTest(unittest.TestCase):
    def setUp(self):
        # Deterministic jitter: factor is exactly 1.5 * rand; monkeypatch via
        # patching random inside http_retry.
        import http_retry

        self._hr = http_retry

    def _fake_jitter(self, value):
        original = self._hr.random.random
        self._hr.random.random = lambda: value
        self.addCleanup(setattr, self._hr.random, "random", original)

    # -- success paths ---------------------------------------------------

    def test_first_attempt_success_no_sleep(self):
        sleeper = RecordingSleeper()
        calls = []

        def do():
            calls.append(1)
            return make_response(200)

        resp = retry_http(do, sleep=sleeper, base_delay=1.0)
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(len(calls), 1)
        self.assertEqual(sleeper.delays, [])

    def test_succeeds_after_transient_failures(self):
        sleeper = RecordingSleeper()
        self._fake_jitter(0.0)  # no extra jitter -> exact powers of two
        statuses = [503, 429, 200]
        it = iter(statuses)

        resp = retry_http(lambda: make_response(next(it)), sleep=sleeper, base_delay=1.0)
        self.assertEqual(resp.status_code, 200)
        # Two retries before success.
        self.assertEqual(sleeper.delays, [1.0, 2.0])

    # -- exhaustion ------------------------------------------------------

    def test_exhausts_and_raises_on_persistent_5xx(self):
        sleeper = RecordingSleeper()
        self._fake_jitter(0.0)
        attempts = []

        def do():
            attempts.append(1)
            return make_response(500)

        with self.assertRaises(RetryExhaustedError) as ctx:
            retry_http(do, sleep=sleeper, base_delay=1.0, attempts=3)

        self.assertEqual(len(attempts), 3)
        # Backoff between attempts only: after attempt 1 and 2, not after 3.
        self.assertEqual(sleeper.delays, [1.0, 2.0])
        self.assertEqual(ctx.exception.attempts_made, 3)

    def test_retries_connection_errors_then_exhausts(self):
        sleeper = RecordingSleeper()
        calls = []

        def do():
            calls.append(1)
            raise requests.exceptions.ConnectionError("refused")

        with self.assertRaises(RetryExhaustedError) as ctx:
            retry_http(do, sleep=sleeper, base_delay=0.1, attempts=DEFAULT_RETRIES)

        self.assertEqual(len(calls), DEFAULT_RETRIES)
        self.assertIsInstance(ctx.exception.last_error, requests.exceptions.ConnectionError)

    def test_retries_timeouts(self):
        sleeper = RecordingSleeper()
        outcomes = [requests.exceptions.Timeout(), make_response(200)]
        it = iter(outcomes)

        def do():
            outcome = next(it)
            if isinstance(outcome, Exception):
                raise outcome
            return outcome

        resp = retry_http(do, sleep=sleeper, base_delay=1.0)
        self.assertEqual(resp.status_code, 200)

    # -- non-retryable errors --------------------------------------------

    def test_client_error_not_retried(self):
        sleeper = RecordingSleeper()
        calls = []

        def do():
            calls.append(1)
            return make_response(404)

        resp = retry_http(do, sleep=sleeper)
        self.assertEqual(resp.status_code, 404)
        self.assertEqual(len(calls), 1)
        self.assertEqual(sleeper.delays, [])

    def test_other_exceptions_propagate_immediately(self):
        sleeper = RecordingSleeper()
        calls = []

        def do():
            calls.append(1)
            raise ValueError("bad url parse")

        with self.assertRaises(ValueError):
            retry_http(do, sleep=sleeper)
        self.assertEqual(len(calls), 1)

    # -- backoff schedule & guard rails -----------------------------------

    def test_exponential_schedule_is_doubled_with_cap(self):
        sleeper = RecordingSleeper()
        self._fake_jitter(0.0)
        # With jitter fixed at 0.0, delays are base*2**n capped by max_delay.
        with self.assertRaises(RetryExhaustedError):
            retry_http(
                lambda: make_response(500),
                sleep=sleeper,
                base_delay=1.0,
                max_delay=4.0,
                attempts=5,
            )
        self.assertEqual(sleeper.delays, [1.0, 2.0, 4.0, 4.0])

    def test_attempts_below_one_rejected(self):
        with self.assertRaises(ValueError):
            retry_http(lambda: make_response(200), attempts=0)

    def test_caller_closes_over_url_and_timeout(self):
        # Mirrors how serve-embedding wires it: requests.get(url, timeout=10)
        captured = {}

        class FakeGet:
            def __call__(self, url, timeout=None):
                captured["url"] = url
                captured["timeout"] = timeout
                return make_response(200)

        do = lambda: FakeGet()("http://x/img.png", timeout=10)  # noqa: E731
        resp = retry_http(do, sleep=RecordingSleeper())
        self.assertEqual(resp.status_code, 200)


if __name__ == "__main__":
    unittest.main()

"""Retry helper with exponential backoff for the embedding server's HTTP calls.

Single point of truth for how outbound requests (e.g. fetching images by URL)
are retried: connection errors and 5xx/429 responses get up to ``attempts``
tries, backing off 0.5s, 1s, 2s, ... between them. 4xx client errors are never
retried -- a bad URL won't fix itself.
"""

from __future__ import annotations

import random
import time
from typing import Callable, TypeVar

import requests

T = TypeVar("T")

DEFAULT_RETRIES = 3
DEFAULT_BASE_DELAY = 0.5
DEFAULT_MAX_DELAY = 30.0


class RetryExhaustedError(requests.exceptions.RequestException):
    """Raised when every attempt failed."""

    def __init__(self, message: str, attempts_made: int, last_error: Exception | None = None):
        super().__init__(message)
        self.attempts_made = attempts_made
        self.last_error = last_error


def retry_http(
    do_request: Callable[[], requests.Response],
    *,
    attempts: int = DEFAULT_RETRIES,
    base_delay: float = DEFAULT_BASE_DELAY,
    max_delay: float = DEFAULT_MAX_DELAY,
    sleep: Callable[[float], None] = time.sleep,
) -> requests.Response:
    """Call ``do_request()`` until it succeeds, raising ``RetryExhaustedError``
    when all ``attempts`` fail.

    Retries on transport errors (connection failures, timeouts) and on 5xx or
    429 responses. Raises immediately on other non-2xx status codes. Backoff is
    exponential with jitter: delay(n) = min(max_delay, base_delay * 2**n) * random in [1.0, 1.5).

    ``sleep`` is injectable so tests can assert on the schedule without waiting.
    """
    if attempts < 1:
        raise ValueError(f"attempts must be >= 1, got {attempts}")

    last_error: Exception | None = None
    for n in range(attempts):
        try:
            resp = do_request()
        except (requests.exceptions.ConnectionError, requests.exceptions.Timeout) as e:
            # Transport-level failure: always worth another try.
            last_error = e
        else:
            if resp.status_code == 429 or resp.status_code >= 500:
                last_error = requests.exceptions.HTTPError(
                    f"HTTP {resp.status_code}", response=resp
                )
            else:
                # Success or a non-retryable client error: hand it back and let
                # the caller decide (raise_for_status covers the latter).
                return resp

        if n < attempts - 1:
            delay = min(max_delay, base_delay * (2**n))
            # Up to 50% jitter so retries from several inputs don't align.
            sleep(delay * (1 + 0.5 * random.random()))

    raise RetryExhaustedError(
        f"HTTP request failed after {attempts} attempt(s): {last_error}",
        attempts_made=attempts,
        last_error=last_error,
    )

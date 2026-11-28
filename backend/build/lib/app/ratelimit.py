"""A small in-memory token-bucket rate limiter, one bucket per client IP.

Each client starts with `capacity` tokens; every request spends one; tokens refill at a
steady rate. Bursts are allowed up to the capacity, sustained abuse gets HTTP 429.

In-memory is enough for one server process. With several instances you would keep the
buckets in Redis so all instances share them.
"""

from __future__ import annotations

import math
import time
from collections.abc import Callable

from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send


class TokenBucketLimiter:
    def __init__(self, per_minute: int, clock: Callable[[], float] = time.monotonic, max_keys: int = 10_000) -> None:
        self.capacity = float(per_minute)
        self.refill_per_second = per_minute / 60.0
        self.clock = clock
        self.max_keys = max_keys
        self._buckets: dict[str, tuple[float, float]] = {}  # key -> (tokens, last update)

    def hit(self, key: str) -> float:
        """Spend a token for `key`. Returns 0 if allowed, else seconds until one is available."""
        now = self.clock()
        tokens, last = self._buckets.get(key, (self.capacity, now))
        tokens = min(self.capacity, tokens + (now - last) * self.refill_per_second)
        if tokens >= 1:
            self._buckets[key] = (tokens - 1, now)
            self._evict_if_full()
            return 0.0
        self._buckets[key] = (tokens, now)
        return (1 - tokens) / self.refill_per_second

    def _evict_if_full(self) -> None:
        # Keep memory bounded: a bucket that has been idle long enough is full again,
        # so forgetting it changes nothing.
        if len(self._buckets) <= self.max_keys:
            return
        now = self.clock()
        idle = self.capacity / self.refill_per_second
        self._buckets = {k: v for k, v in self._buckets.items() if now - v[1] < idle}


def client_ip(request: Request, trust_proxy: bool) -> str:
    if trust_proxy:
        forwarded = request.headers.get("x-forwarded-for")
        if forwarded:
            return forwarded.split(",")[0].strip()
    return request.client.host if request.client else "unknown"


class RateLimitMiddleware:
    """ASGI middleware applying the limiter to /api/* requests."""

    def __init__(self, app: ASGIApp, limiter: TokenBucketLimiter, trust_proxy: bool = False) -> None:
        self.app = app
        self.limiter = limiter
        self.trust_proxy = trust_proxy

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or not scope["path"].startswith("/api/") or scope["method"] == "OPTIONS":
            await self.app(scope, receive, send)
            return
        request = Request(scope)
        wait = self.limiter.hit(client_ip(request, self.trust_proxy))
        if wait:
            response = JSONResponse(
                {"detail": "Too many requests, slow down."},
                status_code=429,
                headers={"Retry-After": str(math.ceil(wait))},
            )
            await response(scope, receive, send)
            return
        await self.app(scope, receive, send)

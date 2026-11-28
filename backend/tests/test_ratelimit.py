from __future__ import annotations

from app.ratelimit import TokenBucketLimiter


class FakeClock:
    def __init__(self) -> None:
        self.t = 1000.0

    def __call__(self) -> float:
        return self.t


def test_allows_burst_then_blocks() -> None:
    clock = FakeClock()
    limiter = TokenBucketLimiter(per_minute=3, clock=clock)
    assert [limiter.hit("a") for _ in range(3)] == [0, 0, 0]
    wait = limiter.hit("a")
    assert 19 < wait <= 20  # one token every 20 s


def test_refills_over_time() -> None:
    clock = FakeClock()
    limiter = TokenBucketLimiter(per_minute=3, clock=clock)
    for _ in range(3):
        limiter.hit("a")
    clock.t += 20
    assert limiter.hit("a") == 0
    assert limiter.hit("a") > 0


def test_clients_are_independent() -> None:
    limiter = TokenBucketLimiter(per_minute=1, clock=FakeClock())
    assert limiter.hit("a") == 0
    assert limiter.hit("b") == 0
    assert limiter.hit("a") > 0


def test_memory_is_bounded() -> None:
    clock = FakeClock()
    limiter = TokenBucketLimiter(per_minute=60, clock=clock, max_keys=100)
    for i in range(100):
        limiter.hit(f"ip{i}")
    clock.t += 120  # everyone is idle long enough to be full again
    limiter.hit("new")
    assert len(limiter._buckets) == 1

"""What the feed client does when the MTA is slow, down, or sending old data."""

from __future__ import annotations

import asyncio
import time

import httpx
import pytest

from app.mta import client as client_mod
from app.mta.alerts import direction_worded
from app.mta.client import MtaClient
from tests.conftest import FIXTURES


class Mta:
    """A pretend MTA that can be switched off."""

    def __init__(self, body: bytes) -> None:
        self.body, self.up, self.asked = body, True, 0

    async def __call__(self, request: httpx.Request) -> httpx.Response:
        self.asked += 1
        await asyncio.sleep(0)
        return httpx.Response(200, content=self.body) if self.up else httpx.Response(503)


def client_for(mta: Mta, ttl: float = 0, max_age: float = 0) -> MtaClient:
    return MtaClient(httpx.AsyncClient(transport=httpx.MockTransport(mta)), ttl=ttl, max_age=max_age)


ALERTS = (FIXTURES / "subway-alerts.json").read_bytes()
L_TRAINS = (FIXTURES / "gtfs-l.pb").read_bytes()


async def twice_then_down(monkeypatch: pytest.MonkeyPatch, stale_ok: float) -> Mta:
    monkeypatch.setattr(client_mod, "STALE_OK_S", stale_ok)
    mta = Mta(ALERTS)
    client = client_for(mta)
    first = await client.alerts()
    mta.up = False
    assert await client.alerts() == first
    return mta


def test_an_outage_uses_the_last_copy_for_a_while(monkeypatch: pytest.MonkeyPatch) -> None:
    asyncio.run(twice_then_down(monkeypatch, 300))
    with pytest.raises(httpx.HTTPStatusError):  # too old to stand in
        asyncio.run(twice_then_down(monkeypatch, 0))


def test_a_down_feed_is_asked_once_not_once_per_rider() -> None:
    async def run() -> None:
        mta = Mta(ALERTS)
        mta.up = False
        client = client_for(mta)
        results = await asyncio.gather(*(client.alerts() for _ in range(10)), return_exceptions=True)
        assert all(isinstance(r, Exception) for r in results)
        assert mta.asked == 1

    asyncio.run(run())


def test_trains_the_mta_stopped_updating_are_not_live() -> None:
    async def run(max_age: float) -> set[str]:
        return (await client_for(Mta(L_TRAINS), max_age=max_age).trips({"L"})).unavailable

    assert asyncio.run(run(600)) == {"L"}  # recorded weeks ago
    assert asyncio.run(run(time.time())) == set()


def test_uptown_in_the_words_counts_when_the_data_has_no_direction() -> None:
    assert direction_worded("Uptown [A][C] trains will run at slower speeds") == "N"
    assert direction_worded("Downtown [1] skips 125 St") == "S"
    assert direction_worded("[A] uptown and downtown trains are delayed") is None
    assert direction_worded("Brooklyn-bound [4] trains skip Uptown stops") is None

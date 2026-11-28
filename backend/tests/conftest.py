"""Shared fixtures. Feeds in tests/fixtures/ were recorded from api-endpoint.mta.info on
2026-11-28 (a Saturday morning) with scripts/record_fixtures.py."""

from __future__ import annotations

from datetime import UTC, datetime
from pathlib import Path

import pytest

from app.mta.alerts import Alert, parse_alerts
from app.mta.static import StaticData, load_static
from app.mta.trips import TripFeed, parse_trip_feed

FIXTURES = Path(__file__).parent / "fixtures"
ALERTS_TS = 1795876271  # header timestamp of the recorded alerts feed


@pytest.fixture(scope="session")
def static() -> StaticData:
    return load_static()


@pytest.fixture(scope="session")
def alerts_bytes() -> bytes:
    return (FIXTURES / "subway-alerts.json").read_bytes()


@pytest.fixture(scope="session")
def alerts(alerts_bytes: bytes) -> list[Alert]:
    return parse_alerts(alerts_bytes)[1]


@pytest.fixture(scope="session")
def l_feed() -> TripFeed:
    return parse_trip_feed((FIXTURES / "gtfs-l.pb").read_bytes())


@pytest.fixture(scope="session")
def ace_feed() -> TripFeed:
    return parse_trip_feed((FIXTURES / "gtfs-ace.pb").read_bytes())


def at(ts: int) -> datetime:
    return datetime.fromtimestamp(ts, UTC)

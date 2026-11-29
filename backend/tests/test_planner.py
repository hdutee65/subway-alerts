"""Trip planner rules: fastest route, transfers, express trains, service hours, alerts."""

from __future__ import annotations

from datetime import datetime
from zoneinfo import ZoneInfo

import pytest

from app.mta.alerts import Alert, InformedEntity
from app.mta.static import StaticData
from app.planner import PlanError, Planner, RideStep, WalkStep, alert_constraints

NY = ZoneInfo("America/New_York")
WEEKDAY_RUSH = datetime(2026, 12, 1, 8, 30, tzinfo=NY)  # a Tuesday
WEEKDAY_2AM = datetime(2026, 12, 1, 2, 0, tzinfo=NY)


@pytest.fixture(scope="module")
def planner(static: StaticData) -> Planner:
    return Planner(static)


def test_direct_trip_needs_no_transfer(planner: Planner, static: StaticData) -> None:
    it = planner.plan("A41", "A32", WEEKDAY_RUSH)  # Jay St-MetroTech -> W 4 St
    assert it.transfers == 0
    ride = it.rides[0]
    assert ride.route in {"A", "C", "F"} and ride.direction == "N"
    assert static.station_name(ride.stops[0]) == "Jay St-MetroTech"
    assert static.station_name(ride.stops[-1]) == "W 4 St-Wash Sq"
    assert 8 * 60 <= it.total_s <= 25 * 60


def test_total_is_waits_rides_and_walks(planner: Planner) -> None:
    it = planner.plan("G22", "F11", WEEKDAY_RUSH)  # Court Sq (G) -> Lexington Av/53 St
    expected = sum(s.wait_s + s.ride_s if isinstance(s, RideStep) else s.walk_s for s in it.steps)
    assert it.total_s == expected
    walk = it.steps[0]  # Court Sq to the Court Sq-23 St platforms is a walk through the complex
    assert isinstance(walk, WalkStep) and walk.walk_s > 0


def test_prefers_the_express(planner: Planner) -> None:
    it = planner.plan("120", "137", WEEKDAY_RUSH)  # 96 St -> Chambers St
    assert it.signature in {("2",), ("3",)}
    assert len(it.rides[0].stops) < 10  # the 1 local makes 16 stops


def test_station_complex_counts_as_one_station(planner: Planner) -> None:
    # Riders pick "Times Sq-42 St"; the shuttle platform (902) is part of the same complex.
    it = planner.plan("127", "631", WEEKDAY_RUSH)
    assert it.total_s <= 10 * 60
    with pytest.raises(PlanError):
        planner.plan("127", "902", WEEKDAY_RUSH)


def test_skips_lines_that_are_not_running(planner: Planner) -> None:
    day = planner.plan("127", "631", WEEKDAY_RUSH)
    night = planner.plan("127", "631", WEEKDAY_2AM)
    assert "GS" in day.signature  # the 42 St Shuttle at rush hour
    assert "GS" not in night.signature  # it doesn't run overnight
    assert night.total_s > day.total_s


def test_alternatives_are_distinct_and_sorted(planner: Planner) -> None:
    options = planner.options("A41", "A32", WEEKDAY_RUSH)
    assert 2 <= len(options) <= 3
    assert len({o.signature for o in options}) == len(options)
    assert [o.total_s for o in options] == sorted(o.total_s for o in options)


def test_unknown_or_same_station(planner: Planner) -> None:
    with pytest.raises(PlanError):
        planner.plan("NOPE", "A32", WEEKDAY_RUSH)
    with pytest.raises(PlanError):
        planner.plan("A41", "A41", WEEKDAY_RUSH)


def test_terminal_is_the_sign_on_the_train(planner: Planner, static: StaticData) -> None:
    assert static.station_name(planner.terminal("L", "S", "L08") or "") == "Canarsie-Rockaway Pkwy"


def alert(alert_type: str, *entities: InformedEntity) -> Alert:
    return Alert(
        id=f"t:{alert_type}",
        alert_type=alert_type,
        header="test",
        description="",
        periods=((0, None),),
        entities=entities,
        updated_at=0,
    )


def test_part_suspension_blocks_only_its_stations() -> None:
    suspension = alert("Part Suspended", InformedEntity("A", "H04"), InformedEntity("A", "H03"))
    blocked, slow = alert_constraints([suspension], now=100)
    assert blocked("A", "S", "H03", "H04")
    assert not blocked("A", "N", "A41", "A40")
    assert not slow


def test_full_suspension_and_delays() -> None:
    blocked, slow = alert_constraints(
        [alert("Suspended", InformedEntity("F", direction="N")), alert("Delays", InformedEntity("A"))], now=100
    )
    assert blocked("F", "N", "A41", "A40") and not blocked("F", "S", "A40", "A41")
    assert slow == {("A", "N"), ("A", "S")}


def test_routes_around_a_suspension(planner: Planner) -> None:
    blocked, _ = alert_constraints([alert("Suspended", InformedEntity(r)) for r in ("A", "C", "F")], now=100)
    it = planner.plan("A41", "A32", WEEKDAY_RUSH, blocked=blocked)
    assert not {"A", "C", "F"} & set(it.signature)
    assert it.rides  # still gets there, e.g. on the R and a transfer


def test_delays_steer_to_another_line(planner: Planner) -> None:
    usual = planner.plan("A41", "A32", WEEKDAY_RUSH).signature[0]
    _, slow = alert_constraints([alert("Delays", InformedEntity(usual))], now=100)
    assert planner.plan("A41", "A32", WEEKDAY_RUSH, delayed=slow).signature[0] != usual

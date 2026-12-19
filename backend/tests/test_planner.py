"""Trip planner rules: fastest route, transfers, express trains, service hours, alerts."""

from __future__ import annotations

from dataclasses import replace
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

import pytest

from app.mta.alerts import Alert, InformedEntity, names_station
from app.mta.static import StaticData, day_type, load_lirr
from app.planner import (
    HERE,
    THERE,
    PlanError,
    Planner,
    RideStep,
    WalkStep,
    alert_constraints,
    distance_m,
)

NY = ZoneInfo("America/New_York")
WEEKDAY_RUSH = datetime(2026, 12, 1, 8, 30, tzinfo=NY)  # a Tuesday
WEEKDAY_2AM = datetime(2026, 12, 1, 2, 0, tzinfo=NY)


@pytest.fixture(scope="module")
def planner(static: StaticData) -> Planner:
    return Planner(static.merged(load_lirr()))


def test_direct_trip_needs_no_transfer(planner: Planner, static: StaticData) -> None:
    it = planner.plan("A41", "A32", WEEKDAY_RUSH)  # Jay St-MetroTech -> W 4 St
    assert it.transfers == 0
    ride = it.rides[0]
    assert ride.route in {"A", "C", "F"} and ride.direction == "N"
    assert static.station_name(ride.stops[0]) == "Jay St-MetroTech"
    assert static.station_name(ride.stops[-1]) == "W 4 St-Wash Sq"
    assert 8 * 60 <= it.total_s <= 25 * 60


def test_stop_offsets_add_up_to_the_ride(planner: Planner) -> None:
    ride = planner.plan("A41", "A32", WEEKDAY_RUSH).rides[0]
    assert len(ride.offsets) == len(ride.stops)
    assert ride.offsets[0] == 0 and ride.offsets[-1] == ride.ride_s
    assert list(ride.offsets) == sorted(ride.offsets)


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
    assert 2 <= len(options) <= 6
    assert len({o.signature for o in options}) == len(options)
    assert [o.total_s for o in options] == sorted(o.total_s for o in options)


def test_alternatives_include_other_ways_not_just_other_trains(planner: Planner) -> None:
    # Jay St -> Union Sq: the A then the 4 or 5 from Fulton St are one way to go; the F to
    # the 6 and the R all the way are others. Each way gets a slot before a second train.
    options = planner.options("A41", "R20", WEEKDAY_RUSH, limit=3)
    signatures = {"+".join(o.signature) for o in options}
    assert len({planner.shape(o) for o in options}) == 3
    assert "R" in signatures  # no change at all, a few minutes slower
    assert not {"A+4", "A+5"} <= signatures  # one of the two, not both
    more = planner.options("A41", "R20", WEEKDAY_RUSH)
    assert {"A+4", "A+5"} <= {"+".join(o.signature) for o in more}  # with room, both


def test_alternatives_include_the_fewest_changes(planner: Planner) -> None:
    # Van Cortlandt Park -> Bay Ridge: the fastest changes trains; a one-seat-ish ride may be slower.
    options = planner.options("101", "R36", WEEKDAY_RUSH)
    assert min(o.transfers for o in options) <= options[0].transfers
    assert len(options) >= 3


def test_alternatives_stop_when_out_of_time(planner: Planner) -> None:
    options = planner.options("101", "R36", WEEKDAY_RUSH, budget_s=0)
    assert len(options) >= 1  # the fastest trip, at least, always comes back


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
    limits = alert_constraints([suspension], now=100)
    assert limits.blocked("A", "S", "H03", "H04")
    assert not limits.blocked("A", "N", "A41", "A40")
    assert not limits.delayed


def no_l_to_canarsie() -> Alert:
    """As the MTA sent it on 19 Dec 2026: one end listed for one direction only."""
    stops = ("L29", "L28", "L27", "L26", "L25", "L24")
    planned = alert(
        "Planned - Part Suspended", *(InformedEntity("L", s) for s in stops), InformedEntity("L", "L22", "S")
    )
    return replace(planned, header="No [L] between Broadway Junction and Canarsie-Rockaway Pkwy")


def test_planned_work_closes_track_but_trains_still_turn_at_its_ends(planner: Planner) -> None:
    limits = alert_constraints([no_l_to_canarsie()], 100, planner.static.station_name)
    for d, a, b in (("S", "L22", "L24"), ("N", "L24", "L22"), ("N", "L28", "L27")):
        assert limits.blocked("L", d, a, b)  # type: ignore[arg-type]
    assert not limits.blocked("L", "S", "L21", "L22")  # into Broadway Junction, the open side
    assert not limits.blocked("L", "N", "L22", "L21")


def test_a_trip_into_a_closed_stretch_finds_another_way(everything: Planner) -> None:
    net = everything.static
    limits = alert_constraints([no_l_to_canarsie()], 100, net.station_name)
    for trip in everything.options("L22", "L29", WEEKDAY_RUSH, blocked=limits.blocked):
        for ride in trip.rides:
            assert ride.route != "L" or not {"L24", "L25", "L26", "L27", "L28", "L29"} & set(ride.stops)


def test_a_closed_terminal_is_closed_from_its_only_side(planner: Planner) -> None:
    gone = replace(
        alert("Planned - Part Suspended", InformedEntity("1", "101")),
        header="In the Bronx, no [1] at Van Cortlandt Park-242 St",
    )
    limits = alert_constraints([gone], 100, planner.static.station_name)
    assert limits.blocked("1", "N", "103", "101")


def test_skipped_stops_are_passed_not_closed(planner: Planner) -> None:
    # The alert also lists 168 St and 116 St, either side of the skip, where trains do stop.
    skip = replace(
        alert("Planned - Stops Skipped", *(InformedEntity("1", s, "S") for s in ("112", "116", "117"))),
        header="Downtown [1] skips 125 St",
    )
    limits = alert_constraints([skip], 100, planner.static.station_name)
    assert limits.skipped == {("1", "S", "116")}
    assert not limits.blocked("1", "S", "115", "116")
    past = planner.plan("115", "117", WEEKDAY_RUSH, skipped=limits.skipped)
    assert [r.stops for r in past.rides] == [("115", "117")]
    ride = past.rides[0]
    assert ride.offsets[-1] == ride.ride_s


def test_station_names_match_whole_words_only() -> None:
    assert names_station("111 St, 103 St and 82 St", "103 St-Corona Plaza")
    assert not names_station("103 St", "3 St")
    assert not names_station("Woodside-61 St", "61 St")


def test_full_suspension_and_delays() -> None:
    limits = alert_constraints(
        [alert("Suspended", InformedEntity("F", direction="N")), alert("Delays", InformedEntity("A"))], now=100
    )
    assert limits.blocked("F", "N", "A41", "A40") and not limits.blocked("F", "S", "A40", "A41")
    assert limits.delayed == {("A", "N"), ("A", "S")}


def test_routes_around_a_suspension(planner: Planner) -> None:
    blocked = alert_constraints([alert("Suspended", InformedEntity(r)) for r in ("A", "C", "F")], now=100).blocked
    it = planner.plan("A41", "A32", WEEKDAY_RUSH, blocked=blocked)
    assert not {"A", "C", "F"} & set(it.signature)
    assert it.rides  # still gets there, e.g. on the R and a transfer


def test_delays_steer_to_another_line(planner: Planner) -> None:
    usual = planner.plan("A41", "A32", WEEKDAY_RUSH).signature[0]
    slow = alert_constraints([alert("Delays", InformedEntity(usual))], now=100).delayed
    assert planner.plan("A41", "A32", WEEKDAY_RUSH, delayed=slow).signature[0] != usual


# -- starting from a GPS position ---------------------------------------------------------

BEDFORD_AV_CORNER = (40.7180, -73.9580)  # Bedford Av & N 7 St, about 120 m from the L


def test_distance_is_about_right() -> None:
    # Jay St-MetroTech to W 4 St is roughly 4.6 km as the crow flies.
    assert 4400 < distance_m(40.692338, -73.987342, 40.732338, -74.000495) < 4800


def test_nearby_stations_come_with_walking_times(planner: Planner) -> None:
    near = planner.nearby(*BEDFORD_AV_CORNER)
    assert min(near, key=near.__getitem__) == "L08"
    assert 60 <= near["L08"] <= 4 * 60
    assert all(secs <= 25 * 60 for secs in near.values())


def test_plan_from_location_starts_with_a_walk(planner: Planner) -> None:
    it = planner.plan(planner.nearby(*BEDFORD_AV_CORNER), "A24", WEEKDAY_RUSH)
    walk = it.steps[0]
    assert isinstance(walk, WalkStep) and walk.from_station == HERE
    assert walk.to_station == it.rides[0].stops[0]
    assert it.rides[0].route == "L"
    assert it.total_s == sum(s.wait_s + s.ride_s if isinstance(s, RideStep) else s.walk_s for s in it.steps)


def test_a_farther_station_can_win(planner: Planner) -> None:
    # Pretend the closest station is a long way off: the search should start elsewhere.
    it = planner.plan({"L08": 30 * 60, "L10": 8 * 60}, "L03", WEEKDAY_RUSH)
    assert it.steps[0] == WalkStep(HERE, "L10", 8 * 60)


def test_destination_within_walking_distance(planner: Planner) -> None:
    it = planner.plan({"L08": 200}, "L08", WEEKDAY_RUSH)
    assert it.rides == [] and it.total_s == 200


BARCLAYS_CENTER = (40.6825, -73.9753)
EMPIRE_STATE = (40.7484, -73.9857)
ELMONT = (40.7076, -73.7093)  # Nassau County, about 6 km from the nearest subway station


def test_place_to_place_walks_at_both_ends(planner: Planner) -> None:
    it = planner.plan(planner.nearby(*BARCLAYS_CENTER), planner.nearby(*EMPIRE_STATE), WEEKDAY_RUSH)
    first, last = it.steps[0], it.steps[-1]
    assert isinstance(first, WalkStep) and first.from_station == HERE
    assert isinstance(last, WalkStep) and last.to_station == THERE
    assert last.from_station == it.rides[-1].stops[-1]  # walk from where you got off
    assert it.total_s == sum(s.wait_s + s.ride_s if isinstance(s, RideStep) else s.walk_s for s in it.steps)


def test_destination_place_picks_the_best_exit(planner: Planner) -> None:
    # Bedford Av (L08) is the first stop, but the place is a 1 min walk from Montrose Av
    # (L10) and 10 min from Bedford: riding two more stops gets you to the door sooner.
    it = planner.plan("L03", {"L08": 10 * 60, "L10": 60}, WEEKDAY_RUSH)
    assert it.rides[-1].stops[-1] == "L10"
    assert it.steps[-1] == WalkStep("L10", THERE, 60)


def test_elmont_takes_the_lirr_not_a_two_hour_walk(planner: Planner) -> None:
    # Elmont (Nassau County) has no subway. The closest stations are LIRR ones, and the
    # trip into Manhattan should ride the LIRR rather than walk 6 km to Jamaica-179 St.
    start = planner.nearby(*ELMONT)
    assert "LI359" in start  # Elmont-UBS Arena
    assert any(not planner.is_rail_station(s) for s in start)  # the closest subway too
    it = planner.plan(start, planner.nearby(*EMPIRE_STATE), WEEKDAY_RUSH)
    assert planner.static.is_rail(it.rides[0].route)
    assert isinstance(it.steps[0], WalkStep) and it.steps[0].walk_s < 40 * 60
    assert it.total_s < 2 * 3600


def test_lirr_connects_to_the_subway_at_jamaica(planner: Planner) -> None:
    # Elmont-UBS Arena to Sutphin Blvd (E J Z): LIRR to Jamaica, walk across.
    it = planner.plan("LI359", "G06", WEEKDAY_RUSH)
    assert planner.static.is_rail(it.rides[0].route)
    assert WalkStep("LI102", "G06", 293) in it.steps  # the walk from the LIRR at Jamaica


def test_widens_the_search_when_no_station_is_close(planner: Planner) -> None:
    # Out in Nassau the closest station is over 1.2 km away; the radius grows with it
    # instead of giving up or offering a single station.
    start = planner.nearby(*ELMONT)
    assert len(start) >= 3


def test_too_far_from_any_station(planner: Planner) -> None:
    with pytest.raises(PlanError, match="too far"):
        planner.nearby(40.45, -73.85)  # in the ocean, 14 km south of Rockaway


def test_never_waits_more_than_half_an_hour_for_the_lirr(planner: Planner) -> None:
    wait = planner.expected_wait("LI2", "S", WEEKDAY_2AM)
    assert wait is None or wait <= 30 * 60


def test_places_next_to_each_other_say_walk(planner: Planner) -> None:
    near = planner.nearby(*BARCLAYS_CENTER)
    with pytest.raises(PlanError, match="walk"):
        planner.options(near, near, WEEKDAY_RUSH)


def test_lirr_waits_for_the_next_train_in_the_timetable(planner: Planner) -> None:
    times = planner.static.timetable["Weekday"]["LI359|LI10|S"]  # Elmont-UBS Arena, westbound
    first = times[0]
    before = WEEKDAY_2AM.replace(hour=first // 60, minute=first % 60) - timedelta(minutes=10)
    assert planner.expected_wait("LI10", "S", before, "LI359") == 10 * 60
    assert planner.static.departures("LI359", "LI10", "S", before)[0] == 10 * 60


def test_the_last_trains_of_the_night_leave_after_midnight(planner: Planner) -> None:
    """Tuesday's schedule holds its 12:30 AM trains, which run early on Wednesday."""
    net = planner.static
    key = next(k for k, t in net.timetable["Weekday"].items() if k.startswith("LI") and t[0] < 60)
    station, route, d = key.split("|")
    first = net.timetable["Weekday"][key][0]
    late = datetime(2026, 12, 1, 23, 59, tzinfo=NY)
    assert net.departures(station, route, d, late)[0] <= first * 60 + 60  # type: ignore[arg-type]
    # Early on Saturday it's still Friday's service; early on Monday it's Sunday's.
    assert day_type(datetime(2026, 12, 5, 0, 30, tzinfo=NY)) == "Weekday"
    assert day_type(datetime(2026, 12, 7, 0, 30, tzinfo=NY)) == "Sunday"
    assert day_type(datetime(2026, 12, 7, 5, 0, tzinfo=NY)) == "Weekday"


@pytest.mark.parametrize(
    ("day", "kind"),
    [
        ((2026, 12, 25), "Sunday"),  # Christmas, a Friday
        ((2027, 1, 1), "Sunday"),
        ((2026, 11, 26), "Sunday"),  # Thanksgiving
        ((2027, 5, 31), "Sunday"),  # Memorial Day
        ((2026, 9, 7), "Sunday"),  # Labor Day
        ((2026, 12, 24), "Weekday"),
        ((2026, 12, 26), "Saturday"),
    ],
)
def test_big_holidays_run_the_sunday_schedule(day: tuple[int, int, int], kind: str) -> None:
    assert day_type(datetime(*day, 12, 0, tzinfo=NY)) == kind


@pytest.mark.parametrize("start", [WEEKDAY_RUSH, WEEKDAY_2AM, datetime(2026, 12, 5, 23, 10, tzinfo=NY)])
def test_every_timetabled_train_is_one_that_runs(planner: Planner, start: datetime) -> None:
    """Penalties used to count as time, so connections were shown minutes off any real train."""
    seen = 0
    for origin, dest in (("LI102", "A24"), ("A41", "LI359"), ("G22", "LI102"), ("LI359", "LI237"), ("L08", "LI226")):
        if origin not in planner.static.stations or dest not in planner.static.stations:
            continue
        for trip in planner.options(origin, dest, start):
            elapsed = 0
            for step in trip.steps:
                if isinstance(step, WalkStep):
                    elapsed += step.walk_s
                    continue
                if step.route in planner.static.timetabled:
                    there = start + timedelta(seconds=elapsed)
                    assert step.wait_s in planner.static.departures(step.stops[0], step.route, step.direction, there)
                    seen += 1
                elapsed += step.wait_s + step.ride_s
    assert seen


# --- buses ---------------------------------------------------------------------------


@pytest.fixture(scope="module")
def everything(static: StaticData) -> Planner:
    from app.mta.static import load_buses

    return Planner(static.merged(load_lirr()).merged(load_buses()))


def test_merging_keeps_every_feeds_timetable(everything: Planner) -> None:
    # Timetables are keyed by day type first: NICE's mustn't replace the LIRR's.
    net = everything.static
    assert any(r.startswith("LI") for r in net.timetabled)
    assert "n6" in net.timetabled
    assert "B62" not in net.timetabled  # MTA buses wait half the gap, like the subway


def test_near_you_means_every_bus_route_not_just_the_closest_stops(everything: Planner) -> None:
    here = (40.7175, -73.9566)  # Bedford Av, Williamsburg
    near = everything.nearby(*here)
    routes = {r for sid in near if sid in everything.bus_stops for r, _ in everything.serves[sid]}
    assert {"B62", "B32"} <= routes
    assert "L08" in near  # and the subway is still there


def test_bus_stops_link_to_the_subway_by_walking(everything: Planner) -> None:
    linked = {b for a in everything.bus_stops for b in everything.walks.get(a, {}) if b not in everything.bus_stops}
    assert "L08" in linked  # a bus stop near Bedford Av to the station


def test_trains_only_alternative_when_the_fastest_takes_a_bus(everything: Planner) -> None:
    when = datetime(2026, 12, 2, 12, 0, tzinfo=NY)
    red_hook, downtown = everything.nearby(40.6766, -74.0128), everything.nearby(40.6928, -73.9903)
    opts = everything.options(red_hook, downtown, when)
    assert any(r.route == "B61" for r in opts[0].rides)
    plain = everything.plan(red_hook, downtown, when, bus=False)
    assert not any(r.route in everything.bus_routes for r in plain.rides)

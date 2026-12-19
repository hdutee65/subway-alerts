"""Tests for the commute matching rules, using recorded feeds and a fixed clock."""

from __future__ import annotations

from datetime import datetime, time

import pytest

from app.matching import (
    NYC,
    CommuteSpec,
    Leg,
    Window,
    alert_hits_segment,
    leg_segments,
    line_status,
    long_wait,
    match_alerts,
    match_gaps,
    watch_window,
)
from app.mta.alerts import Alert, Severity
from app.mta.static import Segment, SegmentError, StaticData
from app.mta.trips import Arrival, TripFeed
from tests.conftest import ALERTS_TS, at

WEEKDAYS = frozenset(range(5))
EVERY_DAY = frozenset(range(7))


def commute(*legs: Leg, days: frozenset[int] = WEEKDAYS, start: str = "07:30", end: str = "08:30") -> CommuteSpec:
    h1, m1 = map(int, start.split(":"))
    h2, m2 = map(int, end.split(":"))
    return CommuteSpec(id=1, legs=legs, days=days, start=time(h1, m1), end=time(h2, m2), lead_minutes=15)


def nyc(y: int, mo: int, d: int, h: int, mi: int) -> datetime:
    return datetime(y, mo, d, h, mi, tzinfo=NYC)


class TestSegments:
    def test_northbound_f(self, static: StaticData) -> None:
        seg = static.segment("F", "A41", "D20")  # Jay St-MetroTech -> W 4 St
        assert seg.direction == "N"
        assert seg.stops[0] == "A41" and seg.stops[-1] == "D20"
        assert "F16" in seg.stops  # East Broadway is in between
        assert "F20" not in seg.stops  # Bergen St is behind the rider

    def test_reverse_is_southbound(self, static: StaticData) -> None:
        seg = static.segment("F", "D20", "A41")
        assert seg.direction == "S"
        assert seg.stops == tuple(reversed(static.segment("F", "A41", "D20").stops))

    def test_stations_on_different_branches_are_rejected(self, static: StaticData) -> None:
        with pytest.raises(SegmentError):
            static.segment("A", "H11", "A65")  # Far Rockaway <-> Lefferts Blvd

    def test_same_station_rejected(self, static: StaticData) -> None:
        with pytest.raises(SegmentError):
            static.segment("L", "L08", "L08")

    def test_scheduled_headway_varies_by_hour(self, static: StaticData) -> None:
        rush = static.scheduled_headway("F", "N", nyc(2026, 12, 1, 8, 0))  # Tuesday 8am
        night = static.scheduled_headway("F", "N", nyc(2026, 12, 1, 3, 0))
        assert rush is not None and night is not None
        assert rush < night


class TestWatchWindow:
    c = commute(Leg("L", "L08", "L03"))

    def test_open_during_lead_time(self) -> None:
        w = watch_window(self.c, nyc(2026, 12, 1, 7, 20))
        assert w is not None and w.start == nyc(2026, 12, 1, 7, 30)

    def test_closed_before_lead_time(self) -> None:
        assert watch_window(self.c, nyc(2026, 12, 1, 7, 14)) is None

    def test_closed_at_end(self) -> None:
        assert watch_window(self.c, nyc(2026, 12, 1, 8, 30)) is None

    def test_closed_on_weekend(self) -> None:
        assert watch_window(self.c, nyc(2026, 11, 28, 7, 45)) is None  # Saturday

    def test_uses_new_york_time_not_utc(self) -> None:
        utc_now = nyc(2026, 12, 1, 7, 45).astimezone(datetime.now().astimezone().tzinfo)
        assert watch_window(self.c, utc_now) is not None


def window_around(ts: int) -> Window:
    return Window(at(ts - 600).astimezone(NYC), at(ts + 1800).astimezone(NYC))


class TestAlertMatching:
    def test_live_f_delay_hits_f_rider_going_uptown(self, static: StaticData, alerts: list[Alert]) -> None:
        c = commute(Leg("F", "A41", "D20"), days=EVERY_DAY)
        matches = match_alerts(c, leg_segments(c, static), alerts, window_around(ALERTS_TS))
        assert [m.title for m in matches] == ["F train: Delays"]
        assert matches[0].severity is Severity.DELAYS
        assert matches[0].dedupe_key.endswith(":alert:lmm:alert:278345:26:2")

    def test_other_lines_are_ignored(self, static: StaticData, alerts: list[Alert]) -> None:
        c = commute(Leg("L", "L08", "L03"), days=EVERY_DAY)
        assert match_alerts(c, leg_segments(c, static), alerts, window_around(ALERTS_TS)) == []

    def test_info_notices_never_match(self, static: StaticData, alerts: list[Alert]) -> None:
        # The Penn Station entrance notice is active and lists the 1, but it is info-level.
        c = commute(Leg("1", "128", "127"), days=EVERY_DAY)  # 34 St-Penn -> Times Sq
        assert match_alerts(c, leg_segments(c, static), alerts, window_around(ALERTS_TS)) == []

    def test_direction_and_stops_matter(self, static: StaticData, alerts: list[Alert]) -> None:
        no_inwood_bound_a = next(a for a in alerts if a.id == "lmm:planned_work:36734")
        north = static.segment("A", "A41", "A32")  # Jay St -> W 4 St, passes High St and Fulton St
        south = static.segment("A", "A32", "A41")
        uptown_far = static.segment("A", "A24", "A15")  # Columbus Circle -> 125 St, far away
        assert alert_hits_segment(no_inwood_bound_a, north)
        assert not alert_hits_segment(no_inwood_bound_a, south)
        assert not alert_hits_segment(no_inwood_bound_a, uptown_far)

    def test_planned_work_outside_window_is_ignored(self, static: StaticData, alerts: list[Alert]) -> None:
        slow_a = next(a for a in alerts if a.id == "lmm:planned_work:36807")
        start, end = slow_a.periods[0]
        assert end is not None
        c = commute(Leg("A", "A41", "A32"), days=EVERY_DAY)
        segs = leg_segments(c, static)
        before = Window(at(start - 7200), at(start - 3600))
        during = Window(at(start - 600), at(start + 600))
        assert all(m.body != slow_a.header for m in match_alerts(c, segs, [slow_a], before))
        assert [m.body for m in match_alerts(c, segs, [slow_a], during)] == [slow_a.header]

    def test_matches_report_the_leg(self, static: StaticData, alerts: list[Alert]) -> None:
        c = commute(Leg("L", "L08", "L03"), Leg("F", "A41", "D20"), days=EVERY_DAY)
        (m,) = match_alerts(c, leg_segments(c, static), alerts, window_around(ALERTS_TS))
        assert m.leg_index == 1


def arrival(seconds_from_now: int, now: int, delay: int | None = None) -> Arrival:
    return Arrival("F", "A41", "N", now + seconds_from_now, f"t{seconds_from_now}", delay)


class TestLongWait:
    seg = Segment("F", "N", ("A41", "F18"))
    now = at(1_800_000_000)
    ts = 1_800_000_000

    def test_normal_wait_is_fine(self) -> None:
        assert long_wait(self.seg, [arrival(240, self.ts)], self.now, 300) is None

    def test_wait_beyond_threshold(self) -> None:
        # headway 5 min -> threshold max(10, 10, 11) = 11 min
        found = long_wait(self.seg, [arrival(12 * 60, self.ts)], self.now, 300)
        assert found is not None
        assert found[0] == 720
        assert "12 min away" in found[1] and "every 5 min" in found[1]

    def test_just_under_threshold(self) -> None:
        assert long_wait(self.seg, [arrival(11 * 60, self.ts)], self.now, 300) is None

    def test_no_trains_predicted(self) -> None:
        found = long_wait(self.seg, [], self.now, 300)
        assert found is not None and found[0] is None

    def test_reported_delay(self) -> None:
        found = long_wait(self.seg, [arrival(120, self.ts, delay=420)], self.now, 300)
        assert found is not None and "7 min late" in found[1]

    def test_route_not_scheduled(self) -> None:
        assert long_wait(self.seg, [], self.now, None) is None

    def test_trains_already_gone_are_skipped(self) -> None:
        found = long_wait(self.seg, [arrival(-120, self.ts), arrival(900, self.ts)], self.now, 300)
        assert found is not None and found[0] == 900


class TestGapMatching:
    def test_gap_only_inside_window_and_with_working_feed(self, static: StaticData) -> None:
        c = commute(Leg("F", "A41", "D20"))
        segs = leg_segments(c, static)
        start = nyc(2026, 12, 1, 7, 30)
        w = Window(start, nyc(2026, 12, 1, 8, 30))
        empty: dict[tuple[str, str, str], list[Arrival]] = {}
        inside = nyc(2026, 12, 1, 7, 40)
        assert len(match_gaps(c, segs, empty, static, w, inside, set())) == 1  # type: ignore[arg-type]
        assert match_gaps(c, segs, empty, static, w, nyc(2026, 12, 1, 7, 20), set()) == []  # type: ignore[arg-type]
        assert match_gaps(c, segs, empty, static, w, inside, {"F"}) == []  # type: ignore[arg-type]

    def test_a_train_to_the_other_branch_is_not_yours(self, static: StaticData) -> None:
        c = commute(Leg("A", "A41", "H04"))  # Jay St -> the Rockaways
        segs = leg_segments(c, static)
        assert segs[0].stops[-1] == "H04"
        start = nyc(2026, 12, 1, 7, 30)
        w, inside = Window(start, nyc(2026, 12, 1, 8, 30)), nyc(2026, 12, 1, 7, 40)
        soon = int(inside.timestamp()) + 60
        lefferts = Arrival("A", "A41", "S", soon, "t1", onward=("A65",))
        rockaway = Arrival("A", "A41", "S", soon, "t2", onward=("H04",))
        key = ("A", "A41", "S")
        assert match_gaps(c, segs, {key: [lefferts]}, static, w, inside, set())  # type: ignore[dict-item]
        assert not match_gaps(c, segs, {key: [lefferts, rockaway]}, static, w, inside, set())  # type: ignore[dict-item]

    def test_real_feed_shows_no_gap(self, static: StaticData, ace_feed: TripFeed) -> None:
        c = commute(Leg("A", "A41", "A32"), days=EVERY_DAY)
        now = at(ace_feed.timestamp)
        w = Window(now, at(ace_feed.timestamp + 3600))
        assert match_gaps(c, leg_segments(c, static), ace_feed.by_stop(), static, w, now, set()) == []


class TestLineStatus:
    def test_f_has_delays(self, alerts: list[Alert]) -> None:
        sev, active = line_status("F", alerts, ALERTS_TS)
        assert sev is Severity.DELAYS
        assert active[0].id == "lmm:alert:278345:26"

    def test_info_only_is_good_service(self, alerts: list[Alert]) -> None:
        sev, active = line_status("1", alerts, ALERTS_TS)  # only the Penn Station entrance notice
        assert sev is Severity.INFO
        assert active

    def test_quiet_line(self, alerts: list[Alert]) -> None:
        assert line_status("L", alerts, ALERTS_TS) == (Severity.INFO, [])

"""Parsing tests against real, recorded MTA feeds."""

from __future__ import annotations

import pytest
from google.protobuf.message import DecodeError
from pydantic import ValidationError

from app.mta.alerts import Alert, InformedEntity, Severity, classify, parse_alerts
from app.mta.trips import TripFeed, merge, parse_trip_feed
from tests.conftest import ALERTS_TS


class TestAlertsFeed:
    def test_parses_every_alert_with_its_header(self, alerts_bytes: bytes) -> None:
        ts, alerts = parse_alerts(alerts_bytes)
        assert ts == ALERTS_TS
        assert len(alerts) == 29
        assert all(a.header for a in alerts)

    def test_live_delay_alert(self, alerts: list[Alert]) -> None:
        f_delay = next(a for a in alerts if a.id == "lmm:alert:278345:26")
        assert f_delay.alert_type == "Delays"
        assert f_delay.severity is Severity.DELAYS
        assert f_delay.routes == {"F"}
        assert f_delay.periods == ((1795875398, None),)  # open-ended: active until removed
        assert f_delay.is_active(ALERTS_TS)

    def test_direction_ids_map_to_north_and_south(self, alerts: list[Alert]) -> None:
        uptown = next(a for a in alerts if a.id == "lmm:planned_work:36736")  # "uptown [A] stops at 23 St"
        downtown = next(a for a in alerts if a.id == "lmm:planned_work:36735")
        assert {e.direction for e in uptown.entities} == {"N"}
        assert {e.direction for e in downtown.entities} == {"S"}

    def test_stop_level_entities_keep_parent_station_ids(self, alerts: list[Alert]) -> None:
        sir = next(a for a in alerts if a.id == "lmm:planned_work:36803")
        assert InformedEntity(route="SI", stop_id="S26") in sir.entities

    def test_planned_work_has_multiple_periods(self, alerts: list[Alert]) -> None:
        slow = next(a for a in alerts if a.id == "lmm:planned_work:36807")
        assert len(slow.periods) == 4
        assert not slow.is_active(ALERTS_TS)
        first_start, first_end = slow.periods[0]
        assert first_end is not None
        assert slow.overlaps(first_start - 60, first_start + 60)
        assert not slow.overlaps(first_end, first_end + 60)  # windows are half-open

    def test_malformed_feed_raises(self) -> None:
        with pytest.raises(ValidationError):
            parse_alerts(b'{"entity": []}')  # no header

    def test_alert_without_routes_is_skipped(self) -> None:
        payload = (
            b'{"header":{"timestamp":1},"entity":[{"id":"x","alert":{"informed_entity":'
            b'[{"agency_id":"MTASBWY"}],"header_text":{"translation":[{"text":"Elevator out"}]}}}]}'
        )
        assert parse_alerts(payload)[1] == []

    def test_express_variant_routes_are_folded(self) -> None:
        payload = (
            b'{"header":{"timestamp":1},"entity":[{"id":"x","alert":{"informed_entity":'
            b'[{"route_id":"6X"}],"header_text":{"translation":[{"text":"hi"}]}}}]}'
        )
        assert parse_alerts(payload)[1][0].routes == {"6"}


@pytest.mark.parametrize(
    ("alert_type", "expected"),
    [
        ("Delays", Severity.DELAYS),
        ("Severe Delays", Severity.DELAYS),
        ("Reduced Service", Severity.DELAYS),
        ("Suspended", Severity.SUSPENDED),
        ("Part Suspended", Severity.SUSPENDED),
        ("Planned - Part Suspended", Severity.PLANNED),
        ("Planned - Stops Skipped", Severity.PLANNED),
        ("Trains Rerouted", Severity.PLANNED),
        ("Boarding Change", Severity.INFO),
        ("Station Notice", Severity.INFO),
        ("Extra Service", Severity.INFO),
    ],
)
def test_classify(alert_type: str, expected: Severity) -> None:
    assert classify(alert_type) is expected


class TestTripFeeds:
    def test_l_feed(self, l_feed: TripFeed) -> None:
        assert l_feed.timestamp == 1795876877
        assert l_feed.active_trains() == {"L": 27}

    def test_direction_comes_from_stop_suffix(self, l_feed: TripFeed) -> None:
        # The L feed reports direction_id 0 even for southbound trips; the stop suffix is right.
        south = [a for a in l_feed.arrivals if a.trip_id.endswith("..S")]
        assert south
        assert all(a.direction == "S" for a in south)

    def test_l_feed_reports_delays(self, l_feed: TripFeed) -> None:
        bedford = l_feed.by_stop()[("L", "L08", "N")]
        assert [a.time for a in bedford] == sorted(a.time for a in bedford)
        assert bedford[0].delay == 23

    def test_ace_feed_has_no_delay_field(self, ace_feed: TripFeed) -> None:
        assert ace_feed.active_trains() == {"A": 29, "C": 23, "E": 18}
        assert all(a.delay is None for a in ace_feed.arrivals)
        jay_st_north = ace_feed.by_stop()[("A", "A41", "N")]
        assert jay_st_north[0].time - ace_feed.timestamp == 144

    def test_merge_combines_feeds(self, l_feed: TripFeed, ace_feed: TripFeed) -> None:
        both = merge([l_feed, ace_feed], unavailable={"G"})
        assert len(both.arrivals) == len(l_feed.arrivals) + len(ace_feed.arrivals)
        assert both.timestamp == max(l_feed.timestamp, ace_feed.timestamp)
        assert both.unavailable == {"G"}

    def test_garbage_raises(self) -> None:
        with pytest.raises(DecodeError):
            parse_trip_feed(b"<html>503 Service Unavailable</html>")

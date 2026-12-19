"""Decide which alerts and live conditions affect a saved commute.

Everything here is pure: plain data in, plain data out, no database or network. That
keeps the core rules easy to unit test with recorded feeds and a fixed clock.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import date, datetime, time, timedelta
from zoneinfo import ZoneInfo

from app.mta.alerts import Alert, Severity
from app.mta.static import Direction, Segment, StaticData
from app.mta.trips import Arrival

NYC = ZoneInfo("America/New_York")

# A wait counts as "unusually long" only if it beats all three of these.
MIN_GAP_SECONDS = 10 * 60
GAP_HEADWAY_FACTOR = 2.0
GAP_HEADWAY_SLACK = 6 * 60
REPORTED_DELAY_SECONDS = 5 * 60


@dataclass(frozen=True)
class Leg:
    route: str
    origin: str
    destination: str


@dataclass(frozen=True)
class CommuteSpec:
    """A rider's saved commute, independent of how it is stored."""

    id: int
    legs: tuple[Leg, ...]
    days: frozenset[int]  # 0 = Monday ... 6 = Sunday
    start: time
    end: time
    lead_minutes: int = 15
    gap_alerts: bool = True


@dataclass(frozen=True)
class Window:
    start: datetime
    end: datetime

    @property
    def day(self) -> date:
        return self.start.date()

    def unix(self) -> tuple[int, int]:
        return int(self.start.timestamp()), int(self.end.timestamp())


@dataclass(frozen=True)
class Match:
    """One reason to tell a rider about their commute."""

    kind: str  # "alert" or "gap"
    leg_index: int
    severity: Severity
    title: str
    body: str
    dedupe_key: str


def watch_window(commute: CommuteSpec, now: datetime) -> Window | None:
    """Today's commute window if we should be watching it right now, else None.

    We start watching `lead_minutes` before the window opens (so the rider hears about a
    problem before they leave home) and stop when it closes.
    """
    local = now.astimezone(NYC)
    if local.weekday() not in commute.days:
        return None
    start = datetime.combine(local.date(), commute.start, tzinfo=NYC)
    end = datetime.combine(local.date(), commute.end, tzinfo=NYC)
    if start - timedelta(minutes=commute.lead_minutes) <= local < end:
        return Window(start, end)
    return None


def leg_segments(commute: CommuteSpec, static: StaticData) -> list[Segment]:
    return [static.segment(leg.route, leg.origin, leg.destination) for leg in commute.legs]


def alert_hits_segment(alert: Alert, seg: Segment) -> bool:
    """An alert touches a leg if one of its informed entities is on the leg's route and
    (when the entity is that specific) in the leg's direction and at one of its stations."""
    stops = set(seg.stops)
    for ent in alert.entities:
        if ent.route != seg.route:
            continue
        if ent.direction is not None and ent.direction != seg.direction:
            continue
        if ent.stop_id is not None and ent.stop_id not in stops:
            continue
        return True
    return False


def match_alerts(commute: CommuteSpec, segments: list[Segment], alerts: list[Alert], window: Window) -> list[Match]:
    start, end = window.unix()
    matches: list[Match] = []
    for alert in alerts:
        # Info-level notices (boarding changes, extra service) show in the app but never push.
        if alert.severity < Severity.PLANNED or not alert.overlaps(start, end):
            continue
        for i, seg in enumerate(segments):
            if alert_hits_segment(alert, seg):
                matches.append(
                    Match(
                        kind="alert",
                        leg_index=i,
                        severity=alert.severity,
                        title=f"{seg.route} train: {alert.alert_type}",
                        body=alert.header,
                        # One push per alert per commute per day, plus one more if it gets worse.
                        dedupe_key=f"{window.day}:alert:{alert.id}:{int(alert.severity)}",
                    )
                )
                break
    return matches


def long_wait(
    seg: Segment,
    arrivals: list[Arrival],
    now: datetime,
    scheduled_headway: int | None,
) -> tuple[int | None, str] | None:
    """Spot a live problem the alerts feed may not mention yet.

    Most NYC trip feeds do not report delays directly, so we compare the wait for the next
    train at the rider's origin with the scheduled gap between trains at this hour.
    Returns (wait seconds or None if no train is predicted, explanation) or None if fine.
    """
    if scheduled_headway is None:
        return None  # route does not run at this hour, nothing to compare against
    now_ts = int(now.timestamp())
    upcoming = [a for a in arrivals if a.time >= now_ts - 30]
    threshold = max(MIN_GAP_SECONDS, GAP_HEADWAY_FACTOR * scheduled_headway, scheduled_headway + GAP_HEADWAY_SLACK)
    if not upcoming:
        return None, f"No {seg.route} trains to your stop are predicted at your station right now."
    nxt = upcoming[0]
    wait = nxt.time - now_ts
    if wait > threshold:
        return wait, (
            f"Next {seg.route} train is {wait // 60} min away "
            f"(usually every {max(1, scheduled_headway // 60)} min at this hour)."
        )
    if nxt.delay is not None and nxt.delay >= REPORTED_DELAY_SECONDS:
        return wait, f"The next {seg.route} train is running {nxt.delay // 60} min late."
    return None


def match_gaps(
    commute: CommuteSpec,
    segments: list[Segment],
    arrivals_by_stop: dict[tuple[str, str, Direction], list[Arrival]],
    static: StaticData,
    window: Window,
    now: datetime,
    unavailable_routes: set[str],
) -> list[Match]:
    """Gap checks only run inside the actual window (not the lead time) and only for routes
    whose trip feed downloaded fine, so a feed outage is never reported as "no trains"."""
    if not commute.gap_alerts or now < window.start:
        return []
    matches: list[Match] = []
    local = now.astimezone(NYC)
    for i, seg in enumerate(segments):
        if seg.route in unavailable_routes:
            continue
        # Only trains that go to the rider's stop. On a branch those are a share of the line's
        # trains, so the usual gap between them is that much longer.
        trains = arrivals_by_stop.get((seg.route, seg.stops[0], seg.direction), [])
        yours = [a for a in trains if a.reaches(seg.stops[-1])]
        headway = static.scheduled_headway(seg.route, seg.direction, local)
        if headway and yours:
            headway = headway * len(trains) // len(yours)
        found = long_wait(seg, yours, now, headway)
        if found:
            _, text = found
            matches.append(
                Match(
                    kind="gap",
                    leg_index=i,
                    severity=Severity.DELAYS,
                    title=f"{seg.route} train: long wait at {static.station_name(seg.stops[0])}",
                    body=text,
                    dedupe_key=f"{window.day}:gap:{i}",
                )
            )
    return matches


# --- line status board -------------------------------------------------------------------

STATUS_LABELS = {
    Severity.SUSPENDED: "Suspended",
    Severity.DELAYS: "Delays",
    Severity.PLANNED: "Planned work",
    Severity.INFO: "Good service",
}


def line_status(route: str, alerts: list[Alert], now: int) -> tuple[Severity, list[Alert]]:
    """Worst severity among the alerts active right now for a route, and those alerts
    (worst first). A route with nothing active, or only info notices, has good service."""
    active = [a for a in alerts if route in a.routes and a.is_active(now)]
    active.sort(key=lambda a: (-a.severity, -a.updated_at))
    worst = active[0].severity if active else Severity.INFO
    return worst, active

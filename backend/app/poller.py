"""The worker loop: every minute, check every commute that is about to start or underway.

One poll:
1. Load enabled commutes and keep the ones whose watch window is open right now.
2. If there are none, stop: no MTA requests at all (most of the day, nobody is commuting).
3. Download the alerts feed, plus trip feeds for just the routes those commutes use.
4. Match alerts and long waits against each commute (pure logic in matching.py).
5. For each new match, record it (the unique key makes this idempotent), then push it.
6. Note the time in the poller_state table (what /health reports) and log one JSON line.

Because step 5 records before sending, running the poll twice - or from two processes at
once - never sends a duplicate. An alert that reached nobody (the push service was down) is
tried again by the next polls for RETRY_FOR, as long as it still applies: `delivered` says
how it went, and a poll claims an alert by setting it to SENDING before it sends.
"""

from __future__ import annotations

import asyncio
import logging
import time as clock
from dataclasses import dataclass, field
from datetime import UTC, datetime, time, timedelta

from sqlalchemy import delete, select, update
from sqlalchemy.exc import IntegrityError, SQLAlchemyError
from sqlalchemy.orm import Session, sessionmaker

from app.email import Mailer, alert_message
from app.matching import CommuteSpec, Leg, Match, Window, leg_segments, match_alerts, match_gaps, watch_window
from app.models import Commute, Notification, PollerState, PushSubscription
from app.mta.alerts import Alert
from app.mta.client import MtaClient
from app.mta.static import SegmentError, StaticData
from app.mta.trips import TripFeed
from app.push import Pusher, PushMessage

log = logging.getLogger(__name__)
KEEP_NOTIFICATIONS = timedelta(days=30)
RETRY_FOR = timedelta(minutes=20)  # after that, old news
SENDING = -1  # Notification.delivered while a poll is sending it


@dataclass
class PollResult:
    at: str
    active_commutes: int = 0
    matches: int = 0
    sent: int = 0  # alerts that reached someone
    failed: int = 0  # alerts that reached nobody this time
    errors: list[str] = field(default_factory=list)
    unavailable_routes: list[str] = field(default_factory=list)  # routes whose trip feed failed
    duration_ms: int = 0


def to_spec(c: Commute) -> CommuteSpec:
    return CommuteSpec(
        id=c.id,
        legs=tuple(Leg(leg["route"], leg["origin"], leg["destination"]) for leg in c.legs),
        days=frozenset(d for d in range(7) if c.days_mask & (1 << d)),
        start=time(c.start_minute // 60, c.start_minute % 60),
        end=time(c.end_minute // 60, c.end_minute % 60),
        lead_minutes=c.lead_minutes,
        gap_alerts=c.gap_alerts,
    )


def find_active(session: Session, now: datetime) -> list[tuple[Commute, CommuteSpec, Window]]:
    active = []
    for c in session.scalars(select(Commute).where(Commute.enabled.is_(True))):
        spec = to_spec(c)
        window = watch_window(spec, now)
        if window:
            active.append((c, spec, window))
    return active


def claim(session: Session, commute: Commute, match: Match, now: datetime) -> Notification | None:
    """The notification to send for this match, now ours alone; or None if it was already sent,
    is being sent by another poll, or failed too long ago to matter."""
    note = session.scalar(
        select(Notification).where(Notification.commute_id == commute.id, Notification.dedupe_key == match.dedupe_key)
    )
    if note is None:
        note = Notification(
            commute_id=commute.id,
            dedupe_key=match.dedupe_key,
            kind=match.kind,
            title=match.title,
            body=match.body,
            created_at=now.astimezone(UTC),
            delivered=SENDING,
        )
        session.add(note)
        try:
            session.commit()
        except IntegrityError:
            session.rollback()  # another poll got there first
            return None
        return note
    if note.delivered != 0 or as_utc(note.created_at) < now - RETRY_FOR:
        return None
    # Two polls may both see the failed one: only the first to change it may send it.
    took = session.scalar(
        update(Notification)
        .where(Notification.id == note.id, Notification.delivered == 0)
        .values(delivered=SENDING, title=match.title, body=match.body)
        .returning(Notification.id)
    )
    session.commit()
    if took is None:
        return None
    session.refresh(note)
    return note


def deliver(session: Session, commute: Commute, note: Notification, pusher: Pusher, mailer: Mailer | None) -> int:
    """Push it to every browser on the device, and email it if the device has a confirmed
    address. Returns how many of those it reached."""
    reached = 0
    text = f"{commute.name}: {note.body}"
    message = PushMessage(title=note.title, body=text, tag=f"commute-{commute.id}")
    subs = session.scalars(select(PushSubscription).where(PushSubscription.device_id == commute.device_id)).all()
    for sub in subs:
        result = pusher.send(sub, message)
        if result is None:
            session.delete(sub)
        elif result:
            reached += 1
    email = commute.device.email
    if mailer and mailer.enabled and email and email.verified_at:
        sent = mailer.send(alert_message(mailer.app_url, email.address, note.title, text, email.stop_token))
        reached += int(sent)
    note.delivered = reached
    session.commit()
    return reached


def reachable(commute: Commute) -> bool:
    """Somewhere to send an alert: a browser with push on, or a confirmed email."""
    email = commute.device.email
    return bool(commute.device.subscriptions) or bool(email and email.verified_at)


def process(
    sessions: sessionmaker[Session],
    static: StaticData,
    pusher: Pusher,
    now: datetime,
    alerts: list[Alert],
    trips: TripFeed,
    result: PollResult,
    mailer: Mailer | None = None,
) -> None:
    by_stop = trips.by_stop()
    with sessions() as session:
        for commute, spec, window in find_active(session, now):
            if not reachable(commute):
                continue  # nowhere to send it; matching again once they turn on notifications or email
            try:
                segments = leg_segments(spec, static)
            except SegmentError:
                # Not the message itself: it names the rider's stations, and errors are logged.
                result.errors.append(f"commute {commute.id}: its legs no longer match the subway map")
                continue
            matches = match_alerts(spec, segments, alerts, window) + match_gaps(
                spec, segments, by_stop, static, window, now, trips.unavailable
            )
            result.matches += len(matches)
            for m in matches:
                note = claim(session, commute, m, now)
                if note is None:
                    continue
                if deliver(session, commute, note, pusher, mailer):
                    result.sent += 1
                else:
                    result.failed += 1
        session.execute(
            delete(Notification).where(Notification.created_at < now - KEEP_NOTIFICATIONS),
            execution_options={"synchronize_session": False},
        )
        session.commit()


def as_utc(value: datetime) -> datetime:
    return value if value.tzinfo else value.replace(tzinfo=UTC)  # SQLite drops the time zone


def mark_polled(sessions: sessionmaker[Session], at: datetime) -> None:
    """Upsert the single poller_state row. Two first-ever polls racing to insert it is fine:
    the loser gets IntegrityError and updates the row the winner made."""
    with sessions() as session:
        for _ in range(2):
            state = session.get(PollerState, 1)
            if state is None:
                session.add(PollerState(id=1, last_poll_at=at))
            elif as_utc(state.last_poll_at) < at:  # never move it backwards
                state.last_poll_at = at
            try:
                session.commit()
                return
            except IntegrityError:
                session.rollback()


def last_poll_at(session: Session) -> datetime | None:
    """When the last poll finished, from any process. A primary-key lookup, cheap enough for /health."""
    value = session.scalar(select(PollerState.last_poll_at).where(PollerState.id == 1))
    return as_utc(value) if value else None


def log_poll(result: PollResult) -> None:
    """One structured line per poll. Counts and route names only: no push endpoints, no
    device tokens, no stations or locations of any rider."""
    log.log(
        logging.WARNING if result.errors or result.failed else logging.INFO,
        "poll finished",
        extra={
            "event": "poll",
            "duration_ms": result.duration_ms,
            "active_commutes": result.active_commutes,
            "alerts_matched": result.matches,
            "pushes_sent": result.sent,
            "pushes_failed": result.failed,
            "failed_routes": result.unavailable_routes,
            "errors": result.errors,
        },
    )


class Poller:
    def __init__(
        self,
        sessions: sessionmaker[Session],
        client: MtaClient,
        static: StaticData,
        pusher: Pusher,
        mailer: Mailer | None = None,
    ) -> None:
        self.sessions = sessions
        self.client = client
        self.static = static
        self.pusher = pusher
        self.mailer = mailer
        self._lock = asyncio.Lock()
        self.last: PollResult | None = None

    async def run_once(self, now: datetime | None = None) -> PollResult:
        async with self._lock:  # never two polls at once in this process
            started = clock.perf_counter()
            now = now or datetime.now(UTC)
            result = PollResult(at=now.isoformat())
            with self.sessions() as session:
                active = find_active(session, now)
            result.active_commutes = len(active)
            if active:
                try:
                    _, alerts = await self.client.alerts()
                except Exception as exc:  # noqa: BLE001 - one bad poll must not kill the loop
                    result.errors.append(f"alerts feed: {exc}")
                    alerts = []
                routes = {leg.route for _, spec, _ in active for leg in spec.legs}
                trips = await self.client.trips(routes)  # failed feeds are listed in trips.unavailable
                if trips.unavailable:
                    result.unavailable_routes = sorted(trips.unavailable)
                    result.errors.append(f"trip feeds unavailable for {sorted(trips.unavailable)}")
                await asyncio.to_thread(
                    process, self.sessions, self.static, self.pusher, now, alerts, trips, result, self.mailer
                )
            result.duration_ms = round((clock.perf_counter() - started) * 1000)
            self.last = result
            try:
                # Wall-clock time, not `now`: this records when the poll really finished.
                await asyncio.to_thread(mark_polled, self.sessions, datetime.now(UTC))
            except SQLAlchemyError:
                log.exception("could not record the poll time")
            log_poll(result)
            return result

    async def loop(self, every_seconds: int) -> None:
        while True:
            try:
                await self.run_once()
            except Exception:
                log.exception("poll crashed")
            await asyncio.sleep(every_seconds)

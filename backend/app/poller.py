"""The worker loop: every minute, check every commute that is about to start or underway.

One poll:
1. Load enabled commutes and keep the ones whose watch window is open right now.
2. If there are none, stop: no MTA requests at all (most of the day, nobody is commuting).
3. Download the alerts feed, plus trip feeds for just the routes those commutes use.
4. Match alerts and long waits against each commute (pure logic in matching.py).
5. For each new match, record it (the unique key makes this idempotent), then push it.

Because step 5 records before sending, running the poll twice - or from two processes at
once - never sends a duplicate. The trade-off is "at most once": if a push fails we do not
retry it, which is fine for alerts that go stale within the hour anyway.
"""

from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass, field
from datetime import UTC, datetime, time, timedelta

from sqlalchemy import delete, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, sessionmaker

from app.email import Mailer, alert_message
from app.matching import CommuteSpec, Leg, Match, Window, leg_segments, match_alerts, match_gaps, watch_window
from app.models import Commute, Notification, PushSubscription
from app.mta.alerts import Alert
from app.mta.client import MtaClient
from app.mta.static import SegmentError, StaticData
from app.mta.trips import TripFeed
from app.push import Pusher, PushMessage

log = logging.getLogger(__name__)
KEEP_NOTIFICATIONS = timedelta(days=30)


@dataclass
class PollResult:
    at: str
    active_commutes: int = 0
    matches: int = 0
    sent: int = 0
    errors: list[str] = field(default_factory=list)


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


def record_and_send(
    session: Session, commute: Commute, match: Match, pusher: Pusher, mailer: Mailer | None = None
) -> bool:
    """Store the notification; if it is new, push it to every browser on the device, and
    email it if the device has a confirmed address."""
    note = Notification(
        commute_id=commute.id, dedupe_key=match.dedupe_key, kind=match.kind, title=match.title, body=match.body
    )
    session.add(note)
    try:
        session.commit()
    except IntegrityError:
        session.rollback()  # already sent (by an earlier poll or another process)
        return False
    message = PushMessage(title=match.title, body=f"{commute.name}: {match.body}", tag=f"commute-{commute.id}")
    subs = session.scalars(select(PushSubscription).where(PushSubscription.device_id == commute.device_id)).all()
    for sub in subs:
        result = pusher.send(sub, message)
        if result is None:
            session.delete(sub)
        elif result:
            note.delivered += 1
    email = commute.device.email
    if mailer and mailer.enabled and email and email.verified_at:
        sent = mailer.send(
            alert_message(mailer.app_url, email.address, match.title, f"{commute.name}: {match.body}", email.stop_token)
        )
        note.delivered += int(sent)
    session.commit()
    return True


def reachable(commute: Commute) -> bool:
    """Somewhere to send an alert: a browser with push on, or a confirmed email."""
    email = commute.device.email
    return bool(commute.device.subscriptions) or bool(email and email.verified_at)


def already_sent(session: Session, commute_id: int, key: str) -> bool:
    return (
        session.scalar(
            select(Notification.id).where(Notification.commute_id == commute_id, Notification.dedupe_key == key)
        )
        is not None
    )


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
            except SegmentError as exc:
                result.errors.append(f"commute {commute.id}: {exc}")
                continue
            matches = match_alerts(spec, segments, alerts, window) + match_gaps(
                spec, segments, by_stop, static, window, now, trips.unavailable
            )
            result.matches += len(matches)
            for m in matches:
                if not already_sent(session, commute.id, m.dedupe_key) and record_and_send(
                    session, commute, m, pusher, mailer
                ):
                    result.sent += 1
        session.execute(delete(Notification).where(Notification.created_at < now - KEEP_NOTIFICATIONS))
        session.commit()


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
                    result.errors.append(f"trip feeds unavailable for {sorted(trips.unavailable)}")
                await asyncio.to_thread(
                    process, self.sessions, self.static, self.pusher, now, alerts, trips, result, self.mailer
                )
            self.last = result
            if result.sent or result.errors:
                log.info("poll: %s", result)
            return result

    async def loop(self, every_seconds: int) -> None:
        while True:
            try:
                await self.run_once()
            except Exception:
                log.exception("poll crashed")
            await asyncio.sleep(every_seconds)

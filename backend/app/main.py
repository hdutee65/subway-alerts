"""FastAPI application: HTTP API plus the background poller.

Note: no `from __future__ import annotations` here. FastAPI reads the type hints of the
endpoint functions at runtime to wire up dependencies, and the `SessionDep`/`DeviceDep`
aliases live inside create_app(), where string annotations could not be resolved.
"""

import asyncio
import contextlib
import hashlib
import hmac
import logging
import math
import secrets
from collections import defaultdict
from collections.abc import AsyncIterator, Iterable, Iterator
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from typing import Annotated, Any

import httpx
from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request, Response, status
from fastapi.middleware.cors import CORSMiddleware
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError, SQLAlchemyError
from sqlalchemy.orm import Session

from app import schemas
from app.anywhere import PREFIX, Anywhere, AnywhereError, Boards
from app.buses import nearby_bus_routes
from app.config import Settings
from app.db import Database
from app.email import Mailer, ResendMailer, confirm_message
from app.entrances import load_entrances, side_of
from app.live import next_trains, prev_index, train_positions
from app.logs import configure_logging
from app.matching import NYC, STATUS_LABELS, alert_hits_segment, line_status, watch_window
from app.models import Commute, DailyVisits, Device, EmailAddress, Notification, PushSubscription, aware
from app.mta.alerts import Alert, Severity
from app.mta.bustime import BusTime, BusTimeError
from app.mta.client import MtaClient
from app.mta.elevators import Elevators
from app.mta.static import Direction, Segment, SegmentError, StaticData, load_buses, load_lirr, load_static
from app.mta.trips import LIRR_PREFIX, Arrival
from app.places import PlaceSearch, home
from app.planner import (
    HERE,
    THERE,
    Itinerary,
    PlanError,
    Planner,
    RideStep,
    alert_constraints,
    distance_m,
    walk_seconds,
)
from app.poller import Poller, PollResult, last_poll_at, to_spec
from app.push import Pusher, PushMessage, WebPusher
from app.ratelimit import RateLimitMiddleware, TokenBucketLimiter
from app.walks import WalkRouter

log = logging.getLogger(__name__)


LIVE_WINDOW_S = 15 * 60  # a trip leaving within this still uses live trains
MAX_AHEAD_S = 7 * 24 * 3600  # how far ahead a trip can be planned
EXTRA_WAIT_S = 3.0  # how long our own answer waits for something extra from Transitous
LONG_WALK_S = 20 * 60  # our closest stop is further than this: someone else's may be nearer
WORTH_IT_MIN = 10  # another way has to save this much to be shown next to ours
METRO_NORTH_NAME = "Metro-North Railroad"
METRO_NORTH_SLACK_MIN = 15
METRO_NORTH_WALK_M = 1200
METRO_NORTH = [  # its stations in the city: ours doesn't know them
    (40.7530, -73.9771),  # Grand Central
    (40.8052, -73.9392),  # Harlem-125 St
    (40.8253, -73.9299),  # Yankees-E 153 St
    (40.8542, -73.9196),  # Morris Heights
    (40.8622, -73.9131),  # University Heights
    (40.8743, -73.9109),  # Marble Hill
    (40.8782, -73.9215),  # Spuyten Duyvil
    (40.9040, -73.9141),  # Riverdale
    (40.8258, -73.9152),  # Melrose
    (40.8473, -73.8996),  # Tremont
    (40.8615, -73.8906),  # Fordham
    (40.8666, -73.8831),  # Botanical Garden
    (40.8786, -73.8711),  # Williams Bridge
    (40.8954, -73.8629),  # Woodlawn
    (40.9059, -73.8557),  # Wakefield
]
DEPARTURES_RADIUS_M = 800  # stations within this walk show up under "near me"
DEPARTURES_MAX_STATIONS = 4
# Nothing within that walk (much of Nassau): the closest station and bus stops instead.
FAR_STATION_M = 6000
FAR_BUS_M = 2000
BUS_RADIUS_M = 400  # bus stops are everywhere: only the ones a few minutes away
BUS_MAX_STOPS = 6
MTA_BUS_PREFIX = "BS"  # MTA bus stop ids in the planner; without it, Bus Time's stop code
BOARD_AHEAD_S = 3 * 3600  # a departure board is about soon: not tomorrow morning's first train
PLAN_ROUNDS = 3  # plan, then again around stops the live trains turn out not to reach
SURE_TRAINS = 3  # this many trains in a row not going to your stop: the line isn't, right now
SAME_TRAIN_S = 4 * 60  # a timetable train and a live one this close are the same train
ByStop = dict[tuple[str, str, Direction], list[Arrival]]
COMPASS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"]


def hash_token(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def alert_out(a: Alert, now: int) -> schemas.AlertOut:
    return schemas.AlertOut(
        id=a.id,
        type=a.alert_type,
        severity=int(a.severity),
        header=a.header,
        description=a.description,
        routes=sorted(a.routes),
        active_now=a.is_active(now),
        periods=list(a.periods)[:5],
    )


def bus_key(route: str) -> str:
    """One spelling for a bus route: our "Bx12-SBS" and the alert feed's "BX12+" both give "BX12+"."""
    return route.strip().upper().replace("-SBS", "+")


def lirr_keys(a: Alert) -> Alert:
    """An LIRR alert with our ids: the feed's "4" and "102" are "LI4" and "LI102" here."""
    return replace(
        a,
        routes=frozenset(LIRR_PREFIX + r for r in a.routes),
        entities=tuple(
            replace(e, route=LIRR_PREFIX + e.route, stop_id=LIRR_PREFIX + e.stop_id if e.stop_id else None)
            for e in a.entities
        ),
    )


def _rekey(alert: Alert, key: str) -> Alert:
    """The alert with its routes in `bus_key` spelling, so `line_status` can match it."""
    return replace(alert, routes=frozenset({key}))


def create_app(
    settings: Settings | None = None,
    http: httpx.AsyncClient | None = None,
    pusher: Pusher | None = None,
    static: StaticData | None = None,
    mailer: Mailer | None = None,
) -> FastAPI:
    settings = settings or Settings()
    static = static or load_static()
    db = Database(settings.database_url)
    db.create_all()
    pusher = pusher or WebPusher(settings.vapid_private_key, settings.vapid_subject)
    mailer = mailer or ResendMailer(settings.resend_api_key, settings.email_from, settings.app_url)

    # Built here rather than in the lifespan so the app also works on serverless hosts
    # (Vercel) that may not run lifespan events.
    own_http = http is None
    client_http = http or httpx.AsyncClient(headers={"User-Agent": "subway-alerts (portfolio project)"})
    mta_client = MtaClient(client_http, max_age=settings.feed_max_age_s)
    poller = Poller(db.sessions, mta_client, static, pusher, mailer)

    @contextlib.asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        task = asyncio.create_task(poller.loop(settings.poll_seconds)) if settings.run_poller else None
        try:
            yield
        finally:
            if task:
                task.cancel()
            if own_http:
                await client_http.aclose()

    app = FastAPI(title="NYC Subway Alerts", version="1.0.0", lifespan=lifespan)
    app.state.mta = mta_client
    app.state.poller = poller
    app.add_middleware(
        RateLimitMiddleware,
        limiter=TokenBucketLimiter(settings.rate_limit_per_minute),
        trust_proxy=settings.trust_proxy,
    )
    app.add_middleware(
        CORSMiddleware,
        # capacitor://localhost is the native iPhone app (the web app bundled in a WebView).
        allow_origins=[*settings.cors_origins, "capacitor://localhost"],
        allow_methods=["GET", "POST", "PUT", "DELETE"],
        allow_headers=["Authorization", "Content-Type"],
    )

    # --- dependencies ----------------------------------------------------------------

    def get_session() -> Iterator[Session]:
        yield from db.session()

    SessionDep = Annotated[Session, Depends(get_session)]

    def get_device(session: SessionDep, authorization: Annotated[str | None, Header()] = None) -> Device:
        if not authorization or not authorization.startswith("Bearer "):
            raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Missing device token")
        device = session.scalar(select(Device).where(Device.token_hash == hash_token(authorization[7:])))
        if device is None:
            raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Unknown device token")
        return device

    DeviceDep = Annotated[Device, Depends(get_device)]

    def mta(request: Request) -> MtaClient:
        client: MtaClient = request.app.state.mta
        return client

    MtaDep = Annotated[MtaClient, Depends(mta)]

    def commute_out(c: Commute) -> schemas.CommuteOut:
        legs = []
        for leg in c.legs:
            try:
                seg = static.segment(leg["route"], leg["origin"], leg["destination"])
                direction: str = seg.direction
                stops = len(seg.stops)
            except SegmentError:
                direction, stops = "?", 0
            legs.append(
                schemas.LegOut(
                    **leg,
                    origin_name=static.station_name(leg["origin"]),
                    destination_name=static.station_name(leg["destination"]),
                    direction=direction,
                    stops=stops,
                )
            )
        return schemas.CommuteOut(
            id=c.id,
            name=c.name,
            legs=legs,
            days=[d for d in range(7) if c.days_mask & (1 << d)],
            start=schemas.minutes_to_hhmm(c.start_minute),
            end=schemas.minutes_to_hhmm(c.end_minute),
            lead_minutes=c.lead_minutes,
            gap_alerts=c.gap_alerts,
            enabled=c.enabled,
        )

    def apply(c: Commute, body: schemas.CommuteIn) -> None:
        for leg in body.legs:
            if leg.route not in static.routes:
                raise HTTPException(422, f"Unknown route {leg.route}")
            try:
                static.segment(leg.route, leg.origin, leg.destination)
            except SegmentError as exc:
                raise HTTPException(422, str(exc)) from exc
        c.name = body.name.strip()
        c.legs = [leg.model_dump() for leg in body.legs]
        c.days_mask = sum(1 << d for d in body.days)
        c.start_minute = schemas.hhmm_to_minutes(body.start)
        c.end_minute = schemas.hhmm_to_minutes(body.end)
        c.lead_minutes = body.lead_minutes
        c.gap_alerts = body.gap_alerts
        c.enabled = body.enabled

    def own_commute(session: Session, device: Device, commute_id: int) -> Commute:
        c = session.get(Commute, commute_id)
        if c is None or c.device_id != device.id:  # same 404 either way: don't reveal other ids
            raise HTTPException(404, "Commute not found")
        return c

    # --- public endpoints ------------------------------------------------------------

    @app.get("/health")
    def health() -> dict[str, object]:
        """Always 200 while the app is up. `last_poll` is this process's last poll (None on
        serverless, where every request may land on a fresh instance); `last_poll_at` comes
        from the database, so it covers polls run by any instance, e.g. via /internal/poll."""
        last = poller.last
        try:
            with db.sessions() as session:
                polled = last_poll_at(session)
        except SQLAlchemyError:
            log.warning("health: could not read the last poll time", exc_info=True)
            polled = None
        age = max(0, round((datetime.now(UTC) - polled).total_seconds())) if polled else None
        return {
            "ok": True,
            "last_poll": last.at if last else None,
            "last_poll_at": polled.isoformat() if polled else None,
            "last_poll_age_seconds": age,
        }

    @app.get("/api/meta")
    def meta() -> dict[str, object]:
        return {
            "vapid_public_key": settings.vapid_public_key,
            "push_enabled": bool(settings.vapid_private_key),
            "email_enabled": mailer.enabled,
        }

    @app.get("/api/stations")
    def stations(response: Response) -> dict[str, object]:
        response.headers["Cache-Control"] = "public, max-age=86400"
        return {
            "routes": static.routes,
            "stations": {sid: {"name": s["name"], "routes": s["routes"]} for sid, s in static.stations.items()},
            "route_stations": {r: static.stations_for_route(r) for r in static.routes},
        }

    @app.get("/api/status", response_model=schemas.StatusOut)
    async def line_statuses(
        client: MtaDep,
        buses: Annotated[str | None, Query(max_length=400, description="MTA bus routes, comma-separated")] = None,
        lirr: Annotated[str | None, Query(max_length=200, description="LIRR branches: LI1,LI4")] = None,
    ) -> schemas.StatusOut:
        """Every subway line's status; with `buses` and `lirr`, also those bus routes and LIRR
        branches (the app asks for the ones near you)."""
        try:
            ts, alerts = await client.alerts()
        except Exception as exc:
            raise HTTPException(503, "MTA alerts feed is unavailable right now") from exc
        now = int(datetime.now(UTC).timestamp())

        def out(route: str, worst: Severity, active: list[Alert]) -> schemas.LineStatusOut:
            return schemas.LineStatusOut(
                route=route,
                status=STATUS_LABELS[worst],
                severity=int(worst),
                alerts=[alert_out(a, now) for a in active],
            )

        lines = [out(route, *line_status(route, alerts, now)) for route in static.routes]
        wanted = [r.strip() for r in (buses or "").split(",") if r.strip()][:40]
        if wanted:
            try:
                _, bus_alerts = await client.bus_alerts()
            except Exception:  # noqa: BLE001 - any feed failure: still answer with the subway
                log.warning("bus alerts feed unavailable; showing subway status only")
            else:
                # The feed writes "Bx12+" for our "Bx12-SBS"; compare on one spelling.
                for route in wanted:
                    key = bus_key(route)
                    hits = [a for a in bus_alerts if key in {bus_key(r) for r in a.routes}]
                    lines.append(out(route, *line_status(key, [_rekey(a, key) for a in hits], now)))
        branches = [r.strip() for r in (lirr or "").split(",") if r.strip().startswith(LIRR_PREFIX)][:20]
        if branches:
            try:
                _, rail_alerts = await client.lirr_alerts()
            except Exception:  # noqa: BLE001 - any feed failure: still answer with the subway
                log.warning("LIRR alerts feed unavailable; showing subway status only")
            else:
                # The feed uses the LIRR's own ids ("4"); ours carry a prefix ("LI4").
                rekeyed = [replace(a, routes=frozenset(LIRR_PREFIX + r for r in a.routes)) for a in rail_alerts]
                lines.extend(out(r, *line_status(r, rekeyed, now)) for r in branches)
        return schemas.StatusOut(feed_timestamp=ts, lines=lines)

    # The planner searches the subway, the LIRR and the buses (MTA and NICE); line status
    # and commute alerts are subway-only.
    planner = Planner(static.merged(load_lirr()).merged(load_buses()))
    net = planner.static
    bus_time = BusTime(client_http, settings.bus_time_key) if settings.bus_time_key else None
    places = PlaceSearch(client_http)
    walks = WalkRouter(client_http)
    anywhere = Anywhere(client_http)
    entrances = load_entrances()

    @app.get("/api/places", response_model=list[schemas.PlaceOut])
    async def search_places(
        response: Response, q: Annotated[str, Query(min_length=3, max_length=100)]
    ) -> list[schemas.PlaceOut]:
        """Addresses and landmarks matching free text, for planning a trip to or from
        anywhere, not just a station. See places.py. Nothing about the search is stored."""
        found = await places.search(q)
        response.headers["Cache-Control"] = "public, max-age=3600"
        return [schemas.PlaceOut(name=p.name, detail=p.detail, lat=p.lat, lon=p.lon) for p in found]

    @app.post("/api/places", response_model=list[schemas.PlaceOut])
    async def search_places_near(body: schemas.PlaceSearchIn) -> list[schemas.PlaceOut]:
        """The same search, with places near you first. A POST so where you are stays out of
        our URLs and logs."""
        near = (body.lat, body.lon) if body.lat is not None and body.lon is not None else None
        found = await places.search(body.q, near)
        return [schemas.PlaceOut(name=p.name, detail=p.detail, lat=p.lat, lon=p.lon) for p in found]

    @app.post("/api/places/at", response_model=schemas.PlaceOut | None)
    async def place_at(body: schemas.NearbyIn) -> schemas.PlaceOut | None:
        """The address at a spot picked on the map ("76 Nottingham Road"), or null when
        neither geocoder knows one. A POST so the spot stays out of our URLs and logs."""
        found = await places.at(body.lat, body.lon)
        return schemas.PlaceOut(**vars(found)) if found else None

    @app.post("/api/buses/nearby", response_model=list[schemas.NearbyBusOut])
    def buses_nearby(body: schemas.NearbyIn) -> list[schemas.NearbyBusOut]:
        """Bus routes with a stop within walking distance, with their lines to draw. A POST
        so your location stays out of URLs and logs. See buses.py. Nothing is stored."""
        return [schemas.NearbyBusOut(**vars(b)) for b in nearby_bus_routes(net, body.lat, body.lon)]

    @app.post("/api/walk", response_model=schemas.WalkOut)
    async def walk_path(body: schemas.WalkIn) -> schemas.WalkOut:
        """The street path for one walk of a trip, to draw on the map. A POST so the points
        stay out of URLs and logs. See walks.py. Nothing is stored."""
        found = await walks.path((body.start.lat, body.start.lon), (body.end.lat, body.end.lon))
        return schemas.WalkOut(coordinates=found or [])

    # NYC and Long Island (the LIRR runs out to Montauk).
    Lat = Annotated[float | None, Query(ge=40.4, le=41.2)]
    Lon = Annotated[float | None, Query(ge=-74.3, le=-71.8)]
    Label = Annotated[str | None, Query(max_length=100)]

    @app.get("/api/plan", response_model=schemas.PlanOut)
    async def plan_trip(
        client: MtaDep,
        to_station: Annotated[str | None, Query(alias="to", max_length=10)] = None,
        from_station: Annotated[str | None, Query(alias="from", max_length=10)] = None,
        lat: Lat = None,
        lon: Lon = None,
        to_lat: Lat = None,
        to_lon: Lon = None,
        from_label: Label = None,
        to_label: Label = None,
        at: Annotated[int | None, Query(description="leave at this time (unix seconds), default now")] = None,
    ) -> schemas.PlanOut:
        """Fastest subway trips leaving now. Each end is a station (`from`, `to`) or a
        point in NYC (`lat`/`lon`, `to_lat`/`to_lon`): your location or a place from
        /api/places, with a walk to or from the stations near it. `from_label` and
        `to_label` name a point in the answer ("Barclays Center"); default "Your location".

        The route search uses the schedule (see planner.py) and avoids suspended track;
        the first train's wait then comes from live arrivals when the feed has them.
        Positions are used for this one search and never stored or logged."""
        origin: str | dict[str, int]
        destination: str | dict[str, int]
        try:
            if from_station:
                origin = from_station
            elif lat is not None and lon is not None:
                origin = planner.nearby(lat, lon)
            else:
                raise HTTPException(422, "Pick a starting station or share your location")
            if to_station:
                destination = to_station
            elif to_lat is not None and to_lon is not None:
                destination = planner.nearby(to_lat, to_lon)
            else:
                raise HTTPException(422, "Pick where you're going")
        except PlanError as exc:
            raise HTTPException(422, str(exc)) from exc
        start = (lat, lon) if not from_station and lat is not None and lon is not None else None
        end = (to_lat, to_lon) if not to_station and to_lat is not None and to_lon is not None else None
        from_name = net.station_name(origin) if isinstance(origin, str) else from_label or "Your location"
        to_name = net.station_name(destination) if isinstance(destination, str) else to_label or "Destination"
        now_dt = datetime.now(NYC)
        # Leaving later: plan from the schedule at that time. Live trains only describe the
        # next half hour or so, so they're used only when leaving (about) now.
        later = at is not None and at > now_dt.timestamp() + LIVE_WINDOW_S
        asked = int(now_dt.timestamp())
        if at is not None and not now_dt.timestamp() - 3600 <= at <= now_dt.timestamp() + MAX_AHEAD_S:
            raise HTTPException(422, "Pick a time within the next week")
        if at is not None and at > asked:
            now_dt = datetime.fromtimestamp(at, NYC)
        now = int(now_dt.timestamp())
        lifts_task = asyncio.gather(client.elevators(), return_exceptions=True)
        alerts, alerts_ok = await train_alerts(client)
        [lifts_res] = await lifts_task
        lifts = None if isinstance(lifts_res, BaseException) else lifts_res
        limits = alert_constraints(alerts, now, net.station_name)
        unreachable: set[tuple[str, Direction, str]] = set()  # stops no train of that line goes to now
        by_stop: ByStop = {}
        options: list[Itinerary] = []
        for _ in range(PLAN_ROUNDS):
            try:
                # In a thread: a long trip's alternatives take a few hundred ms of pure CPU.
                options = await asyncio.to_thread(
                    planner.options,
                    origin,
                    destination,
                    now_dt,
                    blocked=limits.blocked,
                    delayed=limits.delayed,
                    skipped=limits.skipped | unreachable,
                    budget_s=0.6,
                )
            except PlanError as exc:
                if unreachable and options:
                    break  # the trains running now leave no way through: show what there was
                raise HTTPException(404 if "Unknown" in str(exc) else 422, str(exc)) from exc
            if later:
                break
            by_stop = await live_boards(client, options, asked)
            # The schedule draws every line's whole route; on a weekend or at night part of it
            # may not run. The live trains show that: plan again around the stops they skip.
            dead = {d for o in options if (d := dead_end(o, by_stop, now))}
            if dead <= unreachable:
                break
            unreachable |= dead
        active = [a for a in alerts if a.is_active(now)]
        # A trip can fall out here: its last connection has already gone.
        shown = [
            out
            for o in options
            if (out := plan_option(o, by_stop, active, now, from_name, to_name, lifts, start, end)) is not None
        ]
        if not shown:
            raise HTTPException(422, "No more trains for that trip tonight. Try a later time")
        # Live waits can reorder the options, so sort by what the rider will see.
        shown.sort(key=lambda o: o.total_minutes)
        return schemas.PlanOut(
            from_name=from_name,
            to_name=to_name,
            generated_at=now,
            options=shown,
            alerts_ok=alerts_ok,
        )

    async def train_alerts(client: MtaClient) -> tuple[list[Alert], bool]:
        """Subway and LIRR alerts, and whether both could be read. A feed that fails leaves
        its alerts out: a plan from the schedule beats no plan, as long as we say so."""
        subway, rail = await asyncio.gather(client.alerts(), client.lirr_alerts(), return_exceptions=True)
        alerts = [] if isinstance(subway, BaseException) else list(subway[1])
        if not isinstance(rail, BaseException):
            alerts += [lirr_keys(a) for a in rail[1]]
        return alerts, not isinstance(subway, BaseException) and not isinstance(rail, BaseException)

    @app.post("/api/trip/check", response_model=schemas.TripCheckOut)
    async def check_trip(body: schemas.TripCheckIn, client: MtaDep) -> schemas.TripCheckOut:
        """Is the rest of a trip under way still running? The app asks every minute while it
        guides you. Just lines and stops, never where you are; nothing is stored."""
        now = int(datetime.now(NYC).timestamp())
        alerts, ok = await train_alerts(client)
        limits = alert_constraints(alerts, now, net.station_name)
        active = [a for a in alerts if a.is_active(now)]
        out = []
        for leg in body.legs:
            hops = zip(leg.stops, leg.stops[1:], strict=False)
            shut = (i for i, (a, b) in enumerate(hops) if limits.blocked(leg.route, leg.direction, a, b))
            seg = Segment(route=leg.route, direction=leg.direction, stops=tuple(leg.stops))
            out.append(
                schemas.LegCheckOut(
                    closed_from=next(shut, None),
                    skips_yours=(leg.route, leg.direction, leg.stops[-1]) in limits.skipped,
                    alerts=[alert_out(a, now) for a in active if alert_hits_segment(a, seg)],
                )
            )
        return schemas.TripCheckOut(legs=out, alerts_ok=ok)

    async def live_boards(client: MtaClient, options: list[Itinerary], now: int) -> ByStop:
        """Live trains for these trips: every train line boarded first, and every LIRR train
        (they're far enough apart that a connection needs the real one)."""
        first_rides = [o.rides[0] for o in options if o.rides]
        rides = first_rides + [r for o in options for r in o.rides[1:] if net.is_rail(r.route)]
        routes = {r.route for r in rides if not net.is_bus(r.route)}
        by_stop: ByStop = dict((await client.trips(routes)).by_stop()) if routes else {}
        # The first bus of a trip: live arrivals at its stop from MTA Bus Time.
        bus_stops = {r.stops[0] for r in first_rides if r.stops[0].startswith(MTA_BUS_PREFIX)}
        buses = await live_buses(bus_stops) if bus_stops else {}
        for (stop, route), minutes in buses.items():
            for d in {r.direction for r in first_rides if r.stops[0] == stop and r.route == route}:
                by_stop.setdefault((route, stop, d), []).extend(
                    Arrival(trip_id="", route=route, station=stop, direction=d, time=now + m * 60) for m in minutes
                )
        return by_stop

    def dead_end(itinerary: Itinerary, by_stop: ByStop, now: int) -> tuple[str, Direction, str] | None:
        """The first subway ride's last stop, if the next trains all end or turn off before it."""
        if not itinerary.rides:
            return None
        ride = itinerary.rides[0]
        if net.mode(ride.route) != "subway":
            return None
        coming = [a for a in by_stop.get((ride.route, ride.stops[0], ride.direction), []) if a.time >= now]
        if len(coming) < SURE_TRAINS or any(a.reaches(ride.stops[-1]) for a in coming):
            return None
        return (ride.route, ride.direction, ride.stops[-1])

    def catchable(step: RideStep, by_stop: ByStop, ready: int) -> tuple[list[int], bool]:
        """When the next few trains you can take for this ride leave, from `ready` (unix
        seconds) on, and whether that's live. Live ones must go to your stop."""
        here = by_stop.get((step.route, step.stops[0], step.direction), [])
        live = [a.time for a in here if a.time >= ready and a.reaches(step.stops[-1])]
        if live:
            return live[:3], True
        if step.route not in net.timetabled:
            return [], False
        return scheduled(step.route, step.stops[0], step.direction, ready, here, step.stops[-1]), False

    def scheduled(
        route: str, stop: str, direction: Direction, ready: int, live: list[Arrival], to: str | None
    ) -> list[int]:
        """The next few timetable departures, in unix seconds. The timetable doesn't say where
        each train goes, but the live feed does for the ones it has: leave out those that
        don't go `to` your stop."""
        times = [ready + s for s in net.departures(stop, route, direction, datetime.fromtimestamp(ready, NYC), 8)]
        elsewhere = [a.time for a in live if to is not None and not a.reaches(to)]
        return [t for t in times if all(abs(t - e) > SAME_TRAIN_S for e in elsewhere)][:3]

    def stop_out(stop: str, offset_s: int = 0) -> schemas.PlanStopOut:
        info = net.stations[stop]
        return schemas.PlanStopOut(id=stop, name=info["name"], lat=info["lat"], lon=info["lon"], offset_s=offset_s)

    def entrance_for(
        frm: str, to: str, start: tuple[float, float] | None, end: tuple[float, float] | None
    ) -> schemas.EntranceOut | None:
        """For the walk from where you are: the station's entrance nearest to you. For the
        walk to where you're going: the exit nearest to it. Transfers stay inside."""
        if frm == HERE and start and to in net.stations:
            station, point, leaving = to, start, False
        elif to == THERE and end and frm in net.stations:
            station, point, leaving = frm, end, True
        else:
            return None
        e = entrances.nearest(planner.complex_of(station), point[0], point[1], leaving=leaving)
        if e is None:
            return None
        info = net.stations[station]
        return schemas.EntranceOut(
            lat=e.lat, lon=e.lon, kind=e.kind, side=side_of(info["lat"], info["lon"], e.lat, e.lon)
        )

    def elevator_fields(step: RideStep, lifts: Elevators | None) -> dict[str, Any]:
        """Elevators out where you get on and off this train, and whether those stations
        are step-free. Only subway stations are in the MTA's elevator feed."""
        if lifts is None or net.mode(step.route) != "subway":
            return {}
        ends = (step.stops[0], step.stops[-1])
        return {
            "elevators": [
                schemas.ElevatorOut(
                    station_name=o.station_name,
                    serving=o.serving,
                    reason=o.reason,
                    until=o.until,
                    alternative=o.alternative,
                )
                for o in lifts.at(*ends)
            ],
            "accessible": [s in lifts.accessible for s in ends],
        }

    def plan_option(
        itinerary: Itinerary,
        by_stop: ByStop,
        alerts: list[Alert],
        now: int,
        from_name: str = "Your location",
        to_name: str = "Destination",
        lifts: Elevators | None = None,
        start: tuple[float, float] | None = None,
        end: tuple[float, float] | None = None,
    ) -> schemas.PlanOptionOut | None:
        """One way to go, as the app shows it. None if a train it needs doesn't run any more."""
        steps: list[schemas.PlanStepOut] = []
        elapsed = 0
        worst = 0
        for i, step in enumerate(itinerary.steps):
            if not isinstance(step, RideStep):
                minutes = max(1, round(step.walk_s / 60)) if step.walk_s else 0
                elapsed += step.walk_s
                steps.append(
                    schemas.PlanStepOut(
                        kind="walk",
                        minutes=minutes,
                        from_name=from_name if step.from_station == HERE else net.station_name(step.from_station),
                        to_name=to_name if step.to_station == THERE else net.station_name(step.to_station),
                        # The station to walk to; the last walk (to a place) has none.
                        to_id=None if step.to_station == THERE else step.to_station,
                        entrance=entrance_for(step.from_station, step.to_station, start, end),
                    )
                )
                continue
            wait_s, live, upcoming = step.wait_s, False, []
            first = all(not isinstance(p, RideStep) for p in itinerary.steps[:i])
            # A live first train moves everything after it, so a train that runs to a timetable
            # is looked up again for when you really get there. Other lines keep the usual wait.
            if first or step.route in net.timetabled:
                times, live = catchable(step, by_stop, now + elapsed)
                if times:
                    wait_s = times[0] - now - elapsed
                    upcoming = [(t - now) // 60 for t in times]
                elif step.route in net.timetabled:
                    return None
            departs_at = now + elapsed + wait_s
            seg = Segment(route=step.route, direction=step.direction, stops=step.stops)
            hits = [a for a in alerts if alert_hits_segment(a, seg)]
            worst = max([worst, *(int(a.severity) for a in hits)])
            terminal = planner.terminal(step.route, step.direction, step.stops[0])
            elapsed += wait_s + step.ride_s
            steps.append(
                schemas.PlanStepOut(
                    kind="ride",
                    minutes=max(1, round(step.ride_s / 60)),
                    route=step.route,
                    direction=step.direction,
                    toward=toward_of(step.route, step.direction, terminal),
                    mode=net.mode(step.route),
                    agency=net.routes.get(step.route, {}).get("agency"),
                    route_name=net.routes.get(step.route, {}).get("name"),
                    color=net.routes.get(step.route, {}).get("color"),
                    text_color=net.routes.get(step.route, {}).get("text_color"),
                    stops=[stop_out(s, off) for s, off in zip(step.stops, step.offsets, strict=True)],
                    wait_minutes=round(wait_s / 60),
                    departs_at=departs_at,
                    live=live,
                    next_trains=upcoming,
                    alerts=[alert_out(a, now) for a in hits],
                    **elevator_fields(step, lifts),
                )
            )
        return schemas.PlanOptionOut(
            total_minutes=max(1, round(elapsed / 60)),
            arrive_at=now + elapsed,
            transfers=itinerary.transfers,
            worst_severity=worst,
            steps=steps,
        )

    prev = prev_index(planner.edges)
    coords = {sid: (float(s["lat"]), float(s["lon"])) for sid, s in net.stations.items()}

    @app.post("/api/plan", response_model=schemas.PlanOut)
    async def plan_trip_private(body: schemas.PlanIn, client: MtaDep) -> schemas.PlanOut:
        """Trips between any two places. Asked for in the body, so where you are stays out of
        URLs and logs (the GET is for apps installed before this existed).

        Our own planner answers for the city and Long Island. Transitous (see anywhere.py)
        answers for everywhere else, and adds Metro-North inside the city."""
        start = end_point(body.from_station, body.lat, body.lon)
        end = end_point(body.to_station, body.to_lat, body.to_lon)
        reach = [reach_s(p) if p else 0 for p in (start, end)]
        if start is None or end is None or not needs_anywhere(start, end, reach):
            return await plan_trip(client=client, **body.model_dump())

        now = int(datetime.now(NYC).timestamp())
        if body.at is not None and not now - 3600 <= body.at <= now + MAX_AHEAD_S:
            raise HTTPException(422, "Pick a time within the next week")
        leave = max(now, body.at or now)
        from_name = net.station_name(body.from_station) if body.from_station else body.from_label or "Your location"
        to_name = net.station_name(body.to_station) if body.to_station else body.to_label or "Destination"
        ours: schemas.PlanOut | HTTPException | None = None
        wide = asyncio.create_task(anywhere.plan(start, end, leave, leave > now, from_name, to_name))
        if None not in reach:
            try:
                ours = await plan_trip(client=client, **body.model_dump())
            except HTTPException as exc:
                ours = exc
        try:
            # With an answer of our own, theirs is only a bonus: don't hold it up for long.
            options, timezone = await asyncio.wait_for(
                wide, EXTRA_WAIT_S if isinstance(ours, schemas.PlanOut) else None
            )
        except (AnywhereError, TimeoutError):
            if isinstance(ours, schemas.PlanOut):
                return ours
            raise HTTPException(503, "Couldn't look up trips there just now. Try again in a moment") from None
        if isinstance(ours, schemas.PlanOut):
            # Theirs only where it helps: a railroad we don't have, or a way that's clearly faster.
            best = min(o.total_minutes for o in ours.options)
            better = [
                o
                for o in options
                if (rides_metro_north(o) and o.total_minutes <= best + METRO_NORTH_SLACK_MIN)
                or o.total_minutes <= best - WORTH_IT_MIN
            ]
            ours.options = sorted([*ours.options, *better[:2]], key=lambda o: o.total_minutes)
            return ours
        if not options:
            raise HTTPException(422, "No trains or buses found for that trip. That area may not publish its timetables")
        return schemas.PlanOut(
            from_name=from_name, to_name=to_name, generated_at=leave, options=options, timezone=timezone
        )

    def end_point(station: str | None, lat: float | None, lon: float | None) -> tuple[float, float] | None:
        if station:
            return coords.get(station)
        return (lat, lon) if lat is not None and lon is not None else None

    def reach_s(point: tuple[float, float]) -> int | None:
        """How long a walk the closest stop of our own network is, or None if out of reach."""
        try:
            return min(planner.nearby(*point).values())
        except PlanError:
            return None

    def needs_anywhere(start: tuple[float, float], end: tuple[float, float], reach: list[int | None]) -> bool:
        if any(r is None or r > LONG_WALK_S for r in reach) or not (home(*start) and home(*end)):
            return True
        a, b = metro_north(start), metro_north(end)
        return bool(a and b and a != b)

    def metro_north(point: tuple[float, float]) -> tuple[float, float] | None:
        """The city's Metro-North station near a point."""
        near = min(METRO_NORTH, key=lambda s: distance_m(*point, *s))
        return near if distance_m(*point, *near) <= METRO_NORTH_WALK_M else None

    def rides_metro_north(option: schemas.PlanOptionOut) -> bool:
        return any(s.agency == METRO_NORTH_NAME for s in option.steps)

    @app.get("/api/departures", response_model=schemas.DeparturesOut)
    async def departures(
        client: MtaDep,
        response: Response,
        station: Annotated[str | None, Query(max_length=150)] = None,
        lat: Lat = None,
        lon: Lon = None,
        to: Annotated[str | None, Query(max_length=150, description="only trains that stop here too")] = None,
    ) -> schemas.DeparturesOut:
        """Departure boards: the next trains of every line and direction at a station (and
        the rest of its complex), or at the stations within a walk of a point. The subway
        and the LIRR come from live arrivals; the LIRR falls back to its timetable."""
        now = int(datetime.now(NYC).timestamp())
        walks: dict[str, int | None] = {}
        far = False  # nothing close by: look further
        if station and station.startswith(PREFIX):
            try:
                there = await anywhere.at_stop(station.removeprefix(PREFIX), now)
            except AnywhereError:
                raise HTTPException(503, "Couldn't load times for that stop just now") from None
            response.headers["Cache-Control"] = "no-store"
            return schemas.DeparturesOut(
                generated_at=now, stations=there.stations, bus_stops=there.bus_stops, timezone=there.timezone
            )
        if station and station in planner.bus_stops:
            # A bus stop (tapped on a trip): its own buses, no train boards.
            response.headers["Cache-Control"] = "no-store"
            keys = {k: (0.0, station) for k in planner.serves[station] if has_next_stop(station, *k)}
            return schemas.DeparturesOut(
                generated_at=now,
                stations=[],
                bus_stops=await bus_stops_out(keys, walk=False),
                buses_enabled=bus_time is not None,
            )
        if station:
            if station not in net.stations:
                raise HTTPException(404, "Unknown station")
            walks = dict.fromkeys(sorted(planner.complex_of(station)))
        elif lat is not None and lon is not None:
            near = sorted(
                (distance_m(lat, lon, s["lat"], s["lon"]), sid)
                for sid, s in net.stations.items()
                if sid not in planner.bus_stops and distance_m(lat, lon, s["lat"], s["lon"]) <= DEPARTURES_RADIUS_M
            )
            if not near:
                closest = min(
                    (distance_m(lat, lon, s["lat"], s["lon"]), sid)
                    for sid, s in net.stations.items()
                    if sid not in planner.bus_stops
                )
                far = True
                near = [closest] if closest[0] <= FAR_STATION_M else []
            walks = {sid: max(1, round(walk_seconds(d) / 60)) for d, sid in near[:DEPARTURES_MAX_STATIONS]}
        else:
            raise HTTPException(422, "Pick a station or share your location")
        routes = {r for sid in walks for r in net.stations[sid]["routes"]}
        trips = await client.trips(routes) if routes else None
        by_stop = trips.by_stop() if trips else {}
        out = []
        for sid, walk in walks.items():
            info = net.stations[sid]
            boards: list[schemas.BoardOut] = []
            for route in info["routes"]:
                rail = net.is_rail(route)
                for direction in ("N", "S"):
                    minutes = next_trains(by_stop, sid, [route], now, to=to).get((route, direction), [])
                    live = bool(minutes)
                    if rail and not minutes:  # no live LIRR data: the timetable
                        here = by_stop.get((route, sid, direction), [])
                        soon = scheduled(route, sid, direction, now, here, to)
                        minutes = [(t - now) // 60 for t in soon if t - now <= BOARD_AHEAD_S]
                    terminal = planner.terminal(route, direction, sid)
                    if not minutes or terminal == sid:
                        continue
                    meta = net.routes.get(route, {})
                    boards.append(
                        schemas.BoardOut(
                            route=route,
                            direction=direction,
                            toward=net.station_name(terminal) if terminal else None,
                            mode="lirr" if rail else "subway",
                            color=meta.get("color"),
                            text_color=meta.get("text_color"),
                            minutes=minutes,
                            live=live,
                        )
                    )
            boards.sort(key=lambda b: b.minutes[0])
            out.append(
                schemas.DepartureStationOut(
                    id=sid, name=info["name"], lat=info["lat"], lon=info["lon"], walk_minutes=walk, boards=boards
                )
            )
        bus_stops = await bus_boards(lat, lon, far) if lat is not None and lon is not None and not station else []
        response.headers["Cache-Control"] = "no-store"
        return schemas.DeparturesOut(
            generated_at=now, stations=out, bus_stops=bus_stops, buses_enabled=bus_time is not None
        )

    @app.post("/api/departures/near", response_model=schemas.DeparturesOut)
    async def departures_near(body: schemas.NearbyIn, client: MtaDep, response: Response) -> schemas.DeparturesOut:
        """The same boards around a point: you, or a spot picked on the map. A POST so the
        point stays out of URLs and logs. Nothing is stored."""
        point = (body.lat, body.lon)
        reach = reach_s(point)
        if reach is not None and reach <= LONG_WALK_S and home(*point):
            if metro_north(point) is None:
                return await departures(client, response, None, *point)
            ours, theirs = await asyncio.gather(
                departures(client, response, None, *point), around(point, [METRO_NORTH_NAME], far=False)
            )
            ours.stations = sorted([*ours.stations, *(theirs.stations if theirs else [])], key=walk_of)
            return ours
        there = await around(point)
        if there is None or not (there.stations or there.bus_stops):
            if reach is not None:
                return await departures(client, response, None, *point)  # ours, further off
            if there is None:
                raise HTTPException(503, "Couldn't load times around there just now")
        response.headers["Cache-Control"] = "no-store"
        return schemas.DeparturesOut(
            generated_at=int(datetime.now(NYC).timestamp()),
            stations=there.stations,
            bus_stops=there.bus_stops,
            timezone=there.timezone,
        )

    async def around(point: tuple[float, float], agencies: Iterable[str] = (), far: bool = True) -> Boards | None:
        """What Transitous has around a point, or None if it can't be reached."""
        try:
            asked = anywhere.near(*point, int(datetime.now(NYC).timestamp()), agencies, far)
            return await asyncio.wait_for(asked, EXTRA_WAIT_S if agencies else None)
        except (AnywhereError, TimeoutError):
            return None

    def walk_of(station: schemas.DepartureStationOut) -> int:
        return station.walk_minutes or 0

    def toward_of(route: str, direction: Direction, terminal: str | None) -> str | None:
        """Where the train or bus is headed: a bus's headsign, a train's last stop."""
        sign = net.routes.get(route, {}).get("toward", {}).get(direction)
        return sign or (net.station_name(terminal) if terminal else None)

    async def live_buses(stops: Iterable[str]) -> dict[tuple[str, str], list[int]]:
        """(stop, route) -> minutes until the next buses: from MTA Bus Time with a key, else
        from Transitous. Empty when that's down: the schedule still answers."""
        stops = list(stops)
        if bus_time is None:
            spots = {s.removeprefix(MTA_BUS_PREFIX): coords[s] for s in stops}
            try:
                found = await asyncio.wait_for(
                    anywhere.live_buses(spots, int(datetime.now(NYC).timestamp())), EXTRA_WAIT_S
                )
            except (AnywhereError, TimeoutError, KeyError, ValueError, TypeError):
                return {}
            spelled = {(s, bus_key(r)): r for s in stops for r, _ in planner.serves[s]}
            return {
                (MTA_BUS_PREFIX + s, spelled[(MTA_BUS_PREFIX + s, bus_key(r))]): m
                for (s, r), m in found.items()
                if (MTA_BUS_PREFIX + s, bus_key(r)) in spelled
            }
        results = await asyncio.gather(
            *(bus_time.arrivals(s.removeprefix(MTA_BUS_PREFIX)) for s in stops), return_exceptions=True
        )
        out: dict[tuple[str, str], list[int]] = {}
        for stop, arrivals in zip(stops, results, strict=True):
            if isinstance(arrivals, BaseException):
                log.warning("bus arrivals: %s", arrivals)
                continue
            for a in arrivals:
                if a.minutes is not None:
                    out.setdefault((stop, a.route), []).append(a.minutes)
        return out

    async def bus_boards(lat: float, lon: float, far: bool = False) -> list[schemas.BusStopOut]:
        """The bus stops around a point, from the schedule (MTA and NICE): the closest stop
        of each route and direction, with when the next buses come. Live from MTA Bus Time
        when there's a key; otherwise the timetable (NICE) or how often they run."""
        nearest: dict[tuple[str, Direction], tuple[float, str]] = {}
        around = planner.nearby_bus_stops(lat, lon, BUS_RADIUS_M)
        if far and not around:
            around = planner.nearby_bus_stops(lat, lon, FAR_BUS_M)
        for sid, d in around.items():
            for key in planner.serves[sid]:
                if (key not in nearest or d < nearest[key][0]) and has_next_stop(sid, *key):
                    nearest[key] = (d, sid)
        return await bus_stops_out(nearest)

    async def bus_stops_out(
        nearest: dict[tuple[str, Direction], tuple[float, str]], walk: bool = True
    ) -> list[schemas.BusStopOut]:
        """Boards for bus stops: `nearest` maps each route and direction to (distance, stop)."""
        by_stop: dict[str, list[tuple[str, Direction]]] = defaultdict(list)
        for key, (_, sid) in nearest.items():
            by_stop[sid].append(key)
        picked = sorted(by_stop, key=lambda s: nearest[by_stop[s][0]][0])[:BUS_MAX_STOPS]
        live = await live_buses(s for s in picked if s.startswith(MTA_BUS_PREFIX))
        now_dt = datetime.now(NYC)
        out = []
        for sid in picked:
            info = net.stations[sid]
            boards = []
            for route, direction in sorted(by_stop[sid]):
                meta = net.routes.get(route, {})
                minutes = sorted(live.get((sid, route), []))[:3]
                headway = net.scheduled_headway(route, direction, now_dt)
                if route in net.timetabled:
                    soon = net.departures(sid, route, direction, now_dt)
                    minutes = [s // 60 for s in soon if s <= BOARD_AHEAD_S]
                    if not minutes:
                        continue  # no more buses today
                elif headway is None and not minutes:
                    continue  # not running at this hour
                boards.append(
                    schemas.BusBoardOut(
                        route=route,
                        destination=toward_of(route, direction, planner.terminal(route, direction, sid)) or "",
                        color=meta.get("color"),
                        text_color=meta.get("text_color"),
                        minutes=minutes,
                        live=(sid, route) in live,
                        every_minutes=round(headway / 60) if headway else None,
                        agency=meta.get("agency"),
                    )
                )
            if boards:
                out.append(
                    schemas.BusStopOut(
                        code=sid,
                        name=info["name"],
                        lat=info["lat"],
                        lon=info["lon"],
                        direction=heading(sid, *by_stop[sid][0]),
                        walk_minutes=max(1, round(walk_seconds(nearest[by_stop[sid][0]][0]) / 60)) if walk else None,
                        boards=boards,
                    )
                )
        return out

    def has_next_stop(stop: str, route: str, direction: Direction) -> bool:
        """False at the last stop of a route: nobody boards there."""
        return any(r == route and d == direction for r, d, _, _ in planner.edges.get(stop, ()))

    def heading(stop: str, route: str, direction: Direction) -> str | None:
        """Which way buses leave this stop ("SW"): toward the next stop on the route."""
        nxt = next((b for r, d, b, _ in planner.edges.get(stop, ()) if r == route and d == direction), None)
        if nxt is None:
            return None
        a, b = net.stations[stop], net.stations[nxt]
        east = (b["lon"] - a["lon"]) * math.cos(math.radians(a["lat"]))
        bearing = math.degrees(math.atan2(east, b["lat"] - a["lat"])) % 360
        return COMPASS[round(bearing / 45) % 8]

    @app.get("/api/buses/live", response_model=list[schemas.LiveBusOut])
    async def buses_live(
        response: Response,
        stop: Annotated[str, Query(max_length=10)],
        route: Annotated[str, Query(max_length=10)],
    ) -> list[schemas.LiveBusOut]:
        """Where the next buses of a route are, on their way to a stop. MTA only: NICE
        doesn't publish its buses' positions, so those come back empty."""
        response.headers["Cache-Control"] = "no-store"
        if stop not in planner.bus_stops:
            raise HTTPException(404, "Unknown bus stop")
        if bus_time is None or not stop.startswith(MTA_BUS_PREFIX):
            return []
        try:
            coming = await bus_time.arrivals(stop.removeprefix(MTA_BUS_PREFIX))
        except BusTimeError as exc:
            log.warning("live buses: %s", exc)
            return []
        return [
            schemas.LiveBusOut(lat=b.lat, lon=b.lon, minutes=b.minutes, distance=b.distance)
            for b in coming
            if bus_key(b.route) == bus_key(route) and b.lat is not None and b.lon is not None
        ][:3]

    @app.get("/api/trains", response_model=schemas.TrainsOut)
    async def trains(
        client: MtaDep,
        routes: Annotated[str, Query(max_length=60, description="comma-separated subway or LIRR routes")],
    ) -> schemas.TrainsOut:
        """Where each train on these lines is now, estimated from its next predicted stop."""
        wanted = {r for r in routes.split(",") if r in net.routes and not net.is_bus(r)}
        if not wanted:
            raise HTTPException(422, "Pick at least one subway or LIRR line")
        now = int(datetime.now(NYC).timestamp())
        feed = await client.trips(wanted)
        found = train_positions(feed.arrivals, now, prev, coords, wanted)
        return schemas.TrainsOut(
            generated_at=now,
            trains=[
                schemas.TrainOut(
                    trip_id=t.trip_id,
                    route=t.route,
                    direction=t.direction,
                    lat=t.lat,
                    lon=t.lon,
                    next_stop=t.next_stop,
                    eta_s=t.eta_s,
                    at_station=t.at_station,
                )
                for t in found
            ],
        )

    @app.post("/api/visit", status_code=204)
    def count_visit(session: SessionDep) -> None:
        """Called once per browser per day (the browser remembers it already counted).
        Stores only a per-day total: no cookies, IPs, or user agents."""
        today = datetime.now(NYC).date()
        row = session.get(DailyVisits, today)
        if row is None:
            session.add(DailyVisits(day=today, visits=1))
            try:
                session.commit()
                return
            except IntegrityError:
                session.rollback()
                row = session.get(DailyVisits, today)
        assert row is not None
        row.visits += 1
        session.commit()

    @app.get("/api/stats", response_model=schemas.StatsOut)
    def stats(session: SessionDep) -> schemas.StatsOut:
        today = session.get(DailyVisits, datetime.now(NYC).date())
        total, days = session.execute(select(func.coalesce(func.sum(DailyVisits.visits), 0), func.count())).one()
        return schemas.StatsOut(visits_today=today.visits if today else 0, visits_total=total, days_counted=days)

    # --- device + commutes -----------------------------------------------------------

    @app.post("/api/devices", response_model=schemas.DeviceOut, status_code=201)
    def register_device(session: SessionDep) -> schemas.DeviceOut:
        token = secrets.token_urlsafe(32)
        session.add(Device(token_hash=hash_token(token)))
        session.commit()
        return schemas.DeviceOut(token=token)

    @app.delete("/api/devices/me", status_code=204)
    def delete_device(session: SessionDep, device: DeviceDep) -> None:
        session.delete(device)  # cascades to commutes, subscriptions, notifications
        session.commit()

    @app.get("/api/commutes", response_model=list[schemas.CommuteOut])
    def list_commutes(session: SessionDep, device: DeviceDep) -> list[schemas.CommuteOut]:
        rows = session.scalars(select(Commute).where(Commute.device_id == device.id).order_by(Commute.id))
        return [commute_out(c) for c in rows]

    @app.post("/api/commutes", response_model=schemas.CommuteOut, status_code=201)
    def create_commute(body: schemas.CommuteIn, session: SessionDep, device: DeviceDep) -> schemas.CommuteOut:
        count = session.scalar(select(func.count()).where(Commute.device_id == device.id)) or 0
        if count >= settings.max_commutes_per_device:
            raise HTTPException(409, f"At most {settings.max_commutes_per_device} commutes per device")
        c = Commute(device_id=device.id)
        apply(c, body)
        session.add(c)
        session.commit()
        return commute_out(c)

    @app.put("/api/commutes/{commute_id}", response_model=schemas.CommuteOut)
    def update_commute(
        commute_id: int, body: schemas.CommuteIn, session: SessionDep, device: DeviceDep
    ) -> schemas.CommuteOut:
        c = own_commute(session, device, commute_id)
        apply(c, body)
        session.commit()
        return commute_out(c)

    @app.delete("/api/commutes/{commute_id}", status_code=204)
    def delete_commute(commute_id: int, session: SessionDep, device: DeviceDep) -> None:
        session.delete(own_commute(session, device, commute_id))
        session.commit()

    @app.get("/api/commutes/{commute_id}/live", response_model=schemas.CommuteLiveOut)
    async def commute_live(
        commute_id: int, session: SessionDep, device: DeviceDep, client: MtaDep
    ) -> schemas.CommuteLiveOut:
        c = own_commute(session, device, commute_id)
        spec = to_spec(c)
        now_dt = datetime.now(UTC)
        now = int(now_dt.timestamp())
        trips = await client.trips({leg.route for leg in spec.legs})
        try:
            _, alerts = await client.alerts()
        except Exception:  # noqa: BLE001 - arrivals are still useful without alerts
            alerts = []
        by_stop = trips.by_stop()
        legs = []
        for leg in spec.legs:
            try:
                seg = static.segment(leg.route, leg.origin, leg.destination)
            except SegmentError:
                continue
            upcoming = [
                a
                for a in by_stop.get((seg.route, seg.stops[0], seg.direction), [])
                if a.time >= now - 30 and a.reaches(seg.stops[-1])
            ]
            legs.append(
                schemas.LegLiveOut(
                    route=seg.route,
                    origin_name=static.station_name(seg.stops[0]),
                    direction=seg.direction,
                    arrivals=[
                        schemas.ArrivalOut(route=a.route, minutes=max(0, (a.time - now) // 60), time=a.time)
                        for a in upcoming[:4]
                    ],
                    feed_ok=seg.route not in trips.unavailable,
                    alerts=[alert_out(a, now) for a in alerts if a.is_active(now) and alert_hits_segment(a, seg)],
                )
            )
        return schemas.CommuteLiveOut(
            commute_id=c.id, watching_now=watch_window(spec, now_dt) is not None and c.enabled, legs=legs
        )

    @app.get("/api/notifications", response_model=list[schemas.NotificationOut])
    def notifications(session: SessionDep, device: DeviceDep) -> list[schemas.NotificationOut]:
        rows = session.scalars(
            select(Notification)
            .join(Commute)
            .where(Commute.device_id == device.id)
            .order_by(Notification.created_at.desc())
            .limit(30)
        )
        return [
            schemas.NotificationOut(
                id=n.id,
                commute_id=n.commute_id,
                kind=n.kind,
                title=n.title,
                body=n.body,
                created_at=n.created_at.isoformat(),
                delivered=max(0, n.delivered),  # below 0: being sent right now
            )
            for n in rows
        ]

    # --- web push --------------------------------------------------------------------

    @app.post("/api/push/subscribe", status_code=204)
    def subscribe(body: schemas.SubscriptionIn, session: SessionDep, device: DeviceDep) -> None:
        sub = session.scalar(select(PushSubscription).where(PushSubscription.endpoint == body.endpoint))
        if sub is None:
            sub = PushSubscription(endpoint=body.endpoint)
            session.add(sub)
        sub.device_id = device.id
        sub.p256dh = body.keys["p256dh"]
        sub.auth = body.keys["auth"]
        session.commit()

    @app.post("/api/push/unsubscribe", status_code=204)
    def unsubscribe(body: schemas.SubscriptionIn, session: SessionDep, device: DeviceDep) -> None:
        sub = session.scalar(
            select(PushSubscription).where(
                PushSubscription.endpoint == body.endpoint, PushSubscription.device_id == device.id
            )
        )
        if sub:
            session.delete(sub)
            session.commit()

    @app.post("/api/push/test")
    def push_test(session: SessionDep, device: DeviceDep) -> dict[str, int]:
        subs = session.scalars(select(PushSubscription).where(PushSubscription.device_id == device.id)).all()
        if not subs:
            raise HTTPException(409, "Turn on notifications first")
        msg = PushMessage(title="Subway Alerts", body="Test notification: you're all set.", tag="test")
        delivered = 0
        for sub in subs:
            result = pusher.send(sub, msg)
            if result is None:
                session.delete(sub)
            elif result:
                delivered += 1
        session.commit()
        return {"delivered": delivered}

    # --- email -------------------------------------------------------------------------

    def email_out(row: EmailAddress | None) -> schemas.EmailOut | None:
        return schemas.EmailOut(address=row.address, confirmed=row.verified_at is not None) if row else None

    @app.get("/api/email", response_model=schemas.EmailOut | None)
    def get_email(device: DeviceDep) -> schemas.EmailOut | None:
        return email_out(device.email)

    @app.put("/api/email", response_model=schemas.EmailOut)
    def set_email(body: schemas.EmailIn, session: SessionDep, device: DeviceDep) -> schemas.EmailOut | None:
        """Ask for alerts at this address too. A confirmation link goes out first; nothing
        else is sent until it's opened. Asking again resends it, at most once a minute."""
        if not mailer.enabled:
            raise HTTPException(503, "Email isn't set up on this server yet")
        row = device.email
        now = datetime.now(UTC)
        if row and row.address.lower() == body.address.lower() and row.verified_at:
            return email_out(row)  # already confirmed: nothing to do
        if row and now - aware(row.sent_confirm_at) < timedelta(seconds=60):
            raise HTTPException(429, "A confirmation was just sent. Check your inbox, or try again in a minute.")
        # However many devices ask, one inbox gets at most 3 confirmations in 10 minutes.
        recent = session.scalar(
            select(func.count())
            .select_from(EmailAddress)
            .where(
                func.lower(EmailAddress.address) == body.address.lower(),
                EmailAddress.verified_at.is_(None),
                EmailAddress.sent_confirm_at > now - timedelta(minutes=10),
            )
        )
        if (recent or 0) >= 3:
            raise HTTPException(429, "Too many confirmation emails to that address. Try again later.")
        token = secrets.token_urlsafe(32)
        if row is None:
            row = EmailAddress(device_id=device.id, stop_token=secrets.token_urlsafe(32))
            session.add(row)
        row.address = body.address
        row.confirm_hash = hash_token(token)
        row.verified_at = None
        row.sent_confirm_at = now
        session.commit()
        if not mailer.send(confirm_message(mailer.app_url, body.address, token)):
            raise HTTPException(502, "Couldn't send the confirmation email. Check the address and try again.")
        session.refresh(row)
        return email_out(row)

    @app.delete("/api/email", status_code=204)
    def delete_email(session: SessionDep, device: DeviceDep) -> None:
        if device.email:
            session.delete(device.email)
            session.commit()

    # The links in emails open the app, which posts the token here. No device token needed:
    # the link may be opened on another phone, or in the mail app's browser.
    @app.post("/api/email/confirm", response_model=schemas.EmailOut)
    def confirm_email(body: schemas.EmailTokenIn, session: SessionDep) -> schemas.EmailOut | None:
        row = session.scalar(select(EmailAddress).where(EmailAddress.confirm_hash == hash_token(body.token)))
        if row is None:
            raise HTTPException(404, "That link has expired or was already used")
        row.verified_at = datetime.now(UTC)
        row.confirm_hash = None
        session.commit()
        return email_out(row)

    @app.post("/api/email/stop", status_code=204)
    def stop_email(body: schemas.EmailTokenIn, session: SessionDep) -> None:
        row = session.scalar(select(EmailAddress).where(EmailAddress.stop_token == body.token))
        if row:
            session.delete(row)
            session.commit()

    # --- internal --------------------------------------------------------------------

    @app.post("/internal/poll")
    async def trigger_poll(request: Request, x_poll_token: Annotated[str | None, Header()] = None) -> dict[str, object]:
        """Lets an external scheduler (cron-job.org, GitHub Actions) run a poll. Useful on
        free hosts that put the server to sleep, where an in-process loop would stop."""
        if not settings.poll_token or not x_poll_token or not hmac.compare_digest(x_poll_token, settings.poll_token):
            raise HTTPException(404)
        result: PollResult = await request.app.state.poller.run_once()
        return dict(result.__dict__)

    return app


def app_factory() -> FastAPI:
    settings = Settings()
    configure_logging(settings.log_format)
    return create_app(settings)

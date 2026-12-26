"""Trips and departures outside the network this app knows itself.

Our own planner covers the subway, the LIRR and the buses of New York and Long Island. For
everywhere else (Metro-North, NJ Transit, Boston, London...) this asks Transitous, a free
service run by volunteers on public timetables from around the world, and turns its answers
into the same shapes our planner gives, so every screen works the same.

Its rules (https://transitous.org/api/): open-source, non-commercial, light use, say who is
asking, and link to its sources. So answers are kept for a little while, and it's only asked
when our own data can't answer.

Privacy: the phone asks our server and our server asks Transitous, so it never sees who
asked. Its API only takes GETs, so points are rounded to about 10 m first. Nothing is stored
or logged here.
"""

from __future__ import annotations

import asyncio
import logging
import re
import time
from collections import OrderedDict
from dataclasses import dataclass
from datetime import UTC, datetime
from itertools import pairwise
from typing import Any

import httpx

from app import schemas
from app.places import tidy
from app.planner import distance_m, walk_seconds
from app.walks import decode_polyline

log = logging.getLogger(__name__)

API = "https://api.transitous.org/api"
USER_AGENT = "SubwayAlerts/1.0 (+https://hdutee65.github.io/subway-alerts/)"
TIMEOUT_S = 6.5
PLAN_TTL_S = 60
BOARD_TTL_S = 25
CACHE_SIZE = 40  # answers can be large
MISSED_S = 60  # a ride leaving this long before you get there is missed
MAX_OPTIONS = 5
NEAR_M = 800  # a walk to a stop
FAR_M = 6000  # nothing that close: look this far
MAX_STOPS = 10
MAX_TIMES = 3
PLANS_FOR_EXTRAS = 360
TRACK_POINTS = 160  # to draw a ride with
OFF_TRACK_M = 400  # a stop this far from the drawn track: the drawing is of something else
AHEAD_S = 3 * 3600  # boards are about soon
SAME_STOP_M = 250  # platforms with one name this close are one station

PREFIX = "x:"  # marks ids that are Transitous's, not ours
BUS = {"BUS", "COACH"}
TRAIN = {
    "RAIL", "HIGHSPEED_RAIL", "LONG_DISTANCE", "NIGHT_RAIL", "REGIONAL_FAST_RAIL", "REGIONAL_RAIL",
    "SUBURBAN", "SUBWAY", "METRO",
}  # fmt: skip
VEHICLE = {
    **dict.fromkeys(BUS, "bus"),
    **dict.fromkeys(TRAIN, "train"),
    "TRAM": "tram",
    "FERRY": "ferry",
    "FUNICULAR": "tram",
    "AERIAL_LIFT": "cable car",
    "CABLE_CAR": "cable car",
}

OTHER_MODES = sorted(set(VEHICLE) - BUS)

Json = dict[str, Any]
Point = tuple[float, float]  # lat, lon


class AnywhereError(Exception):
    """Transitous couldn't be reached, or its answer made no sense."""


@dataclass(frozen=True)
class Line:
    id: str
    label: str
    name: str | None
    color: str | None
    text_color: str | None
    vehicle: str
    agency: str


def seconds(iso: str) -> int:
    return int(datetime.fromisoformat(iso).timestamp())


NOISE = re.compile(r"^\([^)]*\) (?=\S)|(?<=\S) (?:Underground|Rail|DLR) Station$")


def words(text: str) -> str:
    """Names as a rider would say them. Some feeds shout ("EAST FORDHAM RD/ELM PL"), or say
    what everyone knows ("Westminster Underground Station", "(Local) Ogikubo")."""
    text = NOISE.sub("", text.strip())
    return tidy(text) if text.isupper() else text


def line_of(leg: Json) -> Line:
    """The line of a trip leg or a departure (they share these fields)."""
    short, long = (leg.get("routeShortName") or "").strip(), (leg.get("routeLongName") or "").strip()
    agency = leg.get("agencyName") or ""
    color, text = leg.get("routeColor"), leg.get("routeTextColor")
    return Line(
        id=PREFIX + (leg.get("routeId") or f"{agency}_{short or long}"),
        label=short or long or leg.get("displayName") or agency or VEHICLE[leg["mode"]].capitalize(),
        name=long or None,
        color=f"#{color}" if color else None,
        text_color=f"#{text}" if text else None,
        vehicle=VEHICLE[leg["mode"]],
        agency=agency,
    )


def web(url: str | None) -> str | None:
    """A link we can show: https only."""
    if not url or not url.startswith(("https://", "http://")):
        return None
    return "https://" + url.split("://", 1)[1]


def alerts_of(leg: Json) -> list[schemas.AlertOut]:
    out = []
    for i, a in enumerate(leg.get("alerts") or []):
        header = (a.get("headerText") or "").strip()
        if header:
            effect = a.get("effect")
            out.append(
                schemas.AlertOut(
                    id=f"{PREFIX}{leg.get('routeId')}:{i}:{header[:40]}",
                    type="Service change",
                    severity=2 if effect in {"SIGNIFICANT_DELAYS", "NO_SERVICE"} else 1,
                    header=header,
                    description=(a.get("descriptionText") or "").strip(),
                    routes=[],
                    active_now=True,
                    periods=[],
                )
            )
    return out[:5]


def track_of(leg: Json, stops: list[schemas.PlanStopOut]) -> list[tuple[float, float]] | None:
    """The track a ride follows, with every stop on it and the points between two stops evenly
    spread, always the same number: the app finds the stops by counting."""
    shape = leg.get("legGeometry") or {}
    try:
        line = decode_polyline(shape["points"], int(shape.get("precision", 6)))
    except (KeyError, IndexError, TypeError, ValueError):
        return None
    if len(line) < 3 or len(stops) < 2:
        return None
    at = [0]
    for stop in stops[1:-1]:  # the closest point of the track after the stop before
        ahead = range(at[-1], len(line))
        at.append(min(ahead, key=lambda i: distance_m(stop.lat, stop.lon, line[i][1], line[i][0])))
    at.append(len(line) - 1)
    if any(distance_m(s.lat, s.lon, line[i][1], line[i][0]) > OFF_TRACK_M for s, i in zip(stops, at, strict=True)):
        return None
    per_hop = max(4, TRACK_POINTS // (len(stops) - 1))
    out = [line[0]]
    for a, b in pairwise(at):
        part = line[a : b + 1] if b > a else [line[a], line[a]]
        run = [0.0]
        for p, q in pairwise(part):
            run.append(run[-1] + distance_m(p[1], p[0], q[1], q[0]))
        i = 0
        for k in range(1, per_hop + 1):
            want = run[-1] * k / per_hop
            while i < len(run) - 2 and run[i + 1] < want:
                i += 1
            f = (want - run[i]) / (run[i + 1] - run[i]) if run[i + 1] > run[i] else 0.0
            (x0, y0), (x1, y1) = part[i], part[i + 1]
            out.append((x0 + (x1 - x0) * f, y0 + (y1 - y0) * f))
    return [(round(x, 5), round(y, 5)) for x, y in out]


def ride_step(leg: Json, ready: int, now: int) -> schemas.PlanStepOut:
    line = line_of(leg)
    departs, arrives = seconds(leg["startTime"]), seconds(leg["endTime"])
    stops = [schemas.PlanStopOut(id=PREFIX + (p.get("stopId") or ""), name=words(p["name"]), lat=p["lat"], lon=p["lon"],
                                 offset_s=max(0, at - departs))
             for p, at in [
                 (leg["from"], departs),
                 *((s, seconds(s.get("arrival") or s["departure"])) for s in leg.get("intermediateStops") or []),
                 (leg["to"], arrives),
             ]]  # fmt: skip
    return schemas.PlanStepOut(
        kind="ride",
        minutes=max(1, round((arrives - departs) / 60)),
        route=line.id,
        toward=words(leg.get("headsign") or "") or stops[-1].name,
        mode="bus" if line.vehicle == "bus" else "other",
        agency=line.agency or None,
        agency_url=web(leg.get("agencyFareUrl") or leg.get("agencyUrl")),
        route_name=line.name,
        label=line.label,
        vehicle=line.vehicle,
        color=line.color,
        text_color=line.text_color,
        stops=stops,
        wait_minutes=max(0, round((departs - ready) / 60)),
        departs_at=departs,
        live=bool(leg.get("realTime")),
        next_trains=[max(0, (departs - now) // 60)],
        track=track_of(leg, stops),
        alerts=alerts_of(leg),
    )


def option_of(itinerary: Json, now: int, from_name: str, to_name: str) -> schemas.PlanOptionOut | None:
    """One way to go, in our own shape. None if it needs something we can't guide (a flight,
    a taxi) or a cancelled train."""
    steps: list[schemas.PlanStepOut] = []
    ready = now
    legs = itinerary["legs"]
    for i, leg in enumerate(legs):
        if leg["mode"] == "WALK":
            s = seconds(leg["endTime"]) - seconds(leg["startTime"])
            ready += s
            last = i == len(legs) - 1
            to = leg["to"]
            steps.append(
                schemas.PlanStepOut(
                    kind="walk",
                    minutes=max(1, round(s / 60)) if s else 0,
                    from_name=from_name if i == 0 else words(leg["from"]["name"]),
                    to_name=to_name if last else words(to["name"]),
                    to_id=None if last else PREFIX + (to.get("stopId") or ""),
                )
            )
            continue
        # (A walk can be marked cancelled while the trains at both ends run: go by the times.)
        if leg["mode"] not in VEHICLE or leg.get("cancelled") or seconds(leg["startTime"]) < ready - MISSED_S:
            return None
        step = ride_step(leg, ready, now)
        ready = seconds(leg["endTime"])
        before = steps[-1] if steps else None
        if leg.get("interlineWithPreviousLeg") and before and before.kind == "ride" and before.departs_at:
            # The same vehicle carries on under another name: stay on, it's one ride.
            shift = (step.departs_at or 0) - before.departs_at
            before.stops += [s.model_copy(update={"offset_s": s.offset_s + shift}) for s in step.stops[1:]]
            before.track = None
            before.minutes = max(1, round((ready - before.departs_at) / 60))
            continue
        steps.append(step)
    rides = [s for s in steps if s.kind == "ride"]
    return schemas.PlanOptionOut(
        total_minutes=max(1, round((ready - now) / 60)),
        arrive_at=ready,
        transfers=max(0, len(rides) - 1),
        worst_severity=max((a.severity for r in rides for a in r.alerts), default=0),
        steps=steps,
    )


def number_of(stop_id: str) -> str:
    """ "us-ny-MTA-BusBronx_104240" -> "104240", the number on the pole."""
    return stop_id.rsplit("_", 1)[-1]


class Anywhere:
    def __init__(self, http: httpx.AsyncClient) -> None:
        self.http = http
        self.cache: OrderedDict[str, tuple[float, Json]] = OrderedDict()
        self.day, self.asked = -1, 0  # trip searches today

    async def _get(self, path: str, params: dict[str, str], ttl: float) -> Json:
        key = path + repr(sorted(params.items()))
        hit = self.cache.get(key)
        if hit and time.monotonic() < hit[0]:
            return hit[1]
        try:
            resp = await self.http.get(
                f"{API}/{path}", params=params, headers={"User-Agent": USER_AGENT}, timeout=TIMEOUT_S
            )
            resp.raise_for_status()
            data: Json = resp.json()
        except (httpx.HTTPError, ValueError) as exc:
            code = exc.response.status_code if isinstance(exc, httpx.HTTPStatusError) else ""
            log.warning("transitous %s failed: %s %s", path, type(exc).__name__, code)  # never the points
            raise AnywhereError from exc
        self.cache[key] = (time.monotonic() + ttl, data)
        if len(self.cache) > CACHE_SIZE:
            self.cache.popitem(last=False)
        return data

    def has_room(self) -> bool:
        """Its rules ask apps to stay under 720 trip searches a day. Past half of that, keep
        the rest for trips only it can answer. (Counted per server instance, so roughly.)"""
        return self.day != int(time.time() // 86400) or self.asked < PLANS_FOR_EXTRAS

    async def plan(
        self, start: Point, end: Point, now: int, later: bool, from_name: str, to_name: str
    ) -> tuple[list[schemas.PlanOptionOut], str | None]:
        """Ways to go, soonest arrival first, and the time zone they start in."""
        params = {
            "fromPlace": f"{start[0]:.4f},{start[1]:.4f}",
            "toPlace": f"{end[0]:.4f},{end[1]:.4f}",
            "numItineraries": str(MAX_OPTIONS),
        }
        if later:
            params["time"] = datetime.fromtimestamp(now, UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
        today = int(time.time() // 86400)
        self.day, self.asked = today, (self.asked if self.day == today else 0) + 1
        data = await self._get("v5/plan", params, PLAN_TTL_S)
        try:
            found = [option_of(i, now, from_name, to_name) for i in data.get("itineraries", [])]
            if not any(found):  # close enough to walk, or no service at all
                found = [option_of(i, now, from_name, to_name) for i in data.get("direct", []) if _on_foot(i)]
        except (KeyError, ValueError, TypeError, IndexError) as exc:
            log.warning("transitous plan unreadable: %s", type(exc).__name__)
            raise AnywhereError from exc
        out: list[schemas.PlanOptionOut] = []
        for o in sorted((o for o in found if o), key=lambda o: (o.arrive_at, o.transfers)):
            same = next((x for x in out if _same(o, x)), None)
            if same is None:
                out.append(o)
            else:
                add_departure(same, o)
        ways = [i for i in [*data.get("itineraries", []), *data.get("direct", [])] if i.get("legs")]
        return out[:MAX_OPTIONS], ways[0]["legs"][0]["from"].get("tz") if ways else None

    async def near(
        self, lat: float, lon: float, now: int, skip: frozenset[str] = frozenset(), far: bool = True
    ) -> Boards:
        """What leaves around a point: trains (and trams, ferries) and buses, but not `skip`'s.
        `far`: with nothing in walking distance, the closest there is."""
        times = await self._around(lat, lon, NEAR_M, 300)
        if far and not times:
            times = await self._around(lat, lon, FAR_M, 60)
        return read_boards([t for t in times if t.get("agencyName") not in skip], now, (lat, lon))

    async def _around(self, lat: float, lon: float, radius: int, n: int) -> list[Json]:
        """Buses and the rest are asked for separately: in a busy place one answer full of
        buses would leave no room for the hourly ferry."""
        at = {"center": f"{lat:.4f},{lon:.4f}", "radius": str(radius), "n": str(n)}
        found = await asyncio.gather(
            *(self._get("v5/stoptimes", {**at, "mode": ",".join(m)}, BOARD_TTL_S) for m in (OTHER_MODES, sorted(BUS))),
            return_exceptions=True,
        )
        good = [f for f in found if not isinstance(f, BaseException)]
        if not good:
            raise AnywhereError
        return [t for f in good for t in f.get("stopTimes", [])]

    async def at_stop(self, stop_id: str, now: int) -> Boards:
        data = await self._get("v5/stoptimes", {"stopId": stop_id, "n": "30"}, BOARD_TTL_S)
        return read_boards(data.get("stopTimes", []), now, None)

    async def live_buses(self, stops: dict[str, Point], now: int) -> dict[tuple[str, str], list[int]]:
        """(stop number, route) -> minutes until the next buses that report where they are, for
        MTA bus stops that are close together. One question for all of them."""
        if not stops:
            return {}
        lat = sum(p[0] for p in stops.values()) / len(stops)
        lon = sum(p[1] for p in stops.values()) / len(stops)
        reach = max(distance_m(lat, lon, *p) for p in stops.values()) + 40
        params = {"center": f"{lat:.4f},{lon:.4f}", "radius": str(round(reach)), "n": "150", "mode": "BUS"}
        data = await self._get("v5/stoptimes", params, BOARD_TTL_S)
        out: dict[tuple[str, str], list[int]] = {}
        for t in data.get("stopTimes", []):
            number = number_of(t["place"].get("stopId") or "")
            at = t["place"].get("departure")
            if number in stops and at and t.get("realTime") and not _cancelled(t):
                minutes = (seconds(at) - now) // 60
                if minutes >= 0:
                    out.setdefault((number, t.get("routeShortName") or ""), []).append(minutes)
        return out


def _on_foot(itinerary: Json) -> bool:
    return all(leg["mode"] == "WALK" for leg in itinerary["legs"])


def _same(a: schemas.PlanOptionOut, b: schemas.PlanOptionOut) -> bool:
    """The same lines in the same order: only its next departure."""

    def lines(o: schemas.PlanOptionOut) -> list[tuple[str | None, str]]:
        return [(s.route, s.stops[-1].name) for s in o.steps if s.kind == "ride"]

    return lines(a) == lines(b)


def add_departure(shown: schemas.PlanOptionOut, later: schemas.PlanOptionOut) -> None:
    """The same way to go, leaving later: more times for its first ride."""
    a = next((s for s in shown.steps if s.kind == "ride"), None)
    b = next((s for s in later.steps if s.kind == "ride"), None)
    if a and b and b.next_trains and b.next_trains[0] > max(a.next_trains, default=-1):
        a.next_trains.append(b.next_trains[0])


def _cancelled(t: Json) -> bool:
    return bool(t.get("cancelled") or t.get("tripCancelled") or t["place"].get("cancelled"))


@dataclass(frozen=True)
class Boards:
    stations: list[schemas.DepartureStationOut]
    bus_stops: list[schemas.BusStopOut]
    timezone: str | None = None


def read_boards(times: list[Json], now: int, around: Point | None) -> Boards:
    try:
        return boards_of(times, now, around)
    except (KeyError, ValueError, TypeError) as exc:
        log.warning("transitous boards unreadable: %s", type(exc).__name__)
        raise AnywhereError from exc


def boards_of(times: list[Json], now: int, around: Point | None) -> Boards:
    """Departures as boards: one per stop, one row per line and destination there."""
    stops: list[Json] = []  # {name, id, lat, lon, bus, rows: {(route, toward): [Line, minutes, live]}}
    for t in times:
        place, at = t["place"], t["place"].get("departure")
        if t["mode"] not in VEHICLE or not at or _cancelled(t) or place.get("pickupType") == "NOT_ALLOWED":
            continue
        left = seconds(at) - now
        if left < 0 or left > AHEAD_S:
            continue
        line = line_of(t)
        bus, name = line.vehicle == "bus", words(place["name"])
        toward = words(t.get("headsign") or "") or line.name or line.label
        if toward == name:
            continue  # it ends here
        stop = next(
            (
                s
                for s in stops
                if s["name"] == name
                and s["bus"] == bus
                and distance_m(s["lat"], s["lon"], place["lat"], place["lon"]) <= (40 if bus else SAME_STOP_M)
            ),
            None,
        )
        if stop is None:
            stop = {"name": name, "id": PREFIX + (place.get("stopId") or ""), "lat": place["lat"], "lon": place["lon"]}
            stop |= {"bus": bus, "rows": {}}
            stops.append(stop)
        row = stop["rows"].setdefault((line.id, toward), [line, [], False])
        if len(row[1]) < MAX_TIMES and left // 60 not in row[1]:
            row[1].append(left // 60)
            row[2] = row[2] or bool(t.get("realTime"))

    def away(s: Json) -> float:
        return distance_m(*around, s["lat"], s["lon"]) if around else 0.0

    # Each line and destination once, at its closest stop.
    seen: set[tuple[str, str]] = set()
    trains: list[schemas.DepartureStationOut] = []
    buses: list[schemas.BusStopOut] = []
    for s in sorted(stops, key=away):
        rows = [(key, r) for key, r in s["rows"].items() if key not in seen]
        if not rows or len(buses if s["bus"] else trains) >= MAX_STOPS:
            continue
        seen |= {key for key, _ in rows}
        rows.sort(key=lambda r: min(r[1][1]))
        walk = max(1, round(walk_seconds(away(s)) / 60)) if around else None
        if s["bus"]:
            buses.append(
                schemas.BusStopOut(
                    code=s["id"], name=s["name"], lat=s["lat"], lon=s["lon"], walk_minutes=walk,
                    boards=[
                        schemas.BusBoardOut(
                            route=line.id, destination=toward, color=line.color, text_color=line.text_color,
                            minutes=sorted(minutes), live=live, agency=line.agency or None,
                            label=line.label, vehicle=line.vehicle,
                        )
                        for (_, toward), (line, minutes, live) in rows
                    ],
                )
            )  # fmt: skip
        else:
            trains.append(
                schemas.DepartureStationOut(
                    id=s["id"], name=s["name"], lat=s["lat"], lon=s["lon"], walk_minutes=walk,
                    boards=[
                        schemas.BoardOut(
                            route=line.id, direction="N", toward=toward, mode="other", color=line.color,
                            text_color=line.text_color, minutes=sorted(minutes), live=live,
                            label=line.label, vehicle=line.vehicle, agency=line.agency or None,
                        )
                        for (_, toward), (line, minutes, live) in rows
                    ],
                )
            )  # fmt: skip
    return Boards(trains, buses, times[0]["place"].get("tz") if times else None)

"""MTA Bus Time: bus stops near a point and the next buses at each, in real time.

Bus Time needs a free key (MTA_BUS_TIME_KEY, see docs/DEPLOY.md). Without one these
functions aren't called and the app simply shows no buses. Two APIs on bustime.mta.info:

* OneBusAway `stops-for-location`: the stops around a point, with the routes serving
  each (route color included).
* SIRI `stop-monitoring`: the buses on their way to a stop: expected arrival time when
  Bus Time has one, and always a distance ("2 stops away", "approaching").

The key travels in the query string, so URLs are never logged and errors are rewritten
without them. Covers MTA buses only: NICE (Nassau) and other operators aren't in Bus Time.
"""

from __future__ import annotations

import asyncio
import logging
import time
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any

import httpx

log = logging.getLogger(__name__)
logging.getLogger("httpx").setLevel(logging.WARNING)  # its INFO lines include the URL (and key)

BASE = "https://bustime.mta.info/api"
STOPS_TTL_S = 24 * 3600  # stops hardly move
ARRIVALS_TTL_S = 30
SPAN_DEG = 0.008  # about 800 m north-south around the point


class BusTimeError(RuntimeError):
    """Bus Time didn't answer usefully. The message never contains the key."""


@dataclass(frozen=True)
class BusRoute:
    name: str  # "M7", "Bx12-SBS"
    color: str | None
    text_color: str | None


@dataclass(frozen=True)
class BusStop:
    code: str  # "308209": what stop-monitoring takes
    name: str  # "BROADWAY/W 42 ST"
    lat: float
    lon: float
    direction: str | None  # which way buses leave it: "SW"
    routes: tuple[BusRoute, ...] = field(default_factory=tuple)


@dataclass(frozen=True)
class BusArrival:
    route: str  # "M7"
    destination: str
    minutes: int | None  # until it arrives, when Bus Time predicts a time
    distance: str | None  # "2 stops away", "approaching", "at stop"


def _text(value: Any) -> str:
    """SIRI v2 wraps some strings in lists ("PublishedLineName": ["M7"]); v1 doesn't."""
    if isinstance(value, list):
        return str(value[0]) if value else ""
    return str(value or "")


def _color(value: Any) -> str | None:
    text = str(value or "").strip().lstrip("#")
    return f"#{text}" if len(text) == 6 else None


def parse_stops(payload: dict[str, Any]) -> list[BusStop]:
    """OneBusAway stops-for-location. MTA's answer has `data.stops`; the general OneBusAway
    v2 shape puts them in `data.list`. Both are accepted."""
    data = payload.get("data") or {}
    rows = data.get("stops") or data.get("list") or []
    stops: list[BusStop] = []
    for s in rows:
        try:
            routes = tuple(
                BusRoute(
                    name=str(r.get("shortName") or r.get("id", "")).strip(),
                    color=_color(r.get("color")),
                    text_color=_color(r.get("textColor")),
                )
                for r in s.get("routes", [])
            )
            stops.append(
                BusStop(
                    code=str(s.get("code") or str(s["id"]).split("_")[-1]),
                    name=str(s.get("name", "")).strip(),
                    lat=float(s["lat"]),
                    lon=float(s["lon"]),
                    direction=s.get("direction") or None,
                    routes=routes,
                )
            )
        except (KeyError, TypeError, ValueError):
            continue  # one odd row shouldn't hide the others
    return stops


def parse_arrivals(payload: dict[str, Any], now: int) -> list[BusArrival]:
    """SIRI stop-monitoring, soonest first. Buses with neither a time nor a distance are dropped."""
    deliveries = (payload.get("Siri") or {}).get("ServiceDelivery", {}).get("StopMonitoringDelivery") or []
    visits = deliveries[0].get("MonitoredStopVisit", []) if deliveries else []
    out: list[BusArrival] = []
    for visit in visits:
        journey = visit.get("MonitoredVehicleJourney") or {}
        call = journey.get("MonitoredCall") or {}
        expected = call.get("ExpectedArrivalTime") or call.get("ExpectedDepartureTime")
        minutes = None
        if expected:
            try:
                minutes = max(0, (int(datetime.fromisoformat(expected).timestamp()) - now) // 60)
            except ValueError:
                minutes = None
        distance = (
            ((call.get("Extensions") or {}).get("Distances") or {}).get("PresentableDistance")
            or call.get("ArrivalProximityText")
            or None
        )
        route = _text(journey.get("PublishedLineName")) or _text(journey.get("LineRef")).split("_")[-1]
        if not route or (minutes is None and not distance):
            continue
        out.append(
            BusArrival(
                route=route, destination=_text(journey.get("DestinationName")), minutes=minutes, distance=distance
            )
        )
    out.sort(key=lambda a: (a.minutes is None, a.minutes or 0))
    return out


class BusTime:
    def __init__(self, http: httpx.AsyncClient, key: str) -> None:
        self._http = http
        self._key = key
        self._cache: dict[str, tuple[float, object]] = {}
        self._locks: dict[str, asyncio.Lock] = {}

    async def _get(self, path: str, params: dict[str, str]) -> dict[str, Any]:
        try:
            resp = await self._http.get(f"{BASE}/{path}", params={**params, "key": self._key}, timeout=10.0)
        except httpx.HTTPError as exc:
            raise BusTimeError(f"Bus Time unreachable ({type(exc).__name__})") from None
        if resp.status_code != 200:
            raise BusTimeError(f"Bus Time answered {resp.status_code}")  # no URL: it holds the key
        try:
            body: dict[str, Any] = resp.json()
        except ValueError:
            raise BusTimeError("Bus Time sent something that isn't JSON") from None
        return body

    async def _cached(self, key: str, ttl: float, fetch):  # type: ignore[no-untyped-def]
        lock = self._locks.setdefault(key, asyncio.Lock())
        async with lock:
            hit = self._cache.get(key)
            if hit and time.monotonic() - hit[0] < ttl:
                return hit[1]
            value = await fetch()
            self._cache[key] = (time.monotonic(), value)
            return value

    async def stops_near(self, lat: float, lon: float) -> list[BusStop]:
        # Round to ~100 m so nearby searches share one cached answer.
        rlat, rlon = round(lat, 3), round(lon, 3)

        async def fetch() -> list[BusStop]:
            body = await self._get(
                "where/stops-for-location.json",
                {"lat": str(rlat), "lon": str(rlon), "latSpan": str(SPAN_DEG), "lonSpan": str(SPAN_DEG * 1.3)},
            )
            return parse_stops(body)

        result: list[BusStop] = await self._cached(f"stops:{rlat},{rlon}", STOPS_TTL_S, fetch)
        return result

    async def arrivals(self, stop_code: str) -> list[BusArrival]:
        async def fetch() -> list[BusArrival]:
            body = await self._get(
                "siri/stop-monitoring.json",
                {"MonitoringRef": stop_code, "MaximumStopVisits": "8", "version": "2"},
            )
            return parse_arrivals(body, int(time.time()))

        result: list[BusArrival] = await self._cached(f"arrivals:{stop_code}", ARRIVALS_TTL_S, fetch)
        return result

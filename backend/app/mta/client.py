"""Download MTA real-time feeds, with a short in-memory cache.

The subway feeds on api-endpoint.mta.info are free and currently need no API key.
Trip feeds are split by line group, so we only download the groups we need.
"""

from __future__ import annotations

import asyncio
import logging
import time
from dataclasses import dataclass

import httpx

from app.mta.alerts import Alert, parse_alerts
from app.mta.elevators import Elevators, join, parse_equipment
from app.mta.trips import LIRR_PREFIX, TripFeed, merge, parse_lirr_feed, parse_trip_feed

log = logging.getLogger(__name__)

BASE = "https://api-endpoint.mta.info/Dataservice/mtagtfsfeeds/"
ALERTS_URL = BASE + "camsys%2Fsubway-alerts.json"
BUS_ALERTS_URL = BASE + "camsys%2Fbus-alerts.json"  # same format, routes like "B44" or "B44+"
LIRR_ALERTS_URL = BASE + "camsys%2Flirr-alerts.json"  # same format, the LIRR's own route ids ("1".."12")
OUTAGES_URL = BASE + "nyct%2Fnyct_ene.json"
EQUIPMENT_URL = BASE + "nyct%2Fnyct_ene_equipments.json"
OUTAGES_TTL_S = 300  # the MTA updates outages every few minutes
EQUIPMENT_TTL_S = 12 * 3600  # the list of elevators (640 KB) hardly changes

TIMEOUT_S = 8.0
STALE_OK_S = 300  # how long past its time a feed's last copy may stand in while it's down
RETRY_AFTER_S = 15

# Which trip feed carries each route.
FEED_FOR_ROUTE: dict[str, str] = {
    **dict.fromkeys(["1", "2", "3", "4", "5", "6", "7", "GS"], "nyct%2Fgtfs"),
    **dict.fromkeys(["A", "C", "E", "H", "FS"], "nyct%2Fgtfs-ace"),
    **dict.fromkeys(["B", "D", "F", "M"], "nyct%2Fgtfs-bdfm"),
    "G": "nyct%2Fgtfs-g",
    **dict.fromkeys(["J", "Z"], "nyct%2Fgtfs-jz"),
    **dict.fromkeys(["N", "Q", "R", "W"], "nyct%2Fgtfs-nqrw"),
    "L": "nyct%2Fgtfs-l",
    "SI": "nyct%2Fgtfs-si",
}


LIRR_FEED = "lirr%2Fgtfs-lirr"  # all branches in one feed


def feed_for(route: str) -> str | None:
    """The real-time feed that carries a route: a subway line group, or the LIRR's."""
    if route.startswith(LIRR_PREFIX):
        return LIRR_FEED
    return FEED_FOR_ROUTE.get(route)


class FeedDownError(Exception):
    """A feed that failed moments ago; not asked again yet."""


@dataclass
class _Cached:
    fetched_at: float
    value: object


class MtaClient:
    """Fetches and parses feeds. Results are cached for `ttl` seconds so that many users
    looking at the same line, plus the poller, cost one upstream request."""

    def __init__(self, http: httpx.AsyncClient, ttl: float = 30.0, max_age: float = 0) -> None:
        self._http = http
        self._ttl = ttl
        self._max_age = max_age  # a trip feed older than this isn't live; 0: any age will do
        self._cache: dict[str, _Cached] = {}
        self._failed: dict[str, float] = {}  # when each feed last failed
        self._locks: dict[str, asyncio.Lock] = {}

    async def _get(self, url: str) -> bytes:
        resp = await self._http.get(url, timeout=TIMEOUT_S)
        resp.raise_for_status()
        return resp.content

    async def _cached(self, key: str, url: str, parse, ttl: float | None = None):  # type: ignore[no-untyped-def]
        lock = self._locks.setdefault(key, asyncio.Lock())
        async with lock:  # one in-flight download per feed, others wait for its result
            hit = self._cache.get(key)
            if hit and time.monotonic() - hit.fetched_at < (self._ttl if ttl is None else ttl):
                return hit.value
            # The feed is down or slow. What we had a few minutes ago beats nothing (times in it
            # are clock times, not countdowns), and everyone waiting here shouldn't each wait
            # for their own timeout: after a failure, leave it alone for a moment.
            now = time.monotonic()
            old = hit.value if hit and now - hit.fetched_at < (ttl or self._ttl) + STALE_OK_S else None
            if now - self._failed.get(key, -RETRY_AFTER_S) < RETRY_AFTER_S:
                if old is not None:
                    return old
                raise FeedDownError(key)
            try:
                value = parse(await self._get(url))
            except Exception as exc:
                self._failed[key] = time.monotonic()
                if old is None:
                    raise
                log.warning("feed %s failed, using the last copy: %s", key, type(exc).__name__)
                return old
            self._failed.pop(key, None)
            self._cache[key] = _Cached(time.monotonic(), value)
            return value

    async def alerts(self) -> tuple[int, list[Alert]]:
        result: tuple[int, list[Alert]] = await self._cached("alerts", ALERTS_URL, parse_alerts)
        return result

    async def bus_alerts(self) -> tuple[int, list[Alert]]:
        """MTA bus service alerts (detours, delays, skipped stops), in the subway feed's format."""
        result: tuple[int, list[Alert]] = await self._cached("bus-alerts", BUS_ALERTS_URL, parse_alerts)
        return result

    async def lirr_alerts(self) -> tuple[int, list[Alert]]:
        """LIRR service alerts, in the subway feed's format. Route ids are the LIRR's own, without our "LI" prefix."""
        result: tuple[int, list[Alert]] = await self._cached("lirr-alerts", LIRR_ALERTS_URL, parse_alerts)
        return result

    async def elevators(self) -> Elevators:
        """Elevators out of service now, by station."""
        equipment = await self._cached("equipment", EQUIPMENT_URL, parse_equipment, EQUIPMENT_TTL_S)
        result: Elevators = await self._cached("outages", OUTAGES_URL, lambda raw: join(raw, equipment), OUTAGES_TTL_S)
        return result

    async def trips(self, routes: set[str]) -> TripFeed:
        """Arrivals for the given routes. A feed that fails is logged and skipped so one bad
        line group does not hide the others."""
        feeds = sorted({f for r in routes if (f := feed_for(r))})
        results = await asyncio.gather(
            *(self._cached(f, BASE + f, parse_lirr_feed if f == LIRR_FEED else parse_trip_feed) for f in feeds),
            return_exceptions=True,
        )
        ok: list[TripFeed] = []
        failed_feeds: set[str] = set()
        for name, res in zip(feeds, results, strict=True):
            if isinstance(res, BaseException):
                log.warning("trip feed %s failed: %s", name, res)
                failed_feeds.add(name)
            elif self._max_age and time.time() - res.timestamp > self._max_age:
                log.warning("trip feed %s is old: the MTA last updated it at %s", name, res.timestamp)
                failed_feeds.add(name)
            else:
                ok.append(res)
        unavailable = {r for r in routes if feed_for(r) in failed_feeds or feed_for(r) is None}
        return merge(ok, unavailable)

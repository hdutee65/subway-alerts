"""Place search: turn free text ("Barclays Center", "350 5th Ave", "Elmont") into points.

Two free geocoders, no API key, queried at the same time:

* NYC GeoSearch (geosearch.planninglabs.nyc), run by NYC Planning on the city's own
  address database. Best for street addresses in the five boroughs.
* Photon (photon.komoot.io), built on OpenStreetMap. Knows landmarks, parks, and places
  just outside the city (Elmont, Yonkers), which GeoSearch doesn't cover.

The browser calls this endpoint instead of the geocoders directly so results can be
cached (both services ask for fair use) and the geocoders only ever see the search
text, never who searched. Subway stations are left out: the app's own station list
already suggests those, with better names.
"""

from __future__ import annotations

import asyncio
import logging
import time
from collections import OrderedDict
from dataclasses import dataclass, replace

import httpx

from app.planner import distance_m

log = logging.getLogger(__name__)

GEOSEARCH_URL = "https://geosearch.planninglabs.nyc/v2/autocomplete"
PHOTON_URL = "https://photon.komoot.io/api/"
GEOSEARCH_AT_URL = "https://geosearch.planninglabs.nyc/v2/reverse"
PHOTON_AT_URL = "https://photon.komoot.io/reverse"
AT_MAX_M = 150  # an address further than this from the spot isn't its address
# The planner's area: NYC and Long Island (same limits as /api/plan).
BBOX = (-74.3, 40.4, -71.8, 41.2)  # west, south, east, north
LIMIT = 6
ENOUGH = 2  # this many places here by that name: no need to look further away
SAME_PLACE_M = 60  # two results this close are the same place
CACHE_SIZE = 500
CACHE_TTL_S = 24 * 3600
TIMEOUT_S = 4.0

BOROUGHS = {"New York": "Manhattan"}  # GeoSearch says "New York" for Manhattan addresses


@dataclass(frozen=True)
class Place:
    name: str  # what the rider sees: "Barclays Center" or "350 5th Avenue"
    detail: str  # where it is: "Brooklyn", "Elmont, Nassau County"
    lat: float
    lon: float


def in_area(lat: float, lon: float) -> bool:
    west, south, east, north = BBOX
    return south <= lat <= north and west <= lon <= east


def home(lat: float, lon: float) -> bool:
    """New York City or Long Island, the part our own planner covers: the box above also takes
    in some of New Jersey, Westchester and Connecticut."""
    jersey = lon < -74.03 and lat > 40.65
    westchester = lat > 40.915 and lon < -73.765
    connecticut = lat > 40.98 and lon < -72.7
    return in_area(lat, lon) and not (jersey or westchester or connecticut)


STREET_TYPES = {"Avenue", "Street", "Place", "Road", "Drive", "Ave", "St"}


def ordinal(n: str) -> str:
    if n.endswith(("11", "12", "13")):
        return n + "th"
    return n + {"1": "st", "2": "nd", "3": "rd"}.get(n[-1], "th")


def tidy(text: str) -> str:
    """GeoSearch shouts in the city's database style ("350 5 AVENUE", "120 B'WAY").
    Write it the way a person would: "350 5th Avenue", "120 Broadway"."""
    words = ["Broadway" if w.upper() == "B'WAY" else w.capitalize() if w.isupper() else w for w in text.split()]
    for i in range(1, len(words) - 1):  # not the first word: that's the house number
        if words[i].isdigit() and words[i + 1] in STREET_TYPES:
            words[i] = ordinal(words[i])
    return " ".join(words)


def from_geosearch(data: dict) -> list[Place]:  # type: ignore[type-arg]
    out = []
    for f in data.get("features", []):
        p, (lon, lat) = f.get("properties", {}), f["geometry"]["coordinates"]
        name = p.get("name") or p.get("label", "").split(",")[0]
        borough = p.get("borough") or p.get("locality") or ""
        out.append(Place(tidy(name), BOROUGHS.get(borough, borough), lat, lon))
    return out


def from_photon(data: dict) -> list[Place]:  # type: ignore[type-arg]
    out = []
    for f in data.get("features", []):
        p, (lon, lat) = f.get("properties", {}), f["geometry"]["coordinates"]
        if p.get("osm_key") in {"railway", "public_transport"} and (
            home(lat, lon) or p.get("osm_value") not in {"station", "halt"}
        ):
            continue  # our own station list covers these; elsewhere, stations but not every stop
        street = " ".join(x for x in (p.get("housenumber"), p.get("street")) if x)
        name = p.get("name") or street
        if not name:
            continue
        where = p.get("district") or p.get("city") or p.get("town") or p.get("village") or ""
        county = p.get("county") or ""
        if not in_area(lat, lon):  # far away, the county says less than the state or country
            county = (p.get("state") or "") if p.get("countrycode") == "US" else (p.get("country") or "")
        detail = ", ".join(x for x in (street if p.get("name") else "", where, county) if x and x != name)
        out.append(Place(name, detail, lat, lon))
    return out


def merge(first: list[Place], second: list[Place], limit: int = LIMIT) -> list[Place]:
    """`first` keeps its order, then anything new from `second`. Drops duplicates (same
    spot, or same name in the same area)."""
    out: list[Place] = []
    for place in [*first, *second]:
        if any(
            (o.name, o.detail) == (place.name, place.detail)  # one street, many segments
            or distance_m(place.lat, place.lon, o.lat, o.lon) < SAME_PLACE_M
            for o in out
        ):
            continue
        out.append(place)
    return out[:limit]


def names_it(place: Place, query: str) -> bool:
    """The words typed are all in the place's name or where it is."""
    text = f"{place.name} {place.detail}".lower()
    return all(w in text for w in query.lower().replace(",", " ").split())


class PlaceSearch:
    def __init__(self, http: httpx.AsyncClient) -> None:
        self.http = http
        self.cache: OrderedDict[str, tuple[float, list[Place]]] = OrderedDict()

    async def _get(self, url: str, params: dict[str, str]) -> dict:  # type: ignore[type-arg]
        try:
            resp = await self.http.get(url, params=params, timeout=TIMEOUT_S)
            resp.raise_for_status()
            data: dict = resp.json()  # type: ignore[type-arg]
            return data
        except (httpx.HTTPError, ValueError) as exc:
            code = exc.response.status_code if isinstance(exc, httpx.HTTPStatusError) else ""
            log.warning("place search failed at %s: %s %s", url, type(exc).__name__, code)
            return {}

    async def search(self, query: str, near: tuple[float, float] | None = None) -> list[Place]:
        """Places anywhere. Around New York (or with no idea where you are) the city's come
        first, unless only one further away is really called that. Elsewhere, those near you.
        `near` is rounded to about 10 km: enough to rank by."""
        near = (round(near[0], 1), round(near[1], 1)) if near else None
        local = near is None or in_area(*near)
        key = f"{' '.join(query.lower().split())}@{'' if local else near}"
        hit = self.cache.get(key)
        if hit and time.monotonic() - hit[0] < CACHE_TTL_S:
            self.cache.move_to_end(key)
            return hit[1]
        west, south, east, north = BBOX
        wide = {"q": query, "limit": "8", "lang": "en"}
        if near:
            wide |= {"lat": str(near[0]), "lon": str(near[1])}
        if not local:
            world = await self._get(PHOTON_URL, wide)
            return self._keep(key, merge(from_photon(world), []), bool(world))
        geo, photon = await asyncio.gather(
            self._get(GEOSEARCH_URL, {"text": query}),
            self._get(PHOTON_URL, {**wide, "bbox": f"{west},{south},{east},{north}"}),
        )
        city = [p for p in from_geosearch(geo) if in_area(p.lat, p.lon)]
        osm = [p for p in from_photon(photon) if in_area(p.lat, p.lon)]
        # "350 5th ave" is an address: the city's own database wins. "Barclays" is a
        # name: OpenStreetMap knows landmarks better.
        here = merge(city, osm) if query.strip()[:1].isdigit() else merge(osm, city)
        named = [p for p in here if names_it(p, query)]
        others = [p for p in here if p not in named]
        if sum(names_it(replace(p, detail=""), query) for p in here) >= ENOUGH:
            return self._keep(key, here, True)
        # Hardly anything here is called that ("Harvard Square"): look everywhere.
        world = await self._get(PHOTON_URL, wide)
        far = [p for p in from_photon(world) if not home(p.lat, p.lon)]
        far_named = [p for p in far if names_it(p, query)]
        return self._keep(key, merge([*named, *far_named, *others], far), bool(geo or photon or world))

    def _keep(self, key: str, places: list[Place], answered: bool) -> list[Place]:
        if answered:  # don't cache an outage
            self.cache[key] = (time.monotonic(), places)
            if len(self.cache) > CACHE_SIZE:
                self.cache.popitem(last=False)
        return places

    async def at(self, lat: float, lon: float) -> Place | None:
        """The closest address to a spot picked on the map. Rounded to about 10 m first, so
        the geocoders get no more detail than they need and small drags hit the cache."""
        lat, lon = round(lat, 4), round(lon, 4)
        key = f"@{lat},{lon}"
        hit = self.cache.get(key)
        if hit and time.monotonic() - hit[0] < CACHE_TTL_S:
            self.cache.move_to_end(key)
            return hit[1][0] if hit[1] else None
        geo, photon = await asyncio.gather(
            self._get(GEOSEARCH_AT_URL, {"point.lat": str(lat), "point.lon": str(lon), "size": "3"}),
            self._get(PHOTON_AT_URL, {"lat": str(lat), "lon": str(lon), "limit": "3", "lang": "en"}),
        )
        near = sorted(
            (distance_m(lat, lon, p.lat, p.lon), i, p)
            for i, p in enumerate([*from_geosearch(geo), *from_photon(photon)])
        )
        found = [p for d, _, p in near if d <= AT_MAX_M][:1]
        if geo or photon:  # don't cache an outage
            self.cache[key] = (time.monotonic(), found)
            if len(self.cache) > CACHE_SIZE:
                self.cache.popitem(last=False)
        return found[0] if found else None

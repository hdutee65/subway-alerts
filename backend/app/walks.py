"""Real walking paths along streets, for drawing the walk parts of a trip on the map.

The trip planner knows how far a walk is but not which streets it takes; on the map that
was a straight line through buildings. This asks Valhalla, an open-source router running on
OpenStreetMap data (the FOSSGIS public server, valhalla1.openstreetmap.de), for the
pedestrian route between two points.

Privacy, like place search: the phone asks our server, our server asks Valhalla, so
Valhalla never sees who asked. The points go in a POST body, not a URL, and nothing is
stored or logged. If Valhalla is slow or down, the app keeps its straight line.
"""

from __future__ import annotations

import logging
import math

import httpx

from app.places import BBOX

log = logging.getLogger(__name__)

VALHALLA_URL = "https://valhalla1.openstreetmap.de/route"
TIMEOUT_S = 4.0
MAX_WALK_M = 5000  # a trip's walks are short; anything longer isn't a walk we drew


def decode_polyline(encoded: str, precision: int = 6) -> list[tuple[float, float]]:
    """Google's encoded polyline format, which Valhalla uses with 6 decimal places.
    Each number is a delta from the previous point, zig-zag encoded in 5-bit chunks
    (+63 to make them printable). Returns (lon, lat) pairs, the GeoJSON order."""
    coords: list[tuple[float, float]] = []
    index = lat = lon = 0
    scale = 10**precision
    while index < len(encoded):
        deltas = []
        for _ in range(2):
            shift = result = 0
            while True:
                byte = ord(encoded[index]) - 63
                index += 1
                result |= (byte & 0x1F) << shift
                shift += 5
                if byte < 0x20:
                    break
            deltas.append(~(result >> 1) if result & 1 else result >> 1)
        lat += deltas[0]
        lon += deltas[1]
        coords.append((lon / scale, lat / scale))
    return coords


def in_area(lat: float, lon: float) -> bool:
    west, south, east, north = BBOX
    return west <= lon <= east and south <= lat <= north


def straight_m(a: tuple[float, float], b: tuple[float, float]) -> float:
    """Rough distance in meters between two (lat, lon) points: plenty for a sanity limit."""
    dy = (a[0] - b[0]) * 111_320
    dx = (a[1] - b[1]) * 111_320 * math.cos(math.radians(a[0]))
    return math.hypot(dx, dy)


class WalkRouter:
    def __init__(self, http: httpx.AsyncClient) -> None:
        self.http = http

    async def path(self, start: tuple[float, float], end: tuple[float, float]) -> list[tuple[float, float]] | None:
        """The street path from `start` to `end` (each lat, lon) as (lon, lat) points,
        or None if it can't be had (outside the area, too far, router down)."""
        if not (in_area(*start) and in_area(*end)) or straight_m(start, end) > MAX_WALK_M:
            return None
        body = {
            "locations": [{"lat": start[0], "lon": start[1]}, {"lat": end[0], "lon": end[1]}],
            "costing": "pedestrian",
            "directions_type": "none",  # just the line, no turn-by-turn text
        }
        try:
            resp = await self.http.post(VALHALLA_URL, json=body, timeout=TIMEOUT_S)
            resp.raise_for_status()
            shape = resp.json()["trip"]["legs"][0]["shape"]
            points = decode_polyline(shape)
        except (httpx.HTTPError, ValueError, KeyError, IndexError, TypeError) as exc:
            log.warning("walk route failed: %s", type(exc).__name__)  # never the points
            return None
        return points if len(points) >= 2 else None

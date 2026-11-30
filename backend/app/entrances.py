"""Subway entrances (from `app/data/entrances.json`, see scripts/build_entrances.py).

Used when a trip is shown, not in the route search: the walk to the first station goes
to the entrance nearest to where you start, and the last walk leaves by the exit
nearest to where you're going. The side of the station it's on ("northeast") comes
from the compass bearing from the station's center to the entrance.
"""

from __future__ import annotations

import json
import math
from collections.abc import Iterable
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path

from app.planner import distance_m

DATA_FILE = Path(__file__).parent / "data" / "entrances.json"
SIDES = ["north", "northeast", "east", "southeast", "south", "southwest", "west", "northwest"]
CENTER_M = 25  # an entrance this close to the station's center has no meaningful side


@dataclass(frozen=True)
class Entrance:
    lat: float
    lon: float
    kind: str  # "stairs", "elevator", "escalator", ...
    entry: bool
    exit: bool


def side_of(center_lat: float, center_lon: float, lat: float, lon: float) -> str | None:
    """Which side of the station an entrance is on, by compass point."""
    if distance_m(center_lat, center_lon, lat, lon) < CENTER_M:
        return None
    east = (lon - center_lon) * math.cos(math.radians(center_lat))
    north = lat - center_lat
    bearing = math.degrees(math.atan2(east, north)) % 360
    return SIDES[round(bearing / 45) % 8]


class Entrances:
    def __init__(self, raw: dict[str, list[list[object]]]) -> None:
        self.by_station = {
            sid: [Entrance(float(e[0]), float(e[1]), str(e[2]), bool(e[3]), bool(e[4])) for e in rows]  # type: ignore[arg-type]
            for sid, rows in raw.items()
        }

    def nearest(
        self, stations: str | Iterable[str], lat: float, lon: float, *, leaving: bool = False
    ) -> Entrance | None:
        """The entrance (or, `leaving`, the exit) closest to a point. Pass every station id
        of a complex: their entrances all lead to the same passages."""
        ids = [stations] if isinstance(stations, str) else list(stations)
        usable = [e for sid in ids for e in self.by_station.get(sid, []) if (e.exit if leaving else e.entry)]
        return min(usable, key=lambda e: distance_m(lat, lon, e.lat, e.lon), default=None)


@lru_cache(maxsize=1)
def load_entrances(path: Path = DATA_FILE) -> Entrances:
    return Entrances(json.loads(path.read_text())["entrances"])

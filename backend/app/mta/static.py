"""Static subway data: stations, stop orders per route, and scheduled headways.

Loaded once from `app/data/subway.json`, which `scripts/build_static.py` builds from the
MTA's static GTFS schedule.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from datetime import datetime
from functools import lru_cache
from pathlib import Path
from typing import Literal

Direction = Literal["N", "S"]
DATA_FILE = Path(__file__).resolve().parent.parent / "data" / "subway.json"

# Express variants are folded into the route riders know ("6X" diamond trains are 6 trains).
ROUTE_ALIASES = {"6X": "6", "7X": "7", "FX": "F", "SS": "SI", "SIR": "SI"}


def normalize_route(route_id: str) -> str:
    return ROUTE_ALIASES.get(route_id, route_id)


@dataclass(frozen=True)
class Segment:
    """The stretch of one route a rider travels on, e.g. F from Jay St to W 4 St."""

    route: str
    direction: Direction
    stops: tuple[str, ...]  # parent station ids, in travel order, origin first


class SegmentError(ValueError):
    """Raised when two stations are not on one continuous run of a route."""


class StaticData:
    def __init__(self, raw: dict) -> None:  # type: ignore[type-arg]
        self.routes: dict[str, dict] = raw["routes"]  # type: ignore[type-arg]
        self.stations: dict[str, dict] = raw["stations"]  # type: ignore[type-arg]
        self.patterns: dict[str, list[list[str]]] = raw["patterns"]
        self.headways: dict[str, dict[str, dict[str, list[int | None]]]] = raw["headways"]
        # "A>B" -> median daytime seconds between consecutive stops, per route (trip planner edges).
        self.run_times: dict[str, dict[str, int]] = raw.get("run_times", {})
        # [from station, to station, min seconds] walking transfers inside station complexes.
        self.transfers: list[list] = raw.get("transfers", [])  # type: ignore[type-arg]

    def is_rail(self, route: str) -> bool:
        """Commuter rail (the LIRR, coming next) rather than the subway."""
        return self.routes.get(route, {}).get("mode") == "lirr"

    def station_name(self, stop_id: str) -> str:
        return str(self.stations.get(stop_id, {}).get("name", stop_id))

    def stations_for_route(self, route: str) -> list[str]:
        """Every station the route serves, in northbound order of its longest pattern first."""
        seen: dict[str, None] = {}
        for pattern in sorted(self.patterns.get(route, []), key=len, reverse=True):
            for stop in pattern:
                seen.setdefault(stop, None)
        return list(seen)

    def segment(self, route: str, origin: str, destination: str) -> Segment:
        """Find the stations between origin and destination (inclusive) on `route`.

        Patterns are stored northbound. If the origin comes first, the rider is going
        north; otherwise they are going south and we reverse the slice. A route can have
        several patterns (branches, express/local), so we take the union of every pattern
        that contains both stations.
        """
        if origin == destination:
            raise SegmentError("Origin and destination must be different stations")
        found: dict[str, None] = {}
        direction: Direction | None = None
        for pattern in self.patterns.get(route, []):
            if origin in pattern and destination in pattern:
                i, j = pattern.index(origin), pattern.index(destination)
                direction = "N" if i < j else "S"
                piece = pattern[i : j + 1] if i < j else list(reversed(pattern[j : i + 1]))
                for stop in piece:
                    found.setdefault(stop, None)
        if direction is None:
            raise SegmentError(f"The {route} does not run between {origin} and {destination}")
        return Segment(route=route, direction=direction, stops=tuple(found))

    def scheduled_headway(self, route: str, direction: Direction, when: datetime) -> int | None:
        """Median scheduled seconds between trains for this route/direction at `when` (NY local time)."""
        day_type = "Weekday" if when.weekday() < 5 else ("Saturday" if when.weekday() == 5 else "Sunday")
        hours = self.headways.get(route, {}).get(direction, {}).get(day_type)
        return hours[when.hour] if hours else None


@lru_cache(maxsize=1)
def load_static(path: Path = DATA_FILE) -> StaticData:
    return StaticData(json.loads(path.read_text()))

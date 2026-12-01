"""Static subway data: stations, stop orders per route, and scheduled headways.

Loaded once from `app/data/subway.json`, which `scripts/build_static.py` builds from the
MTA's static GTFS schedule.
"""

from __future__ import annotations

import bisect
import json
from dataclasses import dataclass
from datetime import datetime
from functools import lru_cache
from pathlib import Path
from typing import Literal

Direction = Literal["N", "S"]
DATA_FILE = Path(__file__).resolve().parent.parent / "data" / "subway.json"
LIRR_FILE = DATA_FILE.with_name("lirr.json")
BUSES_FILE = DATA_FILE.with_name("buses.json")

# Express variants are folded into the route riders know ("6X" diamond trains are 6 trains).
ROUTE_ALIASES = {"6X": "6", "7X": "7", "FX": "F", "SS": "SI", "SIR": "SI"}


def day_type(when: datetime) -> str:
    """The schedule's day types; holidays run like the nearest one but aren't modeled."""
    return "Weekday" if when.weekday() < 5 else ("Saturday" if when.weekday() == 5 else "Sunday")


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
        # LIRR and NICE: day type -> "station|route|direction" -> departure minutes after midnight.
        self.timetable: dict[str, dict[str, list[int]]] = raw.get("timetable", {})
        # Routes whose waits come from the timetable instead of half the gap between trains.
        self.timetabled: set[str] = {key.split("|")[1] for day in self.timetable.values() for key in day}

    def merged(self, other: StaticData) -> StaticData:
        """One network from two feeds (the subway plus the LIRR) for the trip planner.
        Ids don't clash: LIRR ids are prefixed "LI" by build_lirr.py."""
        return StaticData(
            {
                "routes": {**self.routes, **other.routes},
                "stations": {**self.stations, **other.stations},
                "patterns": {**self.patterns, **other.patterns},
                "headways": {**self.headways, **other.headways},
                "run_times": {**self.run_times, **other.run_times},
                "transfers": [*self.transfers, *other.transfers],
                # Keyed by day type first, so merge day by day (not one feed's days over the other's).
                "timetable": {
                    day: {**self.timetable.get(day, {}), **other.timetable.get(day, {})}
                    for day in {*self.timetable, *other.timetable}
                },
            }
        )

    def is_rail(self, route: str) -> bool:
        """Commuter rail (the LIRR) rather than the subway."""
        return self.routes.get(route, {}).get("mode") == "lirr"

    def mode(self, route: str) -> str:
        """ "subway", "lirr" or "bus"."""
        return str(self.routes.get(route, {}).get("mode", "subway"))

    def is_bus(self, route: str) -> bool:
        return self.mode(route) == "bus"

    def is_bus_stop(self, station: str) -> bool:
        routes = self.stations.get(station, {}).get("routes", [])
        return bool(routes) and all(self.is_bus(r) for r in routes)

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

    def departures(self, station: str, route: str, direction: Direction, when: datetime, count: int = 3) -> list[int]:
        """Seconds until the next few scheduled trains (the LIRR's timetable), soonest
        first. Empty if there's no train from that station on that line later today."""
        times = self.timetable.get(day_type(when), {}).get(f"{station}|{route}|{direction}", [])
        now = when.hour * 3600 + when.minute * 60 + when.second
        i = bisect.bisect_left(times, (now + 59) // 60)  # trains leave on the minute
        return [t * 60 - now for t in times[i : i + count]]

    def next_departure(self, station: str, route: str, direction: Direction, when: datetime) -> int | None:
        nxt = self.departures(station, route, direction, when, 1)
        return nxt[0] if nxt else None

    def scheduled_headway(self, route: str, direction: Direction, when: datetime) -> int | None:
        """Median scheduled seconds between trains for this route/direction at `when` (NY local time)."""
        hours = self.headways.get(route, {}).get(direction, {}).get(day_type(when))
        return hours[when.hour] if hours else None


@lru_cache(maxsize=1)
def load_static(path: Path = DATA_FILE) -> StaticData:
    return StaticData(json.loads(path.read_text()))


@lru_cache(maxsize=1)
def load_lirr() -> StaticData:
    """The LIRR, shaped like the subway data (see scripts/build_lirr.py)."""
    return StaticData(json.loads(LIRR_FILE.read_text()))


@lru_cache(maxsize=1)
def load_buses() -> StaticData:
    """MTA and NICE buses, shaped like the subway data (see scripts/build_buses.py)."""
    return StaticData(json.loads(BUSES_FILE.read_text()))

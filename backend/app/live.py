"""Live views built from the trip feeds: departure boards and where each train is now.

Both are pure functions of the parsed feed, the static network and the time, so tests
run them on recorded feeds.

Train positions: the feed doesn't give coordinates, only each trip's predicted arrival
at its upcoming stops. A train whose next stop is B, arriving in 40 s, is somewhere on
the track from the stop before B. If that hop takes 120 s, it's 1 - 40/120 = 2/3 of
the way there. The stop before B comes from the schedule's stop-to-stop edges, and the
position is a straight line between the two stations: close enough on a city map.
"""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Iterable, Mapping
from dataclasses import dataclass

from app.mta.static import Direction
from app.mta.trips import Arrival

# (route, direction, next station) -> [(previous station, seconds for the hop)]
PrevIndex = Mapping[tuple[str, Direction, str], list[tuple[str, int]]]


@dataclass(frozen=True)
class TrainPosition:
    trip_id: str
    route: str
    direction: Direction
    lat: float
    lon: float
    next_stop: str
    eta_s: int  # seconds until it reaches next_stop
    at_station: bool  # stopped at (or just pulling into) next_stop


def prev_index(edges: Mapping[str, Iterable[tuple[str, Direction, str, int]]]) -> PrevIndex:
    """Invert the planner's edges (station -> [(route, direction, next, secs)])."""
    index: dict[tuple[str, Direction, str], list[tuple[str, int]]] = defaultdict(list)
    for a, out in edges.items():
        for route, direction, b, secs in out:
            index[(route, direction, b)].append((a, secs))
    return index


def train_positions(
    arrivals: Iterable[Arrival],
    now: int,
    prev: PrevIndex,
    coords: Mapping[str, tuple[float, float]],
    routes: set[str] | None = None,
) -> list[TrainPosition]:
    """One position per trip that has a stop still ahead of it."""
    upcoming: dict[str, list[Arrival]] = defaultdict(list)
    for a in arrivals:
        if (routes is None or a.route in routes) and a.time >= now - 30 and a.station in coords:
            upcoming[a.trip_id].append(a)
    out: list[TrainPosition] = []
    for trip_id, stops in upcoming.items():
        stops.sort(key=lambda a: a.time)
        nxt = stops[0]
        eta = max(0, nxt.time - now)
        b_lat, b_lon = coords[nxt.station]
        lat, lon = b_lat, b_lon
        before = prev.get((nxt.route, nxt.direction, nxt.station), [])
        # Express and local tracks can both lead to B; the shortest hop is the local one,
        # which is right more often (and the two are close together anyway).
        hop = min(before, key=lambda p: p[1], default=None)
        if hop and eta > 0 and hop[0] in coords:
            a_lat, a_lon = coords[hop[0]]
            frac = max(0.0, 1 - eta / max(hop[1], 1))
            lat, lon = a_lat + (b_lat - a_lat) * frac, a_lon + (b_lon - a_lon) * frac
        out.append(
            TrainPosition(
                trip_id=trip_id,
                route=nxt.route,
                direction=nxt.direction,
                lat=round(lat, 6),
                lon=round(lon, 6),
                next_stop=nxt.station,
                eta_s=eta,
                at_station=eta <= 20,
            )
        )
    return out


def next_trains(
    by_stop: Mapping[tuple[str, str, Direction], list[Arrival]],
    station: str,
    routes: Iterable[str],
    now: int,
    count: int = 3,
    to: str | None = None,
) -> dict[tuple[str, Direction], list[int]]:
    """Minutes until the next few trains of each route and direction at a station; with
    `to`, only the ones that stop there too."""
    board: dict[tuple[str, Direction], list[int]] = {}
    for route in routes:
        for direction in ("N", "S"):
            times = [
                a.time
                for a in by_stop.get((route, station, direction), [])
                if a.time >= now - 30 and (to is None or a.reaches(to))
            ]
            if times:
                board[(route, direction)] = [max(0, (t - now) // 60) for t in times[:count]]
    return board

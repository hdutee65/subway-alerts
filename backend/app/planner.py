"""Trip planner: the fastest subway route between two stations.

Pure functions over the static schedule data, like `matching.py`: no network, no clock.
The API layer adds live arrivals and alerts on top.

The search is Dijkstra's algorithm over two kinds of state:

* ``("ride", station, route, direction)``: on a train, pulling into ``station``.
* ``("walk", station, ridden)``: on foot at ``station`` (before boarding, after getting
  off, or while walking between platforms). ``ridden`` is True once the rider has taken
  a train, so boarding again counts as a transfer.

Moves and their cost in seconds:

* board: walk -> ride. Costs the expected wait (half the scheduled gap between trains),
  plus a transfer penalty if this isn't the first train. Not allowed when the schedule
  says the line isn't running at that hour (e.g. the B at night).
* ride: ride -> ride on the same train. Costs the scheduled time between the two stops.
* get off: ride -> walk. Free.
* walk: between stations in one complex (e.g. Times Sq to Port Authority), using the
  MTA's minimum transfer time.

Edge weights are all non-negative, so the first time the destination comes off the
priority queue is the best trip.

Cost isn't time. Penalties make a trip look worse, not longer, so every state also carries
its *clock*: the real seconds since leaving. Timetables are read with the clock, the queue is
ordered by cost. (One state keeps one clock, the cheapest way's. A costlier way that gets
there earlier is dropped, which can miss a tight connection but never shows a wrong time.)

Buses are lines like any other (MTA and NICE, see scripts/build_buses.py). Bus stops
have no transfers listed, so the planner links every bus stop to the stops and stations
within a short walk when it starts.

From a GPS position the search is multi-source: every station within walking distance
starts in the queue with its walking time as the initial cost, so a farther station on
a faster line can win. A typed place (an address or landmark) works the same way, and
as a destination it's the mirror image: every station within walking distance can end
the trip, and the search finishes at a pseudo-state ``("arrive",)`` reached from each of
them by walking. So the trip that gets you *to the door* soonest wins, not the one that
reaches the closest station soonest.
"""

from __future__ import annotations

import heapq
import itertools
import math
import time
from collections import defaultdict
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta

from app.mta.alerts import (
    Alert,
    InformedEntity,
    Severity,
    ends_named,
    names_station,
    skips_named,
)
from app.mta.static import Direction, StaticData

TRANSFER_PENALTY_S = 120  # changing trains: stairs, crowds, and riders prefer fewer changes
FEW_TRANSFERS_PENALTY_S = 900  # for the "fewest changes" search: a change must save 15 min
MAX_OPTIONS = 6
MAX_SEARCHES = 16  # Dijkstra runs per request for alternatives (a few ms each in the city)
MAX_EXCLUDED = 2  # alternatives leave out up to this many of the lines found so far
DELAY_PENALTY_S = 300  # a line with reported delays probably runs slower than scheduled
MAX_WAIT_S = 15 * 60
RAIL_MAX_WAIT_S = 30 * 60  # LIRR trains can be an hour apart; riders check the timetable

# Starting from a GPS position instead of a station.
HERE = "@here"  # pseudo-station id for "your location" (or a typed place) in walk steps
THERE = "@there"  # pseudo-station id for a destination place in walk steps
WALK_SPEED_MPS = 1.25  # about 4.5 km/h
DETOUR = 1.3  # streets are longer than a straight line; a grid averages about 1.27x
NEARBY_M = 1200  # always consider stations up to this far (straight line)
NEARBY_MAX = 8
REACH_LIMIT_M = 8000  # past this, walking to a station isn't a real option

# Buses.
BUS_LINK_M = 250  # bus stops this close are linked by a walk (other corner, other street)
BUS_TRAIN_LINK_M = 300  # and to a train station this close
FIND_PLATFORM_S = 120  # bus <-> train: stairs and fare control on top of the walk
BUS_NEARBY_M = 500  # from a point: the closest stop of each bus route within this
BUS_NEARBY_FAR_M = 1000  # when no train station is close, look farther
BUS_REACH_M = 3000  # and when even that finds no bus and the train is far off, farther still:
# a 25-minute walk to a bus beats an hour and a half on foot to the train (a college campus,
# an office park on Long Island)
BUS_BOARD_PENALTY_S = 60  # buses get stuck in traffic; on a tie, take the train

BlockedFn = Callable[[str, Direction, str, str], bool]


@dataclass(frozen=True)
class RideStep:
    route: str
    direction: Direction
    stops: tuple[str, ...]  # stations the train stops at, boarding station first
    wait_s: int  # expected wait for this train
    ride_s: int
    offsets: tuple[int, ...] = ()  # seconds after leaving the first stop, one per stop


@dataclass(frozen=True)
class WalkStep:
    from_station: str
    to_station: str
    walk_s: int


Step = RideStep | WalkStep


@dataclass(frozen=True)
class Itinerary:
    steps: tuple[Step, ...]

    @property
    def rides(self) -> list[RideStep]:
        return [s for s in self.steps if isinstance(s, RideStep)]

    @property
    def total_s(self) -> int:
        return sum(s.wait_s + s.ride_s if isinstance(s, RideStep) else s.walk_s for s in self.steps)

    @property
    def transfers(self) -> int:
        return max(0, len(self.rides) - 1)

    @property
    def signature(self) -> tuple[str, ...]:
        return tuple(r.route for r in self.rides)


class PlanError(ValueError):
    """Raised for unknown stations or when no route exists."""


def distance_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Great-circle distance (haversine). Plenty accurate at city scale."""
    r = 6_371_000
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = p2 - p1, math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(math.sqrt(a))


def later(when: datetime, seconds: int) -> datetime:
    """`when` plus real seconds. Python adds to a local time's wall clock, which is an hour
    off across a daylight saving change; going through UTC isn't."""
    return (when.astimezone(UTC) + timedelta(seconds=seconds)).astimezone(when.tzinfo)


def walk_seconds(meters: float) -> int:
    return round(meters * DETOUR / WALK_SPEED_MPS)


class Planner:
    def __init__(self, static: StaticData) -> None:
        self.static = static
        # station -> [(route, direction, next station, seconds)]
        self.edges: dict[str, list[tuple[str, Direction, str, int]]] = defaultdict(list)
        position: dict[str, list[dict[str, int]]] = {
            route: [{stop: i for i, stop in enumerate(p)} for p in pats] for route, pats in static.patterns.items()
        }
        for route, hops in static.run_times.items():
            for key, secs in hops.items():
                a, b = key.split(">")
                direction = _direction(position.get(route, []), a, b)
                if direction is not None:
                    self.edges[a].append((route, direction, b, secs))
        # station -> [(other station, seconds)]; transfers.txt lists both directions, but be safe.
        self.walks: dict[str, dict[str, int]] = defaultdict(dict)
        for a, b, secs in static.transfers:
            self.walks[a][b] = min(int(secs), self.walks[a].get(b, 10**9))
            self.walks[b][a] = min(int(secs), self.walks[b].get(a, 10**9))
        self.bus_routes = {r for r in static.routes if static.is_bus(r)}
        self.bus_stops = {s for s in static.stations if static.is_bus_stop(s)}
        # bus stop -> the (route, direction) pairs that stop there
        self.serves: dict[str, set[tuple[str, Direction]]] = defaultdict(set)
        for a, out in self.edges.items():
            for route, direction, b, _ in out:
                if route in self.bus_routes:
                    self.serves[a].add((route, direction))
                    self.serves[b].add((route, direction))
        if self.bus_stops:
            self._link_bus_stops()

    def _link_bus_stops(self) -> None:
        """Walks between each bus stop and the stops and stations around it, found with a
        grid of ~300 m cells so it's not 16,000 x 16,000 distance checks."""
        cell = 0.003
        grid: dict[tuple[int, int], list[str]] = defaultdict(list)
        for sid, s in self.static.stations.items():
            grid[(int(s["lat"] // cell), int(s["lon"] // cell))].append(sid)
        for a in self.bus_stops:
            sa = self.static.stations[a]
            ci, cj = int(sa["lat"] // cell), int(sa["lon"] // cell)
            for di in (-1, 0, 1):
                for dj in (-1, 0, 1):
                    for b in grid.get((ci + di, cj + dj), []):
                        if b == a:
                            continue
                        sb = self.static.stations[b]
                        d = distance_m(sa["lat"], sa["lon"], sb["lat"], sb["lon"])
                        if b in self.bus_stops:
                            if d <= BUS_LINK_M:
                                self.walks[a][b] = min(walk_seconds(d), self.walks[a].get(b, 10**9))
                        elif d <= BUS_TRAIN_LINK_M:
                            secs = walk_seconds(d) + FIND_PLATFORM_S
                            self.walks[a][b] = min(secs, self.walks[a].get(b, 10**9))
                            self.walks[b][a] = min(secs, self.walks[b].get(a, 10**9))

    def complex_of(self, station: str) -> set[str]:
        """The station plus same-named stations it connects to by walking. The schedule
        splits big stations into one id per line (Times Sq-42 St is 127, 725, 902 and R16),
        but a rider picking "Times Sq-42 St" means any of them."""
        name = self.static.station_name(station)
        return {station} | {o for o in self.walks.get(station, {}) if self.static.station_name(o) == name}

    def nearby(self, lat: float, lon: float, limit_m: float = REACH_LIMIT_M) -> dict[str, int]:
        """Stations to start from (or end at), with the walking time to each.

        Not just the closest one: the second-closest station may be on a faster line, so
        the search gets all of them and the walk becomes part of the trip's cost. The
        radius widens with the distance to the closest station (1.2 km in the city, more
        out in Nassau). Where stations are that sparse, the closest subway and the closest
        LIRR station also make the list, so if one isn't running at that hour (or at all,
        like Belmont Park on a non-race day) the other still gives a trip."""
        by_distance = sorted(
            (distance_m(lat, lon, s["lat"], s["lon"]), sid)
            for sid, s in self.static.stations.items()
            if sid not in self.bus_stops
        )
        trains_close = bool(by_distance) and by_distance[0][0] <= NEARBY_M
        buses = self.nearby_bus_stops(lat, lon, BUS_NEARBY_M if trains_close else BUS_NEARBY_FAR_M)
        train_far = not by_distance or by_distance[0][0] > 2 * BUS_NEARBY_FAR_M
        if not buses and train_far:
            reach = BUS_REACH_M if not by_distance else min(BUS_REACH_M, by_distance[0][0] / 2)
            buses = self.nearby_bus_stops(lat, lon, reach)
        if (not by_distance or by_distance[0][0] > limit_m) and not buses:
            raise PlanError("That's too far from any train or bus to walk")
        picked: dict[str, float] = {}
        if by_distance and by_distance[0][0] <= limit_m:
            radius = min(limit_m, max(NEARBY_M, by_distance[0][0] * 1.5 + 500))
            picked = {sid: d for d, sid in by_distance[:NEARBY_MAX] if d <= radius}
            if not trains_close:
                for rail in (False, True):
                    closest = next((x for x in by_distance if self.is_rail_station(x[1]) == rail), None)
                    if closest and closest[0] <= limit_m:
                        picked.setdefault(closest[1], closest[0])
        picked.update(buses)
        return {sid: walk_seconds(d) for sid, d in picked.items()}

    def nearby_bus_stops(self, lat: float, lon: float, radius_m: float = BUS_NEARBY_M) -> dict[str, float]:
        """The closest stop of every bus route and direction within `radius_m`, with its
        distance. Not just the closest stops: those may all be for one route, while the
        bus you need stops a block further."""
        best: dict[tuple[str, Direction], tuple[float, str]] = {}
        box = radius_m / 111_000
        for sid in self.bus_stops:
            s = self.static.stations[sid]
            if abs(s["lat"] - lat) > box or abs(s["lon"] - lon) > box * 1.4:
                continue
            d = distance_m(lat, lon, s["lat"], s["lon"])
            if d > radius_m:
                continue
            for key in self.serves.get(sid, ()):
                if key not in best or d < best[key][0]:
                    best[key] = (d, sid)
        return {sid: d for d, sid in best.values()}

    def is_rail_station(self, station: str) -> bool:
        return any(self.static.is_rail(r) for r in self.static.stations[station].get("routes", []))

    def expected_wait(
        self, route: str, direction: Direction, when: datetime, station: str = "", elapsed: int = 0
    ) -> int | None:
        """How long until a train comes, or None if the line isn't running then.

        Subway: half the scheduled gap between trains (they come often, and riders don't
        time them). LIRR: the next departure in the timetable once you reach the platform,
        `elapsed` seconds into the trip. Waiting for a fixed timetable keeps Dijkstra
        correct: reaching a station earlier never means leaving it later."""
        if station and route in self.static.timetabled:
            return self.static.next_departure(station, route, direction, later(when, elapsed))
        headway = self.static.scheduled_headway(route, direction, later(when, elapsed))
        if headway is None:
            return None
        return min(headway // 2, RAIL_MAX_WAIT_S if self.static.is_rail(route) else MAX_WAIT_S)

    def plan(
        self,
        origin: str | Mapping[str, int],
        destination: str | Mapping[str, int],
        when: datetime,
        *,
        blocked: BlockedFn | None = None,
        delayed: Iterable[tuple[str, Direction]] = (),
        skipped: frozenset[tuple[str, Direction, str]] = frozenset(),
        exclude: Iterable[str] = (),
        bus: bool = True,
        transfer_penalty: int = TRANSFER_PENALTY_S,
    ) -> Itinerary:
        # To a place: each nearby station ends the trip with a walk of `finish[station]`.
        finish: dict[str, int] = {}
        if isinstance(destination, str):
            if destination not in self.static.stations:
                raise PlanError("Unknown station")
            goals = self.complex_of(destination)
        else:
            finish = dict(destination)
            goals = set()
        if isinstance(origin, str):
            if origin not in self.static.stations:
                raise PlanError("Unknown station")
            if origin in goals:
                raise PlanError("Pick two different stations")
            # Every platform in the origin complex is a free starting point.
            origins = dict.fromkeys(self.complex_of(origin), 0)
        else:
            # From a GPS position: a multi-source search where each nearby station starts
            # with the time it takes to walk there. The walk counts like any other edge.
            origins = dict(origin)
        excluded = set(exclude) | (set() if bus else self.bus_routes)
        slow = set(delayed)
        is_blocked = blocked or (lambda *_: False)
        # Headway waits depend only on the line and the hour you board: look each one up once.
        waits: dict[tuple[str, Direction, int], int | None] = {}
        into_hour = when.minute * 60 + when.second

        def wait_for(route: str, direction: Direction, station: str, elapsed: int) -> int | None:
            if route in self.static.timetabled:
                return self.expected_wait(route, direction, when, station, elapsed)
            key = (route, direction, (into_hour + elapsed) // 3600)
            if key not in waits:
                waits[key] = self.expected_wait(route, direction, when, elapsed=elapsed)
            return waits[key]

        starts = {("walk", s, False): secs for s, secs in origins.items()}
        best: dict[tuple, int] = dict(starts)  # type: ignore[type-arg]
        clock: dict[tuple, int] = dict(starts)  # type: ignore[type-arg]
        prev: dict[tuple, tuple] = {}  # type: ignore[type-arg]
        tie = itertools.count()  # heap tiebreaker so states never get compared
        queue: list[tuple[int, int, tuple]] = [(c, next(tie), st) for st, c in starts.items()]  # type: ignore[type-arg]
        heapq.heapify(queue)

        def push(state: tuple, secs: int, came_from: tuple, penalty: int = 0) -> None:  # type: ignore[type-arg]
            cost = best[came_from] + secs + penalty
            if cost < best.get(state, 10**12):
                best[state] = cost
                clock[state] = clock[came_from] + secs
                prev[state] = came_from
                heapq.heappush(queue, (cost, next(tie), state))

        while queue:
            cost, _, state = heapq.heappop(queue)
            if cost > best.get(state, 10**12):
                continue  # stale entry
            station = state[1]
            if state[0] == "arrive":
                return self._build(state, prev, clock, starts, skipped)
            if station in goals and not (state[0] == "ride" and (state[2], state[3], station) in skipped):
                return self._build(state, prev, clock, starts, skipped)
            if state[0] == "walk" and station in finish:
                push(("arrive", THERE), finish[station], state)
            if state[0] == "walk":
                ridden = state[2]
                for route, direction, _, _ in self.edges.get(station, []):
                    if route in excluded or (route, direction, station) in skipped:
                        continue
                    wait = wait_for(route, direction, station, clock[state])
                    if wait is None:
                        continue
                    extra = (
                        (transfer_penalty if ridden else 0)
                        + (DELAY_PENALTY_S if (route, direction) in slow else 0)
                        + (BUS_BOARD_PENALTY_S if route in self.bus_routes else 0)
                    )
                    push(("ride", station, route, direction), wait, state, extra)
                for other, secs in self.walks.get(station, {}).items():
                    push(("walk", other, ridden), secs, state)
            else:
                _, _, route, direction = state
                for r, d, nxt, secs in self.edges.get(station, []):
                    if r == route and d == direction and not is_blocked(route, direction, station, nxt):
                        push(("ride", nxt, route, direction), secs, state)
                if (route, direction, station) not in skipped:
                    push(("walk", station, True), 0, state)
        raise PlanError("No route found between those places right now")

    def options(
        self,
        origin: str | Mapping[str, int],
        destination: str | Mapping[str, int],
        when: datetime,
        *,
        blocked: BlockedFn | None = None,
        delayed: Iterable[tuple[str, Direction]] = (),
        skipped: frozenset[tuple[str, Direction, str]] = frozenset(),
        limit: int = MAX_OPTIONS,
        budget_s: float | None = None,
    ) -> list[Itinerary]:
        """Every reasonable way to go, fastest first: not just the fastest trip and one
        variation of it.

        Alternatives come from a breadth-first search over *which lines to leave out*:
        plan once, then again without each line that trip used, then without each pair
        (the first trip's line plus a line the second one used), and so on, up to
        MAX_SEARCHES plans. Each plan is still an exact fastest-path search, so every
        option is the best trip under its constraint. Removing lines (rather than single
        stations or edges, as Yen's k-shortest-paths would) gives alternatives a rider
        sees as different, not the same trip with one more stop.

        Two more searches look for what the fastest trip trades away: one where a change
        of train costs 15 minutes (the fewest changes), and, if the fastest takes a bus,
        trains only (trains don't sit in traffic).

        Trips that get on and off at the same stations (the 4, 5 or 6 from Union Sq to
        Grand Central) are one *shape*: the best of each shape is shown first, and a second
        train for the same shape only fills a slot nothing else needs. `budget_s` stops
        looking for alternatives after that long (long trips with buses take ~80 ms a plan).
        """
        delayed = list(delayed)
        deadline = None if budget_s is None else time.perf_counter() + budget_s

        def out_of_time() -> bool:
            return deadline is not None and time.perf_counter() > deadline

        def attempt(**extra: object) -> Itinerary | None:
            try:
                it = self.plan(origin, destination, when, blocked=blocked, delayed=delayed, skipped=skipped, **extra)  # type: ignore[arg-type]
            except PlanError:
                return None
            # A trip that rides one line twice in a row went out and back: not a real option.
            return it if it.rides and not any(a == b for a, b in itertools.pairwise(it.signature)) else None

        best = self.plan(origin, destination, when, blocked=blocked, delayed=delayed, skipped=skipped)
        if not best.rides:  # both ends near the same station: the fastest "trip" is a walk
            minutes = max(1, round(best.total_s / 60))
            raise PlanError(f"It's about a {minutes} min walk, faster than taking a train or bus")
        found = {best.signature: best}
        searches = 1
        frontier: list[tuple[frozenset[str], Itinerary]] = [(frozenset(), best)]
        seen: set[frozenset[str]] = {frozenset()}
        while frontier and searches < MAX_SEARCHES and not out_of_time():
            left_out, trip = frontier.pop(0)
            for route in dict.fromkeys(trip.signature):
                child = left_out | {route}
                if len(child) > MAX_EXCLUDED or child in seen or searches >= MAX_SEARCHES or out_of_time():
                    continue
                seen.add(child)
                searches += 1
                alt = attempt(exclude=child)
                if alt:
                    found.setdefault(alt.signature, alt)
                    frontier.append((child, alt))
        for extra in ({"transfer_penalty": FEW_TRANSFERS_PENALTY_S}, {"bus": False}):
            if "bus" in extra and not any(r.route in self.bus_routes for r in best.rides):
                continue
            alt = attempt(**extra)
            if alt:
                found.setdefault(alt.signature, alt)
        # Close to the best trip: shown. Up to about twice as long: only as a different way
        # to go (another shape) or one with fewer changes, after the close ones.
        near = best.total_s * 1.5 + 300
        far = best.total_s * 2 + 600
        ranked = sorted((it for it in found.values() if it.total_s <= far), key=lambda it: (it.total_s, it.transfers))
        close = [it for it in ranked if it.total_s <= near]
        firsts: dict[tuple[tuple[str, str], ...], Itinerary] = {}
        for it in close:
            firsts.setdefault(self.shape(it), it)
        picked = list(firsts.values())[:limit]
        picked += [it for it in close if it not in picked][: limit - len(picked)]
        for it in ranked:
            if len(picked) >= limit:
                break
            if it not in picked and (self.shape(it) not in firsts or it.transfers < best.transfers):
                firsts.setdefault(self.shape(it), it)
                picked.append(it)
        return sorted(picked, key=lambda it: (it.total_s, it.transfers))

    def shape(self, it: Itinerary) -> tuple[tuple[str, str], ...]:
        """Where each ride gets on and off, by station name (a complex counts once)."""
        return tuple((self.static.station_name(r.stops[0]), self.static.station_name(r.stops[-1])) for r in it.rides)

    def terminal(self, route: str, direction: Direction, station: str) -> str | None:
        """The last stop of the longest pattern through `station` in that direction."""
        patterns = sorted((p for p in self.static.patterns.get(route, []) if station in p), key=len, reverse=True)
        if not patterns:
            return None
        return patterns[0][-1] if direction == "N" else patterns[0][0]

    # -- path reconstruction -----------------------------------------------------------

    def _build(
        self,
        goal: tuple,  # type: ignore[type-arg]
        prev: dict[tuple, tuple],  # type: ignore[type-arg]
        clock: dict[tuple, int],  # type: ignore[type-arg]
        starts: Mapping[tuple, int],  # type: ignore[type-arg]
        skipped: frozenset[tuple[str, Direction, str]],
    ) -> Itinerary:
        path = [goal]
        while path[-1] in prev:
            path.append(prev[path[-1]])
        path.reverse()

        arrive = None
        if path[-1][0] == "arrive":  # ended with a walk from the last station to the place
            arrive = WalkStep(path[-2][1], THERE, clock[path[-1]] - clock[path[-2]])
            path.pop()

        steps: list[Step] = []
        if starts.get(path[0]):  # started with a walk from the rider's location
            steps.append(WalkStep(HERE, path[0][1], starts[path[0]]))
        i = 0
        while i < len(path) - 1:
            here, nxt = path[i], path[i + 1]
            if here[0] == "walk" and nxt[0] == "walk":
                steps.append(WalkStep(here[1], nxt[1], clock[nxt] - clock[here]))
                i += 1
            elif here[0] == "walk" and nxt[0] == "ride":
                route, direction = nxt[2], nxt[3]
                wait = clock[nxt] - clock[here]
                stops = [nxt[1]]
                offsets = [0]
                ride_s = 0
                j = i + 1
                while j + 1 < len(path) and path[j + 1][0] == "ride":
                    ride_s += clock[path[j + 1]] - clock[path[j]]
                    j += 1
                    if (route, direction, path[j][1]) in skipped:
                        continue  # it runs through without stopping
                    stops.append(path[j][1])
                    offsets.append(ride_s)
                steps.append(RideStep(route, direction, tuple(stops), wait, ride_s, tuple(offsets)))
                i = j
            else:  # getting off: ride -> walk, no time
                i += 1
        if arrive:
            steps.append(arrive)
        # Walks in a row (out to a stop, then over to another one nearby; a passage, then out
        # to the place) are one walk to the rider.
        merged: list[Step] = []
        for step in steps:
            last = merged[-1] if merged else None
            if isinstance(step, WalkStep) and isinstance(last, WalkStep):
                merged[-1] = WalkStep(last.from_station, step.to_station, last.walk_s + step.walk_s)
            else:
                merged.append(step)
        return Itinerary(tuple(merged))


def _direction(patterns: list[dict[str, int]], a: str, b: str) -> Direction | None:
    for pos in patterns:
        if a in pos and b in pos:
            return "N" if pos[a] < pos[b] else "S"
    return None


@dataclass(frozen=True)
class Constraints:
    """What the active alerts mean for the search."""

    blocked: BlockedFn  # (route, direction, from stop, to stop) -> no trains on that track
    delayed: frozenset[tuple[str, Direction]]
    skipped: frozenset[tuple[str, Direction, str]]  # trains pass through without stopping


BOTH: tuple[Direction, ...] = ("N", "S")


def alert_constraints(alerts: Iterable[Alert], now: int, name: Callable[[str], str] = lambda stop: stop) -> Constraints:
    """Turn active alerts into planner inputs. `name` gives a stop's name, to read headers.

    * Suspensions, planned or not, close track. An alert that names just the route closes all
      of it. One that lists stations closes the track between them, and the track leading
      into them from outside, with one exception: at a station the header names as an end
      ("no [A] between 168 St and 207 St") trains still arrive from the open side.
    * Skipped stops: trains run through, but you can't get on or off there.
    * Delays make a route/direction slower, so the planner prefers other lines when
      they are close in time.
    """
    whole: set[tuple[str, Direction]] = set()
    closed: list[tuple[str, frozenset[Direction], frozenset[str], frozenset[str]]] = []
    slow: set[tuple[str, Direction]] = set()
    skipped: set[tuple[str, Direction, str]] = set()
    for alert in alerts:
        if not alert.is_active(now):
            continue
        by_route: dict[str, list[InformedEntity]] = defaultdict(list)
        for ent in alert.entities:
            by_route[ent.route].append(ent)
        if alert.closes_track:
            ends = ends_named(alert.header)
            for route, ents in by_route.items():
                # One direction only when every entry says so: an end station is often listed
                # for one direction while the stretch itself is closed both ways.
                given = {e.direction for e in ents}
                directions: frozenset[Direction] = frozenset(BOTH if None in given else (d for d in given if d))
                stops = frozenset(e.stop_id for e in ents if e.stop_id)
                if stops:
                    turning = frozenset(s for s in stops if names_station(ends, name(s)))
                    closed.append((route, directions, stops, turning))
                else:
                    whole.update((route, d) for d in directions)
        elif alert.skips_stops:
            text = skips_named(alert.header)
            for ent in alert.entities:
                if ent.stop_id and names_station(text, name(ent.stop_id)):
                    skipped.update((ent.route, d, ent.stop_id) for d in ((ent.direction,) if ent.direction else BOTH))
        elif alert.severity == Severity.DELAYS:
            for ent in alert.entities:
                slow.update((ent.route, d) for d in ((ent.direction,) if ent.direction else BOTH))

    def blocked(route: str, direction: Direction, a: str, b: str) -> bool:
        if (route, direction) in whole:
            return True
        for r, directions, stops, turning in closed:
            if r != route or direction not in directions:
                continue
            if a in stops and b in stops:
                return True
            inside = a if a in stops else b if b in stops else None
            if inside is not None and inside not in turning:
                return True
        return False

    return Constraints(blocked, frozenset(slow), frozenset(skipped))

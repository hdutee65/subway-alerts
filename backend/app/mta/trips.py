"""Parse GTFS-Realtime trip-update feeds into upcoming arrivals per station.

NYC subway feeds are protobuf. Each trip_update lists the stops a train still has ahead
of it with predicted arrival times. Stop ids carry the direction as a suffix
("A27N" = 42 St-Port Authority, northbound), which is more reliable than the trip's
`direction_id` field, so we read the direction from the stop id.
"""

from __future__ import annotations

from collections import defaultdict
from dataclasses import dataclass, field

from google.transit import gtfs_realtime_pb2

from app.mta.static import Direction, normalize_route


@dataclass(frozen=True)
class Arrival:
    route: str
    station: str  # parent station id, e.g. "A27"
    direction: Direction
    time: int  # predicted arrival, unix seconds
    trip_id: str
    delay: int | None = None  # seconds late, only some feeds (e.g. the L) fill this in


@dataclass
class TripFeed:
    timestamp: int
    arrivals: list[Arrival]
    # Routes whose feed could not be downloaded or parsed this time. Callers must not read
    # "no arrivals" for these routes as "no trains".
    unavailable: set[str] = field(default_factory=set)

    def by_stop(self) -> dict[tuple[str, str, Direction], list[Arrival]]:
        """Index arrivals by (route, station, direction), each list sorted soonest first."""
        index: dict[tuple[str, str, Direction], list[Arrival]] = defaultdict(list)
        for a in self.arrivals:
            index[(a.route, a.station, a.direction)].append(a)
        for items in index.values():
            items.sort(key=lambda a: a.time)
        return index

    def active_trains(self) -> dict[str, int]:
        """How many distinct trips each route currently has in the feed."""
        trips: dict[str, set[str]] = defaultdict(set)
        for a in self.arrivals:
            trips[a.route].add(a.trip_id)
        return {route: len(ids) for route, ids in trips.items()}


def parse_trip_feed(payload: bytes) -> TripFeed:
    """Parse one protobuf feed. Raises google.protobuf.message.DecodeError if it is not protobuf."""
    feed = gtfs_realtime_pb2.FeedMessage()
    feed.ParseFromString(payload)
    arrivals: list[Arrival] = []
    for entity in feed.entity:
        if not entity.HasField("trip_update"):
            continue
        tu = entity.trip_update
        route = normalize_route(tu.trip.route_id)
        for stu in tu.stop_time_update:
            stop_id = stu.stop_id
            if not stop_id or stop_id[-1] not in ("N", "S"):
                continue
            event = stu.arrival if stu.HasField("arrival") else stu.departure
            if not event.time:
                continue
            arrivals.append(
                Arrival(
                    route=route,
                    station=stop_id[:-1],
                    direction="N" if stop_id[-1] == "N" else "S",
                    time=int(event.time),
                    trip_id=tu.trip.trip_id,
                    delay=int(event.delay) if event.HasField("delay") else None,
                )
            )
    return TripFeed(timestamp=int(feed.header.timestamp), arrivals=arrivals)


LIRR_PREFIX = "LI"  # the LIRR's ids are namespaced in our network (see scripts/build_lirr.py)


def parse_lirr_feed(payload: bytes) -> TripFeed:
    """The LIRR's GTFS-RT feed. Unlike the subway's, its stop ids have no N/S suffix: the
    direction is the trip's direction_id (0 is "N" in our data, as in build_lirr.py), and
    stop and route ids get the "LI" prefix. Departure times are used where given, since
    that's when you can board."""
    feed = gtfs_realtime_pb2.FeedMessage()
    feed.ParseFromString(payload)
    arrivals: list[Arrival] = []
    for entity in feed.entity:
        if not entity.HasField("trip_update"):
            continue
        tu = entity.trip_update
        if not tu.trip.route_id or not tu.trip.HasField("direction_id"):
            continue
        direction: Direction = "N" if tu.trip.direction_id == 0 else "S"
        for stu in tu.stop_time_update:
            event = stu.departure if stu.HasField("departure") and stu.departure.time else stu.arrival
            if not stu.stop_id or not event.time:
                continue
            arrivals.append(
                Arrival(
                    route=LIRR_PREFIX + tu.trip.route_id,
                    station=LIRR_PREFIX + stu.stop_id,
                    direction=direction,
                    time=int(event.time),
                    trip_id=tu.trip.trip_id,
                    delay=int(event.delay) if event.HasField("delay") else None,
                )
            )
    return TripFeed(timestamp=int(feed.header.timestamp), arrivals=arrivals)


def merge(feeds: list[TripFeed], unavailable: set[str] | None = None) -> TripFeed:
    return TripFeed(
        timestamp=max((f.timestamp for f in feeds), default=0),
        arrivals=[a for f in feeds for a in f.arrivals],
        unavailable=set(unavailable or ()).union(*(f.unavailable for f in feeds)),
    )

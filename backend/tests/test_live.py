from pathlib import Path

import pytest

from app.live import next_trains, prev_index, train_positions
from app.mta.static import load_static
from app.mta.trips import TripFeed, parse_trip_feed
from app.planner import Planner

FIXTURES = Path(__file__).parent / "fixtures"


@pytest.fixture(scope="module")
def feed() -> TripFeed:
    return parse_trip_feed((FIXTURES / "gtfs-l.pb").read_bytes())


@pytest.fixture(scope="module")
def planner() -> Planner:
    return Planner(load_static())


def test_every_l_train_gets_a_position_on_the_line(feed: TripFeed, planner: Planner) -> None:
    static = planner.static
    coords = {sid: (float(s["lat"]), float(s["lon"])) for sid, s in static.stations.items()}
    trains = train_positions(feed.arrivals, feed.timestamp, prev_index(planner.edges), coords, {"L"})
    assert len(trains) == len({a.trip_id for a in feed.arrivals if a.route == "L" and a.time >= feed.timestamp - 30})
    lats = [s["lat"] for sid, s in static.stations.items() if sid.startswith("L")]
    lons = [s["lon"] for sid, s in static.stations.items() if sid.startswith("L")]
    for t in trains:
        assert t.route == "L" and t.next_stop.startswith("L")
        # Between two L stations: inside the line's bounding box.
        assert min(lats) - 1e-6 <= t.lat <= max(lats) + 1e-6
        assert min(lons) - 1e-6 <= t.lon <= max(lons) + 1e-6


def test_a_train_is_placed_part_way_along_the_hop_to_its_next_stop() -> None:
    from app.mta.trips import Arrival

    prev = {("L", "S", "B"): [("A", 100)]}
    coords = {"A": (40.0, -74.0), "B": (40.1, -74.0)}
    [t] = train_positions([Arrival("L", "B", "S", 1_025, "t1")], 1_000, prev, coords)
    assert t.lat == pytest.approx(40.075)  # 25 s left of a 100 s hop: three quarters there
    assert not t.at_station
    [stopped] = train_positions([Arrival("L", "B", "S", 1_010, "t1")], 1_000, prev, coords)
    assert stopped.at_station


def test_departure_board_lists_minutes_per_direction(feed: TripFeed) -> None:
    board = next_trains(feed.by_stop(), "L08", ["L"], feed.timestamp)
    assert set(board) <= {("L", "N"), ("L", "S")} and board
    for minutes in board.values():
        assert minutes == sorted(minutes) and len(minutes) <= 3

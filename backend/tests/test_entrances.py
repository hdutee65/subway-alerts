from app.entrances import Entrances, load_entrances, side_of


def test_side_of_a_station_by_compass_point() -> None:
    assert side_of(40.7, -74.0, 40.701, -74.0) == "north"
    assert side_of(40.7, -74.0, 40.6995, -73.9993) == "southeast"
    assert side_of(40.7, -74.0, 40.70001, -74.0) is None  # basically at the center


def test_nearest_entrance_respects_entry_and_exit_only() -> None:
    e = Entrances(
        {
            "X1": [
                [40.70, -74.00, "stairs", 1, 1],
                [40.71, -74.00, "stairs", 0, 1],  # exit only
            ]
        }
    )
    near_north = (40.711, -74.0)
    assert e.nearest("X1", *near_north) == e.by_station["X1"][0]  # can't enter by the exit-only one
    assert e.nearest("X1", *near_north, leaving=True) == e.by_station["X1"][1]
    assert e.nearest("NOPE", 40.7, -74.0) is None


def test_real_data_covers_most_stations() -> None:
    data = load_entrances()
    assert len(data.by_station) > 450
    assert any(x.kind == "elevator" for x in data.by_station["A24"])


def test_a_complex_offers_all_its_entrances() -> None:
    e = Entrances({"A1": [[40.70, -74.00, "stairs", 1, 1]], "B1": [[40.72, -74.00, "elevator", 1, 1]]})
    assert e.nearest(["A1", "B1"], 40.721, -74.0) == e.by_station["B1"][0]

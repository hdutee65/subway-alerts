"""Place search helpers: cleaning up geocoder names and merging the two sources."""

from __future__ import annotations

import pytest

from app.places import Place, home, merge, tidy


@pytest.mark.parametrize(
    ("raw", "clean"),
    [
        ("350 5 AVENUE", "350 5th Avenue"),
        ("120 B'WAY", "120 Broadway"),
        ("1 WEST 72 STREET", "1 West 72nd Street"),
        ("11 WEST 111 STREET", "11 West 111th Street"),
        ("BARCLAYS CENTER", "Barclays Center"),
    ],
)
def test_tidy_writes_names_like_a_person(raw: str, clean: str) -> None:
    assert tidy(raw) == clean


def test_merge_drops_duplicates() -> None:
    a = Place("Central Park West", "Manhattan", 40.770, -73.979)
    same_street = Place("Central Park West", "Manhattan", 40.790, -73.966)
    same_spot = Place("CPW", "", 40.7701, -73.9791)
    other = Place("Elmont", "Nassau", 40.7076, -73.7093)
    assert merge([a, same_street], [same_spot, other]) == [a, other]


@pytest.mark.parametrize(
    ("lat", "lon", "ours"),
    [
        (40.7527, -73.9772, True),  # Grand Central
        (40.5795, -74.1502, True),  # Staten Island
        (40.9059, -73.8557, True),  # Wakefield, the Bronx
        (41.0359, -71.9545, True),  # Montauk
        (40.7347, -74.1642, False),  # Newark
        (41.0330, -73.7750, False),  # White Plains
        (41.0534, -73.5387, False),  # Stamford
        (51.5, -0.1, False),
    ],
)
def test_home_is_the_city_and_long_island(lat: float, lon: float, ours: bool) -> None:
    assert home(lat, lon) is ours

"""Place search helpers: cleaning up geocoder names and merging the two sources."""

from __future__ import annotations

import pytest

from app.places import Place, merge, tidy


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


def test_merge_drops_duplicates_and_places_outside_the_city() -> None:
    a = Place("Central Park West", "Manhattan", 40.770, -73.979)
    same_street = Place("Central Park West", "Manhattan", 40.790, -73.966)
    same_spot = Place("CPW", "", 40.7701, -73.9791)
    london = Place("Barclays", "London", 51.5, -0.1)
    other = Place("Elmont", "Nassau", 40.7076, -73.7093)
    assert merge([a, same_street], [same_spot, london, other]) == [a, other]

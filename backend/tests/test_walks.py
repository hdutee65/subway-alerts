"""Decoding the router's walking paths."""

from __future__ import annotations

from app.walks import decode_polyline


def test_decode_polyline_matches_googles_example() -> None:
    # The worked example from Google's polyline documentation (5 decimal places).
    assert decode_polyline("_p~iF~ps|U_ulLnnqC_mqNvxq`@", precision=5) == [
        (-120.2, 38.5),
        (-120.95, 40.7),
        (-126.453, 43.252),
    ]


def test_decode_empty() -> None:
    assert decode_polyline("") == []

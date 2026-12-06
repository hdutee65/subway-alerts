"""Bus routes near a spot, for drawing them on the map around you.

Uses the same bus schedule data as the trip planner (MTA buses and NICE on Long Island; see
scripts/build_buses.py). A route counts as near if one of its stops is within walking
distance. Each route is drawn through its stops in order, longest pattern per direction,
which follows the streets closely because bus stops are only a block or two apart.
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from functools import cache
from pathlib import Path

from app.mta.static import StaticData
from app.planner import distance_m

NEAR_M = 500  # about a six-minute walk
MAX_ROUTES = 16


@dataclass
class NearbyBus:
    route: str
    name: str
    color: str
    text_color: str
    agency: str
    distance_m: int  # to its nearest stop
    lines: list[list[tuple[float, float]]]  # (lon, lat) runs, GeoJSON order
    label: str = field(default="")  # what's printed on the bullet; the route id if empty


SUFFOLK_FILE = Path(__file__).resolve().parent / "data" / "suffolk_map.json"


@cache
def suffolk() -> dict:  # type: ignore[type-arg]
    """Suffolk County Transit's routes, map only (see scripts/build_suffolk_map.py)."""
    return json.loads(SUFFOLK_FILE.read_text()) if SUFFOLK_FILE.exists() else {"routes": {}, "lines": {}, "stops": []}


def nearby_suffolk(lat: float, lon: float, near_m: float = NEAR_M) -> list[NearbyBus]:
    data = suffolk()
    closest: dict[str, float] = {}
    dlat = near_m / 111_000
    for s_lat, s_lon, routes in data["stops"]:
        if abs(s_lat - lat) > dlat or abs(s_lon - lon) > dlat * 1.4:
            continue
        d = distance_m(lat, lon, s_lat, s_lon)
        if d <= near_m:
            for r in routes:
                closest[r] = min(d, closest.get(r, d))
    return [
        NearbyBus(
            route=f"SCT-{r}",  # Suffolk's "1" isn't the 1 train
            label=data["routes"][r]["short"],
            name=data["routes"][r]["name"],
            color=data["routes"][r]["color"],
            text_color=data["routes"][r]["text_color"],
            agency="Suffolk",
            distance_m=round(d),
            lines=[[(p[0], p[1]) for p in run] for run in data["lines"].get(r, [])],
        )
        for r, d in closest.items()
        if r in data["routes"]
    ]


def nearby_bus_routes(net: StaticData, lat: float, lon: float, near_m: float = NEAR_M) -> list[NearbyBus]:
    closest: dict[str, float] = {}
    # A cheap box test first, then the real distance: 16,000 stops, one pass.
    dlat = near_m / 111_000
    for stop in net.stations.values():
        if abs(stop["lat"] - lat) > dlat or abs(stop["lon"] - lon) > dlat * 1.4:
            continue
        d = distance_m(lat, lon, stop["lat"], stop["lon"])
        if d > near_m:
            continue
        for route in stop.get("routes", []):
            if net.routes.get(route, {}).get("mode") == "bus" and d < closest.get(route, near_m + 1):
                closest[route] = d
    out = []
    for route, d in sorted(closest.items(), key=lambda kv: kv[1]):
        info = net.routes[route]
        # The longest pattern stands for each direction; the two directions mostly overlap.
        patterns = sorted(net.patterns.get(route, []), key=len, reverse=True)[:2]
        lines = [[(net.stations[s]["lon"], net.stations[s]["lat"]) for s in p if s in net.stations] for p in patterns]
        out.append(
            NearbyBus(
                route=route,
                name=info.get("name", ""),
                color=info.get("color", "#0039A6"),
                text_color=info.get("text_color", "#FFFFFF"),
                agency=info.get("agency", "MTA"),
                distance_m=round(d),
                lines=[run for run in lines if len(run) > 1],
            )
        )
    out += nearby_suffolk(lat, lon, near_m)
    return sorted(out, key=lambda b: b.distance_m)[:MAX_ROUTES]

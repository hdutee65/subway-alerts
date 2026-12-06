"""Build `app/data/suffolk_map.json`: Suffolk County Transit's routes, for the map only.

Suffolk's buses aren't in the trip planner: the latest public schedule file (GTFS, mirrored
by the Mobility Database as mdb-548) covers 2025 only, so its times are out of date. Its route
shapes still trace the real roads, so they're good for showing which buses run near you.

Keeps, per route, the longest shape for each direction (thinned to a point every ~25 m) and
the stops it serves, so the API can tell which routes stop within walking distance.

Usage:
    curl -L -o suffolk.zip https://files.mobilitydatabase.org/mdb-548/latest.zip
    python scripts/build_suffolk_map.py suffolk.zip
"""

from __future__ import annotations

import csv
import io
import json
import math
import sys
import zipfile
from collections import defaultdict
from pathlib import Path

OUT = Path(__file__).resolve().parent.parent / "app" / "data" / "suffolk_map.json"
MIN_STEP_M = 25


def rows(z: zipfile.ZipFile, name: str) -> list[dict[str, str]]:
    with z.open(name) as f:
        return list(csv.DictReader(io.TextIOWrapper(f, encoding="utf-8-sig")))


def meters(a: tuple[float, float], b: tuple[float, float]) -> float:
    dx = (a[0] - b[0]) * 111_320 * math.cos(math.radians(a[1]))
    return math.hypot(dx, (a[1] - b[1]) * 111_320)


def main(path: str) -> None:
    z = zipfile.ZipFile(path)
    routes = {
        r["route_id"]: {
            "name": r["route_long_name"] or r["route_short_name"],
            "short": r["route_short_name"] or r["route_id"],
            "color": f"#{r.get('route_color') or '0454A2'}",
            "text_color": f"#{r.get('route_text_color') or 'FFFFFF'}",
        }
        for r in rows(z, "routes.txt")
    }
    trips = rows(z, "trips.txt")
    trip_route = {t["trip_id"]: t["route_id"] for t in trips}

    points: dict[str, list[tuple[int, float, float]]] = defaultdict(list)
    for p in rows(z, "shapes.txt"):
        points[p["shape_id"]].append((int(p["shape_pt_sequence"]), float(p["shape_pt_lon"]), float(p["shape_pt_lat"])))
    shape_line = {sid: [(lon, lat) for _, lon, lat in sorted(pts)] for sid, pts in points.items()}

    # Longest shape per route and direction.
    best: dict[tuple[str, str], str] = {}
    for t in trips:
        key = (t["route_id"], t["direction_id"])
        sid = t["shape_id"]
        if sid in shape_line and (key not in best or len(shape_line[sid]) > len(shape_line[best[key]])):
            best[key] = sid

    def thin(line: list[tuple[float, float]]) -> list[list[float]]:
        out = [line[0]]
        for p in line[1:-1]:
            if meters(p, out[-1]) >= MIN_STEP_M:
                out.append(p)
        out.append(line[-1])
        return [[round(lon, 5), round(lat, 5)] for lon, lat in out]

    lines: dict[str, list[list[list[float]]]] = defaultdict(list)
    for (route, _), sid in sorted(best.items()):
        lines[route].append(thin(shape_line[sid]))

    serves: dict[str, set[str]] = defaultdict(set)
    for st in rows(z, "stop_times.txt"):
        route = trip_route.get(st["trip_id"])
        if route:
            serves[st["stop_id"]].add(route)
    stops = [
        [round(float(s["stop_lat"]), 5), round(float(s["stop_lon"]), 5), sorted(serves[s["stop_id"]])]
        for s in rows(z, "stops.txt")
        if serves.get(s["stop_id"])
    ]

    OUT.write_text(json.dumps({"routes": routes, "lines": lines, "stops": stops}, separators=(",", ":")))
    print(f"{len(routes)} routes, {len(stops)} stops -> {OUT} ({OUT.stat().st_size // 1024} KB)")


if __name__ == "__main__":
    main(sys.argv[1])

"""Build the compact static subway dataset the app ships with.

The MTA publishes its schedule as a ~5 MB static GTFS zip (stop_times.txt alone is
~37 MB unzipped). The app only needs three small things from it, so this script
pre-computes them once and writes `app/data/subway.json` (a few hundred KB):

1. stations   - parent station id -> name, borough, lat/lon, routes that stop there
2. patterns   - for each route, the distinct northbound stop orders it runs
                (used to find every station *between* a rider's origin and destination)
3. headways   - for each route + direction + day type, the median scheduled gap
                between trains for each hour of the day (used to spot unusually long waits)
4. run_times  - for each route, the median daytime seconds between each pair of
                consecutive stops it serves (the edges the trip planner searches)
5. transfers  - walking transfers between different stations in one complex
                (e.g. Times Sq to 42 St-Port Authority), with the MTA's minimum time

Usage:
    python scripts/build_static.py path/to/gtfs_subway.zip
    # zip source: https://rrgtfsfeeds.s3.amazonaws.com/gtfs_subway.zip
"""

from __future__ import annotations

import csv
import io
import itertools
import json
import statistics
import sys
import zipfile
from collections import Counter, defaultdict
from pathlib import Path

OUT = Path(__file__).resolve().parent.parent / "app" / "data" / "subway.json"

# Express variants are folded into the route riders know ("6X" diamond trains are 6 trains).
ROUTE_ALIASES = {"6X": "6", "7X": "7", "FX": "F"}
DAY_START, DAY_END = 6 * 3600, 21 * 3600


def read_csv(zf: zipfile.ZipFile, name: str) -> list[dict[str, str]]:
    with zf.open(name) as fh:
        return list(csv.DictReader(io.TextIOWrapper(fh, encoding="utf-8-sig")))


def hms_to_seconds(value: str) -> int:
    # GTFS times can exceed 24:00:00 for trips that run past midnight.
    h, m, s = (int(part) for part in value.split(":"))
    return h * 3600 + m * 60 + s


def is_contiguous_sublist(small: list[str], big: list[str]) -> bool:
    n = len(small)
    return any(big[i : i + n] == small for i in range(len(big) - n + 1))


def main(zip_path: str) -> None:
    zf = zipfile.ZipFile(zip_path)

    routes = {
        r["route_id"]: {
            "name": r["route_long_name"],
            "color": "#" + (r["route_color"] or "808183"),
            "text_color": "#" + (r["route_text_color"] or "FFFFFF"),
            "sort": int(r["route_sort_order"] or 99),
        }
        for r in read_csv(zf, "routes.txt")
        if r["route_id"] not in ROUTE_ALIASES
    }

    stops = read_csv(zf, "stops.txt")
    parent_of = {s["stop_id"]: (s["parent_station"] or s["stop_id"]) for s in stops}
    stations: dict[str, dict[str, object]] = {
        s["stop_id"]: {
            "name": s["stop_name"],
            "lat": round(float(s["stop_lat"]), 6),
            "lon": round(float(s["stop_lon"]), 6),
        }
        for s in stops
        if s["location_type"] == "1"
    }

    trips = {
        t["trip_id"]: (
            ROUTE_ALIASES.get(t["route_id"], t["route_id"]),
            t["direction_id"],
            t["service_id"],
        )
        for t in read_csv(zf, "trips.txt")
    }

    # trip_id -> ordered list of (stop_sequence, parent stop id, departure seconds)
    trip_stops: dict[str, list[tuple[int, str, int]]] = defaultdict(list)
    with zf.open("stop_times.txt") as fh:
        for row in csv.DictReader(io.TextIOWrapper(fh, encoding="utf-8-sig")):
            trip_stops[row["trip_id"]].append(
                (
                    int(row["stop_sequence"]),
                    parent_of.get(row["stop_id"], row["stop_id"]),
                    hms_to_seconds(row["departure_time"] or row["arrival_time"]),
                )
            )

    # --- 1. which routes serve each station --------------------------------------------
    station_routes: dict[str, set[str]] = defaultdict(set)
    # --- 2. distinct stop orders per route (normalised to northbound) ----------------------
    pattern_counts: dict[str, Counter[tuple[str, ...]]] = defaultdict(Counter)
    # --- 3. departures per (route, direction, day type, stop) for headways -----------------
    departures: dict[tuple[str, str, str, str], list[int]] = defaultdict(list)
    # --- 4. daytime seconds between consecutive stops, per route ------------------------------
    hops: dict[str, dict[tuple[str, str], list[int]]] = defaultdict(lambda: defaultdict(list))

    for trip_id, rows in trip_stops.items():
        if trip_id not in trips:
            continue
        route, direction, service = trips[trip_id]
        rows.sort()
        order = [stop for _, stop, _ in rows]
        for _, stop, dep in rows:
            station_routes[stop].add(route)
            departures[(route, direction, service, stop)].append(dep)
        for (_, a, dep_a), (_, b, dep_b) in itertools.pairwise(rows):
            # Daytime only, so late-night local stops of express lines don't become edges.
            if a != b and DAY_START <= dep_a % 86400 < DAY_END:
                hops[route][(a, b)].append(dep_b - dep_a)
        northbound = order if direction == "0" else list(reversed(order))
        pattern_counts[route][tuple(northbound)] += 1

    patterns: dict[str, list[list[str]]] = {}
    for route, counter in pattern_counts.items():
        total = sum(counter.values())
        # Ignore rare one-off patterns (e.g. a single put-in trip) and drop any pattern
        # that is just a piece of a longer one.
        common = [list(p) for p, c in counter.most_common() if c / total >= 0.03]
        kept = [
            p for p in common if not any(p is not q and len(q) > len(p) and is_contiguous_sublist(p, q) for q in common)
        ]
        patterns[route] = kept

    # Median scheduled headway per hour at each route's busiest stop (most departures).
    headways: dict[str, dict[str, dict[str, list[int | None]]]] = defaultdict(lambda: defaultdict(dict))
    busiest: dict[tuple[str, str, str], tuple[str, int]] = {}
    for (route, direction, service, stop), deps in departures.items():
        key = (route, direction, service)
        if key not in busiest or len(deps) > busiest[key][1]:
            busiest[key] = (stop, len(deps))
    for (route, direction, service), (stop, _) in busiest.items():
        deps = sorted(d % 86400 for d in departures[(route, direction, service, stop)])
        by_hour: dict[int, list[int]] = defaultdict(list)
        for prev, nxt in itertools.pairwise(deps):
            by_hour[prev // 3600].append(nxt - prev)
        dir_label = "N" if direction == "0" else "S"
        headways[route][dir_label][service] = [
            int(statistics.median(by_hour[h])) if by_hour.get(h) else None for h in range(24)
        ]

    run_times: dict[str, dict[str, int]] = {}
    for route, pairs in hops.items():
        busiest_pair = max(len(v) for v in pairs.values())
        run_times[route] = {
            f"{a}>{b}": int(statistics.median(v))
            for (a, b), v in sorted(pairs.items())
            if len(v) >= max(5, 0.15 * busiest_pair)  # skip rare reroutes and put-ins
        }

    transfers = sorted(
        [t["from_stop_id"], t["to_stop_id"], int(t["min_transfer_time"] or 180)]
        for t in read_csv(zf, "transfers.txt")
        if t["from_stop_id"] != t["to_stop_id"] and t["from_stop_id"] in stations and t["to_stop_id"] in stations
    )

    # Daytime routes per station from the schedule itself.
    for sid, info in stations.items():
        info["routes"] = sorted(station_routes.get(sid, set()), key=lambda r: routes.get(r, {}).get("sort", 99))
    stations = {sid: info for sid, info in stations.items() if info["routes"]}

    OUT.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "source": "MTA static GTFS (rrgtfsfeeds.s3.amazonaws.com/gtfs_subway.zip)",
        "feed_info": read_csv(zf, "feed_info.txt")[0],
        "routes": dict(sorted(routes.items(), key=lambda kv: kv[1]["sort"])),
        "stations": stations,
        "patterns": patterns,
        "headways": headways,
        "run_times": run_times,
        "transfers": transfers,
    }
    OUT.write_text(json.dumps(payload, separators=(",", ":"), sort_keys=False))
    print(f"wrote {OUT} ({OUT.stat().st_size // 1024} KB): {len(stations)} stations, {len(patterns)} routes")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    main(sys.argv[1])

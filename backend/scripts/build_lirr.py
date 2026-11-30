"""Build the LIRR part of the trip planner's network: `app/data/lirr.json`.

Same shape as `subway.json` (see build_static.py), so the planner treats a LIRR branch
like one more line. Differences from the subway feed:

* Ids are namespaced ("LI102" is Jamaica, route "LI2" the Hempstead Branch) because the
  LIRR's numeric ids would clash with subway ids like "1" and "101".
* The LIRR has no "Weekday"/"Saturday"/"Sunday" services, only dated ones
  (calendar_dates.txt). For each day type we take the date in the feed with the most
  trips, a normal day rather than a holiday, and measure headways on that date.
* Trains are much less frequent, so an hour with no departure inherits the gap that
  spans it (otherwise a train every 70 minutes would look "not running" some hours).
* The timetable ships too (minutes after midnight per station, branch, direction and
  day type), so the planner waits for the next real train instead of half the headway.
* Walking transfers to the subway are generated: any subway station within 400 m of a
  LIRR station (Jamaica to Sutphin Blvd, Penn Station, Atlantic Terminal, Woodside...).

Usage:
    python scripts/build_lirr.py path/to/gtfslirr.zip
    # zip source: https://rrgtfsfeeds.s3.amazonaws.com/gtfslirr.zip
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
from datetime import date
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from app.planner import distance_m, walk_seconds
from scripts.build_static import DAY_END, DAY_START, hms_to_seconds, is_contiguous_sublist, read_csv

DATA = Path(__file__).resolve().parent.parent / "app" / "data"
OUT = DATA / "lirr.json"
PREFIX = "LI"
TRANSFER_M = 400  # subway stations this close to a LIRR station count as a transfer
FIND_PLATFORM_S = 180  # on top of the walk: stairs, fare control, finding the platform
MAX_GAP_S = 3 * 3600  # a longer gap means the line isn't running (overnight)


def day_type(d: date) -> str:
    return "Weekday" if d.weekday() < 5 else ("Saturday" if d.weekday() == 5 else "Sunday")


def main(zip_path: str) -> None:
    zf = zipfile.ZipFile(zip_path)
    routes = {
        PREFIX + r["route_id"]: {
            "name": r["route_long_name"],
            "color": "#" + (r["route_color"] or "4D5357"),
            "text_color": "#" + (r["route_text_color"] or "FFFFFF"),
            "sort": 100 + int(r["route_id"]),
            "mode": "lirr",
        }
        for r in read_csv(zf, "routes.txt")
    }
    stations: dict[str, dict[str, object]] = {
        PREFIX + s["stop_id"]: {
            "name": s["stop_name"],
            "lat": round(float(s["stop_lat"]), 6),
            "lon": round(float(s["stop_lon"]), 6),
        }
        for s in read_csv(zf, "stops.txt")
    }
    trips = {
        t["trip_id"]: (PREFIX + t["route_id"], t["direction_id"], t["service_id"]) for t in read_csv(zf, "trips.txt")
    }

    # The busiest date of each day type stands for that day type.
    services_on: dict[date, set[str]] = defaultdict(set)
    for row in read_csv(zf, "calendar_dates.txt"):
        if row["exception_type"] == "1":
            d = row["date"]
            services_on[date(int(d[:4]), int(d[4:6]), int(d[6:]))].add(row["service_id"])
    trips_per_service = Counter(service for _, _, service in trips.values())
    typical: dict[str, set[str]] = {}
    for d, services in sorted(services_on.items()):
        count = sum(trips_per_service[s] for s in services)
        kind = day_type(d)
        if kind not in typical or count > sum(trips_per_service[s] for s in typical[kind]):
            typical[kind] = services

    trip_stops: dict[str, list[tuple[int, str, int]]] = defaultdict(list)
    with zf.open("stop_times.txt") as fh:
        for row in csv.DictReader(io.TextIOWrapper(fh, encoding="utf-8-sig")):
            trip_stops[row["trip_id"]].append(
                (
                    int(row["stop_sequence"]),
                    PREFIX + row["stop_id"],
                    hms_to_seconds(row["departure_time"] or row["arrival_time"]),
                )
            )

    station_routes: dict[str, set[str]] = defaultdict(set)
    pattern_counts: dict[str, Counter[tuple[str, ...]]] = defaultdict(Counter)
    departures: dict[tuple[str, str, str, str], list[int]] = defaultdict(list)
    hops: dict[str, dict[tuple[str, str], list[int]]] = defaultdict(lambda: defaultdict(list))
    for trip_id, rows in trip_stops.items():
        if trip_id not in trips:
            continue
        route, direction, service = trips[trip_id]
        rows.sort()
        for _, stop, _ in rows:
            station_routes[stop].add(route)
        for kind, services in typical.items():
            if service in services:
                for _, stop, dep in rows[:-1]:  # nobody boards at the last stop
                    departures[(route, direction, kind, stop)].append(dep)
        for (_, a, dep_a), (_, b, dep_b) in itertools.pairwise(rows):
            if a != b and DAY_START <= dep_a % 86400 < DAY_END:
                hops[route][(a, b)].append(dep_b - dep_a)
        order = [stop for _, stop, _ in rows]
        pattern_counts[route][tuple(order if direction == "0" else reversed(order))] += 1

    patterns: dict[str, list[list[str]]] = {}
    for route, counter in pattern_counts.items():
        total = sum(counter.values())
        common = [list(p) for p, c in counter.most_common() if c / total >= 0.02]
        patterns[route] = [
            p for p in common if not any(p is not q and len(q) > len(p) and is_contiguous_sublist(p, q) for q in common)
        ]

    headways: dict[str, dict[str, dict[str, list[int | None]]]] = defaultdict(lambda: defaultdict(dict))
    busiest: dict[tuple[str, str, str], tuple[str, int]] = {}
    for (route, direction, kind, stop), deps in departures.items():
        key = (route, direction, kind)
        if key not in busiest or len(deps) > busiest[key][1]:
            busiest[key] = (stop, len(deps))
    for (route, direction, kind), (stop, _) in busiest.items():
        deps = sorted(d % 86400 for d in departures[(route, direction, kind, stop)])
        by_hour: dict[int, list[int]] = defaultdict(list)
        for prev, nxt in itertools.pairwise(deps):
            gap = nxt - prev
            if gap <= MAX_GAP_S:
                for hour in range(prev // 3600, (nxt - 1) // 3600 + 1):
                    by_hour[hour].append(gap)
        headways[route]["N" if direction == "0" else "S"][kind] = [
            int(statistics.median(by_hour[h])) if by_hour.get(h) else None for h in range(24)
        ]

    # The timetable itself: minutes after midnight that each branch leaves each station,
    # per direction and day type. The planner uses the next real departure for the LIRR
    # (a train an hour apart can't be averaged into "about 30 minutes").
    timetable: dict[str, dict[str, list[int]]] = defaultdict(dict)
    for (route, direction, kind, stop), deps in departures.items():
        label = "N" if direction == "0" else "S"
        timetable[kind][f"{stop}|{route}|{label}"] = sorted({(d // 60) % 1440 for d in deps})

    run_times: dict[str, dict[str, int]] = {}
    for route, pairs in hops.items():
        # Branch trains are few, so keep any hop seen at least 3 times in the daytime.
        run_times[route] = {f"{a}>{b}": int(statistics.median(v)) for (a, b), v in sorted(pairs.items()) if len(v) >= 3}

    for sid, info in stations.items():
        info["routes"] = sorted(station_routes.get(sid, set()), key=lambda r: routes.get(r, {}).get("sort", 199))
    stations = {sid: info for sid, info in stations.items() if info["routes"]}

    subway = json.loads((DATA / "subway.json").read_text())["stations"]
    transfers = []
    for lid, li in stations.items():
        for sid, s in subway.items():
            d = distance_m(float(li["lat"]), float(li["lon"]), s["lat"], s["lon"])  # type: ignore[arg-type]
            if d <= TRANSFER_M:
                secs = walk_seconds(d) + FIND_PLATFORM_S
                transfers += [[lid, sid, secs], [sid, lid, secs]]

    payload = {
        "source": "MTA LIRR static GTFS (rrgtfsfeeds.s3.amazonaws.com/gtfslirr.zip)",
        "feed_info": read_csv(zf, "feed_info.txt")[0],
        "routes": routes,
        "stations": stations,
        "patterns": patterns,
        "headways": headways,
        "run_times": run_times,
        "transfers": sorted(transfers),
        "timetable": timetable,
    }
    OUT.write_text(json.dumps(payload, separators=(",", ":")))
    print(
        f"wrote {OUT} ({OUT.stat().st_size // 1024} KB): {len(stations)} stations, {len(routes)} branches, "
        f"{len(transfers) // 2} subway transfers, typical days {sorted(typical)}"
    )


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    main(sys.argv[1])

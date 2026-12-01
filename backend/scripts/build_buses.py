"""Build the bus part of the trip planner's network: `app/data/buses.json`.

Same shape as `subway.json` and `lirr.json`, so the planner treats a bus route like one
more line. Sources, all free with no key: the MTA's bus schedules (static GTFS), one zip per
borough plus MTA Bus Company, and NICE, Nassau County's buses:

    https://rrgtfsfeeds.s3.amazonaws.com/gtfs_{bx,b,m,q,si,busco}.zip
    https://www.nicebus.com/NICE/media/nicebus-gtfs/NICE_GTFS.zip

Differences from the subway:

* Stop ids are prefixed "BS" ("BS308209"), NICE's "NI"; without the "BS" it's the
  stop code MTA Bus Time uses for live arrivals (NICE isn't in Bus Time). Route ids
  are the names riders see ("B44-SBS", "M15", "n6"), which is what Bus Time uses too.
* Bus stops on opposite corners are separate stops with no transfers listed, so walking
  between nearby stops (and to subway stations) is worked out when the planner starts,
  not stored here (it would be most of the file).
* Each feed has dated services that overlap (school days, depot changes). For each day
  type we take the date with the most trips, like the LIRR, and measure on that date.
* NICE buses come every 30-60 minutes, so like the LIRR their timetable ships too and
  the planner waits for the next real bus. MTA buses come often enough for half the
  scheduled gap.
* Each route and direction keeps its most common headsign ("toward Downtown Brooklyn").

Usage:
    python scripts/build_buses.py gtfs_bx.zip gtfs_b.zip gtfs_m.zip gtfs_q.zip gtfs_si.zip gtfs_busco.zip NICE_GTFS.zip
    # a zip whose name contains "nice" is read as NICE
"""

from __future__ import annotations

import csv
import io
import itertools
import json
import re
import statistics
import sys
import zipfile
from collections import Counter, defaultdict
from datetime import date, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from scripts.build_static import DAY_END, DAY_START, hms_to_seconds, is_contiguous_sublist, read_csv

DATA = Path(__file__).resolve().parent.parent / "app" / "data"
OUT = DATA / "buses.json"
PREFIX = "BS"
NICE_PREFIX = "NI"
MAX_GAP_S = 2 * 3600  # a longer gap means the route isn't running (overnight)
MIN_PATTERN_SHARE = 0.05  # rarer stop orders (short turns, garage trips) are left out
KINDS = ("Weekday", "Saturday", "Sunday")


def day_type(d: date) -> str:
    return KINDS[0] if d.weekday() < 5 else KINDS[1] if d.weekday() == 5 else KINDS[2]


def nice(text: str) -> str:
    """Bus Time shouts: "W 42 ST/BROADWAY" -> "W 42 St/Broadway", "1 AV" -> "1 Av"."""
    return re.sub(r"[A-Za-z]+('[A-Za-z]+)?", lambda m: m.group(0).capitalize(), text.strip())


def toward(headsign: str) -> str:
    """ "SELECT BUS SERVICE SOUTH FERRY VIA 2 AV" -> "South Ferry": riders want the end."""
    text = re.sub(r"^(SELECT BUS SERVICE|LIMITED|LTD)\s+", "", headsign.strip(), flags=re.I)
    return nice(re.split(r"\s+(VIA|VIS)\s+", text, maxsplit=1, flags=re.I)[0])


def services_by_day(zf: zipfile.ZipFile, trips_per_service: Counter[str]) -> dict[str, set[str]]:
    """The services running on the busiest date of each day type."""
    on: dict[date, set[str]] = defaultdict(set)
    for row in read_csv(zf, "calendar.txt"):
        start = date.fromisoformat(f"{row['start_date'][:4]}-{row['start_date'][4:6]}-{row['start_date'][6:]}")
        end = date.fromisoformat(f"{row['end_date'][:4]}-{row['end_date'][4:6]}-{row['end_date'][6:]}")
        days = [row[d] == "1" for d in ("monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday")]
        d = start
        while d <= end:
            if days[d.weekday()]:
                on[d].add(row["service_id"])
            d += timedelta(days=1)
    for row in read_csv(zf, "calendar_dates.txt"):
        d = date(int(row["date"][:4]), int(row["date"][4:6]), int(row["date"][6:]))
        if row["exception_type"] == "1":
            on[d].add(row["service_id"])
        else:
            on[d].discard(row["service_id"])
    best: dict[str, tuple[int, set[str]]] = {}
    for d, services in on.items():
        count = sum(trips_per_service[s] for s in services)
        kind = day_type(d)
        if kind not in best or count > best[kind][0]:
            best[kind] = (count, services)
    return {kind: services for kind, (_, services) in best.items()}


def main(paths: list[str]) -> None:
    routes: dict[str, dict[str, object]] = {}
    stations: dict[str, dict[str, object]] = {}
    station_routes: dict[str, set[str]] = defaultdict(set)
    pattern_counts: dict[str, Counter[tuple[str, ...]]] = defaultdict(Counter)
    headsigns: dict[tuple[str, str], Counter[str]] = defaultdict(Counter)
    departures: dict[tuple[str, str, str, str], list[int]] = defaultdict(list)
    hops: dict[str, dict[tuple[str, str], list[int]]] = defaultdict(lambda: defaultdict(list))

    for path in paths:
        zf = zipfile.ZipFile(path)
        nice_feed = "nice" in Path(path).name.lower()
        prefix = NICE_PREFIX if nice_feed else PREFIX
        agency = "NICE" if nice_feed else "MTA"
        names: dict[str, str] = {}
        for r in read_csv(zf, "routes.txt"):
            name = r["route_short_name"].strip() or r["route_id"]
            names[r["route_id"]] = name
            routes.setdefault(
                name,
                {
                    "name": nice(r["route_long_name"]),
                    "color": "#" + (r.get("route_color") or "0039A6"),
                    "text_color": "#" + (r.get("route_text_color") or "FFFFFF"),
                    "sort": 1000,
                    "mode": "bus",
                    "agency": agency,
                },
            )
        for s in read_csv(zf, "stops.txt"):
            stations.setdefault(
                prefix + s["stop_id"].strip(),
                {
                    "name": nice(s["stop_name"]),
                    "lat": round(float(s["stop_lat"]), 6),
                    "lon": round(float(s["stop_lon"]), 6),
                },
            )
        trips: dict[str, tuple[str, str, str, str]] = {}
        for t in read_csv(zf, "trips.txt"):
            if t["route_id"] in names:
                trips[t["trip_id"]] = (names[t["route_id"]], t["direction_id"], t["service_id"], t["trip_headsign"])
        days = services_by_day(zf, Counter(service for _, _, service, _ in trips.values()))
        wanted = set().union(*days.values())

        def finish(
            trip_id: str,
            rows: list[tuple[int, str, int]],
            trips: dict[str, tuple[str, str, str, str]] = trips,
            wanted: set[str] = wanted,
            days: dict[str, set[str]] = days,
        ) -> None:
            if trip_id not in trips:
                return
            route, direction, service, headsign = trips[trip_id]
            if service not in wanted:
                return
            rows.sort()
            label = "N" if direction == "0" else "S"
            headsigns[(route, label)][headsign] += 1
            for _, stop, _ in rows:
                station_routes[stop].add(route)
            for kind, services in days.items():
                if service in services:
                    for _, stop, dep in rows[:-1]:
                        departures[(route, label, kind, stop)].append(dep)
            for (_, a, dep_a), (_, b, dep_b) in itertools.pairwise(rows):
                if a != b and DAY_START <= dep_a % 86400 < DAY_END:
                    hops[route][(a, b)].append(dep_b - dep_a)
            order = [stop for _, stop, _ in rows]
            pattern_counts[route][tuple(order if direction == "0" else reversed(order))] += 1

        # stop_times is huge (150 MB for Brooklyn): stream it a trip at a time.
        current, rows, done = "", [], set()
        with zf.open("stop_times.txt") as fh:
            for row in csv.DictReader(io.TextIOWrapper(fh, encoding="utf-8-sig")):
                if not (row["departure_time"] or row["arrival_time"]):
                    continue  # stops between timepoints may have no time; the bus still stops there
                if row["trip_id"] != current:
                    if current:
                        finish(current, rows)
                        done.add(current)
                    current, rows = row["trip_id"], []
                    if current in done:
                        sys.exit(f"{path}: stop_times.txt isn't grouped by trip")
                rows.append(
                    (
                        int(row["stop_sequence"]),
                        prefix + row["stop_id"].strip(),
                        hms_to_seconds(row["departure_time"] or row["arrival_time"]),
                    )
                )
            if current:
                finish(current, rows)
        print(f"{path}: {len(names)} routes, days {sorted(days)}")

    patterns: dict[str, list[list[str]]] = {}
    for route, counter in pattern_counts.items():
        total = sum(counter.values())
        common = [list(p) for p, c in counter.most_common() if c / total >= MIN_PATTERN_SHARE]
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
            if 0 < gap <= MAX_GAP_S:
                for hour in range(prev // 3600, (nxt - 1) // 3600 + 1):
                    by_hour[hour % 24].append(gap)
        headways[route][direction][kind] = [
            int(statistics.median(by_hour[h])) if by_hour.get(h) else None for h in range(24)
        ]

    timetable: dict[str, dict[str, list[int]]] = defaultdict(dict)
    for (route, direction, kind, stop), deps in departures.items():
        if stop.startswith(NICE_PREFIX):
            timetable[kind][f"{stop}|{route}|{direction}"] = sorted({(d // 60) % 1440 for d in deps})

    run_times: dict[str, dict[str, int]] = {}
    for route, pairs in hops.items():
        run_times[route] = {
            f"{a}>{b}": max(1, int(statistics.median(v))) for (a, b), v in sorted(pairs.items()) if len(v) >= 3
        }

    for route, info in routes.items():
        info["toward"] = {
            d: toward(headsigns[(route, d)].most_common(1)[0][0]) for d in "NS" if headsigns.get((route, d))
        }
    for sid, info in stations.items():
        info["routes"] = sorted(station_routes.get(sid, set()))
    stations = {sid: info for sid, info in stations.items() if info["routes"]}
    routes = {r: info for r, info in routes.items() if r in patterns}

    others = {
        **json.loads((DATA / "subway.json").read_text())["routes"],
        **json.loads((DATA / "lirr.json").read_text())["routes"],
    }
    clash = set(routes) & set(others)
    if clash:
        sys.exit(f"bus route names clash with train routes: {sorted(clash)}")

    payload = {
        "source": "MTA bus static GTFS (rrgtfsfeeds.s3.amazonaws.com/gtfs_{bx,b,m,q,si,busco}.zip)",
        "routes": dict(sorted(routes.items())),
        "stations": stations,
        "patterns": patterns,
        "headways": headways,
        "run_times": run_times,
        "transfers": [],
        "timetable": timetable,
    }
    OUT.write_text(json.dumps(payload, separators=(",", ":")))
    print(f"wrote {OUT} ({OUT.stat().st_size // 1024} KB): {len(stations)} stops, {len(routes)} routes")


if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    main(sys.argv[1:])

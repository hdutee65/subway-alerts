"""Build `app/data/entrances.json`: every subway entrance, by GTFS station id.

Source: "MTA Subway Entrances and Exits" on data.ny.gov (open data, no key), one row
per entrance with its station's GTFS stop id, its type (stair, elevator, escalator...),
whether you can enter or exit there, and its coordinates.

The planner itself still measures walks to the station's center (so the offline copy in
the browser gives the same answers); entrances are used when the trip is shown: the
walk to the first station goes to the entrance nearest to you, and the last walk leaves
by the exit nearest to where you're going.

Usage:
    python scripts/build_entrances.py            # downloads the dataset
    python scripts/build_entrances.py rows.json  # or reads a saved copy
"""

from __future__ import annotations

import json
import sys
import urllib.request
from collections import defaultdict
from pathlib import Path

DATA = Path(__file__).resolve().parent.parent / "app" / "data"
OUT = DATA / "entrances.json"
SOURCE = "https://data.ny.gov/resource/i9wp-a4ja.json?$limit=10000"

# Entrance types in the dataset, shortened to what a rider is told.
KINDS = {
    "Stair": "stairs",
    "Elevator": "elevator",
    "Escalator": "escalator",
    "Ramp": "ramp",
    "Walkway": "walkway",
    "Easement - Street": "stairs",
    "Easement - Passage": "passage",
    "Door": "door",
    "Station House": "station house",
    "Stair/Escalator": "stairs",
    "Stair/Ramp": "stairs",
    "Stair/Ramp/Walkway": "stairs",
    "Overpass": "overpass",
    "Underpass": "underpass",
}


def main(path: str | None) -> None:
    if path:
        rows = json.loads(Path(path).read_text())
    else:
        with urllib.request.urlopen(SOURCE, timeout=60) as resp:
            rows = json.loads(resp.read())
    stations = set(json.loads((DATA / "subway.json").read_text())["stations"])
    out: dict[str, list[list[object]]] = defaultdict(list)
    skipped = 0
    for r in rows:
        stop = str(r.get("gtfs_stop_id") or "").strip()
        if stop not in stations:
            skipped += 1
            continue
        out[stop].append(
            [
                round(float(r["entrance_latitude"]), 6),
                round(float(r["entrance_longitude"]), 6),
                KINDS.get(str(r.get("entrance_type")), "entrance"),
                int(r.get("entry_allowed") == "YES"),
                int(r.get("exit_allowed") == "YES"),
            ]
        )
    payload = {
        "source": "MTA Subway Entrances and Exits (data.ny.gov, i9wp-a4ja)",
        "fields": ["lat", "lon", "kind", "entry", "exit"],
        "entrances": dict(sorted(out.items())),
    }
    OUT.write_text(json.dumps(payload, separators=(",", ":")))
    total = sum(len(v) for v in out.values())
    print(f"wrote {OUT} ({OUT.stat().st_size // 1024} KB): {total} entrances at {len(out)} stations, {skipped} skipped")


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else None)

"""Write the Python planner's answers for a set of trips, so the browser copy of the
planner (frontend/src/offline/planner.ts) can be tested against them.

Run from backend/:  python scripts/planner_parity.py
"""

from __future__ import annotations

import json
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

from app.mta.static import load_lirr, load_static
from app.planner import Planner

NY = ZoneInfo("America/New_York")
OUT = Path(__file__).resolve().parents[2] / "frontend/tests/unit/fixtures/planner-parity.json"

TIMES = {
    "weekday-rush": datetime(2026, 12, 1, 8, 30, tzinfo=NY),
    "saturday-noon": datetime(2026, 12, 5, 12, 0, tzinfo=NY),
    "saturday-nearly-midnight": datetime(2026, 12, 5, 23, 50, tzinfo=NY),
    "christmas": datetime(2026, 12, 25, 8, 30, tzinfo=NY),
    "weekday-2am": datetime(2026, 12, 1, 2, 0, tzinfo=NY),
}
TRIPS = [
    ("A41", "A32"),  # Jay St -> W 4 St
    ("L08", "A24"),  # Bedford Av -> Columbus Circle
    ("G22", "F11"),  # Court Sq -> Lexington Av/53
    ("101", "R36"),  # Van Cortlandt Park -> Brooklyn (long, several transfers)
    ("D43", "201"),  # Coney Island -> Wakefield
    ("723", "902"),  # Grand Central -> Times Sq shuttle
    ("H11", "J27"),  # Far Rockaway -> Broadway Junction
    ("LI359", "A24"),  # Elmont-UBS Arena (LIRR) -> Columbus Circle: LIRR, then subway
    ("LI102", "LI237"),  # Jamaica -> Penn Station on the LIRR
]
LOCATIONS = [((40.7180, -73.9580), "A24"), ((40.7527, -73.9772), "A41")]
# Typed places at both ends: Barclays Center -> Empire State Building, Elmont -> Jay St.
PLACES = [((40.6825, -73.9753), (40.7484, -73.9857)), ((40.7076, -73.7093), (40.692338, -73.987342))]


def main() -> None:
    planner = Planner(load_static().merged(load_lirr()))  # same network as the API
    cases = []
    for label, when in TIMES.items():
        for origin, dest in TRIPS:
            opts = planner.options(origin, dest, when)
            cases.append(
                {
                    "from": origin,
                    "to": dest,
                    "when": when.isoformat(),
                    "label": label,
                    "totals": [o.total_s for o in opts],
                    "best_transfers": opts[0].transfers,
                }
            )
        for (lat, lon), dest in LOCATIONS:
            opts = planner.options(planner.nearby(lat, lon), dest, when)
            cases.append(
                {
                    "lat": lat,
                    "lon": lon,
                    "to": dest,
                    "when": when.isoformat(),
                    "label": label,
                    "totals": [o.total_s for o in opts],
                    "best_transfers": opts[0].transfers,
                }
            )
        for (lat, lon), (to_lat, to_lon) in PLACES:
            start, end = planner.nearby(lat, lon), planner.nearby(to_lat, to_lon)
            opts = planner.options(start, end, when)
            cases.append(
                {
                    "lat": lat,
                    "lon": lon,
                    "to_lat": to_lat,
                    "to_lon": to_lon,
                    "when": when.isoformat(),
                    "label": label,
                    "totals": [o.total_s for o in opts],
                    "best_transfers": opts[0].transfers,
                }
            )
    OUT.write_text(json.dumps(cases, indent=1) + "\n")
    print(f"wrote {len(cases)} cases to {OUT}")


if __name__ == "__main__":
    main()

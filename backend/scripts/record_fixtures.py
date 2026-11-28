"""Record fresh MTA feeds into tests/fixtures/ (for new parsing tests).

    python scripts/record_fixtures.py

Tests pin exact values from the current recordings, so re-recording means updating those
assertions too. Keep old recordings when adding new ones.
"""

from __future__ import annotations

import sys
from pathlib import Path

import httpx

BASE = "https://api-endpoint.mta.info/Dataservice/mtagtfsfeeds/"
FEEDS = {
    "subway-alerts.json": "camsys%2Fsubway-alerts.json",
    "gtfs-ace.pb": "nyct%2Fgtfs-ace",
    "gtfs-l.pb": "nyct%2Fgtfs-l",
}


def main(out_dir: Path) -> None:
    out_dir.mkdir(parents=True, exist_ok=True)
    with httpx.Client(timeout=20, headers={"User-Agent": "subway-alerts fixture recorder"}) as client:
        for name, path in FEEDS.items():
            resp = client.get(BASE + path)
            resp.raise_for_status()
            (out_dir / name).write_bytes(resp.content)
            print(f"{name}: {len(resp.content)} bytes")


if __name__ == "__main__":
    main(Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parent.parent / "tests" / "fixtures")

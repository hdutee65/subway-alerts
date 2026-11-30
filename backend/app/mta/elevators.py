"""Subway elevators that are out of service, from the MTA's free elevator and escalator feeds.

Two JSON feeds on api-endpoint.mta.info (no key):

* `nyct_ene.json`: current and planned outages, by equipment id ("EL293").
* `nyct_ene_equipments.json`: every elevator and escalator, with the GTFS stop ids of the
  station it serves ("L06", or "L03/R20" in a complex) and the MTA's own advice on how
  to get around it.

Joining them gives, for each station id, the elevators out right now. A trip that
boards, changes or gets off at one of those stations shows it, because for someone in
a wheelchair or with a stroller an elevator outage can make a station unusable.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from datetime import datetime
from zoneinfo import ZoneInfo

NYC = ZoneInfo("America/New_York")
DATE_FORMAT = "%m/%d/%Y %I:%M:%S %p"


@dataclass(frozen=True)
class Equipment:
    stations: tuple[str, ...]  # GTFS parent stop ids it serves
    ada: bool  # part of the station's step-free route
    alternative: str  # the MTA's advice when it's out


@dataclass(frozen=True)
class ElevatorOutage:
    equipment: str
    station_name: str
    serving: str  # "Street to Brooklyn-bound platform"
    reason: str
    since: int | None  # unix seconds
    until: int | None  # estimated return to service
    alternative: str


def _when(text: str | None) -> int | None:
    try:
        return int(datetime.strptime(text or "", DATE_FORMAT).replace(tzinfo=NYC).timestamp())
    except ValueError:
        return None


def parse_equipment(raw: bytes) -> dict[str, Equipment]:
    """Elevators only (escalators have stairs next to them), by equipment id."""
    out: dict[str, Equipment] = {}
    for item in json.loads(raw):
        if item.get("equipmenttype") != "EL" or item.get("isactive", "Y") != "Y":
            continue
        ids = tuple(s.strip() for s in str(item.get("elevatorsgtfsstopid") or "").split("/") if s.strip())
        out[str(item.get("equipmentno"))] = Equipment(
            stations=ids,
            ada=item.get("ADA") == "Y",
            alternative=str(item.get("alternativeroute") or "").strip(),
        )
    return out


@dataclass(frozen=True)
class Elevators:
    """Elevator outages right now, by station id, plus which stations are step-free."""

    out_at: dict[str, tuple[ElevatorOutage, ...]]
    accessible: frozenset[str]

    def at(self, *stations: str) -> list[ElevatorOutage]:
        seen: dict[str, ElevatorOutage] = {}
        for s in stations:
            for o in self.out_at.get(s, ()):
                seen.setdefault(o.equipment, o)
        return list(seen.values())


def join(outages_raw: bytes, equipment: dict[str, Equipment]) -> Elevators:
    """Current (not planned) elevator outages, placed at every station id they serve."""
    out_at: dict[str, list[ElevatorOutage]] = {}
    for item in json.loads(outages_raw):
        if item.get("equipmenttype") != "EL" or item.get("isupcomingoutage") == "Y":
            continue
        eq = equipment.get(str(item.get("equipment")))
        if not eq:
            continue
        outage = ElevatorOutage(
            equipment=str(item["equipment"]),
            station_name=str(item.get("station") or ""),
            serving=str(item.get("serving") or "").strip(),
            reason=str(item.get("reason") or "").strip(),
            since=_when(item.get("outagedate")),
            until=_when(item.get("estimatedreturntoservice")),
            alternative=eq.alternative,
        )
        for station in eq.stations:
            out_at.setdefault(station, []).append(outage)
    accessible = frozenset(s for eq in equipment.values() if eq.ada for s in eq.stations)
    return Elevators({k: tuple(v) for k, v in out_at.items()}, accessible)

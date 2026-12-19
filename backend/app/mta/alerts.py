"""Parse the MTA subway service-alerts feed.

The MTA publishes alerts as GTFS-Realtime plus its own "Mercury" extension, both as
protobuf and as JSON. We read the JSON flavour (`camsys/subway-alerts.json`): it carries
the same data, needs no generated protobuf classes for the extension, and is easy to
inspect by hand. Pydantic validates the shape so a format change fails loudly in one place.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from enum import IntEnum
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from app.mta.static import normalize_route

Direction = Literal["N", "S"]


class Severity(IntEnum):
    """How much an alert should worry a rider. Higher is worse."""

    INFO = 0  # boarding changes, station notices, extra service
    PLANNED = 1  # planned work: reroutes, skipped stops, express-to-local
    DELAYS = 2  # live delays, reduced service
    SUSPENDED = 3  # no trains on some or all of the line


# --- raw feed shape (only the fields we use) ---------------------------------------------


class _Translation(BaseModel):
    text: str
    language: str = "en"


class _TranslatedString(BaseModel):
    translation: list[_Translation] = []

    def english(self) -> str:
        for t in self.translation:
            if t.language == "en":
                return t.text
        return self.translation[0].text if self.translation else ""


class _Period(BaseModel):
    start: int = 0
    end: int | None = None


class _Entity(BaseModel):
    route_id: str | None = None
    stop_id: str | None = None
    direction_id: int | None = None


class _Mercury(BaseModel):
    alert_type: str = "Unknown"
    created_at: int = 0
    updated_at: int = 0
    display_before_active: int = 0


class _Alert(BaseModel):
    model_config = ConfigDict(populate_by_name=True)

    active_period: list[_Period] = []
    informed_entity: list[_Entity] = []
    header_text: _TranslatedString = _TranslatedString()
    description_text: _TranslatedString | None = None
    mercury: _Mercury = Field(default_factory=_Mercury, alias="transit_realtime.mercury_alert")


class _FeedEntity(BaseModel):
    id: str
    alert: _Alert | None = None


class _Header(BaseModel):
    timestamp: int


class _Feed(BaseModel):
    header: _Header
    entity: list[_FeedEntity] = []


# --- the clean model the rest of the app uses --------------------------------------------


@dataclass(frozen=True)
class InformedEntity:
    route: str
    stop_id: str | None = None
    direction: Direction | None = None


@dataclass(frozen=True)
class Alert:
    id: str
    alert_type: str
    header: str
    description: str
    periods: tuple[tuple[int, int | None], ...]
    entities: tuple[InformedEntity, ...]
    updated_at: int
    display_before_active: int = 0
    routes: frozenset[str] = field(default_factory=frozenset)

    @property
    def severity(self) -> Severity:
        return classify(self.alert_type)

    @property
    def is_planned(self) -> bool:
        return self.alert_type.startswith("Planned")

    @property
    def closes_track(self) -> bool:
        """No trains on some of the line. Severity can't say this: it's about how loudly to
        tell the rider, so planned work is quiet there, but its track is just as closed."""
        return "suspended" in self.alert_type.lower()

    @property
    def skips_stops(self) -> bool:
        return "stops skipped" in self.alert_type.lower()

    def overlaps(self, start: int, end: int) -> bool:
        """True if any active period overlaps the [start, end) window (unix seconds)."""
        return any(p_start < end and (p_end is None or p_end > start) for p_start, p_end in self.periods)

    def is_active(self, now: int) -> bool:
        return self.overlaps(now, now + 1)


def names_station(text: str, station: str) -> bool:
    """Is this station written in `text`? Headers shorten names ("103 St" for "103 St-Corona
    Plaza"), so the part before the dash counts too, but only as whole words: "3 St" isn't
    in "103 St", and "61 St" isn't "Woodside-61 St"."""
    names = {station, station.split("-")[0]}
    return any(re.search(rf"(?<![\w-]){re.escape(n)}(?!\w)", text) for n in names if len(n) > 3)


def ends_named(header: str) -> str:
    """The "X and Y" of "no [L] between X and Y": where trains still turn back. Empty when
    the alert has no such stretch ("no [1] at Van Cortlandt Park-242 St")."""
    found = re.search(r"\bbetween (.+)", header.splitlines()[0] if header else "")
    return found.group(1) if found else ""


def skips_named(header: str) -> str:
    """What follows "skips" in "[D] skips 170 St and 182-183 Sts". The alert's own stop list
    won't do: it includes the stops on either side, where trains do stop."""
    found = re.search(r"\bskips? (.+)", header.splitlines()[0] if header else "")
    return found.group(1) if found else ""


def classify(alert_type: str) -> Severity:
    t = alert_type.lower().removeprefix("planned - ")
    if "suspended" in t:
        return Severity.SUSPENDED if not alert_type.startswith("Planned") else Severity.PLANNED
    if "delay" in t or "reduced service" in t or "slow" in t or "cancel" in t:
        return Severity.DELAYS
    if alert_type.startswith("Planned") or "reroute" in t or "skipped" in t or "express" in t or "local" in t:
        return Severity.PLANNED
    return Severity.INFO


def direction_worded(header: str) -> Direction | None:
    """ "Uptown [A] trains will run slower" often comes with no direction in its data, and
    would worry everyone going downtown. Only the plain words: "Astoria-bound" stays both."""
    up = bool(re.search(r"\b(uptown|northbound)\b", header, re.I))
    down = bool(re.search(r"\b(downtown|southbound)\b", header, re.I))
    both = re.search(r"\bboth directions\b|-bound\b", header, re.I)
    if both or up == down:
        return None
    return "N" if up else "S"


def parse_alerts(payload: bytes | str) -> tuple[int, list[Alert]]:
    """Return (feed timestamp, alerts). Raises pydantic.ValidationError on a malformed feed."""
    feed = _Feed.model_validate_json(payload)
    alerts: list[Alert] = []
    for ent in feed.entity:
        a = ent.alert
        if a is None:
            continue
        worded = direction_worded(a.header_text.english())
        entities = tuple(
            InformedEntity(
                route=normalize_route(e.route_id),
                stop_id=e.stop_id,
                # GTFS direction_id 0 is northbound ("uptown") on NYC subway, 1 is southbound.
                direction=worded if e.direction_id is None else ("N" if e.direction_id == 0 else "S"),
            )
            for e in a.informed_entity
            if e.route_id
        )
        if not entities:
            continue  # elevator/escalator or bus-only alerts; nothing for subway riders here
        alerts.append(
            Alert(
                id=ent.id,
                alert_type=a.mercury.alert_type,
                header=a.header_text.english(),
                description=a.description_text.english() if a.description_text else "",
                periods=tuple((p.start, p.end) for p in a.active_period) or ((0, None),),
                entities=entities,
                updated_at=a.mercury.updated_at or a.mercury.created_at,
                display_before_active=a.mercury.display_before_active,
                routes=frozenset(e.route for e in entities),
            )
        )
    return feed.header.timestamp, alerts

"""Request and response bodies for the HTTP API (validated by Pydantic)."""

from __future__ import annotations

import re
from typing import Annotated, Literal

from pydantic import BaseModel, Field, field_validator, model_validator

from app.push import is_push_service

HHMM = re.compile(r"^([01]\d|2[0-3]):[0-5]\d$")


def hhmm_to_minutes(value: str) -> int:
    h, m = value.split(":")
    return int(h) * 60 + int(m)


def minutes_to_hhmm(value: int) -> str:
    return f"{value // 60:02d}:{value % 60:02d}"


class LegIn(BaseModel):
    route: str = Field(min_length=1, max_length=3)
    origin: str = Field(min_length=1, max_length=8)
    destination: str = Field(min_length=1, max_length=8)


class CommuteIn(BaseModel):
    name: str = Field(min_length=1, max_length=60)
    legs: list[LegIn] = Field(min_length=1, max_length=4)
    days: list[int] = Field(min_length=1, max_length=7, description="0 = Monday ... 6 = Sunday")
    start: str = Field(examples=["07:30"])
    end: str = Field(examples=["08:30"])
    lead_minutes: int = Field(default=15, ge=0, le=120)
    gap_alerts: bool = True
    enabled: bool = True

    @field_validator("days")
    @classmethod
    def _days(cls, v: list[int]) -> list[int]:
        if any(d < 0 or d > 6 for d in v):
            raise ValueError("days must be 0 (Monday) to 6 (Sunday)")
        return sorted(set(v))

    @field_validator("start", "end")
    @classmethod
    def _time(cls, v: str) -> str:
        if not HHMM.match(v):
            raise ValueError("use 24-hour HH:MM")
        return v

    @model_validator(mode="after")
    def _order(self) -> CommuteIn:
        span = hhmm_to_minutes(self.end) - hhmm_to_minutes(self.start)
        if span <= 0:
            raise ValueError("end must be after start (windows that cross midnight are not supported)")
        if span > 4 * 60:
            raise ValueError("a commute window can be at most 4 hours")
        return self


class LegOut(LegIn):
    origin_name: str
    destination_name: str
    direction: str
    stops: int


class CommuteOut(BaseModel):
    id: int
    name: str
    legs: list[LegOut]
    days: list[int]
    start: str
    end: str
    lead_minutes: int
    gap_alerts: bool
    enabled: bool


class DeviceOut(BaseModel):
    token: str = Field(description="Keep this secret: it is the only key to this device's commutes")


# Good enough to catch typos; the confirmation email is the real check.
EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


class EmailIn(BaseModel):
    address: str = Field(min_length=6, max_length=254)

    @field_validator("address")
    @classmethod
    def _looks_like_email(cls, v: str) -> str:
        v = v.strip()
        if not EMAIL_RE.match(v):
            raise ValueError("that doesn't look like an email address")
        return v


class EmailOut(BaseModel):
    address: str
    confirmed: bool


class EmailTokenIn(BaseModel):
    token: str = Field(min_length=20, max_length=100)


class SubscriptionIn(BaseModel):
    endpoint: str = Field(min_length=10, max_length=2000)
    keys: dict[str, str]

    @field_validator("endpoint")
    @classmethod
    def _push_service(cls, v: str) -> str:
        if not is_push_service(v):
            raise ValueError("endpoint must be a browser's push service")
        return v

    @field_validator("keys")
    @classmethod
    def _keys(cls, v: dict[str, str]) -> dict[str, str]:
        if not v.get("p256dh") or not v.get("auth"):
            raise ValueError("keys.p256dh and keys.auth are required")
        if len(v["p256dh"]) > 200 or len(v["auth"]) > 100:  # the size of their columns
            raise ValueError("keys are too long")
        return v


class AlertOut(BaseModel):
    id: str
    type: str
    severity: int
    header: str
    description: str
    routes: list[str]
    active_now: bool
    periods: list[tuple[int, int | None]]


class LineStatusOut(BaseModel):
    route: str
    status: str
    severity: int
    alerts: list[AlertOut]


class StatusOut(BaseModel):
    feed_timestamp: int
    lines: list[LineStatusOut]


class ArrivalOut(BaseModel):
    route: str
    minutes: int
    time: int


class LegLiveOut(BaseModel):
    route: str
    origin_name: str
    direction: str
    arrivals: list[ArrivalOut]
    feed_ok: bool
    alerts: list[AlertOut]


class CommuteLiveOut(BaseModel):
    commute_id: int
    watching_now: bool
    legs: list[LegLiveOut]


class NotificationOut(BaseModel):
    id: int
    commute_id: int
    kind: str
    title: str
    body: str
    created_at: str
    delivered: int


class StatsOut(BaseModel):
    visits_today: int
    visits_total: int
    days_counted: int


class WalkPoint(BaseModel):
    lat: float = Field(ge=-90, le=90)
    lon: float = Field(ge=-180, le=180)


class WalkIn(BaseModel):
    start: WalkPoint
    end: WalkPoint


class WalkOut(BaseModel):
    coordinates: list[tuple[float, float]]  # (lon, lat), GeoJSON order; empty: draw it straight


class NearbyIn(BaseModel):
    lat: float = Field(ge=-90, le=90)
    lon: float = Field(ge=-180, le=180)


class PlanIn(BaseModel):
    """Each end is a station id, or a point with an optional name."""

    to_station: str | None = Field(default=None, max_length=10)
    from_station: str | None = Field(default=None, max_length=10)
    lat: float | None = Field(default=None, ge=-90, le=90)
    lon: float | None = Field(default=None, ge=-180, le=180)
    to_lat: float | None = Field(default=None, ge=-90, le=90)
    to_lon: float | None = Field(default=None, ge=-180, le=180)
    from_label: str | None = Field(default=None, max_length=100)
    to_label: str | None = Field(default=None, max_length=100)
    at: int | None = None


class NearbyBusOut(BaseModel):
    route: str
    name: str
    color: str
    text_color: str
    agency: str
    distance_m: int
    lines: list[list[tuple[float, float]]]
    label: str = ""


class PlaceSearchIn(BaseModel):
    """`lat` and `lon`: roughly where you are, so places near you come first."""

    q: str = Field(min_length=3, max_length=100)
    lat: float | None = Field(default=None, ge=-90, le=90)
    lon: float | None = Field(default=None, ge=-180, le=180)


class PlaceOut(BaseModel):
    name: str
    detail: str  # neighborhood or town, to tell apart places with the same name
    lat: float
    lon: float


class ElevatorOut(BaseModel):
    station_name: str
    serving: str  # what the elevator connects: "Street to Brooklyn-bound platform"
    reason: str
    until: int | None = None  # estimated return to service, unix seconds
    alternative: str = ""  # the MTA's advice for getting around it


class EntranceOut(BaseModel):
    lat: float
    lon: float
    kind: str  # "stairs", "elevator", "escalator", ...
    side: str | None = None  # which side of the station: "northeast"


class PlanStopOut(BaseModel):
    id: str
    name: str
    lat: float
    lon: float
    offset_s: int = 0  # ride steps: seconds after the train leaves the first stop


class PlanStepOut(BaseModel):
    kind: str  # "ride" or "walk"
    minutes: int  # ride time, or walking time between platforms
    route: str | None = None
    direction: str | None = None
    toward: str | None = None  # terminal station name, like the sign on the train
    mode: str = "subway"  # ride steps: "subway", "lirr", "bus", or "other" (a train, tram or ferry elsewhere)
    agency: str | None = None  # buses: "MTA" or "NICE"; elsewhere, whoever runs it
    agency_url: str | None = None  # elsewhere: where to look up fares
    label: str | None = None  # elsewhere: what riders call the line (`route` is only an id)
    vehicle: str | None = None  # elsewhere: "bus", "train", "tram", "ferry", ...
    # elsewhere: the real track as (lon, lat), with the same number of points between every two stops
    track: list[tuple[float, float]] | None = None
    route_name: str | None = None  # "Hempstead Branch"; subway lines go by their letter
    color: str | None = None  # line color from the GTFS
    text_color: str | None = None
    stops: list[PlanStopOut] = Field(default_factory=list)  # ride: every stop, boarding first
    wait_minutes: int = 0
    departs_at: int | None = None  # ride steps: when it leaves, unix seconds (minutes are rounded)
    live: bool = False  # wait_minutes comes from live arrivals, not the schedule
    next_trains: list[int] = Field(default_factory=list)  # minutes until the next few trains
    alerts: list[AlertOut] = Field(default_factory=list)
    # ride steps: elevators out at the station you board or leave this train at
    elevators: list[ElevatorOut] = Field(default_factory=list)
    accessible: list[bool] = Field(default_factory=list)  # [boarding, leaving] station is step-free
    from_name: str | None = None  # walk steps; "Your location" for the walk to the first station
    to_name: str | None = None
    to_id: str | None = None
    # walk steps from or to a point: the station entrance to use (nearest to that point)
    entrance: EntranceOut | None = None


class PlanOptionOut(BaseModel):
    total_minutes: int
    arrive_at: int  # unix seconds, assuming you leave now
    transfers: int
    worst_severity: int  # highest active alert severity on the trip, 0 if none
    steps: list[PlanStepOut]


class PlanOut(BaseModel):
    from_name: str
    to_name: str
    generated_at: int
    options: list[PlanOptionOut]
    alerts_ok: bool = True  # False: the MTA's alerts couldn't be read, so closures may be missing
    timezone: str | None = None  # when it isn't New York's


class LegCheckIn(BaseModel):
    route: str = Field(max_length=10)
    direction: Literal["N", "S"]
    stops: list[Annotated[str, Field(max_length=12)]] = Field(min_length=2, max_length=150)


class TripCheckIn(BaseModel):
    """The train rides left in a trip under way."""

    legs: list[LegCheckIn] = Field(min_length=1, max_length=8)


class LegCheckOut(BaseModel):
    closed_from: int | None  # index of the stop after which no trains run, if any
    skips_yours: bool  # trains pass the stop you get off at
    alerts: list[AlertOut]


class TripCheckOut(BaseModel):
    legs: list[LegCheckOut]  # in the order asked
    alerts_ok: bool


class BoardOut(BaseModel):
    """One line and direction on a departure board."""

    route: str
    direction: str
    toward: str | None = None
    mode: str = "subway"
    color: str | None = None
    text_color: str | None = None
    minutes: list[int]  # until the next few trains
    live: bool  # from the real-time feed (else the LIRR timetable)
    # Lines outside our own network (see anywhere.py): their route is an id nobody should read.
    label: str | None = None  # "Harlem", "Red Line"
    vehicle: str | None = None  # "train", "tram", "ferry", ...
    agency: str | None = None


class DepartureStationOut(BaseModel):
    id: str
    name: str
    lat: float
    lon: float
    walk_minutes: int | None = None  # from the position asked about
    boards: list[BoardOut]


class BusBoardOut(BaseModel):
    """One bus route and direction at a stop."""

    route: str  # "M7", "n6"
    destination: str
    color: str | None = None
    text_color: str | None = None
    minutes: list[int]  # until the next buses: live (MTA) or timetable (NICE); may be empty
    live: bool = False
    every_minutes: int | None = None  # scheduled gap between buses at this hour
    agency: str | None = None  # "MTA", "NICE", or whoever runs it elsewhere
    label: str | None = None  # outside our own network, as for BoardOut
    vehicle: str | None = None


class LiveBusOut(BaseModel):
    """A bus on its way to a stop, where its own GPS says it is."""

    lat: float
    lon: float
    minutes: int | None = None  # until it reaches the stop, when Bus Time predicts one
    distance: str | None = None  # "2 stops away"


class BusStopOut(BaseModel):
    code: str  # stop id in the planner ("BS308209", "NI4427")
    name: str
    lat: float
    lon: float
    direction: str | None = None
    walk_minutes: int | None = None  # from the point asked about; none for a stop asked by id
    boards: list[BusBoardOut]


class DeparturesOut(BaseModel):
    generated_at: int
    stations: list[DepartureStationOut]
    bus_stops: list[BusStopOut] = Field(default_factory=list)  # needs MTA_BUS_TIME_KEY
    buses_enabled: bool = False
    timezone: str | None = None  # when it isn't New York's


class TrainOut(BaseModel):
    trip_id: str
    route: str
    direction: str
    lat: float
    lon: float
    next_stop: str
    eta_s: int
    at_station: bool


class TrainsOut(BaseModel):
    generated_at: int
    trains: list[TrainOut]

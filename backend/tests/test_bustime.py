import json
from pathlib import Path

from app.mta.bustime import parse_arrivals, parse_stops

FIXTURES = Path(__file__).parent / "fixtures"


def test_stops_carry_their_code_routes_and_colors() -> None:
    stops = parse_stops(json.loads((FIXTURES / "bustime-stops.json").read_text()))
    assert [s.code for s in stops] == ["302434", "302447", "999999"]
    assert stops[0].routes[0].name == "B62" and stops[0].routes[0].color == "#00AEEF"
    assert stops[0].direction == "SW"


def test_stops_also_read_the_general_onebusaway_shape() -> None:
    body = {"data": {"list": [{"id": "MTA_1", "name": "X", "lat": 40.7, "lon": -74.0, "routes": []}]}}
    assert parse_stops(body)[0].code == "1"


def test_arrivals_use_times_when_known_and_distances_otherwise() -> None:
    body = json.loads(
        (FIXTURES / "bustime-arrivals.json")
        .read_text()
        .replace("EXPECTED_1", "2026-11-30T18:05:00-05:00")
        .replace("EXPECTED_2", "2026-11-30T18:16:00-05:00")
    )
    now = 1796079600  # 2026-11-30 18:00 New York
    arrivals = parse_arrivals(body, now)
    assert [(a.minutes, a.distance) for a in arrivals] == [
        (5, "2 stops away"),
        (16, "1.2 miles away"),
        (None, "4.1 miles away"),  # no prediction yet: shown by distance, after the timed ones
    ]
    assert arrivals[0].route == "B62" and arrivals[0].destination == "LONG IS CITY QUEENS PLAZA"


def test_siri_v1_plain_strings_work_too() -> None:
    body = {
        "Siri": {
            "ServiceDelivery": {
                "StopMonitoringDelivery": [
                    {
                        "MonitoredStopVisit": [
                            {
                                "MonitoredVehicleJourney": {
                                    "PublishedLineName": "M15-SBS",
                                    "DestinationName": "SOUTH FERRY",
                                    "MonitoredCall": {"ArrivalProximityText": "approaching"},
                                }
                            }
                        ]
                    }
                ]
            }
        }
    }
    [a] = parse_arrivals(body, 0)
    assert (a.route, a.destination, a.distance) == ("M15-SBS", "SOUTH FERRY", "approaching")


def test_settings_never_print_the_key() -> None:
    from app.config import Settings

    assert "sekret" not in repr(Settings(bus_time_key="sekret"))


def test_errors_never_contain_the_key() -> None:
    import asyncio

    import httpx
    import pytest

    from app.mta.bustime import BusTime, BusTimeError

    def refuse(request: httpx.Request) -> httpx.Response:
        return httpx.Response(403, text=f"bad key for {request.url}")

    def unreachable(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError(f"cannot reach {request.url}", request=request)

    async def ask(handler):  # type: ignore[no-untyped-def]
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as http:
            await BusTime(http, "sekret").arrivals("1")

    for handler in (refuse, unreachable):
        with pytest.raises(BusTimeError) as err:
            asyncio.run(ask(handler))
        assert "sekret" not in str(err.value) and err.value.__cause__ is None

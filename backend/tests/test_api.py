"""End-to-end API tests. The MTA is replaced by an httpx MockTransport serving recorded
feeds, and Web Push by a fake that records what would have been sent."""

from __future__ import annotations

import json
import re
import time
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from app.config import Settings
from app.main import create_app
from app.push import PushMessage, SubscriptionLike
from tests.conftest import ALERTS_TS, FIXTURES, at


class FakePusher:
    def __init__(self) -> None:
        self.sent: list[tuple[str, PushMessage]] = []
        self.gone: set[str] = set()
        self.down = False

    def send(self, sub: SubscriptionLike, message: PushMessage) -> bool | None:
        if sub.endpoint in self.gone:
            return None
        if self.down:
            return False
        self.sent.append((sub.endpoint, message))
        return True


# Trimmed real answers from the two geocoders for "barclays".
GEOSEARCH = {
    "features": [
        {
            "geometry": {"coordinates": [-73.97543, 40.68262]},
            "properties": {"name": "BARCLAYS CENTER", "borough": "Brooklyn", "label": "BARCLAYS CENTER, Brooklyn"},
        }
    ]
}
PHOTON = {
    "features": [
        {
            "geometry": {"coordinates": [-73.9752519, 40.6825106]},
            "properties": {"name": "Barclays Center", "osm_key": "leisure", "city": "New York", "district": "Brooklyn"},
        },
        {
            "geometry": {"coordinates": [-73.9782804, 40.6843829]},
            "properties": {"name": "Atlantic Avenue-Barclays Center", "osm_key": "railway"},
        },
        {
            "geometry": {"coordinates": [-0.1, 51.5]},
            "properties": {"name": "Barclays, London", "osm_key": "office"},
        },
    ]
}


def encode(points: list[tuple[float, float]], precision: int = 6) -> str:
    """Encode (lat, lon) points as a polyline, the format Valhalla answers in."""
    out, prev = [], (0, 0)
    for lat, lon in points:
        here = (round(lat * 10**precision), round(lon * 10**precision))
        for delta in (here[0] - prev[0], here[1] - prev[1]):
            v = ~(delta << 1) if delta < 0 else delta << 1
            while v >= 0x20:
                out.append(chr((0x20 | (v & 0x1F)) + 63))
                v >>= 5
            out.append(chr(v + 63))
        prev = here
    return "".join(out)


ISO = re.compile(r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$")


def transitous(request: httpx.Request) -> httpx.Response:
    """White Plains, recorded on December 23, 2026 and moved to now. Nothing anywhere else."""
    assert "subway-alerts" in request.headers["user-agent"]  # its rules: say who is asking
    data = json.loads((FIXTURES / "transitous.json").read_text())
    shift = datetime.now(UTC) + timedelta(minutes=5) - datetime.fromisoformat(data["recorded_at"])

    def move(x: Any) -> Any:
        if isinstance(x, dict):
            return {k: move(v) for k, v in x.items()}
        if isinstance(x, list):
            return [move(v) for v in x]
        if isinstance(x, str) and ISO.match(x):
            return (datetime.fromisoformat(x) + shift).strftime("%Y-%m-%dT%H:%M:%SZ")
        return x

    params = request.url.params
    here = (params.get("fromPlace") or params.get("center") or params.get("stopId") or "").startswith(
        ("41.03", "us-ny")
    )
    if "/plan" in request.url.path:
        return httpx.Response(200, json=move(data["plan"]) if here else {"itineraries": [], "direct": []})
    return httpx.Response(200, json=move(data["stoptimes"]) if here else {"stopTimes": []})


def mta_transport(fail: bool = False) -> httpx.MockTransport:
    def handler(request: httpx.Request) -> httpx.Response:
        if fail:
            return httpx.Response(503)
        url = str(request.url)
        if "lirr-alerts" in url:  # recorded Dec 3 2026; the one delay's end moved to 2100 so it stays active
            return httpx.Response(200, content=(FIXTURES / "lirr-alerts.json").read_bytes())
        if "bus-alerts" in url:
            return httpx.Response(200, content=(FIXTURES / "bus-alerts.json").read_bytes())
        if "subway-alerts" in url:
            return httpx.Response(200, content=(FIXTURES / "subway-alerts.json").read_bytes())
        if "gtfs-ace" in url:
            return httpx.Response(200, content=(FIXTURES / "gtfs-ace.pb").read_bytes())
        if "transitous" in url:
            return transitous(request)
        if "planninglabs" in url:
            return httpx.Response(200, json=GEOSEARCH)
        if "photon" in url:
            return httpx.Response(200, json=PHOTON)
        if "valhalla" in url:
            # Times Square to Bryant Park the long way: up 7 Av, across 42 St (polyline6).
            return httpx.Response(
                200,
                json={
                    "trip": {
                        "legs": [{"shape": encode([(40.7536, -73.9832), (40.7553, -73.9868), (40.7527, -73.9772)])}]
                    }
                },
            )
        if "nyct_ene_equipments" in url:
            return httpx.Response(200, content=(FIXTURES / "nyct_ene_equipments.json").read_bytes())
        if "nyct_ene" in url:
            return httpx.Response(200, content=(FIXTURES / "nyct_ene.json").read_bytes())
        if "bustime.mta.info" in url:
            if request.url.params.get("key") != "test-bus-key":
                return httpx.Response(403)
            if "stop-monitoring" in url:
                # Expected times a few minutes from now, so the board reads like live data.
                soon = lambda m: datetime.fromtimestamp(time.time() + m * 60, UTC).isoformat()  # noqa: E731
                body = (FIXTURES / "bustime-arrivals.json").read_text()
                return httpx.Response(200, text=body.replace("EXPECTED_1", soon(3)).replace("EXPECTED_2", soon(14)))
        if "gtfs-lirr" in url:
            return httpx.Response(200, content=(FIXTURES / "gtfs-lirr.pb").read_bytes())
        if "gtfs-l" in url:
            return httpx.Response(200, content=(FIXTURES / "gtfs-l.pb").read_bytes())
        return httpx.Response(500)  # feeds we have no recording for

    return httpx.MockTransport(handler)


def make_client(tmp_path: Path, fail: bool = False, **overrides: object) -> tuple[TestClient, FakePusher]:
    options: dict[str, object] = {
        "database_url": f"sqlite:///{tmp_path / 'test.db'}",
        "run_poller": False,
        "poll_token": "secret-token",
        "rate_limit_per_minute": 1000,
        "feed_max_age_s": 0,  # the recorded feeds are old
        **overrides,
    }
    settings = Settings(**options)  # type: ignore[arg-type]
    pusher = FakePusher()
    app = create_app(settings, http=httpx.AsyncClient(transport=mta_transport(fail)), pusher=pusher)
    return TestClient(app), pusher


@pytest.fixture
def api(tmp_path: Path) -> Iterator[tuple[TestClient, FakePusher]]:
    client, pusher = make_client(tmp_path)
    with client:
        yield client, pusher


def register(client: TestClient) -> dict[str, str]:
    token = client.post("/api/devices").json()["token"]
    return {"Authorization": f"Bearer {token}"}


COMMUTE = {
    "name": "Work",
    "legs": [{"route": "F", "origin": "A41", "destination": "D20"}],
    "days": [0, 1, 2, 3, 4, 5, 6],
    "start": "09:00",
    "end": "10:00",
    "lead_minutes": 15,
    "gap_alerts": False,
}
SUB = {"endpoint": "https://fcm.googleapis.com/fcm/send/abc", "keys": {"p256dh": "key", "auth": "auth"}}


def test_health_and_stations(api: tuple[TestClient, FakePusher]) -> None:
    client, _ = api
    assert client.get("/health").json()["ok"] is True
    data = client.get("/api/stations").json()
    assert "F" in data["routes"]
    assert data["stations"]["A41"]["name"] == "Jay St-MetroTech"
    assert "A41" in data["route_stations"]["F"]


def test_status_board_uses_alerts(api: tuple[TestClient, FakePusher]) -> None:
    client, _ = api
    lines = {line["route"]: line for line in client.get("/api/status").json()["lines"]}
    # The recorded F delay alert is open-ended, so it is still active "now".
    assert lines["F"]["status"] == "Delays"
    assert lines["L"]["status"] == "Good service"


def test_status_board_adds_the_bus_routes_asked_for(api: tuple[TestClient, FakePusher]) -> None:
    client, _ = api
    lines = {line["route"]: line for line in client.get("/api/status?buses=B44-SBS,M5,Bx1").json()["lines"]}
    # The feed spells Select Bus Service "B44+"; we ask for "B44-SBS".
    assert lines["B44-SBS"]["status"] == "Delays"
    assert lines["M5"]["status"] == "Delays"
    assert lines["Bx1"]["status"] == "Good service"
    assert lines["F"]["status"] == "Delays"  # the subway is still all there


def test_status_board_adds_the_lirr_branches_asked_for(api: tuple[TestClient, FakePusher]) -> None:
    client, _ = api
    lines = {line["route"]: line for line in client.get("/api/status?lirr=LI3,LI2,12").json()["lines"]}
    assert lines["LI3"]["status"] == "Delays"  # the feed says "3"; we call it LI3
    assert "Oyster Bay" in lines["LI3"]["alerts"][0]["header"]
    assert lines["LI2"]["status"] == "Good service"  # its skipped stops are planned for later
    assert "12" not in lines  # only our LIRR ids are accepted
    assert lines["F"]["status"] == "Delays"


def test_status_board_without_buses_is_subway_only(api: tuple[TestClient, FakePusher]) -> None:
    client, _ = api
    assert "M5" not in {line["route"] for line in client.get("/api/status").json()["lines"]}


def test_status_board_reports_upstream_outage(tmp_path: Path) -> None:
    client, _ = make_client(tmp_path, fail=True)
    with client:
        assert client.get("/api/status").status_code == 503


def test_commute_crud_and_isolation(api: tuple[TestClient, FakePusher]) -> None:
    client, _ = api
    me, other = register(client), register(client)
    created = client.post("/api/commutes", json=COMMUTE, headers=me)
    assert created.status_code == 201
    body = created.json()
    assert body["legs"][0]["origin_name"] == "Jay St-MetroTech"
    assert body["legs"][0]["direction"] == "N"
    cid = body["id"]

    assert [c["id"] for c in client.get("/api/commutes", headers=me).json()] == [cid]
    assert client.get("/api/commutes", headers=other).json() == []
    assert client.delete(f"/api/commutes/{cid}", headers=other).status_code == 404

    updated = client.put(f"/api/commutes/{cid}", json={**COMMUTE, "name": "Office"}, headers=me)
    assert updated.json()["name"] == "Office"
    assert client.delete(f"/api/commutes/{cid}", headers=me).status_code == 204
    assert client.get("/api/commutes", headers=me).json() == []


def test_auth_required(api: tuple[TestClient, FakePusher]) -> None:
    client, _ = api
    assert client.get("/api/commutes").status_code == 401
    assert client.get("/api/commutes", headers={"Authorization": "Bearer nope"}).status_code == 401


@pytest.mark.parametrize(
    ("change", "message"),
    [
        ({"start": "08:30", "end": "07:30"}, "end must be after start"),
        ({"start": "7:30"}, "HH:MM"),
        ({"days": [7]}, "days must be"),
        ({"legs": [{"route": "A", "origin": "H11", "destination": "A65"}]}, "does not run between"),
        ({"legs": [{"route": "ZZ", "origin": "A41", "destination": "D20"}]}, "Unknown route"),
    ],
)
def test_commute_validation(api: tuple[TestClient, FakePusher], change: dict[str, object], message: str) -> None:
    client, _ = api
    resp = client.post("/api/commutes", json={**COMMUTE, **change}, headers=register(client))
    assert resp.status_code == 422
    assert message in resp.text


def test_live_view(api: tuple[TestClient, FakePusher]) -> None:
    client, _ = api
    me = register(client)
    leg = {"route": "A", "origin": "A41", "destination": "A32"}
    cid = client.post("/api/commutes", json={**COMMUTE, "legs": [leg]}, headers=me).json()["id"]
    live = client.get(f"/api/commutes/{cid}/live", headers=me).json()
    assert live["legs"][0]["origin_name"] == "Jay St-MetroTech"
    assert live["legs"][0]["feed_ok"] is True  # the recording's arrivals are in the past by now


def test_poll_sends_once_per_alert(api: tuple[TestClient, FakePusher]) -> None:
    client, pusher = api
    me = register(client)
    client.post("/api/commutes", json=COMMUTE, headers=me)
    assert client.post("/api/push/subscribe", json=SUB, headers=me).status_code == 204

    poller = client.app.state.poller  # type: ignore[attr-defined]
    now = at(ALERTS_TS)  # Saturday 09:31 in New York, inside the 09:00-10:00 window
    first = client.portal.call(poller.run_once, now)  # type: ignore[union-attr]
    assert (first.active_commutes, first.sent) == (1, 1)
    endpoint, msg = pusher.sent[0]
    assert endpoint == SUB["endpoint"]
    assert msg.title == "F train: Delays" and msg.body.startswith("Work: Uptown [F]")

    second = client.portal.call(poller.run_once, now)  # type: ignore[union-attr]
    assert second.sent == 0  # deduplicated
    assert len(pusher.sent) == 1

    history = client.get("/api/notifications", headers=me).json()
    assert [(n["kind"], n["delivered"]) for n in history] == [("alert", 1)]


def test_poll_tries_again_when_an_alert_reached_nobody(api: tuple[TestClient, FakePusher]) -> None:
    client, pusher = api
    me = register(client)
    client.post("/api/commutes", json=COMMUTE, headers=me)
    client.post("/api/push/subscribe", json=SUB, headers=me)

    def poll(minutes: int) -> tuple[int, int]:
        now = at(ALERTS_TS) + timedelta(minutes=minutes)
        result = client.portal.call(client.app.state.poller.run_once, now)  # type: ignore[attr-defined,union-attr]
        return result.sent, result.failed

    pusher.down = True
    assert poll(0) == (0, 1)
    assert poll(1) == (0, 1)
    pusher.down = False
    assert poll(2) == (1, 0)  # back up: the rider hears about it after all
    assert poll(3) == (0, 0)  # and only once
    assert len(pusher.sent) == 1
    assert [n["delivered"] for n in client.get("/api/notifications", headers=me).json()] == [1]


def test_poll_lets_old_news_go(api: tuple[TestClient, FakePusher]) -> None:
    client, pusher = api
    me = register(client)
    client.post("/api/commutes", json=COMMUTE, headers=me)
    client.post("/api/push/subscribe", json=SUB, headers=me)
    run = client.app.state.poller.run_once  # type: ignore[attr-defined]
    pusher.down = True
    client.portal.call(run, at(ALERTS_TS))  # type: ignore[union-attr]
    pusher.down = False
    late = client.portal.call(run, at(ALERTS_TS) + timedelta(minutes=25))  # type: ignore[union-attr]
    assert (late.active_commutes, late.sent, late.failed) == (1, 0, 0)


def test_only_one_poll_can_claim_a_failed_alert(tmp_path: Path) -> None:
    from app.db import Database
    from app.matching import Match
    from app.models import Commute, Device
    from app.poller import claim

    db = Database(f"sqlite:///{tmp_path / 'c.db'}")
    db.create_all()
    now = datetime(2026, 12, 3, 12, 0, tzinfo=UTC)
    match = Match("alert", 0, 2, "F train: Delays", "...", "k")
    with db.sessions() as one, db.sessions() as two:
        commute = Commute(name="Work", legs=[], days_mask=1, start_minute=0, end_minute=1)
        one.add(Device(token_hash="h", commutes=[commute]))
        one.commit()
        note = claim(one, commute, match, now)
        assert note is not None
        assert claim(two, commute, match, now) is None  # still being sent
        note.delivered = 0
        one.commit()
        two.rollback()
        assert claim(two, commute, match, now) is not None
        one.rollback()
        assert claim(one, commute, match, now) is None


@pytest.mark.parametrize(
    ("endpoint", "ok"),
    [
        ("https://fcm.googleapis.com/fcm/send/abc", True),
        ("https://updates.push.services.mozilla.com/wpush/v2/abc", True),
        ("https://web.push.apple.com/abc", True),
        ("https://wns2-bl2p.notify.windows.com/w/?token=abc", True),
        ("http://fcm.googleapis.com/fcm/send/abc", False),
        ("https://fcm.googleapis.com.example.com/abc", False),
        ("https://fcm.googleapis.com@example.com/abc", False),
        ("https://fcm.googleapis.com:8443/abc", False),
        ("https://evilpush.apple.com/abc", False),
        ("https://169.254.169.254/latest", False),
        ("https://[bad/abc", False),
    ],
)
def test_only_browsers_push_services_are_accepted(api: tuple[TestClient, FakePusher], endpoint: str, ok: bool) -> None:
    client, _ = api
    answer = client.post("/api/push/subscribe", json={**SUB, "endpoint": endpoint}, headers=register(client))
    assert answer.status_code == (204 if ok else 422)


def test_a_push_that_cannot_connect_is_a_failure_not_a_crash(monkeypatch: pytest.MonkeyPatch) -> None:
    from types import SimpleNamespace

    from app.push import WebPusher

    def offline(**_: object) -> None:
        raise ConnectionError("no route")

    monkeypatch.setattr("app.push.webpush", offline)
    sub = SimpleNamespace(endpoint=SUB["endpoint"], p256dh="key", auth="auth")
    message = PushMessage(title="t", body="b")
    assert WebPusher("key", "mailto:a@example.com").send(sub, message) is False
    sub.endpoint = "https://example.com/abc"
    assert WebPusher("key", "mailto:a@example.com").send(sub, message) is None  # dropped, never called


def test_poll_skips_mta_when_nobody_is_commuting(api: tuple[TestClient, FakePusher]) -> None:
    client, _ = api
    me = register(client)
    client.post("/api/commutes", json={**COMMUTE, "start": "18:00", "end": "19:00"}, headers=me)
    result = client.portal.call(client.app.state.poller.run_once, at(ALERTS_TS))  # type: ignore[attr-defined,union-attr]
    assert result.active_commutes == 0 and result.matches == 0


def test_gap_alert_when_feed_has_no_trains(api: tuple[TestClient, FakePusher]) -> None:
    client, pusher = api
    me = register(client)
    # The L recording is from 09:41; at 10:40 every predicted train has already left.
    leg = {"route": "L", "origin": "L08", "destination": "L03"}
    client.post(
        "/api/commutes",
        json={**COMMUTE, "legs": [leg], "start": "10:30", "end": "11:30", "gap_alerts": True},
        headers=me,
    )
    client.post("/api/push/subscribe", json=SUB, headers=me)
    result = client.portal.call(client.app.state.poller.run_once, at(ALERTS_TS + 3600 + 600))  # type: ignore[attr-defined,union-attr]
    assert result.sent == 1
    assert "long wait at Bedford Av" in pusher.sent[0][1].title


def test_missing_feed_never_reports_no_trains(api: tuple[TestClient, FakePusher]) -> None:
    client, pusher = api
    me = register(client)
    client.post("/api/commutes", json={**COMMUTE, "gap_alerts": True}, headers=me)  # F feed is not recorded
    client.post("/api/push/subscribe", json=SUB, headers=me)
    result = client.portal.call(client.app.state.poller.run_once, at(ALERTS_TS))  # type: ignore[attr-defined,union-attr]
    assert result.sent == 1  # only the real F delay alert, no "no trains" push
    assert pusher.sent[0][1].title == "F train: Delays"
    assert any("unavailable" in e for e in result.errors)


def test_dead_subscriptions_are_removed(api: tuple[TestClient, FakePusher]) -> None:
    client, pusher = api
    me = register(client)
    client.post("/api/push/subscribe", json=SUB, headers=me)
    pusher.gone.add(SUB["endpoint"])  # type: ignore[arg-type]
    assert client.post("/api/push/test", headers=me).json() == {"delivered": 0}
    assert client.post("/api/push/test", headers=me).status_code == 409  # subscription deleted


def test_delete_device_removes_everything(api: tuple[TestClient, FakePusher]) -> None:
    client, _ = api
    me = register(client)
    client.post("/api/commutes", json=COMMUTE, headers=me)
    assert client.delete("/api/devices/me", headers=me).status_code == 204
    assert client.get("/api/commutes", headers=me).status_code == 401


def test_visit_counter_stores_only_totals(api: tuple[TestClient, FakePusher]) -> None:
    client, _ = api
    for _ in range(3):
        assert client.post("/api/visit").status_code == 204
    assert client.get("/api/stats").json() == {"visits_today": 3, "visits_total": 3, "days_counted": 1}


def test_internal_poll_requires_token(api: tuple[TestClient, FakePusher]) -> None:
    client, _ = api
    assert client.post("/internal/poll").status_code == 404
    assert client.post("/internal/poll", headers={"X-Poll-Token": "wrong"}).status_code == 404
    ok = client.post("/internal/poll", headers={"X-Poll-Token": "secret-token"})
    assert ok.status_code == 200 and "active_commutes" in ok.json()


def test_rate_limit(tmp_path: Path) -> None:
    client, _ = make_client(tmp_path, rate_limit_per_minute=5)
    with client:
        codes = [client.get("/api/meta").status_code for _ in range(7)]
        assert codes[:5] == [200] * 5
        assert codes[5] == 429
        assert client.get("/health").status_code == 200  # health checks are not limited


def test_health_reports_last_poll_from_the_database(tmp_path: Path) -> None:
    client, _ = make_client(tmp_path)
    with client:
        before = client.get("/health")
        assert before.status_code == 200
        assert before.json() == {"ok": True, "last_poll": None, "last_poll_at": None, "last_poll_age_seconds": None}
        poll = client.post("/internal/poll", headers={"X-Poll-Token": "secret-token"})
        assert poll.status_code == 200
        assert {"duration_ms", "unavailable_routes"} <= poll.json().keys()
        after = client.get("/health").json()
        assert after["ok"] is True and after["last_poll"] is not None
        polled = datetime.fromisoformat(after["last_poll_at"])
        assert abs((datetime.now(UTC) - polled).total_seconds()) < 60
        assert 0 <= after["last_poll_age_seconds"] < 60
    # A second app on the same database (another serverless instance) sees the same poll.
    other, _ = make_client(tmp_path)
    with other:
        seen = other.get("/health").json()
        assert seen["last_poll"] is None  # this process never polled...
        assert seen["last_poll_at"] == after["last_poll_at"]  # ...but the database knows


def test_poll_time_only_moves_forward(tmp_path: Path) -> None:
    from app.db import Database
    from app.poller import last_poll_at, mark_polled

    db = Database(f"sqlite:///{tmp_path / 'p.db'}")
    db.create_all()
    t1 = datetime(2026, 12, 3, 12, 0, tzinfo=UTC)
    mark_polled(db.sessions, t1)
    mark_polled(db.sessions, t1 + timedelta(minutes=1))
    mark_polled(db.sessions, t1)  # a slow poll finishing late doesn't rewind it
    with db.sessions() as s:
        assert last_poll_at(s) == t1 + timedelta(minutes=1)


def test_poll_log_has_no_endpoints_or_tokens(
    api: tuple[TestClient, FakePusher], caplog: pytest.LogCaptureFixture
) -> None:
    import logging

    from app.logs import JsonFormatter

    client, pusher = api
    me = register(client)
    client.post("/api/commutes", json=COMMUTE, headers=me)
    client.post("/api/push/subscribe", json=SUB, headers=me)
    with caplog.at_level(logging.DEBUG):
        client.portal.call(client.app.state.poller.run_once, at(ALERTS_TS))  # type: ignore[attr-defined,union-attr]
    assert pusher.sent  # the poll did push something
    lines = [JsonFormatter().format(r) for r in caplog.records]
    poll_lines = [line for line in lines if '"event": "poll"' in line]
    assert len(poll_lines) == 1
    assert json.loads(poll_lines[0])["pushes_sent"] == len(pusher.sent)
    token = me["Authorization"].removeprefix("Bearer ")
    for line in lines:
        assert SUB["endpoint"] not in line
        assert token not in line


def test_poll_ignores_devices_without_notifications(api: tuple[TestClient, FakePusher]) -> None:
    client, _ = api
    me = register(client)
    client.post("/api/commutes", json=COMMUTE, headers=me)  # never subscribes to push
    result = client.portal.call(client.app.state.poller.run_once, at(ALERTS_TS))  # type: ignore[attr-defined,union-attr]
    assert (result.active_commutes, result.matches) == (1, 0)
    assert client.get("/api/notifications", headers=me).json() == []


def test_trip_plan(api: tuple[TestClient, FakePusher]) -> None:
    client, _ = api
    plan = client.get("/api/plan", params={"from": "A41", "to": "A32"})
    assert plan.status_code == 200
    body = plan.json()
    assert (body["from_name"], body["to_name"]) == ("Jay St-MetroTech", "W 4 St-Wash Sq")
    best = body["options"][0]
    ride = best["steps"][0]
    assert ride["kind"] == "ride" and ride["route"] in {"A", "C", "F"}
    assert ride["stops"][0]["name"] == "Jay St-MetroTech" and ride["toward"]
    assert best["arrive_at"] > body["generated_at"]
    totals = [o["total_minutes"] for o in body["options"]]
    assert totals == sorted(totals)


def test_trip_plan_from_location(api: tuple[TestClient, FakePusher]) -> None:
    client, _ = api
    plan = client.get("/api/plan", params={"lat": 40.7180, "lon": -73.9580, "to": "A24"})
    assert plan.status_code == 200
    body = plan.json()
    assert body["from_name"] == "Your location"
    walk = body["options"][0]["steps"][0]
    assert walk["kind"] == "walk" and walk["from_name"] == "Your location" and walk["to_id"]
    ride = body["options"][0]["steps"][1]
    assert ride["stops"][0]["lat"] and ride["stops"][0]["lon"]
    # Outside NYC, or no start at all, is a validation error.
    assert client.get("/api/plan", params={"lat": 51.5, "lon": -0.1, "to": "A24"}).status_code == 422
    assert client.get("/api/plan", params={"to": "A24"}).status_code == 422


def test_trip_plan_by_post_matches_and_checks_its_body(api: tuple[TestClient, FakePusher]) -> None:
    client, _ = api
    spot = {"lat": 40.7180, "lon": -73.9580}
    later = int(time.time()) + 6 * 3600
    get = client.get("/api/plan", params={**spot, "to": "A24", "at": later}).json()
    assert client.post("/api/plan", json={**spot, "to_station": "A24", "at": later}).json() == get
    assert client.post("/api/plan", json={"lat": 91, "lon": -0.1, "to_station": "A24"}).status_code == 422
    assert client.post("/api/plan", json={"from_station": "A41"}).status_code == 422


def feed_of(*trains: tuple[str, str, list[tuple[str, int]]]) -> bytes:
    """A trip feed with these trains: (route, N or S, [(stop, minutes from now)])."""
    from google.transit import gtfs_realtime_pb2

    now = int(time.time())
    msg = gtfs_realtime_pb2.FeedMessage()
    msg.header.gtfs_realtime_version = "2.0"
    msg.header.timestamp = now
    for i, (route, d, stops) in enumerate(trains):
        tu = msg.entity.add(id=str(i)).trip_update
        tu.trip.trip_id, tu.trip.route_id = f"t{i}", route
        for stop, m in stops:
            tu.stop_time_update.add(stop_id=stop + d).arrival.time = now + m * 60 + 30
    return msg.SerializeToString()


def api_with_trains(tmp_path: Path, *trains: tuple[str, str, list[tuple[str, int]]]) -> TestClient:
    recorded = mta_transport()

    def handler(request: httpx.Request) -> httpx.Response:
        if "gtfs-ace" in str(request.url):
            return httpx.Response(200, content=feed_of(*trains))
        if "alerts" in str(request.url):
            return httpx.Response(200, json={"header": {"timestamp": 0}, "entity": []})
        return recorded.handler(request)  # type: ignore[return-value]

    settings = Settings(
        database_url=f"sqlite:///{tmp_path / 'trains.db'}", run_poller=False, rate_limit_per_minute=100000
    )
    return TestClient(
        create_app(settings, http=httpx.AsyncClient(transport=httpx.MockTransport(handler)), pusher=FakePusher())
    )


def test_the_live_train_must_go_to_your_stop(tmp_path: Path) -> None:
    to_lefferts = ("A", "S", [("A41", 2), ("A55", 20), ("A61", 30), ("A65", 40)])
    to_rockaway = ("A", "S", [("A41", 9), ("A55", 27), ("A61", 37), ("H03", 47), ("H04", 52), ("H11", 70)])
    with api_with_trains(tmp_path, to_lefferts, to_rockaway) as client:
        plan = client.get("/api/plan", params={"from": "A41", "to": "H11"}).json()
        ride = next(
            s for o in plan["options"] for s in o["steps"] if s["route"] == "A" and s["stops"][0]["id"] == "A41"
        )
        assert ride["live"] and ride["next_trains"] == [9]
        board = client.get("/api/departures", params={"station": "A41"}).json()
        a_trains = [b["minutes"] for s in board["stations"] for b in s["boards"] if b["route"] == "A"]
        assert a_trains == [[2, 9]]
        mine = client.get("/api/departures", params={"station": "A41", "to": "H11"}).json()
        assert [b["minutes"] for s in mine["stations"] for b in s["boards"] if b["route"] == "A"] == [[9]]
        # Trains that end here aren't boarding here.
        end = client.get("/api/departures", params={"station": "A65"}).json()
        assert not [b for s in end["stations"] for b in s["boards"] if b["direction"] == "S"]


def alerts_json(*alerts: tuple[str, str, list[dict[str, object]]]) -> dict[str, object]:
    return {
        "header": {"timestamp": int(time.time())},
        "entity": [
            {
                "id": f"a{i}",
                "alert": {
                    "active_period": [{"start": 0}],
                    "informed_entity": [{"agency_id": "MTASBWY", **e} for e in entities],
                    "header_text": {"translation": [{"text": header, "language": "en"}]},
                    "transit_realtime.mercury_alert": {"alert_type": kind, "created_at": 0, "updated_at": 0},
                },
            }
            for i, (kind, header, entities) in enumerate(alerts)
        ],
    }


def test_checking_a_trip_under_way(tmp_path: Path) -> None:
    closed = [{"route_id": "L", "stop_id": s} for s in ("L22", "L24", "L25", "L26", "L27", "L28", "L29")]
    feed = alerts_json(
        ("Part Suspended", "No [L] between Broadway Junction and Canarsie-Rockaway Pkwy", closed),
        ("Delays", "Uptown [A] trains are delayed", [{"route_id": "A"}]),
    )
    recorded = mta_transport()

    def handler(request: httpx.Request) -> httpx.Response:
        if "subway-alerts" in str(request.url):
            return httpx.Response(200, json=feed)
        return recorded.handler(request)  # type: ignore[return-value]

    settings = Settings(database_url=f"sqlite:///{tmp_path / 'check.db'}", run_poller=False)
    http = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    with TestClient(create_app(settings, http=http, pusher=FakePusher())) as client:
        legs = [
            {"route": "L", "direction": "S", "stops": ["L20", "L21", "L22", "L24", "L25"]},
            {"route": "L", "direction": "S", "stops": ["L20", "L21", "L22"]},
            {"route": "A", "direction": "S", "stops": ["A41", "A42"]},
            {"route": "A", "direction": "N", "stops": ["A41", "A40"]},
        ]
        out = client.post("/api/trip/check", json={"legs": legs}).json()
        assert out["alerts_ok"]
        assert [leg["closed_from"] for leg in out["legs"]] == [2, None, None, None]
        assert [[a["type"] for a in leg["alerts"]] for leg in out["legs"][2:]] == [[], ["Delays"]]
        assert client.post("/api/trip/check", json={"legs": []}).status_code == 422


def test_plan_says_when_alerts_could_not_be_read(tmp_path: Path) -> None:
    client, _ = make_client(tmp_path, fail=True)
    assert client.get("/api/plan", params={"from": "A41", "to": "A32"}).json()["alerts_ok"] is False


def test_leaving_in_ten_minutes_still_uses_live_trains(tmp_path: Path) -> None:
    calls = [("A41", 5), ("A40", 8), ("A32", 15)]
    trains = [("A", "N", [(s, m + wait) for s, m in calls]) for wait in (0, 8)]
    with api_with_trains(tmp_path, *trains) as client:
        soon = int(time.time()) + 600
        plan = client.get("/api/plan", params={"from": "A41", "to": "A32", "at": soon}).json()
        assert plan["generated_at"] == soon
        ride = next(s for o in plan["options"] for s in o["steps"] if s["route"] == "A")
        assert ride["live"] and ride["next_trains"] == [3]  # the one 13 min from now; the first has gone


def test_trip_plan_errors(api: tuple[TestClient, FakePusher]) -> None:
    client, _ = api
    assert client.get("/api/plan", params={"from": "NOPE", "to": "A32"}).status_code == 404
    assert client.get("/api/plan", params={"from": "A41", "to": "A41"}).status_code == 422
    assert client.get("/api/plan", params={"from": "A41"}).status_code == 422


def test_native_app_origin_is_allowed(api: tuple[TestClient, FakePusher]) -> None:
    client, _ = api
    resp = client.get("/api/stations", headers={"Origin": "capacitor://localhost"})
    assert resp.headers.get("access-control-allow-origin") == "capacitor://localhost"
    other = client.get("/api/stations", headers={"Origin": "https://evil.example"})
    assert "access-control-allow-origin" not in other.headers


def test_place_search_merges_and_filters(tmp_path: Path) -> None:
    client, _ = make_client(tmp_path)
    places = client.get("/api/places", params={"q": "barclays"}).json()
    # One Barclays Center (the two geocoders agree within a few meters), no subway stop
    # (the station list covers those); the one in London comes after.
    assert [p["name"] for p in places] == ["Barclays Center", "Barclays, London"]
    assert places[0]["detail"] == "Brooklyn"
    assert client.get("/api/places", params={"q": "ab"}).status_code == 422


def test_place_search_survives_geocoder_outage(tmp_path: Path) -> None:
    client, _ = make_client(tmp_path, fail=True)
    assert client.get("/api/places", params={"q": "barclays"}).json() == []


def test_walk_path_follows_streets(tmp_path: Path) -> None:
    client, _ = make_client(tmp_path)
    body = {"start": {"lat": 40.7536, "lon": -73.9832}, "end": {"lat": 40.7527, "lon": -73.9772}}
    coords = client.post("/api/walk", json=body).json()["coordinates"]
    assert coords == [[-73.9832, 40.7536], [-73.9868, 40.7553], [-73.9772, 40.7527]]
    far = {"start": {"lat": 40.7536, "lon": -73.9832}, "end": {"lat": 40.65, "lon": -73.78}}
    assert client.post("/api/walk", json=far).json() == {"coordinates": []}  # too far to be a walk
    nowhere = {"start": {"lat": 91, "lon": -0.1}, "end": {"lat": 40.75, "lon": -73.98}}
    assert client.post("/api/walk", json=nowhere).status_code == 422


def test_bus_routes_near_a_spot(tmp_path: Path) -> None:
    client, _ = make_client(tmp_path)
    # Bedford Park Blvd and the Grand Concourse: the Bx25 and Bx26 stop there.
    near = client.post("/api/buses/nearby", json={"lat": 40.8726, "lon": -73.8882}).json()
    routes = [b["route"] for b in near]
    assert {"Bx25", "Bx26"} <= set(routes)
    first = near[0]
    assert first["distance_m"] <= 500 and first["lines"] and len(first["lines"][0][0]) == 2
    assert client.post("/api/buses/nearby", json={"lat": 51.5, "lon": -0.1}).json() == []
    # Suffolk County Transit, map only: Babylon LIRR station, where the 10 starts.
    suffolk = client.post("/api/buses/nearby", json={"lat": 40.7003, "lon": -73.3238}).json()
    sct = [b for b in suffolk if b["agency"] == "Suffolk"]
    assert sct and all(b["route"].startswith("SCT-") and b["label"] for b in sct)


def test_walk_path_survives_router_outage(tmp_path: Path) -> None:
    client, _ = make_client(tmp_path, fail=True)
    body = {"start": {"lat": 40.7536, "lon": -73.9832}, "end": {"lat": 40.7527, "lon": -73.9772}}
    assert client.post("/api/walk", json=body).json() == {"coordinates": []}


def test_plan_between_places(tmp_path: Path) -> None:
    client, _ = make_client(tmp_path)
    params = {
        "lat": 40.6825,
        "lon": -73.9753,
        "from_label": "Barclays Center",
        "to_lat": 40.7484,
        "to_lon": -73.9857,
        "to_label": "Empire State Building",
    }
    plan = client.get("/api/plan", params=params).json()
    assert plan["from_name"] == "Barclays Center" and plan["to_name"] == "Empire State Building"
    steps = plan["options"][0]["steps"]
    assert steps[0]["kind"] == "walk" and steps[0]["from_name"] == "Barclays Center"
    assert steps[-1]["kind"] == "walk" and steps[-1]["to_name"] == "Empire State Building"
    assert steps[-1]["to_id"] is None
    # Too close to bother with the subway.
    near = {**params, "to_lat": 40.6830, "to_lon": -73.9760}
    resp = client.get("/api/plan", params=near)
    assert resp.status_code == 422 and "walk" in resp.json()["detail"]
    assert client.get("/api/plan", params={"from": "A41"}).status_code == 422


def test_plan_ahead_uses_the_schedule_at_that_time(tmp_path: Path) -> None:
    client, _ = make_client(tmp_path)
    later = int(time.time()) + 6 * 3600
    plan = client.get("/api/plan", params={"from": "A41", "to": "A32", "at": later}).json()
    assert plan["generated_at"] == later  # the trip leaves then
    assert all(not s["live"] for o in plan["options"] for s in o["steps"])  # live trains are for now
    next_month = int(time.time()) + 30 * 24 * 3600
    assert client.get("/api/plan", params={"from": "A41", "to": "A32", "at": next_month}).status_code == 422


def test_plan_shows_elevator_outages_where_you_get_on_and_off(api: tuple[TestClient, FakePusher]) -> None:
    client, _ = api
    plan = client.get("/api/plan", params={"from": "L08", "to": "L03"}).json()
    ride = next(s for s in plan["options"][0]["steps"] if s["kind"] == "ride")
    [lift] = ride["elevators"]
    assert lift["serving"] == "Street to Manhattan-bound platform"
    assert "Lorimer St" in lift["alternative"]
    assert ride["accessible"] == [True, True]


def test_plan_works_without_the_elevator_feed(tmp_path: Path) -> None:
    client, _ = make_client(tmp_path, fail=True)
    plan = client.get("/api/plan", params={"from": "L08", "to": "L03"})
    assert plan.status_code == 200
    ride = next(s for s in plan.json()["options"][0]["steps"] if s["kind"] == "ride")
    assert ride["elevators"] == [] and ride["accessible"] == []


def test_departures_near_a_point_and_at_a_station(api: tuple[TestClient, FakePusher]) -> None:
    client, _ = api
    near = client.get("/api/departures", params={"lat": 40.7175, "lon": -73.9566}).json()
    assert near["stations"][0]["id"] == "L08"  # Bedford Av is closest
    assert near["stations"][0]["walk_minutes"] >= 1
    jamaica = client.get("/api/departures", params={"station": "LI102"}).json()
    assert [s["id"] for s in jamaica["stations"]] == ["LI102"]
    for board in jamaica["stations"][0]["boards"]:
        # Live from the recorded feed while it's fresh, the timetable once it's old.
        assert board["mode"] == "lirr" and board["minutes"]
    assert client.get("/api/departures", params={"station": "NOPE"}).status_code == 404
    assert client.get("/api/departures").status_code == 422


def test_departures_near_a_spot_by_post_match(api: tuple[TestClient, FakePusher]) -> None:
    client, _ = api
    spot = {"lat": 40.7175, "lon": -73.9566}
    near = client.post("/api/departures/near", json=spot).json()
    assert [s["id"] for s in near["stations"]] == [
        s["id"] for s in client.get("/api/departures", params=spot).json()["stations"]
    ]
    assert near["bus_stops"]
    empty = client.post("/api/departures/near", json={"lat": 51.5, "lon": -0.1})  # no timetables there
    assert empty.status_code == 200 and empty.json()["stations"] == empty.json()["bus_stops"] == []


WHITE_PLAINS = {"lat": 41.0330, "lon": -73.7750}
GRAND_CENTRAL = {"to_lat": 40.7527, "to_lon": -73.9772}


def test_a_trip_from_outside_our_network(api: tuple[TestClient, FakePusher]) -> None:
    client, _ = api
    plan = client.post("/api/plan", json={**WHITE_PLAINS, **GRAND_CENTRAL, "to_label": "Grand Central"}).json()
    option = plan["options"][0]
    walk, ride, last = option["steps"]
    assert (walk["from_name"], walk["to_name"], last["to_name"]) == ("Your location", "White Plains", "Grand Central")
    assert (ride["label"], ride["agency"], ride["mode"]) == ("Harlem", "Metro-North Railroad", "other")
    assert ride["route"].startswith("x:") and ride["color"].startswith("#")
    assert ride["stops"][0]["name"] == "White Plains" and ride["stops"][-1]["name"] == "Grand Central"
    offsets = [s["offset_s"] for s in ride["stops"]]
    assert offsets == sorted(offsets) and offsets[-1] == pytest.approx(ride["minutes"] * 60, abs=60)
    # The clock adds up: now, the walk, the wait, the ride, the walk.
    assert option["arrive_at"] - plan["generated_at"] == pytest.approx(option["total_minutes"] * 60, abs=60)
    assert plan["timezone"] == "America/New_York"


def test_departures_outside_our_network(api: tuple[TestClient, FakePusher]) -> None:
    client, _ = api
    near = client.post("/api/departures/near", json=WHITE_PLAINS).json()
    station = near["stations"][0]
    assert station["name"] == "White Plains" and station["walk_minutes"] == 1
    assert {b["label"] for b in station["boards"]} == {"Harlem"}
    assert all(b["minutes"] == sorted(b["minutes"]) for b in station["boards"])
    # The same stop by its id, as a trip under way asks for it.
    again = client.get("/api/departures", params={"station": station["id"]}).json()
    assert again["stations"][0]["name"] == "White Plains"


def test_other_lines_near_you_join_our_own(api: tuple[TestClient, FakePusher], monkeypatch: pytest.MonkeyPatch) -> None:
    from app.anywhere import Anywhere, Boards
    from app.schemas import BoardOut, DepartureStationOut

    asked: list[frozenset[str]] = []

    async def near(_: Anywhere, lat: float, lon: float, now: int, skip: frozenset[str], far: bool) -> Boards:
        asked.append(skip)
        board = BoardOut(
            route="x:path", direction="N", toward="Hoboken", mode="other", minutes=[4], live=False, label="BLU"
        )
        return Boards(
            [DepartureStationOut(id="x:1", name="33rd St", lat=lat, lon=lon, walk_minutes=1, boards=[board])], []
        )

    monkeypatch.setattr(Anywhere, "near", near)
    client, _ = api
    near_you = client.post("/api/departures/near", json={"lat": 40.7175, "lon": -73.9566}).json()
    names = [x["name"] for x in near_you["stations"]]
    assert "33rd St" in names and "Bedford Av" in names
    assert near_you["bus_stops"]
    assert "Long Island Rail Road" in asked[0]  # ours come from our own feeds


def test_extras_stop_before_the_daily_limit(tmp_path: Path) -> None:
    from app.anywhere import PLANS_FOR_EXTRAS, Anywhere

    service = Anywhere(httpx.AsyncClient())
    assert service.has_room()
    service.day, service.asked = int(time.time() // 86400), PLANS_FOR_EXTRAS
    assert not service.has_room()
    service.day -= 1  # a new day
    assert service.has_room()


def test_no_way_through_and_no_answer_say_so(tmp_path: Path) -> None:
    client, _ = make_client(tmp_path)
    trip = {"lat": 6.52, "lon": 3.38, "to_lat": 6.60, "to_lon": 3.35}
    assert client.post("/api/plan", json=trip).status_code == 422
    down, _ = make_client(tmp_path, fail=True)
    assert down.post("/api/plan", json=trip).status_code == 503
    # Our own trips never wait on it.
    assert down.post("/api/plan", json={"from_station": "A41", "to_station": "A32"}).status_code == 200


def test_the_track_has_every_stop_at_an_even_count() -> None:
    from app.anywhere import track_of
    from app.schemas import PlanStopOut

    # East, then a bend north; the middle stop sits just off the corner.
    shape = encode([(41.0, -73.80), (41.0, -73.79), (41.0, -73.78), (41.01, -73.78), (41.03, -73.78)])
    spots = [(41.0, -73.80), (41.0005, -73.7801), (41.03, -73.78)]
    stops = [PlanStopOut(id=str(i), name="", lat=a, lon=b) for i, (a, b) in enumerate(spots)]
    track = track_of({"legGeometry": {"points": shape, "precision": 6}}, stops)
    assert track is not None and (len(track) - 1) % 2 == 0
    assert track[0] == (-73.80, 41.0) and track[len(track) // 2] == (-73.78, 41.0) and track[-1] == (-73.78, 41.03)
    elsewhere = [stops[0], PlanStopOut(id="x", name="", lat=41.2, lon=-73.5), stops[2]]
    assert track_of({"legGeometry": {"points": shape, "precision": 6}}, elsewhere) is None


def test_trips_we_cannot_guide_are_left_out() -> None:
    from app.anywhere import option_of

    data = json.loads((FIXTURES / "transitous.json").read_text())
    trip = data["plan"]["itineraries"][0]
    now = int(datetime.fromisoformat(trip["startTime"]).timestamp())
    assert option_of(trip, now, "a", "b") is not None
    ride = next(leg for leg in trip["legs"] if leg["mode"] != "WALK")
    ride["cancelled"] = True
    assert option_of(trip, now, "a", "b") is None
    ride["cancelled"] = False
    ride["mode"] = "AIRPLANE"
    assert option_of(trip, now, "a", "b") is None
    ride["mode"] = "REGIONAL_RAIL"
    assert option_of(trip, now + 600, "a", "b") is None  # it leaves before you can get there


def test_far_from_any_stop_the_closest_ones_show(api: tuple[TestClient, FakePusher]) -> None:
    client, _ = api
    # A New Hyde Park street with no stop within a 10-minute walk.
    d = client.post("/api/departures/near", json={"lat": 40.7571, "lon": -73.6790}).json()
    assert len(d["stations"]) == 1 and d["stations"][0]["walk_minutes"] > 10
    assert d["bus_stops"] and all(s["walk_minutes"] > 5 for s in d["bus_stops"])


def test_the_address_at_a_spot(tmp_path: Path) -> None:
    client, _ = make_client(tmp_path)
    # The recorded geocoder answers are for Barclays Center: there it's the address...
    assert client.post("/api/places/at", json={"lat": 40.6826, "lon": -73.9754}).json()["name"] == "Barclays Center"
    # ...but not for a spot miles away, which has no known address.
    assert client.post("/api/places/at", json={"lat": 40.80, "lon": -73.95}).json() is None
    down, _ = make_client(tmp_path, fail=True)
    assert down.post("/api/places/at", json={"lat": 40.6826, "lon": -73.9754}).json() is None


def test_live_buses_on_their_way_to_a_stop(tmp_path: Path) -> None:
    client, _ = make_client(tmp_path, bus_time_key="test-bus-key")
    near = client.post("/api/departures/near", json={"lat": 40.7175, "lon": -73.9566}).json()
    stop = next(s["code"] for s in near["bus_stops"] if any(b["route"] == "B62" for b in s["boards"]))
    [bus] = client.get("/api/buses/live", params={"stop": stop, "route": "B62"}).json()
    assert (bus["lat"], bus["lon"]) == (40.7201, -73.9549) and bus["minutes"] in (2, 3)
    assert client.get("/api/buses/live", params={"stop": stop, "route": "M1"}).json() == []
    assert client.get("/api/buses/live", params={"stop": "NOPE", "route": "B62"}).status_code == 404
    no_key, _ = make_client(tmp_path)
    assert no_key.get("/api/buses/live", params={"stop": stop, "route": "B62"}).json() == []


def test_trains_needs_a_subway_line(api: tuple[TestClient, FakePusher]) -> None:
    client, _ = api
    assert client.get("/api/trains", params={"routes": "L"}).json()["trains"] is not None
    assert client.get("/api/trains", params={"routes": "NOPE"}).status_code == 422


def test_walks_from_and_to_points_use_the_nearest_entrance(tmp_path: Path) -> None:
    client, _ = make_client(tmp_path)
    plan = client.get(
        "/api/plan", params={"lat": 40.7190, "lon": -73.9560, "to_lat": 40.7680, "to_lon": -73.9819}
    ).json()
    steps = plan["options"][0]["steps"]
    first, last = steps[0], steps[-1]
    assert first["kind"] == "walk" and first["entrance"]["kind"]
    assert last["kind"] == "walk" and last["entrance"] is not None
    transfers = [s for s in steps[1:-1] if s["kind"] == "walk"]
    assert all(s["entrance"] is None for s in transfers)


def test_bus_stops_near_a_point_come_from_the_schedule(api: tuple[TestClient, FakePusher]) -> None:
    client, _ = api
    d = client.get("/api/departures", params={"lat": 40.7175, "lon": -73.9566}).json()
    assert d["buses_enabled"] is False  # no Bus Time key: still the stops, from the schedule
    stops = d["bus_stops"]
    assert stops and all(s["code"].startswith("BS") for s in stops)
    routes = {b["route"] for s in stops for b in s["boards"]}
    assert "B62" in routes
    board = next(b for s in stops for b in s["boards"] if b["route"] == "B62")
    assert board["live"] is False and board["every_minutes"] and board["agency"] == "MTA"
    assert board["destination"] in {"Astoria", "Downtown Brooklyn"}
    walks = [s["walk_minutes"] for s in stops]
    assert walks == sorted(walks)  # nearest first


def test_bus_time_key_adds_live_minutes(tmp_path: Path) -> None:
    client, _ = make_client(tmp_path, bus_time_key="test-bus-key")
    d = client.get("/api/departures", params={"lat": 40.7175, "lon": -73.9566}).json()
    assert d["buses_enabled"] is True
    b62 = [b for s in d["bus_stops"] for b in s["boards"] if b["route"] == "B62"]
    assert any(b["live"] and b["minutes"][:2] in ([2, 13], [3, 14]) for b in b62)


def test_a_wrong_key_still_gives_the_schedule(tmp_path: Path) -> None:
    client, _ = make_client(tmp_path, bus_time_key="wrong")
    d = client.get("/api/departures", params={"lat": 40.7175, "lon": -73.9566}).json()
    assert d["stations"] and d["bus_stops"]
    assert not any(b["live"] for s in d["bus_stops"] for b in s["boards"])


def test_trips_take_buses_where_they_beat_the_train(api: tuple[TestClient, FakePusher]) -> None:
    client, _ = api
    noon = next_weekday_noon()
    # Red Hook, far from any subway, to Downtown Brooklyn: the B61.
    plan = client.get(
        "/api/plan",
        params={"lat": 40.6766, "lon": -74.0128, "to_lat": 40.6928, "to_lon": -73.9903, "at": noon},
    ).json()
    rides = [s for o in plan["options"] for s in o["steps"] if s["kind"] == "ride"]
    bus = next(s for s in rides if s["mode"] == "bus")
    assert bus["route"] == "B61" and bus["agency"] == "MTA" and bus["toward"]
    assert bus["stops"][0]["id"].startswith("BS") and len(bus["stops"]) >= 3


def test_nassau_trips_use_nice_buses_and_their_timetable(api: tuple[TestClient, FakePusher]) -> None:
    client, _ = api
    noon = next_weekday_noon()
    # Hempstead Transit Center to Roosevelt Field mall.
    plan = client.get(
        "/api/plan",
        params={"lat": 40.7062, "lon": -73.6187, "to_lat": 40.7383, "to_lon": -73.6131, "at": noon},
    ).json()
    first = next(s for s in plan["options"][0]["steps"] if s["kind"] == "ride")
    assert first["mode"] == "bus" and first["agency"] == "NICE"
    assert first["next_trains"]  # from NICE's timetable


def test_a_bus_stop_sheet_shows_its_buses(api: tuple[TestClient, FakePusher]) -> None:
    client, _ = api
    near = client.get("/api/departures", params={"lat": 40.7175, "lon": -73.9566}).json()
    stop = near["bus_stops"][0]["code"]
    d = client.get("/api/departures", params={"station": stop}).json()
    assert d["stations"] == []
    [only] = d["bus_stops"]
    assert only["code"] == stop and only["boards"] and only["walk_minutes"] is None


def next_weekday_noon() -> int:
    from zoneinfo import ZoneInfo

    day = datetime.now(ZoneInfo("America/New_York")).replace(hour=12, minute=0, second=0, microsecond=0)
    while True:
        day = day + timedelta(days=1)
        if day.weekday() < 5:
            return int(day.timestamp())

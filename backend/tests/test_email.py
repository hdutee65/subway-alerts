"""Email alerts: confirm first, then alerts by email too, and one link to stop them."""

from __future__ import annotations

import re
from collections.abc import Iterator
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient

from app.config import Settings
from app.email import EmailMessage
from app.main import create_app
from tests.test_api import ALERTS_TS, COMMUTE, FakePusher, at, mta_transport, register


class FakeMailer:
    app_url = "https://example.test/app/"

    def __init__(self, enabled: bool = True) -> None:
        self.enabled = enabled
        self.sent: list[EmailMessage] = []
        self.refuse = False

    def send(self, message: EmailMessage) -> bool:
        if self.refuse:
            return False
        self.sent.append(message)
        return True


def make(tmp_path: Path, enabled: bool = True) -> tuple[TestClient, FakeMailer]:
    settings = Settings(database_url=f"sqlite:///{tmp_path / 'test.db'}", run_poller=False, rate_limit_per_minute=1000)
    mailer = FakeMailer(enabled)
    app = create_app(
        settings, http=httpx.AsyncClient(transport=mta_transport(False)), pusher=FakePusher(), mailer=mailer
    )
    return TestClient(app), mailer


@pytest.fixture
def api(tmp_path: Path) -> Iterator[tuple[TestClient, FakeMailer]]:
    client, mailer = make(tmp_path)
    with client:
        yield client, mailer


def token_in(message: EmailMessage, action: str) -> str:
    found = re.search(rf"#settings\?{action}=([\w-]+)", message.text)
    assert found, message.text
    return found.group(1)


def confirmed(client: TestClient, mailer: FakeMailer, me: dict[str, str], address: str = "rider@example.com") -> None:
    assert client.put("/api/email", json={"address": address}, headers=me).status_code == 200
    token = token_in(mailer.sent[-1], "confirm")
    assert client.post("/api/email/confirm", json={"token": token}).json() == {"address": address, "confirmed": True}


def test_an_address_is_confirmed_before_anything_else_is_sent(api: tuple[TestClient, FakeMailer]) -> None:
    client, mailer = api
    me = register(client)
    assert client.get("/api/meta").json()["email_enabled"] is True
    assert client.get("/api/email", headers=me).json() is None

    answer = client.put("/api/email", json={"address": " rider@example.com "}, headers=me).json()
    assert answer == {"address": "rider@example.com", "confirmed": False}
    (message,) = mailer.sent
    assert message.to == "rider@example.com" and "Confirm" in message.subject
    assert message.text.count("https://example.test/app/#settings?confirm=") == 1

    token = token_in(message, "confirm")
    assert client.post("/api/email/confirm", json={"token": token}).json()["confirmed"] is True
    assert client.get("/api/email", headers=me).json() == {"address": "rider@example.com", "confirmed": True}
    # The link works once.
    assert client.post("/api/email/confirm", json={"token": token}).status_code == 404


def test_resending_waits_a_minute_and_bad_addresses_are_refused(api: tuple[TestClient, FakeMailer]) -> None:
    client, mailer = api
    me = register(client)
    assert client.put("/api/email", json={"address": "not an email"}, headers=me).status_code == 422
    assert client.put("/api/email", json={"address": "a@b.co"}, headers=me).status_code == 200
    assert client.put("/api/email", json={"address": "a@b.co"}, headers=me).status_code == 429
    assert len(mailer.sent) == 1
    assert client.put("/api/email", json={"address": "a@b.co"}).status_code == 401  # needs a device


def test_one_inbox_cant_be_flooded_from_many_devices(api: tuple[TestClient, FakeMailer]) -> None:
    client, mailer = api
    codes = [
        client.put("/api/email", json={"address": "Target@example.com"}, headers=register(client)).status_code
        for _ in range(5)
    ]
    assert codes == [200, 200, 200, 429, 429]
    assert len(mailer.sent) == 3


def test_alerts_go_by_email_even_without_push(api: tuple[TestClient, FakeMailer]) -> None:
    client, mailer = api
    me = register(client)
    client.post("/api/commutes", json=COMMUTE, headers=me)  # no push subscription at all
    poller = client.app.state.poller  # type: ignore[attr-defined]

    # Unconfirmed: nothing is sent.
    client.put("/api/email", json={"address": "rider@example.com"}, headers=me)
    assert client.portal.call(poller.run_once, at(ALERTS_TS)).sent == 0  # type: ignore[union-attr]

    token = token_in(mailer.sent[-1], "confirm")
    client.post("/api/email/confirm", json={"token": token})
    assert client.portal.call(poller.run_once, at(ALERTS_TS)).sent == 1  # type: ignore[union-attr]
    alert = mailer.sent[-1]
    assert alert.subject == "F train: Delays" and alert.text.startswith("Work: Uptown [F]")
    assert alert.unsubscribe_url and alert.unsubscribe_url in alert.text
    assert client.get("/api/notifications", headers=me).json()[0]["delivered"] == 1

    # One link stops them, without the device.
    stop = token_in(alert, "stop")
    assert client.post("/api/email/stop", json={"token": stop}).status_code == 204
    assert client.get("/api/email", headers=me).json() is None


def test_deleting_the_device_or_the_address_forgets_it(api: tuple[TestClient, FakeMailer]) -> None:
    client, mailer = api
    me = register(client)
    confirmed(client, mailer, me)
    assert client.delete("/api/email", headers=me).status_code == 204
    assert client.get("/api/email", headers=me).json() is None

    other = register(client)
    confirmed(client, mailer, other, "other@example.com")
    assert client.delete("/api/devices/me", headers=other).status_code == 204
    stop = token_in(mailer.sent[-1], "confirm")
    assert client.post("/api/email/confirm", json={"token": stop}).status_code == 404


def test_email_off_until_configured(tmp_path: Path) -> None:
    client, _ = make(tmp_path, enabled=False)
    me = register(client)
    assert client.get("/api/meta").json()["email_enabled"] is False
    assert client.put("/api/email", json={"address": "a@b.co"}, headers=me).status_code == 503


def test_a_refused_send_says_so(api: tuple[TestClient, FakeMailer]) -> None:
    client, mailer = api
    mailer.refuse = True
    me = register(client)
    assert client.put("/api/email", json={"address": "a@b.co"}, headers=me).status_code == 502


def test_resend_request_and_quiet_failures(monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture) -> None:
    from app import email

    calls: list[dict[str, object]] = []

    def fake_post(url: str, json: dict[str, object], headers: dict[str, str], timeout: float) -> httpx.Response:
        calls.append({"url": url, "json": json, "headers": headers})
        return httpx.Response(422 if json["to"] == ["bad@example.com"] else 200, json={"echo": json["to"]})

    monkeypatch.setattr(email.httpx, "post", fake_post)
    mailer = email.ResendMailer("re_test", "Subway Alerts <alerts@example.test>", "https://example.test/")
    msg = email.alert_message(mailer.app_url, "rider@example.com", "F train: Delays", "Work: slow", "stop-token")
    assert mailer.send(msg) is True
    sent = calls[0]
    assert sent["url"] == email.RESEND_URL
    assert sent["headers"] == {"Authorization": "Bearer re_test"}
    assert sent["json"]["headers"] == {"List-Unsubscribe": "<https://example.test/#settings?stop=stop-token>"}  # type: ignore[index]

    assert mailer.send(email.confirm_message(mailer.app_url, "bad@example.com", "t" * 30)) is False
    assert "bad@example.com" not in caplog.text  # addresses never reach the logs
    assert email.ResendMailer("", "", "https://x/").send(msg) is False  # not configured: nothing sent

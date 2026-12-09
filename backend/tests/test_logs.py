"""The JSON log formatter and the poll's structured log line."""

from __future__ import annotations

import json
import logging
import sys
from datetime import UTC, datetime

import pytest

from app.config import Settings
from app.logs import REDACTED, JsonFormatter, configure_logging
from app.poller import PollResult, log_poll


def record(msg: str = "hello %s", args: tuple[object, ...] = ("world",), **extra: object) -> logging.LogRecord:
    rec = logging.LogRecord("app.test", logging.WARNING, __file__, 1, msg, args, None)
    rec.__dict__.update(extra)  # what `extra=` does
    return rec


def test_one_json_object_per_line() -> None:
    line = JsonFormatter().format(record())
    assert "\n" not in line
    entry = json.loads(line)
    assert entry["level"] == "WARNING"
    assert entry["logger"] == "app.test"
    assert entry["message"] == "hello world"
    assert datetime.fromisoformat(entry["time"]).tzinfo is not None
    assert "exception" not in entry
    assert "args" not in entry and "msg" not in entry  # only the formatted message


def test_extra_fields_sit_next_to_the_message() -> None:
    when = datetime(2026, 12, 3, tzinfo=UTC)
    entry = json.loads(JsonFormatter().format(record(duration_ms=42, failed_routes=["A", "L"], at=when)))
    assert entry["duration_ms"] == 42
    assert entry["failed_routes"] == ["A", "L"]
    assert entry["at"] == str(when)  # not JSON-serialisable: written as text, never a crash


def test_exceptions_are_included_and_stay_on_one_line() -> None:
    try:
        raise ValueError("boom")
    except ValueError:
        rec = logging.LogRecord("app.test", logging.ERROR, __file__, 1, "poll crashed", None, sys.exc_info())
    line = JsonFormatter().format(rec)
    assert "\n" not in line
    entry = json.loads(line)
    assert entry["message"] == "poll crashed"
    assert "ValueError: boom" in entry["exception"]
    assert "Traceback" in entry["exception"]


def test_sensitive_extra_fields_are_redacted() -> None:
    line = JsonFormatter().format(
        record(
            endpoint="https://push.example.com/abc",
            p256dh="pubkey",
            auth="authsecret",
            token="device-token",
            lat=40.68,
            lon=-73.97,
        )
    )
    for secret in ("push.example.com", "pubkey", "authsecret", "device-token", "40.68", "-73.97"):
        assert secret not in line
    entry = json.loads(line)
    assert entry["endpoint"] == entry["token"] == entry["lat"] == REDACTED


def test_poll_line_has_counts_and_routes(caplog: pytest.LogCaptureFixture) -> None:
    result = PollResult(at="now", active_commutes=3, matches=2, sent=1, duration_ms=150)
    result.unavailable_routes = ["G"]
    result.errors = ["trip feeds unavailable for ['G']"]
    with caplog.at_level(logging.INFO, logger="app.poller"):
        log_poll(result)
    (rec,) = caplog.records
    assert rec.levelno == logging.WARNING  # feed failures stand out
    entry = json.loads(JsonFormatter().format(rec))
    assert entry["event"] == "poll"
    assert (entry["duration_ms"], entry["alerts_matched"], entry["pushes_sent"]) == (150, 2, 1)
    assert entry["failed_routes"] == ["G"]


def test_configure_logging_picks_the_format(capsys: pytest.CaptureFixture[str]) -> None:
    root = logging.getLogger()
    saved = root.handlers[:], root.level
    try:
        configure_logging("json")
        logging.getLogger("app.x").info("hi", extra={"n": 1})
        assert json.loads(capsys.readouterr().err) | {"time": None} == {
            "time": None,
            "level": "INFO",
            "logger": "app.x",
            "message": "hi",
            "n": 1,
        }
        configure_logging("text")
        logging.getLogger("app.x").info("hi")
        assert capsys.readouterr().err.strip().endswith("INFO app.x: hi")
    finally:
        root.handlers[:], root.level = saved[0], saved[1]


def test_log_format_setting(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("LOG_FORMAT", raising=False)
    assert Settings().log_format == "json"
    monkeypatch.setenv("LOG_FORMAT", "Text")
    assert Settings().log_format == "text"
    monkeypatch.setenv("LOG_FORMAT", "xml")
    with pytest.raises(ValueError, match="LOG_FORMAT"):
        Settings()

"""Settings read from environment variables (see .env.example)."""

from __future__ import annotations

import os
from dataclasses import dataclass, field


def _list(value: str) -> list[str]:
    return [v.strip() for v in value.split(",") if v.strip()]


@dataclass(frozen=True)
class Settings:
    database_url: str = field(default_factory=lambda: os.getenv("DATABASE_URL", "sqlite:///./subway_alerts.db"))
    # Origins allowed to call the API from a browser (the GitHub Pages site, the Vite dev server).
    cors_origins: list[str] = field(
        default_factory=lambda: _list(os.getenv("CORS_ORIGINS", "http://localhost:5173,http://127.0.0.1:5173"))
    )
    # Web push (VAPID) keys. Generate with `python scripts/generate_vapid.py`.
    vapid_public_key: str = field(default_factory=lambda: os.getenv("VAPID_PUBLIC_KEY", ""))
    vapid_private_key: str = field(default_factory=lambda: os.getenv("VAPID_PRIVATE_KEY", ""))
    vapid_subject: str = field(default_factory=lambda: os.getenv("VAPID_SUBJECT", "mailto:admin@example.com"))
    # Run the poller inside the web process. Turn off when an external cron hits /internal/poll.
    run_poller: bool = field(default_factory=lambda: os.getenv("RUN_POLLER", "true").lower() == "true")
    poll_seconds: int = field(default_factory=lambda: int(os.getenv("POLL_SECONDS", "60")))
    # Shared secret for POST /internal/poll. Empty disables the endpoint.
    poll_token: str = field(default_factory=lambda: os.getenv("POLL_TOKEN", ""))
    # Requests per minute per client IP for the public API.
    rate_limit_per_minute: int = field(default_factory=lambda: int(os.getenv("RATE_LIMIT_PER_MINUTE", "60")))
    # Only trust X-Forwarded-For when running behind a known proxy (Render, Fly).
    trust_proxy: bool = field(default_factory=lambda: os.getenv("TRUST_PROXY", "false").lower() == "true")
    # Free key for MTA Bus Time (register.developer.obanyc.com). Empty: no buses shown.
    bus_time_key: str = field(default_factory=lambda: os.getenv("MTA_BUS_TIME_KEY", ""), repr=False)
    # Email alerts through Resend (resend.com, free tier). Both empty: email is off.
    resend_api_key: str = field(default_factory=lambda: os.getenv("RESEND_API_KEY", ""), repr=False)
    email_from: str = field(default_factory=lambda: os.getenv("EMAIL_FROM", ""))
    # Where the app lives, for the links in emails.
    app_url: str = field(default_factory=lambda: os.getenv("APP_URL", "https://hdutee65.github.io/subway-alerts/"))
    # "json" (one JSON object per line, for log search on the host) or "text" (easier to read locally).
    log_format: str = field(default_factory=lambda: os.getenv("LOG_FORMAT", "json").strip().lower())
    # A trip feed the MTA hasn't updated for this long isn't live any more: use the schedule. 0: never.
    feed_max_age_s: int = field(default_factory=lambda: int(os.getenv("FEED_MAX_AGE_S", "600")))
    max_commutes_per_device: int = 10

    def __post_init__(self) -> None:
        if self.log_format not in ("json", "text"):
            raise ValueError(f"LOG_FORMAT must be json or text, not {self.log_format!r}")

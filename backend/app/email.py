"""Email alerts, for browsers that can't get push (a school laptop with notifications
locked down, an old Safari) or for anyone who'd rather have both.

Sent through Resend's HTTP API (free tier: 3,000 emails a month), only when an API key and a
sender are configured. Addresses are confirmed by a link before anything else is sent, every
alert carries a one-click unsubscribe link, and an address is never written to the logs.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import Protocol

import httpx

log = logging.getLogger(__name__)

RESEND_URL = "https://api.resend.com/emails"


@dataclass(frozen=True)
class EmailMessage:
    to: str
    subject: str
    text: str
    unsubscribe_url: str | None = None  # also sent as a List-Unsubscribe header


class Mailer(Protocol):
    enabled: bool
    app_url: str  # the app's address, for the links in an email

    def send(self, message: EmailMessage) -> bool:
        """True if the email service accepted it."""
        ...


class ResendMailer:
    def __init__(self, api_key: str, sender: str, app_url: str) -> None:
        self.api_key = api_key
        self.sender = sender
        self.app_url = app_url
        self.enabled = bool(api_key and sender)

    def send(self, message: EmailMessage) -> bool:
        if not self.enabled:
            return False
        body: dict[str, object] = {
            "from": self.sender,
            "to": [message.to],
            "subject": message.subject,
            "text": message.text,
        }
        if message.unsubscribe_url:
            body["headers"] = {"List-Unsubscribe": f"<{message.unsubscribe_url}>"}
        try:
            resp = httpx.post(RESEND_URL, json=body, headers={"Authorization": f"Bearer {self.api_key}"}, timeout=10)
        except httpx.HTTPError as exc:
            log.warning("email failed: %s", type(exc).__name__)
            return False
        if resp.status_code >= 300:
            log.warning("email refused (%s)", resp.status_code)  # the body can echo the address
            return False
        return True


def link(app_url: str, action: str, token: str) -> str:
    """A link into the app's Settings that confirms an address or stops the emails. The app
    then POSTs the token, so a mail scanner that opens links can't confirm or unsubscribe."""
    return f"{app_url.rstrip('/')}/#settings?{action}={token}"


def confirm_message(app_url: str, to: str, token: str) -> EmailMessage:
    return EmailMessage(
        to=to,
        subject="Confirm your email for Subway Alerts",
        text=(
            "Someone (hopefully you) asked for subway alerts at this address.\n\n"
            f"Confirm it here:\n{link(app_url, 'confirm', token)}\n\n"
            "If it wasn't you, ignore this email and nothing more will be sent."
        ),
    )


def alert_message(app_url: str, to: str, title: str, body: str, stop_token: str) -> EmailMessage:
    stop = link(app_url, "stop", stop_token)
    return EmailMessage(
        to=to,
        subject=title,
        text=f"{body}\n\nOpen the app: {app_url}\n\nStop these emails: {stop}",
        unsubscribe_url=stop,
    )

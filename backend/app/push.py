"""Send Web Push notifications (free, no third-party account needed).

The browser hands us a subscription (an endpoint URL at its push service plus keys).
We sign each request with our VAPID private key so the push service knows it is us, and
pywebpush encrypts the payload so only the subscribed browser can read it.
"""

from __future__ import annotations

import json
import logging
from dataclasses import dataclass
from typing import Protocol

from pywebpush import WebPushException, webpush

log = logging.getLogger(__name__)


@dataclass(frozen=True)
class PushMessage:
    title: str
    body: str
    url: str = "./"
    tag: str | None = None  # same tag replaces an older notification instead of stacking


class SubscriptionLike(Protocol):
    endpoint: str
    p256dh: str
    auth: str


class Pusher(Protocol):
    def send(self, sub: SubscriptionLike, message: PushMessage) -> bool | None:
        """True = delivered, False = failed this time, None = subscription is gone (delete it)."""
        ...


class WebPusher:
    def __init__(self, private_key: str, subject: str) -> None:
        self.private_key = private_key
        self.subject = subject

    def send(self, sub: SubscriptionLike, message: PushMessage) -> bool | None:
        if not self.private_key:
            log.warning("VAPID_PRIVATE_KEY not set; skipping push")
            return False
        try:
            webpush(
                subscription_info={"endpoint": sub.endpoint, "keys": {"p256dh": sub.p256dh, "auth": sub.auth}},
                data=json.dumps(message.__dict__),
                vapid_private_key=self.private_key,
                vapid_claims={"sub": self.subject},
                ttl=60 * 60,  # an alert older than an hour is no longer useful
                timeout=10,
            )
            return True
        except WebPushException as exc:
            status = exc.response.status_code if exc.response is not None else None
            if status in (404, 410):  # the user unsubscribed or reinstalled the browser
                return None
            log.warning("push failed (%s): %s", status, exc)
            return False

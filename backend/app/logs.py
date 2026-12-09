"""Logging setup: one JSON object per line in production, plain text for local dev.

Hosts like Vercel keep stdout as the log, one entry per line. JSON lines can be searched
and filtered by field (`level:error`, `sent > 0`) instead of grepped. Stdlib only.

Usage: `log.info("poll", extra={"duration_ms": 120, "sent": 2})` puts `duration_ms` and
`sent` next to `message` in the JSON object.
"""

from __future__ import annotations

import json
import logging
import sys
from datetime import UTC, datetime
from typing import Any

# Attributes every LogRecord has; anything else on a record came from `extra=`.
_RECORD_ATTRS = frozenset(vars(logging.LogRecord("", 0, "", 0, "", None, None))) | {"message", "asctime"}

# A safety net, not the main defence (the main one is never passing these at all): extra
# fields with these names are written as "[redacted]". Push endpoints and keys identify a
# browser, tokens are credentials, and a rider's location is the most personal thing here.
SENSITIVE = frozenset(
    {
        "endpoint",
        "p256dh",
        "auth",
        "keys",
        "token",
        "poll_token",
        "authorization",
        "x_poll_token",
        "key",
        "lat",
        "lon",
        "latitude",
        "longitude",
    }
)
REDACTED = "[redacted]"


class JsonFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        entry: dict[str, Any] = {
            "time": datetime.fromtimestamp(record.created, UTC).isoformat(timespec="milliseconds"),
            "level": record.levelname,
            "logger": record.name,
            "message": record.getMessage(),
        }
        for key, value in vars(record).items():
            if key in _RECORD_ATTRS or key.startswith("_"):
                continue
            entry[key] = REDACTED if key.lower() in SENSITIVE else value
        if record.exc_info:
            entry["exception"] = self.formatException(record.exc_info)
        elif record.exc_text:
            entry["exception"] = record.exc_text
        if record.stack_info:
            entry["stack"] = self.formatStack(record.stack_info)
        # default=str: a datetime or set in `extra` must never make logging itself fail.
        return json.dumps(entry, default=str, ensure_ascii=False)


def configure_logging(fmt: str, level: int = logging.INFO) -> None:
    """Replace the root logger's handlers with one stderr handler in the chosen format."""
    handler = logging.StreamHandler(sys.stderr)
    if fmt == "json":
        handler.setFormatter(JsonFormatter())
    else:
        handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s"))
    root = logging.getLogger()
    root.handlers[:] = [handler]
    root.setLevel(level)

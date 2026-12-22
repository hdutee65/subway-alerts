"""Database tables (SQLAlchemy 2.0 typed ORM). Works on SQLite locally and Postgres in production.

There are no user accounts. A browser registers as an anonymous *device* and gets a random
token; only a hash of that token is stored. No names, emails or IP addresses are kept.
"""

from __future__ import annotations

from datetime import UTC, date, datetime

from sqlalchemy import JSON, Date, DateTime, ForeignKey, Integer, String, Text, UniqueConstraint
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, relationship


def utcnow() -> datetime:
    return datetime.now(UTC)


def aware(when: datetime) -> datetime:
    """SQLite gives back naive datetimes (in UTC, as stored); treat them as UTC."""
    return when if when.tzinfo else when.replace(tzinfo=UTC)


class Base(DeclarativeBase):
    pass


class Device(Base):
    __tablename__ = "devices"

    id: Mapped[int] = mapped_column(primary_key=True)
    token_hash: Mapped[str] = mapped_column(String(64), unique=True, index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)

    commutes: Mapped[list[Commute]] = relationship(back_populates="device", cascade="all, delete-orphan")
    subscriptions: Mapped[list[PushSubscription]] = relationship(back_populates="device", cascade="all, delete-orphan")
    email: Mapped[EmailAddress | None] = relationship(back_populates="device", cascade="all, delete-orphan")


class PushSubscription(Base):
    """A browser's Web Push endpoint. The push service (Google, Mozilla, Apple) gives us the
    endpoint URL plus two keys used to encrypt the message so only that browser can read it."""

    __tablename__ = "push_subscriptions"

    id: Mapped[int] = mapped_column(primary_key=True)
    device_id: Mapped[int] = mapped_column(ForeignKey("devices.id", ondelete="CASCADE"), index=True)
    endpoint: Mapped[str] = mapped_column(Text, unique=True)
    p256dh: Mapped[str] = mapped_column(String(200))
    auth: Mapped[str] = mapped_column(String(100))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)

    device: Mapped[Device] = relationship(back_populates="subscriptions")


class EmailAddress(Base):
    """Where a device also wants its alerts by email. Nothing but the confirmation is sent
    until the link in it is opened. The confirm token is stored hashed, like device tokens;
    the stop token is kept as is, because every alert email carries it in its unsubscribe link,
    and all it can do is remove this address."""

    __tablename__ = "email_addresses"

    id: Mapped[int] = mapped_column(primary_key=True)
    device_id: Mapped[int] = mapped_column(ForeignKey("devices.id", ondelete="CASCADE"), unique=True)
    address: Mapped[str] = mapped_column(String(254))
    confirm_hash: Mapped[str | None] = mapped_column(String(64), unique=True, index=True)
    stop_token: Mapped[str] = mapped_column(String(64), unique=True, index=True)
    verified_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    sent_confirm_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)

    device: Mapped[Device] = relationship(back_populates="email")


class Commute(Base):
    __tablename__ = "commutes"

    id: Mapped[int] = mapped_column(primary_key=True)
    device_id: Mapped[int] = mapped_column(ForeignKey("devices.id", ondelete="CASCADE"), index=True)
    name: Mapped[str] = mapped_column(String(60))
    # [{"route": "F", "origin": "A41", "destination": "A32"}, ...]. A JSON column keeps a
    # multi-leg trip in one row; we never query inside it, so a separate table isn't needed.
    legs: Mapped[list[dict[str, str]]] = mapped_column(JSON)
    days_mask: Mapped[int] = mapped_column(Integer)  # bit 0 = Monday ... bit 6 = Sunday
    start_minute: Mapped[int] = mapped_column(Integer)  # minutes after midnight, NYC time
    end_minute: Mapped[int] = mapped_column(Integer)
    lead_minutes: Mapped[int] = mapped_column(Integer, default=15)
    gap_alerts: Mapped[bool] = mapped_column(default=True)
    enabled: Mapped[bool] = mapped_column(default=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)

    device: Mapped[Device] = relationship(back_populates="commutes")
    notifications: Mapped[list[Notification]] = relationship(back_populates="commute", cascade="all, delete-orphan")


class Notification(Base):
    """Every alert we decided to send. The unique (commute, dedupe_key) pair is what stops
    the poller from sending the same alert again a minute later."""

    __tablename__ = "notifications"
    __table_args__ = (UniqueConstraint("commute_id", "dedupe_key"),)

    id: Mapped[int] = mapped_column(primary_key=True)
    commute_id: Mapped[int] = mapped_column(ForeignKey("commutes.id", ondelete="CASCADE"), index=True)
    dedupe_key: Mapped[str] = mapped_column(String(200))
    kind: Mapped[str] = mapped_column(String(20))
    title: Mapped[str] = mapped_column(String(200))
    body: Mapped[str] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, index=True)
    delivered: Mapped[int] = mapped_column(Integer, default=0)  # how many it reached; -1 while being sent

    commute: Mapped[Commute] = relationship(back_populates="notifications")


class DailyVisits(Base):
    """Privacy-friendly visit counter: one number per day, nothing about who visited."""

    __tablename__ = "daily_visits"

    day: Mapped[date] = mapped_column(Date, primary_key=True)
    visits: Mapped[int] = mapped_column(Integer, default=0)


class PollerState(Base):
    """One row (id 1): when the last poll finished. Kept in the database, not in memory,
    because on serverless hosts the poll and the /health check run in different instances."""

    __tablename__ = "poller_state"

    id: Mapped[int] = mapped_column(primary_key=True)
    last_poll_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))

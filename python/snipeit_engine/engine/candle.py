"""
engine/candle.py - The one data shape the whole engine runs on.

A Candle is always a CLOSED candle: the engine is never handed a candle
that hasn't finished forming yet. This is the single invariant that keeps
the engine look-ahead-free: it has no concept of "the current,
still-forming candle" at all.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone


@dataclass(frozen=True, slots=True)
class Candle:
    timestamp: datetime  # UTC, tz-aware, the candle's OPEN time
    open: float
    high: float
    low: float
    close: float
    volume: float

    def __post_init__(self):
        if self.timestamp.tzinfo is None:
            object.__setattr__(self, "timestamp", self.timestamp.replace(tzinfo=timezone.utc))


TF_MINUTES = {
    "1m": 1, "3m": 3, "5m": 5, "15m": 15, "30m": 30,
    "1h": 60, "2h": 120, "4h": 240, "6h": 360, "8h": 480, "12h": 720,
    "1d": 1440, "3d": 4320, "1w": 10080,
}


def timeframe_minutes(tf: str) -> int:
    if tf not in TF_MINUTES:
        raise ValueError(f"Unknown timeframe '{tf}'")
    return TF_MINUTES[tf]


class HtfAggregator:
    """
    Builds higher-timeframe candles out of a stream of base-timeframe
    candles, incrementally, one base candle at a time - and hands back a
    completed HTF candle ONLY once it is actually closed (the base
    candle's own close time has reached or passed the HTF window's close
    time). This is the single mechanism that prevents a strategy from
    ever seeing an HTF indicator value computed on a still-forming HTF
    candle.

    Design choice, worth confirming deliberately: a base candle whose OWN
    close exactly coincides with the HTF candle's close sees that HTF
    candle as closed - the two events are treated as simultaneous, not
    one strictly after the other. Requiring the HTF candle to close
    strictly before the base candle's own close would throw away up to
    one whole base-candle-width of real, already-known information for no
    benefit.
    """

    def __init__(self, htf_minutes: int, base_minutes: int):
        if htf_minutes < base_minutes:
            raise ValueError("HTF timeframe must be >= base timeframe")
        self.htf_minutes = htf_minutes
        self.base_minutes = base_minutes
        self._bucket_start: datetime | None = None
        self._o = self._h = self._l = self._c = self._v = None

    def _bucket_floor(self, ts: datetime) -> datetime:
        epoch_min = int(ts.timestamp() // 60)
        floored = (epoch_min // self.htf_minutes) * self.htf_minutes
        return datetime.fromtimestamp(floored * 60, tz=timezone.utc)

    def push(self, candle: Candle) -> Candle | None:
        """
        Feed one base candle. Returns a completed HTF Candle the moment
        the base candle's own close reaches or passes the HTF bucket's
        close - i.e. at most once per HTF window, exactly when it should
        first become visible - or None if the HTF window is still open.
        """
        bucket = self._bucket_floor(candle.timestamp)
        if self._bucket_start is None or bucket != self._bucket_start:
            # Starting a new HTF bucket - the previous one, if any, is
            # abandoned without being flushed here; it was already flushed
            # the moment its own close was reached (see below), so this
            # only happens for the very first candle ever pushed.
            self._bucket_start = bucket
            self._o, self._h, self._l, self._c, self._v = (
                candle.open, candle.high, candle.low, candle.close, candle.volume,
            )
        else:
            self._h = max(self._h, candle.high)
            self._l = min(self._l, candle.low)
            self._c = candle.close
            self._v += candle.volume

        bucket_close = self._bucket_start + timedelta(minutes=self.htf_minutes)
        base_close = candle.timestamp + timedelta(minutes=self.base_minutes)
        if base_close >= bucket_close:
            closed = Candle(self._bucket_start, self._o, self._h, self._l, self._c, self._v)
            # Next push starts a fresh bucket even if the next base candle
            # still falls inside [bucket_close, ...) only by one tick - the
            # bucket identity check above (`bucket != self._bucket_start`)
            # handles that naturally since _bucket_floor moves forward.
            return closed
        return None

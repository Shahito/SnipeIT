"""
paper/bybit_feed.py - Polls Bybit via ccxt for closed candles and the
current ticker price. No order placement here - this module only reads
market data.

UNVERIFIED AGAINST A REAL BYBIT ACCOUNT. Written against ccxt's generic
exchange interface and Bybit's documented behavior, but never actually
run against bybit.com or a Bybit EU-restricted account - verify this
file works for your account type before trusting it with anything, paper
or otherwise. In particular:
  - Bybit's EU entity may require `options: {"defaultType": "spot"}` (or
    a different value) depending on which market you're trading - check
    what works for your account and adjust EXCHANGE_OPTIONS below.
  - Rate limits, auth requirements and available symbols can differ for
    EU-restricted accounts versus bybit.com - ccxt's `enableRateLimit`
    handles basic throttling, but a persistent rate-limit error means
    something about your account/region needs a different setting here.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

import ccxt

from snipeit_engine.engine.candle import Candle, timeframe_minutes

# Adjust if your Bybit account needs a different market type or region
# setting. "spot" is the common case for strategies written against spot
# OHLCV data (which is what SnipeIT backtests assume).
EXCHANGE_OPTIONS = {"defaultType": "spot"}


class BybitFeed:
    def __init__(self, pair: str, timeframe: str, api_key: str = "", api_secret: str = ""):
        self.pair = pair
        self.timeframe = timeframe
        self.tf_minutes = timeframe_minutes(timeframe)
        self.exchange = ccxt.bybit({
            "apiKey": api_key,
            "secret": api_secret,
            "enableRateLimit": True,
            "options": EXCHANGE_OPTIONS,
        })
        self._last_closed_ts: datetime | None = None

    def fetch_latest_closed_candle(self) -> Candle | None:
        """Returns the most recently CLOSED candle if it's new (not seen
        before), or None otherwise. Fetches a small window (a handful of
        candles) rather than just the last one, so a closed candle is
        never missed if this is polled a bit later than its close."""
        raw = self.exchange.fetch_ohlcv(self.pair, self.timeframe, limit=5)
        if not raw:
            return None

        now = datetime.now(timezone.utc)
        candidates = []
        for ts_ms, o, h, l, c, v in raw:
            ts = datetime.fromtimestamp(ts_ms / 1000, tz=timezone.utc)
            close_time = ts + timedelta(minutes=self.tf_minutes)
            if close_time <= now:  # only genuinely closed candles
                candidates.append((ts, o, h, l, c, v))
        if not candidates:
            return None

        candidates.sort(key=lambda row: row[0])
        ts, o, h, l, c, v = candidates[-1]
        if self._last_closed_ts is not None and ts <= self._last_closed_ts:
            return None  # already processed
        self._last_closed_ts = ts
        return Candle(ts, o, h, l, c, v)

    def fetch_current_price(self) -> float:
        """Last traded price - used for continuous SL/TP/TSL monitoring
        between candle closes."""
        ticker = self.exchange.fetch_ticker(self.pair)
        return float(ticker["last"])

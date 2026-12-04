"""
adapters/backtest/ltf_resolver.py - Resolves the true order of SL/TP/TSL
triggers inside one ambiguous base candle, using lower-timeframe (LTF)
historical OHLC data.

This lives under adapters/backtest/, not under engine/: ambiguity is an
artifact of only having OHLC bars to replay, not a core decision concern.

Tie-break rules, applied at the finest timeframe with full coverage of
the candle's window:
  1. A stop-out (SL/TSL) beats a TP within the same finest-available bar.
  2. Between SL and TSL within the same bar, the numerically higher level
     is struck first (the one fact a falling price guarantees).
  3. A level already in effect before a sub-bar opens, and gapped past by
     that sub-bar's open, fills at the open - never better than the level.
  4. If no timeframe finer than the base one has full coverage of the
     candle's window, resolve() reports resolved_at="none" and the caller
     must fall back to its own base-candle logic for that one candle.
"""

from __future__ import annotations

from datetime import datetime, timedelta

import pandas as pd

from snipeit_engine.worker.ohlcv_cache import get_ohlcv

_FALLBACK_TIMEFRAMES = [("1m", 1), ("5m", 5), ("15m", 15)]


class LtfResolver:
    def __init__(self, pair: str, exchange: str, base_minutes: int):
        self._pair = pair
        self._exchange = exchange
        self._base_minutes = base_minutes
        self._timeframes = [(tf, m) for tf, m in _FALLBACK_TIMEFRAMES if m < base_minutes]
        self._days: dict = {}

    def _day(self, timeframe: str, day: pd.Timestamp):
        key = (timeframe, day.strftime("%Y-%m-%d"))
        if key not in self._days:
            next_day = (day + pd.Timedelta(days=1)).strftime("%Y-%m-%d")
            fetched = get_ohlcv(self._pair, timeframe, key[1], next_day, self._exchange)
            self._days[key] = fetched if not fetched.empty else None
        return self._days[key]

    def _window(self, timeframe: str, start: pd.Timestamp, end: pd.Timestamp):
        frames = []
        day = start.normalize()
        while day < end:
            frame = self._day(timeframe, day)
            if frame is not None:
                frames.append(frame)
            day += pd.Timedelta(days=1)
        if not frames:
            return None
        window = pd.concat(frames, ignore_index=True).sort_values("timestamp")
        window = window[(window["timestamp"] >= start) & (window["timestamp"] < end)]
        return window if not window.empty else None

    def resolve(self, candle_open: datetime, sl_price, tp_price, tsl_pct, trailing_high) -> dict:
        """See the module docstring for the tie-break rules. Returns a
        dict with kind/exit_price/reason/trailing_high/resolved_at/
        seen_high/seen_low."""
        start = pd.Timestamp(candle_open).tz_localize(None)
        end = start + pd.Timedelta(minutes=self._base_minutes)

        for timeframe, tf_minutes in self._timeframes:
            window = self._window(timeframe, start, end)
            expected_bars = self._base_minutes // tf_minutes
            if window is None or len(window) < expected_bars:
                continue

            th = trailing_high
            seen_high, seen_low = float("-inf"), float("inf")
            for _, bar in window.iterrows():
                o, h, l = float(bar["open"]), float(bar["high"]), float(bar["low"])
                seen_high, seen_low = max(seen_high, h), min(seen_low, l)

                old_tsl_price = th * (1 - tsl_pct / 100) if tsl_pct is not None else None
                gapped = []
                if old_tsl_price is not None and o <= old_tsl_price:
                    gapped.append(("tsl", old_tsl_price))
                if sl_price is not None and o <= sl_price:
                    gapped.append(("risk", sl_price))
                if gapped:
                    reason, _ = max(gapped, key=lambda g: g[1])
                    return self._outcome(o, reason, th, timeframe, seen_high, seen_low, self._kind(reason))

                if tsl_pct is not None and h > th:
                    th = h
                tsl_price = th * (1 - tsl_pct / 100) if tsl_pct is not None else None

                tsl_hit = tsl_price is not None and l <= tsl_price
                sl_hit = sl_price is not None and l <= sl_price
                tp_hit = tp_price is not None and h >= tp_price

                stop_outs = []
                if tsl_hit:
                    stop_outs.append(("tsl", tsl_price))
                if sl_hit:
                    stop_outs.append(("risk", sl_price))
                if stop_outs:
                    reason, level = max(stop_outs, key=lambda s: s[1])
                    return self._outcome(level, reason, th, timeframe, seen_high, seen_low, self._kind(reason))
                if tp_hit:
                    return self._outcome(tp_price, "risk", th, timeframe, seen_high, seen_low, "tp")

            return self._outcome(None, None, th, timeframe, seen_high, seen_low)

        return self._outcome(None, None, trailing_high, "none", None, None)

    @staticmethod
    def _kind(reason: str) -> str:
        return "tsl" if reason == "tsl" else "sl"

    @staticmethod
    def _outcome(exit_price, reason, trailing_high, resolved_at, seen_high, seen_low, kind=None) -> dict:
        return {
            "kind": kind, "exit_price": exit_price, "reason": reason,
            "trailing_high": trailing_high, "resolved_at": resolved_at,
            "seen_high": seen_high, "seen_low": seen_low,
        }

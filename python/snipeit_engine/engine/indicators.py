"""
engine/indicators.py - Incremental technical indicators.

Each indicator is a small state machine: `.update(candle) -> float | None`,
called exactly once per CLOSED candle, in order, never out of order and
never twice for the same candle.
"""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass, field

from .candle import Candle

SOURCE_FIELD = {
    "CLOSE": "close", "VOLUME": "volume", "HIGH": "high", "LOW": "low", "OPEN": "open",
}


class Indicator:
    """Base interface every incremental indicator implements."""

    def update(self, candle: Candle) -> float | None:
        raise NotImplementedError


def _source_value(candle: Candle, source: str | None) -> float:
    field_name = SOURCE_FIELD.get(source, "close")
    return getattr(candle, field_name)


class Rsi(Indicator):
    """Wilder RSI: an exponential moving average of gains and of losses
    (alpha=1/period, equivalent to pandas' .ewm(adjust=False)), each
    updated candle by candle - no window, no re-scan of history."""

    def __init__(self, period: int = 14):
        self.period = period
        self.alpha = 1 / period
        self._prev_close: float | None = None
        self._avg_gain: float | None = None
        self._avg_loss: float | None = None

    def update(self, candle: Candle) -> float | None:
        close = candle.close
        if self._prev_close is None:
            self._prev_close = close
            return None
        delta = close - self._prev_close
        self._prev_close = close
        gain = max(delta, 0.0)
        loss = max(-delta, 0.0)
        if self._avg_gain is None:
            self._avg_gain, self._avg_loss = gain, loss
        else:
            self._avg_gain += self.alpha * (gain - self._avg_gain)
            self._avg_loss += self.alpha * (loss - self._avg_loss)
        if self._avg_loss == 0:
            return 100.0 if self._avg_gain > 0 else 50.0
        rs = self._avg_gain / self._avg_loss
        return 100 - (100 / (1 + rs))


class Ema(Indicator):
    def __init__(self, period: int = 20, source: str | None = None):
        self.period = period
        self.source = source
        self.alpha = 2 / (period + 1)
        self._value: float | None = None

    def update(self, candle: Candle) -> float | None:
        v = _source_value(candle, self.source)
        self._value = v if self._value is None else self._value + self.alpha * (v - self._value)
        return self._value


class Sma(Indicator):
    def __init__(self, period: int = 20, source: str | None = None):
        self.period = period
        self.source = source
        self._buf: deque = deque(maxlen=period)
        self._sum = 0.0

    def update(self, candle: Candle) -> float | None:
        v = _source_value(candle, self.source)
        if len(self._buf) == self.period:
            self._sum -= self._buf[0]
        self._buf.append(v)
        self._sum += v
        if len(self._buf) < self.period:
            return None
        return self._sum / self.period


class _MacdCore:
    """Shared computation behind MACD / MACD_SIGNAL / MACD_HIST - computed
    once per candle, exposed as three named outputs."""

    def __init__(self, fast: int = 12, slow: int = 26, signal: int = 9):
        self.fast = Ema(fast)
        self.slow = Ema(slow)
        self.signal_ema = Ema(signal)
        self.macd = self.signal = self.hist = None

    def update(self, candle: Candle) -> None:
        f = self.fast.update(candle)
        s = self.slow.update(candle)
        self.macd = f - s
        # The signal EMA is a plain EMA of the macd line, so it must
        # advance every candle, with no gating on whether fast/slow have
        # fully converged yet.
        sig_in = Candle(candle.timestamp, self.macd, self.macd, self.macd, self.macd, 0)
        self.signal = self.signal_ema.update(sig_in)
        self.hist = self.macd - self.signal


class Atr(Indicator):
    """Wilder ATR: EMA(alpha=1/period) of the true range."""

    def __init__(self, period: int = 14):
        self.period = period
        self.alpha = 1 / period
        self._prev_close: float | None = None
        self._atr: float | None = None

    def update(self, candle: Candle) -> float | None:
        if self._prev_close is None:
            tr = candle.high - candle.low
        else:
            tr = max(
                candle.high - candle.low,
                abs(candle.high - self._prev_close),
                abs(candle.low - self._prev_close),
            )
        self._prev_close = candle.close
        self._atr = tr if self._atr is None else self._atr + self.alpha * (tr - self._atr)
        return self._atr


class Bollinger(Indicator):
    """Mid/upper/lower - population std (ddof=0), matching TradingView's
    convention rather than pandas' default sample std (ddof=1)."""

    def __init__(self, period: int = 20, std_dev: float = 2.0):
        self.period = period
        self.std_dev = std_dev
        self._buf: deque = deque(maxlen=period)
        self.mid = self.upper = self.lower = None

    def update(self, candle: Candle) -> None:
        self._buf.append(candle.close)
        if len(self._buf) < self.period:
            self.mid = self.upper = self.lower = None
            return
        mean = sum(self._buf) / self.period
        var = sum((x - mean) ** 2 for x in self._buf) / self.period  # ddof=0
        std = var ** 0.5
        self.mid = mean
        self.upper = mean + self.std_dev * std
        self.lower = mean - self.std_dev * std


class StochRsi(Indicator):
    """Stochastic RSI with K/D smoothing - needs a rolling window of raw
    RSI values, `period` long, to compute the min/max for the stochastic
    transform."""

    def __init__(self, period: int = 14, smooth_k: int = 3, smooth_d: int = 3):
        self._rsi = Rsi(period)
        self._rsi_buf: deque = deque(maxlen=period)
        self._k_buf: deque = deque(maxlen=smooth_k)
        self._d_buf: deque = deque(maxlen=smooth_d)
        self.k = self.d = None

    def update(self, candle: Candle) -> None:
        rsi_val = self._rsi.update(candle)
        if rsi_val is None:
            self.k = self.d = None
            return
        self._rsi_buf.append(rsi_val)
        if len(self._rsi_buf) < self._rsi_buf.maxlen:
            self.k = self.d = None
            return
        lo, hi = min(self._rsi_buf), max(self._rsi_buf)
        stoch = 0.0 if hi == lo else (rsi_val - lo) / (hi - lo) * 100
        self._k_buf.append(stoch)
        if len(self._k_buf) < self._k_buf.maxlen:
            self.k = self.d = None
            return
        k = sum(self._k_buf) / len(self._k_buf)
        self._d_buf.append(k)
        self.k = k
        self.d = sum(self._d_buf) / len(self._d_buf) if len(self._d_buf) == self._d_buf.maxlen else None


class Vwap(Indicator):
    """Session VWAP, reset at UTC calendar-day boundaries (not cumulative
    since the start of the data)."""

    def __init__(self):
        self._day = None
        self._cum_pv = 0.0
        self._cum_vol = 0.0

    def update(self, candle: Candle) -> float | None:
        day = candle.timestamp.date()
        if day != self._day:
            self._day = day
            self._cum_pv = 0.0
            self._cum_vol = 0.0
        tp = (candle.high + candle.low + candle.close) / 3
        self._cum_pv += tp * candle.volume
        self._cum_vol += candle.volume
        if self._cum_vol == 0:
            return None
        return self._cum_pv / self._cum_vol


class PassThrough(Indicator):
    def __init__(self, field_name: str):
        self._field = field_name

    def update(self, candle: Candle) -> float | None:
        return getattr(candle, self._field)


@dataclass(frozen=True)
class IndicatorKey:
    """Identifies one indicator uniquely by (name, period, source,
    settings), used as a dict key to share one instance across every rule
    that references the same configuration."""
    name: str
    period: int | None = None
    source: str | None = None
    settings: tuple | None = None  # sorted (k, v) tuples, hashable


# MACD/Bollinger/StochRSI are *groups*: several named outputs computed off
# one shared, stateful core that must advance EXACTLY ONCE per candle no
# matter how many of its output lines a strategy's conditions reference
# (e.g. both MACD and MACD_SIGNAL). GROUP_OF maps a group member's name to
# the group key it belongs to; a plain (non-grouped) indicator is its own
# group of one.
GROUP_OF = {
    "MACD": "MACD", "MACD_SIGNAL": "MACD", "MACD_HIST": "MACD",
    "BB_MID": "BB", "BB_UPPER": "BB", "BB_LOWER": "BB",
    "STOCH_RSI_K": "STOCH_RSI", "STOCH_RSI_D": "STOCH_RSI",
}


def _group_key(ind_key: IndicatorKey) -> tuple:
    """Identifies the shared core a given output belongs to - same core
    for MACD/MACD_SIGNAL/MACD_HIST with the same period/settings, etc."""
    group = GROUP_OF.get(ind_key.name, ind_key.name)
    return (group, ind_key.period, ind_key.source, ind_key.settings)


def _build_core(ind_key: IndicatorKey):
    """Returns (core_object, advance_fn(candle), read_fn(output_name))."""
    name = ind_key.name
    settings = dict(ind_key.settings) if ind_key.settings else {}

    if name in ("RSI", "EMA", "SMA", "ATR", "VWAP") or name in SOURCE_FIELD:
        ind = make_indicator(ind_key)
        box = {"v": None}

        def advance(candle, _ind=ind, _box=box):
            _box["v"] = _ind.update(candle)

        def read(_output_name, _box=box):
            return _box["v"]

        return ind, advance, read

    if name in GROUP_OF:
        group = GROUP_OF[name]
        if group == "MACD":
            core = _MacdCore(settings.get("fast", 12), settings.get("slow", 26), settings.get("signal", 9))
            outputs = {"MACD": "macd", "MACD_SIGNAL": "signal", "MACD_HIST": "hist"}
        elif group == "BB":
            core = Bollinger(ind_key.period or 20, settings.get("std_dev", 2.0))
            outputs = {"BB_MID": "mid", "BB_UPPER": "upper", "BB_LOWER": "lower"}
        else:  # STOCH_RSI
            core = StochRsi(ind_key.period or 14, settings.get("smooth_k", 3), settings.get("smooth_d", 3))
            outputs = {"STOCH_RSI_K": "k", "STOCH_RSI_D": "d"}

        def advance(candle, _core=core):
            _core.update(candle)

        def read(output_name, _core=core, _outputs=outputs):
            return getattr(_core, _outputs[output_name])

        return core, advance, read

    raise ValueError(f"Unknown indicator '{name}'")


def make_indicator(key: IndicatorKey) -> Indicator:
    if key.name == "RSI":
        return Rsi(key.period or 14)
    if key.name == "EMA":
        return Ema(key.period or 20, key.source)
    if key.name == "SMA":
        return Sma(key.period or 20, key.source)
    if key.name == "ATR":
        return Atr(key.period or 14)
    if key.name == "VWAP":
        return Vwap()
    if key.name in SOURCE_FIELD:
        return PassThrough(SOURCE_FIELD[key.name])
    raise ValueError(f"'{key.name}' is a grouped indicator - use IndicatorManager")


class IndicatorManager:
    """
    Owns every indicator a strategy's conditions need on ONE timeframe,
    advances each underlying core exactly once per candle (shared cores
    for MACD/BB/STOCH_RSI group members included), and exposes current
    values by IndicatorKey. This is the only thing a condition evaluator
    talks to for indicator values - it never touches an Indicator
    instance directly.
    """

    def __init__(self, needed_keys: list[IndicatorKey]):
        self._advance_fns = {}  # group_key -> advance(candle)
        self._read_fns = {}     # group_key -> read(output_name)
        self._keys_by_group: dict[tuple, list[IndicatorKey]] = {}
        for k in needed_keys:
            gkey = _group_key(k)
            if gkey not in self._advance_fns:
                _core, advance, read = _build_core(k)
                self._advance_fns[gkey] = advance
                self._read_fns[gkey] = read
            self._keys_by_group.setdefault(gkey, []).append(k)
        self._values: dict[IndicatorKey, float | None] = {k: None for k in needed_keys}

    def update(self, candle: Candle) -> None:
        for gkey, advance in self._advance_fns.items():
            advance(candle)
            read = self._read_fns[gkey]
            for k in self._keys_by_group[gkey]:
                self._values[k] = read(k.name)

    def value(self, key: IndicatorKey) -> float | None:
        return self._values.get(key)

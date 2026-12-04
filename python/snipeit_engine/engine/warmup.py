"""
engine/warmup.py - How many candles of real history must be fed to a
StrategyEngine before the period you actually want decisions for, so that
every indicator has converged and every offset/lookback buffer is full.

The engine advances strictly candle by candle with no separate "trim"
step: an adapter simply starts calling on_candle() earlier than the
period it starts recording trades/equity for. Underestimating this number
can only ever mean "a value reads as not-yet-available" (the engine's
normal, safe fallback for not-enough-history-yet) - never a silently
wrong row offset.

Convergence factors: Wilder-smoothed indicators (RSI, ATR, StochRSI) use
an EWM with alpha=1/period, which converges much slower than a standard
EMA (alpha=2/(period+1)) - after k candles, (1-alpha)^k of the seed value
still lingers. A factor of 8 periods leaves e^-8 (~0.03%) of it; a lower
factor leaves a measurable, real error on the first simulated candles,
worse on higher timeframes.
"""

from __future__ import annotations

_WILDER_FACTOR = 8
_EMA_FACTOR = 4
_WILDER_INDICATORS = {"RSI", "ATR", "STOCH_RSI_K", "STOCH_RSI_D"}

_DEFAULT_PERIOD = {
    "RSI": 14, "ATR": 14, "EMA": 20, "SMA": 20, "BB_MID": 20, "BB_UPPER": 20,
    "BB_LOWER": 20, "STOCH_RSI_K": 14, "STOCH_RSI_D": 14,
}


def indicator_warmup(name: str, period: int | None, settings: tuple | None) -> int:
    settings_dict = dict(settings) if settings else {}
    if name in ("MACD", "MACD_SIGNAL", "MACD_HIST"):
        slow = settings_dict.get("slow", 26)
        signal = settings_dict.get("signal", 9)
        return _EMA_FACTOR * (slow + signal)
    if name in ("STOCH_RSI_K", "STOCH_RSI_D"):
        p = period or _DEFAULT_PERIOD[name]
        return _WILDER_FACTOR * p + 3 + 3
    if name in _WILDER_INDICATORS:
        p = period or _DEFAULT_PERIOD[name]
        return _WILDER_FACTOR * p
    if name == "EMA":
        p = period or _DEFAULT_PERIOD[name]
        return _EMA_FACTOR * p
    # SMA, Bollinger, VWAP, CLOSE/VOLUME/HIGH/LOW/OPEN: exact right after
    # `period` candles, no asymptotic tail.
    p = period or 1
    return 2 * p


def warmup_candles_for_refs(refs: list, base_timeframe_minutes: int) -> int:
    """`refs` is StrategyEngine's list of RefSpec (engine.conditions.RefSpec).
    Returns the number of BASE-timeframe candles to pre-feed so every ref -
    whatever timeframe it's actually on - has converged by the time real
    recording starts. An HTF ref's own convergence time (in its own candle
    size) is converted to base-candle units and rounded up."""
    from .candle import timeframe_minutes

    max_warmup_base_candles = 1
    for ref in refs:
        conv = indicator_warmup(ref.indicator, ref.period, ref.settings)
        tf_minutes = timeframe_minutes(ref.timeframe) if ref.timeframe else base_timeframe_minutes
        # +1 own-candle margin, converted to base-candle units, rounded up
        base_equiv = -(-(conv + 1) * tf_minutes // base_timeframe_minutes)  # ceil div
        max_warmup_base_candles = max(max_warmup_base_candles, base_equiv)
    return max_warmup_base_candles

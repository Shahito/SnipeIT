"""
engine/risk.py - SL/TP/TSL price levels and order-type classification.

Pure functions. No knowledge of fills, fees or ambiguity RESOLUTION here -
only "what are the levels" and "could more than one of them plausibly
have triggered within this candle's range". Resolving an ambiguity
(deciding what actually happened) needs finer historical data and is
handled in adapters/backtest/, not here.
"""

from __future__ import annotations

from dataclasses import dataclass

LEG_TYPES = {
    "sl": ("percent", "atr"),
    "tsl": ("percent", "atr"),
    "tp": ("percent", "atr", "r"),
}
LEG_ORDERS = {
    "sl": ("stop_market",),
    "tsl": ("stop_market",),
    "tp": ("limit", "market"),
    "signal": ("market",),
}
DEFAULT_ORDER = {"sl": "stop_market", "tsl": "stop_market", "tp": "limit", "signal": "market"}


@dataclass
class RiskConfig:
    sl_type: str | None = None   # "percent" | "atr"
    sl_val: float | None = None
    tp_type: str | None = None   # "percent" | "atr" | "r"
    tp_val: float | None = None
    tsl_type: str | None = None  # "percent" | "atr"
    tsl_val: float | None = None
    tp_order: str = "limit"      # "limit" | "market"
    needs_atr: bool = False

    def __post_init__(self):
        self.needs_atr = any(
            t == "atr" for t in (self.sl_type, self.tp_type, self.tsl_type)
        )


def stop_target_prices(
    entry_price: float,
    risk: RiskConfig,
    entry_atr: float | None,
    tsl_pct: float | None = None,
) -> tuple[float | None, float | None]:
    """SL/TP price levels, fixed relative to entry (and to entry_atr,
    which the caller must freeze at entry - see decision.py). `tsl_pct` is
    the trailing stop's OWN pct (already resolved from percent/atr at
    entry, see tsl_percent_at_entry below) - needed here only for tp
    type "r" when there is no fixed SL."""
    sl_price = None
    if risk.sl_val is not None:
        if risk.sl_type == "atr" and entry_atr:
            sl_price = entry_price - risk.sl_val * entry_atr
        else:
            sl_price = entry_price * (1 - risk.sl_val / 100)

    tp_price = None
    if risk.tp_val is not None:
        if risk.tp_type == "r":
            if sl_price is not None:
                dist = entry_price - sl_price
            elif tsl_pct is not None:
                dist = entry_price * tsl_pct / 100
            else:
                raise ValueError("A TP in R needs a stop loss or a trailing stop loss")
            tp_price = entry_price + risk.tp_val * dist
        elif risk.tp_type == "atr" and entry_atr:
            tp_price = entry_price + risk.tp_val * entry_atr
        else:
            tp_price = entry_price * (1 + risk.tp_val / 100)

    return sl_price, tp_price


def tsl_percent_at_entry(risk: RiskConfig, entry_atr: float | None, entry_price: float) -> float | None:
    """An ATR-based TSL is converted once, at entry, to a plain percent of
    the trailing high - it does not get recomputed from a later candle's
    ATR, same as the fixed SL/TP band."""
    if risk.tsl_val is None:
        return None
    if risk.tsl_type == "atr":
        return risk.tsl_val * entry_atr / entry_price * 100
    return risk.tsl_val


def detect_ambiguous_candle(
    low: float,
    high: float,
    sl_price: float | None,
    tp_price: float | None,
    tsl_pct: float | None,
    trailing_high: float,
    prev_highest_high: float,
    prev_lowest_low: float,
) -> tuple[bool, str | None]:
    """A base candle's high/low alone can't always tell which of several
    same-candle triggers happened first:
      - "tsl_pullback": this candle makes a new high AND the low pulls
        back through the TSL level raised off that new high - did the
        price reach the new high before or after falling through the
        stop?
      - "sl_tsl_conflict": both a fixed SL and a trailing stop could have
        triggered in the same candle - which one first?
      - "sl_tp_conflict": both the SL and the TP sit inside this candle's
        range - which was hit first?
      - "stop_new_high" / "tp_new_low": a stop-out (or TP) candle that
        also extends the running highest-high (or lowest-low) used for
        MAE/MFE - was that extreme reached before or after the exit?
    Returns (ambiguous, which case), for the adapter to resolve using
    finer historical data."""
    effective_high = max(high, trailing_high) if tsl_pct is not None else None
    tsl_price = effective_high * (1 - tsl_pct / 100) if effective_high is not None else None
    tsl_could_trigger = tsl_price is not None and low <= tsl_price
    sl_could_trigger = sl_price is not None and low <= sl_price
    tp_could_trigger = tp_price is not None and high >= tp_price

    if tsl_pct is not None and high > trailing_high and tsl_could_trigger:
        return True, "tsl_pullback"
    if tsl_could_trigger and sl_could_trigger:
        return True, "sl_tsl_conflict"
    if sl_could_trigger and tp_could_trigger:
        return True, "sl_tp_conflict"
    if (sl_could_trigger or tsl_could_trigger) and high > prev_highest_high:
        return True, "stop_new_high"
    if tp_could_trigger and low < prev_lowest_low:
        return True, "tp_new_low"
    return False, None


def leg_order_type(leg: str, risk: RiskConfig) -> str:
    if leg == "tp":
        return risk.tp_order
    return DEFAULT_ORDER[leg]

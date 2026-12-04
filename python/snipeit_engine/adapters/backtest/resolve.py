"""
adapters/backtest/resolve.py - Decides whether SL/TP/TSL closes an open
position THIS candle, and at what price. The PRICE-LEVEL part
(engine.resolve_risk) stays in the engine; only the RESOLUTION part (what
actually happened, which needs finer data or real observation) lives
here, adapter-side.
"""

from __future__ import annotations

from snipeit_engine.engine.decision import StrategyEngine, PositionSnapshot
from snipeit_engine.engine.candle import Candle


def resolve_exit(
    engine: StrategyEngine, position_id: str, candle: Candle, snapshot: PositionSnapshot,
    ltf_resolver, fill_open: float,
) -> tuple[float | None, str | None, str, str | None]:
    """Returns (exit_price, reason, resolution, kind). exit_price is None
    if nothing closed the position this candle. `resolution` is "base",
    or "1m"/"5m"/"15m" when the LTF resolver settled it at that
    timeframe ("none" from the resolver, meaning no finer timeframe fully
    covers the candle, is normalized back to "base")."""
    sl_price, tp_price, tsl_pct = snapshot.sl_price, snapshot.tp_price, snapshot.tsl_pct
    prev_hh, prev_ll = snapshot.prev_highest_high, snapshot.prev_lowest_low
    low, high = candle.low, candle.high

    exit_price, reason, resolution, kind = None, None, "base", None

    if snapshot.ambiguous and ltf_resolver is not None:
        outcome = ltf_resolver.resolve(candle.timestamp, sl_price, tp_price, tsl_pct, snapshot.trailing_high_before)
        exit_price, reason, kind = outcome["exit_price"], outcome["reason"], outcome["kind"]
        engine.set_trailing_high(position_id, outcome["trailing_high"])
        resolution = outcome["resolved_at"] if outcome["resolved_at"] != "none" else "base"
        if resolution != "base":
            # The engine's own top-of-candle range update used the FULL
            # base candle's high/low, which can include price action
            # after the real intra-candle trigger point - replace it with
            # what the LTF walk actually saw up to that point.
            engine_pos = engine.positions[position_id]
            engine_pos.highest_high = max(prev_hh, outcome["seen_high"])
            engine_pos.lowest_low = min(prev_ll, outcome["seen_low"])

    if resolution == "base":
        # Not ambiguous, or ambiguous with no fully-covering LTF data -
        # resolve from the base candle alone.
        effective_high = max(high, snapshot.trailing_high_before) if tsl_pct is not None else None
        if effective_high is not None:
            engine.set_trailing_high(position_id, effective_high)
        th = effective_high if effective_high is not None else snapshot.trailing_high_before
        tsl_price = th * (1 - tsl_pct / 100) if tsl_pct is not None else None

        stop_outs = []
        if tsl_price is not None and low <= tsl_price:
            stop_outs.append(("tsl", tsl_price))
        if sl_price is not None and low <= sl_price:
            stop_outs.append(("risk", sl_price))
        if stop_outs:
            reason, level = max(stop_outs, key=lambda s: s[1])
            kind = "tsl" if reason == "tsl" else "sl"
            exit_price = min(fill_open, level)  # gapped through -> fills at the open
            engine.positions[position_id].lowest_low = min(prev_ll, exit_price)
        elif tp_price is not None and high >= tp_price:
            exit_price, reason, kind = tp_price, "risk", "tp"
            engine.positions[position_id].highest_high = max(prev_hh, exit_price)

    return exit_price, reason, resolution, kind

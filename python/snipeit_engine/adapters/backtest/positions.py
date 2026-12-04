"""
adapters/backtest/positions.py - Capital/quantity/fee bookkeeping for
simulated positions, keyed by position_id so several can be open and
tracked independently at once.

This is adapter-only on purpose: the engine (engine/decision.py) tracks a
position's PRICE state (entry_price, trailing_high, highest_high,
lowest_low), while capital, quantity and fees - simulation-specific
bookkeeping - live here instead.

A position can be closed in one shot (close_position) or in slices
(close_fraction, e.g. taking partial profit while leaving the rest of the
position running) - both go through the same accounting path.
"""

from __future__ import annotations

from dataclasses import dataclass

from .broker import entry_fill_price


def sig(x: float, digits: int = 8) -> float:
    return float(f"{x:.{digits}g}")


@dataclass
class SimPosition:
    position_id: str
    entry_price: float
    qty: float
    allocated: float
    entry_date: str
    entry_atr: float | None
    tsl_pct: float | None


def open_position(
    trades: list, position_id: str,
    fill_open: float, high: float, low: float, date: str, capital: float,
    allocated_fraction: float, fee_taker: float, slippage: float,
    needs_atr: bool, entry_atr: float | None,
    tsl_type: str | None, tsl_val: float | None,
) -> tuple[SimPosition | None, float]:
    """Returns (position, new_capital), and on success records the "buy"
    trade. position is None (capital unchanged, nothing recorded) if the
    allocation is too small, or an ATR-based leg was requested but no
    valid ATR is available yet - a zero or negative ATR is treated the
    same as missing. `allocated_fraction` is this position's share of
    CURRENT capital, as configured by the strategy's position-size
    setting."""
    if needs_atr and (entry_atr is None or entry_atr <= 0):
        return None, capital
    allocated = capital * allocated_fraction
    if allocated < 1:
        return None, capital
    fill_price = entry_fill_price(fill_open, high, slippage)
    qty = allocated / fill_price
    tsl_pct = None
    if tsl_val is not None:
        tsl_pct = tsl_val if tsl_type == "percent" else tsl_val * entry_atr / fill_price * 100
    position = SimPosition(
        position_id=position_id, entry_price=fill_price, qty=qty, allocated=allocated,
        entry_date=date, entry_atr=entry_atr, tsl_pct=tsl_pct,
    )
    capital -= allocated * (1 + fee_taker)
    trades.append({
        "side": "buy", "date": position.entry_date, "price": sig(position.entry_price),
        "quantity": sig(position.qty), "value": sig(position.allocated), "pnl": None,
    })
    return position, capital


def mae(position: SimPosition, lowest_low: float) -> tuple[float, float | None]:
    mae_pct = round((lowest_low - position.entry_price) / position.entry_price * 100, 2)
    mae_atr = round((lowest_low - position.entry_price) / position.entry_atr, 2) if position.entry_atr else None
    return mae_pct, mae_atr


def mfe(position: SimPosition, highest_high: float) -> tuple[float, float | None]:
    mfe_pct = round((highest_high - position.entry_price) / position.entry_price * 100, 2)
    mfe_atr = round((highest_high - position.entry_price) / position.entry_atr, 2) if position.entry_atr else None
    return mfe_pct, mfe_atr


def close_fraction(
    trades: list, position: SimPosition, fraction: float, exit_price: float, exit_date: str, reason: str,
    capital: float, entry_fee: float, exit_fee: float,
    highest_high: float, lowest_low: float, resolution: str | None = None,
) -> tuple[SimPosition | None, float]:
    """Records a "sell" trade for `fraction` (0 < fraction <= 1) of the
    position's CURRENT qty and returns (remaining_position, new_capital).
    remaining_position is None once fraction has closed everything left
    (fraction=1.0, or a smaller fraction that happens to round the
    remainder to ~0) - the caller must then stop tracking this id. A
    partial close (fraction<1) keeps the same entry_price/entry_atr/
    tsl_pct for the remainder: the cost basis and risk levels of what's
    left don't change just because part of the position was taken off.

    MAE/MFE on the sell trade are computed against the position's full
    entry_price regardless of fraction, using the highest_high/lowest_low
    the caller passes in for the window since entry - the same figures
    every partial exit of the same original entry would report.

    This is the one place a position becomes a "sell" trade dict - used
    for signal exits, SL/TP/TSL exits, partial take-profits and the final
    forced liquidation alike, so those paths can't quietly drift apart
    from each other."""
    qty_closed = position.qty * fraction
    allocated_closed = position.allocated * fraction

    buy_fee = allocated_closed * entry_fee
    sell_fee = qty_closed * exit_price * exit_fee
    proceeds = qty_closed * exit_price - sell_fee
    net_entry = allocated_closed + buy_fee
    pnl_pct = round((proceeds - net_entry) / net_entry * 100, 2) if net_entry else 0.0

    mae_pct, mae_atr = mae(position, lowest_low)
    mfe_pct, mfe_atr = mfe(position, highest_high)
    sell_trade = {
        "side": "sell", "date": exit_date, "price": sig(exit_price),
        "quantity": sig(qty_closed), "value": sig(proceeds), "pnl": pnl_pct,
        "entryDate": position.entry_date, "entryPrice": sig(position.entry_price),
        "allocated": sig(allocated_closed), "reason": reason, "exitFee": exit_fee,
        "mae": mae_pct, "maeAtr": mae_atr, "mfe": mfe_pct, "mfeAtr": mfe_atr,
    }
    if resolution is not None:
        sell_trade["resolution"] = resolution
    trades.append(sell_trade)

    capital += proceeds
    remaining_qty = position.qty - qty_closed
    if fraction >= 1.0 or remaining_qty <= 0 or remaining_qty * exit_price < 1:
        return None, capital
    position.qty = remaining_qty
    position.allocated -= allocated_closed
    return position, capital


def close_position(
    trades: list, position: SimPosition, exit_price: float, exit_date: str, reason: str,
    capital: float, entry_fee: float, exit_fee: float,
    highest_high: float, lowest_low: float, resolution: str | None = None,
) -> float:
    """Closes the position entirely - a thin convenience wrapper around
    close_fraction(fraction=1.0) for the common full-exit case."""
    _, capital = close_fraction(
        trades, position, 1.0, exit_price, exit_date, reason,
        capital, entry_fee, exit_fee, highest_high, lowest_low, resolution,
    )
    return capital

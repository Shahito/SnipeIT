"""
adapters/backtest/broker.py - Simulates order fills against historical
OHLC.

Fill rules:
  - entries are always market: fills at the candle's open plus adverse
    slippage, capped at the candle's high (can't fill worse than the
    worst price actually printed)
  - "limit" exits (a resting TP) fill exactly at their own level and pay
    the maker fee - never better, never worse
  - "market"/"stop_market" exits pay adverse slippage and the taker fee,
    clamped to the candle's [low, high]
"""

from __future__ import annotations


def entry_fill_price(open_price: float, high: float, slippage: float) -> float:
    return min(open_price * (1 + slippage), high)


def exit_fill(order: str, level_price: float, slippage: float, low: float, high: float,
              fee_taker: float, fee_maker: float) -> tuple[float, float]:
    """Returns (fill_price, fee_rate)."""
    if order == "limit":
        return level_price, fee_maker
    return min(max(level_price * (1 - slippage), low), high), fee_taker

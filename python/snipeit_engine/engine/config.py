"""
engine/config.py - Parses a raw strategy JSON (exits / execution /
conditions / pair / timeframe / ...) into typed, validated objects the
rest of the engine uses.
"""

from __future__ import annotations

from dataclasses import dataclass

from .risk import RiskConfig, LEG_TYPES, LEG_ORDERS, DEFAULT_ORDER


@dataclass
class ExecutionConfig:
    risk: RiskConfig
    exit_orders: dict            # {"sl":..., "tsl":..., "tp":..., "signal":...}
    slippage: float              # fraction, e.g. 0.001 for 0.1%
    atr_period: int
    fee_taker: float             # fraction
    fee_maker: float             # fraction
    position_size: float         # fraction of current capital
    initial_capital: float
    pair: str
    timeframe: str
    exchange: str
    start_date: str
    end_date: str
    trading_hours: list


def parse_strategy(strategy: dict) -> ExecutionConfig:
    exits = strategy.get("exits") or {}
    execution = strategy.get("execution") or {}

    atr_period = int(exits.get("atrPeriod") or 14)
    legs = {}
    for key in ("sl", "tsl", "tp"):
        raw = exits.get(key) or {}
        enabled = bool(raw.get("enabled"))
        ltype = raw.get("type") or "percent"
        order = raw.get("order") or DEFAULT_ORDER[key]
        if key == "tp" and enabled and (raw.get("mode") or "fixed") != "fixed":
            raise ValueError("Trailing take profit is not supported by the engine yet")
        val = None
        if enabled:
            if ltype not in LEG_TYPES[key]:
                raise ValueError(f"Invalid {key} type: {ltype!r}")
            if order not in LEG_ORDERS[key]:
                raise ValueError(f"Unsupported order type for {key}: {order!r}")
            if raw.get("value") is None:
                raise ValueError(f"{key} is enabled but has no value")
            val = float(raw["value"])
            if val <= 0:
                raise ValueError(f"{key} value must be > 0")
        legs[key] = (val, ltype, order)

    if legs["tp"][1] == "r" and legs["tp"][0] is not None:
        if legs["sl"][0] is None and legs["tsl"][0] is None:
            raise ValueError("A TP in R needs a stop loss or a trailing stop loss")

    signal_order = (exits.get("signal") or {}).get("order") or DEFAULT_ORDER["signal"]
    if signal_order not in LEG_ORDERS["signal"]:
        raise ValueError(f"Unsupported order type for signal exit: {signal_order!r}")

    slippage_pct = float(execution.get("slippage") or 0.0)
    if slippage_pct < 0:
        raise ValueError("Slippage must be >= 0")

    risk = RiskConfig(
        sl_type=legs["sl"][1], sl_val=legs["sl"][0],
        tp_type=legs["tp"][1], tp_val=legs["tp"][0],
        tsl_type=legs["tsl"][1], tsl_val=legs["tsl"][0],
        tp_order=legs["tp"][2],
    )
    exit_orders = {"sl": legs["sl"][2], "tsl": legs["tsl"][2], "tp": legs["tp"][2], "signal": signal_order}

    return ExecutionConfig(
        risk=risk,
        exit_orders=exit_orders,
        slippage=slippage_pct / 100,
        atr_period=atr_period,
        fee_taker=float(strategy.get("feeTaker", 0.0)) / 100,
        fee_maker=float(strategy.get("feeMaker", 0.0)) / 100,
        position_size=float(strategy["positionSize"]) / 100,
        initial_capital=float(strategy["initialCapital"]),
        pair=strategy["pair"],
        timeframe=strategy["timeframe"],
        exchange=strategy.get("exchange", "binance"),
        start_date=strategy["startDate"],
        end_date=strategy["endDate"],
        trading_hours=strategy.get("tradingHours") or [],
    )

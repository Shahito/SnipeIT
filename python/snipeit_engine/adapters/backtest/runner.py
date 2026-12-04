"""
adapters/backtest/runner.py - The backtest adapter's main loop:
run_backtest(strategy) -> result dict, driven by the shared
StrategyEngine one candle at a time.

Everything here is specific to simulating fills against historical data:
fetching OHLCV with a warm-up margin, replaying it candle by candle,
simulating fills with slippage/fees, and (only when genuinely ambiguous)
asking the LTF resolver for finer historical data.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

from snipeit_engine.engine.candle import Candle, timeframe_minutes
from snipeit_engine.engine.config import parse_strategy
from snipeit_engine.engine.decision import StrategyEngine

from .data_source import fetch_candles
from .broker import exit_fill
from .positions import open_position, close_position, SimPosition
from .resolve import resolve_exit
from .ltf_resolver import LtfResolver
from .checks import (
    uses_cross_operator, validate_conditions, parse_trading_hours, trading_hours_gate,
    check_coverage, check_gaps, warn,
)
from snipeit_engine.worker.compute_results import build_result


def _date_only_utc(date_str: str) -> datetime:
    return datetime.strptime(date_str[:10], "%Y-%m-%d").replace(tzinfo=timezone.utc)


# A strategy's conditions express one entry rule set and one exit rule
# set, so this loop only ever opens one position at a time, under this
# fixed id.
DEFAULT_POSITION_ID = "p0"


def run_backtest(strategy: dict) -> dict:
    cfg = parse_strategy(strategy)
    conditions = strategy.get("conditions", {})
    entry_conds = conditions.get("entry", [])
    exit_conds = conditions.get("exit", [])
    validate_conditions(entry_conds, "entry")
    validate_conditions(exit_conds, "exit")

    tf_minutes = timeframe_minutes(cfg.timeframe)
    engine = StrategyEngine(cfg.timeframe, entry_conds, exit_conds, cfg.risk, cfg.atr_period)

    real_start = _date_only_utc(cfg.start_date)
    real_end = _date_only_utc(cfg.end_date) + timedelta(days=1)  # exclusive, inclusive of the last day
    warmup_n = engine.warmup_candles_needed()
    fetch_start = real_start - timedelta(minutes=tf_minutes * warmup_n)

    candles = fetch_candles(
        cfg.pair, cfg.timeframe, fetch_start.strftime("%Y-%m-%d"), real_end.strftime("%Y-%m-%d"), cfg.exchange,
    )
    if not candles:
        raise ValueError(f"No OHLCV data available for {cfg.pair} {cfg.timeframe} on {cfg.exchange}")

    warnings: list = []
    check_coverage(candles[0].timestamp, candles[-1].timestamp, tf_minutes, real_start, real_end, warnings)
    check_gaps([c.timestamp for c in candles], tf_minutes, cfg.timeframe, warnings)

    needs_ltf = cfg.risk.tsl_val is not None or (cfg.risk.sl_val is not None and cfg.risk.tp_val is not None)
    ltf_resolver = LtfResolver(cfg.pair, cfg.exchange, tf_minutes) if (needs_ltf and tf_minutes > 1) else None

    parsed_hours = parse_trading_hours(cfg.trading_hours)

    capital = cfg.initial_capital
    sim_positions: dict[str, SimPosition] = {}
    trades: list = []
    equity_dates: list = []
    equity_raw: list = []
    sim_ts: list = []
    sim_close: list = []

    pending_entry = False
    pending_exit = False
    entry_uses_cross = uses_cross_operator(entry_conds)
    exit_uses_cross = uses_cross_operator(exit_conds)
    dropped_cross_entry_warned = False
    dropped_cross_exit_warned = False

    for candle in candles:
        step = engine.advance(candle)  # always advance, warmup or not
        if candle.timestamp < real_start:
            continue  # still warming up - build state, no trading yet

        date = str(candle.timestamp)
        fill_price = candle.open
        can_buy, can_sell = trading_hours_gate(candle.timestamp, parsed_hours)

        pos_id = DEFAULT_POSITION_ID

        # --- execute orders decided on the previous candle, at this candle's open ---
        if pending_entry and pos_id not in sim_positions:
            if can_buy:
                sim_position, capital = open_position(
                    trades, pos_id,
                    fill_price, candle.high, candle.low, date, capital,
                    cfg.position_size, cfg.fee_taker, cfg.slippage,
                    cfg.risk.needs_atr, step.atr_prev, cfg.risk.tsl_type, cfg.risk.tsl_val,
                )
                if sim_position is not None:
                    sim_positions[pos_id] = sim_position
                    engine.open_position(pos_id, candle, sim_position.entry_price, sim_position.entry_atr)
            elif entry_uses_cross and not dropped_cross_entry_warned:
                warn(warnings, "warning", "cross_entry_dropped",
                     f"{date}: a cross_above/cross_below entry signal was blocked by trading "
                     f"hours and dropped - since a cross doesn't repeat on the next candle, "
                     f"this entry is lost", date=date)
                dropped_cross_entry_warned = True
            pending_entry = False

        if pending_exit and pos_id in sim_positions:
            if can_sell:
                sim_position = sim_positions[pos_id]
                sig_price, sig_fee = exit_fill(
                    cfg.exit_orders["signal"], fill_price, cfg.slippage, candle.low, candle.high,
                    cfg.fee_taker, cfg.fee_maker,
                )
                # Signal exits fill at the open - nothing after that point
                # in this candle belongs to the trade's MAE/MFE. pending_exit
                # and pending_entry can never both be true for the same
                # candle and id (one requires that position already open
                # going into it, the other requires it flat), so this
                # position's highest_high/lowest_low here are still
                # exactly what they were at the end of the PREVIOUS
                # candle, not yet touched by resolve_risk() for this
                # candle (that only happens below, for the case where the
                # position is still open).
                engine_pos = engine.positions[pos_id]
                capital = close_position(
                    trades, sim_position, sig_price, date, "signal", capital,
                    cfg.fee_taker, sig_fee, engine_pos.highest_high, engine_pos.lowest_low,
                )
                engine.close_position(pos_id)
                del sim_positions[pos_id]
            else:
                if exit_uses_cross and not dropped_cross_exit_warned:
                    warn(warnings, "important", "cross_exit_dropped",
                         f"{date}: a cross_above/cross_below exit signal was blocked by trading "
                         f"hours and dropped - since a cross doesn't repeat on the next candle, "
                         f"this position may end up held until the end of the backtest", date=date)
                    dropped_cross_exit_warned = True
            pending_exit = False

        # --- resolve this candle's risk / detect new signals ---
        if pos_id not in sim_positions:
            if entry_conds and step.entry_signal:
                pending_entry = True
        else:
            sim_position = sim_positions[pos_id]
            freshly_opened_this_candle = sim_position.entry_date == date
            snapshot = engine.resolve_risk(pos_id, candle, freshly_opened_this_candle)
            exit_price, reason, resolution, kind = resolve_exit(
                engine, pos_id, candle, snapshot, ltf_resolver, fill_price,
            )
            if exit_price is not None:
                exit_price, exit_fee = exit_fill(
                    cfg.exit_orders[kind], exit_price, cfg.slippage, candle.low, candle.high,
                    cfg.fee_taker, cfg.fee_maker,
                )
                engine_pos = engine.positions[pos_id]
                capital = close_position(
                    trades, sim_position, exit_price, date, reason, capital,
                    cfg.fee_taker, exit_fee, engine_pos.highest_high, engine_pos.lowest_low,
                    resolution=resolution,
                )
                engine.close_position(pos_id)
                del sim_positions[pos_id]
                if entry_conds and step.entry_signal:
                    pending_entry = True  # same-candle re-entry, like a signal exit would allow
            elif exit_conds and step.exit_signal:
                pending_exit = True

        open_qty_value = sum(p.qty * candle.close for p in sim_positions.values())
        current_equity = capital + open_qty_value
        equity_dates.append(date)
        equity_raw.append(current_equity)
        sim_ts.append(candle.timestamp)
        sim_close.append(candle.close)

    last_candle = candles[-1]
    last_price, last_date = last_candle.close, str(last_candle.timestamp)
    for pos_id, sim_position in list(sim_positions.items()):
        engine_pos = engine.positions[pos_id]
        capital = close_position(
            trades, sim_position, last_price, last_date, "end", capital,
            cfg.fee_taker, cfg.fee_taker, engine_pos.highest_high, engine_pos.lowest_low,
        )

    import numpy as np
    equity_rounded = np.round(np.array(equity_raw, dtype=np.float64), 2 if cfg.initial_capital >= 100 else 8)
    ts_arr = np.array([t.replace(tzinfo=None) for t in sim_ts], dtype="datetime64[ns]")
    close_arr = np.array(sim_close, dtype=float)

    result = build_result(
        trades=trades, equity_dates=equity_dates, equity_raw=equity_rounded,
        ts_arr=ts_arr, close_arr=close_arr,
        initial_capital=cfg.initial_capital, final_capital=capital,
        start_date=cfg.start_date, end_date=cfg.end_date, tf_minutes=tf_minutes,
    )
    if warnings:
        result["warnings"] = warnings
    return result

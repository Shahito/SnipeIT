"""
paper/trader.py - PaperTrader: given a strategy and a data feed, decides
what a paper account would do - simulated fills, no real orders, no real
money. Takes the exact same strategy JSON shape as a backtest (see
engine/config.py), so a strategy can move from backtest to paper trading
without translation.

PaperTrader owns no loop and no clock of its own - on_new_candle() and
on_price_tick() are called by whatever drives it (see run_rsi_paper.py
for a minimal example), the same way adapters/backtest/runner.py's
run_backtest() is called once per job by something else rather than
polling for work itself. This keeps PaperTrader usable from a simple
script today and from a more capable supervisor (several strategies at
once, crash recovery, persistence) later, without changing this file.

Two things are meant to run on different clocks, reflecting how a real
system would actually need to watch the market:
  - Entry/exit SIGNALS are evaluated once per newly closed candle, with
    the same one-candle delay as the backtest engine - a signal detected
    at a candle's close is acted on starting the next candle.
  - Stop-loss/take-profit/trailing-stop are checked on every price poll
    (by default every few seconds), not just once per candle - this is
    the live-appropriate equivalent of the backtest's intra-candle
    ambiguity resolution: there's no ambiguity to resolve here, because
    polling frequently enough means the price crossing is observed
    directly, not inferred after the fact from a candle's OHLC range.

UNVERIFIED AGAINST A REAL BYBIT ACCOUNT - see bybit_feed.py's docstring.
This has been exercised with a mocked feed (see paper/test_trader_mock.py)
to check the logic itself, not against real market data or real network
conditions (disconnects, stale ticker data, partial API responses, etc.)
"""

from __future__ import annotations

from dataclasses import dataclass, field

from snipeit_engine.engine.candle import Candle
from snipeit_engine.engine.config import parse_strategy
from snipeit_engine.engine.decision import StrategyEngine
from snipeit_engine.engine.risk import stop_target_prices, tsl_percent_at_entry, leg_order_type
from snipeit_engine.adapters.backtest.positions import (
    SimPosition, open_position as sim_open_position, close_position as sim_close_position,
)

POSITION_ID = "p0"


@dataclass
class PaperTraderConfig:
    candle_poll_seconds: int = 30
    price_poll_seconds: int = 5
    paper_slippage: float = 0.0005  # 0.05% - a rough estimate, not a real fill


class PaperTrader:
    def __init__(self, strategy: dict, feed, config: PaperTraderConfig | None = None, log=print):
        self.cfg = parse_strategy(strategy)
        self.conditions = strategy.get("conditions", {})
        self.feed = feed
        self.paper_cfg = config or PaperTraderConfig()
        self.log = log

        self.engine = StrategyEngine(
            self.cfg.timeframe, self.conditions.get("entry", []), self.conditions.get("exit", []),
            self.cfg.risk, self.cfg.atr_period,
        )
        self.capital = self.cfg.initial_capital
        self.trades: list = []
        self.sim_position: SimPosition | None = None
        self.pending_entry = False
        self.pending_exit = False
        self._last_candle: Candle | None = None

    # --- one tick of each clock - call these in a loop from run() ---

    def on_new_candle(self, candle: Candle) -> None:
        step = self.engine.advance(candle)
        self._last_candle = candle

        if self.pending_entry and self.sim_position is None:
            self._paper_enter(candle, step.atr_prev)
            self.pending_entry = False
        if self.pending_exit and self.sim_position is not None:
            self._paper_exit(candle.open, "signal")
            self.pending_exit = False

        if self.sim_position is None:
            if self.conditions.get("entry") and step.entry_signal:
                self.pending_entry = True
        else:
            freshly_opened = self.sim_position.entry_date == str(candle.timestamp)
            self.engine.resolve_risk(POSITION_ID, candle, freshly_opened)
            if self.conditions.get("exit") and step.exit_signal:
                self.pending_exit = True

        self.log(f"[{candle.timestamp}] candle close={candle.close} "
                  f"position={'open' if self.sim_position else 'flat'}")

    def on_price_tick(self, price: float) -> None:
        """Continuous SL/TP/TSL check - the live-appropriate replacement
        for the backtest's per-candle ambiguity resolution: at this
        poll frequency, a level crossing is observed directly, not
        inferred from a candle's high/low after the fact."""
        if self.sim_position is None:
            return
        p = self.engine.positions.get(POSITION_ID)
        if p is None:
            return

        if price > p.trailing_high:
            self.engine.set_trailing_high(POSITION_ID, price)
            p = self.engine.positions[POSITION_ID]

        tsl_pct = tsl_percent_at_entry(p.risk, p.entry_atr, p.entry_price) if p.risk.tsl_val is not None else None
        sl_price, tp_price = stop_target_prices(p.entry_price, p.risk, p.entry_atr, tsl_pct)
        tsl_price = p.trailing_high * (1 - tsl_pct / 100) if tsl_pct is not None else None

        if sl_price is not None and price <= sl_price:
            self._paper_exit(price, "risk", kind="sl")
        elif tsl_price is not None and price <= tsl_price:
            self._paper_exit(price, "risk", kind="tsl")
        elif tp_price is not None and price >= tp_price:
            self._paper_exit(price, "risk", kind="tp")

    # --- paper fills - no real orders, reuses the same accounting the
    # backtest uses so results stay comparable ---

    def _paper_enter(self, candle: Candle, atr_prev: float | None) -> None:
        position, self.capital = sim_open_position(
            self.trades, POSITION_ID,
            candle.open, candle.high, candle.low, str(candle.timestamp), self.capital,
            self.cfg.position_size, self.cfg.fee_taker, self.paper_cfg.paper_slippage,
            self.cfg.risk.needs_atr, atr_prev, self.cfg.risk.tsl_type, self.cfg.risk.tsl_val,
        )
        if position is None:
            self.log("Entry signal fired but allocation was rejected (too small or missing ATR)")
            return
        self.sim_position = position
        self.engine.open_position(POSITION_ID, candle, position.entry_price, position.entry_atr)
        self.log(f"PAPER ENTRY at {position.entry_price} qty={position.qty:.6f}")

    def _paper_exit(self, price: float, reason: str, kind: str = "signal") -> None:
        if self.sim_position is None:
            return
        p = self.engine.positions.get(POSITION_ID)
        hh = p.highest_high if p else price
        ll = p.lowest_low if p else price
        order = leg_order_type(kind, self.sim_position_risk()) if kind != "signal" else "market"
        fee = self.cfg.fee_maker if order == "limit" else self.cfg.fee_taker
        self.capital = sim_close_position(
            self.trades, self.sim_position, price, str(self._last_candle.timestamp if self._last_candle else ""),
            reason, self.capital, self.cfg.fee_taker, fee, hh, ll,
        )
        self.log(f"PAPER EXIT ({reason}/{kind}) at {price} - capital now {self.capital:.2f}")
        self.engine.close_position(POSITION_ID)
        self.sim_position = None

    def sim_position_risk(self):
        p = self.engine.positions.get(POSITION_ID)
        return p.risk if p else self.cfg.risk

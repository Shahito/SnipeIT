"""
Exercises PaperTrader's logic (entry on signal, continuous SL/TP/TSL
monitoring, exit) against a scripted, in-memory feed - no network, no
real Bybit account needed. This checks the wiring is correct; it does
NOT check anything about real ccxt/Bybit behavior (auth, rate limits,
API shape) - see bybit_feed.py's docstring for what's still unverified.
"""
import sys
import os

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from datetime import datetime, timedelta, timezone

from snipeit_engine.engine.candle import Candle
from paper.trader import PaperTrader, PaperTraderConfig


class ScriptedFeed:
    """Returns candles and prices from fixed lists, advancing one step
    each time either method is called - lets a test script an exact
    sequence of events without any timing/network dependency."""

    def __init__(self, candles: list[Candle], price_ticks: dict[int, list[float]]):
        self._candles = list(candles)
        self._candle_idx = 0
        self._price_ticks = price_ticks  # candle_idx -> list of prices to feed before the next candle
        self._tick_idx = 0

    def fetch_latest_closed_candle(self):
        if self._candle_idx >= len(self._candles):
            return None
        c = self._candles[self._candle_idx]
        self._candle_idx += 1
        self._tick_idx = 0
        return c

    def fetch_current_price(self):
        ticks = self._price_ticks.get(self._candle_idx - 1, [])
        if self._tick_idx < len(ticks):
            price = ticks[self._tick_idx]
            self._tick_idx += 1
            return price
        return self._candles[self._candle_idx - 1].close if self._candle_idx else 100.0


ts0 = datetime(2024, 1, 1, tzinfo=timezone.utc)


def candle(i, o, h, l, c):
    return Candle(ts0 + timedelta(hours=i), o, h, l, c, 100)


# Strategy: RSI(14) < 30 entry / > 70 exit, with a 5% TSL. We don't need
# RSI to actually move for this test - we drive entry/exit directly via
# pending flags on a trivially-always-true condition instead, to isolate
# the fill/monitoring logic from indicator convergence.
strategy = {
    "pair": "TEST/USDT", "timeframe": "1h", "startDate": "2024-01-01", "endDate": "2024-01-02",
    "initialCapital": 10000, "positionSize": 50, "feeTaker": 0.1, "feeMaker": 0.05,
    "exchange": "bybit",
    "exits": {"tsl": {"enabled": True, "type": "percent", "value": 5}},
    "execution": {"slippage": 0},
    "conditions": {
        "entry": [{"indicator": "CLOSE", "operator": ">", "value": 0}],  # always true
        "exit": [],
    },
}

candles = [candle(i, 100, 100, 100, 100) for i in range(3)]
feed = ScriptedFeed(candles, price_ticks={})
logs = []
trader = PaperTrader(strategy, feed, PaperTraderConfig(), log=logs.append)

# Candle 0: entry signal detected (CLOSE>0 always true), nothing opens yet.
trader.on_new_candle(feed.fetch_latest_closed_candle())
assert trader.sim_position is None, "should not open on the same candle the signal fired"

# Candle 1: pending entry executes at this candle's open.
trader.on_new_candle(feed.fetch_latest_closed_candle())
assert trader.sim_position is not None, "should have opened on the candle after the signal"
entry_price = trader.sim_position.entry_price
print(f"Entered at {entry_price}")

# Price rises, trailing high follows, then price falls through the TSL.
trader.on_price_tick(110.0)
p = trader.engine.positions["p0"]
assert p.trailing_high == 110.0, f"trailing high should follow price up, got {p.trailing_high}"

trader.on_price_tick(106.0)  # 110 * 0.95 = 104.5 -> 106 is still above it, should NOT trigger yet
assert trader.sim_position is not None, "106 is still above the 5% TSL off 110 (104.5) - should still be open"

trader.on_price_tick(104.0)  # below 104.5 -> should trigger
assert trader.sim_position is None, "price fell through the trailing stop - position should be closed"

sell_trades = [t for t in trader.trades if t["side"] == "sell"]
assert len(sell_trades) == 1
assert sell_trades[0]["reason"] == "risk"
print(f"Exited via TSL at {sell_trades[0]['price']}, capital now {trader.capital:.2f}")

print("\nTSL scenario passed.")


def run_scenario(exits: dict, price_sequence: list, expected_reason_kind: str):
    strat = {
        "pair": "TEST/USDT", "timeframe": "1h", "startDate": "2024-01-01", "endDate": "2024-01-02",
        "initialCapital": 10000, "positionSize": 50, "feeTaker": 0.1, "feeMaker": 0.05,
        "exchange": "bybit",
        "exits": exits,
        "execution": {"slippage": 0},
        "conditions": {
            "entry": [{"indicator": "CLOSE", "operator": ">", "value": 0}],
            "exit": [],
        },
    }
    cds = [candle(i, 100, 100, 100, 100) for i in range(3)]
    fd = ScriptedFeed(cds, price_ticks={})
    tr = PaperTrader(strat, fd, PaperTraderConfig(), log=lambda *_: None)
    tr.on_new_candle(fd.fetch_latest_closed_candle())
    tr.on_new_candle(fd.fetch_latest_closed_candle())
    assert tr.sim_position is not None
    for price in price_sequence:
        tr.on_price_tick(price)
        if tr.sim_position is None:
            break
    assert tr.sim_position is None, f"expected an exit for {expected_reason_kind}, position still open"
    sells = [t for t in tr.trades if t["side"] == "sell"]
    assert len(sells) == 1
    print(f"PASS: {expected_reason_kind} exit at {sells[0]['price']}")


# Fixed SL at 5% -> 95.0
run_scenario({"sl": {"enabled": True, "type": "percent", "value": 5}}, [98.0, 94.0], "sl")

# Fixed TP at 5% -> 105.0
run_scenario({"tp": {"enabled": True, "type": "percent", "value": 5, "order": "market"}}, [102.0, 106.0], "tp")

print("\nAll mock trader checks passed.")
for line in logs:
    print(" ", line)

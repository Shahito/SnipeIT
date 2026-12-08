"""
paper/run_rsi_paper.py - Example: a standard RSI(14) strategy (entry
below 30, exit above 70) with a 3% stop-loss and 5% trailing stop, run in
paper mode against Bybit market data.

Edit the STRATEGY dict below to change pair, timeframe, risk or
conditions - it's the exact same JSON shape a backtest uses.

This script owns the polling loop; PaperTrader itself doesn't - it only
reacts to on_new_candle()/on_price_tick() calls, so this loop is just one
way to drive it (see trader.py's module docstring). Replace this file,
not trader.py, if you need a different loop (async, multiple strategies
at once, managed by something else entirely).

Usage:
    export BYBIT_API_KEY=...
    export BYBIT_API_SECRET=...
    python3 run_rsi_paper.py
"""
import os
import sys
import time

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from paper.bybit_feed import BybitFeed
from paper.trader import PaperTrader, PaperTraderConfig

STRATEGY = {
    "pair": "BTC/USDT",
    "timeframe": "1h",
    "initialCapital": 1000,
    "positionSize": 10,       # % of current paper capital per trade
    "feeTaker": 0.1,
    "feeMaker": 0.1,
    "exchange": "bybit",
    "exits": {
        "sl": {"enabled": True, "type": "percent", "value": 3},
        "tsl": {"enabled": True, "type": "percent", "value": 5},
    },
    "execution": {"slippage": 0.05},
    "conditions": {
        "entry": [{"indicator": "RSI", "period": 14, "operator": "<", "value": 30}],
        "exit": [{"indicator": "RSI", "period": 14, "operator": ">", "value": 70}],
    },
}


def main():
    api_key = os.environ.get("BYBIT_API_KEY", "")
    api_secret = os.environ.get("BYBIT_API_SECRET", "")
    feed = BybitFeed(STRATEGY["pair"], STRATEGY["timeframe"], api_key, api_secret)
    config = PaperTraderConfig(candle_poll_seconds=30, price_poll_seconds=5)
    trader = PaperTrader(STRATEGY, feed, config)

    print(f"Starting paper trading: {STRATEGY['pair']} {STRATEGY['timeframe']} "
          f"(candle poll {config.candle_poll_seconds}s, price poll {config.price_poll_seconds}s)")
    last_candle_poll = 0.0
    last_price_poll = 0.0
    while True:
        now = time.monotonic()
        if now - last_candle_poll >= config.candle_poll_seconds:
            last_candle_poll = now
            candle = feed.fetch_latest_closed_candle()
            if candle is not None:
                trader.on_new_candle(candle)
        if now - last_price_poll >= config.price_poll_seconds:
            last_price_poll = now
            trader.on_price_tick(feed.fetch_current_price())
        time.sleep(1)


if __name__ == "__main__":
    main()

# Paper trading (Bybit)

Runs a strategy against real Bybit market data, with simulated fills - no
real orders, no real money. Takes the exact same strategy JSON shape as a
backtest (`engine/config.py`'s `parse_strategy`), so moving a strategy
from backtest to paper trading needs no translation.

`PaperTrader` (in `trader.py`) owns no loop of its own - it only reacts to
`on_new_candle()`/`on_price_tick()` calls, the same way
`adapters/backtest/runner.py`'s `run_backtest()` is called once per job
rather than polling for work itself. `run_rsi_paper.py` is one way to
drive it (a simple blocking loop); swap that script for a different
driver without touching `trader.py` if you need something more capable
later (several strategies at once, persistence, a different scheduler).

## What's actually verified vs what isn't

**Verified, with a scripted in-memory feed (`test_trader_mock.py`, no
network)**: entry fires one candle after the signal (never the same
candle), capital/fee/PnL accounting matches the backtest's own formulas
exactly (checked by hand), SL/TP/TSL each trigger correctly via
continuous price polling.

**NOT verified - I have no way to test this myself**:
- Anything about `ccxt.bybit` actually working against a real Bybit
  account, EU-restricted or not: auth, symbol format, rate limits,
  `defaultType` setting. See `bybit_feed.py`'s docstring.
- Behavior under real network conditions: disconnects, timeouts, a stale
  or delayed ticker, Bybit returning a partial/malformed response.
- Anything about running this for more than a few manually-checked
  minutes - no soak testing has been done.

Run it for a while, watching the logs, before trusting any result it
reports.

## Setup

```bash
export BYBIT_API_KEY=...
export BYBIT_API_SECRET=...
python3 run_rsi_paper.py
```

Edit the `STRATEGY` dict in `run_rsi_paper.py` to change pair, timeframe,
risk legs or conditions.

## How it watches the market

Two independent polling loops, each on its own interval
(`PaperTraderConfig.candle_poll_seconds` / `price_poll_seconds`):

- **Candle close** → entry/exit signals are evaluated (`RSI`, `EMA`,
  whatever the strategy's conditions use), with the same one-candle delay
  a backtest uses: a signal detected at a candle's close is acted on
  starting the next candle.
- **Price tick** (more frequent) → stop-loss, take-profit and trailing-
  stop are checked against the live price directly. A level crossing
  fills at the price actually observed at detection time, not the exact
  configured level - if price gaps between two polls, the exit records
  wherever it was actually seen, same "never better than what the market
  showed" rule the backtest itself follows for a gapped-through stop.

## Known gaps, not addressed here

- No reconnection/retry logic - a network error crashes the loop.
- No persistence - restarting loses any open paper position's state.
- No real order placement, obviously - this only ever simulates fills.

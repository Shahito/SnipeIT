<div align="center">
<br/>

# snipeit_engine

### *The Python worker that runs SnipeIT backtests: polls for pending jobs, simulates the strategy against historical market data, and reports results back.*

<br/>

![Python](https://img.shields.io/badge/Python-3776AB?style=for-the-badge&logo=python&logoColor=white)
![pandas](https://img.shields.io/badge/pandas-150458?style=for-the-badge&logo=pandas&logoColor=white)
![ccxt](https://img.shields.io/badge/ccxt-F7931A?style=for-the-badge)
<br/>

</div>

---

<br/>

## What is this?

`snipeit_engine` is the worker side of SnipeIT: it polls the API for
pending backtest jobs, pulls the OHLCV data it needs (cached on disk,
fetched from the exchange otherwise), runs the simulation, and reports
results back.

A strategy is defined by entry/exit rules built from technical indicators
(RSI, EMA, MACD, Bollinger Bands, ATR, VWAP...), a stop-loss/take-profit/
trailing-stop configuration, position sizing and fees. The worker
evaluates every candle in order, simulates fills with slippage and fees,
and produces a full result: equity curve, PnL, win rate, Sharpe ratio,
max drawdown, exit-reason breakdown, MAE/MFE, monthly performance and the
complete trade log.

Internally, strategy logic (indicators, entry/exit rules, risk levels) is
kept separate from everything related to simulating a backtest (capital,
fees, fills, the order in which same-candle events are resolved). That
separation keeps each part easy to reason about and test on its own.

> Not a trading bot. It doesn't place orders - it tells you whether a
> strategy would have worked.

<br/>

## Get started

```bash
cd python

python3 -m venv venv
source venv/bin/activate        # venv\Scripts\activate on Windows
pip install -r requirements.txt

cp .env.example .env            # fill in SNIPEIT_API_KEY, SNIPEIT_BASE_URL
python3 -m snipeit_engine.worker.snipeit_worker
```

Generate the API key from the SnipeIT UI first (**Account → API Keys**).
Once running, the worker polls for pending jobs and reports results back
- watch them come in from the UI.

> Run with `python3 -m snipeit_engine.worker.snipeit_worker`, not by
> calling the script file directly - the `-m` flag is what lets Python
> resolve `snipeit_engine`'s internal imports as a package.

<br/>

## Environment variables

| Variable | Required | Description |
|---|---|---|
| `SNIPEIT_API_KEY` | ✅ | API key generated from the UI (**Account → API Keys**) |
| `SNIPEIT_BASE_URL` | ✅ | Base URL of the SnipeIT instance to poll (e.g. `http://localhost:4000`) |
| `POLL_INTERVAL` | - | Seconds between each job poll (default `10`) |
| `HEARTBEAT_INTERVAL` | - | Seconds between each heartbeat (default `20`) |
| `OHLCV_CACHE_DIR` | - | Where fetched OHLCV data is cached on disk (default `./cache`) |
| `OHLCV_CONFIRMED_GAP_TTL_DAYS` | - | Days before a confirmed gap in cached candle data is re-checked (default `7`) |
| `ENV` | - | `development` for verbose/colored logs, anything else for production logging |

<br/>

## How a backtest is evaluated

A few design choices worth knowing if you're reading the code:

- **One candle of delay for every signal.** A condition evaluated at a
  candle's close can only be acted on starting the *next* candle's open -
  never the same one. This is what keeps a backtest from acting on
  information it couldn't have had yet.
- **Stop-loss, take-profit and trailing-stop are checked differently from
  a plain signal.** They can trigger intra-candle, using the candle's own
  high/low - and when a candle's range makes more than one outcome
  plausible (e.g. both the stop and the target sit inside the same wide
  candle), finer historical data is consulted to resolve the true order
  of events rather than guessing.
- **Indicators and rule evaluation are strictly causal**: a value at
  candle N only ever depends on candle N and earlier, never later.

<br/>

## Project layout

```
python/
├── snipeit_engine/
│   ├── engine/           strategy logic - indicators, entry/exit rules,
│   │                      risk levels. No concept of capital, fees or
│   │                      order execution.
│   ├── adapters/
│   │   └── backtest/      fills OHLCV data through the engine, simulates
│   │                       fills with slippage/fees, tracks capital and
│   │                       trades, resolves intra-candle ambiguity
│   └── worker/            poll/heartbeat/job protocol, OHLCV cache,
│                           logging, result formatting
├── tests/
├── requirements.txt
└── .env.example
```

<br/>

## Running the tests

```bash
cd tests
python3 test_indicators_parity.py  # each indicator vs its standard pandas formula
```

<br/>

## License

Same license as the main SnipeIT project.

---

<div align="center">

*Built to be extended, not just to work.* 🎯

</div>
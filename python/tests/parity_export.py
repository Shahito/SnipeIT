"""
Exports indicator values computed by the Python engine on test/fixtures/candles.json,
as JSON on stdout. Read by test/indicatorParity.test.js to check the JS indicator
engine (chart) against the Python one (backtest) on the same candles.

Column names must match the ones used by the JS test.
"""
import json
import math
import os
import sys
from datetime import datetime

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from snipeit_engine.engine.candle import Candle
from snipeit_engine.engine.indicators import IndicatorKey, IndicatorManager

FIXTURE = os.path.join(os.path.dirname(__file__), "..", "..", "test", "fixtures", "candles.json")

# column name -> indicator key, same defaults as the JS test
COLUMNS = {
    "RSI_14": IndicatorKey("RSI", 14),
    "EMA_20": IndicatorKey("EMA", 20),
    "EMA_VOLUME_20": IndicatorKey("EMA", 20, "VOLUME"),
    "SMA_20": IndicatorKey("SMA", 20),
    "SMA_VOLUME_20": IndicatorKey("SMA", 20, "VOLUME"),
    "MACD_12_26_9": IndicatorKey("MACD"),
    "MACD_signal_12_26_9": IndicatorKey("MACD_SIGNAL"),
    "MACD_histogram_12_26_9": IndicatorKey("MACD_HIST"),
    "BB_MID_20": IndicatorKey("BB_MID", 20),
    "BB_UPPER_20": IndicatorKey("BB_UPPER", 20),
    "BB_LOWER_20": IndicatorKey("BB_LOWER", 20),
    "ATR_14": IndicatorKey("ATR", 14),
    "STOCH_RSI_K_14": IndicatorKey("STOCH_RSI_K", 14),
    "STOCH_RSI_D_14": IndicatorKey("STOCH_RSI_D", 14),
    "VWAP": IndicatorKey("VWAP"),
}


def clean(v):
    # JSON has no NaN: warm-up values and NaN both become null
    if v is None or (isinstance(v, float) and math.isnan(v)):
        return None
    return float(v)


def main():
    with open(FIXTURE, "r", encoding="utf-8") as f:
        rows = json.load(f)

    manager = IndicatorManager(list(COLUMNS.values()))
    out = {name: [] for name in COLUMNS}

    for r in rows:
        candle = Candle(
            timestamp=datetime.fromisoformat(r["timestamp"].replace("Z", "+00:00")),
            open=r["open"], high=r["high"], low=r["low"], close=r["close"], volume=r["volume"],
        )
        manager.update(candle)
        for name, key in COLUMNS.items():
            out[name].append(clean(manager.value(key)))

    json.dump(out, sys.stdout)


if __name__ == "__main__":
    main()
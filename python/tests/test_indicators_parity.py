"""
Parity test: the incremental indicator engine must match a standard
pandas-vectorized formula for each indicator, bit-for-bit (within float
tolerance), on the same synthetic data.

The reference formulas below are computed directly in this file (no
external dependency) so this test runs standalone from a fresh clone.
"""
import sys
import os

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

import numpy as np
import pandas as pd
from datetime import timezone

from snipeit_engine.engine.candle import Candle
from snipeit_engine.engine.indicators import IndicatorManager, IndicatorKey


# --- synthetic OHLCV data -----------------------------------------------

np.random.seed(7)
N = 400
ts = pd.date_range("2024-01-01", periods=N, freq="1h")
close = 100 + np.cumsum(np.random.randn(N) * 0.5)
open_ = np.r_[close[0], close[:-1]]
high = np.maximum(open_, close) + np.abs(np.random.randn(N)) * 0.3
low = np.minimum(open_, close) - np.abs(np.random.randn(N)) * 0.3
vol = np.abs(np.random.randn(N)) * 100 + 50

df = pd.DataFrame({"timestamp": ts, "open": open_, "high": high, "low": low, "close": close, "volume": vol})


# --- reference formulas (plain pandas, standard definitions) -----------

def ref_rsi(close, period):
    delta = close.diff()
    gain = delta.clip(lower=0)
    loss = -delta.clip(upper=0)
    avg_gain = gain.ewm(alpha=1 / period, adjust=False).mean()
    avg_loss = loss.ewm(alpha=1 / period, adjust=False).mean()
    rs = avg_gain / avg_loss
    rsi = 100 - (100 / (1 + rs))
    rsi[avg_loss == 0] = np.where(avg_gain[avg_loss == 0] > 0, 100.0, 50.0)
    rsi.iloc[0] = np.nan
    return rsi


def ref_ema(close, period):
    return close.ewm(span=period, adjust=False).mean()


def ref_sma(close, period):
    return close.rolling(period).mean()


def ref_macd(close, fast=12, slow=26, signal=9):
    macd_line = ref_ema(close, fast) - ref_ema(close, slow)
    signal_line = macd_line.ewm(span=signal, adjust=False).mean()
    hist = macd_line - signal_line
    return macd_line, signal_line, hist


def ref_bollinger(close, period=20, std_dev=2.0):
    mid = close.rolling(period).mean()
    std = close.rolling(period).std(ddof=0)
    return mid, mid + std_dev * std, mid - std_dev * std


def ref_atr(high, low, close, period=14):
    prev_close = close.shift(1)
    tr = pd.concat([
        high - low,
        (high - prev_close).abs(),
        (low - prev_close).abs(),
    ], axis=1).max(axis=1)
    tr.iloc[0] = (high - low).iloc[0]
    return tr.ewm(alpha=1 / period, adjust=False).mean()


def ref_stoch_rsi(close, period=14, smooth_k=3, smooth_d=3):
    rsi = ref_rsi(close, period)
    lo = rsi.rolling(period).min()
    hi = rsi.rolling(period).max()
    stoch = ((rsi - lo) / (hi - lo) * 100).where(hi != lo, 0.0)
    k = stoch.rolling(smooth_k).mean()
    d = k.rolling(smooth_d).mean()
    return k, d


def ref_vwap(df):
    day = df["timestamp"].dt.date
    tp = (df["high"] + df["low"] + df["close"]) / 3
    pv = tp * df["volume"]
    cum_pv = pv.groupby(day).cumsum()
    cum_vol = df["volume"].groupby(day).cumsum()
    return cum_pv / cum_vol


ref = {
    "RSI_14": ref_rsi(df["close"], 14),
    "EMA_20": ref_ema(df["close"], 20),
    "SMA_20": ref_sma(df["close"], 20),
    "ATR_14": ref_atr(df["high"], df["low"], df["close"], 14),
    "VWAP": ref_vwap(df),
}
ref["MACD"], ref["MACD_SIGNAL"], ref["MACD_HIST"] = ref_macd(df["close"])
ref["BB_MID"], ref["BB_UPPER"], ref["BB_LOWER"] = ref_bollinger(df["close"], 20)
ref["STOCH_RSI_K"], ref["STOCH_RSI_D"] = ref_stoch_rsi(df["close"], 14)


# --- run the incremental engine candle by candle and compare ------------

keys = [
    IndicatorKey("RSI", 14), IndicatorKey("EMA", 20), IndicatorKey("SMA", 20),
    IndicatorKey("MACD"), IndicatorKey("MACD_SIGNAL"), IndicatorKey("MACD_HIST"),
    IndicatorKey("BB_UPPER", 20), IndicatorKey("BB_MID", 20), IndicatorKey("BB_LOWER", 20),
    IndicatorKey("ATR", 14), IndicatorKey("STOCH_RSI_K", 14), IndicatorKey("STOCH_RSI_D", 14),
    IndicatorKey("VWAP"),
]
ref_name_for_key = {
    IndicatorKey("RSI", 14): "RSI_14", IndicatorKey("EMA", 20): "EMA_20", IndicatorKey("SMA", 20): "SMA_20",
    IndicatorKey("MACD"): "MACD", IndicatorKey("MACD_SIGNAL"): "MACD_SIGNAL", IndicatorKey("MACD_HIST"): "MACD_HIST",
    IndicatorKey("BB_UPPER", 20): "BB_UPPER", IndicatorKey("BB_MID", 20): "BB_MID", IndicatorKey("BB_LOWER", 20): "BB_LOWER",
    IndicatorKey("ATR", 14): "ATR_14", IndicatorKey("STOCH_RSI_K", 14): "STOCH_RSI_K",
    IndicatorKey("STOCH_RSI_D", 14): "STOCH_RSI_D", IndicatorKey("VWAP"): "VWAP",
}

mgr = IndicatorManager(keys)

mismatches = []
for i in range(N):
    c = Candle(ts[i].to_pydatetime().replace(tzinfo=timezone.utc), open_[i], high[i], low[i], close[i], vol[i])
    mgr.update(c)
    for k in keys:
        ref_series = ref[ref_name_for_key[k]]
        ref_val = ref_series.iloc[i]
        got = mgr.value(k)
        ref_nan = pd.isna(ref_val)
        if ref_nan and got is None:
            continue
        if ref_nan != (got is None):
            mismatches.append((k.name, i, "NaN mismatch", ref_val, got))
            continue
        if abs(ref_val - got) > 1e-6 * max(1, abs(ref_val)):
            mismatches.append((k.name, i, "value mismatch", ref_val, got))

print(f"Compared {len(keys)} indicators x {N} candles = {len(keys) * N} points")
if mismatches:
    print(f"FAIL: {len(mismatches)} mismatches")
    for m in mismatches[:20]:
        print(" ", m)
    sys.exit(1)
else:
    print("PASS: incremental engine matches the reference formulas exactly, candle by candle")

"""Test harness: monkeypatches get_ohlcv to serve synthetic, in-memory
OHLCV data instead of hitting the network, and generates synthetic
candles for tests that need them."""
import pandas as pd
import numpy as np

_DATA = {}

def register(pair, timeframe, exchange, df: pd.DataFrame):
    _DATA[(pair, timeframe, exchange)] = df.reset_index(drop=True)

def fake_get_ohlcv(pair, timeframe, start_date, end_date, exchange="binance"):
    key = (pair, timeframe, exchange)
    if key not in _DATA:
        return pd.DataFrame(columns=["timestamp", "open", "high", "low", "close", "volume"])
    df = _DATA[key]
    start = pd.Timestamp(start_date[:10])
    end = pd.Timestamp(end_date[:10])
    mask = (df["timestamp"] >= start) & (df["timestamp"] < end)
    return df[mask].reset_index(drop=True)

def make_df(start="2024-01-01", periods=2000, freq="1h", price0=100.0, seed=0, trend=0.0, vol=0.3):
    rng = np.random.default_rng(seed)
    ts = pd.date_range(start, periods=periods, freq=freq)
    rets = rng.normal(trend, vol, periods)
    close = price0 * np.exp(np.cumsum(rets) / 100)
    open_ = np.empty(periods); open_[0] = price0; open_[1:] = close[:-1]
    high = np.maximum(open_, close) + np.abs(rng.normal(0, vol, periods)) / 8
    low = np.minimum(open_, close) - np.abs(rng.normal(0, vol, periods)) / 8
    vol_arr = np.abs(rng.normal(1000, 100, periods))
    return pd.DataFrame({"timestamp": ts, "open": open_, "high": high, "low": low, "close": close, "volume": vol_arr})

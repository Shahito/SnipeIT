"""
adapters/backtest/data_source.py - Turns the OHLCV cache's DataFrame into
an ordered stream of Candle objects for the backtest adapter to replay.
"""

from __future__ import annotations

from datetime import timezone

from snipeit_engine.worker.ohlcv_cache import get_ohlcv
from snipeit_engine.engine.candle import Candle


def fetch_candles(pair: str, timeframe: str, start_date: str, end_date: str, exchange: str) -> list[Candle]:
    df = get_ohlcv(pair, timeframe, start_date, end_date, exchange)
    candles = []
    for row in df.itertuples(index=False):
        ts = row.timestamp
        if ts.tzinfo is None:
            ts = ts.tz_localize(timezone.utc) if hasattr(ts, "tz_localize") else ts.replace(tzinfo=timezone.utc)
        candles.append(Candle(
            timestamp=ts.to_pydatetime() if hasattr(ts, "to_pydatetime") else ts,
            open=float(row.open), high=float(row.high), low=float(row.low),
            close=float(row.close), volume=float(row.volume),
        ))
    return candles

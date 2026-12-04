"""
compute_results.py - Post-simulation aggregation & serialization.

Takes raw simulation output and produces the final result dict.
Call build_result() at the end of run_backtest().
"""

import math
from collections import Counter
import numpy as np
import pandas as pd
import json
import logging

log = logging.getLogger("snipeit.backtest")


# Helpers
def _lttb_idx(x_arr, y_arr, threshold):
    """
    Largest-Triangle-Three-Buckets downsampling.
    Falls back to uniform stride if lttbc isn't installed.
    Returns a list of indices into the original arrays.
    """
    try:
        import lttbc

        if len(x_arr) <= threshold:
            return list(range(len(x_arr)))
        xs, _ = lttbc.downsample(
            np.array(x_arr, dtype=np.float64),
            np.array(y_arr, dtype=np.float64),
            threshold,
        )
        return np.searchsorted(np.array(x_arr, dtype=np.float64), xs).tolist()
    except ImportError:
        step = max(1, len(x_arr) // threshold)
        return list(range(0, len(x_arr), step))


CURVE_THRESHOLD = 300

# Grid size for MAE/MFE scatter binning. Payload size ~ O(SCATTER_BINS_X * SCATTER_BINS_Y),
# independent of trade count.
SCATTER_BINS_X = 20
SCATTER_BINS_Y = 14

# Shared exit-reason code mapping
REASON_CODES = {"risk": 0, "tsl": 1, "signal": 2, "end": 3}
# "base" means resolved directly from the base candle (no ambiguity, or no
# finer data available); the others mean an LTF walk actually resolved an
# ambiguous candle at that timeframe. Absent (signal/end exits, which are
# never ambiguous) packs as "base" too - distinguishing "not applicable"
# from "resolved with no finer data" isn't useful to a consumer of this field.
RESOLUTION_CODES = {"base": 0, "1m": 1, "5m": 2, "15m": 3}


# Pnl buckets (histogram)
def _pnl_buckets(sell_trades: list, min_bins: int = 8, max_bins: int = 40) -> list:
    """
    Returns a list of dicts: [{count, wins, losses, lo, hi}, ...]
    Bin width picked via the Freedman-Diaconis rule on the full
    wins+losses distribution, so bucket count adapts to the real
    spread/density of the data instead of an arbitrary fixed split
    at zero.
    """
    vals = [t["pnl"] for t in sell_trades if t.get("pnl") is not None]
    if not vals:
        return []

    arr = np.array(vals, dtype=float)
    mn, mx = float(arr.min()), float(arr.max())
    if mn == mx:
        wins = int((arr >= 0).sum())
        return [
            {
                "count": len(arr),
                "wins": wins,
                "losses": len(arr) - wins,
                "lo": round(mn, 2),
                "hi": round(mn + 1, 2),
            }
        ]

    bin_count = max(10, min(50, math.ceil(2.45 * math.sqrt(len(vals)))))
    size = (mx - mn) / bin_count

    # Anchor the bin grid on zero so no bucket straddles the win/loss boundary
    k_start = math.floor(mn / size)
    k_end = math.ceil(mx / size)
    edges = [k * size for k in range(k_start, k_end + 1)]

    buckets = []
    for i in range(len(edges) - 1):
        lo, hi = edges[i], edges[i + 1]
        last = i == len(edges) - 2
        in_buck = (lambda v: lo <= v <= mx) if last else (lambda v: lo <= v < hi)
        cnt = sum(1 for v in vals if in_buck(v))
        if cnt:
            wins = sum(1 for v in vals if in_buck(v) and v >= 0)
            buckets.append(
                {
                    "count": cnt,
                    "wins": wins,
                    "losses": cnt - wins,
                    "lo": round(lo, 2),
                    "hi": round(hi, 2),
                }
            )
    return buckets


# Generic 2D-binned scatter (used by both MAE and MFE scatters)
def _scatter_binned(
    sell_trades: list,
    key: str,
    want_wins: bool,
    nx: int = SCATTER_BINS_X,
    ny: int = SCATTER_BINS_Y,
) -> dict:
    """
    Bins (x=key value, y=pnl%) into a fixed nx*ny grid and returns only the
    non-empty cells, each with a count and a per-reason breakdown. Payload
    size is O(nx*ny * len(REASON_CODES)), independent of the number of
    trades - unlike a raw per-trade scatter.
    Returns {xMin, xW, yMin, yW, cells: [{ix, iy, n, br}, ...]}
    `br` is a fixed-length array of counts, one slot per REASON_CODES entry
    (index = reason code), so the frontend can still color/split by reason.
    """
    pnl_ok = (lambda p: p > 0) if want_wins else (lambda p: p < 0)
    n_reasons = len(REASON_CODES)
    pts = [
        (t[key], t["pnl"], REASON_CODES.get(t.get("reason", "signal"), 2))
        for t in sell_trades
        if t.get("pnl") and pnl_ok(t["pnl"]) and t.get(key) is not None
    ]
    if not pts:
        return {"xMin": 0, "xW": 0, "yMin": 0, "yW": 0, "cells": []}

    xs, ys, _ = zip(*pts)
    xmin, xmax = min(xs), max(xs)
    ymin, ymax = min(ys), max(ys)
    xw = (xmax - xmin) / nx or 1
    yw = (ymax - ymin) / ny or 1

    cells = {}
    for x, y, rcode in pts:
        ix = min(int((x - xmin) / xw), nx - 1)
        iy = min(int((y - ymin) / yw), ny - 1)
        cell = cells.setdefault((ix, iy), [0] * n_reasons)
        cell[rcode] += 1

    return {
        "xMin": xmin,
        "xW": xw,
        "yMin": ymin,
        "yW": yw,
        "cells": [
            {"ix": ix, "iy": iy, "n": sum(br), "br": br}
            for (ix, iy), br in cells.items()
        ],
    }


# MAE vs PnL scatter (winning trades only)
def _mae_scatter(sell_trades: list, key: str = "mae") -> dict:
    """
    2D-binned mae/pnl heatmap for trades that closed in profit. Same
    winning-trades filter as _mae_buckets, so the two stay consistent when
    toggled together on the frontend.
    `key` selects the unit for x: "mae" (% of entry price) or "maeAtr" (ATR multiples).
    Grid size is controlled by SCATTER_BINS_X / SCATTER_BINS_Y.
    """
    return _scatter_binned(sell_trades, key, want_wins=True)


# MFE vs PnL scatter (losing trades only)
def _mfe_scatter(sell_trades: list, key: str = "mfe") -> dict:
    """
    2D-binned mfe/pnl heatmap for trades that closed at a loss. Same
    losing-trades filter as _mfe_buckets, so the two stay consistent when
    toggled together on the frontend.
    `key` selects the unit for x: "mfe" (% of entry price) or "mfeAtr" (ATR multiples).
    Grid size is controlled by SCATTER_BINS_X / SCATTER_BINS_Y.
    """
    return _scatter_binned(sell_trades, key, want_wins=False)


# Exit reasons
def _exit_reasons(sell_trades: list) -> dict:
    total = len(sell_trades)
    result = {}
    for t in sell_trades:
        r = t.get("reason", "signal")
        if r not in result:
            result[r] = {"total": 0, "wins": 0, "losses": 0}
        result[r]["total"] += 1
        pnl = t.get("pnl")
        if pnl is not None and pnl > 0:
            result[r]["wins"] += 1
        elif pnl is not None and pnl < 0:
            result[r]["losses"] += 1
    for r, v in result.items():
        v["winPct"] = round(v["wins"] / total * 100, 1) if total else 0.0
        v["lossPct"] = round(v["losses"] / total * 100, 1) if total else 0.0
        v["totalPct"] = round(v["total"] / total * 100, 1) if total else 0.0
    return result


# Curves
def _equity_curve_ds(equity_dates: list, equity_raw: np.ndarray) -> list:
    n = len(equity_raw)
    idx = _lttb_idx(np.arange(n, dtype=np.float64), equity_raw, CURVE_THRESHOLD)
    return [
        {"t": int(pd.Timestamp(equity_dates[i]).timestamp()), "e": float(equity_raw[i])}
        for i in idx
    ]


def _price_curve_ds(ts_arr, close_arr: np.ndarray) -> list:
    n = len(close_arr)
    idx = _lttb_idx(np.arange(n, dtype=np.float64), close_arr, CURVE_THRESHOLD)
    return [
        {
            "t": int(pd.Timestamp(ts_arr[i]).timestamp()),
            "c": float(f"{close_arr[i]:.8g}"),
        }
        for i in idx
    ]


def _drawdown_curve_ds(equity_raw: np.ndarray) -> list:
    n = len(equity_raw)
    dd = np.empty(n, dtype=np.float64)
    peak = equity_raw[0] if n else 1.0
    for i, e in enumerate(equity_raw):
        if e > peak:
            peak = e
        dd[i] = round(-(peak - e) / peak * 100, 2) if peak > 0 else 0.0
    idx = _lttb_idx(np.arange(n, dtype=np.float64), dd, CURVE_THRESHOLD)
    return [
        {"x": round(i / (n - 1), 6) if n > 1 else 0.0, "dd": float(dd[i])} for i in idx
    ]


def _pnl_curve_ds(equity_dates: list, sell_trades: list) -> list:
    if not equity_dates:
        return []
    t0 = pd.Timestamp(equity_dates[0])
    t1 = pd.Timestamp(equity_dates[-1])
    span = (t1 - t0).total_seconds() or 1
    cum = 0.0
    pts = [{"x": 0.0, "pnl": 0.0}]
    for t in sell_trades:
        cum += t.get("pnl") or 0
        x = min(1.0, max(0.0, (pd.Timestamp(t["date"]) - t0).total_seconds() / span))
        pts.append({"x": round(x, 4), "pnl": round(cum, 2)})
    pts.append({"x": 1.0, "pnl": round(cum, 2)})
    xs = np.array([p["x"] for p in pts], dtype=np.float64)
    ys = np.array([p["pnl"] for p in pts], dtype=np.float64)
    idx = _lttb_idx(xs, ys, CURVE_THRESHOLD)
    return [{"x": pts[i]["x"], "p": pts[i]["pnl"]} for i in idx]


# Monthly perf (strat vs asset)
def _monthly_perf(sell_trades: list, ts_arr, close_arr: np.ndarray) -> list:
    """
    Returns list of { month: 'YYYY-MM', strat: float, asset: float }
    strat  = sum of pnl% of sell_trades closed in that calendar month
    asset  = % change of close price between first and last candle of that month
    Months with no trades are included with strat=0.
    """
    if not sell_trades:
        return []

    # Build a close price Series indexed by timestamp
    close_s = pd.Series(
        close_arr.astype(float),
        index=pd.DatetimeIndex(ts_arr),
    ).sort_index()

    # Determine month range from backtest span
    first_month = close_s.index[0].to_period("M")
    last_month = close_s.index[-1].to_period("M")
    periods = pd.period_range(first_month, last_month, freq="M")

    # Aggregate strat pnl per month
    strat_by_month: dict[str, float] = {}
    trades_by_month: dict[str, int] = {}
    for t in sell_trades:
        key = pd.Timestamp(t["date"]).strftime("%Y-%m")
        strat_by_month[key] = round(
            strat_by_month.get(key, 0.0) + (t.get("pnl") or 0.0), 2
        )
        trades_by_month[key] = trades_by_month.get(key, 0) + 1

    result = []
    for period in periods:
        key = str(period)  # 'YYYY-MM'
        month = period.to_timestamp()

        # Asset perf: first vs last close of the month
        mask = (close_s.index >= month) & (
            close_s.index < month + pd.offsets.MonthBegin(1)
        )
        subset = close_s[mask]
        if len(subset) >= 2:
            asset_pct = round((subset.iloc[-1] / subset.iloc[0] - 1) * 100, 2)
        elif len(subset) == 1:
            asset_pct = 0.0
        else:
            asset_pct = None  # month outside price data (shouldn't happen)

        result.append(
            {
                "month": key,
                "strat": strat_by_month.get(key, 0.0),
                "asset": asset_pct,
                "trades": trades_by_month.get(key, 0),
            }
        )

    return result


# Exposure
def _exposure_pct(trades: list, equity_dates: list) -> float:
    sell_trades = [t for t in trades if t["side"] == "sell"]
    n_ec = len(equity_dates)
    if not sell_trades or not n_ec:
        return 0.0

    # Trade dates carry a UTC offset; drop it (not shift it) before
    # building the array - numpy's datetime64 has no timezone concept, so
    # keeping it would just raise a UserWarning on every call for no
    # benefit, since every timestamp handled here (trades, equity_dates)
    # is UTC throughout.
    buy_arr = np.array(
        [
            pd.Timestamp(t["date"]).tz_localize(None)
            for t in trades
            if t["side"] == "buy"
        ],
        dtype="datetime64[ns]",
    )
    sell_arr = np.array(
        [
            pd.Timestamp(t["date"]).tz_localize(None)
            for t in trades
            if t["side"] == "sell"
        ],
        dtype="datetime64[ns]",
    )
    ec_ts = pd.DatetimeIndex(equity_dates).to_numpy(dtype="datetime64[ns]")
    idx_arr = np.searchsorted(buy_arr, ec_ts, side="right") - 1
    valid = idx_arr >= 0
    clipped = np.clip(idx_arr, 0, len(sell_arr) - 1)
    in_pos = valid & (ec_ts < sell_arr[clipped])
    return round(int(in_pos.sum()) / n_ec * 100, 1)


# Trade list (paginated-ready, columnar)
# Total result budget, must stay far below the API body limit (512 kB, JSON sent uncompacted)
RESULT_MAX_BYTES = 200_000


def _pack_trades(sell_trades: list, max_bytes: int = RESULT_MAX_BYTES) -> dict:
    """
    Columnar encoding of all sell trades.
    Cols: [entryDateOffset, exitDateOffset, entryPrice, exitPrice, qty, reasonCode, resolutionCode]
    Offsets are integer seconds relative to t0 (first entry date).
    Falls back to stride-sampling only if the full set exceeds max_bytes.
    """
    if not sell_trades:
        return {
            "t0": 0,
            "cols": ["eOff", "xOff", "ep", "xp", "a", "r", "rs", "xf"],
            "rows": [],
            "sampled": False,
            "rate": 1,
        }

    t0 = int(pd.Timestamp(sell_trades[0]["entryDate"]).timestamp())

    def _row(t):
        return [
            int(pd.Timestamp(t["entryDate"]).timestamp()) - t0,
            int(pd.Timestamp(t["date"]).timestamp()) - t0,
            t["entryPrice"],
            t["price"],
            t["allocated"],
            REASON_CODES.get(t.get("reason", "signal"), 2),
            RESOLUTION_CODES.get(t.get("resolution", "base"), 0),
            t.get("exitFee", 0),
        ]

    def _encode(stride):
        sel = sell_trades[::stride]
        if sel[-1] is not sell_trades[-1]:
            sel = sel + [sell_trades[-1]]
        return [_row(t) for t in sel]

    def _size(stride):
        rows = _encode(stride)
        return len(
            json.dumps(
                {
                    "t0": t0,
                    "cols": ["eOff", "xOff", "ep", "xp", "a", "r", "rs", "xf"],
                    "rows": rows,
                },
                separators=(",", ":"),
            )
        )

    # binary search for the optimal stride
    if _size(1) <= max_bytes:
        stride = 1
    else:
        lo, hi = 1, len(sell_trades)
        while lo < hi - 1:
            mid = (lo + hi) // 2
            if _size(mid) <= max_bytes:
                hi = mid
            else:
                lo = mid
        stride = hi

    rows = _encode(stride)
    return {
        "t0": t0,
        "cols": ["eOff", "xOff", "ep", "xp", "a", "r", "rs", "xf"],
        "rows": rows,
        "sampled": stride > 1,
        "rate": stride,
    }


def _return_stats(equity_raw: np.ndarray, tf_minutes: int) -> dict | None:
    """Per-bar return stats behind the Sharpe ratio and the deflated Sharpe ratio."""
    if len(equity_raw) < 2:
        return None
    ret = pd.Series(equity_raw).pct_change().dropna()
    std = ret.std()
    if not std > 0:
        return None

    skew, kurt = ret.skew(), ret.kurt() + 3.0  # raw kurtosis, 3 for a normal
    if not (np.isfinite(skew) and np.isfinite(kurt)):
        skew, kurt = 0.0, 3.0

    return {
        "sharpe": float(ret.mean() / std),
        "skew": float(skew),
        "kurtosis": float(kurt),
        "obs": int(len(ret)),
        "periodsPerYear": (365 * 1440) / tf_minutes,
    }


# Scalar metrics
def _scalar_metrics(
    sell_trades: list,
    equity_raw: np.ndarray,
    initial_capital: float,
    final_capital: float,
    start_date: str,
    end_date: str,
    close_arr: np.ndarray,
    tf_minutes: int = 1440,
) -> dict:
    total_trades = len(sell_trades)
    wins = [t for t in sell_trades if t.get("pnl") and t["pnl"] > 0]
    win_rate = round(len(wins) / total_trades * 100, 1) if total_trades else 0.0

    gross_profit = sum(t["pnl"] for t in sell_trades if t.get("pnl") and t["pnl"] > 0)
    gross_loss = abs(
        sum(t["pnl"] for t in sell_trades if t.get("pnl") and t["pnl"] < 0)
    )
    profit_factor = round(gross_profit / gross_loss, 2) if gross_loss else None

    pnl_raw = final_capital - initial_capital
    pnl_abs = float(f"{pnl_raw:.8g}")
    pnl_pct = round(pnl_raw / initial_capital * 100, 2)
    cumul_pnl = round(sum(t["pnl"] for t in sell_trades if t.get("pnl") is not None), 2)
    bh_pct = round((float(close_arr[-1]) / float(close_arr[0]) - 1) * 100, 2)

    peak, max_dd = equity_raw[0] if len(equity_raw) else initial_capital, 0.0
    for e in equity_raw:
        if e > peak:
            peak = e
        dd = (peak - e) / peak * 100
        if dd > max_dd:
            max_dd = dd
    max_dd = round(max_dd, 2)

    return_stats = _return_stats(equity_raw, tf_minutes)
    sharpe = 0.0
    if return_stats:
        sharpe = round(
            return_stats["sharpe"] * math.sqrt(return_stats["periodsPerYear"]), 2
        )

    duration_days = (pd.Timestamp(end_date[:10]) - pd.Timestamp(start_date[:10])).days

    # Deepest adverse move endured by a trade that still closed as a win
    mae_values = [
        t["mae"]
        for t in sell_trades
        if t.get("pnl") and t["pnl"] > 0 and t.get("mae") is not None
    ]
    max_mae = min(mae_values) if mae_values else None

    mfe_values = [
        t["mfe"]
        for t in sell_trades
        if t.get("pnl") and t["pnl"] < 0 and t.get("mfe") is not None
    ]
    max_mfe = max(mfe_values) if mfe_values else None

    return {
        "pnlPercent": pnl_pct,
        "pnlAbsolute": pnl_abs,
        "initialCapital": initial_capital,
        "finalCapital": float(f"{final_capital:.8g}"),
        "totalTrades": total_trades,
        "cumulativePnl": cumul_pnl,
        "buyHoldPercent": bh_pct,
        "winRate": win_rate,
        "maxDrawdown": max_dd,
        "sharpeRatio": sharpe,
        "returnStats": return_stats,
        "profitFactor": profit_factor,
        "durationDays": duration_days,
        "maxMae": max_mae,
        "maxMfe": max_mfe,
    }


# Main entry point
def build_result(
    *,
    trades: list,
    equity_dates: list,
    equity_raw: np.ndarray,
    ts_arr,
    close_arr: np.ndarray,
    initial_capital: float,
    final_capital: float,
    start_date: str,
    end_date: str,
    tf_minutes: int = 1440,
) -> dict:
    sell_trades = [t for t in trades if t["side"] == "sell"]

    metrics = _scalar_metrics(
        sell_trades,
        equity_raw,
        initial_capital,
        final_capital,
        start_date,
        end_date,
        close_arr,
        tf_minutes,
    )

    result = {
        **metrics,
        "exposurePct": _exposure_pct(trades, equity_dates),
        "exitReasons": _exit_reasons(sell_trades),
        "monthlyPerf": _monthly_perf(sell_trades, ts_arr, close_arr),
        "pnlBuckets": _pnl_buckets(sell_trades),
        "maeScatter": _mae_scatter(sell_trades, key="mae"),
        "maeScatterAtr": _mae_scatter(sell_trades, key="maeAtr"),
        "mfeScatter": _mfe_scatter(sell_trades, key="mfe"),
        "mfeScatterAtr": _mfe_scatter(sell_trades, key="mfeAtr"),
        "equityCurve": _equity_curve_ds(equity_dates, equity_raw),
        "priceCurve": _price_curve_ds(ts_arr, close_arr),
        # uncomment if needed:
        # "drawdownCurve":     _drawdown_curve_ds(equity_raw),
        # "pnlCurve":          _pnl_curve_ds(equity_dates, sell_trades),
    }

    result_size = sum(
        len(json.dumps(v, separators=(",", ":"), default=str)) for v in result.values()
    )
    log.debug(f"Results size (no trades) (B): {result_size}")

    result["trades"] = _pack_trades(
        sell_trades, max_bytes=RESULT_MAX_BYTES - result_size
    )

    trades_size = len(json.dumps(result["trades"], separators=(",", ":"), default=str))
    log.debug(
        f"Results trades size (B): {trades_size}/{RESULT_MAX_BYTES - result_size}"
    )

    return result

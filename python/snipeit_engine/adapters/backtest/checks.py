"""
adapters/backtest/checks.py - Condition validation, trading-hours gating
and data-coverage warnings: checks specific to replaying a REQUESTED
period of historical data against what was actually fetched.
"""

from __future__ import annotations

from datetime import datetime


def warn(warnings: list, level: str, code: str, message: str, **params) -> None:
    warnings.append({"level": level, "code": code, "params": params, "message": message})


def uses_cross_operator(conditions: list) -> bool:
    if not conditions:
        return False
    groups = conditions if isinstance(conditions[0], list) else [conditions]
    return any(rule.get("operator") in ("cross_above", "cross_below") for group in groups for rule in group)


_PREFIX_OFFSET_KEYS = {
    "": ("offset", "combineOffset"),
    "value": ("valueIndicatorOffset", "valueCombineOffset"),
}


def validate_conditions(conditions: list, side: str) -> None:
    if not conditions:
        return
    groups = conditions if isinstance(conditions[0], list) else [conditions]
    for group in groups:
        for rule in group:
            for prefix, keys in _PREFIX_OFFSET_KEYS.items():
                for offset_key in keys:
                    offset = rule.get(offset_key)
                    if offset is not None and (not isinstance(offset, int) or not (0 <= offset <= 5000)):
                        raise ValueError(
                            f"{side} condition: {offset_key}={offset!r} is invalid "
                            f"(must be an integer >= 0 - a negative offset would read a future candle)"
                        )
            lookback = rule.get("lookback")
            if lookback is not None and (not isinstance(lookback, int) or not (1 <= lookback <= 5000)):
                raise ValueError(f"{side} condition: lookback={lookback!r} is invalid (must be an integer >= 1)")
            if (rule.get("operator") in ("cross_above", "cross_below") and lookback and lookback > 1
                    and rule.get("lookbackMode", "all") == "all"):
                raise ValueError(
                    f"{side} condition: operator={rule['operator']!r} with lookback={lookback} "
                    f"and lookbackMode='all' can never be true - a cross cannot repeat on "
                    f"consecutive candles. Use lookbackMode='any', or lookback=1."
                )


def parse_trading_hours(slots: list) -> list:
    parsed = []
    for slot in slots:
        sh, sm = map(int, slot["start"].split(":"))
        eh, em = map(int, slot["end"].split(":"))
        parsed.append({"s_min": sh * 60 + sm, "e_min": eh * 60 + em, "blockSell": slot.get("blockSell", False)})
    return parsed


def trading_hours_gate(ts: datetime, parsed_slots: list) -> tuple[bool, bool]:
    """Returns (can_buy, can_sell) for one timestamp."""
    if not parsed_slots:
        return True, True
    minute_of_day = ts.hour * 60 + ts.minute
    in_any = any(s["s_min"] <= minute_of_day < s["e_min"] for s in parsed_slots)
    block_sell = any(s["blockSell"] for s in parsed_slots)
    return in_any, in_any or not block_sell


def check_coverage(first_ts, last_ts, step_minutes: int, real_start, real_end, warnings: list) -> None:
    from datetime import timedelta
    step = timedelta(minutes=step_minutes)
    if first_ts > real_start + step:
        warn(warnings, "info", "data_starts_late",
             f"Data starts on {first_ts:%Y-%m-%d}, after the requested start date "
             f"{real_start:%Y-%m-%d} - the run covers a shorter period than requested",
             actual=f"{first_ts:%Y-%m-%d}", requested=f"{real_start:%Y-%m-%d}")
    if last_ts < real_end - 2 * step:
        requested = real_end - timedelta(days=1)
        warn(warnings, "info", "data_ends_early",
             f"Data ends on {last_ts:%Y-%m-%d}, before the requested end date "
             f"{requested:%Y-%m-%d} - the run covers a shorter period than requested",
             actual=f"{last_ts:%Y-%m-%d}", requested=f"{requested:%Y-%m-%d}")


def check_gaps(timestamps: list, step_minutes: int, label: str, warnings: list) -> None:
    from datetime import timedelta
    step = timedelta(minutes=step_minutes)
    holes = []
    for i in range(1, len(timestamps)):
        diff = timestamps[i] - timestamps[i - 1]
        if diff > step * 1.5:
            holes.append((i, diff))
    if not holes:
        return
    missing = sum(round(diff / step) - 1 for _, diff in holes)
    first = str(timestamps[holes[0][0] - 1])
    warn(warnings, "important", "data_gap",
         f"{len(holes)} gap(s) in {label} data ({missing} missing candles, first one "
         f"after {first}) - lookback, offset and indicators treat the candles around "
         f"each gap as consecutive",
         count=len(holes), missing=missing, first=first, label=label)

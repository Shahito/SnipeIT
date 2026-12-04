"""
engine/conditions.py - Incremental entry/exit rule evaluation.

Evaluates entry/exit rules one candle at a time: operators, offset,
lookback, combine-ops, cross detection, and flat=AND vs grouped=OR-of-AND
condition groups.

There is no separate "evaluate on a big block of history, then trim to
the requested window" step - an adapter simply starts FEEDING candles
earlier than the period it starts RECORDING from, and the history buffers
below fill up for real, candle by candle, as each one is processed. "How
much warm-up is enough" is still a real question an adapter has to answer
(see engine/warmup.py), but underestimating it can only ever mean "the
window isn't full yet, treat it as unsatisfied" - the same safe fallback
used for legitimate not-enough-history-yet, never a silently wrong offset
into discarded data.
"""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass, field

from .candle import Candle
from .indicators import IndicatorKey


def _f(x):
    return None if x is None else float(x)


OPERATORS = {
    ">": lambda a, b, pa, pb: _f(a) is not None and _f(b) is not None and a > b,
    "<": lambda a, b, pa, pb: _f(a) is not None and _f(b) is not None and a < b,
    ">=": lambda a, b, pa, pb: _f(a) is not None and _f(b) is not None and a >= b,
    "<=": lambda a, b, pa, pb: _f(a) is not None and _f(b) is not None and a <= b,
    "==": lambda a, b, pa, pb: _f(a) is not None and _f(b) is not None and abs(a - b) < 1e-9,
    # A missing previous value (None) naturally means "no cross detected" -
    # a cross needs two consecutive known values to compare.
    "cross_above": lambda a, b, pa, pb: None not in (a, b, pa, pb) and pa <= pb and a > b,
    "cross_below": lambda a, b, pa, pb: None not in (a, b, pa, pb) and pa >= pb and a < b,
}

COMBINE_OPS = {
    "+": lambda a, b: None if None in (a, b) else a + b,
    "-": lambda a, b: None if None in (a, b) else a - b,
    "*": lambda a, b: None if None in (a, b) else a * b,
    "/": lambda a, b: None if None in (a, b) or b == 0 else a / b,
}


@dataclass(frozen=True)
class RefSpec:
    indicator: str
    period: int | None = None
    source: str | None = None
    offset: int = 0
    timeframe: str | None = None  # None = base timeframe
    settings: tuple | None = None

    def key(self) -> IndicatorKey:
        return IndicatorKey(self.indicator, self.period, self.source, self.settings)


@dataclass(frozen=True)
class ExprSpec:
    ref: RefSpec
    combine_op: str | None = None
    combine_ref: RefSpec | None = None  # shares `ref`'s timeframe, see module docstring


@dataclass(frozen=True)
class RuleSpec:
    operator: str
    lhs: ExprSpec
    rhs_value: float | None = None       # constant RHS
    rhs_expr: ExprSpec | None = None     # or RHS is itself a ref (valueIndicator)
    rhs_multiplier: float = 1.0
    lookback: int = 1
    lookback_mode: str = "all"           # "all" | "any"


@dataclass
class ConditionSet:
    """Flat list of RuleSpec = AND. List of lists = OR of AND-groups.
    Always normalized to the nested (OR-of-AND) form internally."""
    groups: list[list[RuleSpec]]

    @staticmethod
    def from_raw(conditions: list) -> "ConditionSet":
        if not conditions:
            return ConditionSet(groups=[])
        groups_raw = conditions if isinstance(conditions[0], list) else [conditions]
        groups = [[_rule_from_dict(r) for r in group] for group in groups_raw]
        return ConditionSet(groups=groups)

    def all_refs(self) -> list[RefSpec]:
        """Every distinct ref this condition set needs values for (used by
        the engine to size history buffers and build indicator managers)."""
        out = []
        for group in self.groups:
            for rule in group:
                out.append(rule.lhs.ref)
                if rule.lhs.combine_ref:
                    out.append(rule.lhs.combine_ref)
                if rule.rhs_expr:
                    out.append(rule.rhs_expr.ref)
                    if rule.rhs_expr.combine_ref:
                        out.append(rule.rhs_expr.combine_ref)
        return out

    def max_history_needed(self) -> int:
        """Base-candle rows a rule reads before its first valid result:
        the lookback window plus the deepest offset among its own refs
        (main + value + both combine refs). Added to (not maxed with)
        indicator convergence time, since the two margins stack: an
        indicator must converge BEFORE the first row a rule reads."""
        need = 1
        for group in self.groups:
            for rule in group:
                offsets = [0]
                for r in (rule.lhs.ref, rule.lhs.combine_ref,
                          rule.rhs_expr.ref if rule.rhs_expr else None,
                          rule.rhs_expr.combine_ref if rule.rhs_expr else None):
                    if r is not None:
                        offsets.append(r.offset)
                need = max(need, rule.lookback + max(offsets))
        return need

    def max_offset_for(self, ref: RefSpec) -> int:
        """Largest offset ever requested for this exact ref (+1 for the
        'previous value' every cross/level check also needs)."""
        m = 0
        for group in self.groups:
            for rule in group:
                for r in (rule.lhs.ref, rule.lhs.combine_ref,
                          rule.rhs_expr.ref if rule.rhs_expr else None,
                          rule.rhs_expr.combine_ref if rule.rhs_expr else None):
                    if r is not None and r.indicator == ref.indicator and r.period == ref.period \
                            and r.source == ref.source and r.timeframe == ref.timeframe \
                            and r.settings == ref.settings:
                        m = max(m, r.offset)
        return m + 1


def _prefixed_keys(prefix: str) -> dict:
    """Field-name mapping for a rule's JSON keys: prefix="" -> the rule's
    LHS ref, prefix="value" -> the RHS ref when comparing against another
    indicator instead of a constant. A combine* sub-ref always shares its
    parent's timeframe."""
    p = prefix
    return {
        "indicator": f"{p}Indicator" if p else "indicator",
        "period": f"{p}IndicatorPeriod" if p else "period",
        "source": f"{p}IndicatorSource" if p else "source",
        "offset": f"{p}IndicatorOffset" if p else "offset",
        "timeframe": f"{p}IndicatorTimeframe" if p else "timeframe",
        "settings": f"{p}IndicatorSettings" if p else "settings",
        "combine_op": f"{p}CombineOp" if p else "combineOp",
        "combine_indicator": f"{p}CombineIndicator" if p else "combineIndicator",
        "combine_period": f"{p}CombinePeriod" if p else "combinePeriod",
        "combine_source": f"{p}CombineSource" if p else "combineSource",
        "combine_offset": f"{p}CombineOffset" if p else "combineOffset",
        "combine_settings": f"{p}CombineSettings" if p else "combineSettings",
    }


def _ref_from_dict(cond: dict, k: dict) -> RefSpec:
    settings = cond.get(k["settings"])
    return RefSpec(
        indicator=cond[k["indicator"]],
        period=cond.get(k["period"]),
        source=cond.get(k["source"]),
        offset=int(cond.get(k["offset"]) or 0),
        timeframe=cond.get(k["timeframe"]),
        settings=tuple(sorted(settings.items())) if settings else None,
    )


def _expr_from_dict(cond: dict, prefix: str) -> ExprSpec:
    k = _prefixed_keys(prefix)
    ref = _ref_from_dict(cond, k)
    combine_op = cond.get(k["combine_op"])
    combine_ref = None
    if combine_op:
        c_settings = cond.get(k["combine_settings"])
        combine_ref = RefSpec(
            indicator=cond[k["combine_indicator"]],
            period=cond.get(k["combine_period"]),
            source=cond.get(k["combine_source"]),
            offset=int(cond.get(k["combine_offset"]) or 0),
            timeframe=ref.timeframe,  # shares the parent ref's timeframe, not its own
            settings=tuple(sorted(c_settings.items())) if c_settings else None,
        )
    return ExprSpec(ref=ref, combine_op=combine_op, combine_ref=combine_ref)


def _rule_from_dict(cond: dict) -> RuleSpec:
    lhs = _expr_from_dict(cond, "")
    rhs_expr = _expr_from_dict(cond, "value") if cond.get("valueIndicator") else None
    return RuleSpec(
        operator=cond["operator"],
        lhs=lhs,
        rhs_value=float(cond["value"]) if not rhs_expr else None,
        rhs_expr=rhs_expr,
        rhs_multiplier=float(cond.get("valueMultiplier") or 1.0),
        lookback=int(cond.get("lookback") or 1),
        lookback_mode=cond.get("lookbackMode", "all"),
    )


class RefHistory:
    """One per distinct ref (indicator/period/source/timeframe/settings)
    actually used anywhere in a strategy's conditions. Appends exactly one
    value per base-engine step - for an HTF ref this is the last CLOSED
    HTF value, held constant across base steps until the next HTF close
    (see candle.HtfAggregator), so offset still counts in base-candle
    units for an HTF ref, exactly like it does for a base-timeframe one."""

    def __init__(self, max_offset: int):
        self._buf: deque = deque(maxlen=max_offset + 1)

    def push(self, value: float | None) -> None:
        self._buf.append(value)

    def at(self, offset: int) -> float | None:
        idx = -(offset + 1)
        if -idx > len(self._buf):
            return None
        return self._buf[idx]


class RuleState:
    """Per-rule lookback window - a rolling buffer of the rule's own
    boolean result, aggregated all/any, False until the window is full
    (not enough history yet)."""

    def __init__(self, spec: RuleSpec):
        self.spec = spec
        self._window: deque = deque(maxlen=spec.lookback)

    def push(self, satisfied: bool) -> bool:
        self._window.append(satisfied)
        if len(self._window) < self.spec.lookback:
            return False
        return all(self._window) if self.spec.lookback_mode == "all" else any(self._window)


def _eval_expr(expr: ExprSpec, histories: dict, offset_extra: int = 0):
    """Returns (current, previous) for one side of a rule."""
    h = histories[_ref_id(expr.ref)]
    val = h.at(expr.ref.offset + offset_extra)
    prev = h.at(expr.ref.offset + offset_extra + 1)
    if expr.combine_op:
        ch = histories[_ref_id(expr.combine_ref)]
        c_val = ch.at(expr.combine_ref.offset + offset_extra)
        c_prev = ch.at(expr.combine_ref.offset + offset_extra + 1)
        fn = COMBINE_OPS[expr.combine_op]
        val = fn(val, c_val)
        prev = fn(prev, c_prev)
    return val, prev


def _ref_id(ref: RefSpec):
    return (ref.indicator, ref.period, ref.source, ref.timeframe, ref.settings)


def eval_rule(rule: RuleSpec, histories: dict) -> bool:
    fn = OPERATORS.get(rule.operator)
    if fn is None:
        return False
    val, prev = _eval_expr(rule.lhs, histories)
    if rule.rhs_expr:
        threshold, prev_threshold = _eval_expr(rule.rhs_expr, histories)
        if threshold is not None:
            threshold = threshold * rule.rhs_multiplier
        if prev_threshold is not None:
            prev_threshold = prev_threshold * rule.rhs_multiplier
    else:
        threshold = prev_threshold = rule.rhs_value
    return bool(fn(val, threshold, prev, prev_threshold))


def eval_condition_set(cs: ConditionSet, histories: dict, rule_states: dict) -> bool:
    """`rule_states` maps id(RuleSpec) -> RuleState (lookback window), kept
    by the caller across calls so each rule's window persists candle to
    candle."""
    if not cs.groups:
        return False
    for group in cs.groups:
        group_ok = True
        for rule in group:
            satisfied = eval_rule(rule, histories)
            state = rule_states[id(rule)]
            windowed = state.push(satisfied)
            group_ok = group_ok and windowed
        if group_ok:
            return True
    return False

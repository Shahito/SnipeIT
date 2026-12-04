"""
engine/decision.py - StrategyEngine: strategy decision logic - indicators,
entry/exit rule evaluation, HTF alignment, current SL/TP/TSL levels, and
whether a candle is ambiguous for an open position's price-tracking
(entry_price, entry_atr, trailing_high, highest_high, lowest_low).

It has no knowledge of capital, order quantities, fees, slippage, fills,
ambiguity RESOLUTION or trade records - that is the adapter's job (see
adapters/backtest/). Keeping decision logic separate from execution
details makes each side easier to reason about and test independently.

Positions are tracked by `position_id` - a plain string the caller
chooses and must stay consistent for that position's whole lifetime.
Every position-lifecycle method (open_position / close_position /
resolve_risk / set_trailing_high) takes one, and each position carries
its own `risk` config, captured at open time.
"""

from __future__ import annotations

from dataclasses import dataclass, field

from .candle import Candle, HtfAggregator, timeframe_minutes
from .indicators import IndicatorKey, IndicatorManager
from .conditions import ConditionSet, RefHistory, RuleState, eval_condition_set
from .risk import RiskConfig, stop_target_prices, tsl_percent_at_entry, detect_ambiguous_candle
from .conditions import RefSpec
from .warmup import warmup_candles_for_refs


@dataclass
class PositionRisk:
    """Price-tracking state for ONE open position - NOT capital/qty/fees,
    those are the adapter's job (see adapters/backtest/positions.py).

    `risk` is this position's own risk config, captured at open time -
    it defaults to the strategy's configured RiskConfig when the caller
    doesn't pass one explicitly to open_position()."""
    entry_price: float
    entry_atr: float | None
    trailing_high: float
    highest_high: float
    lowest_low: float
    risk: RiskConfig


@dataclass
class PositionSnapshot:
    sl_price: float | None
    tp_price: float | None
    tsl_pct: float | None
    ambiguous: bool
    ambiguous_reason: str | None
    prev_highest_high: float
    prev_lowest_low: float
    highest_high: float
    lowest_low: float
    # trailing_high as it stood BEFORE this candle - what ambiguity
    # detection used. The adapter resolves this candle (trivially, when
    # not ambiguous: max(trailing_high_before, candle.high); via finer
    # data or direct observation otherwise) and must report the result
    # back through StrategyEngine.set_trailing_high() before the next
    # candle - an ambiguous candle's TRUE trailing high can legitimately
    # be LESS than its full high (a stop may have fired before price
    # reached that high).
    trailing_high_before: float


@dataclass
class SignalStep:
    entry_signal: bool
    exit_signal: bool
    atr_prev: float | None          # ATR known as of the PREVIOUS candle's
                                     # close - the adapter uses it for THIS
                                     # candle's entry (never this candle's
                                     # own ATR, which needs its own high/low)


class StrategyEngine:
    def __init__(self, base_timeframe: str, entry_conditions: list, exit_conditions: list,
                 risk: RiskConfig, atr_period: int = 14):
        self.base_tf_minutes = timeframe_minutes(base_timeframe)
        self.risk = risk
        self.entry_cs = ConditionSet.from_raw(entry_conditions)
        self.exit_cs = ConditionSet.from_raw(exit_conditions)

        all_refs = self.entry_cs.all_refs() + self.exit_cs.all_refs()

        # Only HTF (slower) refs make sense: the engine advances once per
        # base candle, a sub-candle ref would be a misleading single
        # snapshot instead of the many updates it implies.
        for ref in all_refs:
            if ref.timeframe and ref.timeframe != base_timeframe \
                    and timeframe_minutes(ref.timeframe) < self.base_tf_minutes:
                raise ValueError(
                    f"Timeframe '{ref.timeframe}' is finer than the strategy's own "
                    f"'{base_timeframe}' - only higher (slower) timeframes are supported "
                    f"for indicator refs. If you need {ref.timeframe} resolution, set it "
                    f"as the strategy's timeframe instead."
                )

        base_keys: dict[IndicatorKey, int] = {}
        htf_refs: dict[str, dict[IndicatorKey, int]] = {}
        for ref in all_refs:
            max_off = max(self.entry_cs.max_offset_for(ref), self.exit_cs.max_offset_for(ref))
            if ref.timeframe is None or ref.timeframe == base_timeframe:
                base_keys[ref.key()] = max(base_keys.get(ref.key(), 0), max_off)
            else:
                d = htf_refs.setdefault(ref.timeframe, {})
                d[ref.key()] = max(d.get(ref.key(), 0), max_off)

        # Risk needs ATR too, one candle lagged - always tracked even if
        # no condition ever references ATR directly.
        self._atr_key = IndicatorKey("ATR", atr_period)
        if risk.needs_atr:
            base_keys[self._atr_key] = max(base_keys.get(self._atr_key, 0), 1)

        self._base_mgr = IndicatorManager(list(base_keys.keys()))
        self._histories: dict = {}
        self._rule_states: dict = {}
        for group in self.entry_cs.groups + self.exit_cs.groups:
            for rule in group:
                self._rule_states[id(rule)] = RuleState(rule)

        for ref in {r for r in all_refs if r.timeframe is None or r.timeframe == base_timeframe}:
            self._ensure_history(ref, base_keys[ref.key()])

        self._htf_aggs: dict[str, HtfAggregator] = {}
        self._htf_mgrs: dict[str, IndicatorManager] = {}
        self._htf_last_value: dict = {}  # (timeframe, IndicatorKey) -> last closed value
        for tf, keys in htf_refs.items():
            self._htf_aggs[tf] = HtfAggregator(timeframe_minutes(tf), self.base_tf_minutes)
            self._htf_mgrs[tf] = IndicatorManager(list(keys.keys()))
            for key in keys:
                self._htf_last_value[(tf, key)] = None
        for ref in {r for r in all_refs if r.timeframe is not None and r.timeframe != base_timeframe}:
            max_off = htf_refs[ref.timeframe][ref.key()]
            self._ensure_history(ref, max_off)

        self.positions: dict[str, PositionRisk] = {}
        self._prev_atr: float | None = None
        self._all_refs = all_refs
        self._base_timeframe = base_timeframe

    @property
    def position_count(self) -> int:
        return len(self.positions)

    def position_ids(self) -> list[str]:
        return list(self.positions.keys())

    def warmup_candles_needed(self) -> int:
        """Base-timeframe candles the adapter must feed before the period
        it wants real decisions for: indicator convergence time PLUS the
        lookback/offset margin (the two stack - see engine/warmup.py and
        ConditionSet.max_history_needed)."""
        refs = list(self._all_refs)
        if self.risk.needs_atr:
            refs = refs + [RefSpec("ATR", self._atr_key.period)]
        convergence = warmup_candles_for_refs(refs, self.base_tf_minutes)
        history_margin = max(self.entry_cs.max_history_needed(), self.exit_cs.max_history_needed())
        return convergence + history_margin

    def _ensure_history(self, ref, max_offset: int) -> None:
        from .conditions import _ref_id
        rid = (ref.indicator, ref.period, ref.source, ref.timeframe, ref.settings)
        if rid not in self._histories:
            self._histories[rid] = RefHistory(max_offset)

    # --- position lifecycle, called by the adapter once a fill is known.
    # `position_id` is chosen by the caller and must stay the same for
    # that position's whole lifetime - see the module docstring. ---

    def open_position(self, position_id: str, candle: Candle, entry_price: float,
                       entry_atr: float | None, risk: RiskConfig | None = None) -> None:
        """`candle` is the FILL candle - the rest of it, from the fill
        price (its open) onward, still counts toward MAE/MFE/TSL: a wide
        entry-candle wick must not be invisible to MFE just because the
        entry happened partway through it. `risk` defaults to the
        strategy's own configured RiskConfig; pass a different one to
        give this specific position its own SL/TP/TSL (see PositionRisk's
        docstring)."""
        self.positions[position_id] = PositionRisk(
            entry_price=entry_price,
            entry_atr=entry_atr,
            trailing_high=entry_price,
            highest_high=max(entry_price, candle.high),
            lowest_low=min(entry_price, candle.low),
            risk=risk if risk is not None else self.risk,
        )

    def close_position(self, position_id: str) -> None:
        self.positions.pop(position_id, None)

    def set_trailing_high(self, position_id: str, value: float) -> None:
        """Adapter calls this after resolving the candle it just got a
        snapshot for, with the TRUE trailing high reached (see
        PositionSnapshot.trailing_high_before). Must be called before the
        next resolve_risk() for this position, or the next candle's
        ambiguity check and SL/TSL levels would be computed off a stale
        value."""
        if position_id in self.positions:
            self.positions[position_id].trailing_high = value

    # --- called once per closed candle, BEFORE the adapter acts on any
    # pending entry/exit for that candle (so a signal detected here can
    # only ever be acted on starting the NEXT candle - the one-candle
    # delay that keeps every signal look-ahead-free) ---

    def advance(self, candle: Candle) -> SignalStep:
        self._base_mgr.update(candle)
        for tf, agg in self._htf_aggs.items():
            closed = agg.push(candle)
            if closed is not None:
                self._htf_mgrs[tf].update(closed)
                for key in list(self._htf_mgrs[tf]._values.keys()):
                    self._htf_last_value[(tf, key)] = self._htf_mgrs[tf].value(key)

        for rid, hist in self._histories.items():
            indicator, period, source, timeframe, settings = rid
            key = IndicatorKey(indicator, period, source, settings)
            if timeframe is None:
                hist.push(self._base_mgr.value(key))
            else:
                hist.push(self._htf_last_value.get((timeframe, key)))

        entry_signal = eval_condition_set(self.entry_cs, self._histories, self._rule_states) \
            if self.entry_cs.groups else False
        exit_signal = eval_condition_set(self.exit_cs, self._histories, self._rule_states) \
            if self.exit_cs.groups else False

        atr_prev = self._prev_atr
        self._prev_atr = self._base_mgr.value(self._atr_key) if self.risk.needs_atr else None

        return SignalStep(entry_signal=entry_signal, exit_signal=exit_signal, atr_prev=atr_prev)

    # --- called once per closed candle, per open position, AFTER the
    # adapter has settled any entry/exit fill for that same candle
    # (open_position/close_position above) - so a freshly-opened
    # position's OWN fill candle is resolved against the rest of its own
    # range, and a just-closed position isn't resolved again. With
    # several positions open, the adapter calls this once per id; each
    # call is fully independent of the others. ---

    def resolve_risk(self, position_id: str, candle: Candle, freshly_opened: bool) -> PositionSnapshot | None:
        p = self.positions.get(position_id)
        if p is None:
            return None

        if freshly_opened:
            # No prior extreme exists yet this trade - falls back to
            # entry_price, and the range is already merged by
            # open_position(), so it is NOT re-merged here.
            prev_hh, prev_ll = p.entry_price, p.entry_price
        else:
            prev_hh, prev_ll = p.highest_high, p.lowest_low
            p.highest_high = max(p.highest_high, candle.high)
            p.lowest_low = min(p.lowest_low, candle.low)

        tsl_pct = tsl_percent_at_entry(p.risk, p.entry_atr, p.entry_price) \
            if p.risk.tsl_val is not None else None
        sl_price, tp_price = stop_target_prices(p.entry_price, p.risk, p.entry_atr, tsl_pct)

        trailing_high_before = p.trailing_high
        ambiguous, reason = detect_ambiguous_candle(
            candle.low, candle.high, sl_price, tp_price, tsl_pct,
            trailing_high_before, prev_hh, prev_ll,
        )
        return PositionSnapshot(
            sl_price=sl_price, tp_price=tp_price, tsl_pct=tsl_pct,
            ambiguous=ambiguous, ambiguous_reason=reason,
            prev_highest_high=prev_hh, prev_lowest_low=prev_ll,
            highest_high=p.highest_high, lowest_low=p.lowest_low,
            trailing_high_before=trailing_high_before,
        )

# Adding a new technical indicator to SnipeIT

An indicator lives in **five places**. Two of them compute it (and must agree to the last digit), three make it usable:

| Layer | Files | Role |
|---|---|---|
| Python engine | `python/snipeit_engine/engine/indicators.py`, `engine/warmup.py` | **Source of truth.** The real backtest runs here, candle by candle. |
| JS engine | `src/utils/indicatorEngine.js` | Draws indicators on the trade chart (`GET /api/jobs/:id/candles`). Never used for results. |
| Parity check | `python/tests/parity_export.py`, `test/consistency/indicatorParity.test.js` | Proves the two engines agree on the same candles. |
| API | `src/services/strategyService.js`, `src/config/indicatorSettings.js` | Rejects strategies that use unknown indicators or out-of-range settings. |
| Frontend | `public/js/indicator-config.js`, `indicator-picker.js`, `trade-chart.js`, `public/locales/*.json` | Makes it selectable, translated and (optionally) charted. |

Nothing fails loudly when one of them is forgotten. The usual symptoms:

| Forgotten | Symptom |
|---|---|
| Python engine | the job ends in error: `Unknown indicator 'ROC'` |
| Python warm-up | the first simulated candles use a not-yet-converged value (silently wrong) |
| JS `computeColumns()` dispatch | backtest is correct, the indicator is **missing on the chart**, the parity test stays green |
| API `validIndicators` | every strategy save using it is rejected with `CONDITIONS_INVALID` |
| API settings table | saving a rule with `settings` is rejected with `CONDITIONS_INVALID` |
| Frontend config | the indicator simply never shows up in the editor |

The worked example throughout is **ROC** (Rate of Change): period-based, one output column, no `source`, no settings. Variants (source, settings, several outputs) are called out where they differ.

## 0. Pick your identifiers

- **Indicator key**: `UPPER_SNAKE_CASE`, e.g. `ROC`. This exact string is used in the strategy `conditions` JSON, in the Python engine, in the JS engine, in the API whitelist and in the frontend arrays. It must match byte for byte everywhere.
- **Column name** (JS engine and parity only): `RSI_14`, `EMA_VOLUME_20`, `MACD_signal_12_26_9`, `BB_UPPER_20`, `VWAP`. The Python engine has no column names: it reads values by `IndicatorKey(name, period, source, settings)`. The column name is what the JS engine puts in the `/candles` response and what the parity test compares.
- **Shape**: one output (`RSI`) or several outputs sharing one calculation (`MACD`, `MACD_SIGNAL`, `MACD_HIST` are three indicator keys over one core).
- **Defaults**: the default period must be the same in four places (class default and `make_indicator` in Python, `REGISTRY` in JS, `INDICATOR_DEFAULT_PERIOD` in the frontend).

## 1. Python engine - `python/snipeit_engine/engine/indicators.py`

Every indicator is a small state machine: `update(candle) -> float | None`, called **exactly once per closed candle, in order**. Keep the state you need (a `deque`, a running average) and never re-scan history.

1. Write the class. `None` means "not enough history yet".

   ```python
   class Roc(Indicator):
       """Rate of change in percent over `period` candles."""

       def __init__(self, period: int = 10):
           self.period = period
           self._closes: deque = deque(maxlen=period + 1)

       def update(self, candle: Candle) -> float | None:
           self._closes.append(candle.close)
           if len(self._closes) <= self.period:
               return None
           prev = self._closes[0]
           return None if prev == 0 else (candle.close - prev) / prev * 100
   ```

2. Register it in **two places** (there is no registry dict, names are matched in code):

   - `make_indicator()`:
     ```python
     if key.name == "ROC":
         return Roc(key.period or 10)
     ```
   - `_build_core()`, in the first `if` that lists the single-output indicators:
     ```python
     if name in ("RSI", "EMA", "SMA", "ATR", "ROC", "VWAP") or name in SOURCE_FIELD:
     ```

3. **If it takes a `source`** (like `EMA` on volume): accept `source` in `__init__` and read values with `_source_value(candle, self.source)`. `SOURCE_FIELD` already maps `CLOSE`, `VOLUME`, `HIGH`, `LOW`, `OPEN`.

4. **If it takes settings** beyond period and source (like Bollinger's `std_dev`): read them in `_build_core` from the `settings` dict, with a default:
   ```python
   core = Bollinger(ind_key.period or 20, settings.get("std_dev", 2.0))
   ```
   Then register the setting in the API table (section 5) and in the frontend (section 6). The key name (`std_dev`) must be identical in the three places.

5. **If it has several outputs** (like MACD): write a core class with a single `update(candle) -> None` that sets one attribute per output, then:
   - add each output name to `GROUP_OF`, mapped to one group name (`"BB_UPPER": "BB"`, `"BB_MID": "BB"`, ...);
   - add a branch in `_build_core` that builds the core and the `outputs` mapping (`{"BB_MID": "mid", ...}`).
   `IndicatorManager` then advances the core once per candle however many outputs a strategy references.

6. Nothing else in the engine needs to change: rules, comparisons, offsets, lookback and higher-timeframe handling are generic over indicator names (`engine/conditions.py` builds an `IndicatorKey` from the rule and asks the manager for its value).

### Warm-up - `python/snipeit_engine/engine/warmup.py`

Indicators need history before the first simulated candle so they have converged. `indicator_warmup(name, period, settings)` returns how many candles to pre-feed:

- plain rolling window (SMA, Bollinger, VWAP, raw prices, ROC): `2 * period`, the default branch, nothing to do;
- standard EMA (`alpha = 2 / (period + 1)`): `4 * period` (`_EMA_FACTOR`), add a branch for your name next to `EMA`;
- **Wilder smoothing** (`alpha = 1 / period`, converges much slower): `8 * period` (`_WILDER_FACTOR`), add the name to `_WILDER_INDICATORS` **and** to `_DEFAULT_PERIOD`;
- several stacked smoothings (MACD, Stoch RSI): add a branch that sums the stacked windows.

Underestimating this does not crash anything: it silently gives wrong values on the first candles.

### Python test - `python/tests/test_indicators_parity.py`

This script compares the engine to plain pandas formulas, candle by candle. Add a reference function (`ref_roc`), an entry in `ref`, the `IndicatorKey` in `keys` and its name in `ref_name_for_key`. Run it with the project's environment (it needs numpy and pandas):

```bash
python3 python/tests/test_indicators_parity.py
```

## 2. JS engine - `src/utils/indicatorEngine.js`

An independent, hand-written port, vectorized over arrays. It is **not** a transpile of the Python code, so mirror the semantics, not just the output on the fixture.

1. `REGISTRY` (naming and defaults only, the math is separate):
   ```js
   ROC: { params: { period: 10 } },
   ```
   Add `sources: [...]` if it takes a source, `extra: { ... }` with defaults if it takes settings (see `MACD`).

2. `FIXED_MINIMUMS`: only if its warm-up is a fixed number of candles regardless of period (like `MACD`).

3. `columnName()`: a `case` returning exactly the column name used by the parity test:
   ```js
   case "ROC": return `ROC_${p}`
   ```

4. The math function. Reuse the existing primitives (`ewm`, `rollingMean`, `rollingStd`) when the Python side uses the matching operation.
   ```js
   function computeROC(close, period) {
     const n = close.length
     const out = new Array(n).fill(NaN)
     for (let i = period; i < n; i++) {
       const prev = close[i - period]
       if (prev === 0 || Number.isNaN(prev) || Number.isNaN(close[i])) continue
       out[i] = (close[i] - prev) / prev * 100
     }
     return out
   }
   ```
   Careful with `ewm()` and `NaN` in the middle of a series: the JS helper keeps its state and resumes, pandas carries the last value through the gap and decays its weight, so the two disagree after an internal gap (not after a leading one).

5. **Wire it into `computeColumns()`** (the step the parity test cannot catch):
   ```js
   case "ROC": columns[col] = computeROC(ohlcv.close, p); break
   ```
   For several outputs, add an `if ([...].includes(indicator))` block modelled on `MACD`, `BB_*` or `STOCH_RSI_*`, with its own cache key so the shared calculation runs once.

6. Export the function in `module.exports` (the parity test imports it).

Naming quirk: the raw close price is `CLOSE` in Python, the API and the frontend, but `PRICE` in this JS file. It has no visible effect because raw prices are never drawn (`kindOf()` returns `'skip'`). For a **new** raw source, use the same key everywhere.

## 3. Parity check

1. `python/tests/parity_export.py`: add one entry to `COLUMNS` (column name to `IndicatorKey`):
   ```python
   "ROC_10": IndicatorKey("ROC", 10),
   ```
2. `test/consistency/indicatorParity.test.js`: compute the same column with the JS function, in the object returned by `jsColumns()` (same column name):
   ```js
   ROC_10: engine.computeROC(close, 10),
   ```
3. Run:
   ```bash
   npm run test:consistency
   ```
   A new `ROC_10: JS matches Python` test appears. Each column is its own test, so a failure names the column and the first mismatching candles. A value differing by more than `1e-6` absolute and `1e-9` relative fails, on `test/fixtures/candles.json`.
   A last test fails if the Python side exports a column the JS side does not check, so forgetting step 2 is caught.

`parity_export.py` only imports the pure-Python part of the engine, so this check needs `python3` 3.10+ on the `PATH`, not numpy or pandas. Without `python3`, the parity tests are reported as skipped, not failed.

**What this test does not catch.** It calls `engine.computeROC` directly, never `computeColumns()`. Forgetting step 5 of section 2 leaves the math correct, the test green, and the indicator missing from every real `/candles` response. Check the real pipeline with a throwaway script:

```js
const engine = require('./src/utils/indicatorEngine')
const ohlcv = { time: [1,2,3,4,5,6], open: [1,2,3,4,5,6], high: [2,3,4,5,6,7],
                low: [0,1,2,3,4,5], close: [10,11,12,13,14,15], volume: [5,5,5,5,5,5] }
const needed = [{ indicator: 'ROC', period: 3, source: null, timeframe: null, settings: null }]
console.log(engine.computeColumns(needed, ohlcv))   // must contain ROC_3
```

and the Python side through the manager:

```python
from snipeit_engine.engine.indicators import IndicatorKey, IndicatorManager
key = IndicatorKey("ROC", 3)
manager = IndicatorManager([key])
# feed Candle objects with manager.update(candle), then read manager.value(key)
```

Both must give the same numbers (here `30, 27.27, 25` from the 4th candle).

## 4. Higher timeframes - nothing to do

A rule can reference an indicator on a timeframe higher than the strategy's. The Python engine builds one `IndicatorManager` per timeframe and the JS engine merges columns with an `@timeframe` suffix. Both are generic over indicator names.

## 5. API - input validation

**`src/services/strategyService.js`**, in `validateConditions()`:

1. Add the key to `validIndicators`:
   ```js
   'ATR', 'ROC', 'VWAP', 'CLOSE', 'VOLUME', 'HIGH', 'LOW', 'OPEN',
   ```
2. If it takes a source, add the key to `indicatorsWithSources` (and a new source type to `validSources`, which must also exist in Python's `SOURCE_FIELD` and the JS `SOURCE_SERIES`).

Already enforced for every indicator, nothing to add: period an integer from 1 to 500, offsets up to 500, `lookback` up to 500, at most 50 rules per strategy, unknown rule fields rejected.

**Settings: `src/config/indicatorSettings.js`.** If the indicator has settings, add one entry. It is the single place that defines the allowed keys and their range:

```js
const SMOOTHED_ROC = { smooth: { min: 1, max: 50, int: true } }   // illustrative

const INDICATOR_SETTINGS = {
  ...,
  ROC: SMOOTHED_ROC,
}
```

This table drives both the rule validation (unknown keys, non-numbers, values out of range and non-integers are rejected) and the sweep key whitelist, so a setting can be swept with no further change. A setting key not in the table is refused, both in a plain strategy and in a sweep.

**Unit test.** Add a case to `test/unit/strategyValidation.test.js` (a rule using the indicator is accepted, a bad setting is refused) and run `npm test`.

## 6. Frontend - making it selectable

`condition-renderer.js`, `condition-settings.js`, `strategy-form.js` and `sweep-labels.js` are data driven. Only touch the config.

**`public/js/indicator-config.js`:**

1. `INDICATORS`: add the id.
2. `INDICATORS_WITH_PERIOD`: if it takes a period.
3. `INDICATOR_DEFAULT_PERIOD`: must equal the Python and JS default.
4. `INDICATORS_WITH_SOURCES`: if it takes a source.
5. `INDICATOR_EXTRA_PARAMS`: if it has settings. The `key`s must equal the Python `settings.get(...)` keys and the API table keys, and `min`/`max` should mirror the API table (the API is the one that enforces them).
6. `INDICATORS_NO_COMBINE`: only to forbid "combine with another indicator" (oscillators such as `RSI`).

```js
const INDICATORS = [..., 'ATR', 'ROC', 'VWAP', ...]
const INDICATOR_DEFAULT_PERIOD = { ..., ATR: 14, ROC: 10 }
```

**`public/js/indicator-picker.js`:** add an entry to the right category in `window.INDICATOR_CATEGORIES` (`momentum`, `trend`, `volatility`, `price_volume`), or a new category:

```js
{ value: 'ROC', labelKey: 'picker.ind.roc' },
```

## 7. i18n - `public/locales/en.json` and `fr.json`

Add `"picker.ind.<name>"` to **both** files, at the **same position** (key order is checked, not only the key set):

```json
"picker.ind.stoch_rsi_d": "Stochastic RSI %D",
"picker.ind.roc": "Rate of Change",
```

New settings need their `labelKey`s too (reuse the `settings.macd.*` pattern). Then:

```bash
npm run test:consistency
```

`i18nLocales` fails when a key is missing in one file, the order differs, a value is empty or the `{placeholders}` differ. `i18nKeys` fails when code uses a key declared in neither file (a `labelKey` in a config object counts as used), and when a declared key is not used anywhere.

## 8. Chart display - `public/js/trade-chart.js` (optional)

Being in `INDICATORS` makes the indicator usable in conditions and backtests. It does **not** draw it on the chart: that is a separate step, driven by column-name prefixes.

1. `kindOf(label)` decides the pane:
   - `'overlay'`: price scale, shares the candle pane (EMA/SMA on price, Bollinger, VWAP). **The default**, so a price-unit indicator needs no change;
   - `'oscillator'`: the shared 0 to 100 pane (RSI, Stoch RSI);
   - `'macd'`: one pane per MACD family; `'atr'`: dedicated ATR pane;
   - `'volume'`: contract-unit pane (EMA/SMA on volume);
   - `'skip'`: not drawn (raw `PRICE`/`VOLUME`/`HIGH`/`LOW`/`OPEN`).

   ROC is a percentage, not a price, so as an `'overlay'` it would be drawn on the wrong scale. Give it its own pane:
   ```js
   if (label.startsWith('ROC_')) return 'roc'
   ```
   plus a matching `paneEntries.push({ ... kind: 'roc' ... })` block (copy the `atr` one, the simplest) and the `chart.pane.roc` / `chart.unit.roc` i18n keys.

2. `shortLabel(rawLabel)`: a friendly legend name, optional.
   ```js
   if (base.startsWith('ROC_')) return `ROC ${base.slice(4)}` + suffix
   ```

## 9. Checklist

1. `python/snipeit_engine/engine/indicators.py`: class, `make_indicator()`, `_build_core()` (+ `GROUP_OF` for several outputs)
2. `python/snipeit_engine/engine/warmup.py`: `_WILDER_INDICATORS` / `_DEFAULT_PERIOD` / branch, if not a plain rolling window
3. `python/tests/test_indicators_parity.py`: reference formula, key, name mapping
4. `src/utils/indicatorEngine.js`: `REGISTRY`, `columnName()`, `compute<Name>()`, **`computeColumns()` case**, export
5. `python/tests/parity_export.py`: entry in `COLUMNS`
6. `test/consistency/indicatorParity.test.js`: entry in `jsColumns()`
7. `src/services/strategyService.js`: `validIndicators` (+ `indicatorsWithSources`)
8. `src/config/indicatorSettings.js`: entry, only if it has settings
9. `test/unit/strategyValidation.test.js`: a case for the new indicator
10. `public/js/indicator-config.js`: `INDICATORS` (+ period, sources, default period, extra params, no-combine)
11. `public/js/indicator-picker.js`: entry in `INDICATOR_CATEGORIES`
12. `public/locales/en.json` + `fr.json`: `picker.ind.<name>` at the same position
13. `public/js/trade-chart.js`: `kindOf()` + `shortLabel()`, only if it should be charted
14. Release: a worker with the new engine must be published, then raise `MIN_WORKER_VERSION` on the server so older workers (which do not know the indicator) are refused and old cached results are not reused

Verification, in order:

```bash
python3 python/tests/test_indicators_parity.py   # Python engine against pandas (needs numpy and pandas)
npm test                                         # unit tests + consistency checks (languages, JS vs Python engine)
```

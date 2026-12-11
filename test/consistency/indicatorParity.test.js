// The JS indicator engine (src/utils/indicatorEngine.js) draws the chart, the Python engine
// (python/snipeit_engine/engine/indicators.py) runs the backtest. Both must give the same
// values on the same candles, so the chart shows what the backtest actually saw.
//
// python/tests/parity_export.py runs the Python engine on test/fixtures/candles.json and prints
// the columns as JSON. Needs python3 on the PATH (no extra package). Skipped when it is missing.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync, spawnSync } = require('node:child_process')

const engine = require('../../src/utils/indicatorEngine')

const ABS_TOL = 1e-6
const REL_TOL = 1e-9

const hasPython = spawnSync('python3', ['--version']).status === 0

const same = (a, b) => {
  if (a === null || b === null) return a === b
  const diff = Math.abs(a - b)
  return diff <= ABS_TOL || diff <= REL_TOL * Math.max(Math.abs(a), Math.abs(b))
}
const nullable = (arr) => arr.map(v => (v === undefined || Number.isNaN(v) ? null : v))

// JS columns, named exactly like the keys of COLUMNS in python/tests/parity_export.py
function jsColumns() {
  const candles = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'candles.json'), 'utf8'))
  const time = candles.map(c => Math.floor(new Date(c.timestamp).getTime() / 1000)) // epoch seconds, as /candles sends
  const close = candles.map(c => c.close)
  const high = candles.map(c => c.high)
  const low = candles.map(c => c.low)
  const volume = candles.map(c => c.volume)

  const macd = engine.computeMACD(close, 12, 26, 9)
  const bollinger = engine.computeBollinger(close, 20, 2.0)
  const stoch = engine.computeStochRSI(close, 14, 3, 3)

  return {
    RSI_14: engine.computeRSI(close, 14),
    EMA_20: engine.computeEMA(close, 20),
    EMA_VOLUME_20: engine.computeEMA(volume, 20),
    SMA_20: engine.computeSMA(close, 20),
    SMA_VOLUME_20: engine.computeSMA(volume, 20),
    MACD_12_26_9: macd.macd,
    MACD_signal_12_26_9: macd.signal,
    MACD_histogram_12_26_9: macd.hist,
    BB_MID_20: bollinger.mid,
    BB_UPPER_20: bollinger.upper,
    BB_LOWER_20: bollinger.lower,
    ATR_14: engine.computeATR(high, low, close, 14),
    STOCH_RSI_K_14: stoch.k,
    STOCH_RSI_D_14: stoch.d,
    VWAP: engine.computeVWAP(time, high, low, close, volume),
  }
}

const js = jsColumns()
const python = hasPython
  ? JSON.parse(execFileSync('python3', [path.join(__dirname, '..', '..', 'python', 'tests', 'parity_export.py')], { maxBuffer: 50 * 1024 * 1024 }).toString())
  : {}

for (const [name, jsValues] of Object.entries(js)) {
  test(`${name}: JS matches Python`, { skip: !hasPython && 'python3 not found' }, () => {
    const pyValues = python[name]
    assert.ok(pyValues, `column "${name}" is missing on the Python side`)
    assert.equal(jsValues.length, pyValues.length, 'length mismatch')
    const mismatches = []
    nullable(jsValues).forEach((value, i) => {
      if (!same(value, pyValues[i])) mismatches.push(`idx ${i}: JS=${value} PY=${pyValues[i]}`)
    })
    assert.equal(mismatches.length, 0, `${mismatches.length} mismatch(es), first 5:\n  ${mismatches.slice(0, 5).join('\n  ')}`)
  })
}

test('the Python side exports no column the JS side does not check', { skip: !hasPython && 'python3 not found' }, () => {
  const extra = Object.keys(python).filter(name => !(name in js))
  assert.deepEqual(extra, [])
})

// Sweep expansion: number of runs, limits, forbidden keys
const test = require('node:test')
const assert = require('node:assert/strict')

const { resolveSweep, SWEEP_MAX_COMBINATIONS } = require('../../src/utils/sweepEngine')

const base = { pairs: ['BTC/USDT'], timeframe: '1h', positionSize: 10 }

test('no sweep marker: one run per pair', () => {
  const r = resolveSweep({ ...base, pairs: ['BTC/USDT', 'ETH/USDT'] })
  assert.equal(r.totalRuns, 2)
})

test('axes multiply: 2 pairs x 3 sizes = 6 runs', () => {
  const r = resolveSweep({ ...base, pairs: ['BTC/USDT', 'ETH/USDT'], positionSize: { sweep: [5, 10, 20] } })
  assert.equal(r.totalRuns, 6)
  assert.ok(r.combinations.every(c => typeof c.resolved.positionSize === 'number'))
})

test('too many combinations is refused before any expansion', () => {
  const values = Array.from({ length: SWEEP_MAX_COMBINATIONS + 1 }, (_, i) => i + 1)
  assert.throws(() => resolveSweep({ ...base, positionSize: { sweep: values } }), /SWEEP_TOO_LARGE/)
})

test('an empty axis or an unknown key is refused', () => {
  assert.throws(() => resolveSweep({ ...base, positionSize: { sweep: [] } }), /SWEEP_AXIS_EMPTY/)
  assert.throws(() => resolveSweep({ ...base, notAKnownKey: 1 }), /SWEEP_KEY_NOT_ALLOWED/)
})

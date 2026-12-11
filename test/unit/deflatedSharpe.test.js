// Deflated Sharpe ratio: normal helpers, PSR, expected max Sharpe, sweep level DSR
const test = require('node:test')
const assert = require('node:assert/strict')

const { normCdf, normInv, psr, expectedMaxSharpe, computeSweepDsr } = require('../../src/utils/deflatedSharpe')

const near = (actual, expected, tolerance) =>
  assert.ok(actual !== null && Math.abs(actual - expected) <= tolerance, `expected ${expected}, got ${actual}`)

const job = (id, sharpe, periodsPerYear = 365) =>
  ({ id, returnStats: { sharpe, skew: 0, kurtosis: 3, obs: 365, periodsPerYear } })

test('normal distribution helpers', () => {
  near(normCdf(0), 0.5, 1e-7)
  near(normCdf(1.96), 0.9750021, 1e-6)
  near(normCdf(-1.96), 0.0249979, 1e-6)
  near(normInv(0.975), 1.959964, 1e-5)
  near(normInv(0.001), -3.090232, 1e-5)
  assert.ok(Number.isNaN(normInv(0)) && Number.isNaN(normInv(1)))
})

test('psr: probabilistic Sharpe ratio', () => {
  near(psr(0.1, 0, 3, 251, 0), 0.9426253, 1e-5)
  near(psr(0.05, -0.5, 6, 400, 0.02), 0.7227385, 1e-5) // fat tails and negative skew
  near(psr(0.1, 0, 3, 251, 0.1), 0.5, 1e-7) // at the benchmark
  assert.equal(psr(NaN, 0, 3, 251), null)
  assert.equal(psr(0.1, 0, 3, 1), null)
})

test('expectedMaxSharpe', () => {
  near(expectedMaxSharpe(10, 1), 1.5745983, 1e-5)
  near(expectedMaxSharpe(1000, 1), 3.2551215, 1e-5)
  near(expectedMaxSharpe(100, 0.5), 1.2653014, 1e-5) // scales with the std
  assert.equal(expectedMaxSharpe(1, 1), 0)
  assert.ok(expectedMaxSharpe(100, 1) > expectedMaxSharpe(10, 1))
})

test('a sweep needs two distinct trials to get a DSR', () => {
  assert.equal(computeSweepDsr([job(1, 0.1)]).size, 0)
  // same result hash = same trial
  const twins = computeSweepDsr([{ ...job(1, 0.1), resultHash: 'a' }, { ...job(2, 0.1), resultHash: 'a' }])
  assert.equal(twins.size, 0)
})

test('sweep DSR deflates and keeps the Sharpe ordering', () => {
  const sweep = [job(1, 0.12), job(2, 0.02), job(3, 0.05), job(4, -0.03), job(5, 0.08)]
  const deflated = computeSweepDsr(sweep)
  assert.equal(deflated.size, sweep.length)
  assert.ok(deflated.get(1) < psr(0.12, 0, 3, 365, 0)) // below the plain PSR
  assert.ok(deflated.get(1) > deflated.get(5) && deflated.get(5) > deflated.get(4))
})

test('runs without stats are skipped', () => {
  const result = computeSweepDsr([job(1, 0.1), { id: 2, returnStats: null }, job(3, 0.05)])
  assert.ok(!result.has(2))
  assert.equal(result.size, 2)
})

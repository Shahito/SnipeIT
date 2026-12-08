// What a worker sends back must be checked before it reaches the database
const test = require('node:test')
const assert = require('node:assert/strict')

const { validateResultPayload } = require('../../src/utils/resultValidation')

const good = {
  pnlPercent: 12.5, totalTrades: 40, winRate: 55, maxDrawdown: 8, profitFactor: null,
  returnStats: { sharpe: 0.1, skew: 0, kurtosis: 3, obs: 300, periodsPerYear: 365 },
}

test('a normal result is accepted', () => {
  assert.equal(validateResultPayload({ success: true, result: good }), null)
})

test('success must be a real boolean', () => {
  assert.ok(validateResultPayload({ success: 'false', result: good }))
})

test('a failure report only needs a string message', () => {
  assert.equal(validateResultPayload({ success: false, errorMessage: 'boom' }), null)
  assert.ok(validateResultPayload({ success: false, errorMessage: { a: 1 } }))
})

test('numbers must be finite and inside their range', () => {
  assert.ok(validateResultPayload({ success: true, result: { ...good, pnlPercent: '12' } }))
  assert.ok(validateResultPayload({ success: true, result: { ...good, winRate: 120 } }))
  assert.ok(validateResultPayload({ success: true, result: { ...good, totalTrades: 3.5 } }))
  assert.ok(validateResultPayload({ success: true, result: { ...good, maxDrawdown: -1 } }))
})

test('returnStats must be sane', () => {
  assert.ok(validateResultPayload({ success: true, result: { ...good, returnStats: { periodsPerYear: 0 } } }))
})

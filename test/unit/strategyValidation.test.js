// Strategy input checks: nothing here touches the database
const test = require('node:test')
const assert = require('node:assert/strict')

// Stub Prisma so requiring the service needs neither a database nor a generated client
for (const [id, exports] of [
  ['../../src/utils/prisma', {}],
  ['@prisma/client', { Prisma: {}, PrismaClient: class {} }],
]) {
  const file = require.resolve(id, { paths: [__dirname] })
  require.cache[file] = { id: file, filename: file, loaded: true, exports }
}

const { validateStrategy } = require('../../src/services/strategyService')

const rule = (extra = {}) => ({ indicator: 'RSI', operator: '<', value: 30, period: 14, ...extra })

const valid = () => ({
  name: 'My strategy',
  pairs: ['BTC/USDT'],
  timeframe: '1h',
  startDate: '2024-01-01',
  endDate: '2024-06-01',
  initialCapital: 1000,
  positionSize: 10,
  conditions: { entry: [[rule()]], exit: [[rule({ operator: '>', value: 70 })]] },
})

const refused = (data, code) => assert.throws(() => validateStrategy(data), new RegExp(code))
const withRule = (extra) => ({ ...valid(), conditions: { entry: [[rule(extra)]], exit: [[rule({ operator: '>', value: 70 })]] } })

test('a normal strategy is accepted', () => {
  assert.doesNotThrow(() => validateStrategy(valid()))
})

test('basic fields', () => {
  refused({ ...valid(), pairs: ['BTC/' + 'U'.repeat(30)] }, 'PAIRS_INVALID')
  refused({ ...valid(), timeframe: '7m' }, 'TIMEFRAME_INVALID')
  refused({ ...valid(), initialCapital: 'abc' }, 'CAPITAL_INVALID')
  refused({ ...valid(), initialCapital: 5_000_000 }, 'CAPITAL_INVALID')
  refused({ ...valid(), startDate: '2010-01-01' }, 'DATE_RANGE_INVALID')
  refused({ ...valid(), endDate: '2999-01-01' }, 'DATE_RANGE_INVALID')
})

test('3m and 8h timeframes are valid', () => {
  assert.doesNotThrow(() => validateStrategy({ ...valid(), timeframe: '3m' }))
  assert.doesNotThrow(() => validateStrategy({ ...valid(), timeframe: '8h' }))
})

test('trading hours', () => {
  assert.doesNotThrow(() => validateStrategy({ ...valid(), tradingHours: [{ start: '08:00', end: '16:30' }] }))
  refused({ ...valid(), tradingHours: [{ start: '99:99', end: '23:00' }] }, 'TRADING_HOURS_INVALID')
  refused({ ...valid(), tradingHours: [{ start: '22:00', end: '06:00' }] }, 'TRADING_HOURS_INVALID')
})

test('rule fields: types and bounds', () => {
  refused(withRule({ period: '14' }), 'CONDITIONS_INVALID')
  refused(withRule({ period: 14.5 }), 'CONDITIONS_INVALID')
  refused(withRule({ value: 'abc' }), 'CONDITIONS_INVALID')
  refused(withRule({ lookback: 501 }), 'CONDITIONS_INVALID')
  refused(withRule({ offset: 501 }), 'CONDITIONS_INVALID')
  refused(withRule({ lookbackMode: 'some' }), 'CONDITIONS_INVALID')
  assert.doesNotThrow(() => validateStrategy(withRule({ lookback: 3, lookbackMode: 'all', offset: 2 })))
})

test('rule fields: unknown keys and rule timeframes', () => {
  refused(withRule({ surprise: 1 }), 'CONDITIONS_INVALID')
  refused(withRule({ timeframe: '../../x' }), 'CONDITIONS_INVALID')
  assert.doesNotThrow(() => validateStrategy(withRule({ timeframe: '4h' })))
})

test('rule settings follow the indicator table', () => {
  const macd = (settings) => withRule({ indicator: 'MACD', settings })
  assert.doesNotThrow(() => validateStrategy(macd({ fast: 8, slow: 21, signal: 5 })))
  refused(macd({ fast: 12.5 }), 'CONDITIONS_INVALID') // must be an integer
  refused(macd({ fast: 500 }), 'CONDITIONS_INVALID') // above the table range
  refused(macd({ std_dev: 2 }), 'CONDITIONS_INVALID') // not a MACD setting
  refused(withRule({ settings: { fast: 12 } }), 'CONDITIONS_INVALID') // RSI has no settings
})

test('a sweep marker is allowed on numeric fields, checked value by value', () => {
  assert.doesNotThrow(() => validateStrategy(withRule({ period: { sweep: [10, 14, 20] } })))
  refused(withRule({ period: { sweep: [10, 900] } }), 'CONDITIONS_INVALID')
})

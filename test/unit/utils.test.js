// Small pure helpers: password rules, email canonical form, version compare
const test = require('node:test')
const assert = require('node:assert/strict')

const { evaluatePassword } = require('../../src/utils/passwordPolicy')
const { canonicalizeEmail } = require('../../src/utils/emailNormalize')
const { compareVersions, parseWorkerVersion } = require('../../src/utils/version')

test('password: strong one is valid, weak ones are not', () => {
  assert.equal(evaluatePassword('Abcdef1!').valid, true)
  assert.equal(evaluatePassword('abcdef1!').valid, false) // no uppercase
  assert.equal(evaluatePassword('Abc1!').valid, false) // too short
})

test('password: length is counted in bytes (bcrypt limit)', () => {
  // 40 chars but 80 bytes
  const pw = 'É'.repeat(40) + 'a1!'
  assert.equal(evaluatePassword(pw).checks.length, false)
})

test('email: gmail dots and +tag collapse to one address', () => {
  assert.equal(canonicalizeEmail('J.Doe+test@Gmail.com'), canonicalizeEmail('jdoe@googlemail.com'))
})

test('email: +tag is stripped on hotmail.fr, kept on yahoo.com', () => {
  assert.equal(canonicalizeEmail('a+1@hotmail.fr'), 'a@hotmail.fr')
  assert.equal(canonicalizeEmail('a+1@yahoo.com'), 'a+1@yahoo.com')
})

test('version: compare and parse', () => {
  assert.ok(compareVersions('1.2.0', '1.1.9') > 0)
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0)
  assert.equal(compareVersions('1.2', '1.0.0'), null) // not x.y.z
  assert.equal(parseWorkerVersion('SnipeIT-Worker/1.0.0 (Python 3.12)'), '1.0.0')
  assert.equal(parseWorkerVersion('curl/8.0'), null)
})

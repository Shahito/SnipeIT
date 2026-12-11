const test = require('node:test')
const assert = require('node:assert/strict')

const { evaluatePassword } = require('../../src/utils/passwordPolicy')

test('a strong password is valid, weak ones are not', () => {
  assert.equal(evaluatePassword('Abcdef1!').valid, true)
  assert.equal(evaluatePassword('abcdef1!').valid, false) // no uppercase
  assert.equal(evaluatePassword('Abc1!').valid, false) // too short
})

test('length is counted in bytes (bcrypt limit)', () => {
  // 43 characters but 83 bytes
  const password = 'É'.repeat(40) + 'a1!'
  assert.equal(evaluatePassword(password).checks.length, false)
})

const test = require('node:test')
const assert = require('node:assert/strict')

const { canonicalizeEmail } = require('../../src/utils/emailNormalize')

test('gmail dots and +tag collapse to one address', () => {
  assert.equal(canonicalizeEmail('J.Doe+test@Gmail.com'), canonicalizeEmail('jdoe@googlemail.com'))
})

test('+tag is stripped on hotmail.fr and kept on yahoo.com', () => {
  assert.equal(canonicalizeEmail('a+1@hotmail.fr'), 'a@hotmail.fr')
  assert.equal(canonicalizeEmail('a+1@yahoo.com'), 'a+1@yahoo.com')
})

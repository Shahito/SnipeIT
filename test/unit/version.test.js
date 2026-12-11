const test = require('node:test')
const assert = require('node:assert/strict')

const { compareVersions, parseWorkerVersion } = require('../../src/utils/version')

test('compareVersions orders x.y.z and rejects anything else', () => {
  assert.ok(compareVersions('1.2.0', '1.1.9') > 0)
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0)
  assert.equal(compareVersions('1.2', '1.0.0'), null)
})

test('parseWorkerVersion reads the version from the User-Agent', () => {
  assert.equal(parseWorkerVersion('SnipeIT-Worker/1.0.0 (Python 3.12)'), '1.0.0')
  assert.equal(parseWorkerVersion('curl/8.0'), null)
})

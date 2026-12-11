// en.json and fr.json must describe the same interface: same keys, same order
// (so the files stay diff friendly), no empty values, same {placeholders}.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const LOCALES_DIR = path.join(__dirname, '..', '..', 'public', 'locales')

function load(filename) {
  const raw = fs.readFileSync(path.join(LOCALES_DIR, filename), 'utf8')
  const values = JSON.parse(raw)
  return { filename, raw, values, keys: Object.keys(values) }
}

const en = load('en.json')
const fr = load('fr.json')
const both = [en, fr]

// Fails with the offending items listed, one per line
function assertNone(items, title) {
  assert.equal(items.length, 0, `${title} (${items.length}):\n  - ${items.slice(0, 20).join('\n  - ')}`)
}

test('both files declare the same keys', () => {
  const inFr = new Set(fr.keys)
  const inEn = new Set(en.keys)
  assertNone(en.keys.filter(k => !inFr.has(k)), 'keys in en.json missing from fr.json')
  assertNone(fr.keys.filter(k => !inEn.has(k)), 'keys in fr.json missing from en.json')
})

test('both files declare the keys in the same order', () => {
  const diffs = []
  const length = Math.min(en.keys.length, fr.keys.length)
  for (let i = 0; i < length; i++) {
    if (en.keys[i] !== fr.keys[i]) diffs.push(`position ${i + 1}: en="${en.keys[i]}" fr="${fr.keys[i]}"`)
  }
  assertNone(diffs, 'key order differs between en.json and fr.json')
})

test('no value is empty', () => {
  for (const locale of both) {
    const empties = Object.entries(locale.values)
      .filter(([, v]) => typeof v !== 'string' || v.trim() === '')
      .map(([k]) => k)
    assertNone(empties, `empty values in ${locale.filename}`)
  }
})

test('no key is declared twice (JSON.parse would silently keep the last one)', () => {
  for (const locale of both) {
    const counts = new Map()
    for (const m of locale.raw.matchAll(/^\s*"((?:[^"\\]|\\.)+)"\s*:/gm)) {
      counts.set(m[1], (counts.get(m[1]) || 0) + 1)
    }
    assertNone([...counts].filter(([, n]) => n > 1).map(([k, n]) => `${k} (${n}x)`), `duplicate keys in ${locale.filename}`)
  }
})

test('both languages use the same {placeholders}', () => {
  const placeholders = (v) => [...String(v).matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort().join(',')
  const diffs = en.keys.filter(k => k in fr.values && placeholders(en.values[k]) !== placeholders(fr.values[k]))
  assertNone(diffs, 'placeholders differ between en.json and fr.json')
})

test('no value uses double braces', () => {
  for (const locale of both) {
    const doubles = Object.entries(locale.values).filter(([, v]) => /\{\{|\}\}/.test(v)).map(([k]) => k)
    assertNone(doubles, `double braces in ${locale.filename}`)
  }
})

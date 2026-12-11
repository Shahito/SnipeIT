// Every translation key referenced by the code must be declared in both languages,
// and every declared key must be referenced somewhere.
//
// Where keys are referenced:
//   t('some.key')                              JS
//   data-i18n="some.key" / data-i18n-title     HTML
//   labelKey: 'some.key' / titleKey: '...'     config objects passed to t() later
//   t('prefix.' + variable), `prefix.${x}`     dynamic: any declared key starting with
//                                              "prefix." counts as used (listed in the
//                                              test output so a human can sanity check)
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '..', '..')
const LOCALES = ['en.json', 'fr.json']
// The UI uses keys in public/. The server only uses a few (push notifications, passed as
// titleKey / bodyKey) and src/ is full of strings that look like keys ('Ether.fi', 'push.apple.com'),
// so there only titleKey / bodyKey values count.
const SCAN_DIRS = [{ dir: 'public', serverKeysOnly: false }, { dir: 'src', serverKeysOnly: true }]
const KEY_PATTERN = /[a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z0-9_]+)+/ // e.g. sweep.param.sl_type

function walk(dir) {
  const files = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) files.push(...walk(full))
    else if (/\.(js|html)$/.test(entry.name)) files.push(full)
  }
  return files
}

// Blanks out // and /* */ comments but keeps string contents untouched
// (JS files contain "//" inside URLs and inline SVG markup).
function stripJsComments(src) {
  let out = ''
  let mode = 'code' // code | line | block | string
  let quote = null
  for (let i = 0; i < src.length; i++) {
    const c = src[i]
    const next = src[i + 1]
    if (mode === 'code') {
      if (c === '/' && next === '/') { mode = 'line'; out += '  '; i++ }
      else if (c === '/' && next === '*') { mode = 'block'; out += '  '; i++ }
      else if (c === "'" || c === '"' || c === '`') { mode = 'string'; quote = c; out += c }
      else out += c
    } else if (mode === 'line') {
      if (c === '\n') { mode = 'code'; out += c } else out += ' '
    } else if (mode === 'block') {
      if (c === '*' && next === '/') { mode = 'code'; out += '  '; i++ }
      else out += c === '\n' ? '\n' : ' '
    } else {
      if (c === '\\') { out += c + (next || ''); i++ }
      else { if (c === quote) mode = 'code'; out += c }
    }
  }
  return out
}

function scan() {
  const used = new Map() // key -> Set("file:line")
  const prefixes = new Map() // "prefix." -> "file:line" of the first dynamic use
  const exact = new RegExp(`['"](${KEY_PATTERN.source})['"]`, 'g')
  const serverKey = new RegExp(`(?:titleKey|bodyKey)\\s*:\\s*['"](${KEY_PATTERN.source})['"]`, 'g')
  const dataAttr = new RegExp(`data-i18n(?:-title)?="(${KEY_PATTERN.source})"`, 'g')
  const concatPrefix = /['"]([a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z0-9_]+)*\.)['"]\s*\+/g // 'prefix.' + x
  const templatePrefix = /`([a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z0-9_]+)*\.)\$\{/g // `prefix.${x}`

  const files = SCAN_DIRS.flatMap(({ dir, serverKeysOnly }) =>
    walk(path.join(ROOT, dir)).map(file => ({ file, serverKeysOnly })))
  for (const { file, serverKeysOnly } of files) {
    const rel = path.relative(ROOT, file)
    const raw = fs.readFileSync(file, 'utf8')
    const text = file.endsWith('.js') ? stripJsComments(raw) : raw
    text.split('\n').forEach((line, index) => {
      const where = `${rel}:${index + 1}`
      for (const re of serverKeysOnly ? [serverKey] : [exact, dataAttr]) {
        re.lastIndex = 0
        for (const m of line.matchAll(re)) {
          if (!used.has(m[1])) used.set(m[1], new Set())
          used.get(m[1]).add(where)
        }
      }
      for (const re of [concatPrefix, templatePrefix]) {
        re.lastIndex = 0
        for (const m of line.matchAll(re)) if (!prefixes.has(m[1])) prefixes.set(m[1], where)
      }
    })
  }
  return { used, prefixes }
}

const declared = Object.fromEntries(
  LOCALES.map(f => [f, new Set(Object.keys(JSON.parse(fs.readFileSync(path.join(ROOT, 'public', 'locales', f), 'utf8'))))]),
)
const { used, prefixes } = scan()

test('every key used in the code is declared in both languages', () => {
  const problems = []
  for (const key of [...used.keys()].sort()) {
    for (const file of LOCALES) {
      if (!declared[file].has(key)) problems.push(`${key} missing from ${file} (used at ${[...used.get(key)][0]})`)
    }
  }
  assert.equal(problems.length, 0, `undeclared keys (${problems.length}):\n  - ${problems.join('\n  - ')}`)
})

test('every declared key is used somewhere', (t) => {
  const prefixList = [...prefixes.keys()]
  const unused = []
  const dynamic = new Map() // prefix -> keys only reachable through it
  for (const key of [...declared['en.json']].sort()) {
    if (used.has(key)) continue
    const prefix = prefixList.find(p => key.startsWith(p))
    if (prefix) dynamic.set(prefix, [...(dynamic.get(prefix) || []), key])
    else unused.push(key)
  }
  for (const [prefix, keys] of dynamic) {
    t.diagnostic(`${keys.length} key(s) reached through the dynamic prefix "${prefix}" (${prefixes.get(prefix)})`)
  }
  assert.equal(unused.length, 0, `declared but never used - remove from BOTH en.json and fr.json (${unused.length}):\n  - ${unused.join('\n  - ')}`)
})

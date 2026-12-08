// Disk cache for closed OHLCV candles, keyed by exchange/pair/timeframe/year.
// Mirrors the pattern already used by python/ohlcv_cache.py: only the delta
// missing from the cache is fetched from the exchange, and only CLOSED
// candles are ever persisted (the current, still-forming candle is always
// re-fetched live and never written to disk).
//
// This keeps memory bounded (nothing is held beyond the request) and keeps
// disk usage proportional to actual historical data, not to traffic.
//
// Nothing here ever expired on its own though - a pair/timeframe someone
// charted once years ago stays on disk forever. cleanupStaleCandleCache()
// below adds a simple last-access based TTL: every read/write of a
// pair/timeframe touches a small marker file, and a periodic sweep (wired
// up in app.js via node-cron) deletes whole pair/timeframe folders that
// haven't been touched in CANDLE_CACHE_MAX_AGE_DAYS. This is a "keep what's
// actually being looked at" policy rather than a hard size cap - simpler to
// reason about, and it naturally protects the charts people actually use
// (backtests they keep revisiting) while letting one-off/abandoned ones age
// out on their own.

const fs = require('fs')
const path = require('path')

const CACHE_DIR = process.env.CANDLE_CACHE_DIR || path.join(__dirname, '..', '..', 'cache', 'candles')
const ACCESS_MARKER = '.last_access'
const COVERAGE_FILE = 'coverage.json'
const DEFAULT_MAX_AGE_MS = (Number(process.env.CANDLE_CACHE_MAX_AGE_DAYS) || 30) * 24 * 60 * 60 * 1000

// Largest download (in candles) used to extend the cached range. Above it, a new range is started.
// Stays under the fetchKlines cap (150 batches of 1000), which would truncate the middle otherwise.
const MAX_FILL_CANDLES = 140_000

// Path segments must be plain names: no separators, no leading dot ("." and "..")
const SAFE_SEGMENT = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/

function cacheDir(exchange, pair, timeframe) {
    const safePair = String(pair).replace('/', '_')
    for (const part of [exchange, safePair, timeframe]) {
        if (!SAFE_SEGMENT.test(String(part))) throw new Error('INVALID_CACHE_KEY')
    }
    return path.join(CACHE_DIR, exchange, safePair, timeframe)
}

function yearFile(dir, year) {
    return path.join(dir, `${year}.json`)
}

// Write to a temp file then rename, so a reader never sees a half written file
function writeFileAtomic(file, content) {
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmp, content)
    fs.renameSync(tmp, file)
}

// Last-access tracking (drives cleanupStaleCandleCache)
function touchAccess(dir) {
    try {
        fs.mkdirSync(dir, { recursive: true })
        fs.writeFileSync(path.join(dir, ACCESS_MARKER), String(Date.now()))
    } catch (e) {
        console.warn(`[candleCache] Failed to update access marker for ${dir}: ${e.message}`)
    }
}

function lastAccessMs(dir) {
    try {
        const raw = fs.readFileSync(path.join(dir, ACCESS_MARKER), 'utf8')
        const ms = Number(raw)
        if (Number.isFinite(ms)) return ms
        throw new Error('invalid marker content')
    } catch {
        // No marker (cache folder predates this feature, or the write above
        // failed once) - fall back to the newest data file's mtime so
        // pre-existing caches get a fair last-touched estimate instead of
        // looking infinitely stale and being wiped on the very first sweep.
        try {
            const files = fs.readdirSync(dir).filter(f => f.endsWith('.json'))
            if (!files.length) return 0
            return Math.max(...files.map(f => fs.statSync(path.join(dir, f)).mtimeMs))
        } catch {
            return 0
        }
    }
}

function dirSizeBytes(dir) {
    let total = 0
    try {
        for (const f of fs.readdirSync(dir)) {
            total += fs.statSync(path.join(dir, f)).size
        }
    } catch { /* best effort, don't let size accounting block cleanup */ }
    return total
}

function subDirs(dir) {
    try {
        return fs.readdirSync(dir, { withFileTypes: true })
            .filter(d => d.isDirectory())
            .map(d => d.name)
    } catch {
        return []
    }
}

/**
 * Deletes exchange/pair/timeframe cache folders that haven't been accessed
 * (read or written via getCachedKlines) in `maxAgeMs`, then prunes any
 * pair/exchange folders left empty behind them. Safe to call repeatedly -
 * a folder that's still in use just gets its marker refreshed on next use
 * and is left alone.
 *
 * Returns a summary so the caller (a cron job) can log something useful.
 */
function cleanupStaleCandleCache(maxAgeMs = DEFAULT_MAX_AGE_MS) {
    if (!fs.existsSync(CACHE_DIR)) return { removedDirs: 0, freedBytes: 0 }

    const cutoff = Date.now() - maxAgeMs
    let removedDirs = 0
    let freedBytes = 0

    for (const exchange of subDirs(CACHE_DIR)) {
        const exchangeDir = path.join(CACHE_DIR, exchange)
        for (const pair of subDirs(exchangeDir)) {
            const pairDir = path.join(exchangeDir, pair)
            for (const timeframe of subDirs(pairDir)) {
                const tfDir = path.join(pairDir, timeframe)
                if (lastAccessMs(tfDir) < cutoff) {
                    freedBytes += dirSizeBytes(tfDir)
                    fs.rmSync(tfDir, { recursive: true, force: true })
                    removedDirs++
                }
            }
            if (subDirs(pairDir).length === 0) fs.rmSync(pairDir, { recursive: true, force: true })
        }
        if (subDirs(exchangeDir).length === 0) fs.rmSync(exchangeDir, { recursive: true, force: true })
    }

    if (removedDirs > 0) {
        const mb = (freedBytes / (1024 * 1024)).toFixed(1)
        console.log(`[candleCache] Cleanup: removed ${removedDirs} stale pair/timeframe cache(s), freed ~${mb} MB`)
    }

    return { removedDirs, freedBytes }
}

function loadYear(dir, year) {
    const file = yearFile(dir, year)
    if (!fs.existsSync(file)) return []
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch (e) {
        console.warn(`[candleCache] Corrupted cache file, ignored: ${file} (${e.message})`)
        return []
    }
}

function saveYear(dir, year, rows) {
    fs.mkdirSync(dir, { recursive: true })
    writeFileAtomic(yearFile(dir, year), JSON.stringify(rows))
}

// Load every cached row whose time (ms) falls within [startMs, endMs]
function loadRange(dir, startMs, endMs) {
    if (!fs.existsSync(dir) || startMs > endMs) return []
    const startYear = new Date(startMs).getUTCFullYear()
    const endYear = new Date(endMs).getUTCFullYear()

    const rows = []
    for (let y = startYear; y <= endYear; y++) {
        for (const r of loadYear(dir, y)) rows.push(r)
    }
    rows.sort((a, b) => a[0] - b[0])

    return rows.filter(r => r[0] >= startMs && r[0] <= endMs)
}

// Persist rows, grouped by year, merging with whatever's already on disk
function saveRows(dir, rows) {
    if (!rows.length) return
    const byYear = new Map()
    for (const r of rows) {
        const year = new Date(r[0]).getUTCFullYear()
        if (!byYear.has(year)) byYear.set(year, [])
        byYear.get(year).push(r)
    }
    for (const [year, newRows] of byYear.entries()) {
        const existing = loadYear(dir, year)
        const merged = new Map()
        for (const r of existing) merged.set(r[0], r)
        for (const r of newRows) merged.set(r[0], r) // new data wins on overlap
        const out = Array.from(merged.values()).sort((a, b) => a[0] - b[0])
        saveYear(dir, year, out)
    }
}

// The cached range is one contiguous interval [from, to] (candle open times, ms).
// Rows on disk outside of it are ignored, they may be stale leftovers of an older range.
function loadCoverage(dir) {
    try {
        const c = JSON.parse(fs.readFileSync(path.join(dir, COVERAGE_FILE), 'utf8'))
        if (Number.isFinite(c.from) && Number.isFinite(c.to) && c.from <= c.to) return c
    } catch { /* no coverage yet, or unreadable: treated as empty */ }
    return null
}

function saveCoverage(dir, from, to) {
    fs.mkdirSync(dir, { recursive: true })
    writeFileAtomic(path.join(dir, COVERAGE_FILE), JSON.stringify({ from, to }))
}

// One request at a time per directory: read, fetch and write must not interleave
const dirLocks = new Map()
async function withDirLock(dir, fn) {
    const previous = dirLocks.get(dir) || Promise.resolve()
    let release
    const gate = new Promise((resolve) => { release = resolve })
    const chain = previous.then(() => gate)
    dirLocks.set(dir, chain)
    await previous
    try {
        return await fn()
    } finally {
        release()
        if (dirLocks.get(dir) === chain) dirLocks.delete(dir)
    }
}

/**
 * Returns raw kline-shaped rows ([openTimeMs, open, high, low, close, volume, ...])
 * for [startMs, endMs], using the disk cache and only fetching the missing
 * delta from the exchange via `fetchFn(symbol, timeframe, sinceMs, untilMs)`.
 *
 * `fetchFn` must return rows in the same raw Binance kline array format
 * (index 0 = open time ms, 1-5 = OHLCV as strings/numbers).
 */
async function getCachedKlines({ exchange, symbol, pair, timeframe, tfMs, startMs, endMs, fetchFn }) {
    const dir = cacheDir(exchange, pair, timeframe)
    touchAccess(dir) // mark this pair/timeframe as "seen" - keeps it alive for cleanupStaleCandleCache
    return withDirLock(dir, () => readThroughCache({ dir, symbol, timeframe, tfMs, startMs, endMs, fetchFn }))
}

async function readThroughCache({ dir, symbol, timeframe, tfMs, startMs, endMs, fetchFn }) {
    const now = Date.now()
    // The candle currently forming is never considered "closed" and is never persisted
    const lastClosedBoundary = now - (now % tfMs)
    const isClosed = (r) => r[0] + tfMs <= lastClosedBoundary
    const wantedEnd = Math.min(endMs, lastClosedBoundary)
    const byTime = (a, b) => a[0] - b[0]

    let coverage = loadCoverage(dir)
    if (coverage) {
        const before = Math.max(0, (coverage.from - startMs) / tfMs)
        const after = Math.max(0, (wantedEnd - coverage.to) / tfMs)
        // Too far from what we hold: start a new range instead of filling a huge hole
        if (before > MAX_FILL_CANDLES || after > MAX_FILL_CANDLES) coverage = null
    }

    if (!coverage) {
        const fetched = (await fetchFn(symbol, timeframe, startMs, endMs)).sort(byTime)
        const closed = fetched.filter(isClosed)
        if (closed.length) {
            saveRows(dir, closed) // rows first, so the coverage never claims unsaved data
            saveCoverage(dir, startMs, closed[closed.length - 1][0])
        }
        return fetched.filter(r => r[0] >= startMs && r[0] <= endMs)
    }

    const cached = loadRange(dir, Math.max(startMs, coverage.from), Math.min(endMs, coverage.to))
    const chunks = []
    let from = coverage.from
    let to = coverage.to

    // Fetching up to the start of the cached range also fills any hole before it
    if (startMs < coverage.from) {
        chunks.push(await fetchFn(symbol, timeframe, startMs, coverage.from - 1))
        from = startMs
    }
    // Same after it: start right at the end of the cached range
    if (coverage.to + tfMs < wantedEnd) {
        const afterChunk = await fetchFn(symbol, timeframe, coverage.to + tfMs, endMs)
        chunks.push(afterChunk)
        const closedAfter = afterChunk.filter(isClosed).sort(byTime)
        if (closedAfter.length) to = closedAfter[closedAfter.length - 1][0]
    }

    const fetched = chunks.flat()
    const closedNew = fetched.filter(isClosed)
    if (closedNew.length) saveRows(dir, closedNew)
    if (from !== coverage.from || to !== coverage.to) saveCoverage(dir, from, to)

    // Merge cache + freshly fetched, dedupe by open time
    const merged = new Map()
    for (const r of cached) merged.set(r[0], r)
    for (const r of fetched) merged.set(r[0], r)
    return Array.from(merged.values()).sort(byTime).filter(r => r[0] >= startMs && r[0] <= endMs)
}

module.exports = { getCachedKlines, cacheDir, cleanupStaleCandleCache }
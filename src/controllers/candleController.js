const { getJob } = require('../services/jobService')
const {
  tfMinutes, extractNeeded, warmupCandles, computeColumns, mergeHtfColumn,
} = require('../utils/indicatorEngine')
const { getCachedKlines } = require('../utils/candleCache')
const { binanceFetch } = require('../utils/binanceFetch')

const BINANCE_KLINES = 'https://api.binance.com/api/v3/klines'
const MAX_CANDLES_PER_CALL = 1000
const MAX_CANDLES = 150000 // hard cap on total candles served for one chart (rendering + payload size)
const MAX_BATCHES = Math.ceil(MAX_CANDLES / MAX_CANDLES_PER_CALL) // derived, not an arbitrary number

function pairToSymbol(pair) {
  return String(pair).replace('/', '').toUpperCase()
}

async function fetchKlines(symbol, interval, startMs, endMs) {
  const all = []
  let since = startMs
  let batches = 0

  while (since < endMs && batches < MAX_BATCHES) {
    const url = new URL(BINANCE_KLINES)
    url.searchParams.set('symbol', symbol)
    url.searchParams.set('interval', interval)
    url.searchParams.set('startTime', String(since))
    url.searchParams.set('endTime', String(endMs))
    url.searchParams.set('limit', String(MAX_CANDLES_PER_CALL))

    const res = await binanceFetch(url)
    if (!res.ok) throw new Error(`BINANCE_FETCH_FAILED_${res.status}`)
    const batch = await res.json()
    if (!Array.isArray(batch) || batch.length === 0) break

    all.push(...batch)
    batches += 1

    if (batch.length < MAX_CANDLES_PER_CALL) break
    since = batch[batch.length - 1][0] + 1
  }

  return all
}

// Raw Binance kline rows -> { time(sec), open, high, low, close, volume } arrays
function toOhlcvArrays(rawKlines) {
  const n = rawKlines.length
  const time = new Array(n), open = new Array(n), high = new Array(n)
  const low  = new Array(n), close = new Array(n), volume = new Array(n)
  for (let i = 0; i < n; i++) {
    const k = rawKlines[i]
    time[i]   = Math.floor(k[0] / 1000)
    open[i]   = parseFloat(k[1])
    high[i]   = parseFloat(k[2])
    low[i]    = parseFloat(k[3])
    close[i]  = parseFloat(k[4])
    volume[i] = parseFloat(k[5])
  }
  return { time, open, high, low, close, volume }
}

async function getCandlesController(req, res) {
  try {
    const job = await getJob(parseInt(req.params.id), req.user.id)
    const snap = job.strategySnapshot
    if (!snap) return res.status(404).json({ error: 'JOB_NOT_FOUND' })

    const exchange = (snap.exchange || 'binance').toLowerCase()
    if (exchange !== 'binance') {
      return res.status(400).json({ error: 'UNSUPPORTED_EXCHANGE' })
    }

    const symbol    = pairToSymbol(snap.pair)
    const timeframe = snap.timeframe
    const requestedStartMs = new Date(snap.startDate).getTime()
    // The backtest includes the whole last day (runner: end date + 1 day, exclusive)
    const endDate = new Date(snap.endDate)
    const endDayMs = Date.UTC(endDate.getUTCFullYear(), endDate.getUTCMonth(), endDate.getUTCDate()) + 24 * 60 * 60 * 1000
    const requestedEndMs   = Math.min(endDayMs, Date.now())

    if (!symbol || !timeframe || Number.isNaN(requestedStartMs) || Number.isNaN(requestedEndMs)) {
      return res.status(400).json({ error: 'INVALID_JOB_PARAMS' })
    }

    // --- Figure out which indicators this strategy actually uses ---
    const conditions = snap.conditions || {}
    let needed = extractNeeded(conditions)
    // A ref explicitly pinned to the strategy's own timeframe behaves like "base" (no suffix)
    needed = needed.map(n => ({
      ...n,
      timeframe: (!n.timeframe || n.timeframe === timeframe) ? null : n.timeframe,
    }))

    const exits = snap.exits || {}
    if (['sl', 'tsl', 'tp'].some(k => exits[k] && exits[k].enabled && exits[k].type === 'atr')) {
      needed.push({ indicator: 'ATR', period: exits.atrPeriod || 14, source: null, timeframe: null, settings: null })
    }

    const baseNeeded = needed.filter(n => !n.timeframe)
    const htfNeeded  = needed.filter(n => n.timeframe)
    const baseTfMin  = tfMinutes(timeframe)

    // Base timeframe: fetch with warmup prefix so indicators have converged
    const warmupN = warmupCandles(baseNeeded)
    const tfMs    = baseTfMin * 60 * 1000

    // If the requested range needs more candles than MAX_CANDLES allows, keep the
    // most recent MAX_CANDLES worth of data instead of silently cutting off wherever
    // the exchange-call cap happens to land (previous behaviour)
    const candlesNeeded = Math.ceil((requestedEndMs - requestedStartMs) / tfMs) + warmupN
    const truncated      = candlesNeeded > MAX_CANDLES
    const effectiveStartMs = truncated
      ? requestedEndMs - MAX_CANDLES * tfMs
      : requestedStartMs

    const warmupStart = effectiveStartMs - tfMs * warmupN

    const rawFull = await getCachedKlines({
      exchange, symbol, pair: snap.pair, timeframe,
      tfMs: baseTfMin * 60 * 1000,
      startMs: warmupStart, endMs: requestedEndMs,
      fetchFn: fetchKlines,
    })
    if (!rawFull.length) {
      return res.json({ candles: [], pair: snap.pair, timeframe, exchange, indicators: {} })
    }

    const ohlcvFull = toOhlcvArrays(rawFull)
    const columnsFull = computeColumns(baseNeeded, ohlcvFull)

    // Trim the warmup prefix off before sending (mirrors backtest.py's df trim to real_start)
    let trimIdx = 0
    while (trimIdx < ohlcvFull.time.length && ohlcvFull.time[trimIdx] * 1000 < effectiveStartMs) trimIdx++

    const time   = ohlcvFull.time.slice(trimIdx)
    const open   = ohlcvFull.open.slice(trimIdx)
    const high   = ohlcvFull.high.slice(trimIdx)
    const low    = ohlcvFull.low.slice(trimIdx)
    const close  = ohlcvFull.close.slice(trimIdx)
    const volume = ohlcvFull.volume.slice(trimIdx)

    const indicators = {}
    for (const [col, arr] of Object.entries(columnsFull)) {
      indicators[col] = arr.slice(trimIdx)
    }

    // --- HTF indicators: own fetch + own warmup, aligned back without look-ahead ---
    const htfGroups = new Map()
    for (const item of htfNeeded) {
      const itemTfMin = tfMinutes(item.timeframe)
      if (itemTfMin < baseTfMin) {
        console.warn(`Skipping ${item.indicator}@${item.timeframe}: finer than base timeframe ${timeframe}`)
        continue
      }
      if (!htfGroups.has(item.timeframe)) htfGroups.set(item.timeframe, [])
      htfGroups.get(item.timeframe).push(item)
    }

    for (const [tf, items] of htfGroups.entries()) {
      const htfTfMin     = tfMinutes(tf)
      const htfWarmupN   = warmupCandles(items)
      const htfWarmupStart = requestedStartMs - htfTfMin * 60 * 1000 * htfWarmupN

      const rawHtf = await getCachedKlines({
        exchange, symbol, pair: snap.pair, timeframe: tf,
        tfMs: htfTfMin * 60 * 1000,
        startMs: htfWarmupStart, endMs: requestedEndMs,
        fetchFn: fetchKlines,
      })
      if (!rawHtf.length) {
        console.warn(`No HTF data for ${snap.pair} ${tf} - skipping ${items.length} indicator(s)`)
        continue
      }

      const ohlcvHtf  = toOhlcvArrays(rawHtf)
      const columnsHtf = computeColumns(items, ohlcvHtf)

      for (const [col, arr] of Object.entries(columnsHtf)) {
        indicators[`${col}@${tf}`] = mergeHtfColumn(time, ohlcvHtf.time, arr, htfTfMin)
      }
    }

    const candles = time.map((t, i) => ({ time: t, open: open[i], high: high[i], low: low[i], close: close[i], volume: volume[i] }))

    res.json({
      candles, pair: snap.pair, timeframe, exchange, indicators,
      truncated,
      ...(truncated ? {
        requestedStartDate: snap.startDate,
        effectiveStartDate: new Date(effectiveStartMs).toISOString(),
        maxCandles: MAX_CANDLES,
      } : {}),
    })
  } catch (e) {
    if (e.message === 'JOB_NOT_FOUND') {
      return res.status(404).json({ error: 'JOB_NOT_FOUND' })
    }
    console.error('candleController error:', e)
    res.status(502).json({ error: 'CANDLES_FETCH_FAILED' })
  }
}

module.exports = { getCandlesController, fetchKlines, pairToSymbol }

// GET to Binance with a timeout and retries on rate limits and network errors.
// 418 means the IP is banned: stop at once and refuse further calls until the ban is over,
// as hitting Binance during a ban makes it longer.
const TIMEOUT_MS = 10_000
const MAX_ATTEMPTS = 3
const DEFAULT_BAN_MS = 2 * 60 * 1000
const MAX_BAN_MS = 15 * 60 * 1000
const MAX_RETRY_WAIT_MS = 10_000

let bannedUntil = 0

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function retryAfterMs(res) {
  const seconds = Number(res.headers.get('retry-after'))
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0
}

async function binanceFetch(url) {
  if (Date.now() < bannedUntil) throw new Error('BINANCE_BANNED')

  let lastError
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let wait = attempt * 1000
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) })
      if (res.status === 418) {
        bannedUntil = Date.now() + Math.min(retryAfterMs(res) || DEFAULT_BAN_MS, MAX_BAN_MS)
        throw new Error('BINANCE_BANNED')
      }
      if (res.status !== 429 && res.status < 500) return res // caller checks res.ok
      lastError = new Error(`BINANCE_FETCH_FAILED_${res.status}`)
      wait = Math.min(retryAfterMs(res) || wait, MAX_RETRY_WAIT_MS)
    } catch (e) {
      if (e.message === 'BINANCE_BANNED') throw e
      lastError = e // timeout or network error
    }
    if (attempt < MAX_ATTEMPTS) await sleep(wait)
  }
  throw lastError
}

module.exports = { binanceFetch }
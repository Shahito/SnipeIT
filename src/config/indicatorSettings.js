// Per-indicator settings the worker reads, with the allowed range.
// To add a setting: add one entry here. Keys feed both the rule validation and the sweep
// whitelist. The worker reader and the front INDICATOR_EXTRA_PARAMS must match.
const MACD = {
  fast: { min: 1, max: 200, int: true },
  slow: { min: 1, max: 200, int: true },
  signal: { min: 1, max: 200, int: true },
}
const BOLLINGER = { std_dev: { min: 0.1, max: 20 } }
const STOCH_RSI = {
  smooth_k: { min: 1, max: 200, int: true },
  smooth_d: { min: 1, max: 200, int: true },
}

const INDICATOR_SETTINGS = {
  MACD, MACD_SIGNAL: MACD, MACD_HIST: MACD,
  BB_UPPER: BOLLINGER, BB_LOWER: BOLLINGER, BB_MID: BOLLINGER,
  STOCH_RSI_K: STOCH_RSI, STOCH_RSI_D: STOCH_RSI,
}

// Every setting key, for the sweep whitelist
const SETTING_KEYS = new Set(Object.values(INDICATOR_SETTINGS).flatMap((s) => Object.keys(s)))

module.exports = { INDICATOR_SETTINGS, SETTING_KEYS }
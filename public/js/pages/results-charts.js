// Chart instances

const equityChart = new CanvasLineChart('equityChart', {
  togglesContainerId: 'equityChartToggles',
  getTimestamps: r => (r.equityCurve || []).map(p => p.t * 1000),
  formatDate:    ts => fmtDate(ts),
  formatTooltipDate: ts => fmtDate(ts),
  curves: [
    {
      key:          'equity',
      i18nKey:      'results.equity_chart.equity',
      getData:      r => (r.equityCurve || []).map(p => p.e),
      axis:         'left',
      prefix:       '',
      dynamic:      true,
      baselineValue: r => r.initialCapital,
      lineWidth:    1.5,
    },
    // {
    //   key:          'pnl',
    //   i18nKey:      'results.equity_chart.pnl',
    //   getData:      r => (r.pnlCurve || []).map(p => p.p),
    //   axis:         'right',
    //   color:        'rgb(200,120,255,0.8)',
    //   prefix:       '%',
    //   lineWidth:    2,
    // },
    {
      key:          'price',
      i18nKey:      'results.equity_chart.price',
      getData:      r => (r.priceCurve || []).map(p => p.c),
      axis:         'right',
      color:        'rgba(107, 154, 196, 0.8)',
      fillColor:    null,
      lineWidth:    1.5,
    },
  ],
})

// Exit reasons
const exitReasonsChart = new BarChart('exitReasonsChart', 'exitReasonsFilters', {
  getBars:   r => r.exitReasons || {},
  getLabel:  (k, d) => ({ title: { risk: 'TP/SL', signal: 'Signal', tsl: 'Trailing SL', end: t('results.exit_reasons.label_end') }[k], sub: t('results.exit_reasons.pct_of_trades', { pct: d.totalPct }) }),
  order:     ['risk', 'tsl', 'signal', 'end'],
  defaultActive: key => key !== 'end',
  segments: [
    { key: 'win',  getValue: d => d.winPct,  suffix: '%', color: 'var(--success)' },
    { key: 'loss', getValue: d => d.lossPct, suffix: '%', color: 'var(--danger)'  },
  ],
})

const PNL_DISTRIBUTION_MIN_TRADES = 20 // en dessous, la plupart des barres seraient des singletons
// PnL distribution
const pnlDistributionChart = new CanvasHistogram('pnlDistributionCanvas', {
  getBuckets: r => (r.totalTrades >= PNL_DISTRIBUTION_MIN_TRADES) ? r.pnlBuckets : [],
})

// MAE distribution + scatter (winning trades only) - toggle between % of
// entry and ATR units. Both share the same minimum sample size: below it,
// neither chart is reliable, so the whole MAE pair hides together rather
// than showing a half-empty histogram next to a missing scatter.
const MAE_MIN_WINS = 8
let _maeUnit = 'pct'
const maeDistributionChart = new CanvasHistogram('maeDistributionCanvas', {
  getBuckets: r => {
    const binned    = _maeUnit === 'atr' ? r.maeScatterAtr : r.maeScatter
    const decimals  = _maeUnit === 'atr' ? 2 : 1
    const suffix    = _maeUnit === 'atr' ? 'R' : '%'
    return _binnedTotalCount(binned) >= MAE_MIN_WINS ? _bucketsFromBinned(binned, decimals, suffix) : []
  },
  singleColor:    _cssVar('--primary'),
  singleColorDim: _cssVar('--primary-dim'),
  labelSuffix:    '%',
  labelDecimals:  1,
  // Same toggle state as the scatter below - it's the same "color by exit
  // reason" concept, just stacked instead of split into donut slices.
  colorByReason:  () => _maeColorByReason,
  tooltip:        b => {
    const breakdown = (b.br || [])
      .map((count, idx) => count ? `${REASON_LABELS[SCATTER_REASON_ORDER[idx]]}: ${count}` : null)
      .filter(Boolean).join(' · ')
    return `<div class="tt-date">${maeDistributionChart._fmtBucket(b.lo)} · ${maeDistributionChart._fmtBucket(b.hi)}</div>` +
      `<span>Trade${b.count > 1 ? 's' : ''}: <strong>${b.count}</strong>${breakdown ? ` (${breakdown})` : ''}</span>`
  },
})

// Same color key used everywhere else on this page for exit reasons
// (exitReasonsFilters buttons), so a given reason always looks the same.

// Old colors, making graph difficult to read
// const REASON_COLORS = { risk: '#6c8eff', tsl: '#c878ff', signal: '#ff9632', end: '#aaa', unknown: '#5A5F73' }
const REASON_COLORS = {
  risk: '#6B9AC4',
  signal: '#FFC75F',
  tsl: '#9275C3',
  end: '#B0BEC5',
  unknown: '#9E9E9E'
};

function _buildReasonLabels() {
  return { risk: 'TP/SL', signal: 'Signal', tsl: 'Trailing SL', end: t('results.exit_reasons.label_end'), unknown: t('results.exit_reasons.label_unknown') }
}
let REASON_LABELS = _buildReasonLabels()
const DEFAULT_POINT_COLOR = _cssVar('--primary') || '#7893CC'

function _renderReasonLegend(containerId) {
  const el = document.getElementById(containerId)
  if (!el) return
  el.innerHTML = Object.entries(REASON_LABELS)
    .map(([key, label]) => `<span class="scatter-legend-item"><span class="scatter-legend-dot" style="background:${REASON_COLORS[key]}"></span>${label}</span>`)
    .join('')
}

// MAE vs PnL scatter (winning trades only) - shares the % / ATR toggle above,
// since it's the same underlying dimension (pain endured) just plotted
// against the reward instead of counted. Points are colored by exit reason.
let _maeColorByReason = true
const maeScatterChart = new CanvasScatter('maeScatterCanvas', {
  getPoints: r => {
    const binned = _maeUnit === 'atr' ? r.maeScatterAtr : r.maeScatter
    return _binnedTotalCount(binned) >= MAE_MIN_WINS ? _binnedToPoints(binned) : []
  },
  labelSuffixX:   '%',
  labelSuffixY:   '%',
  labelDecimalsX: 1,
  labelDecimalsY: 1,
  yAxisSide:      'right', // X domain always <= 0 (MAE)
  pointRadius:    p => 4 + p._radiusScale * 7,
  pointColor:     DEFAULT_POINT_COLOR,
  colorByReason:  () => _maeColorByReason,
  tooltip:        p => {
    const breakdown = p.br
      .map((count, idx) => count ? `${REASON_LABELS[SCATTER_REASON_ORDER[idx]]}: ${count}` : null)
      .filter(Boolean).join(' · ')
    return `<span>MAE: <strong>${p.x.toFixed(_maeUnit === 'atr' ? 2 : 1)}${_maeUnit === 'atr' ? 'R' : '%'}</strong></span><span>PnL: <strong>${p.y.toFixed(1)}%</strong></span><span>Trade${p.n > 1 ? 's' : ''}: <strong>${p.n}</strong> (${breakdown})</span>`
  },
})
_renderReasonLegend('maeScatterLegend')
_renderReasonLegend('maeDistLegend')

function setMaeColorByReason(enabled) {
  _maeColorByReason = enabled
  document.getElementById('maeDistToggleColorReason').classList.toggle('active', enabled)
  document.getElementById('maeScatterLegend').style.display = enabled ? '' : 'none'
  document.getElementById('maeDistLegend').style.display = enabled ? '' : 'none'
  maeScatterChart.render(maeScatterChart._result)
  console.log(maeScatterChart._result)
  maeDistributionChart.render(maeDistributionChart._result)
}
document.getElementById('maeDistToggleColorReason').addEventListener('click', () => setMaeColorByReason(!_maeColorByReason))

function setMaeUnit(unit) {
  if (unit === 'atr' && document.getElementById('maeToggleUnitAtr').disabled) return
  _maeUnit = unit
  maeDistributionChart.config.labelSuffix   = unit === 'atr' ? 'R' : '%'
  maeDistributionChart.config.labelDecimals = unit === 'atr' ? 2 : 1
  maeScatterChart.config.labelSuffixX       = unit === 'atr' ? 'R' : '%'
  maeScatterChart.config.labelDecimalsX     = unit === 'atr' ? 2 : 1
  document.getElementById('maeToggleUnitPct').classList.toggle('active', unit === 'pct')
  document.getElementById('maeToggleUnitAtr').classList.toggle('active', unit === 'atr')
  maeDistributionChart.render(maeDistributionChart._result)
  maeScatterChart.render(maeScatterChart._result)
}
document.getElementById('maeToggleUnitPct').addEventListener('click', () => setMaeUnit('pct'))
document.getElementById('maeToggleUnitAtr').addEventListener('click', () => setMaeUnit('atr'))

function renderMaeCharts(r) {
  const atrBtn = document.getElementById('maeToggleUnitAtr')
  const hasAtr = _binnedTotalCount(r.maeScatterAtr) > 0
  atrBtn.disabled = !hasAtr
  if (!hasAtr && _maeUnit === 'atr') setMaeUnit('pct')
  maeDistributionChart.render(r)
  maeScatterChart.render(r)
}

// MFE distribution (losing trades only) - inverse of MAE, same % / ATR toggle
// pattern AND same minimum sample size logic: below it, neither MFE chart
// is reliable, so the whole MFE pair hides together.
const MFE_MIN_LOSSES = 8
let _mfeUnit = 'pct'
const mfeDistributionChart = new CanvasHistogram('mfeDistributionCanvas', {
  getBuckets: r => {
    const binned   = _mfeUnit === 'atr' ? r.mfeScatterAtr : r.mfeScatter
    const decimals = _mfeUnit === 'atr' ? 2 : 1
    const suffix   = _mfeUnit === 'atr' ? 'R' : '%'
    return _binnedTotalCount(binned) >= MFE_MIN_LOSSES ? _bucketsFromBinned(binned, decimals, suffix) : []
  },
  singleColor:    _cssVar('--primary'),
  singleColorDim: _cssVar('--primary-dim'),
  labelSuffix:    '%',
  labelDecimals:  1,
  colorByReason:  () => _mfeColorByReason,
  tooltip:        b => {
    const breakdown = (b.br || [])
      .map((count, idx) => count ? `${REASON_LABELS[SCATTER_REASON_ORDER[idx]]}: ${count}` : null)
      .filter(Boolean).join(' · ')
    return `<div class="tt-date">${mfeDistributionChart._fmtBucket(b.lo)} · ${mfeDistributionChart._fmtBucket(b.hi)}</div>` +
      `<span>Trade${b.count > 1 ? 's' : ''}: <strong>${b.count}</strong>${breakdown ? ` (${breakdown})` : ''}</span>`
  },
})

// MFE vs PnL scatter (losing trades only) - binned cells, colored by exit reason breakdown
let _mfeColorByReason = true
const mfeScatterChart = new CanvasScatter('mfeScatterCanvas', {
  getPoints: r => {
    const binned = _mfeUnit === 'atr' ? r.mfeScatterAtr : r.mfeScatter
    return _binnedTotalCount(binned) >= MFE_MIN_LOSSES ? _binnedToPoints(binned) : []
  },
  labelSuffixX:   '%',
  labelSuffixY:   '%',
  labelDecimalsX: 1,
  labelDecimalsY: 1,
  yAxisSide:      'left', // X domain always >= 0 (MFE)
  xAxisSide:      'top',
  pointRadius:    p => 4 + p._radiusScale * 7,
  pointColor:     DEFAULT_POINT_COLOR,
  colorByReason:  () => _mfeColorByReason,
  tooltip:        p => {
    const breakdown = p.br
      .map((count, idx) => count ? `${REASON_LABELS[SCATTER_REASON_ORDER[idx]]}: ${count}` : null)
      .filter(Boolean).join(' · ')
    return `<span>MFE: <strong>${p.x.toFixed(_mfeUnit === 'atr' ? 2 : 1)}${_mfeUnit === 'atr' ? 'R' : '%'}</strong></span><span>PnL: <strong>${p.y.toFixed(1)}%</strong></span><span>Trade${p.n > 1 ? 's' : ''} <strong>${p.n}</strong> (${breakdown})</span>`
  },
})
_renderReasonLegend('mfeScatterLegend')
_renderReasonLegend('mfeDistLegend')

document.addEventListener('i18n:ready', () => {
  REASON_LABELS = _buildReasonLabels()
  _renderReasonLegend('maeScatterLegend')
  _renderReasonLegend('maeDistLegend')
  _renderReasonLegend('mfeScatterLegend')
  _renderReasonLegend('mfeDistLegend')
})

function setMfeColorByReason(enabled) {
  _mfeColorByReason = enabled
  document.getElementById('mfeDistToggleColorReason').classList.toggle('active', enabled)
  document.getElementById('mfeScatterLegend').style.display = enabled ? '' : 'none'
  document.getElementById('mfeDistLegend').style.display = enabled ? '' : 'none'
  mfeScatterChart.render(mfeScatterChart._result)
  mfeDistributionChart.render(mfeDistributionChart._result)
}
document.getElementById('mfeDistToggleColorReason').addEventListener('click', () => setMfeColorByReason(!_mfeColorByReason))

function setMfeUnit(unit) {
  if (unit === 'atr' && document.getElementById('mfeToggleUnitAtr').disabled) return
  _mfeUnit = unit
  mfeDistributionChart.config.labelSuffix   = unit === 'atr' ? 'R' : '%'
  mfeDistributionChart.config.labelDecimals = unit === 'atr' ? 2 : 1
  mfeScatterChart.config.labelSuffixX       = unit === 'atr' ? 'R' : '%'
  mfeScatterChart.config.labelDecimalsX     = unit === 'atr' ? 2 : 1
  document.getElementById('mfeToggleUnitPct').classList.toggle('active', unit === 'pct')
  document.getElementById('mfeToggleUnitAtr').classList.toggle('active', unit === 'atr')
  mfeDistributionChart.render(mfeDistributionChart._result)
  mfeScatterChart.render(mfeScatterChart._result)
}
document.getElementById('mfeToggleUnitPct').addEventListener('click', () => setMfeUnit('pct'))
document.getElementById('mfeToggleUnitAtr').addEventListener('click', () => setMfeUnit('atr'))

function renderMfeCharts(r) {
  const atrBtn = document.getElementById('mfeToggleUnitAtr')
  const hasAtr = _binnedTotalCount(r.mfeScatterAtr) > 0
  atrBtn.disabled = !hasAtr
  if (!hasAtr && _mfeUnit === 'atr') setMfeUnit('pct')
  mfeDistributionChart.render(r)
  mfeScatterChart.render(r)
}

const MONTHLY_PERF_MIN_MONTHS = 4
const monthlyChart = new MonthlyPerfChart('monthlyPerfCanvas', {
  getData: r => (r.monthlyPerf?.length >= MONTHLY_PERF_MIN_MONTHS) ? r.monthlyPerf : [],
  showDelta: true,
  // height: 220,
})
document.getElementById('mpfToggleDelta').classList.toggle('active', monthlyChart._showDelta)

document.addEventListener('theme:changed', () => {
  for (const chart of [equityChart, pnlDistributionChart, maeDistributionChart, maeScatterChart, mfeDistributionChart, mfeScatterChart, monthlyChart]) {
    if (chart._result) chart.render(chart._result)
  }
})

// Resize handler - redraw all CanvasLineChart instances
let _resizeTimer
window.addEventListener('resize', () => {
  clearTimeout(_resizeTimer)
  _resizeTimer = setTimeout(() => equityChart.render(equityChart._result), 150)
})

// Monthly chart toggle handlers
document.getElementById('mpfToggleTrades').addEventListener('click', (e) => {
  monthlyChart.toggleTrades()
  e.currentTarget.classList.toggle('active', monthlyChart._showTrades)
})
document.getElementById('mpfToggleDelta').addEventListener('click', (e) => {
  monthlyChart.toggleDelta()
  e.currentTarget.classList.toggle('active', monthlyChart._showDelta)
})
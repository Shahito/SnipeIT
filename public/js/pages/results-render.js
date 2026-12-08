// Metrics
const METRIC_TARGET_CARD = {
  'results.metric.pnl_pct': 'equityCard',
  'results.metric.trades': 'tradesCard',
  'results.metric.winrate': 'pnlDistributionCard',
  'results.metric.max_mae': 'maeDistributionCard',
  'results.metric.max_mfe': 'mfeDistributionCard',
}

INFO_TIP_RICH.sharpe = {
  image: {
    src: '/images/info/formula.png',
    srcDark: '/images/info/formula-dark.png',
    alt: 'Formule du ratio de Sharpe',
  },
  chart: {
    type: 'line',
    data: [-0.4, -0.7, -0.9, -1.6, -1.9, -1.7, 0.4, 0.7, 0.9, 1.6, 1.9, 1.7, 2.5, 1.1, 1.3, 1.2],
    color: '--secondary',
    smooth: true,
    fill: false,
    labelSize: 12,
    zones: [
      { from: 1, to: 2, color: '--danger-dim' },
      { from: 0, to: 1, color: '--success-dim' },
    ],
    hLines: [
      { value: 1, color: '--infographic1', label: 'lower' },
      { value: 2, color: '--text-muted', label: 'upper' },
    ],
    vLines: [{ index: 3, color: '--infographic2', label: 'verti.' }],
  },
  sources: [
    { label: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Sharpe_ratio' },
  ],
}

initMetricCardInteractivity('metricsGrid', METRIC_TARGET_CARD)

function renderMetrics(r) {
  const hasTrades = r.totalTrades > 0
  const metrics = [
    { key: 'results.metric.pnl_pct', value: r.pnlPercent, fmt: v => `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`, cls: v => v >= 0 ? 'positive' : 'negative' },
    { key: 'results.metric.pnl_cumul', value: r.cumulativePnl, fmt: v => `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`, cls: v => v >= 0 ? 'positive' : 'negative' },
    { key: 'results.metric.buy_hold_pct', value: r.buyHoldPercent, fmt: v => `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`, cls: v => v >= 0 ? 'positive' : 'negative' },
    { key: 'results.metric.capital', value: r.finalCapital, fmt: v => _fmtAdaptive(v), unit: r._quote, cls: () => 'neutral' },
    { key: 'results.metric.trades', value: r.totalTrades, fmt: v => v, cls: () => 'neutral' },
    { key: 'results.metric.winrate', value: hasTrades ? r.winRate : null, fmt: v => `${v.toFixed(1)}%`, cls: v => v >= 50 ? 'positive' : 'negative' },
    { key: 'results.metric.maxdd', value: hasTrades ? r.maxDrawdown : null, fmt: v => `-${v.toFixed(2)}%`, cls: () => 'negative' },
    { key: 'results.metric.sharpe', info: 'info.metric.sharpe', rich: 'sharpe', value: r.sharpeRatio, fmt: v => v.toFixed(2), cls: v => v >= 1.5 ? 'positive' : v >= 0 ? 'neutral' : 'negative' },
    { key: 'results.metric.psr', info: 'info.metric.psr', value: r.psr, fmt: v => `${(v * 100).toFixed(0)}%`, cls: v => v >= 0.95 ? 'positive' : v >= 0.5 ? 'neutral' : 'negative' },
    { key: 'results.metric.profit_factor', value: r.profitFactor, fmt: v => v.toFixed(2), cls: v => v >= 1.75 ? 'positive' : v >= 1 ? 'neutral' : 'negative' },
    { key: 'results.metric.exposure', value: r.exposurePct, fmt: v => `${v.toFixed(1)}%`, cls: () => 'neutral' },
    { key: 'results.metric.max_mae', value: r.maxMae, fmt: v => `${v.toFixed(2)}%`, cls: () => 'negative' },
    { key: 'results.metric.max_mfe', value: r.maxMfe, fmt: v => `+${v.toFixed(2)}%`, cls: () => 'positive' },
  ]
  
  document.getElementById('metricsGrid').innerHTML = metrics.map(m => {
    const formatted = m.value != null ? m.fmt(m.value) : '-'
    const cls = m.value != null ? m.cls(m.value) : 'neutral'
    const { cls: interCls, attrs } = metricCardInteractiveAttrs(m.key, METRIC_TARGET_CARD, false)
    return `<div class="metric-card${interCls}" ${attrs}>
      <div class="metric-label">${t(m.key)}${m.unit ? ` (${m.unit})` : ''}${m.info ? `<span class="info-tip" data-info="${m.info}"${m.rich ? ` data-info-rich="${m.rich}"` : ''}></span>` : ''}</div>
      <div class="metric-value ${cls}">${formatted}</div>
    </div>`
  }).join('')
}

// Trades
function renderTrades(r, trades, totalTrades) {
  const count = trades.filter(tr => tr.side === 'sell').length
  const label = count < totalTrades
    ? `${count} / ${totalTrades} trades`
    : `${count} trade${count !== 1 ? 's' : ''}`
  document.getElementById('tradesCount').textContent = label
  if (r._tradeSampled) {
    document.getElementById('tradesCount').insertAdjacentHTML(
      'beforeend',
      ` <span class="tag tag-warning">${t('results.trades.sampled', { rate: r._tradeRate })}</span>`
    )
  }
  if (!trades.length) {
    document.getElementById('tradesList').innerHTML = `<div class="text-muted text-sm p-sm">${t('results.no_trades')}</div>`
    return
  }
  document.getElementById('tradesList').innerHTML += trades.map(tr => {
    const pnlClass = tr.pnl != null ? (tr.pnl >= 0 ? 'pnl-positive' : 'pnl-negative') : ''
    const pnlStr = tr.pnl != null ? (tr.pnl >= 0 ? '+' : '') + tr.pnl.toFixed(2) + '%' : '-'
    return `<div class="trade-row trade-${tr.side}">
      <span class="tag ${tr.side === 'buy' ? 'tag-success' : 'tag-danger'}">${t('results.trade.' + tr.side)}</span>
      <span class="text-muted text-sm">${fmtDateTime(tr.date)}</span>
      <span class="trade-price">${_fmtQuote(tr.price, r._quote)}</span>
      <span class="trade-qty text-muted text-sm">${tr.quantity != null ? _fmtAdaptive(tr.quantity) : '-'}</span>
      <span class="trade-value">${_fmtQuote(tr.value, r._quote)}</span>
      <span class="${pnlClass} trade-pnl">${pnlStr}</span>
    </div>`
  }).join('')
}

// Clone & run
document.getElementById('cloneAndRunBtn').addEventListener('click', async () => {
  if (!strategyId) return
  try {
    const { strategy } = await api(`/strategies/${strategyId}/clone`, { method: 'POST' })
    window.location.href = `/strategy-editor.html?id=${strategy.id}`
  } catch (e) { toast(t('error.' + e.code), 'error') }
})

document.getElementById('cloneOriginalBtn').addEventListener('click', async () => {
  if (!jobId) return
  try {
    const { strategy } = await api(`/strategies/jobs/${jobId}/clone-snapshot`, { method: 'POST' })
    window.location.href = `/strategy-editor.html?id=${strategy.id}`
  } catch (e) { toast(t('error.' + e.code), 'error') }
})

// Chart (TV-like)
document.getElementById('graphBtn').addEventListener('click', async () => {
  // window.open(`/chart.html?jobId=${jobId}`, '_blank')
  window.location.href = `/chart.html?jobId=${jobId}`
})
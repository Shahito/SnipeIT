document.addEventListener('header:ready', async () => {
  applyToDOM()
  await loadStrategies()
  autoRefreshTimer = setInterval(async () => { await loadStrategies() }, 5000)
})
initI18n()

let autoRefreshTimer = null
let _lastStrategiesHash = null

async function loadStrategies() {
  try {
    const { strategies } = await api('/strategies')
    document.getElementById('loadingState').classList.add('hidden')
    if (!strategies.length) {
      document.getElementById('emptyState').classList.remove('hidden')
      document.getElementById('strategiesGrid').classList.add('hidden')
      _lastStrategiesHash = null
      return
    }

    const hash = JSON.stringify(strategies)
    if (hash === _lastStrategiesHash) return // no change, skip DOM rebuild
    _lastStrategiesHash = hash

    document.getElementById('emptyState').classList.add('hidden')
    const grid = document.getElementById('strategiesGrid')
    grid.classList.remove('hidden')
    grid.innerHTML = strategies.map(renderStrategyCard).join('')
    bindCardActions()
  } catch (e) {
    toast(t('strategies.load_error'), 'error')
  }
}

function renderStrategyCard(s) {
  const lastJob = s.jobs?.[0]
  // For a sweep, the badge must reflect the aggregate sweepGroup.status, not
  // the status of one arbitrary job within it (see refreshSweepGroupStatus).
  const isSweepJob = !!lastJob?.sweepGroup
  const badgeStatus = isSweepJob ? lastJob.sweepGroup.status : lastJob?.status
  const badgeKey = isSweepJob ? 'sweep.status.' + badgeStatus : 'status.' + badgeStatus
  const badgeCss = isSweepJob && badgeStatus === 'partial_error' ? 'error' : badgeStatus
  const statusHtml = lastJob
    ? `<span class="status-badge status-${badgeCss}"><span class="status-dot"></span>${t(badgeKey)}</span>`
    : `<span class="status-badge status-none"><span class="status-dot"></span>${t('strategies.never_launched')}</span>`

  const isSweep = lastJob?.sweepGroup?.totalRuns > 1
  const sweepTag = isSweep
    ? `<span class="status-badge status-sweep">${ICONS.shuffle} ${t('strategies.sweep_tag', { n: lastJob.sweepGroup.totalRuns })}</span>`
    : ''

  const pnl = lastJob?.status === 'done' && lastJob.pnlPercent != null
    ? `<span class="status-badge ${lastJob.pnlPercent >= 0 ? 'status-done' : 'status-error'}">${ICONS.momentum} ${lastJob.pnlPercent >= 0 ? '+' : ''}${lastJob.pnlPercent.toFixed(2)}%</span>`
    : ''

  const pairsLabel = s.pairs.length > 1
    ? t('strategies.pairs_count', { n: s.pairs.length })
    : escHtml(s.pairs[0])
  const timeframeLabel = formatSweepChoice(s.timeframe).length > 1
    ? t('strategies.sweep_values', { n: formatSweepChoice(s.timeframe).length })
    : escHtml(formatSweepChoice(s.timeframe)[0])

  return `
    <div class="strategy-card glow-card" data-id="${s.id}">
      <div class="strategy-card-header">
        <div class="strategy-card-sup">
          <button class="btn btn-danger btn-sm delete-btn" data-id="${s.id}">${ICONS.cross}</button>
          ${renderCardMenu(s, lastJob, isSweep)}
          <span class="status-group">
            ${statusHtml}
            ${lastJob && badgeCss !== 'error' ? `<div class="sep"></div>` : ''}
            ${pnl}
            ${sweepTag}
          </span>
        </div>
        <div class="strategy-card-title">${escHtml(s.name)}</div>
      </div>
      ${s.description ?
      `<div class="strategy-card-desc" data-tooltip="${escHtml(s.description)}">${escHtml(s.description)}</div>`
      : `<div class="strategy-card-desc">${t("strategies.no_desc")}</div>`
    }
      <div class="strategy-tags">
          <span class="tag tag-primary">${pairsLabel}</span>
          <span class="tag">${ICONS.clock} ${timeframeLabel}</span>
          <span class="tag">${ICONS.calendar} ${fmtDate(s.startDate)} - ${fmtDate(s.endDate)}</span>
      </div>
      <div class="strategy-card-actions">
        ${(() => {
      const canLaunch = lastJob?.status != 'pending' && lastJob?.status != 'running'
      const launchBtn = canLaunch
        ? `<button class="btn btn-sm btn-icon-action launch-btn" data-id="${s.id}" data-label="${lastJob?.status === 'done' ? t('strategies.btn.relaunch') : t('strategies.btn.launch')}">
            ${lastJob?.status === 'done' ? ICONS.replay : ICONS.play}<span>${lastJob?.status === 'done' ? t('strategies.btn.relaunch') : t('strategies.btn.launch')}</span>
          </button>`
        : ''

      const editBtn = `<a href="/strategy-editor.html?id=${s.id}" class="btn btn-sm btn-icon-action" data-label="${t('strategies.btn.edit')}">${ICONS.pencil}<span>${t('strategies.btn.edit')}</span></a>`
      const cloneBtn = `<button class="btn btn-sm btn-icon-action clone-btn" data-id="${s.id}" data-label="${t('strategies.btn.clone')}">${ICONS.copy}<span>${t('strategies.btn.clone')}</span></button>`

      const resultsLabel = isSweep ? t('strategies.btn.sweep_results') : t('strategies.btn.results')
      const resultsBtn = lastJob?.status === 'done'
        ? (isSweep
          ? `<a href="/sweep-results.html?id=${lastJob.sweepGroup.id}" class="btn btn-sm btn-primary-action btn-surface">${ICONS.chart}<span>${resultsLabel}</span></a>`
          : `<a href="/results.html?jobId=${lastJob.id}" class="btn btn-sm btn-primary-action btn-surface">${ICONS.chart}<span>${resultsLabel}</span></a>`)
        : (lastJob?.status === 'pending' || lastJob?.status === 'running')
          ? `<button class="btn btn-sm btn-primary-action btn-surface" disabled>${ICONS.chart}<span>${resultsLabel}</span></button>`
          : ''

      // primary = Results when a run is done or in progress, else Launch/Relaunch; the rest become icon-only secondary actions
      if (resultsBtn) {
        return `${resultsBtn}${launchBtn.replace('btn-icon-action launch-btn', 'btn-icon-action launch-btn')}${editBtn}${cloneBtn}`
      }
      return `${launchBtn.replace('btn-icon-action launch-btn', 'btn-primary-action btn-surface launch-btn')}${editBtn}${cloneBtn}`
    })()}
      </div>
    </div>`
}

function renderCardMenu(s, lastJob, isSweep) {
  const isDone = lastJob?.status === 'done'
  const isBusy = lastJob?.status === 'pending' || lastJob?.status === 'running'
  const resultsLabel = isSweep ? t('strategies.btn.sweep_results') : t('strategies.btn.results')
  const resultsHref = isSweep ? `/sweep-results.html?id=${lastJob?.sweepGroup?.id}` : `/results.html?jobId=${lastJob?.id}`

  const results = isDone
    ? `<a class="custom-select-option" role="menuitem" href="${resultsHref}">${ICONS.chart}<span>${resultsLabel}</span></a>`
    : isBusy
      ? `<span class="custom-select-option is-disabled" role="menuitem" aria-disabled="true">${ICONS.chart}<span>${resultsLabel}</span></span>`
      : ''
  const launch = isBusy
    ? ''
    : `<button type="button" class="custom-select-option launch-btn" role="menuitem" data-id="${s.id}">${isDone ? ICONS.replay : ICONS.play}<span>${isDone ? t('strategies.btn.relaunch') : t('strategies.btn.launch')}</span></button>`

  return `
          <div class="custom-select card-menu">
            <button type="button" class="custom-select-trigger" aria-haspopup="menu" aria-expanded="false" aria-label="${t('strategies.btn.actions')}">${ICONS.ellipsis}</button>
            <div class="custom-select-menu hidden" role="menu">
              ${results}
              ${launch}
              <a class="custom-select-option" role="menuitem" href="/strategy-editor.html?id=${s.id}">${ICONS.pencil}<span>${t('strategies.btn.edit')}</span></a>
              <button type="button" class="custom-select-option clone-btn" role="menuitem" data-id="${s.id}">${ICONS.copy}<span>${t('strategies.btn.clone')}</span></button>
              <div class="custom-select-sep" role="separator"></div>
              <button type="button" class="custom-select-option custom-select-option--danger menu-delete" role="menuitem" data-id="${s.id}">${ICONS.cross}<span>${t('strategies.btn.delete')}</span></button>
            </div>
          </div>`
}

function bindTooltips() {
  let tooltipEl = document.getElementById('descTooltip')
  if (!tooltipEl) {
    tooltipEl = document.createElement('div')
    tooltipEl.id = 'descTooltip'
    document.body.appendChild(tooltipEl)
  }

  document.querySelectorAll('.strategy-card-desc').forEach(el => {
    const text = el.dataset.tooltip
    if (!text) return
    const show = (x, y) => {
      tooltipEl.textContent = text
      tooltipEl.style.opacity = '0'
      tooltipEl.style.left = '0'
      tooltipEl.style.top = '0'

      const tw = tooltipEl.offsetWidth
      const th = tooltipEl.offsetHeight
      const vw = window.innerWidth
      const vh = window.innerHeight
      const offset = 12

      const isMobileWidth = vw <= 850
      const margin = 8
      const left = isMobileWidth
        ? (vw - tw) / 2
        : x + offset + tw > vw
          ? x - tw - offset
          : x + offset

      const leftClamped = Math.min(Math.max(left, margin), vw - tw - margin)

      tooltipEl.style.left = leftClamped + 'px'

      const top = y + offset + th > vh ? y - th - offset : y + offset

      tooltipEl.style.left = left + 'px'
      tooltipEl.style.top = top + 'px'
      tooltipEl.style.opacity = '1'
    }
    const hide = () => tooltipEl.style.opacity = '0'

    el.addEventListener('mouseenter', e => show(e.clientX + 12, e.clientY + 12))
    el.addEventListener('mousemove', e => show(e.clientX + 12, e.clientY + 12))
    el.addEventListener('mouseleave', hide)

    el.addEventListener('touchstart', e => {
      const t = e.touches[0]
      show(t.clientX + 12, t.clientY + 12)
    }, { passive: true })
    el.addEventListener('touchend', () => setTimeout(hide, 1500))
  })
}

function fmtDate(d) { return new Date(d).toLocaleDateString(i18nCurrentLang() === 'fr' ? 'fr-FR' : 'en-GB', { day: '2-digit', month: '2-digit', year: '2-digit' }) }
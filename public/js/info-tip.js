/**
 * info-tip.js - reusable info icon with a hover (desktop) / tap (touch) tooltip
 *
 * Usage: copy one of these lines wherever it is needed, no JS call required.
 * Works in static HTML and in HTML injected later (innerHTML), the icon is
 * built automatically.
 *
 *   <span class="info-tip" data-info="info.metric.sharpe"></span>
 *   <span class="info-tip" data-info-text="Literal text"></span>
 *   <span class="info-tip" data-info="info.metric.sharpe" data-info-rich="sharpe"></span>
 *
 * data-info        i18n key, resolved with t() when the tooltip opens
 * data-info-text   literal text, used instead of the key when present
 * data-info-side   optional, "top" or "bottom" to force the side
 * data-info-rich   optional, key into INFO_TIP_RICH for image/chart/sources
 *
 * Rich content registry, fill from any page script:
 *   INFO_TIP_RICH.sharpe = {
 *     image: { src: '/images/info/sharpe.png', alt: 'Sharpe ratio formula' },
 *   chart: {
 *     type: 'line', data: [1, 2, 1.6, 2.4, 3.1], color: '--success',
 *     zones: [{ from: -1, to: 1, color: '--danger-dim' }],
 *     hLines: [{ value: 1.5, color: '--primary', label: 'Bon' }],
 *     vLines: [{ index: 3, color: '--border', label: 'Auj.' }],
 *   },
 *     sources: [{ label: 'Wikipedia', url: 'https://en.wikipedia.org/wiki/Sharpe_ratio' }],
 *   }
 *
 * Requires: css/style.css (.info-tip, .info-tip-popup), js/icons.js
 * Optional: js/i18n.js (only needed for data-info / i18n source labels)
 */
window.INFO_TIP_RICH = window.INFO_TIP_RICH || {};

(function () {
  const SELECTOR = '.info-tip'
  const GAP = 8
  const MARGIN = 8

  let popup = null
  let activeEl = null
  let inputType = 'mouse'
  let hideTimer = null

  function tipColor(v) {
    if (!v) return getComputedStyle(document.body).getPropertyValue('--primary').trim() || '#6c8eff'
    if (v.startsWith('--')) return getComputedStyle(document.body).getPropertyValue(v).trim() || v
    return v
  }

  function tracePoints(ctx, pts, smooth) {
    ctx.moveTo(pts[0].x, pts[0].y)
    if (!smooth || pts.length < 3) {
      pts.slice(1).forEach(p => ctx.lineTo(p.x, p.y))
      return
    }
    for (let i = 1; i < pts.length - 1; i++) {
      const midX = (pts[i].x + pts[i + 1].x) / 2
      const midY = (pts[i].y + pts[i + 1].y) / 2
      ctx.quadraticCurveTo(pts[i].x, pts[i].y, midX, midY)
    }
    ctx.lineTo(pts[pts.length - 1].x, pts[pts.length - 1].y)
  }

  function drawTipChart(canvas, spec) {
    const dpr = window.devicePixelRatio || 1
    const w = canvas.clientWidth
    const h = canvas.clientHeight
    if (!w || !h) return
    canvas.width = w * dpr
    canvas.height = h * dpr
    const ctx = canvas.getContext('2d')
    ctx.scale(dpr, dpr)
    ctx.clearRect(0, 0, w, h)

    const values = spec.data || []
    if (!values.length) return
    const pad = 4
    const padTop = pad + 10
    const cw = w - pad * 2
    const ch = h - padTop - pad

    const domain = values.slice()
    const hLines = spec.hLines || []
    const vLines = spec.vLines || []
    const zones = spec.zones || []
    hLines.forEach(l => domain.push(l.value))
    zones.forEach(z => { domain.push(z.from); domain.push(z.to) })

    const mn = Math.min(...domain)
    const mx = Math.max(...domain)
    const rng = mx - mn || 1
    const toY = v => padTop + ch - ((v - mn) / rng) * ch
    const color = tipColor(spec.color)
    const labelFont = (spec.labelSize || 10) + 'px system-ui'

    zones.forEach(z => {
      const yTop = toY(z.to)
      const yBottom = toY(z.from)
      ctx.fillStyle = tipColor(z.color)
      ctx.fillRect(pad, yTop, cw, yBottom - yTop)
    })

    if (spec.type === 'bar') {
      const n = values.length
      const gap = 2
      const barW = (cw - gap * (n - 1)) / n
      const baseY = toY(Math.max(mn, 0))
      values.forEach((v, i) => {
        const y = toY(v)
        const x = pad + i * (barW + gap)
        ctx.fillStyle = color
        ctx.fillRect(x, Math.min(y, baseY), barW, Math.abs(baseY - y) || 1)
      })
    } else {
      const pts = values.map((v, i) => ({
        x: pad + (i / Math.max(values.length - 1, 1)) * cw,
        y: toY(v),
      }))

      if (spec.fill !== false) {
        ctx.save()
        ctx.globalAlpha = 0.15
        ctx.beginPath()
        tracePoints(ctx, pts, spec.smooth)
        ctx.lineTo(pts[pts.length - 1].x, padTop + ch)
        ctx.lineTo(pts[0].x, padTop + ch)
        ctx.closePath()
        ctx.fillStyle = color
        ctx.fill()
        ctx.restore()
      }

      ctx.beginPath()
      tracePoints(ctx, pts, spec.smooth)
      ctx.strokeStyle = color
      ctx.lineWidth = 1.5
      ctx.lineJoin = 'round'
      ctx.stroke()
    }

    hLines.forEach(l => {
      const y = toY(l.value)
      ctx.save()
      ctx.setLineDash(l.dash === false ? [] : [3, 3])
      ctx.strokeStyle = tipColor(l.color)
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.moveTo(pad, y)
      ctx.lineTo(pad + cw, y)
      ctx.stroke()
      ctx.restore()
      if (l.label) {
        ctx.fillStyle = tipColor(l.color)
        ctx.font = labelFont
        ctx.textAlign = 'left'
        ctx.fillText(l.label, pad + 2, Math.max(y - 2, padTop - 2))
      }
    })

    vLines.forEach(l => {
      const idx = Math.max(0, Math.min(values.length - 1, l.index))
      const x = pad + (idx / Math.max(values.length - 1, 1)) * cw
      ctx.save()
      ctx.setLineDash(l.dash === false ? [] : [3, 3])
      ctx.strokeStyle = tipColor(l.color)
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.moveTo(x, padTop)
      ctx.lineTo(x, padTop + ch)
      ctx.stroke()
      ctx.restore()
      if (l.label) {
        ctx.fillStyle = tipColor(l.color)
        ctx.font = labelFont
        ctx.textAlign = 'center'
        ctx.fillText(l.label, x, padTop - 2)
      }
    })
  }

  function getPopup() {
    if (popup) return popup
    popup = document.createElement('div')
    popup.id = 'infoTipPopup'
    popup.className = 'info-tip-popup'
    popup.setAttribute('role', 'tooltip')
    popup.addEventListener('pointerenter', e => {
      if (e.pointerType === 'mouse') cancelHide()
    })
    popup.addEventListener('pointerleave', e => {
      if (e.pointerType === 'mouse') scheduleHide()
    })
    document.body.appendChild(popup)
    return popup
  }

  function resolveText(el) {
    if (el.dataset.infoText) return el.dataset.infoText
    const key = el.dataset.info
    if (!key) return ''
    return typeof t === 'function' ? t(key) : key
  }

  function resolveRich(el) {
    const key = el.dataset.infoRich
    return key ? (window.INFO_TIP_RICH[key] || null) : null
  }

  function resolveLabel(s) {
    if (s.i18nLabel) return typeof t === 'function' ? t(s.i18nLabel) : s.i18nLabel
    return s.label || s.url
  }

  function resolveImageSrc(image) {
    const theme = document.documentElement.getAttribute('data-theme') || 'dark'
    return theme === 'dark' && image.srcDark ? image.srcDark : image.src
  }

  function renderRich(pop, spec, text) {
    const sourcesHtml = (spec.sources || []).map(s =>
      `<a class="info-tip-source" href="${s.url}" target="_blank" rel="noopener">${ICONS.link_ext}<span>${resolveLabel(s)}</span></a>`
    ).join('')

    pop.innerHTML = `
      ${text ? `<div class="info-tip-body">${text}</div>` : ''}
      ${spec.image ? `<img class="info-tip-img" src="${resolveImageSrc(spec.image)}" alt="${spec.image.alt || ''}" loading="lazy">` : ''}
      ${spec.chart ? '<canvas class="info-tip-chart"></canvas>' : ''}
      ${sourcesHtml ? `<div class="info-tip-sources">${sourcesHtml}</div>` : ''}
    `

    if (spec.chart) {
      const canvas = pop.querySelector('.info-tip-chart')
      requestAnimationFrame(() => drawTipChart(canvas, spec.chart))
    }
  }

  function place(el) {
    const rect = el.getBoundingClientRect()
    const vw = document.documentElement.clientWidth
    const w = popup.offsetWidth
    const h = popup.offsetHeight

    let side = el.dataset.infoSide
    if (side !== 'top' && side !== 'bottom') {
      side = rect.top - h - GAP >= MARGIN ? 'top' : 'bottom'
    }

    const centerX = rect.left + rect.width / 2
    const left = Math.max(MARGIN, Math.min(centerX - w / 2, vw - w - MARGIN))
    const top = side === 'top' ? rect.top - h - GAP : rect.bottom + GAP

    popup.dataset.side = side
    popup.style.left = `${Math.round(left)}px`
    popup.style.top = `${Math.round(top)}px`
    popup.style.setProperty('--arrow-x', `${Math.round(centerX - left)}px`)
  }

  function show(el) {
    cancelHide()
    const rich = resolveRich(el)
    const text = resolveText(el)
    if (!text && !rich) return
    const pop = getPopup()
    pop.classList.toggle('is-rich', !!rich)
    if (rich) renderRich(pop, rich, text)
    else pop.textContent = text
    place(el)
    pop.classList.add('is-open')
    el.setAttribute('aria-describedby', pop.id)
    activeEl = el
  }

  function hide() {
    clearTimeout(hideTimer)
    if (!activeEl) return
    popup.classList.remove('is-open')
    activeEl.removeAttribute('aria-describedby')
    activeEl = null
  }

  function scheduleHide() {
    clearTimeout(hideTimer)
    hideTimer = setTimeout(hide, 200)
  }

  function cancelHide() {
    clearTimeout(hideTimer)
  }

  function build(el) {
    el.dataset.ready = '1'
    el.setAttribute('role', 'button')
    el.setAttribute('tabindex', '0')
    if (!el.hasAttribute('aria-label')) el.setAttribute('aria-label', 'Info')
    if (!el.firstElementChild) {
      el.innerHTML = typeof ICONS !== 'undefined' ? ICONS.info : 'i'
    }
  }

  function upgrade(root) {
    if (root.nodeType !== 1) return
    if (root.matches(SELECTOR + ':not([data-ready])')) build(root)
    root.querySelectorAll(SELECTOR + ':not([data-ready])').forEach(build)
  }

  function closestTip(target) {
    return target instanceof Element ? target.closest(SELECTOR) : null
  }

  // Track the last input device: touch and pen use tap, mouse uses hover
  document.addEventListener('pointerdown', e => {
    inputType = e.pointerType
    if (activeEl && !closestTip(e.target) && !popup?.contains(e.target)) hide()
  }, true)

  document.addEventListener('keydown', e => {
    inputType = 'key'
    if (e.key === 'Escape') hide()
  }, true)

  document.addEventListener('pointerover', e => {
    const el = closestTip(e.target)
    if (el && e.pointerType === 'mouse') show(el)
  })

  document.addEventListener('pointerout', e => {
    const el = closestTip(e.target)
    if (el && e.pointerType === 'mouse' && !el.contains(e.relatedTarget) && !popup?.contains(e.relatedTarget)) scheduleHide()
  })

  document.addEventListener('focusin', e => {
    const el = closestTip(e.target)
    if (el && inputType === 'key') show(el)
  })

  document.addEventListener('focusout', e => {
    if (closestTip(e.target)) hide()
  })

  // Capture phase so a tip inside a clickable parent (card, label, th)
  // never triggers the parent action
  document.addEventListener('click', e => {
    const el = closestTip(e.target)
    if (!el) return
    e.preventDefault()
    e.stopPropagation()
    if (inputType === 'mouse' || inputType === 'key') return
    if (activeEl === el) hide()
    else show(el)
  }, true)

  window.addEventListener('scroll', hide, true)
  window.addEventListener('resize', hide)

  document.addEventListener('theme:changed', () => {
    if (!activeEl) return
    const rich = resolveRich(activeEl)
    if (!rich) return
    const img = popup.querySelector('.info-tip-img')
    if (img && rich.image) img.src = resolveImageSrc(rich.image)
    const canvas = popup.querySelector('.info-tip-chart')
    if (canvas && rich.chart) drawTipChart(canvas, rich.chart)
  })

  function init() {
    upgrade(document.body)
    new MutationObserver(mutations => {
      for (const m of mutations) m.addedNodes.forEach(upgrade)
    }).observe(document.body, { childList: true, subtree: true })
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init)
  else init()
})()
/**
 * header.js - Shared header between all pages
 */

document.addEventListener('i18n:ready', async () => {
  const header = document.getElementById('appHeader')
  if (!header) return

  const active = header.dataset.active || ''

  const navItems = [
    { key: 'strategies', href: '/strategies.html', icon: ICONS.grid, i18n: 'nav.strategies' },
    { key: 'jobs', href: '/jobs.html', icon: ICONS.list, i18n: 'nav.jobs' },
    { key: 'apikeys', href: '/apikeys.html', icon: ICONS.key, i18n: 'nav.apikeys' },
    { key: 'account', href: '/account.html', icon: ICONS.gear, i18n: 'nav.account' },
  ]

  const COLOR_SCHEMES = {
    default:   { label: t('colorScheme.default'),    pos: '#00cb6f', neg: '#f91848' }, // Standard western
    asian:     { label: t('colorScheme.asian'),      pos: '#f91848', neg: '#00cb6f' }, // Standard asian
    blue_ora:  { label: t('colorScheme.blueOrange'), pos: '#3b82f6', neg: '#f97316' }, // Colorblind-friendly
    teal_red:  { label: t('colorScheme.tealRed'),    pos: '#14b8a6', neg: '#f43f5e' }, // Dark terminal
  }

  function mountColorSchemePicker(anchorEl) {
    const current = localStorage.getItem('colorScheme') ?? 'default'
    const menu = document.createElement('div')
    menu.className = 'dropdown-menu color-scheme-menu hidden'
    menu.innerHTML = Object.entries(COLOR_SCHEMES).map(([key, s]) => `
      <button class="color-scheme-option ${current === key ? 'active' : ''}" data-scheme="${key}">
        <span class="color-scheme-dots">
          <span class="color-scheme-dot" style="background:${s.pos}"></span>
          <span class="color-scheme-dot" style="background:${s.neg}"></span>
        </span>
        ${s.label}
      </button>
    `).join('')

    anchorEl.classList.add('color-scheme-btn')
    anchorEl.after(menu)
    anchorEl.addEventListener('click', e => {
      e.stopPropagation()
      if(!menu.classList.contains('hidden')) {
        document.querySelectorAll('.dropdown-menu').forEach((el) => el.classList.add('hidden'))
      } else {
        document.querySelectorAll('.dropdown-menu').forEach((el) => el.classList.add('hidden'))
        menu.classList.toggle('hidden')
      }
    })
    menu.addEventListener('click', e => {
      e.stopPropagation()
      const btn = e.target.closest('[data-scheme]')
      if (!btn) return
      applyColorScheme(btn.dataset.scheme)
      menu.querySelectorAll('.color-scheme-option').forEach(o =>
        o.classList.toggle('active', o.dataset.scheme === btn.dataset.scheme)
      )
      menu.classList.add('hidden')
      location.reload();
    })
    document.addEventListener('click', () => menu.classList.add('hidden'))
  }

  function applyColorScheme(name) {
    const s = COLOR_SCHEMES[name] ?? COLOR_SCHEMES.default
    const r = document.documentElement.style
    r.setProperty('--success',     s.pos)
    r.setProperty('--success-dim', dimColor(s.pos, alpha = 0.15))
    r.setProperty('--success-dim-strong', dimColor(s.pos, alpha = 0.4))
    r.setProperty('--danger',      s.neg)
    r.setProperty('--danger-dim',  dimColor(s.neg, alpha = 0.15))
    r.setProperty('--danger-dim-strong',  dimColor(s.neg, alpha = 0.4))
    localStorage.setItem('colorScheme', name)
  }
  
  function dimColor(hex, alpha = 0.15) {
    const [r, g, b] = hex.match(/\w\w/g).map(x => parseInt(x, 16))
    return `rgba(${r},${g},${b},${alpha})`
  }

  function initColorScheme() {
    applyColorScheme(localStorage.getItem('colorScheme') ?? 'default')
  }

    function mountLogoutDropdown(anchorEl) {
      const menu = document.createElement('div')
      menu.className = 'dropdown-menu logout-menu hidden'
      menu.innerHTML = `
        <button class="logout-option" id="logoutBtn">${t('header.logout')}</button>
        <button class="logout-option" id="logoutAllBtn">${t('header.logout_all')}</button>
      `
      anchorEl.classList.add('logout-menu-btn')
      anchorEl.after(menu)

      anchorEl.addEventListener('click', e => {
        e.stopPropagation()
        if(!menu.classList.contains('hidden')) {
          document.querySelectorAll('.dropdown-menu').forEach((el) => el.classList.add('hidden'))
        } else {
          document.querySelectorAll('.dropdown-menu').forEach((el) => el.classList.add('hidden'))
          menu.classList.toggle('hidden')
        }
      })
      document.addEventListener('click', () => menu.classList.add('hidden'))

      document.getElementById('logoutBtn').addEventListener('click', async () => {
        try {
          if (typeof window.pushUnsubscribeForLogout === 'function') await window.pushUnsubscribeForLogout()
          await api('/auth/logout', { method: 'POST' })
        } finally {
          window.location.href = '/index.html'
        }
      })
      document.getElementById('logoutAllBtn').addEventListener('click', async () => {
        try {
          if (typeof window.pushUnsubscribeForLogout === 'function') await window.pushUnsubscribeForLogout()
          await api('/auth/logout-all', { method: 'POST' })
        } finally {
          window.location.href = '/index.html'
        }
      })
  }

  const navHTML = navItems.map(item => `
    <a class="nav-link${active === item.key ? ' active' : ''}" href="${item.href}">
      ${item.icon} ${t(item.i18n)}
    </a>
  `).join('')

  // Menu mobile (overlay a11y)
  const mobileNavHTML = `
    <div class="mobile-nav-overlay modal-overlay hidden" id="mobileNav">
      <div class="modal mobile-nav-panel">
        <div class="modal-header">
          <div class="user-badge">${ICONS.user}<strong id="mobileHeaderUsername"></strong></div>
          <button class="modal-close" id="mobileNavClose">${ICONS.cross}</button>
        </div>
        <button class="btn btn-ghost btn-sm color-scheme-btn" id="colorSchemeBtnMobile">
          <span class="color-scheme-dots">
            <span class="color-scheme-dot" style="background: var(--success)"></span>
            <span class="color-scheme-dot" style="background: var(--danger)"></span>
          </span>
          ${t('colorScheme.colors_btn')}
        </button>
        <button class="btn btn-ghost btn-sm lang-btn" id="mobileLangBtn">${t('header.lang')}</button>
        <button class="btn btn-ghost btn-sm" id="mobileLogoutMenuBtn">${t('header.logout_menu')}</button>
      </div>
    </div>
  `

  header.innerHTML = `
    <div class="header-left">
      <a class="app-logo app-logo--header" tabindex="-1" href="/strategies.html">
        <img src="/images/icons/192.png" class="app-logo-img" alt="SnipeIT">
        <div class="app-title app-title--sm">Snipe<span>IT</span></div>
      </a>
      <nav class="header-nav">${navHTML}</nav>
    </div>
    <div class="header-right">
      <div class="user-badge">${ICONS.user} <strong id="headerUsername"></strong></div>
      <button class="btn btn-ghost btn-sm color-scheme-btn" id="colorSchemeBtn">
        <span class="color-scheme-dots">
          <span class="color-scheme-dot" style="background: var(--success)"></span>
          <span class="color-scheme-dot" style="background: var(--danger)"></span>
        </span>
      </button>
      <button class="btn btn-ghost btn-sm theme-switch-btn" id="themeSwitchBtnDesktop" aria-label="${t('header.theme_switcher_label')}">
        ${ICONS.bulb}
      </button>
      <button class="btn btn-ghost btn-sm lang-btn" id="langSwitchBtn">${t('header.lang')}</button>
      <button class="btn btn-ghost btn-sm" id="logoutMenuBtn">${t('header.logout_menu')}</button>
    </div>
    <div class="header-mobile-actions">
      <button class="btn btn-ghost btn-sm theme-switch-btn" id="themeSwitchBtnMobile" aria-label="${t('header.theme_switcher_label')}">
        ${ICONS.bulb}
      </button>
      <button class="btn btn-ghost btn-sm" id="hamburgerBtn" aria-label="Menu">
        ${ICONS.burger}
      </button>
    </div>
  `

  // Bottom tab bar (mobile) - primary nav
  const tabBarHTML = `
    <nav class="bottom-tab-bar" id="bottomTabBar">
      ${navItems.map(item => `
        <a class="tab-item${active === item.key ? ' active' : ''}" href="${item.href}" aria-label="${t(item.i18n)}">
          <span class="tab-icon">${item.icon}</span>
          <span class="tab-label">${t(item.i18n)}</span>
        </a>
      `).join('')}
    </nav>
  `
  const tabOverlay = document.createElement('div')
  tabOverlay.innerHTML = tabBarHTML
  document.body.appendChild(tabOverlay.firstElementChild)

  // Inject mobile overlay after the header
  const overlay = document.createElement('div')
  overlay.innerHTML = mobileNavHTML
  const mobileNode = overlay.firstElementChild
  if (!mobileNode) return
  document.body.appendChild(mobileNode)

  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme)
    document.querySelectorAll('.theme-switch-btn').forEach(btn => {
      btn.setAttribute('aria-pressed', theme === 'dark' ? 'true' : 'false')
    })
  }

  function initTheme() {
    const stored = localStorage.getItem('theme')
    applyTheme(stored === 'light' ? 'light' : 'dark')
  }

  function toggleTheme() {
    const current = document.documentElement.getAttribute('data-theme') || 'dark'
    const next = current === 'dark' ? 'light' : 'dark'
    localStorage.setItem('theme', next)
    applyTheme(next)
    document.dispatchEvent(new CustomEvent('theme:changed', { detail: { theme: next } }))
  }

  initTheme()
  document.querySelectorAll('.theme-switch-btn').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation()
      toggleTheme()
    })
  })

  initColorScheme()
  const picker = document.getElementById('colorSchemeBtn')
  const pickerMobile = document.getElementById('colorSchemeBtnMobile')
  if (picker) mountColorSchemePicker(picker)
  if (pickerMobile) mountColorSchemePicker(pickerMobile)
  
  const logout = document.getElementById('logoutMenuBtn')
  const logoutMobile = document.getElementById('mobileLogoutMenuBtn')
  if (logout) mountLogoutDropdown(logout)
  if (logoutMobile) mountLogoutDropdown(logoutMobile)

  // Hamburger toggle (overlay a11y)
  const hamburger = document.getElementById('hamburgerBtn')
  const mobileNav = document.getElementById('mobileNav')

  function closeMobileNav() {
    closeModal('mobileNav')
    hamburger.setAttribute('aria-expanded', 'false')
  }

  hamburger.addEventListener('click', (e) => {
    e.stopPropagation()
    if (mobileNav.classList.contains('open')) {
      closeMobileNav()
    } else {
      openModal('mobileNav', 'mobileNavClose')
      hamburger.setAttribute('aria-expanded', 'true')
    }
  })

  document.getElementById('mobileNavClose').addEventListener('click', closeMobileNav)
  bindModalKeys('mobileNav', { onCancel: closeMobileNav })

  // Close on navigation
  mobileNav.querySelectorAll('.nav-link').forEach(link => {
    link.addEventListener('click', closeMobileNav)
  })

  // Desktop lang switch
  document.getElementById('langSwitchBtn').addEventListener('click', () => {
    setLang(i18nCurrentLang() === 'fr' ? 'en' : 'fr')
  })
  // Mobile lang switch
  document.getElementById('mobileLangBtn').addEventListener('click', () => {
    setLang(i18nCurrentLang() === 'fr' ? 'en' : 'fr')
  })

  // Auth check + user display
  try {
    const { user } = await api('/auth/me')
    document.getElementById('headerUsername').textContent = user.displayUsername
    const mobileUser = document.getElementById('mobileHeaderUsername')
    if (mobileUser) mobileUser.textContent = user.displayUsername
    document.dispatchEvent(new CustomEvent('header:ready', { detail: { user } }))
  } catch (_) {
    window.location.href = '/index.html'
  }
})
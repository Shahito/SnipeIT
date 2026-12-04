const _openCustomSelects = new Set()
const TRANSITION_MS = 150

function initCustomSelect(root, { onChange, actionMenu = false } = {}) {
  if (!root || root.customSelect) return root && root.customSelect
  const trigger = root.querySelector('.custom-select-trigger')
  const label = root.querySelector('.custom-select-value')
  const menu = root.querySelector('.custom-select-menu')
  if (!trigger || !menu) return null

  const getOptions = () => Array.from(root.querySelectorAll('.custom-select-option'))

  function close() {
    root.classList.remove('open')
    trigger.setAttribute('aria-expanded', 'false')
    _openCustomSelects.delete(root)
    setTimeout(() => menu.classList.add('hidden'), TRANSITION_MS)
  }

  function open() {
    _openCustomSelects.forEach(el => { if (el !== root) el.customSelect?.close() })
    menu.classList.remove('hidden')
    requestAnimationFrame(() => root.classList.add('open'))
    trigger.setAttribute('aria-expanded', 'true')
    _openCustomSelects.add(root)
  }

  function toggle() {
    root.classList.contains('open') ? close() : open()
  }

  function syncLabel() {
    const active = getOptions().find(o => o.dataset.value === root.dataset.value) || getOptions()[0]
    if (active && label) label.textContent = active.textContent.trim()
  }

  function setValue(value, { silent = false } = {}) {
    root.dataset.value = value
    getOptions().forEach(o => {
      const isActive = o.dataset.value === value
      o.classList.toggle('active', isActive)
      o.setAttribute('aria-selected', isActive ? 'true' : 'false')
    })
    syncLabel()
    if (!silent) onChange && onChange(value)
  }

  trigger.addEventListener('click', e => {
    e.stopPropagation()
    toggle()
  })

  getOptions().forEach(opt => {
    opt.addEventListener('click', () => {
      if (!actionMenu) setValue(opt.dataset.value)
      close()
    })
  })

  const wasConnected = root.isConnected
  const removeDocListeners = () => {
    document.removeEventListener('click', onDocClick)
    document.removeEventListener('keydown', onDocKeydown)
  }
  const onDocClick = e => {
    if (wasConnected && !root.isConnected) return removeDocListeners()
    if (root.classList.contains('open') && !root.contains(e.target)) close()
  }
  const onDocKeydown = e => {
    if (wasConnected && !root.isConnected) return removeDocListeners()
    if (e.key === 'Escape' && root.classList.contains('open')) close()
  }
  document.addEventListener('click', onDocClick)
  document.addEventListener('keydown', onDocKeydown)

  root.customSelect = { setValue, getValue: () => root.dataset.value, syncLabel, open, close }
  syncLabel()
  return root.customSelect
}
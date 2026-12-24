// Keep this independent of the application's hashed modules and styles.
{
  // This device's own look (src/preferences.ts), for the frames before the application is there to set it.
  const look = document.documentElement.dataset
  look.palette = 'mono'
  try {
    const { theme, palette } = JSON.parse(localStorage.getItem('latch.preferences')) ?? {}
    if (theme === 'light' || theme === 'dark') look.theme = theme
    if (palette === 'graphite' || palette === 'cool' || palette === 'warm') look.palette = palette
  } catch {
    // Storage that is blocked or holds something else says nothing: the page follows the system.
  }

  const root = document.getElementById('root')
  const surface = document.getElementById('latch-recovery')
  const status = surface?.querySelector('[role="status"]')
  const reload = surface?.querySelector('button')
  const instructions = document.getElementById('latch-recovery-instructions')
  if (root && surface && status && reload && instructions) {
    const words = {
      'zh-CN': { loading: '正在打开…', failed: 'Latch 无法打开此页面。', reload: '重新加载' },
      en: { loading: 'Opening…', failed: 'Latch could not open this page.', reload: 'Reload' },
    }
    const languages = navigator.languages ?? []
    const supported = languages.find(language => /^(zh|en)(-|$)/iu.test(language))
    const browserLanguage = /^zh/iu.test(supported ?? '') || languages.length === 0 ? 'zh-CN' : 'en'

    function showStatus(language, failed = false) {
      surface.lang = language
      const copy = words[language === 'en' ? 'en' : 'zh-CN']
      status.textContent = failed ? copy.failed : copy.loading
      reload.textContent = copy.reload
      reload.hidden = !failed
      surface.toggleAttribute('data-failed', failed)
    }

    showStatus(browserLanguage)
    reload.addEventListener('click', () => location.reload())
    // Not `hidden`: the page's own styles take such an element out of the layout, and the words above it would move.
    instructions.dataset.unneeded = ''

    // Once React runs it reports its own failures: an empty root is then a page still waiting for its Host.
    let started = false
    document.addEventListener('latch:page-started', () => {
      started = true
    })
    // Browser events cover a missing entry, a missing static dependency and startup before React can handle errors.
    window.addEventListener(
      'error',
      event => {
        if (started || root.hasChildNodes()) return
        const moduleFailed = event.target instanceof HTMLScriptElement && event.target.type === 'module'
        const appFailed = event instanceof ErrorEvent && event.filename.startsWith(`${location.origin}/link/`)
        if (!moduleFailed && !appFailed) return
        event.preventDefault()
        showStatus(browserLanguage, true)
      },
      true,
    )
    document.addEventListener('latch:page-load-error', () => showStatus(document.documentElement.lang, true))
  }
}

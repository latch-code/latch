'use strict'

const { join } = require('node:path')
const { pathToFileURL } = require('node:url')

// Only this static file can load in the strip. The guest cannot supply markup, a title or a redirect.
const originFile = join(__dirname, 'browser-origin.html')
const originFileUrl = pathToFileURL(originFile).href
const NAVIGATION_TIMEOUT = 30_000

// Match browser-origin.html. Reserve at least one em per ASCII character, even on the narrowest window.
function stripHeight(origin, width) {
  const columns = Math.max(1, Math.floor((width - 24) / 13))
  return 14 + 20 * Math.max(1, Math.ceil(origin.length / columns))
}

function loginPopup({ tab, origin, BaseWindow, WebContentsView, barSession, preferences, bind, allow }) {
  return {
    action: 'allow',
    outlivesOpener: false,
    overrideBrowserWindowOptions: { show: false, webPreferences: preferences },
    createWindow: child => {
      const window = new BaseWindow({
        parent: tab.window,
        show: false,
        title: '',
        width: 504,
        height: 716,
        minWidth: 420,
        minHeight: 360,
        maxWidth: 1000,
        maxHeight: 1000,
        fullscreenable: false,
        autoHideMenuBar: true,
        alwaysOnTop: false,
      })
      const bar = new WebContentsView({
        webPreferences: {
          session: barSession,
          sandbox: true,
          webSecurity: true,
          javascript: false,
          nodeIntegration: false,
          contextIsolation: true,
          devTools: false,
          webviewTag: false,
          disableDialogs: true,
          focusOnNavigation: false,
          navigateOnDragDrop: false,
        },
      })
      const view = new WebContentsView({ webContents: child.webContents, webPreferences: preferences })
      const page = view.webContents
      const ui = bar.webContents
      let displayed = ''
      let generation = 0
      let timer
      const close = () => {
        if (!window.isDestroyed()) window.destroy()
      }
      const done = () => {
        clearTimeout(timer)
        generation++
        if (tab.popup === window) tab.popup = undefined
        if (!page.isDestroyed()) page.close()
        if (!ui.isDestroyed()) ui.close()
      }
      tab.popup = window
      window.once('closed', done)
      page.once('destroyed', close)
      page.on('close', close)
      page.on('render-process-gone', close)
      ui.on('render-process-gone', close)
      bind(page)
      if (page.session !== tab.contents.session || !allow(origin)) {
        close()
        throw new Error('popup-refused')
      }
      function layout() {
        if (window.isDestroyed()) return
        const [width, height] = window.getContentSize()
        const top = stripHeight(displayed, width)
        bar.setBounds({ x: 0, y: 0, width, height: top })
        view.setBounds({ x: 0, y: top, width, height: Math.max(1, height - top) })
      }

      // The opener can still write into the initial about:blank document. No requested URL is a security indicator.
      function pending() {
        generation++
        view.setVisible(false)
        bar.setVisible(false)
        displayed = ''
        window.setTitle('')
        clearTimeout(timer)
        timer = setTimeout(close, NAVIGATION_TIMEOUT)
        timer.unref?.()
      }
      pending()
      let style
      let ready = ui.loadFile(originFile).catch(close)
      const present = address => {
        if (!allow(address)) return close()
        const current = new URL(address).origin
        if (current.length > 280 || !/^https?:\/\/[a-z\d.\-_[\]:]+$/u.test(current)) return close()
        const token = ++generation
        ready = ready
          .then(async () => {
            if (token !== generation || window.isDestroyed()) return
            if (style) await ui.removeInsertedCSS(style)
            style = await ui.insertCSS('body::before { content: ' + JSON.stringify(current) + ' }')
            if (token !== generation || window.isDestroyed()) return
            // Recheck after the asynchronous strip update. Opaque origins and stale commits are never shown.
            if (
              ui.getURL() !== originFileUrl
              || page.mainFrame.origin !== current
              || new URL(page.getURL()).origin !== current
              || !allow(page.getURL())
            )
              return close()
            clearTimeout(timer)
            displayed = current
            // Long host names wrap in the strip. Avoid a second, truncated copy in the native title.
            window.setTitle(current.length <= 30 ? current : '')
            layout()
            bar.setVisible(true)
            view.setVisible(true)
            if (!window.isVisible()) window.show()
            page.focus()
          })
          .catch(() => {
            if (token === generation) close()
          })
      }
      window.contentView.addChildView(view)
      window.contentView.addChildView(bar)
      window.on('resize', layout)
      layout()
      page.on('page-title-updated', event => event.preventDefault())
      page.on('content-bounds-updated', event => event.preventDefault())
      page.on('did-start-navigation', details => {
        if (!details.isMainFrame || details.isSameDocument) return
        if (!allow(details.url)) return close()
        pending()
      })
      page.on('did-navigate', (_event, url, status) => {
        if (status === 204 || status === 205) return close()
        present(url)
      })
      const failed = (_event, _error, _reason, _url, main) => {
        if (main) close()
      }
      page.on('did-fail-provisional-load', failed)
      page.on('did-fail-load', failed)
      return page
    },
  }
}

module.exports = { loginPopup, originFileUrl }

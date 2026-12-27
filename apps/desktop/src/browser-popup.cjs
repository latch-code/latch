'use strict'

const { join } = require('node:path')
const { pathToFileURL } = require('node:url')

// Only this static file can load in the strip. The guest cannot supply markup, a title or a redirect.
const originFile = join(__dirname, 'browser-origin.html')
const originFileUrl = pathToFileURL(originFile).href
const BAR = 34

function loginPopup({ tab, origin, BaseWindow, WebContentsView, barSession, preferences, bind, allow }) {
  return {
    action: 'allow',
    outlivesOpener: false,
    overrideBrowserWindowOptions: { show: false, webPreferences: preferences },
    createWindow: child => {
      const window = new BaseWindow({
        parent: tab.window,
        show: false,
        title: origin,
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
      const close = () => {
        if (!window.isDestroyed()) window.destroy()
      }
      const done = () => {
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
        bar.setBounds({ x: 0, y: 0, width, height: BAR })
        view.setBounds({ x: 0, y: BAR, width, height: Math.max(1, height - BAR) })
      }
      let generation = 0
      let style
      let ready = ui.loadFile(originFile).catch(close)
      const present = address => {
        if (!allow(address)) {
          close()
          return
        }
        const current = new URL(address).origin
        if (!/^https?:\/\/[a-z\d.\-_[\]:]+$/u.test(current)) return close()
        const token = ++generation
        view.setVisible(false)
        window.setTitle(current)
        ready = ready
          .then(async () => {
            if (token !== generation || window.isDestroyed()) return
            if (style) await ui.removeInsertedCSS(style)
            style = await ui.insertCSS('body::before { content: ' + JSON.stringify(current) + ' }')
            if (token !== generation || window.isDestroyed()) return
            layout()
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
      page.on('did-start-navigation', details => {
        if (!details.isMainFrame || details.isSameDocument) return
        if (!allow(details.url)) close()
        else {
          generation++
          view.setVisible(false)
        }
      })
      page.on('did-navigate', (_event, url) => present(url))
      page.on('did-fail-load', (_event, error, _reason, _url, main) => {
        if (main && error !== -3) close()
      })
      if (!page.isDestroyed()) present(origin)
      return page
    },
  }
}

module.exports = { loginPopup, originFileUrl }

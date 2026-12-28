'use strict'

const { defineCopy } = require('./locale.cjs')
const { viewInteractive, viewVisible } = require('./browser-view.cjs')

const COPY = defineCopy(
  { back: '后退', forward: '前进', refresh: '重新载入', find: '在网页中查找', pick: '选取元素', copy: '复制', paste: '粘贴', all: '全选' },
  {
    back: 'Back',
    forward: 'Forward',
    refresh: 'Reload',
    find: 'Find on page',
    pick: 'Pick element',
    copy: 'Copy',
    paste: 'Paste',
    all: 'Select all',
  },
)

const commands = new Map([
  ['KeyL', 'address'],
  ['KeyF', 'find'],
  ['KeyR', 'reload'],
  ['BracketLeft', 'back'],
  ['BracketRight', 'forward'],
])

function pageCommand(input, platform) {
  if (input.isComposing || input.alt || input.shift || !['keyDown', 'keyUp'].includes(input.type)) return
  if (platform === 'darwin' ? !input.meta || input.control : !input.control || input.meta) return
  return commands.get(input.code)
}

function perform(tab, command, emit, take) {
  if (!viewInteractive(tab)) return
  const { contents, window } = tab
  if (['find', 'address', 'pick'].includes(command)) {
    window.webContents.focus()
    emit(tab, { type: 'command', command })
    return
  }
  take(tab)
  if (command === 'back' && contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack()
  if (command === 'forward' && contents.navigationHistory.canGoForward()) contents.navigationHistory.goForward()
  if (command === 'reload') contents.reload()
}

function installPageControls({ tab, Menu, emit, take, platform, inspect }) {
  const { contents } = tab
  const run = command => perform(tab, command, emit, take)
  // Native paste bypasses before-input-event. Gate logs and reads before dispatch, even if the page
  // replaces the field or reloads synchronously. A changed document or lost tab cancels the paste.
  const paste = async (epoch, url) => {
    const samePage = () => viewInteractive(tab) && tab.contents === contents && tab.documentEpoch === epoch && contents.getURL() === url
    if (!samePage()) return
    take(tab)
    await inspect(tab, { input: true })
    if (!samePage()) return
    contents.paste()
    await inspect(tab, { input: true })
  }
  contents.on('before-input-event', (event, input) => {
    const command = pageCommand(input, platform)
    if (!command || !viewVisible(tab)) return
    event.preventDefault()
    if (input.type === 'keyDown' && !input.isAutoRepeat) run(command)
  })
  contents.on('context-menu', (event, params) => {
    if (!Menu || !viewVisible(tab)) return
    event.preventDefault()
    const guarded = action => () => {
      if (viewVisible(tab)) action()
    }
    const epoch = tab.documentEpoch
    const url = contents.getURL()
    const menu = Menu.buildFromTemplate([
      { label: COPY.back, enabled: contents.navigationHistory.canGoBack(), click: () => run('back') },
      { label: COPY.forward, enabled: contents.navigationHistory.canGoForward(), click: () => run('forward') },
      { label: COPY.refresh, click: () => run('reload') },
      { type: 'separator' },
      ...(params.editFlags?.canCopy ? [{ label: COPY.copy, click: guarded(() => contents.copy()) }] : []),
      ...(params.isEditable && params.editFlags?.canPaste
        ? [
            {
              label: COPY.paste,
              click: guarded(() => void paste(epoch, url).catch(() => {})),
            },
          ]
        : []),
      { label: COPY.all, click: guarded(() => contents.selectAll()) },
      { type: 'separator' },
      { label: COPY.find, click: () => run('find') },
      { label: COPY.pick, enabled: !tab.dialog, click: () => run('pick') },
    ])
    menu.popup({ window: tab.window })
  })
  contents.on('found-in-page', (_event, result) => {
    if (!viewVisible(tab) || result.requestId !== tab.findRequest || !result.finalUpdate) return
    emit(tab, { type: 'matches', active: result.activeMatchOrdinal, count: result.matches })
  })
  contents.on('did-navigate', () => {
    tab.findRequest = undefined
  })
}

function findInTab(tab, { text, direction }) {
  if (!text) {
    tab.findRequest = undefined
    tab.contents.stopFindInPage('clearSelection')
    return { ok: true }
  }
  if (!viewVisible(tab)) return { ok: false, error: 'hidden' }
  tab.findRequest = tab.contents.findInPage(text, { forward: direction !== 'previous', findNext: direction === 'start' })
  return { ok: true }
}

module.exports = { findInTab, installPageControls, perform }

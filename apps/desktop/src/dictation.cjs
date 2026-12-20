'use strict'

const { spawn } = require('node:child_process')
const { accessSync, constants } = require('node:fs')

const CHANNELS = Object.freeze({
  available: 'latch:dictation:available',
  start: 'latch:dictation:start',
  stop: 'latch:dictation:stop',
  cancel: 'latch:dictation:cancel',
  event: 'latch:dictation:event',
  settings: 'latch:dictation:open-settings',
})
const ID = /^[A-Za-z0-9_-]{1,80}$/u
const LANGUAGE_TAG = /^[A-Za-z0-9-]{1,80}$/u
const MAX_LINE = 128 * 1024
const ERROR = Object.freeze({ type: 'error', reason: 'failed' })
const FINAL = Object.freeze({ type: 'final', text: '' })
const ERROR_REASONS = new Set(['denied', 'unavailable', 'failed'])
const PERMISSIONS = new Set(['microphone', 'speech'])

function localeOf(value) {
  if (typeof value !== 'string' || !LANGUAGE_TAG.test(value)) return undefined
  try {
    return new Intl.Locale(value).baseName
  } catch {
    return undefined
  }
}

/** A native press for the composer, including the mouse-down that begins a hold. */
function createDictationGesture(now = () => performance.now()) {
  let until = 0
  let mouseDown = false
  let mouseUsed = false
  return {
    /** @param {Electron.MouseInputEvent} input */
    mouse(input) {
      if (input.button !== 'left') return
      if (input.type === 'mouseDown') {
        mouseDown = true
        mouseUsed = false
        until = now() + 1000
      } else if (input.type === 'mouseUp' && mouseDown) {
        mouseDown = false
        if (!mouseUsed) until = now() + 1000
      }
    },
    /** @param {Electron.Input} input */
    key(input) {
      if (input.type === 'keyDown' && !input.isAutoRepeat && ['Enter', ' ', 'Space'].includes(input.key)) until = now() + 1000
    },
    take() {
      const valid = until > now()
      until = 0
      if (valid && mouseDown) mouseUsed = true
      return valid
    },
    clear() {
      until = 0
      mouseDown = false
      mouseUsed = false
    },
  }
}

function executable(path) {
  if (process.platform !== 'darwin') return false
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * @param {{ ipcMain: Pick<Electron.IpcMain, 'handle'>, path: string,
 *   windowFor: (event: Pick<Electron.IpcMainInvokeEvent, 'sender' | 'senderFrame'>) => Electron.BrowserWindow | undefined,
 *   takeGesture: (contents: Electron.WebContents) => boolean, installed?: (path: string) => boolean,
 *   launch?: (path: string, locale: string) => import('node:child_process').ChildProcessByStdio<import('node:stream').Writable, import('node:stream').Readable, null>,
 *   pressed?: (contents: Electron.WebContents) => boolean, openSettings?: (permission: 'microphone' | 'speech') => Promise<boolean>
 * }} options
 */
function handleDictationRequests({
  ipcMain,
  path,
  windowFor,
  takeGesture,
  installed = executable,
  launch = (file, locale) => spawn(file, [locale], { env: {}, stdio: ['pipe', 'pipe', 'ignore'] }),
  pressed,
  openSettings,
}) {
  /** The permission macOS last refused the helper; 「打开系统设置」 opens its pane. The page names none. */
  let refused = /** @type {'microphone' | 'speech'} */ ('microphone')
  /** @type {{ id: string, sender: Electron.WebContents, frame: Electron.WebFrameMain,
   *   stop: () => void, cancel: (notify?: boolean) => void } | undefined} */
  let current

  ipcMain.handle(CHANNELS.available, event => Boolean(windowFor(event) && installed(path)))
  ipcMain.handle(CHANNELS.start, (event, id, language) => {
    const owner = windowFor(event)
    const frame = event.senderFrame
    if (!owner || !frame) return false
    const window = owner
    const sender = event.sender
    const locale = localeOf(language)
    const foreground = () => !window.isDestroyed() && window.isVisible() && window.isFocused() && sender.isFocused()
    if (current || typeof id !== 'string' || !ID.test(id) || !locale || !foreground() || !installed(path) || !takeGesture(sender))
      return false

    let child
    try {
      child = launch(path, locale)
    } catch {
      return false
    }
    let phase = 'authorizing'
    let buffer = ''
    const ownsFrame = () => !sender.isDestroyed() && windowFor({ sender, senderFrame: frame }) === window
    const emit = data => {
      if (ownsFrame()) frame.send(CHANNELS.event, { id, ...data })
    }
    const request = {
      id,
      sender,
      frame,
      stop,
      cancel: (notify = false) => finish(notify ? { type: 'canceled' } : undefined),
    }
    current = request
    let deadline = setTimeout(() => finish(ERROR), 60_000)
    deadline.unref()

    function begin() {
      if (current !== request || phase !== 'authorized') return
      if (!ownsFrame()) return finish()
      if (!foreground()) return
      phase = 'starting'
      child.stdin.write('begin\n')
    }

    function stop() {
      if (current !== request || phase === 'finishing') return
      if (phase === 'authorizing' || phase === 'authorized') return finish(FINAL)
      phase = 'finishing'
      clearTimeout(deadline)
      deadline = setTimeout(() => finish(ERROR), 5000)
      deadline.unref()
      child.stdin.write('stop\n')
    }

    function leave() {
      if (phase === 'starting' || phase === 'recording' || phase === 'finishing') request.cancel(true)
    }
    const hide = () => request.cancel(true)
    const destroy = () => request.cancel()
    const navigate = nav => {
      if (nav.isMainFrame && !nav.isSameDocument) destroy()
    }

    function finish(data) {
      if (current !== request) return
      current = undefined
      clearTimeout(deadline)
      child.stdin.destroy()
      child.kill()
      window.off('focus', begin)
      window.off('hide', hide)
      window.off('minimize', hide)
      window.off('blur', leave)
      window.off('closed', destroy)
      sender.off('focus', begin)
      sender.off('blur', leave)
      sender.off('did-start-navigation', navigate)
      sender.off('render-process-gone', destroy)
      sender.off('destroyed', destroy)
      if (data) emit(data)
    }

    window.on('focus', begin)
    window.on('hide', hide)
    window.on('minimize', hide)
    window.on('blur', leave)
    window.on('closed', destroy)
    sender.on('focus', begin)
    sender.on('blur', leave)
    sender.on('did-start-navigation', navigate)
    sender.on('render-process-gone', destroy)
    sender.on('destroyed', destroy)

    function receive(line) {
      let data
      try {
        data = JSON.parse(line)
      } catch {
        return false
      }
      if (data?.type === 'authorized' && phase === 'authorizing') {
        phase = 'authorized'
        begin()
      } else if (data?.type === 'ready' && (phase === 'starting' || phase === 'finishing')) {
        if (phase === 'starting') {
          phase = 'recording'
          clearTimeout(deadline)
          deadline = setTimeout(stop, 55_000)
          deadline.unref()
          emit({ type: 'ready' })
        }
      } else if (data?.type === 'error' && ERROR_REASONS.has(data.reason)) {
        if (data.reason === 'denied' && PERMISSIONS.has(data.permission)) refused = data.permission
        finish({ type: 'error', reason: data.reason })
      } else if (
        (phase === 'recording' || phase === 'finishing')
        && ['partial', 'final'].includes(data?.type)
        && typeof data.text === 'string'
        && data.text.length <= 16_384
      ) {
        const value = { type: data.type, text: data.text }
        if (data.type === 'final') finish(value)
        else emit(value)
      } else return false
      return true
    }

    child.stdout.setEncoding('utf8').on('data', chunk => {
      buffer += chunk
      let end
      while (current === request && (end = buffer.indexOf('\n')) !== -1) {
        if (end > MAX_LINE || !receive(buffer.slice(0, end))) return finish(ERROR)
        buffer = buffer.slice(end + 1)
      }
      if (buffer.length > MAX_LINE) finish(ERROR)
    })
    child.once('error', () => finish({ type: 'error', reason: 'unavailable' }))
    child.once('close', () => finish(ERROR))
    child.stdin.on('error', () => finish(ERROR))
    child.stdout.on('error', () => finish(ERROR))
    return true
  })

  /** @param {Electron.IpcMainInvokeEvent} event */
  function active(event, id) {
    const request = current
    return request && request.id === id && request.sender === event.sender && request.frame === event.senderFrame && windowFor(event)
      ? request
      : undefined
  }
  ipcMain.handle(CHANNELS.stop, (event, id) => active(event, id)?.stop())
  ipcMain.handle(CHANNELS.cancel, (event, id) => active(event, id)?.cancel())
  // Takes no input: a real press on this Mac's page, then the pane of the permission the helper was refused.
  ipcMain.handle(CHANNELS.settings, async event => {
    if (!openSettings || !pressed || !windowFor(event) || pressed(event.sender) !== true) return false
    return (await openSettings(refused)) === true
  })

  return {
    /** @param {Electron.WebContents} contents */
    cancelFor(contents) {
      if (current?.sender === contents) current.cancel(true)
    },
    close() {
      current?.cancel()
    },
  }
}

module.exports = { CHANNELS, createDictationGesture, handleDictationRequests }

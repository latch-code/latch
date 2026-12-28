'use strict'

const { randomUUID } = require('node:crypto')
const { pageAvailable, panelPresented } = require('./browser-view.cjs')

const kinds = new Set(['alert', 'prompt', 'confirm'])

function dialogInput(value) {
  if (
    !value
    || typeof value !== 'object'
    || Object.keys(value).length !== 4
    || typeof value.tabId !== 'string'
    || !/^brw_[A-Za-z0-9_-]{22}$/.test(value.tabId)
    || typeof value.id !== 'string'
    || !/^[a-f0-9-]{36}$/.test(value.id)
    || typeof value.accept !== 'boolean'
    || (value.text !== null && (typeof value.text !== 'string' || value.text.length > 512 || !value.accept))
  )
    return
  const { tabId, id, accept, text } = value
  return { tabId, id, accept, text }
}

function endDialog(tab) {
  tab.dialog?.reply(null)
}

/** Private to this WebContents. Even a compromised guest cannot pick a tab or choose the displayed origin. */
function watchDialogs(tab, { allowed, clean, changed, mark }) {
  const c = tab.contents
  let next = 0
  c.ipc?.on('latch:guest-dialog', (event, kind, message) => {
    let pending = false
    try {
      const frame = event.senderFrame
      if (
        tab.contents !== c
        || !pageAvailable(tab)
        || event.sender !== c
        || !frame
        || frame !== c.mainFrame
        || !kinds.has(kind)
        || typeof message !== 'string'
        || message.length > 1024
        || tab.dialog
        || tab.handoff
        || Date.now() < next
        || !allowed()
      )
        return
      const origin = new URL(frame.url).origin
      if (!/^https?:\/\//.test(origin) || origin !== frame.origin || origin !== new URL(c.getURL()).origin || origin.length > 512) return
      const id = randomUUID()
      const timer = setTimeout(() => endDialog(tab), 45_000)
      timer.unref?.()
      const reply = value => {
        if (tab.dialog?.info.id !== id) return
        clearTimeout(timer)
        tab.dialog = undefined
        if (typeof value === 'string') mark(tab)
        changed(tab)
        try {
          event.returnValue = value
        } catch {
          /* The frame closed. */
        }
      }
      const current = () => {
        try {
          return tab.contents === c && c.mainFrame === frame && frame.origin === origin && new URL(c.getURL()).origin === origin
        } catch {
          return false
        }
      }
      tab.dialog = { info: { id, kind, origin, message: clean(message, 1024) }, reply, current }
      pending = true
      next = Date.now() + 1000
      changed(tab)
    } catch {
      // Invalid or retired sender: fail closed.
    } finally {
      if (!pending) event.returnValue = false
    }
  })
}

function answerDialog(tab, input) {
  const dialog = tab?.dialog
  if (
    !dialog
    || dialog.info.id !== input.id
    || !panelPresented(tab)
    || tab.occluded
    || (input.accept && (dialog.info.kind === 'prompt') !== (input.text !== null))
  )
    return { ok: false, error: 'unavailable' }
  if (!dialog.current()) {
    dialog.reply(null)
    return { ok: false, error: 'unavailable' }
  }
  dialog.reply(input.accept ? (input.text ?? true) : null)
  return { ok: true }
}

module.exports = { watchDialogs, dialogInput, endDialog, answerDialog }

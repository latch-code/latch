'use strict'

const { randomUUID } = require('node:crypto')

// Only this document can unwrap a value. No input text goes through IPC, an evaluated source string, the
// provider stream, the Host, a draft or a tool result. The guest page itself sees the value as soon as filled.
async function fieldInput(scope, action) {
  const { document, location, Document, HTMLInputElement, Element, EventTarget, crypto } = scope
  const { id } = action
  const prompt = scope.__latchInput
  const getter = (ctor, key) => Object.getOwnPropertyDescriptor(ctor.prototype, key)?.get
  const active = () => getter(Document, 'activeElement')?.call(document)
  const attr = (node, key) => Element.prototype.getAttribute.call(node, key) ?? ''
  function kind(node) {
    if (
      !(node instanceof HTMLInputElement)
      || !node.isConnected
      || node.disabled
      || node.readOnly
      || node.value
      || node.matches(':disabled')
      || node.closest('[inert]')
      || node.getRootNode() !== document
    )
      return
    const rect = node.getBoundingClientRect()
    const style = scope.getComputedStyle(node)
    if (
      rect.width < 10
      || rect.height < 10
      || style.visibility !== 'visible'
      || Number(style.opacity) < 0.2
      || Document.prototype.elementFromPoint.call(document, rect.x + rect.width / 2, rect.y + rect.height / 2) !== node
    )
      return
    const auto = attr(node, 'autocomplete').toLowerCase().split(/\s+/)
    if (node.type === 'password') return 'password'
    if (!['text', 'tel', 'email', 'number'].includes(node.type)) return
    if (auto.includes('one-time-code')) return 'code'
    if (auto.includes('username') || auto.includes('email') || node.type === 'email') return 'username'
    return
  }
  if (action.step === 'cancel') {
    if (prompt?.id === id) delete scope.__latchInput
    return
  }
  if (!scope.isSecureContext || !crypto?.subtle || location.origin !== action.origin) return
  const node = active()
  if (action.step === 'bind') {
    const field = kind(node)
    if (!field) return
    scope.__latchInput = { id, field, ref: new WeakRef(node), href: location.href }
    return { field }
  }
  const ready = () =>
    prompt?.id === id
    && scope.__latchInput === prompt
    && prompt.href === location.href
    && prompt.ref.deref() === node
    && active() === node
    && kind(node) === prompt.field
    && Date.now() < action.expiresAt
  if (!ready()) return
  if (action.step === 'open') {
    const pair = await crypto.subtle.generateKey(
      { name: 'RSA-OAEP', modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
      false,
      ['encrypt', 'decrypt'],
    )
    const publicKey = await crypto.subtle.exportKey('spki', pair.publicKey)
    if (!ready()) return
    prompt.key = pair.privateKey
    return { publicKey: scope.btoa(String.fromCharCode(...new Uint8Array(publicKey))) }
  }
  if (action.step !== 'fill' || !prompt.key) return
  const key = prompt.key
  delete prompt.key
  const label = new TextEncoder().encode(JSON.stringify([id, location.origin, prompt.field]))
  const envelope = Uint8Array.from(scope.atob(action.ciphertext), c => c.charCodeAt(0))
  const clear = new Uint8Array(await crypto.subtle.decrypt({ name: 'RSA-OAEP', label }, key, envelope))
  try {
    if (!ready() || !clear.length || clear.length > 256 || !scope.__latchPrivacy) return
    const value = new TextDecoder('utf-8', { fatal: true }).decode(clear)
    if (/[\u0000\r\n]/u.test(value) || (node.maxLength >= 0 && value.length > node.maxLength)) return
    // Check and write to the same object without yielding. Never send keys to a possibly changed focus.
    delete scope.__latchInput
    scope.__latchAgentSensitive.add(node)
    scope.__latchPrivacy.mark()
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
    if (!set) return
    set.call(node, value)
    EventTarget.prototype.dispatchEvent.call(
      node,
      new scope.InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText' }),
    )
    return { filled: true }
  } finally {
    clear.fill(0)
    envelope.fill(0)
  }
}

const ttl = 90_000
const fields = new Set(['code', 'username', 'password'])

function inputHandoff({ world, execute, exchange, changed, personActed, inspect, canOffer }) {
  function run(tab, handoff, step, data = {}) {
    const { id, origin, expiresAt } = handoff
    const task = JSON.stringify({ id, origin, step, expiresAt, ...data })
    return execute(
      tab.contents.executeJavaScriptInIsolatedWorld(world, [{ code: '(' + fieldInput.toString() + ')(globalThis,' + task + ')' }]),
      step === 'open' ? 8_000 : 2_000,
    )
  }
  function close(tab, status) {
    const handoff = tab.handoff
    if (!handoff) return
    tab.handoff = undefined
    clearTimeout(handoff.timer)
    handoff.controller.abort()
    if (!tab.contents.isDestroyed()) {
      void run(tab, handoff, 'cancel').catch(() => {})
      tab.inputState = status
      changed(tab)
    }
  }
  function valid(tab, handoff) {
    return (
      tab.handoff === handoff
      && Date.now() < handoff.expiresAt
      && !tab.suspended
      && !tab.popup
      && !tab.inspecting
      && !!tab.bounds
      && !tab.mini
      && tab.documentEpoch === handoff.epoch
      && !tab.contents.isDestroyed()
      && !tab.contents.isLoading()
      && tab.contents.getURL() === handoff.url
    )
  }
  async function start(tab, action, challenge) {
    if (action === 'cancel') {
      close(tab)
      tab.inputState = undefined
      changed(tab)
      return { ok: true }
    }
    const fail = { ok: false, error: 'input-unavailable' }
    if (!exchange || !tab.bounds || tab.mini || tab.suspended || tab.popup || tab.inspecting || tab.contents.isLoading()) return fail
    if (action === 'bind') {
      close(tab)
      const url = tab.contents.getURL()
      if (!canOffer(url)) return fail
      const handoff = {
        id: randomUUID(),
        origin: new URL(url).origin,
        url,
        epoch: tab.documentEpoch,
        controller: new AbortController(),
        expiresAt: Date.now() + ttl,
        field: '',
        timer: setTimeout(() => close(tab, 'expired'), ttl),
        open: false,
      }
      tab.handoff = handoff
      tab.inputState = undefined
      personActed(tab, true)
      try {
        await inspect(tab)
        if (!valid(tab, handoff)) return fail
        const result = await run(tab, handoff, 'bind')
        if (!fields.has(result?.field) || !valid(tab, handoff)) return fail
        handoff.field = result.field
        return { ok: true, origin: handoff.origin, field: handoff.field, challenge: handoff.id }
      } catch {
        return fail
      } finally {
        if (tab.handoff === handoff && !handoff.field) close(tab)
      }
    }
    const handoff = tab.handoff
    if (!handoff || challenge !== handoff.id || handoff.open || !handoff.field || !valid(tab, handoff)) return fail
    handoff.open = true
    try {
      const result = await run(tab, handoff, 'open')
      if (!result?.publicKey || !valid(tab, handoff)) throw new Error('changed')
      const { id: handoffId, origin, field, expiresAt } = handoff
      tab.inputState = 'waiting'
      changed(tab)
      const receive = async ciphertext => {
        if (!valid(tab, handoff) || tab.occluded || tab.control !== 'person' || !/^[A-Za-z0-9+/]{512}$/u.test(ciphertext)) return 'stale'
        try {
          await inspect(tab, { mark: true })
          if (!valid(tab, handoff) || tab.occluded) return 'stale'
          const response = await run(tab, handoff, 'fill', { ciphertext })
          return response?.filled ? 'filled' : 'stale'
        } catch {
          return 'unknown'
        }
      }
      void exchange(
        { handoffId, origin, field, expiresAt, publicKey: result.publicKey, tabId: tab.id, sessionId: tab.sessionId },
        receive,
        handoff.controller.signal,
      )
        .catch(() => 'expired')
        .then(status => {
          if (tab.handoff === handoff) close(tab, status)
        })
      return { ok: true }
    } catch {
      if (tab.handoff === handoff) close(tab)
      return fail
    }
  }
  return { start, close }
}

module.exports = { inputHandoff }

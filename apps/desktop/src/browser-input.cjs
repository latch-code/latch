'use strict'

const { randomUUID } = require('node:crypto')
const { panelPresented } = require('./browser-view.cjs')

// This helper is serialized into the isolated world for both privacy checks and input handoff.
// Recognize precise field names when sites omit autocomplete. Generic "code", numeric inputs and
// conflicting hints (e.g. an email field named "otp") are not enough to authorize a handoff.
function loginField(field, scope) {
  const { Element } = scope ?? globalThis
  const attr = key => Element.prototype.getAttribute.call(field, key) ?? ''
  const type = attr('type').toLowerCase() || 'text'
  if (type === 'password') return 'password'
  if (!['text', 'tel', 'email', 'number'].includes(type)) return undefined
  const purpose = attr('autocomplete')
  if (purpose.length > 128) return undefined
  const auto = purpose.toLowerCase().trim().split(/\s+/)
  const code = auto.includes('one-time-code')
  const account = auto.includes('username') || auto.includes('email')
  if (auto.some(token => /^(?:cc-|current-password|new-password)/.test(token))) return undefined
  if (code && (account || type === 'email')) return undefined
  if (!code && !account && auto.some(token => token && token !== 'on' && token !== 'off')) return undefined
  let inferred = code ? 'code' : account || type === 'email' ? 'username' : undefined
  for (const key of ['name', 'id', 'aria-label', 'placeholder']) {
    const raw = attr(key)
    if (!raw || raw.length > 64) continue
    const hint = raw.toLowerCase().replace(/[\s_-]+/g, '')
    const kind = /^(?:otp|totp|otpcode|smscode|verificationcode|onetimecode|onetimepassword|验证码|短信验证码|动态验证码)$/.test(hint)
      ? 'code'
      : /^(?:username|userid|loginid|loginname|account|email|emailaddress|账号|帐号|用户名|登录名|邮箱|电子邮箱)$/.test(hint)
        ? 'username'
        : undefined
    if (!kind) continue
    if (inferred && inferred !== kind) return undefined
    inferred = kind
  }
  return inferred
}

// Only this document can unwrap a value. No input text goes through IPC, an evaluated source string, the
// provider stream, the Host, a draft or a tool result. The guest page itself sees the value as soon as filled.
async function fieldInput(scope, action, classify) {
  const { document, location, Document, HTMLInputElement, EventTarget, crypto } = scope
  const { id } = action
  const prompt = scope.__latchInput
  const getter = (ctor, key) => Object.getOwnPropertyDescriptor(ctor.prototype, key)?.get
  const active = () => getter(Document, 'activeElement')?.call(document)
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
    return classify(node, scope)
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

const OFFER_MS = 90_000
const BIND_TIMEOUT_MS = 5 * 60_000
const fields = new Set(['code', 'username', 'password'])

function inputHandoff({ world, execute, exchange, changed, personActed, inspect, canOffer }) {
  function run(tab, handoff, step, data = {}) {
    const { id, origin, expiresAt } = handoff
    const task = JSON.stringify({ id, origin, step, expiresAt, ...data })
    return execute(
      tab.contents.executeJavaScriptInIsolatedWorld(world, [
        { code: '(' + fieldInput.toString() + ')(globalThis,' + task + ',' + loginField.toString() + ')' },
      ]),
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
  // Binding reserves an empty target while the user reviews the prompt. Only consent starts the offer.
  function arm(tab, handoff, duration) {
    clearTimeout(handoff.timer)
    handoff.expiresAt = Date.now() + duration
    handoff.timer = setTimeout(() => {
      if (tab.handoff === handoff) close(tab, 'expired')
    }, duration)
    handoff.timer.unref?.()
  }
  function available(tab) {
    return panelPresented(tab) && !tab.popup && !tab.dialog && !tab.inspecting && !tab.contents.isLoading()
  }
  function valid(tab, handoff) {
    return (
      tab.handoff === handoff
      && Date.now() < handoff.expiresAt
      && available(tab)
      && tab.documentEpoch === handoff.epoch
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
    if (!exchange || !available(tab)) return fail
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
        field: '',
        open: false,
      }
      tab.handoff = handoff
      arm(tab, handoff, BIND_TIMEOUT_MS)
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
    if (action !== 'open' || !handoff || challenge !== handoff.id || handoff.open || !handoff.field || !valid(tab, handoff)) return fail
    handoff.open = true
    arm(tab, handoff, OFFER_MS)
    try {
      const result = await run(tab, handoff, 'open')
      if (!result?.publicKey || !valid(tab, handoff)) throw new Error('changed')
      const { id: handoffId, origin, field, expiresAt } = handoff
      tab.inputState = 'waiting'
      changed(tab)
      const ready = () => valid(tab, handoff) && !tab.occluded && tab.control === 'person'
      let consumed = false
      const receive = async ciphertext => {
        if (consumed || !ready() || !/^[A-Za-z0-9+/]{512}$/u.test(ciphertext)) return 'stale'
        consumed = true
        try {
          await inspect(tab, { mark: true })
          if (!ready()) return 'stale'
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

module.exports = { inputHandoff, loginField }

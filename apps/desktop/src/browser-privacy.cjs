'use strict'

const { loginField } = require('./browser-input.cjs')

// A single definition runs in all isolated-world entry points, including inspection before dom-ready.
function sensitiveFields(scope, classify = loginField) {
  const auto = /(?:^|\s)(?:current-password|new-password|one-time-code|cc-[a-z-]+)(?:\s|$)/i
  const customCue = /(?:^|[-_\s])(?:pass(?:word|code|phrase)?|pwd|pin|otp|totp|cvv|cvc|secret|token)(?:$|[-_\s])/i
  const seen = (scope.__latchAgentSensitive ??= new WeakSet())
  const attr = (field, key) => scope.Element.prototype.getAttribute.call(field, key) ?? ''
  const local = Object.getOwnPropertyDescriptor(scope.Element.prototype, 'localName')?.get
  const sensitive = field => {
    if (!field || field.nodeType !== 1) return false
    if (seen.has(field)) return true
    const name = local?.call(field) ?? field.localName
    if (
      name.includes('-')
      && !field.shadowRoot
      && (['password', 'hidden'].includes(attr(field, 'type').toLowerCase())
        || auto.test(attr(field, 'autocomplete'))
        || classify(field, scope) === 'code'
        || customCue.test([name, attr(field, 'name'), attr(field, 'id'), attr(field, 'aria-label'), attr(field, 'placeholder')].join(' ')))
    ) {
      seen.add(field)
      return true
    }
    if (name !== 'input' && name !== 'textarea' && name !== 'select' && !field.isContentEditable) return false
    const security = scope.getComputedStyle(field).getPropertyValue('-webkit-text-security')
    if (
      !['password', 'hidden'].includes(attr(field, 'type').toLowerCase())
      && !auto.test(attr(field, 'autocomplete'))
      && (!security || security === 'none')
      && !(name === 'input' && classify(field, scope) === 'code')
    )
      return false
    seen.add(field)
    return true
  }
  return { sensitive, seen, auto }
}

const policy = '(scope => (' + sensitiveFields.toString() + ')(scope, ' + loginField.toString() + '))'
function fieldPolicyScript() {
  return policy
}

// Runs only inside the guest's isolated world. Field values never cross to main, even to prepare a redaction.
// A cross-origin frame is treated as opaque, including its entire screenshot rectangle.
function inspectPrivacy(scope, task) {
  const { document, Element, Document, HTMLInputElement, HTMLTextAreaElement, EventTarget, MutationObserver, location } = scope
  const getter = (type, name) => {
    for (let proto = type.prototype; proto; proto = Object.getPrototypeOf(proto)) {
      const prop = Object.getOwnPropertyDescriptor(proto, name)
      if (prop) return prop.get
    }
    return undefined
  }
  const local = getter(Element, 'localName')
  const nameOf = node => local?.call(node) ?? node.localName
  const attr = (node, key) => Element.prototype.getAttribute.call(node, key) ?? ''
  // A same-origin iframe has its own realm, so its Document and ShadowRoot fail instanceof checks here.
  const nodeType = getter(scope.Node, 'nodeType')
  if (!nodeType) throw new Error('privacy-unavailable')
  const isDocument = root => nodeType.call(root) === 9
  const children = root => (isDocument(root) ? Document.prototype.querySelectorAll.call(root, '*') : root.querySelectorAll('*'))
  const { sensitive, seen, auto } = scope.__latchPrivacy ?? sensitiveFields(scope)
  const path = () => location.origin + location.pathname
  if (task.capture && scope.__latchPointer) {
    const cursor = scope.__latchPointer
    clearTimeout(cursor.timer)
    delete scope.__latchPointer
    cursor.host.remove()
  }
  if (!scope.__latchPrivacy) {
    const watched = new WeakSet()
    const state = { until: 0, path: '', dirty: false, sensitive, seen, auto, watch, mark }
    scope.__latchPrivacy = state
    function mark() {
      state.until = Date.now() + 15 * 60_000
      state.path = path()
    }
    function watch(root) {
      if (watched.has(root)) return
      watched.add(root)
      EventTarget.prototype.addEventListener.call(
        root,
        'input',
        event => {
          state.dirty = true
          if (sensitive(event.composedPath()[0])) mark()
        },
        true,
      )
      EventTarget.prototype.addEventListener.call(root, 'focusin', event => sensitive(event.composedPath()[0]), true)
      const observer = new MutationObserver(records => {
        for (const record of records) {
          if (
            (record.attributeName === 'type' && /^(?:password|hidden)$/i.test(record.oldValue ?? ''))
            || (record.attributeName === 'autocomplete' && auto.test(record.oldValue ?? ''))
          )
            seen.add(record.target)
          else sensitive(record.target)
        }
      })
      observer.observe(root, { subtree: true, attributes: true, attributeOldValue: true, attributeFilter: ['type', 'autocomplete'] })
    }
    watch(document)
  }
  const state = scope.__latchPrivacy
  if (state.path !== path()) state.until = 0
  if (task.mark) state.mark()
  const activeOf = root => getter(isDocument(root) ? Document : scope.ShadowRoot, 'activeElement')?.call(root)
  const frameChild = frame => getter(scope.HTMLIFrameElement, 'contentDocument')?.call(frame)
  // A keystroke or paste only needs the focus chain. Avoid enumerating the entire DOM and collecting values
  // on every keypress. Observe newly focused same-origin frames and treat opaque or too-deep frames as sensitive.
  if (task.input) {
    let root = document
    let focused = false
    for (let depth = 0; root; depth++) {
      if (depth > 20) {
        focused = true
        break
      }
      state.watch(root)
      const active = activeOf(root)
      if (!active) break
      if (sensitive(active)) {
        focused = true
        break
      }
      const name = nameOf(active)
      if (name === 'iframe') {
        root = frameChild(active)
        if (!root) focused = true
      } else {
        focused = ['frame', 'object', 'embed'].includes(name)
        root = active.shadowRoot
      }
    }
    if (focused) state.mark()
    return { unsafe: false, focused, tainted: state.until > Date.now(), until: state.until, dirty: state.dirty, boxes: [], text: '' }
  }
  const values = new Set()
  const frameBodies = []
  const boxes = []
  let unsafe = false
  let opaque = false
  let login = false
  let focused = false
  let count = 0
  function box(node, x, y) {
    const r = Element.prototype.getBoundingClientRect.call(node)
    if (!(r.width > 0 && r.height > 0)) return
    if (boxes.length >= 256) {
      unsafe = true
      return
    }
    boxes.push({ x: x + r.x, y: y + r.y, width: r.width, height: r.height })
  }
  // Offset addition works only if the iframe's axes coincide with the containing document's axes. A mirror
  // or 180-degree rotation can preserve both dimensions. Check composed ancestors too, including shadow hosts.
  function translatedFrame(frame, rect) {
    if (Math.abs(frame.offsetWidth - rect.width) > 1 || Math.abs(frame.offsetHeight - rect.height) > 1) return false
    const parentElement = getter(scope.Node, 'parentElement')
    const assignedSlot = getter(Element, 'assignedSlot')
    const host = getter(scope.ShadowRoot, 'host')
    if (!parentElement || !host) return false
    let item = frame
    for (let depth = 0; item; depth++) {
      if (depth > 128) return false
      const css = scope.getComputedStyle(item)
      if (item === frame && (parseFloat(css.paddingLeft) || parseFloat(css.paddingTop))) return false
      if ([css.rotate, css.scale, css.perspective, css.offsetPath].some(value => value && value !== 'none')) return false
      if (css.transform && css.transform !== 'none') {
        if (!scope.DOMMatrixReadOnly) return false
        const m = new scope.DOMMatrixReadOnly(css.transform)
        if (!m.is2D || m.a !== 1 || m.b !== 0 || m.c !== 0 || m.d !== 1) return false
      }
      const parent = assignedSlot?.call(item) ?? parentElement.call(item)
      const owner = parent ? undefined : scope.Node.prototype.getRootNode.call(item)
      item = parent ?? (owner && !isDocument(owner) ? host.call(owner) : null)
    }
    return true
  }
  function walk(root, x, y, depth) {
    if (depth > 20) {
      unsafe = true
      return
    }
    state.watch(root)
    const active = activeOf(root)
    for (const node of children(root)) {
      if (++count > 50_000) {
        unsafe = true
        return
      }
      const name = nameOf(node)
      if (name === 'iframe' || name === 'frame' || name === 'object' || name === 'embed') {
        const inner = name === 'iframe' ? frameChild(node) : null
        if (!inner) {
          opaque = true
          box(node, x, y)
          if (node === active) {
            focused = true
          }
        } else {
          const rect = Element.prototype.getBoundingClientRect.call(node)
          const oldCount = boxes.length
          walk(inner, x + rect.x + node.clientLeft, y + rect.y + node.clientTop, depth + 1)
          frameBodies.push(inner)
          if (boxes.length > oldCount && !translatedFrame(node, rect)) {
            // Child offsets cannot be trusted here. Replace them with the whole outer rectangle.
            boxes.length = oldCount
            box(node, x, y)
          }
        }
      }
      if (task.idle && !state.dirty) {
        if ((name === 'input' || name === 'textarea') && attr(node, 'type').toLowerCase() !== 'hidden') {
          const type = name === 'input' ? HTMLInputElement : HTMLTextAreaElement
          // An unchecked checkbox's implicit value "on" is independent of its checked state.
          const checkable = name === 'input' && ['checkbox', 'radio'].includes(attr(node, 'type').toLowerCase())
          const current = getter(type, checkable ? 'checked' : 'value')?.call(node)
          const initial = getter(type, checkable ? 'defaultChecked' : 'defaultValue')?.call(node)
          if (current !== initial) state.dirty = true
        } else if (name === 'option' && node.selected !== node.defaultSelected && (node.defaultSelected || node.index > 0))
          state.dirty = true
      }
      if (sensitive(node)) {
        box(node, x, y)
        if (attr(node, 'type').toLowerCase() !== 'hidden') login = true
        if (node === active) {
          focused = true
        }
        const ctor =
          name === 'input'
            ? HTMLInputElement
            : name === 'textarea'
              ? HTMLTextAreaElement
              : name === 'select'
                ? scope.HTMLSelectElement
                : undefined
        const value = ctor ? getter(ctor, 'value')?.call(node) : node.textContent
        if (value) {
          if (values.size >= 256 || value.length > 8192) {
            unsafe = true
            return
          }
          values.add(value)
        }
      }
      if (node.shadowRoot) walk(node.shadowRoot, x, y, depth + 1)
    }
  }
  walk(document, 0, 0, 0)
  const tainted = state.until > Date.now()
  const redact = text => {
    if (unsafe) return ''
    for (const value of [...values].toSorted((a, b) => b.length - a.length)) {
      if (!value) continue
      for (const match of new Set([value, JSON.stringify(value).slice(1, -1)])) {
        if (!text.includes(match)) continue
        if (match.includes('•')) return ''
        text = text.split(match).join('••••••••')
        if (text.length > 512 * 1024) return ''
      }
    }
    return text
  }
  const text = typeof task.text === 'string' ? redact(task.text) : ''
  // Retain no plaintext between reads. A value reflected into ordinary page text makes a screenshot unsafe as well.
  const title = redact((getter(Document, 'title')?.call(document) ?? '').slice(0, 512))
  const echo =
    values.size > 0
    && [document, ...frameBodies].some(doc => {
      const body = getter(Document, 'body')?.call(doc)
      if (!body) return false
      const words = getter(scope.HTMLElement, 'innerText')?.call(body) ?? ''
      if (words.length > 250_000) return true
      return [...values].some(value => (value.length >= 4 || tainted) && words.includes(value))
    })
  let authRequired = false
  if (task.observeAuth && !login && !tainted) {
    const body = getter(Document, 'body')?.call(document)
    const words = body && getter(scope.HTMLElement, 'innerText')?.call(body)?.slice(0, 5000)
    authRequired =
      !!words
      && /(?:请先登录|登录后(?:才能|方可|可见|查看|继续)|需要登录|(?:sign|log) in (?:to (?:continue|view|access)|required)|authentication required|access denied)/i.test(
        words,
      )
  }
  const visual = scope.visualViewport
  const designed = task.idle && !!scope.__latchDesign && [...scope.__latchDesign.values()].some(entry => entry.saved?.size)
  return {
    unsafe,
    visual: visual && { scale: visual.scale, left: visual.offsetLeft, top: visual.offsetTop },
    title,
    tainted,
    until: state.until,
    focused,
    dirty: state.dirty,
    boxes,
    login,
    authRequired,
    text,
    echo,
    opaque,
    designed,
  }
}

const inspectSource = '((sensitiveFields) => (' + inspectPrivacy.toString() + '))(' + policy + ')'
function privacyScript(task = {}) {
  return inspectSource + '(globalThis,' + JSON.stringify(task) + ')'
}

module.exports = { inspectPrivacy, privacyScript, sensitiveFields, fieldPolicyScript }

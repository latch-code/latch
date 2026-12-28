'use strict'

const { cursorScript } = require('./browser-cursor.cjs')
const { sensitiveFields, fieldPolicyScript } = require('./browser-privacy.cjs')
const { defineCopy } = require('./locale.cjs')

const ACTIVITY_COPY = defineCopy(
  {
    opening: '正在打开页面',
    waiting: '正在等待页面',
    reading: '正在读取页面',
    finding: '正在查找元素',
    screenshot: '正在截取页面',
    console: '正在查看控制台',
    network: '正在查看网络请求',
    viewport: '正在调整视口',
    protected: '输入受保护，等待用户操作',
    login: '页面包含登录或验证字段，请由用户填写',
    gated: '页面提示需要登录或没有访问权限，请由用户核对账号权限。',
    scrolling: '正在滚动页面',
    clicking: (target = '') => `正在点击${target}`,
    doubleClicking: (target = '') => `正在双击${target}`,
    hovering: (target = '') => `正在悬停${target}`,
    key: '正在按键',
    select: '正在选择',
    typing: (target = '') => `正在输入${target}`,
  },
  {
    opening: 'Opening page',
    waiting: 'Waiting for page',
    reading: 'Reading page',
    finding: 'Finding elements',
    screenshot: 'Capturing page',
    console: 'Checking console',
    network: 'Checking network requests',
    viewport: 'Adjusting viewport',
    protected: 'Protected input. Wait for the user.',
    login: 'The page has sign-in or verification fields. Ask the user to fill them.',
    gated: 'This page may require sign-in or additional access. Ask the user to check their account.',
    scrolling: 'Scrolling page',
    clicking: (target = '') => (target ? `Clicking ${target}` : 'Clicking'),
    doubleClicking: (target = '') => (target ? `Double-clicking ${target}` : 'Double-clicking'),
    hovering: (target = '') => (target ? `Hovering over ${target}` : 'Hovering'),
    key: 'Pressing a key',
    select: 'Selecting',
    typing: (target = '') => (target ? `Typing in ${target}` : 'Typing'),
  },
)
// The Agent's side of the preview browser: main registers with its own Host as the browser provider and carries out the
// built-in harness's browser calls on the tabs of the calling session. The actions are a fixed list, apart from the
// page's `latchShell.browser`: no developer tools, no clearing data, no focus, no overlay, no script of the Agent's own.
// Reads run fixed scripts in the isolated world 标注 uses, through that world's prototypes; clicks and keys go in with
// `sendInputEvent` and text with `insertText`. Only tabs on this Mac's own addresses (or blank) are acted on, a call
// whose tab went elsewhere since the Host classified it is refused, and the values of password, one-time-code, card and
// hidden fields are never read.
const { ANNOTATION_WORLD, CAPTURE_LIMITS, TAB_LIMIT, addressUrl, agentLocalHost, cleanText, lastOf } = require('./browser.cjs')

/** The calls main carries out, and nothing else. */
const AGENT_TOOLS = Object.freeze([
  'browser_tabs',
  'browser_open',
  'browser_navigate',
  'browser_read',
  'browser_find',
  'browser_screenshot',
  'browser_scroll',
  'browser_viewport',
  'browser_console',
  'browser_network',
  'browser_wait',
  'browser_click',
  'browser_key',
  'browser_select',
  'browser_type',
  'browser_close',
])
/** Calls that act on the page rather than look at it. */
const ACTIONS = new Set([
  'browser_open',
  'browser_navigate',
  'browser_click',
  'browser_key',
  'browser_select',
  'browser_type',
  'browser_scroll',
])
/** Page operations can run in a hidden tab, never across a switch to another computer. */
const PAGE_TOOLS = new Set([
  'browser_open',
  'browser_navigate',
  'browser_read',
  'browser_find',
  'browser_screenshot',
  'browser_scroll',
  'browser_wait',
  'browser_click',
  'browser_key',
  'browser_select',
  'browser_type',
])
/** Calls that may name a tab anywhere: every other call needs it on this Mac. */
const OBSERVED = new Set(['browser_click', 'browser_navigate', 'browser_type', 'browser_select'])
const ANYWHERE = new Set(['browser_tabs', 'browser_close'])
const TAB_ID = /^brw_[A-Za-z0-9_-]{22}$/
const REF = /^e[0-9]{1,6}$/
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/
const PROJECT_ID = /^[A-Za-z0-9_-]{1,64}$/
const CALL_ID = /^[0-9a-f-]{36}$/
/** Keys `browser_key` presses, as Electron names them. */
const NAMED_KEYS = Object.freeze({
  Enter: 'Enter',
  Tab: 'Tab',
  Escape: 'Escape',
  Backspace: 'Backspace',
  Delete: 'Delete',
  Space: 'Space',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
})
const READ_CHARS = 12_000
const FIND_LIMIT = 20
const LIST_LIMIT = 100
const VALUE_LIMIT = 200
const NAME_LIMIT = 100
const WAIT_STEP_MS = 40
const QUIET_MS = 500
const RESULT_TEXT_LIMIT = 256 * 1024

const isPlainObject = value =>
  value !== null && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value))
const str = (value, max) => typeof value === 'string' && value.length <= max
const opt = (value, check) => value === undefined || check(value)
const bool = value => typeof value === 'boolean'
const int = (min, max) => value => Number.isInteger(value) && value >= min && value <= max
const oneOf = list => value => list.includes(value)

/** Exactly these keys at most, each of its shape. */
function shaped(args, spec) {
  if (!isPlainObject(args)) return false
  for (const key of Object.keys(args)) if (!Object.hasOwn(spec, key)) return false
  return Object.entries(spec).every(([key, check]) => check(args[key]))
}
const tab = value => typeof value === 'string' && TAB_ID.test(value)
const ref = value => typeof value === 'string' && REF.test(value)
const required = check => value => value !== undefined && check(value)
const optional = check => value => opt(value, check)

/** Each call's arguments, checked again here whatever the Host sent: exactly its keys, of its shapes. */
const AGENT_INPUTS = Object.freeze({
  browser_tabs: args => shaped(args, {}),
  browser_open: args => shaped(args, { url: optional(value => str(value, 2048)) }),
  browser_navigate: args =>
    shaped(args, {
      tabId: required(tab),
      url: optional(value => str(value, 2048)),
      action: optional(oneOf(['back', 'forward', 'reload'])),
    }) && (args.url === undefined) !== (args.action === undefined),
  browser_read: args => shaped(args, { tabId: required(tab), interactive: optional(bool), maxChars: optional(int(1000, 40_000)) }),
  browser_find: args =>
    shaped(args, {
      tabId: required(tab),
      text: optional(value => str(value, 200)),
      selector: optional(simpleSelector),
      role: optional(value => typeof value === 'string' && /^[a-z]{1,32}$/u.test(value)),
      name: optional(value => str(value, 200)),
    })
    && [args.text, args.selector, args.role].filter(value => value !== undefined).length === 1
    && (args.name === undefined || args.role !== undefined),
  browser_screenshot: args =>
    shaped(args, { tabId: required(tab), ref: optional(ref), annotate: optional(bool), confirmSensitive: optional(bool) }),
  browser_scroll: args =>
    shaped(args, {
      tabId: required(tab),
      ref: optional(ref),
      direction: optional(oneOf(['up', 'down', 'left', 'right'])),
      amount: optional(int(1, 10_000)),
    })
    && (args.ref !== undefined || args.direction !== undefined),
  browser_viewport: args =>
    shaped(args, {
      tabId: required(tab),
      preset: optional(oneOf(['fit', 'phone-small', 'phone', 'phone-large', 'android', 'tablet', 'desktop'])),
      rotated: optional(bool),
      colorScheme: optional(oneOf(['system', 'light', 'dark'])),
    }),
  browser_console: args =>
    shaped(args, {
      tabId: required(tab),
      errorsOnly: optional(bool),
      filter: optional(value => str(value, 200)),
      limit: optional(int(1, LIST_LIMIT)),
    }),
  browser_network: args =>
    shaped(args, {
      tabId: required(tab),
      failedOnly: optional(bool),
      filter: optional(value => str(value, 200)),
      limit: optional(int(1, LIST_LIMIT)),
    }),
  browser_wait: args =>
    shaped(args, {
      tabId: required(tab),
      text: optional(value => str(value, 200)),
      urlIncludes: optional(value => str(value, 512)),
      networkIdle: optional(bool),
      timeoutMs: optional(int(100, 30_000)),
    }) && [args.text, args.urlIncludes, args.networkIdle].some(value => value !== undefined),
  browser_click: args => shaped(args, { tabId: required(tab), ref: required(ref), double: optional(bool), hover: optional(bool) }),
  browser_key: args =>
    shaped(args, { tabId: required(tab), key: required(value => str(value, 16)) })
    && (Object.hasOwn(NAMED_KEYS, args.key) || [...args.key].length === 1),
  browser_select: args => shaped(args, { tabId: required(tab), ref: required(ref), value: required(value => str(value, 500)) }),
  browser_type: args =>
    shaped(args, {
      tabId: required(tab),
      ref: required(ref),
      text: required(value => str(value, 10_000)),
      clear: optional(bool),
      submit: optional(bool),
    }),
  browser_close: args => shaped(args, { tabId: required(tab) }),
})

/** A call as the Host's stream sends it, checked; anything else is undefined. */
function callInput(raw) {
  if (!isPlainObject(raw)) return undefined
  const { callId, sessionId, projectId, tool, args, origin, risk, deadline } = raw
  if (typeof callId !== 'string' || !CALL_ID.test(callId)) return undefined
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return undefined
  if (typeof projectId !== 'string' || !PROJECT_ID.test(projectId)) return undefined
  if (!AGENT_TOOLS.includes(tool) || !AGENT_INPUTS[tool](args)) return { callId, invalid: true }
  if (origin !== null && !str(origin, 2048)) return { callId, invalid: true }
  if (!['R0', 'R1', 'R2'].includes(risk)) return { callId, invalid: true }
  const ms = Number.isInteger(deadline) && deadline > 0 && deadline <= 60_000 ? deadline : 15_000
  return {
    invalid: /** @type {const} */ (false),
    callId,
    sessionId,
    projectId,
    tool,
    args,
    origin,
    risk,
    deadline: ms,
    readsInternet: raw.readsInternet === true,
  }
}

/** An address's origin, when it is http(s). */
function originOf(raw) {
  try {
    const url = new URL(raw)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null
  } catch {
    return null
  }
}

/** Whether a tab may be acted on: on this Mac (`agentLocalHost`, as the Host's broker says), or blank. */
function localOrBlank(raw) {
  try {
    const url = new URL(raw)
    if (url.protocol === 'about:') return url.href === 'about:blank'
    return (url.protocol === 'http:' || url.protocol === 'https:') && agentLocalHost(url.hostname)
  } catch {
    return raw === ''
  }
}

/** Origin and path, never the query: what the Host's table and the Agent's list say of where a tab is. */
function shortUrl(raw) {
  try {
    const url = new URL(raw)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return url.protocol === 'about:' ? 'about:blank' : ''
    return `${url.origin}${url.pathname}`.slice(0, 2048)
  } catch {
    return ''
  }
}

/**
 * The Agent's side of a tab's isolated world, the one 标注 uses: main sends its source (`agentWorld.toString()`) with a
 * task and the shared field policy. No page-world functions are invoked. DOM members are called through this world's prototypes: a named
 * form control can shadow a member of its form, and of `document`, in this world too. The reference table and the set
 * of fields seen as sensitive live in this world alone, which the page's scripts never see.
 *
 * Fields whose value is never read: password and hidden inputs, and fields whose `autocomplete` names a password, a
 * one-time code or a card. Once seen as one, an element stays one (a 「显示密码」 toggle that makes it `type=text` does
 * not expose it).
 * @param {any} scope  the world's global object
 * @param {number} epoch  bumped when the person hands a tab back: references handed out before it are void
 * @param {{ name: number, value: number, find: number }} limits
 * @param {any} task
 */
function agentWorld(scope, epoch, limits, task) {
  const {
    Element,
    Node,
    Document,
    HTMLElement,
    HTMLInputElement,
    HTMLTextAreaElement,
    HTMLSelectElement,
    HTMLOptionElement,
    HTMLIFrameElement,
    CharacterData,
    EventTarget,
    Event,
    document,
    location,
  } = scope
  const method = (type, name) => {
    const run = type.prototype[name]
    return (target, ...args) => run.apply(target, args)
  }
  /** The accessor `name` of an interface, found on its prototype chain (a member an engine lacks reads as nothing). */
  const accessor = (type, name) => {
    for (let proto = type.prototype; proto; proto = Object.getPrototypeOf(proto)) {
      const found = Object.getOwnPropertyDescriptor(proto, name)
      if (found) return found
    }
    return {}
  }
  /** @type {(type: any, name: string) => (target: any) => any} */
  const getter = (type, name) => {
    const read = accessor(type, name).get
    return target => (read ? read.call(target) : undefined)
  }
  /** @type {(type: any, name: string) => (target: any, value: any) => void} */
  const setter = (type, name) => {
    const write = accessor(type, name).set
    return (target, value) => write?.call(target, value)
  }
  const localName = getter(Element, 'localName')
  const getAttribute = method(Element, 'getAttribute')
  const hasAttribute = method(Element, 'hasAttribute')
  const getBox = method(Element, 'getBoundingClientRect')
  const childrenOf = getter(Element, 'children')
  const shadowOf = getter(Element, 'shadowRoot')
  const childNodes = getter(Node, 'childNodes')
  const nodeType = getter(Node, 'nodeType')
  const isConnected = getter(Node, 'isConnected')
  const ownerOf = getter(Node, 'ownerDocument')
  const contains = method(Node, 'contains')
  const parentOf = getter(Node, 'parentElement')
  const textData = getter(CharacterData, 'data')
  const querySelectorAll = method(Document, 'querySelectorAll')
  const getElementById = method(Document, 'getElementById')
  const elementFromPoint = method(Document, 'elementFromPoint')
  const activeOf = getter(Document, 'activeElement')
  const bodyOf = getter(Document, 'body')
  const titleOf = getter(Document, 'title')
  const viewOf = getter(Document, 'defaultView')
  const inputType = getter(HTMLInputElement, 'type')
  const inputValue = getter(HTMLInputElement, 'value')
  const inputChecked = getter(HTMLInputElement, 'checked')
  const areaValue = getter(HTMLTextAreaElement, 'value')
  const selectOptions = getter(HTMLSelectElement, 'options')
  const selectedIndex = getter(HTMLSelectElement, 'selectedIndex')
  const optionLabel = getter(HTMLOptionElement, 'label')
  const optionValue = getter(HTMLOptionElement, 'value')
  const frameDocument = getter(HTMLIFrameElement, 'contentDocument')
  const frameSource = getter(HTMLIFrameElement, 'src')
  const clientLeft = getter(Element, 'clientLeft')
  const clientTop = getter(Element, 'clientTop')
  const clean = (text, limit) =>
    String(text ?? '')
      .replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁠-⁩﻿]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, limit)
  const own = scope
  const state =
    own.__latchAgentRefs && own.__latchAgentRefs.epoch === epoch
      ? own.__latchAgentRefs
      : (own.__latchAgentRefs = { epoch, next: 1, refs: new Map(), ids: new WeakMap() })
  // Carry the monotonically increasing counter across document changes and human hand-backs.
  // The weak maps are local to one generation, so a new read must never reassign the old numbers.
  state.next = Math.max(state.next, task.startRef ?? 1)
  const sensitive = own.__latchPrivacy?.sensitive ?? sensitiveFields(scope).sensitive
  const refOf = element => {
    let id = state.ids.get(element)
    if (!id) {
      if (state.next > 999999) throw new Error('ref-limit')
      id = 'e' + state.next++
      state.ids.set(element, id)
      state.refs.set(id, new WeakRef(element))
    }
    return id
  }
  const byRef = id => {
    const element = state.refs.get(id)?.deref()
    return element && isConnected(element) ? element : null
  }
  const FRAMES = new Set(['iframe', 'frame', 'embed', 'object'])
  const SKIPPED = new Set(['script', 'style', 'noscript', 'template'])
  const hidden = element => {
    if (hasAttribute(element, 'hidden') || getAttribute(element, 'aria-hidden') === 'true') return true
    if (localName(element) === 'input' && inputType(element) === 'hidden') return true
    const view = viewOf(ownerOf(element))
    const computed = view ? view.getComputedStyle(element) : null
    return !!computed && (computed.display === 'none' || computed.visibility === 'hidden')
  }
  // A field's own text (a textarea's default value) is never read as words either.
  const ownText = (element, limit) => {
    let text = ''
    const walk = node => {
      if (text.length > limit * 2) return
      for (const child of childNodes(node)) {
        const type = nodeType(child)
        if (type === 3) text += ' ' + textData(child)
        else if (type === 1 && !SKIPPED.has(localName(child)) && localName(child) !== 'textarea' && !hidden(child)) walk(child)
      }
    }
    if (localName(element) !== 'textarea') walk(element)
    return clean(text, limit)
  }
  // A read or find can name many controls. Index `for` once per document in this observation and keep its order.
  const labelsByDocument = new Map()
  const explicitLabels = (doc, id) => {
    // `target` names a single element and can stop at the first usable label.
    if (task.kind === 'target') return querySelectorAll(doc, 'label')
    let labels = labelsByDocument.get(doc)
    if (!labels) {
      labels = new Map()
      for (const label of querySelectorAll(doc, 'label')) {
        const target = getAttribute(label, 'for')
        if (!target) continue
        const group = labels.get(target)
        if (group) group.push(label)
        else labels.set(target, [label])
      }
      labelsByDocument.set(doc, labels)
    }
    return labels.get(id) ?? []
  }
  const labelOf = element => {
    const doc = ownerOf(element)
    const aria = getAttribute(element, 'aria-label')
    if (aria && aria.trim()) return clean(aria, limits.name)
    const by = getAttribute(element, 'aria-labelledby')
    if (by) {
      const text = by
        .split(/\s+/)
        .map(id => {
          const found = getElementById(doc, id)
          return found ? ownText(found, limits.name) : ''
        })
        .join(' ')
      if (text.trim()) return clean(text, limits.name)
    }
    const id = getAttribute(element, 'id')
    if (id) {
      for (const label of explicitLabels(doc, id))
        if (getAttribute(label, 'for') === id) {
          const text = ownText(label, limits.name)
          if (text) return text
        }
    }
    for (let node = parentOf(element); node; node = parentOf(node))
      if (localName(node) === 'label') {
        const text = ownText(node, limits.name)
        if (text) return text
        break
      }
    for (const name of ['alt', 'title', 'placeholder']) {
      const value = getAttribute(element, name)
      if (value && value.trim()) return clean(value, limits.name)
    }
    return ''
  }
  const INPUT_ROLES = {
    checkbox: 'checkbox',
    radio: 'radio',
    button: 'button',
    submit: 'button',
    reset: 'button',
    image: 'button',
    range: 'slider',
    search: 'searchbox',
    file: 'button',
    number: 'spinbutton',
  }
  const roleOf = element => {
    const explicit = getAttribute(element, 'role')
    if (explicit) return clean(explicit.split(/\s+/)[0], 32)
    const name = localName(element)
    if (name === 'a') return hasAttribute(element, 'href') ? 'link' : ''
    if (name === 'button' || name === 'summary') return 'button'
    if (name === 'input') return INPUT_ROLES[inputType(element)] || 'textbox'
    if (name === 'textarea') return 'textbox'
    if (name === 'select') return 'combobox'
    if (/^h[1-6]$/.test(name)) return 'heading'
    if (name === 'img') return 'img'
    if (name === 'ul' || name === 'ol') return 'list'
    if (name === 'li') return 'listitem'
    if (name === 'nav') return 'navigation'
    if (name === 'main') return 'main'
    if (name === 'form') return 'form'
    if (name === 'table') return 'table'
    if (name === 'dialog') return 'dialog'
    if (FRAMES.has(name)) return 'iframe'
    if (getAttribute(element, 'contenteditable') === 'true' || getAttribute(element, 'contenteditable') === '') return 'textbox'
    return ''
  }
  const INTERACTIVE = new Set([
    'link',
    'button',
    'textbox',
    'searchbox',
    'checkbox',
    'radio',
    'combobox',
    'slider',
    'spinbutton',
    'switch',
    'tab',
    'menuitem',
    'option',
    'listbox',
  ])
  const interactive = (element, role) =>
    INTERACTIVE.has(role) || (getAttribute(element, 'tabindex') !== null && Number(getAttribute(element, 'tabindex')) >= 0)
  const kindOf = element => {
    if (localName(element) === 'input' && inputType(element) === 'hidden') return '隐藏字段'
    const auto = getAttribute(element, 'autocomplete') || ''
    if (/one-time-code/i.test(auto)) return '验证码'
    if (/cc-/i.test(auto)) return '卡号等支付信息'
    return '密码框'
  }
  const valueOf = element => {
    if (sensitive(element)) return null
    const name = localName(element)
    if (name === 'input') {
      const type = inputType(element)
      if (type === 'checkbox' || type === 'radio' || type === 'file') return null
      return clean(inputValue(element), limits.value)
    }
    if (name === 'textarea') return clean(areaValue(element), limits.value)
    if (name === 'select') {
      const option = selectOptions(element)[selectedIndex(element)]
      return option ? clean(optionLabel(option), limits.value) : ''
    }
    return null
  }
  const describe = (element, role) => {
    const name = localName(element)
    let label = labelOf(element)
    if (!label && ['link', 'button', 'heading', 'listitem', 'option', 'tab', 'menuitem'].includes(role))
      label = ownText(element, limits.name)
    let line = role + (label ? ' ' + JSON.stringify(label) : '')
    if (role === 'heading') {
      const level = /^h([1-6])$/.exec(name)
      if (level) line += ' level=' + level[1]
    }
    if (sensitive(element)) line += ' （' + kindOf(element) + '，值不读取）'
    else {
      const value = valueOf(element)
      if (value) line += ' value=' + JSON.stringify(value)
    }
    if (name === 'input' && ['checkbox', 'radio'].includes(inputType(element))) line += inputChecked(element) ? ' checked' : ' unchecked'
    if (hasAttribute(element, 'disabled') || getAttribute(element, 'aria-disabled') === 'true') line += ' disabled'
    const expanded = getAttribute(element, 'aria-expanded')
    if (expanded) line += expanded === 'true' ? ' expanded' : ' collapsed'
    if (getAttribute(element, 'aria-selected') === 'true') line += ' selected'
    if (hasAttribute(element, 'required')) line += ' required'
    return line
  }
  /** A same-origin frame's document, or null for one of another origin. */
  const innerDocument = element => {
    try {
      return localName(element) === 'iframe' || localName(element) === 'frame' ? frameDocument(element) : null
    } catch {
      return null
    }
  }
  /** Project from a same-origin frame to the top view. A hit must also reach every containing frame.
   * Non-axis-aligned or mirrored layouts cannot be projected safely with bounding rectangles.
   */
  const frameBox = (element, box, hit) => {
    let { x, y, width, height } = box
    for (let view = viewOf(ownerOf(element)); view && view.frameElement; view = viewOf(ownerOf(view.frameElement))) {
      const frame = view.frameElement
      const outer = ownerOf(frame)
      const parent = viewOf(outer)
      const bounds = getBox(frame)
      const sx = bounds.width / getter(HTMLElement, 'offsetWidth')(frame)
      const sy = bounds.height / getter(HTMLElement, 'offsetHeight')(frame)
      if (![sx, sy].every(n => Number.isFinite(n) && n > 0)) return null
      for (let node = frame; node; node = parentOf(node)) {
        const style = parent.getComputedStyle(node)
        if ((style.rotate && style.rotate !== 'none') || (style.perspective && style.perspective !== 'none') || style.scale?.includes('-'))
          return null
        if (style.transform && style.transform !== 'none') {
          const matrix = new scope.DOMMatrixReadOnly(style.transform)
          if (!matrix.is2D || matrix.b || matrix.c || matrix.a <= 0 || matrix.d <= 0) return null
        }
      }
      const style = parent.getComputedStyle(frame)
      x = bounds.x + (x + (clientLeft(frame) ?? 0) + (parseFloat(style.paddingLeft) || 0)) * sx
      y = bounds.y + (y + (clientTop(frame) ?? 0) + (parseFloat(style.paddingTop) || 0)) * sy
      width *= sx
      height *= sy
      if (hit && elementFromPoint(outer, x + width / 2, y + height / 2) !== frame) return null
    }
    return { x, y, width, height }
  }
  /** The element with the keyboard, through same-origin frames and open shadow roots. */
  const focused = () => {
    let element = activeOf(document)
    for (let depth = 0; element && depth < 32; depth++) {
      const inner = innerDocument(element)
      const next = inner ? activeOf(inner) : shadowOf(element)?.activeElement
      if (!next || next === element) break
      element = next
    }
    return element
  }

  // Use bounded row text to disambiguate repeated actions. Never read the value of a neighbouring form field.
  const disambiguate = (lines, controls, budget) => {
    const contexts = new Map()
    let remaining = budget
    for (const entries of controls.values()) {
      if (entries.length < 2) continue
      for (const [index, element] of entries) {
        if (remaining < 14) return
        let row = parentOf(element)
        for (let i = 0; row && i < 6; i++, row = parentOf(row)) {
          if (!['tr', 'li'].includes(localName(row)) && !['row', 'listitem'].includes(getAttribute(row, 'role'))) continue
          if (!contexts.has(row)) contexts.set(row, ownText(row, 72))
          const hint = contexts.get(row)
          const suffix = ' hint=' + JSON.stringify(hint)
          if (hint && suffix.length <= remaining) {
            lines[index] += suffix
            remaining -= suffix.length
          }
          break
        }
      }
    }
  }
  const rememberControl = (controls, name, index, element) => {
    const group = controls.get(name)
    if (group) group.push([index, element])
    else controls.set(name, [[index, element]])
  }

  /** The accessibility tree of the main frame and its same-origin frames, with references. */
  const read = () => {
    // The site may echo an input after removing the original field. Keep usable roles and references,
    // but never copy site-controlled text or retain it in the change set while the input lock is active.
    const structure = task.structure === true || own.__latchPrivacy?.until > Date.now()
    const lines = []
    const controls = new Map()
    const boxes = []
    const refs = {}
    let size = 0
    let cut = false
    const push = line => {
      if (size + line.length + 1 > task.maxChars) {
        cut = true
        return false
      }
      lines.push(line)
      size += line.length + 1
      return true
    }
    const walk = (node, depth) => {
      if (cut) return
      for (const child of childNodes(node)) {
        if (cut) return
        const type = nodeType(child)
        if (type === 3) {
          if (task.interactive || structure) continue
          const text = clean(textData(child), 300)
          if (text && !push('  '.repeat(depth) + '- text ' + JSON.stringify(text))) return
          continue
        }
        if (type !== 1) continue
        const element = child
        const name = localName(element)
        if (SKIPPED.has(name) || ['head', 'meta', 'link'].includes(name) || hidden(element)) continue
        if (FRAMES.has(name)) {
          const inner = innerDocument(element)
          if (!inner) {
            let origin = ''
            try {
              origin = new URL(
                name === 'iframe' || name === 'frame'
                  ? frameSource(element)
                  : getAttribute(element, 'src') || getAttribute(element, 'data') || '',
                location.href,
              ).origin
            } catch {}
            push('  '.repeat(depth) + (structure ? '- iframe' : '- 外部框架 ' + JSON.stringify(origin || '未知')))
            continue
          }
          push('  '.repeat(depth) + '- iframe')
          if (bodyOf(inner)) walk(bodyOf(inner), depth + 1)
          continue
        }
        let role = roleOf(element)
        if (!role && !childrenOf(element).length && viewOf(ownerOf(element))?.getComputedStyle(element)?.cursor === 'pointer')
          role = 'button'
        const acts = interactive(element, role)
        if (role && (acts || (!structure && !task.interactive))) {
          const id = acts ? refOf(element) : null
          if (id) {
            refs[id] = sensitive(element)
            if (task.annotate && !refs[id] && boxes.length < 100) {
              const rect = frameBox(element, getBox(element), false)
              if (rect && rect.width > 0 && rect.height > 0) boxes.push({ id, ...rect })
            }
          }
          const description = structure
            ? (INTERACTIVE.has(role) ? role : 'control') + (sensitive(element) ? ' （敏感字段）' : '')
            : describe(element, role)
          if (!push('  '.repeat(depth) + '- ' + description + (id ? ' [' + id + ']' : ''))) return
          if (!structure && id && ['button', 'link', 'menuitem'].includes(role))
            rememberControl(controls, description, lines.length - 1, element)
          if (['heading', 'button', 'link', 'option'].includes(role) || name === 'textarea') continue
          walk(element, task.interactive ? depth : depth + 1)
        } else walk(element, depth)
      }
    }
    push(
      structure
        ? '输入受保护，仅列出控件类型和引用。'
        : '页面：' + JSON.stringify(clean(titleOf(document), 256)) + ' ' + location.origin + location.pathname,
    )
    const modal = Array.from(querySelectorAll(document, 'dialog[open],[aria-modal="true"]'))
      .filter(node => !hidden(node))
      .at(-1)
    if (modal) {
      push(structure ? '- dialog' : '- dialog ' + JSON.stringify(labelOf(modal)))
      walk(modal, 0)
    } else if (bodyOf(document)) walk(bodyOf(document), 0)
    disambiguate(lines, controls, Math.min(3600, task.maxChars - size))
    if (cut) lines.push('…（已截断，可用 interactive 只看可操作的元素）')
    const actions = lines.filter(line => /\[e\d+\]/.test(line)).slice(0, 150)
    const delta = task.effects ? actions.filter(line => !state.previous?.has(line)).slice(0, 12) : undefined
    state.previous = new Set(actions)
    return { text: lines.join('\n'), refs, structure, ...(task.annotate ? { boxes } : {}), ...(delta ? { delta } : {}) }
  }

  /**
   * Up to `limits.find` elements: by visible words (the deepest that hold them), by role and name, or by a selector
   * of tags, ids and classes only (no attribute, pseudo-class or escape), which main checked before sending it.
   */
  const find = () => {
    const found = []
    const visible = element => !hidden(element) && !SKIPPED.has(localName(element))
    if (typeof task.selector === 'string') {
      let list = []
      try {
        list = Array.from(querySelectorAll(document, task.selector))
      } catch {
        return { error: 'invalid' }
      }
      for (const element of list) {
        if (found.length >= limits.find) break
        if (visible(element)) found.push(element)
      }
    } else if (typeof task.role === 'string') {
      const name = typeof task.name === 'string' ? task.name.toLowerCase() : ''
      const visit = element => {
        if (found.length >= limits.find || !visible(element)) return
        const role = roleOf(element)
        if (role === task.role && (labelOf(element) + ' ' + ownText(element, 2000)).toLowerCase().includes(name)) found.push(element)
        for (const child of childrenOf(element)) visit(child)
      }
      if (bodyOf(document)) visit(bodyOf(document))
    } else {
      const needle = String(task.text).toLowerCase()
      const visit = element => {
        if (found.length >= limits.find || !visible(element)) return false
        if (!(ownText(element, 2000) + ' ' + labelOf(element)).toLowerCase().includes(needle)) return false
        let deeper = false
        for (const child of childrenOf(element)) if (visit(child)) deeper = true
        if (!deeper && found.length < limits.find) found.push(element)
        return true
      }
      if (bodyOf(document)) visit(bodyOf(document))
    }
    const refs = {}
    const controls = new Map()
    const lines = found.map((element, index) => {
      const id = refOf(element)
      refs[id] = sensitive(element)
      const role = roleOf(element) || localName(element)
      const description = describe(element, role)
      if (['button', 'link', 'menuitem'].includes(role)) rememberControl(controls, description, index, element)
      return '- ' + description + ' [' + id + ']'
    })
    disambiguate(lines, controls, 1800)
    return { text: lines.length ? lines.join('\n') : '没有找到。', refs }
  }

  /**
   * What an action needs of a referenced element: brought into view, its box in the top frame's CSS pixels, its name,
   * whether it is a field whose value is never read, a file chooser or a frame. `hit` checks that its centre is really
   * it (or inside it) and nothing laid over it; `focus` focuses it (selecting its text with `select`) and then says
   * what has the keyboard; `option` picks a select's option by value or label.
   */
  const target = () => {
    const element = byRef(task.ref)
    if (!element) return { error: 'stale-ref' }
    const name = localName(element)
    if (FRAMES.has(name)) return { error: 'frame-target' }
    if (task.scroll) method(Element, 'scrollIntoView')(element, { block: 'center', inline: 'center' })
    const file = name === 'input' && inputType(element) === 'file'
    const label = labelOf(element) || ownText(element, limits.name)
    const box = getBox(element)
    if (task.hit) {
      const at = elementFromPoint(ownerOf(element), box.x + box.width / 2, box.y + box.height / 2)
      if (!at || !(at === element || contains(element, at))) return { error: 'obscured' }
    }
    const rect = frameBox(element, box, task.hit)
    if (!rect) return { error: 'obscured' }
    /** @type {{ target: boolean, sensitive: boolean } | null} */
    let focus = null
    if (task.focus) {
      method(HTMLElement, 'focus')(element)
      if (task.select && (name === 'input' || name === 'textarea'))
        method(name === 'input' ? HTMLInputElement : HTMLTextAreaElement, 'select')(element)
      const now = focused()
      focus = { target: now === element, sensitive: !!now && sensitive(now) }
    }
    if (task.option !== null && task.option !== undefined) {
      if (name !== 'select') return { error: 'not-select' }
      if (sensitive(element)) return { error: 'sensitive-field' }
      const options = Array.from(selectOptions(element))
      const index = options.findIndex(item => optionValue(item) === task.option)
      const at = index >= 0 ? index : options.findIndex(item => clean(optionLabel(item), 500) === task.option)
      if (at < 0) return { error: 'no-option' }
      setter(HTMLSelectElement, 'selectedIndex')(element, at)
      method(EventTarget, 'dispatchEvent')(element, new Event('input', { bubbles: true }))
      method(EventTarget, 'dispatchEvent')(element, new Event('change', { bubbles: true }))
    }
    return {
      tag: name,
      label,
      sensitive: sensitive(element),
      file,
      focus,
      rect,
    }
  }

  /** What has the keyboard now: whether it is a field whose value is never read, and whether it is `ref`. */
  const keyboard = () => {
    const now = focused()
    return {
      sensitive: !!now && (sensitive(now) || FRAMES.has(localName(now))),
      target: typeof task.ref === 'string' && now === byRef(task.ref),
    }
  }

  if (task.kind === 'read') return read()
  if (task.kind === 'find') return find()
  if (task.kind === 'target') return target()
  if (task.kind === 'keyboard') return keyboard()
  return { error: 'invalid' }
}

// A quiet check runs after most writes. It only needs a mutation observer, not the DOM reader and ref table.
function waitForQuiet(scope, ms) {
  return new Promise(resolve => {
    const observer = new scope.MutationObserver(() => {
      scope.clearTimeout(idle)
      idle = scope.setTimeout(done, 65)
    })
    const done = () => {
      observer.disconnect()
      scope.clearTimeout(idle)
      scope.clearTimeout(limit)
      resolve(true)
    }
    let idle = scope.setTimeout(done, 65)
    const limit = scope.setTimeout(done, ms)
    observer.observe(scope.document, { childList: true, subtree: true, characterData: true })
  })
}

const QUIET_SOURCE = `(${waitForQuiet.toString()})`
const WORLD_LIMITS = Object.freeze({ name: NAME_LIMIT, value: VALUE_LIMIT, find: FIND_LIMIT })

// Serialize the fixed helpers once. Use the same policy before and after the first privacy inspection.
const WORLD_SOURCE = `((sensitiveFields) => (${agentWorld.toString()}))(${fieldPolicyScript()})`
function worldScript(epoch, task) {
  return `${WORLD_SOURCE}(globalThis, ${Number(epoch)}, ${JSON.stringify(WORLD_LIMITS)}, ${JSON.stringify(task)})`
}

/** The accessibility tree of the tab's main frame and its same-origin frames, with references. */
function readScript({ epoch, interactive, maxChars, annotate = false, startRef = 1, structure = false }) {
  return worldScript(epoch, { kind: 'read', interactive, maxChars, annotate, startRef, structure })
}

/** Up to 20 elements by visible words, by role and name, or by a selector of tags, ids and classes. */
function findScript({ epoch, ...by }) {
  return worldScript(epoch, { kind: 'find', ...by })
}

/** A referenced element for an action (see `agentWorld`'s `target`). */
function targetScript({ epoch, ref, scroll = true, hit = false, focus = false, select = false, option = null }) {
  return worldScript(epoch, { kind: 'target', ref, scroll, hit, focus, select, option })
}

/** What has the keyboard now (see `agentWorld`'s `keyboard`). */
function keyboardScript({ epoch, ref }) {
  return worldScript(epoch, { kind: 'keyboard', ...(ref ? { ref } : {}) })
}

/**
 * A selector `browser_find` accepts: tags, ids and classes, joined by descendant or child combinators. No attribute
 * selector, pseudo-class or escape: those could test a field's value (`input[value^="h"]`, `:has(…)`) one guess at a time.
 */
const SELECTOR_PART = /^(?:[A-Za-z][A-Za-z0-9-]*|\*)?(?:[#.][A-Za-z_][A-Za-z0-9_-]*)*$/u
function simpleSelector(text) {
  if (typeof text !== 'string') return false
  const parts = text.trim().split(/\s*>\s*|\s+/u)
  return parts.length > 0 && parts.length <= 8 && parts.every(part => part.length > 0 && part.length <= 64 && SELECTOR_PART.test(part))
}

/** Scrolls the page by a direction. */
function scrollScript(direction, amount) {
  const dx = direction === 'left' ? -amount : direction === 'right' ? amount : 0
  const dy = direction === 'up' ? -amount : direction === 'down' ? amount : 0
  return `(() => { Window.prototype.scrollBy.call(window, ${dx}, ${dy}); return { x: Math.round(scrollX), y: Math.round(scrollY) } })()`
}

/** Whether the page's visible text contains `text`. */
function textScript(text) {
  return `(() => { const read = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'innerText').get; const body = Object.getOwnPropertyDescriptor(Document.prototype, 'body').get.call(document); return !!body && read.call(body).toLowerCase().includes(${JSON.stringify(String(text).toLowerCase())}) })()`
}

/** What the model hears of an element: its tag and name, never a value. */
function targetName(target) {
  const label = cleanText(target?.label, 40)
  return label ? `「${label}」` : (target?.tag ?? '元素')
}

function plainTarget(raw) {
  if (!isPlainObject(raw)) return undefined
  if (typeof raw.error === 'string') return { error: raw.error }
  const rect = raw.rect
  if (
    !isPlainObject(rect)
    || ![rect.x, rect.y, rect.width, rect.height].every(value => typeof value === 'number' && Number.isFinite(value))
  )
    return undefined
  return {
    tag: typeof raw.tag === 'string' ? raw.tag.slice(0, 64) : 'element',
    label: cleanText(raw.label, NAME_LIMIT),
    sensitive: raw.sensitive === true,
    file: raw.file === true,
    focus: isPlainObject(raw.focus) ? { target: raw.focus.target === true, sensitive: raw.focus.sensitive !== false } : null,
    rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
  }
}

/** @type {(ms: number, signal?: AbortSignal) => Promise<void>} */
const sleep = (ms, signal) =>
  new Promise(done => {
    if (signal?.aborted) return done()
    const finish = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', finish)
      done()
    }
    const timer = setTimeout(finish, ms)
    signal?.addEventListener('abort', finish, { once: true })
  })

/** A failure the runner answers with: `dispatched` says whether anything reached the page. */
class AgentFailure extends Error {
  constructor(code, dispatched = false) {
    super(code)
    this.code = code
    this.dispatched = dispatched
  }
}

function clickLabel(args) {
  return args.hover ? ACTIVITY_COPY.hovering : args.double ? ACTIVITY_COPY.doubleClicking : ACTIVITY_COPY.clicking
}

function activityFor({ tool, args }) {
  switch (tool) {
    case 'browser_wait':
      return ACTIVITY_COPY.waiting
    case 'browser_read':
      return ACTIVITY_COPY.reading
    case 'browser_find':
      return ACTIVITY_COPY.finding
    case 'browser_screenshot':
      return ACTIVITY_COPY.screenshot
    case 'browser_console':
      return ACTIVITY_COPY.console
    case 'browser_network':
      return ACTIVITY_COPY.network
    case 'browser_viewport':
      return ACTIVITY_COPY.viewport
    case 'browser_scroll':
      return ACTIVITY_COPY.scrolling
    case 'browser_click':
      return clickLabel(args)()
    case 'browser_key':
      return ACTIVITY_COPY.key
    case 'browser_select':
      return ACTIVITY_COPY.select
    case 'browser_type':
      return ACTIVITY_COPY.typing()
    default:
      return ACTIVITY_COPY.opening
  }
}

function restoreBackgroundThrottling(target) {
  if (target && !target.contents.isDestroyed()) target.contents.setBackgroundThrottling(true)
}

/**
 * Carries out the Host's calls on the preview tabs.
 * @param {object} options
 * @param {ReturnType<ReturnType<typeof import('./browser.cjs').createPreviewBrowser>['agentAccess']>} options.access
 * @param {ReturnType<typeof import('./browser.cjs').createPreviewBrowser>} options.controller
 * @param {() => number} [options.now]
 */
function createAgentRunner({ access, controller, now = Date.now }) {
  /** Calls in progress: how to stop each, and the tab it works in. */
  const running = new Map()
  // 接手 stops what the Agent is doing in that tab: each step checks, and waits end.
  access.onControl?.(tab => {
    if (tab.control !== 'person') return
    for (const entry of running.values()) if (entry.tabId === tab.id) entry.stop.abort('taken-over')
  })

  const tabsOf = sessionId => access.tabs().filter(item => item.sessionId === sessionId)

  function allowedTarget(call, raw) {
    if (raw === '' || raw === 'about:blank') return true
    return (localOrBlank(raw) || call.readsInternet) && access.mayActOn(call.sessionId, raw)
  }

  /** The tab a call names, the session's own; refused when it is gone elsewhere or not on an allowed origin. */
  function tabFor(call) {
    const found = access.tab(call.args.tabId)
    if (!found || found.sessionId !== call.sessionId) throw new AgentFailure('not-found')
    if (ANYWHERE.has(call.tool)) return found
    const url = found.parked?.state.url ?? found.contents.getURL()
    if (call.origin !== null && originOf(url) !== call.origin) throw new AgentFailure('origin-changed')
    if (!allowedTarget(call, url)) throw new AgentFailure('not-local')
    if (found.dialog) throw new AgentFailure('dialog-pending')
    if (found.control === 'person' || found.popup || found.handoff) throw new AgentFailure('taken-over')
    return found
  }

  function present(target) {
    if (access.showing() === target.sessionId) {
      if (target.bounds === null) access.reveal(target)
    } else if (!target.mini || target.bounds === null) access.revealPanel?.(target.sessionId, target.id)
  }

  async function inWorld(target, code, ms) {
    let timer
    try {
      const response = await Promise.race([
        target.contents.executeJavaScriptInIsolatedWorld(ANNOTATION_WORLD, [{ code }]),
        new Promise((_resolve, reject) => {
          timer = setTimeout(() => reject(new AgentFailure('timeout')), ms)
        }),
      ])
      if (response?.refs) {
        for (const id of Object.keys(response.refs)) {
          if (REF.test(id)) target.nextRef = Math.max(target.nextRef ?? 1, Number(id.slice(1)) + 1)
        }
      }
      return response
    } finally {
      clearTimeout(timer)
    }
  }

  /** A guest CSS pixel in view DIP: the tab's own zoom and a preset's scale. */
  const zoomOf = target => target.contents.getZoomFactor() * target.scale

  /** The page keeps painting at full rate while the Agent works in it. */
  function prepare(target) {
    target.contents.setBackgroundThrottling(false)
  }

  // Readers and waits own a visible activity until the final privacy check settles. Only actual
  // input/navigation suppresses external gestures afterward. Fast reads use the normal buffered tab report.
  function beginActivity(target, call) {
    const entry = running.get(call.callId)
    entry.tabId = target.id
    entry.target = target
    const writes = ACTIONS.has(call.tool)
    if (writes) access.gesture(target)?.clear()
    target.agentBusy = writes
    target.touched = true
    target.control = 'agent'
    target.activity = activityFor(call)
    access.changed(target, writes || call.tool === 'browser_wait')
  }

  function finishActivity(call) {
    const target = running.get(call.callId)?.target
    if (!target) return
    restoreBackgroundThrottling(target)
    const writes = ACTIONS.has(call.tool)
    target.agentBusy = false
    if (writes) target.agentUntil = now() + access.aftermath
    if (target.control === 'agent') target.control = null
    target.activity = null
    access.changed(target, writes || call.tool === 'browser_wait')
  }

  async function waitForLoad(target, signal, ms) {
    const until = now() + ms
    const contents = target.contents
    if (contents.isDestroyed()) return
    // Give Chromium one frame to flip `isLoading()` after loadURL/reload/history navigation if it hasn't synchronously.
    if (!contents.isLoading()) {
      await sleep(16, signal)
      if (contents.isDestroyed() || !contents.isLoading()) return
    }
    while (!contents.isDestroyed() && !target.dialog && contents.isLoading()) {
      if (signal.aborted) {
        contents.stop()
        throw new AgentFailure('cancelled', true)
      }
      if (now() > until) throw new AgentFailure('timeout', true)
      await new Promise(resolve => {
        let settled = false
        const done = () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          signal?.removeEventListener('abort', done)
          if (typeof contents.removeListener === 'function') {
            contents.removeListener('did-stop-loading', done)
            contents.removeListener('did-fail-load', done)
            contents.removeListener('destroyed', done)
          }
          resolve(undefined)
        }
        const timer = setTimeout(done, WAIT_STEP_MS)
        signal?.addEventListener('abort', done, { once: true })
        if (typeof contents.once === 'function') {
          contents.once('did-stop-loading', done)
          contents.once('did-fail-load', done)
          contents.once('destroyed', done)
        }
      })
    }
  }

  async function waitForComposition(signal) {
    const until = Date.now() + 3000
    while (access.composing?.()) {
      if (signal.aborted) throw new AgentFailure('cancelled')
      if (Date.now() >= until) throw new AgentFailure('composing')
      await sleep(32)
    }
  }

  // Wait for the animation promise in the isolated world, never for anything a page or another tab can send.
  async function approach(target, found, signal, checkWorkbench) {
    const point = { x: found.rect.x + found.rect.width / 2, y: found.rect.y + found.rect.height / 2 }
    if (target.bounds && !target.occluded && !target.suspended) {
      target.cursor = true
      const reduced = access.reducedMotion?.() === true
      const moved = inWorld(target, cursorScript(point, zoomOf(target), 'move', reduced), 450).catch(() => {})
      if (!reduced) await moved
    }
    await waitForComposition(signal)
    step(target, signal, checkWorkbench, false)
    return point
  }

  function mouse(target, point, kind, clicks) {
    const zoom = zoomOf(target)
    const x = Math.round(point.x * zoom)
    const y = Math.round(point.y * zoom)
    target.injecting = true
    try {
      target.contents.sendInputEvent({ type: 'mouseMove', x, y })
      if (kind === 'hover') return
      for (let count = 1; count <= clicks; count++) {
        target.contents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: count })
        target.contents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: count })
      }
    } finally {
      target.injecting = false
    }
    if (target.cursor && target.bounds && !target.occluded) {
      void inWorld(target, cursorScript(point, zoom, 'press', access.reducedMotion?.() === true), 450).catch(() => {})
    }
  }

  function key(target, name) {
    target.injecting = true
    try {
      sendKey(target, name)
    } finally {
      target.injecting = false
    }
  }
  function sendKey(target, name) {
    const code = NAMED_KEYS[name]
    if (code) {
      target.contents.sendInputEvent({ type: 'keyDown', keyCode: code })
      if (code === 'Enter' || code === 'Space') target.contents.sendInputEvent({ type: 'char', keyCode: code === 'Enter' ? '\r' : ' ' })
      target.contents.sendInputEvent({ type: 'keyUp', keyCode: code })
      return
    }
    target.contents.sendInputEvent({ type: 'keyDown', keyCode: name })
    target.contents.sendInputEvent({ type: 'char', keyCode: name })
    target.contents.sendInputEvent({ type: 'keyUp', keyCode: name })
  }

  function sharedTitle(tab, title) {
    if (tab.taintUntil > Date.now() || tab.handoff || !tab.checkedTitle || tab.checkedTitle !== cleanText(title, 256)) return ''
    return tab.checkedTitle
  }

  function sharedUrl(tab, url) {
    const origin = originOf(url)
    return origin && (tab.taintUntil > Date.now() || tab.handoff) ? origin + '/' : shortUrl(url)
  }

  function state(target) {
    const url = target.contents.getURL()
    return { tabId: target.id, url: sharedUrl(target, url), title: sharedTitle(target, target.contents.getTitle()) }
  }

  /**
   * Before each input the Agent sends: the person may have taken the tab over (or the call been stopped) since the
   * last one. `sent` says whether an earlier input of this call reached the page.
   */
  function step(target, signal, checkWorkbench, sent) {
    if (target.control === 'person' || signal.reason === 'taken-over') throw new AgentFailure('taken-over', sent)
    if (signal.aborted) throw new AgentFailure('cancelled', sent)
    checkWorkbench(sent)
    if (access.composing?.()) throw new AgentFailure('composing', sent)
  }

  /** What has the keyboard: refused when it is a field whose value is never read and the call was not approved at R2. */
  async function keyboardAllows(target, call, ms) {
    const raw = await inWorld(target, keyboardScript({ epoch: target.refEpoch, ref: call.args.ref }), ms)
    if (!isPlainObject(raw)) throw new AgentFailure('no-target')
    if (raw.sensitive !== false && call.risk !== 'R2') throw new AgentFailure('sensitive-field')
    return raw.target === true
  }

  /** The note a result carries once after the person handed the tab back. */
  function note(target) {
    if (!target.handedBack) return ''
    target.handedBack = false
    return '\n（人操作过这个页面；之前的元素引用都已作废，请重新读取。）'
  }

  /** @returns {Promise<{ tag: string, label: string, sensitive: boolean, file: boolean, focus: { target: boolean, sensitive: boolean } | null, rect: { x: number, y: number, width: number, height: number } }>} */
  async function element(target, args, ms) {
    const raw = await inWorld(target, targetScript({ epoch: target.refEpoch, ...args }), ms)
    const found = plainTarget(raw)
    if (!found) throw new AgentFailure('no-target')
    if (['stale-ref', 'frame-target', 'obscured', 'invalid', 'sensitive-field'].includes(found.error)) throw new AgentFailure(found.error)
    if (found.error || !found.rect) throw new AgentFailure('no-target')
    return /** @type {any} */ (found)
  }

  async function privacyOf(target, text = '', sent = false, observeAuth = false) {
    try {
      return await access.inspect(target, { text, observeAuth })
    } catch {
      throw new AgentFailure(sent ? 'result-unknown' : 'privacy-unavailable', sent)
    }
  }

  // This is observation only. Failure to observe must never cause an already dispatched write to be retried.
  async function observe(target, before, signal, check) {
    const until = Date.now() + 750
    const guard = () => {
      check(true, true)
      if (target.dialog) throw new AgentFailure('dialog-pending', true)
    }
    guard()
    while ((target.inflight || target.contents.isLoading()) && Date.now() + 80 < until) {
      await sleep(32, signal)
      guard()
    }
    const ms = until - Date.now()
    if (ms > 65) await inWorld(target, `${QUIET_SOURCE}(globalThis, ${ms})`, ms + 20).catch(() => {})
    guard()
    const privacy = await privacyOf(target, '', true, true)
    guard()
    if (privacy.tainted || privacy.echo) return { text: '\n[effects] ' + JSON.stringify({ authNotice: ACTIVITY_COPY.protected }) }
    const summary = await inWorld(
      target,
      worldScript(target.refEpoch, { kind: 'read', interactive: true, maxChars: 5000, effects: true, startRef: target.nextRef }),
      800,
    )
    guard()
    const recent = (log, previous) => lastOf(log, 50).filter(row => previous.log !== log || row.id >= previous.next)
    const errors = recent(target.console, before.console)
      .filter(row => row.level === 'error')
      .slice(-5)
      .map(row => row.text.slice(0, 240))
    const requests = recent(target.network, before.network)
    const failures = requests
      .filter(row => row.error || row.status >= 400)
      .slice(-5)
      .map(row => ({ method: row.method, status: row.status, error: row.error, url: row.url }))
    const gated = privacy.authRequired || requests.some(row => row.type === 'mainFrame' && [401, 403].includes(row.status))
    const origin = originOf(target.contents.getURL())
    const effects = {
      ...(origin && before.origin !== origin ? { origin } : {}),
      ...(Array.isArray(summary?.delta) && summary.delta.length ? { delta: summary.delta } : {}),
      ...(errors.length ? { console: errors } : {}),
      ...(failures.length ? { network: failures } : {}),
      ...(privacy.login ? { authNotice: ACTIVITY_COPY.login } : gated ? { authNotice: ACTIVITY_COPY.gated } : {}),
      ...(target.contents.isLoading() ? { loading: true } : {}),
    }
    return { text: Object.keys(effects).length ? '\n[effects] ' + JSON.stringify(effects) : '', refs: cleanRefs(summary?.refs ?? {}) }
  }

  const TOOLS = {
    async browser_tabs(call) {
      const lines = tabsOf(call.sessionId).map(item => {
        const facts = access.stateOf(item)
        if (facts?.url && !allowedTarget(call, facts.url)) return `- ${item.id} ${originOf(facts.url) ?? ''} · 仅显示来源`
        const who = item.control === 'person' ? ' · 人在操作' : item.control === 'agent' ? ' · Agent 在操作' : ''
        return `- ${item.id} ${JSON.stringify(sharedTitle(item, facts?.title))} ${sharedUrl(item, facts?.url ?? '')}${facts?.loading ? ' · 加载中' : ''}${who}${item.opener === 'agent' ? ' · Agent 打开' : ''}`
      })
      return { text: lines.length ? lines.join('\n') : '这个会话还没有标签。' }
    },
    async browser_open(call, signal) {
      if (access.tabs().length >= TAB_LIMIT) throw new AgentFailure('tab-limit')
      let target = null
      if (call.args.url !== undefined) {
        target = addressUrl(call.args.url)
        if (!target) throw new AgentFailure('invalid-url')
        if (!allowedTarget(call, target) || !access.verdict(target).ok) throw new AgentFailure('not-local')
      }
      // The session's tabs share a project partition: the person's tabs name it, the Host's record otherwise.
      const projectId = tabsOf(call.sessionId)[0]?.projectId ?? call.projectId
      const opened = controller.open({ projectId, sessionId: call.sessionId, url: null, opener: 'agent' })
      if (!opened.ok) throw new AgentFailure(opened.error === 'tab-limit' ? 'tab-limit' : 'unavailable')
      const created = access.tab(opened.tabId)
      if (!created) throw new AgentFailure('unavailable')
      created.agentLocalOnly = !call.readsInternet
      beginActivity(created, call)
      present(created)
      if (!target) return { text: `已打开空白标签 ${created.id}。`, tab: state(created) }
      prepare(created)
      access.load(created, target)
      await waitForLoad(created, signal, call.deadline - 2_500)
      const facts = state(created)
      return {
        text: `已在 ${created.id} 打开 ${facts.url}：${JSON.stringify(facts.title)}`,
        opened: `已在 ${created.id} 打开页面。\n`,
        tab: facts,
        dispatched: true,
      }
    },
    async browser_navigate(call, signal) {
      const target = tabFor(call)
      let url
      if (call.args.url !== undefined) {
        url = addressUrl(call.args.url)
        if (!url) throw new AgentFailure('invalid-url')
        if (!allowedTarget(call, url) || !access.verdict(url).ok) throw new AgentFailure('not-local')
      }
      prepare(target)
      const history = target.contents.navigationHistory
      // Back and forward go only to an entry on this Mac or a granted origin of this session.
      const entry = action => {
        const at = history.getActiveIndex() + (action === 'back' ? -1 : 1)
        const found = at >= 0 && at < history.length() ? history.getEntryAtIndex(at) : undefined
        if (found && !allowedTarget(call, found.url)) throw new AgentFailure('not-local')
        return found !== undefined
      }
      if (url) access.load(target, url)
      else if (call.args.action === 'back' && history.canGoBack() && entry('back')) history.goBack()
      else if (call.args.action === 'forward' && history.canGoForward() && entry('forward')) history.goForward()
      else if (call.args.action === 'reload') target.contents.reload()
      await waitForLoad(target, signal, call.deadline - 500)
      const facts = state(target)
      return { text: `现在在 ${facts.url}：${JSON.stringify(facts.title)}${note(target)}`, tab: facts, dispatched: true }
    },
    async browser_read(call) {
      const target = tabFor(call)
      prepare(target)
      const raw = await inWorld(
        target,
        readScript({
          epoch: target.refEpoch,
          startRef: target.nextRef,
          structure: target.taintUntil > Date.now(),
          interactive: call.args.interactive === true,
          maxChars: call.args.maxChars ?? READ_CHARS,
        }),
        call.deadline - 500,
      )
      if (!isPlainObject(raw) || typeof raw.text !== 'string' || !isPlainObject(raw.refs)) throw new AgentFailure('no-target')
      return { text: `${raw.text}${note(target)}`, tab: state(target), refs: cleanRefs(raw.refs), structure: raw.structure === true }
    },
    async browser_find(call) {
      const target = tabFor(call)
      prepare(target)
      const raw = await inWorld(
        target,
        findScript({
          epoch: target.refEpoch,
          startRef: target.nextRef,
          ...(call.args.text !== undefined ? { text: call.args.text } : {}),
          ...(call.args.selector !== undefined ? { selector: call.args.selector } : {}),
          ...(call.args.role !== undefined ? { role: call.args.role, name: call.args.name ?? '' } : {}),
        }),
        call.deadline - 500,
      )
      if (isPlainObject(raw) && raw.error === 'invalid') throw new AgentFailure('invalid')
      if (!isPlainObject(raw) || typeof raw.text !== 'string' || !isPlainObject(raw.refs)) throw new AgentFailure('no-target')
      return { text: `${raw.text}${note(target)}`, tab: state(target), refs: cleanRefs(raw.refs) }
    },
    async browser_screenshot(call, _signal, checkWorkbench) {
      const target = tabFor(call)
      prepare(target)
      await sleep(16)
      checkWorkbench()
      let rect
      const epoch = target.documentEpoch
      const zoom = zoomOf(target)
      const view = target.view.getBounds()
      if (call.args.ref !== undefined) {
        const found = await element(target, { ref: call.args.ref }, call.deadline - 1000)
        const x = Math.max(0, Math.floor(found.rect.x * zoom))
        const y = Math.max(0, Math.floor(found.rect.y * zoom))
        const right = Math.min(view.width, Math.ceil((found.rect.x + found.rect.width) * zoom))
        const bottom = Math.min(view.height, Math.ceil((found.rect.y + found.rect.height) * zoom))
        if (right <= x || bottom <= y) throw new AgentFailure('no-target')
        rect = { x, y, width: right - x, height: bottom - y }
      }
      checkWorkbench()
      const confirmed = call.risk === 'R2' && call.args.confirmSensitive === true
      if (confirmed && (!call.origin || call.origin !== originOf(target.contents.getURL()))) throw new AgentFailure('origin-changed')
      const privacy = await privacyOf(target)
      if (privacy.echo || (privacy.tainted && !confirmed)) throw new AgentFailure('private-page')
      const annotated = call.args.annotate
        ? await inWorld(
            target,
            readScript({
              epoch: target.refEpoch,
              startRef: target.nextRef,
              interactive: true,
              maxChars: READ_CHARS,
              annotate: true,
              structure: privacy.tainted,
            }),
            1800,
          )
        : undefined
      checkWorkbench()
      const current = target.view.getBounds()
      if (
        epoch !== target.documentEpoch
        || (rect && (zoom !== zoomOf(target) || view.width !== current.width || view.height !== current.height))
      )
        throw new AgentFailure('capture-failed')
      let image
      try {
        image = await access.snapshot(target, rect, CAPTURE_LIMITS, { agent: true, confirmed, labels: annotated?.boxes })
      } catch {
        image = undefined
      }
      checkWorkbench()
      if (!image) throw new AgentFailure('capture-failed')
      if (confirmed && call.origin !== originOf(target.contents.getURL())) throw new AgentFailure('origin-changed')
      return {
        text:
          `截图 ${image.width}×${image.height}，${state(target).url}${note(target)}`
          + (annotated && !privacy.tainted ? '\n' + annotated.text : ''),
        tab: state(target),
        image,
        ...(annotated && !privacy.tainted ? { refs: cleanRefs(annotated.refs) } : {}),
      }
    },
    async browser_scroll(call) {
      const target = tabFor(call)
      prepare(target)
      if (call.args.ref !== undefined) {
        const found = await element(target, { ref: call.args.ref }, call.deadline - 500)
        return { text: `已把 ${targetName(found)} 滚到视野里。${note(target)}`, tab: state(target), dispatched: true }
      }
      const raw = await inWorld(target, scrollScript(call.args.direction, call.args.amount ?? 600), call.deadline - 500)
      const at = isPlainObject(raw) ? `（现在在 ${Number(raw.x) || 0}, ${Number(raw.y) || 0}）` : ''
      return { text: `已滚动${at}。${note(target)}`, tab: state(target), dispatched: true }
    },
    async browser_viewport(call) {
      const target = tabFor(call)
      if (call.args.preset !== undefined) {
        const answer = controller.viewport({ tabId: target.id, preset: call.args.preset, rotated: call.args.rotated === true })
        if (!answer.ok) throw new AgentFailure('invalid')
      }
      if (call.args.colorScheme !== undefined) {
        const answer = await controller.colorScheme({ tabId: target.id, scheme: call.args.colorScheme })
        if (!answer.ok) throw new AgentFailure('emulation-failed')
      }
      const facts = access.stateOf(target)
      return {
        text: `视口 ${facts?.viewport.preset ?? 'fit'}${facts?.viewport.rotated ? '（旋转）' : ''}，外观 ${facts?.colorScheme ?? 'system'}。`,
        tab: state(target),
      }
    },
    async browser_console(call) {
      const target = tabFor(call)
      const filter = call.args.filter?.toLowerCase()
      const entries = lastOf(target.console, 500)
        .filter(entry => (!call.args.errorsOnly || entry.level === 'error') && (!filter || entry.text.toLowerCase().includes(filter)))
        .slice(-(call.args.limit ?? 50))
      const lines = entries.map(entry => `- ${entry.level} ${entry.text}${entry.source ? ` (${entry.source}:${entry.line})` : ''}`)
      return { text: lines.length ? lines.join('\n') : '没有控制台消息。', tab: state(target) }
    },
    async browser_network(call) {
      const target = tabFor(call)
      const filter = call.args.filter?.toLowerCase()
      const failed = entry => entry.error !== null || (entry.status !== null && entry.status >= 400)
      const entries = lastOf(target.network, 500)
        .filter(entry => (!call.args.failedOnly || failed(entry)) && (!filter || entry.url.toLowerCase().includes(filter)))
        .slice(-(call.args.limit ?? 50))
      const lines = entries.map(
        entry =>
          `- ${entry.method} ${entry.url} ${entry.error ?? entry.status ?? '…'}${entry.duration !== null ? ` ${entry.duration}ms` : ''}${entry.size !== null ? ` ${entry.size}B` : ''}`,
      )
      return { text: lines.length ? lines.join('\n') : '没有请求。', tab: state(target) }
    },
    async browser_wait(call, signal, checkWorkbench) {
      const target = tabFor(call)
      prepare(target)
      const until = now() + Math.min(call.args.timeoutMs ?? 10_000, call.deadline - 500)
      for (;;) {
        if (signal.aborted) throw new AgentFailure('cancelled')
        checkWorkbench()
        // The page may have gone elsewhere while the Agent waits.
        if (!allowedTarget(call, target.contents.getURL())) throw new AgentFailure('not-local')
        let met = true
        if (call.args.text !== undefined)
          met = met && (await inWorld(target, textScript(call.args.text), 2_000).catch(() => false)) === true
        if (call.args.urlIncludes !== undefined) met = met && shortUrl(target.contents.getURL()).includes(call.args.urlIncludes)
        if (call.args.networkIdle === true) met = met && target.inflight === 0 && now() - target.quietSince >= QUIET_MS
        if (met) return { text: `已满足，现在在 ${state(target).url}。${note(target)}`, tab: state(target) }
        if (now() >= until) throw new AgentFailure('timeout')
        await sleep(WAIT_STEP_MS, signal)
      }
    },
    async browser_click(call, signal, checkWorkbench) {
      const target = tabFor(call)
      const verb = call.args.hover ? '悬停' : call.args.double ? '双击' : '点击'
      const label = clickLabel(call.args)
      prepare(target)
      // Its centre must be the element itself, not something the page laid over it.
      const found = await element(target, { ref: call.args.ref, hit: true }, call.deadline - 1000)
      // A file chooser would open a native panel on the person's screen.
      if (found.file) throw new AgentFailure('file-input')
      step(target, signal, checkWorkbench, false)
      target.activity = label(targetName(found))
      access.changed(target)
      const point = await approach(target, found, signal, checkWorkbench)
      // A layout shift, navigation, or takeover during flight invalidates the click before it is sent.
      const current = await element(target, { ref: call.args.ref, hit: true, scroll: false }, 1500)
      if (current.file) throw new AgentFailure('file-input')
      if (
        Math.abs(current.rect.x + current.rect.width / 2 - point.x) > 1
        || Math.abs(current.rect.y + current.rect.height / 2 - point.y) > 1
      )
        throw new AgentFailure('obscured')
      step(target, signal, checkWorkbench, false)
      mouse(target, point, call.args.hover ? 'hover' : 'click', call.args.double ? 2 : 1)
      await sleep(30)
      return { text: `已${verb} ${targetName(found)}。${note(target)}`, tab: state(target), dispatched: true }
    },
    async browser_key(call, signal, checkWorkbench) {
      const target = tabFor(call)
      prepare(target)
      // A character into a password field one key at a time is typing into it: refused below R2, as browser_type is.
      const printable = call.args.key === 'Space' || !Object.hasOwn(NAMED_KEYS, call.args.key)
      if (printable) await keyboardAllows(target, call, call.deadline - 1000)
      step(target, signal, checkWorkbench, false)
      key(target, call.args.key)
      await sleep(20)
      return { text: `已按 ${call.args.key}。${note(target)}`, tab: state(target), dispatched: true }
    },
    async browser_select(call) {
      const target = tabFor(call)
      prepare(target)
      const found = await element(target, { ref: call.args.ref, option: call.args.value }, call.deadline - 500)
      return {
        text: `已在 ${targetName(found)} 选择 ${JSON.stringify(call.args.value)}。${note(target)}`,
        tab: state(target),
        dispatched: true,
      }
    },
    async browser_type(call, signal, checkWorkbench) {
      const target = tabFor(call)
      prepare(target)
      // Only check, don't focus yet: a field whose value is never read takes text only at R2.
      const peek = await element(target, { ref: call.args.ref, scroll: true }, call.deadline - 1000)
      if (peek.sensitive && call.risk !== 'R2') throw new AgentFailure('sensitive-field')
      if (peek.file) throw new AgentFailure('file-input')
      step(target, signal, checkWorkbench, false)
      target.activity = ACTIVITY_COPY.typing(targetName(peek))
      access.changed(target)
      await approach(target, peek, signal, checkWorkbench)
      const focused = await element(
        target,
        { ref: call.args.ref, scroll: false, focus: true, select: call.args.clear === true },
        call.deadline - 1000,
      )
      // Focusing may move the keyboard elsewhere (the page's own script): it must be this field, and checked again.
      if (!focused.focus?.target) throw new AgentFailure('focus-moved')
      if (focused.focus.sensitive && call.risk !== 'R2') throw new AgentFailure('sensitive-field')
      step(target, signal, checkWorkbench, false)
      if (call.args.clear === true) key(target, 'Backspace')
      // Right before the text goes in: still this field, and still allowed.
      if (!(await keyboardAllows(target, call, 2_000))) throw new AgentFailure('focus-moved', call.args.clear === true)
      step(target, signal, checkWorkbench, call.args.clear === true)
      await target.contents.insertText(call.args.text)
      if (call.args.submit === true) {
        step(target, signal, checkWorkbench, true)
        key(target, 'Enter')
      }
      await sleep(20)
      const what = peek.sensitive ? '（敏感字段，内容不回显）' : `${[...call.args.text].length} 个字`
      return {
        text: `已在 ${targetName(peek)} 输入 ${what}${call.args.submit ? '并按回车' : ''}。${note(target)}`,
        tab: state(target),
        dispatched: true,
      }
    },
    async browser_close(call) {
      const target = tabFor(call)
      access.drop(target)
      return { text: `已关闭 ${target.id}。`, dispatched: true }
    },
  }

  return {
    /** Carries out one call; resolves with what goes back to the Host. Never throws. */
    async run(raw) {
      const call = callInput(raw)
      if (!call) return undefined
      if (call.invalid) return { callId: call.callId, ok: false, dispatched: false, error: 'invalid' }
      const stop = new AbortController()
      const revision = access.workbenchRevision()
      // A type operation can have already sent text and still have Enter left to send. Keep the original
      // origin for every input, then accept an authorized navigation only after the final input.
      const mayFollow =
        ['browser_open', 'browser_navigate', 'browser_click', 'browser_select', 'browser_key'].includes(call.tool)
        || (call.tool === 'browser_type' && call.args.submit === true)
      const checkWorkbench = (sent = false, observing = false) => {
        if (stop.signal.aborted) throw new AgentFailure('cancelled', sent)
        if (!access.workbenchVisible() || revision !== access.workbenchRevision())
          throw new AgentFailure(sent ? 'result-unknown' : 'panel-closed', sent)
        const id = running.get(call.callId)?.tabId
        if (id && !ANYWHERE.has(call.tool)) {
          const tab = access.tab(id)
          if (!tab || tab.contents.isDestroyed() || tab.sessionId !== call.sessionId)
            throw new AgentFailure(sent ? 'result-unknown' : 'not-found', sent)
          const url = tab.contents.getURL()
          if (!allowedTarget(call, url)) throw new AgentFailure(sent ? 'result-unknown' : 'not-local', sent)
          if (tab.control === 'person') throw new AgentFailure('taken-over', sent)
          if (observing && sent && mayFollow) {
            // An explicit blank tab is valid. An action cannot follow a redirect into an opaque document.
            if (!url || url === 'about:blank') throw new AgentFailure('result-unknown', true)
          } else if (call.origin !== null && originOf(url) !== call.origin) {
            throw new AgentFailure(sent ? 'result-unknown' : 'origin-changed', sent)
          }
        }
      }
      running.set(call.callId, { stop, tabId: typeof call.args.tabId === 'string' ? call.args.tabId : undefined })
      let release
      try {
        if (call.args.tabId && !ANYWHERE.has(call.tool)) {
          const target = tabFor(call)
          if (!access.workbenchVisible()) throw new AgentFailure('panel-closed')
          target.agentLocalOnly = !call.readsInternet
          release = access.pin(target)
          beginActivity(target, call)
          if (target.parked || target.restoring) {
            if (!(await access.wake(target))) throw new AgentFailure('unavailable')
            checkWorkbench()
            tabFor(call)
          }
        }
        if (PAGE_TOOLS.has(call.tool)) {
          if (['browser_click', 'browser_key', 'browser_select', 'browser_type'].includes(call.tool)) await waitForComposition(stop.signal)
          checkWorkbench()
          if (call.tool !== 'browser_open') present(tabFor(call))
        }
        if (['browser_network', 'browser_console', 'browser_wait', 'browser_find', 'browser_read'].includes(call.tool)) {
          const privacy = await privacyOf(tabFor(call))
          if ((privacy.tainted && call.tool !== 'browser_read') || (privacy.echo && call.tool !== 'browser_read'))
            throw new AgentFailure('private-page')
          checkWorkbench()
        }
        const observing = OBSERVED.has(call.tool) ? tabFor(call) : undefined
        const before = observing
          ? {
              origin: originOf(observing.contents.getURL()),
              console: { log: observing.console, next: observing.console.next },
              network: { log: observing.network, next: observing.network.next },
            }
          : undefined
        const result = await TOOLS[call.tool](call, stop.signal, checkWorkbench)
        const sent = result.dispatched === true
        const checkResult = () => {
          if (!ANYWHERE.has(call.tool)) checkWorkbench(sent, true)
        }
        checkResult()
        const opened = result.opened ?? ''
        const interrupted = () => result.tab && access.tab(result.tab.tabId)?.dialog
        const pending = () => {
          checkResult()
          if (!sent) throw new AgentFailure('dialog-pending')
          return { callId: call.callId, ok: true, dispatched: true, text: opened + '[effects] {"dialog":"pending"}' }
        }
        if (interrupted()) return pending()
        if (observing && before && call.risk !== 'R2') {
          try {
            const effects = await observe(observing, before, stop.signal, checkWorkbench)
            result.text += effects.text
            if (effects.refs) result.refs = effects.refs
          } catch (error) {
            if (interrupted()) return pending()
            if (error instanceof AgentFailure && error.code !== 'timeout') throw error
            result.text += '\n[effects] {"unavailable":true}'
          }
        }
        if (interrupted()) return pending()
        checkResult()
        let text = (result.text ?? '').slice(0, RESULT_TEXT_LIMIT)
        if (result.tab && !ANYWHERE.has(call.tool) && (sent || (result.tab.url && result.tab.url !== 'about:blank'))) {
          const target = access.tab(result.tab.tabId)
          const privacy = await privacyOf(target, text, sent)
          if (
            privacy.tainted
            && (['browser_console', 'browser_network', 'browser_wait', 'browser_find'].includes(call.tool)
              || (call.tool === 'browser_read' && !result.structure))
          )
            throw new AgentFailure('private-page')
          if (privacy.tainted && call.tool === 'browser_screenshot' && !(call.args.confirmSensitive && call.risk === 'R2'))
            throw new AgentFailure('private-page')
          checkResult()
          result.tab = state(target)
          if (privacy.tainted && call.tool !== 'browser_read') {
            text = opened + ACTIVITY_COPY.protected
            delete result.refs
          } else text = privacy.text
        }
        if (stop.signal.aborted) throw new AgentFailure('cancelled', sent)
        return {
          callId: call.callId,
          ok: true,
          dispatched: result.dispatched === true || ACTIONS.has(call.tool),
          text,
          ...(result.tab ? { tab: result.tab } : {}),
          ...(result.refs ? { refs: result.refs } : {}),
          ...(result.image ? { image: result.image } : {}),
        }
      } catch (error) {
        const dispatched = error instanceof AgentFailure ? error.dispatched : ACTIONS.has(call.tool)
        const takenOver = stop.signal.reason === 'taken-over' || (error instanceof AgentFailure && error.code === 'taken-over')
        let code = error instanceof AgentFailure ? error.code : 'failed'
        // Stopped part-way: what reached the page cannot be taken back, so its result is unknown.
        if (takenOver) code = dispatched ? 'result-unknown' : 'taken-over'
        else if (stop.signal.aborted) code = dispatched ? 'result-unknown' : 'cancelled'
        return { callId: call.callId, ok: false, dispatched, error: code }
      } finally {
        release?.()
        finishActivity(call)
        running.delete(call.callId)
      }
    },
    /** The Host stopped a call: waits end, loads stop; the call then settles and says whether it reached the page. */
    cancel(callId) {
      running.get(callId)?.stop.abort('cancelled')
    },
    /** The session ended: its tabs close and its origin grants clear. */
    sessionEnded(sessionId) {
      access.setSessionOrigins?.(sessionId, [])
      for (const item of tabsOf(sessionId)) access.drop(item)
    },
    setSessionOrigins(sessionId, origins) {
      access.setSessionOrigins?.(sessionId, origins)
    },
    /** A turn ended: the person's takeover of the session's tabs ends with it, and the Agent no longer counts as there. */
    turnEnded(sessionId) {
      for (const item of tabsOf(sessionId)) {
        item.touched = false
        if (item.control === 'person' && !item.popup && !item.handoff) {
          item.control = null
          item.refEpoch++
          access.changed(item, true)
        }
      }
    },
    /** What the Host's table and the phone get: never a query. */
    report() {
      return access.tabs().map(item => {
        const facts = access.stateOf(item)
        return {
          tabId: item.id,
          sessionId: item.sessionId,
          title: sharedTitle(item, facts?.title),
          url: sharedUrl(item, facts?.url ?? ''),
          loading: facts?.loading === true,
          control: item.control,
          opener: item.opener,
        }
      })
    },
    stopAll() {
      access.clearAllOrigins?.()
      for (const entry of running.values()) entry.stop.abort('cancelled')
    },
  }
}

function cleanRefs(raw) {
  const refs = {}
  let count = 0
  for (const [key, value] of Object.entries(raw)) {
    if (!REF.test(key) || count >= 2000) continue
    refs[key] = value === true
    count++
  }
  return refs
}

/**
 * main as the browser provider of its own Host: a nonce, a registration signed with the device key, then a stream of
 * calls over host.sock, each answered with its result (a picture first, when it has one). It runs while the main window
 * exists; without it the Host has no provider and calls fail at once. A broken stream is opened again after a pause.
 * @param {object} options
 * @param {(method: string, path: string, body?: unknown, options?: {signal:AbortSignal,timeoutMs:number}) => Promise<{ status: number, json: any }>} options.request
 * @param {(path: string, body: unknown, signal: AbortSignal) => Promise<Response>} options.stream
 * @param {(path: string, data: Uint8Array) => Promise<{ status: number }>} options.putImage
 * @param {(body: Record<string, unknown>) => string} options.sign
 * @param {ReturnType<typeof createAgentRunner>} options.runner
 * @param {(listener: (urgent: boolean) => void) => () => void} options.onTabs
 * @param {(message: string) => void} [options.log]
 */
function createBrowserProvider({ request, stream, putImage, sign, runner, onTabs, log = () => {} }) {
  let active = false
  let session
  let providerId
  let stopTabs
  let reportTimer
  let lastReport = 0

  async function register(signal) {
    const grant = await request('POST', '/link/api/browser-provider/nonce', {})
    if (signal.aborted || grant.status !== 200 || typeof grant.json?.nonce !== 'string') return undefined
    const body = { nonce: grant.json.nonce, purpose: 'browser-provider' }
    const answer = await request('POST', '/link/api/browser-provider/register', { ...body, signature: sign(body) })
    return answer.status === 201 && typeof answer.json?.providerId === 'string' ? answer.json.providerId : undefined
  }

  async function report() {
    reportTimer = undefined
    lastReport = Date.now()
    if (!providerId) return
    await request('POST', '/link/api/browser-provider/tabs', { providerId, tabs: runner.report() }).catch(() => {})
  }

  /** At most one report a second; who acts in a tab goes at once. */
  function scheduleReport(urgent) {
    if (!providerId) return
    if (urgent) {
      clearTimeout(reportTimer)
      void report()
      return
    }
    if (reportTimer !== undefined) return
    reportTimer = setTimeout(() => void report(), Math.max(0, 1000 - (Date.now() - lastReport)))
  }

  async function answer(call) {
    const result = await runner.run(call)
    if (!result) return
    const { image, ...rest } = /** @type {any} */ (result)
    if (image) {
      const put = await putImage(`/link/api/browser-provider/results/${result.callId}/image`, image.data).catch(() => ({ status: 0 }))
      rest.image = put.status === 200
    }
    await request('POST', '/link/api/browser-provider/results', rest).catch(() => log('浏览器调用的结果没有交回 Latch 服务'))
  }

  function handle(event, data) {
    if (event === 'call') void answer(data)
    else if (event === 'cancel' && typeof data?.callId === 'string') runner.cancel(data.callId)
    else if (event === 'session-origins' && typeof data?.sessionId === 'string') runner.setSessionOrigins(data.sessionId, data.origins)
    else if (event === 'session-ended' && typeof data?.sessionId === 'string') runner.sessionEnded(data.sessionId)
    else if (event === 'turn-ended' && typeof data?.sessionId === 'string') runner.turnEnded(data.sessionId)
  }

  /** Reads one stream until it ends. */
  async function read(response, signal) {
    const reader = response.body.getReader()
    const cancel = () => void reader.cancel().catch(() => {})
    signal.addEventListener('abort', cancel, { once: true })
    const decoder = new TextDecoder()
    let buffer = ''
    let heard = Date.now()
    const watchdog = setInterval(() => {
      // Cancel this response to close the upstream socket. The window's signal also covers the next stream.
      if (Date.now() - heard > 45_000) cancel()
    }, 5_000)
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done || signal.aborted) return
        heard = Date.now()
        buffer += decoder.decode(value, { stream: true })
        if (buffer.length > 4 * 1024 * 1024) return
        let end
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, end)
          buffer = buffer.slice(end + 2)
          const name = /^event: (.+)$/mu.exec(block)?.[1]
          const data = /^data: (.*)$/mu.exec(block)?.[1]
          if (!name || data === undefined) continue
          if (name === 'ended') return
          let parsed
          try {
            parsed = JSON.parse(data)
          } catch {
            continue
          }
          handle(name, parsed)
        }
      }
    } finally {
      clearInterval(watchdog)
      signal.removeEventListener('abort', cancel)
      cancel()
    }
  }

  async function loop(current) {
    let pause = 250
    while (active && session === current) {
      try {
        const registered = await register(current.signal)
        if (current.signal.aborted) return
        providerId = registered
        if (providerId) {
          const headerTimeout = new AbortController()
          const headerTimer = setTimeout(() => headerTimeout.abort(), 15_000)
          headerTimer.unref?.()
          let response
          try {
            response = await stream(
              '/link/api/browser-provider/stream',
              { providerId },
              AbortSignal.any([current.signal, headerTimeout.signal]),
            )
          } finally {
            clearTimeout(headerTimer)
          }
          if (!current.signal.aborted && response.status === 200 && response.body) {
            pause = 250
            scheduleReport(true)
            await read(response, current.signal)
          } else await response.body?.cancel().catch(() => {})
        }
      } catch {
        /* The Host is away or restarting: try again after a pause. */
      }
      if (current.signal.aborted) return
      providerId = undefined
      runner.stopAll()
      await sleep(pause, current.signal)
      pause = Math.min(pause * 2, 30_000)
    }
  }

  return {
    async authorize(details) {
      const owner = providerId
      if (!owner || !session || session.signal.aborted) return false
      const response = await request(
        'POST',
        '/link/api/browser-provider/access',
        { providerId: owner, ...details },
        { signal: session.signal, timeoutMs: 10_000 },
      )
      return owner === providerId && response.status === 200 && response.json?.ok === true
    },
    /** Input is always person-to-page. A dedicated authenticated request outlives the workbench confirmation sheet. */
    async exchange(offer, receive, signal) {
      const owner = providerId
      const current = session
      if (!owner || !current) return 'expired'
      const bound = AbortSignal.any([signal, current.signal])
      await report()
      if (bound.aborted || owner !== providerId) return 'expired'
      const answer = await request(
        'POST',
        '/link/api/browser-provider/input',
        { ...offer, providerId: owner },
        { signal: bound, timeoutMs: 95_000 },
      )
      if (bound.aborted || owner !== providerId || answer.status !== 200 || typeof answer.json?.ciphertext !== 'string') return 'expired'
      const result = await receive(answer.json.ciphertext)
      if (owner === providerId)
        await request('POST', '/link/api/browser-provider/input-result', { providerId: owner, handoffId: offer.handoffId, result }).catch(
          () => {},
        )
      return result
    },
    /** Registers and keeps the stream open until `stop`. */
    start() {
      if (active) return
      active = true
      session = new AbortController()
      stopTabs = onTabs(urgent => scheduleReport(urgent))
      void loop(session)
    },
    /** Reconnects at once after Mac sleep/resume instead of waiting out a long retry backoff or half-open stream. */
    reconnect() {
      if (!active) return
      session?.abort()
      providerId = undefined
      runner.stopAll()
      session = new AbortController()
      void loop(session)
    },
    /** The window went away: the stream closes, so the Host has no provider and its calls fail at once. */
    stop() {
      if (!active) return
      active = false
      session?.abort()
      session = undefined
      providerId = undefined
      stopTabs?.()
      clearTimeout(reportTimer)
      reportTimer = undefined
      runner.stopAll()
    },
    /** Test view. */
    state() {
      return { active, registered: providerId !== undefined }
    },
  }
}

module.exports = {
  AGENT_TOOLS,
  AGENT_INPUTS,
  NAMED_KEYS,
  callInput,
  agentWorld,
  readScript,
  findScript,
  targetScript,
  keyboardScript,
  simpleSelector,
  localOrBlank,
  shortUrl,
  createAgentRunner,
  createBrowserProvider,
}

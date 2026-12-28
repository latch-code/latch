import { webcrypto } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createContext, runInContext } from 'node:vm'
import { makeTestTls } from '@latch-code/testkit'
import { Window as HappyWindow } from 'happy-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const { loginPopup, originFileUrl } = require('../src/browser-popup.cjs') as {
  loginPopup(options: object): { createWindow(child: object): EventEmitter }
  originFileUrl: string
}
const { localCertificate, onePage } = require('../src/browser-certificate.cjs') as {
  localCertificate(input: object): boolean
  onePage(grant: object, request: object): boolean
}
const { watchDialogs, answerDialog, dialogInput } = require('../src/browser-dialog.cjs') as {
  watchDialogs(tab: object, options: object): void
  answerDialog(tab: object, answer: object): { ok: boolean }
  dialogInput(input: object): object | undefined
}
const { validStyle, preview } = require('../src/browser-design.cjs') as {
  validStyle(property: string, value: unknown): boolean
  preview(scope: object, handle: string, patch: object): { changes: object[] } | null
}
const { inputHandoff, loginField } = require('../src/browser-input.cjs') as {
  inputHandoff(options: object): {
    start(tab: object, action: string, challenge?: string): Promise<{ ok: boolean; challenge?: string }>
  }
  loginField(field: object, scope: object): string | undefined
}

const ORIGIN = 'https://login.example.org'
const TAB = 'brw_' + 'a'.repeat(22)

afterEach(() => {
  vi.useRealTimers()
})

function popup() {
  vi.useFakeTimers()
  const session = {}
  const tab = { contents: { session }, popup: undefined as PopupWindow | undefined }
  const frame = { url: 'about:blank', origin: 'https://opener.example.org' }
  const page = Object.assign(new EventEmitter(), {
    session,
    mainFrame: frame,
    getURL: () => frame.url,
    focus: vi.fn(),
    isDestroyed: () => false,
    close: vi.fn(),
  })
  const ui = Object.assign(new EventEmitter(), {
    getURL: () => originFileUrl,
    isDestroyed: () => false,
    close: vi.fn(),
    loadFile: vi.fn(async () => {}),
    insertCSS: vi.fn(async (_style: string) => 'sheet'),
    removeInsertedCSS: vi.fn(async () => {}),
  })
  class PopupView {
    webContents: typeof page | typeof ui
    visible = true
    bounds = { y: 0, height: 0 }
    constructor(data: { webContents?: typeof page }) {
      this.webContents = data.webContents ?? ui
    }
    setVisible(visible: boolean) {
      this.visible = visible
    }
    setBounds(bounds: { y: number; height: number }) {
      this.bounds = bounds
    }
  }
  const views: PopupView[] = []
  class PopupWindow extends EventEmitter {
    destroyed = false
    visible = false
    title: string
    contentView = { addChildView: (view: PopupView) => views.push(view) }
    constructor(options: { title: string; show: boolean }) {
      super()
      this.title = options.title
      this.visible = options.show
    }
    getContentSize() {
      return [420, 500]
    }
    isDestroyed() {
      return this.destroyed
    }
    isVisible() {
      return this.visible
    }
    setTitle(text: string) {
      this.title = text
    }
    show() {
      this.visible = true
    }
    destroy() {
      this.destroyed = true
      this.emit('closed')
    }
  }
  const child = loginPopup({
    tab,
    origin: ORIGIN,
    BaseWindow: PopupWindow,
    WebContentsView: PopupView,
    bind: vi.fn(),
    allow: (address: string) => new URL(address).protocol === 'https:',
  }).createWindow({ webContents: page })
  expect(child).toBe(page)
  const window = tab.popup!
  const start = (url: string) => page.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false, url })
  const commit = (origin: string) => {
    frame.origin = origin
    frame.url = origin + '/login?next=test'
    page.emit('did-navigate', {}, frame.url, 200)
  }
  return { window, tab, page, ui, frame, view: views[0]!, bar: views[1]!, start, commit }
}

describe('login popup trust indicator', () => {
  it.each(['did-fail-load', 'did-fail-provisional-load'])(
    'keeps the initial document hidden and closes on %s, including aborts',
    async event => {
      const { window, view, bar, ui, page, tab } = popup()
      await vi.advanceTimersByTimeAsync(100)
      expect(window.visible).toBe(false)
      expect(window.title).toBe('')
      expect(view.visible || bar.visible).toBe(false)
      expect(ui.insertCSS).not.toHaveBeenCalled()
      page.emit(event, {}, -3, 'cancelled', ORIGIN, false)
      expect(window.destroyed).toBe(false)
      page.emit(event, {}, -3, 'cancelled', ORIGIN, true)
      expect(window.destroyed).toBe(true)
      expect(page.close).toHaveBeenCalledOnce()
      expect(tab.popup).toBeUndefined()
    },
  )

  it('never presents a stalled or no-content navigation', async () => {
    const stalled = popup()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(stalled.window.destroyed).toBe(true)
    expect(stalled.window.visible).toBe(false)
    const empty = popup()
    empty.page.emit('did-navigate', {}, ORIGIN, 204)
    expect(empty.window.destroyed).toBe(true)
    expect(empty.window.visible).toBe(false)
  })

  it('shows only committed origins, hiding both layers until the new strip is ready and wrapping long hosts', async () => {
    const { window, view, bar, ui, page, start, commit } = popup()
    const redirected = 'https://id.example.org'
    start(ORIGIN)
    commit(redirected)
    await vi.advanceTimersByTimeAsync(0)
    expect(window.title).toBe(redirected)
    expect(window.visible && view.visible && bar.visible).toBe(true)
    expect(bar.bounds.height).toBe(34)
    expect(ui.insertCSS).toHaveBeenLastCalledWith('body::before { content: "' + redirected + '" }')
    const long = ORIGIN + '.' + 'app.'.repeat(25) + 'example.net'
    start(long)
    expect(view.visible || bar.visible).toBe(false)
    expect(window.title).toBe('')
    commit(long)
    await vi.advanceTimersByTimeAsync(0)
    expect(ui.insertCSS).toHaveBeenLastCalledWith('body::before { content: "' + long + '" }')
    expect(bar.bounds.height).toBeGreaterThan(34)
    expect(view.bounds.y).toBe(bar.bounds.height)
    expect(view.visible && bar.visible).toBe(true)
    const preventDefault = vi.fn()
    page.emit('page-title-updated', { preventDefault }, 'Page title')
    expect(preventDefault).toHaveBeenCalledOnce()
    start('http://not-allowed.example.org')
    expect(window.destroyed).toBe(true)
  })

  it('discards an earlier commit during an asynchronous strip update and refuses an opaque frame', async () => {
    const { start, commit, window, view, frame, ui } = popup()
    let release!: (key: string) => void
    ui.insertCSS.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          release = resolve
        }),
    )
    commit(ORIGIN)
    await vi.advanceTimersByTimeAsync(0)
    const next = 'https://id.example.org'
    start(next)
    release('previous')
    await vi.advanceTimersByTimeAsync(0)
    expect(view.visible || window.visible).toBe(false)
    commit(next)
    frame.origin = 'null'
    await vi.advanceTimersByTimeAsync(0)
    expect(window.destroyed).toBe(true)
    expect(window.visible).toBe(false)
  })
})

it('pins a matching loopback certificate to one exact typed GET, never another host, fingerprint or navigation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'latch-preview-cert-'))
  try {
    const { ca, hostname } = await makeTestTls(dir)
    const url = new URL('https://' + hostname + ':5173/test')
    const contents = {}
    type Grant = { origin: string; url: string; fingerprint: string; until: number }
    const tab = { contents, typedUrl: url.href, certificate: undefined as Grant | undefined }
    const attempt = { contents, url, tab, error: 'net::ERR_CERT_AUTHORITY_INVALID', certificate: { data: ca }, main: true, eligible: true }
    for (const patch of [
      { eligible: false },
      { main: false },
      { url: new URL('https://localhost:5173/test') },
      { contents: {} },
      { error: 'net::ERR_CERT_DATE_INVALID' },
    ]) {
      expect(localCertificate({ ...attempt, ...patch })).toBe(false)
      expect(tab.certificate).toBeUndefined()
    }
    expect(localCertificate(attempt)).toBe(false)
    expect(tab.certificate).toMatchObject({ origin: url.origin, url: url.href, fingerprint: expect.stringMatching(/^[A-F0-9:]{95}$/u) })
    const grant = tab.certificate!
    const check = (exception: Grant, main = true) => localCertificate({ ...attempt, tab: { ...tab, exception }, main })
    expect(check({ ...grant, fingerprint: 'wrong' })).toBe(false)
    expect(check({ ...grant, until: 0 })).toBe(false)
    expect(check(grant, false)).toBe(false)
    const request = { url: url.href, method: 'GET', resourceType: 'mainFrame' }
    expect(onePage(grant, { ...request, resourceType: 'script' })).toBe(false)
    expect(onePage({ ...grant, until: 0 }, request)).toBe(false)
    expect(onePage(grant, { ...request, method: 'POST' })).toBe(false)
    expect(onePage(grant, { ...request, url: url.href + '/other' })).toBe(false)
    expect(onePage(grant, request)).toBe(true)
    expect(check(grant)).toBe(true)
    expect(check(grant, false)).toBe(true)
    expect(check(grant)).toBe(false)
    expect(onePage(grant, request)).toBe(false)
    expect(onePage(grant, { ...request, resourceType: 'script' })).toBe(true)
    expect(onePage(grant, { ...request, resourceType: 'script', url: ORIGIN })).toBe(false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

describe('page dialogs', () => {
  function setup() {
    vi.useFakeTimers()
    const frame = { url: ORIGIN + '/', origin: ORIGIN }
    const ipc = new EventEmitter()
    const contents = { mainFrame: frame, getURL: () => ORIGIN + '/', isDestroyed: () => false, ipc }
    const tab = { contents, bounds: {}, occluded: false, mini: false, dialog: undefined as { info: { id: string } } | undefined }
    const allowed = vi.fn(() => true)
    const mark = vi.fn()
    watchDialogs(tab, { allowed, mark, changed: vi.fn(), clean: (text: string) => text })
    const send = (senderFrame = frame) => {
      const event = { sender: contents, senderFrame, returnValue: undefined as unknown }
      ipc.emit('latch:guest-dialog', event, 'prompt', 'Name')
      return event
    }
    return { tab, frame, mark, allowed, send }
  }

  it('rejects subframes, missing gestures, overlapping requests and stale or covered responses', () => {
    const { tab, frame, mark, allowed, send } = setup()
    expect(send({ ...frame }).returnValue).toBe(false)
    allowed.mockReturnValueOnce(false)
    expect(send().returnValue).toBe(false)
    const first = send()
    expect(send().returnValue).toBe(false)
    expect(tab.dialog?.info).toMatchObject({ kind: 'prompt', origin: ORIGIN, message: 'Name' })
    const answer = { tabId: TAB, id: tab.dialog!.info.id, text: 'Sample', accept: true }
    expect(dialogInput(answer)).toEqual(answer)
    expect(dialogInput({ ...answer, accept: false })).toBeUndefined()
    expect(dialogInput({ ...answer, text: 'a'.repeat(513) })).toBeUndefined()
    expect(answerDialog(tab, { ...answer, id: 'old' }).ok).toBe(false)
    tab.occluded = true
    expect(answerDialog(tab, answer).ok).toBe(false)
    tab.occluded = false
    expect(answerDialog(tab, answer).ok).toBe(true)
    expect(first.returnValue).toBe('Sample')
    expect(mark).toHaveBeenCalledOnce()
    expect(answerDialog(tab, answer).ok).toBe(false)
  })

  it('cancels when the frame changes or the user does not respond', () => {
    const { tab, frame, mark, send } = setup()
    const waiting = send()
    vi.advanceTimersByTime(45_000)
    expect(waiting.returnValue).toBeNull()
    const stale = send()
    tab.contents.mainFrame = { ...frame }
    expect(answerDialog(tab, { id: tab.dialog!.info.id, text: 'Sample', accept: true }).ok).toBe(false)
    expect(stale.returnValue).toBeNull()
    expect(mark).not.toHaveBeenCalled()
  })
})

describe('input handoff', () => {
  it.each([
    [{ name: 'user_name' }, 'username'],
    [{ 'aria-label': '账号' }, 'username'],
    [{ id: 'otp', autocomplete: 'off' }, 'code'],
    [{ placeholder: 'Verification code' }, 'code'],
    [{ type: 'tel', autocomplete: 'one-time-code' }, 'code'],
    [{ type: 'password' }, 'password'],
    [{ type: 'hidden', name: 'otp' }, undefined],
    [{ name: 'code' }, undefined],
    [{ id: 'otp', name: 'username' }, undefined],
    [{ type: 'email', name: 'otp' }, undefined],
    [{ autocomplete: 'cc-number', name: 'otp' }, undefined],
  ] as const)('classifies explicit, inferred and ambiguous input purposes for %o', (attributes, expected) => {
    class Element {
      getAttribute(key: string) {
        return Reflect.get(attributes, key) ?? null
      }
    }
    expect(loginField(new Element(), { Element })).toBe(expected)
  })

  // Evaluate the actual isolated-world script against a minimal input and the platform's Web Crypto implementation.
  function setup() {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const location = new URL(ORIGIN + '/login')
    const mark = vi.fn()
    class Field extends EventTarget {
      isConnected = true
      maxLength = 64
      text = ''
      get value() {
        return this.text
      }
      set value(text: string) {
        this.text = text
      }
      getAttribute(key: string) {
        return key === 'name' ? 'otp' : null
      }
      getBoundingClientRect() {
        return { x: 0, y: 0, width: 100, height: 40 }
      }
      getRootNode(): object {
        return doc
      }
      matches() {
        return false
      }
      closest() {
        return null
      }
    }
    class Page {
      selected = new Field()
      get activeElement() {
        return this.selected
      }
      elementFromPoint() {
        return this.selected
      }
    }
    const doc = new Page()
    const seen = new WeakSet()
    const scope = createContext({
      location,
      isSecureContext: true,
      document: doc,
      Document: Page,
      HTMLInputElement: Field,
      Element: Field,
      getComputedStyle: () => ({ opacity: '1', visibility: 'visible' }),
      EventTarget,
      InputEvent: Event,
      crypto: webcrypto,
      atob,
      btoa,
      TextEncoder,
      TextDecoder,
      Date,
      Uint8Array,
      __latchPrivacy: { mark },
      __latchAgentSensitive: seen,
    })
    const tab = {
      id: TAB,
      sessionId: 'session',
      bounds: {},
      control: 'person',
      mini: false,
      occluded: false,
      documentEpoch: 1,
      contents: {
        isLoading: () => false,
        isDestroyed: () => false,
        getURL: () => location.href,
        executeJavaScriptInIsolatedWorld: (_world: number, scripts: { code: string }[]) => runInContext(scripts[0]!.code, scope),
      },
    }
    type Offer = { handoffId: string; field: string; publicKey: string; origin: string; expiresAt: number }
    type Receive = (ciphertext: string) => Promise<string>
    const exchange = vi.fn((_offer: Offer, _receive: Receive, _signal: AbortSignal) => new Promise<never>(() => {}))
    const control = inputHandoff({
      world: 1037,
      execute: (promise: Promise<unknown>) => promise,
      exchange,
      changed: vi.fn(),
      personActed: vi.fn(),
      inspect: vi.fn(),
      canOffer: (url: string) => new URL(url).origin === ORIGIN,
    })
    return { control, tab, doc, seen, mark, exchange, location, Field }
  }

  it('starts 90 seconds on consent and fills the confirmed input exactly once with the bound encrypted value', async () => {
    const { control, tab, doc, seen, mark, exchange } = setup()
    const target = doc.activeElement
    const onInput = vi.fn()
    target.addEventListener('input', onInput)
    const bind = await control.start(tab, 'bind')
    expect(bind).toMatchObject({ ok: true, field: 'code', origin: ORIGIN })
    vi.advanceTimersByTime(95_000)
    expect(await control.start(tab, 'open', 'wrong challenge')).toMatchObject({ ok: false })
    expect(exchange).not.toHaveBeenCalled()
    const start = Date.now()
    expect(await control.start(tab, 'open', bind.challenge)).toMatchObject({ ok: true })
    const [offer, receive, signal] = exchange.mock.calls[0]!
    expect(offer.expiresAt).toBe(start + 90_000)
    vi.advanceTimersByTime(89_000)
    const key = await webcrypto.subtle.importKey(
      'spki',
      Buffer.from(offer.publicKey, 'base64'),
      { name: 'RSA-OAEP', hash: 'SHA-256' },
      false,
      ['encrypt'],
    )
    const label = new TextEncoder().encode(JSON.stringify([offer.handoffId, offer.origin, offer.field]))
    const bytes = await webcrypto.subtle.encrypt({ name: 'RSA-OAEP', label }, key, new TextEncoder().encode('123456'))
    const ciphertext = Buffer.from(bytes).toString('base64')
    expect(await receive(ciphertext)).toBe('filled')
    expect(await receive(ciphertext)).toBe('stale')
    expect(target.value).toBe('123456')
    expect(seen.has(target)).toBe(true)
    expect(mark).toHaveBeenCalledOnce()
    expect(onInput).toHaveBeenCalledOnce()
    vi.advanceTimersByTime(1_000)
    expect(signal.aborted).toBe(true)
  })

  it('refuses hidden panels, changed fields, nonempty targets and same-site navigations before granting access', async () => {
    const { control, tab, doc, exchange, location, Field } = setup()
    tab.mini = true
    expect((await control.start(tab, 'bind')).ok).toBe(false)
    tab.mini = false
    const first = await control.start(tab, 'bind')
    expect(first.ok).toBe(true)
    doc.selected = new Field()
    expect((await control.start(tab, 'open', first.challenge)).ok).toBe(false)
    doc.selected.value = 'already typed'
    expect((await control.start(tab, 'bind')).ok).toBe(false)
    doc.selected.value = ''
    const second = await control.start(tab, 'bind')
    expect(second.ok).toBe(true)
    location.pathname = '/another'
    expect((await control.start(tab, 'open', second.challenge)).ok).toBe(false)
    await control.start(tab, 'cancel')
    expect(exchange).not.toHaveBeenCalled()
  })
})

describe('live element styles', () => {
  it('allows only bounded pixel values and fixed RGB colors', () => {
    expect(validStyle('font-size', '6px')).toBe(true)
    expect(validStyle('gap', '128px')).toBe(true)
    expect(validStyle('color', '#1a2b3c')).toBe(true)
    for (const [prop, value] of [
      ['font-size', '5px'],
      ['padding', '129px'],
      ['color', 'var(--site)'],
      ['color', 'url(/)'],
      ['display', 'none'],
    ] as const) {
      expect(validStyle(prop, value)).toBe(false)
    }
  })

  it('requires a live, non-sensitive element and restores only the styles still owned by this handle', async () => {
    const window = new HappyWindow()
    try {
      const button = window.document.createElement('button')
      window.document.body.append(button)
      button.style.setProperty('font-size', '14px')
      const target = new WeakRef(button)
      const sensitive = vi.fn(() => false)
      const scope = {
        HTMLElement: window.HTMLElement,
        getComputedStyle: window.getComputedStyle.bind(window),
        __latchDesign: new Map([
          ['one', { target }],
          ['two', { target }],
        ]),
        __latchPrivacy: { sensitive },
      }
      const patch = { 'font-size': '16px' }
      expect(preview(scope, 'missing', patch)).toBeNull()
      sensitive.mockReturnValueOnce(true)
      expect(preview(scope, 'one', patch)).toBeNull()
      expect(button.style.fontSize).toBe('14px')
      expect(preview(scope, 'one', patch)?.changes).toEqual([{ property: 'font-size', previousValue: '14px', value: '16px' }])
      expect(button.style.getPropertyPriority('font-size')).toBe('important')
      expect(preview(scope, 'two', patch)).toBeNull()
      preview(scope, 'one', {})
      expect(button.style.fontSize).toBe('14px')
      expect(button.style.getPropertyPriority('font-size')).toBe('')
      preview(scope, 'two', patch)
      button.style.fontSize = '22px'
      preview(scope, 'two', {})
      expect(button.style.fontSize).toBe('22px')
      button.remove()
      expect(preview(scope, 'one', patch)).toBeNull()
    } finally {
      await window.happyDOM.close()
    }
  })
})

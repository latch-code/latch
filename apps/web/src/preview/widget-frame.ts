import { isFrameCommand } from './types.ts'

/**
 * Isolated opaque-origin sandbox runtime for inline Generative UI widgets (`latch-widget`) and SEP-1865 MCP App views.
 * Bundled only into `preview-frame/widget.html`, never imported by the main application.
 */
const nonce = new URLSearchParams(location.hash.slice(1)).get('nonce')
let port: MessagePort | undefined
let settled = false
let blocked = 0
let lastHeight = 0
let resizeRaf = 0
let currentTheme: 'light' | 'dark' = 'light'

const send = (value: unknown) => port?.postMessage(value)

// Strip network and side-channel primitives before any untrusted script runs.
for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'WebSocket', 'EventSource']) {
  Reflect.deleteProperty(globalThis, name)
}
try {
  if ('sendBeacon' in navigator) Reflect.deleteProperty(navigator, 'sendBeacon')
} catch {
  /* Navigator property may be non-configurable. */
}

document.addEventListener('securitypolicyviolation', event => {
  if (!event.blockedURI || ['inline', 'eval'].includes(event.blockedURI)) return
  blocked++
  send({ type: 'html', blocked: Math.min(blocked, 100_000), ...(settled ? { settled: true } : {}) })
})

const ALLOWED_EXPORT_MIMES = new Set([
  'image/png',
  'image/svg+xml',
  'image/jpeg',
  'image/webp',
  'text/plain',
  'text/csv',
  'application/json',
])

const MAX_EXPORT_DATA_URL = 6_000_000

function sanitizeExportFilename(raw: string | null, mimeType: string): string {
  const ext =
    mimeType === 'image/png'
      ? 'png'
      : mimeType === 'image/svg+xml'
        ? 'svg'
        : mimeType === 'image/jpeg'
          ? 'jpg'
          : mimeType === 'image/webp'
            ? 'webp'
            : mimeType === 'text/csv'
              ? 'csv'
              : mimeType === 'application/json'
                ? 'json'
                : 'txt'
  const cleaned = (raw ?? '')
    .trim()
    .replaceAll('..', '')
    .replace(/[^A-Za-z0-9._\u4e00-\u9fff -]/gu, '_')
    .slice(0, 110)
    .trim()
  return cleaned || `latch-export.${ext}`
}

const trackedBlobs = new Map<string, Blob>()
const MAX_TRACKED_BLOBS = 32

function handleAnchorDownload(anchor: HTMLAnchorElement): boolean {
  if (!anchor.hasAttribute('download') || !hasUserActivation()) return false
  const href = (anchor.getAttribute('href') ?? '').trim()
  if (!href) return false
  if (href.startsWith('data:')) {
    const match = /^data:([A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+)(?:;[^,]*)?,/iu.exec(href)
    const mimeType = match?.[1]?.toLowerCase()
    if (!mimeType || !ALLOWED_EXPORT_MIMES.has(mimeType) || href.length > MAX_EXPORT_DATA_URL) return true
    send({
      type: 'widget-download',
      filename: sanitizeExportFilename(anchor.getAttribute('download'), mimeType),
      mimeType,
      dataUrl: href,
    })
    return true
  }
  if (href.startsWith('blob:')) {
    const blob = trackedBlobs.get(href)
    if (!blob) return true
    const downloadName = anchor.getAttribute('download')
    const mimeType = (blob.type || 'text/plain').split(';')[0]!.trim().toLowerCase()
    if (!ALLOWED_EXPORT_MIMES.has(mimeType) || blob.size > 4_200_000) return true
    const reader = new FileReader()
    reader.onload = () => {
      const dataUrl = typeof reader.result === 'string' ? reader.result : ''
      if (!dataUrl || dataUrl.length > MAX_EXPORT_DATA_URL) return
      send({
        type: 'widget-download',
        filename: sanitizeExportFilename(downloadName, mimeType),
        mimeType,
        dataUrl,
      })
    }
    reader.readAsDataURL(blob)
    return true
  }
  return false
}

document.addEventListener(
  'click',
  event => {
    const anchor = event.target instanceof Element ? event.target.closest('a') : null
    if (!anchor) return
    event.preventDefault()
    if (anchor instanceof HTMLAnchorElement && handleAnchorDownload(anchor)) return
    if (!event.isTrusted) return
    const href = anchor.getAttribute('href') ?? anchor.getAttribute('xlink:href') ?? ''
    if (href.startsWith('#')) {
      try {
        document.getElementById(decodeURIComponent(href.slice(1)))?.scrollIntoView()
      } catch {
        /* Invalid fragment. */
      }
    } else if (/^https:\/\//u.test(href) && href.length <= 4096) {
      send({ type: 'link', href })
    }
  },
  true,
)
for (const name of ['submit', 'drop', 'dragover']) document.addEventListener(name, event => event.preventDefault(), true)

const ALLOWED_TOKENS = new Set([
  '--canvas',
  '--sunken',
  '--raised',
  '--card',
  '--ink',
  '--ink-2',
  '--muted',
  '--faint',
  '--line',
  '--line-strong',
  '--accent',
  '--accent-ink',
  '--accent-soft',
  '--on-accent',
  '--amber',
  '--red',
  '--green',
  '--chart-1',
  '--chart-2',
  '--chart-3',
  '--chart-4',
  '--font',
  '--mono',
])

const SAFE_TOKEN_VALUE = /^[#A-Za-z0-9_.,()%\s/"'-]{1,240}$/u

function applyTheme(theme: 'light' | 'dark', tokens?: Record<string, string>) {
  const changed = currentTheme !== theme
  currentTheme = theme
  document.documentElement.dataset.theme = theme
  if (tokens) {
    for (const [key, value] of Object.entries(tokens)) {
      if (ALLOWED_TOKENS.has(key) && typeof value === 'string' && SAFE_TOKEN_VALUE.test(value)) {
        document.documentElement.style.setProperty(key, value)
      }
    }
  }
  if (changed && settled) {
    window.postMessage(
      {
        jsonrpc: '2.0',
        method: 'ui/notifications/host-context-changed',
        params: { theme },
      },
      '*',
    )
  }
}

function reportHeight(forced?: number) {
  let measured = 0
  if (typeof forced === 'number' && Number.isFinite(forced)) {
    measured = forced
  } else if (document.body) {
    // Measure body content height without clamping to the iframe's current viewport height so widgets both grow and shrink.
    const bodyRect = document.body.getBoundingClientRect().height
    measured = Math.max(document.body.scrollHeight, bodyRect)
  }
  const px = Math.max(120, Math.min(720, Math.ceil(measured)))
  if (px === lastHeight) return
  lastHeight = px
  send({ type: 'widget-height', px })
}

function scheduleHeight() {
  if (resizeRaf) return
  resizeRaf = requestAnimationFrame(() => {
    resizeRaf = 0
    reportHeight()
  })
}

// Ephemeral in-memory storage shims so scripts inside an opaque origin do not throw SecurityError.
function createMemoryStorage(): Storage {
  const store = new Map<string, string>()
  let chars = 0
  const methods: Record<string, unknown> = {
    get length() {
      return store.size
    },
    key(index: number) {
      if (!Number.isFinite(index) || index < 0) return null
      return [...store.keys()][Math.trunc(index)] ?? null
    },
    getItem(key: string) {
      const k = String(key)
      return store.has(k) ? store.get(k)! : null
    },
    setItem(key: string, value: string) {
      const k = String(key)
      const v = String(value)
      const prev = store.get(k)
      const nextChars = chars - (prev ? k.length + prev.length : 0) + k.length + v.length
      if ((!store.has(k) && store.size >= 500) || nextChars > 1_000_000) {
        throw new DOMException('Quota exceeded', 'QuotaExceededError')
      }
      store.set(k, v)
      chars = nextChars
    },
    removeItem(key: string) {
      const k = String(key)
      const prev = store.get(k)
      if (prev === undefined) return
      chars -= k.length + prev.length
      store.delete(k)
    },
    clear() {
      store.clear()
      chars = 0
    },
  }
  return new Proxy(methods as unknown as Storage, {
    get(target, prop, receiver) {
      if (typeof prop === 'symbol' || prop in target) return Reflect.get(target, prop, receiver)
      return store.get(prop)
    },
    set(target, prop, value) {
      if (typeof prop === 'symbol' || prop in target) return false
      ;(target as unknown as { setItem(k: string, v: string): void }).setItem(prop, String(value))
      return true
    },
    deleteProperty(target, prop) {
      if (typeof prop === 'symbol' || prop in target) return false
      ;(target as unknown as { removeItem(k: string): void }).removeItem(prop)
      return true
    },
  })
}

const MAX_COOKIES = 100

function installSandboxShims() {
  for (const name of ['localStorage', 'sessionStorage'] as const) {
    try {
      void globalThis[name]
    } catch {
      try {
        Object.defineProperty(globalThis, name, { configurable: true, enumerable: true, value: createMemoryStorage() })
      } catch {
        /* Disallowed by browser. */
      }
    }
  }
  try {
    void document.cookie
  } catch {
    try {
      const jar = new Map<string, string>()
      Object.defineProperty(document, 'cookie', {
        configurable: true,
        get: () => [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; '),
        set: (raw: string) => {
          const parts = String(raw).split(';')
          const pair = parts[0]?.trim()
          if (!pair) return
          const eq = pair.indexOf('=')
          const key = (eq === -1 ? '' : pair.slice(0, eq)).trim()
          const value = (eq === -1 ? pair : pair.slice(eq + 1)).trim()
          const expired = parts.slice(1).some(attr => {
            const trimmed = attr.trim()
            if (/^max-age\s*=\s*(?:0|-)/iu.test(trimmed)) return true
            const expires = /^expires\s*=\s*(.+)$/iu.exec(trimmed)
            if (!expires) return false
            const time = Date.parse(expires[1]!)
            return Number.isFinite(time) && time <= Date.now()
          })
          if (expired) {
            jar.delete(key)
            return
          }
          if (!jar.has(key) && jar.size >= MAX_COOKIES) return
          jar.set(key, value)
        },
      })
    } catch {
      /* Disallowed by browser. */
    }
  }
  for (const method of ['replaceState', 'pushState'] as const) {
    const original = history[method]
    if (typeof original !== 'function') continue
    history[method] = function (state: unknown, unused: string, url?: string | URL | null) {
      try {
        return url === undefined ? original.call(this, state, unused) : original.call(this, state, unused, url)
      } catch (error) {
        if (error instanceof DOMException && error.name === 'SecurityError' && url !== undefined) {
          try {
            return original.call(this, state, unused)
          } catch {
            return undefined
          }
        }
        throw error
      }
    }
  }
  // Track Blob URLs created inside the sandbox so `<a download>` works under `connect-src 'none'` without `fetch()`.
  const nativeCreateObjectURL = URL.createObjectURL.bind(URL)
  const nativeRevokeObjectURL = URL.revokeObjectURL.bind(URL)
  URL.createObjectURL = (obj: Blob | MediaSource) => {
    const url = nativeCreateObjectURL(obj)
    if (obj instanceof Blob) {
      trackedBlobs.delete(url)
      trackedBlobs.set(url, obj)
      while (trackedBlobs.size > MAX_TRACKED_BLOBS) {
        const oldest = trackedBlobs.keys().next().value
        if (oldest === undefined) break
        trackedBlobs.delete(oldest)
      }
    }
    return url
  }
  URL.revokeObjectURL = (url: string) => {
    trackedBlobs.delete(url)
    nativeRevokeObjectURL(url)
  }
  // Detached `<a download>` anchors (e.g. canvas PNG export) never reach document click listeners.
  const nativeAnchorClick = HTMLAnchorElement.prototype.click
  HTMLAnchorElement.prototype.click = function () {
    if (this.hasAttribute('download') && handleAnchorDownload(this)) return
    return nativeAnchorClick.call(this)
  }
  // Prevent untrusted widget scripts from calling document open/write which would clear the frame and fire a second load.
  for (const name of ['open', 'write', 'writeln'] as const) {
    try {
      Object.defineProperty(document, name, {
        configurable: true,
        value: name === 'open' ? () => document : () => {},
      })
    } catch {
      /* Disallowed by browser. */
    }
  }
}

/**
 * Offline micro-runtime (`window.latchUi`) for widgets: numeric formatting and pure DOM/SVG chart helpers using Latch's
 * monochrome + semantic chart palette so models need zero external CDNs.
 */
function installLatchUiHelpers() {
  const SVG_NS = 'http://www.w3.org/2000/svg'
  const SAFE_COLOR = /^(?:var\(--[a-z0-9-]+\)|#[0-9a-fA-F]{3,8}|[a-zA-Z]{3,20})$/u
  const helpers = Object.freeze({
    fmt(value: unknown, digits?: number): string {
      const n = Number(value)
      if (!Number.isFinite(n)) return '—'
      if (typeof digits === 'number' && Number.isInteger(digits) && digits >= 0 && digits <= 6) {
        return n.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits })
      }
      return Number.isInteger(n) ? n.toLocaleString() : Number(n.toFixed(2)).toLocaleString()
    },
    clamp(value: unknown, min: number, max: number): number {
      const n = Number(value)
      if (!Number.isFinite(n)) return min
      return Math.min(max, Math.max(min, n))
    },
    sparkline(target: unknown, values: unknown, opts?: { height?: number; color?: string }) {
      if (!(target instanceof Element) || !Array.isArray(values)) return
      const nums = values.map(Number).filter(Number.isFinite)
      if (nums.length === 0) {
        target.replaceChildren()
        return
      }
      const w = 320
      const h = typeof opts?.height === 'number' && Number.isFinite(opts.height) ? Math.max(36, Math.min(240, opts.height)) : 64
      const stroke = typeof opts?.color === 'string' && SAFE_COLOR.test(opts.color) ? opts.color : 'var(--chart-1, #2c5ad6)'
      const min = Math.min(...nums)
      const max = Math.max(...nums)
      const range = max - min || 1
      const pad = 4
      const pts = nums.map((v, i) => {
        const x = pad + (nums.length <= 1 ? (w - pad * 2) / 2 : (i / (nums.length - 1)) * (w - pad * 2))
        const y = pad + (h - pad * 2) - ((v - min) / range) * (h - pad * 2)
        return `${x.toFixed(1)},${y.toFixed(1)}`
      })
      const svg = document.createElementNS(SVG_NS, 'svg')
      svg.setAttribute('viewBox', `0 0 ${w} ${h}`)
      svg.setAttribute('style', 'width:100%;height:auto;display:block;')
      const line = document.createElementNS(SVG_NS, 'polyline')
      line.setAttribute('fill', 'none')
      line.setAttribute('stroke', stroke)
      line.setAttribute('stroke-width', '2')
      line.setAttribute('stroke-linecap', 'round')
      line.setAttribute('stroke-linejoin', 'round')
      line.setAttribute('points', pts.join(' '))
      svg.appendChild(line)
      target.replaceChildren(svg)
    },
    bars(target: unknown, items: unknown) {
      if (!(target instanceof Element) || !Array.isArray(items)) return
      const rows = items
        .filter((it): it is { label?: unknown; value?: unknown; detail?: unknown } => Boolean(it) && typeof it === 'object')
        .slice(0, 30)
      const maxVal = Math.max(1, ...rows.map(r => Math.max(0, Number(r.value) || 0)))
      const wrap = document.createElement('div')
      wrap.className = 'stack'
      for (const [idx, row] of rows.entries()) {
        const val = Math.max(0, Number(row.value) || 0)
        const pct = Math.min(100, (val / maxVal) * 100)
        const item = document.createElement('div')
        item.style.display = 'flex'
        item.style.flexDirection = 'column'
        item.style.gap = '4px'
        const head = document.createElement('div')
        head.className = 'row'
        head.style.justifyContent = 'space-between'
        const lbl = document.createElement('span')
        lbl.textContent = String(row.label ?? '')
        const fig = document.createElement('span')
        fig.className = 'mono muted'
        fig.textContent = row.detail !== undefined ? `${helpers.fmt(val)} · ${String(row.detail)}` : helpers.fmt(val)
        head.append(lbl, fig)
        const track = document.createElement('div')
        track.style.height = '8px'
        track.style.borderRadius = '999px'
        track.style.background = 'var(--sunken, #f3f3f6)'
        track.style.overflow = 'hidden'
        const fill = document.createElement('div')
        fill.style.height = '100%'
        fill.style.width = `${pct.toFixed(1)}%`
        fill.style.background = `var(--chart-${(idx % 4) + 1}, var(--accent, #2c5ad6))`
        fill.style.borderRadius = '999px'
        track.appendChild(fill)
        item.append(head, track)
        wrap.appendChild(item)
      }
      target.replaceChildren(wrap)
    },
  })
  Object.defineProperty(globalThis, 'latchUi', { value: helpers, writable: false, configurable: false })
}

const pendingMcp = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()
let mcpSeq = 0

function hasUserActivation(): boolean {
  const ua = (navigator as Navigator & { userActivation?: { isActive?: boolean } }).userActivation
  return ua ? ua.isActive === true : true
}

function extractRpcText(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (content && typeof content === 'object' && !Array.isArray(content)) {
    const text = (content as { text?: unknown }).text
    return typeof text === 'string' ? text.trim() : ''
  }
  if (Array.isArray(content)) {
    return content
      .map(block =>
        block && typeof block === 'object' && typeof (block as { text?: unknown }).text === 'string'
          ? (block as { text: string }).text
          : '',
      )
      .filter(Boolean)
      .join('\n')
      .trim()
  }
  return ''
}

function installWidgetBridge(mcpInitial?: { toolName: string; output?: string }) {
  const bridge = Object.freeze({
    fillPrompt(prompt: unknown) {
      if (!hasUserActivation() || typeof prompt !== 'string' || !prompt.trim() || prompt.length > 4000) return false
      send({ type: 'widget-action', kind: 'fill-prompt', text: prompt.trim() })
      return true
    },
    sendPrompt(prompt: unknown) {
      if (!hasUserActivation() || typeof prompt !== 'string' || !prompt.trim() || prompt.length > 4000) return false
      send({ type: 'widget-action', kind: 'send-prompt', text: prompt.trim() })
      return true
    },
    copyText(text: unknown) {
      if (!hasUserActivation() || typeof text !== 'string' || !text.length || text.length > 16000) return false
      send({ type: 'widget-action', kind: 'copy', text })
      return true
    },
    setContext(summary: unknown) {
      if (typeof summary !== 'string') return false
      send({ type: 'widget-context', summary: summary.trim().slice(0, 2000) })
      return true
    },
    setHeight(px: unknown) {
      if (typeof px === 'number' && Number.isFinite(px)) reportHeight(px)
    },
    callMcpTool(tool: unknown, args?: unknown): Promise<{ text: string; isError?: boolean }> {
      if (!hasUserActivation() || typeof tool !== 'string' || !/^[A-Za-z0-9_.:/-]{1,128}$/u.test(tool)) {
        return Promise.reject(new Error('invalid-call'))
      }
      const id = `m${++mcpSeq}`
      let payload = '{}'
      try {
        payload = JSON.stringify(args && typeof args === 'object' && !Array.isArray(args) ? args : {})
      } catch {
        return Promise.reject(new Error('invalid-arguments'))
      }
      if (payload.length > 32_768) return Promise.reject(new Error('arguments-too-large'))
      return new Promise((resolve, reject) => {
        pendingMcp.set(id, {
          resolve: value => resolve(value as { text: string; isError?: boolean }),
          reject,
        })
        send({ type: 'mcp-call', id, tool, argsJson: payload })
      })
    },
    ...(mcpInitial ? { mcpContext: Object.freeze({ ...mcpInitial }) } : {}),
  })
  Object.defineProperty(globalThis, 'latchWidget', { value: bridge, writable: false, configurable: false })

  // SEP-1865 MCP Apps JSON-RPC 2.0 protocol adapter on window.
  window.addEventListener('message', event => {
    if (event.source !== window || !event.data || typeof event.data !== 'object') return
    const msg = event.data as Record<string, unknown>
    if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return
    const rpcId = typeof msg.id === 'string' || typeof msg.id === 'number' ? msg.id : undefined
    const params = msg.params && typeof msg.params === 'object' ? (msg.params as Record<string, unknown>) : {}

    if (msg.method === 'ui/initialize' && rpcId !== undefined) {
      window.postMessage(
        {
          jsonrpc: '2.0',
          id: rpcId,
          result: {
            protocolVersion: '2025-03-26',
            hostInfo: { name: 'Latch', version: '1.0' },
            hostContext: {
              theme: currentTheme,
              ...(mcpInitial
                ? {
                    toolInfo: { name: mcpInitial.toolName },
                    ...(mcpInitial.output !== undefined ? { toolResult: mcpInitial.output } : {}),
                  }
                : {}),
            },
            hostCapabilities: {
              openLinks: {},
              serverTools: {},
              updateModelContext: {},
            },
          },
        },
        '*',
      )
      return
    }

    if (msg.method === 'ui/size-changed' || msg.method === 'ui/size-change' || msg.method === 'ui/notifications/size-changed') {
      const h = params.height
      if (typeof h === 'number' && Number.isFinite(h)) reportHeight(h)
      return
    }

    if (msg.method === 'ui/open-link') {
      const url = params.url
      if (typeof url === 'string' && /^https:\/\//u.test(url) && url.length <= 4096 && hasUserActivation()) {
        send({ type: 'link', href: url })
        if (rpcId !== undefined) window.postMessage({ jsonrpc: '2.0', id: rpcId, result: {} }, '*')
      } else if (rpcId !== undefined) {
        window.postMessage({ jsonrpc: '2.0', id: rpcId, error: { code: -32602, message: 'Invalid or unactivated link' } }, '*')
      }
      return
    }

    if (msg.method === 'ui/update-model-context') {
      const summary = extractRpcText(params.content)
      send({ type: 'widget-context', summary: summary.slice(0, 2000) })
      if (rpcId !== undefined) window.postMessage({ jsonrpc: '2.0', id: rpcId, result: {} }, '*')
      return
    }

    if (msg.method === 'ui/message') {
      const text = extractRpcText(params.content)
      if (text && text.length <= 4000 && hasUserActivation()) {
        send({ type: 'widget-action', kind: 'send-prompt', text })
        if (rpcId !== undefined) window.postMessage({ jsonrpc: '2.0', id: rpcId, result: {} }, '*')
      } else if (rpcId !== undefined) {
        window.postMessage({ jsonrpc: '2.0', id: rpcId, error: { code: -32602, message: 'Message rejected' } }, '*')
      }
      return
    }

    if (msg.method === 'tools/call' && rpcId !== undefined) {
      const name = params.name
      const args = params.arguments
      void bridge.callMcpTool(name, args).then(
        result =>
          window.postMessage(
            {
              jsonrpc: '2.0',
              id: rpcId,
              result: { content: [{ type: 'text', text: result.text }], ...(result.isError ? { isError: true } : {}) },
            },
            '*',
          ),
        error => window.postMessage({ jsonrpc: '2.0', id: rpcId, error: { code: -32000, message: error.message } }, '*'),
      )
    }
  })
}

const EXECUTABLE_SCRIPT = /^(?:|module|(?:text|application)\/(?:x-)?(?:java|ecma)script)$/iu
const runs = (script: Element) => EXECUTABLE_SCRIPT.test((script.getAttribute('type') ?? '').trim())

async function runScripts(scripts: HTMLScriptElement[]) {
  let readyState: DocumentReadyState = 'loading'
  Object.defineProperty(document, 'readyState', { configurable: true, get: () => readyState })
  const advance = (state: DocumentReadyState) => {
    readyState = state
    document.dispatchEvent(new Event('readystatechange'))
  }
  const modules: Array<Promise<unknown>> = []
  for (const original of scripts) {
    if (!original.isConnected || !runs(original)) continue
    const script = document.createElement('script')
    if (original.type.trim().toLowerCase() === 'module') {
      script.type = 'module'
      modules.push(
        new Promise(done => {
          script.addEventListener('load', done, { once: true })
          script.addEventListener('error', done, { once: true })
          setTimeout(done, 1000)
        }),
      )
    }
    script.textContent = original.textContent
    original.replaceWith(script)
  }
  await Promise.all(modules)
  advance('interactive')
  document.dispatchEvent(new Event('DOMContentLoaded', { bubbles: true }))
  advance('complete')
  window.dispatchEvent(new Event('load'))
  Reflect.deleteProperty(document, 'readyState')
}

const BASE_CSS = [
  'html,body{margin:0;padding:0;height:auto;min-height:0;background:transparent;color:var(--ink,#17171a);font-family:var(--font,system-ui,-apple-system,sans-serif);font-size:13.5px;line-height:1.5;box-sizing:border-box}',
  '*,*::before,*::after{box-sizing:border-box}',
  'body{padding:12px 14px;overflow-x:auto}',
  '.stack{display:flex;flex-direction:column;gap:10px}',
  '.row{display:flex;flex-wrap:wrap;align-items:center;gap:8px}',
  '.grid{display:grid;gap:10px;grid-template-columns:repeat(auto-fit,minmax(160px,1fr))}',
  '.grid-2{display:grid;gap:10px;grid-template-columns:repeat(2,minmax(0,1fr))}',
  '.grid-3{display:grid;gap:10px;grid-template-columns:repeat(3,minmax(0,1fr))}',
  '.card{background:var(--card,var(--canvas,#fff));border:1px solid var(--line,rgba(0,0,0,.1));border-radius:8px;padding:12px}',
  '.kpi{display:flex;flex-direction:column;gap:2px;padding:10px 12px;border:1px solid var(--line,rgba(0,0,0,.1));border-radius:6px;background:var(--sunken,#f3f3f6)}',
  '.kpi-label{font-size:12px;color:var(--muted,#56565f)}',
  '.kpi-value{font-size:20px;font-weight:600;font-variant-numeric:tabular-nums;color:var(--ink,#17171a)}',
  '.badge{display:inline-flex;align-items:center;padding:2px 8px;border-radius:999px;font-size:12px;font-weight:500;background:var(--sunken,#f3f3f6);color:var(--ink-2,#34343b);border:1px solid var(--line,rgba(0,0,0,.1))}',
  '.badge-ok{color:var(--green,#198746)}',
  '.badge-warn{color:var(--amber,#b4690e)}',
  '.badge-err{color:var(--red,#d5433d)}',
  '.muted{color:var(--muted,#56565f);font-size:12px}',
  '.mono{font-family:var(--mono,ui-monospace,monospace);font-variant-numeric:tabular-nums}',
  'button,.btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;padding:6px 12px;border-radius:6px;border:1px solid var(--line-strong,rgba(0,0,0,.18));background:var(--raised,#fff);color:var(--ink,#17171a);font:inherit;font-weight:500;cursor:pointer}',
  'button:hover,.btn:hover{background:var(--sunken,#f3f3f6)}',
  '.btn-primary{background:var(--accent,#2c5ad6);border-color:var(--accent,#2c5ad6);color:var(--on-accent,#fff)}',
  '.btn-primary:hover{opacity:.92;background:var(--accent,#2c5ad6)}',
  'input[type="text"],input[type="number"],select,textarea{padding:6px 8px;border-radius:6px;border:1px solid var(--line-strong,rgba(0,0,0,.18));background:var(--canvas,#fff);color:var(--ink,#17171a);font:inherit}',
  'input[type="range"],.range{width:100%;accent-color:var(--accent,#2c5ad6);cursor:pointer}',
  '.table{width:100%;border-collapse:collapse;font-size:13px;font-variant-numeric:tabular-nums}',
  '.table th,.table td{padding:6px 8px;border-bottom:1px solid var(--line,rgba(0,0,0,.1));text-align:left}',
  '.table th{background:var(--sunken,#f3f3f6);color:var(--muted,#56565f);font-weight:500;font-size:12px}',
  '@media(max-width:480px){.grid-2,.grid-3{grid-template-columns:1fr}}',
].join('')

async function render(data: ArrayBuffer, mcpInitial?: { toolName: string; output?: string }) {
  const source = new TextDecoder('utf-8', { fatal: true }).decode(data)
  const parsed = new DOMParser().parseFromString(source, 'text/html')
  const elements = parsed.querySelectorAll('*')
  if (elements.length > 20_000) throw new Error('too-many-nodes')
  const scripts: HTMLScriptElement[] = []
  for (const element of elements) {
    const tag = element.localName.toLowerCase()
    if (['base', 'meta', 'iframe', 'frame', 'frameset', 'object', 'embed', 'portal', 'fencedframe', 'link'].includes(tag)) {
      if (tag !== 'base' && tag !== 'meta') blocked++
      element.remove()
      continue
    }
    if (tag === 'script') {
      if (element.hasAttribute('src')) {
        blocked++
        element.remove()
        continue
      }
      if (element instanceof HTMLScriptElement) scripts.push(element)
    }
    for (const attribute of [...element.attributes]) {
      const name = attribute.name.toLowerCase()
      if (['srcdoc', 'ping', 'action', 'formaction', 'autofocus'].includes(name)) {
        element.removeAttribute(attribute.name)
        continue
      }
      if (['src', 'srcset', 'poster', 'background', 'data', 'href', 'xlink:href'].includes(name) && tag !== 'a') {
        if (name !== 'srcset' && /^(?:data:|blob:)/iu.test(attribute.value)) continue
        if ((name === 'href' || name === 'xlink:href') && attribute.value.startsWith('#')) continue
        blocked++
        element.removeAttribute(attribute.name)
      }
    }
  }
  // Preserve sanitized root/body attributes (classes, inline styles, lang, data-*) without clobbering Latch's data-theme.
  for (const [from, to] of [
    [parsed.documentElement, document.documentElement],
    [parsed.body, document.body],
  ] as const) {
    for (const attribute of from.attributes) {
      if (to === document.documentElement && attribute.name.toLowerCase() === 'data-theme') continue
      to.setAttributeNode(attribute.cloneNode() as Attr)
    }
  }
  const baseStyle = document.createElement('style')
  baseStyle.textContent = BASE_CSS
  const head = [baseStyle, ...parsed.head.childNodes]
  const body = [...parsed.body.childNodes]
  document.head.replaceChildren(...head)
  document.body.replaceChildren(...body)

  installSandboxShims()
  installLatchUiHelpers()
  installWidgetBridge(mcpInitial)
  await runScripts(scripts)
  settled = true
  send({ type: 'html', blocked: Math.min(blocked, 100_000), settled: true })
  reportHeight()

  if (typeof ResizeObserver === 'function') {
    const observer = new ResizeObserver(scheduleHeight)
    observer.observe(document.body)
  }
}

const READY_RETRY_MS = [50, 150, 400, 1000] as const
let readyRetryTimer: ReturnType<typeof setTimeout> | undefined
function clearReadyRetry() {
  if (readyRetryTimer !== undefined) {
    clearTimeout(readyRetryTimer)
    readyRetryTimer = undefined
  }
}

const initialize = (event: MessageEvent<unknown>) => {
  const value = event.data
  if (event.source !== parent || port || !value || typeof value !== 'object' || Array.isArray(value)) return
  const input = value as Record<string, unknown>
  if (
    input.type !== 'init'
    || input.protocol !== 1
    || input.nonce !== nonce
    || input.kind !== 'widget'
    || !(input.data instanceof ArrayBuffer)
    || input.data.byteLength > 512 * 1024
    || event.ports.length !== 1
  )
    return
  clearReadyRetry()
  window.removeEventListener('message', initialize)
  port = event.ports[0]
  port!.onmessage = message => {
    if (!isFrameCommand(message.data)) return
    if (message.data.type === 'ping') {
      send({ type: 'pong', seq: message.data.seq })
      return
    }
    if (message.data.type === 'theme') {
      applyTheme(message.data.theme, message.data.tokens)
      return
    }
    if (message.data.type === 'mcp-result') {
      const pending = pendingMcp.get(message.data.id)
      if (!pending) return
      pendingMcp.delete(message.data.id)
      pending.resolve({ text: message.data.text, ...(message.data.isError ? { isError: true } : {}) })
    }
  }
  port!.start()
  send({ type: 'initialized' })
  const options = input.options as
    | {
        theme?: unknown
        tokens?: Record<string, string>
        mcpTool?: string
        mcpOutput?: string
      }
    | undefined
  applyTheme(options?.theme === 'dark' ? 'dark' : 'light', options?.tokens)
  const mcpInitial =
    typeof options?.mcpTool === 'string'
      ? { toolName: options.mcpTool, ...(typeof options.mcpOutput === 'string' ? { output: options.mcpOutput } : {}) }
      : undefined
  render(input.data, mcpInitial).catch(() => send({ type: 'error', code: 'render-failed' }))
}

if (nonce && /^[A-Za-z0-9_-]{20,128}$/u.test(nonce)) {
  window.addEventListener('message', initialize)
  const announceReady = (attempt: number) => {
    if (port) return
    parent.postMessage({ type: 'ready', protocol: 1, nonce }, '*')
    const delay = READY_RETRY_MS[attempt]
    if (delay !== undefined) readyRetryTimer = setTimeout(() => announceReady(attempt + 1), delay)
  }
  announceReady(0)
}
window.addEventListener('pagehide', () => {
  clearReadyRetry()
  port?.close()
})

import type { Terminal } from '@xterm/xterm'
import type { FitAddon } from '@xterm/addon-fit'
import {
  CREDENTIAL_CARRIERS,
  CREDENTIAL_KEYS,
  LATCH_CREDENTIALS,
  looksSecret,
  type TerminalSize,
  type TerminalText,
} from '@latch-code/protocol'
import { ATTACH_LAST_LINES, INPUT_CHUNK_BYTES, inputChunks } from './model.ts'
import { terminalFont } from './theme.ts'
import { defineCopy } from '../../core/i18n.ts'

const COPY = defineCopy({ redacted: '[已隐藏]' }, { redacted: '[redacted]' })

export const TERMINAL_LINE_HEIGHT = 1.2
export const TERMINAL_PAD = { x: 24, y: 16 } as const
export const TERMINAL_SCROLLBAR = 14
export const RESIZE_SETTLE_MS = 120
const ACK_BATCH_BYTES = 32 * 1024
const ACK_FLUSH_MS = 16
const PRE_MOUNT_BUFFER_LIMIT = 512 * 1024
const INPUT_RETRY_LIMIT = 4
const INPUT_RETRY_MS = 40

export type XtermBundle = [typeof import('@xterm/xterm'), typeof import('@xterm/addon-fit')]

let xtermPromise: Promise<XtermBundle> | undefined

/** Shared lazy loader for xterm + fit addon + stylesheet; resets on transient error so retries recover cleanly. */
export function loadXterm(): Promise<XtermBundle> {
  return (xtermPromise ??= Promise.all([import('@xterm/xterm'), import('@xterm/addon-fit'), import('@xterm/xterm/css/xterm.css')])
    .then(([xterm, fit]) => [xterm, fit] as XtermBundle)
    .catch(error => {
      xtermPromise = undefined
      throw error
    }))
}

let cellCanvas: CanvasRenderingContext2D | null | undefined
let measuredCell: { font: string; width: number; height: number } | undefined

export function terminalCellOf(element: HTMLElement): { width: number; height: number } {
  const { fontFamily, fontSize } = terminalFont(getComputedStyle(element))
  const font = `${fontSize}px ${fontFamily}`
  if (font === measuredCell?.font) return measuredCell
  if (cellCanvas === undefined && typeof document !== 'undefined') {
    try {
      cellCanvas = document.createElement('canvas').getContext('2d')
    } catch {
      cellCanvas = null
    }
  }
  let width = fontSize * 0.6
  if (cellCanvas) {
    cellCanvas.font = font
    width = cellCanvas.measureText('W').width || width
  }
  measuredCell = { font, width, height: Math.round(fontSize * TERMINAL_LINE_HEIGHT * 1.2) }
  return measuredCell
}

/** Pre-computes exact (cols, rows) for a terminal box before spawning local or SSH PTYs so prompts never wrap at 80x24. */
export function measuredTerminalSize(element: HTMLElement | null, box?: { width: number; height: number }): TerminalSize {
  if (!element || (box ? box.width <= 0 || box.height <= 0 : element.clientWidth === 0 || element.clientHeight === 0)) {
    return { cols: 80, rows: 24 }
  }
  const { width, height } = box ?? { width: element.clientWidth, height: element.clientHeight }
  const cell = terminalCellOf(element)
  return {
    cols: Math.max(20, Math.min(1000, Math.floor((width - TERMINAL_PAD.x - TERMINAL_SCROLLBAR) / cell.width))),
    rows: Math.max(5, Math.min(1000, Math.floor((height - TERMINAL_PAD.y) / cell.height))),
  }
}

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\u001b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/gu
const LOOPBACK_URL_RE = /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):(\d{2,5})(?=[/\s"'<>)\],;])/giu

/**
 * Extracts loopback dev-server ports (e.g. `http://localhost:5173`) from terminal output chunks with bounded tail state.
 * Fast-skips chunks without `://` so multi-megabyte build output incurs near-zero main-thread regex overhead.
 */
export function createLoopbackPortSniffer(onPort: (port: number) => void) {
  let decoder = new TextDecoder('utf-8', { fatal: false })
  let rawTail = ''
  const seen = new Set<number>()
  return {
    feed(bytes: Uint8Array) {
      const combined = rawTail + decoder.decode(bytes, { stream: true })
      if (!combined.includes('://')) {
        rawTail = combined.slice(-192)
        return
      }
      const text = combined.replace(ANSI_ESCAPE_RE, '')
      for (const match of text.matchAll(LOOPBACK_URL_RE)) {
        const port = Number(match[1])
        if (Number.isInteger(port) && port >= 1 && port <= 65535 && !seen.has(port)) {
          seen.add(port)
          onPort(port)
        }
      }
      rawTail = combined.slice(-192)
    },
    reset() {
      decoder = new TextDecoder('utf-8', { fatal: false })
      rawTail = ''
      seen.clear()
    },
  }
}

const GLOBAL_REDACT_PATTERNS = [...LATCH_CREDENTIALS, ...CREDENTIAL_CARRIERS, ...CREDENTIAL_KEYS].map(
  pattern => new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`),
)

function redactTerminalSecrets(raw: string): { text: string; redacted: boolean } {
  let redacted = false
  let result = raw
  for (const globalPattern of GLOBAL_REDACT_PATTERNS) {
    globalPattern.lastIndex = 0
    result = result.replace(globalPattern, () => {
      redacted = true
      return COPY.redacted
    })
  }
  return { text: result, redacted }
}

const DIAGNOSTIC_RE =
  /^(?:(?:[\w.]+(?:Error|Exception)|exception|error(?:\[[^\]]+\]| TS\d+)?|fatal(?: error)?|panic|错误|异常)[:：]|\[error\]|Traceback \(most recent call last\):|(?:npm (?:error|ERR!)|ERR_PNPM_[A-Z_]+|FAIL(?:ED)?)\s|(?:bash|zsh|sh): .*(?:not found|denied|such file)|[^\s]+(?:\(\d+,\d+\)|:\d+(?::\d+)?):\s*(?:fatal )?error\b)/iu
const DIAGNOSTIC_DETAIL_RE =
  /^(?:\s+(?:at\s|File "|\d+\s*\||\||\^|--> |Expected|Received)|(?:Caused by|Expected|Received):|\s*[>^~]+\s*(?:\d+\s*\|.*)?$)/u

function recentDiagnosticLines(lines: string[]): string[] {
  const start = lines.findLastIndex(line => DIAGNOSTIC_RE.test(line.trimStart()))
  if (start === -1) return []
  let end = start + 1
  while (end < lines.length && end - start < 20 && DIAGNOSTIC_DETAIL_RE.test(lines[end]!)) end++
  let before = start
  while (before > 0 && start - before < 18 && /^\s+\S/u.test(lines[before - 1]!)) before--
  if (before > 0 && lines[before - 1]!.trim() === 'Traceback (most recent call last):') return lines.slice(before - 1, end)
  return lines.slice(start, end)
}

/** Extracts selected, recent, or latest-error lines from an xterm screen and redacts credential patterns before adding to chat draft. */
export function extractScreenText(terminal: Terminal, selection: string, maxLines = ATTACH_LAST_LINES, errorOnly = false): TerminalText {
  const chosen = !errorOnly && selection.trim() ? selection : undefined
  let source = chosen ?? ''
  let truncated = false
  if (chosen === undefined) {
    const buffer = terminal.buffer.active
    const allLines: string[] = []
    for (let row = 0; row < buffer.length; row++) {
      let line = ''
      while (buffer.getLine(row + 1)?.isWrapped) {
        line += buffer.getLine(row)?.translateToString(false) ?? ''
        row++
      }
      line += buffer.getLine(row)?.translateToString(true) ?? ''
      allLines.push(line)
    }
    const picked = errorOnly ? recentDiagnosticLines(allLines) : allLines
    let first = 0
    let last = picked.length
    while (first < last && !picked[first]!.trim()) first++
    while (last > first && !picked[last - 1]!.trim()) last--
    const lines = picked.slice(Math.max(first, last - maxLines), last)
    truncated = last - first > lines.length
    source = lines.join('\n')
  }
  const { text, redacted } = redactTerminalSecrets(source)
  const lineCount = text ? text.split('\n').length : 0
  return {
    text,
    lines: lineCount,
    truncated,
    redacted,
    mayContainSecret: redacted || looksSecret(source) || looksSecret(text),
  }
}

export interface SshIoTransport {
  input(id: string, bytes: Uint8Array): Promise<{ ok: boolean }>
  ack(id: string, sequence: number): Promise<unknown>
}

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

/**
 * Coordinates SSH PTY output flow-control acknowledgements and ordered FIFO input chunking for one tab.
 * - Uses `setTimeout` instead of `requestAnimationFrame` for ack flushing so background builds never stall at 512 KiB
 *   when the window is minimized or hidden on another macOS Space.
 * - Buffers output arriving before xterm finishes mounting so initial shell prompts are never dropped.
 * - Chunks large pastes (`> 64 KiB`) into ordered frames and retries transient backpressure without out-of-order writes.
 */
export function createSshIoController(options: {
  transport: SshIoTransport
  onInputFailed: () => void
  onDetectedPort?: (port: number) => void
  ackFlushMs?: number
  retryDelayMs?: number
}) {
  const { transport, onInputFailed, onDetectedPort, ackFlushMs = ACK_FLUSH_MS, retryDelayMs = INPUT_RETRY_MS } = options
  const sniffer = onDetectedPort ? createLoopbackPortSniffer(onDetectedPort) : undefined
  let activeId: string | null = null
  let screen: { write(data: Uint8Array, callback?: () => void): void } | null = null
  let preMountQueue: Array<{ id: string; bytes: Uint8Array; sequence: number }> = []
  let preMountBytes = 0
  let pendingAck: { id: string; sequence: number; bytes: number } | null = null
  let ackTimer: ReturnType<typeof setTimeout> | undefined
  const inputQueue: Array<{ id: string; bytes: Uint8Array }> = []
  let pumping = false

  const flushAck = () => {
    if (ackTimer !== undefined) {
      clearTimeout(ackTimer)
      ackTimer = undefined
    }
    const pending = pendingAck
    if (!pending) return
    pendingAck = null
    void transport.ack(pending.id, pending.sequence).catch(() => {})
  }

  const recordWritten = (id: string, chunkBytes: number, sequence: number) => {
    if (activeId !== id) return
    const prevBytes = pendingAck && pendingAck.id === id ? pendingAck.bytes : 0
    const nextSequence = pendingAck && pendingAck.id === id ? Math.max(pendingAck.sequence, sequence) : sequence
    const total = prevBytes + chunkBytes
    pendingAck = { id, sequence: nextSequence, bytes: total }
    if (total >= ACK_BATCH_BYTES) {
      flushAck()
    } else if (ackTimer === undefined) {
      ackTimer = setTimeout(flushAck, ackFlushMs)
    }
  }

  const writeToScreen = (id: string, bytes: Uint8Array, sequence: number) => {
    if (!screen) {
      if (preMountBytes + bytes.byteLength <= PRE_MOUNT_BUFFER_LIMIT) {
        preMountQueue.push({ id, bytes, sequence })
        preMountBytes += bytes.byteLength
      } else {
        // Acknowledge dropped excess only if buffer overflows before mount so main never deadlocks.
        recordWritten(id, bytes.byteLength, sequence)
      }
      return
    }
    const len = bytes.byteLength
    screen.write(bytes, () => recordWritten(id, len, sequence))
  }

  const pumpInput = async () => {
    if (pumping) return
    pumping = true
    try {
      while (inputQueue.length > 0) {
        const item = inputQueue[0]!
        if (item.id !== activeId) {
          inputQueue.shift()
          continue
        }
        let delivered = false
        for (let attempt = 0; attempt <= INPUT_RETRY_LIMIT; attempt++) {
          if (item.id !== activeId) break
          const ok = await transport
            .input(item.id, item.bytes)
            .then(res => res.ok)
            .catch(() => false)
          if (ok) {
            delivered = true
            break
          }
          if (attempt < INPUT_RETRY_LIMIT && item.id === activeId) await delay(retryDelayMs)
        }
        if (item.id !== activeId) {
          inputQueue.shift()
          continue
        }
        if (!delivered) {
          // Drop remaining queued chunks for this session so later bytes never arrive out of order.
          inputQueue.length = 0
          onInputFailed()
          return
        }
        inputQueue.shift()
      }
    } finally {
      pumping = false
    }
  }

  return {
    setSession(id: string | null) {
      if (activeId && activeId !== id) flushAck()
      activeId = id
      inputQueue.length = 0
      preMountQueue = []
      preMountBytes = 0
      sniffer?.reset()
    },
    getSession: () => activeId,
    attachScreen(next: { write(data: Uint8Array, callback?: () => void): void } | null) {
      screen = next
      if (screen && preMountQueue.length > 0) {
        const queued = preMountQueue
        preMountQueue = []
        preMountBytes = 0
        for (const item of queued) {
          if (item.id === activeId) writeToScreen(item.id, item.bytes, item.sequence)
        }
      }
    },
    handleOutput(id: string, bytes: Uint8Array, sequence: number) {
      if (id !== activeId) return
      sniffer?.feed(bytes)
      writeToScreen(id, bytes, sequence)
    },
    sendText(text: string) {
      const id = activeId
      if (!id || !text) return
      for (const chunk of inputChunks(text)) {
        inputQueue.push({ id, bytes: chunk })
      }
      void pumpInput()
    },
    sendBytes(bytes: Uint8Array) {
      const id = activeId
      if (!id || bytes.byteLength === 0) return
      for (let offset = 0; offset < bytes.byteLength; offset += INPUT_CHUNK_BYTES) {
        inputQueue.push({ id, bytes: bytes.subarray(offset, offset + INPUT_CHUNK_BYTES) })
      }
      void pumpInput()
    },
    flushAck,
    dispose() {
      flushAck()
      activeId = null
      screen = null
      inputQueue.length = 0
      preMountQueue = []
      preMountBytes = 0
    },
  }
}

export type { FitAddon }

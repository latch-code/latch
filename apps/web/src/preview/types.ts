import type { ReactNode } from 'react'
import type { FileMetadata } from '@latch-code/protocol'
import type { PreviewQuote } from './quote.ts'
export type OfficeKind = 'pptx' | 'docx' | 'xlsx'
export type FrameKind = OfficeKind | 'mermaid' | 'svg' | 'html' | 'html-script' | 'widget'
export interface GridCell {
  text: string
  formula?: string
  numeric?: true
  noCachedValue?: true
}
export interface SheetInfo {
  id: number
  name: string
  unnamed?: true
  rows: number
  cols: number
  hidden: boolean
  merges: Array<[number, number, number, number]>
  colWidths: number[]
  frozen: { rows: number; cols: number }
}
/** The viewport a page is laid out at when it is a presentation; the panel shows it scaled, whatever the panel's shape. */
export interface FrameCanvas {
  width: number
  height: number
}
/** The size such pages are written and checked at, for a deck that declares none and a page opened at desktop size by hand. */
export const DESKTOP_CANVAS: FrameCanvas = { width: 1280, height: 720 }
export type FrameCommand =
  | { type: 'quote'; id: string; source: 'selection' | 'page' }
  | { type: 'sheet-page'; sheet: number; start: number; count: number }
  | { type: 'page'; index: number }
  | { type: 'fit'; value: boolean }
  | { type: 'zoom'; percent: number }
  | { type: 'language'; locale: 'zh-CN' | 'en' }
  | { type: 'theme'; theme: 'light' | 'dark'; tokens?: Record<string, string> }
  | { type: 'mcp-result'; id: string; text: string; isError?: boolean }
  | { type: 'ping'; seq: number }
export type FrameEvent =
  | { type: 'quote'; id: string; text: string; page?: number }
  | { type: 'initialized' }
  | { type: 'view'; fit: boolean; zoomPercent: number }
  | { type: 'diagram'; svg: string; label?: string }
  | {
      type: 'html'
      blocked: number
      canvas?: FrameCanvas
      scripts?: true
      external?: true
      pages?: { index: number; count: number }
      /** The page has started: an earlier report comes before its scripts, which can still hang. */
      settled?: true
    }
  | { type: 'rendered'; kind: OfficeKind; sheets?: SheetInfo[]; truncated?: boolean }
  | { type: 'error'; code: 'invalid-file' | 'file-too-large' | 'zip-refused' | 'document-too-complex' | 'render-failed' }
  | { type: 'page'; index: number; count: number }
  | { type: 'sheet-page'; sheet: number; start: number; rows: GridCell[][]; truncated?: boolean }
  | { type: 'link'; href: string }
  | { type: 'widget-height'; px: number }
  | { type: 'widget-action'; kind: 'fill-prompt' | 'send-prompt' | 'copy'; text: string }
  | { type: 'widget-context'; summary: string }
  | { type: 'widget-download'; filename: string; mimeType: string; dataUrl: string }
  | { type: 'mcp-call'; id: string; tool: string; argsJson: string }
  | { type: 'pong'; seq: number }
export interface FrameOrigin {
  versionKey: string
  data: ArrayBuffer
}
export interface FrameInput {
  kind: FrameKind
  data: ArrayBuffer
  versionKey: string
  options?: Record<string, unknown>
  onMessage?: (data: unknown, origin: FrameOrigin) => void
  onChannel?: (send: ((message: FrameCommand) => void) | undefined) => void
  /** Called once when the sandbox stops (handshake timeout, unexpected frame reload, or invalid message). */
  onStopped?: () => void
  /** Optional surface-specific accessible title and status copy (defaults to document preview wording). */
  frameTitle?: string
  loadingLabel?: string
  stoppedLabel?: string
  /** Lays the frame out at this viewport and scales it to fit, centred. */
  canvas?: FrameCanvas
  /** Moves the keyboard into the frame once it shows, for a frame the person has just asked for. */
  focusOnReady?: boolean
}
export interface DocumentPreviewProps {
  onQuote?(value: PreviewQuote): void
  file: FileMetadata
  versionKey: string
  read: (start?: number, end?: number, signal?: AbortSignal) => Promise<ArrayBuffer>
  renderFrame: (input: FrameInput) => ReactNode
}
const plain = (value: unknown): value is Record<string, unknown> =>
  value !== null
  && typeof value === 'object'
  && !Array.isArray(value)
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
const integer = (value: unknown, max: number) => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max
const keys = (value: Record<string, unknown>, allowed: string[]) => Object.keys(value).every(key => allowed.includes(key))
export function isFrameCommand(value: unknown): value is FrameCommand {
  if (!plain(value)) return false
  if (value.type === 'quote')
    return (
      keys(value, ['type', 'id', 'source'])
      && typeof value.id === 'string'
      && /^[a-f0-9]{32}$/u.test(value.id)
      && (value.source === 'selection' || value.source === 'page')
    )
  if (value.type === 'sheet-page')
    return (
      keys(value, ['type', 'sheet', 'start', 'count'])
      && integer(value.sheet, 99)
      && integer(value.start, 999_999)
      && integer(value.count, 1000)
      && Number(value.count) > 0
    )
  if (value.type === 'zoom') return keys(value, ['type', 'percent']) && integer(value.percent, 400) && Number(value.percent) >= 10
  if (value.type === 'language') return keys(value, ['type', 'locale']) && (value.locale === 'zh-CN' || value.locale === 'en')
  if (value.type === 'theme') {
    if (!keys(value, ['type', 'theme', 'tokens']) || (value.theme !== 'light' && value.theme !== 'dark')) return false
    if (value.tokens === undefined) return true
    return (
      plain(value.tokens)
      && Object.keys(value.tokens).length <= 32
      && Object.entries(value.tokens).every(([k, v]) => /^--[a-z0-9-]+$/u.test(k) && typeof v === 'string' && v.length <= 240)
    )
  }
  if (value.type === 'mcp-result') {
    return (
      keys(value, ['type', 'id', 'text', 'isError'])
      && typeof value.id === 'string'
      && /^[A-Za-z0-9_-]{1,32}$/u.test(value.id)
      && typeof value.text === 'string'
      && value.text.length <= 262_144
      && (value.isError === undefined || typeof value.isError === 'boolean')
    )
  }
  if (value.type === 'ping') return keys(value, ['type', 'seq']) && integer(value.seq, 1_000_000)
  if (value.type === 'page') return keys(value, ['type', 'index']) && integer(value.index, 9999)
  return value.type === 'fit' && keys(value, ['type', 'value']) && typeof value.value === 'boolean'
}
export function isFrameEvent(value: unknown): value is FrameEvent {
  if (!plain(value)) return false
  switch (value.type) {
    case 'quote':
      return (
        keys(value, ['type', 'id', 'text', 'page'])
        && typeof value.id === 'string'
        && /^[a-f0-9]{32}$/u.test(value.id)
        && typeof value.text === 'string'
        && value.text.length <= 2000
        && (value.page === undefined || integer(value.page, 9999))
      )
    case 'html':
      return (
        keys(value, ['type', 'blocked', 'canvas', 'scripts', 'external', 'pages', 'settled'])
        && integer(value.blocked, 100_000)
        && (value.scripts === undefined || value.scripts === true)
        && (value.external === undefined || value.external === true)
        && (value.settled === undefined || value.settled === true)
        && (value.pages === undefined
          || (plain(value.pages)
            && keys(value.pages, ['index', 'count'])
            && integer(value.pages.index, 9998)
            && integer(value.pages.count, 9999)
            && Number(value.pages.index) < Number(value.pages.count)))
        && (value.canvas === undefined
          || (plain(value.canvas)
            && keys(value.canvas, ['width', 'height'])
            && integer(value.canvas.width, 7680)
            && integer(value.canvas.height, 4320)
            && Number(value.canvas.width) >= 320
            && Number(value.canvas.height) >= 240))
      )
    case 'diagram':
      return (
        keys(value, ['type', 'svg', 'label'])
        && typeof value.svg === 'string'
        && value.svg.length <= 2_000_000
        && (value.label === undefined || (typeof value.label === 'string' && value.label.length <= 120))
      )
    case 'view':
      return (
        keys(value, ['type', 'fit', 'zoomPercent'])
        && typeof value.fit === 'boolean'
        && integer(value.zoomPercent, 400)
        && Number(value.zoomPercent) >= 10
      )
    case 'initialized':
      return keys(value, ['type'])
    case 'error':
      return (
        keys(value, ['type', 'code'])
        && ['invalid-file', 'file-too-large', 'zip-refused', 'document-too-complex', 'render-failed'].includes(String(value.code))
      )
    case 'page':
      return (
        keys(value, ['type', 'index', 'count'])
        && integer(value.index, 9999)
        && integer(value.count, 10_000)
        && Number(value.count) > 0
        && Number(value.index) < Number(value.count)
      )
    case 'link':
      return (
        keys(value, ['type', 'href']) && typeof value.href === 'string' && value.href.length <= 4096 && /^https?:\/\//u.test(value.href)
      )
    case 'widget-height':
      return keys(value, ['type', 'px']) && integer(value.px, 2000) && Number(value.px) >= 80
    case 'widget-action':
      return (
        keys(value, ['type', 'kind', 'text'])
        && (value.kind === 'fill-prompt' || value.kind === 'send-prompt' || value.kind === 'copy')
        && typeof value.text === 'string'
        && value.text.length > 0
        && value.text.length <= 16_000
      )
    case 'widget-context':
      return keys(value, ['type', 'summary']) && typeof value.summary === 'string' && value.summary.length <= 2000
    case 'widget-download': {
      const allowedMime = new Set(['image/png', 'image/svg+xml', 'image/jpeg', 'image/webp', 'text/plain', 'text/csv', 'application/json'])
      return (
        keys(value, ['type', 'filename', 'mimeType', 'dataUrl'])
        && typeof value.filename === 'string'
        && /^[A-Za-z0-9._\u4e00-\u9fff -]{1,120}$/u.test(value.filename)
        && !value.filename.includes('..')
        && typeof value.mimeType === 'string'
        && allowedMime.has(value.mimeType)
        && typeof value.dataUrl === 'string'
        && value.dataUrl.length <= 6_000_000
        && value.dataUrl.toLowerCase().startsWith(`data:${value.mimeType}`)
      )
    }
    case 'pong':
      return keys(value, ['type', 'seq']) && integer(value.seq, 1_000_000)
    case 'mcp-call':
      return (
        keys(value, ['type', 'id', 'tool', 'argsJson'])
        && typeof value.id === 'string'
        && /^[A-Za-z0-9_-]{1,32}$/u.test(value.id)
        && typeof value.tool === 'string'
        && /^[A-Za-z0-9_.:/-]{1,128}$/u.test(value.tool)
        && typeof value.argsJson === 'string'
        && value.argsJson.length <= 32_768
      )
    case 'rendered':
      return (
        keys(value, ['type', 'kind', 'sheets', 'truncated'])
        && ['pptx', 'docx', 'xlsx'].includes(String(value.kind))
        && (value.truncated === undefined || typeof value.truncated === 'boolean')
        && (value.sheets === undefined
          || (Array.isArray(value.sheets)
            && value.sheets.length <= 100
            && value.sheets.every(
              sheet =>
                plain(sheet)
                && keys(sheet, ['id', 'name', 'unnamed', 'rows', 'cols', 'hidden', 'merges', 'colWidths', 'frozen'])
                && integer(sheet.id, 99)
                && typeof sheet.name === 'string'
                && sheet.name.length <= 200
                && (sheet.unnamed === undefined || sheet.unnamed === true)
                && integer(sheet.rows, 1_000_000)
                && integer(sheet.cols, 200)
                && typeof sheet.hidden === 'boolean'
                && Array.isArray(sheet.merges)
                && sheet.merges.length <= 2000
                && sheet.merges.every(
                  merge =>
                    Array.isArray(merge) && merge.length === 4 && merge.every((item, i) => integer(item, i % 2 === 0 ? 999_999 : 199)),
                )
                && Array.isArray(sheet.colWidths)
                && sheet.colWidths.length <= 200
                && sheet.colWidths.every(width => typeof width === 'number' && Number.isFinite(width) && width >= 16 && width <= 1000)
                && plain(sheet.frozen)
                && keys(sheet.frozen, ['rows', 'cols'])
                && integer(sheet.frozen.rows, 1000)
                && integer(sheet.frozen.cols, 200),
            )))
      )
    case 'sheet-page': {
      if (
        !keys(value, ['type', 'sheet', 'start', 'rows', 'truncated'])
        || !integer(value.sheet, 99)
        || !integer(value.start, 999_999)
        || !Array.isArray(value.rows)
        || value.rows.length > 1000
        || (value.truncated !== undefined && typeof value.truncated !== 'boolean')
      )
        return false
      let chars = 0
      return value.rows.every(
        row =>
          Array.isArray(row)
          && row.length <= 200
          && row.every(
            cell =>
              plain(cell)
              && keys(cell, ['text', 'formula', 'numeric', 'noCachedValue'])
              && typeof cell.text === 'string'
              && cell.text.length <= 32767
              && (chars += cell.text.length) <= 1_000_000
              && (cell.formula === undefined
                || (typeof cell.formula === 'string' && cell.formula.length <= 8192 && (chars += cell.formula.length) <= 1_000_000))
              && (cell.numeric === undefined || cell.numeric === true)
              && (cell.noCachedValue === undefined || (cell.noCachedValue === true && typeof cell.formula === 'string')),
          ),
      )
    }
    default:
      return false
  }
}

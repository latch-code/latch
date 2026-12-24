import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { ArrowLeft, ArrowRight, List, Minus, Plus } from 'lucide-react'
import { Button, IconButton, InlineNotice, Loading, SearchField, TextField, Tooltip } from '@latch-code/ui'
import { getDocument, PDFDataRangeTransport, PDFWorker, TextLayer, type PDFDocumentProxy, type PDFPageProxy } from 'pdfjs-dist'
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?worker&url'
import { trustedScriptUrl } from './runtime.ts'
import type { DocumentPreviewProps } from './types.ts'
import { boundedQuoteText, selectedQuote } from './quote.ts'
import { useViewerQuote } from './viewerActions.tsx'
import { PDF_CSS_SCALE, pdfPageAt, pdfPercent, pdfScale, pdfZoomKey } from './pdfZoom.ts'
import { defineCopy, formatNumber } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    pageFailed: '这一页无法显示。',
    page: (page: number) => `第 ${formatNumber(page)} 页`,
    partial: '部分 PDF 数据暂时无法读取。',
    cannotOpen: '无法显示这个 PDF，请下载或在 Mac 上打开。',
    password: 'PDF 密码',
    open: '打开',
    reading: '正在读取 PDF…',
    noQuote: '这一页没有可引用的文字。',
    quoteUnavailable: '这一页暂时无法读取，请重试。',
    previous: '上一页',
    pagesSuffix: ' 页',
    next: '下一页',
    jumpPage: '跳转到页码',
    pageInput: (total: number) => `输入页码（1–${formatNumber(total)}）`,
    zoomOut: '缩小',
    zoomIn: '放大',
    fit: '适应',
    zoom: 'PDF 缩放比例',
    fitWidth: '适应宽度',
    find: '查找 PDF 文字',
    finding: '正在查找…',
    matched: (first: number, second: number) => `${formatNumber(first)}/${formatNumber(second)} 匹配页`,
    contents: '目录',
    kept: ' 之前读到的内容仍保留在这里。',
    updating: '正在更新 PDF…',
    pages: 'PDF 页面',
  },
  {
    pageFailed: 'This page could not be shown.',
    page: (page: number) => `Page ${formatNumber(page)}`,
    partial: 'Some PDF data could not be read right now.',
    cannotOpen: 'Could not open this PDF. Download it or open it on the Mac.',
    password: 'PDF password',
    open: 'Open',
    reading: 'Reading PDF…',
    noQuote: 'There is no text to quote on this page.',
    quoteUnavailable: 'Could not read this page right now. Try again.',
    previous: 'Previous page',
    pagesSuffix: ' pages',
    next: 'Next page',
    jumpPage: 'Jump to page',
    pageInput: (total: number) => `Page number (1–${formatNumber(total)})`,
    zoomOut: 'Zoom out',
    zoomIn: 'Zoom in',
    fit: 'Fit',
    zoom: 'PDF zoom',
    fitWidth: 'Fit width',
    find: 'Find in PDF',
    finding: 'Finding…',
    matched: (first: number, second: number) => `${formatNumber(first)}/${formatNumber(second)} matching pages`,
    contents: 'Contents',
    kept: ' The previously read content stays here.',
    updating: 'Updating PDF…',
    pages: 'PDF pages',
  },
)

class SafeBinaryData {
  async fetch({ kind, filename }: { kind: string; filename: string }) {
    const directory =
      kind === 'cMapUrl' && /^[A-Za-z0-9_-]{1,100}\.bcmap$/u.test(filename)
        ? 'cmaps'
        : kind === 'standardFontDataUrl' && /^[A-Za-z0-9_-]{1,100}\.(?:pfb|ttf)$/u.test(filename)
          ? 'fonts'
          : undefined
    if (!directory) throw new Error('resource-refused')
    const response = await fetch(`/link/preview-assets/pdf/${directory}/${filename}`, { credentials: 'same-origin', cache: 'force-cache' })
    if (!response.ok) throw new Error('resource-unavailable')
    return new Uint8Array(await response.arrayBuffer())
  }
}

interface CachedPdfPage {
  textContent: Awaited<ReturnType<PDFPageProxy['getTextContent']>>
  links: Array<{ href: string; rect: [number, number, number, number] }>
}

const MAX_CACHED_RENDER_PAGES = 24
const pageRenderCache = new WeakMap<PDFDocumentProxy, Map<number, Promise<CachedPdfPage>>>()
const pageSearchCache = new WeakMap<PDFDocumentProxy, Map<number, Promise<string>>>()

function buildSearchHaystack(textContent: Awaited<ReturnType<PDFPageProxy['getTextContent']>>): string {
  const parts: string[] = []
  for (const item of textContent.items) {
    if ('str' in item && item.str) parts.push(item.str)
  }
  // Concatenate both space-joined and compact forms so queries match across split CJK and Latin PDF spans.
  return `${parts.join(' ')}\n${parts.join('')}`.toLocaleLowerCase()
}

function getSearchMap(pdf: PDFDocumentProxy): Map<number, Promise<string>> {
  let map = pageSearchCache.get(pdf)
  if (!map) {
    map = new Map()
    pageSearchCache.set(pdf, map)
  }
  return map
}

/**
 * Caches active visible pages' TextContent and link annotations in a 24-page LRU per PDFDocumentProxy so resizing,
 * zooming, and quoting never re-fetch across worker IPC while keeping memory bounded on 1,000-page documents.
 */
function readPdfPageData(pdf: PDFDocumentProxy, index: number, loadedPage?: PDFPageProxy): Promise<CachedPdfPage> {
  let byPage = pageRenderCache.get(pdf)
  if (!byPage) {
    byPage = new Map()
    pageRenderCache.set(pdf, byPage)
  }
  const hit = byPage.get(index)
  if (hit) {
    byPage.delete(index)
    byPage.set(index, hit)
    return hit
  }
  const pending = (async () => {
    const page = loadedPage ?? (await pdf.getPage(index + 1))
    try {
      const [textContent, rawAnnotations] = await Promise.all([page.getTextContent(), page.getAnnotations({ intent: 'display' })])
      const searchMap = getSearchMap(pdf)
      if (!searchMap.has(index)) searchMap.set(index, Promise.resolve(buildSearchHaystack(textContent)))
      const links: CachedPdfPage['links'] = []
      for (const annotation of rawAnnotations) {
        const href = typeof annotation.url === 'string' ? annotation.url : undefined
        if (
          !href
          || href.length > 4096
          || !/^https?:\/\//iu.test(href)
          || !Array.isArray(annotation.rect)
          || annotation.rect.length !== 4
          || !annotation.rect.every((value: unknown) => typeof value === 'number' && Number.isFinite(value))
        )
          continue
        links.push({ href, rect: annotation.rect as [number, number, number, number] })
      }
      return { textContent, links }
    } finally {
      if (!loadedPage) page.cleanup()
    }
  })().catch(error => {
    byPage.delete(index)
    throw error
  })
  byPage.set(index, pending)
  while (byPage.size > MAX_CACHED_RENDER_PAGES) {
    const oldest = byPage.keys().next().value
    if (oldest === undefined) break
    byPage.delete(oldest)
  }
  return pending
}

/**
 * Extracts and caches only the compact lowercase search string for a page, skipping annotation IPC and releasing
 * PDFPageProxy operator caches immediately on unvisited pages so full-document search stays fast and low-memory.
 */
function readPdfSearchHaystack(
  pdf: PDFDocumentProxy,
  index: number,
): { cached: true; promise: Promise<string> } | { cached: false; promise: Promise<string> } {
  const searchMap = getSearchMap(pdf)
  const hit = searchMap.get(index)
  if (hit) return { cached: true, promise: hit }
  const pending = (async () => {
    const rendered = pageRenderCache.get(pdf)?.get(index)
    if (rendered) {
      const { textContent } = await rendered
      return buildSearchHaystack(textContent)
    }
    const page = await pdf.getPage(index + 1)
    try {
      const textContent = await page.getTextContent()
      return buildSearchHaystack(textContent)
    } finally {
      if (!pageRenderCache.get(pdf)?.has(index)) page.cleanup()
    }
  })().catch(error => {
    searchMap.delete(index)
    throw error
  })
  searchMap.set(index, pending)
  return { cached: false, promise: pending }
}

function applyPdfHighlights(container: HTMLElement, index: number, query: string): void {
  if (!('highlights' in CSS) || typeof Highlight === 'undefined') return
  const key = `latch-pdf-${index}`
  const trimmed = query.trim()
  if (!trimmed) {
    CSS.highlights.delete(key)
    return
  }
  const needle = trimmed.toLocaleLowerCase()
  const walker = globalThis.document.createTreeWalker(container, NodeFilter.SHOW_TEXT)
  const nodes: Array<{ node: Text; start: number; end: number }> = []
  let combined = ''
  let preserveCrossSpan = true
  for (let current = walker.nextNode(); current; current = walker.nextNode()) {
    if (!(current instanceof Text)) continue
    const raw = current.nodeValue ?? ''
    if (!raw) continue
    const lower = raw.toLocaleLowerCase()
    if (lower.length !== raw.length) preserveCrossSpan = false
    const start = combined.length
    combined += lower
    nodes.push({ node: current, start, end: combined.length })
  }
  const ranges: Range[] = []
  if (preserveCrossSpan && nodes.length > 0) {
    const locate = (offset: number) => {
      let lo = 0,
        hi = nodes.length - 1
      while (lo < hi) {
        const mid = (lo + hi) >> 1
        if (nodes[mid]!.end <= offset) lo = mid + 1
        else hi = mid
      }
      const hit = nodes[lo]!
      return { node: hit.node, offset: Math.max(0, Math.min(hit.node.length, offset - hit.start)) }
    }
    let from = 0
    while (from <= combined.length - needle.length) {
      const at = combined.indexOf(needle, from)
      if (at < 0) break
      const startPos = locate(at),
        endPos = locate(at + needle.length - 1)
      const range = globalThis.document.createRange()
      range.setStart(startPos.node, startPos.offset)
      range.setEnd(endPos.node, Math.min(endPos.node.length, endPos.offset + 1))
      ranges.push(range)
      from = at + Math.max(1, needle.length)
    }
  } else {
    for (const { node } of nodes) {
      const raw = node.nodeValue ?? '',
        lower = raw.toLocaleLowerCase()
      let from = 0
      while (from <= lower.length - needle.length) {
        const at = lower.indexOf(needle, from)
        if (at < 0) break
        const range = globalThis.document.createRange()
        range.setStart(node, Math.min(raw.length, at))
        range.setEnd(node, Math.min(raw.length, at + needle.length))
        ranges.push(range)
        from = at + Math.max(1, needle.length)
      }
    }
  }
  if (ranges.length > 0) CSS.highlights.set(key, new Highlight(...ranges))
  else CSS.highlights.delete(key)
}

function PdfPage({
  document: pdf,
  index,
  width,
  rasterWidth,
  fit,
  percent,
  query,
  onRendered,
  onDimensions,
}: {
  document: PDFDocumentProxy
  index: number
  width: number
  rasterWidth: number
  fit: boolean
  percent: number
  query: string
  onRendered(index: number, view: string): void
  onDimensions(width: number, height: number): void
}) {
  const canvas = useRef<HTMLCanvasElement>(null),
    text = useRef<HTMLDivElement>(null),
    intrinsic = useRef<{ width: number; height: number } | undefined>(undefined),
    liveWidth = useRef(width),
    [height, setHeight] = useState(1000),
    [failed, setFailed] = useState(false),
    [textReady, setTextReady] = useState(0)
  liveWidth.current = width
  const callbacks = useRef({ onRendered, onDimensions })
  callbacks.current = { onRendered, onDimensions }

  useLayoutEffect(() => {
    const pageSize = intrinsic.current
    if (!pageSize) return
    const ratio = Math.min(devicePixelRatio || 1, 2)
    const scale = pdfScale(pageSize.width, pageSize.height, width, { fit, percent }, ratio)
    const displayW = pageSize.width * scale
    const displayH = pageSize.height * scale
    setHeight(displayH)
    if (canvas.current && canvas.current.width > 0) {
      canvas.current.style.width = `${displayW}px`
      canvas.current.style.height = `${displayH}px`
    }
  }, [width, fit, percent])

  useEffect(
    () => () => {
      intrinsic.current = undefined
      text.current?.replaceChildren()
      if (canvas.current) {
        canvas.current.width = 0
        canvas.current.height = 0
      }
      if ('highlights' in CSS) CSS.highlights.delete(`latch-pdf-${index}`)
    },
    [pdf, index],
  )

  useEffect(() => {
    setFailed(false)
    let disposed = false,
      page: PDFPageProxy | undefined,
      render: ReturnType<PDFPageProxy['render']> | undefined,
      layer: TextLayer | undefined
    const buffer = globalThis.document.createElement('canvas')
    void pdf
      .getPage(index + 1)
      .then(async loaded => {
        if (disposed) return
        page = loaded
        const base = loaded.getViewport({ scale: 1 }),
          ratio = Math.min(devicePixelRatio || 1, 2),
          scale = pdfScale(base.width, base.height, rasterWidth, { fit, percent }, ratio),
          viewport = loaded.getViewport({ scale })
        if (!canvas.current || !text.current) return
        intrinsic.current = { width: base.width, height: base.height }
        if (index === 0) callbacks.current.onDimensions(base.width, base.height)
        const activeScale = pdfScale(base.width, base.height, liveWidth.current, { fit, percent }, ratio)
        setHeight(base.height * activeScale)
        buffer.width = Math.ceil(viewport.width * ratio)
        buffer.height = Math.ceil(viewport.height * ratio)
        render = loaded.render({
          canvas: buffer,
          viewport,
          transform: ratio === 1 ? undefined : [ratio, 0, 0, ratio, 0, 0],
          annotationMode: 0,
        })
        const pageDataPromise = readPdfPageData(pdf, index, loaded)
        await render.promise
        if (disposed || !canvas.current || !text.current) return
        const commitScale = pdfScale(base.width, base.height, liveWidth.current, { fit, percent }, ratio)
        canvas.current.dataset.pdfScale = String(scale)
        canvas.current.width = buffer.width
        canvas.current.height = buffer.height
        canvas.current.style.width = `${base.width * commitScale}px`
        canvas.current.style.height = `${base.height * commitScale}px`
        canvas.current.getContext('2d')?.drawImage(buffer, 0, 0)
        buffer.width = 0
        buffer.height = 0
        // PDF selection spans use document-space line boxes rather than UI text metrics.
        const { textContent, links } = await pageDataPromise
        if (disposed || !text.current) return
        text.current.replaceChildren()
        text.current.style.width = `${viewport.width}px`
        text.current.style.height = `${viewport.height}px`
        text.current.style.lineHeight = '1'
        layer = new TextLayer({ textContentSource: textContent, container: text.current, viewport })
        await layer.render()
        if (disposed || !text.current) return
        for (const annotation of links) {
          const rectangle = [
              ...viewport.convertToViewportPoint(annotation.rect[0], annotation.rect[1]),
              ...viewport.convertToViewportPoint(annotation.rect[2], annotation.rect[3]),
            ],
            link = globalThis.document.createElement('a')
          link.href = annotation.href
          link.target = '_blank'
          link.rel = 'noopener noreferrer'
          link.setAttribute('aria-label', annotation.href)
          link.className = 'pdf-link'
          Object.assign(link.style, {
            left: `${Math.min(rectangle[0], rectangle[2])}px`,
            top: `${Math.min(rectangle[1], rectangle[3])}px`,
            width: `${Math.abs(rectangle[2] - rectangle[0])}px`,
            height: `${Math.abs(rectangle[3] - rectangle[1])}px`,
          })
          text.current.append(link)
        }
        setTextReady(v => v + 1)
        callbacks.current.onRendered(index, `${fit}:${percent}:${rasterWidth}`)
      })
      .catch(() => {
        if (!disposed) setFailed(true)
      })
    return () => {
      disposed = true
      render?.cancel()
      layer?.cancel()
      page?.cleanup()
      buffer.width = 0
      buffer.height = 0
    }
  }, [pdf, index, rasterWidth, fit, percent])

  useEffect(() => {
    if (!text.current) return
    applyPdfHighlights(text.current, index, query)
  }, [index, query, textReady])

  return (
    <div className="pdf-page" style={{ height }} aria-label={COPY.page(index + 1)}>
      {failed ? (
        <InlineNotice tone="error">{COPY.pageFailed}</InlineNotice>
      ) : (
        <>
          <canvas ref={canvas} />
          <div ref={text} className="pdf-text-layer" />
        </>
      )}
    </div>
  )
}

interface PdfResource {
  released?: boolean
  controller: AbortController
  worker: PDFWorker
  nativeWorker: Worker
  loading?: ReturnType<typeof getDocument>
}

function releasePdf(value: PdfResource) {
  if (value.released) return
  value.released = true
  value.controller.abort()
  void value.loading?.destroy().catch(() => {})
  value.worker.destroy()
  value.nativeWorker.terminate()
}

export default function PdfPreview({ file, read, versionKey, onQuote }: DocumentPreviewProps) {
  const [document, setDocument] = useState<PDFDocumentProxy>(),
    [error, setError] = useState<'partial' | 'cannotOpen'>(),
    [password, setPassword] = useState(''),
    [passwordRequest, setPasswordRequest] = useState<(text: string) => void>(),
    [fit, setFit] = useState(true),
    [percent, setPercent] = useState(100),
    [width, setWidth] = useState(480),
    [rasterWidth, setRasterWidth] = useState(480),
    [currentPage, setCurrentPage] = useState(0),
    [editingPage, setEditingPage] = useState(false),
    [pageDraft, setPageDraft] = useState('1'),
    [query, setQuery] = useState(''),
    [matches, setMatches] = useState<number[]>([]),
    [finding, setFinding] = useState(false),
    [matchIndex, setMatchIndex] = useState(0),
    [outline, setOutline] = useState<Array<{ title: string; page: number; depth: number }>>([]),
    [outlineOpen, setOutlineOpen] = useState(false)
  const [loadedVersion, setLoadedVersion] = useState(''),
    [quoteHint, setQuoteHint] = useState<'noQuote' | 'quoteUnavailable'>()
  const pageInputRef = useRef<HTMLInputElement>(null)
  const resource = useRef<PdfResource | undefined>(undefined),
    generation = useRef(0)
  const reading = useRef({ page: 0, offset: 0 })
  const [dimensions, setDimensions] = useState({ width: 612, height: 792 })
  const zoomState = useRef({ fit, percent })
  zoomState.current = { fit, percent }
  const currentWidth = useRef(rasterWidth)
  currentWidth.current = rasterWidth
  const zoomAnchor = useRef<{ page: number; x: number; y: number; pointX: number; pointY: number } | undefined>(undefined)
  const scroll = useRef<HTMLDivElement>(null),
    virtual = useVirtualizer({
      count: document?.numPages ?? 0,
      getScrollElement: () => scroll.current,
      estimateSize: () =>
        dimensions.height * pdfScale(dimensions.width, dimensions.height, width, { fit, percent }, devicePixelRatio || 1) + 16,
      overscan: 1,
    })

  const shownPercent = useMemo(() => {
    if (!fit) return percent
    const ratio = typeof devicePixelRatio === 'number' && devicePixelRatio > 0 ? devicePixelRatio : 1
    const scale = pdfScale(dimensions.width, dimensions.height, width, { fit: true, percent }, ratio)
    return pdfPercent((scale / PDF_CSS_SCALE) * 100)
  }, [fit, percent, dimensions.width, dimensions.height, width])

  const currentPercent = () => {
    if (!zoomState.current.fit) return zoomState.current.percent
    const node = scroll.current
    const canvas = Array.from(node?.querySelectorAll<HTMLCanvasElement>('.pdf-page canvas') ?? []).find(canvas => {
      const rect = canvas.getBoundingClientRect(),
        bounds = node!.getBoundingClientRect()
      return rect.bottom > bounds.top && rect.top < bounds.bottom
    })
    const scale = Number(canvas?.dataset.pdfScale)
    return pdfPercent(Number.isFinite(scale) && scale > 0 ? (scale / PDF_CSS_SCALE) * 100 : shownPercent)
  }

  const changeZoom = (next: number | 'fit', pointX?: number, pointY?: number) => {
    const node = scroll.current
    if (!node) return
    const value = next === 'fit' ? { fit: true, percent: zoomState.current.percent } : { fit: false, percent: pdfPercent(next) }
    if (value.fit === zoomState.current.fit && value.percent === zoomState.current.percent) return
    const bounds = node.getBoundingClientRect()
    const slots = Array.from(node.querySelectorAll<HTMLElement>('.pdf-page-slot'))
    const probeY = pointY ?? node.clientHeight / 2
    const slot =
      slots.find(item => {
        const rect = item.getBoundingClientRect()
        return rect.top <= bounds.top + probeY && rect.bottom > bounds.top + probeY
      }) ?? slots.find(item => item.getBoundingClientRect().bottom > bounds.top)
    const page = slot?.querySelector('.pdf-page'),
      rect = page?.getBoundingClientRect()
    if (slot && rect?.width && rect.height) {
      const topPinned = pointY === undefined && rect.top >= bounds.top - 4 && rect.top <= bounds.top + 32
      const x = pointX ?? node.clientWidth / 2,
        y = topPinned ? Math.max(0, rect.top - bounds.top) : probeY
      zoomAnchor.current = {
        page: Number(slot.dataset.index),
        x: Math.max(0, Math.min(1, (bounds.left + x - rect.left) / rect.width)),
        y: topPinned ? 0 : Math.max(0, Math.min(1, (bounds.top + y - rect.top) / rect.height)),
        pointX: x,
        pointY: y,
      }
    }
    zoomState.current = value
    setFit(value.fit)
    setPercent(value.percent)
  }
  const zoom = useRef({ changeZoom, currentPercent })
  zoom.current = { changeZoom, currentPercent }
  const restoreZoomAnchor = (index: number, view: string) => {
    if (view !== `${zoomState.current.fit}:${zoomState.current.percent}:${currentWidth.current}`) return
    const anchor = zoomAnchor.current
    if (!anchor || anchor.page !== index) return
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (zoomAnchor.current !== anchor) return
        const node = scroll.current,
          page = node?.querySelector<HTMLElement>(`[data-index="${index}"] .pdf-page`)
        if (!node || !page) return
        const bounds = node.getBoundingClientRect(),
          rect = page.getBoundingClientRect()
        node.scrollTop += rect.top - bounds.top + anchor.y * rect.height - anchor.pointY
        node.scrollLeft += rect.left - bounds.left + anchor.x * rect.width - anchor.pointX
        zoomAnchor.current = undefined
      }),
    )
  }
  const goToPage = (targetIndex: number) => {
    if (!document) return
    const clamped = Math.max(0, Math.min(document.numPages - 1, targetIndex))
    // An explicit reading action supersedes a zoom render that may still finish on the previous page.
    zoomAnchor.current = undefined
    reading.current = { page: clamped, offset: 0 }
    setCurrentPage(clamped)
    virtual.scrollToIndex(clamped, { align: 'start' })
  }
  useLayoutEffect(() => {
    virtual.measure()
    if (zoomAnchor.current) virtual.scrollToIndex(zoomAnchor.current.page, { align: 'start' })
  }, [fit, percent, width, dimensions, virtual])
  useEffect(() => {
    const node = scroll.current
    if (!node) return
    let pinch: { distance: number; percent: number } | undefined
    const distance = (touches: TouchList) =>
      Math.hypot(touches[0]!.clientX - touches[1]!.clientX, touches[0]!.clientY - touches[1]!.clientY)
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return
      event.preventDefault()
      const bounds = node.getBoundingClientRect()
      zoom.current.changeZoom(
        zoom.current.currentPercent() * Math.exp(-event.deltaY / 400),
        event.clientX - bounds.left,
        event.clientY - bounds.top,
      )
    }
    const start = (event: TouchEvent) => {
      pinch = event.touches.length === 2 ? { distance: distance(event.touches), percent: zoom.current.currentPercent() } : undefined
    }
    const move = (event: TouchEvent) => {
      if (!pinch || event.touches.length !== 2 || pinch.distance <= 0) return
      event.preventDefault()
      const bounds = node.getBoundingClientRect()
      zoom.current.changeZoom(
        (pinch.percent * distance(event.touches)) / pinch.distance,
        (event.touches[0]!.clientX + event.touches[1]!.clientX) / 2 - bounds.left,
        (event.touches[0]!.clientY + event.touches[1]!.clientY) / 2 - bounds.top,
      )
    }
    const end = (event: TouchEvent) => {
      if (event.touches.length < 2) pinch = undefined
    }
    node.addEventListener('wheel', wheel, { passive: false })
    node.addEventListener('touchstart', start, { passive: true })
    node.addEventListener('touchmove', move, { passive: false })
    node.addEventListener('touchend', end)
    node.addEventListener('touchcancel', end)
    return () => {
      node.removeEventListener('wheel', wheel)
      node.removeEventListener('touchstart', start)
      node.removeEventListener('touchmove', move)
      node.removeEventListener('touchend', end)
      node.removeEventListener('touchcancel', end)
    }
  }, [document])
  useEffect(
    () => () => {
      if (resource.current) releasePdf(resource.current)
      resource.current = undefined
    },
    [],
  )
  useLayoutEffect(() => {
    if (!document) return
    const restored = Math.min(reading.current.page, document.numPages - 1)
    virtual.scrollToIndex(restored, { align: 'start' })
    if (scroll.current) scroll.current.scrollTop += reading.current.offset
    setCurrentPage(restored)
  }, [document])
  useEffect(() => {
    const controller = new AbortController(),
      nativeWorker = new Worker(trustedScriptUrl(pdfWorkerUrl), { type: 'module' }),
      worker = PDFWorker.create({ port: nativeWorker })
    const entry: PdfResource = { controller, worker, nativeWorker },
      currentGeneration = ++generation.current
    setError(undefined)
    let loading: ReturnType<typeof getDocument> | undefined
    class Ranges extends PDFDataRangeTransport {
      requestDataRange(start: number, end: number) {
        void read(start, end - 1, controller.signal).then(
          data => {
            if (!controller.signal.aborted) this.onDataRange(start, new Uint8Array(data))
          },
          () => {
            if (!controller.signal.aborted && currentGeneration === generation.current) setError('partial')
            releasePdf(entry)
          },
        )
      }
      abort() {
        controller.abort()
      }
    }
    void read(0, Math.min(file.size - 1, 65535), controller.signal)
      .then(initial => {
        if (controller.signal.aborted) return
        const parameters = {
          range: new Ranges(file.size, new Uint8Array(initial), false),
          worker,
          rangeChunkSize: 1024 * 1024,
          disableAutoFetch: true,
          disableStream: true,
          isEvalSupported: false,
          enableXfa: false,
          maxImageSize: 64e6,
          useWasm: false,
          useWorkerFetch: false,
          BinaryDataFactory: SafeBinaryData,
          cMapPacked: true,
          verbosity: 0,
        }
        loading = getDocument(parameters)
        entry.loading = loading
        loading.onPassword = (update: (text: string) => void) => {
          if (currentGeneration === generation.current) setPasswordRequest(() => update)
        }
        return loading.promise
      })
      .then(async pdf => {
        if (!pdf || controller.signal.aborted) return
        if (pdf.numPages > 10_000) throw new Error('too-many-pages')
        if (resource.current && resource.current !== entry) releasePdf(resource.current)
        resource.current = entry
        setLoadedVersion(versionKey)
        setDocument(pdf)
        setError(undefined)
        setPasswordRequest(undefined)
        const tree = await pdf.getOutline()
        const links: Array<{ title: string; page: number; depth: number }> = []
        const visit = async (items: typeof tree, depth = 0) => {
          if (!items || depth > 10) return
          for (const item of items.slice(0, 500)) {
            if (controller.signal.aborted || links.length >= 500) break
            try {
              const destination = typeof item.dest === 'string' ? await pdf.getDestination(item.dest) : item.dest
              if (destination && destination.length) {
                const target = typeof destination[0] === 'number' ? destination[0] : await pdf.getPageIndex(destination[0])
                if (Number.isInteger(target) && target >= 0 && target < pdf.numPages)
                  links.push({ title: String(item.title).slice(0, 500), page: target, depth: Math.min(depth, 3) })
              }
            } catch {
              /* A malformed bookmark does not block the PDF. */
            }
            await visit(item.items, depth + 1)
          }
        }
        await visit(tree)
        if (!controller.signal.aborted) setOutline(links)
      })
      .catch(() => {
        if (!controller.signal.aborted) setError('cannotOpen')
        if (resource.current !== entry) releasePdf(entry)
      })
    return () => {
      if (resource.current !== entry) releasePdf(entry)
    }
  }, [read, file.size, versionKey])
  useEffect(() => {
    const element = scroll.current
    if (!element) return
    let timer: ReturnType<typeof setTimeout> | undefined
    let raf = 0
    const applyWidth = (next: number) => {
      setWidth(prev => (prev === next ? prev : next))
      clearTimeout(timer)
      if (globalThis.document.documentElement.dataset.resizing !== undefined) {
        timer = setTimeout(() => setRasterWidth(element.clientWidth), 72)
      } else {
        setRasterWidth(prev => (prev === next ? prev : next))
      }
    }
    const observer = new ResizeObserver(() => {
      if (globalThis.document.documentElement.dataset.resizing !== undefined) {
        if (!raf) {
          raf = requestAnimationFrame(() => {
            raf = 0
            applyWidth(element.clientWidth)
          })
        }
        return
      }
      applyWidth(element.clientWidth)
    })
    observer.observe(element)
    applyWidth(element.clientWidth)
    return () => {
      cancelAnimationFrame(raf)
      clearTimeout(timer)
      observer.disconnect()
    }
  }, [document, outlineOpen])
  useEffect(() => {
    if (!document || !query.trim()) {
      setMatches([])
      setFinding(false)
      return
    }
    const needle = query.trim().toLocaleLowerCase()
    let cancelled = false
    setFinding(true)
    setMatches([])
    const timer = setTimeout(() => {
      void (async () => {
        const found: number[] = []
        let uncachedReads = 0
        for (let pageIdx = 0; pageIdx < Math.min(document.numPages, 1000) && found.length < 100; pageIdx++) {
          const entry = readPdfSearchHaystack(document, pageIdx)
          const searchHaystack = await entry.promise
          if (cancelled) return
          if (searchHaystack.includes(needle)) found.push(pageIdx)
          if (!entry.cached) {
            uncachedReads++
            if (uncachedReads % 24 === 0) await new Promise(resolve => setTimeout(resolve, 0))
            if (cancelled) return
          }
        }
        if (!cancelled) {
          setMatches(found)
          setMatchIndex(0)
          setFinding(false)
          if (found[0] !== undefined) goToPage(found[0])
        }
      })().catch(() => {
        if (!cancelled) setFinding(false)
      })
    }, 240)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [document, query])
  useEffect(() => {
    if (!editingPage) return
    pageInputRef.current?.focus()
    pageInputRef.current?.select()
  }, [editingPage])
  const quoteNow = useRef<() => void>(() => {})
  useViewerQuote(onQuote ? !!document && loadedVersion === versionKey : undefined, () => {
    quoteNow.current()
  })
  if (error && !document) return <InlineNotice tone="error">{COPY[error]}</InlineNotice>
  if (passwordRequest)
    return (
      <form
        className="document-password"
        onSubmit={event => {
          event.preventDefault()
          passwordRequest(password)
          setPassword('')
        }}>
        <TextField label={COPY.password} type="password" value={password} onChange={event => setPassword(event.target.value)} />
        <Button type="submit">{COPY.open}</Button>
      </form>
    )
  if (!document) return <Loading label={COPY.reading} />

  const index = Math.min(currentPage, document.numPages - 1)
  let activeOutline = -1
  for (let i = 0; i < outline.length; i++) {
    if (outline[i]!.page <= index) activeOutline = i
  }
  if (activeOutline < 0 && outline.length > 0) activeOutline = 0

  const openPageJump = () => {
    setPageDraft(String(index + 1))
    setEditingPage(true)
  }
  const commitPageJump = () => {
    setEditingPage(false)
    const parsed = Number.parseInt(pageDraft, 10)
    if (Number.isFinite(parsed) && parsed >= 1) goToPage(parsed - 1)
  }
  const stepMatch = (delta: 1 | -1) => {
    if (!matches.length) return
    const next = (matchIndex + delta + matches.length) % matches.length
    setMatchIndex(next)
    goToPage(matches[next]!)
  }

  const quote = async (source: 'page' | 'selection') => {
    if (!onQuote || loadedVersion !== versionKey) return
    if (source === 'selection') {
      const value = selectedQuote(scroll.current)
      if (value) {
        setQuoteHint(undefined)
        onQuote(value)
        return
      }
    }
    const active = document,
      activeGeneration = generation.current
    try {
      const { textContent } = await readPdfPageData(active, index)
      if (activeGeneration !== generation.current) return
      let excerpt = ''
      for (const item of textContent.items) {
        if ('str' in item) excerpt += item.str.slice(0, 2001 - excerpt.length) + (item.hasEOL ? '\n' : ' ')
        if (excerpt.length >= 2000) break
      }
      const text = boundedQuoteText(excerpt)
      if (text) {
        setQuoteHint(undefined)
        onQuote({ text, page: index })
      } else setQuoteHint('noQuote')
    } catch {
      if (activeGeneration === generation.current) setQuoteHint('quoteUnavailable')
    }
  }
  quoteNow.current = () => {
    void quote('selection')
  }
  return (
    <div
      className="document-preview"
      onKeyDown={event => {
        if (event.target instanceof Element && event.target.closest('input,textarea,select,[contenteditable=true]')) return
        const command = pdfZoomKey({ ...event, isComposing: event.nativeEvent.isComposing })
        if (command) {
          event.preventDefault()
          event.stopPropagation()
          changeZoom(command === 'fit' ? 'fit' : currentPercent() + (command === 'in' ? 10 : -10))
          return
        }
        if (
          !event.metaKey
          && !event.ctrlKey
          && !event.altKey
          && !event.shiftKey
          && !event.nativeEvent.isComposing
          && !(globalThis.window.getSelection()?.toString().length ?? 0)
        ) {
          if (event.key === 'ArrowLeft' && index > 0) {
            event.preventDefault()
            goToPage(index - 1)
          } else if (event.key === 'ArrowRight' && index + 1 < document.numPages) {
            event.preventDefault()
            goToPage(index + 1)
          }
        }
      }}>
      <div className="document-preview-controls">
        {outline.length > 0 && (
          <>
            <Button size="sm" variant="ghost" icon={List} aria-pressed={outlineOpen} onClick={() => setOutlineOpen(open => !open)}>
              {COPY.contents}
            </Button>
            <span className="document-preview-sep" aria-hidden="true" />
          </>
        )}
        <div className="document-preview-group">
          <IconButton size="xs" label={COPY.previous} icon={ArrowLeft} disabled={index === 0} onClick={() => goToPage(index - 1)} />
          {editingPage ? (
            <form
              className="pdf-page-jump-form"
              onSubmit={event => {
                event.preventDefault()
                commitPageJump()
              }}>
              <input
                ref={pageInputRef}
                className="pdf-page-jump-input"
                type="text"
                inputMode="numeric"
                aria-label={COPY.pageInput(document.numPages)}
                value={pageDraft}
                onChange={event => setPageDraft(event.target.value.replace(/[^\d]/gu, ''))}
                onBlur={commitPageJump}
                onKeyDown={event => {
                  if (event.key === 'Escape') {
                    event.preventDefault()
                    event.stopPropagation()
                    setEditingPage(false)
                  }
                }}
              />
              <span>
                / {document.numPages}
                {COPY.pagesSuffix}
              </span>
            </form>
          ) : document.numPages > 1 ? (
            <Tooltip content={COPY.jumpPage}>
              <button type="button" className="pdf-page-jump" onClick={openPageJump}>
                {`${index + 1} / ${document.numPages}${COPY.pagesSuffix}`}
              </button>
            </Tooltip>
          ) : (
            <span className="pdf-page-readout" role="status">
              {`${index + 1} / ${document.numPages}${COPY.pagesSuffix}`}
            </span>
          )}
          <IconButton
            size="xs"
            label={COPY.next}
            icon={ArrowRight}
            disabled={index + 1 === document.numPages}
            onClick={() => goToPage(index + 1)}
          />
        </div>
        <span className="document-preview-sep" aria-hidden="true" />
        <div className="document-preview-group">
          <IconButton
            size="xs"
            label={COPY.zoomOut}
            shortcut="⌘-"
            icon={Minus}
            disabled={shownPercent <= 10}
            onClick={() => changeZoom(shownPercent - 10)}
          />
          <span className="pdf-zoom-readout" aria-hidden="true">
            {shownPercent}%
          </span>
          <IconButton
            size="xs"
            label={COPY.zoomIn}
            shortcut="⌘+"
            icon={Plus}
            disabled={shownPercent >= 400}
            onClick={() => changeZoom(shownPercent + 10)}
          />
          <Button size="sm" variant="ghost" aria-pressed={fit} onClick={() => changeZoom(fit ? 100 : 'fit')}>
            {COPY.fit}
          </Button>
          <span className="sr-only" role="status" aria-label={COPY.zoom}>
            {fit ? COPY.fitWidth : `${percent}%`}
          </span>
        </div>
        <div
          className="document-preview-find"
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing && matches.length > 0) {
              event.preventDefault()
              stepMatch(event.shiftKey ? -1 : 1)
            }
          }}>
          <SearchField label={COPY.find} value={query} onValueChange={setQuery} />
          {query && (
            <Button size="sm" variant="ghost" disabled={!matches.length} onClick={() => stepMatch(1)}>
              {finding ? COPY.finding : COPY.matched(matches.length ? matchIndex + 1 : 0, matches.length)}
            </Button>
          )}
        </div>
      </div>
      {error && (
        <InlineNotice tone="warn">
          {COPY[error]}
          {COPY.kept}
        </InlineNotice>
      )}
      {quoteHint && (
        <span className="document-preview-caption" role="status">
          {COPY[quoteHint]}
        </span>
      )}
      {loadedVersion !== versionKey && !error && (
        <span className="document-preview-caption" role="status">
          {COPY.updating}
        </span>
      )}
      <div className="pdf-stage">
        {outlineOpen && outline.length > 0 && (
          <nav className="pdf-toc" aria-label={COPY.contents}>
            {outline.map((item, i) => (
              <button
                type="button"
                key={i}
                className="pdf-toc-item"
                data-depth={item.depth > 0 ? String(item.depth) : undefined}
                aria-current={i === activeOutline ? 'location' : undefined}
                onClick={() => {
                  goToPage(item.page)
                  if ((scroll.current?.clientWidth ?? 640) < 420) setOutlineOpen(false)
                }}>
                <span className="pdf-toc-title">{item.title}</span>
                <span className="pdf-toc-page">{item.page + 1}</span>
              </button>
            ))}
          </nav>
        )}
        <div
          className="pdf-scroll"
          ref={scroll}
          tabIndex={0}
          aria-label={COPY.pages}
          onScroll={() => {
            const top = scroll.current?.scrollTop ?? 0,
              first = pdfPageAt(virtual.getVirtualItems(), top)
            if (first) {
              reading.current = { page: first.index, offset: Math.max(0, top - first.start) }
              setCurrentPage(prev => (prev === first.index ? prev : first.index))
            }
          }}>
          <div className="pdf-pages" style={{ height: virtual.getTotalSize() }}>
            {virtual.getVirtualItems().map(item => (
              <div
                className="pdf-page-slot"
                key={item.key}
                ref={virtual.measureElement}
                data-index={item.index}
                style={{ transform: `translateY(${item.start}px)` }}>
                <PdfPage
                  document={document}
                  index={item.index}
                  width={width}
                  rasterWidth={rasterWidth}
                  fit={fit}
                  percent={percent}
                  query={query}
                  onRendered={restoreZoomAnchor}
                  onDimensions={(width, height) =>
                    setDimensions(previous => (previous.width === width && previous.height === height ? previous : { width, height }))
                  }
                />
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  )
}

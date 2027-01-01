import {
  Children,
  cloneElement,
  createContext,
  isValidElement,
  memo,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react'
import { useLasting, useMounted } from './hooks/useMounted.ts'
import Markdown, { type Components, type Options, type UrlTransform } from 'react-markdown'
import { gfm } from './markdown/gfm.ts'
import { withEmphasizedAutolinks } from './markdown/emphasizedAutolinks.ts'
import remarkMath from 'remark-math'
import { HighlightedCode, hasHighlightedTokens } from './preview/HighlightedCode.tsx'
import { MathFormula } from './preview/MathFormula.tsx'
import { useHeightTransition } from './hooks/useHeightTransition.ts'
import { ReplyViewport, useSeen } from './preview/viewportGate.ts'
export { ReplyViewport }
import { Diagram, drawsOnOpen } from './preview/Diagram.tsx'
import type { FrameInput } from './preview/types.ts'
import { normalizeMathDelimiters, restrictInlineMath } from './preview/math.ts'

import { ErrorBoundary } from './components/ErrorBoundary.tsx'
import { FileChip, FileRootContext, FileSession } from './components/FileChip.tsx'
import { FileOpenContext } from './preview/fileContext.ts'
import { FileSandbox } from './preview/FileSandbox.tsx'
import { drawableMedia, drawingTypeOf, mediaTypeOf, type ResolvedMedia } from './preview/fileImages.ts'
import {
  invalidateFileMedia,
  peekFileDrawing,
  peekFileMedia,
  resolveFileDrawingCached,
  resolveFileMediaCached,
} from './preview/mediaCache.ts'
import { InlineMedia } from './components/InlineMedia.tsx'
import { MessageLink } from './components/MessageLink.tsx'
import { KnownFilesContext, ReplySettled, useKnownFiles } from './components/FileReferences.tsx'
import { ReplyFileIcon } from './components/ReplyFileIcon.tsx'
import { hasHiddenCharacters, VisibleText } from './components/VisibleText.tsx'
import { codePathCandidate, linkTarget, namesPath, referenceName, referenceText, urlScheme } from './fileReference.ts'
import { exceedsMarkdownLimits, MAX_TREE_DEPTH, treeDepth } from './markdownNesting.ts'
import { createStreamingMarkdown, useStreamingMarkdown } from './markdown/renderBlocks.tsx'
import { codexDirectives } from './markdown/codexDirectives.ts'
import { plainBlock } from './markdown/plainBlocks.ts'
import { quotedEmphasis } from './markdown/quotedEmphasis.ts'
import { TerminalFillButton } from './components/TerminalFillButton.tsx'
import { isShellLanguage } from './panel/terminal/fill.ts'
import { FillPlace } from './panel/terminal/fills.ts'
import { Globe, Lightbulb, MessageSquareWarning } from 'lucide-react'
import { formatCodexFileTarget, hasCodexDirectiveSyntax, isGenerativeUiFenceLanguage } from '@latch-code/protocol'
import {
  AlertGlyph,
  CheckGlyph,
  ChevronDownGlyph,
  ChevronUpGlyph,
  CopyGlyph,
  ICON_STROKE,
  Icon,
  InfoGlyph,
  WarningGlyph,
  writeClipboard,
  type IconComponent,
} from '@latch-code/ui'
import { InlineColorCode } from './components/InlineColorCode.tsx'
import { parseInlineColor } from './markdown/inlineColor.ts'
import { WEB_LINK_BOUNDARY, webLinks } from './webLinks.ts'
import { GenerativeUiFence } from './generative-ui/GenerativeUiCard.tsx'
import { defineCopy, plural, useLocale } from './core/i18n.ts'
import { useApi } from './core/hostScope.tsx'
import { registerAuthorityCleanup } from './core/authorityRegistry.ts'

const COPY = defineCopy(
  {
    code: '代码',
    invisibleTip: '显示时已用 \\\\u{…} 标出；复制的内容保留原字符',
    invisible: '含不可见字符',
    copyCode: '复制代码',
    copied: '已复制',
    copy: '复制',
    foldedLines: (count: number) => `前 ${count} 行已收起`,
    namedCode: (language: string) => `${language} 代码`,
    codeContent: '代码内容',
    collapse: '收起代码',
    expand: (count: number) => `展开全部 ${count} 行`,
    copiedStatus: '代码已复制到剪贴板',
    copyFailed: '复制失败，请选中代码手动复制，或重试。',
    image: '图片',
    externalImage: '外部图片：',
    imagePrefix: '图片：',
    table: '表格，可横向滚动',
    footnotes: '注释',
    plainText: '按纯文本显示',
    alertNote: '说明',
    alertTip: '建议',
    alertImportant: '重点',
    alertWarning: '注意',
    alertCaution: '警告',
    browserComplete: '浏览器操作已结束',
  },
  {
    code: 'Code',
    invisibleTip: 'Shown as \\u{…}. Copies keep the original characters',
    invisible: 'Has invisible characters',
    copyCode: 'Copy code',
    copied: 'Copied',
    copy: 'Copy',
    foldedLines: (count: number) => plural(count, { one: 'First {n} line collapsed', other: 'First {n} lines collapsed' }),
    namedCode: (language: string) => `${language} code`,
    codeContent: 'Code',
    collapse: 'Collapse code',
    expand: (count: number) => `Show all ${count} lines`,
    copiedStatus: 'Code copied to the clipboard',
    copyFailed: 'Couldn’t copy. Select the code and copy it by hand, or try again.',
    image: 'Image',
    externalImage: 'External image: ',
    imagePrefix: 'Image: ',
    table: 'Table, scrolls sideways',
    footnotes: 'Footnotes',
    plainText: 'Shown as plain text',
    alertNote: 'Note',
    alertTip: 'Tip',
    alertImportant: 'Important',
    alertWarning: 'Warning',
    alertCaution: 'Caution',
    browserComplete: 'Browser step finished',
  },
)

export interface MarkdownFiles {
  path?: string
  onOpenFile?: (reference: string) => void
  resolveImage?: (reference: string, signal: AbortSignal) => Promise<{ url: string; width?: number; height?: number }>
  /** A reference as a picture, video or sound the Host authorized; a reply's files have it, a document's do not. */
  resolveMedia?: (reference: string, signal: AbortSignal, options?: { force?: boolean }) => Promise<ResolvedMedia>
  /** Synchronous peek into the in-memory authority-scoped media cache so revisited/prewarmed replies render on Frame 0. */
  peekMedia?: (reference: string) => ResolvedMedia | 'plain' | undefined
  /** Invalidates a cached media entry before retrying a lapsed handle or mid-stream miss. */
  invalidateMedia?: (reference: string) => void
  /** An SVG file a reply names, as the source of a drawing; a reply's files have it, a document's do not. */
  resolveDrawing?: (reference: string, signal: AbortSignal) => Promise<{ source: string }>
  /** Synchronous peek into the in-memory authority-scoped drawing cache. */
  peekDrawing?: (reference: string) => { source: string } | undefined
}
export interface MessageContentProps extends MarkdownFiles {
  text: string
  streaming?: boolean
  messageId?: string
  messageAt?: string
  renderFrame?: (input: FrameInput) => ReactNode
}

class TooDeep extends Error {}

/** Runs after parsing, before the recursive Markdown-to-HTML step. */
function limitDepth() {
  return (tree: Parameters<typeof treeDepth>[0]) => {
    if (treeDepth(tree) > MAX_TREE_DEPTH) throw new TooDeep()
  }
}

interface MarkdownNode {
  type: string
  url?: string
  value?: string
  lang?: string
  data?: { hProperties?: Record<string, unknown> }
  children?: MarkdownNode[]
  position?: { start: { offset?: number }; end: { offset?: number } }
}

const CJK_AUTOLINK_BEFORE =
  /^[\s([*_~"'\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}，。；！？：、（）【】《》“”‘’「」『』—…]$/u
const NON_PROSE_PARENTS = new Set(['link', 'linkReference', 'definition', 'code', 'inlineCode', 'image', 'imageReference', 'html'])

function splitProseAutolinks(value: string): MarkdownNode[] | undefined {
  if (!/https?:\/\//iu.test(value)) return undefined
  const found = webLinks(value).filter(({ start }) => start === 0 || CJK_AUTOLINK_BEFORE.test(value.charAt(start - 1)))
  if (found.length === 0) return undefined
  const out: MarkdownNode[] = []
  let at = 0
  for (const { start, end } of found) {
    if (start > at) out.push({ type: 'text', value: value.slice(at, start) })
    const raw = value.slice(start, end)
    out.push({ type: 'link', url: raw, children: [{ type: 'text', value: raw }] })
    at = end
  }
  if (at < value.length) out.push({ type: 'text', value: value.slice(at) })
  return out
}

/**
 * GFM autolinks assume ASCII whitespace around URLs: in Chinese prose (`推送：https://…/pull/89。新…`), they neither start
 * after CJK characters/fullwidth punctuation nor stop before `。，；：！？`. Trim overrun bare GFM autolinks and link CJK-adjacent URLs.
 */
function cjkAutolinks() {
  const walk = (parent: MarkdownNode) => {
    const children = parent.children
    if (!children || NON_PROSE_PARENTS.has(parent.type)) return
    let next: MarkdownNode[] | undefined
    for (let index = 0; index < children.length; index++) {
      const node = children[index]!
      let replacement: MarkdownNode[] | undefined
      if (node.type === 'link' && node.children?.length === 1 && node.children[0]?.type === 'text') {
        const raw = node.children[0].value ?? ''
        const start = node.position?.start.offset
        const end = node.position?.end.offset
        const isBareLiteral = /^https?:\/\//iu.test(raw) && start !== undefined && end !== undefined && end - start === raw.length
        // Only rescan a GFM link if webLinks could split it or trim its end.
        if (isBareLiteral && (WEB_LINK_BOUNDARY.test(raw) || /[)\]]|[.,;:!?]$/u.test(raw))) {
          const split = splitProseAutolinks(raw)
          if (split && (split.length > 1 || (split[0]?.type === 'link' && split[0].url !== raw))) {
            replacement = split
          }
        }
      } else if (node.type === 'text' && node.value) {
        replacement = splitProseAutolinks(node.value)
      } else {
        walk(node)
      }
      if (replacement) {
        next ??= children.slice(0, index)
        next.push(...replacement)
      } else if (next) {
        next.push(node)
      }
    }
    if (next) parent.children = next
  }
  return (tree: MarkdownNode, file?: { value?: unknown }) => {
    if (file?.value !== undefined && !/https?:\/\//iu.test(String(file.value))) return
    walk(tree)
  }
}

type GfmAlertKind = 'note' | 'tip' | 'important' | 'warning' | 'caution'
const GFM_ALERT_MARKER = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]+([^\n]*))?(?:\n([\s\S]*))?$/iu
const ALERT_ICONS: Record<GfmAlertKind, IconComponent> = {
  note: InfoGlyph,
  tip: Lightbulb,
  important: MessageSquareWarning,
  warning: WarningGlyph,
  caution: AlertGlyph,
}
function alertDefaultTitle(kind: GfmAlertKind): string {
  switch (kind) {
    case 'note':
      return COPY.alertNote
    case 'tip':
      return COPY.alertTip
    case 'important':
      return COPY.alertImportant
    case 'warning':
      return COPY.alertWarning
    case 'caution':
      return COPY.alertCaution
  }
}

/** Transforms GitHub-style `> [!NOTE]` … `> [!CAUTION]` blockquotes into semantic callouts while keeping nested Markdown intact. */
const GFM_ALERT_QUICK = /\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/iu
function gfmAlerts() {
  const walk = (parent: MarkdownNode) => {
    if (!parent.children) return
    for (const node of parent.children) {
      if (node.type === 'blockquote' && node.children?.length) {
        const firstBlock = node.children[0]
        const firstChild = firstBlock?.type === 'paragraph' ? firstBlock.children?.[0] : undefined
        const match = firstChild?.type === 'text' && firstChild.value ? GFM_ALERT_MARKER.exec(firstChild.value) : null
        if (match && firstBlock && firstBlock.children) {
          const kind = match[1]!.toLowerCase() as GfmAlertKind
          const sameLineText = (match[2] ?? '').trim()
          const hasLineBreak = firstChild!.value!.includes('\n')
          let customTitle: string | undefined
          if (hasLineBreak) {
            if (sameLineText) customTitle = sameLineText
            const rest = match[3] ?? ''
            if (rest) firstChild!.value = rest
            else firstBlock.children.shift()
          } else if (firstBlock.children[1]?.type === 'break') {
            if (sameLineText) customTitle = sameLineText
            firstBlock.children.splice(0, 2)
          } else if (sameLineText || firstBlock.children.length > 1) {
            if (node.children.length > 1 && firstBlock.children.length === 1) {
              customTitle = sameLineText
              firstBlock.children.shift()
            } else {
              firstChild!.value = sameLineText ? (match[2] ?? '').replace(/^[ \t]+/u, '') : ''
              if (!firstChild!.value) firstBlock.children.shift()
            }
          } else {
            firstBlock.children.shift()
          }
          if (firstBlock.children.length === 0) node.children.shift()
          node.data = {
            ...node.data,
            hProperties: {
              ...(node.data?.hProperties ?? {}),
              'data-alert': kind,
              ...(customTitle ? { 'data-alert-title': customTitle } : {}),
            },
          }
        }
      }
      walk(node)
    }
  }
  return (tree: MarkdownNode, file?: { value?: unknown }) => {
    if (file?.value !== undefined && !GFM_ALERT_QUICK.test(String(file.value))) return
    walk(tree)
  }
}
const BLOCK_PARENTS = new Set(['root', 'blockquote', 'listItem', 'footnoteDefinition'])
const LINE_BREAK = /^<br\s*\/?>$/iu
const COMMENT = /^<!--(?:(?!-->)[\s\S])*-->\s*$/u
const DISCLOSURE_TAG = /<\/?(?:details|summary)(?:\s[^<>]*)?>/giu

/**
 * What a reply's raw HTML reads as. A line break breaks the line and a comment says nothing to the reader; a disclosure
 * is its words, all shown. Anything else reads as the code it is, or as the text it is in a sentence.
 */
function literalNode(node: MarkdownNode, block: boolean): MarkdownNode[] {
  const value = node.value ?? ''
  if (COMMENT.test(value)) return []
  if (LINE_BREAK.test(value.trim())) return block ? [] : [{ type: 'break' }]
  if (!block) return [{ ...node, type: 'text' }]
  const words = value.replace(DISCLOSURE_TAG, '').trim()
  if (words !== value.trim() && !words.includes('<'))
    return words ? [{ type: 'paragraph', children: [{ type: 'text', value: words }] }] : []
  return [{ ...node, type: 'code', lang: 'html' }]
}

/** Raw HTML never becomes elements, and a reply's words must not vanish with it. Runs after `limitDepth`, which bounds this walk. */
function literalHtml() {
  const walk = (parent: MarkdownNode) => {
    if (!parent.children) return
    parent.children = parent.children.flatMap(node => {
      if (node.type === 'html') return literalNode(node, BLOCK_PARENTS.has(parent.type))
      walk(node)
      return [node]
    })
  }
  return walk
}

const REASONING_NODES = new Set(['root', 'paragraph', 'text', 'strong', 'emphasis', 'inlineCode', 'list', 'listItem', 'break'])

/**
 * Reasoning is drawn with paragraphs, lists, emphasis and inline code, and a fenced shell block as a code block, so its
 * command can be copied or typed in at a prompt (never run). Anything else Markdown would make of it (a link, an image,
 * a heading, a quote, other code blocks, HTML) reads as the characters it was written with: nothing in a thought
 * navigates, loads or runs. Runs after `limitDepth`, which bounds this walk.
 */
function reasoningOnly() {
  return (tree: MarkdownNode, file: { value: unknown }) => {
    const source = String(file.value)
    const walk = (parent: MarkdownNode) => {
      if (!parent.children) return
      parent.children = parent.children.map(node => {
        if (REASONING_NODES.has(node.type)) {
          walk(node)
          return node
        }
        if (node.type === 'code' && BLOCK_PARENTS.has(parent.type) && isShellLanguage(node.lang ?? undefined)) return node
        const start = node.position?.start.offset
        const end = node.position?.end.offset
        const written: MarkdownNode = { type: 'text', value: start === undefined || end === undefined ? '' : source.slice(start, end) }
        return BLOCK_PARENTS.has(parent.type) ? { type: 'paragraph', children: [written] } : written
      })
    }
    walk(tree)
  }
}

const markdownGuards = [restrictInlineMath, limitDepth]
const remarkPlugins = [gfm, remarkMath, ...markdownGuards, cjkAutolinks, gfmAlerts]
// No GFM and no math: a table, an address or a formula in a thought stays the text it is.
const reasoningPlugins = [quotedEmphasis, limitDepth, reasoningOnly]
const REASONING_ELEMENTS = ['p', 'strong', 'em', 'code', 'pre', 'ul', 'ol', 'li', 'br']
const replyPlugins = [...remarkPlugins, quotedEmphasis, literalHtml]
const replyPluginsWithDirectives = [
  gfm,
  remarkMath,
  ...markdownGuards,
  codexDirectives,
  cjkAutolinks,
  gfmAlerts,
  quotedEmphasis,
  literalHtml,
]
const replyPluginsWithoutMath = [gfm, quotedEmphasis, ...markdownGuards, cjkAutolinks, gfmAlerts, literalHtml]
const replyPluginsWithoutMathWithDirectives = [
  gfm,
  quotedEmphasis,
  ...markdownGuards,
  codexDirectives,
  cjkAutolinks,
  gfmAlerts,
  literalHtml,
]
const MarkdownFileContext = createContext<MarkdownFiles>({})
const relativeBase = 'https://markdown.invalid/'
const relativeOrigin = new URL(relativeBase).origin
const renderDocumentFrame = (input: FrameInput) => <FileSandbox {...input} />

/**
 * Keep navigation within ordinary web links; never pass executable URL schemes. A `file:` URI, and a file name with a
 * line number that only looks like a scheme (`report.md:12`), pass only to become a path chip, which never navigates.
 */
const safeUrl: UrlTransform = (value, key) => {
  const url = value.trim()
  if (!url || /[\u0000-\u001f\u007f\\]/.test(url) || url.startsWith('//')) return undefined

  const scheme = urlScheme(url)
  if (scheme === 'file' || (scheme === undefined && /^[^/?#]*:/u.test(url))) return url
  if (scheme && scheme !== 'http' && scheme !== 'https' && !(scheme === 'mailto' && key === 'href')) return undefined

  try {
    const parsed = new URL(url, relativeBase)
    if (!scheme && parsed.origin !== relativeOrigin) return undefined
    return url
  } catch {
    return undefined
  }
}

type CopyResult = { status: 'copied' | 'failed'; value: string } | null

/** Lines a long block shows: its first ones once closed, its newest ones while they arrive, with a line saying so. */
const COLLAPSED_LINES = 18
const TAIL_LINES = COLLAPSED_LINES - 1
/** Characters from which the browser lays out a block's code alone. */
const LONG_CODE = 10_000

/** A picture the turn's Harness generated, as its stored copy measures: bytes and pixels. */
export interface TurnPicture {
  size: number
  width?: number
  height?: number
}
/**
 * The pictures the reply's turn already shows as generated: a link or `![](…)` in the reply to the same file (the same
 * bytes and pixels, as the Host measures it) is that picture's 「下载原图」, and is not shown a second time.
 */
export const TurnPictured = createContext<readonly TurnPicture[]>([])
function samePicture(media: ResolvedMedia, picture: TurnPicture): boolean {
  return (
    media.kind === 'image'
    && media.size === picture.size
    && (picture.width === undefined || media.width === picture.width)
    && (picture.height === undefined || media.height === picture.height)
  )
}

const CodeBlock = memo(function CodeBlock({
  code,
  language,
  closed = true,
  note,
}: {
  code: string
  language?: string | undefined
  closed?: boolean
  /** A quiet word in the header, as for a drawing shown as its code. */
  note?: string
}) {
  const [expanded, setExpanded] = useState(false)
  const [copyResult, setCopyResult] = useState<CopyResult>(null)
  const [copying, setCopying] = useState(false)
  const codeId = useId()
  const pre = useRef<HTMLPreElement>(null)
  const prepareHeight = useHeightTransition(pre)
  const viewport = useContext(ReplyViewport)
  const held = useMemo(() => closed && hasHighlightedTokens(code, language), [closed, code, language])
  const seen = useSeen(pre, viewport, !!language && !held)
  const mounted = useMounted()
  const resetTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const lines = useMemo(() => (code ? code.split('\n').length - (code.endsWith('\n') ? 1 : 0) : 0), [code])
  const hidden = useMemo(() => hasHiddenCharacters(code), [code])
  const isLong = lines > COLLAPSED_LINES
  const collapsed = isLong && !expanded
  const tail = collapsed && !closed
  const copied = copyResult?.status === 'copied' && copyResult.value === code
  const failed = copyResult?.status === 'failed'

  useLasting(() => () => clearTimeout(resetTimer.current), [])

  async function copy() {
    setCopying(true)
    setCopyResult(null)
    clearTimeout(resetTimer.current)
    try {
      await writeClipboard(code)
      if (!mounted.current) return
      setCopyResult({ status: 'copied', value: code })
      resetTimer.current = setTimeout(() => setCopyResult(null), 2500)
    } catch {
      if (mounted.current) setCopyResult({ status: 'failed', value: code })
    } finally {
      if (mounted.current) setCopying(false)
    }
  }

  const isDiff = language === 'diff' || language === 'patch'

  return (
    <div
      className={`message-code${collapsed ? ' is-collapsed' : ''}${closed ? '' : ' is-open'}${tail ? ' is-tail' : ''}`}
      data-diff={isDiff ? '' : undefined}
      data-long={code.length >= LONG_CODE ? '' : undefined}>
      <div className="message-code-toolbar">
        <span className="message-code-language">{language || COPY.code}</span>
        {note && <span className="message-code-note">{note}</span>}
        {hidden && (
          <span className="message-code-hidden" title={COPY.invisibleTip}>
            {COPY.invisible}
          </span>
        )}
        {isShellLanguage(language) && <TerminalFillButton command={code} streaming={!closed} look="code" />}
        <button
          type="button"
          className="message-code-copy"
          onClick={() => void copy()}
          disabled={copying || !code}
          aria-label={COPY.copyCode}
          title={copied ? COPY.copied : COPY.copy}>
          {copied ? (
            <CheckGlyph size={14} nonScalingStroke strokeWidth={ICON_STROKE[14]} aria-hidden="true" />
          ) : (
            <CopyGlyph size={14} nonScalingStroke strokeWidth={ICON_STROKE[14]} aria-hidden="true" />
          )}
        </button>
      </div>
      {tail && <p className="message-code-tail-note">{COPY.foldedLines(lines - TAIL_LINES)}</p>}
      <pre ref={pre} id={codeId} aria-label={language ? COPY.namedCode(language) : COPY.codeContent}>
        <code>
          <HighlightedCode
            code={code}
            language={language}
            enabled={seen || held}
            streaming={!closed}
            {...(tail ? { tail: TAIL_LINES } : collapsed ? { colourLines: COLLAPSED_LINES + 1 } : {})}
          />
        </code>
      </pre>
      {isLong && (
        <button
          type="button"
          className="message-code-expand"
          aria-expanded={expanded}
          aria-controls={codeId}
          onClick={() => {
            prepareHeight(!expanded)
            setExpanded(value => !value)
          }}>
          {expanded ? COPY.collapse : COPY.expand(lines)}
          {expanded ? (
            <ChevronUpGlyph size={14} nonScalingStroke strokeWidth={ICON_STROKE[14]} aria-hidden="true" />
          ) : (
            <ChevronDownGlyph size={14} nonScalingStroke strokeWidth={ICON_STROKE[14]} aria-hidden="true" />
          )}
        </button>
      )}
      <span className="message-copy-status" role="status" aria-live="polite">
        {copied ? COPY.copiedStatus : ''}
      </span>
      {failed && (
        <p className="message-copy-error" role="alert">
          {COPY.copyFailed}
        </p>
      )}
    </div>
  )
})

/** The plain text of a rendered element, to tell a link whose text is its own path. */
function textOf(node: { type: string; value?: string; children?: unknown[] } | undefined): string {
  if (!node) return ''
  if (node.type === 'text') return node.value ?? ''
  return (node.children ?? []).map(child => textOf(child as Parameters<typeof textOf>[0])).join('')
}

const SourceText = createContext<{ source: string; offset: number; file?: boolean }>({ source: '', offset: 0 })
/**
 * The message a reply's blocks belong to. Apart from `SourceText`, which is part of each block drawn: a reply's time is
 * set again as it settles, and a renderer made anew for that would parse every block of it once more.
 */
const MessageOrigin = createContext<{ messageId?: string; messageAt?: string }>({})
/** Whether this Markdown block is already closed before the active streaming tail, allowing media to load mid-stream. */
const BlockSettled = createContext(true)
const FrameRenderer = createContext<((input: FrameInput) => ReactNode) | undefined>(undefined)
/**
 * Whether the code block at `start` has closed while the reply still arrives. A block with no fence has ended once
 * anything follows it. Inside a list item or a quote, every line of a fence carries that container's prefix.
 */
function codeClosed(source: string, start: number, end: number): boolean {
  const marker = /^ {0,3}(`{3,}|~{3,})[^\r\n]*(?:\r|\n)/u.exec(source.slice(start, end))?.[1]
  return marker ? fenceClosed(source, start, end, marker) : source.slice(end).trim() !== ''
}

/** Check only the last line of the parser's node. Unicode spaces belong to its content. */
function fenceClosed(source: string, start: number, end: number, marker: string) {
  const block = source.slice(start, end)
  const breakAt = Math.max(block.lastIndexOf('\n'), block.lastIndexOf('\r'))
  if (breakAt < marker.length) return false
  const ending = /^([ \t>]*)(`{3,}|~{3,}|\${2,})[ \t]*$/u.exec(block.slice(breakAt + 1))
  if (!ending || ending[2][0] !== marker[0] || ending[2].length < marker.length) return false
  if (!start || source[start - 1] === '\n' || source[start - 1] === '\r') return /^ {0,3}$/u.test(ending[1])
  const container = source
    .slice(Math.max(source.lastIndexOf('\n', start - 1), source.lastIndexOf('\r', start - 1)) + 1, start)
    .replace(/[^> \t]/gu, ' ')
    .replace(/> /gu, '> ?')
  return new RegExp(`^${container} {0,3}$`, 'u').test(ending[1])
}
function ClosedCode({ code, language, start, end }: { code: string; language?: string; start?: number; end?: number }) {
  const renderFrame = useContext(FrameRenderer)
  const { source, offset, file } = useContext(SourceText),
    { messageId, messageAt } = useContext(MessageOrigin),
    settled = useContext(ReplySettled)
  const delimited = start !== undefined && end !== undefined && codeClosed(source, start, end)
  const closed = settled || delimited
  if (!file && language && isGenerativeUiFenceLanguage(language))
    return (
      <GenerativeUiFence
        language={language}
        source={code}
        closed={closed}
        revisionId={messageId && start !== undefined ? JSON.stringify([messageId, offset + start]) : undefined}
        messageAt={messageAt}
      />
    )
  if (language === 'mermaid' && delimited && renderFrame) return <Diagram key={code} source={code} renderFrame={renderFrame} />
  if (language === 'svg' && delimited && renderFrame)
    return (
      <Diagram
        key={code}
        kind="svg"
        source={code}
        renderFrame={renderFrame}
        fallback={note => <CodeBlock code={code} language={language} note={note} />}
      />
    )
  return <CodeBlock code={code} language={language} closed={closed} />
}

function ClosedMath({ code, start, end }: { code: string; start?: number; end?: number }) {
  const { source } = useContext(SourceText)
  const marker = start === undefined ? undefined : /^\${2,}/u.exec(source.slice(start, end))?.[0]
  const closed = start !== undefined && end !== undefined && !!marker && fenceClosed(source, start, end, marker)
  return closed ? <MathFormula tex={code.trimEnd()} block /> : <CodeBlock code={code} language="math" closed={false} />
}

/** Suppresses nested chips and colour swatches inside explicit Markdown links and file-link buttons. */
const InsideLink = createContext(false)
const NO_CODE_PATHS: readonly string[] = []

/**
 * Inline code. In the desktop app, code that looks like a path (`deck.pptx`, `src/app.ts:12`) becomes a path chip
 * once the reply settled and the Host said it names a file; everything else stays code.
 */
function InlineCode({ children, ...props }: ComponentProps<'code'>) {
  const settled = useContext(ReplySettled)
  const insideLink = useContext(InsideLink)
  const text = typeof children === 'string' ? children : undefined
  const candidate = insideLink || text === undefined ? undefined : codePathCandidate(text)
  const files = useKnownFiles(candidate === undefined ? NO_CODE_PATHS : [candidate], settled)
  if (candidate !== undefined && files.length > 0) return <FileChip path={candidate} label={text} />
  const swatch = !insideLink && text !== undefined ? parseInlineColor(text) : undefined
  if (swatch && text !== undefined) return <InlineColorCode {...props} text={text} swatch={swatch} />
  return <code {...props}>{children}</code>
}

function relativeFile(reference: string, path?: string): string | undefined {
  if (!path || /^(?:[a-z][a-z0-9+.-]*:|\/)/iu.test(reference)) return reference
  const parts = path.split('/').slice(0, -1)
  for (const part of reference.split('/')) {
    if (part === '..') {
      if (!parts.length) return undefined
      parts.pop()
    } else if (part && part !== '.') parts.push(part)
  }
  return parts.join('/')
}
/**
 * A local file a reply or document names. `![](…)` and a link (`fallback` given: a reply's path chip) draw the picture,
 * video or sound it names once its block is closed (or immediately for complete `![](…)` tags) and nears the view, from a
 * handle the Host authorized: a picture alone, a video or sound above its chip. What the Host does not authorize as media
 * stays the chip or link it was. Pending media shows a calm skeleton placeholder instead of flashing an icon chip first.
 */
function MarkdownFile({
  reference,
  children,
  image = false,
  alt,
  fallback,
}: {
  reference: string
  children?: ReactNode
  image?: boolean
  alt?: string
  fallback?: ReactNode
}) {
  const files = useContext(MarkdownFileContext),
    replySettled = useContext(ReplySettled),
    blockSettled = useContext(BlockSettled),
    viewport = useContext(ReplyViewport),
    path = relativeFile(reference, files.path),
    anchor = useRef<HTMLSpanElement>(null),
    [value, setValue] = useState<{ key: string; media: ResolvedMedia }>(),
    // The Host answered and there is nothing to draw: the chip or link stays.
    [plainKey, setPlainKey] = useState<string>(),
    [failed, setFailed] = useState<string>(),
    // A handle idles out (15 minutes): the first failure asks the Host once more and resumes where playback stood.
    [retry, setRetry] = useState<{ key: string; at?: number }>(),
    // If a mid-stream resolve missed (file written slightly later), check once more when the whole reply settles.
    [recheck, setRecheck] = useState(0)
  const resolve = useMemo(
    () =>
      files.resolveMedia
      ?? (image && files.resolveImage
        ? (target: string, signal: AbortSignal) => files.resolveImage!(target, signal).then(found => ({ kind: 'image' as const, ...found }))
        : undefined),
    [files.resolveMedia, files.resolveImage, image],
  )
  const pictured = useContext(TurnPictured)
  const linked = fallback !== undefined && path ? mediaTypeOf(path) : undefined
  const wanted = !!path && !!resolve && (image || linked !== undefined)
  const seen = useSeen(anchor, viewport)
  // A new resolver is a new session or root: what an older one answered is not shown for it.
  const key = `${path ?? ''}\n${image}`
  const here = typeof location === 'undefined' ? 'http://localhost/' : location.href
  const cached = path && wanted && retry?.key !== key && recheck === 0 ? files.peekMedia?.(path) : undefined
  const cachedMedia = cached && cached !== 'plain' && drawableMedia(cached, here) ? cached : undefined
  const shown = failed === key ? undefined : value?.key === key ? value.media : cachedMedia
  const settledPlain = plainKey === key || (cached === 'plain' && replySettled)
  // Complete `![](…)` tags never come from `closeInline`, so they can resolve immediately while the turn streams.
  const canResolve = replySettled || blockSettled || image
  const ready = wanted && canResolve && (seen || retry?.key === key) && (!shown || retry?.key === key)
  const wasReplySettled = useRef(replySettled)
  useEffect(() => {
    const becameSettled = !wasReplySettled.current && replySettled
    wasReplySettled.current = replySettled
    if (becameSettled && path && wanted && !shown && (plainKey === key || cached === 'plain')) {
      files.invalidateMedia?.(path)
      setPlainKey(undefined)
      setRecheck(n => n + 1)
    }
  }, [replySettled, path, wanted, shown, plainKey, key, cached, files])
  useEffect(() => {
    if (!ready || !path || !resolve) return
    const force = retry?.key === key || recheck > 0
    const controller = new AbortController()
    void resolve(path, controller.signal, force ? { force: true } : undefined)
      .then(media => {
        if (controller.signal.aborted) return
        if (drawableMedia(media, location.href)) {
          setPlainKey(undefined)
          setValue({ key, media })
        } else setPlainKey(key)
      })
      .catch(() => {
        if (!controller.signal.aborted) setPlainKey(key)
      })
    return () => {
      controller.abort()
    }
  }, [ready, path, key, resolve, retry, recheck])
  if (shown && pictured.some(picture => samePicture(shown, picture))) return <span className="media-omitted" hidden />
  if (path && shown) {
    const label = alt || (typeof children === 'string' ? children : '') || referenceName(path)
    const media = (
      <InlineMedia
        media={shown}
        label={label}
        onFail={at => {
          files.invalidateMedia?.(path)
          setValue(undefined)
          if (retry?.key === key) setFailed(key)
          else setRetry({ key, ...(at ? { at } : {}) })
        }}
        {...(retry?.key === key && retry.at ? { startAt: retry.at } : {})}
        {...(resolve ? { refresh: signal => resolve(path, signal, { force: true }) } : {})}
        {...(files.onOpenFile ? { openInFiles: () => files.onOpenFile?.(path) } : {})}
      />
    )
    if (image || shown.kind === 'image') return media
    return (
      <span className="message-media" data-kind={shown.kind}>
        {media}
        <span className="message-media-caption">{fallback}</span>
      </span>
    )
  }
  const plain =
    fallback !== undefined ? (
      fallback
    ) : (
      <MarkdownFileLink reference={reference} path={path} image={image} alt={alt}>
        {children}
      </MarkdownFileLink>
    )
  // In a turn with a generated picture, a link to a picture waits unseen for the Host's answer instead of showing a chip
  // that may then go.
  const holdingDuplicate = wanted && pictured.length > 0 && (image || linked === 'image') && !settledPlain && failed !== key
  if (holdingDuplicate) return <span ref={anchor} className="media-omitted" />
  // Explicit `![](…)` reserves a calm breathing media box instead of flashing a file chip icon before the picture lands.
  const pendingImage = wanted && image && !settledPlain && failed !== key
  if (pendingImage && path) {
    return (
      <span
        ref={anchor}
        className="inline-media inline-media-frame inline-media-pending ui-skeleton"
        data-type="image"
        aria-hidden="true"
      />
    )
  }
  // A media link actively resolving avoids flashing a file-type icon chip for a few milliseconds before becoming media.
  const pendingLink = wanted && ready && linked !== undefined && !settledPlain && failed !== key
  if (pendingLink) return <span ref={anchor} className="file-chip-pending ui-skeleton" aria-hidden="true" />
  return wanted ? <span ref={anchor}>{plain}</span> : plain
}

/** A paragraph that is one local SVG picture and nothing else: a drawing may take its place. */
const DrawingParagraph = createContext(false)
function soleDrawing(node: HastNode | undefined): boolean {
  const children = (node?.children ?? []).filter(child => child.type !== 'text' || child.value?.trim())
  const src = children[0]?.type === 'element' && children[0].tagName === 'img' ? children[0].properties?.src : undefined
  return children.length === 1 && typeof src === 'string' && !/^https?:/iu.test(src) && drawingTypeOf(src)
}

/**
 * `![](…)` of a local file: an SVG file alone in its paragraph is drawn like a ```svg fence where diagrams draw on their
 * own (a touch screen or WebKit keeps the chip, which opens the file); anything else as before.
 */
function MarkdownImage({ reference, alt }: { reference: string; alt?: string }) {
  const files = useContext(MarkdownFileContext),
    sole = useContext(DrawingParagraph)
  const path = relativeFile(reference, files.path)
  if (sole && path && files.resolveDrawing && drawingTypeOf(path) && drawsOnOpen())
    return <MarkdownDrawing reference={reference} path={path} {...(alt ? { alt } : {})} />
  return <MarkdownFile reference={reference} image {...(alt ? { alt } : {})} />
}

/**
 * An SVG file the reply names, once the reply settled and the place nears the view: its text is read through the
 * handle the Host authorized and drawn by the same frame and checks as a ```svg fence. What the Host does not answer
 * with, or what cannot be drawn, stays the file's chip.
 */
function MarkdownDrawing({ reference, path, alt }: { reference: string; path: string; alt?: string }) {
  const files = useContext(MarkdownFileContext),
    replySettled = useContext(ReplySettled),
    viewport = useContext(ReplyViewport),
    renderFrame = useContext(FrameRenderer),
    anchor = useRef<HTMLSpanElement>(null),
    seen = useSeen(anchor, viewport),
    [drawing, setDrawing] = useState<{ path: string; source: string }>(),
    [failedPath, setFailedPath] = useState<string>(),
    [recheck, setRecheck] = useState(0)
  const resolve = files.resolveDrawing
  const cached = files.peekDrawing?.(path)
  const shown = drawing?.path === path ? drawing : cached ? { path, source: cached.source } : undefined
  const ready = seen && !!renderFrame && !!resolve && !shown && failedPath !== path
  const wasReplySettled = useRef(replySettled)
  useEffect(() => {
    const becameSettled = !wasReplySettled.current && replySettled
    wasReplySettled.current = replySettled
    if (becameSettled && !shown && failedPath === path) {
      setFailedPath(undefined)
      setRecheck(n => n + 1)
    }
  }, [replySettled, shown, failedPath, path])
  useEffect(() => {
    if (!ready || !resolve) return
    const controller = new AbortController()
    void resolve(path, controller.signal)
      .then(found => {
        if (!controller.signal.aborted) setDrawing({ path, source: found.source })
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailedPath(path)
      })
    return () => {
      controller.abort()
    }
  }, [ready, path, resolve, recheck])
  const chip = <MarkdownFileLink reference={reference} path={path} image alt={alt} />
  if (shown && renderFrame)
    return <Diagram key={shown.source} kind="svg" source={shown.source} renderFrame={renderFrame} fallback={() => chip} />
  if (failedPath !== path && renderFrame && resolve) {
    return (
      <span
        ref={anchor}
        className="inline-media inline-media-frame inline-media-pending ui-skeleton"
        data-type="image"
        aria-hidden="true"
      />
    )
  }
  return <span ref={anchor}>{chip}</span>
}

function MarkdownFileLink({
  reference,
  path,
  children,
  image,
  alt,
}: {
  reference: string
  path: string | undefined
  children?: ReactNode
  image: boolean
  alt?: string | undefined
}) {
  const files = useContext(MarkdownFileContext)
  if (path && files.onOpenFile)
    return (
      <button type="button" className="message-local-link" onClick={() => files.onOpenFile?.(path)}>
        <ReplyFileIcon path={path} />
        {children ?? alt ?? reference}
      </button>
    )
  return <FileChip path={reference} label={children} image={image} alt={alt} />
}

interface HastNode {
  type: string
  value?: string
  tagName?: string
  properties?: Record<string, unknown>
  children?: HastNode[]
}

const INLINE_MEDIA_WRAPPER = new Set(['strong', 'em', 'del', 's', 'mark', 'span', 'sub', 'sup'])
// Bilateral separators connect peer items on either side; post-only punctuation (:：.。!！?？…) attaches only to what precedes it.
const MEDIA_SEP_BILATERAL_ONLY = /^(?:[,，、;；·•・/|—–―\s]+|[ \t]+-+[ \t]+)$/u
const MEDIA_SEP_LEAD = /^\s*(?:[,，、;；:：·•・/|—–―。！？…]+|[.!?]+(?=\s|$))\s*|^\s+-+(?:\s+|$)/u
const MEDIA_SEP_TRAIL = /(?:[ \t]*[,，、;；·•・/|—–―]+\s*|[ \t]+-+[ \t]+)$/u

function isPotentialMediaNode(child: HastNode | undefined): boolean {
  if (!child || child.type !== 'element') return false
  if (child.tagName === 'img') {
    const src = typeof child.properties?.src === 'string' ? child.properties.src : ''
    return src !== '' && !/^https?:/iu.test(src)
  }
  if (child.tagName === 'a') {
    const href = typeof child.properties?.href === 'string' ? child.properties.href : ''
    if (!href) return false
    const target = linkTarget(href, '')
    return target.kind === 'path' && mediaTypeOf(target.path) !== undefined
  }
  return false
}

function hasPotentialMedia(nodes: HastNode[] | undefined): boolean {
  if (!nodes) return false
  return nodes.some(
    child =>
      isPotentialMediaNode(child)
      || (child.type === 'element' && INLINE_MEDIA_WRAPPER.has(child.tagName ?? '') && hasPotentialMedia(child.children)),
  )
}

function wrapperBlocksMediaEdge(child: HastNode | undefined, edge: 'start' | 'end'): boolean {
  if (!child || child.type !== 'element' || !INLINE_MEDIA_WRAPPER.has(child.tagName ?? '')) return false
  const items = child.children?.filter(item => !(item.type === 'text' && !item.value)) ?? []
  const boundary = edge === 'start' ? items[0] : items.at(-1)
  if (!boundary || boundary.type === 'text') return true
  if (INLINE_MEDIA_WRAPPER.has(boundary.tagName ?? '')) return wrapperBlocksMediaEdge(boundary, edge)
  return !isPotentialMediaNode(boundary)
}

/**
 * Wraps punctuation separators sitting next to links that may turn into block media (`InlineMedia`), keeping them
 * visible while chips stay inline and letting CSS hide them once block media would strand them on a line of their own.
 */
function mediaFlowChildren(node: HastNode | undefined, children: ReactNode): ReactNode {
  if (!Array.isArray(children) || !hasPotentialMedia(node?.children)) return children
  const hast = node?.children?.length === children.length ? node.children : undefined
  const out: ReactNode[] = []
  children.forEach((child, index) => {
    if (typeof child !== 'string') {
      out.push(child)
      return
    }
    const prevIsElement = index > 0 && typeof children[index - 1] !== 'string' && !wrapperBlocksMediaEdge(hast?.[index - 1], 'end')
    const nextIsElement =
      index < children.length - 1 && typeof children[index + 1] !== 'string' && !wrapperBlocksMediaEdge(hast?.[index + 1], 'start')
    if (/\S/u.test(child) && MEDIA_SEP_BILATERAL_ONLY.test(child) && (prevIsElement || nextIsElement)) {
      const side = prevIsElement && nextIsElement ? 'between' : prevIsElement ? 'after' : 'before'
      out.push(
        <span key={`media-sep-${index}`} className="media-sep" data-sep={side}>
          {child}
        </span>,
      )
      return
    }
    let rest = child
    if (prevIsElement) {
      const lead = MEDIA_SEP_LEAD.exec(rest)
      if (lead) {
        out.push(
          <span key={`media-sep-lead-${index}`} className="media-sep" data-sep="after">
            {lead[0]}
          </span>,
        )
        rest = rest.slice(lead[0].length)
        if (!rest) return
      }
    }
    if (nextIsElement) {
      const trail = MEDIA_SEP_TRAIL.exec(rest)
      const head = trail ? rest.slice(0, trail.index) : ''
      if (trail && /\S/u.test(head)) {
        out.push(head)
        out.push(
          <span key={`media-sep-trail-${index}`} className="media-sep" data-sep="before">
            {trail[0]}
          </span>,
        )
        return
      }
    }
    out.push(rest)
  })
  return out
}

/**
 * Optional inline prose decorator (e.g. Agent Room `@Agent` / `#session` highlight chips).
 * Read at render time via context so `MessageContent`'s settled markdown drawings stay shared and cached.
 */
export const MessageInlineTextContext = createContext<((text: string) => ReactNode) | undefined>(undefined)

function decorateDirectStrings(children: ReactNode, decorate: (text: string) => ReactNode): ReactNode {
  if (typeof children === 'string') return decorate(children)
  if (!Array.isArray(children)) return children
  return Children.map(children, child => (typeof child === 'string' ? decorate(child) : child))
}

function DecoratedFlow({ node, children }: { node?: HastNode; children: ReactNode }) {
  const decorate = useContext(MessageInlineTextContext)
  const flowed = node ? mediaFlowChildren(node, children) : children
  if (!decorate) return <>{flowed}</>
  return <>{decorateDirectStrings(flowed, decorate)}</>
}

function Paragraph({ node, children, ...props }: ComponentProps<'p'> & { node?: unknown }) {
  const files = useContext(MarkdownFileContext)
  // A block drawing cannot sit inside a paragraph element.
  if (files.resolveDrawing && soleDrawing(node as HastNode | undefined) && drawsOnOpen())
    return (
      <div className="message-drawing-file">
        <DrawingParagraph.Provider value>{children}</DrawingParagraph.Provider>
      </div>
    )
  return (
    <p {...props}>
      <DecoratedFlow node={node as HastNode | undefined}>{children}</DecoratedFlow>
    </p>
  )
}

function ReplyTable({ node: _node, ...props }: ComponentProps<'table'> & { node?: unknown }) {
  return (
    <div className="message-table-scroll" role="region" aria-label={COPY.table}>
      <table {...props} />
    </div>
  )
}

// Component identities stay stable as tokens arrive, preserving code-block focus,
// expanded state, and the reader's scroll position.
const components = {
  p: Paragraph,
  li(this: void, { node, children, ...props }) {
    return (
      <li {...props}>
        <DecoratedFlow node={node as HastNode | undefined}>{children}</DecoratedFlow>
      </li>
    )
  },
  td(this: void, { node, children, ...props }) {
    return (
      <td {...props}>
        <DecoratedFlow node={node as HastNode | undefined}>{children}</DecoratedFlow>
      </td>
    )
  },
  th(this: void, { node, children, ...props }) {
    return (
      <th {...props}>
        <DecoratedFlow node={node as HastNode | undefined}>{children}</DecoratedFlow>
      </th>
    )
  },
  strong({ node, children, ...props }) {
    return (
      <strong {...props}>
        <DecoratedFlow node={node as HastNode | undefined}>{children}</DecoratedFlow>
      </strong>
    )
  },
  em({ node, children, ...props }) {
    return (
      <em {...props}>
        <DecoratedFlow node={node as HastNode | undefined}>{children}</DecoratedFlow>
      </em>
    )
  },
  del({ node, children, ...props }) {
    return (
      <del {...props}>
        <DecoratedFlow node={node as HastNode | undefined}>{children}</DecoratedFlow>
      </del>
    )
  },
  blockquote({
    node: _node,
    children,
    'data-alert': alertKind,
    'data-alert-title': alertTitle,
    ...props
  }: ComponentProps<'blockquote'> & { node?: unknown; 'data-alert'?: unknown; 'data-alert-title'?: unknown }) {
    if (typeof alertKind === 'string' && alertKind in ALERT_ICONS) {
      const kind = alertKind as GfmAlertKind
      const custom = typeof alertTitle === 'string' ? alertTitle : undefined
      return (
        <div className="message-alert" role="note" data-alert={kind}>
          <div className="message-alert-title">
            <Icon icon={ALERT_ICONS[kind]} size={16} />
            <span>{custom ? <VisibleText text={custom} /> : alertDefaultTitle(kind)}</span>
          </div>
          {Children.count(children) > 0 && (
            <div className="message-alert-body">
              <DecoratedFlow>{children}</DecoratedFlow>
            </div>
          )}
        </div>
      )
    }
    return (
      <blockquote {...props}>
        <DecoratedFlow>{children}</DecoratedFlow>
      </blockquote>
    )
  },
  h1({ node: _node, children, ...props }) {
    return (
      <h1 {...props}>
        <DecoratedFlow>{children}</DecoratedFlow>
      </h1>
    )
  },
  h3({ node: _node, children, ...props }) {
    return (
      <h3 {...props}>
        <DecoratedFlow>{children}</DecoratedFlow>
      </h3>
    )
  },
  h4({ node: _node, children, ...props }) {
    return (
      <h4 {...props}>
        <DecoratedFlow>{children}</DecoratedFlow>
      </h4>
    )
  },
  h5({ node: _node, children, ...props }) {
    return (
      <h5 {...props}>
        <DecoratedFlow>{children}</DecoratedFlow>
      </h5>
    )
  },
  h6({ node: _node, children, ...props }) {
    return (
      <h6 {...props}>
        <DecoratedFlow>{children}</DecoratedFlow>
      </h6>
    )
  },
  code({ node: _node, ...props }) {
    if (props.className?.includes('math-inline')) return <MathFormula tex={String(props.children)} />
    return <InlineCode {...props} />
  },
  // Network images stay explicit links. Only the parent can resolve a local reference to authorized bytes.
  img({ node: _node, src, alt }) {
    const label = alt?.trim() || COPY.image
    if (src && /^https?:/i.test(src))
      return (
        <a className="message-image" href={src} target="_blank" rel="noopener noreferrer">
          {COPY.externalImage}
          {label}
        </a>
      )
    const path = src ? referenceText(src) : undefined
    return path ? (
      <MarkdownImage reference={path} {...(alt?.trim() ? { alt: alt.trim() } : {})} />
    ) : (
      <span className="message-image">
        {COPY.imagePrefix}
        {label}
      </span>
    )
  },
  pre({ node, children }) {
    const codeNode = node?.children.find(child => child.type === 'element' && child.tagName === 'code')
    if (codeNode?.type !== 'element') return <pre>{children}</pre>
    const code = codeNode.children.map(child => (child.type === 'text' ? child.value : '')).join('')
    const classNames = Array.isArray(codeNode.properties.className) ? codeNode.properties.className.join(' ') : ''
    const language = /(?:^|\s)language-([a-z\d_+#.-]{1,32})(?=[\s,]|$)/i.exec(classNames)?.[1]
    if (classNames.includes('math-display'))
      return <ClosedMath code={code} start={node?.position?.start.offset} end={node?.position?.end.offset} />
    return <ClosedCode code={code} language={language} start={node?.position?.start.offset} end={node?.position?.end.offset} />
  },
  table: ReplyTable,
} satisfies Components

function directiveLine(value: unknown): number | undefined {
  if (typeof value !== 'string' || !/^[1-9]\d{0,7}$/u.test(value)) return undefined
  const num = Number(value)
  return Number.isSafeInteger(num) ? num : undefined
}

function renderDirectiveFileChip(
  rawPath: string,
  label: string | undefined,
  start: number | undefined,
  end: number | undefined,
  onOpenFile: ((reference: string) => void) | undefined,
): ReactNode {
  const formatted = formatCodexFileTarget(rawPath, start, end)
  const safePath = referenceText(formatted)
  if (!safePath) return <VisibleText text={label || formatted} />
  if (onOpenFile) {
    return (
      <MarkdownFileLink reference={safePath} path={safePath} image={false}>
        {label ?? safePath}
      </MarkdownFileLink>
    )
  }
  if (!label) return <FileChip path={safePath} />
  return namesPath(label, safePath) ? <FileChip path={safePath} label={label} /> : <FileChip path={safePath} label={label} mono={false} />
}

/**
 * The reply's element overrides. Only web and mail addresses are links, and footnotes of this reply; a file reference is
 * a path chip that never navigates the page, and anything else is its text. `id` keeps footnote ids apart per message.
 */
export function replyComponents(id: string, onOpenFile: ((reference: string) => void) | undefined): Components {
  return {
    ...components,
    div({
      node: _node,
      children,
      'data-codex-directive': directive,
      'data-directive-title': rawTitle,
      'data-directive-body': rawBody,
      'data-directive-file': rawFile,
      'data-directive-start': rawStart,
      'data-directive-end': rawEnd,
      'data-directive-priority': rawPriority,
      ...props
    }: ComponentProps<'div'> & {
      node?: unknown
      'data-codex-directive'?: unknown
      'data-directive-title'?: unknown
      'data-directive-body'?: unknown
      'data-directive-file'?: unknown
      'data-directive-start'?: unknown
      'data-directive-end'?: unknown
      'data-directive-priority'?: unknown
    }) {
      if (directive === 'browser-complete') {
        const title = typeof rawTitle === 'string' && rawTitle.trim() ? rawTitle.trim() : COPY.browserComplete
        return (
          <div className="message-directive message-directive-browser" role="note" data-directive="browser-complete">
            <Icon icon={Globe} size={14} className="message-directive-icon" />
            <span className="message-directive-title">
              <VisibleText text={title} />
            </span>
          </div>
        )
      }
      if (directive === 'code-comment') {
        const title = typeof rawTitle === 'string' && rawTitle.trim() ? rawTitle.trim() : undefined
        const body = typeof rawBody === 'string' && rawBody.trim() ? rawBody.trim() : undefined
        const file = typeof rawFile === 'string' && rawFile.trim() ? rawFile.trim() : undefined
        const start = directiveLine(rawStart)
        const end = directiveLine(rawEnd)
        const priority =
          typeof rawPriority === 'string' && /^[0-3]$/u.test(rawPriority) && !(title && /^\[?P[0-3]\]?\b/iu.test(title))
            ? `P${rawPriority}`
            : undefined
        const fileChip = file ? renderDirectiveFileChip(file, undefined, start, end, onOpenFile) : undefined
        return (
          <div className="message-directive message-directive-comment" role="note" data-directive="code-comment">
            {(priority || title || fileChip) && (
              <div className="message-directive-head">
                {priority && <span className="message-directive-priority">{priority}</span>}
                {title && (
                  <span className="message-directive-title">
                    <VisibleText text={title} />
                  </span>
                )}
                {fileChip && <span className="message-directive-file">{fileChip}</span>}
              </div>
            )}
            {body && (
              <p className="message-directive-body">
                <VisibleText text={body} />
              </p>
            )}
          </div>
        )
      }
      return <div {...props}>{children}</div>
    },
    span({
      node: _node,
      children,
      'data-codex-directive': directive,
      'data-directive-path': rawPath,
      'data-directive-label': rawLabel,
      'data-directive-start': rawStart,
      'data-directive-end': rawEnd,
      'data-directive-prompt': rawPrompt,
      ...props
    }: ComponentProps<'span'> & {
      node?: unknown
      'data-codex-directive'?: unknown
      'data-directive-path'?: unknown
      'data-directive-label'?: unknown
      'data-directive-start'?: unknown
      'data-directive-end'?: unknown
      'data-directive-prompt'?: unknown
    }) {
      if (directive === 'codex-file-citation' && typeof rawPath === 'string' && rawPath.trim()) {
        const label = typeof rawLabel === 'string' && rawLabel.trim() ? rawLabel.trim() : undefined
        return renderDirectiveFileChip(rawPath, label, directiveLine(rawStart), directiveLine(rawEnd), onOpenFile)
      }
      if (directive === 'codex-followup') {
        const text = (typeof rawLabel === 'string' && rawLabel.trim()) || (typeof rawPrompt === 'string' && rawPrompt.trim()) || ''
        return text ? (
          <span className="message-directive-followup">
            <VisibleText text={text} />
          </span>
        ) : null
      }
      return <span {...props}>{children}</span>
    },
    a({ node, children, href, 'aria-describedby': describedBy, ...props }) {
      if (!href) return <span>{children}</span>
      const target = linkTarget(href, `${id}-`)
      if (target.kind === 'text') return <span>{children}</span>
      // An explicit link owns the click, including when its label contains a known filename or colour literal in backticks.
      const label =
        children == null ? (
          children
        ) : (
          <InsideLink.Provider value>
            <KnownFilesContext.Provider value={null}>{children}</KnownFilesContext.Provider>
          </InsideLink.Provider>
        )
      if (target.kind === 'path') {
        if (onOpenFile) return <MarkdownFile reference={target.path}>{label}</MarkdownFile>
        const linkText = textOf(node).trim()
        // A label that is the path itself is drawn from its text, so its folders can give way to the file name.
        const chip = !linkText ? (
          <FileChip path={target.path} />
        ) : namesPath(linkText, target.path) ? (
          <FileChip path={target.path} label={linkText} />
        ) : (
          <FileChip path={target.path} label={label} mono={false} />
        )
        // A picture, video or sound the reply links to is drawn above its chip once the Host authorizes it.
        return mediaTypeOf(target.path) ? (
          <MarkdownFile reference={target.path} fallback={chip} {...(linkText ? { alt: linkText } : {})} />
        ) : (
          chip
        )
      }
      if (target.kind === 'web')
        return (
          <MessageLink {...props} href={href} aria-describedby={describedBy} label={textOf(node).trim()}>
            {label}
          </MessageLink>
        )
      return (
        <a {...props} href={href} aria-describedby={describedBy === 'footnote-label' ? `${id}-footnote-label` : describedBy}>
          {label}
        </a>
      )
    },
    h2({ node: _node, id: headingId, children, ...props }) {
      return (
        <h2 {...props} id={headingId === 'footnote-label' ? `${id}-footnote-label` : headingId}>
          <DecoratedFlow>{children}</DecoratedFlow>
        </h2>
      )
    },
  }
}

/**
 * Settled replies and reasoning already drawn, by their source and how they were drawn, so a conversation opened again
 * is not parsed again. The elements keep no state: what a row reads (its files, its session) it reads when it draws.
 * Bounded by an estimate of the memory the drawings hold (about 100 bytes per character of their source, the syntax
 * tree included), the one drawn or read longest ago going first; a drawing over half the budget is not kept.
 */
export function createSettledDrawings(options: { maxBytes: number; maxEntryBytes: number; bytesPerChar?: number }) {
  const perChar = options.bytesPerChar ?? 100
  const drawings = new Map<string, { result: ReactNode | null; bytes: number }>()
  let held = 0
  return {
    draw(key: string, draw: () => ReactNode | null): ReactNode | null {
      const kept = drawings.get(key)
      if (kept) {
        drawings.delete(key)
        drawings.set(key, kept)
        return kept.result
      }
      const result = draw()
      const bytes = key.length * perChar
      if (bytes > options.maxEntryBytes) return result
      drawings.set(key, { result, bytes })
      held += bytes
      for (const [oldest, entry] of drawings) {
        if (held <= options.maxBytes) break
        drawings.delete(oldest)
        held -= entry.bytes
      }
      return result
    },
    clear() {
      drawings.clear()
      held = 0
    },
    stats: () => ({ entries: drawings.size, bytes: held }),
  }
}

const SETTLED_BYTES = 8 * 1024 * 1024
const settledDrawings = createSettledDrawings({ maxBytes: SETTLED_BYTES, maxEntryBytes: SETTLED_BYTES / 2 })
const settledDrawing = (key: string, draw: () => ReactNode | null) => settledDrawings.draw(key, draw)
export function clearSettledDrawings(): void {
  settledDrawings.clear()
}
registerAuthorityCleanup(clearSettledDrawings)

/** One source of a reply (or, `document`, of a file's preview) as Markdown elements: the whole of it or one block. */
export function renderReplyMarkdown(
  source: string,
  options: { document: boolean; remarkRehypeOptions: Options['remarkRehypeOptions']; components: Components },
): ReactNode | null {
  // Math constructs start on a dollar sign; skip remarkMath and codexDirectives unless their markers appear.
  const hasMath = source.includes('$')
  const hasDirectives = !options.document && hasCodexDirectiveSyntax(source)
  const plugins = options.document
    ? remarkPlugins
    : hasMath
      ? hasDirectives
        ? replyPluginsWithDirectives
        : replyPlugins
      : hasDirectives
        ? replyPluginsWithoutMathWithDirectives
        : replyPluginsWithoutMath
  return renderMarkdown({
    children: source,
    // A file's preview renders the document and has its source a press away; a reply has no other copy of its words.
    remarkPlugins: withEmphasizedAutolinks(plugins, source),
    remarkRehypeOptions: options.remarkRehypeOptions,
    components: options.components,
    urlTransform: safeUrl,
    skipHtml: true,
  })
}

function plainReplyBlock(source: string, reply: Components): ReactNode | undefined {
  const block = plainBlock(source)
  if (!block) return undefined
  if (block.type === 'paragraph') return <Paragraph>{block.text}</Paragraph>
  // Use the same components and tag-occurrence keys as the Markdown renderer. A later
  // formatted item or the final document parse must not replace unchanged DOM nodes.
  if (block.type === 'heading') {
    const Tag = reply[block.tag] ?? block.tag
    return <Tag>{block.text}</Tag>
  }
  if (block.type === 'list') {
    // The same separators as a tight list from the Markdown pipeline.
    const children: ReactNode[] = ['\n']
    for (const [index, text] of block.items.entries()) children.push(<components.li key={`li-${index}`}>{text}</components.li>, '\n')
    return <ul>{children}</ul>
  }
  // Use the ordinary scroll region so a row arriving later can require full Markdown
  // without replacing the focused region, its scroll position or its accessible name.
  const [head, ...rows] = block.rows
  return (
    <ReplyTable>
      <thead key="thead-0">
        <tr key="tr-0">
          {head.map((text, i) => (
            <components.th key={`th-${i}`}>{text}</components.th>
          ))}
        </tr>
      </thead>
      <tbody key="tbody-0">
        {rows.map((row, i) => (
          <tr key={`tr-${i}`}>
            {row.map((text, j) => (
              <components.td key={`td-${j}`}>{text}</components.td>
            ))}
          </tr>
        ))}
      </tbody>
    </ReplyTable>
  )
}

export const MessageContent = memo(function MessageContent({
  text,
  streaming = false,
  messageId,
  messageAt,
  renderFrame,
  path,
  onOpenFile,
  resolveImage,
}: MessageContentProps) {
  const api = useApi()
  useLocale()
  const id = useId()
  const session = useContext(FileSession),
    rootId = useContext(FileRootContext),
    openFile = useContext(FileOpenContext)
  const inherited = useMemo<MarkdownFiles>(
    () =>
      openFile && session
        ? {
            onOpenFile: reference => openFile({ sessionId: session.id, reference, ...(rootId ? { rootId } : {}) }),
            resolveMedia: (reference, signal, options) => resolveFileMediaCached(api, session.id, reference, rootId, signal, options),
            peekMedia: reference => peekFileMedia(api, session.id, reference, rootId),
            invalidateMedia: reference => invalidateFileMedia(api, session.id, reference, rootId),
            resolveDrawing: (reference, signal) => resolveFileDrawingCached(api, session.id, reference, rootId, signal),
            peekDrawing: reference => peekFileDrawing(api, session.id, reference, rootId),
          }
        : {},
    [openFile, session?.id, rootId, api],
  )
  const effectiveOpenFile = onOpenFile ?? inherited.onOpenFile
  // A document given its own image resolver draws only its pictures, as before; a reply draws any media it names.
  const effectiveImage = resolveImage ?? inherited.resolveImage
  const effectiveMedia = resolveImage ? undefined : inherited.resolveMedia
  const effectivePeekMedia = resolveImage ? undefined : inherited.peekMedia
  const effectiveInvalidateMedia = resolveImage ? undefined : inherited.invalidateMedia
  const effectiveDrawing = resolveImage ? undefined : inherited.resolveDrawing
  const effectivePeekDrawing = resolveImage ? undefined : inherited.peekDrawing
  const normalized = useMemo(() => normalizeMathDelimiters(text), [text])
  // Footnote ids must be unique across messages in the same conversation.
  const footnoteLabel = COPY.footnotes
  const remarkRehypeOptions = useMemo(() => ({ clobberPrefix: `${id}-`, footnoteLabel }), [id, footnoteLabel])
  const messageComponents = useMemo(() => replyComponents(id, onOpenFile), [id, onOpenFile])

  const renderer = useMemo(
    () =>
      createStreamingMarkdown(
        (source, settled) => {
          if (!settled && path === undefined) {
            const simple = plainReplyBlock(source, messageComponents)
            if (simple !== undefined) return simple
          }
          return renderReplyMarkdown(source, { document: path !== undefined, remarkRehypeOptions, components: messageComponents })
        },
        (source, child, index, blockSettled, offset) => (
          <BlockSettled.Provider key={index} value={blockSettled}>
            <SourceText.Provider value={{ source, offset, file: path !== undefined }}>
              {isValidElement(child) ? cloneElement(child, { key: 'content' }) : child}
            </SourceText.Provider>
          </BlockSettled.Provider>
        ),
        undefined,
        // Cache the final blocks with their original source offsets. A custom link handler
        // or a footnote ID belongs to this particular row and can never be shared.
        (source, draw) =>
          onOpenFile === undefined && !source.includes('[^')
            ? settledDrawing(`${path === undefined ? 'reply' : 'document'}\n${footnoteLabel}\n${source}`, draw)
            : draw(),
      ),
    [path, remarkRehypeOptions, messageComponents, onOpenFile, footnoteLabel],
  )
  const plainOnly = useMemo(() => exceedsMarkdownLimits(normalized), [normalized])
  const rendered = useStreamingMarkdown(renderer, normalized, streaming && path === undefined, plainOnly)
  const files = useMemo(
    () => ({
      path,
      onOpenFile: effectiveOpenFile,
      resolveImage: effectiveImage,
      resolveMedia: effectiveMedia,
      peekMedia: effectivePeekMedia,
      invalidateMedia: effectiveInvalidateMedia,
      resolveDrawing: effectiveDrawing,
      peekDrawing: effectivePeekDrawing,
    }),
    [
      path,
      effectiveOpenFile,
      effectiveImage,
      effectiveMedia,
      effectivePeekMedia,
      effectiveInvalidateMedia,
      effectiveDrawing,
      effectivePeekDrawing,
    ],
  )
  const origin = useMemo(() => ({ messageId, messageAt }), [messageId, messageAt])
  const plain = <PlainText text={text} />
  const content = (
    <div className="message-content" aria-busy={streaming || undefined}>
      {rendered === null ? (
        plain
      ) : (
        <ErrorBoundary resetKey={text} fallback={plain}>
          <ReplySettled.Provider value={!streaming}>
            <FrameRenderer.Provider value={renderFrame ?? (openFile && session ? renderDocumentFrame : undefined)}>
              <MarkdownFileContext.Provider value={files}>
                <MessageOrigin.Provider value={origin}>{rendered}</MessageOrigin.Provider>
              </MarkdownFileContext.Provider>
            </FrameRenderer.Provider>
          </ReplySettled.Provider>
        </ErrorBoundary>
      )}
    </div>
  )
  // A file's preview is a document, not a reply: its code blocks are never typed into a terminal.
  return path === undefined ? content : <FillPlace.Provider value={undefined}>{content}</FillPlace.Provider>
})

/** Only explicit web links are actionable in a delivered message. */
const deliveredUrl: UrlTransform = (value, key, node) => {
  if (key !== 'href' || !/^https?:\/\//iu.test(value) || hasHiddenCharacters(value)) return undefined
  const href = safeUrl(value, key, node)
  if (!href) return undefined
  const url = new URL(href)
  return url.username || url.password ? undefined : href
}

// Keep code, images and file references inert on the recipient's copy of a message.
const deliveredComponents: Components = {
  table: components.table,
  pre: ({ children }) => (
    <div className="message-code">
      <pre>{children}</pre>
    </div>
  ),
  img: ({ alt }) => <>{alt || COPY.image}</>,
  a: ({ href, children, node }) =>
    href ? (
      <MessageLink href={href} label={textOf(node).trim()}>
        {children}
      </MessageLink>
    ) : (
      <>{children}</>
    ),
}

export const DeliveredMarkdown = memo(function DeliveredMarkdown({ text }: { text: string }) {
  const content = useMemo(
    () =>
      hasHiddenCharacters(text)
        ? null
        : renderMarkdown({
            children: text,
            remarkPlugins: withEmphasizedAutolinks([gfm, limitDepth, cjkAutolinks], text),
            urlTransform: deliveredUrl,
            components: deliveredComponents,
            allowElement: node => {
              // Markdown character references can introduce hidden characters that were absent from the source.
              if (node.children.some(child => child.type === 'text' && hasHiddenCharacters(child.value))) throw new Error('Hidden text')
              return true
            },
          }),
    [text],
  )
  return content === null ? <VisibleText text={text} /> : <div className="message-content">{content}</div>
})

const reasoningComponents: Components = { pre: components.pre }
export const renderReasoning = (source: string): ReactNode | null =>
  renderMarkdown({
    children: source,
    remarkPlugins: reasoningPlugins,
    allowedElements: REASONING_ELEMENTS,
    components: reasoningComponents,
    unwrapDisallowed: true,
    urlTransform: safeUrl,
    skipHtml: true,
  })
const drawReasoning = (source: string, settled: boolean) =>
  settled ? settledDrawing(`reasoning\n${source}`, () => renderReasoning(source)) : renderReasoning(source)
const reasoningChild = (source: string, child: ReactNode, index: number) => (
  <SourceText.Provider key={index} value={{ source, offset: 0 }}>
    {isValidElement(child) ? cloneElement(child, { key: 'content' }) : child}
  </SourceText.Provider>
)

/**
 * A stretch of reported reasoning: the reply's Markdown pipeline (the same parser, depth limit, URL rule and, while it
 * arrives, the same block reuse and display-only closing of unfinished marks) restricted to paragraphs, lists,
 * emphasis and inline code. Text with hidden characters, or that nests too deeply or is too long, is shown plain with every
 * character visible.
 */
export const ReasoningContent = memo(function ReasoningContent({ text, streaming = false }: { text: string; streaming?: boolean }) {
  const renderer = useMemo(() => createStreamingMarkdown(drawReasoning, reasoningChild), [])
  const plain = useMemo(() => hasHiddenCharacters(text) || exceedsMarkdownLimits(text), [text])
  const rendered = useStreamingMarkdown(renderer, text, streaming, plain)
  if (rendered === null)
    return (
      <p className="reasoning-text">
        <VisibleText text={text} />
      </p>
    )
  return (
    <div className="reasoning-content">
      <ReplySettled.Provider value={!streaming}>{rendered}</ReplySettled.Provider>
    </div>
  )
})

/** Read when shown, so it follows the page's language. */
export const plainTextNote = (): string => COPY.plainText

function PlainText({ text }: { text: string }) {
  return (
    <>
      <p className="message-plain-note">{plainTextNote()}</p>
      <pre className="message-plain">
        <VisibleText text={text} />
      </pre>
    </>
  )
}

/** Markdown elements, or null when the text nests too deeply or is too long (or the pipeline fails) and must be shown plain. */
export function renderMarkdown(options: Options): ReactNode | null {
  if (exceedsMarkdownLimits(options.children ?? '')) return null
  // `Markdown` is synchronous and uses no hooks, so its parse and conversion errors can be caught here.
  try {
    return Markdown(options)
  } catch {
    return null
  }
}

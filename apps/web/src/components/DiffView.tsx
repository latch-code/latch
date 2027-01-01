import { Fragment, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react'

import type { ChangeHunk, FileDiff } from '@latch-code/protocol'
import {
  compactLines,
  diffLines,
  knowsOldSide,
  openedGap,
  previousState,
  sideBySideLines,
  wordHighlights,
  type DiffGap,
  type DiffLine,
  type LineDiff,
  type PreviousState,
  type TextRange,
} from '../diff.ts'
import { middleEllipsis } from '../format.ts'
import { Collapse, Icon, ICON_STROKE, StatusPill, ChevronRightGlyph, UpDownGlyph } from '@latch-code/ui'
import { escapeHiddenCharacters, hasHiddenCharacters, VisibleText } from './VisibleText.tsx'
import { useHighlightedTokens, SyntaxLine } from '../preview/HighlightedCode.tsx'
import { languageForPath, type SyntaxLines } from '../preview/highlight-protocol.ts'
import { defineCopy, plural, formatNumber } from '../core/i18n.ts'
import { CodeSideAnswers, CodeSideAsk, useCodeSideQuestions } from '../conversation/CodeSideQuestions.tsx'
import { selectedDiffRows, diffRangeExcerpt } from '../conversation/codeSideSelection.ts'

const COPY = defineCopy(
  {
    before: '修改前',
    after: '修改后',
    code: (value1: string) => `${value1}代码`,
    added: '新增：',
    removed: '删除：',
    newFile: '新文件',
    deleted: '已删除',
    lineCount: (value1: string, count: number) => `${value1} · ${formatNumber(count)} 行`,
    unchanged: ' 行未改动',
    noChange: '内容没有变化',
    moreLines: (count: number) => `还有 ${formatNumber(count)} 行`,
    moreChanged: (count: number) => `还有 ${formatNumber(count)} 行改动`,
    renamedFrom: '重命名自 ',
    changes: (value1: string) => `${value1} 的改动`,
    expand: (count: number) => plural(count, { other: '展开其余 {n} 行' }),
    binary: '二进制文件，没有可比较的文字',
  },
  {
    before: 'Before',
    after: 'After',
    code: (value1: string) => `${value1} code`,
    added: 'Added: ',
    removed: 'Removed: ',
    newFile: 'New file',
    deleted: 'Deleted',
    lineCount: (value1: string, count: number) => `${value1} · ${plural(count, { one: '{n} line', other: '{n} lines' })}`,
    unchanged: ' unchanged lines',
    noChange: 'No changes to the content',
    moreLines: (count: number) => `${formatNumber(count)} more lines`,
    moreChanged: (count: number) => `${formatNumber(count)} more changed lines`,
    renamedFrom: 'Renamed from ',
    changes: (value1: string) => `Changes to ${value1}`,
    expand: (count: number) => plural(count, { one: 'Show {n} more line', other: 'Show {n} more lines' }),
    binary: 'Binary file, no text to compare',
  },
)

/** Lines rendered before "显示全部"; long rewrites stay cheap until asked for. */
const VISIBLE_LINES = 400
/** Rows laid out together: in a diff that is opened fully, the browser leaves out the groups off the screen. */
const GROUP_ROWS = 400

/** A band of unchanged lines opens this many at a time. */
const GAP_STEP = 20

/**
 * hunks: every hunk under its @@ header, signs and two number columns, for what the reader must judge in full (an
 * approval's proposal). full: the review in the right panel, with words marked, 「N 行未改动」 bands and a new or deleted
 * file drawn as the file itself. compact: the conversation's preview of at most 12 changed lines (8 of a new file),
 * without a head, with `fileActions` in its foot.
 */
export type DiffMode = 'hunks' | 'full' | 'compact'

/** What the source of a change knows beyond a `FileDiff`, for the review; a diff alone never claims a deletion. */
export type DiffViewFile = FileDiff & {
  deleted?: boolean
  renamedFrom?: string
  /** No text to compare: one line says so in place of the lines. */
  binary?: boolean
}

type DiffSide = 'old' | 'new'
type DiffSourceLine = (line: DiffLine, side: DiffSide) => string | undefined

interface LineSlots {
  sourceLine?: DiffSourceLine
  /** The slot over a line's number, for adding a comment. */
  gutter?: (line: DiffLine, diff: DiffViewFile) => ReactNode
  /** Under a line, for a comment on it. */
  annotation?: (line: DiffLine, diff: DiffViewFile) => ReactNode
  /** Marks on a line's row (`selected`: picked for a comment; `noted`: a kept comment covers it). */
  lineMark?: (line: DiffLine) => 'selected' | 'noted' | 'match' | undefined
}

/** Verifies that syntax tokens cover `text` verbatim without allocating an intermediate array or joined string. */
export function tokensMatchText(tokens: SyntaxLines[number] | undefined, text: string): boolean {
  if (!tokens) return true
  let at = 0
  for (const token of tokens) {
    const len = token.text.length
    if (at + len > text.length || !text.startsWith(token.text, at)) return false
    at += len
  }
  return at === text.length
}

/**
 * Single-pass forward cursor over a line's syntax tokens for monotonic `[start, end)` word pieces, reusing whole token
 * objects whenever a token lies completely within `[start, end)`.
 */
export function createLineTokenSlicer(tokens: SyntaxLines[number] | undefined) {
  if (!tokens) return (_start: number, _end: number): SyntaxLines[number] | undefined => undefined
  let index = 0
  let offset = 0
  return (start: number, end: number): SyntaxLines[number] => {
    while (index < tokens.length && offset + tokens[index]!.text.length <= start) {
      offset += tokens[index]!.text.length
      index++
    }
    const out: SyntaxLines[number] = []
    let cursor = index
    let at = offset
    while (cursor < tokens.length && at < end) {
      const token = tokens[cursor]!
      const tokenEnd = at + token.text.length
      const from = Math.max(start, at)
      const to = Math.min(end, tokenEnd)
      if (from < to) {
        out.push(from === at && to === tokenEnd ? token : { ...token, text: token.text.slice(from - at, to - at) })
      }
      if (tokenEnd <= end) {
        at = tokenEnd
        cursor++
      } else {
        break
      }
    }
    index = cursor
    offset = at
    return out
  }
}

/**
 * A line's text with its changed words marked. Cutting a line could split a run of marks that VisibleText must see
 * whole to escape it, so a line with anything hidden in it is shown unmarked.
 */
function LineText({ text, tokens, ranges }: { text: string; tokens: SyntaxLines[number] | undefined; ranges?: TextRange[] }) {
  if (!ranges?.length || hasHiddenCharacters(text) || !tokensMatchText(tokens, text)) return <SyntaxLine text={text} tokens={tokens} />
  const parts: ReactNode[] = []
  let at = 0
  const sliceTokens = createLineTokenSlicer(tokens)
  const piece = (start: number, end: number) => <SyntaxLine text={text.slice(start, end)} tokens={sliceTokens(start, end)} />
  for (const [start, end] of ranges) {
    if (start > at) parts.push(<Fragment key={at}>{piece(at, start)}</Fragment>)
    parts.push(
      <span className="diff-word" key={start}>
        {piece(start, end)}
      </span>,
    )
    at = end
  }
  if (at < text.length) parts.push(<Fragment key={at}>{piece(at, text.length)}</Fragment>)
  return <>{parts}</>
}

interface RowTools extends LineSlots {
  /** Each line carries its own indent, for a hanging indent when the owner wraps lines. */
  indent?: boolean
  diff: DiffViewFile
  marks?: Map<DiffLine, TextRange[]>
  before: ReturnType<typeof useHighlightedTokens>
  after: ReturnType<typeof useHighlightedTokens>
}

const lineTokens = (line: DiffLine, { before, after }: Pick<RowTools, 'before' | 'after'>) =>
  line.kind === 'remove' ? before?.[(line.oldLine ?? 1) - 1] : after?.[(line.newLine ?? 1) - 1]

type SplitRows = ReturnType<typeof sideBySideLines>

const RowGroup = ({ rows, children }: { rows: number; children: ReactNode }) => (
  <div className="diff-group" style={{ '--diff-rows': rows } as CSSProperties}>
    {children}
  </div>
)

/** A line's own indent, for the hanging indent when lines wrap. */
const indentOf = (text: string) => ({ '--diff-indent': `${/^[ \t]*/u.exec(text)![0].length}ch` }) as CSSProperties

function SplitSides({ rows, tools, titled }: { rows: SplitRows; tools: RowTools; titled: boolean }) {
  const { before, after, marks, gutter, diff } = tools
  return (
    <div className="diff-split">
      {(
        [
          { key: 'before', label: COPY.before, tokens: before },
          { key: 'after', label: COPY.after, tokens: after },
        ] as const
      ).map(side => (
        <div className="diff-split-side" key={side.key} role="region" aria-label={COPY.code(side.label)}>
          {titled ? <div className="diff-side-title">{side.label}</div> : <span className="sr-only">{side.label}</span>}
          {rows.map((row, index) => {
            const line = row[side.key]
            const number = side.key === 'before' ? line?.oldLine : line?.newLine
            return (
              <div
                className={`diff-side-row ${line ? `diff-${line.kind}` : 'diff-absent'}`}
                data-mark={line ? tools.lineMark?.(line) : undefined}
                key={index}
                style={tools.indent ? indentOf(line?.text ?? '') : undefined}>
                <span className="diff-ln" aria-hidden="true">
                  {number ?? ''}
                </span>
                {line && line === (row.after ?? row.before) && gutter && <span className="diff-gutter">{gutter(line, diff)}</span>}
                <span className="diff-sign" aria-hidden="true">
                  {line?.kind === 'add' ? '+' : line?.kind === 'remove' ? '−' : ' '}
                </span>
                <span className="diff-text" data-code-side-line={line && tools.sourceLine?.(line, side.key === 'before' ? 'old' : 'new')}>
                  {line?.text ? (
                    <LineText text={line.text} tokens={number ? side.tokens?.[number - 1] : undefined} ranges={marks?.get(line)} />
                  ) : (
                    ' '
                  )}
                </span>
              </div>
            )
          })}
        </div>
      ))}
    </div>
  )
}

/**
 * A note on a line runs under both sides: each stretch between notes is its own pair of columns, so their rows stay in
 * line. Long stretches are cut after the rows are paired, so a removed line stays beside the one that replaced it.
 */
function SplitHunk({ lines, tools, titled = true }: { lines: DiffLine[]; tools: RowTools; titled?: boolean }) {
  const rows = useMemo(() => sideBySideLines(lines), [lines])
  const { annotation, diff } = tools
  const stretches: Array<{ rows: SplitRows; notes: ReactNode[] }> = []
  let stretch: SplitRows = []
  for (const row of rows) {
    stretch.push(row)
    const noted = row.before === row.after ? [row.after] : [row.before, row.after]
    const notes = annotation ? noted.flatMap(line => (line ? annotation(line, diff) || [] : [])) : []
    if (notes.length > 0 || stretch.length === GROUP_ROWS) {
      stretches.push({ rows: stretch, notes })
      stretch = []
    }
  }
  if (stretch.length > 0) stretches.push({ rows: stretch, notes: [] })
  return stretches.map((part, index) => (
    <RowGroup key={index} rows={part.rows.length}>
      <SplitSides rows={part.rows} tools={tools} titled={titled && index === 0} />
      {part.notes.map((note, at) => (
        <div className="diff-annotation" key={at}>
          {note}
        </div>
      ))}
    </RowGroup>
  ))
}

function UnifiedRows({ lines, tools }: { lines: DiffLine[]; tools?: RowTools }) {
  const rows = lines.map((line, row) => (
    <Fragment key={row}>
      <div
        className={`diff-line diff-${line.kind}`}
        data-mark={tools?.lineMark?.(line)}
        style={tools?.indent ? indentOf(line.text) : undefined}>
        <span className="diff-ln diff-ln-old" aria-hidden="true">
          {line.oldLine ?? ''}
        </span>
        <span className="diff-ln diff-ln-new" aria-hidden="true">
          {line.newLine ?? ''}
        </span>
        <span className="diff-ln diff-ln-one" aria-hidden="true">
          {line.newLine ?? line.oldLine ?? ''}
        </span>
        {tools?.gutter && <span className="diff-gutter">{tools.gutter(line, tools.diff)}</span>}
        <span className="diff-sign" aria-hidden="true">
          {line.kind === 'add' ? '+' : line.kind === 'remove' ? '−' : ' '}
        </span>
        <span className="diff-text" data-code-side-line={tools?.sourceLine?.(line, line.kind === 'remove' ? 'old' : 'new')}>
          {line.kind === 'add' && <span className="sr-only">{COPY.added}</span>}
          {line.kind === 'remove' && <span className="sr-only">{COPY.removed}</span>}
          {line.text ? <LineText text={line.text} tokens={tools && lineTokens(line, tools)} ranges={tools?.marks?.get(line)} /> : ' '}
        </span>
      </div>
      {tools?.annotation?.(line, tools.diff) && <div className="diff-annotation">{tools.annotation(line, tools.diff)}</div>}
    </Fragment>
  ))
  const groups: ReactNode[] = []
  for (let from = 0; from < rows.length; from += GROUP_ROWS) {
    const part = rows.slice(from, from + GROUP_ROWS)
    groups.push(
      <RowGroup key={from} rows={part.length}>
        {part}
      </RowGroup>,
    )
  }
  return groups
}

/** Unified hunks supplied by the Host, without the rest of either file. */
export function DiffHunks({ hunks }: { hunks: ChangeHunk[] }) {
  return (
    <div className="diff-table">
      {hunks.map(hunk => (
        <div className="diff-hunk" key={`${hunk.oldStart}:${hunk.newStart}`}>
          <div className="diff-hunk-header">{`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`}</div>
          <UnifiedRows lines={hunk.lines} />
        </div>
      ))}
    </div>
  )
}

/** A new file or a deleted one is the file itself: one side would be empty, so it is never split or flooded. */
function wholeFile(diff: DiffViewFile, previous: PreviousState): 'new' | 'deleted' | undefined {
  if (diff.deleted) return 'deleted'
  return previous === 'none' ? 'new' : undefined
}

function WholeTag({ whole, view, binary }: { whole: 'new' | 'deleted'; view: LineDiff; binary?: boolean }) {
  const name = whole === 'new' ? COPY.newFile : COPY.deleted
  return (
    <span className="diff-whole-tag" data-tone={whole}>
      {binary ? name : COPY.lineCount(name, whole === 'new' ? view.added : view.removed)}
    </span>
  )
}

/** A band of unchanged lines; each press opens 20 more next to the change. */
function GapBand({ gap, hunks, tools, layout }: { gap: DiffGap; hunks: number; tools: RowTools; layout: 'unified' | 'split' }) {
  const [opened, setOpened] = useState(0)
  const { lines, hidden } = openedGap(gap, hunks, opened)
  const rows = layout === 'split' ? <SplitHunk lines={lines} tools={tools} titled={false} /> : <UnifiedRows lines={lines} tools={tools} />
  const band =
    hidden > 0 ? (
      <button
        type="button"
        className="diff-gap"
        onClick={() => {
          setOpened(opened + GAP_STEP)
        }}>
        <Icon icon={UpDownGlyph} size={12} />
        {hidden}
        {COPY.unchanged}
      </button>
    ) : null
  return gap.before === hunks ? (
    <>
      {lines.length > 0 && rows}
      {band}
    </>
  ) : (
    <>
      {band}
      {lines.length > 0 && rows}
    </>
  )
}

const toolSourceLine: DiffSourceLine = (line, side) => {
  const number = side === 'old' ? line.oldLine : line.newLine
  return number === undefined ? undefined : `${side}:${number - 1}`
}

function ToolDiffQuestion({
  toolSource,
  diff,
  source,
}: {
  toolSource: { messageId: string; diffIndex: number }
  diff: DiffViewFile
  source: RefObject<HTMLElement | null>
}) {
  return (
    <>
      <CodeSideAsk
        source={source}
        anchor={range => {
          if (!source.current) return undefined
          const selected = selectedDiffRows(source.current, range)
          const first = selected[0]?.dataset.codeSideLine
          if (!first) return undefined
          const side = first.startsWith('old:') ? 'old' : 'new'
          const start = Number(first.slice(4))
          if (!selected.every((row, offset) => row.dataset.codeSideLine === `${side}:${start + offset}`)) return undefined
          const raw = side === 'old' ? diff.oldText : diff.newText
          const quote = raw && diffRangeExcerpt(raw.split('\n'), start, selected, range)
          return quote ? { kind: 'tool-diff', ...toolSource, side, ...quote } : undefined
        }}
      />
      <CodeSideAnswers
        match={anchor =>
          anchor.kind === 'tool-diff' && anchor.messageId === toolSource.messageId && anchor.diffIndex === toolSource.diffIndex
        }
      />
    </>
  )
}

/** The conversation's preview: no head, one line each, and a foot with what is left and what the caller offers. */
function CompactDiff({
  diff,
  index,
  fileActions,
  toolSource,
}: {
  diff: DiffViewFile
  index: number
  toolSource?: { messageId: string; diffIndex: number } | undefined
  fileActions?: (diff: DiffViewFile, index: number) => ReactNode
}) {
  const view = useMemo(() => diffLines(diff.oldText, diff.newText), [diff.oldText, diff.newText])
  const previous = previousState(diff)
  const whole = wholeFile(diff, previous)
  const { lines, remaining } = useMemo(() => compactLines(view, whole === 'new'), [view, whole])
  const language = languageForPath(diff.path)
  const before = useHighlightedTokens(diff.oldText ?? '', language, true)
  const after = useHighlightedTokens(diff.newText, language, true)
  const marks = useMemo(() => (whole ? undefined : wordHighlights(lines)), [lines, whole])
  const actions = fileActions?.(diff, index)
  const note = whole ? undefined : PREVIOUS_NOTES[previous]
  const source = useRef<HTMLDivElement>(null)
  const controls = useCodeSideQuestions()
  return (
    <div className="diff-compact" data-whole={whole} ref={source}>
      {note && <p className="diff-note">{note}</p>}
      {diff.binary ? (
        <p className="diff-empty">{COPY.binary}</p>
      ) : lines.length === 0 ? (
        <p className="diff-empty">{COPY.noChange}</p>
      ) : (
        <UnifiedRows
          lines={lines}
          tools={{ diff, marks, before, after, ...(toolSource && controls?.targets.length ? { sourceLine: toolSourceLine } : {}) }}
        />
      )}
      {toolSource && !diff.binary && lines.length > 0 && <ToolDiffQuestion toolSource={toolSource} diff={diff} source={source} />}
      {((remaining > 0 && !diff.binary) || actions) && (
        <div className="diff-compact-foot">
          <span>{remaining > 0 && !diff.binary ? (whole === 'new' ? COPY.moreLines(remaining) : COPY.moreChanged(remaining)) : ''}</span>
          {actions}
        </div>
      )}
    </div>
  )
}

/** One file in a multi-file compact preview: a collapsible file row whose opened body stays compact rather than flooding chat. */
function CompactDiffFile({
  diff,
  index,
  initiallyOpen,
  fileActions,
  toolSource,
}: {
  diff: DiffViewFile
  index: number
  initiallyOpen: boolean
  toolSource?: { messageId: string; diffIndex: number } | undefined
  fileActions?: (diff: DiffViewFile, index: number) => ReactNode
}) {
  const view = useMemo(() => diffLines(diff.oldText, diff.newText), [diff.oldText, diff.newText])
  const previous = previousState(diff)
  const whole = wholeFile(diff, previous)
  const [open, setOpen] = useState(initiallyOpen)
  const path = escapeHiddenCharacters(diff.path)
  const shown = middleEllipsis(diff.path, 64)
  const { folder, name } = splitPath(shown)
  const actions = fileActions?.(diff, index)
  return (
    <section className="diff-file" data-open={open ? '' : undefined} data-whole={whole}>
      <div className="diff-file-head">
        <button
          type="button"
          className="diff-file-header"
          aria-expanded={open}
          onClick={() => {
            setOpen(!open)
          }}>
          <ChevronRightGlyph className="chevron" size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} aria-hidden="true" />
          <span className="diff-path" title={path}>
            {folder && (
              <span className="diff-path-folder">
                <VisibleText text={folder} />
              </span>
            )}
            <span className="diff-path-name">
              <VisibleText text={name} />
            </span>
          </span>
          <PreviousBadge state={whole ? 'none' : previous} />
          {whole ? (
            <WholeTag whole={whole} view={view} binary={diff.binary} />
          ) : diff.binary ? null : (
            <span className="diff-stat">
              <span className={view.added ? 'diff-stat-add' : 'diff-stat-zero'}>+{view.added}</span>
              {previous === 'text' && <span className={view.removed ? 'diff-stat-remove' : 'diff-stat-zero'}>−{view.removed}</span>}
            </span>
          )}
        </button>
        {actions && <span className="diff-file-actions">{actions}</span>}
      </div>
      <Collapse
        open={open}
        lazy
        onReveal={() => {
          setOpen(true)
        }}>
        <div className="diff-paper">
          <CompactDiff diff={diff} index={index} fileActions={fileActions} toolSource={toolSource} />
        </div>
      </Collapse>
    </section>
  )
}

const PREVIOUS_COPY = defineCopy(
  {
    unavailable: '原内容未显示',
    unavailableDetail: '该文件已存在，但原内容过大、是二进制或无法读取，没有显示：写入会覆盖它。',
    unknown: '原内容未知',
    unknownDetail: 'Harness 没有说明原内容：这可能是新文件，也可能会覆盖过大、二进制或无法读取的现有文件。',
  },
  {
    unavailable: 'Original not shown',
    unavailableDetail: 'The file exists. Its original content is too large, binary or unreadable. Writing will overwrite it.',
    unknown: 'Original content unknown',
    unknownDetail:
      'The Harness did not report the original content. The write may create a new file or overwrite an existing file that is too large, binary or unreadable.',
  },
)

/** Warning lines for previous content the reviewer cannot see; a new file or included text needs none. */
export const PREVIOUS_NOTES: Partial<Record<PreviousState, string>> = {
  get unavailable() {
    return PREVIOUS_COPY.unavailableDetail
  },
  get unknown() {
    return PREVIOUS_COPY.unknownDetail
  },
}

function PreviousBadge({ state }: { state: PreviousState }) {
  if (state === 'unavailable')
    return (
      <StatusPill tone="warn" title={PREVIOUS_COPY.unavailableDetail}>
        {PREVIOUS_COPY.unavailable}
      </StatusPill>
    )
  if (state === 'unknown')
    return (
      <StatusPill tone="warn" title={PREVIOUS_COPY.unknownDetail}>
        {PREVIOUS_COPY.unknown}
      </StatusPill>
    )
  return null
}

/** A path's folder (with its trailing slash) and its file name, so the name leads and the folder stays quiet. */
function splitPath(path: string): { folder: string; name: string } {
  const at = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return at < 0 ? { folder: '', name: path } : { folder: path.slice(0, at + 1), name: path.slice(at + 1) }
}

/** The rows (hunk headers and lines) a diff of `diff` has. */
export function diffRows(diff: FileDiff): number {
  return diffLines(diff.oldText, diff.newText).hunks.reduce((sum, hunk) => sum + hunk.lines.length + 1, 0)
}

/**
 * One file's change: a tray whose 32px head names the file (its folder quieter), what the Host said about the previous
 * file, and the added and removed line counts; the diff itself is a sheet of paper inside the tray that opens and
 * closes under the head.
 */
function DiffFile({
  diff,
  index,
  initiallyOpen,
  fold,
  layout: wanted,
  mode,
  fileActions,
  toolSource,
  gutter,
  annotation,
}: LineSlots & {
  diff: DiffViewFile
  index: number
  initiallyOpen: boolean
  fold: number | undefined
  layout: 'unified' | 'split'
  mode: 'hunks' | 'full'
  toolSource?: { messageId: string; diffIndex: number } | undefined
  fileActions?: (diff: DiffViewFile, index: number) => ReactNode
}) {
  const view = useMemo(() => diffLines(diff.oldText, diff.newText), [diff.oldText, diff.newText])
  const previous = previousState(diff)
  const oldSide = knowsOldSide(previous)
  const note = PREVIOUS_NOTES[previous]
  const [open, setOpen] = useState(initiallyOpen)
  const language = languageForPath(diff.path)
  const full = mode === 'full'
  const whole = full ? wholeFile(diff, previous) : undefined
  const layout = whole ? 'unified' : wanted
  const oldTokens = useHighlightedTokens(diff.oldText ?? '', language, open)
  const newTokens = useHighlightedTokens(diff.newText, language, open)
  const marks = useMemo(
    () => (full && open && !whole ? wordHighlights(view.hunks.flatMap(hunk => hunk.lines)) : undefined),
    [full, open, whole, view],
  )
  const [unfolded, setUnfolded] = useState(false)
  const [all, setAll] = useState(false)
  const lineCount = view.hunks.reduce((sum, hunk) => sum + hunk.lines.length, 0)
  // A hunk's header takes a row of the budget, except in full mode, which draws none.
  const total = full ? lineCount : lineCount + view.hunks.length
  const folded = fold !== undefined && !unfolded && total > fold
  const path = escapeHiddenCharacters(diff.path)
  const shown = middleEllipsis(diff.path, 64)
  const { folder, name } = splitPath(shown)
  const source = useRef<HTMLDivElement>(null)
  const controls = useCodeSideQuestions()
  const tools: RowTools = {
    diff,
    marks,
    before: oldTokens,
    after: newTokens,
    gutter,
    annotation,
    indent: full,
    ...(toolSource && controls?.targets.length ? { sourceLine: toolSourceLine } : {}),
  }
  const gapBefore = (index: number) => (full ? view.gaps.find(gap => gap.before === index) : undefined)
  const trailing = gapBefore(view.hunks.length)
  const actions = fileActions?.(diff, index)
  let budget = folded ? fold : all ? Infinity : VISIBLE_LINES
  let shownLines = 0
  const header = (
    <button
      type="button"
      className="diff-file-header"
      aria-expanded={open}
      onClick={() => {
        setOpen(!open)
      }}>
      <ChevronRightGlyph className="chevron" size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} aria-hidden="true" />
      <span className="diff-path" title={path}>
        {full && folder && (
          <span className="diff-path-folder">
            <VisibleText text={folder} />
          </span>
        )}
        <span className="diff-path-name">
          <VisibleText text={name} />
        </span>
      </span>
      {full && diff.renamedFrom && (
        <span className="diff-renamed">
          {COPY.renamedFrom}
          <VisibleText text={diff.renamedFrom} />
        </span>
      )}
      <PreviousBadge state={full && whole ? 'none' : previous} />
      {whole ? (
        <WholeTag whole={whole} view={view} binary={diff.binary} />
      ) : diff.binary ? null : (
        <span className="diff-stat">
          <span className={view.added ? 'diff-stat-add' : 'diff-stat-zero'}>+{view.added}</span>
          {previous === 'text' && <span className={view.removed ? 'diff-stat-remove' : 'diff-stat-zero'}>−{view.removed}</span>}
        </span>
      )}
    </button>
  )
  return (
    <section className="diff-file" data-open={open ? '' : undefined} data-layout={layout} data-whole={whole}>
      {actions || full ? (
        <div className="diff-file-head">
          {header}
          {actions && <span className="diff-file-actions">{actions}</span>}
        </div>
      ) : (
        header
      )}
      <Collapse
        open={open}
        lazy
        onReveal={() => {
          setOpen(true)
        }}>
        <div className="diff-paper">
          <div className="diff-body" ref={source} role="region" aria-label={COPY.changes(path)}>
            {note && !whole && <p className="diff-note">{note}</p>}
            {diff.binary ? (
              <p className="diff-empty">{COPY.binary}</p>
            ) : view.hunks.length === 0 ? (
              <p className="diff-empty">{COPY.noChange}</p>
            ) : (
              <div className="diff-table" data-all={all ? '' : undefined}>
                {view.hunks.map((hunk, index) => {
                  if (budget <= 0) return null
                  if (!full) budget--
                  const lines = hunk.lines.slice(0, Math.max(0, budget))
                  budget -= lines.length
                  shownLines += lines.length
                  const gap = gapBefore(index)
                  return (
                    <div className="diff-hunk" key={index}>
                      {gap && <GapBand gap={gap} hunks={view.hunks.length} tools={tools} layout={layout} />}
                      {!full && (
                        <div className="diff-hunk-header">
                          {oldSide
                            ? `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`
                            : `@@ +${hunk.newStart},${hunk.newLines} @@`}
                        </div>
                      )}
                      {layout === 'split' ? (
                        <SplitHunk lines={lines} tools={tools} titled={!full || index === 0} />
                      ) : (
                        <UnifiedRows lines={lines} tools={tools} />
                      )}
                    </div>
                  )
                })}
                {trailing && budget > 0 && <GapBand gap={trailing} hunks={view.hunks.length} tools={tools} layout={layout} />}
              </div>
            )}
          </div>
          {toolSource && !diff.binary && lineCount > 0 && <ToolDiffQuestion toolSource={toolSource} diff={diff} source={source} />}
          {folded && (
            <button
              type="button"
              className="diff-fold"
              onClick={() => {
                setUnfolded(true)
              }}>
              {COPY.expand(lineCount - shownLines)}
            </button>
          )}
          {!folded && !all && total > VISIBLE_LINES && (
            <button
              type="button"
              className="diff-more"
              onClick={() => {
                setAll(true)
              }}>
              {COPY.expand(lineCount - shownLines)}
            </button>
          )}
        </div>
      </Collapse>
    </section>
  )
}

/**
 * The lines of a review whose owner draws its own head and already holds the lines: a new or deleted file is the file
 * itself, unchanged stretches fold into bands, and each line can carry a comment slot.
 */
export function DiffLines({
  findLine,
  diff,
  view,
  layout: wanted = 'unified',
  gutter,
  annotation,
  lineMark,
  sourceLine,
  sourceRef,
}: LineSlots & {
  findLine?: DiffLine | undefined
  diff: DiffViewFile
  view: LineDiff
  sourceRef?: RefObject<HTMLDivElement | null>
  layout?: 'unified' | 'split'
}) {
  const whole = wholeFile(diff, previousState(diff))
  const layout = whole ? 'unified' : wanted
  const language = languageForPath(diff.path)
  const before = useHighlightedTokens(diff.oldText ?? '', language, true)
  const after = useHighlightedTokens(diff.newText, language, true)
  const marks = useMemo(() => (whole ? undefined : wordHighlights(view.hunks.flatMap(hunk => hunk.lines))), [whole, view])
  const [all, setAll] = useState(false)
  const tools: RowTools = { diff, marks, before, after, gutter, annotation, lineMark, sourceLine, indent: true }
  const lineCount = view.hunks.reduce((sum, hunk) => sum + hunk.lines.length, 0)
  // Keep the original page mounted. A search may reveal a distant page, but neither jumping
  // there nor clearing the query may unmount an editor and discard its unsent text.
  const [editingPages, setEditingPages] = useState<ReadonlySet<number>>(new Set())
  const found = findLine && !all ? view.hunks.flatMap(h => h.lines).indexOf(findLine) : -1
  const pages = new Set([0, ...editingPages])
  if (found >= VISIBLE_LINES) pages.add(Math.floor(found / VISIBLE_LINES))
  const trailing = view.gaps.find(gap => gap.before === view.hunks.length)
  const windows: ReactNode[] = []
  let offset = 0
  let shown = 0
  for (const [index, hunk] of view.hunks.entries()) {
    for (let from = 0; from < hunk.lines.length;) {
      const page = Math.floor((offset + from) / VISIBLE_LINES)
      const end = all && !editingPages.size ? hunk.lines.length : Math.min(hunk.lines.length, (page + 1) * VISIBLE_LINES - offset)
      if (all || pages.has(page)) {
        const lines = hunk.lines.slice(from, end)
        const gap = from === 0 ? view.gaps.find(item => item.before === index) : undefined
        shown += lines.length
        windows.push(
          <div
            className="diff-hunk"
            key={`${index}:${page}`}
            onFocusCapture={event => {
              if (!all && page > 0 && event.target instanceof HTMLTextAreaElement)
                setEditingPages(previous => (previous.has(page) ? previous : new Set(previous).add(page)))
            }}>
            {gap && <GapBand gap={gap} hunks={view.hunks.length} tools={tools} layout={layout} />}
            {layout === 'split' ? <SplitHunk lines={lines} tools={tools} titled={false} /> : <UnifiedRows lines={lines} tools={tools} />}
          </div>,
        )
      }
      from = end
    }
    offset += hunk.lines.length
  }
  return (
    <div className="diff-lines" ref={sourceRef} data-layout={layout} data-whole={whole}>
      <div className="diff-table" data-all={all ? '' : undefined}>
        {windows}
        {trailing && shown === lineCount && <GapBand gap={trailing} hunks={view.hunks.length} tools={tools} layout={layout} />}
      </div>
      {shown < lineCount && (
        <button
          type="button"
          className="diff-more"
          onClick={() => {
            setAll(true)
          }}>
          {COPY.expand(lineCount - shown)}
        </button>
      )}
    </div>
  )
}

/**
 * The one diff renderer: line-based, of the files a tool changes or proposes to change. `fold`: the rows a file shows
 * before a fold bar 「展开其余 N 行」 (an approval's preview keeps its paper short); without it a file shows up to 400.
 * `layout`: the caller picks, by the width it has; a new or deleted file in `full` mode is never split.
 * `fileActions`: controls for a file, at the end of its head, or in the foot in `compact` mode.
 */
export function DiffView({
  diffs,
  fold,
  layout = 'unified',
  initiallyOpen,
  mode = 'hunks',
  fileActions,
  toolSource,
  gutter,
  annotation,
}: LineSlots & {
  diffs: DiffViewFile[]
  fold?: number
  layout?: 'unified' | 'split'
  initiallyOpen?: boolean
  mode?: DiffMode
  toolSource?: { messageId: string; diffIndex?: number }
  fileActions?: (diff: DiffViewFile, index: number) => ReactNode
}) {
  if (diffs.length === 0) return null
  return (
    <div className="diff-view" data-mode={mode}>
      {diffs.map((diff, index) => {
        const question = toolSource && { messageId: toolSource.messageId, diffIndex: toolSource.diffIndex ?? index }
        return mode === 'compact' ? (
          diffs.length > 1 ? (
            <CompactDiffFile
              key={`${diff.path}:${index}`}
              diff={diff}
              index={index}
              initiallyOpen={initiallyOpen ?? false}
              fileActions={fileActions}
              toolSource={question}
            />
          ) : (
            <CompactDiff key={`${diff.path}:${index}`} diff={diff} index={index} fileActions={fileActions} toolSource={question} />
          )
        ) : (
          <DiffFile
            key={`${diff.path}:${index}`}
            diff={diff}
            index={index}
            initiallyOpen={initiallyOpen ?? diffs.length === 1}
            fold={fold}
            layout={layout}
            mode={mode}
            fileActions={fileActions}
            toolSource={question}
            gutter={gutter}
            annotation={annotation}
          />
        )
      })}
    </div>
  )
}

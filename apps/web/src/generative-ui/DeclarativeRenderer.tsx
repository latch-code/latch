import { Fragment, memo, useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from 'react'
import {
  collectBlockStateKeys,
  containsSecret,
  evaluateUiCondition,
  evaluateUiExpression,
  resolveChartNumber,
  resolveChartNumbers,
  resolveUiTemplate,
  type LatchUiAction,
  type LatchUiActionItem,
  type LatchUiBlock,
  type LatchUiChartBlock,
  type LatchUiControlsBlock,
  type LatchUiDeclarativeDocument,
  type LatchUiDiffBlock,
  type LatchUiFormBlock,
  type LatchUiStateMap,
  type LatchUiStateValue,
  type LatchUiTableBlock,
  type LatchUiTone,
} from '@latch-code/protocol'
import {
  Badge,
  BarChart,
  BarRows,
  Button,
  ChartLegend,
  Checkbox,
  ChevronDownGlyph,
  ChevronRightGlyph,
  ChevronUpGlyph,
  Collapse,
  CopyButton,
  ICON_STROKE,
  InlineNotice,
  LineChart,
  Meter,
  SearchField,
  SegmentedControl,
  ShareBar,
  Switch,
  Tabs,
  TextAreaField,
  TextField,
  chartColour,
  writeClipboard,
} from '@latch-code/ui'
import { ArrowDownRight, ArrowUpRight, ExternalLink, FileText, Minus, Send } from 'lucide-react'
import { VisibleText } from '../components/VisibleText.tsx'
import { FileRootContext, FileSession } from '../components/FileChip.tsx'
import { diffLines } from '../diff.ts'
import { useStableCallback } from '../hooks/useStableCallback.ts'
import { FileOpenContext } from '../preview/fileContext.ts'
import { defineCopy, useLocale } from '../core/i18n.ts'
import { useGenerativeUiActions } from './actionContext.tsx'

const COPY = defineCopy(
  {
    searchTable: '筛选表格…',
    noRows: '没有匹配的记录',
    rowsShown: (shown: number, total: number) => (shown === total ? `共 ${total} 行` : `显示 ${shown} / ${total} 行`),
    showAllRows: (total: number) => `显示全部 ${total} 行`,
    collapseRows: '收起多余行',
    copied: '已复制',
    copyFailed: '复制失败',
    filledDraft: '已填入输入框',
    sentPrompt: '已发送',
    readOnlyHint: '当前上下文只读，已改为复制到剪贴板',
    confirmTitle: '确认发送以下内容',
    confirmSend: '发送',
    confirmFill: '改填到输入框',
    cancel: '取消',
    secretBlocked: '请勿在此表单中填写密钥或凭据。',
    requiredMissing: (label: string) => `请填写「${label}」`,
    submitDefault: '提交',
    copyValue: '复制内容',
    copyNewCode: '复制新内容',
    noDiffChanges: '前后内容一致',
    openFile: '打开文件',
    openUrl: '打开外部链接',
    externalLinkNote: (host: string) => `外部链接 · ${host}`,
    yes: '是',
    no: '否',
    trueText: '已开启',
    falseText: '已关闭',
    empty: '—',
  },
  {
    searchTable: 'Filter table…',
    noRows: 'No matching rows',
    rowsShown: (shown: number, total: number) => (shown === total ? `${total} rows` : `${shown} of ${total} rows`),
    showAllRows: (total: number) => `Show all ${total} rows`,
    collapseRows: 'Show fewer rows',
    copied: 'Copied',
    copyFailed: 'Copy failed',
    filledDraft: 'Filled into composer',
    sentPrompt: 'Sent',
    readOnlyHint: 'Read-only view; copied instead',
    confirmTitle: 'Review message before sending',
    confirmSend: 'Send',
    confirmFill: 'Put in composer',
    cancel: 'Cancel',
    secretBlocked: 'Do not enter secrets or credentials in this form.',
    requiredMissing: (label: string) => `Please fill in "${label}"`,
    submitDefault: 'Submit',
    copyValue: 'Copy',
    copyNewCode: 'Copy new text',
    noDiffChanges: 'No differences',
    openFile: 'Open file',
    openUrl: 'Open external link',
    externalLinkNote: (host: string) => `External link · ${host}`,
    yes: 'Yes',
    no: 'No',
    trueText: 'On',
    falseText: 'Off',
    empty: '—',
  },
)

const TABLE_WINDOW_SIZE = 40
const BLOCK_DEPS_CACHE = new WeakMap<LatchUiBlock, ReadonlySet<string>>()

function getBlockStateKeys(block: LatchUiBlock): ReadonlySet<string> {
  let keys = BLOCK_DEPS_CACHE.get(block)
  if (!keys) {
    keys = collectBlockStateKeys(block)
    BLOCK_DEPS_CACHE.set(block, keys)
  }
  return keys
}

function formatNumber(value: number, unit?: string): string {
  const formatted = Number.isInteger(value) ? value.toLocaleString() : Number(value.toFixed(2)).toLocaleString()
  return unit ? `${formatted} ${unit}` : formatted
}

function toneToUi(tone?: LatchUiTone): 'neutral' | 'ok' | 'warn' | 'err' {
  if (tone === 'error') return 'err'
  if (tone === 'warn' || tone === 'ok') return tone
  return 'neutral'
}

/** Pure lightweight inline formatter supporting `code` and **bold** without HTML parsing or network media. */
const INLINE_TOKEN_RE = /(`[^`\n]+`|\*\*[^*\n]+\*\*)/gu

function InlineFormattedText({ text }: { text: string }) {
  if (!text.includes('`') && !text.includes('**')) return <VisibleText text={text} />
  const parts = text.split(INLINE_TOKEN_RE)
  return (
    <>
      {parts.map((part, idx) => {
        if (!part) return null
        if (part.length > 2 && part.startsWith('`') && part.endsWith('`')) {
          return (
            <code key={idx} className="genui-inline-code">
              <VisibleText text={part.slice(1, -1)} />
            </code>
          )
        }
        if (part.length > 4 && part.startsWith('**') && part.endsWith('**')) {
          return (
            <strong key={idx} className="genui-inline-strong">
              <VisibleText text={part.slice(2, -2)} />
            </strong>
          )
        }
        return (
          <Fragment key={idx}>
            <VisibleText text={part} />
          </Fragment>
        )
      })}
    </>
  )
}

/**
 * Streaming-safe local state store: preserves user edits (`dirtyKeys`) while merging newly streamed default keys so
 * sliders, switches and tabs never snap back while tokens continue arriving.
 */
function useReactiveState(defaults: LatchUiStateMap | undefined): [LatchUiStateMap, (key: string, value: LatchUiStateValue) => void] {
  const dirty = useRef(new Set<string>())
  const [state, setState] = useState<LatchUiStateMap>(() => ({ ...(defaults ?? {}) }))

  useEffect(() => {
    if (!defaults) return
    setState(current => {
      let changed = false
      const next: LatchUiStateMap = { ...current }
      for (const [key, value] of Object.entries(defaults)) {
        if (!dirty.current.has(key) && next[key] !== value) {
          next[key] = value
          changed = true
        }
      }
      return changed ? next : current
    })
  }, [defaults])

  const update = useCallback((key: string, value: LatchUiStateValue) => {
    dirty.current.add(key)
    setState(current => (current[key] === value ? current : { ...current, [key]: value }))
  }, [])
  return [state, update]
}

interface PendingPrompt {
  prompt: string
}

export function DeclarativeRenderer({ document }: { document: LatchUiDeclarativeDocument }) {
  useLocale()
  const [state, setStateValue] = useReactiveState(document.state)
  const actions = useGenerativeUiActions()
  const session = useContext(FileSession)
  const rootId = useContext(FileRootContext)
  const openFile = useContext(FileOpenContext)
  const [pendingSend, setPendingSend] = useState<PendingPrompt | null>(null)
  const [feedback, setFeedback] = useState<string | null>(null)
  const feedbackTimer = useRef<ReturnType<typeof setTimeout>>(undefined)

  useEffect(() => () => clearTimeout(feedbackTimer.current), [])

  const announce = useCallback((text: string) => {
    setFeedback(text)
    clearTimeout(feedbackTimer.current)
    feedbackTimer.current = setTimeout(() => setFeedback(null), 2600)
  }, [])

  const runAction = useStableCallback(async (action: LatchUiAction, label?: string) => {
    if (action.type === 'copy') {
      try {
        await writeClipboard(resolveUiTemplate(action.text, state))
        announce(COPY.copied)
      } catch {
        announce(COPY.copyFailed)
      }
      return
    }
    if (action.type === 'open-file') {
      const targetSessionId = session?.id ?? actions.sessionId
      if (openFile && targetSessionId) {
        openFile({ sessionId: targetSessionId, reference: action.path, ...(rootId ? { rootId } : {}) })
      } else {
        try {
          await writeClipboard(action.path)
          announce(COPY.copied)
        } catch {
          announce(COPY.copyFailed)
        }
      }
      return
    }
    if (action.type === 'open-url') {
      window.open(action.url, '_blank', 'noopener,noreferrer')
      return
    }
    const prompt = resolveUiTemplate(action.prompt, state).trim()
    if (!prompt) return
    if (containsSecret(prompt)) {
      announce(COPY.secretBlocked)
      return
    }
    if (!actions.canWrite) {
      try {
        await writeClipboard(prompt)
        announce(COPY.readOnlyHint)
      } catch {
        announce(COPY.copyFailed)
      }
      return
    }
    if (action.type === 'fill-prompt') {
      actions.fillPrompt?.(prompt)
      announce(COPY.filledDraft)
      return
    }
    // Anti-prompt-injection guard: always show exact message review when prompt text differs from a short button label.
    if (label && prompt === label.trim() && prompt.length <= 60 && actions.sendPrompt) {
      actions.sendPrompt(prompt)
      announce(COPY.sentPrompt)
      return
    }
    setPendingSend({ prompt })
  })

  return (
    <div className="genui-declarative">
      <BlockList blocks={document.blocks} prefix="root" state={state} onStateChange={setStateValue} onAction={runAction} />
      {pendingSend && (
        <div className="genui-confirm-strip" role="region" aria-label={COPY.confirmTitle}>
          <p className="genui-confirm-title">{COPY.confirmTitle}</p>
          <pre className="genui-confirm-preview">
            <VisibleText text={pendingSend.prompt} />
          </pre>
          <div className="genui-confirm-actions">
            {actions.sendPrompt && (
              <Button
                size="xs"
                variant="primary"
                onClick={() => {
                  actions.sendPrompt?.(pendingSend.prompt)
                  setPendingSend(null)
                  announce(COPY.sentPrompt)
                }}>
                {COPY.confirmSend}
              </Button>
            )}
            {actions.fillPrompt && (
              <Button
                size="xs"
                variant="secondary"
                onClick={() => {
                  actions.fillPrompt?.(pendingSend.prompt)
                  setPendingSend(null)
                  announce(COPY.filledDraft)
                }}>
                {COPY.confirmFill}
              </Button>
            )}
            <Button size="xs" variant="ghost" onClick={() => setPendingSend(null)}>
              {COPY.cancel}
            </Button>
          </div>
        </div>
      )}
      {feedback && (
        <p className="genui-feedback" role="status" aria-live="polite">
          {feedback}
        </p>
      )}
    </div>
  )
}

interface BlockRenderProps {
  block: LatchUiBlock
  prefix: string
  state: LatchUiStateMap
  onStateChange: (key: string, value: LatchUiStateValue) => void
  onAction: (action: LatchUiAction, label?: string) => Promise<void>
}

function BlockList({
  blocks,
  prefix,
  state,
  onStateChange,
  onAction,
}: {
  blocks: readonly LatchUiBlock[]
  prefix: string
  state: LatchUiStateMap
  onStateChange: (key: string, value: LatchUiStateValue) => void
  onAction: (action: LatchUiAction, label?: string) => Promise<void>
}) {
  return (
    <div className="genui-blocks">
      {blocks.map((block, index) => {
        if (!evaluateUiCondition(block.when, state)) return null
        return (
          <MemoBlockView
            key={`${prefix}:${block.type}:${index}`}
            block={block}
            prefix={`${prefix}:${index}`}
            state={state}
            onStateChange={onStateChange}
            onAction={onAction}
          />
        )
      })}
    </div>
  )
}

/**
 * Selective per-block memoization: compares ONLY the state keys actually referenced by `block` (via AST dependency
 * collection) so 120Hz slider drags skip re-rendering unrelated static tables, charts, diffs, and code blocks.
 */
const MemoBlockView = memo(BlockView, (prev, next) => {
  if (
    prev.block !== next.block
    || prev.prefix !== next.prefix
    || prev.onStateChange !== next.onStateChange
    || prev.onAction !== next.onAction
  ) {
    return false
  }
  const deps = getBlockStateKeys(next.block)
  if (deps.size === 0) return true
  for (const key of deps) {
    if (prev.state[key] !== next.state[key]) return false
  }
  return true
})

function BlockView({ block, prefix, state, onStateChange, onAction }: BlockRenderProps) {
  switch (block.type) {
    case 'text':
      return (
        <p className="genui-text">
          <InlineFormattedText text={resolveUiTemplate(block.text, state)} />
        </p>
      )
    case 'callout':
      return (
        <InlineNotice
          tone={block.tone ?? 'neutral'}
          secure={false}
          {...(block.title ? { title: resolveUiTemplate(block.title, state) } : {})}>
          <InlineFormattedText text={resolveUiTemplate(block.text, state)} />
        </InlineNotice>
      )
    case 'metrics':
      return (
        <div className="genui-metrics">
          {block.items.map((item, idx) => (
            <div key={`${item.label}:${idx}`} className="genui-metric-card">
              <span className="genui-metric-label">
                <VisibleText text={item.label} />
              </span>
              <span className="genui-metric-value">
                <VisibleText text={resolveUiTemplate(item.value, state)} />
              </span>
              {(item.delta || item.detail) && (
                <div className="genui-metric-meta">
                  {item.delta && (
                    <span className="genui-metric-delta" data-trend={item.trend ?? 'neutral'}>
                      {item.trend === 'up' && <ArrowUpRight size={12} strokeWidth={ICON_STROKE[12]} aria-hidden="true" />}
                      {item.trend === 'down' && <ArrowDownRight size={12} strokeWidth={ICON_STROKE[12]} aria-hidden="true" />}
                      {item.trend === 'neutral' && <Minus size={12} strokeWidth={ICON_STROKE[12]} aria-hidden="true" />}
                      <VisibleText text={resolveUiTemplate(item.delta, state)} />
                    </span>
                  )}
                  {item.detail && (
                    <span className="genui-metric-detail">
                      <VisibleText text={resolveUiTemplate(item.detail, state)} />
                    </span>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      )
    case 'facts':
      return (
        <dl className="genui-facts">
          {block.items.map((item, idx) => (
            <div key={`${item.label}:${idx}`} className="genui-fact-row">
              <dt className="genui-fact-label">
                <VisibleText text={item.label} />
              </dt>
              <dd className={`genui-fact-value${item.mono ? ' is-mono' : ''}`} data-tone={item.tone ?? 'neutral'}>
                <VisibleText text={resolveUiTemplate(item.value, state)} />
              </dd>
            </div>
          ))}
        </dl>
      )
    case 'controls':
      return <ControlsView block={block} state={state} onChange={onStateChange} />
    case 'table':
      return <TableView block={block} state={state} onStateChange={onStateChange} />
    case 'chart':
      return <ChartView block={block} state={state} />
    case 'progress':
      return (
        <div className="genui-progress-list">
          {block.items.map((item, idx) => {
            const evaluated = item.valueExpr ? evaluateUiExpression(item.valueExpr, state) : undefined
            const numeric = typeof evaluated === 'number' && Number.isFinite(evaluated) ? Math.max(0, evaluated) : item.value
            const max = item.max ?? 100
            const pct = max > 0 ? Math.min(100, Math.round((numeric / max) * 100)) : 0
            return (
              <div key={`${item.label}:${idx}`} className="genui-progress-item" data-tone={item.tone ?? 'neutral'}>
                <div className="genui-progress-head">
                  <span className="genui-progress-label">
                    <VisibleText text={item.label} />
                  </span>
                  <span className="genui-progress-figure">
                    {item.detail ? <VisibleText text={resolveUiTemplate(item.detail, state)} /> : `${pct}%`}
                  </span>
                </div>
                <Meter value={pct} max={100} size="sm" label={item.label} />
              </div>
            )
          })}
        </div>
      )
    case 'list':
      return (
        <ul className="genui-list">
          {block.items.map((item, idx) => (
            <li key={`${item.title}:${idx}`} className="genui-list-item">
              <div className="genui-list-main">
                <span className="genui-list-title">
                  <VisibleText text={resolveUiTemplate(item.title, state)} />
                </span>
                {item.badge && <Badge tone={toneToUi(item.tone)}>{item.badge}</Badge>}
              </div>
              {item.detail && (
                <p className="genui-list-detail">
                  <InlineFormattedText text={resolveUiTemplate(item.detail, state)} />
                </p>
              )}
            </li>
          ))}
        </ul>
      )
    case 'code':
      return (
        <div className="genui-code">
          <div className="genui-code-bar">
            <span className="genui-code-lang">{block.language || 'code'}</span>
            <CopyButton text={block.text} label={COPY.copyValue} />
          </div>
          <pre className="genui-code-pre" tabIndex={0}>
            <code>
              <VisibleText text={block.text} />
            </code>
          </pre>
        </div>
      )
    case 'diff':
      return <DiffBlockView block={block} onAction={onAction} />
    case 'tabs':
      return <TabsView items={block.items} prefix={prefix} state={state} onStateChange={onStateChange} onAction={onAction} />
    case 'collapse':
      return (
        <CollapseView
          title={block.title}
          defaultOpen={block.defaultOpen}
          blocks={block.blocks}
          prefix={prefix}
          state={state}
          onStateChange={onStateChange}
          onAction={onAction}
        />
      )
    case 'actions':
      return <ActionsView items={block.items} onAction={onAction} />
    case 'form':
      return <FormView block={block} onAction={onAction} />
  }
}

function DiffBlockView({
  block,
  onAction,
}: {
  block: LatchUiDiffBlock
  onAction: (action: LatchUiAction, label?: string) => Promise<void>
}) {
  const diff = useMemo(() => diffLines(block.oldText, block.newText, 2), [block.oldText, block.newText])
  const hasHunks = diff.hunks.length > 0

  return (
    <div className="genui-diff">
      <div className="genui-diff-bar">
        <div className="genui-diff-meta">
          {block.path ? (
            <button
              type="button"
              className="genui-diff-path"
              title={COPY.openFile}
              onClick={() => void onAction({ type: 'open-file', path: block.path! })}>
              <FileText size={13} strokeWidth={ICON_STROKE[14]} aria-hidden="true" />
              <VisibleText text={block.path} />
            </button>
          ) : (
            <span className="genui-code-lang">diff</span>
          )}
          <span className="genui-diff-counts" aria-label={`+${diff.added} -${diff.removed}`}>
            {diff.added > 0 && <span className="genui-diff-add-count">+{diff.added}</span>}
            {diff.removed > 0 && <span className="genui-diff-del-count">-{diff.removed}</span>}
          </span>
        </div>
        <CopyButton text={block.newText} label={COPY.copyNewCode} />
      </div>
      {!hasHunks ? (
        <p className="genui-diff-empty">{COPY.noDiffChanges}</p>
      ) : (
        <div className="genui-diff-scroll" tabIndex={0} role="region" aria-label={block.path ?? 'Diff'}>
          <table className="genui-diff-table">
            <tbody>
              {diff.hunks.map((hunk, hIdx) => (
                <Fragment key={`${hunk.oldStart}:${hunk.newStart}:${hIdx}`}>
                  {hIdx > 0 && (
                    <tr className="genui-diff-hunk">
                      <td colSpan={3}>
                        @@ -{hunk.oldStart},{hunk.oldLines} +{hunk.newStart},{hunk.newLines} @@
                      </td>
                    </tr>
                  )}
                  {hunk.lines.map((line, lIdx) => (
                    <tr key={`${hIdx}:${lIdx}`} className={`genui-diff-line is-${line.kind}`}>
                      <td className="genui-diff-num">{line.oldLine ?? ''}</td>
                      <td className="genui-diff-num">{line.newLine ?? ''}</td>
                      <td className="genui-diff-code">
                        <span className="genui-diff-sign" aria-hidden="true">
                          {line.kind === 'add' ? '+' : line.kind === 'remove' ? '-' : ' '}
                        </span>
                        <VisibleText text={line.text} />
                      </td>
                    </tr>
                  ))}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

function ControlsView({
  block,
  state,
  onChange,
}: {
  block: LatchUiControlsBlock
  state: LatchUiStateMap
  onChange: (key: string, value: LatchUiStateValue) => void
}) {
  return (
    <div className="genui-controls">
      {block.items.map((control, idx) => {
        const current = state[control.bind]
        if (control.type === 'slider') {
          const val = typeof current === 'number' ? current : control.min
          return (
            <label key={`${control.bind}:${idx}`} className="genui-control-slider">
              <div className="genui-control-head">
                <span className="genui-control-label">
                  <VisibleText text={control.label} />
                </span>
                <span className="genui-control-value">{formatNumber(val, control.unit)}</span>
              </div>
              <input
                type="range"
                className="genui-range"
                min={control.min}
                max={control.max}
                step={control.step ?? 1}
                value={val}
                aria-label={control.label}
                onChange={event => onChange(control.bind, Number(event.target.value))}
              />
            </label>
          )
        }
        if (control.type === 'switch') {
          const checked = typeof current === 'boolean' ? current : false
          return (
            <div key={`${control.bind}:${idx}`} className="genui-control-row">
              <div className="genui-control-meta">
                <span className="genui-control-label">
                  <VisibleText text={control.label} />
                </span>
                {control.description && (
                  <span className="genui-control-desc">
                    <VisibleText text={control.description} />
                  </span>
                )}
              </div>
              <Switch label={control.label} checked={checked} onCheckedChange={next => onChange(control.bind, next)} />
            </div>
          )
        }
        if (control.type === 'segmented') {
          const value = typeof current === 'string' ? current : (control.options[0]?.value ?? '')
          return (
            <div key={`${control.bind}:${idx}`} className="genui-control-row">
              <span className="genui-control-label">
                <VisibleText text={control.label} />
              </span>
              <SegmentedControl
                label={control.label}
                value={value}
                options={control.options}
                onValueChange={next => onChange(control.bind, next)}
              />
            </div>
          )
        }
        const value = typeof current === 'string' ? current : (control.options[0]?.value ?? '')
        return (
          <label key={`${control.bind}:${idx}`} className="genui-control-select">
            <span className="genui-control-label">
              <VisibleText text={control.label} />
            </span>
            <select
              className="genui-select"
              value={value}
              aria-label={control.label}
              onChange={event => onChange(control.bind, event.target.value)}>
              {control.options.map(option => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
        )
      })}
    </div>
  )
}

function TableView({
  block,
  state,
  onStateChange,
}: {
  block: LatchUiTableBlock
  state: LatchUiStateMap
  onStateChange: (key: string, value: LatchUiStateValue) => void
}) {
  const [query, setQuery] = useState('')
  const [sort, setSort] = useState<{ key: string; dir: 'asc' | 'desc' } | null>(null)
  const [showAll, setShowAll] = useState(false)
  const sortable = block.sortable !== false
  const searchable = block.searchable === true || block.rows.length > 8
  const selectBind = block.selectBind
  const selectKey = block.selectKey ?? block.columns[0]?.key
  const selectedVal = selectBind ? state[selectBind] : undefined
  const resolvedCaption = block.caption ? resolveUiTemplate(block.caption, state) : undefined

  const visibleRows = useMemo(() => {
    const q = query.trim().toLowerCase()
    const filtered = q
      ? block.rows.filter(row =>
          block.columns.some(col => {
            const raw = row[col.key]
            const str = typeof raw === 'string' && raw.includes('{{') ? resolveUiTemplate(raw, state) : String(raw ?? '')
            return str.toLowerCase().includes(q)
          }),
        )
      : block.rows
    if (!sort) return filtered
    const col = block.columns.find(item => item.key === sort.key)
    const dir = sort.dir === 'asc' ? 1 : -1
    return [...filtered].sort((a, b) => {
      const av = a[sort.key]
      const bv = b[sort.key]
      if (av == null && bv == null) return 0
      if (av == null) return 1
      if (bv == null) return -1
      if (col?.numeric || (typeof av === 'number' && typeof bv === 'number')) {
        return (Number(av) - Number(bv)) * dir
      }
      return String(av).localeCompare(String(bv)) * dir
    })
  }, [block.columns, block.rows, query, sort, state])

  const renderedRows = showAll || visibleRows.length <= TABLE_WINDOW_SIZE ? visibleRows : visibleRows.slice(0, TABLE_WINDOW_SIZE)

  const toggleSort = (key: string) => {
    if (!sortable) return
    setSort(prev => (prev?.key === key ? (prev.dir === 'asc' ? { key, dir: 'desc' } : null) : { key, dir: 'asc' }))
  }

  return (
    <div className="genui-table-block">
      {(resolvedCaption || searchable) && (
        <div className="genui-table-bar">
          {resolvedCaption && (
            <span className="genui-table-caption">
              <VisibleText text={resolvedCaption} />
            </span>
          )}
          {searchable && (
            <SearchField
              value={query}
              onValueChange={setQuery}
              placeholder={COPY.searchTable}
              label={COPY.searchTable}
              className="genui-table-search"
            />
          )}
        </div>
      )}
      <div className="genui-table-scroll" tabIndex={0} role="region" aria-label={resolvedCaption ?? 'Table'}>
        <table className="genui-table">
          <thead>
            <tr>
              {block.columns.map(col => {
                const active = sort?.key === col.key
                return (
                  <th
                    key={col.key}
                    data-align={col.align ?? (col.numeric ? 'right' : 'left')}
                    aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}>
                    {sortable ? (
                      <button type="button" className="genui-sort-btn" onClick={() => toggleSort(col.key)}>
                        <span>
                          <VisibleText text={col.label} />
                        </span>
                        {active
                          && (sort.dir === 'asc' ? (
                            <ChevronUpGlyph size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} aria-hidden="true" />
                          ) : (
                            <ChevronDownGlyph size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} aria-hidden="true" />
                          ))}
                      </button>
                    ) : (
                      <VisibleText text={col.label} />
                    )}
                  </th>
                )
              })}
            </tr>
          </thead>
          <tbody>
            {renderedRows.length === 0 ? (
              <tr>
                <td colSpan={block.columns.length} className="genui-table-empty">
                  {COPY.noRows}
                </td>
              </tr>
            ) : (
              renderedRows.map((row, rowIndex) => {
                const rowRawVal = selectKey ? row[selectKey] : undefined
                const rowSelectVal: LatchUiStateValue =
                  typeof rowRawVal === 'number' || typeof rowRawVal === 'boolean' ? rowRawVal : String(rowRawVal ?? '')
                const isSelected = Boolean(selectBind) && selectedVal !== undefined && String(selectedVal) === String(rowSelectVal)
                const selectRow = selectBind ? () => onStateChange(selectBind, rowSelectVal) : undefined
                return (
                  <tr
                    key={rowIndex}
                    className={selectBind ? 'is-selectable' : undefined}
                    data-selected={isSelected ? '' : undefined}
                    aria-selected={selectBind ? isSelected : undefined}
                    tabIndex={selectBind ? 0 : undefined}
                    onClick={selectRow}
                    onKeyDown={
                      selectRow
                        ? event => {
                            if (event.key === 'Enter' || event.key === ' ') {
                              event.preventDefault()
                              selectRow()
                            }
                          }
                        : undefined
                    }>
                    {block.columns.map(col => {
                      const raw = row[col.key]
                      const text =
                        raw === null || raw === undefined
                          ? COPY.empty
                          : typeof raw === 'boolean'
                            ? raw
                              ? COPY.yes
                              : COPY.no
                            : typeof raw === 'number'
                              ? raw.toLocaleString()
                              : raw.includes('{{')
                                ? resolveUiTemplate(raw, state)
                                : raw
                      return (
                        <td
                          key={col.key}
                          data-align={col.align ?? (col.numeric ? 'right' : 'left')}
                          className={col.numeric || typeof raw === 'number' ? 'is-num' : undefined}>
                          <VisibleText text={text} />
                        </td>
                      )
                    })}
                  </tr>
                )
              })
            )}
          </tbody>
        </table>
      </div>
      {block.rows.length > 0 && (
        <div className="genui-table-foot-row">
          <p className="genui-table-foot">{COPY.rowsShown(renderedRows.length, block.rows.length)}</p>
          {visibleRows.length > TABLE_WINDOW_SIZE && (
            <button type="button" className="genui-table-more-btn" onClick={() => setShowAll(v => !v)}>
              {showAll ? COPY.collapseRows : COPY.showAllRows(visibleRows.length)}
            </button>
          )}
        </div>
      )}
    </div>
  )
}

function ChartView({ block, state }: { block: LatchUiChartBlock; state: LatchUiStateMap }) {
  const fmt = (value: number) => formatNumber(value, block.unit)
  const resolvedTitle = block.title ? resolveUiTemplate(block.title, state) : undefined
  const label = resolvedTitle ?? block.variant

  if (block.variant === 'bar') {
    return (
      <div className="genui-chart-block">
        {resolvedTitle && (
          <div className="genui-chart-head">
            <span className="genui-chart-title">
              <VisibleText text={resolvedTitle} />
            </span>
            {block.series.length > 1 && <ChartLegend series={block.series} />}
          </div>
        )}
        <BarChart
          label={label}
          series={block.series}
          columns={block.columns.map((col, i) => ({
            key: col.key ?? `${col.label}:${i}`,
            label: col.label,
            ...(col.title ? { title: col.title } : {}),
            values: resolveChartNumbers(col.values, col.valuesExpr, state),
          }))}
          format={fmt}
          height={block.height ?? 168}
        />
      </div>
    )
  }

  if (block.variant === 'bar-rows') {
    return (
      <div className="genui-chart-block">
        {resolvedTitle && (
          <div className="genui-chart-head">
            <span className="genui-chart-title">
              <VisibleText text={resolvedTitle} />
            </span>
          </div>
        )}
        <BarRows
          label={label}
          series={[label]}
          rows={block.rows.map((row, i) => {
            const value = resolveChartNumber(row.value, row.valueExpr, state)
            const detail = row.detail ? resolveUiTemplate(row.detail, state) : undefined
            return {
              key: `${row.label}:${i}`,
              label: row.label,
              name: row.label,
              values: [value],
              figure: detail ? `${fmt(value)} · ${detail}` : fmt(value),
            }
          })}
          format={fmt}
        />
      </div>
    )
  }

  if (block.variant === 'share') {
    return (
      <div className="genui-chart-block">
        {resolvedTitle && (
          <div className="genui-chart-head">
            <span className="genui-chart-title">
              <VisibleText text={resolvedTitle} />
            </span>
          </div>
        )}
        <ShareBar
          label={label}
          parts={block.parts.map((part, i) => ({
            key: `${part.label}:${i}`,
            label: part.label,
            name: part.label,
            value: resolveChartNumber(part.value, part.valueExpr, state),
            series: i < 4 ? i : 'rest',
          }))}
          format={fmt}
        />
      </div>
    )
  }

  if (block.variant === 'line') {
    const resolvedPoints = block.points.map(pt => ({
      ...pt,
      values: resolveChartNumbers(pt.values, pt.valuesExpr, state, true),
    }))
    if (block.series.length === 1) {
      return (
        <div className="genui-chart-block">
          {resolvedTitle && (
            <div className="genui-chart-head">
              <span className="genui-chart-title">
                <VisibleText text={resolvedTitle} />
              </span>
            </div>
          )}
          <LineChart
            label={block.series[0] ?? label}
            points={resolvedPoints.map((pt, i) => ({
              key: `${pt.label}:${i}`,
              label: pt.label,
              ...(pt.title ? { title: pt.title } : {}),
              value: pt.values[0] ?? 0,
            }))}
            format={fmt}
            height={block.height ?? 160}
          />
        </div>
      )
    }
    return <MultiSeriesLineChart block={block} title={resolvedTitle} points={resolvedPoints} format={fmt} />
  }

  // Arbitrary-dimension heat matrix using Latch's chart colour scale.
  const resolvedHeatRows = block.rows.map(row => ({
    label: row.label,
    cells: resolveChartNumbers(row.cells, row.cellsExpr, state),
  }))
  const maxCell = Math.max(1, ...resolvedHeatRows.flatMap(row => row.cells))
  return (
    <div className="genui-chart-block">
      {resolvedTitle && (
        <div className="genui-chart-head">
          <span className="genui-chart-title">
            <VisibleText text={resolvedTitle} />
          </span>
        </div>
      )}
      <div className="genui-heat-scroll" tabIndex={0} role="region" aria-label={label}>
        <table className="genui-heat-table">
          <thead>
            <tr>
              <th />
              {block.columns.map((col, idx) => (
                <th key={`${col}:${idx}`}>
                  <VisibleText text={col} />
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {resolvedHeatRows.map((row, rIdx) => (
              <tr key={`${row.label}:${rIdx}`}>
                <th>
                  <VisibleText text={row.label} />
                </th>
                {row.cells.map((val, cIdx) => {
                  const level = val <= 0 ? 0 : Math.max(1, Math.min(4, Math.ceil((val / maxCell) * 4)))
                  return (
                    <td
                      key={cIdx}
                      className="genui-heat-cell"
                      data-level={level}
                      title={`${row.label} · ${block.columns[cIdx]}: ${fmt(val)}`}>
                      <span>{fmt(val)}</span>
                    </td>
                  )
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

function MultiSeriesLineChart({
  block,
  title,
  points,
  format,
}: {
  block: Extract<LatchUiChartBlock, { variant: 'line' }>
  title?: string
  points: ReadonlyArray<{ label: string; title?: string; values: number[] }>
  format: (value: number) => string
}) {
  const [hover, setHover] = useState<number>()
  const height = block.height ?? 172
  const width = 560
  const padL = 44
  const padR = 14
  const padT = 12
  const padB = 26
  const plotW = width - padL - padR
  const plotH = height - padT - padB
  const allVals = points.flatMap(pt => pt.values)
  const minVal = Math.min(0, ...allVals)
  const maxVal = Math.max(1, ...allVals)
  const range = maxVal - minVal || 1
  const xAt = (i: number) => padL + (points.length <= 1 ? plotW / 2 : (i / (points.length - 1)) * plotW)
  const yAt = (v: number) => padT + plotH - ((v - minVal) / range) * plotH
  const active = hover === undefined ? undefined : points[hover]

  return (
    <div className="genui-chart-block">
      <div className="genui-chart-head">
        {title && (
          <span className="genui-chart-title">
            <VisibleText text={title} />
          </span>
        )}
        <ChartLegend series={block.series} />
      </div>
      <div className="genui-multiline-wrap" onPointerLeave={() => setHover(undefined)}>
        <svg viewBox={`0 0 ${width} ${height}`} className="genui-multiline-svg" role="img" aria-label={title ?? 'Line chart'}>
          {[0, 0.5, 1].map(ratio => {
            const v = minVal + range * ratio
            const y = yAt(v)
            return (
              <g key={ratio} className="genui-multiline-grid">
                <line x1={padL} x2={width - padR} y1={y} y2={y} />
                <text x={padL - 6} y={y} dy="0.32em" textAnchor="end">
                  {format(v)}
                </text>
              </g>
            )
          })}
          {block.series.map((seriesName, sIdx) => {
            const pts = points.map((pt, pIdx) => `${xAt(pIdx)},${yAt(pt.values[sIdx] ?? 0)}`).join(' ')
            return (
              <polyline
                key={seriesName}
                fill="none"
                stroke={chartColour(sIdx)}
                strokeWidth={2}
                strokeLinecap="round"
                strokeLinejoin="round"
                points={pts}
              />
            )
          })}
          {points.map((pt, pIdx) => {
            const x = xAt(pIdx)
            const showLabel = points.length <= 8 || pIdx === 0 || pIdx === points.length - 1 || pIdx % Math.ceil(points.length / 6) === 0
            return (
              <g key={`${pt.label}:${pIdx}`} onPointerEnter={() => setHover(pIdx)}>
                <rect
                  x={x - plotW / Math.max(2, points.length * 2)}
                  y={padT}
                  width={plotW / Math.max(1, points.length)}
                  height={plotH}
                  fill="transparent"
                />
                {hover === pIdx
                  && block.series.map((sName, sIdx) => (
                    <circle key={sName} cx={x} cy={yAt(pt.values[sIdx] ?? 0)} r={3.5} fill={chartColour(sIdx)} />
                  ))}
                {showLabel && (
                  <text className="genui-multiline-axis" x={x} y={height - 6} textAnchor="middle">
                    {pt.label}
                  </text>
                )}
              </g>
            )
          })}
        </svg>
        {active && (
          <div className="genui-multiline-readout" role="status">
            <strong>{active.title ?? active.label}</strong>
            {block.series.map((name, idx) => (
              <span key={name} className="genui-multiline-item">
                <i className="ui-chart-swatch" style={{ background: chartColour(idx) }} />
                {name}: {format(active.values[idx] ?? 0)}
              </span>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

function TabsView({
  items,
  prefix,
  state,
  onStateChange,
  onAction,
}: {
  items: ReadonlyArray<{ id: string; label: string; blocks: LatchUiBlock[] }>
  prefix: string
  state: LatchUiStateMap
  onStateChange: (key: string, value: LatchUiStateValue) => void
  onAction: (action: LatchUiAction, label?: string) => Promise<void>
}) {
  const [selected, setSelected] = useState(() => items[0]?.id ?? '')
  const current = items.find(item => item.id === selected) ?? items[0]
  return (
    <div className="genui-tabs">
      <Tabs
        label="Sections"
        value={current?.id ?? ''}
        options={items.map(item => ({ value: item.id, label: item.label }))}
        onValueChange={setSelected}
      />
      {current && (
        <div className="genui-tab-panel">
          <BlockList
            blocks={current.blocks}
            prefix={`${prefix}:tab:${current.id}`}
            state={state}
            onStateChange={onStateChange}
            onAction={onAction}
          />
        </div>
      )}
    </div>
  )
}

function CollapseView({
  title,
  defaultOpen = false,
  blocks,
  prefix,
  state,
  onStateChange,
  onAction,
}: {
  title: string
  defaultOpen?: boolean
  blocks: LatchUiBlock[]
  prefix: string
  state: LatchUiStateMap
  onStateChange: (key: string, value: LatchUiStateValue) => void
  onAction: (action: LatchUiAction, label?: string) => Promise<void>
}) {
  const [open, setOpen] = useState(defaultOpen)
  const panelId = useId()
  return (
    <div className="genui-collapse" data-open={open ? '' : undefined}>
      <button type="button" className="genui-collapse-toggle" aria-expanded={open} aria-controls={panelId} onClick={() => setOpen(v => !v)}>
        <ChevronRightGlyph size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} className="genui-collapse-chevron" aria-hidden="true" />
        <span>
          <VisibleText text={title} />
        </span>
      </button>
      <Collapse id={panelId} open={open}>
        <div className="genui-collapse-body">
          <BlockList blocks={blocks} prefix={`${prefix}:collapse`} state={state} onStateChange={onStateChange} onAction={onAction} />
        </div>
      </Collapse>
    </div>
  )
}

function ActionsView({
  items,
  onAction,
}: {
  items: readonly LatchUiActionItem[]
  onAction: (action: LatchUiAction, label?: string) => Promise<void>
}) {
  return (
    <div className="genui-actions">
      {items.map(item => {
        const host =
          item.action.type === 'open-url'
            ? (() => {
                try {
                  return new URL(item.action.url).host
                } catch {
                  return item.action.url
                }
              })()
            : undefined
        const title =
          item.action.type === 'fill-prompt' || item.action.type === 'send-prompt'
            ? item.action.prompt
            : item.action.type === 'open-url' && host
              ? COPY.externalLinkNote(host)
              : item.action.type === 'open-file'
                ? item.action.path
                : item.label
        return (
          <Button
            key={item.id}
            size="sm"
            variant={item.variant ?? 'secondary'}
            title={title}
            onClick={() => void onAction(item.action, item.label)}>
            {item.action.type === 'open-file' && <FileText size={14} strokeWidth={ICON_STROKE[14]} aria-hidden="true" />}
            {item.action.type === 'open-url' && <ExternalLink size={14} strokeWidth={ICON_STROKE[14]} aria-hidden="true" />}
            {item.action.type === 'send-prompt' && <Send size={14} strokeWidth={ICON_STROKE[14]} aria-hidden="true" />}
            <VisibleText text={item.label} />
          </Button>
        )
      })}
    </div>
  )
}

function FormView({ block, onAction }: { block: LatchUiFormBlock; onAction: (action: LatchUiAction, label?: string) => Promise<void> }) {
  const [values, setValues] = useState<Record<string, string | number | boolean | string[]>>(() => {
    const initial: Record<string, string | number | boolean | string[]> = {}
    for (const field of block.fields) {
      if (field.defaultValue !== undefined) initial[field.id] = field.defaultValue
      else if (field.type === 'boolean') initial[field.id] = false
      else if (field.type === 'multiselect') initial[field.id] = []
      else if (field.type === 'range' || field.type === 'number') initial[field.id] = field.min ?? 0
      else if (field.type === 'select') initial[field.id] = field.options?.[0]?.value ?? ''
      else initial[field.id] = ''
    }
    return initial
  })
  const [error, setError] = useState<string | null>(null)

  const submit = (event: React.FormEvent) => {
    event.preventDefault()
    setError(null)
    const lines: string[] = []
    if (block.promptPrefix) lines.push(block.promptPrefix.trim())
    else if (block.title) lines.push(block.title)
    for (const field of block.fields) {
      const val = values[field.id]
      if (field.required) {
        const empty = val === undefined || val === '' || (Array.isArray(val) && val.length === 0)
        if (empty) {
          setError(COPY.requiredMissing(field.label))
          return
        }
      }
      const formatted = Array.isArray(val)
        ? val.join(', ')
        : typeof val === 'boolean'
          ? val
            ? COPY.trueText
            : COPY.falseText
          : String(val ?? '')
      if (containsSecret(formatted)) {
        setError(COPY.secretBlocked)
        return
      }
      lines.push(`- ${field.label}: ${formatted || COPY.empty}`)
    }
    const prompt = lines.join('\n')
    const mode = block.submitMode ?? 'fill-prompt'
    void onAction(mode === 'send-prompt' ? { type: 'send-prompt', prompt } : { type: 'fill-prompt', prompt })
  }

  return (
    <form className="genui-form" onSubmit={submit}>
      {block.title && (
        <p className="genui-form-title">
          <VisibleText text={block.title} />
        </p>
      )}
      <div className="genui-form-fields">
        {block.fields.map(field => {
          const val = values[field.id]
          if (field.type === 'text') {
            return (
              <TextField
                key={field.id}
                label={field.label}
                value={typeof val === 'string' ? val : ''}
                placeholder={field.placeholder}
                hint={field.description}
                onChange={event => setValues(prev => ({ ...prev, [field.id]: event.target.value }))}
              />
            )
          }
          if (field.type === 'textarea') {
            return (
              <TextAreaField
                key={field.id}
                label={field.label}
                value={typeof val === 'string' ? val : ''}
                placeholder={field.placeholder}
                hint={field.description}
                rows={3}
                onChange={event => setValues(prev => ({ ...prev, [field.id]: event.target.value }))}
              />
            )
          }
          if (field.type === 'number') {
            return (
              <TextField
                key={field.id}
                type="number"
                label={field.label}
                value={String(val ?? '')}
                placeholder={field.placeholder}
                hint={field.description}
                min={field.min}
                max={field.max}
                step={field.step}
                onChange={event => setValues(prev => ({ ...prev, [field.id]: event.target.value }))}
              />
            )
          }
          if (field.type === 'range') {
            const num = typeof val === 'number' ? val : (field.min ?? 0)
            return (
              <label key={field.id} className="genui-control-slider">
                <div className="genui-control-head">
                  <span className="genui-control-label">
                    <VisibleText text={field.label} />
                  </span>
                  <span className="genui-control-value">{num}</span>
                </div>
                <input
                  type="range"
                  className="genui-range"
                  min={field.min ?? 0}
                  max={field.max ?? 100}
                  step={field.step ?? 1}
                  value={num}
                  onChange={event => setValues(prev => ({ ...prev, [field.id]: Number(event.target.value) }))}
                />
                {field.description && (
                  <span className="genui-control-desc">
                    <VisibleText text={field.description} />
                  </span>
                )}
              </label>
            )
          }
          if (field.type === 'boolean') {
            return (
              <div key={field.id} className="genui-control-row">
                <div className="genui-control-meta">
                  <span className="genui-control-label">
                    <VisibleText text={field.label} />
                  </span>
                  {field.description && (
                    <span className="genui-control-desc">
                      <VisibleText text={field.description} />
                    </span>
                  )}
                </div>
                <Switch
                  label={field.label}
                  checked={Boolean(val)}
                  onCheckedChange={checked => setValues(prev => ({ ...prev, [field.id]: checked }))}
                />
              </div>
            )
          }
          if (field.type === 'select') {
            return (
              <label key={field.id} className="genui-control-select">
                <span className="genui-control-label">
                  <VisibleText text={field.label} />
                </span>
                <select
                  className="genui-select"
                  value={typeof val === 'string' ? val : ''}
                  onChange={event => setValues(prev => ({ ...prev, [field.id]: event.target.value }))}>
                  {(field.options ?? []).map(option => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </label>
            )
          }
          const picked = Array.isArray(val) ? val : []
          return (
            <fieldset key={field.id} className="genui-fieldset">
              <legend className="genui-control-label">
                <VisibleText text={field.label} />
              </legend>
              <div className="genui-checklist">
                {(field.options ?? []).map(option => {
                  const checked = picked.includes(option.value)
                  return (
                    <Checkbox
                      key={option.value}
                      label={option.label}
                      checked={checked}
                      onChange={event => {
                        const next = event.target.checked ? [...picked, option.value] : picked.filter(v => v !== option.value)
                        setValues(prev => ({ ...prev, [field.id]: next }))
                      }}
                    />
                  )
                })}
              </div>
            </fieldset>
          )
        })}
      </div>
      {error && (
        <InlineNotice tone="error" secure={false}>
          {error}
        </InlineNotice>
      )}
      <div className="genui-form-foot">
        <Button type="submit" size="sm" variant="primary">
          {block.submitLabel ?? COPY.submitDefault}
        </Button>
      </div>
    </form>
  )
}

import { useState, type KeyboardEvent } from 'react'
import { BarChart, Button, ShareBar, type BarColumn, type SharePart } from '@latch-code/ui'
import type {
  ContextPanelCommands,
  ContextPanelFiles,
  ContextPanelSubagent,
  ContextPanelVitals,
  ContextPanelWindowStep,
} from '@latch-code/protocol'
import { defineCopy, formatNumber, plural, useLocale } from '../core/i18n.ts'
import { dateTime, formatDuration, formatTokens } from '../format.ts'

const COPY = defineCopy(
  {
    vitalsTitle: '会话概览',
    turnsLabel: '对话轮次',
    stepsLabel: '请求步数',
    toolCallsLabel: '工具调用',
    skillsLabel: '技能',
    subagentsLabel: '子 Agent',
    compactionsLabel: '压缩次数',
    resetsLabel: '重置次数',
    tokenComposition: 'Token 与缓存效率',
    fromHarness: 'Harness 报告',
    fromGateway: '网关计量',
    fromModelService: '模型服务报告',
    cacheHit: (rate: string) => `缓存命中 ${rate}`,
    reportedCost: '报告费用',
    costNote: '由上游返回，非账单金额',
    cacheRead: '缓存读取',
    cacheWrite: '缓存写入',
    uncachedInput: '未缓存输入',
    input: '输入 token',
    output: '输出 token',
    reasoning: '思考推理',
    timingTitle: '耗时与吞吐',
    activeTime: '活跃耗时',
    streamRate: (rate: string) => `${rate} tok/s`,
    modelTime: '模型生成',
    reasoningTime: '思考推理',
    toolExecTime: '工具执行',
    approvalWaitTime: '等待批准',
    stepTimeline: '逐步窗口占用',
    stepCount: (n: number) => `${formatNumber(n)} 步记录`,
    modeTotal: '总量',
    modeDelta: '增量',
    stepLabel: (n: number) => `第 ${formatNumber(n)} 步`,
    turnStep: (turn: number, step: number) => `第 ${formatNumber(turn)} 轮 · 步 ${formatNumber(step)}`,
    stepIncrease: '单步增长',
    stepDecrease: '单步回落',
    usedTokens: '已用 tokens',
    reset: '重新开始上下文',
    compacted: '已压缩',
    callCount: (n: number) => `${formatNumber(n)} 次调用`,
    locateTurn: (n: number) => `定位第 ${formatNumber(n)} 轮对话`,
    returnLatestStep: '回到最新步',
    commandsTitle: '命令执行',
    commandRuns: (n: number) => `${formatNumber(n)} 条命令`,
    failures: (n: number) => `${formatNumber(n)} 次失败`,
    slowCommands: (n: number) => `${formatNumber(n)} 次慢命令`,
    totalTime: (time: string) => `累计 ${time}`,
    filterAll: '全部',
    filterFailed: '失败',
    filterSlow: '慢命令',
    exitCode: (code: number) => `退出码 ${formatNumber(code)}`,
    turn: (n: number) => `第 ${formatNumber(n)} 轮`,
    moreCommands: (n: number) => `其余 ${formatNumber(n)} 条命令记录`,
    filesTitle: '文件活动',
    fileCount: (n: number) => `${formatNumber(n)} 个文件`,
    fileTypesCount: (n: number) => `${formatNumber(n)} 类文件`,
    filterModified: '修改',
    filterRead: '读取',
    filterSearch: '搜索',
    filterFilesPlaceholder: '筛选文件路径…',
    opReads: (n: number) => `读 ${formatNumber(n)}`,
    opWrites: (n: number) => `改 ${formatNumber(n)}`,
    opSearches: (n: number) => `搜 ${formatNumber(n)}`,
    moreFiles: (n: number) => `其余 ${formatNumber(n)} 项文件记录`,
    subagentRunning: '运行中',
    subagentWaiting: '等待中',
    subagentDone: '已完成',
    subagentFailed: '失败',
    subagentCancelled: '已取消',
    subagentUnknown: '未知',
  },
  {
    vitalsTitle: 'Session overview',
    turnsLabel: 'Turns',
    stepsLabel: 'Steps',
    toolCallsLabel: 'Tool calls',
    skillsLabel: 'Skills',
    subagentsLabel: 'Subagents',
    compactionsLabel: 'Compactions',
    resetsLabel: 'Resets',
    tokenComposition: 'Tokens and cache efficiency',
    fromHarness: 'Reported by Harness',
    fromGateway: 'Counted by gateway',
    fromModelService: 'Reported by model service',
    cacheHit: (rate: string) => `Cache hit ${rate}`,
    reportedCost: 'Reported cost',
    costNote: 'Reported by upstream, not a bill',
    cacheRead: 'Cache read',
    cacheWrite: 'Cache write',
    uncachedInput: 'Uncached input',
    input: 'Input tokens',
    output: 'Output tokens',
    reasoning: 'Reasoning',
    timingTitle: 'Time and throughput',
    activeTime: 'Active time',
    streamRate: (rate: string) => `${rate} tok/s`,
    modelTime: 'Model output',
    reasoningTime: 'Reasoning',
    toolExecTime: 'Tool execution',
    approvalWaitTime: 'Approval wait',
    stepTimeline: 'Window usage by step',
    stepCount: (n: number) => plural(n, { one: '{n} step', other: '{n} steps' }),
    modeTotal: 'Total',
    modeDelta: 'Delta',
    stepLabel: (n: number) => `Step ${formatNumber(n)}`,
    turnStep: (turn: number, step: number) => `Turn ${formatNumber(turn)} · Step ${formatNumber(step)}`,
    stepIncrease: 'Step increase',
    stepDecrease: 'Step drop',
    usedTokens: 'Tokens in use',
    reset: 'Fresh context',
    compacted: 'Compacted',
    callCount: (n: number) => plural(n, { one: '{n} call', other: '{n} calls' }),
    locateTurn: (n: number) => `Locate turn ${formatNumber(n)} in chat`,
    returnLatestStep: 'Return to latest step',
    commandsTitle: 'Command runs',
    commandRuns: (n: number) => plural(n, { one: '{n} run', other: '{n} runs' }),
    failures: (n: number) => plural(n, { one: '{n} failure', other: '{n} failures' }),
    slowCommands: (n: number) => plural(n, { one: '{n} slow run', other: '{n} slow runs' }),
    totalTime: (time: string) => `Total ${time}`,
    filterAll: 'All',
    filterFailed: 'Failed',
    filterSlow: 'Slow',
    exitCode: (code: number) => `Exit ${formatNumber(code)}`,
    turn: (n: number) => `Turn ${formatNumber(n)}`,
    moreCommands: (n: number) => plural(n, { one: '{n} more command run', other: '{n} more command runs' }),
    filesTitle: 'File activity',
    fileCount: (n: number) => plural(n, { one: '{n} file', other: '{n} files' }),
    fileTypesCount: (n: number) => plural(n, { one: '{n} file type', other: '{n} file types' }),
    filterModified: 'Modified',
    filterRead: 'Read',
    filterSearch: 'Search',
    filterFilesPlaceholder: 'Filter file path…',
    opReads: (n: number) => `R ${formatNumber(n)}`,
    opWrites: (n: number) => `W ${formatNumber(n)}`,
    opSearches: (n: number) => `S ${formatNumber(n)}`,
    moreFiles: (n: number) => plural(n, { one: '{n} more file entry', other: '{n} more file entries' }),
    subagentRunning: 'Running',
    subagentWaiting: 'Waiting',
    subagentDone: 'Done',
    subagentFailed: 'Failed',
    subagentCancelled: 'Cancelled',
    subagentUnknown: 'Unknown',
  },
)

const tokenCount = (count: number) => `${formatNumber(count)} ${count === 1 ? 'token' : 'tokens'}`
const signedTokens = (count: number) =>
  `${formatNumber(count, { signDisplay: 'exceptZero' })} ${Math.abs(count) === 1 ? 'token' : 'tokens'}`
const durationText = (ms: number) => formatDuration(ms) ?? `${formatNumber(ms)} ms`

function partPercent(ratio: number): string {
  const options = { style: 'percent', maximumFractionDigits: 1 } as const
  if (ratio > 0 && ratio < 0.001) return `<${formatNumber(0.001, options)}`
  if (ratio > 0.999 && ratio < 1) return `>${formatNumber(0.999, options)}`
  return formatNumber(ratio, options)
}

function formatCost(amount: number, currency: string): string {
  const digits = amount > 0 && amount < 0.01 ? 4 : 2
  try {
    return formatNumber(amount, {
      style: 'currency',
      currency,
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    })
  } catch {
    return `${formatNumber(amount, { maximumFractionDigits: digits })} ${currency}`
  }
}

function windowReading(used: number, size: number | undefined): string {
  return size !== undefined && size > 0 ? `${formatNumber(used)} / ${tokenCount(size)}` : tokenCount(used)
}

function tokenSourceText(source: NonNullable<ContextPanelVitals['tokens']>['source']): string {
  if (source === 'gateway') return COPY.fromGateway
  if (source === 'standard') return COPY.fromModelService
  return COPY.fromHarness
}

function tokenShareParts(tokens: NonNullable<ContextPanelVitals['tokens']>): SharePart[] {
  const cacheRead = Math.min(tokens.inputTokens, Math.max(0, tokens.cacheReadTokens ?? 0))
  const cacheWrite = Math.min(Math.max(0, tokens.inputTokens - cacheRead), Math.max(0, tokens.cacheWriteTokens ?? 0))
  const uncachedInput = Math.max(0, tokens.inputTokens - cacheRead - cacheWrite)
  const reasoning = Math.min(tokens.outputTokens, Math.max(0, tokens.reasoningTokens ?? 0))
  const directOutput = Math.max(0, tokens.outputTokens - reasoning)
  const hasCache = tokens.cacheReadTokens !== undefined || tokens.cacheWriteTokens !== undefined
  const parts: SharePart[] = []
  if (hasCache) {
    parts.push({ key: 'cacheRead', label: COPY.cacheRead, name: COPY.cacheRead, value: cacheRead, series: 0 })
    if (cacheWrite > 0) parts.push({ key: 'cacheWrite', label: COPY.cacheWrite, name: COPY.cacheWrite, value: cacheWrite, series: 1 })
    parts.push({ key: 'uncachedInput', label: COPY.uncachedInput, name: COPY.uncachedInput, value: uncachedInput, series: 3 })
  } else {
    parts.push({ key: 'input', label: COPY.input, name: COPY.input, value: tokens.inputTokens, series: 3 })
  }
  parts.push({ key: 'output', label: COPY.output, name: COPY.output, value: directOutput, series: 2 })
  if (reasoning > 0) parts.push({ key: 'reasoning', label: COPY.reasoning, name: COPY.reasoning, value: reasoning, series: 'rest' })
  return parts.filter(part => part.value > 0)
}

function timingShareParts(timing: NonNullable<ContextPanelVitals['timing']>): SharePart[] {
  const toolMs = Math.min(timing.activeMs, Math.max(0, timing.toolMs ?? 0))
  const remainingActive = Math.max(0, timing.activeMs - toolMs)
  const reasoningMs = Math.min(remainingActive, Math.max(0, timing.reasoningMs ?? 0))
  const modelMs = Math.max(0, remainingActive - reasoningMs)
  const waitMs = Math.max(0, timing.waitMs ?? 0)
  const parts: SharePart[] = []
  if (modelMs > 0) parts.push({ key: 'model', label: COPY.modelTime, name: COPY.modelTime, value: modelMs, series: 0 })
  if (reasoningMs > 0) parts.push({ key: 'reasoning', label: COPY.reasoningTime, name: COPY.reasoningTime, value: reasoningMs, series: 1 })
  if (toolMs > 0) parts.push({ key: 'tool', label: COPY.toolExecTime, name: COPY.toolExecTime, value: toolMs, series: 3 })
  if (waitMs > 0) parts.push({ key: 'wait', label: COPY.approvalWaitTime, name: COPY.approvalWaitTime, value: waitMs, series: 'rest' })
  return parts
}

export function ContextVitalsSection({ vitals }: { vitals?: ContextPanelVitals | undefined }) {
  useLocale()
  if (!vitals) return null
  const hasTokens = vitals.tokens !== undefined && vitals.tokens.totalTokens > 0
  const hasTiming = vitals.timing !== undefined && vitals.timing.activeMs > 0
  const hasActivity =
    hasTokens || hasTiming || vitals.turns > 0 || vitals.steps > 0 || vitals.toolCalls > 0 || vitals.subagents > 0 || vitals.compactions > 0
  if (!hasActivity) return null

  const kpis: Array<[string, string]> = [
    [COPY.turnsLabel, formatNumber(vitals.turns)],
    [COPY.stepsLabel, formatNumber(vitals.steps)],
    [COPY.toolCallsLabel, formatNumber(vitals.toolCalls)],
  ]
  if (vitals.skills > 0) kpis.push([COPY.skillsLabel, formatNumber(vitals.skills)])
  if (vitals.subagents > 0) kpis.push([COPY.subagentsLabel, formatNumber(vitals.subagents)])
  if (vitals.compactions > 0) kpis.push([COPY.compactionsLabel, formatNumber(vitals.compactions)])
  if (vitals.resets > 0) kpis.push([COPY.resetsLabel, formatNumber(vitals.resets)])

  const tokenParts = hasTokens ? tokenShareParts(vitals.tokens!) : []
  const timingParts = hasTiming ? timingShareParts(vitals.timing!) : []

  return (
    <section className="context-vitals-section">
      <header className="context-section-heading">
        <h3>{COPY.vitalsTitle}</h3>
      </header>
      <dl className="context-kpi-grid">
        {kpis.map(([label, value]) => (
          <div key={label} className="context-kpi-card">
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      {(tokenParts.length > 0 || timingParts.length > 0) && (
        <div className="context-vitals-split">
          {tokenParts.length > 0 && vitals.tokens && (
            <div className="context-subcard">
              <div className="context-subcard-head">
                <h4>{COPY.tokenComposition}</h4>
                <span>{tokenSourceText(vitals.tokens.source)}</span>
              </div>
              <div className="context-subcard-hero">
                <strong>{tokenCount(vitals.tokens.totalTokens)}</strong>
                {vitals.tokens.cacheHitRatio !== undefined && (
                  <span className="context-badge context-badge-ok">{COPY.cacheHit(partPercent(vitals.tokens.cacheHitRatio))}</span>
                )}
                {vitals.cost && (
                  <span className="context-badge" title={COPY.costNote}>
                    {`${COPY.reportedCost} ${formatCost(vitals.cost.amount, vitals.cost.currency)}`}
                  </span>
                )}
              </div>
              <ShareBar label={COPY.tokenComposition} parts={tokenParts} format={formatTokens} />
            </div>
          )}
          {timingParts.length > 0 && vitals.timing && (
            <div className="context-subcard">
              <div className="context-subcard-head">
                <h4>{COPY.timingTitle}</h4>
                {vitals.timing.outputTokensPerSec !== undefined && (
                  <span className="context-badge">
                    {COPY.streamRate(formatNumber(vitals.timing.outputTokensPerSec, { maximumFractionDigits: 1 }))}
                  </span>
                )}
              </div>
              <div className="context-subcard-hero">
                <strong>{durationText(vitals.timing.activeMs)}</strong>
                <span>{COPY.activeTime}</span>
              </div>
              <ShareBar label={COPY.timingTitle} parts={timingParts} format={durationText} />
            </div>
          )}
        </div>
      )}
    </section>
  )
}

export function ContextStepTimeline({
  steps,
  revealTurn,
}: {
  steps?: readonly ContextPanelWindowStep[] | undefined
  revealTurn?: ((ref: string) => void) | undefined
}) {
  useLocale()
  const [mode, setMode] = useState<'total' | 'delta'>('total')
  const [pinnedSeq, setPinnedSeq] = useState<number>()
  if (!steps || steps.length < 2) return null

  const hasDeltas = steps.some(step => step.delta !== undefined && step.delta !== 0)
  const activeMode = mode === 'delta' && !hasDeltas ? 'total' : mode
  const lastIndex = steps.length - 1
  const matched = pinnedSeq === undefined ? -1 : steps.findIndex(step => step.sequence === pinnedSeq)
  const index = matched < 0 ? lastIndex : matched
  const current = steps[index]!

  const rawColumns: BarColumn[] = steps.map(step => {
    const title =
      step.turn && step.stepInTurn !== undefined
        ? `${COPY.stepLabel(step.sequence)}（${COPY.turnStep(step.turn.number, step.stepInTurn)}）`
        : COPY.stepLabel(step.sequence)
    const used = step.used ?? step.usage?.inputTokens ?? 0
    if (activeMode === 'total') {
      const cached = step.usage?.cacheReadTokens !== undefined ? Math.min(used, Math.max(0, step.usage.cacheReadTokens)) : 0
      const rest = Math.max(0, used - cached)
      return {
        key: String(step.sequence),
        label: String(step.sequence),
        title,
        values: cached > 0 ? [cached, rest] : [used],
      }
    }
    const delta = step.delta ?? 0
    return {
      key: String(step.sequence),
      label: String(step.sequence),
      title,
      values: [Math.max(0, delta), Math.max(0, -delta)],
    }
  })

  const hasCachedSeries = activeMode === 'total' && rawColumns.some(col => col.values.length > 1)
  const columns =
    activeMode === 'total' && hasCachedSeries
      ? rawColumns.map(col => (col.values.length === 1 ? { ...col, values: [0, col.values[0]!] } : col))
      : rawColumns
  const series =
    activeMode === 'delta'
      ? [COPY.stepIncrease, COPY.stepDecrease]
      : hasCachedSeries
        ? [COPY.cacheRead, COPY.uncachedInput]
        : [COPY.usedTokens]

  const selectIndex = (target: number) => setPinnedSeq(target === lastIndex ? undefined : steps[target]?.sequence)
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    const buttons = [...event.currentTarget.querySelectorAll<SVGElement>('g[role="button"]')]
    const focused = buttons.findIndex(button => button === event.target)
    if (focused < 0) return
    const target = { Home: 0, End: lastIndex, ArrowLeft: Math.max(0, focused - 1), ArrowRight: Math.min(lastIndex, focused + 1) }[event.key]
    if (target === undefined) return
    event.preventDefault()
    selectIndex(target)
    buttons[target]?.focus()
  }

  const used = current.used ?? current.usage?.inputTokens
  return (
    <section className="context-step-timeline context-span-full">
      <header className="context-section-heading">
        <div className="context-title-row">
          <h3>{COPY.stepTimeline}</h3>
          <span>{COPY.stepCount(steps.length)}</span>
        </div>
        {hasDeltas && (
          <div className="context-mode-switch" role="group" aria-label={COPY.stepTimeline}>
            {(['total', 'delta'] as const).map(option => (
              <button
                key={option}
                type="button"
                className="context-pill"
                aria-pressed={activeMode === option}
                onClick={() => setMode(option)}>
                {option === 'total' ? COPY.modeTotal : COPY.modeDelta}
              </button>
            ))}
          </div>
        )}
      </header>
      <div onKeyDown={move}>
        <BarChart
          label={COPY.stepTimeline}
          columns={columns}
          series={series}
          selected={String(current.sequence)}
          format={formatTokens}
          height={120}
          onSelect={key => selectIndex(key === undefined ? lastIndex : columns.findIndex(col => col.key === key))}
        />
      </div>
      <div className="context-step-detail">
        <div className="context-step-detail-head">
          <div className="context-title-row">
            <strong>{COPY.stepLabel(current.sequence)}</strong>
            {current.turn && current.stepInTurn !== undefined && <span>{COPY.turnStep(current.turn.number, current.stepInTurn)}</span>}
            {current.freshContext && <span className="context-badge">{COPY.reset}</span>}
            {current.compacted && <span className="context-badge">{COPY.compacted}</span>}
          </div>
          <time dateTime={current.at}>{dateTime(current.at)}</time>
        </div>
        <div className="context-step-detail-figures">
          {used !== undefined && <span className="context-step-reading">{windowReading(used, current.size)}</span>}
          {current.delta !== undefined && (
            <span className={current.delta > 0 ? 'context-delta-up' : 'context-delta-down'}>{signedTokens(current.delta)}</span>
          )}
          {current.durationMs !== undefined && <span>{durationText(current.durationMs)}</span>}
          {current.toolCalls !== undefined && current.toolCalls > 0 && <span>{COPY.callCount(current.toolCalls)}</span>}
        </div>
        {current.usage && (
          <p className="context-step-tokens">
            {[
              `${COPY.input} ${formatNumber(current.usage.inputTokens)}`,
              ...(current.usage.cacheReadTokens !== undefined ? [`${COPY.cacheRead} ${formatNumber(current.usage.cacheReadTokens)}`] : []),
              `${COPY.output} ${formatNumber(current.usage.outputTokens)}`,
              ...(current.usage.reasoningTokens !== undefined && current.usage.reasoningTokens > 0
                ? [`${COPY.reasoning} ${formatNumber(current.usage.reasoningTokens)}`]
                : []),
            ].join(' · ')}
          </p>
        )}
        {((current.turn && revealTurn) || index < lastIndex) && (
          <div className="context-window-actions">
            {current.turn && revealTurn && (
              <Button variant="ghost" size="sm" onClick={() => revealTurn(current.turn!.ref)}>
                {COPY.locateTurn(current.turn.number)}
              </Button>
            )}
            {index < lastIndex && (
              <Button variant="ghost" size="sm" onClick={() => selectIndex(lastIndex)}>
                {COPY.returnLatestStep}
              </Button>
            )}
          </div>
        )}
      </div>
    </section>
  )
}

export function ContextCommandsSection({
  commands,
  revealTool,
}: {
  commands?: ContextPanelCommands | undefined
  revealTool?: ((ref: string) => void) | undefined
}) {
  useLocale()
  const [statusFilter, setStatusFilter] = useState<'all' | 'failed' | 'slow'>('all')
  const [programFilter, setProgramFilter] = useState<string>()
  if (!commands || commands.runs === 0) return null

  const activeStatus =
    (statusFilter === 'failed' && commands.failed === 0) || (statusFilter === 'slow' && commands.slow === 0) ? 'all' : statusFilter
  const activeProgram = commands.programs.some(p => p.name === programFilter) ? programFilter : undefined

  const filtered = commands.records.filter(run => {
    if (activeStatus === 'failed' && run.status !== 'failed') return false
    if (activeStatus === 'slow' && (run.durationMs ?? 0) < 5_000) return false
    if (activeProgram && run.program !== activeProgram) return false
    return true
  })

  const renderRows = (rows: typeof filtered) => (
    <div className="context-activity-rows">
      {rows.map((run, idx) => {
        const content = (
          <>
            <div className="context-activity-row-head">
              <span className="context-title-row">
                <span className={`context-status-dot context-status-${run.status}`} aria-hidden="true" />
                {run.program && <span className="context-code-tag">{run.program}</span>}
                {run.exitCode !== undefined && run.exitCode !== 0 && (
                  <span className="context-badge context-badge-err">{COPY.exitCode(run.exitCode)}</span>
                )}
              </span>
              <span className="context-activity-meta">
                {[
                  ...(run.durationMs !== undefined ? [durationText(run.durationMs)] : []),
                  ...(run.turn ? [COPY.turn(run.turn.number)] : []),
                ].join(' · ')}
              </span>
            </div>
            {run.command && <code className="context-command-preview">{run.command}</code>}
          </>
        )
        return revealTool ? (
          <button key={`${run.toolRef}-${idx}`} type="button" className="context-activity-button" onClick={() => revealTool(run.toolRef)}>
            {content}
          </button>
        ) : (
          <div key={`${run.toolRef}-${idx}`} className="context-activity-static">
            {content}
          </div>
        )
      })}
    </div>
  )

  const summaryParts = [
    COPY.commandRuns(commands.runs),
    ...(commands.failed > 0 ? [COPY.failures(commands.failed)] : []),
    ...(commands.slow > 0 ? [COPY.slowCommands(commands.slow)] : []),
    ...(commands.totalMs >= 1000 ? [COPY.totalTime(durationText(commands.totalMs))] : []),
  ]

  return (
    <section className="context-commands">
      <header className="context-section-heading">
        <h3>{COPY.commandsTitle}</h3>
        <span>{summaryParts.join(' · ')}</span>
      </header>
      {(commands.programs.length > 0 || commands.failed > 0 || commands.slow > 0) && (
        <div className="context-filter-bar">
          {(commands.failed > 0 || commands.slow > 0) && (
            <div className="context-pills">
              <button
                type="button"
                className="context-pill"
                aria-pressed={activeStatus === 'all' && !activeProgram}
                onClick={() => {
                  setStatusFilter('all')
                  setProgramFilter(undefined)
                }}>
                {COPY.filterAll}
              </button>
              {commands.failed > 0 && (
                <button
                  type="button"
                  className="context-pill"
                  aria-pressed={activeStatus === 'failed'}
                  onClick={() => setStatusFilter(activeStatus === 'failed' ? 'all' : 'failed')}>
                  {`${COPY.filterFailed} ${formatNumber(commands.failed)}`}
                </button>
              )}
              {commands.slow > 0 && (
                <button
                  type="button"
                  className="context-pill"
                  aria-pressed={activeStatus === 'slow'}
                  onClick={() => setStatusFilter(activeStatus === 'slow' ? 'all' : 'slow')}>
                  {`${COPY.filterSlow} ${formatNumber(commands.slow)}`}
                </button>
              )}
            </div>
          )}
          {commands.programs.length > 0 && (
            <div className="context-pills">
              {commands.programs.slice(0, 8).map(prog => (
                <button
                  key={prog.name}
                  type="button"
                  className="context-pill"
                  aria-pressed={activeProgram === prog.name}
                  onClick={() => setProgramFilter(activeProgram === prog.name ? undefined : prog.name)}>
                  {prog.name} <span className="context-pill-count">{formatNumber(prog.runs)}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      {filtered.length > 0 && renderRows(filtered.slice(0, 6))}
      {filtered.length > 6 && (
        <details>
          <summary>{COPY.moreCommands(filtered.length - 6)}</summary>
          {renderRows(filtered.slice(6))}
        </details>
      )}
    </section>
  )
}

export function ContextFilesSection({
  files,
  revealFile,
  revealTool,
}: {
  files?: ContextPanelFiles | undefined
  revealFile?: ((ref: string) => void) | undefined
  revealTool?: ((ref: string) => void) | undefined
}) {
  useLocale()
  const [opFilter, setOpFilter] = useState<'all' | 'write' | 'read' | 'search'>('all')
  const [query, setQuery] = useState('')
  if (!files || files.entries.length === 0) return null

  const detailedPaths = files.entries.some(entry => entry.fileRef !== undefined || entry.path.includes('/'))
  const opKindsCount = [files.writes > 0, files.reads > 0, files.searches > 0].filter(Boolean).length
  const activeOp =
    (opFilter === 'write' && files.writes === 0)
    || (opFilter === 'read' && files.reads === 0)
    || (opFilter === 'search' && files.searches === 0)
      ? 'all'
      : opFilter
  const needle = query.trim().toLowerCase()

  const filtered = files.entries.filter(entry => {
    if (activeOp === 'write' && entry.writes === 0) return false
    if (activeOp === 'read' && entry.reads === 0) return false
    if (activeOp === 'search' && entry.searches === 0) return false
    if (needle && !entry.path.toLowerCase().includes(needle)) return false
    return true
  })

  const renderRows = (rows: typeof filtered) => (
    <div className="context-activity-rows">
      {rows.map(entry => {
        const ops: string[] = []
        if (entry.writes > 0) ops.push(COPY.opWrites(entry.writes))
        if (entry.reads > 0) ops.push(COPY.opReads(entry.reads))
        if (entry.searches > 0) ops.push(COPY.opSearches(entry.searches))
        const hasDiff = entry.addedLines > 0 || entry.removedLines > 0
        const onActivate =
          entry.fileRef && revealFile
            ? () => revealFile(entry.fileRef!)
            : entry.toolRef && revealTool
              ? () => revealTool(entry.toolRef!)
              : undefined
        const content = (
          <>
            <div className="context-file-row-main">
              {entry.ext && <span className="context-code-tag">{entry.ext}</span>}
              <bdi className="context-file-path" title={entry.path}>
                {entry.path}
              </bdi>
            </div>
            <div className="context-file-row-stats">
              {hasDiff && (
                <span className="context-diff-stat">
                  <span className="context-diff-add">{`+${formatNumber(entry.addedLines)}`}</span>{' '}
                  <span className="context-diff-del">{`-${formatNumber(entry.removedLines)}`}</span>
                </span>
              )}
              {ops.length > 0 && <span className="context-activity-meta">{ops.join(' · ')}</span>}
            </div>
          </>
        )
        return onActivate ? (
          <button key={entry.path} type="button" className="context-activity-button context-file-row" onClick={onActivate}>
            {content}
          </button>
        ) : (
          <div key={entry.path} className="context-activity-static context-file-row">
            {content}
          </div>
        )
      })}
    </div>
  )

  return (
    <section className="context-files">
      <header className="context-section-heading">
        <h3>{COPY.filesTitle}</h3>
        <span className="context-title-row">
          <span>{detailedPaths ? COPY.fileCount(files.totalFiles) : COPY.fileTypesCount(files.totalFiles)}</span>
          {(files.addedLines > 0 || files.removedLines > 0) && (
            <span className="context-diff-stat">
              <span className="context-diff-add">{`+${formatNumber(files.addedLines)}`}</span>{' '}
              <span className="context-diff-del">{`-${formatNumber(files.removedLines)}`}</span>
            </span>
          )}
        </span>
      </header>
      {(opKindsCount > 1 || (detailedPaths && files.entries.length > 6)) && (
        <div className="context-filter-bar">
          {opKindsCount > 1 && (
            <div className="context-pills">
              <button type="button" className="context-pill" aria-pressed={activeOp === 'all'} onClick={() => setOpFilter('all')}>
                {COPY.filterAll}
              </button>
              {files.writes > 0 && (
                <button type="button" className="context-pill" aria-pressed={activeOp === 'write'} onClick={() => setOpFilter('write')}>
                  {`${COPY.filterModified} ${formatNumber(files.writes)}`}
                </button>
              )}
              {files.reads > 0 && (
                <button type="button" className="context-pill" aria-pressed={activeOp === 'read'} onClick={() => setOpFilter('read')}>
                  {`${COPY.filterRead} ${formatNumber(files.reads)}`}
                </button>
              )}
              {files.searches > 0 && (
                <button type="button" className="context-pill" aria-pressed={activeOp === 'search'} onClick={() => setOpFilter('search')}>
                  {`${COPY.filterSearch} ${formatNumber(files.searches)}`}
                </button>
              )}
            </div>
          )}
          {detailedPaths && files.entries.length > 6 && (
            <input
              type="search"
              className="context-search-input"
              value={query}
              placeholder={COPY.filterFilesPlaceholder}
              aria-label={COPY.filterFilesPlaceholder}
              onChange={event => setQuery(event.target.value)}
            />
          )}
        </div>
      )}
      {filtered.length > 0 && renderRows(filtered.slice(0, 8))}
      {filtered.length > 8 && (
        <details>
          <summary>{COPY.moreFiles(filtered.length - 8)}</summary>
          {renderRows(filtered.slice(8))}
        </details>
      )}
    </section>
  )
}

const SUBAGENT_STATUS_KEYS = {
  running: 'subagentRunning',
  waiting: 'subagentWaiting',
  done: 'subagentDone',
  failed: 'subagentFailed',
  cancelled: 'subagentCancelled',
  unknown: 'subagentUnknown',
} as const

export function ContextSubagentsSection({
  subagents,
  revealTool,
}: {
  subagents?: readonly ContextPanelSubagent[] | undefined
  revealTool?: ((ref: string) => void) | undefined
}) {
  useLocale()
  if (!subagents || subagents.length === 0) return null
  return (
    <section className="context-subagents">
      <header className="context-section-heading">
        <h3>{COPY.subagentsLabel}</h3>
        <span>{formatNumber(subagents.length)}</span>
      </header>
      <div className="context-activity-rows">
        {subagents.map(item => {
          const totalTokens = item.usage ? item.usage.inputTokens + item.usage.outputTokens : undefined
          const meta = [
            COPY.callCount(item.toolCalls),
            ...(item.durationMs !== undefined ? [durationText(item.durationMs)] : []),
            ...(totalTokens !== undefined && totalTokens > 0 ? [tokenCount(totalTokens)] : []),
          ].join(' · ')
          const content = (
            <div className="context-activity-row-head">
              <span className="context-title-row">
                <span className="context-badge">{COPY[SUBAGENT_STATUS_KEYS[item.status]]}</span>
                <strong>{item.label}</strong>
              </span>
              <span className="context-activity-meta">{meta}</span>
            </div>
          )
          return item.toolRef && revealTool ? (
            <button key={item.index} type="button" className="context-activity-button" onClick={() => revealTool(item.toolRef!)}>
              {content}
            </button>
          ) : (
            <div key={item.index} className="context-activity-static">
              {content}
            </div>
          )
        })}
      </div>
    </section>
  )
}

import { useMemo, useState, type CSSProperties, type KeyboardEvent } from 'react'
import { BarChart, Button, chartColour, type BarColumn, type SharePart } from '@latch-code/ui'
import type {
  ContextPanelAnatomy,
  ContextPanelAnatomyCategoryId,
  ContextPanelAnatomyItem,
  ContextPanelCommands,
  ContextPanelDiagnostics,
  ContextPanelFiles,
  ContextPanelPhaseSlice,
  ContextPanelStepMilestone,
  ContextPanelSubagent,
  ContextPanelVitals,
  ContextPanelWindowStep,
} from '@latch-code/protocol'
import { defineCopy, formatNumber, plural, useLocale } from '../core/i18n.ts'
import { dateTime, formatDuration, formatTokens } from '../format.ts'

const COPY = defineCopy(
  {
    diagnosticsTitle: '执行质量与信息获取',
    diagAcquisition: '信息获取',
    diagExecution: '执行闭环',
    diagHygiene: '载荷信噪比',
    filesTouchSummary: (readFiles: number, modFiles: number) => `读 ${formatNumber(readFiles)} 文件 · 改 ${formatNumber(modFiles)} 文件`,
    opsTouchSummary: (reads: number, writes: number) => `读取 ${formatNumber(reads)} 次 · 修改 ${formatNumber(writes)} 次`,
    searchCount: (n: number) => `搜 ${formatNumber(n)} 次`,
    zeroRedundant: '零重复读取',
    redundantReadsCount: (n: number) => `重复读取 ${formatNumber(n)} 次`,
    failedLookupsCount: (n: number) => `检索失败 ${formatNumber(n)} 次`,
    firstTryRate: (rate: string, ok: number, total: number) => `成功率 ${rate}（${formatNumber(ok)}/${formatNumber(total)}）`,
    allFirstTry: '全程一次通过',
    unresolvedFail: '末尾失败未恢复',
    failStreak: (n: number) => `连续失败 ${formatNumber(n)} 次`,
    selfHealed: (n: number) => `${formatNumber(n)} 次失败已自愈`,
    jumpFailure: '查看失败点',
    slowSummary: (n: number, maxText: string) => `慢调用 ${formatNumber(n)} 次 · 最慢 ${maxText}`,
    effectivePayloadRate: (rate: string) => `有效载荷 ${rate}`,
    cleanPayload: '无报错与重复载荷',
    noisePayload: (bytesText: string) => `冗余与报错 ${bytesText}`,
    largestSingleOutput: (bytesText: string) => `最大单条 ${bytesText}`,
    lineCount: (n: number) => `${formatNumber(n)} 行`,
    thinkingShare: (rate: string) => `思考占输出 ${rate}`,
    anatomyTitle: '上下文载荷解剖',
    anatomyBasis: '当前上下文对话载荷 · UTF-8',
    activeSinceTurn: (n: number) => `自第 ${formatNumber(n)} 轮重置起`,
    viewTreemap: '面积图',
    viewTree: '分类树',
    catToolOutputs: '工具输出',
    catToolSchemas: '工具定义',
    catReasoning: '思考推理',
    catAssistant: 'Agent 回复',
    catUserAndRefs: '用户消息与引用',
    catInstructions: '指令与技能',
    entryAgentBrief: 'Agent 指令',
    entryInstructions: '系统指令',
    entrySkills: '已启用技能',
    entrySchemas: (n: number) => `${formatNumber(n)} 项工具定义`,
    otherEntries: (n: number) => `其余 ${formatNumber(n)} 项`,
    itemCount: (n: number) => `${formatNumber(n)} 项`,
    statusFailed: '失败',
    statusRedundant: '重复读取',
    locateInChat: '定位到对话',
    openFilePreview: '查看文件',
    phaseRibbonLabel: '时序执行带',
    phaseStart: '0s',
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
    totalShort: '总计',
    streamRate: (rate: string) => `${rate} tok/s`,
    modelTime: '模型生成',
    reasoningTime: '思考推理',
    toolExecTime: '工具执行',
    failedToolTime: '失败调用',
    approvalWaitTime: '等待批准',
    stepTimeline: '逐步窗口占用',
    stepCount: (n: number) => `${formatNumber(n)} 步记录`,
    modeTotal: '总量',
    modeDelta: '增量',
    milestoneSpike: (n: number) => `最大增长 #${formatNumber(n)}`,
    milestoneCompacted: (n: number) => `已压缩 #${formatNumber(n)}`,
    milestoneSlow: (n: number) => `最慢 #${formatNumber(n)}`,
    milestoneFailed: (n: number) => `失败 #${formatNumber(n)}`,
    milestoneReset: (n: number) => `重置 #${formatNumber(n)}`,
    stepLabel: (n: number) => `第 ${formatNumber(n)} 步`,
    turnStep: (turn: number, step: number) => `第 ${formatNumber(turn)} 轮 · 步 ${formatNumber(step)}`,
    stepIncrease: '单步增长',
    stepDecrease: '单步回落',
    usedTokens: '已用 tokens',
    reset: '重新开始上下文',
    compacted: '已压缩',
    callCount: (n: number) => `${formatNumber(n)} 次调用`,
    stepActionsLabel: '本步执行动作',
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
    turnShort: (n: number) => `T${formatNumber(n)}`,
    moreCommands: (n: number) => `其余 ${formatNumber(n)} 条命令记录`,
    filesTitle: '文件活动',
    fileCount: (n: number) => `${formatNumber(n)} 个文件`,
    fileTypesCount: (n: number) => `${formatNumber(n)} 类文件`,
    filterModified: '修改',
    filterRead: '读取',
    filterRedundant: '重复读',
    filterSearch: '搜索',
    filterFilesPlaceholder: '筛选文件路径…',
    opReads: (n: number) => `读 ${formatNumber(n)}`,
    opRedundant: (n: number) => `重复 ×${formatNumber(n)}`,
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
    diagnosticsTitle: 'Execution quality & signal acquisition',
    diagAcquisition: 'Signal acquisition',
    diagExecution: 'Execution loop',
    diagHygiene: 'Payload signal-to-noise',
    filesTouchSummary: (readFiles: number, modFiles: number) => `Read ${formatNumber(readFiles)} files · Edited ${formatNumber(modFiles)}`,
    opsTouchSummary: (reads: number, writes: number) => `${formatNumber(reads)} reads · ${formatNumber(writes)} edits`,
    searchCount: (n: number) => `${formatNumber(n)} searches`,
    zeroRedundant: 'No redundant reads',
    redundantReadsCount: (n: number) => `${formatNumber(n)} redundant re-reads`,
    failedLookupsCount: (n: number) => `${formatNumber(n)} failed lookups`,
    firstTryRate: (rate: string, ok: number, total: number) => `Success ${rate} (${formatNumber(ok)}/${formatNumber(total)})`,
    allFirstTry: 'Passed on first try',
    unresolvedFail: 'Unrecovered trailing failure',
    failStreak: (n: number) => `${formatNumber(n)} consecutive failures`,
    selfHealed: (n: number) => `Recovered from ${formatNumber(n)} failures`,
    jumpFailure: 'Locate failure',
    slowSummary: (n: number, maxText: string) => `${formatNumber(n)} slow · max ${maxText}`,
    effectivePayloadRate: (rate: string) => `Effective payload ${rate}`,
    cleanPayload: 'Zero failed or redundant bytes',
    noisePayload: (bytesText: string) => `Noise & errors ${bytesText}`,
    largestSingleOutput: (bytesText: string) => `Largest item ${bytesText}`,
    lineCount: (n: number) => plural(n, { one: '{n} line', other: '{n} lines' }),
    thinkingShare: (rate: string) => `Thinking ${rate} of output`,
    anatomyTitle: 'Active context anatomy',
    anatomyBasis: 'Active context payload · UTF-8',
    activeSinceTurn: (n: number) => `Since reset at turn ${formatNumber(n)}`,
    viewTreemap: 'Treemap',
    viewTree: 'Categories',
    catToolOutputs: 'Tool outputs',
    catToolSchemas: 'Tool definitions',
    catReasoning: 'Reasoning',
    catAssistant: 'Agent replies',
    catUserAndRefs: 'User prompts & refs',
    catInstructions: 'Instructions & skills',
    entryAgentBrief: 'Agent instructions',
    entryInstructions: 'System instructions',
    entrySkills: 'Active skills',
    entrySchemas: (n: number) => plural(n, { one: '{n} tool definition', other: '{n} tool definitions' }),
    otherEntries: (n: number) => plural(n, { one: '{n} other item', other: '{n} other items' }),
    itemCount: (n: number) => plural(n, { one: '{n} item', other: '{n} items' }),
    statusFailed: 'Failed',
    statusRedundant: 'Redundant read',
    locateInChat: 'Locate in chat',
    openFilePreview: 'Open file',
    phaseRibbonLabel: 'Execution timeline',
    phaseStart: '0s',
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
    totalShort: 'Total',
    streamRate: (rate: string) => `${rate} tok/s`,
    modelTime: 'Model output',
    reasoningTime: 'Reasoning',
    toolExecTime: 'Tool execution',
    failedToolTime: 'Failed call',
    approvalWaitTime: 'Approval wait',
    stepTimeline: 'Window usage by step',
    stepCount: (n: number) => plural(n, { one: '{n} step', other: '{n} steps' }),
    modeTotal: 'Total',
    modeDelta: 'Delta',
    milestoneSpike: (n: number) => `Peak +Δ #${formatNumber(n)}`,
    milestoneCompacted: (n: number) => `Compacted #${formatNumber(n)}`,
    milestoneSlow: (n: number) => `Slowest #${formatNumber(n)}`,
    milestoneFailed: (n: number) => `Failed #${formatNumber(n)}`,
    milestoneReset: (n: number) => `Reset #${formatNumber(n)}`,
    stepLabel: (n: number) => `Step ${formatNumber(n)}`,
    turnStep: (turn: number, step: number) => `Turn ${formatNumber(turn)} · Step ${formatNumber(step)}`,
    stepIncrease: 'Step increase',
    stepDecrease: 'Step drop',
    usedTokens: 'Tokens in use',
    reset: 'Fresh context',
    compacted: 'Compacted',
    callCount: (n: number) => plural(n, { one: '{n} call', other: '{n} calls' }),
    stepActionsLabel: 'Actions in this step',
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
    turnShort: (n: number) => `T${formatNumber(n)}`,
    moreCommands: (n: number) => plural(n, { one: '{n} more command run', other: '{n} more command runs' }),
    filesTitle: 'File activity',
    fileCount: (n: number) => plural(n, { one: '{n} file', other: '{n} files' }),
    fileTypesCount: (n: number) => plural(n, { one: '{n} file type', other: '{n} file types' }),
    filterModified: 'Modified',
    filterRead: 'Read',
    filterRedundant: 'Re-read',
    filterSearch: 'Search',
    filterFilesPlaceholder: 'Filter file path…',
    opReads: (n: number) => `R ${formatNumber(n)}`,
    opRedundant: (n: number) => `Re-read ×${formatNumber(n)}`,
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

function byteSize(n: number): string {
  if (n < 1_000) return `${formatNumber(n)} B`
  const divisor = n < 1_000_000 ? 1_000 : 1_000_000
  return `${formatNumber(n / divisor, { maximumFractionDigits: 1 })} ${divisor === 1_000 ? 'kB' : 'MB'}`
}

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

const ANATOMY_SERIES: Record<ContextPanelAnatomyCategoryId, number> = {
  toolOutputs: 0,
  toolSchemas: 1,
  reasoning: 1,
  assistant: 3,
  userAndRefs: 2,
  instructionsAndSkills: -1,
}

function anatomyCategoryName(id: ContextPanelAnatomyCategoryId): string {
  switch (id) {
    case 'toolOutputs':
      return COPY.catToolOutputs
    case 'toolSchemas':
      return COPY.catToolSchemas
    case 'reasoning':
      return COPY.catReasoning
    case 'assistant':
      return COPY.catAssistant
    case 'userAndRefs':
      return COPY.catUserAndRefs
    case 'instructionsAndSkills':
      return COPY.catInstructions
  }
}

function anatomyItemDisplayLabel(item: ContextPanelAnatomyItem, catId: ContextPanelAnatomyCategoryId): string {
  if (item.id.startsWith('brief-')) return COPY.entryAgentBrief
  if (item.id === 'std-instr') return COPY.entryInstructions
  if (item.id === 'std-skills') return COPY.entrySkills
  if (item.id === 'std-schemas') {
    const n = Number.parseInt(item.label, 10)
    return Number.isFinite(n) && n > 0 ? COPY.entrySchemas(n) : COPY.catToolSchemas
  }
  if (catId === 'userAndRefs' && item.label.startsWith('#')) {
    const rest = item.label.slice(1)
    const dot = rest.indexOf(' · ')
    const num = Number.parseInt(dot >= 0 ? rest.slice(0, dot) : rest, 10)
    if (Number.isFinite(num)) return `${COPY.turn(num)}${dot >= 0 ? rest.slice(dot) : ''}`
  }
  if ((catId === 'reasoning' || catId === 'assistant') && item.label.startsWith('#')) {
    const parts = item.label.split(' · ')
    const tNum = Number.parseInt(parts[0]!.slice(1), 10)
    const kindWord = catId === 'reasoning' ? COPY.catReasoning : COPY.catAssistant
    if (Number.isFinite(tNum)) return `${COPY.turn(tNum)} · ${kindWord}`
  }
  return item.label
}

function partFillColor(series: SharePart['series']): string {
  return typeof series === 'number' ? chartColour(series) : 'var(--faint)'
}

/** Pure-SVG Donut Ring paired with a compact side legend — breaks horizontal bar monotony in the right sidebar. */
function ContextDonutRing({
  label,
  centerValue,
  centerSub,
  parts,
  format,
}: {
  label: string
  centerValue: string
  centerSub: string
  parts: readonly SharePart[]
  format: (value: number) => string
}) {
  const total = parts.reduce((acc, item) => acc + item.value, 0)
  if (total <= 0) return null
  const size = 92
  const stroke = 8
  const radius = (size - stroke) / 2
  const circumference = 2 * Math.PI * radius
  const gap = parts.length > 1 ? 1.5 : 0
  let offset = 0

  return (
    <div className="context-donut-layout">
      <div className="context-donut-box">
        <svg viewBox={`0 0 ${size} ${size}`} width={size} height={size} role="img" aria-label={label}>
          <circle cx={size / 2} cy={size / 2} r={radius} fill="none" stroke="var(--track)" strokeWidth={stroke} />
          {parts.map(part => {
            const rawLen = (part.value / total) * circumference
            const visibleLen = Math.max(0.5, rawLen - gap)
            const currentOffset = offset
            offset += rawLen
            return (
              <circle
                key={part.key}
                cx={size / 2}
                cy={size / 2}
                r={radius}
                fill="none"
                stroke={partFillColor(part.series)}
                strokeWidth={stroke}
                strokeDasharray={`${visibleLen} ${circumference}`}
                strokeDashoffset={-currentOffset}
                transform={`rotate(-90 ${size / 2} ${size / 2})`}
              />
            )
          })}
        </svg>
        <div className="context-donut-center" aria-hidden="true">
          <strong>{centerValue}</strong>
          <span>{centerSub}</span>
        </div>
      </div>
      <ul className="context-donut-legend">
        {parts.map(part => (
          <li key={part.key}>
            <span className="context-donut-legend-name">
              <i className="ui-chart-swatch" aria-hidden="true" style={{ background: partFillColor(part.series) }} />
              <span>{part.label}</span>
            </span>
            <span className="context-donut-legend-vals">
              <span>{format(part.value)}</span>
              <span className="context-donut-legend-pct">{partPercent(part.value / total)}</span>
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}

function phaseSliceColor(kind: ContextPanelPhaseSlice['kind']): string {
  switch (kind) {
    case 'model':
      return chartColour(0)
    case 'reasoning':
      return chartColour(1)
    case 'tool':
      return chartColour(3)
    case 'failed':
      return 'var(--red)'
    case 'wait':
      return 'var(--faint)'
  }
}

function phaseKindLabel(kind: ContextPanelPhaseSlice['kind']): string {
  switch (kind) {
    case 'model':
      return COPY.modelTime
    case 'reasoning':
      return COPY.reasoningTime
    case 'tool':
      return COPY.toolExecTime
    case 'failed':
      return COPY.failedToolTime
    case 'wait':
      return COPY.approvalWaitTime
  }
}

function ContextPhaseRibbon({
  slices,
  totalMs,
  revealTool,
}: {
  slices: readonly ContextPanelPhaseSlice[]
  totalMs: number
  revealTool?: ((ref: string) => void) | undefined
}) {
  if (slices.length < 2) return null
  return (
    <div className="context-phase-ribbon-wrap">
      <div className="context-phase-ribbon" role="group" aria-label={COPY.phaseRibbonLabel}>
        {slices.map((slice, idx) => {
          const showDuration = slice.kind === 'model' || slice.kind === 'reasoning' || slice.durationMs >= 1000
          const title = [
            slice.label ?? phaseKindLabel(slice.kind),
            ...(showDuration ? [durationText(slice.durationMs)] : []),
            ...(slice.turn ? [COPY.turn(slice.turn.number)] : []),
          ].join(' · ')
          const style = { width: `${Math.max(0.8, slice.share * 100)}%`, background: phaseSliceColor(slice.kind) }
          return slice.toolRef && revealTool ? (
            <button
              key={idx}
              type="button"
              className="context-phase-slice context-phase-slice-btn"
              style={style}
              title={title}
              aria-label={title}
              onClick={() => revealTool(slice.toolRef!)}
            />
          ) : (
            <span key={idx} className="context-phase-slice" style={style} title={title} />
          )
        })}
      </div>
      <div className="context-phase-ticks" aria-hidden="true">
        <span>{COPY.phaseStart}</span>
        <span>{COPY.phaseRibbonLabel}</span>
        <span>{durationText(totalMs)}</span>
      </div>
    </div>
  )
}

export function ContextDiagnosticsSection({
  diagnostics,
  revealTurn,
  revealTool,
  revealFile,
}: {
  diagnostics?: ContextPanelDiagnostics | undefined
  revealTurn?: ((ref: string) => void) | undefined
  revealTool?: ((ref: string) => void) | undefined
  revealFile?: ((ref: string) => void) | undefined
}) {
  useLocale()
  if (!diagnostics) return null
  const { acquisition, execution, hygiene } = diagnostics
  const hasAcq = acquisition.readCalls > 0 || acquisition.writeCalls > 0 || acquisition.searchCalls > 0
  const hasExec = execution.settledCalls > 0 || execution.slowCalls > 0
  const hasHyg = hygiene.activeBytes > 0 || hygiene.largestSpikeSeq !== undefined
  if (!hasAcq && !hasExec && !hasHyg) return null

  const touchLabel =
    acquisition.filesRead > 0 || acquisition.filesModified > 0
      ? COPY.filesTouchSummary(acquisition.filesRead, acquisition.filesModified)
      : COPY.opsTouchSummary(acquisition.readCalls, acquisition.writeCalls)

  const effectiveRatio = hygiene.activeBytes > 0 ? Math.max(0, (hygiene.activeBytes - hygiene.noiseBytes) / hygiene.activeBytes) : undefined

  return (
    <section className="context-diagnostics context-span-full">
      <header className="context-section-heading">
        <h3>{COPY.diagnosticsTitle}</h3>
        {hygiene.activeFromTurn !== undefined && <span className="context-badge">{COPY.activeSinceTurn(hygiene.activeFromTurn)}</span>}
      </header>
      <div className="context-diag-list">
        {hasAcq && (
          <div className="context-diag-row">
            <div className="context-diag-head">
              <span className="context-diag-title">{COPY.diagAcquisition}</span>
              <span className="context-diag-fact">
                {[touchLabel, ...(acquisition.searchCalls > 0 ? [COPY.searchCount(acquisition.searchCalls)] : [])].join(' · ')}
              </span>
            </div>
            <div className="context-diag-signals">
              {acquisition.redundantReads > 0 ? (
                <>
                  <span className="context-badge context-badge-warn">{COPY.redundantReadsCount(acquisition.redundantReads)}</span>
                  {acquisition.repeatedFiles.slice(0, 2).map((rep, idx) => {
                    const jump =
                      rep.fileRef && revealFile
                        ? () => revealFile(rep.fileRef!)
                        : rep.toolRef && revealTool
                          ? () => revealTool(rep.toolRef!)
                          : undefined
                    const text = `${rep.path} ×${formatNumber(rep.reads)}`
                    const key = rep.fileRef ?? `${rep.path}-${idx}`
                    return jump ? (
                      <button key={key} type="button" className="context-inline-jump" onClick={jump}>
                        {text}
                      </button>
                    ) : (
                      <span key={key} className="context-code-tag">
                        {text}
                      </span>
                    )
                  })}
                </>
              ) : (
                acquisition.readCalls > 0 && <span className="context-badge context-badge-ok">{COPY.zeroRedundant}</span>
              )}
              {acquisition.failedLookups > 0
                && (acquisition.failedLookupRef && revealTool ? (
                  <button
                    type="button"
                    className="context-inline-jump context-inline-jump-err"
                    onClick={() => revealTool(acquisition.failedLookupRef!)}>
                    {COPY.failedLookupsCount(acquisition.failedLookups)}
                  </button>
                ) : (
                  <span className="context-badge context-badge-err">{COPY.failedLookupsCount(acquisition.failedLookups)}</span>
                ))}
            </div>
          </div>
        )}

        {hasExec && (
          <div className="context-diag-row">
            <div className="context-diag-head">
              <span className="context-diag-title">{COPY.diagExecution}</span>
              {execution.settledCalls > 0 && (
                <span className="context-diag-fact">
                  {COPY.firstTryRate(
                    partPercent(execution.succeededCalls / execution.settledCalls),
                    execution.succeededCalls,
                    execution.settledCalls,
                  )}
                </span>
              )}
            </div>
            <div className="context-diag-signals">
              {execution.unresolvedFailure ? (
                execution.unresolvedRef && revealTool ? (
                  <button
                    type="button"
                    className="context-inline-jump context-inline-jump-err"
                    onClick={() => revealTool(execution.unresolvedRef!)}>
                    {COPY.unresolvedFail}
                  </button>
                ) : (
                  <span className="context-badge context-badge-err">{COPY.unresolvedFail}</span>
                )
              ) : execution.maxFailureStreak >= 2 ? (
                execution.streakRef && revealTool ? (
                  <button
                    type="button"
                    className="context-inline-jump context-inline-jump-warn"
                    onClick={() => revealTool(execution.streakRef!)}>
                    {COPY.failStreak(execution.maxFailureStreak)}
                  </button>
                ) : (
                  <span className="context-badge context-badge-warn">{COPY.failStreak(execution.maxFailureStreak)}</span>
                )
              ) : execution.failedCalls > 0 && execution.recoveredStreaks > 0 ? (
                <>
                  <span className="context-badge">{COPY.selfHealed(execution.failedCalls)}</span>
                  {execution.streakRef && revealTool && (
                    <button type="button" className="context-inline-jump" onClick={() => revealTool(execution.streakRef!)}>
                      {COPY.jumpFailure}
                    </button>
                  )}
                </>
              ) : (
                execution.settledCalls > 0 && <span className="context-badge context-badge-ok">{COPY.allFirstTry}</span>
              )}
              {execution.slowCalls > 0
                && (execution.slowestRef && revealTool ? (
                  <button type="button" className="context-inline-jump" onClick={() => revealTool(execution.slowestRef!)}>
                    {COPY.slowSummary(execution.slowCalls, durationText(execution.longestCallMs))}
                  </button>
                ) : (
                  <span className="context-badge">{COPY.slowSummary(execution.slowCalls, durationText(execution.longestCallMs))}</span>
                ))}
            </div>
          </div>
        )}

        {hasHyg && (
          <div className="context-diag-row">
            <div className="context-diag-head">
              <span className="context-diag-title">{COPY.diagHygiene}</span>
              {effectiveRatio !== undefined && (
                <span className="context-diag-fact">{COPY.effectivePayloadRate(partPercent(effectiveRatio))}</span>
              )}
            </div>
            <div className="context-diag-signals">
              {hygiene.activeBytes > 0
                && (hygiene.noiseBytes > 0 ? (
                  <span className="context-badge context-badge-warn">{COPY.noisePayload(byteSize(hygiene.noiseBytes))}</span>
                ) : (
                  <span className="context-badge context-badge-ok">{COPY.cleanPayload}</span>
                ))}
              {hygiene.largestToolBytes > 0
                && (() => {
                  const text = [
                    COPY.largestSingleOutput(byteSize(hygiene.largestToolBytes)),
                    ...(hygiene.largestToolLines ? [COPY.lineCount(hygiene.largestToolLines)] : []),
                  ].join(' · ')
                  return hygiene.largestToolRef && revealTool ? (
                    <button type="button" className="context-inline-jump" onClick={() => revealTool(hygiene.largestToolRef!)}>
                      {text}
                    </button>
                  ) : (
                    <span className="context-badge">{text}</span>
                  )
                })()}
              {hygiene.reasoningOutputRatio !== undefined && hygiene.reasoningOutputRatio > 0 && (
                <span className="context-badge">{COPY.thinkingShare(partPercent(hygiene.reasoningOutputRatio))}</span>
              )}
              {hygiene.largestSpikeTurn && hygiene.largestSpikeTokens !== undefined && revealTurn && (
                <button type="button" className="context-inline-jump" onClick={() => revealTurn(hygiene.largestSpikeTurn!.ref)}>
                  {`${COPY.turnShort(hygiene.largestSpikeTurn.number)} +${formatTokens(hygiene.largestSpikeTokens)}`}
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </section>
  )
}

interface TreemapBlock {
  id: string
  catId: ContextPanelAnatomyCategoryId
  label: string
  bytes: number
  lines?: number
  status?: 'ok' | 'failed' | 'redundant'
  turn?: ContextPanelAnatomyItem['turn']
  toolRef?: string
  fileRef?: string
}

interface TreemapRect {
  block: TreemapBlock
  x: number
  y: number
  w: number
  h: number
}

/** Balanced aspect-aware recursive binary treemap in percentage space [0..100] x [0..100]. */
export function layoutTreemapRects(blocks: readonly TreemapBlock[], x = 0, y = 0, w = 100, h = 100): TreemapRect[] {
  if (blocks.length === 0 || w <= 0 || h <= 0) return []
  if (blocks.length === 1) return [{ block: blocks[0]!, x, y, w, h }]
  const total = blocks.reduce((acc, b) => acc + b.bytes, 0)
  if (total <= 0) return []
  const half = total / 2
  let acc = 0
  let splitIdx = 1
  let bestDiff = Infinity
  for (let i = 0; i < blocks.length - 1; i++) {
    acc += blocks[i]!.bytes
    const diff = Math.abs(acc - half)
    if (diff <= bestDiff) {
      bestDiff = diff
      splitIdx = i + 1
    } else {
      break
    }
  }
  const left = blocks.slice(0, splitIdx)
  const right = blocks.slice(splitIdx)
  const leftSum = left.reduce((s, b) => s + b.bytes, 0)
  const ratio = Math.min(0.92, Math.max(0.08, leftSum / total))
  if (w >= h * 1.08) {
    const leftW = w * ratio
    return [...layoutTreemapRects(left, x, y, leftW, h), ...layoutTreemapRects(right, x + leftW, y, w - leftW, h)]
  }
  const topH = h * ratio
  return [...layoutTreemapRects(left, x, y, w, topH), ...layoutTreemapRects(right, x, y + topH, w, h - topH)]
}

function buildTreemapBlocks(anatomy: ContextPanelAnatomy): TreemapBlock[] {
  const candidates: TreemapBlock[] = []
  for (const cat of anatomy.categories) {
    let entrySum = 0
    const topSlice = cat.entries.slice(0, 4)
    for (const entry of topSlice) {
      entrySum += entry.bytes
      candidates.push({
        id: `${cat.id}:${entry.id}`,
        catId: cat.id,
        label: anatomyItemDisplayLabel(entry, cat.id),
        bytes: entry.bytes,
        ...(entry.lines !== undefined ? { lines: entry.lines } : {}),
        ...(entry.status ? { status: entry.status } : {}),
        ...(entry.turn ? { turn: entry.turn } : {}),
        ...(entry.toolRef ? { toolRef: entry.toolRef } : {}),
        ...(entry.fileRef ? { fileRef: entry.fileRef } : {}),
      })
    }
    const restBytes = cat.bytes - entrySum
    const restItems = Math.max(1, cat.items - topSlice.length)
    if (restBytes > 0) {
      candidates.push({
        id: `${cat.id}:rest`,
        catId: cat.id,
        label: topSlice.length > 0 ? `${anatomyCategoryName(cat.id)} · ${COPY.otherEntries(restItems)}` : anatomyCategoryName(cat.id),
        bytes: restBytes,
      })
    }
  }
  const sorted = candidates.sort((a, b) => b.bytes - a.bytes)
  if (sorted.length <= 12) return sorted
  const head = sorted.slice(0, 11)
  const tail = sorted.slice(11)
  const tailBytes = tail.reduce((acc, item) => acc + item.bytes, 0)
  if (tailBytes > 0) {
    head.push({
      id: '__other__',
      catId: tail[0]!.catId,
      label: COPY.otherEntries(tail.length),
      bytes: tailBytes,
    })
  }
  return head
}

export function ContextAnatomySection({
  anatomy,
  revealTurn,
  revealTool,
  revealFile,
}: {
  anatomy?: ContextPanelAnatomy | undefined
  revealTurn?: ((ref: string) => void) | undefined
  revealTool?: ((ref: string) => void) | undefined
  revealFile?: ((ref: string) => void) | undefined
}) {
  useLocale()
  const [viewMode, setViewMode] = useState<'treemap' | 'tree'>('treemap')
  const [selectedId, setSelectedId] = useState<string>()
  const [openCatId, setOpenCatId] = useState<ContextPanelAnatomyCategoryId | null>()
  const blocks = useMemo(
    () => (anatomy && anatomy.totalBytes > 0 && anatomy.categories.length > 0 ? buildTreemapBlocks(anatomy) : []),
    [anatomy],
  )
  const rects = useMemo(() => layoutTreemapRects(blocks), [blocks])
  if (!anatomy || anatomy.totalBytes <= 0 || anatomy.categories.length === 0) return null

  const activeBlock = blocks.find(b => b.id === selectedId) ?? blocks[0]
  const effectiveOpenCat =
    openCatId === null ? null : openCatId && anatomy.categories.some(c => c.id === openCatId) ? openCatId : anatomy.categories[0]!.id

  return (
    <section className="context-anatomy context-span-full">
      <header className="context-section-heading">
        <div className="context-title-row">
          <h3>{COPY.anatomyTitle}</h3>
          <span>{byteSize(anatomy.totalBytes)}</span>
        </div>
        <div className="context-mode-switch" role="group" aria-label={COPY.anatomyTitle}>
          {(['treemap', 'tree'] as const).map(option => (
            <button
              key={option}
              type="button"
              className="context-pill"
              aria-pressed={viewMode === option}
              onClick={() => setViewMode(option)}>
              {option === 'treemap' ? COPY.viewTreemap : COPY.viewTree}
            </button>
          ))}
        </div>
      </header>
      <p className="context-anatomy-caption">
        {[COPY.anatomyBasis, ...(anatomy.activeFromTurn !== undefined ? [COPY.activeSinceTurn(anatomy.activeFromTurn)] : [])].join(' · ')}
      </p>

      {viewMode === 'treemap' ? (
        <>
          <div className="context-treemap-stage" role="group" aria-label={COPY.viewTreemap}>
            {rects.map(({ block, x, y, w, h }) => {
              const isSelected = activeBlock?.id === block.id
              const color = chartColour(ANATOMY_SERIES[block.catId])
              const shareText = partPercent(block.bytes / anatomy.totalBytes)
              const showTitle = w >= 18 && h >= 18
              const showMeta = w >= 24 && h >= 28
              const cellStyle = {
                left: `${x}%`,
                top: `${y}%`,
                width: `${w}%`,
                height: `${h}%`,
                '--treemap-hue': color,
              } as CSSProperties
              return (
                <button
                  key={block.id}
                  type="button"
                  className="context-treemap-cell"
                  data-status={block.status}
                  aria-pressed={isSelected}
                  title={`${anatomyCategoryName(block.catId)} · ${block.label} · ${byteSize(block.bytes)} (${shareText})`}
                  style={cellStyle}
                  onClick={() => setSelectedId(block.id)}>
                  {showTitle && <span className="context-treemap-title">{block.label}</span>}
                  {showMeta && <span className="context-treemap-size">{`${byteSize(block.bytes)} · ${shareText}`}</span>}
                </button>
              )
            })}
          </div>

          <ul className="context-anatomy-legend">
            {anatomy.categories.map(cat => (
              <li key={cat.id}>
                <i className="ui-chart-swatch" aria-hidden="true" style={{ background: chartColour(ANATOMY_SERIES[cat.id]) }} />
                <span>{anatomyCategoryName(cat.id)}</span>
                <span className="context-anatomy-legend-pct">{partPercent(cat.bytes / anatomy.totalBytes)}</span>
              </li>
            ))}
          </ul>

          {activeBlock && (
            <div className="context-treemap-inspector">
              <div className="context-treemap-inspector-head">
                <span className="context-title-row">
                  <i
                    className="ui-chart-swatch"
                    aria-hidden="true"
                    style={{ background: chartColour(ANATOMY_SERIES[activeBlock.catId]) }}
                  />
                  <strong>{activeBlock.label}</strong>
                  {activeBlock.status === 'failed' && <span className="context-badge context-badge-err">{COPY.statusFailed}</span>}
                  {activeBlock.status === 'redundant' && <span className="context-badge context-badge-warn">{COPY.statusRedundant}</span>}
                </span>
                <span className="context-activity-meta">
                  {[
                    anatomyCategoryName(activeBlock.catId),
                    byteSize(activeBlock.bytes),
                    ...(activeBlock.lines !== undefined ? [COPY.lineCount(activeBlock.lines)] : []),
                    partPercent(activeBlock.bytes / anatomy.totalBytes),
                  ].join(' · ')}
                </span>
              </div>
              {((activeBlock.toolRef && revealTool) || (activeBlock.turn && revealTurn) || (activeBlock.fileRef && revealFile)) && (
                <div className="context-tool-jumps">
                  {activeBlock.toolRef && revealTool ? (
                    <button type="button" className="context-inline-jump" onClick={() => revealTool(activeBlock.toolRef!)}>
                      {COPY.locateInChat}
                    </button>
                  ) : (
                    activeBlock.turn
                    && revealTurn && (
                      <button type="button" className="context-inline-jump" onClick={() => revealTurn(activeBlock.turn!.ref)}>
                        {COPY.locateTurn(activeBlock.turn.number)}
                      </button>
                    )
                  )}
                  {activeBlock.fileRef && revealFile && (
                    <button type="button" className="context-inline-jump" onClick={() => revealFile(activeBlock.fileRef!)}>
                      {COPY.openFilePreview}
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </>
      ) : (
        <div className="context-anatomy-tree">
          {anatomy.categories.map(cat => {
            const isOpen = effectiveOpenCat === cat.id
            return (
              <div key={cat.id} className="context-anatomy-cat">
                <button
                  type="button"
                  className="context-anatomy-cat-btn"
                  aria-expanded={isOpen}
                  onClick={() => setOpenCatId(isOpen ? null : cat.id)}>
                  <span className="context-title-row">
                    <i className="ui-chart-swatch" aria-hidden="true" style={{ background: chartColour(ANATOMY_SERIES[cat.id]) }} />
                    <strong>{anatomyCategoryName(cat.id)}</strong>
                    <span className="context-activity-meta">{COPY.itemCount(cat.items)}</span>
                    {cat.noiseBytes !== undefined && cat.noiseBytes > 0 && (
                      <span className="context-badge context-badge-warn">{byteSize(cat.noiseBytes)}</span>
                    )}
                  </span>
                  <span className="context-activity-meta">{`${byteSize(cat.bytes)} · ${partPercent(cat.bytes / anatomy.totalBytes)}`}</span>
                </button>
                {isOpen && cat.entries.length > 0 && (
                  <div className="context-anatomy-entries">
                    {cat.entries.map(entry => {
                      const onJump =
                        entry.fileRef && revealFile
                          ? () => revealFile(entry.fileRef!)
                          : entry.toolRef && revealTool
                            ? () => revealTool(entry.toolRef!)
                            : entry.turn && revealTurn
                              ? () => revealTurn(entry.turn!.ref)
                              : undefined
                      const inner = (
                        <div className="context-activity-row-head">
                          <span className="context-title-row">
                            <bdi className="context-file-path">{anatomyItemDisplayLabel(entry, cat.id)}</bdi>
                            {entry.status === 'failed' && <span className="context-badge context-badge-err">{COPY.statusFailed}</span>}
                            {entry.status === 'redundant' && (
                              <span className="context-badge context-badge-warn">{COPY.statusRedundant}</span>
                            )}
                          </span>
                          <span className="context-activity-meta">
                            {[...(entry.lines !== undefined ? [COPY.lineCount(entry.lines)] : []), byteSize(entry.bytes)].join(' · ')}
                          </span>
                        </div>
                      )
                      return onJump ? (
                        <button key={entry.id} type="button" className="context-activity-button" onClick={onJump}>
                          {inner}
                        </button>
                      ) : (
                        <div key={entry.id} className="context-activity-static">
                          {inner}
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </section>
  )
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

export function ContextVitalsSection({
  vitals,
  timelineRibbon,
  revealTool,
}: {
  vitals?: ContextPanelVitals | undefined
  timelineRibbon?: readonly ContextPanelPhaseSlice[] | undefined
  revealTool?: ((ref: string) => void) | undefined
}) {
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
              <ContextDonutRing
                label={COPY.tokenComposition}
                centerValue={formatTokens(vitals.tokens.totalTokens)}
                centerSub={COPY.totalShort}
                parts={tokenParts}
                format={formatTokens}
              />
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
              <ContextDonutRing
                label={COPY.timingTitle}
                centerValue={durationText(vitals.timing.activeMs)}
                centerSub={COPY.activeTime}
                parts={timingParts}
                format={durationText}
              />
              {timelineRibbon && timelineRibbon.length >= 2 && (
                <ContextPhaseRibbon slices={timelineRibbon} totalMs={vitals.timing.activeMs} revealTool={revealTool} />
              )}
            </div>
          )}
        </div>
      )}
    </section>
  )
}

function milestoneText(milestone: ContextPanelStepMilestone, seq: number): string {
  switch (milestone) {
    case 'spike':
      return COPY.milestoneSpike(seq)
    case 'compacted':
      return COPY.milestoneCompacted(seq)
    case 'slow':
      return COPY.milestoneSlow(seq)
    case 'failed':
      return COPY.milestoneFailed(seq)
    case 'reset':
      return COPY.milestoneReset(seq)
  }
}

export function ContextStepTimeline({
  steps,
  revealTurn,
  revealTool,
}: {
  steps?: readonly ContextPanelWindowStep[] | undefined
  revealTurn?: ((ref: string) => void) | undefined
  revealTool?: ((ref: string) => void) | undefined
}) {
  useLocale()
  const [mode, setMode] = useState<'total' | 'delta'>('total')
  const [pinnedSeq, setPinnedSeq] = useState<number>()
  const hasDeltas = useMemo(() => Boolean(steps?.some(step => step.delta !== undefined && step.delta !== 0)), [steps])
  const activeMode = mode === 'delta' && !hasDeltas ? 'total' : mode

  const { columns, series, milestones, turnSpans } = useMemo(() => {
    if (!steps || steps.length < 2) {
      return {
        columns: [] as BarColumn[],
        series: [] as string[],
        milestones: [] as Array<{ st: ContextPanelWindowStep; idx: number }>,
        turnSpans: [] as Array<{ turnNumber: number; count: number; lastIdx: number }>,
      }
    }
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
    const normalizedColumns =
      activeMode === 'total' && hasCachedSeries
        ? rawColumns.map(col => (col.values.length === 1 ? { ...col, values: [0, col.values[0]!] } : col))
        : rawColumns
    const chartSeries =
      activeMode === 'delta'
        ? [COPY.stepIncrease, COPY.stepDecrease]
        : hasCachedSeries
          ? [COPY.cacheRead, COPY.uncachedInput]
          : [COPY.usedTokens]
    const foundMilestones = steps
      .map((st, idx) => ({ st, idx }))
      .filter(item => item.st.milestone !== undefined)
      .slice(-4)
    const spans: Array<{ turnNumber: number; count: number; lastIdx: number }> = []
    for (let i = 0; i < steps.length; i++) {
      const tNum = steps[i]!.turn?.number
      if (tNum === undefined) continue
      const prevSpan = spans.at(-1)
      if (prevSpan && prevSpan.turnNumber === tNum) {
        prevSpan.count++
        prevSpan.lastIdx = i
      } else {
        spans.push({ turnNumber: tNum, count: 1, lastIdx: i })
      }
    }
    return { columns: normalizedColumns, series: chartSeries, milestones: foundMilestones, turnSpans: spans }
  }, [steps, activeMode])

  if (!steps || steps.length < 2) return null

  const lastIndex = steps.length - 1
  const matched = pinnedSeq === undefined ? -1 : steps.findIndex(step => step.sequence === pinnedSeq)
  const index = matched < 0 ? lastIndex : matched
  const current = steps[index]!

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
      {milestones.length > 0 && (
        <div className="context-milestone-strip">
          {milestones.map(({ st, idx }) => (
            <button
              key={st.sequence}
              type="button"
              className="context-pill"
              data-milestone={st.milestone}
              aria-pressed={index === idx}
              onClick={() => selectIndex(idx)}>
              {milestoneText(st.milestone!, st.sequence)}
            </button>
          ))}
        </div>
      )}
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
      {turnSpans.length >= 2 && (
        <div className="context-turn-band">
          {turnSpans.map((span, sIdx) => (
            <button
              key={`${span.turnNumber}-${sIdx}`}
              type="button"
              className="context-turn-band-seg"
              aria-pressed={current.turn?.number === span.turnNumber}
              style={{ flexGrow: span.count }}
              onClick={() => selectIndex(span.lastIdx)}>
              {span.count >= 3 || turnSpans.length <= 4 ? COPY.turn(span.turnNumber) : COPY.turnShort(span.turnNumber)}
            </button>
          ))}
        </div>
      )}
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
        {current.actions && current.actions.length > 0 && (
          <div className="context-step-actions" aria-label={COPY.stepActionsLabel}>
            {current.actions.map((act, aIdx) => {
              const meta = [
                ...(act.durationMs !== undefined && act.durationMs >= 1000 ? [durationText(act.durationMs)] : []),
                ...(act.bytes !== undefined ? [byteSize(act.bytes)] : []),
              ].join(' · ')
              const body = (
                <>
                  <span className="context-title-row">
                    <span
                      className={`context-status-dot ${act.failed ? 'context-status-failed' : 'context-status-completed'}`}
                      aria-hidden="true"
                    />
                    <bdi className="context-file-path">{act.label}</bdi>
                  </span>
                  {meta && <span className="context-activity-meta">{meta}</span>}
                </>
              )
              return act.toolRef && revealTool ? (
                <button
                  key={`${act.label}-${aIdx}`}
                  type="button"
                  className="context-step-action-row context-step-action-btn"
                  onClick={() => revealTool(act.toolRef!)}>
                  {body}
                </button>
              ) : (
                <div key={`${act.label}-${aIdx}`} className="context-step-action-row">
                  {body}
                </div>
              )
            })}
          </div>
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
  const activeStatus =
    !commands || (statusFilter === 'failed' && commands.failed === 0) || (statusFilter === 'slow' && commands.slow === 0)
      ? 'all'
      : statusFilter
  const activeProgram = commands?.programs.some(p => p.name === programFilter) ? programFilter : undefined
  const filtered = useMemo(
    () =>
      commands
        ? commands.records.filter(run => {
            if (activeStatus === 'failed' && run.status !== 'failed') return false
            if (activeStatus === 'slow' && (run.durationMs ?? 0) < 5_000) return false
            if (activeProgram && run.program !== activeProgram) return false
            return true
          })
        : [],
    [commands, activeStatus, activeProgram],
  )
  if (!commands || commands.runs === 0) return null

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
  const [opFilter, setOpFilter] = useState<'all' | 'write' | 'read' | 'redundant' | 'search'>('all')
  const [query, setQuery] = useState('')
  const redundantFileCount = useMemo(() => (files ? files.entries.filter(entry => (entry.redundantReads ?? 0) > 0).length : 0), [files])
  const activeOp =
    !files
    || (opFilter === 'write' && files.writes === 0)
    || (opFilter === 'read' && files.reads === 0)
    || (opFilter === 'redundant' && redundantFileCount === 0)
    || (opFilter === 'search' && files.searches === 0)
      ? 'all'
      : opFilter
  const needle = query.trim().toLowerCase()
  const filtered = useMemo(
    () =>
      files
        ? files.entries.filter(entry => {
            if (activeOp === 'write' && entry.writes === 0) return false
            if (activeOp === 'read' && entry.reads === 0) return false
            if (activeOp === 'redundant' && !(entry.redundantReads && entry.redundantReads > 0)) return false
            if (activeOp === 'search' && entry.searches === 0) return false
            if (needle && !entry.path.toLowerCase().includes(needle)) return false
            return true
          })
        : [],
    [files, activeOp, needle],
  )
  if (!files || files.entries.length === 0) return null

  const detailedPaths = files.entries.some(entry => entry.fileRef !== undefined || entry.path.includes('/'))
  const opKindsCount = [files.writes > 0, files.reads > 0, files.searches > 0, redundantFileCount > 0].filter(Boolean).length

  const renderRows = (rows: typeof filtered) => (
    <div className="context-activity-rows">
      {rows.map((entry, idx) => {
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
        const rowKey = entry.fileRef ?? `${entry.path}-${idx}`
        const content = (
          <>
            <div className="context-file-row-main">
              {entry.ext && <span className="context-code-tag">{entry.ext}</span>}
              <bdi className="context-file-path" title={entry.path}>
                {entry.path}
              </bdi>
            </div>
            <div className="context-file-row-stats">
              {entry.redundantReads !== undefined && entry.redundantReads > 0 && (
                <span className="context-badge context-badge-warn">{COPY.opRedundant(entry.redundantReads)}</span>
              )}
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
          <button key={rowKey} type="button" className="context-activity-button context-file-row" onClick={onActivate}>
            {content}
          </button>
        ) : (
          <div key={rowKey} className="context-activity-static context-file-row">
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
              {redundantFileCount > 0 && (
                <button
                  type="button"
                  className="context-pill"
                  aria-pressed={activeOp === 'redundant'}
                  onClick={() => setOpFilter('redundant')}>
                  {`${COPY.filterRedundant} ${formatNumber(redundantFileCount)}`}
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

import type {
  ContextCompactionEvent,
  ContextWindowBreakdown,
  RequestContext,
  RequestContextBytes,
  RequestContextStep,
  RequestContextToolContribution,
  TokenUsage,
  ToolKind,
  UsageReport,
} from './sessions.ts'

/** Session panels contributed by enabled packages. Source code is fetched separately after authentication. */
export interface UiPanelInfo {
  id: string
  pluginId: string
  pluginName: string
  title: string
  description?: string
  /** Absent means every harness. An empty list contributes to no sessions. */
  harnessIds?: string[]
  /** Absent means a data panel. Modules are trusted client code, identified by their immutable source digest. */
  moduleHash?: string
  /** A React module that receives the session context projection. */
  context?: true
  /** The Host matched the running module to the applied, unmodified official Context release. */
  officialContext?: boolean
}

export interface ContextPanelTurn {
  number: number
  /** Opaque reference valid in the panel's current view. */
  ref: string
}

type ContextPanelRequest = Pick<
  RequestContext,
  'at' | 'userMessages' | 'assistantMessages' | 'toolResults' | 'tools' | 'skills' | 'images' | 'inputTokens' | 'creator'
>

export interface ContextPanelStep
  extends
    ContextPanelRequest,
    Pick<
      RequestContextStep,
      | 'sequence'
      | 'unmeasuredTools'
      | 'toolCalls'
      | 'status'
      | 'outputTokens'
      | 'cacheReadTokens'
      | 'cacheWriteTokens'
      | 'reasoningTokens'
      | 'durationMs'
      | 'freshContext'
    > {
  bytes: Pick<RequestContextBytes, 'instructions' | 'skills' | 'toolSchemas' | 'user' | 'assistant' | 'toolResults'>
  turn?: ContextPanelTurn
  toolContributions?: {
    largest: readonly ContextPanelToolContribution[]
    added: readonly ContextPanelToolContribution[]
  }
}

export interface ContextPanelToolContribution extends Pick<RequestContextToolContribution, 'bytes' | 'inclusion'> {
  /** An allowlisted built-in tool name or tool kind, when the original row is present. */
  name?: string
  /** Opaque reference to the original tool result in the current view. */
  toolRef?: string
}

export interface ContextPanelToolCount {
  name: string
  calls: number
  failed: number
  longestMs: number
}

interface ContextPanelWindowMeasurement {
  at: string
  used?: number
  size?: number
  source?: UsageReport['contextSource']
  epoch?: number
  configuredSize?: true
  breakdown?: ContextWindowBreakdown
}

export type ContextPanelEvent = { at: string; turn?: ContextPanelTurn } & (
  | { kind: 'reset' }
  | ({ kind: 'compaction' } & Pick<ContextCompactionEvent, 'source' | 'status' | 'trigger' | 'beforeTokens' | 'afterTokens' | 'durationMs'>)
)

export interface ContextPanelVitals {
  turns: number
  /** Model request steps when measured, else observed assistant/tool steps. */
  steps: number
  toolCalls: number
  skills: number
  subagents: number
  compactions: number
  resets: number
  tokens?: TokenUsage & {
    totalTokens: number
    /** cacheReadTokens / inputTokens in [0, 1] when cacheReadTokens was reported and inputTokens > 0. */
    cacheHitRatio?: number
    source: 'harness' | 'gateway' | 'standard'
  }
  /** Validated ISO currency code only (USD, CNY, EUR, GBP, JPY). */
  cost?: { amount: number; currency: string }
  timing?: {
    activeMs: number
    timedTurns: number
    waitMs?: number
    toolMs?: number
    reasoningMs?: number
    modelMs?: number
    outputTokensPerSec?: number
  }
}

export type ContextPanelStepMilestone = 'spike' | 'compacted' | 'slow' | 'failed' | 'reset'

export interface ContextPanelStepAction {
  kind: ToolKind
  label: string
  failed?: true
  durationMs?: number
  bytes?: number
  toolRef?: string
}

export interface ContextPanelWindowStep {
  sequence: number
  at: string
  turn?: ContextPanelTurn
  /** 1-based step index within the owning turn. */
  stepInTurn?: number
  used?: number
  size?: number
  /** Change in used tokens from the immediately preceding comparable step. */
  delta?: number
  source?: UsageReport['contextSource']
  epoch?: number
  configuredSize?: true
  usage?: TokenUsage
  durationMs?: number
  toolCalls?: number
  freshContext?: true
  compacted?: true
  milestone?: ContextPanelStepMilestone
  actions?: readonly ContextPanelStepAction[]
}

export interface ContextPanelToolDetail extends ContextPanelToolCount {
  kind: ToolKind
  totalMs: number
  /** Opaque reference to the slowest measured call of this tool. */
  longestRef?: string
  /** Opaque reference to the most recent failed call of this tool. */
  failedRef?: string
  /** Opaque reference to the most recent call of this tool. */
  latestRef?: string
}

export interface ContextPanelCommandProgram {
  name: string
  runs: number
  failed: number
}

export interface ContextPanelCommandRun {
  status: 'running' | 'completed' | 'failed'
  program?: string
  /** Present only for verified official views when device dataScope reads project files. */
  command?: string
  exitCode?: number
  durationMs?: number
  turn?: ContextPanelTurn
  toolRef: string
}

export interface ContextPanelCommands {
  runs: number
  failed: number
  slow: number
  totalMs: number
  longestMs: number
  programs: readonly ContextPanelCommandProgram[]
  records: readonly ContextPanelCommandRun[]
}

export interface ContextPanelFileEntry {
  /** Verified project-relative path (official file-reading views only), or safe extension group label. */
  path: string
  ext?: string
  reads: number
  /** Unmodified re-reads of this file beyond the initial read without an intervening write. */
  redundantReads?: number
  writes: number
  searches: number
  addedLines: number
  removedLines: number
  latestTurn?: ContextPanelTurn
  toolRef?: string
  fileRef?: string
}

export interface ContextPanelFiles {
  totalFiles: number
  reads: number
  writes: number
  searches: number
  images: number
  addedLines: number
  removedLines: number
  entries: readonly ContextPanelFileEntry[]
}

export interface ContextPanelSubagent {
  index: number
  status: 'running' | 'waiting' | 'done' | 'failed' | 'cancelled' | 'unknown'
  label: string
  toolCalls: number
  durationMs?: number
  usage?: TokenUsage
  turn?: ContextPanelTurn
  toolRef?: string
}

export interface ContextPanelPhaseSlice {
  kind: 'model' | 'reasoning' | 'tool' | 'failed' | 'wait'
  durationMs: number
  /** Normalized share of total ribbon duration in (0, 1]. */
  share: number
  label?: string
  turn?: ContextPanelTurn
  toolRef?: string
}

export interface ContextPanelRepeatedFile {
  path: string
  reads: number
  redundantReads: number
  fileRef?: string
  toolRef?: string
}

export interface ContextPanelDiagnostics {
  acquisition: {
    filesRead: number
    filesModified: number
    readCalls: number
    writeCalls: number
    searchCalls: number
    redundantReads: number
    repeatedFiles: readonly ContextPanelRepeatedFile[]
    failedLookups: number
    failedLookupRef?: string
  }
  execution: {
    settledCalls: number
    succeededCalls: number
    failedCalls: number
    maxFailureStreak: number
    recoveredStreaks: number
    unresolvedFailure?: true
    streakRef?: string
    unresolvedRef?: string
    slowCalls: number
    longestCallMs: number
    slowestRef?: string
  }
  hygiene: {
    activeFromTurn?: number
    activeBytes: number
    noiseBytes: number
    largestToolBytes: number
    largestToolLines?: number
    largestToolLabel?: string
    largestToolRef?: string
    cacheHitRatio?: number
    reasoningOutputRatio?: number
    largestSpikeSeq?: number
    largestSpikeTokens?: number
    largestSpikeTurn?: ContextPanelTurn
  }
}

export type ContextPanelAnatomyCategoryId =
  | 'toolOutputs'
  | 'toolSchemas'
  | 'reasoning'
  | 'assistant'
  | 'userAndRefs'
  | 'instructionsAndSkills'

export interface ContextPanelAnatomyItem {
  id: string
  label: string
  bytes: number
  lines?: number
  status?: 'ok' | 'failed' | 'redundant'
  turn?: ContextPanelTurn
  toolRef?: string
  fileRef?: string
}

export interface ContextPanelAnatomyCategory {
  id: ContextPanelAnatomyCategoryId
  bytes: number
  items: number
  noiseBytes?: number
  entries: readonly ContextPanelAnatomyItem[]
}

export interface ContextPanelAnatomy {
  activeFromTurn?: number
  totalBytes: number
  noiseBytes: number
  categories: readonly ContextPanelAnatomyCategory[]
}

/** Read-only measurements the workbench can derive from the authorized details of one session. */
export interface SessionContext {
  kind: 'standard' | 'harness'
  request?: ContextPanelRequest
  steps: ContextPanelStep[]
  window?: ContextPanelWindowMeasurement
  windows: Array<{
    turn: ContextPanelTurn
    window?: ContextPanelWindowMeasurement & { used: number }
    /** Change in used tokens from the immediately preceding, comparable turn. */
    delta?: number
  }>
  windowSteps?: readonly ContextPanelWindowStep[]
  events?: readonly ContextPanelEvent[]
  tools: { total: number; failures: number; groups: ContextPanelToolCount[] }
  toolDetails?: readonly ContextPanelToolDetail[]
  commands?: ContextPanelCommands
  files?: ContextPanelFiles
  subagents?: readonly ContextPanelSubagent[]
  vitals?: ContextPanelVitals
  diagnostics?: ContextPanelDiagnostics
  anatomy?: ContextPanelAnatomy
  timelineRibbon?: readonly ContextPanelPhaseSlice[]
  /** True while older history pages of a paged session are still loading in the background. */
  loadingOlder?: true
  freshAt?: string
}

export interface SkillInfo {
  id: string
  pluginId: string
  pluginName: string
  name: string
  description: string
}

export type UiPanelBlock =
  | { type: 'text'; text: string }
  | { type: 'code'; text: string; language?: string }
  | { type: 'list'; items: string[] }
  | { type: 'facts'; items: Array<{ label: string; value: string }> }
  | { type: 'table'; columns: string[]; rows: string[][] }

export interface UiPanelDocument {
  blocks: UiPanelBlock[]
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function keys(value: Record<string, unknown>, allowed: string[]): boolean {
  return Object.keys(value).every(key => allowed.includes(key))
}

function text(value: unknown, max = 16_000): value is string {
  return typeof value === 'string' && value.length <= max
}

function strings(value: unknown, max: number, length = 2000): value is string[] {
  return Array.isArray(value) && value.length <= max && value.every(item => text(item, length))
}

function block(value: unknown): value is UiPanelBlock {
  if (!record(value)) return false
  switch (value.type) {
    case 'text':
      return keys(value, ['type', 'text']) && text(value.text)
    case 'code':
      return (
        keys(value, ['type', 'text', 'language']) && text(value.text, 32_000) && (value.language === undefined || text(value.language, 40))
      )
    case 'list':
      return keys(value, ['type', 'items']) && strings(value.items, 100)
    case 'facts':
      return (
        keys(value, ['type', 'items'])
        && Array.isArray(value.items)
        && value.items.length <= 100
        && value.items.every(item => record(item) && keys(item, ['label', 'value']) && text(item.label, 100) && text(item.value, 4000))
      )
    case 'table': {
      if (!keys(value, ['type', 'columns', 'rows']) || !strings(value.columns, 12, 100) || value.columns.length === 0) return false
      const columns = value.columns.length
      return (
        Array.isArray(value.rows) && value.rows.length <= 100 && value.rows.every(row => strings(row, columns) && row.length === columns)
      )
    }
    default:
      return false
  }
}

/** Data panels share a finite vocabulary; executable nodes and style records are not accepted. */
export function isUiPanelDocument(value: unknown): value is UiPanelDocument {
  return (
    record(value)
    && keys(value, ['blocks'])
    && Array.isArray(value.blocks)
    && value.blocks.length <= 32
    && value.blocks.every(block)
    && JSON.stringify(value).length <= 65_536
  )
}

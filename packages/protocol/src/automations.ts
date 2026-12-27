import type { ModelRef } from './types.ts'

export const INTERVAL_HOURS = [1, 2, 4, 6, 12] as const
export type ScheduleIntervalHours = (typeof INTERVAL_HOURS)[number]

/** Every time reads in the Mac's own time zone; the Host follows it when it changes. */
export type AutomationSchedule =
  | { kind: 'interval'; hours: ScheduleIntervalHours; time: string }
  | { kind: 'daily'; time: string }
  | { kind: 'weekdays'; time: string }
  /** `day`: 0 is Sunday, as in `Date.getDay`. */
  | { kind: 'weekly'; day: number; time: string }

export interface AutomationConfig {
  name: string
  /**
   * The Agent that runs it: one of 我的 Agent, or `general` for a kept 通用. Required on create (400
   * `automation-agent-required`); absent only in records an earlier version wrote. Unattended execution still obeys the
   * Host's level ceiling.
   */
  customAgentId?: string
  /** Absent: the Agent's model. */
  model?: ModelRef
  /** Absent: runs use this Agent's fixed home. */
  projectId?: string
  /** 要做的事. */
  prompt: string
  schedule: AutomationSchedule
  /** 「结果出来时通知我」: asks clients to notify when a run settles. */
  notify: boolean
  /**
   * 「无异常时不打扰」: when enabled, a scheduled run that finds nothing requiring human action and modifies 0 files may
   * finish with `[LATCH_QUIET_OK]`, suppressing completion notifications and collapsing routine result cards.
   */
  quietWhenIdle?: boolean
}

/** What stops a saved automation from running on its own. 等你处理 until the owner turns it on again. */
export type AutomationPauseReason =
  | 'definition-changed'
  | 'owner-unavailable'
  | 'level-over'
  | 'agent-unavailable'
  | 'unknown-outcome'
  | 'audit-unavailable'

export type AutomationRunState =
  | 'running'
  /** The run stopped to ask for an approval. */
  | 'waiting'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'interrupted'
  | 'unknown'
  /** The Mac or the Host was off or asleep at that time. Missed runs are not caught up, so nothing fires unexpectedly on waking. */
  | 'missed'
  /** The time came while this automation's previous run was still going. Not caught up either. */
  | 'skipped'

export interface AutomationRun {
  /** The scheduled time, or when 立即运行 was pressed. */
  at: string
  state: AutomationRunState
  trigger: 'schedule' | 'manual'
  /** Absent on a missed or skipped time, or when the start's result stayed unknown. */
  sessionId?: string
  /** Completed quietly (`[LATCH_QUIET_OK]` with 0 changed files) under `quietWhenIdle`. */
  quiet?: true
  /** Bind suppression to this completion only. A follow-up in the same session can notify again. */
  quietRunId?: string
}

export interface Automation extends AutomationConfig {
  id: string
  revision: number
  /** Saved as on. A pause turns this off, and `pause` says why. */
  enabled: boolean
  state: 'off' | 'ready' | 'running' | 'paused'
  pause?: { reason: AutomationPauseReason; message: string }
  nextRunAt?: string
  lastRun?: AutomationRun
  createdAt: string
  updatedAt: string
}
/** Without the prompt: it stays in the detail route, behind the same gates as an agent's instructions. */
export type AutomationSummary = Omit<Automation, 'prompt' | 'createdAt' | 'updatedAt'> & {
  /** Prior quiet completions, within the schedule's retained run history. */
  quietRuns?: Array<{ sessionId: string; runId?: string }>
}

/** While a quiet patrol is settling, neither the Host nor clients should infer a notification from task status. */
export function patrolCompletion(
  automation: AutomationSummary | undefined,
  sessionId: string,
  runId?: string,
): 'pending' | 'quiet' | undefined {
  const latest = automation?.lastRun
  if (latest?.sessionId === sessionId && latest.quiet && (!latest.quietRunId || latest.quietRunId === runId)) return 'quiet'
  if (automation?.quietRuns?.some(run => run.sessionId === sessionId && (!run.runId || run.runId === runId))) return 'quiet'
  if (
    automation?.quietWhenIdle
    && (latest?.state === 'running' || latest?.state === 'waiting')
    && (!latest.sessionId || latest.sessionId === sessionId)
  )
    return 'pending'
  return undefined
}

export interface AutomationDetail {
  automation: Automation
  /** Newest first. */
  runs: AutomationRun[]
}
/** `proposalId`: saved from the Agent's schedule proposal, which the Host then marks saved. Never stored on the schedule. */
export type AutomationCreate = AutomationConfig & { requestId: string; proposalId?: string; enabled?: boolean }
export type AutomationPatch = Partial<Omit<AutomationConfig, 'customAgentId' | 'model' | 'projectId'>> & {
  requestId: string
  baseRevision: number
  customAgentId?: string | null
  model?: ModelRef | null
  projectId?: string | null
}
export interface AutomationEnable {
  requestId: string
  baseRevision: number
  enabled: boolean
}
export interface AutomationRunRequest {
  requestId: string
  /** On supporting Hosts, retry only this specific result with the schedule revision the person reviewed. */
  fromResult?: { id: string; baseRevision: number }
}
export interface AutomationList {
  automations: Automation[]
}

/** How a run that settled ended, as its result card says. */
export type ScheduleResultOutcome = 'completed' | 'failed' | 'cancelled' | 'interrupted' | 'unknown'
export interface ScheduleResultFile {
  root: string
  path: string
  change: 'created' | 'modified' | 'deleted'
}
/**
 * A run's result card: recorded by the Host when a run of a schedule settles, in its Agent's conversation. Never a
 * message: no Harness receives it, and it changes no topic's context.
 */
export interface ScheduleResult {
  /** Stable for one run: the same run settling again (a restart) records it once. */
  id: string
  automationId: string
  /** An Agent's ID, or `general`. */
  owner: string
  /** The schedule's name when the run settled. */
  name: string
  outcome: ScheduleResultOutcome
  trigger: 'schedule' | 'manual'
  /** When the run was due, or when 立即运行 was pressed. */
  runAt: string
  /** When it settled: where the card sits in the topic. */
  at: string
  /** The run's session; absent when it never started. */
  sessionId?: string
  /** The topic it was delivered in; absent while the Agent had no topic (shown on its new topic, then kept by the next). */
  topicId?: string
  /** The start of the run's last reply. */
  reply?: string
  replyTruncated?: true
  /** What the run changed or produced, from its changes and observed outputs. */
  files?: ScheduleResultFile[]
  /** Files beyond those listed. */
  filesMore?: number
  /** Why it did not complete, as the run's failure note says it, with that note's error code for the next step. */
  failure?: { reason: string; code?: string }
  /** Completed quietly (`[LATCH_QUIET_OK]` with 0 changed files) under `quietWhenIdle`. */
  quiet?: true
  /** The run's session was deleted: its reply and files went with it. */
  contentRemoved?: true
}
export interface ScheduleResultList {
  results: ScheduleResult[]
}
/** What the snapshot says of an owner's result cards: how many wait for a topic, and when any last changed. */
export interface AgentResultState {
  unbound: number
  at: string
}

import {
  INTERVAL_HOURS,
  looksSecret,
  type Automation,
  type AutomationConfig,
  type AutomationDetail,
  type AutomationPatch,
  type AutomationRun,
  type AutomationSchedule,
  type AutomationSummary,
  type FileMention,
  type HostCatalog,
  type Message,
  type ScheduleIntervalHours,
  type TaskSummary,
} from '@latch-code/protocol'
import { worksIn } from './model.ts'
import { CONNECTION_COPY } from '../core/hostState.ts'
import { defineCopy, formatNumber } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    repeated: (count: number) => `最近 ${formatNumber(count)} 次运行均失败`,
    recovered: '上次失败，本次已完成',
    newFailure: '上次完成，本次失败',
    name: '先填名称',
    time: '先填时间',
    location: '先选工作位置',
    prompt: '先写每次的输入',
    today: (clock: string) => `今天 ${clock}`,
    tomorrow: (clock: string) => `明天 ${clock}`,
    yesterday: (clock: string) => `昨天 ${clock}`,
    date: (date: Date, clock: string, showYear: boolean) =>
      `${showYear ? `${date.getFullYear()}年` : ''}${date.getMonth() + 1}月${date.getDate()}日 ${clock}`,
    running: '运行中',
    paused: '已暂停',
    enabled: '已开启',
    disabled: '已关闭',
    missed: '这台 Mac 关机、睡眠或 Latch 没有运行，没有补跑。',
    skipped: '上一次运行还没结束，没有补跑。',
    home: '家',
    pauseOffline: (reason: string) => `${reason}，恢复后再改`,
    viewOnly: '这台设备只能查看定时任务：它没有开始会话的权限。',
    unavailable: '这个 Agent 现在不可用。',
    manualOnly: '这个 Agent 不能后台运行，可保存后点「立即运行」。',
  },
  {
    repeated: count => `Last ${formatNumber(count)} runs failed`,
    recovered: 'Completed after a failed run',
    newFailure: 'Failed after a successful run',
    name: 'Enter a name',
    time: 'Enter a time',
    location: 'Choose a work location',
    prompt: 'Enter a prompt for each run',
    today: (clock: string) => `Today ${clock}`,
    tomorrow: (clock: string) => `Tomorrow ${clock}`,
    yesterday: (clock: string) => `Yesterday ${clock}`,
    date: (date: Date, clock: string, showYear: boolean) =>
      `${new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', ...(showYear ? { year: 'numeric' } : {}) }).format(date)} ${clock}`,
    running: 'Running',
    paused: 'Paused',
    enabled: 'Enabled',
    disabled: 'Disabled',
    missed: 'This Mac was off, asleep, or Latch wasn’t running. The missed run was skipped.',
    skipped: 'The previous run was still active. This run was skipped.',
    home: 'Home',
    pauseOffline: (reason: string) => `${reason}. Reconnect to make changes.`,
    viewOnly: 'This device can view schedules. Starting sessions requires permission.',
    unavailable: 'This Agent is currently unavailable.',
    manualOnly: 'This Agent cannot run in the background. Save, then select Run now.',
  },
)

/** What the 定时 form edits. `location` is a project ID, or `default` for the owner's fixed home. */
export interface ScheduleDraft {
  name: string
  kind: AutomationSchedule['kind']
  /** 0 is Sunday; used by `weekly` only. */
  day: number
  /** Used by `interval` only. */
  hours: ScheduleIntervalHours
  time: string
  location?: string
  prompt: string
  notify: boolean
  quietWhenIdle: boolean
}

export const NEW_SCHEDULE: ScheduleDraft = {
  name: '',
  kind: 'daily',
  day: 1,
  hours: 4,
  time: '09:00',
  location: 'default',
  prompt: '',
  notify: false,
  quietWhenIdle: false,
}

/** New schedules start at home; a project is an explicit choice in this form. */
export function newScheduleDraft(): ScheduleDraft {
  return { ...NEW_SCHEDULE }
}

/** Never fall back to an older request or infer a recurring instruction from an assistant or relayed turn. */
export function lastScheduleInput(summary: Pick<TaskSummary, 'runId' | 'runOutcome' | 'status'>, messages: readonly Message[]) {
  if (summary.status !== 'idle' || summary.runOutcome !== 'completed' || !summary.runId) return undefined
  const message = messages.findLast(row => row.role === 'user')
  if (!message || message.turnId !== summary.runId || !message.turn?.endedAt || message.personalChatInput !== 'direct') return undefined
  if (
    message.origin
    || message.steered
    || message.teamRequest
    || message.imported
    || message.importContext
    || message.accountSeed
    || message.forkContext
    || message.nativeFork
    || message.clipped?.length
    || message.attachments?.length
    || message.fileRefs?.length
  )
    return undefined
  const text = message.text.trim()
  if (!text || text.length > 16_000 || looksSecret(text) || /[\p{Cf}\p{Surrogate}]/u.test(text) || /^[/@]/u.test(text)) return undefined
  return text
}

export function scheduleDraftOf(
  automation: Pick<Automation, 'name' | 'schedule' | 'projectId' | 'prompt' | 'notify' | 'quietWhenIdle'>,
): ScheduleDraft {
  const { schedule } = automation
  return {
    name: automation.name,
    kind: schedule.kind,
    day: schedule.kind === 'weekly' ? schedule.day : 1,
    hours: schedule.kind === 'interval' ? schedule.hours : 4,
    time: schedule.time,
    location: automation.projectId ?? 'default',
    prompt: automation.prompt,
    notify: automation.notify,
    quietWhenIdle: automation.quietWhenIdle === true,
  }
}

export function scheduleOf(draft: Pick<ScheduleDraft, 'kind' | 'day' | 'hours' | 'time'>): AutomationSchedule {
  if (draft.kind === 'weekly') return { kind: 'weekly', day: draft.day, time: draft.time }
  if (draft.kind === 'interval') return { kind: 'interval', hours: draft.hours, time: draft.time }
  return { kind: draft.kind, time: draft.time }
}

const TIME = /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/u

/** Why the form cannot be saved yet, in a few words; undefined when it can. */
export function scheduleProblem(draft: ScheduleDraft): string | undefined {
  if (!draft.name.trim()) return COPY.name
  if (!TIME.test(draft.time) || (draft.kind === 'interval' && !INTERVAL_HOURS.includes(draft.hours))) return COPY.time
  if (draft.location === undefined) return COPY.location
  if (!draft.prompt.trim()) return COPY.prompt
  return undefined
}

const projectOf = (location: string | undefined) => (location && location !== 'default' ? location : undefined)

/** The new automation as the Host takes it: every schedule names its Agent (400 `automation-agent-required` otherwise). */
export function scheduleCreate(draft: ScheduleDraft, customAgentId: string): AutomationConfig {
  const projectId = projectOf(draft.location)
  return {
    name: draft.name.trim(),
    customAgentId,
    ...(projectId ? { projectId } : {}),
    prompt: draft.prompt.trim(),
    schedule: scheduleOf(draft),
    notify: draft.notify,
    ...(draft.quietWhenIdle ? { quietWhenIdle: true } : {}),
  }
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

/** Only what changed, `null` clearing the project, against the revision the form was opened on. */
export function schedulePatch(base: ScheduleDraft, next: ScheduleDraft): Omit<AutomationPatch, 'requestId' | 'baseRevision'> {
  const patch: Omit<AutomationPatch, 'requestId' | 'baseRevision'> = {}
  if (base.name.trim() !== next.name.trim()) patch.name = next.name.trim()
  if (!same(scheduleOf(base), scheduleOf(next))) patch.schedule = scheduleOf(next)
  if (projectOf(base.location) !== projectOf(next.location)) patch.projectId = projectOf(next.location) ?? null
  if (base.prompt.trim() !== next.prompt.trim()) patch.prompt = next.prompt.trim()
  if (base.notify !== next.notify) patch.notify = next.notify
  if (Boolean(base.quietWhenIdle) !== Boolean(next.quietWhenIdle)) patch.quietWhenIdle = Boolean(next.quietWhenIdle)
  return patch
}

const pad = (value: number) => String(value).padStart(2, '0')
const dayKey = (date: Date) => `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`

/** A time in this device's clock: 今天 09:00, 明天 09:00, 昨天 09:00 or 11月17日 09:00. */
export function whenWords(at: string, now = Date.now()): string {
  const date = new Date(at)
  if (Number.isNaN(date.getTime())) return at
  const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`
  const today = new Date(now)
  const offset = (days: number) => dayKey(new Date(today.getFullYear(), today.getMonth(), today.getDate() + days))
  const key = dayKey(date)
  if (key === offset(0)) return COPY.today(clock)
  if (key === offset(1)) return COPY.tomorrow(clock)
  if (key === offset(-1)) return COPY.yesterday(clock)
  return COPY.date(date, clock, date.getFullYear() !== today.getFullYear())
}

const needsReview = (run: AutomationRun) => run.state === 'unknown' || run.state === 'failed' || run.state === 'interrupted'

/** The Host's run records and next times, with waiting sessions already represented by decision cards. */
export function scheduleOverview(
  automations: readonly AutomationSummary[] = [],
  attention: readonly Pick<TaskSummary, 'id'>[] = [],
  agents?: { has(id: string): boolean },
) {
  const waiting = new Set(attention.map(task => task.id))
  const removed = (row: AutomationSummary) => agents && row.customAgentId && !agents.has(row.customAgentId)
  const results = automations
    .flatMap(automation => {
      const run = automation.lastRun
      if (!run || run.trigger !== 'schedule' || (run.sessionId && waiting.has(run.sessionId))) return []
      if (removed(automation) && run.state !== 'unknown') return []
      if (run.state === 'completed' && run.quiet) return []
      if (run.state === 'running' || run.state === 'waiting' || run.state === 'missed' || run.state === 'skipped') return []
      return [{ automation, run }]
    })
    .toSorted((a, b) => Number(needsReview(b.run)) - Number(needsReview(a.run)) || b.run.at.localeCompare(a.run.at))
  const upcoming = automations
    .flatMap(automation =>
      automation.enabled && automation.nextRunAt && !removed(automation) ? [{ automation, at: automation.nextRunAt }] : [],
    )
    .toSorted((a, b) => a.at.localeCompare(b.at))
  return { results, upcoming }
}

/** The automation's state in a word and a tone, with the Host's reason for a pause. */
export function scheduleStatus(automation: Pick<AutomationSummary, 'state' | 'pause'>): {
  label: string
  tone: 'neutral' | 'running' | 'warn'
  reason?: string
} {
  if (automation.state === 'running') return { label: COPY.running, tone: 'running' }
  if (automation.state === 'paused')
    return { label: COPY.paused, tone: 'warn', ...(automation.pause ? { reason: automation.pause.message } : {}) }
  if (automation.state === 'ready') return { label: COPY.enabled, tone: 'neutral' }
  return { label: COPY.disabled, tone: 'neutral' }
}

/** Why a run did not happen, as the Host records it. Neither kind is caught up. */
export function runReason(run: Pick<AutomationRun, 'state'>): string | undefined {
  if (run.state === 'missed') return COPY.missed
  if (run.state === 'skipped') return COPY.skipped
  return undefined
}

/** The times missed or skipped since the last run that happened, newest first. */
export function missedRuns(runs: readonly AutomationRun[]): AutomationRun[] {
  const missed: AutomationRun[] = []
  for (const run of runs) {
    if (run.state !== 'missed' && run.state !== 'skipped') break
    missed.push(run)
  }
  return missed
}

// Compare adjacent outcomes only. A manual retry or a missed time breaks a scheduled streak.
export function recentRunChange(runs: readonly AutomationRun[]): { text: string; recovered: boolean } | undefined {
  const [latest, previous] = runs
  if (!latest || !previous || latest.trigger !== previous.trigger) return
  if (latest.state === 'completed' && previous.state === 'failed') return { text: COPY.recovered, recovered: true }
  if (latest.state !== 'failed') return
  if (previous.state === 'completed') return { text: COPY.newFailure, recovered: false }
  if (previous.state !== 'failed') return
  let count = 2
  while (runs[count]?.trigger === latest.trigger && runs[count]?.state === 'failed') count++
  return { text: COPY.repeated(count), recovered: false }
}

/** Convert the exact instant supplied by the Host, never predict a later run across a DST boundary. */
export function nextRunClock(at: string, zone: string | undefined): string | undefined {
  if (!zone) return
  try {
    const options = { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' } as const
    const local = new Intl.DateTimeFormat('en-GB', options)
    const remote = new Intl.DateTimeFormat('en-GB', { ...options, timeZone: zone })
    if (remote.resolvedOptions().timeZone === local.resolvedOptions().timeZone) return
    const instant = new Date(at)
    const parts = remote.formatToParts(instant)
    const part = (type: string) => parts.find(p => p.type === type)?.value
    return `${part('month')}-${part('day')} ${part('hour')}:${part('minute')} · ${remote.resolvedOptions().timeZone}`
  } catch {
    return
  }
}

/** Where the runs work: a project, or each run's own folder in the start directory. */
export function scheduleWhere(catalog: HostCatalog | undefined, automation: Pick<AutomationConfig, 'projectId'>): string {
  return automation.projectId ? worksIn(catalog, automation.projectId) : COPY.home
}

/** The first line of what each run receives. */
export function inputLine(prompt: string, max = 60): string {
  const line =
    prompt
      .split('\n')
      .map(part => part.trim())
      .find(Boolean) ?? ''
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

/** What each automation's detail read needs to be redone for: anything the snapshot says changed. */
export function automationsVersion(automations: readonly AutomationSummary[]): string {
  return automations
    .map(
      item =>
        `${item.id}:${item.revision}:${item.state}:${item.quietWhenIdle ? 'q' : ''}:${item.lastRun?.at ?? ''}:${item.lastRun?.state ?? ''}:${item.lastRun?.quiet ? '1' : ''}:${item.lastRun?.sessionId ?? ''}`,
    )
    .join('|')
}

/** Background grants and explicit manual runs share device checks, but only the former need unattended capability. */
export function scheduleBlock(input: {
  offline: boolean
  /** Why the Host cannot be reached, where the caller knows it (reconnecting is not the same as no network). */
  unreachable?: string | undefined
  canRun: boolean
  agent?: { available?: boolean; canAutomate: boolean; unavailableReason?: string } | undefined
  trigger?: 'schedule' | 'manual'
}): string | undefined {
  if (input.offline) return COPY.pauseOffline(input.unreachable ?? CONNECTION_COPY.offline)
  if (!input.canRun) return COPY.viewOnly
  if (input.agent?.available === false || input.agent?.unavailableReason) return input.agent.unavailableReason ?? COPY.unavailable
  if (input.trigger !== 'manual' && input.agent && !input.agent.canAutomate) return COPY.manualOnly
  return undefined
}

export type DetailRead = { state: 'loading' } | { state: 'ready'; detail: AutomationDetail } | { state: 'failed'; message: string }

/* 带入上次成果 */

/** The last reply of a session, which an earlier delegation's result is. */
export function finalReply(messages: readonly Pick<Message, 'role' | 'text'>[]): string {
  return messages.findLast(message => message.role === 'assistant' && message.text.trim())?.text.trim() ?? ''
}

/** What one earlier delegation gives: its reply (when chosen) and the files chosen from it. */
export interface CarriedResult {
  title: string
  reply?: string
  files: FileMention[]
}

/** The longest a carried reply is; the composer's limit is 16,000 characters for the whole message. */
export const CARRY_REPLY_CHARS = 6000

/**
 * The results as quoted material after what the person typed: a quoted line naming the delegation, then its reply and
 * file paths. Quoted from the header on, so a session title taken from the prompt skips them (`promptTitle`). It is text in the new message only; nothing of the old session's context goes along.
 */
export function carriedText(previous: string, results: readonly CarriedResult[]): string {
  const blocks = results
    .filter(result => result.reply?.trim() || result.files.length)
    .map(result => {
      const reply = result.reply?.trim() ?? ''
      const clipped = reply.length > CARRY_REPLY_CHARS ? `${reply.slice(0, CARRY_REPLY_CHARS)}…（已截断）` : reply
      const lines = [
        ...(clipped ? clipped.split('\n') : []),
        ...(clipped && result.files.length ? [''] : []),
        ...result.files.map(file => `文件：${file.path}`),
      ]
      return [`上次成果「${result.title}」：`, ...lines].map(line => (line ? `> ${line}` : '>')).join('\n')
    })
  if (!blocks.length) return previous
  return `${previous.trimEnd()}${previous.trim() ? '\n\n' : ''}${blocks.join('\n\n')}\n\n`
}

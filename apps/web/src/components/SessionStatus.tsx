import { useEffect, useRef, useState, type ReactNode } from 'react'
import { escapeSecurityText, type AppSnapshot, type RunLive, type TaskSummary } from '@latch-code/protocol'
import { Spinner, StatusSlot, type SlotStatus } from '@latch-code/ui'
import { useHostNow, useMinuteValue, useTicker } from '../core/hostClock.ts'
import { relativeTime } from '../format.ts'
import { currentLocale, defineCopy, plural, useLocale } from '../core/i18n.ts'
import type { ConnectionStatus } from '../core/useHarness.ts'
import { notificationDescription } from '../core/notificationCenter.ts'
import { useSteady } from '../hooks/useSteady.ts'
import { activityWords, runningWords, waitWords, type RowMark, type RowStatus } from '../sessions.ts'
import { runClock, runElapsed } from '../conversation.ts'
import { SESSION_LIST_COPY } from './sessionList.copy.ts'
import { personActivity, THOUGHT_WORDS } from '../agents/personWords.ts'

const COPY = defineCopy(
  {
    stopping: '正在停止',
    thinking: '思考中',
    turnTime: (clock: string) => `本轮 ${clock}`,
    queued: '排队中',
    queuedAt: (position: number) => `排队中 · 第 ${position} 位`,
    waiting: '需要你',
    failed: '失败',
    fresh: '有新内容',
    unknown: (count: number) => plural(count, { other: '{n} 条结果未知' }),
    stale: '状态未更新',
    lastConfirmed: (at: string) => `上次确认 ${at}`,
    separator: '，',
  },
  {
    stopping: 'Stopping',
    thinking: 'Thinking',
    turnTime: (clock: string) => `Turn ${clock}`,
    queued: 'Queued',
    queuedAt: (position: number) => `Queued · #${position}`,
    waiting: 'Needs you',
    failed: 'Failed',
    fresh: 'New content',
    unknown: (count: number) => plural(count, { one: '{n} unknown outcome', other: '{n} unknown outcomes' }),
    stale: 'Status is out of date',
    lastConfirmed: (at: string) => `Last confirmed at ${at}`,
    separator: ', ',
  },
)

/**
 * The clock's leaf: only this re-renders each second, and the shared ticker stops while the page is hidden. A topic of
 * 我的 Agent says it as the helper does (在想, 在跑命令), never 在等模型.
 */
export function RunningWords({ live, person = false }: { live: RunLive | undefined; person?: boolean }) {
  useTicker('second')
  const words = runningWords(live, useHostNow())
  const said = person ? personActivity(live)?.words : undefined
  return <>{said ? words.replace(activityWords(live), said) : words}</>
}

/** The whole turn's working time, including earlier tools and excluding approval waits. Only this leaf ticks. */
export function RunClock({ live, named = false }: { live: RunLive; named?: boolean }) {
  useTicker(live.runStartedAt ? 'second' : false)
  const ms = runElapsed(live, useHostNow())
  if (ms === undefined) return null
  const clock = runClock(ms)
  return <span className="thinking-clock">{named ? COPY.turnTime(clock) : clock}</span>
}

/**
 * The live turn before its words arrive, where they will be: a small grey turning ring and how long it has run. It says nothing of what the Harness waits on; a tool's own row says that when there is one.
 * 我的 Agent says what it is doing as a person does (在准备, 在想, 在跑命令), never 思考中.
 * While the Harness says its service holds the turn in a queue, it says so, with the place when there is one; the
 * program's own words only on hover.
 */
export function ThinkingLine({ live, person = false }: { live: RunLive | undefined; person?: boolean }) {
  const queue = live?.harnessQueue
  const words = queue
    ? queue.position === undefined
      ? COPY.queued
      : COPY.queuedAt(queue.position)
    : person
      ? (personActivity(live)?.words ?? THOUGHT_WORDS.live)
      : COPY.thinking
  return (
    <div className="thinking-line" role="status">
      <Spinner size={12} />
      <span {...(queue?.message ? { title: queue.message } : {})}>{words}</span>
      {live && <RunClock live={live} />}
    </div>
  )
}

/** Keep the clock outside the row, including the accessible text and any open tooltip. */
export function SessionAge({
  at,
  now,
  prefix = '',
  children,
}: {
  at: string
  now?: number | undefined
  prefix?: string
  children?: (age: string) => ReactNode
}) {
  useLocale()
  const age = useMinuteValue(time => relativeTime(at, new Date(now ?? time)))
  return children ? children(age) : age ? prefix + age : null
}

const SLOT: Record<RowStatus['kind'], SlotStatus> = {
  waiting: 'waiting',
  stopping: 'running',
  running: 'running',
  failed: 'failed',
  unread: 'unread',
  ended: 'ended',
  frozen: 'none',
  read: 'time',
}

const statusKey = (status: RowStatus) => (status.kind === 'ended' ? `ended:${status.word}:${status.unknown}` : status.kind)

/**
 * The one way the lists draw a state: a turning ring while work runs, else a dot, amber for what waits on the person, red
 * for a failure, ink for an answer not yet read. It is never the only sign: the row's accessible words say the same.
 */
export function StateMark({ state }: { state: RowMark }) {
  return (
    <span className="state-mark" data-state={state} aria-hidden="true">
      {state === 'running' && <Spinner size={12} />}
    </span>
  )
}

/**
 * The end of a list row: a cell of one width at one place on every row, holding the row's mark, with the row's actions
 * laid over it on hover or focus. `lead` stands in flow before the cell (the fold of a session's members).
 */
export function RowEnd({ mark, lead, children }: { mark: RowMark | undefined; lead?: ReactNode; children?: ReactNode }) {
  return (
    <span className="session-tail">
      {lead}
      <span className="row-end">{mark && <StateMark state={mark} />}</span>
      {children && <span className="session-actions">{children}</span>}
    </span>
  )
}

/** A row's hover: the whole title, then one line of facts with the age where it belongs among them. */
export function RowPeek({
  title,
  before,
  at,
  now,
  after,
}: {
  title: ReactNode
  before: ReadonlyArray<string | false | null | undefined>
  at: string
  now?: number | undefined
  after: ReadonlyArray<string | false | null | undefined>
}) {
  return (
    <span className="session-peek">
      <span className="session-peek-title">{title}</span>
      <span className="session-peek-facts">
        <SessionAge at={at} now={now}>
          {time => [...before, time, ...after].filter(Boolean).join(' · ')}
        </SessionAge>
      </span>
    </span>
  )
}

/** Where a session works, for its row's hover and accessible words: 工作树 and its branch, or the branch alone. */
export function branchWords(task: Pick<TaskSummary, 'branch' | 'worktree'>): string | undefined {
  if (task.worktree)
    return `${task.worktree.removed ? SESSION_LIST_COPY.worktreeRemoved : SESSION_LIST_COPY.worktree} · ${escapeSecurityText(task.branch ?? task.worktree.branch)}`
  return task.branch === undefined ? undefined : escapeSecurityText(task.branch)
}

/**
 * A session row's status slot. The words come from what the Host last said and change at most once a second. In
 * 需要你 the shelf says that the row waits and its second line says on what, so the slot shows the time.
 */
export function SessionStatus({
  status,
  live,
  inWaitingShelf,
  time,
  dateTime,
  className,
  person = false,
}: {
  status: RowStatus
  live: RunLive | undefined
  /** A topic of 我的 Agent: its running words are a person's. */
  person?: boolean
  inWaitingShelf: boolean
  time: ReactNode
  dateTime: string
  className?: string
}) {
  const shown = useSteady(status, statusKey(status))
  const shelved = inWaitingShelf && shown.kind === 'waiting'
  return (
    <StatusSlot
      className={className}
      status={shelved ? 'time' : shown.kind === 'ended' && shown.unknown > 0 ? 'attention' : SLOT[shown.kind]}
      running={shown.kind === 'stopping' ? COPY.stopping : <RunningWords live={live} person={person} />}
      attention={shown.kind === 'ended' ? shown.word : undefined}
      ended={shown.kind === 'ended' ? shown.word : undefined}
      time={time}
      dateTime={dateTime}
    />
  )
}

/** The row's status for a screen reader, which the slot leaves out. */
export function statusLabel(status: RowStatus, live: RunLive | undefined, person = false): string {
  switch (status.kind) {
    case 'waiting':
      return COPY.waiting
    case 'stopping':
      return COPY.stopping
    case 'running':
      return (person ? personActivity(live)?.words : undefined) ?? activityWords(live)
    case 'failed':
      return COPY.failed
    case 'unread':
      return COPY.fresh
    case 'ended':
      return [status.word, status.unknown > 0 && COPY.unknown(status.unknown), status.unread && COPY.fresh]
        .filter(Boolean)
        .join(COPY.separator)
    case 'frozen':
      return COPY.stale
    case 'read':
      return ''
  }
}

/** Use only the classification of an existing approval. Never expose arguments, tool input or plan text in the list. */
export function approvalSummary(snapshot: Pick<AppSnapshot, 'approvals'>, task: TaskSummary): string | undefined {
  if (task.status !== 'waiting-approval') return
  const item = snapshot.approvals.find(entry => entry.sessionId === task.id)
  if (!item) return
  if (item.risk === 'R2' && !item.advisory) return notificationDescription({ kind: 'approval', risk: 'elevated' })
  if (item.plan || item.tool?.plan) return notificationDescription({ kind: 'plan-approval' })
  return undefined
}

/** Only summary facts. Hovering never requests the question body or approval arguments. */
export function sessionReason(task: TaskSummary, status: RowStatus): string | undefined {
  if (status.kind === 'waiting') return waitWords(task)
  if (status.kind !== 'ended' && status.kind !== 'failed') return undefined
  const endReason = task.runEnd?.reason
  if (endReason && endReason !== 'forced-stop') return notificationDescription({ kind: 'failed', endReason })
  return undefined
}

const timeOfDay = (at: number) => new Date(at).toLocaleTimeString(currentLocale(), { hour: '2-digit', minute: '2-digit', hour12: false })

/**
 * While the connection is down, 「上次确认 10:42」: the time of the last list that really came from the Host. Null while
 * connected. An idle connection still reads the list every 30 seconds, so this is that close.
 */
export function useLastConfirmed(connection: ConnectionStatus, snapshot: Pick<AppSnapshot, 'tasks'>): string | null {
  useLocale()
  const down = connection === 'reconnecting' || connection === 'offline'
  const last = useRef(Date.now())
  const [frozenAt, setFrozenAt] = useState<number | null>(null)
  useEffect(() => {
    if (down) setFrozenAt(last.current)
    else {
      last.current = Date.now()
      setFrozenAt(null)
    }
  }, [down, snapshot])
  return down ? COPY.lastConfirmed(timeOfDay(frozenAt ?? last.current)) : null
}

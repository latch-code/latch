import type { RunEnd, ToolKind } from '@latch-code/protocol'
import type { HarnessCounters } from '@latch-code/sdk'
import type { ExitInfo, WriteBacklog } from './wires/process.ts'

/** Why a process was started: for a turn, ahead of one, for a session's settings, or for a read outside any session. */
export type ProcessPurpose = 'turn' | 'warm-up' | 'session' | 'auxiliary'
/** How an agent session came to be on a process. */
export type SessionOpening = 'new' | 'resumed' | 'loaded' | 'forked' | 'carried'
export type TurnOutcome = 'completed' | 'failed' | 'cancelled' | 'interrupted'
/** How an ask ended: a person's answer, Latch closing it for nobody (`cancelled`), the agent taking it back, or its process ending. */
export type ApprovalResult = 'allowed' | 'rejected' | 'expired' | 'cancelled' | 'withdrawn' | 'process-ended'

/**
 * What a log line is about, for a Host that indexes its log. `harness` is the definition's ID and `session` the key of
 * the process (a session's ID, or the ID Latch gave a read outside any session): both Latch's own. Every other field is
 * a number, a boolean or one of the words listed here, so nothing an agent, a person or the environment wrote is in it.
 */
export type LogEvent = { harness: string; session?: string } & LogEventFields
type LogEventFields =
  | { name: 'process-start'; purpose: ProcessPurpose }
  | { name: 'handshake'; ms: number; protocolVersion: number; noise: number }
  | { name: 'session-open'; how: SessionOpening; ms: number }
  | {
      name: 'turn-end'
      outcome: TurnOutcome
      /** Why it ended, when it did not end by itself. */
      end?: RunEnd['reason']
      totalMs: number
      activeMs: number
      waitMs: number
      /** From the turn's start to the first thing the agent showed; absent when it showed nothing. */
      firstOutputMs?: number
      toolCalls: number
      approvals: number
      /** Lines of the process's output not handled as protocol messages, counted since the process started. */
      noise: number
    }
  | { name: 'approval'; kind: ToolKind; result: ApprovalResult; waitMs: number }
  | { name: 'recovery'; interrupted: number; unknownTools: number; drafts: number; subagents: number }
  /** `queued`, `limit`: in the characters the write queue is counted in. */
  | { name: 'write-backlog'; queued: number; limit: number; blockedMs: number }
  | {
      name: 'process-exit'
      /** `exited`: by itself. Otherwise why Latch ended it. */
      reason: NonNullable<ExitInfo['reason']> | 'exited'
      code?: number
      signal?: NodeJS.Signals
      initialized: boolean
      noise: number
      /** The most that ever waited for the agent to read at once, when anything did. */
      queuedMax?: number
    }

export type LogSink = (text: string, event?: LogEvent) => void

const ID = /^[A-Za-z0-9][A-Za-z0-9_.:@+-]{0,127}$/u

/** Rounded and never negative: a clock that steps back must not put a nonsense duration into a line. */
const count = (value: number): number => (Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0)

const PURPOSE_TEXT: Readonly<Record<ProcessPurpose, string>> = {
  turn: '为一轮对话',
  'warm-up': '提前预热',
  session: '为会话的设置或核对',
  auxiliary: '为会话之外的一次读取',
}
const OPENING_TEXT: Readonly<Record<SessionOpening, string>> = {
  new: '新建了 Agent 会话',
  resumed: '恢复了 Agent 会话',
  loaded: '加载了 Agent 会话',
  forked: '分叉出 Agent 会话',
  carried: '把 Agent 会话带到了新的模型来源',
}
const OUTCOME_TEXT: Readonly<Record<TurnOutcome, string>> = { completed: '完成', failed: '失败', cancelled: '已取消', interrupted: '中断' }
const APPROVAL_TEXT: Readonly<Record<ApprovalResult, string>> = {
  allowed: '已允许',
  rejected: '已拒绝',
  expired: '已过期',
  cancelled: '无人回答，已关闭',
  withdrawn: 'Agent 已撤回',
  'process-ended': '进程已结束',
}

/**
 * One definition's lines for the ordinary life of its processes and turns, each with its event, and its counts of
 * them, which do not depend on anyone reading the log.
 */
export class Telemetry {
  constructor(
    private readonly harness: string,
    private readonly sink: LogSink,
    private readonly counters: HarnessCounters,
  ) {}

  private say(text: string, session: string | undefined, event: LogEventFields): void {
    try {
      // An ID that is not shaped like one of Latch's is left out of the event rather than carried as text.
      const about = { harness: ID.test(this.harness) ? this.harness : 'unnamed', ...(session && ID.test(session) ? { session } : {}) }
      this.sink(text, { ...about, ...event })
    } catch {
      /* Diagnostics never stop an agent or a turn. */
    }
  }

  private subject(session: string): string {
    return `Harness ${this.harness} 会话 ${session}`
  }

  /** A process is being started. Whether the program could run at all is only known from what follows. */
  processStart(session: string, purpose: ProcessPurpose): void {
    this.counters.processStarts++
    this.say(`${this.subject(session)} 启动进程（${PURPOSE_TEXT[purpose]}）。`, session, { name: 'process-start', purpose })
  }

  /** `ms`: from the start of the process to its answer to `initialize` and the setup that follows it. */
  handshake(session: string, ms: number, protocolVersion: number, noise: number): void {
    const event = { name: 'handshake', ms: count(ms), protocolVersion: count(protocolVersion), noise: count(noise) } as const
    this.say(
      `${this.subject(session)} 的进程完成握手（用时 ${event.ms} 毫秒，协议版本 ${event.protocolVersion}，此前有 ${event.noise} 行协议之外的输出）。`,
      session,
      event,
    )
  }

  sessionOpen(session: string, how: SessionOpening, ms: number): void {
    const event = { name: 'session-open', how, ms: count(ms) } as const
    this.say(`${this.subject(session)} ${OPENING_TEXT[how]}（用时 ${event.ms} 毫秒）。`, session, event)
  }

  turnEnd(session: string, turn: Omit<Extract<LogEvent, { name: 'turn-end' }>, 'name' | 'harness' | 'session'>): void {
    this.counters.turns[turn.outcome]++
    const event = {
      name: 'turn-end',
      outcome: turn.outcome,
      ...(turn.end ? { end: turn.end } : {}),
      totalMs: count(turn.totalMs),
      activeMs: count(turn.activeMs),
      waitMs: count(turn.waitMs),
      ...(turn.firstOutputMs !== undefined ? { firstOutputMs: count(turn.firstOutputMs) } : {}),
      toolCalls: count(turn.toolCalls),
      approvals: count(turn.approvals),
      noise: count(turn.noise),
    } as const
    const first = event.firstOutputMs === undefined ? '没有输出' : `首次输出在第 ${event.firstOutputMs} 毫秒`
    this.say(
      `${this.subject(session)} 的一轮结束（${OUTCOME_TEXT[event.outcome]}${event.end ? `，${event.end}` : ''}；共 ${event.totalMs} 毫秒，其中工作 ${event.activeMs} 毫秒、等待审批 ${event.waitMs} 毫秒，${first}；工具调用 ${event.toolCalls} 次，请求审批 ${event.approvals} 次，累计 ${event.noise} 行协议之外的输出）。`,
      session,
      event,
    )
  }

  /** One line for an ask, when it closes: what kind of call it was about, how it ended and how long it waited. */
  approval(session: string, kind: ToolKind, result: ApprovalResult, waitMs: number): void {
    const event = { name: 'approval', kind, result, waitMs: count(waitMs) } as const
    this.say(`${this.subject(session)} 的一次审批结束（${kind}，${APPROVAL_TEXT[result]}；等待 ${event.waitMs} 毫秒）。`, session, event)
  }

  /** What a start found left over from a Host that stopped mid-turn. Said only when something was. */
  recovery(found: { interrupted: number; unknownTools: number; drafts: number; subagents: number }): void {
    if (!found.interrupted && !found.unknownTools && !found.drafts && !found.subagents) return
    this.say(
      `Harness ${this.harness} 启动时恢复：${found.interrupted} 个会话标为已中断，${found.unknownTools} 个工具调用结果未知，恢复 ${found.drafts} 条未写完的回复，结算 ${found.subagents} 个子 Agent。`,
      undefined,
      { name: 'recovery', ...found },
    )
  }

  /** What Latch sent the agent is piling up unread (`SpawnSpec.backlog`). */
  writeBacklog(session: string, waiting: WriteBacklog): void {
    const event = {
      name: 'write-backlog',
      queued: count(waiting.queued),
      limit: count(waiting.limit),
      blockedMs: count(waiting.blockedMs),
    } as const
    this.say(
      `${this.subject(session)} 的进程读得慢：Latch 发给它的消息有 ${event.queued} 个字符还没被读走（上限 ${event.limit}，已等 ${event.blockedMs} 毫秒）；到上限会结束这个进程。`,
      session,
      event,
    )
  }

  /**
   * The end of a process, said once. `exit`: how it ended, in words; `detail`: what follows, such as the end of its
   * stderr. One ended for not reading says how much was waiting for it.
   */
  processExit(session: string, info: ExitInfo, initialized: boolean, exit: string, detail = '。'): void {
    if (!info.reason || info.reason === 'overflow') this.counters.unexpectedExits++
    if (info.reason === 'stalled') this.counters.stalledExits++
    this.counters.noiseLines += count(info.noise ?? 0)
    const waiting = info.reason === 'stalled' && info.queuedMax ? `；它不再读取，当时有 ${count(info.queuedMax)} 个字符等它读走` : ''
    this.say(`${this.subject(session)} 的进程结束（${exit}${waiting}）${detail}`, session, {
      name: 'process-exit',
      reason: info.reason ?? 'exited',
      ...(info.code !== null ? { code: info.code } : {}),
      ...(info.signal ? { signal: info.signal } : {}),
      initialized,
      noise: count(info.noise ?? 0),
      ...(info.queuedMax ? { queuedMax: count(info.queuedMax) } : {}),
    })
  }
}

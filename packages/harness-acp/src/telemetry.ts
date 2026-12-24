import type { RunEnd } from '@latch-code/protocol'
import type { ExitInfo } from './wires/process.ts'

/** Why a process was started: for a turn, ahead of one, for a session's settings, or for a read outside any session. */
export type ProcessPurpose = 'turn' | 'warm-up' | 'session' | 'auxiliary'
/** How an agent session came to be on a process. */
export type SessionOpening = 'new' | 'resumed' | 'loaded' | 'forked' | 'carried'
export type TurnOutcome = 'completed' | 'failed' | 'cancelled' | 'interrupted'
/** How an ask ended: a person's answer, Latch closing it for nobody, the agent taking it back, or the agent's process ending. */
export type ApprovalResult = 'allowed' | 'rejected' | 'cancelled' | 'withdrawn' | 'process-ended'

/** ACP's tool kinds; anything else an agent names is `other`, never its own word. */
export const TOOL_KINDS = ['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other'] as const
export type ToolKind = (typeof TOOL_KINDS)[number]
export function toolKind(kind: string | undefined): ToolKind {
  return (TOOL_KINDS as readonly string[]).includes(kind ?? '') ? (kind as ToolKind) : 'other'
}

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
  | { name: 'write-backlog'; queuedBytes: number; limitBytes: number; blockedMs: number }
  | {
      name: 'process-exit'
      /** `exited`: by itself. Otherwise why Latch ended it. */
      reason: NonNullable<ExitInfo['reason']> | 'exited'
      code?: number
      signal?: NodeJS.Signals
      initialized: boolean
      noise: number
      /** The most that ever waited for the agent to read, when anything did. */
      queuedBytes?: number
    }

export type LogSink = (text: string, event?: LogEvent) => void

const ID = /^[A-Za-z0-9][A-Za-z0-9_.:@+-]{0,127}$/u

/** Rounded and never negative: a clock that steps back must not put a nonsense duration into a line. */
const count = (value: number): number => (Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0)

/** One definition's lines for the ordinary life of its processes and turns, each with its event. */
export class Telemetry {
  constructor(
    private readonly harness: string,
    private readonly sink: LogSink,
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

  /** The end of a process, said once. `exit`: how it ended, in words; `detail`: what follows, such as the end of its stderr. */
  processExit(session: string, info: ExitInfo, initialized: boolean, exit: string, detail = '。'): void {
    this.say(`${this.subject(session)} 的进程结束（${exit}）${detail}`, session, {
      name: 'process-exit',
      reason: info.reason ?? 'exited',
      ...(info.code !== null ? { code: info.code } : {}),
      ...(info.signal ? { signal: info.signal } : {}),
      initialized,
      noise: count(info.noise ?? 0),
    })
  }
}

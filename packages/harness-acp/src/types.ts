export type { AgentRecord } from '@latch-code/protocol'
import { claudeStoreAvailable } from './claude-store.ts'
import type { HarnessCatalogue, TokenUsage } from '@latch-code/protocol'
import type { HarnessCounters } from '@latch-code/sdk'
import type { QuotaReport } from './quota.ts'
import type { LogSink } from './telemetry.ts'

/** Timing and size limits and the diagnostics sink. The defaults suit production; tests shorten them. */
export interface AcpAgentOptions {
  /** A cancelled turn that has not settled by then kills the agent's process group. Default 30 s. */
  cancelGraceMs?: number
  /** A resumable agent process without a running turn stops after this long. Default 10 min. */
  idleMs?: number
  /**
   * The same for a session of one of 我的 Agent that is not an unattended run: a person comes back to their helper's
   * chat later than to a Code session. Default 30 min, never less than `idleMs`.
   */
  agentIdleMs?: number
  /**
   * How much of the sessions' records stays in memory: nobody's needed in the last `graceMs` is let go once all of them
   * hold more than `bytes`. Default 192 MB and 5 min.
   */
  rowMemory?: { bytes: number; graceMs: number }
  /** Limit for other setup and configuration requests. Default 120 s. */
  requestTimeoutMs?: number
  /**
   * Limit for the agent's answer to one session config change; an agent that has not answered by then leaves the change
   * unknown until it is checked. Default 30 s, never more than `requestTimeoutMs`.
   */
  configTimeoutMs?: number
  /**
   * Limit for `initialize`: an agent that has not answered by then is stopped and the start refused
   * (`agent-handshake-timeout`), so a too-old or broken agent never holds a session open. Default 30 s.
   */
  handshakeTimeoutMs?: number
  /** The same for `session/new`, `session/resume` and `session/load`. Default 60 s. */
  sessionSetupTimeoutMs?: number
  /** Wait between stdin end, SIGTERM and SIGKILL when stopping a process. Default 5 s. */
  stopGraceMs?: number
  /** How long a run nobody started by hand may ask its model's service again without any output. Default 10 min. */
  unattendedRetryMs?: number
  /** Longest accepted stdout line; a longer one kills the process. Default 64 MiB. */
  maxLineBytes?: number
  /** First restart delay after a crash; it doubles for each further recent crash. Default 250 ms. */
  restartDelayMs?: number
  /** Optional hard limit per definition. By default only idle retention and speculative warm-up are bounded. */
  maxProcesses?: number
  /**
   * Owner-only diagnostics such as an agent's redacted stderr, kept out of task messages. Default: the Host log. A line
   * about the ordinary life of a process or a turn also names what it is about (`LogEvent`): the sentence is for a
   * person, the event for a Host that indexes its log, and one that only takes the text loses nothing it had.
   */
  log?: LogSink
  /**
   * The owner's switch for the protocol trace (`wires/trace.ts`): each agent process's lines are recorded, redacted and
   * without their content, in a file of its own under `traces/` in the driver's data directory. Off unless set: the
   * start script sets it from `LATCH_HARNESS_TRACE=1`. Never for a session that carries attachments.
   */
  protocolTrace?: boolean
  /**
   * Starts only a definition this Mac confirmed (`AgentRecord.confirmedCommand`); one saved before confirmations is
   * refused (409 `harness-unconfirmed`) until it is confirmed once. The Host sets it; drivers built in tests may not.
   */
  requireConfirmedCommand?: boolean
  /**
   * The Host's own read of this definition's limits, outside the agent's process: for a preset whose CLI holds an API
   * key for a vendor with an official balance endpoint (`apps/host/src/cli-quota.ts`). Asked as a turn ends, with the
   * session's folder, and when someone looks at the limits, with none; at most once in five minutes either way. `null`:
   * there is nothing to report (no key, a refusal, a setting that sends the key elsewhere), and what was shown goes;
   * `undefined`: this read did not finish.
   */
  readQuota?: (input: { cwd?: string; signal: AbortSignal }) => Promise<QuotaReport | null | undefined>
  /**
   * The Host's own read of a turn's tokens from the CLI's record of this one session (`apps/host/src/cli-usage.ts`),
   * for a preset whose adapter reports none. Asked once as a turn on the Harness's own login ends with no usage from
   * the agent, never for a session brought in: `sessionId` is the agent's ID Latch started, `cwd` the folder sent with
   * it, and the times the turn's. Undefined: not known, and the turn is recorded without tokens.
   */
  readTurnUsage?: (input: {
    sessionId: string
    cwd: string
    from: number
    to: number
    signal: AbortSignal
  }) => Promise<TokenUsage | undefined>
  /** How long `readTurnUsage` may take; past it, plus a second, the turn is recorded without tokens. Default 10 s. */
  turnUsageReadMs?: number
  /** Polling interval while reading active background subagent transcripts (`cliStore`). Default 400 ms. */
  subagentPollMs?: number
  /** Quiet window after a reactive background-subagent wakeup stream before settling the continuation. Default 12 s. */
  subagentWakeupIdleMs?: number
  /**
   * Claude's direct wire may read Claude Code's own store (`claude-store.ts`): its settings, its sessions to list and
   * replay, forks of Latch's sessions and the deletion of their transcripts. The Host sets it from `cliStore`, which only
   * the start script passes; left out, as in tests, nothing of Claude's on this computer is read or changed.
   */
  claudeStore?: boolean
  /**
   * The home whose CLI stores this driver may read and, for its own sessions, change (`pi-store.ts`): pi's session files
   * for 接入已有会话 and for deleting a session Latch started, and pi's project trust. The start script passes the
   * person's home; left out, as in tests, nothing of a CLI's own store is read or removed.
   */
  cliStore?: { home: string }
  /**
   * The Host's reads and removals in the harness CLI's own store (`apps/host/src/cli-stores.ts`), only where the start
   * script opts in; the profile says which apply. Absent, as in tests, no store is touched, and a profile that needs a
   * read to open a session again (`loadResumesTurn`) does not open one.
   */
  storeAccess?: CliStoreAccess
  /**
   * The other accounts a session of this definition may run as (docs/HARNESSES.md#同一个-harness-的多个账号), from the
   * Host's settings as they are now: enabled definitions of the same preset, the owner included. `turnEnded`: a turn ran
   * as another account, whose limits that account's driver then reads again.
   */
  accounts?: AccountBindings
}

/** One account a session may run as: its definition's ID, name and binding. Its directory stays on the Host. */
export interface AccountBindingRecord {
  id: string
  name: string
  presetId: string
  accountDirectory?: string
  sharedSessions?: { home: string; sqliteHome?: string }
}

export interface AccountBindings {
  binding(id: string): AccountBindingRecord | undefined
  /** Cached options of an account's own driver, so an idle switch can update the session's choices without starting a process. */
  catalogue?(id: string): { catalogue?: HarnessCatalogue; customModels?: readonly string[] } | undefined
  turnEnded?(id: string): void
}

/** `inherited`: the profile's `inheritEnv` values the agent gets, which can move the harness's home. */
export interface CliStoreAccess {
  /** `clear` only when the harness's record shows opening the session again goes on with nothing. */
  resumeState?(input: { presetId: string; sessionId: string; inherited: Record<string, string> }): Promise<'clear' | 'blocked'>
  childSessions?(input: { presetId: string; sessionIds: readonly string[]; inherited: Record<string, string> }): Promise<string[]>
  /** Removes the record of a session Latch opened in `cwd`; true when something was removed. `command`: the program. */
  removeSession?(input: {
    presetId: string
    sessionId: string
    cwd: string
    command: string
    inherited: Record<string, string>
  }): Promise<boolean>
  /** A digest of what `command` runs instead of itself, or undefined when it runs itself. Called synchronously. */
  launchCode?(input: { presetId: string; command: string; inherited: Record<string, string> }): string | undefined
  /**
   * A metadata-only digest of the harness CLI's user configuration files (never reading file contents or credentials),
   * so external proxy or model-list edits invalidate cached catalogues without changing `definitionHash` / `launchHash`.
   */
  configDigest?(input: { presetId: string; accountDirectory?: string | undefined; inherited: Record<string, string> }): string | undefined
}

export interface ResolvedOptions {
  cancelGraceMs: number
  idleMs: number
  agentIdleMs: number
  rowMemory: { bytes: number; graceMs: number }
  requestTimeoutMs: number
  configTimeoutMs: number
  handshakeTimeoutMs: number
  sessionSetupTimeoutMs: number
  stopGraceMs: number
  unattendedRetryMs: number
  maxLineBytes: number
  restartDelayMs: number
  maxProcesses?: number
  log: LogSink
  protocolTrace: boolean
  requireConfirmedCommand: boolean
  readQuota?: AcpAgentOptions['readQuota']
  readTurnUsage?: AcpAgentOptions['readTurnUsage']
  turnUsageReadMs: number
  subagentPollMs: number
  subagentWakeupIdleMs: number
  claudeStore: boolean
  cliStore?: AcpAgentOptions['cliStore']
  storeAccess?: CliStoreAccess
  accounts?: AccountBindings
}

export function resolveOptions(options: AcpAgentOptions = {}): ResolvedOptions {
  const pick = (value: number | undefined, fallback: number): number => {
    if (value === undefined) return fallback
    if (!Number.isFinite(value) || value < 0) throw new Error('ACP agent options must be non-negative numbers')
    return value
  }
  return {
    requireConfirmedCommand: options.requireConfirmedCommand === true,
    protocolTrace: options.protocolTrace === true,
    // Only where the reader can run: a packaged Host without the SDK reads nothing and advertises nothing of it.
    claudeStore: options.claudeStore === true && claudeStoreAvailable(),
    cancelGraceMs: pick(options.cancelGraceMs, 30_000),
    idleMs: pick(options.idleMs, 10 * 60_000),
    agentIdleMs: Math.max(pick(options.agentIdleMs, 30 * 60_000), pick(options.idleMs, 10 * 60_000)),
    rowMemory: {
      bytes: pick(options.rowMemory?.bytes, 192 * 1024 * 1024),
      graceMs: pick(options.rowMemory?.graceMs, 5 * 60_000),
    },
    requestTimeoutMs: pick(options.requestTimeoutMs, 120_000),
    configTimeoutMs: Math.min(pick(options.configTimeoutMs, 30_000), pick(options.requestTimeoutMs, 120_000)),
    handshakeTimeoutMs: pick(options.handshakeTimeoutMs, 30_000),
    sessionSetupTimeoutMs: pick(options.sessionSetupTimeoutMs, 60_000),
    stopGraceMs: pick(options.stopGraceMs, 5_000),
    unattendedRetryMs: pick(options.unattendedRetryMs, 10 * 60_000),
    turnUsageReadMs: pick(options.turnUsageReadMs, 10_000),
    subagentPollMs: Math.max(20, pick(options.subagentPollMs, 400)),
    subagentWakeupIdleMs: Math.max(40, pick(options.subagentWakeupIdleMs, 12_000)),
    maxLineBytes: pick(options.maxLineBytes, 64 * 1024 * 1024),
    restartDelayMs: pick(options.restartDelayMs, 250),
    maxProcesses: (() => {
      const value = options.maxProcesses
      if (value === undefined) return undefined
      if (!Number.isInteger(value) || value < 1) throw new Error('ACP maxProcesses must be a positive integer')
      return value
    })(),
    log: options.log ?? (text => console.error(`[Latch] ${text}`)),
    ...(options.readQuota ? { readQuota: options.readQuota } : {}),
    ...(options.readTurnUsage ? { readTurnUsage: options.readTurnUsage } : {}),
    ...(options.cliStore ? { cliStore: { home: options.cliStore.home } } : {}),
    ...(options.storeAccess ? { storeAccess: options.storeAccess } : {}),
    ...(options.accounts ? { accounts: options.accounts } : {}),
  }
}

const CRASH_WINDOW_MS = 60_000
const CRASH_LIMIT = 3

/** Readiness shared by a driver and the bridges it creates. */
export class AgentHealth {
  private readonly crashes = new Map<string, number[]>()
  private streak: { key: string; at: number }[] = []
  private pauseEnd?: number
  /** Short description of the last failed start or crash; cleared by a successful `initialize`. */
  lastError?: string
  /** What this definition's processes and turns have done since it was mounted (`HarnessDriver.counters`). */
  readonly counters: HarnessCounters = {
    processStarts: 0,
    unexpectedExits: 0,
    handshakeTimeouts: 0,
    stalledExits: 0,
    noiseLines: 0,
    turns: { completed: 0, failed: 0, cancelled: 0, interrupted: 0 },
  }

  crashed(key: string, at = Date.now()): void {
    for (const [id, times] of this.crashes) {
      if (at - times.at(-1)! >= CRASH_WINDOW_MS) this.crashes.delete(id)
    }
    this.crashes.set(key, [...this.recent(key, at), at])
    this.streak = this.streak.filter(crash => at - crash.at < CRASH_WINDOW_MS)
    this.streak.push({ key, at })
    if (this.streak.length >= CRASH_LIMIT && this.streak.some(crash => crash.key !== key)) this.pauseEnd = at + CRASH_WINDOW_MS
  }

  /** A completed turn proves the Harness works, but says nothing about another session's ability to resume. */
  recovered(key: string): void {
    this.crashes.delete(key)
    this.streak = []
    this.pauseEnd = undefined
  }

  private recent(key: string, at: number): number[] {
    return this.crashes.get(key)?.filter(time => at - time < CRASH_WINDOW_MS) ?? []
  }

  /** The catalog only reports a pause when more than one session has crashed. */
  pausedUntil(at = Date.now()): number | undefined {
    return this.pauseEnd !== undefined && at < this.pauseEnd ? this.pauseEnd : undefined
  }

  sessionPausedUntil(key: string, at = Date.now()): number | undefined {
    const times = this.crashes.get(key)
    if (!times || times.length < CRASH_LIMIT) return undefined
    const until = times.at(-1)! + CRASH_WINDOW_MS
    return at < until ? until : undefined
  }

  restartDelay(key: string, base: number, at = Date.now()): number {
    const count = this.recent(key, at).length
    return count ? Math.min(base * 2 ** (count - 1), 5_000) : 0
  }
}

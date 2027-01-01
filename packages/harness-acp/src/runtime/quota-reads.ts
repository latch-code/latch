/**
 * The subscription's limits as the harness's own program says them: what its processes report, what Latch asks for on a
 * way that runs no model turn, and resetting them where the harness can.
 */
import { randomUUID } from 'node:crypto'
import {
  QUOTA_RESET_OUTCOMES,
  type HarnessQuota,
  type HarnessQuotaRead,
  type QuotaReadFailure,
  type QuotaResetOutcome,
} from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { z } from 'zod'
import { resolveCommand } from '../command.ts'
import { accountEnvironment } from '../environment.ts'
import { locateProgram, readQuotaCommand } from '../login.ts'
import type { QuotaCommandOutcome } from '../profiles/index.ts'
import type { ProjectConfig } from '../project-config.ts'
import { QUOTA_READ_METHOD, QUOTA_RESET_METHOD, QUOTA_STATUS_REQUEST, RPC, RpcError } from '../protocol.ts'
import { acpQuota, QuotaFacts, quotaReport, type QuotaReport } from '../quota.ts'
import { knownVersion } from '../version.ts'
import { RequestTimeout } from '../wires/process.ts'
import type { RuntimeContext } from './context.ts'
import { confirmedLaunch, projectConfig } from './launch.ts'
import { makeTemporaryDirectory, removeTemporaryDirectory } from './tmp-dirs.ts'
import {
  QUOTA_ASK_FLOOR_MS,
  QUOTA_ASK_TIMEOUT_MS,
  QUOTA_FRESH_MS,
  QUOTA_LOOK_FLOOR_MS,
  QUOTA_LOOK_MS,
  QUOTA_NONE_MS,
  QUOTA_RETRY_FLOOR_MS,
  type AcpState,
  type Confirmed,
  type Launch,
  type Live,
} from './types.ts'
import type { WritePump } from './write-pump.ts'

/** What reading the limits uses of the runtime. `state` is replaced while the runtime starts, so it is read each time. */
interface QuotaReadsHost {
  readonly state: AcpState
  readonly closed: boolean
  readonly lives: ReadonlyMap<string, Live>
  readonly holds: Map<string, number>
  readonly lifetime: AbortController
  readonly writePump: Pick<WritePump, 'markMeta'>
  now(): string
  ready(): Promise<void>
  assertOpen(): void
  notify(sessionId?: string): void
  definitionNow(fresh?: boolean): string | undefined
  currentLaunch(project?: ProjectConfig): Launch
  ensureProcess(key: string, cwd: string, confirmed: Confirmed): Promise<Live>
  discardProcess(key: string): Promise<void>
  enter(counts: Map<string, number>, key: string): void
  leave(counts: Map<string, number>, key: string): void
  forgetProcessAfterAuth(live: Live | undefined): void
  publicError(error: unknown, live: Live | undefined): AppError
}

export class QuotaReads {
  /** The subscription's limits as this definition's processes said them. Memory only. */
  readonly quotaFacts = new QuotaFacts()
  quotaDefinition?: string
  /** When the harness was last asked for its limits, by a request or by its command; one floor for both. */
  private quotaAskedAt?: number
  /** Who said what the Host's own read reported: not a process, so it never goes away with one. */
  private readonly hostQuotaSource = {}
  /** Who said what a read for someone looking reported; its next read replaces it. */
  private readonly lookQuotaSource = {}
  /** A read for someone looking in progress; a second request shares it. */
  private quotaLooking?: Promise<void>
  /** Serializes resetQuota calls on this runtime instance. */
  private quotaResetQueue: Promise<unknown> = Promise.resolve()
  /** When the last read for someone looking started. Memory only: a restarted Host may ask at once. */
  private quotaLookedAt?: number
  /** How the last read for someone looking ended with nothing, for the definition it was made under. Memory only. */
  private quotaLookFailed?: { definitionHash: string; at: string; reason: QuotaReadFailure }
  /**
   * When a read for someone looking was answered with nothing to report outside a turn (no plan limits for this login,
   * or a program without the request), for the definition it was made under. Memory only.
   */
  private quotaLookNone?: { definitionHash: string; at: number }

  /** Resolved command path of an ACP agent whose `initialize` advertised `agentCapabilities.quota`. Memory only. */
  private acpQuotaCommand?: string

  constructor(
    private readonly context: RuntimeContext,
    private readonly host: QuotaReadsHost,
  ) {}

  /** Records whether the resolved command advertised standard ACP `agentCapabilities.quota`. */
  learnAcpQuota(command: string, supported: boolean): void {
    if (supported) this.acpQuotaCommand = command
    else if (this.acpQuotaCommand === command) delete this.acpQuotaCommand
  }

  /** Clears stored ACP quota when `quota/status_update` reports an empty pool list (`pools: []`). */
  clearAcpQuota(): void {
    this.forgetQuota()
  }

  private supportsAcpQuota(): boolean {
    for (const live of this.host.lives.values()) {
      if (live.initialized && !live.wire.stopping && live.capabilities.quota && !live.gateway && live.account === undefined) return true
    }
    return this.acpQuotaCommand !== undefined && resolveCommand(this.context.agent.command) === this.acpQuotaCommand
  }

  /** The subscription's limits as the harness's own program last said them; see `HarnessInfo.quota`. */
  quota(): HarnessQuota | undefined {
    if (this.quotaDefinition === undefined || this.quotaDefinition !== this.host.definitionNow()) return undefined
    return this.quotaFacts.snapshot(this.context.clock())
  }

  /** `source`: the process that said it. Clients hear of it only when what they would be shown changes. */
  noteQuota(source: object, report: QuotaReport | null | undefined): void {
    const definitionHash = this.host.definitionNow()
    if (!report || !definitionHash) return
    // A process running as another account reports that account's limits; its own driver reads them (`turnEnded`).
    if ((source as Partial<Live>).account !== undefined) return
    // Another command, variable or home may be another account.
    if (this.quotaDefinition !== definitionHash) this.quotaFacts.clear()
    this.quotaDefinition = definitionHash
    const shown = (quota: HarnessQuota | undefined) => JSON.stringify(quota && { ...quota, observedAt: '' })
    const now = this.context.clock()
    const before = shown(this.quotaFacts.snapshot(now))
    this.quotaFacts.note(source, report, now)
    delete this.quotaLookFailed
    delete this.quotaLookNone
    const after = this.quotaFacts.snapshot(now)
    // Kept with the sessions, so the last word and its time are there after a restart.
    if (after) this.host.state.quota = { definitionHash, value: after }
    else delete this.host.state.quota
    this.host.writePump.markMeta()
    if (shown(after) !== before) this.host.notify()
  }

  /**
   * Asks the harness for its limits where its profile names a way that runs no turn: a request on `live`, a process that
   * already runs a session, the program's own command, or the Host's own read. At most once in `QUOTA_ASK_FLOOR_MS`, and
   * never on a timer: only as a session opens and as a turn ends. A failure says nothing and is not reported.
   */
  askQuota(live: Live | undefined, turnEnded = false): void {
    const quota = this.context.selection.profile?.quota
    const acpRequest =
      !quota?.request && !quota?.command && live?.capabilities.quota ? { method: QUOTA_STATUS_REQUEST, read: acpQuota } : undefined
    const request = quota?.request ?? acpRequest
    const command = quota?.command
    // The Host's own read (`readQuota`) is asked only as a turn ends, never as a session opens.
    const hostRead = !request && !command && turnEnded ? this.context.limits.readQuota : undefined
    if (!request && !command && !hostRead) return
    if (!live?.initialized || live.wire.stopping || this.host.lives.get(live.key) !== live || this.host.closed) return
    if (live.account !== undefined) return
    // A session on a model service runs without the harness's own login: there is no subscription to ask about.
    const task = this.host.state.tasks[live.key]
    if (task?.acp.route || live.gateway) return
    const now = this.context.clock()
    if (this.quotaAskedAt !== undefined && now - this.quotaAskedAt < QUOTA_ASK_FLOOR_MS) return
    this.quotaAskedAt = now
    if (hostRead) {
      if (!task) return
      const signal = AbortSignal.any([this.host.lifetime.signal, AbortSignal.timeout(QUOTA_ASK_TIMEOUT_MS)])
      void hostRead({ cwd: task.acp.cwd, signal }).then(
        report => {
          if (this.host.closed) return
          if (report === null) this.forgetQuota()
          else this.noteQuota(this.hostQuotaSource, report)
        },
        () => {},
      )
      return
    }
    const asked = request
      ? live.wire
          .request(request.method, {}, QUOTA_ASK_TIMEOUT_MS, this.host.lifetime.signal)
          .then(result => request.read(result, this.context.clock()))
      : readQuotaCommand(this.context.agent, command!, this.context.clock(), {
          signal: this.host.lifetime.signal,
          version: live.agentVersion,
        })
    void asked.then(
      report => {
        if (this.host.closed) return
        if (report === null && (command || acpRequest)) this.forgetQuota()
        else if (report && report !== 'login') this.noteQuota(live, report)
      },
      () => {},
    )
  }

  /**
   * How someone looking can have the limits asked for without a model turn: `request` on a process of the harness (a
   * session's, or one started for it), `command` its own program's command, or `host` the Host's own read. Undefined:
   * none, so they arrive only as its turns run, or never.
   */
  private quotaLookRoute(): 'request' | 'command' | 'host' | undefined {
    const profile = this.context.selection.profile
    if (profile?.wire === 'codex' || (profile?.quota?.request && !profile.quota.request.openOnly)) return 'request'
    if (profile?.quota?.command) return 'command'
    if (!profile?.quota && this.supportsAcpQuota()) return 'request'
    return this.context.limits.readQuota ? 'host' : undefined
  }

  /** See `HarnessInfo.quotaRead`. */
  quotaRead(): HarnessQuotaRead | undefined {
    if (!this.quotaLookRoute()) return this.context.selection.profile?.quota ? { afterTurn: true } : undefined
    const definitionHash = this.host.definitionNow()
    const failed = this.quotaLookFailed?.definitionHash === definitionHash ? this.quotaLookFailed : undefined
    // Asked, and the harness has nothing to say outside a turn: as for one that is never asked.
    const none = !failed && this.quotaLookNone?.definitionHash === definitionHash
    if (!this.quotaLooking && !failed && !none) return undefined
    return {
      ...(this.quotaLooking ? { running: true as const } : {}),
      ...(failed ? { failed: { at: failed.at, reason: failed.reason } } : {}),
      ...(none ? { afterTurn: true as const } : {}),
    }
  }

  /**
   * Someone looks at the limits: they are asked for on the cheapest way that runs no model turn, when what is known is
   * missing or older than `QUOTA_FRESH_MS`. One read at a time, at most one start in `QUOTA_LOOK_FLOOR_MS`
   * (`QUOTA_RETRY_FLOOR_MS` for 重试), within `QUOTA_LOOK_MS`. The Host's own read keeps its own five-minute floor.
   * Never on a timer; a failure is kept as a fixed word, never the program's text.
   */
  refreshQuota(options: { retry?: boolean; before?: () => Promise<void> } = {}): Promise<void> {
    if (this.quotaLooking) return this.quotaLooking
    const route = this.quotaLookRoute()
    if (!route || this.host.closed) return Promise.resolve()
    const now = this.context.clock()
    const known = this.quota()
    if (!options.retry && known && now - Date.parse(known.observedAt) < QUOTA_FRESH_MS) return Promise.resolve()
    const floor = options.retry ? QUOTA_RETRY_FLOOR_MS : QUOTA_LOOK_FLOOR_MS
    if (this.quotaLookedAt !== undefined && now - this.quotaLookedAt < floor) return Promise.resolve()
    const none = this.quotaLookNone
    if (!options.retry && none && none.definitionHash === this.host.definitionNow() && now - none.at < QUOTA_NONE_MS)
      return Promise.resolve()
    // A vendor asked with a key the Host read: no more often than as turns end, whoever asks.
    if (route === 'host' && this.quotaAskedAt !== undefined && now - this.quotaAskedAt < QUOTA_ASK_FLOOR_MS) return Promise.resolve()
    this.quotaLookedAt = now
    const looking = (async () => {
      await this.host.ready()
      const definitionHash = this.host.definitionNow()
      if (!definitionHash) return
      await options.before?.()
      this.host.assertOpen()
      this.quotaAskedAt = this.context.clock()
      this.host.notify()
      const signal = AbortSignal.any([this.host.lifetime.signal, AbortSignal.timeout(this.quotaLookMs())])
      let report: QuotaReport | null | undefined
      let reason: QuotaReadFailure = 'failed'
      try {
        const outcome = await this.lookForQuota(route, definitionHash, signal)
        if (outcome === 'login') reason = 'login'
        else report = outcome
      } catch (error) {
        if (error instanceof RpcError && error.code === RPC.authRequired) reason = 'login'
        // A program without the request has nothing to say outside a turn: not a failure.
        else if (route === 'request' && error instanceof RpcError && error.code === RPC.methodNotFound) report = null
      }
      if (this.host.closed || this.host.definitionNow() !== definitionHash) return
      if (report) return this.noteQuota(this.lookQuotaSource, report)
      if (report === null && (route === 'request' || route === 'command')) {
        if (route === 'command' || !this.context.selection.profile?.quota) this.forgetQuota()
        delete this.quotaLookFailed
        this.quotaLookNone = { definitionHash, at: this.context.clock() }
        return
      }
      if (report === null && route === 'host') {
        this.forgetQuota()
        reason = 'no-key'
      }
      this.quotaLookFailed = { definitionHash, at: this.host.now(), reason }
    })()
      .catch(() => {})
      .finally(() => {
        if (this.quotaLooking === looking) this.quotaLooking = undefined
        this.host.notify()
      })
    this.quotaLooking = looking
    return looking
  }

  private quotaLookMs(): number {
    return Math.min(QUOTA_LOOK_MS, this.context.limits.requestTimeoutMs)
  }

  enqueueQuotaReset(input: {
    idempotencyKey: string
    before?: () => Promise<void>
  }): Promise<{ outcome: QuotaResetOutcome; quota?: HarnessQuota }> {
    const run = this.quotaResetQueue.then(() => this.performQuotaReset(input))
    this.quotaResetQueue = run.then(
      () => {},
      () => {},
    )
    return run
  }

  private async performQuotaReset(input: {
    idempotencyKey: string
    before?: () => Promise<void>
  }): Promise<{ outcome: QuotaResetOutcome; quota?: HarnessQuota }> {
    await this.host.ready()
    const definitionHash = this.host.definitionNow(true)
    if (!definitionHash || this.host.closed) throw new AppError(409, 'harness-unavailable', 'Harness 当前不可用')
    await input.before?.()
    this.host.assertOpen()
    if (this.host.definitionNow(true) !== definitionHash) throw new AppError(409, 'harness-unavailable', 'Harness 当前不可用')
    if (this.context.agent.accountDirectory !== undefined) accountEnvironment(this.context.agent)
    const signal = AbortSignal.any([this.host.lifetime.signal, AbortSignal.timeout(this.quotaLookMs())])
    const deadline = Date.now() + this.quotaLookMs()
    const ask = async (live: Live): Promise<unknown> => {
      const left = deadline - Date.now()
      if (left <= 0) throw new RequestTimeout(QUOTA_RESET_METHOD)
      return live.wire.request(QUOTA_RESET_METHOD, { idempotencyKey: input.idempotencyKey }, left, signal)
    }
    const isTimeout = (error: unknown): boolean =>
      error instanceof RequestTimeout
      || (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError'))
      || (error instanceof RpcError && error.code === RPC.cancelled && signal.aborted)
    let rawAnswer: unknown
    let askedLive: Live | undefined
    try {
      const running = [...this.host.lives.values()].find(
        live =>
          live.initialized
          && !live.wire.stopping
          && !live.gateway
          && live.account === undefined
          && this.host.state.tasks[live.key]?.acp.route === undefined,
      )
      if (running) {
        askedLive = running
        rawAnswer = await ask(running)
      } else {
        const key = `quota-reset-${randomUUID()}`
        const cwd = await makeTemporaryDirectory(this.context, 'quota-')
        try {
          const launch = this.host.currentLaunch(await projectConfig(this.context, cwd))
          if (launch.definitionHash !== definitionHash) throw new AppError(409, 'harness-unavailable', 'Harness 当前不可用')
          const live = await this.host.ensureProcess(key, cwd, confirmedLaunch(launch))
          askedLive = live
          this.host.enter(this.host.holds, key)
          try {
            rawAnswer = await ask(live)
          } finally {
            this.host.leave(this.host.holds, key)
          }
        } finally {
          await this.host.discardProcess(key)
          await removeTemporaryDirectory(this.context, cwd).catch(() => {})
        }
      }
    } catch (error) {
      if (this.host.closed || this.host.lifetime.signal.aborted) throw new AppError(503, 'runtime-closed', '运行节点已关闭')
      if (isTimeout(error)) throw new AppError(504, 'agent-timeout', 'Harness 重置额度超时，请稍后重试')
      if (error instanceof RpcError) {
        if (error.code === RPC.authRequired) {
          this.host.forgetProcessAfterAuth(askedLive)
          throw new AppError(409, 'agent-auth-required', 'Harness 尚未登录，请先登录后重试')
        }
        if (error.code === RPC.methodNotFound) {
          throw new AppError(501, 'quota-reset-unsupported', '当前版本的 Harness 不支持重置额度')
        }
      }
      throw this.host.publicError(error, askedLive)
    }
    const parsed = z.object({ outcome: z.enum(QUOTA_RESET_OUTCOMES), report: quotaReport.optional() }).safeParse(rawAnswer)
    if (!parsed.success) throw new AppError(502, 'agent-protocol', `${this.context.agent.name} 返回了无效的额度重置结果`)
    const { outcome, report } = parsed.data
    if (report && !this.host.closed && this.host.definitionNow() === definitionHash) {
      if (outcome === 'reset' || outcome === 'already-redeemed') this.quotaFacts.clear()
      this.noteQuota(this.lookQuotaSource, report as QuotaReport)
    } else if (!report && (outcome === 'reset' || outcome === 'already-redeemed')) {
      void this.refreshQuota({ retry: true }).catch(() => {})
    }
    const quota = this.quota()
    return { outcome, ...(quota ? { quota } : {}) }
  }

  /**
   * One read for someone looking. `undefined`: it did not finish; `null`: nothing to report (the Host's read: no key it
   * may use; a request or command: no plan limits apply to this login); `'login'`: a command refused for want of login.
   */
  private async lookForQuota(
    route: 'request' | 'command' | 'host',
    definitionHash: string,
    signal: AbortSignal,
  ): Promise<QuotaCommandOutcome> {
    if (this.context.agent.accountDirectory !== undefined) accountEnvironment(this.context.agent)
    const quota = this.context.selection.profile?.quota
    if (route === 'host') return this.context.limits.readQuota!({ signal })
    if (route === 'command') {
      const running = [...this.host.lives.values()].find(live => live.initialized && !live.wire.stopping && live.agentVersion)
      const presetCommand = this.context.selection.preset?.command
      const located = presetCommand ? locateProgram(presetCommand) : undefined
      const version = running?.agentVersion ?? (located ? knownVersion(this.context.agent, located)?.version : undefined)
      return readQuotaCommand(this.context.agent, quota!.command!, this.context.clock(), {
        signal,
        ...(version ? { version } : {}),
      })
    }
    const codex = this.context.selection.profile?.wire === 'codex'
    const requestSpec = codex ? undefined : (quota?.request ?? { method: QUOTA_STATUS_REQUEST, read: acpQuota })
    const method = codex ? QUOTA_READ_METHOD : requestSpec!.method
    const read = (answer: unknown): QuotaReport | null | undefined => {
      if (!codex) return requestSpec!.read(answer, this.context.clock())
      const parsed = quotaReport.safeParse(answer)
      return parsed.success ? (parsed.data as QuotaReport) : undefined
    }
    const deadline = Date.now() + this.quotaLookMs()
    const ask = async (live: Live, params: Record<string, unknown> = {}) => {
      const left = deadline - Date.now()
      if (left <= 0) throw new RequestTimeout(method)
      return read(await live.wire.request(method, params, left, signal))
    }
    // A process already running on the harness's own login answers for the same account; one on a model service not.
    const running = [...this.host.lives.values()].find(
      live =>
        live.initialized
        && !live.wire.stopping
        && !live.gateway
        && live.account === undefined
        && this.host.state.tasks[live.key]?.acp.route === undefined,
    )
    if (running) return ask(running)
    const key = `quota-${randomUUID()}`
    const cwd = await makeTemporaryDirectory(this.context, 'quota-')
    let asked: Live | undefined
    try {
      const launch = this.host.currentLaunch(await projectConfig(this.context, cwd))
      if (launch.definitionHash !== definitionHash) return undefined
      asked = await this.host.ensureProcess(key, cwd, confirmedLaunch(launch))
      this.host.enter(this.host.holds, key)
      try {
        return await ask(asked, method === QUOTA_READ_METHOD ? { last: true } : {})
      } finally {
        this.host.leave(this.host.holds, key)
      }
    } finally {
      const discard = async () => {
        await this.host.discardProcess(key)
        await removeTemporaryDirectory(this.context, cwd).catch(() => {})
      }
      // One that is leaving by itself (Claude) keeps nobody waiting; a Host that closes meanwhile stops it like any other.
      if (asked?.wire.stopping) void asked.wire.exited.then(discard)
      else await discard()
    }
  }

  /** Nothing more to report from the Host's own read: what was shown of it (and kept from before a restart) goes. */
  private forgetQuota(): void {
    if (!this.host.state.quota && !this.quotaFacts.snapshot(this.context.clock())) return
    this.quotaFacts.clear()
    delete this.host.state.quota
    this.host.writePump.markMeta()
    this.host.notify()
  }
}

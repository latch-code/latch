import type { OwnTurnCause } from '@latch-code/protocol'
import {
  ACP_V2_VERSION,
  FORK_METHOD,
  BACKGROUND_UPDATE,
  MESSAGE_REPLACED_UPDATE,
  RPC,
  RpcError,
  SET_TITLE_METHOD,
  STEER_METHOD,
  type RpcId,
} from '../protocol.ts'
import { ELICITATION_METHOD } from '../questions.ts'
import { AcpV2Adapter, offersProtocolV2, toV2InitializeParams } from './acp-v2.ts'
import type { AcpDialect, AcpDialectFactory, Asker, DialectSupport } from './dialect.ts'
import { OwnWork } from './own-work.ts'
import { AgentProcess, ConnectionClosed, ConnectionStopping, isRecord, RequestTimeout, type ExitInfo, type SpawnSpec } from './process.ts'
import { ForkRefused, type AgentWire, type PromptContext, type WireHandlers } from './types.ts'

export interface AcpWireOptions {
  /** What the harness does by methods of its own (`HarnessProfile.dialect`). */
  dialect?: AcpDialectFactory | undefined
  /** Whether a call it asks about on the session is a subagent's (`HarnessProfile.readProjectedChild`). */
  ofSubagent?: ((toolCall: Record<string, unknown>) => boolean) | undefined
  /** `HarnessProfile.notSignedIn`. */
  notSignedIn?: ((error: RpcError) => boolean | undefined) | undefined
  /** An unattended run of Latch's began the session the process is for. */
  unattended?: boolean | undefined
}

interface Pending {
  onResult?: (result: unknown) => void
  /** The session of a `session/prompt`. */
  prompt?: string
  /** What the answer makes of the turn, where the harness runs the prompt's command by a request of its own. */
  read?(answer: unknown): unknown
  resolve(value: unknown): void
  reject(error: Error): void
  cleanup(): void
}

/** How long a stop waits for `beforeStop`. */
const BEFORE_STOP_MS = 3000
/** How long an agent whose own turn does not end has to stop by itself once it is told to. */
const ABANDON_MS = 2000
/** How long a session may take to open while its history still arrives. */
const LOAD_LIMIT_MS = 10 * 60_000
let loadLimitMs = LOAD_LIMIT_MS

/** Tests only: that limit (`undefined` restores the default). */
export function setLoadLimit(next: number | undefined): void {
  loadLimitMs = next ?? LOAD_LIMIT_MS
}
/** What a dialect keeps back of the time to add text, so that its answer still counts. */
const STEER_MARGIN_MS = 500
/** Requests that say a session is Latch's to run. A harness's turns on any other, a subagent's, are not Latch's to stop. */
const OPENS: ReadonlySet<string> = new Set(['session/load', 'session/resume', 'session/prompt'])
/** What an agent asks the person with, and what it is answered when nobody is asked. */
const ASKS: ReadonlyMap<string, unknown> = new Map<string, unknown>([
  ['session/request_permission', { outcome: { outcome: 'cancelled' } }],
  [ELICITATION_METHOD, { action: 'cancel' }],
])

function rpcError(error: unknown): { code: number; message: string; data?: unknown } {
  if (error instanceof RpcError)
    return { code: error.code, message: error.message, ...(error.data === undefined ? {} : { data: error.data }) }
  return { code: RPC.internal, message: 'Internal error' }
}

/**
 * `MESSAGE_REPLACED_UPDATE` and the notification `BACKGROUND_UPDATE` are what Latch's own reading makes of an agent's
 * words, and no word of an agent itself.
 */
const saysForLatch = (method: string, params: unknown) =>
  method === BACKGROUND_UPDATE || (isRecord(params) && isRecord(params.update) && params.update.sessionUpdate === MESSAGE_REPLACED_UPDATE)

const WORK_STOP_MS = 10_000

/** One agent process speaking newline-delimited JSON-RPC 2.0 over stdio: ACP, or the app-server Codex lists models with. */
export class AcpWire implements AgentWire {
  readonly exited: Promise<ExitInfo>
  private readonly process: AgentProcess
  private nextId = 0
  private readonly pending = new Map<RpcId, Pending>()
  private readonly withdrawnIds = new Set<RpcId>()
  /** The sessions whose history is being replayed, each with what gives its request the whole time again. */
  private readonly loads = new Map<string, () => void>()
  private v2?: AcpV2Adapter
  private readonly own: OwnWork
  private readonly sessions = new Set<string>()
  private readonly dialect?: AcpDialect
  private support: DialectSupport = {}
  /** The agent announced ACP's `session/fork`, which copies a session's whole record. */
  private standardFork = false
  /** The agent announced ACP's `session/set_title`. */
  private standardRename = false
  beforeStop?: ((send: (method: string, params: unknown) => Promise<unknown>) => Promise<void>) | undefined
  /** A graceful stop running `beforeStop`: nothing else is taken meanwhile. */
  private draining?: Promise<ExitInfo>

  private constructor(
    spec: SpawnSpec,
    private readonly handlers: WireHandlers,
    private readonly options: AcpWireOptions,
  ) {
    this.own = new OwnWork(
      async (sessionId, turn) => (await handlers.ownTurn?.(sessionId, turn)) ?? false,
      sessionId => this.write('session/cancel', this.cancelling({ sessionId })),
      () => void this.process.stop('kill', ABANDON_MS),
    )
    this.dialect = options.dialect?.({
      request: (method, params, timeoutMs) => this.send(method, params, timeoutMs, undefined, undefined, true),
      notify: (method, params) => this.write(method, params),
      report: (method, params, ofTurn) => {
        if (!this.own.hides(method, params)) handlers.notification(method, params, ofTurn)
      },
      beginTurn: (sessionId, cause, begins) => this.beginTurn(sessionId, cause, begins?.asked),
      endTurn: (sessionId, result) => this.own.end(sessionId, result instanceof RpcError ? this.known(result) : result),
      endPrompt: (sessionId, result) => this.endPrompt(sessionId, result),
      quit: () => void this.stop('stop', ABANDON_MS),
      unattended: options.unattended === true,
    })
    this.process = AgentProcess.spawn(spec, {
      record: message => this.onMessage(message),
      closed: info => this.onClosed(info),
    })
    this.exited = this.process.exited
  }

  /** Throws only for invalid arguments; launch failures such as ENOENT arrive as an exit with `reason: 'spawn'`. */
  static spawn(spec: SpawnSpec, handlers: WireHandlers, options: AcpWireOptions = {}): AcpWire {
    return new AcpWire(spec, handlers, options)
  }

  get closed(): boolean {
    return this.process.closed
  }
  get stopping(): boolean {
    return this.draining !== undefined || this.process.stopping
  }
  get hasUnansweredCancel(): boolean {
    return this.withdrawnIds.size > 0
  }
  get hasRunningExecution(): boolean {
    return this.own.running || this.v2?.hasRunningExecution === true || this.dialect?.working === true
  }
  hasActiveSubagent(sessionId?: string): boolean {
    return sessionId !== undefined && this.dialect?.activeSubagent?.(sessionId) === true
  }
  get steers(): 'text' | 'attachments' | undefined {
    return this.dialect?.steer && this.support.steer ? (this.support.steerAttachments ? 'attachments' : 'text') : undefined
  }
  get steerCommands(): ReadonlySet<string> | undefined {
    return this.steers ? this.dialect?.steerCommands : undefined
  }
  get forks(): true | undefined {
    return (this.dialect?.fork && this.support.fork) || this.standardFork || undefined
  }
  private get ownRename(): boolean {
    return this.dialect?.rename !== undefined && this.support.rename === true
  }
  get renames(): true | undefined {
    return this.ownRename || this.standardRename || undefined
  }

  /** A timeout or an aborted `signal` withdraws the request with `$/cancel_request`; a late reply is dropped. */
  request(
    method: string,
    params: unknown,
    timeoutMs?: number,
    signal?: AbortSignal,
    onResult?: (result: unknown) => void,
    context?: PromptContext,
  ): Promise<unknown> {
    // Once stdin ends the line would be dropped silently and the caller would wait for the exit instead.
    if (!this.process.exit && this.stopping) return Promise.reject(new ConnectionStopping())
    if (OPENS.has(method) && isRecord(params) && typeof params.sessionId === 'string') this.sessions.add(params.sessionId)
    if (method === 'initialize') return this.initialize(params, timeoutMs, signal, onResult)
    if (method === STEER_METHOD && this.steers) return this.steer(params, timeoutMs, onResult, context?.steerDelivery)
    if (method === FORK_METHOD && this.forks && isRecord(params)) return this.fork(params, timeoutMs, signal)
    if (method === SET_TITLE_METHOD && this.ownRename && isRecord(params))
      return this.dialect!.rename!(String(params.sessionId), String(params.title), timeoutMs)
    if (method === 'session/prompt' && isRecord(params) && this.own.has(String(params.sessionId)))
      return this.promptAfter(String(params.sessionId), params, timeoutMs, signal, onResult)
    const answered = this.forward(method, params, timeoutMs, signal, onResult)
    if (!this.dialect?.taken || method === 'session/prompt') return answered
    return answered.then(answer => this.dialect!.taken!(method, params, answer))
  }

  /** A prompt for a session where a turn that Latch did not take still ends. */
  private async promptAfter(
    sessionId: string,
    params: unknown,
    timeoutMs?: number,
    signal?: AbortSignal,
    onResult?: (result: unknown) => void,
  ): Promise<unknown> {
    if (await this.own.over(sessionId, signal)) return this.forward('session/prompt', params, timeoutMs, signal, onResult)
    const result = { stopReason: 'cancelled' }
    this.deliverResult(onResult, result)
    return result
  }

  /** Whether a turn may begin on the session without a prompt. */
  private idle(sessionId: string): boolean {
    // What the harness does before it reads a prompt that is already on its way is shown in the prompt's turn.
    return this.sessions.has(sessionId) && ![...this.pending.values()].some(entry => entry.prompt === sessionId)
  }

  private beginTurn(sessionId: string, cause: OwnTurnCause, asked?: true): Promise<boolean> {
    return this.idle(sessionId) ? this.own.begin(sessionId, cause, asked) : Promise.resolve(false)
  }

  /** An addition the harness takes in its own way, answered as `STEER_METHOD` is. */
  private async steer(
    params: unknown,
    timeoutMs = 10_000,
    onResult?: (result: unknown) => void,
    delivery?: PromptContext['steerDelivery'],
  ): Promise<unknown> {
    if (!isRecord(params) || typeof params.sessionId !== 'string' || !Array.isArray(params.prompt)) return { outcome: 'failed' }
    const { sessionId, prompt } = params
    const deadline = Math.max(1, timeoutMs - STEER_MARGIN_MS)
    const result = { outcome: await this.dialect!.steer!({ sessionId, prompt, timeoutMs: deadline, ...(delivery ? { delivery } : {}) }) }
    this.deliverResult(onResult, result)
    return result
  }

  /** Whatever keeps the agent from forking its record there leaves the fork to the text record, except a missing login. */
  private async fork(params: Record<string, unknown>, timeoutMs?: number, signal?: AbortSignal): Promise<unknown> {
    try {
      if (this.dialect?.fork && this.support.fork) return await this.dialect.fork(params, timeoutMs)
      if (params.whole !== true) throw new ForkRefused('它只能从会话末尾分叉')
      const { sessionId, cwd, mcpServers, additionalDirectories } = params
      const from = { sessionId, cwd, mcpServers, ...(additionalDirectories === undefined ? {} : { additionalDirectories }) }
      return await this.forward('session/fork', from, timeoutMs, signal)
    } catch (error) {
      if (error instanceof RpcError && error.code !== RPC.authRequired && error.code !== RPC.cancelled) throw new ForkRefused(error.message)
      throw error
    }
  }

  private forward(
    method: string,
    params: unknown,
    timeoutMs?: number,
    signal?: AbortSignal,
    onResult?: (result: unknown) => void,
  ): Promise<unknown> {
    if (!this.v2) return this.send(method, params, timeoutMs, signal, onResult)
    if (method === 'session/prompt' || method === STEER_METHOD) {
      const turn = this.v2.prompt(
        method,
        params,
        (wireMethod, wireParams, wireTimeout, wireSignal) => this.send(wireMethod, wireParams, wireTimeout, wireSignal),
        timeoutMs,
        signal,
      )
      const ended = () => {
        if (method === 'session/prompt' && isRecord(params)) this.promptEnded(String(params.sessionId))
      }
      turn.then(ended, ended)
      return turn.then(result => {
        this.deliverResult(onResult, result)
        return result
      })
    }
    const translated = this.v2.translateOutbound(method, params)
    return this.send(translated.method, translated.params, timeoutMs, signal).then(raw => {
      const result = this.v2 ? this.v2.translateResponse(translated.method, raw) : raw
      this.deliverResult(onResult, result)
      return result
    })
  }

  private async learn(initialized: unknown): Promise<void> {
    if (!isRecord(initialized)) return
    const capabilities = isRecord(initialized.agentCapabilities) ? initialized.agentCapabilities.sessionCapabilities : undefined
    this.standardFork = isRecord(capabilities) && isRecord(capabilities.fork)
    this.standardRename = isRecord(capabilities) && isRecord(capabilities.title)
    if (this.dialect) this.support = await this.dialect.support(initialized)
  }

  private speaksV2(): AcpV2Adapter {
    this.v2 = new AcpV2Adapter(this.own, (method, params) => this.write(method, params))
    return this.v2
  }

  private deliverResult(onResult: ((result: unknown) => void) | undefined, result: unknown): void {
    if (!onResult) return
    try {
      onResult(result)
    } catch {
      this.process.noise++
    }
  }

  private promptEnded(sessionId: string): void {
    try {
      this.dialect?.ended?.(sessionId)
    } catch {
      this.process.noise++
    }
  }

  private async initialize(
    asked: unknown,
    timeoutMs?: number,
    signal?: AbortSignal,
    onResult?: (result: unknown) => void,
  ): Promise<unknown> {
    const params = (isRecord(asked) && this.dialect?.initialize?.(asked)) || asked
    const deadline = timeoutMs ? Date.now() + timeoutMs : undefined
    try {
      const raw = await this.send('initialize', params, timeoutMs, signal)
      const result = isRecord(raw) && raw.protocolVersion === ACP_V2_VERSION ? this.speaksV2().translateResponse('initialize', raw) : raw
      await this.learn(result)
      this.deliverResult(onResult, result)
      return result
    } catch (error) {
      if (!offersProtocolV2(error)) throw error
      const remaining = deadline !== undefined ? Math.max(1, deadline - Date.now()) : undefined
      const v2Raw = await this.send('initialize', toV2InitializeParams(params), remaining, signal)
      const result = this.speaksV2().translateResponse('initialize', v2Raw)
      await this.learn(result)
      this.deliverResult(onResult, result)
      return result
    }
  }

  private send(
    method: string,
    params: unknown,
    timeoutMs?: number,
    signal?: AbortSignal,
    onResult?: (result: unknown) => void,
    dialects = false,
  ): Promise<unknown> {
    const exit = this.process.exit
    if (exit) return Promise.reject(new ConnectionClosed(exit))
    if (this.process.stopping) return Promise.reject(new ConnectionStopping())
    if (signal?.aborted) return Promise.reject(new RpcError(RPC.cancelled, 'Request cancelled'))
    // A v2 agent answers a prompt before its turn is over, so its turns are followed in `forward`.
    const prompt = method === 'session/prompt' && !dialects && !this.v2 && isRecord(params) ? String(params.sessionId) : undefined
    let sent = { method, params }
    let read: Pending['read']
    if (prompt !== undefined) {
      try {
        const own = this.dialect?.command?.(params as Record<string, unknown>)
        if (own) [sent, read] = [{ method: own.method, params: own.params }, answer => own.result(answer)]
        else sent = { method, params: this.dialect?.prompt?.(params as Record<string, unknown>) ?? params }
      } catch (error) {
        return Promise.reject(error)
      }
    }
    // Its time is for silence: the history of a long session takes as long as it takes.
    const replays = method === 'session/load' || (method === 'session/resume' && isRecord(params) && params.replayFrom !== undefined)
    const loading = replays && isRecord(params) ? String(params.sessionId) : undefined
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined
      let limit: NodeJS.Timeout | undefined
      const withdraw = (error: Error): void => {
        if (!this.pending.delete(id)) return
        cleanup()
        this.write('$/cancel_request', { requestId: id })
        reject(error)
      }
      const onAbort = (): void => {
        this.withdrawnIds.add(id)
        withdraw(new RpcError(RPC.cancelled, 'Request cancelled'))
      }
      const cleanup = (): void => {
        clearTimeout(timer)
        clearTimeout(limit)
        if (loading !== undefined) this.loads.delete(loading)
        signal?.removeEventListener('abort', onAbort)
        if (prompt !== undefined) this.promptEnded(prompt)
      }
      if (timeoutMs) {
        const silence = (timer = setTimeout(() => withdraw(new RequestTimeout(method)), timeoutMs).unref())
        if (loading !== undefined) {
          this.loads.set(loading, () => void silence.refresh())
          limit = setTimeout(() => withdraw(new RequestTimeout(method, loadLimitMs)), loadLimitMs).unref()
        }
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.pending.set(id, {
        resolve,
        reject,
        cleanup,
        ...(onResult ? { onResult } : {}),
        ...(prompt === undefined ? {} : { prompt }),
        ...(read ? { read } : {}),
      })
      this.process.write({ jsonrpc: '2.0', id, ...sent })
    })
  }

  noteCommands(): void {
    void this.process.noteStrays()
  }

  async stopBackground(sessionId: string, workId: string): Promise<void> {
    const cancel = this.v2?.cancelWork(sessionId, workId)
    if (cancel) await this.send(cancel.method, cancel.params, WORK_STOP_MS)
    else if (this.dialect?.stopWork) await this.dialect.stopWork(sessionId, workId)
    else throw new Error('it cannot be stopped alone')
  }

  notify(method: string, params: unknown): void {
    if (method !== 'session/cancel' || !isRecord(params)) return this.write(method, params)
    const sessionId = String(params.sessionId)
    if (this.dialect?.stopSubagent?.(sessionId)) return
    this.own.withdraw(sessionId)
    this.write(method, this.cancelling(params))
    try {
      this.dialect?.cancelled?.(sessionId)
    } catch {
      this.process.noise++
    }
  }

  private cancelling(params: Record<string, unknown>): Record<string, unknown> {
    try {
      return this.dialect?.cancel?.(params) ?? params
    } catch {
      this.process.noise++
      return params
    }
  }

  private write(method: string, params: unknown): void {
    this.process.write({ jsonrpc: '2.0', method, params })
  }

  stop(reason: 'stop' | 'kill', graceMs: number, cause?: string): Promise<ExitInfo> {
    if (reason === 'stop' && this.draining) return this.draining
    const hook = this.beforeStop
    this.beforeStop = undefined
    if (!hook || reason !== 'stop' || this.process.exit || this.process.stopping) return this.process.stop(reason, graceMs, cause)
    const draining = (async () => {
      let timer: NodeJS.Timeout | undefined
      await Promise.race([
        hook((method, params) => this.send(method, params, BEFORE_STOP_MS)).catch(() => {}),
        new Promise(resolve => {
          timer = setTimeout(resolve, BEFORE_STOP_MS)
          timer.unref()
        }),
      ])
      clearTimeout(timer)
      return this.process.stop(reason, graceMs, cause)
    })()
    this.draining = draining
    return draining
  }

  /** Lines the agent wrote to stdout that were not handled as a message of the protocol. */
  get noise(): number {
    return this.process.noise
  }

  stderrTail(limit?: number): string {
    return this.process.stderrTail(limit)
  }

  private goesOn(sessionId: string, result: unknown): Promise<unknown> | undefined {
    try {
      return this.dialect?.goesOn?.(sessionId, result)
    } catch {
      this.process.noise++
      return undefined
    }
  }

  /** A dialect that fails on a notification does not keep it from the runtime. */
  private observe(method: string, params: unknown): boolean {
    try {
      return this.dialect?.observe?.(method, params) === true
    } catch {
      this.process.noise++
      return false
    }
  }

  private passOn(method: string, params: unknown, id: RpcId): Promise<unknown> {
    if (this.v2) {
      const inbound = this.v2.translateInboundRequest(method, params, id)
      return this.handlers.request(inbound.method, inbound.params, id)
    }
    if (!ASKS.has(method) || !isRecord(params)) return this.handlers.request(method, params, id)
    const asker = this.dialect?.asker?.(method, params)
    return asker instanceof Promise ? asker.then(known => this.ask(method, params, id, known)) : this.ask(method, params, id, asker)
  }

  private ask(method: string, params: Record<string, unknown>, id: RpcId, asker: Asker | undefined): Promise<unknown> {
    const sessionId = String(params.sessionId)
    const call = isRecord(params.toolCall) ? params.toolCall : undefined
    const asked = {
      ...params,
      ...(asker ? { sessionId: asker.sessionId } : {}),
      ...(call && asker?.toolCallId !== undefined ? { toolCall: { ...call, toolCallId: asker.toolCallId } } : {}),
    }
    const ask = () => this.handlers.request(method, asked, id)
    if (!this.idle(sessionId)) return ask()
    const subagent = asker !== undefined || (call !== undefined && this.options.ofSubagent?.(call) === true)
    return this.own.asking(sessionId, params, { ask, nobody: ASKS.get(method), subagent })
  }

  private answered(method: string, params: unknown): void {
    try {
      this.dialect?.answered?.(method, params)
    } catch {
      this.process.noise++
    }
  }

  private onMessage(message: Record<string, unknown>): void {
    const id = message.id
    // Request IDs from the two directions overlap, so the presence of `method` decides the direction.
    if (typeof message.method === 'string') {
      const method = message.method
      if (id === undefined || id === null) {
        if (this.loads.size && method === 'session/update' && isRecord(message.params)) this.loads.get(String(message.params.sessionId))?.()
        if (this.observe(method, message.params) || saysForLatch(method, message.params)) return
        try {
          const said = this.v2?.translateInboundNotification(method, message.params) ?? [{ method, params: message.params }]
          for (const item of said) {
            if (this.own.hides(item.method, item.params)) continue
            this.handlers.notification(item.method, item.params)
            this.own.heard(item.method, item.params)
          }
        } catch {
          this.process.noise++
        }
        return
      }
      if (typeof id !== 'string' && typeof id !== 'number') {
        this.process.noise++
        return
      }
      let reply: Promise<unknown>
      try {
        reply = this.dialect?.answer?.(method, message.params) ?? this.passOn(method, message.params, id)
      } catch (error) {
        reply = Promise.reject(error)
      }
      const write = (answer: { result: unknown } | { error: unknown }) => {
        this.process.write({ jsonrpc: '2.0', id, ...answer })
        this.answered(method, message.params)
      }
      reply.then(
        result => write({ result: result ?? {} }),
        error => write({ error: rpcError(error) }),
      )
      return
    }
    if (typeof id !== 'string' && typeof id !== 'number') {
      this.process.noise++
      return
    }
    this.withdrawnIds.delete(id)
    const { prompt, read } = this.pending.get(id) ?? {}
    let answer = message
    if (read && message.result !== undefined) {
      try {
        answer = { result: read(message.result) }
      } catch (error) {
        answer = { error: rpcError(error) }
      }
    }
    const rest = prompt !== undefined && answer.result !== undefined ? this.goesOn(prompt, answer.result) : undefined
    if (rest === undefined) return this.settle(id, answer)
    rest.then(
      result => this.settle(id, { result }),
      error => this.settle(id, { error: rpcError(error) }),
    )
  }

  private endPrompt(sessionId: string, result: unknown): void {
    const [id] = [...this.pending].find(([, entry]) => entry.prompt === sessionId) ?? []
    if (id !== undefined) this.settle(id, result instanceof Error ? { error: rpcError(result) } : { result })
  }

  /** The error by the code ACP has for it, where the harness gives a missing login another, or gives its code to others. */
  private known(error: RpcError): RpcError {
    const { code, message, data } = error
    const signedOut = this.options.notSignedIn?.(error)
    if (signedOut) return new RpcError(RPC.authRequired, message, data)
    return signedOut === false && code === RPC.authRequired ? new RpcError(RPC.internal, message, data) : error
  }

  private settle(id: RpcId, message: Record<string, unknown>): void {
    const entry = this.pending.get(id)
    if (!entry) return
    this.pending.delete(id)
    entry.cleanup()
    if (isRecord(message.error)) {
      const { data } = message.error
      const text = typeof message.error.message === 'string' ? message.error.message : 'Agent error'
      const code = typeof message.error.code === 'number' ? message.error.code : RPC.internal
      entry.reject(this.known(new RpcError(code, text.slice(0, 4000), data)))
    } else if (message.result === undefined) {
      // JSON-RPC 2.0 requires one of the two. The agent has answered this ID and sends no second reply, so the request
      // ends here as failed and its outcome unknown, rather than as a success with no result or a wait without end.
      this.process.noise++
      entry.reject(new RpcError(RPC.internal, 'Agent sent a response with neither a result nor an error'))
    } else {
      try {
        entry.onResult?.(message.result)
      } catch {
        this.process.noise++
      }
      entry.resolve(message.result)
    }
  }

  private onClosed(info: ExitInfo): void {
    const closed = new ConnectionClosed(info)
    this.v2?.close(closed)
    this.own.close(closed)
    for (const entry of this.pending.values()) {
      entry.cleanup()
      entry.reject(closed)
    }
    this.pending.clear()
    this.withdrawnIds.clear()
    this.handlers.exit(info)
  }
}

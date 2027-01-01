/**
 * Dual-stack adapter for ACP v2 (`protocolVersion: 2`) over `AcpWire`.
 *
 * Latch's runtime speaks ACP v1 internally. When an agent negotiates `protocolVersion: 2` (either by rejecting v1
 * `initialize` with `-32022` `Unsupported protocol version` listing `2` in `supported`, or by answering `initialize`
 * with `protocolVersion: 2`), `AcpWire` attaches an `AcpV2Adapter` that translates v2 requests, responses and
 * notifications in both directions without touching v1 connections.
 */
import { createHash, type Hash } from 'node:crypto'
import { blockText } from '../mapping.ts'
import { BACKGROUND_LIMIT } from '@latch-code/protocol'
import { BACKGROUND_UPDATE, contentBlock, MESSAGE_REPLACED_UPDATE, RPC, RpcError, STEER_METHOD, type RpcId } from '../protocol.ts'
import { remember, V2Tools } from './acp-v2-tools.ts'
import type { OwnWork } from './own-work.ts'
import { isRecord } from './process.ts'

export const ACP_V2_VERSION = 2

/** Whether an `initialize` error is ACP's `-32022` (`Unsupported protocol version`) offering version 2. */
export function offersProtocolV2(error: unknown): boolean {
  if (!(error instanceof RpcError) || error.code !== RPC.unsupportedVersion || !isRecord(error.data)) return false
  const supported = error.data.supported
  return Array.isArray(supported) && supported.includes(ACP_V2_VERSION)
}

/** Converts Latch's v1 `initialize` parameters into an ACP v2 `InitializeRequest`. */
export function toV2InitializeParams(v1Params: unknown): Record<string, unknown> {
  const params = isRecord(v1Params) ? v1Params : {}
  const clientInfo = isRecord(params.clientInfo) ? params.clientInfo : { name: 'latch', title: 'Latch', version: '0.1.0' }
  const clientCaps = isRecord(params.clientCapabilities) ? params.clientCapabilities : {}
  const auth = isRecord(clientCaps.auth) && clientCaps.auth.terminal ? { terminal: {} } : undefined
  const elicitation = isRecord(clientCaps.elicitation) ? clientCaps.elicitation : undefined
  return {
    protocolVersion: ACP_V2_VERSION,
    info: clientInfo,
    capabilities: {
      ...(auth ? { auth } : {}),
      ...(elicitation ? { elicitation } : {}),
    },
  }
}

/** `value` with what v2 calls `from` under the name `to` that the v1 schemas read. */
function renamed(value: unknown, from: string, to: string): unknown {
  if (!isRecord(value) || typeof value[from] !== 'string' || typeof value[to] === 'string') return value
  const { [from]: id, ...rest } = value
  return { [to]: id, ...rest }
}

/** v2 `SessionConfigOption`s, whose IDs and groups the v1 schemas read as `id` and `group`. */
function normalizeConfigOptions(options: unknown): unknown {
  if (!Array.isArray(options)) return options
  return options.map(entry => {
    const option = renamed(entry, 'configId', 'id')
    if (!isRecord(option) || !Array.isArray(option.options)) return option
    return { ...option, options: option.options.map(value => renamed(value, 'groupId', 'group')) }
  })
}

/** Only what a person runs with a slash: v2 lists other kinds beside those, and none Latch does not know may look like one. */
function slashCommands(commands: unknown): unknown {
  if (!Array.isArray(commands)) return commands
  return commands.flatMap(command => {
    if (!isRecord(command)) return []
    const { type = 'command', ...rest } = command
    return type === 'command' ? [rest] : []
  })
}

function normalizeAuthMethods(methods: unknown[]): unknown[] {
  return methods.map(entry => {
    const method = renamed(entry, 'methodId', 'id')
    if (!isRecord(method) || !Array.isArray(method.env)) return method
    const env = method.env.flatMap(item =>
      isRecord(item) && typeof item.name === 'string' && typeof item.value === 'string' ? [[item.name, item.value] as const] : [],
    )
    return { ...method, env: Object.fromEntries(env) }
  })
}

/** Converts an ACP v2 `InitializeResponse` into the shape `initializeResult` parses. */
export function fromV2InitializeResult(raw: unknown): unknown {
  if (!isRecord(raw) || raw.protocolVersion !== ACP_V2_VERSION) return raw
  const info = isRecord(raw.info) ? raw.info : isRecord(raw.agentInfo) ? raw.agentInfo : undefined
  const caps = isRecord(raw.capabilities) ? raw.capabilities : isRecord(raw.agentCapabilities) ? raw.agentCapabilities : undefined
  const session = isRecord(caps?.session) ? caps.session : undefined
  const prompt = isRecord(session?.prompt) ? session.prompt : undefined
  const auth = isRecord(caps?.auth) ? caps.auth : undefined
  const quota = isRecord(caps?.quota) ? caps.quota : undefined
  const authMethods = Array.isArray(raw.authMethods) ? normalizeAuthMethods(raw.authMethods) : undefined
  const hasSession = session !== undefined
  const image = prompt?.image != null && prompt.image !== false
  const embeddedContext = prompt?.embeddedContext != null && prompt.embeddedContext !== false
  const meta = isRecord(raw._meta) ? raw._meta : {}
  return {
    protocolVersion: ACP_V2_VERSION,
    ...(info ? { agentInfo: info } : {}),
    ...(authMethods ? { authMethods } : {}),
    agentCapabilities: {
      loadSession: false,
      promptCapabilities: { image, embeddedContext },
      ...(hasSession
        ? {
            sessionCapabilities: {
              // Baseline `capabilities.session: {}` in ACP v2 guarantees `new`, `list`, `resume`, `close`, `prompt`, `cancel`.
              resume: {},
              list: {},
              close: {},
              ...(session.delete != null ? { delete: session.delete } : {}),
              ...(isRecord(session.additionalDirectories) ? { additionalDirectories: session.additionalDirectories } : {}),
              ...(isRecord(session.fork) ? { fork: session.fork } : {}),
              ...(isRecord(session.title) ? { title: session.title } : {}),
            },
          }
        : {}),
      auth: {
        ...(authMethods && authMethods.length > 0 ? { logout: {} } : {}),
        ...(auth?.status != null ? { status: auth.status } : {}),
      },
      ...(isRecord(quota) ? { quota } : {}),
      ...(isRecord(caps?._meta) ? { _meta: caps._meta } : {}),
    },
    _meta: {
      ...meta,
      // In ACP v2 `session/prompt` inserts mid-turn messages natively while foreground work is running.
      steering: isRecord(meta.steering) ? meta.steering : { supported: hasSession, attachments: hasSession && image },
    },
  }
}

/** The answers that describe a session. */
const SETUPS: ReadonlySet<string> = new Set(['session/new', 'session/resume', 'session/fork', 'session/set_config_option'])

/** An error the agent ended its work with, its code kept: a missing login is told by it. */
function reportedError(error: unknown): RpcError {
  const { code, message, data } = isRecord(error) ? error : {}
  return new RpcError(
    Number.isSafeInteger(code) ? (code as number) : RPC.internal,
    typeof message === 'string' && message ? message.slice(0, 4000) : 'ACP v2 turn ended with error',
    data,
  )
}

const MESSAGE_KINDS: Readonly<Record<string, 'text' | 'thought'>> = {
  agent_message: 'text',
  agent_message_chunk: 'text',
  agent_thought: 'thought',
  agent_thought_chunk: 'thought',
}
/** Messages and thoughts whose text so far is known; a whole message past these is taken for a new one. */
const MESSAGES = 256

/** What an agent has said of one message: enough to tell what a whole one adds or changes. */
interface Said {
  hash: Hash
  length: number
  pictures: number
}

interface PendingPrompt {
  resolve: (result: { stopReason: string }) => void
  reject: (error: Error) => void
  cleanup: () => void
}

/**
 * Stateful per-connection ACP v2 translator:
 * - maps outbound requests (`session/set_config_option`, `logout`, `session/load`, `_session/steering`, `session/prompt`);
 * - pairs v2 `session/prompt` (`{ messageId }` insertion) with `state_update` (`state: 'idle'`) to settle foreground turns,
 *   and offers Latch the foreground work the agent begins without one (`OwnWork`);
 * - maps v2 `session/request_permission` (`subject`) and `session/update` (whole messages, tool calls, terminals, options,
 *   commands) into Latch's internal ACP v1 contract.
 */
export class AcpV2Adapter {
  private readonly prompts = new Map<string, PendingPrompt>()
  private readonly tools = new V2Tools()
  private readonly said = new Map<string, Said>()
  /** Sessions Latch has prompted here. A subagent's session reports its states too, and those are not Latch's to stop. */
  private readonly prompted = new Set<string>()
  /** Sessions whose last state lists work that goes on beside the foreground, each with that list. */
  private readonly background = new Map<string, unknown[]>()

  constructor(
    private readonly own: OwnWork,
    private readonly notify: (method: string, params: unknown) => void,
  ) {}

  get hasRunningExecution(): boolean {
    return this.background.size > 0
  }

  /** Translates an outbound request unless it needs multi-step v2 turn tracking (`session/prompt` / steering). */
  translateOutbound(method: string, params: unknown): { method: string; params: unknown } {
    const p = isRecord(params) ? { ...params } : {}
    // v2 tells the kinds of MCP server apart by `type` alone; v1 leaves it out of the kind every agent takes.
    if (Array.isArray(p.mcpServers))
      p.mcpServers = p.mcpServers.map(server => (isRecord(server) && server.type === undefined ? { type: 'stdio', ...server } : server))
    if (method === 'logout') return { method: 'auth/logout', params: {} }
    if (method === 'session/load') {
      return {
        method: 'session/resume',
        params: { ...p, replayFrom: { type: 'start' } },
      }
    }
    if (method === 'session/set_config_option') {
      if (typeof p.type === 'string') return { method, params: p }
      if (typeof p.value === 'boolean') return { method, params: { ...p, type: 'boolean' } }
      if (typeof p.value === 'string') return { method, params: { ...p, type: 'id' } }
    }
    return { method, params: isRecord(params) ? p : params }
  }

  /** Normalizes a response returned by the v2 agent. */
  translateResponse(method: string, result: unknown): unknown {
    if (method === 'initialize') return fromV2InitializeResult(result)
    if (!SETUPS.has(method) || !isRecord(result)) return result
    return {
      ...result,
      ...(result.configOptions === undefined ? {} : { configOptions: normalizeConfigOptions(result.configOptions) }),
      ...(result.availableCommands === undefined ? {} : { availableCommands: slashCommands(result.availableCommands) }),
    }
  }

  /**
   * Runs a v2 `session/prompt` or `_session/steering` request over `send`:
   * - `_session/steering`: sends `session/prompt` while foreground work is active and resolves `{ outcome: 'injected' }`
   *   once `{ messageId }` is acknowledged.
   * - Foreground `session/prompt`: awaits `{ messageId }` insertion, then resolves when `state_update` reports `idle`.
   */
  async prompt(
    method: 'session/prompt' | typeof STEER_METHOD,
    params: unknown,
    send: (wireMethod: string, wireParams: unknown, timeoutMs?: number, signal?: AbortSignal) => Promise<unknown>,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const p = isRecord(params) ? params : {}
    const sessionId = typeof p.sessionId === 'string' ? p.sessionId : ''
    if (method === STEER_METHOD) {
      if (!this.prompts.has(sessionId) && !this.own.shown(sessionId)) return { outcome: 'promptRequired' }
      const content = Array.isArray(p.content) ? p.content : Array.isArray(p.prompt) ? p.prompt : []
      try {
        const inserted = await send('session/prompt', { sessionId, prompt: content }, timeoutMs, signal)
        return isRecord(inserted) && typeof inserted.messageId === 'string' ? { outcome: 'injected' } : { outcome: 'unknown' }
      } catch (error) {
        if (error instanceof RpcError && (error.code === RPC.invalidRequest || error.code === RPC.invalidParams))
          return { outcome: 'promptRequired' }
        throw error
      }
    }

    // Register the turn waiter BEFORE sending `session/prompt` so an immediate `state_update: idle` arriving before or
    // right after the `{ messageId }` response is never missed.
    this.tools.begin(sessionId)
    let settleTurn!: (result: { stopReason: string }) => void
    let failTurn!: (error: Error) => void
    let finished: { ok: true; value: { stopReason: string } } | { ok: false; error: Error } | undefined
    const turnDone = new Promise<{ stopReason: string }>((resolve, reject) => {
      settleTurn = resolve
      failTurn = reject
    })
    // Prevent unhandled rejection if insertion itself throws after `state_update: error` already fired.
    turnDone.catch(() => {})

    const onAbort = (): void => {
      const pending = this.prompts.get(sessionId)
      if (!pending) return
      this.prompts.delete(sessionId)
      pending.cleanup()
      this.notify('session/cancel', { sessionId })
      pending.reject(new RpcError(RPC.cancelled, 'Request cancelled'))
    }
    const cleanup = (): void => {
      signal?.removeEventListener('abort', onAbort)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    this.prompted.add(sessionId)
    this.prompts.set(sessionId, {
      resolve: value => {
        finished = { ok: true, value }
        settleTurn(value)
      },
      reject: error => {
        finished = { ok: false, error }
        failTurn(error)
      },
      cleanup,
    })

    try {
      const inserted = await send('session/prompt', p, timeoutMs, signal)
      if (!isRecord(inserted) || typeof inserted.messageId !== 'string' || !inserted.messageId) {
        throw new RpcError(RPC.internal, 'ACP v2 session/prompt response missing messageId')
      }
      // Compatibility fallback: if an agent answered `session/prompt` with v1 `{ stopReason }` directly, settle at once.
      if (typeof inserted.stopReason === 'string') {
        const pending = this.prompts.get(sessionId)
        if (pending) {
          this.prompts.delete(sessionId)
          pending.cleanup()
        }
        return { stopReason: inserted.stopReason }
      }
      if (finished) {
        if (finished.ok) return finished.value
        throw finished.error
      }
      return await turnDone
    } catch (error) {
      const pending = this.prompts.get(sessionId)
      if (pending) {
        this.prompts.delete(sessionId)
        pending.cleanup()
      }
      throw error
    }
  }

  /** Normalizes a v2 agent->client request (`session/request_permission` with `subject`) into v1 parameters. */
  translateInboundRequest(method: string, params: unknown, id: RpcId): { method: string; params: unknown } {
    if (method !== 'session/request_permission' || !isRecord(params) || isRecord(params.toolCall)) return { method, params }
    const title = typeof params.title === 'string' ? params.title : '请求执行操作'
    const description = typeof params.description === 'string' ? params.description : undefined
    const subject = isRecord(params.subject) ? params.subject : undefined
    let toolCall: Record<string, unknown>
    if (subject?.type === 'tool_call' && isRecord(subject.toolCall)) {
      toolCall = {
        ...this.tools.update(String(params.sessionId), subject.toolCall),
        title: typeof subject.toolCall.title === 'string' ? subject.toolCall.title : title,
      }
    } else if (subject?.type === 'command') {
      const command = typeof subject.command === 'string' ? subject.command : title
      const cwd = typeof subject.cwd === 'string' ? subject.cwd : undefined
      toolCall = {
        toolCallId: typeof subject.toolCallId === 'string' && subject.toolCallId ? subject.toolCallId : `v2_cmd_${String(id)}`,
        kind: 'execute',
        title: title || command,
        rawInput: { command, ...(cwd ? { cwd } : {}), ...(description ? { description } : {}) },
      }
    } else {
      toolCall = {
        toolCallId: `v2_perm_${String(id)}`,
        kind: 'other',
        title,
        ...(description ? { rawInput: { description } } : {}),
      }
    }
    return {
      method,
      params: {
        sessionId: params.sessionId,
        toolCall,
        options: params.options,
        ...(isRecord(params._meta) ? { _meta: params._meta } : {}),
      },
    }
  }

  private onState(sessionId: string, update: Record<string, unknown>): void {
    if (Array.isArray(update.background) && update.background.length)
      this.background.set(sessionId, update.background.slice(0, BACKGROUND_LIMIT))
    else this.background.delete(sessionId)
    const pending = this.prompts.get(sessionId)
    if (update.state !== 'idle') {
      const works = update.state === 'running' || update.state === 'requires_action'
      if (!works || pending || this.own.has(sessionId) || !this.prompted.has(sessionId)) return
      this.tools.begin(sessionId)
      void this.own.begin(sessionId, 'other')
      return
    }
    const stopReason = typeof update.stopReason === 'string' ? update.stopReason : 'end_turn'
    const result = stopReason === 'error' ? reportedError(update.error) : { stopReason }
    this.own.end(sessionId, result)
    if (!pending) return
    this.prompts.delete(sessionId)
    pending.cleanup()
    if (result instanceof Error) pending.reject(result)
    else pending.resolve(result)
  }

  /** Normalizes a v2 agent->client notification into zero or more v1 notifications. */
  translateInboundNotification(method: string, params: unknown): Array<{ method: string; params: unknown }> {
    if (method !== 'session/update' || !isRecord(params) || typeof params.sessionId !== 'string' || !isRecord(params.update)) {
      return [{ method, params }]
    }
    const sessionId = params.sessionId
    if (params.update.sessionUpdate === 'state_update') {
      const listed = this.background.has(sessionId)
      this.onState(sessionId, params.update)
      return listed || this.background.has(sessionId) ? [this.work(sessionId)] : []
    }
    const updates = this.translateUpdate(sessionId, params.update).map(update => ({ method, params: { ...params, update } }))
    // What a listed call or terminal is called, and whether it can be stopped.
    const named = params.update.sessionUpdate === 'terminal_update' || params.update.sessionUpdate === 'tool_call_update'
    return named && this.background.has(sessionId) ? [...updates, this.work(sessionId)] : updates
  }

  private work(sessionId: string): { method: string; params: unknown } {
    return { method: BACKGROUND_UPDATE, params: { sessionId, work: this.tools.work(sessionId, this.background.get(sessionId) ?? []) } }
  }

  cancelWork(sessionId: string, workId: string): { method: string; params: unknown } | undefined {
    return this.tools.cancelRequest(sessionId, workId)
  }

  /** One v2 update as the v1 updates that say the same. */
  private translateUpdate(sessionId: string, update: Record<string, unknown>): Array<Record<string, unknown>> {
    const kind = update.sessionUpdate
    switch (kind) {
      case 'replay_complete':
        return []
      case 'config_option_update':
        return [{ ...update, configOptions: normalizeConfigOptions(update.configOptions) }]
      case 'available_commands_update':
        return [{ ...update, availableCommands: slashCommands(update.availableCommands) }]
      case 'agent_message':
      case 'agent_thought':
        return this.wholeMessage(sessionId, MESSAGE_KINDS[kind]!, update)
      case 'agent_message_chunk':
      case 'agent_thought_chunk':
        this.note(sessionId, MESSAGE_KINDS[kind]!, update.messageId, update.content)
        return [update]
      case 'tool_call_content_chunk':
        return typeof update.toolCallId === 'string' && isRecord(update.content)
          ? [this.tools.addContent(sessionId, update.toolCallId, update.content)]
          : []
      case 'tool_call_update':
        return [this.tools.update(sessionId, update)]
      case 'terminal_update':
      case 'terminal_output_chunk':
        return this.tools.terminal(sessionId, update)
      default:
        return [update]
    }
  }

  private note(sessionId: string, kind: 'text' | 'thought', messageId: unknown, content: unknown): void {
    const block = contentBlock.safeParse(content).data
    if (typeof messageId !== 'string' || !block) return
    const key = `${sessionId}\0${kind}\0${messageId}`
    const said = this.said.get(key) ?? remember(this.said, key, { hash: createHash('sha256'), length: 0, pictures: 0 }, MESSAGES)
    if (kind === 'text' && block.type === 'image') said.pictures++
    else {
      const text = blockText(block)
      said.hash.update(text, 'utf16le')
      said.length += text.length
    }
  }

  /**
   * A message sent whole, in place of anything said of it before. What was already shown is not said again: a message
   * that only grew goes on with the rest, and one that changed is replaced where it stands.
   */
  private wholeMessage(sessionId: string, kind: 'text' | 'thought', update: Record<string, unknown>): Array<Record<string, unknown>> {
    const { messageId } = update
    if (update.content === undefined) return []
    const blocks = Array.isArray(update.content) ? update.content : []
    const said = typeof messageId === 'string' ? this.said.get(`${sessionId}\0${kind}\0${messageId}`) : undefined
    const chunk = (content: unknown) => {
      this.note(sessionId, kind, messageId, content)
      return {
        sessionUpdate: `agent_${kind === 'text' ? 'message' : 'thought'}_chunk`,
        ...(messageId == null ? {} : { messageId }),
        content,
      }
    }
    if (!said) return blocks.map(chunk)
    const parsed = blocks.flatMap(block => contentBlock.safeParse(block).data ?? [])
    const isPicture = (type: string) => kind === 'text' && type === 'image'
    const pictures = parsed.filter(block => isPicture(block.type)).slice(said.pictures)
    const text = parsed.map(block => (isPicture(block.type) ? '' : blockText(block))).join('')
    const grew =
      text.length >= said.length
      && createHash('sha256').update(text.slice(0, said.length), 'utf16le').digest('hex') === said.hash.copy().digest('hex')
    if (grew) {
      const rest = text.slice(said.length)
      return [...(rest ? [chunk({ type: 'text', text: rest })] : []), ...pictures.map(chunk)]
    }
    said.hash = createHash('sha256').update(text, 'utf16le')
    said.length = text.length
    return [{ sessionUpdate: MESSAGE_REPLACED_UPDATE, messageId, [kind]: text }, ...pictures.map(chunk)]
  }

  close(error: Error): void {
    for (const pending of this.prompts.values()) {
      pending.cleanup()
      pending.reject(error)
    }
    this.prompts.clear()
    this.background.clear()
    this.tools.clear()
    this.said.clear()
  }
}

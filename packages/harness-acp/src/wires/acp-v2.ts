/**
 * Dual-stack adapter for ACP v2 (`protocolVersion: 2`) over `AcpWire`.
 *
 * Latch's runtime speaks ACP v1 internally. When an agent negotiates `protocolVersion: 2` (either by rejecting v1
 * `initialize` with `-32022` `Unsupported protocol version` listing `2` in `supported`, or by answering `initialize`
 * with `protocolVersion: 2`), `AcpWire` attaches an `AcpV2Adapter` that translates v2 requests, responses and
 * notifications in both directions without touching v1 connections.
 */
import { RPC, RpcError, STEER_METHOD, type RpcId } from '../protocol.ts'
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

/** Normalizes a v2 `SessionConfigOption` (`configId`) into the `id` field v1 schemas read. */
function normalizeConfigOptions(options: unknown): unknown {
  if (!Array.isArray(options)) return options
  return options.map(entry => {
    if (!isRecord(entry)) return entry
    if (typeof entry.id === 'string' || typeof entry.configId !== 'string') return entry
    const { configId, ...rest } = entry
    return { id: configId, ...rest }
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
  const authMethods = Array.isArray(raw.authMethods) ? raw.authMethods : undefined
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

interface PendingPrompt {
  resolve: (result: { stopReason: string }) => void
  reject: (error: Error) => void
  cleanup: () => void
}

/**
 * Stateful per-connection ACP v2 translator:
 * - maps outbound requests (`session/set_config_option`, `logout`, `session/load`, `_session/steering`, `session/prompt`);
 * - pairs v2 `session/prompt` (`{ messageId }` insertion) with `state_update` (`state: 'idle'`) to settle foreground turns;
 * - maps v2 `session/request_permission` (`subject`) and `session/update` (`agent_message`, `tool_call_content_chunk`,
 *   `config_option_update`) into Latch's internal ACP v1 contract.
 */
export class AcpV2Adapter {
  private readonly prompts = new Map<string, PendingPrompt>()
  private readonly toolContent = new Map<string, unknown[]>()

  /** Translates an outbound request unless it needs multi-step v2 turn tracking (`session/prompt` / steering). */
  translateOutbound(method: string, params: unknown): { method: string; params: unknown } {
    const p = isRecord(params) ? params : {}
    if (method === 'logout') return { method: 'auth/logout', params: {} }
    if (method === 'session/load') {
      return {
        method: 'session/resume',
        params: { ...p, replayFrom: { position: 'start' } },
      }
    }
    if (method === 'session/set_config_option') {
      if (typeof p.type === 'string') return { method, params: p }
      if (typeof p.value === 'boolean') return { method, params: { ...p, type: 'boolean' } }
      if (typeof p.value === 'string') return { method, params: { ...p, type: 'id' } }
    }
    return { method, params }
  }

  /** Normalizes a response returned by the v2 agent. */
  translateResponse(method: string, result: unknown): unknown {
    if (method === 'initialize') return fromV2InitializeResult(result)
    if (
      (method === 'session/new' || method === 'session/resume' || method === 'session/set_config_option')
      && isRecord(result)
      && Array.isArray(result.configOptions)
    ) {
      return { ...result, configOptions: normalizeConfigOptions(result.configOptions) }
    }
    return result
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
    notify: (wireMethod: string, wireParams: unknown) => void,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const p = isRecord(params) ? params : {}
    const sessionId = typeof p.sessionId === 'string' ? p.sessionId : ''
    if (method === STEER_METHOD) {
      if (!sessionId || !this.prompts.has(sessionId)) return { outcome: 'promptRequired' }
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
    this.toolContent.clear()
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
      notify('session/cancel', { sessionId })
      pending.reject(new RpcError(RPC.cancelled, 'Request cancelled'))
    }
    const cleanup = (): void => {
      signal?.removeEventListener('abort', onAbort)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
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
        ...subject.toolCall,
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

  /**
   * Normalizes a v2 agent->client notification into zero or more v1 notifications, settling any awaiting
   * `session/prompt` when `state_update` transitions to `state: 'idle'`.
   */
  translateInboundNotification(method: string, params: unknown): Array<{ method: string; params: unknown }> {
    if (method !== 'session/update' || !isRecord(params) || typeof params.sessionId !== 'string' || !isRecord(params.update)) {
      return [{ method, params }]
    }
    const sessionId = params.sessionId
    const update = params.update
    const kind = update.sessionUpdate
    if (kind === 'state_update') {
      if (update.state === 'idle') {
        const pending = this.prompts.get(sessionId)
        if (pending) {
          this.prompts.delete(sessionId)
          pending.cleanup()
          const stopReason = typeof update.stopReason === 'string' ? update.stopReason : 'end_turn'
          if (stopReason === 'error') {
            const detail = typeof update.message === 'string' && update.message ? update.message : 'ACP v2 turn ended with error'
            pending.reject(new RpcError(RPC.internal, detail))
          } else {
            pending.resolve({ stopReason })
          }
        }
      }
      return []
    }
    if (kind === 'replay_complete') return []
    if (kind === 'config_option_update') {
      return [
        {
          method,
          params: {
            ...params,
            update: {
              ...update,
              sessionUpdate: 'config_options_update',
              configOptions: normalizeConfigOptions(update.configOptions),
            },
          },
        },
      ]
    }
    if (kind === 'agent_message' || kind === 'agent_thought') {
      const chunkKind = kind === 'agent_message' ? 'agent_message_chunk' : 'agent_thought_chunk'
      const blocks = Array.isArray(update.content) ? update.content : []
      return blocks.map(content => ({
        method,
        params: {
          ...params,
          update: {
            sessionUpdate: chunkKind,
            ...(typeof update.messageId === 'string' ? { messageId: update.messageId } : {}),
            content,
          },
        },
      }))
    }
    if (kind === 'tool_call_content_chunk' && typeof update.toolCallId === 'string' && isRecord(update.content)) {
      const key = `${sessionId}\0${update.toolCallId}`
      const list = this.toolContent.get(key) ?? []
      if (list.length < 256) list.push(update.content)
      this.toolContent.set(key, list)
      return [
        {
          method,
          params: {
            ...params,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: update.toolCallId,
              content: [...list],
            },
          },
        },
      ]
    }
    if (kind === 'tool_call_update' && typeof update.toolCallId === 'string' && Array.isArray(update.content)) {
      this.toolContent.set(`${sessionId}\0${update.toolCallId}`, [...update.content])
    }
    return [{ method, params }]
  }

  close(error: Error): void {
    for (const pending of this.prompts.values()) {
      pending.cleanup()
      pending.reject(error)
    }
    this.prompts.clear()
    this.toolContent.clear()
  }
}

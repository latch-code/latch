import type { SessionConfigOption } from '@latch-code/protocol'
import { ApiError, isUncertain, newRequestId } from './api.ts'
import { defineCopy } from './i18n.ts'

const COPY = defineCopy(
  {
    running: '会话正在运行或需要你处理，结束后再核对。',
    subagent: '子 Agent 可能还在运行，结束后再核对。',
    different: (harness: string) => `${harness} 现在用的既不是原来的值，也不是所选的值；结果仍未知。`,
    missing: (harness: string) => `没有读到 ${harness} 的设置，稍后再核对。`,
  },
  {
    running: 'The session is running or waiting for you. Check when it ends.',
    subagent: 'A subagent may still be running. Check after it ends.',
    different: (harness: string) => `${harness} is using a value other than the original or selected value. The outcome is still unknown.`,
    missing: (harness: string) => `Couldn’t read settings from ${harness}. Check again later.`,
  },
)

/** Unknown unless the Host says the change certainly did not apply, which a 5xx refusal of the Harness can say. */
export function configUncertain(cause: unknown): boolean {
  return isUncertain(cause) && !(cause instanceof ApiError && cause.details.configOutcome !== undefined)
}

export interface ConfigRequest {
  readonly requestId: string
  /** Local time of the first attempt, retained for an uncertain receipt even after retrying. */
  readonly startedAt: number
  readonly configId: string
  readonly value: string
  /** A send must wait for these changes, including retries with an unknown outcome. Local to this client. */
  readonly blocksSend?: 'permission' | 'model'
  /**
   * A move to another account of the session's preset (`account`), or a new native session on the one it runs as
   * (`reseed`): sent with every retry and 核对 of the same request, since the Host keys its receipt by them too.
   */
  readonly account?: string
  readonly reseed?: true
  unknown: boolean
}

export type ModelPick = Pick<ConfigRequest, 'configId' | 'value'>
export type ConfigOptions = Pick<ConfigRequest, 'blocksSend' | 'account' | 'reseed'>
export interface ModelPreview {
  readonly account?: string
  /** A null level means an intervening model cleared it. Only a later explicit choice can restore it. */
  readonly values: ReadonlyMap<string, string | null>
}

/** One panel's choices, in order. Only unsent choices may be replaced. A new model supersedes its predecessors' options. */
export class ModelPicks {
  private readonly pending = new Map<string, string>()
  private readonly sent = new Map<string, string | null>()
  private confirmed: ModelPreview | undefined

  constructor(
    first: ModelPick,
    private readonly modelId: string,
    private readonly account?: string,
    private readonly level?: { id: string; currentValue: string; supported: (model: string, value: string) => boolean },
  ) {
    this.submitted(first.configId, first.value)
  }

  private submitted(configId: string, value: string) {
    // Codex drops an unsupported effort as soon as a model is applied, even if the next model can offer it again.
    if (configId === this.modelId && this.level) {
      const previous = this.sent.get(this.level.id)
      if (previous !== null && !this.level.supported(value, previous ?? this.level.currentValue)) this.sent.set(this.level.id, null)
    }
    this.sent.set(configId, value)
  }

  choose({ configId, value }: ModelPick): void {
    // Codex keeps already submitted settings when the new model supports them. Only unsent edits go away.
    if (configId === this.modelId) this.pending.clear()
    if (this.sent.get(configId) === value && !this.pending.has(this.modelId)) this.pending.delete(configId)
    else this.pending.set(configId, value)
  }

  preview(): ModelPreview {
    return this.shown([...this.sent, ...this.pending])
  }

  private shown(values: Iterable<readonly [string, string | null]>): ModelPreview {
    return { values: new Map(values), ...(this.account ? { account: this.account } : {}) }
  }

  /** What holds after a later request failed: the choices the Host confirmed before it, if any. */
  settled(): ModelPreview | undefined {
    return this.confirmed
  }

  /** Called only after the Host confirmed the preceding request. */
  next(): ModelPick | undefined {
    this.confirmed = this.shown(this.sent)
    const entry = this.pending.entries().next().value
    if (!entry) return undefined
    const [configId, value] = entry
    this.pending.delete(configId)
    this.submitted(configId, value)
    return { configId, value }
  }
}

/** What a config write or its 核对 sends: the change, and the account move it is, when it is one. */
export function configBody(request: ConfigRequest): { configId: string; value: string; account?: string; reseed?: true } {
  return {
    configId: request.configId,
    value: request.value,
    ...(request.account !== undefined ? { account: request.account } : {}),
    ...(request.reseed ? { reseed: true as const } : {}),
  }
}

/** Why 核对 could not settle a change, in the words the page shows. */
export function checkReasonText(reason: string | undefined, harness: string): string {
  switch (reason) {
    case 'running':
      return COPY.running
    case 'subagents':
      return COPY.subagent
    case 'neither':
      return COPY.different(harness)
    default:
      return COPY.missing(harness)
  }
}

/** A late reply belongs to its original session; uncertain changes keep their exact identity until reconciled. */
export class ConfigRequests {
  private readonly requests = new Map<string, ConfigRequest>()
  get(sessionId: string): ConfigRequest | undefined {
    return this.requests.get(sessionId)
  }
  begin(sessionId: string, configId: string, value: string, options: ConfigOptions = {}): ConfigRequest | undefined {
    if (this.requests.has(sessionId) || this.requests.size >= 256) return
    const request = {
      ...options,
      requestId: newRequestId(),
      startedAt: Date.now(),
      configId,
      value,
      unknown: false,
    }
    this.requests.set(sessionId, request)
    return request
  }
  settle(sessionId: string, request: ConfigRequest, cause?: unknown): boolean {
    if (this.requests.get(sessionId) !== request) return false
    if (cause !== undefined && configUncertain(cause)) request.unknown = true
    else this.requests.delete(sessionId)
    return true
  }
  /** The person set an unknown change down on this page; the Host's receipt stays as it is. */
  abandon(sessionId: string, request: ConfigRequest): boolean {
    if (this.requests.get(sessionId) !== request || !request.unknown) return false
    this.requests.delete(sessionId)
    return true
  }
  reconcile(sessionId: string, request: ConfigRequest, config: readonly SessionConfigOption[], receipt?: string): boolean {
    if (this.requests.get(sessionId) !== request || !request.unknown) return false
    // An old Host has no receipts. A different value cannot prove a timed-out change will never apply later. An account
    // move reads the same value on either account, so only its receipt settles it.
    if (receipt !== undefined) {
      if (receipt !== 'applied' && receipt !== 'failed') return false
    } else if (
      request.account !== undefined
      || request.reseed
      || !config.some(item => item.id === request.configId && item.currentValue === request.value)
    )
      return false
    this.requests.delete(sessionId)
    return true
  }
}

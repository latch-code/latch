import type { RpcId } from '../protocol.ts'
import type { ExitInfo } from './process.ts'
import type { ModelGatewayLease } from '@latch-code/sdk'
import type { Message } from '@latch-code/protocol'

export type WireModelRoute = Pick<ModelGatewayLease, 'models' | 'modelCapabilities' | 'setThinking'> & {
  model: string
  effort?: string | null
}

/** What the agent asks and tells the runtime, in ACP's terms whatever the wire speaks. */
export interface WireHandlers {
  /** Agent-to-client request. The returned value or error is always sent back. */
  request(method: string, params: unknown, id: RpcId): Promise<unknown>
  notification(method: string, params: unknown): void
  /** Called once, after pending requests were rejected. */
  exit(info: ExitInfo): void
}

/**
 * One agent process as the runtime drives it. The runtime speaks ACP's methods and reads ACP's session updates; a wire
 * either sends them as they are or translates them to the agent's own protocol. Failures use the errors of
 * `process.ts` and `RpcError`, so the runtime treats every wire alike.
 */
/** What a wire knows of a prompt beyond its blocks. */
export interface PromptContext {
  userText?: string
  messageId?: string
  /** Local to one steer, never encoded on the wire. Terminal reports can arrive after the enqueue receipt. */
  steerDelivery?: (state: NonNullable<Message['steerDelivery']>) => void
}

export interface AgentWire {
  readonly exited: Promise<ExitInfo>
  readonly closed: boolean
  /** Exited, being stopped, or no longer accepting input: hand no new work to it. */
  readonly stopping: boolean
  /** The process still reports work, including background sessions that outlive the parent prompt. */
  readonly hasRunningExecution?: boolean
  /** A request withdrawn via `$/cancel_request` has still not received any reply from the process. */
  readonly hasUnansweredCancel?: boolean
  /** The wire received session MCP servers, but its current mode withholds them from the model. */
  readonly mcpDisabled?: boolean
  /** Wire-local session ID for nested events that carry a parent tool call ID instead of a child session ID. */
  childStreamId?(parentSessionId: string, toolCallId: string): string | undefined
  /**
   * A timeout or an aborted `signal` withdraws the request; a late reply is dropped. A wire that calls `onResult` does
   * so before it handles anything the agent wrote after the result, which awaiting the promise does not ensure; one that
   * holds those records until the caller has acted on the result may leave it out.
   */
  request(
    method: string,
    params: unknown,
    timeoutMs?: number,
    signal?: AbortSignal,
    onResult?: (result: unknown) => void,
    /**
     * Proven current user input only. Process-local context, never serialized into the agent protocol. `messageId`: the
     * Latch user message the prompt opens, which a wire that can mark its turn with it does (a later fork finds the turn).
     */
    context?: PromptContext,
  ): Promise<unknown>
  notify(method: string, params: unknown): void
  /** `stop`: end stdin, then SIGTERM, then SIGKILL the group. `kill` skips stdin. Resolves once the process is gone. */
  stop(reason: 'stop' | 'kill', graceMs: number, cause?: string): Promise<ExitInfo>
  /**
   * Runs once as a graceful stop begins, while the process still answers, with requests of its own through `send`; no
   * other request is taken from then on, and the stop goes on after a few seconds whatever it does. A wire without it
   * leaves the property alone.
   */
  beforeStop?: ((send: (method: string, params: unknown) => Promise<unknown>) => Promise<void>) | undefined
  /** Lines on the agent's stdout that were not handled as a message of its protocol, where the wire counts them. */
  readonly noise?: number
  stderrTail(limit?: number): string
  /** Commands the wire runs itself when a prompt is one of them, never sent as text, and only between turns. */
  readonly idleCommands?: ReadonlySet<string>
  /** Commands from this wire's current native catalog that accept no separate one-time message context. */
  readonly commandsWithoutContext?: ReadonlySet<string>
  /** It answers `FORK_METHOD`. */
  readonly forks?: true
  /** It answers `CARRY_METHOD`. */
  readonly carries?: true
  readonly codexTeam?: 'available' | 'disabled' | undefined
  /** Whether a background child subagent on this live wire is still actively running. */
  hasActiveSubagent?(sessionId?: string): boolean
  hasActiveCodexMember?(threadId?: string): boolean
  reconcileCodexTeam?(savedMember?: (rootThreadId: string, childThreadId: string, childTurnId?: string) => boolean): void
}

/** The agent cannot fork its own record of that session, and the process has no session of Latch's open: why, in Chinese. */
export class ForkRefused extends Error {}

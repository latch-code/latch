import { MESSAGE_REPLACED_UPDATE, type RpcId } from '../protocol.ts'
import type { ExitInfo } from './process.ts'
import type { ModelGatewayLease } from '@latch-code/sdk'
import type { Message, OwnTurnCause } from '@latch-code/protocol'
import { isRecord } from './process.ts'

export type WireModelRoute = Pick<ModelGatewayLease, 'models' | 'modelCapabilities' | 'setThinking'> & {
  model: string
  effort?: string | null
}

/** A turn the agent began without a prompt. */
export interface OwnTurn {
  cause: OwnTurnCause
  /** Settles as the answer to `session/prompt` does, with its result or its error. The end of the process ends the turn anyway. */
  done: Promise<unknown>
  /** It began just before the session's prompt reached the agent, which refuses that one until this turn is over. */
  amid?: true
}

const TURN_UPDATES: ReadonlySet<unknown> = new Set([
  'user_message_chunk',
  'agent_message_chunk',
  'agent_thought_chunk',
  MESSAGE_REPLACED_UPDATE,
  'tool_call',
  'tool_call_update',
  'plan',
  'plan_update',
])
/** Whether a notification says what a turn of `sessionId` does. What it cost and what the session offers do not. */
export function saysOfTurn(sessionId: string, method: string, params: unknown): boolean {
  return (
    method === 'session/update'
    && isRecord(params)
    && params.sessionId === sessionId
    && isRecord(params.update)
    && TURN_UPDATES.has(params.update.sessionUpdate)
  )
}

/** What the agent asks and tells the runtime, in ACP's terms whatever the wire speaks. */
export interface WireHandlers {
  /** Agent-to-client request. The returned value or error is always sent back. */
  request(method: string, params: unknown, id: RpcId): Promise<unknown>
  /** `ofTurn`: it goes with the turn that waits for `ownTurn`'s answer, where `saysOfTurn` cannot tell. */
  notification(method: string, params: unknown, ofTurn?: true): void
  /**
   * The agent began a turn on the session by itself; no prompt of Latch's is running, though the last one's answer may
   * still be on its way. Called before anything of the turn is reported: what is reported and asked until this answers is
   * kept, and applied or dropped with the answer. `true`: it is a turn like a prompt's from then on, reported and ended
   * the same way, and `session/cancel` stops it. `false`, as for a client without this: Latch does not take it. The wire
   * stops it, reports nothing more it does (`saysOfTurn`), and sends a prompt that arrives meanwhile once it has ended.
   */
  ownTurn?(sessionId: string, turn: OwnTurn): Promise<boolean>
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
  /**
   * Local to one steer, never encoded on the wire. Terminal reports can arrive after the enqueue receipt. Of a prompt,
   * only `not-delivered` counts: the Harness dropped it unread.
   */
  steerDelivery?: (state: NonNullable<Message['steerDelivery']>) => void
  /** Of one steer: whether it waits for commands that `AgentWire.moveToBackground` can move. */
  steerWaits?: (forCommand: boolean) => void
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
  /** Commands the wire runs itself when a prompt is one of them, never sent as text, and only as a turn of their own. */
  readonly idleCommands?: ReadonlySet<string>
  /** Commands from this wire's current native catalog that accept no separate one-time message context. */
  readonly commandsWithoutContext?: ReadonlySet<string>
  /** Commands that act at once when added to a running turn. Any other waits for the turn to end. */
  readonly steerCommands?: ReadonlySet<string>
  /** It answers `FORK_METHOD`. */
  readonly forks?: true
  /** It answers `STEER_METHOD` though the agent does not announce it, attachments included or text only. */
  readonly steers?: 'text' | 'attachments' | undefined
  /** It answers `CARRY_METHOD`. */
  readonly carries?: true
  /** It answers `SET_TITLE_METHOD`, at any time while the session is open, a running turn included. */
  readonly renames?: true | undefined
  readonly codexTeam?: 'available' | 'disabled' | undefined
  /** Lets the commands the agent waits for in its turn go on in the background. `false`: there are none. */
  moveToBackground?(): Promise<boolean>
  /** Looks additions up in the agent's own record by Latch's ID; one it cannot tell of is left out. */
  deliveries?(sent: ReadonlyArray<{ id: string; at: string }>): Promise<Map<string, 'consumed' | 'not-delivered'>>
  /** Whether somebody went on with the session outside this process, which then knows nothing of it. */
  wentOnElsewhere?(): Promise<boolean>
  /** Whether a background child subagent on this live wire is still actively running. */
  hasActiveSubagent?(sessionId?: string): boolean
  /** Whether a call of a turn that is over goes on: its output and its end still come. `sessionId` may be a subagent's. */
  callGoesOn?(sessionId: string, toolCallId: string): boolean
  /** Asks the agent which calls still go on, where it may not say that one is gone. */
  recheckCalls?(): Promise<void>
  /** Stops one piece of the work it reported as stoppable (`BACKGROUND_UPDATE`). Resolves once the agent took the stop; rejects if it refused. */
  stopBackground?(sessionId: string, workId: string): Promise<void>
  /** It is known to go on with commands now: notes which processes those are, for should it crash and leave them. */
  noteCommands?(): void
  hasActiveCodexMember?(threadId?: string): boolean
  reconcileCodexTeam?(savedMember?: (rootThreadId: string, childThreadId: string, childTurnId?: string) => boolean): void
}

/** The agent cannot fork its own record of that session, and the process has no session of Latch's open: why, in Chinese. */
export class ForkRefused extends Error {}

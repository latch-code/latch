/**
 * What one harness does over ACP by methods of its own: adding text to a running turn or forking its record, where ACP
 * has no method yet or the harness does not answer ACP's. `AcpWire` sends Latch's own requests through it, so the rest
 * of the driver knows one way to do each.
 */
import type { OwnTurnCause } from '@latch-code/protocol'
import type { z } from 'zod'
import type { steerResult } from '../protocol.ts'
import type { PromptContext } from './types.ts'

export type SteerOutcomeWord = z.infer<typeof steerResult>['outcome']

export interface DialectIo {
  /** A request of the dialect's own: a `session/prompt` sent so is none of Latch's turns. */
  request(method: string, params: unknown, timeoutMs?: number): Promise<unknown>
  notify(method: string, params: unknown): void
  /**
   * Hands the runtime something the agent said as if it had come as a notification, and as such hidden with a turn that is
   * not shown. `ofTurn`: it goes with the turn `beginTurn` has not answered for yet, as what a subagent of that turn does.
   */
  report(method: string, params: unknown, ofTurn?: true): void
  /**
   * The harness begins a turn by itself on a session Latch opened. To be called as the dialect hears of it, before
   * anything of the turn is passed on. Resolves to whether Latch shows it as a turn of its own: one it does not show is
   * cancelled, and nothing more it does is reported. With `asked` the harness waits for the answer before it begins, so
   * nothing is cancelled. While a prompt of Latch's runs the work belongs to that turn: `false`, and nothing happens.
   */
  beginTurn(sessionId: string, cause: OwnTurnCause, options?: { asked?: true }): Promise<boolean>
  /** That turn is over: what `session/prompt` would answer for it, or an error. Nothing happens where none runs. */
  endTurn(sessionId: string, result: unknown): void
  /** Latch's prompt is over though the harness has not answered it: as `endTurn`. An answer that still comes is dropped. */
  endPrompt(sessionId: string, result: unknown): void
  /** Ends the process: the harness closed the session, and the next prompt opens it in another. */
  quit(): void
  /** Nobody is there: an unattended run of Latch's began the session. */
  readonly unattended: boolean
}

/** What this version of the harness takes, by its answer to `initialize`. Absent: it does not. */
export interface DialectSupport {
  steer?: true
  /** Attachments go with an addition too. */
  steerAttachments?: true
  fork?: true
  rename?: true
}

export interface SteerInput {
  sessionId: string
  /** ACP content blocks. */
  prompt: unknown[]
  /** By then it must have answered; what it has not handed over it takes back and answers `promptRequired`. */
  timeoutMs: number
  /**
   * For a harness that cannot take the text back: `pending` before `injected` is answered for text it only holds, then
   * `consumed` once the model has it, or `not-delivered`.
   */
  delivery?: PromptContext['steerDelivery']
}

/** The subagent a request of the agent's is from. */
export interface Asker {
  /** The session ID the dialect reports it under. */
  sessionId: string
  /** Its call that is asked about, where the dialect reports that under another ID than the request has. */
  toolCallId?: string
}

/** One per process. Everything the agent sends is untrusted. */
export interface AcpDialect {
  /** Once, before any session: `initialize`'s answer as the agent gave it. Where that says too little it may ask the agent. */
  support(initialized: Record<string, unknown>): DialectSupport | Promise<DialectSupport>
  /** `initialize`'s params, with what the harness reads there beside ACP's. */
  initialize?(params: Record<string, unknown>): Record<string, unknown>
  /** A `session/prompt`'s params as it is sent, with what the harness reads there beside ACP's. */
  prompt?(params: Record<string, unknown>): Record<string, unknown>
  /** A `session/cancel`'s params as Latch stops a session's turn, with what the harness reads there beside ACP's. */
  cancel?(params: Record<string, unknown>): Record<string, unknown>
  /**
   * A request of Latch's own other than a prompt was answered. Where the harness needs more before it holds, the dialect
   * asks for that here: what this resolves to is the answer Latch goes by, and a rejection is the request's.
   */
  taken?(method: string, params: unknown, answer: unknown): Promise<unknown>
  /** Work goes on that may still begin a turn, such as a timer that is set: the process is kept. */
  readonly working?: boolean
  /**
   * A `session/prompt` that is one of the harness's own commands, where it takes those by a request of their own and a
   * prompt would reach its model as words: the request to send instead, and what `session/prompt` would answer for it. It
   * throws where this version has no such request. Undefined for any other prompt.
   */
  command?(params: Record<string, unknown>): { method: string; params: unknown; result(answer: unknown): unknown } | undefined
  /** Every notification of the agent, before the runtime reads it. `true`: the dialect dealt with it, and it goes no further. */
  observe?(method: string, params: unknown): boolean | void
  /** A subagent the dialect reports under this session ID is still at work, also after the turn that began it. */
  activeSubagent?(sessionId: string): boolean
  /** The person stopped that subagent alone, which the dialect said can be. `false`: it is stopped by ACP's `session/cancel`. */
  stopSubagent?(sessionId: string): boolean
  /** Stops one piece of the work the dialect reported as stoppable (`BACKGROUND_UPDATE`); rejects where the harness did not. */
  stopWork?(sessionId: string, workId: string): Promise<void>
  /** A request of the agent's that is this dialect's to answer; undefined for any other, which the runtime answers. */
  answer?(method: string, params: unknown): Promise<unknown> | undefined
  /** Who such a request is from, at once or once the dialect knows, which must not reject; undefined: the session itself. */
  asker?(method: string, params: unknown): Asker | undefined | Promise<Asker | undefined>
  /** That request was answered, whoever did. */
  answered?(method: string, params: unknown): void
  /** `injected` only once the harness has the text; `unknown` when it may have it. A rejection counts as `failed`. */
  steer?(input: SteerInput): Promise<SteerOutcomeWord>
  /** Its commands that act on a running turn, by name without the slash: `steer` gets them like added text. */
  readonly steerCommands?: ReadonlySet<string>
  /** The person stopped the session's turn. Called once `session/cancel` is written, for a harness that needs more than that. */
  cancelled?(sessionId: string): void
  /**
   * `session/prompt` of the session was answered, but the harness goes on with the same work in turns it begins by
   * itself, such as those of a goal: the turn stays open until this resolves, and ends with what it resolves to. What the
   * harness does meanwhile belongs to that turn, and it takes additions. Undefined: the answer is its end. ACP v1 only.
   */
  goesOn?(sessionId: string, result: unknown): Promise<unknown> | undefined
  /** `session/prompt` of the session is over: nothing goes into that turn any more. Called before what the harness says next. */
  ended?(sessionId: string): void
  /** `FORK_METHOD`'s params, answered as `session/new` is; `ForkRefused` where it cannot fork there. */
  fork?(params: Record<string, unknown>, timeoutMs?: number): Promise<unknown>
  /** The person named the session. Resolves once the harness has it. */
  rename?(sessionId: string, title: string, timeoutMs?: number): Promise<unknown>
}

export type AcpDialectFactory = (io: DialectIo) => AcpDialect

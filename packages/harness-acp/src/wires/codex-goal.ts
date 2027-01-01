/**
 * The goal Codex keeps on a thread (`thread/goal/*`, 0.180). While it is active Codex begins a turn by itself after each
 * one that ends, and one more whenever a thread is resumed.
 */
import { z } from 'zod'
import type { GoalStatus, SessionGoal } from '@latch-code/protocol'
import { redactKnownSecrets } from '@latch-code/core/node-kit'
import { clip } from '../mapping.ts'
import { LatchError, RPC, RpcError } from '../protocol.ts'

/** Codex's own limit, in characters. */
export const OBJECTIVE_LIMIT = 4_000

const STATUS = {
  active: 'active',
  paused: 'paused',
  blocked: 'blocked',
  usageLimited: 'limited',
  budgetLimited: 'limited',
  complete: 'complete',
} as const satisfies Record<string, GoalStatus>

const nativeGoal = z.object({
  objective: z.string().trim().min(1),
  status: z.enum(Object.keys(STATUS) as [keyof typeof STATUS, ...Array<keyof typeof STATUS>]),
  tokenBudget: z.number().int().positive().nullish().catch(undefined),
})
type NativeGoal = z.infer<typeof nativeGoal>
const goalAnswer = z.object({ goal: nativeGoal.nullable() })

const SAID: Readonly<Record<GoalStatus, string>> = {
  active: '目标进行中',
  paused: '目标已暂停',
  blocked: '目标受阻',
  limited: '目标达到上限',
  complete: '目标已完成',
}

/** A request this Codex does not have, or a feature its configuration turned off. An unknown method is an invalid request to it. */
export function unsupported(error: unknown): boolean {
  return (
    error instanceof RpcError
    && (error.code === RPC.methodNotFound
      || /\bunknown variant `(?:thread|review)\/|\bfeature is (?:disabled|not enabled)\b/iu.test(error.message))
  )
}

const REQUEST_MS = 10_000
type Send = (method: string, params: unknown, timeoutMs: number, onResult: (result: unknown) => void) => Promise<unknown>

export class CodexGoal {
  /** As Codex last reported it; `null`: there is none; undefined: not read. */
  private current?: NativeGoal | null
  private renewing?: Promise<void>

  constructor(
    private readonly send: Send,
    private readonly changed: () => void,
  ) {}

  /** Codex goes on by itself. */
  get active(): boolean {
    return this.current?.status === 'active'
  }

  get paused(): boolean {
    return this.current?.status === 'paused'
  }

  get status(): GoalStatus | undefined {
    return this.current ? STATUS[this.current.status] : undefined
  }

  /** As the session shows it; undefined while nothing was read. */
  get shown(): SessionGoal | null | undefined {
    if (!this.current) return this.current
    const status = STATUS[this.current.status]
    return {
      objective: clip(redactKnownSecrets(this.current.objective), OBJECTIVE_LIMIT),
      status,
      ...(this.current.status === 'usageLimited' ? { reason: '用量额度用完' } : {}),
      ...(this.current.status === 'budgetLimited' ? { reason: '达到令牌预算' } : {}),
      commands: {
        ...(status === 'active' ? { pause: '/goal pause' } : {}),
        ...(status === 'paused' || status === 'blocked' || status === 'limited' ? { resume: '/goal resume' } : {}),
        clear: '/goal clear',
      },
    }
  }

  /** The state in one line, and the goal under it. */
  get line(): { title: string; description?: string } {
    const goal = this.shown
    if (!goal) return { title: '没有目标' }
    return { title: `${SAID[goal.status]}${goal.reason ? `：${goal.reason}` : ''}`, description: goal.objective }
  }

  /** `thread/goal/updated` and the answers that carry a goal. What cannot be read says nothing. */
  take(answer: unknown): void {
    const read = goalAnswer.safeParse(answer)
    if (read.success) this.set(read.data.goal)
  }

  cleared(): void {
    if (!this.renewing) this.set(null)
  }

  async check(threadId: string): Promise<void> {
    await this.request('thread/goal/get', { threadId })
  }

  /** As the session opens. A Codex without goals leaves it unread. */
  async read(threadId: string): Promise<void> {
    await this.check(threadId).catch((error: unknown) => {
      // A thread Codex cannot find says so when it is opened.
      if (!(error instanceof RpcError) || error.code === RPC.cancelled) throw error
    })
  }

  /** Pauses it before the thread is opened or rejoined, either of which starts a turn for an active goal. */
  async rest(threadId: string): Promise<void> {
    if (this.active) await this.pause(threadId)
    if (this.active) throw new LatchError('Codex 没有暂停这个会话的目标，没有继续。', RPC.internal)
  }

  /** A failure leaves the goal as Codex last reported it. */
  async pause(threadId: string, timeoutMs?: number): Promise<void> {
    // Between the two requests there is no goal to pause.
    await this.renewing?.catch(() => {})
    await this.request('thread/goal/set', { threadId, origin: 'user', status: 'paused' }, timeoutMs).catch(() => {})
  }

  async resume(threadId: string): Promise<void> {
    await this.request('thread/goal/set', { threadId, origin: 'user', status: 'active' })
  }

  /** With its status: an objective put over a paused goal would stay paused. */
  async begin(threadId: string, objective: string): Promise<void> {
    await this.request('thread/goal/set', { threadId, origin: 'user', objective, status: 'active' })
  }

  /**
   * Sets the same goal anew. One that came with a fork begins no turn, whatever its status, until a turn has run there or
   * it is another goal; Codex keeps that across a restart and reports it nowhere.
   */
  renew(threadId: string): Promise<void> {
    const goal = this.current
    if (goal?.status !== 'active') return Promise.resolve()
    const { objective, tokenBudget } = goal
    this.renewing = this.send('thread/goal/clear', { threadId, origin: 'user' }, REQUEST_MS, () => {})
      .then(() =>
        this.request('thread/goal/set', { threadId, origin: 'user', objective, status: 'active', ...(tokenBudget ? { tokenBudget } : {}) }),
      )
      .then(() => {})
      .finally(() => {
        this.renewing = undefined
      })
    return this.renewing
  }

  async clear(threadId: string): Promise<void> {
    await this.send('thread/goal/clear', { threadId, origin: 'user' }, REQUEST_MS, () => this.cleared())
  }

  /** The answer is read as it arrives: the turn a goal begins can be reported right behind it. */
  private request(method: string, params: unknown, timeoutMs = REQUEST_MS): Promise<unknown> {
    return this.send(method, params, timeoutMs, result => this.take(result))
  }

  private set(goal: NativeGoal | null): void {
    const before = this.current
    this.current = goal
    // Codex reports the goal again with every count of its tokens.
    if (before !== undefined && before?.objective === goal?.objective && before?.status === goal?.status) return
    this.changed()
  }
}

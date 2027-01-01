/**
 * Turns an agent begins by itself on a connection that speaks ACP. Each is offered to Latch as a turn of the session
 * (`WireHandlers.ownTurn`). One that Latch does not take is stopped, with its process where the agent does not end it,
 * and nothing more it does is reported.
 */
import type { OwnTurnCause } from '@latch-code/protocol'
import { isRecord } from './process.ts'
import { saysOfTurn, type OwnTurn } from './types.ts'

/** How long a turn that Latch did not take has to end, and how long a prompt waits for that. */
const REFUSED_TURN_MS = 10_000
/** How long a turn that only asks stays open for a call it was allowed, after the last word of that call. */
const ALLOWED_CALL_MS = 120_000
const OVER: ReadonlySet<unknown> = new Set(['completed', 'failed', 'cancelled'])

interface Work {
  /** Whether Latch shows it. */
  taken: Promise<boolean>
  /** The same, once it is known. */
  shown?: boolean
  /** Settles `OwnTurn.done`. */
  settle(result: unknown): void
  /** It was opened by a question alone: what waits for the person, and by its ID each call they allowed that still runs. */
  asks?: Map<unknown, NodeJS.Timeout | undefined>
}

/** Something the agent asks the person. */
interface Question {
  ask(): Promise<unknown>
  /** What it is answered when nobody is asked. */
  nobody: unknown
  /** It is about a call of a subagent's. */
  subagent: boolean
}

/** The call that the answer to a permission request allows, by its ID. */
function allowedCall(params: Record<string, unknown>, answer: unknown): string | undefined {
  const chosen = isRecord(answer) && isRecord(answer.outcome) ? answer.outcome.optionId : undefined
  if (typeof chosen !== 'string' || !Array.isArray(params.options) || !isRecord(params.toolCall)) return undefined
  const option: unknown = params.options.find(item => isRecord(item) && item.optionId === chosen)
  const { toolCallId } = params.toolCall
  return isRecord(option) && String(option.kind).startsWith('allow') && typeof toolCallId === 'string' ? toolCallId : undefined
}

/** Nobody answered: the person stopped the turn, or Latch closed the question. */
const unanswered = (answer: unknown) =>
  isRecord(answer) && (answer.action === 'cancel' || (isRecord(answer.outcome) && answer.outcome.outcome === 'cancelled'))

export class OwnWork {
  private readonly works = new Map<string, Work>()
  /** Sessions with a prompt that waits for such a turn to end: what goes on once it may be sent, or need not be. */
  private readonly waiting = new Map<string, (send: boolean) => void>()

  constructor(
    private readonly offer: (sessionId: string, turn: OwnTurn) => Promise<boolean>,
    private readonly cancel: (sessionId: string) => void,
    /** Ends the process: a turn that Latch did not take goes on in it, and nobody would see what it does. */
    private readonly abandon: () => void,
  ) {}

  get running(): boolean {
    return this.works.size > 0
  }

  has(sessionId: string): boolean {
    return this.works.has(sessionId)
  }

  /** Whether text can be added to such a turn of the session. */
  shown(sessionId: string): boolean {
    const work = this.works.get(sessionId)
    return work !== undefined && work.shown !== false
  }

  /** `asked`: the agent waits for the answer before it begins, so there is nothing to stop. */
  begin(sessionId: string, cause: OwnTurnCause, asked = false): Promise<boolean> {
    const running = this.works.get(sessionId)
    if (running) {
      // One that a question opened goes on as this turn, whose end the agent says.
      delete running.asks
      return running.taken
    }
    let settle!: Work['settle']
    const done = new Promise<unknown>((resolve, reject) => {
      settle = result => (result instanceof Error ? reject(result) : resolve(result))
    })
    done.catch(() => {})
    const work: Work = { taken: Promise.resolve(false), settle }
    this.works.set(sessionId, work)
    // A prompt that already waits goes first.
    const offered = this.waiting.has(sessionId) ? Promise.resolve(false) : this.offer(sessionId, { cause, done })
    work.taken = offered
      .catch(() => false)
      .then(taken => {
        work.shown = taken
        if (taken || this.works.get(sessionId) !== work) return taken
        if (asked) this.end(sessionId, undefined)
        else {
          this.cancel(sessionId)
          setTimeout(() => {
            // A prompt that waits for it shows what is left of it (`over`).
            if (this.works.get(sessionId) === work && !this.waiting.has(sessionId)) this.abandon()
          }, REFUSED_TURN_MS).unref()
        }
        return false
      })
    return work.taken
  }

  /** `result`: what `session/prompt` answers for such a turn, or the error it ended with. */
  end(sessionId: string, result: unknown): void {
    const work = this.works.get(sessionId)
    if (!work) return
    this.works.delete(sessionId)
    work.settle(result)
    this.waiting.get(sessionId)?.(true)
  }

  /**
   * What the agent asks the person while no turn runs, as a worker of its own may that goes on after the turn. It is asked
   * in a turn of its own, which is over once all it asked is answered and each call it was allowed has ended. Where Latch
   * does not take that turn, the runtime answers for nobody. A subagent that goes on after its turn asks without one.
   */
  asking(sessionId: string, params: Record<string, unknown>, { ask, nobody, subagent }: Question): Promise<unknown> {
    const running = this.works.get(sessionId)
    // In a turn that Latch does not take nobody is asked anything, for a subagent neither.
    if (running && !running.asks) return running.shown ? ask() : running.taken.then(taken => (taken ? ask() : nobody))
    if (subagent) return ask()
    if (!running) void this.begin(sessionId, 'other', true)
    const work = this.works.get(sessionId)!
    work.asks ??= new Map()
    const reply = ask()
    const waiting = {}
    work.asks.set(waiting, undefined)
    const answered = (answer?: unknown) => {
      if (!work.asks?.delete(waiting)) return
      const call = allowedCall(params, answer)
      if (call !== undefined) this.follow(sessionId, work, call)
      this.rest(sessionId, work, unanswered(answer) ? 'cancelled' : 'end_turn')
    }
    reply.then(answered, () => answered())
    return reply
  }

  private follow(sessionId: string, work: Work, call: string): void {
    clearTimeout(work.asks?.get(call))
    const timer = setTimeout(() => {
      if (work.asks?.delete(call)) this.rest(sessionId, work, 'end_turn')
    }, ALLOWED_CALL_MS)
    timer.unref()
    work.asks?.set(call, timer)
  }

  private rest(sessionId: string, work: Work, stopReason: string): void {
    if (work.asks?.size === 0 && this.works.get(sessionId) === work) this.end(sessionId, { stopReason })
  }

  /** A notification that was passed on, which may be a word of a call that such a turn waits for. */
  heard(method: string, params: unknown): void {
    if (!this.works.size || method !== 'session/update' || !isRecord(params) || !isRecord(params.update)) return
    const sessionId = String(params.sessionId)
    const work = this.works.get(sessionId)
    const { toolCallId, status } = params.update
    if (typeof toolCallId !== 'string' || !work?.asks?.has(toolCallId)) return
    if (!OVER.has(status)) return this.follow(sessionId, work, toolCallId)
    clearTimeout(work.asks.get(toolCallId))
    work.asks.delete(toolCallId)
    this.rest(sessionId, work, 'end_turn')
  }

  /** Whether a notification says what a turn that Latch did not take does. */
  hides(method: string, params: unknown): boolean {
    if (!isRecord(params) || typeof params.sessionId !== 'string') return false
    return this.works.get(params.sessionId)?.shown === false && saysOfTurn(params.sessionId, method, params)
  }

  /**
   * Before a prompt: waits for the end of a turn that Latch did not take, which the prompt would join otherwise. `false`:
   * the person stopped the prompt meanwhile, and it is not to be sent.
   */
  async over(sessionId: string, signal?: AbortSignal): Promise<boolean> {
    let late = false
    const release = () => this.waiting.get(sessionId)?.(true)
    // Out of time, the prompt may join that turn. What the turn says is shown from then on, as part of the prompt's.
    const timer = setTimeout(() => {
      late = true
      this.end(sessionId, undefined)
    }, REFUSED_TURN_MS)
    signal?.addEventListener('abort', release, { once: true })
    try {
      while (this.works.has(sessionId) && !late && !signal?.aborted) {
        if (!(await new Promise<boolean>(resolve => this.waiting.set(sessionId, resolve)))) return false
      }
      return true
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', release)
      this.waiting.delete(sessionId)
    }
  }

  /** The person stopped the session's turn: a prompt that still waits is not sent. */
  withdraw(sessionId: string): void {
    this.waiting.get(sessionId)?.(false)
  }

  close(error: Error): void {
    for (const sessionId of this.works.keys()) this.end(sessionId, error)
  }
}

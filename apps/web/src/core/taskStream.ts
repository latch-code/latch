import {
  MAX_TASK_TEXT_BYTES,
  scalarUtf8Length,
  taskDelta,
  taskMessages,
  taskStreamStamp,
  type Message,
  type TaskDetail,
  type TaskMessagesEvent,
  type TaskStateEvent,
  type TaskStreamStamp,
} from '@latch-code/protocol'
import type { StreamEvent } from './eventStream.ts'
import { parseTaskState, type OutsideUpdate } from './projection.ts'

interface Baseline {
  event: TaskStateEvent
  stream: TaskStreamStamp
  textBytes: number | undefined
  reasoningBytes: number | undefined
}
/**
 * `outside`: changes to rows before the newest page this connection holds, for older pages read meanwhile. A repair with
 * `history` means rows before or within what is held were removed or reordered: older pages held may no longer join.
 * `continuous`: a frame applied to this connection's own baseline, which keeps the older rows held current through
 * `outside`; a complete state is not, and older rows join it only as far as its `history.earlierSince` proves them.
 */
export type TaskStreamResult =
  | { kind: 'detail'; detail: TaskDetail; outside?: OutsideUpdate[]; continuous?: true }
  | { kind: 'ignore' }
  | { kind: 'repair'; history?: true }

/** A connection's immutable shadow, separate from HTTP and the currently published ProjectionGuard state. */
export class TaskStreamProjection {
  private baseline: Baseline | undefined
  constructor(
    private readonly instanceId: string,
    private readonly sessionId: string,
  ) {}
  reset(): void {
    this.baseline = undefined
  }

  receive(message: StreamEvent): TaskStreamResult {
    if (message.event === 'task-state') return this.full(message.data)
    if (message.event === 'task-messages') return this.messages(message.data)
    if (message.event !== 'task-delta') return { kind: 'ignore' }
    // A valid bounded suffix is far below this bound even if every character needs JSON escaping.
    if (message.data.length > 1_048_576) return { kind: 'repair' }
    let parsed: unknown
    try {
      parsed = JSON.parse(message.data)
    } catch {
      return { kind: 'repair' }
    }
    const delta = taskDelta(parsed)
    if (!delta) return { kind: 'repair' }
    if (delta.instanceId !== this.instanceId || delta.sessionId !== this.sessionId) return { kind: 'ignore' }
    const previous = this.baseline
    if (!previous || !sameSubscription(delta.stream, previous.stream)) return { kind: 'repair' }
    if (delta.stream.stateSeq <= previous.stream.stateSeq) return { kind: 'ignore' }
    const detail = previous.event.detail
    if (
      delta.baseSeq !== previous.stream.stateSeq
      || delta.revision < previous.event.revision
      || detail.summary.status !== 'running'
      || detail.summary.runId !== delta.runId
      || detail.liveMessageId !== delta.liveMessageId
      || previous.textBytes === undefined
      || delta.text.offset !== previous.textBytes
      || (delta.reasoning === null
        ? detail.liveReasoning !== undefined
        : detail.liveReasoning === undefined || previous.reasoningBytes === undefined || delta.reasoning.offset !== previous.reasoningBytes)
      || (delta.live === null
        ? detail.summary.live !== undefined
        : detail.summary.live === undefined || detail.summary.live.runId !== delta.runId)
    )
      return { kind: 'repair' }

    const { lastOutputAt: _oldOutput, ...retained } = detail
    const { lastOutputAt: _oldLiveOutput, ...oldLive } = detail.summary.live ?? {}
    const next: TaskDetail = {
      ...retained,
      summary: {
        ...detail.summary,
        updatedAt: delta.updatedAt,
        ...(delta.live
          ? {
              live: {
                ...(oldLive as NonNullable<TaskDetail['summary']['live']>),
                lastEventAt: delta.live.lastEventAt,
                ...(delta.live.lastOutputAt !== null ? { lastOutputAt: delta.live.lastOutputAt } : {}),
              },
            }
          : {}),
      },
      liveText: detail.liveText + delta.text.append,
      ...(delta.reasoning ? { liveReasoning: detail.liveReasoning! + delta.reasoning.append } : {}),
      cursor: delta.cursor,
      ...(delta.lastOutputAt !== null ? { lastOutputAt: delta.lastOutputAt } : {}),
      sync: { ...detail.sync, instanceId: delta.instanceId, revision: delta.revision, hostTime: delta.hostTime },
    }
    this.baseline = {
      event: {
        type: 'task-state',
        instanceId: delta.instanceId,
        sessionId: delta.sessionId,
        revision: delta.revision,
        hostTime: delta.hostTime,
        stream: delta.stream,
        detail: next,
      },
      stream: delta.stream,
      textBytes: previous.textBytes + scalarUtf8Length(delta.text.append)!,
      reasoningBytes: delta.reasoning === null ? undefined : previous.reasoningBytes! + scalarUtf8Length(delta.reasoning.append)!,
    }
    return { kind: 'detail', detail: next, continuous: true }
  }

  private full(data: string): TaskStreamResult {
    const event = parseTaskState(data)
    if (!event) return { kind: 'repair' }
    if (event.instanceId !== this.instanceId || event.sessionId !== this.sessionId) return { kind: 'ignore' }
    if (event.stream === undefined) {
      // No acknowledgement means the old full-state protocol, not permission to guess a delta baseline.
      this.reset()
      return { kind: 'detail', detail: event.detail }
    }
    const stream = taskStreamStamp(event.stream)
    if (!stream) return { kind: 'repair' }
    if (this.baseline) {
      if (!sameSubscription(stream, this.baseline.stream)) return { kind: 'repair' }
      if (stream.stateSeq <= this.baseline.stream.stateSeq) return { kind: 'ignore' }
      if (event.revision < this.baseline.event.revision) return { kind: 'repair' }
    }
    this.baseline = baselineOf(event, stream)
    return { kind: 'detail', detail: event.detail }
  }

  /**
   * Applies message-level changes to this connection's own baseline: unchanged messages, and every field the frame does
   * not name, keep the baseline's objects, so the transcript's projection and rows see them as the same.
   */
  private messages(data: string): TaskStreamResult {
    let parsed: unknown
    try {
      parsed = JSON.parse(data)
    } catch {
      return { kind: 'repair' }
    }
    const frame = taskMessages(parsed)
    if (!frame) return { kind: 'repair' }
    if (frame.instanceId !== this.instanceId || frame.sessionId !== this.sessionId) return { kind: 'ignore' }
    const previous = this.baseline
    if (!previous || !sameSubscription(frame.stream, previous.stream)) return { kind: 'repair' }
    if (frame.stream.stateSeq <= previous.stream.stateSeq) return { kind: 'ignore' }
    if (frame.baseSeq !== previous.stream.stateSeq || frame.revision < previous.event.revision) return { kind: 'repair' }
    const history = previous.event.detail.history
    const start = history?.start ?? 0
    // Only the newest whole turns are held: rows before `start` are not this connection's to change.
    if (start > 0 && (frame.messages.keep < start || (frame.messages.keep === start && previous.event.detail.messages.length > 0)))
      return { kind: 'repair', history: true }
    const applied = applyMessages(previous.event.detail.messages, frame.messages, start)
    if (!applied) return { kind: 'repair' }
    const { messages, outside } = applied
    const { sync: _sync, ...retained } = previous.event.detail as TaskDetail & Record<string, unknown>
    for (const key of frame.unset) delete retained[key]
    const next = {
      ...retained,
      ...frame.set,
      messages,
      ...(history ? { history: { ...history, total: start + messages.length } } : {}),
      sync: { instanceId: frame.instanceId, revision: frame.revision, hostTime: frame.hostTime },
    } as TaskDetail
    // The same checks a complete frame passes.
    if (next.summary?.id !== frame.sessionId || !Array.isArray(next.approvals) || typeof next.liveText !== 'string')
      return { kind: 'repair' }
    this.baseline = baselineOf(
      {
        type: 'task-state',
        instanceId: frame.instanceId,
        sessionId: frame.sessionId,
        revision: frame.revision,
        hostTime: frame.hostTime,
        stream: frame.stream,
        detail: next,
      },
      frame.stream,
      Object.hasOwn(frame.set, 'liveText') || frame.unset.includes('liveText') ? undefined : previous.textBytes,
      Object.hasOwn(frame.set, 'liveReasoning') || frame.unset.includes('liveReasoning') ? undefined : previous.reasoningBytes,
    )
    return { kind: 'detail', detail: next, continuous: true, ...(outside.length ? { outside } : {}) }
  }
}

const sameSubscription = (a: TaskStreamStamp, b: TaskStreamStamp) => a.protocol === b.protocol && a.subscriptionId === b.subscriptionId

function measured(text: string | undefined): number | undefined {
  const bytes = typeof text === 'string' ? scalarUtf8Length(text) : undefined
  return bytes !== undefined && bytes <= MAX_TASK_TEXT_BYTES ? bytes : undefined
}

/** Byte counts carried over only when the text they measure is the baseline's own. */
function baselineOf(event: TaskStateEvent, stream: TaskStreamStamp, textBytes?: number, reasoningBytes?: number): Baseline {
  return {
    event,
    stream,
    textBytes: textBytes ?? measured(event.detail.liveText),
    reasoningBytes: reasoningBytes ?? measured(event.detail.liveReasoning),
  }
}

/**
 * The baseline's messages changed as the frame says, or undefined when the frame does not fit them exactly. `base` is
 * the session's messages from `start` on; the frame's indexes are the session's own.
 */
function applyMessages(
  base: readonly Message[],
  changes: TaskMessagesEvent['messages'],
  start: number,
): { messages: Message[]; outside: OutsideUpdate[] } | undefined {
  if (changes.from !== start + base.length) return
  // Rows outside this subscription's tail can only be replaced whole, even if HTTP has since read them.
  if (changes.update.some(change => change.steps && change.index < start)) return
  const outside: OutsideUpdate[] = []
  if (changes.keep === changes.from && changes.append.length === 0) {
    if (changes.update.length === 0) return { messages: base as Message[], outside }
    if (changes.update.every(update => update.index < start)) return { messages: base as Message[], outside: changes.update.slice() }
  }
  const next = base.slice(0, changes.keep - start)
  for (const { index, message, steps } of changes.update) {
    if (index < start) {
      outside.push({ index, message })
      continue
    }
    const current = next[index - start]
    if (current?.id !== message.id) return
    if (!steps) {
      next[index - start] = message
      continue
    }
    const before = current.subagent?.steps
    const child = message.subagent
    if (!child || !Array.isArray(before) || before.length !== steps.from || before[steps.keep - 1]?.id !== steps.lastId) return
    const updated = steps.keep === before.length && child.steps.length === 0 ? before : before.slice(0, steps.keep).concat(child.steps)
    next[index - start] = { ...message, subagent: { ...child, steps: updated } }
  }
  for (const message of changes.append) next.push(message)
  return { messages: next, outside }
}

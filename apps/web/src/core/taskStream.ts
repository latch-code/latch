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
import { parseTaskState } from './projection.ts'

interface Baseline {
  event: TaskStateEvent
  stream: TaskStreamStamp
  textBytes: number | undefined
  reasoningBytes: number | undefined
}
export type TaskStreamResult = { kind: 'detail'; detail: TaskDetail } | { kind: 'ignore' } | { kind: 'repair' }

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
    return { kind: 'detail', detail: next }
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
    const messages = applyMessages(previous.event.detail.messages, frame.messages)
    if (!messages) return { kind: 'repair' }
    const { sync: _sync, ...retained } = previous.event.detail as TaskDetail & Record<string, unknown>
    for (const key of frame.unset) delete retained[key]
    const next = {
      ...retained,
      ...frame.set,
      messages,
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
    return { kind: 'detail', detail: next }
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

/** The baseline's messages changed as the frame says, or undefined when the frame does not fit them exactly. */
function applyMessages(base: readonly Message[], changes: TaskMessagesEvent['messages']): Message[] | undefined {
  if (changes.from !== base.length) return
  if (changes.keep === base.length && changes.update.length === 0 && changes.append.length === 0) return base as Message[]
  const next = base.slice(0, changes.keep)
  for (const { index, message } of changes.update) {
    if (next[index]?.id !== message.id) return
    next[index] = message
  }
  for (const message of changes.append) next.push(message)
  return next
}

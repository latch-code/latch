import { ResumeLog } from '@latch-code/link-wire'
import type { ChangeEvent, TaskStateEvent } from '@latch-code/protocol'
import { nativeJsonFits } from './native-json.ts'
import { taskTextExceeds } from './task-content.ts'

type Event = ChangeEvent | TaskStateEvent
const MAX_EVENT_BYTES = 1_048_000

/** One bounded Host-run history, before per-reader selection. Never stores credentials or request bodies. */
export class NativeReplay {
  private readonly log: ResumeLog<{ event: Event; frame: string; bytes: number }>
  private readonly bodyRefreshes = new WeakMap<Event, string>()
  private readonly entries = new WeakMap<Event, { sequence: number; frame: string; bytes: number }>()
  private readonly active: () => boolean
  constructor(
    readonly epoch: string,
    options?: { active?: () => boolean },
  ) {
    this.active = options?.active ?? (() => true)
    this.log = new ResumeLog(epoch, 256, { maxBytes: 2_097_152, measure: value => value.bytes })
  }
  publish(event: Event): Event {
    // When no native transport or native subscriber is active, skip serializing and retaining bulky task-state payloads.
    if (event.type === 'task-state' && !this.active()) return event
    let payload = event.type === 'task-state' && taskTextExceeds(event.detail, MAX_EVENT_BYTES) ? undefined : JSON.stringify(event)
    // A state the phone's decoder cannot hold is read again as a shaped detail instead.
    if (payload === undefined || Buffer.byteLength(payload) > MAX_EVENT_BYTES || (event.type === 'task-state' && !nativeJsonFits(event)))
      payload = JSON.stringify({ type: 'refresh', instanceId: event.instanceId, revision: event.revision })
    // Keep an immutable serialization, so a driver cannot mutate retained history after the size check.
    const value = JSON.parse(payload) as Event
    const sequence = this.log.currentSequence() + 1,
      frame = `id: ${this.epoch}:${sequence}\nevent: ${value.type}\ndata: ${payload}\n\n`,
      bytes = Buffer.byteLength(frame)
    const entry = this.log.append({ event: value, frame, bytes })
    this.entries.set(value, { sequence: entry.sequence, frame, bytes })
    if (event.type === 'task-state' && value.type === 'refresh') this.bodyRefreshes.set(value, event.sessionId)
    return value
  }
  cursor(): string {
    return `${this.epoch}:${this.log.currentSequence()}`
  }
  cursorOf(event: Event): string | undefined {
    const entry = this.entries.get(event)
    return entry ? `${this.epoch}:${entry.sequence}` : undefined
  }
  frame(event: Event): string | undefined {
    return this.entries.get(event)?.frame
  }
  frameBytes(event: Event): number | undefined {
    return this.entries.get(event)?.bytes
  }
  bodyRefreshSession(event: Event): string | undefined {
    return this.bodyRefreshes.get(event)
  }
  resume(epoch: string, after: number, sessionId: string | undefined): { kind: 'events'; events: Event[] } | { kind: 'checkpoint' } {
    const result = this.log.resume(epoch, after, () => ({
      event: { type: 'refresh' as const, instanceId: this.epoch, revision: 0 },
      frame: '',
      bytes: 0,
    }))
    if (result.kind !== 'events') return { kind: 'checkpoint' }
    return {
      kind: 'events',
      events: result.events
        .map(item => item.value.event)
        .filter(event => {
          const body = event.type === 'task-state' ? event.sessionId : this.bodyRefreshSession(event)
          return body !== undefined ? body === sessionId : event.type !== 'tasks-invalidated' || event.sessionId !== sessionId
        }),
    }
  }
}

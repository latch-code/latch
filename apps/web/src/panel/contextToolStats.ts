import type { ContextPanelToolCount, Message, SessionContext } from '@latch-code/protocol'
import { shownToolState, toolDuration, type ShownToolState } from '../conversation.ts'

export interface CachedToolTiming {
  state: ShownToolState
  failed: boolean
  exactMs: number | undefined
  roundedMs: number | undefined
  interval: [number, number] | undefined
}

interface ToolTimingCacheEntry extends CachedToolTiming {
  rawState: Message['state']
  text: string
  startedAt: string | undefined
  completedAt: string | undefined
  createdAt: string | undefined
  interrupted: boolean | undefined
  tool: Message['tool']
  toolOutput: string | undefined
  toolDecision: NonNullable<Message['tool']>['decision']
  toolBlocked: NonNullable<Message['tool']>['blocked']
}

const toolTimingCache = new WeakMap<Message, ToolTimingCacheEntry>()

export function cachedToolTiming(message: Message): CachedToolTiming {
  const cached = toolTimingCache.get(message)
  if (
    cached
    && cached.rawState === message.state
    && cached.text === message.text
    && cached.startedAt === message.startedAt
    && cached.completedAt === message.completedAt
    && cached.createdAt === message.createdAt
    && cached.interrupted === message.interrupted
    && cached.tool === message.tool
    && cached.toolOutput === message.tool?.output
    && cached.toolDecision === message.tool?.decision
    && cached.toolBlocked === message.tool?.blocked
  ) {
    return cached
  }
  const state = shownToolState(message)
  const failed = state === 'failed'
  let exactMs: number | undefined
  let roundedMs: number | undefined
  let interval: [number, number] | undefined
  if ((state === 'completed' || state === 'failed') && message.startedAt && message.completedAt) {
    const timing = toolDuration(message, 0)
    if (timing && !timing.live && timing.ms >= 0) {
      exactMs = timing.ms
      roundedMs = Math.round(timing.ms)
      const s = Date.parse(message.startedAt)
      const e = Date.parse(message.completedAt)
      if (Number.isFinite(s) && Number.isFinite(e) && e >= s) interval = [s, e]
    }
  }
  const entry: ToolTimingCacheEntry = {
    rawState: message.state,
    text: message.text,
    startedAt: message.startedAt,
    completedAt: message.completedAt,
    createdAt: message.createdAt,
    interrupted: message.interrupted,
    tool: message.tool,
    toolOutput: message.tool?.output,
    toolDecision: message.tool?.decision,
    toolBlocked: message.tool?.blocked,
    state,
    failed,
    exactMs,
    roundedMs,
    interval,
  }
  toolTimingCache.set(message, entry)
  return entry
}

export function countContextTools(messages: readonly Message[], nameOf: (message: Message) => string): SessionContext['tools'] {
  const groups = new Map<string, ContextPanelToolCount>()
  let total = 0
  let failures = 0
  for (const message of messages) {
    if (message.role !== 'tool' || message.subagent) continue
    const name = nameOf(message)
    const group = groups.get(name) ?? { name, calls: 0, failed: 0, longestMs: 0 }
    group.calls++
    total++
    const timing = cachedToolTiming(message)
    if (timing.failed) {
      group.failed++
      failures++
    }
    if (timing.exactMs !== undefined) group.longestMs = Math.max(group.longestMs, timing.exactMs)
    groups.set(name, group)
  }
  return {
    groups: [...groups.values()].sort((a, b) => b.calls - a.calls || b.failed - a.failed || a.name.localeCompare(b.name)),
    total,
    failures,
  }
}

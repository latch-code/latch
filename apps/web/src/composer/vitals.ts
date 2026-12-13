import { addHistoryUsage, earlierFacts, type Message, type TaskDetail, type TaskSummary, type TokenUsage } from '@latch-code/protocol'
import { contextTotals, type ContextTotals } from './sessionTotals.ts'

/** From this share of the window on, the context ring turns amber. */
const CONTEXT_NEAR = 80

/**
 * What a session has done and used, for the line under its input: each item only when a real source reported it, never
 * estimated. Turns and steps are Latch's own record of the session; tokens, their cached share and the context are the
 * Harness's reports or, for a session through a model service, what Latch's gateway counted.
 */
export interface SessionVitals {
  /** Turns the person started, and the tool calls the agent made in them. */
  turns?: { turns: number; steps: number }
  /** Output tokens a second of the running turn: the Harness's own token count over its own streaming times. */
  speed?: number
  tokens?: {
    usage: TokenUsage
    total: number
    /** Cached input ÷ input, in whole percent; only when the source reported cached input. */
    cached?: number
    /** Who counted them: the Harness, or Latch's gateway. */
    by: 'harness' | 'gateway'
  }
  context?: ContextTotals & { near: boolean }
}

/** Speeds from a moment of streaming are noise. */
const MIN_STREAM_MS = 300

function addUsage(a: TokenUsage | undefined, b: TokenUsage): TokenUsage {
  if (!a) return { ...b }
  const sum: TokenUsage = { inputTokens: a.inputTokens + b.inputTokens, outputTokens: a.outputTokens + b.outputTokens }
  for (const part of ['cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'] as const)
    if (a[part] !== undefined && b[part] !== undefined) sum[part] = a[part] + b[part]
  return sum
}

interface MessageVitalsScan {
  turns: number
  steps: number
  latest?: Message | undefined
  routed?: TokenUsage | undefined
}

const messageScanCache = new WeakMap<readonly Message[], MessageVitalsScan>()

function scanMessages(messages: readonly Message[]): MessageVitalsScan {
  const cached = messageScanCache.get(messages)
  if (cached !== undefined) return cached
  let turns = 0
  let steps = 0
  let latest: Message | undefined
  let routed: TokenUsage | undefined
  for (const message of messages) {
    if (message.role === 'user' && !message.steered) {
      turns++
      latest = message
    } else if (message.role === 'tool' && !message.subagent) {
      steps++
    }
    if (message.role === 'user' && message.turn?.routed?.models) {
      for (const model of message.turn.routed.models) {
        if (model.usage) routed = addUsage(routed, model.usage)
      }
    }
  }
  const result: MessageVitalsScan = { turns, steps, latest, routed }
  messageScanCache.set(messages, result)
  return result
}

export function sessionVitals(
  summary: Pick<TaskSummary, 'id' | 'usage' | 'status'>,
  detail: Pick<TaskDetail, 'summary' | 'messages' | 'usageReport' | 'history'> | null | undefined,
): SessionVitals {
  const own = detail?.summary.id === summary.id ? detail : undefined
  const vitals: SessionVitals = {}
  const scan = own?.messages ? scanMessages(own.messages) : undefined
  // The turns before the pages held count as the Host counted them (docs/STREAMING.md#分段读取历史).
  const earlier = earlierFacts(own)
  const turns = (scan?.turns ?? 0) + earlier.turns
  if (scan && turns > 0) vitals.turns = { turns, steps: scan.steps + earlier.steps }
  const routed = summary.usage ? undefined : scan && addHistoryUsage(earlier.routed, scan.routed)
  const usage = summary.usage ?? routed
  if (usage && usage.inputTokens + usage.outputTokens > 0) {
    const cached =
      usage.cacheReadTokens !== undefined && usage.inputTokens > 0
        ? Math.min(100, Math.round((usage.cacheReadTokens / usage.inputTokens) * 100))
        : undefined
    vitals.tokens = {
      usage,
      total: usage.inputTokens + usage.outputTokens,
      ...(cached !== undefined ? { cached } : {}),
      by: routed ? 'gateway' : 'harness',
    }
  }
  const running = summary.status === 'running' || summary.status === 'waiting-approval'
  const stats = scan?.latest?.turn
  // Both from the Harness: the turn's output tokens and how long its output streamed by its own times.
  if (running && stats?.stream && stats.stream.ms >= MIN_STREAM_MS)
    vitals.speed = Math.round(stats.stream.outputTokens / (stats.stream.ms / 1000))
  const context = contextTotals(own?.usageReport)
  if (context) vitals.context = { ...context, near: context.percent !== undefined && context.percent >= CONTEXT_NEAR }
  return vitals
}

/** Whether there is anything to show. */
export const hasVitals = (vitals: SessionVitals) => Object.values(vitals).some(value => value !== undefined)

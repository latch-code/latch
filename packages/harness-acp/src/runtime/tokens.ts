/** Counting tokens: what an agent reports, as `TokenUsage`, and sums that stay whole and finite. */
import type { TokenUsage } from '@latch-code/protocol'
import type { TurnTokens } from '../protocol.ts'

/** ACP's names for the parts as `TokenUsage` names them; a part that was not reported stays out. */
export function tokenUsage(reported: TurnTokens): TokenUsage {
  return {
    inputTokens: reported.inputTokens,
    outputTokens: reported.outputTokens,
    ...(typeof reported.cachedReadTokens === 'number' ? { cacheReadTokens: reported.cachedReadTokens } : {}),
    ...(typeof reported.cachedWriteTokens === 'number' ? { cacheWriteTokens: reported.cachedWriteTokens } : {}),
    ...(typeof reported.thoughtTokens === 'number' ? { reasoningTokens: reported.thoughtTokens } : {}),
  }
}

/** Two model calls' counts as one: a part is kept only when both reported it. Undefined when a sum is not exact. */
export function addCallTokens(a: TurnTokens | undefined, b: TurnTokens): TurnTokens | undefined {
  if (!a) return exactTokens(b) ? b : undefined
  const both = (x: number | null | undefined, y: number | null | undefined) =>
    typeof x === 'number' && typeof y === 'number' ? { value: x + y } : undefined
  const read = both(a.cachedReadTokens, b.cachedReadTokens)
  const write = both(a.cachedWriteTokens, b.cachedWriteTokens)
  const thought = both(a.thoughtTokens, b.thoughtTokens)
  const sum: TurnTokens = {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    ...(read ? { cachedReadTokens: read.value } : {}),
    ...(write ? { cachedWriteTokens: write.value } : {}),
    ...(thought ? { thoughtTokens: thought.value } : {}),
  }
  return exactTokens(sum) ? sum : undefined
}

/** Every count whole and within what a number holds exactly, so a sum of them survives the store's schema. */
function exactTokens(tokens: TurnTokens): boolean {
  const parts = [tokens.inputTokens, tokens.outputTokens, tokens.cachedReadTokens, tokens.cachedWriteTokens, tokens.thoughtTokens]
  return parts.every(value => value == null || (Number.isSafeInteger(value) && value >= 0))
}

const TOKEN_PARTS = ['cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens'] as const

export function precedesTokens(earlier: TokenUsage, later: TokenUsage): boolean {
  return (
    earlier.inputTokens <= later.inputTokens
    && earlier.outputTokens <= later.outputTokens
    && TOKEN_PARTS.every(part => earlier[part] === undefined || later[part] === undefined || earlier[part] <= later[part])
  )
}

function combineTokens(a: TokenUsage, b: TokenUsage | undefined, sign: 1 | -1): TokenUsage {
  // Counts stay whole and finite whatever an agent said: a session total of Infinity would be stored as null, which the
  // store's schema then refuses, and the Harness's sessions would no longer open.
  const at = (value: number) => (Number.isFinite(value) ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.round(value))) : 0)
  const usage: TokenUsage = {
    inputTokens: at(a.inputTokens + sign * (b?.inputTokens ?? 0)),
    outputTokens: at(a.outputTokens + sign * (b?.outputTokens ?? 0)),
  }
  // A part is known only when both sides reported it (or there is no other side).
  for (const part of TOKEN_PARTS)
    if (a[part] !== undefined && (!b || b[part] !== undefined)) usage[part] = at(a[part] + sign * (b?.[part] ?? 0))
  return usage
}

export const addTokens = (base: TokenUsage | undefined, turn: TokenUsage) => combineTokens(turn, base, 1)
export const subtractTokens = (total: TokenUsage, base: TokenUsage | undefined) => combineTokens(total, base, -1)

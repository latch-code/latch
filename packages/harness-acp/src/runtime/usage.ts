/**
 * Tokens and cost as the harness reported them: the session's total and each turn's part of it, and the record of a
 * settled turn that the Host keeps. Nothing here estimates what was not reported.
 */
import { isoTime } from '@latch-code/core/node-kit'
import type { TokenUsage } from '@latch-code/protocol'
import type { HarnessTurnRecord } from '@latch-code/sdk'
import { modelName } from '../mapping.ts'
import { promptResult, RpcError, type TurnTokens } from '../protocol.ts'
import { editableRow, type StoredRow } from '../rows.ts'
import type { AcpRecord } from '../store.ts'
import type { RuntimeContext } from './context.ts'
import { isObject } from './helpers.ts'
import { addTokens, precedesTokens, subtractTokens, tokenUsage } from './tokens.ts'
import type { AcpState, AcpTask, Run } from './types.ts'

export function effectiveSessionUsage(task: AcpTask): TokenUsage | undefined {
  if (task.acp.sessionUsage) return task.acp.sessionUsage
  // Sessions saved before `sessionUsage` existed kept a single fresh context's cumulative count in `summary.usage`.
  if (task.summary.usage && !task.acp.contextCleared && !task.acp.earlierSessionIds?.length && !task.acp.imported && !task.acp.fork?.native)
    return task.summary.usage
  return undefined
}

function hasUnmeasuredOrigin(task: AcpTask): boolean {
  if (task.acp.sessionUnmeasuredOrigin) return true
  if (
    !task.acp.contextCleared
    && !task.acp.earlierSessionIds?.length
    && (task.acp.imported !== undefined || task.acp.fork?.native === true)
    && task.acp.sessionUsage === undefined
    && task.acp.sessionOriginUsage === undefined
  )
    return true
  return false
}

/** Baselines from the bound agent session right before `session/prompt` goes out (after `clearContext` and `ownFork`). */
export function prepareTurnUsage(task: AcpTask, run: Run): void {
  const index = run.userMessageId === undefined ? -1 : task.messages.findIndex(item => item.id === run.userMessageId)
  const freshAt =
    index < 0 ? -1 : task.messages.slice(0, index + 1).findLastIndex(item => item.role === 'user' && item.freshContext === true)
  const contextStartedFresh =
    freshAt >= 0
    || (!task.acp.imported && (!task.acp.fork?.native || (task.acp.sessionOriginUsage === undefined && !task.acp.sessionUnmeasuredOrigin)))
  const firstInContext =
    index >= 0 && !task.messages.slice(Math.max(0, freshAt), index).some(item => item.role === 'user' && !item.steered && !item.imported)
  const sessionBase = effectiveSessionUsage(task)
  const startedAtZero = contextStartedFresh && firstInContext && sessionBase === undefined && !hasUnmeasuredOrigin(task)
  run.tokens = {
    ...(task.summary.usage ? { base: structuredClone(task.summary.usage) } : {}),
    ...(sessionBase ? { sessionBase: structuredClone(sessionBase) } : {}),
    ...(startedAtZero ? { startedAtZero: true } : {}),
  }
  const cost = task.usageReport?.cost ?? task.acp.sessionCost
  if (cost) run.costBase = { ...cost }
  else delete run.costBase
}

/**
 * Tokens the Harness reported, for the whole session or for this turn (`scope`): the session's total and this turn's
 * part, each derived from the other with the count from before the turn. Never estimated: what was not reported stays
 * out.
 */
export function noteTokens(
  task: AcpTask,
  run: Run | undefined,
  reported: TurnTokens,
  scope: 'session' | 'turn',
  stream?: { outputTokens: number; ms: number },
): boolean {
  const usage = tokenUsage(reported)
  if (scope === 'session') {
    const unmeasuredOrigin = hasUnmeasuredOrigin(task)
    task.acp.sessionUsage = usage
    if (unmeasuredOrigin) {
      task.acp.sessionOriginUsage = usage
      delete task.acp.sessionUnmeasuredOrigin
    } else {
      const contextUsage = subtractTokens(usage, task.acp.sessionOriginUsage)
      task.summary.usage = addTokens(task.acp.priorContextsUsage, contextUsage)
    }
    if (run) {
      const hasBase = run.tokens?.sessionBase !== undefined || run.tokens?.startedAtZero === true
      const turn = hasBase ? subtractTokens(usage, run.tokens?.sessionBase) : undefined
      run.tokens = { ...run.tokens, total: usage, ...(turn ? { turn } : {}), scope }
    }
  } else {
    const base = run ? run.tokens?.base : task.summary.usage
    task.summary.usage = addTokens(base, usage)
    if (run) run.tokens = { ...run.tokens, turn: usage, scope }
  }
  if (run && stream) run.tokens = { ...run.tokens, stream }
  return showTurnTokens(task, run)
}

function showTurnTokens(task: AcpTask, run: Run | undefined): boolean {
  const index = run?.userMessageId === undefined ? -1 : task.messages.findIndex(item => item.id === run.userMessageId)
  if (task.messages[index]?.role === 'user' && run?.tokens?.turn) {
    const prompt = editableRow(task.messages, index)
    prompt.turn = { ...prompt.turn, usage: run.tokens.turn, ...(run.tokens.stream ? { stream: run.tokens.stream } : {}) }
    return true
  }
  return false
}

/** An identified previous turn may refine the baseline independently of the session's newer cumulative sample. */
export function rebaseCodexTokens(task: AcpTask, run: Run, previous: TokenUsage): { rebased: boolean; shown?: boolean } {
  const { sessionBase, total } = run.tokens ?? {}
  if ((sessionBase && !precedesTokens(sessionBase, previous)) || (total && !precedesTokens(previous, total))) return { rebased: false }
  run.tokens = { ...run.tokens, sessionBase: previous, ...(total ? { turn: subtractTokens(total, previous) } : {}) }
  const index = run.userMessageId === undefined ? -1 : task.messages.findIndex(item => item.id === run.userMessageId)
  const earlier = index > 0 ? task.messages.slice(0, index).findLast(item => item.role === 'user' && !item.steered) : undefined
  if (earlier && task.acp.turnSessionTotals?.[earlier.id])
    task.acp.turnSessionTotals[earlier.id] = { ...task.acp.turnSessionTotals[earlier.id], usage: structuredClone(previous) }
  return { rebased: true, shown: showTurnTokens(task, run) }
}

export function promptAnswerTokens(ctx: RuntimeContext, result: unknown): TurnTokens | undefined {
  const parsed = promptResult.safeParse(result)
  return parsed.success ? (parsed.data.usage ?? ctx.selection.profile?.turnUsage?.(result)) : undefined
}

export function promptErrorTokens(error: unknown): TurnTokens | undefined {
  const rawUsage = error instanceof RpcError && isObject(error.data) ? (error.data as { usage?: unknown }).usage : undefined
  return rawUsage !== undefined ? (promptResult.safeParse({ stopReason: 'end_turn', usage: rawUsage }).data?.usage ?? undefined) : undefined
}

/** What accounting uses of the runtime. `state` is replaced while the runtime starts, so it is read each time. */
interface UsageAccountingHost {
  readonly state: AcpState
}

export class UsageAccounting {
  /** Turn records waiting on the Host's read of their tokens (`readTurnUsage`). */
  readonly usageReads = new Set<Promise<void>>()

  constructor(
    private readonly context: RuntimeContext,
    private readonly host: UsageAccountingHost,
  ) {}

  /**
   * A settled turn on the Harness's own login, for the Host's usage record: the same turn usage the prompt now carries.
   * A session total with nothing reported before this turn includes what the session used before Latch ran it (a
   * session brought in, a native fork without a measured baseline, or a Harness that began reporting late): unless the
   * agent session started empty on this turn, its tokens and cost are left out rather than counted as this turn's.
   */
  reportTurn(task: AcpTask, run: Run, prompt: StoredRow): void {
    if (!this.context.options.turnEnded || !prompt.turn?.endedAt) return
    const index = task.messages.indexOf(prompt)
    const turn = index >= 0 ? task.messages.slice(index + 1) : []
    const startedAtZero = Boolean(run.tokens?.startedAtZero)
    const usage =
      run.tokens?.turn && (run.tokens.scope !== 'session' || run.tokens.sessionBase !== undefined || startedAtZero)
        ? run.tokens.turn
        : undefined
    const now = task.usageReport?.cost
    const base = run.costBase
    const cost =
      now && (base ? base.currency === now.currency : startedAtZero) && now.amount - (base?.amount ?? 0) >= 0
        ? { amount: now.amount - (base?.amount ?? 0), currency: now.currency }
        : undefined
    const model =
      turn.findLast(message => message.role === 'assistant' && message.model)?.model ?? modelName(task.config) ?? task.summary.model
    const record: HarnessTurnRecord = {
      sessionId: task.summary.id,
      startedAt: isoTime(run.clock.startedAt),
      endedAt: prompt.turn.endedAt,
      ...(prompt.turn.activeMs !== undefined ? { activeMs: prompt.turn.activeMs } : {}),
      ...(run.firstOutputAt !== undefined ? { firstOutputMs: Math.max(0, run.firstOutputAt - run.clock.startedAt) } : {}),
      // Only the turn that waited for the process to start: a later turn on it did not.
      ...(run.live?.handshakeMs !== undefined && run.live.startedAt >= run.clock.startedAt ? { handshakeMs: run.live.handshakeMs } : {}),
      steps: turn.filter(message => message.role === 'tool' && !message.subagent).length,
      ...(model ? { model } : {}),
      ...(task.summary.workspaceId ? { projectId: task.summary.workspaceId } : {}),
      ...(run.live?.account ? { account: run.live.account } : {}),
      ...(usage ? { usage } : {}),
      ...(cost && cost.amount > 0 ? { cost } : {}),
    }
    const read = this.context.limits.readTurnUsage
    const agentSessionId = run.acpSessionId
    const from = run.clock.startedAt
    const to = Date.parse(prompt.turn.endedAt)
    // The agent said nothing about this turn's tokens: the Host may read them from the CLI's record of this session, one
    // Latch started (not one brought in), and the line waits for that read.
    if (read && !run.tokens?.turn && agentSessionId && task.acp.imported?.agentSessionId !== agentSessionId && Number.isFinite(to)) {
      const signal = AbortSignal.timeout(this.context.limits.turnUsageReadMs)
      // The hook is the Host's, but a read that never settles must neither hold the driver's close nor lose the turn: past
      // its time the line is written without tokens, whatever the hook does later.
      let timer: ReturnType<typeof setTimeout> | undefined
      const late = new Promise<undefined>(resolve => {
        timer = setTimeout(() => resolve(undefined), this.context.limits.turnUsageReadMs + 1_000)
      })
      const pending = Promise.race([read({ sessionId: agentSessionId, cwd: task.acp.cwd, from, to, signal }).catch(() => undefined), late])
        .then(found => this.sendTurn(found ? { ...record, usage: found } : record))
        .finally(() => clearTimeout(timer))
      this.usageReads.add(pending)
      void pending.finally(() => this.usageReads.delete(pending))
      return
    }
    this.sendTurn(record)
  }

  private sendTurn(record: HarnessTurnRecord): void {
    try {
      this.context.options.turnEnded?.(record)
    } catch {
      // The record is the Host's; a failure there never touches the session.
    }
  }

  recordReportedTokens(run: Run, fromWire: TurnTokens | undefined): void {
    const task = this.host.state.tasks[run.taskId]
    const said = fromWire ?? (run.calls === 'unknown' ? undefined : run.calls)
    const reported =
      said && this.context.selection.profile?.inputExcludesCache
        ? { ...said, inputTokens: said.inputTokens + (said.cachedReadTokens ?? 0) + (said.cachedWriteTokens ?? 0) }
        : said
    // Agents disagree on whether this counts the turn or the session; the profile says which, and the session otherwise.
    const scope = this.context.selection.profile?.usageScope ?? 'session'
    // Direct Codex already sent its total as a live update. Its prompt answer can precede a newer session-wide total.
    const countedLive = this.context.selection.profile?.wire === 'codex' && !task?.acp.route
    if (reported && task && scope !== 'none' && !countedLive) noteTokens(task, run, reported, scope)
  }

  /** The source session's cumulative session-scoped tokens and cost at `through`, when Latch observed them. */
  forkSessionBaseline(
    fork: NonNullable<AcpRecord['fork']>,
    through: string,
  ): { usage?: TokenUsage; cost?: { amount: number; currency: string } } {
    const source = this.host.state.tasks[fork.taskId]
    if (!source) return {}
    const recorded = source.acp.turnSessionTotals?.[through]
    if (recorded?.usage || recorded?.cost) return recorded
    const end = source.messages.findIndex(message => message.id === fork.upToMessageId)
    if (end < 0) return {}
    const later = source.messages.slice(end + 1)
    if (!later.some(message => message.role === 'user' && !message.steered)) {
      const usage = effectiveSessionUsage(source)
      const cost = source.usageReport?.cost ?? source.acp.sessionCost
      return { ...(usage ? { usage } : {}), ...(cost ? { cost } : {}) }
    }
    if (hasUnmeasuredOrigin(source)) return {}
    const freshAt = source.messages.slice(0, end + 1).findLastIndex(message => message.role === 'user' && message.freshContext === true)
    const users = source.messages
      .slice(Math.max(0, freshAt), end + 1)
      .filter(message => message.role === 'user' && !message.steered && !message.imported)
    if (!users.length || users.some(message => !message.turn?.usage)) return {}
    let sum = source.acp.sessionOriginUsage ? structuredClone(source.acp.sessionOriginUsage) : undefined
    for (const user of users) sum = addTokens(sum, user.turn!.usage!)
    return sum ? { usage: sum } : {}
  }
}

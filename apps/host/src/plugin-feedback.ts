import { parsePartialPluginReplyFence, type TaskDetail, type ToolKind } from '@latch-code/protocol'
import {
  AppError,
  type PluginFeedbackEvent,
  type PluginFeedbackHandler,
  type PluginTurnFeedbackPhase,
  type PluginTurnOutcome,
} from '@latch-code/sdk'
import { validPluginReplyText, type OpenReplyEvent } from './plugin-replies.ts'
import { workPostTurn } from './work-threads.ts'

/** How long a plugin has to process one best-effort feedback notification before its lease is left to time out. */
const FEEDBACK_TIMEOUT_MS = 10_000
/** Minimum interval between progress updates for one turn, coalescing rapid stream deltas. */
const DEFAULT_THROTTLE_MS = 250
/** Settled turn IDs kept in memory so late notifications never re-open a finished turn. */
const MAX_FINISHED = 512

export interface FeedbackLease {
  handler: PluginFeedbackHandler
  isCurrent(): boolean
  release(): void
}

export interface PluginFeedbackOptions {
  now?: () => number
  throttleMs?: number
  /** Fast check: while no active plugin registered a feedback handler, nothing reads sessions or tracks turns. */
  anyFeedback(): boolean
  /** Whether the exact plugin generation behind this event currently receives turn feedback. */
  offersFeedback(pluginId: string, revision: string): boolean
  /** Open outside events of `sessionId` waiting for a reply. */
  openTurns(sessionId: string): OpenReplyEvent[]
  /** Current durable state of one bound outside event, or undefined when deleted. */
  replyState(sessionId: string, eventId: string): { status: string; receipt?: string } | undefined
  /** Read session detail on demand for tracked turns only. */
  detail(sessionId: string): Promise<TaskDetail>
  /** Whether the session currently has a pending Agent question. */
  hasPendingQuestion(sessionId: string): boolean
  /** Whether the harness requires confirmed Codex final-answer provenance before automatic replies. */
  isNativeCodex(harnessId: string): boolean
  /** Verifies the topic, plugin generation and settings still match the event; throws when invalid. */
  verifySource(sessionId: string, event: OpenReplyEvent): void
  /**
   * Verifies the conversation still holds a standing direct-reply permission for this turn (granting device active,
   * no human takeover in Latch, not expired); throws when direct streaming is not permitted.
   */
  verifyDirect(sessionId: string, event: OpenReplyEvent): void
  acquire(pluginId: string, revision: string): FeedbackLease
  log(text: string): void
}

interface TrackedTurn {
  sessionId: string
  event: OpenReplyEvent
  lastEmittedAt: number
  lastPhase?: PluginTurnFeedbackPhase
  lastDirectReply?: boolean
  lastActivity?: string
  lastText?: string
  timer?: ReturnType<typeof setTimeout>
  settled: boolean
}

const isLiveStatus = (status: TaskDetail['summary']['status']): boolean => status === 'running' || status === 'waiting-approval'

function toolActivity(kind: ToolKind | undefined): string {
  switch (kind) {
    case 'search':
      return '正在检索资料…'
    case 'read':
      return '正在查阅上下文…'
    case 'fetch':
      return '正在获取外部信息…'
    case 'edit':
    case 'delete':
    case 'move':
      return '正在编辑处理…'
    case 'execute':
      return '正在执行工具…'
    case 'think':
      return '正在分析推理…'
    default:
      return '正在调用工具…'
  }
}

/** Resolves when the plugin settles or the deadline aborts; errors are swallowed so feedback never breaks a turn. */
async function within(signal: AbortSignal, run: Promise<unknown>): Promise<void> {
  let stop!: () => void
  const aborted = new Promise<void>(resolve => {
    stop = () => resolve()
    signal.addEventListener('abort', stop, { once: true })
  })
  try {
    await Promise.race([run.catch(() => undefined), aborted])
  } finally {
    signal.removeEventListener('abort', stop)
  }
}

/**
 * Relays best-effort turn lifecycle (`accepted` -> `working` / `waiting-input` / `streaming` -> `settled`) to the
 * plugin generation that delivered the outside event. Strictly read-only, in-memory, and fail-open:
 * - Held triggers are never bound to `PluginReplies`, so they receive zero feedback.
 * - `streaming` fires only when standing direct-reply authority still holds AND text is inside an open `latch-reply`
 *   envelope AND free of known secrets.
 * - Non-plugin sessions pay a single Map lookup (`bySession.has`) and zero background timers.
 */
export class PluginFeedback {
  private readonly tracked = new Map<string, TrackedTurn>()
  private readonly bySession = new Map<string, Set<string>>()
  private readonly finished = new Set<string>()
  private readonly queues = new Map<string, Promise<unknown>>()
  private closed = false

  constructor(private readonly options: PluginFeedbackOptions) {}

  /** An outside event just attached to `sessionId`: emit `accepted` immediately for any newly bound open turn. */
  onAttached(sessionId: string): void {
    if (this.closed || !this.options.anyFeedback()) return
    let open: OpenReplyEvent[]
    try {
      open = this.options.openTurns(sessionId)
    } catch {
      return
    }
    for (const event of open) {
      if (this.tracked.has(event.id) || this.finished.has(event.id)) continue
      if (!this.options.offersFeedback(event.pluginId, event.pluginRevision)) continue
      if (this.now() >= Date.parse(event.expiresAt)) continue
      try {
        this.options.verifySource(sessionId, event)
      } catch {
        continue
      }
      const turn: TrackedTurn = { sessionId, event, lastEmittedAt: 0, settled: false }
      this.tracked.set(event.id, turn)
      let ids = this.bySession.get(sessionId)
      if (!ids) {
        ids = new Set()
        this.bySession.set(sessionId, ids)
      }
      ids.add(event.id)
      const directReply = this.canStreamDirect(sessionId, event)
      void this.enqueue(turn, { phase: 'accepted', directReply }).catch(() => undefined)
    }
  }

  /**
   * Session output, tools, approvals or questions changed. O(1) no-op for sessions without tracked plugin turns.
   * Coalesces rapid deltas per turn so downstream connectors never get flooded.
   */
  touch(sessionId: string): void {
    if (this.closed) return
    const ids = this.bySession.get(sessionId)
    if (!ids?.size) return
    for (const id of ids) {
      const turn = this.tracked.get(id)
      if (!turn || turn.settled) continue
      this.scheduleProgress(turn)
    }
  }

  /** Called right after reply-draft reconciliation (or a reply decision/edit) to settle finished turns cleanly. */
  reconcile(sessionId: string): void {
    if (this.closed) return
    const ids = this.bySession.get(sessionId)
    if (!ids?.size) return
    for (const id of [...ids]) {
      const turn = this.tracked.get(id)
      if (!turn || turn.settled) continue
      void this.serial(id, () => this.reconcileTurn(turn)).catch(() => undefined)
    }
  }

  /** Direct or manual reply was confirmed sent: settle immediately if this turn is still tracked. */
  onReplied(sessionId: string, turnId: string, receipt?: string): void {
    if (this.closed) return
    const turn = this.tracked.get(turnId)
    if (!turn || turn.sessionId !== sessionId || turn.settled) return
    this.clearTimer(turn)
    void this.serial(turnId, () => this.settleTurn(turn, 'replied', receipt)).catch(() => undefined)
  }

  /** Topic deleted: cancel any active feedback cleanly so connectors can remove pending indicators. */
  onSessionDeleted(sessionId: string): void {
    if (this.closed) return
    const ids = this.bySession.get(sessionId)
    if (!ids?.size) return
    for (const id of [...ids]) {
      const turn = this.tracked.get(id)
      if (!turn || turn.settled) continue
      this.clearTimer(turn)
      void this.serial(id, () => this.settleTurn(turn, 'cancelled')).catch(() => undefined)
    }
  }

  /** Reply policy, plugin generation or settings changed: settle expired/orphaned turns and drop revoked direct grants. */
  sweep(): void {
    if (this.closed || !this.tracked.size) return
    const currentNow = this.now()
    for (const turn of [...this.tracked.values()]) {
      if (turn.settled) continue
      if (!this.options.offersFeedback(turn.event.pluginId, turn.event.pluginRevision)) {
        this.untrack(turn)
        continue
      }
      if (currentNow >= Date.parse(turn.event.expiresAt)) {
        this.clearTimer(turn)
        void this.serial(turn.event.id, () => this.settleTurn(turn, 'cancelled')).catch(() => undefined)
        continue
      }
      this.reconcile(turn.sessionId)
    }
  }

  async close(): Promise<void> {
    this.closed = true
    for (const turn of this.tracked.values()) this.clearTimer(turn)
    await Promise.allSettled([...this.queues.values()])
    this.tracked.clear()
    this.bySession.clear()
  }

  private now(): number {
    return (this.options.now ?? Date.now)()
  }

  private throttleMs(): number {
    return this.options.throttleMs ?? DEFAULT_THROTTLE_MS
  }

  private clearTimer(turn: TrackedTurn): void {
    if (turn.timer) {
      clearTimeout(turn.timer)
      turn.timer = undefined
    }
  }

  private scheduleProgress(turn: TrackedTurn): void {
    if (turn.timer || turn.settled || this.closed) return
    const elapsed = this.now() - turn.lastEmittedAt
    const wait = Math.max(0, this.throttleMs() - elapsed)
    turn.timer = setTimeout(() => {
      turn.timer = undefined
      if (this.closed || turn.settled) return
      void this.serial(turn.event.id, () => this.inspectProgress(turn)).catch(() => undefined)
    }, wait)
  }

  private serial<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(key) ?? Promise.resolve()
    const next = previous.catch(() => {}).then(work)
    const done = next
      .then(
        () => undefined,
        () => undefined,
      )
      .then(() => {
        if (this.queues.get(key) === done) this.queues.delete(key)
      })
    this.queues.set(key, done)
    return next
  }

  private canStreamDirect(sessionId: string, event: OpenReplyEvent): boolean {
    if (this.now() >= Date.parse(event.expiresAt)) return false
    try {
      this.options.verifySource(sessionId, event)
      this.options.verifyDirect(sessionId, event)
      return true
    } catch {
      return false
    }
  }

  private async inspectProgress(turn: TrackedTurn): Promise<void> {
    if (this.closed || turn.settled) return
    const { sessionId, event } = turn
    const state = this.options.replyState(sessionId, event.id)
    if (!state) {
      await this.settleTurn(turn, 'cancelled')
      return
    }
    if (state.status === 'sending') return
    if (state.status !== 'available') {
      await this.reconcileTurn(turn)
      return
    }
    let detail: TaskDetail
    try {
      detail = await this.options.detail(sessionId)
    } catch {
      return
    }
    if (this.closed || turn.settled) return
    const turnView = workPostTurn(detail, event.turnRequestId)
    const latestUser = detail.messages.findLast(row => row.role === 'user' && !row.steered)?.requestId
    const stillLive = turnView
      ? turnView.live || (latestUser === event.turnRequestId && isLiveStatus(detail.summary.status))
      : latestUser === event.turnRequestId && isLiveStatus(detail.summary.status)
    if (!stillLive) return

    const directReply = this.canStreamDirect(sessionId, event)

    // 1. Waiting for user input (question or tool approval).
    if (this.options.hasPendingQuestion(sessionId)) {
      await this.emitIfChanged(turn, { phase: 'waiting-input', directReply, activity: '等待确认回答…' })
      return
    }
    if (detail.summary.status === 'waiting-approval' || detail.activity?.phase === 'approval') {
      await this.emitIfChanged(turn, { phase: 'waiting-input', directReply, activity: '等待权限确认…' })
      return
    }

    // 2. Direct-reply streaming strictly inside an open `latch-reply` fence with verified provenance and zero secrets.
    if (directReply) {
      const candidate = this.extractStreamCandidate(detail, turnView)
      if (candidate) {
        const partial = parsePartialPluginReplyFence(candidate)
        if ((partial.state === 'streaming' || partial.state === 'complete') && partial.body) {
          if (validPluginReplyText(partial.body)) {
            await this.emitIfChanged(turn, { phase: 'streaming', directReply: true, text: partial.body })
            return
          }
          // Secret-bearing or invalid text is never streamed; keep a safe generic status instead.
          await this.emitIfChanged(turn, { phase: 'working', directReply: true, activity: '正在整理回复…' })
          return
        }
      }
    }

    // 3. High-level sanitized working status (never raw tool arguments, paths, commands or reasoning).
    const activity = this.describeActivity(detail, turnView)
    await this.emitIfChanged(turn, { phase: 'working', directReply, activity })
  }

  private extractStreamCandidate(detail: TaskDetail, turnView: ReturnType<typeof workPostTurn>): string | undefined {
    const nativeCodex = this.options.isNativeCodex(detail.summary.account ?? detail.summary.harnessId)
    const liveRow = detail.liveMessageId ? turnView?.rows.find(row => row.id === detail.liveMessageId) : undefined
    if (detail.liveText.trim()) {
      if (
        liveRow?.codexPhase === 'commentary'
        || liveRow?.codexPhase === 'partial_answer'
        || liveRow?.codexPhase === 'unconfirmed'
        || liveRow?.codexPhase === 'unknown'
      )
        return undefined
      if (nativeCodex && liveRow?.codexPhase !== 'final_answer') return undefined
      return detail.liveText
    }
    const answer = turnView?.rows.findLast(row => row.role === 'assistant')
    if (!answer || answer.imported || answer.clipped?.includes('text')) return undefined
    if (
      answer.codexPhase === 'commentary'
      || answer.codexPhase === 'partial_answer'
      || answer.codexPhase === 'unconfirmed'
      || answer.codexPhase === 'unknown'
    )
      return undefined
    if (nativeCodex && answer.codexPhase !== 'final_answer') return undefined
    return answer.text
  }

  private describeActivity(detail: TaskDetail, turnView: ReturnType<typeof workPostTurn>): string {
    const runningTool = turnView?.rows.findLast(row => row.role === 'tool' && row.state === 'running')
    if (runningTool) return toolActivity(runningTool.tool?.kind)
    if (detail.activity?.phase === 'tool') return '正在调用工具…'
    if (detail.activity?.phase === 'starting' || detail.activity?.phase === 'tracking') return '正在准备执行…'
    if (detail.liveReasoning?.trim()) return '正在深度思考…'
    return '正在思考…'
  }

  private async reconcileTurn(turn: TrackedTurn): Promise<void> {
    if (this.closed || turn.settled) return
    const { sessionId, event } = turn
    const state = this.options.replyState(sessionId, event.id)
    if (!state) {
      await this.settleTurn(turn, 'cancelled')
      return
    }
    if (state.status === 'sending') return
    if (state.status === 'sent') {
      await this.settleTurn(turn, 'replied', state.receipt)
      return
    }
    if (state.status === 'draft') {
      await this.settleTurn(turn, 'review-pending')
      return
    }
    if (state.status === 'rejected') {
      await this.settleTurn(turn, 'cancelled')
      return
    }
    if (state.status === 'expired' || state.status === 'unavailable' || state.status === 'unknown') {
      await this.settleTurn(turn, 'failed')
      return
    }
    // Still `'available'`: check whether the turn has ended without producing a reply.
    let detail: TaskDetail
    try {
      detail = await this.options.detail(sessionId)
    } catch {
      return
    }
    if (this.closed || turn.settled) return
    const turnView = workPostTurn(detail, event.turnRequestId)
    if (!turnView) return
    const latestUser = detail.messages.findLast(row => row.role === 'user' && !row.steered)?.requestId
    const isLatest = latestUser === event.turnRequestId
    const stillLive = turnView.live || (isLatest && isLiveStatus(detail.summary.status))
    if (stillLive) return
    if (
      turnView.rows.some(row => row.interrupted)
      || (isLatest && (detail.summary.status === 'cancelled' || detail.summary.status === 'interrupted'))
    ) {
      await this.settleTurn(turn, 'cancelled')
      return
    }
    if (turnView.rows.some(row => row.role === 'system' && row.errorCode) || (isLatest && detail.summary.status === 'failed')) {
      await this.settleTurn(turn, 'failed')
      return
    }
    await this.settleTurn(turn, 'no-reply')
  }

  private async emitIfChanged(
    turn: TrackedTurn,
    payload: {
      phase: Exclude<PluginTurnFeedbackPhase, 'accepted' | 'settled'>
      directReply: boolean
      activity?: string
      text?: string
    },
  ): Promise<void> {
    if (
      turn.lastPhase === payload.phase
      && turn.lastDirectReply === payload.directReply
      && turn.lastActivity === payload.activity
      && turn.lastText === payload.text
    )
      return
    await this.dispatch(turn, payload)
  }

  private enqueue(turn: TrackedTurn, payload: { phase: 'accepted'; directReply: boolean }): Promise<void> {
    return this.serial(turn.event.id, () => this.dispatch(turn, payload))
  }

  private async settleTurn(turn: TrackedTurn, outcome: PluginTurnOutcome, receipt?: string): Promise<void> {
    if (turn.settled) return
    turn.settled = true
    this.clearTimer(turn)
    this.untrack(turn)
    this.rememberFinished(turn.event.id)
    if (this.closed) return
    const directReply = this.canStreamDirect(turn.sessionId, turn.event)
    await this.dispatch(turn, {
      phase: 'settled',
      directReply,
      outcome,
      ...(outcome === 'replied' && receipt ? { receipt } : {}),
    })
  }

  private untrack(turn: TrackedTurn): void {
    this.clearTimer(turn)
    this.tracked.delete(turn.event.id)
    const ids = this.bySession.get(turn.sessionId)
    if (ids) {
      ids.delete(turn.event.id)
      if (!ids.size) this.bySession.delete(turn.sessionId)
    }
  }

  private rememberFinished(id: string): void {
    this.finished.add(id)
    if (this.finished.size > MAX_FINISHED) this.finished.delete(this.finished.values().next().value!)
  }

  private async dispatch(
    turn: TrackedTurn,
    payload: {
      phase: PluginTurnFeedbackPhase
      directReply: boolean
      activity?: string
      text?: string
      outcome?: PluginTurnOutcome
      receipt?: string
    },
  ): Promise<void> {
    if (this.closed) return
    let lease: FeedbackLease
    try {
      lease = this.options.acquire(turn.event.pluginId, turn.event.pluginRevision)
    } catch {
      this.untrack(turn)
      return
    }
    const signal = AbortSignal.timeout(FEEDBACK_TIMEOUT_MS)
    const authorize = () => {
      signal.throwIfAborted()
      if (this.closed || !lease.isCurrent()) throw new AppError(409, 'plugin-feedback-unavailable', '来源插件已变更或停用。')
      if (payload.phase !== 'settled') {
        this.options.verifySource(turn.sessionId, turn.event)
        if (payload.phase === 'streaming') this.options.verifyDirect(turn.sessionId, turn.event)
      }
    }
    const event: PluginFeedbackEvent = {
      turnId: turn.event.id,
      target: { ...turn.event.source.target },
      phase: payload.phase,
      directReply: payload.directReply,
      ...(payload.activity !== undefined ? { activity: payload.activity } : {}),
      ...(payload.text !== undefined ? { text: payload.text } : {}),
      ...(payload.outcome !== undefined ? { outcome: payload.outcome } : {}),
      ...(payload.receipt !== undefined ? { receipt: payload.receipt } : {}),
      signal,
      authorize,
    }
    turn.lastEmittedAt = this.now()
    turn.lastPhase = payload.phase
    turn.lastDirectReply = payload.directReply
    turn.lastActivity = payload.activity
    turn.lastText = payload.text
    await within(
      signal,
      Promise.resolve()
        .then(() => {
          if (payload.phase !== 'settled') authorize()
          return lease.handler(event)
        })
        .catch(() => {
          this.options.log('外部对话的进度反馈暂未同步。')
        })
        .finally(lease.release),
    )
  }
}

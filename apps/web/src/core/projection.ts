import {
  emptyHistoryFacts,
  GENERAL_AGENT_ID,
  type AppSnapshot,
  type CustomAgent,
  type CustomAgentSummary,
  type Message,
  type TaskDetail,
  type TaskHistory,
  type TaskHistoryPage,
  type TaskStateEvent,
  type TaskSummary,
} from '@latch-code/protocol'
import { structuralShare } from './structuralShare.ts'

export interface ProjectionTicket {
  generation: number
  sessionId: string | null
}

/** What a read ahead of its selection began under: a result is kept only if neither changed meanwhile. */
export interface AheadTicket {
  authority: number
  instanceId: string | null
}

type DetailSource = 'http' | 'stream'
type ReadDetail = { detail: TaskDetail; source: DetailSource }
/** A change the stream named for a row before the newest page's start: applied to an older page held, if it matches. */
export type OutsideUpdate = { index: number; message: Message }

/** The page boundary and row identities must agree even for a temporary display of previously read rows. */
export function joinHistoryRows(
  held: Pick<TaskDetail, 'messages' | 'history'>,
  incoming: Pick<TaskDetail, 'messages' | 'history'>,
  outside: readonly OutsideUpdate[] = [],
): Message[] | undefined {
  const from = held.history?.start ?? 0
  const { history, messages } = incoming
  if (!history) return
  const count = history.start - from
  if (count <= 0 || count > held.messages.length || held.messages[count - 1]!.id !== history.previousId) return
  const prefix = held.messages.slice(0, count)
  for (const { index, message } of outside) {
    const at = index - from
    if (at >= 0 && at < count && prefix[at].id === message.id) prefix[at] = message
  }
  const joined = prefix.concat(messages)
  if (new Set(joined.map(message => message.id)).size === joined.length) return joined
}

export const RECENT_DETAILS = 24
export const RECENT_DETAIL_BUDGET = 64 * 1024 * 1024
export const MAX_SINGLE_DETAIL_COST = 32 * 1024 * 1024
export const MAX_DETAIL_SLOTS = 500_000
export const AHEAD_LIMIT = 12

const messageCostCache = new WeakMap<object, { cost: number; slots: number }>()

function measureValue(root: unknown, maxCost: number, maxSlots: number): { cost: number; slots: number } {
  const pending: unknown[] = [root]
  let cost = 0
  let slots = 0
  while (pending.length > 0) {
    const value = pending.pop()
    if (typeof value === 'string') {
      cost += value.length * 2
      if (cost > maxCost) return { cost: Infinity, slots }
      continue
    }
    if (value && typeof value === 'object') {
      cost += 32
      if (Array.isArray(value)) {
        const length = value.length
        slots += length
        cost += length * 16
        if (slots > maxSlots || cost > maxCost) return { cost: Infinity, slots }
        for (let index = 0; index < length; index++) {
          const item = value[index]
          if (typeof item === 'string') {
            cost += item.length * 2
            if (cost > maxCost) return { cost: Infinity, slots }
          } else if (item && typeof item === 'object') {
            pending.push(item)
          }
        }
      } else {
        const record = value as Record<string, unknown>
        for (const key in record) {
          if (!Object.hasOwn(record, key)) continue
          slots++
          cost += key.length * 2 + 16
          if (slots > maxSlots || cost > maxCost) return { cost: Infinity, slots }
          const entry = record[key]
          if (typeof entry === 'string') {
            cost += entry.length * 2
            if (cost > maxCost) return { cost: Infinity, slots }
          } else if (entry && typeof entry === 'object') {
            pending.push(entry)
          }
        }
      }
    }
  }
  return { cost, slots }
}

/** Estimate retained text and structure without serializing the full history or traversing unbounded tool payloads. */
function detailCost(detail: TaskDetail): number {
  let cost = 32
  let slots = 0
  const record = detail as unknown as Record<string, unknown>
  for (const key in record) {
    if (!Object.hasOwn(record, key)) continue
    slots++
    cost += key.length * 2 + 16
    if (slots > MAX_DETAIL_SLOTS || cost > MAX_SINGLE_DETAIL_COST) return Infinity
    if (key === 'messages' && Array.isArray(record.messages)) {
      const messages = record.messages as unknown[]
      cost += 32 + messages.length * 16
      slots += messages.length
      if (slots > MAX_DETAIL_SLOTS || cost > MAX_SINGLE_DETAIL_COST) return Infinity
      for (let i = 0; i < messages.length; i++) {
        const msg = messages[i]
        if (!msg || typeof msg !== 'object') continue
        const state = (msg as { state?: unknown }).state
        let measured = state !== 'streaming' ? messageCostCache.get(msg) : undefined
        if (!measured) {
          measured = measureValue(msg, MAX_SINGLE_DETAIL_COST, MAX_DETAIL_SLOTS)
          if (state !== 'streaming') messageCostCache.set(msg, measured)
        }
        cost += measured.cost
        slots += measured.slots
        if (slots > MAX_DETAIL_SLOTS || cost > MAX_SINGLE_DETAIL_COST) return Infinity
      }
      continue
    }
    const entry = record[key]
    if (typeof entry === 'string') {
      cost += entry.length * 2
      if (cost > MAX_SINGLE_DETAIL_COST) return Infinity
    } else if (entry && typeof entry === 'object') {
      const measured = measureValue(entry, MAX_SINGLE_DETAIL_COST - cost, MAX_DETAIL_SLOTS - slots)
      cost += measured.cost
      slots += measured.slots
      if (slots > MAX_DETAIL_SLOTS || cost > MAX_SINGLE_DETAIL_COST) return Infinity
    }
  }
  return cost
}

/** When the whole history is too large, keep the tail with the first fill page if possible, then the tail alone.
 * Only use page boundaries the Host actually supplied, with the matching cursor and earlier facts. */
function cacheableDetail(detail: TaskDetail, boundaries: readonly TaskHistory[]) {
  const cost = detailCost(detail)
  if (cost <= MAX_SINGLE_DETAIL_COST) return { detail, cost }
  if (!detail.history) return undefined
  for (const history of boundaries) {
    if (!history.cursor || history.total !== detail.history.total) continue
    const offset = history.start - detail.history.start
    if (offset <= 0 || offset >= detail.messages.length || detail.messages[offset - 1]?.id !== history.previousId) continue
    const newest = { ...detail, messages: detail.messages.slice(offset), history }
    const reduced = detailCost(newest)
    if (reduced <= MAX_SINGLE_DETAIL_COST) return { detail: newest, cost: reduced }
  }
  return undefined
}

/** Selection generations and Host-scoped revisions protect async replacements. */
export class ProjectionGuard {
  private generation = 0
  private revision = -1
  private sourcePriority = 0
  private displayed: (ReadDetail & { boundaries: readonly TaskHistory[] }) | null = null
  /** The last join of older rows held with a newer page, so a frame that changes only text keeps the same rows. */
  private joined: { incoming: readonly Message[]; count: number; messages: Message[] } | null = null
  /** The next paged detail replaces what is held instead of joining it: the older rows may no longer be the session's. */
  private distrust = false
  /**
   * What the open session's admitted details told of changes to rows before what they hold, for an older page read
   * meanwhile: the newest `history.earlierSince`, and the rows the stream changed before what is held, at their revision.
   * A page read at an older revision than a change it covers is refused, and read again.
   */
  private rewrittenSince = -1
  private rewrittenRows: Array<{ index: number; revision: number }> = []
  /** The IDs of the rows shown, kept while the same rows are, so each page read checks only its own rows. */
  private heldIds: { messages: readonly Message[]; ids: Set<string> } | null = null
  private readonly recent = new Map<string, ReadDetail & { cost: number }>()
  private recentCost = 0
  /**
   * Details read ahead before they are opened (pointer hover/press on sidebar rows). They share the recent details'
   * budget in bounded LRU order, never displace an opened session, and are evicted first when opened sessions need room.
   */
  private readonly ahead = new Map<string, ReadDetail & { cost: number }>()
  private aheadCost = 0
  /**
   * A newer read of one session held in `recent`, made as its row is pressed or rested on: opening the session admits
   * it over the held detail in the same step, so a session that moved on while the page looked elsewhere is first drawn
   * as it is now. It counts against the same budget, belongs to one session at a time, and goes with its ETag.
   * `heldEtag` is the one of the detail still held, back in `etags` when this read goes unopened.
   */
  private fresher: { id: string; detail: TaskDetail; cost: number; heldEtag: string | undefined } | null = null
  /**
   * The content ETag of the newest detail held of a session, for conditional `GET /tasks/:id` (`304`). One is stored only
   * while the body it names is the one held: a body from the stream or a write's answer carries no tag and ends the last.
   */
  private readonly etags = new Map<string, string>()
  private authority = 0
  instanceId: string | null = null
  sessionId: string | null = null

  capture(): ProjectionTicket {
    return { generation: this.generation, sessionId: this.sessionId }
  }
  current(ticket: ProjectionTicket): boolean {
    return ticket.generation === this.generation && ticket.sessionId === this.sessionId
  }
  currentAhead(ticket: AheadTicket): boolean {
    return ticket.authority === this.authority && ticket.instanceId !== null && ticket.instanceId === this.instanceId
  }
  private reset(): void {
    this.generation++
    this.revision = -1
    this.sourcePriority = 0
    this.displayed = null
    this.joined = null
    this.distrust = false
    this.rewrittenSince = -1
    this.rewrittenRows = []
    this.heldIds = null
  }
  /** A change of authority (or sign-out) also invalidates every cached detail. */
  invalidate(): void {
    this.reset()
    this.recent.clear()
    this.recentCost = 0
    this.ahead.clear()
    this.aheadCost = 0
    this.fresher = null
    this.etags.clear()
    this.authority++
  }
  bind(instanceId: string | null): void {
    if (this.instanceId === instanceId) return
    this.instanceId = instanceId
    this.invalidate()
  }
  select(sessionId: string | null, warm = false): TaskDetail | null {
    if (this.sessionId === sessionId) return null
    const previous = this.displayed
    const aheadOf = sessionId !== null ? (this.ahead.get(sessionId) ?? null) : null
    if (aheadOf && sessionId !== null) this.dropAhead(sessionId)
    const held = warm && sessionId !== null ? this.recent.get(sessionId) : undefined
    const saved = held ?? (warm ? (aheadOf ?? undefined) : undefined)
    // Only over the detail it was read to follow; any other selection ends it.
    const fresher = held && this.fresher?.id === sessionId ? this.fresher : undefined
    if (!fresher) this.dropFresher()
    this.fresher = null
    if (saved) this.dropRecent(saved.detail.summary.id)
    this.sessionId = sessionId
    this.reset()
    // Once per switch, never on a text delta: the detail in use can be larger than the warm cache.
    if (previous) {
      const cached = cacheableDetail(previous.detail, previous.boundaries)
      if (cached) {
        this.dropAhead(previous.detail.summary.id)
        this.recent.set(previous.detail.summary.id, { ...cached, source: previous.source })
        this.recentCost += cached.cost
        this.trimRecent(RECENT_DETAILS)
      } else this.releaseEtag(previous.detail.summary.id)
    }
    // Held already, so it changes no tag: the one stored may name `fresher`, over a body the stream left.
    if (!saved || !this.replace(this.capture(), saved.detail, saved.source)) {
      if (sessionId !== null) this.releaseEtag(sessionId)
      return null
    }
    if (!fresher) return saved.detail
    // Joined after the older rows the held detail carries, exactly as the read this selection starts would be.
    const joined = this.admit(this.capture(), fresher.detail)
    if (!joined) this.returnEtag(fresher)
    return joined ?? saved.detail
  }
  /** Ends a newer read that was not opened, together with its ETag: the detail still held has its own. */
  private dropFresher(): void {
    if (!this.fresher) return
    const ended = this.fresher
    this.fresher = null
    this.returnEtag(ended)
  }
  private returnEtag({ id, heldEtag }: { id: string; heldEtag: string | undefined }): void {
    if (heldEtag === undefined) this.etags.delete(id)
    else this.etags.set(id, heldEtag)
    this.releaseEtag(id)
  }
  /** Called where a body may have left memory, never where it only moves to be displayed or kept as recent. */
  private releaseEtag(id: string): void {
    if (!this.held(id)) this.etags.delete(id)
  }
  private dropRecent(sessionId: string): void {
    const entry = this.recent.get(sessionId)
    if (entry) this.recentCost -= entry.cost
    this.recent.delete(sessionId)
  }
  private dropAhead(sessionId: string): void {
    const entry = this.ahead.get(sessionId)
    if (entry) this.aheadCost -= entry.cost
    this.ahead.delete(sessionId)
  }
  private trimAhead(): void {
    while (this.ahead.size > AHEAD_LIMIT || (this.ahead.size > 0 && this.recentCost + this.aheadCost > RECENT_DETAIL_BUDGET)) {
      const oldest = this.ahead.keys().next().value!
      this.dropAhead(oldest)
      this.releaseEtag(oldest)
    }
  }
  private trimRecent(count: number): void {
    while (this.recent.size > count || this.recentCost > RECENT_DETAIL_BUDGET) {
      const oldest = this.recent.keys().next().value!
      this.dropRecent(oldest)
      this.releaseEtag(oldest)
    }
    for (const id of [...this.ahead.keys()]) {
      if (this.recent.has(id)) this.dropAhead(id)
    }
    this.trimAhead()
    if (this.fresher && (!this.recent.has(this.fresher.id) || this.recentCost + this.aheadCost + this.fresher.cost > RECENT_DETAIL_BUDGET))
      this.dropFresher()
  }
  /**
   * Whether a read ahead of `sessionId` could add anything: it is not open, and not already read ahead. A session held
   * from an earlier visit is read again, since it may have moved on; the read is conditional, so one that did not costs
   * no body. `fresh`: it has moved on, so one read ahead is too.
   */
  wantsAhead(sessionId: string, fresh = false): boolean {
    return sessionId !== this.sessionId && (fresh || !this.ahead.has(sessionId))
  }
  aheadTicket(): AheadTicket {
    return { authority: this.authority, instanceId: this.instanceId }
  }
  /**
   * Keeps a detail read ahead of its selection, in bounded LRU order. Refused when this page's authority or Host
   * changed since the read began, when the session was opened meanwhile, or when it does not fit beside the recent
   * details. A body kept has no ETag until the caller names it (`rememberEtag`); a refused one changes no other's.
   */
  keepAhead(ticket: AheadTicket, detail: TaskDetail): boolean {
    const id = detail.summary.id
    if (!this.currentAhead(ticket)) return false
    if (detail.sync?.instanceId !== this.instanceId || id === this.sessionId) return false
    const held = this.recent.get(id)
    if (held) {
      // The same or an older revision adds nothing to what is held, and must not take over its ETag.
      if ((held.detail.sync?.revision ?? -1) >= (detail.sync?.revision ?? -1)) return false
      // A 304 answers with the held body itself: it stands at the newer revision, under the ETag it has.
      if (held.detail.messages === detail.messages && held.detail.history === detail.history) {
        if (this.fresher?.id === id) this.dropFresher()
        this.recent.set(id, { ...held, detail, source: 'http' })
        return true
      }
      const cost = detailCost(detail)
      this.dropFresher()
      if (cost > MAX_SINGLE_DETAIL_COST || this.recentCost + this.aheadCost + cost > RECENT_DETAIL_BUDGET) return false
      this.fresher = { id, detail, cost, heldEtag: this.etags.get(id) }
      this.etags.delete(id)
      return true
    }
    const cost = detailCost(detail)
    if (cost > MAX_SINGLE_DETAIL_COST || this.recentCost + cost > RECENT_DETAIL_BUDGET) return false
    this.dropAhead(id)
    this.etags.delete(id)
    this.ahead.set(id, { detail, source: 'http', cost })
    this.aheadCost += cost
    this.trimAhead()
    return this.ahead.has(id)
  }
  /** Returns the currently held detail and ETag for `sessionId` (if any) so `GET /tasks/:id` can revalidate with 304. */
  conditionalOf(sessionId: string): { detail: TaskDetail; etag: string } | undefined {
    const etag = this.etags.get(sessionId)
    if (!etag) return undefined
    const detail = this.held(sessionId)
    return detail ? { detail, etag } : undefined
  }
  /** The newest detail this page holds of a session, open or not. */
  held(sessionId: string): TaskDetail | undefined {
    if (this.displayed?.detail.summary.id === sessionId) return this.displayed.detail
    if (this.fresher?.id === sessionId) return this.fresher.detail
    return this.recent.get(sessionId)?.detail ?? this.ahead.get(sessionId)?.detail
  }
  /** Whether what is held of this session is at least as new as `detail`. */
  holdsRevision(detail: TaskDetail): boolean {
    const held = this.held(detail.summary.id)
    return held?.sync?.instanceId === detail.sync?.instanceId && (held?.sync?.revision ?? -1) >= (detail.sync?.revision ?? 0)
  }
  /** Records the Host's content ETag for `sessionId` under the current authority. */
  rememberEtag(sessionId: string, etag: string | undefined): void {
    if (!etag) return
    this.etags.delete(sessionId)
    this.etags.set(sessionId, etag)
    while (this.etags.size > (RECENT_DETAILS + AHEAD_LIMIT) * 2) {
      const oldest = this.etags.keys().next().value
      if (oldest === undefined) break
      this.etags.delete(oldest)
    }
  }
  forget(sessionId: string): void {
    this.dropAhead(sessionId)
    this.dropRecent(sessionId)
    if (this.fresher?.id === sessionId) this.fresher = null
    this.etags.delete(sessionId)
    if (this.sessionId === sessionId) this.reset()
  }
  /** A complete, current listing can end the selected detail's visibility. Return its ID for the view to close. */
  retain(snapshot: Pick<AppSnapshot, 'tasks' | 'tasksComplete' | 'revision'>): string | null {
    if (!snapshot.tasksComplete || snapshot.revision === undefined) return null
    const listed = new Set(snapshot.tasks.map(task => task.id))
    const current = this.sessionId
    const selected = this.displayed ?? (current === null ? undefined : this.recent.get(current))
    for (const [id, { detail }] of this.recent) {
      // The snapshot request may have started before the session's first streamed detail.
      if (listed.has(id) || (detail.sync?.revision ?? -1) > snapshot.revision) continue
      this.dropRecent(id)
      this.etags.delete(id)
    }
    for (const [id, { detail }] of [...this.ahead]) {
      if (listed.has(id) || (detail.sync?.revision ?? -1) > snapshot.revision) continue
      this.dropAhead(id)
      this.etags.delete(id)
    }
    // Held only beside its session's recent detail: when the listing ended that one, this goes with it.
    if (this.fresher && !this.recent.has(this.fresher.id)) this.dropFresher()
    if (current === null || !selected || listed.has(current) || (selected.detail.sync?.revision ?? -1) > snapshot.revision) return null
    this.sessionId = null
    this.etags.delete(current)
    this.reset()
    return current
  }
  accept(ticket: ProjectionTicket, detail: TaskDetail, source: DetailSource = 'http'): boolean {
    return this.admit(ticket, detail, source) !== undefined
  }
  /**
   * `admit` for a body answered over HTTP, together with the ETag that names it. Accepted, it takes over the session's
   * tag, or ends it when it came without one (a write's answer); refused, it changes none.
   */
  admitRead(ticket: ProjectionTicket, { detail, etag }: { detail: TaskDetail; etag?: string }): TaskDetail | undefined {
    const shown = this.admit(ticket, detail)
    if (!shown) return
    if (etag) this.rememberEtag(detail.summary.id, etag)
    else this.etags.delete(detail.summary.id)
    return shown
  }
  /**
   * `accept`, returning what is now shown: a newer page of history joined after the older rows already held
   * (docs/STREAMING.md#分段读取历史), or `detail` itself.
   */
  admit(
    ticket: ProjectionTicket,
    detail: TaskDetail,
    source: DetailSource = 'http',
    outside: readonly OutsideUpdate[] = [],
    continuous = false,
  ): TaskDetail | undefined {
    const shown = this.replace(ticket, detail, source, outside, continuous)
    if (shown && source === 'stream') this.etags.delete(detail.summary.id)
    return shown
  }
  private replace(
    ticket: ProjectionTicket,
    detail: TaskDetail,
    source: DetailSource,
    outside: readonly OutsideUpdate[] = [],
    continuous = false,
  ): TaskDetail | undefined {
    if (!this.current(ticket) || detail.summary.id !== this.sessionId) return
    const before = this.revision
    if (detail.sync) {
      if (detail.sync.instanceId !== this.instanceId || detail.sync.revision < this.revision) return
      const priority = source === 'stream' ? 2 : 1
      // At the same revision, a streamed slice supersedes HTTP; delayed HTTP
      // and duplicate stream frames cannot undo the already accepted slice.
      if (detail.sync.revision === this.revision && priority <= this.sourcePriority) return
      this.revision = detail.sync.revision
      this.sourcePriority = priority
    } else if (this.revision >= 0) return
    this.noteRewrites(detail, outside)
    // A 304 advances sync while reusing the entire displayed history, not just the original HTTP page.
    const boundaries =
      this.displayed?.detail.messages === detail.messages && this.displayed.detail.history === detail.history
        ? this.displayed.boundaries
        : detail.history?.hasOlder
          ? [detail.history]
          : []
    const shown = this.join(detail, outside, continuous ? undefined : before)
    this.dropRecent(detail.summary.id)
    this.displayed = { detail: shown, source, boundaries }
    this.trimRecent(RECENT_DETAILS - 1)
    return shown
  }
  private noteRewrites(detail: TaskDetail, outside: readonly OutsideUpdate[]): void {
    const since = detail.history?.earlierSince
    if (since !== undefined && since > this.rewrittenSince) this.rewrittenSince = since
    const revision = detail.sync?.revision
    if (revision === undefined) return
    for (const { index } of outside) this.rewrittenRows.push({ index, revision })
    // Kept bounded: the oldest are folded into `rewrittenSince`, which covers every row.
    if (this.rewrittenRows.length > 256) {
      for (const row of this.rewrittenRows.splice(0, this.rewrittenRows.length - 256))
        this.rewrittenSince = Math.max(this.rewrittenSince, row.revision)
    }
  }
  /**
   * The older rows held kept before a page that starts later, when it still joins on where they end. A detail that is not
   * a continuous frame of the stream (`before` given: the revision they were held at) keeps them only when the Host tells
   * that none of them changed after it: a reconnect or a fresh read after a gap cannot otherwise tell a row changed in
   * place from the one held.
   */
  private join(detail: TaskDetail, outside: readonly OutsideUpdate[], before: number | undefined): TaskDetail {
    const held = this.displayed?.detail
    const history = detail.history
    if (this.distrust && history) {
      this.distrust = false
      this.joined = null
      return detail
    }
    if (!held || !history || held.summary.id !== detail.summary.id) return detail
    const from = held.history?.start ?? 0
    const count = history.start - from
    if (count <= 0 || count > held.messages.length) return detail
    if (before !== undefined && (history.earlierSince === undefined || before < 0 || history.earlierSince > before)) {
      this.joined = null
      return detail
    }
    const last = this.joined
    // Text deltas keep both references so bodyOnlyChange can bypass the shell, even after multiple prepends.
    if (
      last
      && outside.length === 0
      && last.messages === held.messages
      && last.incoming === detail.messages
      && last.count === count
      && held.history?.total === history.total
      && held.messages[count - 1]!.id === history.previousId
    )
      return { ...detail, messages: held.messages, history: held.history }
    const messages = joinHistoryRows(held, detail, outside)
    if (!messages) return detail
    this.joined = { incoming: detail.messages, count, messages }
    const kept = held.history
    return {
      ...detail,
      messages,
      history: {
        total: history.total,
        start: from,
        hasOlder: from > 0,
        ...(kept?.cursor !== undefined ? { cursor: kept.cursor } : {}),
        ...(kept?.previousId !== undefined ? { previousId: kept.previousId } : {}),
        earlier: kept?.earlier ?? emptyHistoryFacts(),
      },
    }
  }
  /**
   * Older whole turns read by cursor, put before what is shown when they end exactly where it starts. Neither the
   * revision nor anything else changes: a page only adds rows the shown state did not hold.
   */
  prepend(ticket: ProjectionTicket, page: TaskHistoryPage): TaskDetail | 'stale' | undefined {
    const held = this.displayed
    const history = held?.detail.history
    if (!this.current(ticket) || !held || !history?.hasOlder || page.sessionId !== this.sessionId) return
    if (page.sync.instanceId !== this.instanceId || page.messages.length === 0) return
    if (page.history.start + page.messages.length !== history.start || page.messages.at(-1)!.id !== history.previousId) return
    if (this.staleAt(page)) return 'stale'
    // No row may come twice: the rows shown are checked once, and each page only for its own rows.
    let ids = this.heldIds?.messages === held.detail.messages ? this.heldIds.ids : undefined
    if (!ids) {
      ids = new Set(held.detail.messages.map(message => message.id))
      if (ids.size !== held.detail.messages.length) return
    }
    const added = new Set<string>()
    for (const message of page.messages) {
      if (ids.has(message.id) || added.has(message.id)) return
      added.add(message.id)
    }
    const messages = page.messages.concat(held.detail.messages)
    for (const id of added) ids.add(id)
    this.heldIds = { messages, ids }
    // The count is the shown state's: the page may have been read while newer rows arrived.
    const earlier = { ...page.history, total: history.total }
    const detail: TaskDetail = { ...held.detail, messages, history: earlier }
    const incoming = this.joined?.messages === held.detail.messages ? this.joined.incoming : held.detail.messages
    this.joined = { incoming, count: messages.length - incoming.length, messages }
    const boundaries = held.boundaries.length === 1 && earlier.hasOlder ? [earlier, ...held.boundaries] : held.boundaries
    this.displayed = { ...held, detail, boundaries }
    return detail
  }
  /** Whether a change after the page was read covers it: then it holds rows as they no longer are. */
  private staleAt(page: TaskHistoryPage): boolean {
    const read = page.sync.revision
    if (this.rewrittenSince > read) return true
    const end = page.history.start + page.messages.length
    return this.rewrittenRows.some(row => row.revision > read && row.index >= page.history.start && row.index < end)
  }
  /** What is shown, as the stream and HTTP last left it (with older pages joined). */
  shown(ticket: ProjectionTicket): TaskDetail | undefined {
    return this.current(ticket) ? this.displayed?.detail : undefined
  }
  /** The stream found the history changed before what it holds: the next page stands alone. */
  distrustHistory(): void {
    this.distrust = true
  }
}

/** The selected slice wins ties; a strictly newer snapshot owns its summaries. */
export function detailOwnsSummary(snapshot: Pick<AppSnapshot, 'instanceId' | 'revision'>, detail: TaskDetail | null): boolean {
  return detail?.sync?.instanceId === snapshot.instanceId && detail.sync.revision >= (snapshot.revision ?? -1)
}

/** What `localeCompare` with no locale compares by (the same order), made once instead of on every call. */
const collator = new Intl.Collator()
/** Task lists already known to be newest first: every list this module returns, and listings it has checked. */
const newestFirstLists = new WeakSet<readonly TaskSummary[]>()

function newestFirst(tasks: readonly TaskSummary[]): boolean {
  if (newestFirstLists.has(tasks)) return true
  for (let index = 1; index < tasks.length; index++) {
    if (collator.compare(tasks[index - 1]!.updatedAt, tasks[index]!.updatedAt) < 0) return false
  }
  newestFirstLists.add(tasks)
  return true
}

/**
 * The listing with `summary` in its place, newest first, as a stable sort of the others with `summary` last would put it
 * (after every task as new or newer). Every streamed delta of the open session comes through here, so a listing already
 * in order takes a binary search instead of a filter and a full sort.
 */
export function placeTask(tasks: readonly TaskSummary[], summary: TaskSummary, index: number): TaskSummary[] {
  if (!newestFirst(tasks)) {
    const sorted = tasks.filter(task => task.id !== summary.id)
    sorted.push(summary)
    sorted.sort((a, b) => collator.compare(b.updatedAt, a.updatedAt))
    newestFirstLists.add(sorted)
    return sorted
  }
  const others = index < 0 ? tasks : tasks.toSpliced(index, 1)
  let low = 0
  let high = others.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (collator.compare(others[middle]!.updatedAt, summary.updatedAt) >= 0) low = middle + 1
    else high = middle
  }
  const placed = others.toSpliced(low, 0, summary)
  newestFirstLists.add(placed)
  return placed
}

/**
 * A summary or approval equal to the one already listed stays that object, and an unchanged list stays that list. A
 * detail the Host read late can carry a newer revision and an older summary: the row listed as updated since stays, with
 * its approvals.
 */
export function mergeTaskSnapshot(snapshot: AppSnapshot, detail: TaskDetail | null): AppSnapshot {
  if (!detail || !detailOwnsSummary(snapshot, detail)) return snapshot
  const id = detail.summary.id
  const index = snapshot.tasks.findIndex(task => task.id === id)
  const listed = index < 0 ? undefined : snapshot.tasks[index]
  if (listed && collator.compare(listed.updatedAt, detail.summary.updatedAt) > 0) return snapshot
  const placed = placeTask(snapshot.tasks, listed === undefined ? detail.summary : structuralShare(listed, detail.summary), index)
  const tasks = sameItems(snapshot.tasks, placed) ? snapshot.tasks : placed
  return {
    ...snapshot,
    tasks,
    approvals: structuralShare(snapshot.approvals, [
      ...snapshot.approvals.filter(approval => approval.sessionId !== id),
      ...detail.approvals,
    ]),
  }
}

/**
 * Folds a Host-confirmed created or imported Agent into the current snapshot until a newer `/snapshot` listing arrives,
 * so opening the new Agent right after HTTP 201 never flashes 「找不到这个 Agent」.
 */
export function mergeCustomAgentSnapshot(snapshot: AppSnapshot, agent: CustomAgent): AppSnapshot {
  if (snapshot.customAgents === undefined) return snapshot
  const existing = snapshot.customAgents.some(item => item.id === agent.id)
  const needsChat = snapshot.catalog?.features?.singleAgentChat === true && snapshot.agentChats?.[agent.id] === undefined
  if (existing && !needsChat) return snapshot
  let customAgents = snapshot.customAgents
  if (!existing) {
    const { persona: _persona, instructions: _i, skills, ownSkills, tools: _t, createdAt: _c, updatedAt: _u, ...rest } = agent
    const harness = snapshot.catalog?.harnesses.find(item => item.id === agent.harnessId)
    const available = !agent.workComputer && (harness ? harness.status === 'ready' && harness.agentContext !== undefined : true)
    const summary: CustomAgentSummary = {
      ...rest,
      skillCount: skills.length + (ownSkills?.length ?? 0),
      memoryCount: 0,
      sessionCount: 0,
      available,
      canAutomate: available && agent.harnessId === 'standard',
    }
    customAgents = [...snapshot.customAgents, summary]
  }
  return {
    ...snapshot,
    customAgents,
    ...(needsChat ? { agentChats: { ...(snapshot.agentChats ?? {}), [agent.id]: { state: 'empty' as const } } } : {}),
  }
}

type AgentList = Pick<AppSnapshot, 'customAgents' | 'generalAgent'>
const listedById = new WeakMap<AgentList, ReadonlyMap<string, CustomAgentSummary>>()

/** Only a published roster can establish that an owner is gone. Never reuse one across snapshot identities. */
export function listedAgentMap(snapshot: AgentList): ReadonlyMap<string, CustomAgentSummary> | undefined {
  if (snapshot.customAgents === undefined) return undefined
  const cached = listedById.get(snapshot)
  if (cached) return cached
  const index = new Map<string, CustomAgentSummary>()
  for (const agent of snapshot.customAgents) index.set(agent.id, agent)
  if (snapshot.generalAgent) index.set(snapshot.generalAgent.id, snapshot.generalAgent)
  listedById.set(snapshot, index)
  return index
}

/** The selected session receives its detail instead of a list invalidation. Only the Host may compose its redacted preview. */
export function needsChatPreview(snapshot: AppSnapshot, detail: TaskDetail): boolean {
  const task = detail.summary
  if (task.status === 'running' || task.status === 'waiting-approval' || task.roomOf || task.reviewOf || task.automationId || task.archived)
    return false
  const owner = task.agent?.customAgentId ?? (task.generalChat ? GENERAL_AGENT_ID : undefined)
  const slot = owner && snapshot.agentChats?.[owner]
  if (
    !slot
    || slot.state !== 'ready'
    || slot.sessionId !== task.id
    || snapshot.device.dataScope !== 'all'
    || !snapshot.device.scopes.includes('view')
    || !detailOwnsSummary(snapshot, detail)
  )
    return false
  const prior = snapshot.tasks.find(t => t.id === task.id)
  if (!prior || collator.compare(prior.updatedAt, task.updatedAt) > 0) return false
  return (
    prior.status !== task.status
    || prior.runId !== task.runId
    || prior.runOutcome !== task.runOutcome
    || (!task.runId && prior.updatedAt !== task.updatedAt)
  )
}

/** Manual history stays readable. Only a known, settled, standalone chat can leave everyday shortcuts. */
export function retiredAgentChat(task: TaskSummary, agents: { has(id: string): boolean } | undefined): boolean {
  if (!agents || task.status === 'running' || task.status === 'waiting-approval') return false
  if (task.automationId || task.itemId || task.teamOf || task.roomOf || task.reviewOf || task.personal) return false
  if (task.board?.group === 'attention' && task.board.reason !== 'failed') return false
  const owner = task.agent?.customAgentId ?? (task.generalChat ? GENERAL_AGENT_ID : undefined)
  return !!owner && !agents.has(owner)
}

/**
 * A failed conversation of an Agent whose failure notices the person switched off: it keeps its mark in the lists and asks
 * for nothing. A card stays, because the board's column is the Host's.
 */
export function mutedAgentFailure(
  task: TaskSummary,
  agents: { get(id: string): Pick<CustomAgentSummary, 'notifications'> | undefined } | undefined,
): boolean {
  if (task.board?.card || task.board?.reason !== 'failed') return false
  const owner = task.agent?.customAgentId ?? (task.generalChat ? GENERAL_AGENT_ID : undefined)
  return owner !== undefined && agents?.get(owner)?.notifications?.failed === false
}

function omitRecordKey<T>(record: Record<string, T> | undefined, key: string): Record<string, T> | undefined {
  if (!record || !(key in record)) return record
  const next = { ...record }
  delete next[key]
  return next
}

/**
 * Folds a Host-confirmed Agent deletion into the current snapshot immediately until a newer `/snapshot` listing
 * arrives, preventing stale in-flight snapshots from resurrecting the deleted Agent or showing ghost room/preset links.
 */
export function dropCustomAgentSnapshot(snapshot: AppSnapshot, agentId: string): AppSnapshot {
  if (snapshot.customAgents === undefined) return snapshot
  let changed = false

  let customAgents = snapshot.customAgents
  let generalAgent = snapshot.generalAgent
  if (agentId === GENERAL_AGENT_ID) {
    if (generalAgent !== undefined) {
      generalAgent = undefined
      changed = true
    }
  } else if (customAgents.some(item => item.id === agentId)) {
    customAgents = customAgents.filter(item => item.id !== agentId)
    changed = true
  }

  const agentChats = omitRecordKey(snapshot.agentChats, agentId)
  if (agentChats !== snapshot.agentChats) changed = true
  const agentProposals = omitRecordKey(snapshot.agentProposals, agentId)
  if (agentProposals !== snapshot.agentProposals) changed = true
  const agentReach = omitRecordKey(snapshot.agentReach, agentId)
  if (agentReach !== snapshot.agentReach) changed = true
  const agentResults = omitRecordKey(snapshot.agentResults, agentId)
  if (agentResults !== snapshot.agentResults) changed = true

  const sessionFollows = snapshot.sessionFollows?.some(row => row.agentId === agentId)
    ? snapshot.sessionFollows.filter(row => row.agentId !== agentId)
    : snapshot.sessionFollows
  if (sessionFollows !== snapshot.sessionFollows) changed = true
  let agentRooms = snapshot.agentRooms
  if (
    agentRooms?.some(
      room =>
        room.memberIds.includes(agentId)
        || room.activeSpeaker?.agentId === agentId
        || room.activeSpeakers?.some(s => s.agentId === agentId),
    )
  ) {
    agentRooms = agentRooms.map(room => {
      const hasMember = room.memberIds.includes(agentId)
      const hasSpeaker = room.activeSpeaker?.agentId === agentId || room.activeSpeakers?.some(s => s.agentId === agentId)
      if (!hasMember && !hasSpeaker) return room
      const nextSpeakers = room.activeSpeakers?.filter(s => s.agentId !== agentId)
      const nextActiveSpeaker = nextSpeakers?.[0] ?? (room.activeSpeaker?.agentId === agentId ? undefined : room.activeSpeaker)
      const { activeSpeaker: _oldSp, activeSpeakers: _oldSps, ...restRoom } = room
      return {
        ...restRoom,
        memberIds: hasMember ? room.memberIds.filter(id => id !== agentId) : room.memberIds,
        ...(nextActiveSpeaker ? { activeSpeaker: nextActiveSpeaker } : {}),
        ...(nextSpeakers?.length ? { activeSpeakers: nextSpeakers } : {}),
      }
    })
    changed = true
  }

  let teamPresets = snapshot.teamPresets
  if (teamPresets?.some(preset => preset.lead?.customAgentId === agentId || preset.roles.some(role => role.customAgentId === agentId))) {
    teamPresets = teamPresets.map(preset => {
      const leadHit = preset.lead?.customAgentId === agentId
      const roleHit = preset.roles.some(role => role.customAgentId === agentId)
      if (!leadHit && !roleHit) return preset
      const lead =
        leadHit && preset.lead
          ? (() => {
              const { customAgentId: _removed, ...restLead } = preset.lead
              return restLead
            })()
          : preset.lead
      const roles = roleHit
        ? preset.roles.map(role => {
            if (role.customAgentId !== agentId) return role
            const { customAgentId: _removed, ...restRole } = role
            return restRole
          })
        : preset.roles
      return { ...preset, ...(lead ? { lead } : {}), roles }
    })
    changed = true
  }

  if (!changed) return snapshot
  const {
    generalAgent: _oldGeneral,
    agentChats: _oldChats,
    agentProposals: _oldProps,
    agentReach: _oldReach,
    agentResults: _oldResults,
    agentRooms: _oldRooms,
    teamPresets: _oldPresets,
    ...base
  } = snapshot
  return {
    ...base,
    customAgents,
    ...(generalAgent !== undefined ? { generalAgent } : {}),
    ...(agentChats !== undefined ? { agentChats } : {}),
    ...(agentProposals !== undefined ? { agentProposals } : {}),
    ...(agentReach !== undefined ? { agentReach } : {}),
    ...(agentResults !== undefined ? { agentResults } : {}),
    ...(sessionFollows !== undefined ? { sessionFollows } : {}),
    ...(agentRooms !== undefined ? { agentRooms } : {}),
    ...(teamPresets !== undefined ? { teamPresets } : {}),
  }
}

/**
 * A new listing with what did not change kept from the previous one. Still a new object, as each publication was before:
 * what reads the listing as a whole (when it was last confirmed) sees every one.
 */
export function shareSnapshot(previous: AppSnapshot | null, next: AppSnapshot): AppSnapshot {
  if (previous === null) return next
  const shared = structuralShare(previous, next)
  return shared === previous ? { ...previous } : shared
}

function sameItems<T>(previous: readonly T[], next: readonly T[]): boolean {
  return previous.length === next.length && previous.every((item, index) => item === next[index])
}

export function parseTaskState(data: string): TaskStateEvent | undefined {
  try {
    const value: unknown = JSON.parse(data)
    if (!value || typeof value !== 'object') return
    const event = value as Partial<TaskStateEvent>
    if (
      event.type !== 'task-state'
      || typeof event.instanceId !== 'string'
      || !Number.isSafeInteger(event.revision)
      || event.revision! < 0
      || typeof event.sessionId !== 'string'
      || !event.detail
      || event.detail.summary?.id !== event.sessionId
      || !Array.isArray(event.detail.messages)
      || !Array.isArray(event.detail.approvals)
      || typeof event.detail.liveText !== 'string'
    )
      return
    const hostTime = typeof event.hostTime === 'string' ? event.hostTime : undefined
    return {
      ...event,
      detail: { ...event.detail, sync: { instanceId: event.instanceId, revision: event.revision!, ...(hostTime ? { hostTime } : {}) } },
    } as TaskStateEvent
  } catch {
    return
  }
}

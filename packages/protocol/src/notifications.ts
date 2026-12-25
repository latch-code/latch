import type { RunEnd } from './sessions.ts'

/** Local desktop preferences; no notification text, session identifier or OS authorization claim crosses this interface. */
export interface DesktopNotificationPreferences {
  completion: boolean
  /** Separate toggle for session failures, abnormal interruptions, unknown outcomes and paused schedules; falls back to `completion` when absent. */
  failure?: boolean
  approval: boolean
  title: boolean
  /** Whether OS system notifications play a sound (in-app reminders stay silent); defaults to true when absent. */
  sound?: boolean
}
export type DesktopNotificationConsent = 'unasked' | 'accepted' | 'declined'
export interface DesktopNotificationState extends DesktopNotificationPreferences {
  supported: boolean
  /** Absent on older desktop shells. */
  consent?: DesktopNotificationConsent
}

export type NotificationCategory = 'decision' | 'ready' | 'problem'

export type NotificationKind =
  | 'approval'
  | 'plan-approval'
  | 'question'
  | 'proposal-ready'
  | 'room-limit'
  | 'stuck'
  | 'completed'
  | 'room-mention'
  | 'room-ready'
  | 'team-ready'
  | 'schedule-result'
  | 'pr-feedback'
  | 'unknown-outcome'
  | 'failed'
  | 'schedule-paused'

export const NOTIFICATION_KINDS: readonly NotificationKind[] = [
  'approval',
  'plan-approval',
  'question',
  'proposal-ready',
  'room-limit',
  'stuck',
  'completed',
  'room-mention',
  'room-ready',
  'team-ready',
  'schedule-result',
  'pr-feedback',
  'unknown-outcome',
  'failed',
  'schedule-paused',
]

const STATEFUL_NOTIFICATION_KINDS = new Set<NotificationKind>([
  'approval',
  'plan-approval',
  'question',
  'proposal-ready',
  'room-limit',
  'stuck',
  'unknown-outcome',
  'failed',
  'schedule-paused',
])

export function isStatefulNotificationKind(kind: NotificationKind): boolean {
  return STATEFUL_NOTIFICATION_KINDS.has(kind)
}

export function notificationCategoryOf(kind: NotificationKind): NotificationCategory {
  switch (kind) {
    case 'approval':
    case 'plan-approval':
    case 'question':
    case 'proposal-ready':
    case 'room-limit':
    case 'stuck':
      return 'decision'
    case 'completed':
    case 'room-mention':
    case 'room-ready':
    case 'team-ready':
    case 'schedule-result':
    case 'pr-feedback':
      return 'ready'
    case 'unknown-outcome':
    case 'failed':
    case 'schedule-paused':
      return 'problem'
  }
}

/** Maps a notification category to the user preference switch that governs it (`approval`: decisions; `completion`: ready; `failure`: problems). */
export function notificationPreferenceKey(category: NotificationCategory): 'approval' | 'completion' | 'failure' {
  if (category === 'decision') return 'approval'
  if (category === 'problem') return 'failure'
  return 'completion'
}

/** Whether a notification category is enabled under the given preferences (falling back to `completion` when `failure` is absent). */
export function notificationEnabledFor(
  category: NotificationCategory,
  preferences: Pick<DesktopNotificationPreferences, 'approval' | 'completion' | 'failure'>,
  kind?: NotificationKind,
): boolean {
  if (kind === 'room-mention') return Boolean(preferences.completion || preferences.approval)
  if (category === 'decision') return preferences.approval
  if (category === 'problem') return preferences.failure ?? preferences.completion
  return preferences.completion
}

/** One Host-derived notification signal, already filtered to what the caller may read and stripped of paths, arguments and secrets. */
export interface HostNotificationItem {
  /** Monotonic sequence within this Host instance, starting at 1. */
  seq: number
  /** Deterministic idempotency key (`apr:<id>`, `qst:<id>`, `run:<sessionId>:<settle>:<kind>`, ...). */
  eventId: string
  category: NotificationCategory
  kind: NotificationKind
  at: string
  /** True while the underlying item remains open for user action or review; false once resolved, opened or superseded. */
  active: boolean
  sessionId?: string
  roomId?: string
  itemId?: string
  teamId?: string
  automationId?: string
  /** Approval ID, Question ID or Proposal ID when applicable. */
  targetId?: string
  risk?: 'elevated'
  /** Sanitized, secret-redacted, one-line session or schedule title (at most 80 code points). */
  sessionTitle?: string
  /** Sanitized, secret-redacted project name when the session belongs to a named project (at most 60 code points). */
  projectName?: string
  /** Sanitized, secret-redacted Agent or Harness display name (at most 60 code points). */
  agentName?: string
  /**
   * `true` on a private session's or schedule's item, which only a full-scope window reads; `false` when the Host has
   * checked that the item is not private. A system banner names nothing of a private item, not even its project, unless
   * the person turned session titles on. Older Hosts omit the field, so a client treats a missing value as private and
   * names a project or Agent with titles off only on an explicit `false`.
   */
  private?: boolean
  /** Structured abnormal run-end reason when a session failed or terminated unexpectedly. */
  endReason?: RunEnd['reason']
  /** Number of unverified tool/command outcomes for `unknown-outcome` notifications. */
  unknownCount?: number
  /** Number of pending questions when notifying on `question`. */
  questionCount?: number
  /**
   * Sanitized, secret-redacted one-line latest assistant reply or question excerpt (at most 120 code points); omitted
   * on windowless native reads and remote cross-computer attention-only snapshots.
   */
  excerpt?: string
  /** True when any device already marked this settled run opened (`POST /tasks/:id/attend`), clearing unread badges cross-device. */
  opened?: true
}

/** Bounded notification feed included in an authenticated `AppSnapshot`. */
export interface HostNotificationsView {
  /** Highest `seq` emitted in this Host instance. */
  sequence: number
  /** Every `eventId` currently active and visible to this caller, used to retract resolved banners across devices. */
  activeIds: string[]
  /** Recent items visible to this caller, oldest first (at most 64). */
  items: HostNotificationItem[]
}

const INVISIBLE_TITLE_CHARS = /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu

/** Cleans an untrusted title to one visible line of at most `limit` code points without bidi overrides or control characters, appending an ellipsis when truncated. */
export function cleanNotificationTitle(value: unknown, limit = 80): string {
  if (typeof value !== 'string') return ''
  const cleaned = value
    .replace(/[\r\n\t]+/gu, ' ')
    .replace(INVISIBLE_TITLE_CHARS, '')
    .replace(/\s{2,}/gu, ' ')
    .trim()
  if (!cleaned) return ''
  const chars = [...cleaned]
  if (chars.length <= limit) return cleaned
  return `${chars
    .slice(0, Math.max(1, limit - 1))
    .join('')
    .trimEnd()}…`
}

/**
 * Strips Markdown code fences (closed or truncated), tables, HTML tags, links, emphasis and heading/list markers from
 * an assistant reply or question prompt and collapses it into one clean visible line of at most `limit` code points
 * without control or bidi characters.
 */
export function cleanNotificationExcerpt(value: unknown, limit = 120): string {
  if (typeof value !== 'string') return ''
  const plain = value
    .replace(/```[\s\S]*?```/gu, ' ')
    .replace(/```[\s\S]*$/u, ' ')
    .replace(/^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/gmu, ' ')
    .replace(/^\s*(?:[-*_]\s*){3,}$/gmu, ' ')
    .replace(/`([^`\n]+)`/gu, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
    .replace(/<\/?[a-zA-Z][^>\n]*>/gu, ' ')
    .replace(/^\s{0,3}(?:#{1,6}|>|[-*+]|\d+\.)\s+(?:\[[ xX]\]\s+)?/gmu, '')
    .replace(/\*\*([^*\n]+)\*\*/gu, '$1')
    .replace(/__([^_\n]+)__/gu, '$1')
    .replace(/~~([^~\n]+)~~/gu, '$1')
    .replace(/(^|[\s([（【「“'"])\*([^*\n]+)\*(?=$|[\s)\]）】」”'".,!?;:，。！？；：])/gmu, '$1$2')
    .replace(/\s*\|\s*/gu, ' ')
    .replace(/[\r\n\t]+/gu, ' ')
    .replace(INVISIBLE_TITLE_CHARS, '')
    .replace(/\s{2,}/gu, ' ')
    .trim()
  if (!plain) return ''
  const chars = [...plain]
  if (chars.length <= limit) return plain
  return `${chars
    .slice(0, Math.max(1, limit - 1))
    .join('')
    .trimEnd()}…`
}

export interface NotificationFeedStep {
  watermark: number | undefined
  /** Newly arrived items since `previousWatermark` that have not already been retracted or opened before observation. */
  fresh: HostNotificationItem[]
  /** Currently active `eventId`s when the Host provided a valid feed; undefined otherwise. */
  activeIds: ReadonlySet<string> | undefined
  /** `eventId`s already marked opened cross-device (`item.opened === true`) when the Host provided a valid feed. */
  openedIds: ReadonlySet<string> | undefined
}

export function isActiveTrackedReadyId(eventId: string): boolean {
  return /^(?:rdy|prf|rwd):/u.test(eventId)
}

/**
 * Advances a client's per-Host notification watermark against a fresh snapshot's `notifications` view.
 * The first observation (`previousWatermark === undefined`) establishes the baseline without emitting historical popups.
 */
export function advanceNotificationFeed(
  previousWatermark: number | undefined,
  view: HostNotificationsView | undefined,
): NotificationFeedStep {
  if (
    !view
    || typeof view !== 'object'
    || !Number.isSafeInteger(view.sequence)
    || view.sequence < 0
    || !Array.isArray(view.activeIds)
    || !Array.isArray(view.items)
  ) {
    return { watermark: previousWatermark, fresh: [], activeIds: undefined, openedIds: undefined }
  }
  const activeIds = new Set(view.activeIds.filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 320))
  const openedIds = new Set(
    view.items
      .filter(
        (item): item is HostNotificationItem =>
          Boolean(item) && typeof item === 'object' && item.opened === true && typeof item.eventId === 'string',
      )
      .map(item => item.eventId),
  )
  // If the Host restarted with a fresh sequence lower than our watermark, treat this snapshot as the new baseline.
  if (previousWatermark === undefined || view.sequence < previousWatermark) {
    return { watermark: view.sequence, fresh: [], activeIds, openedIds }
  }
  const fresh: HostNotificationItem[] = []
  for (const item of view.items) {
    if (!item || typeof item !== 'object' || !Number.isSafeInteger(item.seq) || item.seq <= previousWatermark) continue
    if (typeof item.eventId !== 'string' || !NOTIFICATION_KINDS.includes(item.kind)) continue
    // Stateful items and modern active-tracked ready items (`rdy:`, `prf:`, `rwd:`) that were already resolved or
    // superseded (e.g. session resumed running) before this client read the snapshot must not flash a stale popup.
    // Settled items already marked opened cross-device (`item.opened === true`) must not pop up either.
    // Older Hosts emitted legacy `cmp:` ready items with `active: false`.
    if (!item.active && (isStatefulNotificationKind(item.kind) || isActiveTrackedReadyId(item.eventId))) continue
    if (item.opened === true) continue
    fresh.push(item)
  }
  return { watermark: Math.max(previousWatermark, view.sequence), fresh, activeIds, openedIds }
}

export type AttentionPresentation = 'none' | 'in-app' | 'system'

export interface ClientFocusContext {
  /** Whether this client window / app is currently focused and visible to the user. */
  appFocused: boolean
  /** Whether this workspace (computer) is the active one in a multi-computer shell. */
  workspaceActive: boolean
  /** The session ID currently open and visible in the main conversation pane, if any. */
  visibleSessionId?: string | null
  /** The Agent Chat Room ID currently open and visible in the main pane, if any. */
  visibleRoomId?: string | null
}

/**
 * Decides where a fresh notification should appear:
 * - Unfocused / hidden app -> OS `system` notification (if that preference category is enabled).
 * - Focused app on a different session, room, space, settings page, board or computer -> non-modal `in-app` capsule.
 * - Focused app already viewing the target session or chat room in the active workspace -> `none` (the inline UI already shows it).
 */
export function decideNotificationPresentation(
  item: Pick<HostNotificationItem, 'category' | 'sessionId' | 'roomId'> & { kind?: NotificationKind },
  focus: ClientFocusContext,
  preferences: Pick<DesktopNotificationPreferences, 'approval' | 'completion' | 'failure'>,
): AttentionPresentation {
  if (!focus.appFocused) {
    return notificationEnabledFor(item.category, preferences, item.kind) ? 'system' : 'none'
  }
  if (focus.workspaceActive) {
    if (item.roomId !== undefined && focus.visibleRoomId === item.roomId) return 'none'
    if (item.sessionId !== undefined && focus.visibleSessionId === item.sessionId) return 'none'
  }
  return 'in-app'
}

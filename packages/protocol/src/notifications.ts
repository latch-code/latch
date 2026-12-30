import { replaceCodexDirectivesForText } from './codex-directives.ts'
import type {
  DesktopNotificationPreferences,
  HostNotificationItem,
  HostNotificationsView,
  NotificationCategory,
  NotificationFeedStep,
  NotificationKind,
} from './notifications-types.ts'
export type * from './notifications-types.ts'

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
  const plain = replaceCodexDirectivesForText(value)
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

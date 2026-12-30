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

export interface NotificationFeedStep {
  watermark: number | undefined
  /** Newly arrived items since `previousWatermark` that have not already been retracted or opened before observation. */
  fresh: HostNotificationItem[]
  /** Currently active `eventId`s when the Host provided a valid feed; undefined otherwise. */
  activeIds: ReadonlySet<string> | undefined
  /** `eventId`s already marked opened cross-device (`item.opened === true`) when the Host provided a valid feed. */
  openedIds: ReadonlySet<string> | undefined
}

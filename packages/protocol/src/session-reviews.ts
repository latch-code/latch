import type { ModelRef } from './settings.ts'

export const SESSION_REVIEW_SCOPES = ['session', 'turn'] as const
export type SessionReviewScope = (typeof SESSION_REVIEW_SCOPES)[number]

export const SESSION_REVIEW_SEVERITIES = ['must-fix', 'suggestion', 'question'] as const
export type SessionReviewSeverity = (typeof SESSION_REVIEW_SEVERITIES)[number]

export const SESSION_REVIEW_TARGETS = ['code', 'conclusion'] as const
export type SessionReviewTarget = (typeof SESSION_REVIEW_TARGETS)[number]

export const SESSION_REVIEW_STATUSES = ['starting', 'running', 'completed', 'applied', 'failed', 'cancelled'] as const
export type SessionReviewStatus = (typeof SESSION_REVIEW_STATUSES)[number]

export const SESSION_REVIEW_LIMITS = {
  focusChars: 2_000,
  findings: 50,
  titleChars: 240,
  detailChars: 4_000,
  quoteChars: 400,
  verdictChars: 2_000,
  noteChars: 2_000,
  perSession: 32,
} as const

/** Marks a child session created by the Host for a cross-agent session review (`TaskSummary.reviewOf`). */
export interface SessionReviewMembership {
  reviewId: string
  sourceSessionId: string
}

export interface SessionReviewerInfo {
  kind: 'harness' | 'agent'
  /** Harness ID when `kind === 'harness'`, or CustomAgent ID (or `'general'`) when `kind === 'agent'`. */
  id: string
  harnessId: string
  name: string
  model?: string
  /** True when the reviewer runs on the same Harness as the source session in a separate fresh context. */
  sameHarness?: true
}

export type SessionReviewerRequest = { kind: 'harness'; harnessId: string; model?: ModelRef } | { kind: 'agent'; agentId: string }

export interface SessionReviewFinding {
  id: string
  severity: SessionReviewSeverity
  target: SessionReviewTarget
  title: string
  detail: string
  root?: string
  path?: string
  line?: number
  endLine?: number
  messageId?: string
  quote?: string
  /** Set when the referenced file changed after the review recorded its findings. */
  stale?: true
}

export interface SessionReviewCounts {
  mustFix: number
  suggestion: number
  question: number
  total: number
}

export interface SessionReviewSummary {
  id: string
  revision: number
  sourceSessionId: string
  /** Opening user message ID (`turn.key`) of the turn where this review card is anchored. */
  turnMessageId: string
  scope: SessionReviewScope
  turnId?: string
  focus?: string
  reviewer: SessionReviewerInfo
  reviewSessionId?: string
  status: SessionReviewStatus
  counts: SessionReviewCounts
  verdict?: string
  error?: string
  sourceChangedDuringReview?: true
  appliedMessageId?: string
  appliedCount?: number
  skippedCount?: number
  createdAt: string
  updatedAt: string
  completedAt?: string
  appliedAt?: string
}

export interface SessionReview extends SessionReviewSummary {
  upToMessageId: string
  findings: SessionReviewFinding[]
  appliedFindingIds?: string[]
  skippedFindingIds?: string[]
}

export interface SessionReviewList {
  sessionId: string
  revision: number
  reviews: SessionReview[]
}

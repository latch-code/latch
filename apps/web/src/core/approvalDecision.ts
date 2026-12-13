import { rejectionNote, type Approval, type ApprovalOption, type ApprovalOptionKind } from '@latch-code/protocol'
import { ApiError, isUncertain, newRequestId } from './api.ts'
import type { ApprovalGate } from './permissions.ts'
import { DECISION_COPY, safeDeviceName } from './securityCopy.ts'
import { defineCopy } from './i18n.ts'

const COPY = defineCopy(
  {
    allow: '允许',
    reject: '拒绝',
    allowOnce: '允许一次',
    alwaysAllow: '始终允许',
    alwaysReject: '始终拒绝',
    closed: '该审批已结束',
    conflict: (previous: string, attempted: string) => `此设备此前已选择「${previous}」，本次「${attempted}」未生效。`,
    already: (previous: string) => `此设备此前已选择「${previous}」。`,
    answered: (name: string) => `已由「${name}」处理`,
  },
  {
    allow: 'Allow',
    reject: 'Reject',
    allowOnce: 'Allow once',
    alwaysAllow: 'Always allow',
    alwaysReject: 'Always reject',
    closed: 'This approval is closed',
    conflict: (previous: string, attempted: string) => `This device already chose “${previous}”. “${attempted}” was not applied.`,
    already: (previous: string) => `This device already chose “${previous}”.`,
    answered: (name: string) => `Answered by “${name}”`,
  },
)

/** The exact choice sent before the Host's answer was lost. */
export interface UncertainChoice {
  decision: 'allow' | 'reject'
  optionId: string | undefined
  note?: string
}

const choiceKey = (decision: 'allow' | 'reject', optionId: string | undefined, note?: string) =>
  JSON.stringify([decision, optionId ?? '', note ?? ''])

export function retryApprovalOption(gate: Pick<ApprovalGate, 'explicit' | 'options'>, choice: UncertainChoice): ApprovalOption | undefined {
  if (gate.explicit !== (choice.optionId !== undefined)) return undefined
  return gate.options.find(
    option => (!gate.explicit || option.id === choice.optionId) && option.kind.startsWith('allow') === (choice.decision === 'allow'),
  )
}

/**
 * One user decision on one approval keeps one `requestId` until the Host has
 * answered definitively, so a retry after a timeout or a dropped connection is
 * recognized as the same decision instead of a second one.
 */
export class DecisionRequests {
  private readonly pending = new Map<string, { choice: string; requestId: string }>()
  constructor(private readonly makeId: () => string = newRequestId) {}

  /** The id for this choice (a rejection's note is part of it): reused while the same choice is being retried. */
  idFor(approvalId: string, decision: 'allow' | 'reject', optionId: string | undefined, note?: string): string {
    const choice = choiceKey(decision, optionId, note)
    const previous = this.pending.get(approvalId)
    if (previous?.choice === choice) return previous.requestId
    const requestId = this.makeId()
    this.pending.set(approvalId, { choice, requestId })
    return requestId
  }

  /** An explicit retry can only reuse the original choice. */
  retryId(approvalId: string, decision: 'allow' | 'reject', optionId: string | undefined, note?: string): string | undefined {
    const previous = this.pending.get(approvalId)
    return previous?.choice === choiceKey(decision, optionId, note) ? previous.requestId : undefined
  }

  /** Keep the id only when the outcome is unknown (network error, timeout, 408, ≥ 500). */
  settle(approvalId: string, error?: unknown): void {
    if (error === undefined || !isUncertain(error)) this.pending.delete(approvalId)
  }
}

/**
 * 「告诉 Agent 改做什么」 after 拒绝 (`useRejectionNote`): the note to send with the rejection, why it cannot go, or
 * neither. Only a harness that says so takes a note (`permission.rejectionNote`); an agent's ask has no room for text, so
 * the composer keeps it for the next message once the turn ends. The Host applies the same rule, and, since a note is
 * input to the model, also requires 「发起和继续会话」, as typing does.
 */
export function rejectionNoteFor(text: string): { note?: string; problem?: string } {
  const note = rejectionNote(text)
  return note === null ? { problem: DECISION_COPY.noteInvalid } : note === undefined ? {} : { note }
}

/**
 * `conflict`: this device had already chosen differently, so the choice just made did not take effect. `elsewhere`:
 * another device's decision was recorded first.
 */
export type SettledOutcome = { applied: true } | { applied: false; message: string; conflict: boolean; elsewhere?: true }

const DECISION_LABELS = {
  get allow() {
    return COPY.allow
  },
  get reject() {
    return COPY.reject
  },
} as const
const ONCE_KIND = { allow: 'allow_once', reject: 'reject_once' } as const
const KIND_LABELS: Record<ApprovalOptionKind, string> = {
  get allow_once() {
    return COPY.allowOnce
  },
  get allow_always() {
    return COPY.alwaysAllow
  },
  get reject_once() {
    return COPY.reject
  },
  get reject_always() {
    return COPY.alwaysReject
  },
}
const kindLabel = (kind: unknown) =>
  typeof kind === 'string' && Object.hasOwn(KIND_LABELS, kind) ? KIND_LABELS[kind as ApprovalOptionKind] : undefined

/**
 * The option kind the Host records for a choice: the chosen option's kind, or the once-kind of a plain allow/reject
 * sent without an option. Undefined when the chosen option is not among the approval's own.
 */
export function choiceKind(
  approval: Pick<Approval, 'options'>,
  decision: 'allow' | 'reject',
  optionId: string | undefined,
): ApprovalOptionKind | undefined {
  if (optionId === undefined) return ONCE_KIND[decision]
  return approval.options?.find(option => option.id === optionId)?.kind
}

/**
 * Reading `409 approval-settled`. A changed choice is sent with a new requestId, so the Host answers with the decision
 * it recorded first; the attempt counts as applied only when that record is this device's and matches it: the same
 * decision, and the same option kind when the Host names it. A Host that does not name it confirms only a plain
 * once-choice.
 */
export function settledOutcome(
  error: unknown,
  attempted: { decision: 'allow' | 'reject'; optionKind?: ApprovalOptionKind },
): SettledOutcome | undefined {
  if (!(error instanceof ApiError) || error.status !== 409 || error.code !== 'approval-settled') return
  const decidedBy = (error.details as { decidedBy?: unknown }).decidedBy
  if (typeof decidedBy === 'object' && decidedBy !== null) {
    const record = decidedBy as { kind?: unknown; self?: unknown; deviceName?: unknown; decision?: unknown; optionKind?: unknown }
    if (record.kind === 'device' && record.self === true) {
      if (record.decision !== 'allow' && record.decision !== 'reject') return { applied: false, message: COPY.closed, conflict: true }
      const recorded = DECISION_LABELS[record.decision]
      if (record.decision !== attempted.decision) {
        return {
          applied: false,
          message: COPY.conflict(recorded, DECISION_LABELS[attempted.decision]),
          conflict: true,
        }
      }
      const kind = attempted.optionKind
      if (kind === undefined) return { applied: false, message: COPY.already(recorded), conflict: false }
      if (record.optionKind === undefined) {
        return kind === ONCE_KIND[attempted.decision]
          ? { applied: true }
          : { applied: false, message: COPY.already(recorded), conflict: false }
      }
      if (record.optionKind === kind) return { applied: true }
      return {
        applied: false,
        message: COPY.conflict(kindLabel(record.optionKind) ?? recorded, KIND_LABELS[kind]),
        conflict: true,
      }
    }
    if (record.kind === 'device') {
      const name = safeDeviceName(record.deviceName)
      return { applied: false, message: name === undefined ? COPY.closed : COPY.answered(name), conflict: false, elsewhere: true }
    }
  }
  return { applied: false, message: COPY.closed, conflict: false }
}

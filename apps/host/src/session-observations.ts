import type { Approval, ChangeEvent, RunLive, TaskSummary } from '@latch-code/protocol'
import { listedRun } from './hub.ts'
import type { PrFollowNoticeInput } from './notifications.ts'

interface AttentionFacts {
  isPrivate: boolean
  queuedNext: boolean
  prNotice: PrFollowNoticeInput | undefined
  settledApprovalIds: string[] | undefined
  pendingQuestionIds: string[] | undefined
}

interface Observation {
  structural: string
  decisionState: string | undefined
  unrecognizedAt: string | undefined
  isPrivate: boolean
  activity: RunLive['activity'] | undefined
  threshold: number | undefined
  baseRevision: number
}

function ordinaryPhase(phase: RunLive['activity'] | undefined): boolean {
  return phase === 'model' || phase === 'command' || phase === 'tool'
}

function canPatchActivity(task: TaskSummary, isPrivate: boolean): boolean {
  // Sessions tied to items, teams or Agents can also change aggregate views in a snapshot.
  return (
    !isPrivate
    && !task.archived
    && task.board?.group !== 'attention'
    && task.runId === task.live?.runId
    && !task.itemId
    && !task.teamOf
    && !task.reviewOf
    && !task.roomOf
    && !task.automationId
    && !task.generalChat
  )
}

/** The list fields that require a snapshot. A run's activity and silence threshold are compared separately. */
export function listSignature({ live, usage: _usage, updatedAt, board, ...summary }: TaskSummary): unknown {
  const parsedAt = Date.parse(updatedAt)
  const running = summary.status === 'running'
  const listedAt = running && Number.isFinite(parsedAt) ? Math.floor(parsedAt / 60_000) : updatedAt
  const listedBoard = running && board && board.settle === updatedAt ? { ...board, settle: String(listedAt) } : board
  const base = { ...summary, updatedAt: listedAt, ...(listedBoard !== undefined ? { board: listedBoard } : {}) }
  if (!live) return base
  const { runId, silent, unrecognized, lastEventAt, queued, queuedFor, harnessQueue } = live
  return {
    ...base,
    live: {
      queued,
      queuedFor,
      harnessQueue: harnessQueue !== undefined,
      runId,
      silent,
      unrecognized: unrecognized?.count,
      wentOn: unrecognized && Date.parse(lastEventAt) > Date.parse(unrecognized.at),
    },
  }
}

export class SessionObservations {
  private readonly sessions = new Map<string, Observation>()

  observe(
    summary: TaskSummary,
    approvals: Approval[],
    facts: AttentionFacts,
    revision: number,
  ): {
    summaryChanged: boolean
    attentionChanged: boolean
    phaseOnly: boolean
    activityUpdate: ChangeEvent['activityUpdate']
  } {
    const { id, live } = summary
    const { isPrivate, pendingQuestionIds, queuedNext, prNotice, settledApprovalIds } = facts
    const previous = this.sessions.get(id)
    const structural = JSON.stringify([listSignature(summary), approvals])
    const activity = live?.activity
    const threshold = live?.silenceThresholdMs
    const unrecognizedAt = live?.unrecognized?.at
    const decisionState =
      settledApprovalIds?.length || pendingQuestionIds?.length || queuedNext || prNotice
        ? JSON.stringify([settledApprovalIds, pendingQuestionIds, queuedNext, prNotice])
        : undefined

    // Approvals, Host decisions and an unrecognized request's exact identity can change without changing the list row.
    const substantive =
      previous?.structural !== structural
      || previous.decisionState !== decisionState
      || previous.unrecognizedAt !== unrecognizedAt
      || previous.isPrivate !== isPrivate
    const activityChanged = previous?.activity !== activity
    const phaseOnly =
      previous
      && !substantive
      && summary.status === 'running'
      && activityChanged
      && live
      && ordinaryPhase(activity)
      && ordinaryPhase(previous.activity)
    // Hidden Host-managed backing sessions (`roomOf` / `reviewOf`) do not appear in session lists; room streaming
    // delivers its own live text/tool activity via `agent-room.live` (web) and `roomLive` (native), so non-attention
    // running phase flips must not force full snapshot reloads.
    const isRoomSilentPhase = (phase: RunLive['activity'] | undefined) =>
      phase === 'starting' || phase === 'model' || phase === 'command' || phase === 'tool'
    const hiddenPhaseOnly = Boolean(
      previous
      && !substantive
      && summary.status === 'running'
      && live
      && ((summary.roomOf !== undefined && isRoomSilentPhase(activity) && isRoomSilentPhase(previous.activity))
        || (phaseOnly && summary.reviewOf !== undefined)),
    )
    const summaryChanged = !hiddenPhaseOnly && (substantive || activityChanged || previous?.threshold !== threshold)
    const attentionChanged = summaryChanged && !phaseOnly
    const activityUpdate =
      phaseOnly && canPatchActivity(summary, isPrivate)
        ? {
            baseRevision: previous.baseRevision,
            live: listedRun(live),
            updatedAt: summary.updatedAt,
            ...(summary.usage ? { usage: summary.usage } : {}),
          }
        : undefined
    if (summaryChanged) {
      this.sessions.set(id, {
        structural,
        decisionState,
        unrecognizedAt,
        isPrivate,
        activity,
        threshold,
        baseRevision: activityUpdate?.baseRevision ?? revision,
      })
    }
    return { summaryChanged, attentionChanged, phaseOnly: Boolean(phaseOnly), activityUpdate }
  }

  forget(sessionId: string): void {
    this.sessions.delete(sessionId)
  }
}

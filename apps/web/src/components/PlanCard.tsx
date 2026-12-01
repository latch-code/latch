import { CircleDashed, CircleEllipsis } from 'lucide-react'
import type { PlanEntry } from '@latch-code/protocol'
import { AlertGlyph, BlockedGlyph, CircleCheckGlyph, ICON_STROKE, StatusGlyph } from '@latch-code/ui'
import { defineCopy, useLocale } from '../core/i18n.ts'
import { VisibleText } from './VisibleText.tsx'

const COPY = defineCopy(
  {
    complete: '，已完成',
    active: '，进行中',
    unfinished: '，未完成',
    pending: '，待开始',
    skipped: '，已跳过',
    failed: '，失败',
    failedWord: '失败',
  },
  {
    complete: ', done',
    active: ', in progress',
    unfinished: ', unfinished',
    pending: ', not started',
    skipped: ', skipped',
    failed: ', failed',
    failedWord: 'Failed',
  },
)

function stepNote(entry: PlanEntry, liveActivity: string | undefined): string | undefined {
  const own = entry.note?.trim()
  if (own && liveActivity && own !== liveActivity) return `${own} · ${liveActivity}`
  return own || liveActivity
}

function stepSrLabel(status: PlanEntry['status'], active: boolean): string {
  switch (status) {
    case 'completed':
      return COPY.complete
    case 'in_progress':
      return active ? COPY.active : COPY.unfinished
    case 'skipped':
      return COPY.skipped
    case 'failed':
      return COPY.failed
    default:
      return COPY.pending
  }
}

/**
 * `active`: the session is still running, so the step in progress is drawn in ink with its three-dot mark; once it
 * settles that step reads as unfinished. The step in progress is a still mark: the running tool already turns its
 * spinner on its row. Nearer to now reads stronger: done and skipped steps are the faintest.
 */
export function PlanList({
  plan,
  active,
  activity,
}: {
  plan: PlanEntry[]
  active: boolean
  /** Live subagent or tool activity shown beneath the first active step while the turn runs. */
  activity?: string | undefined
}) {
  useLocale()
  const firstActiveIndex = active ? plan.findIndex(entry => entry.status === 'in_progress') : -1
  return (
    <ol className={active ? 'plan-list' : 'plan-list is-settled'}>
      {plan.map((entry, index) => {
        const meta = stepNote(entry, index === firstActiveIndex ? activity : undefined)
        const glyphState = entry.status === 'in_progress' && !active ? 'unfinished' : entry.status
        return (
          <li key={index} className={`plan-entry plan-${entry.status}`} data-lock={entry.status === 'failed' ? '' : undefined}>
            <StatusGlyph className="plan-icon" state={glyphState}>
              {entry.status === 'completed' ? (
                <CircleCheckGlyph size={14} nonScalingStroke strokeWidth={ICON_STROKE[14]} />
              ) : entry.status === 'in_progress' ? (
                active ? (
                  <CircleEllipsis size={14} nonScalingStroke strokeWidth={ICON_STROKE[14]} />
                ) : (
                  <CircleDashed size={14} nonScalingStroke strokeWidth={ICON_STROKE[14]} />
                )
              ) : entry.status === 'skipped' ? (
                <BlockedGlyph size={14} nonScalingStroke strokeWidth={ICON_STROKE[14]} />
              ) : entry.status === 'failed' ? (
                <AlertGlyph size={14} nonScalingStroke strokeWidth={ICON_STROKE[14]} />
              ) : (
                <CircleDashed size={14} nonScalingStroke strokeWidth={ICON_STROKE[14]} />
              )}
            </StatusGlyph>
            <span className="plan-body">
              <span className="plan-line">
                <span className="plan-text">
                  <VisibleText text={entry.content} />
                </span>
                {entry.status === 'failed' && <span className="plan-failed-word">{COPY.failedWord}</span>}
              </span>
              {meta && (
                <span className="plan-step-meta">
                  <VisibleText text={meta} />
                </span>
              )}
            </span>
            <span className="sr-only">{stepSrLabel(entry.status, active)}</span>
          </li>
        )
      })}
    </ol>
  )
}

export function planProgress(plan: PlanEntry[]) {
  const done = plan.filter(entry => entry.status === 'completed').length
  return { done, total: plan.length }
}

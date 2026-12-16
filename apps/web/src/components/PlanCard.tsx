import { useContext, useState } from 'react'
import { CircleDashed, CircleEllipsis } from 'lucide-react'
import type { PlanEntry } from '@latch-code/protocol'
import { AlertGlyph, BlockedGlyph, Button, CircleCheckGlyph, ICON_STROKE, StatusGlyph } from '@latch-code/ui'
import { defineCopy, formatNumber, useLocale } from '../core/i18n.ts'
import { VisibleText } from './VisibleText.tsx'
import { DEFER_WORK_STEPS, TranscriptHydrationContext } from './transcriptHydration.ts'

const COPY = defineCopy(
  {
    complete: '，已完成',
    active: '，进行中',
    unfinished: '，未完成',
    pending: '，待开始',
    skipped: '，已跳过',
    failed: '，失败',
    failedWord: '失败',
    earlier: (count: number) => `查看前面的 ${formatNumber(count)} 步`,
    later: (count: number) => `查看后面的 ${formatNumber(count)} 步`,
    showAll: (count: number) => `显示全部 ${formatNumber(count)} 步`,
    collapse: '收起更多步骤',
  },
  {
    complete: ', done',
    active: ', in progress',
    unfinished: ', unfinished',
    pending: ', not started',
    skipped: ', skipped',
    failed: ', failed',
    failedWord: 'Failed',
    earlier: (count: number) => (count === 1 ? 'Show previous step' : `Show previous ${formatNumber(count)} steps`),
    later: (count: number) => (count === 1 ? 'Show next step' : `Show next ${formatNumber(count)} steps`),
    showAll: (count: number) => `Show all ${formatNumber(count)} steps`,
    collapse: 'Show fewer steps',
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
  const { forceMount } = useContext(TranscriptHydrationContext)
  const [expanded, setExpanded] = useState({ before: 0, after: 0 })
  const firstActiveIndex = plan.findIndex(entry => entry.status === 'in_progress')
  // Keep the same batch while progress advances within it. Searching needs every step in the DOM, even in folded turns.
  const focus =
    firstActiveIndex >= 0
      ? firstActiveIndex
      : Math.max(
          0,
          plan.findIndex(entry => entry.status === 'failed'),
        )
  const batch = Math.min(Math.floor(focus / DEFER_WORK_STEPS) * DEFER_WORK_STEPS, Math.max(0, plan.length - DEFER_WORK_STEPS))
  const from = forceMount ? 0 : Math.max(0, batch - expanded.before)
  const to = forceMount ? plan.length : Math.min(plan.length, batch + DEFER_WORK_STEPS + expanded.after)
  const hidden = from + plan.length - to
  return (
    <>
      {from > 0 && hidden > DEFER_WORK_STEPS && (
        <Button size="xs" variant="ghost" onClick={() => setExpanded({ ...expanded, before: expanded.before + DEFER_WORK_STEPS })}>
          {COPY.earlier(Math.min(from, DEFER_WORK_STEPS))}
        </Button>
      )}
      {!forceMount && plan.length > DEFER_WORK_STEPS && (
        <Button
          size="xs"
          variant="ghost"
          onClick={() => setExpanded(hidden ? { before: Infinity, after: Infinity } : { before: 0, after: 0 })}>
          {hidden ? COPY.showAll(plan.length) : COPY.collapse}
        </Button>
      )}
      <ol className={active ? 'plan-list' : 'plan-list is-settled'}>
        {(hidden ? plan.slice(from, to) : plan).map((entry, offset) => {
          const index = from + offset
          const meta = stepNote(entry, active && index === firstActiveIndex ? activity : undefined)
          const glyphState = entry.status === 'in_progress' && !active ? 'unfinished' : entry.status
          return (
            <li
              key={index}
              className={`plan-entry plan-${entry.status}`}
              data-lock={entry.status === 'failed' ? '' : undefined}
              aria-setsize={hidden ? plan.length : undefined}
              aria-posinset={hidden ? index + 1 : undefined}>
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
      {to < plan.length && hidden > DEFER_WORK_STEPS && (
        <Button size="xs" variant="ghost" onClick={() => setExpanded({ ...expanded, after: expanded.after + DEFER_WORK_STEPS })}>
          {COPY.later(Math.min(plan.length - to, DEFER_WORK_STEPS))}
        </Button>
      )}
    </>
  )
}

export function planProgress(plan: PlanEntry[]) {
  const done = plan.reduce((count, entry) => count + (entry.status === 'completed' ? 1 : 0), 0)
  return { done, total: plan.length }
}

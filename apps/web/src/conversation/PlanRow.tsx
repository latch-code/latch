import { memo, useState } from 'react'
import { ListChecks } from 'lucide-react'
import type { PlanEntry } from '@latch-code/protocol'
import { ChevronRightGlyph, Collapse, ICON_STROKE } from '@latch-code/ui'
import { PlanList, planProgress } from '../components/PlanCard.tsx'
import { defineCopy, useLocale } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    plan: '计划',
  },
  {
    plan: 'Plan',
  },
)

interface PlanRowProps {
  plan: PlanEntry[]
  active: boolean
  defaultOpen?: boolean
  activity?: string | undefined
}

function samePlanRowProps(left: PlanRowProps, right: PlanRowProps): boolean {
  return left.plan === right.plan && left.active === right.active && left.activity === right.activity
}

/**
 * The agent's checklist card inside a turn: opens by default when mounted as the active or latest turn and folds to
 * its summary header when mounted as an earlier turn. Keeps its mounted open state when a subsequent turn arrives so
 * the transcript does not jump above the new prompt.
 */
export const PlanRow = memo(function PlanRow({ plan, active, defaultOpen = true, activity }: PlanRowProps) {
  useLocale()
  const [open, setOpen] = useState(defaultOpen)
  const { done, total } = planProgress(plan)
  return (
    <section className="plan-card" data-open={open ? '' : undefined} aria-label={COPY.plan}>
      <button
        type="button"
        className="plan-card-head"
        aria-expanded={open}
        onClick={() => {
          setOpen(shown => !shown)
        }}>
        <span className="plan-card-glyph" aria-hidden="true">
          <ListChecks size={14} nonScalingStroke strokeWidth={ICON_STROKE[14]} />
        </span>
        <span className="plan-card-title">{COPY.plan}</span>
        <span className="plan-card-count">
          {done}/{total}
        </span>
        <ChevronRightGlyph className="process-chevron" size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} aria-hidden="true" />
      </button>
      <Collapse
        open={open}
        onReveal={() => {
          setOpen(true)
        }}>
        <div className="plan-card-body">
          <PlanList plan={plan} active={active} activity={activity} />
        </div>
      </Collapse>
    </section>
  )
}, samePlanRowProps)

import { useEffect, useState } from 'react'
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

/**
 * The agent's checklist card inside a turn: open by default on the active or latest turn so every step and live
 * subagent/tool activity under the step in progress stays in view; folded to its summary header on earlier turns.
 */
export function PlanRow({
  plan,
  active,
  defaultOpen = true,
  activity,
}: {
  plan: PlanEntry[]
  active: boolean
  defaultOpen?: boolean
  activity?: string | undefined
}) {
  useLocale()
  const [choice, setChoice] = useState<boolean>()
  useEffect(() => {
    if (active) setChoice(undefined)
  }, [active])
  const open = choice ?? defaultOpen
  const { done, total } = planProgress(plan)
  return (
    <section className="plan-card" data-open={open ? '' : undefined} aria-label={COPY.plan}>
      <button
        type="button"
        className="plan-card-head"
        aria-expanded={open}
        onClick={() => {
          setChoice(!open)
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
          setChoice(true)
        }}>
        <div className="plan-card-body">
          <PlanList plan={plan} active={active} activity={activity} />
        </div>
      </Collapse>
    </section>
  )
}

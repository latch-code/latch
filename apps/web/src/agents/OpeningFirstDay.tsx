import { useId, useState } from 'react'
import { Button, CircleCheckGlyph, Collapse, FoldHeader, Icon } from '@latch-code/ui'
import { defineCopy } from '../core/i18n.ts'
import { firstStepsTitle, type FirstStep, type ReachRow } from './opening.ts'

const COPY = defineCopy(
  {
    reach: '它会这样来找你',
    stepDone: '已完成',
    hideSteps: '收起',
  },
  {
    reach: 'How it reaches you',
    stepDone: 'Done',
    hideSteps: 'Hide',
  },
)

/**
 * 它会这样来找你: where an Agent's news lands, as a few quiet rows. One line on a phone until it is opened, so the input
 * stays in view.
 */
export function OpeningReach({ rows, folded }: { rows: readonly ReachRow[]; folded: boolean }) {
  const [open, setOpen] = useState(!folded)
  return (
    <div className="agent-opening-reach" data-opening-reach="">
      <FoldHeader open={open} onOpenChange={setOpen}>
        {COPY.reach}
      </FoldHeader>
      <Collapse open={open} lazy>
        <dl className="agent-opening-reach-rows">
          {rows.map(row => (
            <div key={row.id} className="agent-opening-reach-row" data-reach={row.id}>
              <dt>{row.when}</dt>
              <dd>{row.where}</dd>
            </div>
          ))}
        </dl>
      </Collapse>
    </div>
  )
}

/**
 * 上手三步: what to do with a new Agent, each a quiet way to the place where it is done. A step the snapshot can tell
 * about shows whether it is done; the list goes with 收起, and with the opening once the first message is sent.
 */
export function OpeningSteps({
  steps,
  disabled,
  onStep,
  onHide,
}: {
  steps: readonly FirstStep[]
  disabled: boolean
  onStep: (id: FirstStep['id']) => void
  onHide: () => void
}) {
  const title = useId()
  return (
    <div className="agent-opening-steps" role="group" aria-labelledby={title} data-opening-steps="">
      <div className="agent-opening-steps-head">
        <h3 id={title}>{firstStepsTitle(steps.length)}</h3>
        <Button size="xs" variant="ghost" onClick={onHide}>
          {COPY.hideSteps}
        </Button>
      </div>
      <ol className="agent-opening-steps-list">
        {steps.map((step, index) => (
          <li key={step.id}>
            <Button
              size="sm"
              variant="ghost"
              className="agent-opening-step"
              data-step={step.id}
              data-done={step.done ? '' : undefined}
              disabled={disabled && step.id === 'first-task'}
              onClick={() => {
                onStep(step.id)
              }}>
              <span className="agent-opening-step-mark" aria-hidden="true">
                {step.done ? <Icon icon={CircleCheckGlyph} size={16} /> : index + 1}
              </span>
              <span className="agent-opening-step-label">{step.label}</span>
              {step.done && <span className="agent-opening-step-state">{COPY.stepDone}</span>}
            </Button>
          </li>
        ))}
      </ol>
    </div>
  )
}

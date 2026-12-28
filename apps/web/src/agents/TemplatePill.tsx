import type { Ref } from 'react'
import { ChevronRightGlyph, Icon, Tooltip } from '@latch-code/ui'
import { AgentAvatar } from './AgentAvatar.tsx'
import { templateAvatar, templateBadges, type AgentTemplate } from './templates.ts'

/** How many templates stand in the open where a first Agent is offered; the creation page lists every one. */
export const STARTER_TEMPLATES = 5

/**
 * A template named by its first task, in a `.agents-onboard-pills` list. Choosing one opens the creation page filled in:
 * nothing is created here, and no work starts before the person sends a message.
 */
export function TemplatePill({
  template,
  disabled,
  onPick,
  buttonRef,
}: {
  template: AgentTemplate
  disabled: boolean
  onPick: (id: AgentTemplate['id']) => void
  buttonRef?: Ref<HTMLButtonElement> | undefined
}) {
  const badges = templateBadges(template)
  const tip = badges.length ? `${template.tagline}（${badges.join(' · ')}）` : template.tagline
  return (
    <li>
      <Tooltip content={tip} describe={false}>
        <button
          type="button"
          className="agents-onboard-pill"
          ref={buttonRef}
          data-onboard-template={template.id}
          disabled={disabled}
          onClick={() => onPick(template.id)}>
          <AgentAvatar avatar={templateAvatar(template)} size={36} still />
          <span className="agents-onboard-example">{template.firstStepLabel}</span>
          <span className="agents-onboard-role">{template.name}</span>
          <Icon icon={ChevronRightGlyph} size={14} />
        </button>
      </Tooltip>
    </li>
  )
}

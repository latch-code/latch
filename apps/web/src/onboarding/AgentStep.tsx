import { Button, InlineNotice, PlusGlyph } from '@latch-code/ui'
import { unreachableWords } from '../agents/connection.ts'
import { helperCandidates } from '../agents/helpers.ts'
import { STARTER_TEMPLATES, TemplatePill } from '../agents/TemplatePill.tsx'
import { agentTemplates, type AgentTemplate } from '../agents/templates.ts'
import { defineCopy, useLocale } from '../core/i18n.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'

const COPY = defineCopy(
  {
    title: '第一位 Agent',
    lead: 'Agent 是你的同事：可以跟它对话，也可以把活派给它。想先交给它什么事？点一件，内容都能改，确认后才创建。',
    templates: '选择角色模板',
    blank: '从空白开始',
    noHarness: '还没有能运行 Agent 的 Harness',
    chooseHarness: '回到第 1 步',
  },
  {
    title: 'Your first Agent',
    lead: 'An Agent is a coworker: chat with it, or hand it work. What should it take on first? Pick one; you can edit everything, and nothing is created until you confirm.',
    templates: 'Choose a role template',
    blank: 'Start from scratch',
    noHarness: 'No Harness here can run an Agent yet',
    chooseHarness: 'Back to step 1',
  },
)

type StepShell = Pick<ShellState, 'catalog' | 'connection' | 'snapshot'>

/** Why no Agent can be created from the flow now: the Host is out of reach, or no Harness on it can run one. */
export function agentStepBlock(shell: StepShell): string | undefined {
  const unreachable = unreachableWords(shell.connection, shell.snapshot.hostName)
  return unreachable ?? (helperCandidates(shell.catalog).ready.length === 0 ? COPY.noHarness : undefined)
}

/**
 * The last step, only while this device may create an Agent and there is none (`offersFirstAgent`): the empty state's
 * starters. A pick closes the flow and opens the creation page filled in; nothing is created or sent from here. The
 * flow's own primary button does the same, with the starter that has the keyboard (`onHighlight`), else blank.
 */
export function AgentStep({
  shell,
  onPick,
  onHighlight,
  onHarness,
}: {
  shell: StepShell
  onPick: (template?: AgentTemplate['id']) => void
  onHighlight: (template: AgentTemplate['id'] | undefined) => void
  onHarness: () => void
}) {
  useLocale()
  const unreachable = unreachableWords(shell.connection, shell.snapshot.hostName)
  const disabled = agentStepBlock(shell) !== undefined
  const starters = agentTemplates().slice(0, STARTER_TEMPLATES)
  return (
    <>
      <h1 className="onboarding-title">{COPY.title}</h1>
      <p className="onboarding-lead">{COPY.lead}</p>
      {unreachable ? (
        <InlineNotice tone="warn">{unreachable}</InlineNotice>
      ) : (
        disabled && (
          <InlineNotice
            tone="warn"
            action={
              <Button size="xs" onClick={onHarness}>
                {COPY.chooseHarness}
              </Button>
            }>
            {COPY.noHarness}
          </InlineNotice>
        )
      )}
      <div
        className="agents-onboard-templates onboarding-agents"
        role="group"
        aria-label={COPY.templates}
        onFocus={({ target }) => {
          const id = target.closest<HTMLElement>('[data-onboard-template]')?.dataset.onboardTemplate
          onHighlight(starters.find(template => template.id === id)?.id)
        }}
        onBlur={() => onHighlight(undefined)}>
        <ul className="agents-onboard-pills">
          {starters.map(template => (
            <TemplatePill key={template.id} template={template} disabled={disabled} onPick={onPick} />
          ))}
        </ul>
        <Button variant="ghost" className="onboarding-blank" icon={PlusGlyph} disabled={disabled} onClick={() => onPick()}>
          {COPY.blank}
        </Button>
      </div>
    </>
  )
}

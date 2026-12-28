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

/**
 * The last step, only while this device may create an Agent and there is none (`offersFirstAgent`): the empty state's
 * starters. A pick closes the flow and opens the creation page filled in; nothing is created or sent from here.
 */
export function AgentStep({
  shell,
  onPick,
  onHarness,
}: {
  shell: Pick<ShellState, 'catalog' | 'connection' | 'snapshot'>
  onPick: (template?: AgentTemplate['id']) => void
  onHarness: () => void
}) {
  useLocale()
  const unreachable = unreachableWords(shell.connection, shell.snapshot.hostName)
  const noHarness = helperCandidates(shell.catalog).ready.length === 0
  const disabled = unreachable !== undefined || noHarness
  return (
    <>
      <h1 className="onboarding-title">{COPY.title}</h1>
      <p className="onboarding-lead">{COPY.lead}</p>
      {unreachable ? (
        <InlineNotice tone="warn">{unreachable}</InlineNotice>
      ) : (
        noHarness && (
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
      <div className="agents-onboard-templates onboarding-agents" role="group" aria-label={COPY.templates}>
        <ul className="agents-onboard-pills">
          {agentTemplates()
            .slice(0, STARTER_TEMPLATES)
            .map(template => (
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

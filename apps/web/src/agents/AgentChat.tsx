import { appendCodeQuestion } from '../core/draftHandoff.ts'
import { useCallback, useEffect, useLayoutEffect, useState } from 'react'

import { promptInputOf } from '../composer/PromptEditor.tsx'
import { GENERAL_AGENT_ID } from '@latch-code/protocol'
import { Button, EmptyState, IconButton, ChevronLeftGlyph } from '@latch-code/ui'
import { defineCopy } from '../core/i18n.ts'
import { hostNow } from '../core/hostClock.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { AgentWorkDestination } from './AgentWorkComputer.tsx'
import { AgentMentionHistory } from './AgentMentions.tsx'
import { AgentAvatar } from './AgentAvatar.tsx'
import { personalChat } from './chat.ts'
import { helperAbilities } from './helpers.ts'
import { fillDraft, openingActions, type OpeningAction } from './opening.ts'
import { ProfileSlot } from './AgentProfile.tsx'
import { takeDelegateFocus } from './delegateFocus.ts'
import { NewTopic } from './NewTopic.tsx'
import { agentHarnesses, readsAgents } from './model.ts'
import { LockedAgents } from './parts.tsx'
import { ProjectQuestion } from './ProjectWork.tsx'
import { projectQueryAvailable, recentProjectQuestion } from './projectWork.ts'
import { AGENT_SPACE_COPY } from './spaceCopy.ts'
import { TopicFrame } from './TopicFrame.tsx'
import { ResultStack } from './TopicResults.tsx'
import { useWaitingResults } from './useAgentData.ts'
import { useAgentWrites } from './useAgentWrites.ts'

const COPY = defineCopy(
  {
    opening: (name: string) => `${name}的开场`,
    suggestions: '可以这样开始',
    missing: '找不到这个 Agent',
    maybeDeleted: '它可能已在别处删除。',
    backList: '回到列表',
  },
  {
    opening: (name: string) => `Start with ${name}`,
    suggestions: 'Suggestions to get started',
    missing: 'Agent not found',
    maybeDeleted: 'It may have been deleted elsewhere.',
    backList: 'Back to list',
  },
)

/** The three things `owner` offers before its first message, from what it can really do here. */
export function agentOpening(shell: Pick<ShellState, 'snapshot' | 'catalog'>, owner: string): OpeningAction[] {
  const { snapshot, catalog } = shell
  const general = owner === GENERAL_AGENT_ID
  const agent = general ? undefined : snapshot.customAgents?.find(item => item.id === owner)
  const harnessId = general ? (snapshot.generalAgent?.harnessId ?? 'standard') : (agent?.harnessId ?? 'standard')
  const harness = agentHarnesses(catalog ?? undefined).find(item => item.id === harnessId)
  const schedules = snapshot.automations?.filter(item => (general ? !item.customAgentId : item.customAgentId === owner)) ?? []
  const project = agent?.defaultProjectId ? catalog?.workspaces.find(item => item.id === agent.defaultProjectId)?.name : undefined
  return openingActions({
    general,
    description: agent?.description,
    abilities: harness ? helperAbilities(catalog ?? undefined, harness) : [],
    mode: agent?.mode ?? 'agent',
    schedules,
    canAutomate: catalog?.features?.automations === true && (general || agent?.canAutomate === true),
    project,
    projectProgress: recentProjectQuestion(snapshot, owner, agent, hostNow()),
  })
}

/**
 * The Agent speaks first: its face, turned to the person, and three things to ask that it can really do here (its name
 * and line are in the header above). Fixed, no model call; a click fills the input and sends nothing.
 */
function Opening({
  shell,
  owner,
  name,
  disabled,
  onFill,
}: {
  shell: ShellState
  owner: string
  name: string
  disabled: boolean
  onFill: (text: string) => void
}) {
  const general = owner === GENERAL_AGENT_ID
  const agent = general ? undefined : shell.snapshot.customAgents?.find(item => item.id === owner)
  const actions = agentOpening(shell, owner)
  return (
    <section className="agent-opening" aria-label={COPY.opening(name)}>
      {/* The header right above says who it is and what it is for; here it only turns to the person. */}
      <AgentAvatar avatar={agent?.avatar ?? 'general'} size={40} />
      <div className="agent-opening-actions" role="group" aria-label={COPY.suggestions}>
        {actions.map(action => (
          <Button
            key={action.id}
            size="sm"
            className="agent-opening-action"
            data-opening={action.id}
            disabled={disabled}
            onClick={() => {
              onFill(action.text)
            }}>
            {action.label}
          </Button>
        ))}
      </div>
    </section>
  )
}

/**
 * An Agent before its first message. The header holds its identity and opens its profile.
 */
export function AgentChat({ shell, owner, onBack }: { shell: ShellState; owner: string; onBack: () => void }) {
  const { snapshot, phone, connection } = shell
  const offline = connection === 'offline'
  const general = owner === GENERAL_AGENT_ID
  const agent = general ? undefined : snapshot.customAgents?.find(item => item.id === owner)
  const confirming = !general && snapshot.customAgents === undefined
  const missing = !general && !confirming && agent === undefined
  const name = general ? AGENT_SPACE_COPY.general : (agent?.name ?? '')
  const locked = !readsAgents(snapshot)
  // Results of its schedules while it has no topic: they stay here, and the next topic keeps them.
  const { read: waitingRead } = useWaitingResults(snapshot, locked ? null : owner)
  const waiting = 'value' in waitingRead && waitingRead.value ? waitingRead.value.results : []
  const refreshShell = shell.refresh
  const writes = useAgentWrites(useCallback(() => void refreshShell(), [refreshShell]))
  // The overview shortcut asked for the input: it takes the keys once it is drawn.
  useEffect(() => {
    requestAnimationFrame(() => {
      takeDelegateFocus()
    })
  })
  const frame = !locked && !missing && <TopicFrame shell={shell} owner={owner} current={null} />
  const draftState = useState(() => shell.firstChatDrafts.read(owner, !locked))
  const [draft] = draftState
  useLayoutEffect(() => {
    if (!locked && shell.access.scopes.has('run')) shell.firstChatDrafts.save(owner, draft, true)
  }, [shell.firstChatDrafts, shell.access.scopes, owner, draft, locked])
  const [, setDraft] = draftState
  const chat = personalChat(snapshot, owner)
  const pendingHere = shell.delegation.pending?.customAgentId === owner
  // Only while nothing has been said: a first message on its way, or another device's chat, has no opening.
  const mentions = shell.agentMentions.source === owner ? shell.agentMentions : undefined
  const hasMentions = !!(mentions?.rows.length || mentions?.readError)
  const opening = !hasMentions && !locked && !missing && !confirming && !agent?.workComputer && chat?.state === 'empty' && !pendingHere
  const fill = useCallback(
    (text: string, fromCode?: boolean) => {
      setDraft(previous => (fromCode ? appendCodeQuestion(previous, text) : fillDraft(previous, text)))
      requestAnimationFrame(() => {
        const input = promptInputOf(document.querySelector('.agent-chat-composer .composer-input'))
        if (!input) return
        input.focus({ preventScroll: true })
        input.setSelectionRange(input.value.length, input.value.length)
      })
    },
    [setDraft],
  )
  const seed = shell.agentDraftSeed?.owner === owner ? shell.agentDraftSeed : undefined
  useEffect(() => {
    if (!seed || locked || missing || confirming) return
    fill(seed.text, seed.fromCode)
    shell.consumeAgentDraftSeed(owner)
  }, [seed, locked, missing, confirming, fill, owner, shell.consumeAgentDraftSeed])
  const queryProjects = projectQueryAvailable(snapshot, owner, undefined, agent) ? shell.projectWorkIndex?.projects : undefined
  return (
    <div className="agent-chat" data-profile={shell.profileShown && !phone ? '' : undefined}>
      <div className="agent-chat-main">
        <header className="topbar topbar-frame" data-phone={phone ? '' : undefined}>
          {phone && <IconButton size="lg" className="topbar-back" label={AGENT_SPACE_COPY.back} icon={ChevronLeftGlyph} onClick={onBack} />}
          {frame}
        </header>
        {(locked || missing || confirming || waiting.length > 0 || opening || hasMentions) && (
          <div className="agent-chat-body">
            {mentions && <AgentMentionHistory mentions={mentions} snapshot={snapshot} open={shell.openMentionTarget} />}
            {opening && (
              <Opening
                shell={shell}
                owner={owner}
                name={name}
                disabled={!shell.access.scopes.has('run') || shell.delegation.sending}
                onFill={fill}
              />
            )}
            {locked ? (
              <LockedAgents />
            ) : missing ? (
              <EmptyState title={COPY.missing} description={COPY.maybeDeleted} action={<Button onClick={onBack}>{COPY.backList}</Button>} />
            ) : confirming ? (
              <EmptyState title={AGENT_SPACE_COPY.confirming} />
            ) : waiting.length > 0 ? (
              <ResultStack shell={shell} owner={owner} results={waiting} writes={writes} className="agent-chat-results" />
            ) : null}
          </div>
        )}
        {!locked && !missing && !confirming && (
          <div className="agent-chat-composer">
            {queryProjects && chat?.state === 'empty' && shell.access.scopes.has('run') && (
              <ProjectQuestion
                projects={queryProjects}
                picked={shell.projectWorkSelection.projectId}
                recipientName={name}
                disabled={connection !== 'connected' || shell.delegation.sending || !!shell.delegation.pending}
                onAsk={projectId => shell.askAgentAboutProject(owner, projectId)}
              />
            )}
            {agent?.workComputer && !pendingHere ? (
              <AgentWorkDestination owner={owner} target={agent.workComputer} />
            ) : (
              <NewTopic key={owner} shell={shell} owner={owner} agent={agent} name={name} offline={offline} draftState={draftState} />
            )}
          </div>
        )}
      </div>
      {!phone && shell.profileShown && (
        <aside className="agent-chat-profile">
          <ProfileSlot owner={owner} />
        </aside>
      )}
    </div>
  )
}

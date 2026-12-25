import { appendCodeQuestion } from '../core/draftHandoff.ts'
import { useCallback, useEffect, useLayoutEffect, useState } from 'react'

import { promptInputOf } from '../composer/PromptEditor.tsx'
import { SendingMessage } from '../components/SendingMessage.tsx'
import type { SendingMessage as SendingView } from '../core/sendingMessage.ts'
import { Button, EmptyState, IconButton, ChevronLeftGlyph } from '@latch-code/ui'
import { defineCopy } from '../core/i18n.ts'
import { hostNow } from '../core/hostClock.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { AgentWorkDestination } from './AgentWorkComputer.tsx'
import { AgentMentionHistory, EarlierMentions } from './AgentMentions.tsx'
import { AgentAvatar } from './AgentAvatar.tsx'
import { personalChat } from './chat.ts'
import { helperAbilities } from './helpers.ts'
import { fillDraft, firstSteps, openingActions, reachRows, type FirstStep, type OpeningAction } from './opening.ts'
import { OpeningReach, OpeningSteps } from './OpeningFirstDay.tsx'
import { AgentProfileAside } from './ProfileSlot.tsx'
import { takeDelegateFocus } from './delegateFocus.ts'
import { NewTopic } from './NewTopic.tsx'
import { agentHarnesses, findAgent, readsAgents } from './model.ts'
import { LockedAgents } from './parts.tsx'
import { ProjectQuestion } from './ProjectWork.tsx'
import { projectQueryAvailable, recentProjectQuestion } from './projectWork.ts'
import { AGENT_SPACE_COPY } from './spaceCopy.ts'
import { templateForDuty } from './templates.ts'
import { TopicFrame } from './TopicFrame.tsx'
import { ResultStack } from './TopicResults.tsx'
import { useWaitingResults } from './useAgentData.ts'
import { useAgentWrites } from './useAgentWrites.ts'
import { unreachableWords } from './connection.ts'

const COPY = defineCopy(
  {
    opening: (name: string) => `${name}的开场`,
    suggestions: '可以这样开始',
    missing: '找不到这个 Agent',
    maybeDeleted: '它可能已在别处删除。',
    backList: '回到列表',
    capCode: '代码派发',
    capGitHub: 'GitHub',
    capWeb: '联网搜索',
    configureCaps: '开启代码派发或 GitHub',
    usePreset: (presetName: string) => `按「${presetName}」派队`,
    usePresetDraft: (presetName: string) => `请按团队编制「${presetName}」推进以下任务：`,
  },
  {
    opening: (name: string) => `Start with ${name}`,
    suggestions: 'Suggestions to get started',
    missing: 'Agent not found',
    maybeDeleted: 'It may have been deleted elsewhere.',
    backList: 'Back to list',
    capCode: 'Code tasks',
    capGitHub: 'GitHub',
    capWeb: 'Web search',
    configureCaps: 'Enable code sessions or GitHub',
    usePreset: (presetName: string) => `Dispatch “${presetName}”`,
    usePresetDraft: (presetName: string) => `Dispatch team preset “${presetName}” for this goal: `,
  },
)

/** The three things `owner` offers before its first message, from what it can really do here. */
export function agentOpening(shell: Pick<ShellState, 'api' | 'snapshot' | 'catalog'>, owner: string): OpeningAction[] {
  const { api, snapshot, catalog } = shell
  const agent = findAgent(snapshot, owner)
  const harness = agentHarnesses(catalog ?? undefined).find(item => item.id === (agent?.harnessId ?? 'standard'))
  const schedules = snapshot.automations?.filter(item => item.customAgentId === owner) ?? []
  const project = agent?.defaultProjectId ? catalog?.workspaces.find(item => item.id === agent.defaultProjectId)?.name : undefined
  const template = templateForDuty(agent?.description)
  return openingActions({
    description: agent?.description,
    abilities: harness ? helperAbilities(catalog ?? undefined, harness) : [],
    mode: agent?.mode ?? 'agent',
    schedules,
    canAutomate: catalog?.features?.automations === true && agent?.canAutomate === true,
    project,
    projectProgress: recentProjectQuestion(snapshot, owner, agent, hostNow(api)),
    canDispatchCode: Boolean(agent?.canDispatchCode),
    canUseGitHub: Boolean(agent?.canUseGitHub),
    canSearchWeb: Boolean(agent?.canSearchWeb),
    firstStep: template && { label: template.firstStepLabel, text: template.firstStepPrompt },
  })
}

/** The Agents whose 上手 list was put away. Kept for this page load only: no preference is saved per Agent. */
const stepsHidden = new Set<string>()

/**
 * The Agent speaks first: its face, turned to the person, and three things to ask that it can really do here (its name
 * and line are in the header above). Fixed, no model call; a click fills the input and sends nothing. Under them, for
 * this first day only: where its news will land, and the few steps that get it going.
 */
function Opening({
  shell,
  owner,
  name,
  disabled,
  onFill,
  onWrite,
}: {
  shell: ShellState
  owner: string
  name: string
  disabled: boolean
  onFill: (text: string) => void
  onWrite: () => void
}) {
  const { snapshot, catalog } = shell
  const agent = findAgent(snapshot, owner)
  const actions = agentOpening(shell, owner)
  const [hidden, setHidden] = useState(() => stepsHidden.has(owner))
  const canRun = shell.access.scopes.has('run')
  const canAutomate = catalog?.features?.automations === true && agent?.canAutomate === true
  const reach = reachRows({ canAutomate, canDispatchCode: Boolean(agent?.canDispatchCode) })
  const steps = hidden
    ? []
    : firstSteps({
        canConnect: shell.canBrowseMarketplace || shell.access.admin,
        canSchedule: canAutomate && canRun,
        scheduled: snapshot.automations?.some(item => item.customAgentId === owner) === true,
      })
  const step = (id: FirstStep['id']) => {
    if (id === 'connect') {
      if (shell.canBrowseMarketplace) shell.openMarketplace()
      else shell.openSettings('plugins')
    } else if (id === 'schedule') shell.openProfile(owner, 'schedules')
    else onWrite()
  }
  const presetActions =
    agent?.canDispatchCode && snapshot.teamPresets?.length
      ? snapshot.teamPresets.slice(0, 2).map(preset => ({
          id: `preset:${preset.id}`,
          label: COPY.usePreset(preset.name),
          text: COPY.usePresetDraft(preset.name),
        }))
      : []
  const caps = [
    ...(agent?.canDispatchCode ? [COPY.capCode] : []),
    ...(agent?.canConsultAgents ? [AGENT_SPACE_COPY.consult] : []),
    ...(agent?.canUseGitHub ? [COPY.capGitHub] : []),
    ...(agent?.canSearchWeb ? [COPY.capWeb] : []),
  ]
  const canConfigure = Boolean(agent && !agent.workComputer && canRun && !disabled)
  return (
    <section className="agent-opening" aria-label={COPY.opening(name)}>
      {/* The header right above says who it is and what it is for; here it only turns to the person. */}
      <AgentAvatar avatar={agent?.avatar ?? 'unknown'} size={40} />
      {caps.length > 0 ? (
        <ul className="agent-opening-caps" aria-label={COPY.opening(name)}>
          {caps.map(item => (
            <li key={item} className="agent-wb-cap">
              {item}
            </li>
          ))}
        </ul>
      ) : canConfigure && agent?.mode === 'agent' ? (
        <Button size="xs" variant="ghost" className="agent-opening-configure" onClick={() => shell.openProfile(owner, 'settings')}>
          {COPY.configureCaps}
        </Button>
      ) : null}
      <div className="agent-opening-actions" role="group" aria-label={COPY.suggestions}>
        {[...actions, ...presetActions].map(action => (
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
      <OpeningReach rows={reach} folded={shell.phone} />
      {steps.length > 0 && (
        <OpeningSteps
          steps={steps}
          disabled={disabled}
          onStep={step}
          onHide={() => {
            stepsHidden.add(owner)
            setHidden(true)
          }}
        />
      )}
    </section>
  )
}

/**
 * An Agent before its first message. The header holds its identity and opens its profile.
 */
export function AgentChat({ shell, owner, onBack }: { shell: ShellState; owner: string; onBack: () => void }) {
  const { snapshot, phone, connection } = shell
  // Reconnecting is no better than offline for a write: say which it is.
  const unreachable = unreachableWords(connection, snapshot.hostName)
  const offline = unreachable !== undefined
  const agent = findAgent(snapshot, owner)
  const confirming = snapshot.customAgents === undefined
  const missing = !confirming && agent === undefined
  const name = agent?.name ?? ''
  const locked = !readsAgents(snapshot)
  // Results of its schedules while it has no topic: they stay here, and the next topic keeps them.
  const { read: waitingRead } = useWaitingResults(snapshot, locked ? null : owner)
  const waiting = 'value' in waitingRead && waitingRead.value ? waitingRead.value.results : []
  const refreshShell = shell.refresh
  const writes = useAgentWrites(useCallback(() => void refreshShell(), [refreshShell]))
  // The overview shortcut asked for the input: it takes the keys once this Agent's view mounts.
  useEffect(() => {
    const id = requestAnimationFrame(() => {
      takeDelegateFocus()
    })
    return () => cancelAnimationFrame(id)
  }, [owner])
  const frame = !locked && !missing && <TopicFrame shell={shell} owner={owner} current={null} />
  const draftState = useState(() => shell.firstChatDrafts.read(owner, !locked))
  const [draft] = draftState
  useLayoutEffect(() => {
    if (!locked && shell.access.scopes.has('run')) shell.firstChatDrafts.save(owner, draft, true)
  }, [shell.firstChatDrafts, shell.access.scopes, owner, draft, locked])
  const [, setDraft] = draftState
  const chat = personalChat(snapshot, owner)
  const pendingSubmission = shell.delegation.pendingFor(owner)
  const outgoingSubmission = shell.delegation.outgoingFor(owner)
  const pendingHere = pendingSubmission !== null
  const sendingHere = shell.delegation.sendingFor(owner)
  const sendingView: SendingView | null = outgoingSubmission
    ? { sessionId: null, submission: outgoingSubmission.submission, state: 'sending', startedAt: outgoingSubmission.startedAt }
    : pendingSubmission
      ? { sessionId: null, submission: pendingSubmission, state: 'unknown', startedAt: 0 }
      : null
  // Only while nothing has been said: a first message on its way, or another device's chat, has no opening.
  const mentions = shell.agentMentions.source === owner ? shell.agentMentions : undefined
  const hasMentions = !!(mentions?.rows.length || mentions?.readError || mentions?.before)
  const opening =
    !hasMentions && !locked && !missing && !confirming && !agent?.workComputer && chat?.state === 'empty' && !pendingHere && !sendingHere
  /** Puts the caret at the end of the input, once what was just filled in is drawn. */
  const [writeTick, setWriteTick] = useState(0)
  const write = useCallback(() => {
    setWriteTick(tick => tick + 1)
  }, [])
  useLayoutEffect(() => {
    if (!writeTick) return
    const input = promptInputOf(document.querySelector('.agent-chat-composer .composer-input'))
    if (!input) return
    input.focus({ preventScroll: true })
    input.setSelectionRange(input.value.length, input.value.length)
  }, [writeTick])
  const fill = useCallback(
    (text: string, fromCode?: boolean) => {
      setDraft(previous => (fromCode ? appendCodeQuestion(previous, text) : fillDraft(previous, text)))
      write()
    },
    [setDraft, write],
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
        {(locked || missing || confirming || waiting.length > 0 || opening || hasMentions || sendingView !== null) && (
          <div className="agent-chat-body">
            {mentions && <EarlierMentions mentions={mentions} />}
            {mentions && <AgentMentionHistory mentions={mentions} snapshot={snapshot} open={shell.openMentionTarget} />}
            {opening && (
              <Opening
                key={owner}
                shell={shell}
                owner={owner}
                name={name}
                disabled={!shell.access.scopes.has('run') || sendingHere}
                onFill={fill}
                onWrite={write}
              />
            )}
            {!locked && !missing && !confirming && sendingView && (
              <div className="agent-chat-sending">
                <SendingMessage
                  key={sendingView.submission.requestId}
                  view={sendingView}
                  showUnknown={false}
                  speaker={agent ? { name: agent.name, avatar: agent.avatar ?? 'unknown' } : undefined}
                />
              </div>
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
                disabled={connection !== 'connected' || sendingHere || pendingHere}
                onAsk={projectId => shell.askAgentAboutProject(owner, projectId)}
              />
            )}
            {agent?.workComputer && !pendingHere ? (
              <AgentWorkDestination
                owner={owner}
                target={agent.workComputer}
                onNavigateInline={(hostId, agentId) => shell.navigateComputer(hostId, { kind: 'agent', agentId })}
              />
            ) : (
              <NewTopic
                key={owner}
                shell={shell}
                owner={owner}
                agent={agent}
                name={name}
                offline={offline}
                unreachable={unreachable}
                draftState={draftState}
                pendingInTranscript={sendingView !== null}
              />
            )}
          </div>
        )}
      </div>
      {!phone && shell.profileRetained?.owner === owner && (
        <AgentProfileAside owner={owner} leaving={shell.profileShown?.owner !== owner} />
      )}
    </div>
  )
}

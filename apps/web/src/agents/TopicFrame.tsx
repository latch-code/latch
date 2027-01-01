import { useEffect, useMemo, type ReactNode } from 'react'
import { Button, Count, IconButton, MessageGlyph, OverviewGlyph, SegmentedControl, StatusWord } from '@latch-code/ui'
import { canReviewSessions } from './collaboration/evidence.ts'
import { needsYouCount } from '../core/needsYou.ts'
import { useApi } from '../core/hostScope.tsx'
import { defineCopy } from '../core/i18n.ts'

import { GENERAL_AGENT_ID } from '@latch-code/protocol'
import { useLastConfirmed } from '../components/SessionStatus.tsx'
import { agentPageTab, agentPageTarget, type AgentPageTab } from '../shell/routes.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { AgentFrame } from './AgentFrame.tsx'
import { personalChat } from './chat.ts'
import { draftPermission, permissionView } from '../composer/permission.ts'
import { ConfigFeedback } from '../composer/ThinkingControl.tsx'
import { ACTIVITY_WORDS, agentActivity, agentLiveWord, dutyLine, findAgent, readsAgents, sessionAgent } from './model.ts'
import { ActivityWord, IsolationNote, PermissionNote, Unavailable, WakeSource } from './parts.tsx'
import { helperPermissionBlocked, permissionNote } from './personWords.ts'
import { MODE_COPY } from '../core/securityCopy.ts'
import { draftConfig, withLadderMode, withStartChoices, type ComposerChoice } from '../composerChoice.ts'
import { AGENT_SPACE_COPY } from './spaceCopy.ts'
import { reachesHost, unreachableWords } from './connection.ts'
import { wakeChip } from './wakes.ts'

const COPY = defineCopy(
  {
    deleted: '已删除',
    viewOnly: '这台设备只能查看',
    confirmingOptions: '正在确认对话选项',
    inProfile: (facts: string) => `资料里还有：${facts}`,
    evidence: '本次依据',
    viewSwitch: '视图切换',
    chatTab: '对话',
    homeTab: '主页',
  },
  {
    deleted: 'Deleted',
    viewOnly: 'This device is read only',
    confirmingOptions: 'Confirming chat options',
    inProfile: (facts: string) => `Also in the profile: ${facts}`,
    evidence: 'Sources',
    viewSwitch: 'Switch view',
    chatTab: 'Chat',
    homeTab: 'Home',
  },
)

/**
 * The frame of a conversation with `owner` as the shell draws it, on a topic (`current`) or on a new one (null): the face
 * and name open the profile, 话题 ▾ moves between topics or starts a new one. `actions` follow 话题 (a phone's panel and ⋯).
 */
export function TopicFrame({
  shell,
  owner,
  current,
  title,
  actions,
  viewMode = 'chat',
}: {
  shell: ShellState
  owner: string
  current: string | null
  /** The open topic's title. */
  title?: string | undefined
  actions?: ReactNode
  /** Whether the frame sits over the Agent's chat or its Home workbench. */
  viewMode?: 'chat' | 'home'
}) {
  const api = useApi()
  const { snapshot, connection, phone, access } = shell
  const frozen = useLastConfirmed(connection, snapshot)
  // Opening one of your Agents' chat warms its process, so the first words come sooner. The Host decides whether anything
  // starts (scope, limits, its own chat slot); a refusal or failure changes nothing here.
  const chatSession = personalChat(snapshot, owner)
  const found = findAgent(snapshot, owner)
  const currentChat = current !== null && chatSession?.state === 'ready' && chatSession.sessionId === current
  // The Host warms no kept 通用's chat: its chat carries no Agent of the shape a warm-up binds.
  const warmable =
    owner !== GENERAL_AGENT_ID
    && !!found
    && !found.workComputer
    && currentChat
    && connection === 'connected'
    && snapshot.device.dataScope === 'all'
    && access.scopes.has('run')
  useEffect(() => {
    if (!warmable) return
    void api(`custom-agents/${encodeURIComponent(owner)}/warm`, { method: 'POST', body: {} }).catch(() => undefined)
  }, [api, warmable, owner, current])
  const named = sessionAgent(snapshot, owner === GENERAL_AGENT_ID ? { generalChat: true } : { agent: { customAgentId: owner } })
  const name = named?.name ?? 'Agent'
  const state = useMemo(() => agentActivity(snapshot, found ?? { id: owner, available: false }), [snapshot, found, owner])
  const gone = snapshot.customAgents !== undefined && !found
  // Prefer the open topic's own mode once the Harness has reported it.
  const detail = shell.current
  const configFeedback = current === null ? undefined : shell.configFeedback?.get(current)
  const topicHarness =
    current !== null && detail?.summary.id === current
      ? shell.catalog?.harnesses.find(item => item.id === detail.summary.harnessId)
      : undefined
  const fresh: ComposerChoice | undefined = found
    ? { harnessId: found.harnessId, mode: found.mode, config: found.engineOptions }
    : undefined
  const freshHarness = fresh && shell.catalog?.harnesses.find(item => item.id === fresh.harnessId)
  const topicBusy = current !== null ? (shell.configBusy?.get(current) ?? null) : null
  const topicLocked = !access.scopes.has('run')
    ? COPY.viewOnly
    : !reachesHost(connection)
      ? unreachableWords(connection, snapshot.hostName)
      : topicBusy
        ? COPY.confirmingOptions
        : undefined
  const topicPermission =
    current !== null && topicHarness && detail
      ? permissionView({
          harness: topicHarness,
          mode: detail.summary.mode,
          ...(detail.permission ? { permission: detail.permission } : {}),
          config: withStartChoices(detail.config ?? [], detail.startChoices),
          access,
          ...(topicLocked ? { locked: topicLocked } : {}),
        })
      : undefined
  const topicModeId = topicPermission?.option?.id
  const topicPanel =
    topicPermission?.option && (topicPermission.rows?.length ?? 0) > 1
      ? {
          view: topicPermission,
          onChoose: (value: string) => {
            if (topicPermission.option) void shell.setConfig(topicPermission.option.id, value, { inPlace: true })
          },
          ...(configFeedback && topicModeId !== undefined && configFeedback.configId === topicModeId
            ? { feedback: <ConfigFeedback feedback={configFeedback} onRefresh={shell.refreshConfig} /> }
            : {}),
          onClose: () => {
            if (current !== null) shell.clearConfigFeedback?.(current, [topicModeId])
          },
        }
      : undefined
  const freshPermission =
    freshHarness && fresh
      ? draftPermission(
          freshHarness,
          fresh.mode ?? 'agent',
          withLadderMode(freshHarness, draftConfig(freshHarness, fresh.config)?.config, fresh.config),
          undefined,
          access.scopes,
        )
      : undefined
  const topicStartingWithoutMode =
    current !== null
    && (!detail
      || detail.summary.id !== current
      || ((detail.activity?.phase === 'starting' || detail.activity?.phase === 'tracking')
        && !detail.config?.some(option => option.category === 'mode')))
  const unconfirmedTopicMode =
    current !== null
    && detail?.summary.id === current
    && helperPermissionBlocked(detail, configFeedback?.kind === 'unknown' ? configFeedback.configId : undefined)
  const liveTopicPermission =
    current !== null && topicHarness && detail && shell.active && detail.startChoices?.length
      ? permissionView({
          harness: topicHarness,
          mode: detail.summary.mode,
          ...(detail.permission ? { permission: detail.permission } : {}),
          config: detail.config ?? [],
          access,
          ...(topicLocked ? { locked: topicLocked } : {}),
        })
      : undefined
  const liveNote = liveTopicPermission ? permissionNote(liveTopicPermission, unconfirmedTopicMode) : undefined
  const chosenNote = permissionNote(
    current !== null && !topicStartingWithoutMode ? topicPermission : (freshPermission ?? topicPermission),
    unconfirmedTopicMode,
  )
  const note = liveNote?.tone === 'warn' ? liveNote : chosenNote
  const boundary = (topicHarness ?? freshHarness)?.level === 'L3' ? MODE_COPY.firstStart(name).detail : undefined
  const repair = shell.owner && found && !found.available ? () => shell.openSettings('engines') : undefined
  const word = gone ? (
    <StatusWord tone="neutral" className="agent-activity">
      {COPY.deleted}
    </StatusWord>
  ) : frozen === null && ACTIVITY_WORDS[state] ? (
    <ActivityWord state={state} live={agentLiveWord(snapshot, owner, current)} />
  ) : null
  // One bound to another computer never starts here; the way there stands where its input would be.
  const unavailable =
    !word && found && !found.available && !found.workComputer ? (
      <Unavailable reason={found.unavailableReason} onRepair={repair} />
    ) : undefined
  const canReadProfile = readsAgents(snapshot) && access.scopes.has('view') && !gone
  // In a primary chat the composer owns the permission menu and the external Agent explanation.
  const primaryChat = viewMode === 'chat' && !found?.workComputer && (current === null || currentChat)
  const permission =
    primaryChat && note?.tone !== 'warn' ? null : note ? (
      <PermissionNote {...note} detail={boundary ? `${note.detail} ${boundary}` : note.detail} panel={topicPanel} />
    ) : boundary ? (
      <IsolationNote name={name} panel={topicPanel} />
    ) : topicPanel ? (
      <PermissionNote words={topicPanel.view.label} detail={topicPanel.view.line} tone="neutral" panel={topicPanel} />
    ) : null
  const needsYou = canReadProfile ? needsYouCount(shell.needsYouHere, { agent: owner }) : 0
  const external = current !== null && viewMode === 'chat' && shell.external?.bySession.has(current)
  const activeTab: AgentPageTab =
    viewMode === 'chat'
      ? 'chat'
      : !found?.workComputer && shell.route.entry === 'agents' && agentPageTab(shell.route.myAgent) === 'tasks'
        ? 'tasks'
        : 'home'
  // Nobody pressed for a topic an event started, so at rest that is the header's word where there is room for one beside
  // the title (a phone has a single line). Its link is in the profile, or here for an Agent that has none any more.
  const woken = current !== null && detail?.summary.id === current ? wakeChip(detail.summary.wake) : undefined
  const orphanSource = woken && !canReadProfile ? <WakeSource chip={woken} phone={phone} /> : null
  const started = woken && !orphanSource && !phone && !unavailable ? <StatusWord tone="neutral">{woken.words}</StatusWord> : undefined
  // Quiet facts of the conversation are one press away in the profile, and the way in says which there are. What a person
  // set for the Agent (its schedules, how far it dispatches) is not one of them: that is said where it is chosen.
  const inProfile = canReadProfile
    ? [
        woken?.line,
        viewMode === 'chat' && current !== null && !external && !found?.workComputer && canReviewSessions(snapshot) && COPY.evidence,
      ].filter(Boolean)
    : []
  return (
    <AgentFrame
      name={name}
      duty={found ? dutyLine(found) : undefined}
      avatar={found?.avatar ?? 'unknown'}
      state={frozen !== null && (state === 'running' || state === 'waiting') ? 'idle' : state}
      word={word ?? started}
      unavailable={unavailable}
      note={
        phone && orphanSource ? (
          <>
            {permission}
            {orphanSource}
          </>
        ) : (
          permission
        )
      }
      about={inProfile.length ? COPY.inProfile(inProfile.join(' · ')) : undefined}
      topic={external ? undefined : title}
      phone={phone}
      profileOpen={shell.profileShown !== null}
      onProfile={canReadProfile ? () => shell.toggleProfile(owner) : undefined}
      actions={
        <>
          {external && canReadProfile && !phone && (
            <Button variant="ghost" size="sm" icon={OverviewGlyph} onClick={() => shell.openMyAgent({ id: owner, tab: 'home' })}>
              {COPY.homeTab}
            </Button>
          )}
          {canReadProfile && !phone && !external && (
            <SegmentedControl<AgentPageTab>
              className="agent-view-switch"
              label={COPY.viewSwitch}
              size="sm"
              value={activeTab}
              options={[
                { value: 'chat', label: COPY.chatTab },
                {
                  value: 'home',
                  label: COPY.homeTab,
                  ...(needsYou > 0 && activeTab !== 'home' ? { badge: <Count value={needsYou} tone="warn" /> } : {}),
                },
                // An Agent bound to another computer dispatches from there: its tasks are on that computer's page.
                ...(found?.workComputer ? [] : [{ value: 'tasks' as const, label: AGENT_SPACE_COPY.codeSessions }]),
              ]}
              onValueChange={next => {
                if (next !== activeTab) shell.openMyAgent(agentPageTarget(owner, next))
              }}
            />
          )}
          {canReadProfile && phone && (
            <span className="agent-view-toggle-phone" data-attention={needsYou > 0 && viewMode === 'chat' ? '' : undefined}>
              <IconButton
                size="sm"
                icon={viewMode === 'home' ? MessageGlyph : OverviewGlyph}
                label={viewMode === 'home' ? COPY.chatTab : COPY.homeTab}
                onClick={() => shell.openMyAgent({ id: owner, tab: viewMode === 'home' ? 'delegate' : 'home' })}
              />
            </span>
          )}
          {!phone && orphanSource}
          {actions}
        </>
      }
    />
  )
}

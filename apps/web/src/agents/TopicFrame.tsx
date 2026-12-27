import { useEffect, useMemo, type ReactNode } from 'react'
import {
  Button,
  ButtonLink,
  Count,
  ExternalGlyph,
  Icon,
  IconButton,
  MessageGlyph,
  OverviewGlyph,
  ScheduleGlyph,
  SegmentedControl,
  StatusWord,
} from '@latch-code/ui'
import { BookOpen } from 'lucide-react'
import { canReviewSessions } from './collaboration/evidence.ts'
import { useApi } from '../core/hostScope.tsx'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'

import { GENERAL_AGENT_ID } from '@latch-code/protocol'
import { useLastConfirmed } from '../components/SessionStatus.tsx'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { AgentFrame } from './AgentFrame.tsx'
import { personalChat } from './chat.ts'
import { draftPermission, permissionView } from '../composer/permission.ts'
import { ACTIVITY_WORDS, agentActivity, agentLiveWord, dutyLine, findAgent, readsAgents, scheduleWords, sessionAgent } from './model.ts'
import { ActivityWord, DispatchNote, IsolationNote, PermissionNote, Unavailable } from './parts.tsx'
import { helperPermissionBlocked, permissionNote } from './personWords.ts'
import { MODE_COPY } from '../core/securityCopy.ts'
import { draftConfig, withLadderMode, type ComposerChoice } from '../composerChoice.ts'
import { AGENT_SPACE_COPY } from './spaceCopy.ts'
import { dispatchMark } from './dispatchLevels.ts'
import { supportsDelegation } from './helpers.ts'
import { agentNeedsYouCount, agentWork } from './workbench.ts'
import { reachesHost, unreachableWords } from './connection.ts'
import { wakeChip } from './wakes.ts'

const COPY = defineCopy(
  {
    deleted: '已删除',
    schedules: (count: number) => `${formatNumber(count)} 个定时任务`,
    viewOnly: '这台设备只能查看',
    afterTurn: '这一轮结束后可用',
    confirmingOptions: '正在确认会话选项',
    evidence: '查看本次依据',
    viewSwitch: '视图切换',
    chatTab: '对话',
    homeTab: '主页',
  },
  {
    deleted: 'Deleted',
    schedules: (count: number) => plural(count, { one: '{n} scheduled task', other: '{n} scheduled tasks' }),
    viewOnly: 'This device is read only',
    afterTurn: 'Available after this turn',
    confirmingOptions: 'Confirming session options',
    evidence: 'Show sources for this turn',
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
  // The Host warms no kept 通用's chat: its chat carries no Agent of the shape a warm-up binds.
  const warmable =
    owner !== GENERAL_AGENT_ID
    && !!found
    && !found.workComputer
    && current !== null
    && chatSession?.state === 'ready'
    && chatSession.sessionId === current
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
  const schedules = useMemo(() => snapshot.automations?.filter(item => item.customAgentId === owner) ?? [], [snapshot.automations, owner])
  // The permission chip is not in a helper's input, so what it would warn of (and 1-click mode switching on an open chat)
  // lives here: the open topic's own mode as its session reports it, or on a new topic what the helper's Harness declares.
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
      : shell.active
        ? COPY.afterTurn
        : topicBusy
          ? COPY.confirmingOptions
          : undefined
  const topicPermission =
    current !== null && topicHarness && detail
      ? permissionView({
          harness: topicHarness,
          mode: detail.summary.mode,
          ...(detail.permission ? { permission: detail.permission } : {}),
          config: detail.config ?? [],
          access,
          ...(topicLocked ? { locked: topicLocked } : {}),
        })
      : undefined
  const topicPanel =
    topicPermission?.option && (topicPermission.rows?.length ?? 0) > 1
      ? {
          view: topicPermission,
          onChoose: (value: string) => {
            if (topicPermission.option) void shell.setConfig(topicPermission.option.id, value)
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
  const note = permissionNote(
    current !== null && !topicStartingWithoutMode ? topicPermission : (freshPermission ?? topicPermission),
    current !== null
      && detail?.summary.id === current
      && helperPermissionBlocked(detail, configFeedback?.kind === 'unknown' ? configFeedback.configId : undefined),
  )
  const boundary = (topicHarness ?? freshHarness)?.level === 'L3' ? MODE_COPY.firstStart(name).detail : undefined
  const repair = shell.owner && found && !found.available ? () => shell.openSettings('engines') : undefined
  const word = gone ? (
    <StatusWord tone="neutral" className="agent-activity">
      {COPY.deleted}
    </StatusWord>
  ) : frozen === null && ACTIVITY_WORDS[state] ? (
    <ActivityWord state={state} live={agentLiveWord(snapshot, owner, current)} />
  ) : found?.workComputer ? (
    <StatusWord tone="neutral">{AGENT_SPACE_COPY.workComputer}</StatusWord>
  ) : null
  const unavailable = !word && found && !found.available ? <Unavailable reason={found.unavailableReason} onRepair={repair} /> : undefined
  const canReadProfile = readsAgents(snapshot) && access.scopes.has('view') && !gone
  // Only for an Agent that can start code work now: the switch is on and its Harness takes the dispatch tools.
  const dispatchesCode =
    found?.canDispatchCode
    && !found.workComputer
    && shell.catalog?.features?.agentMentions
    && supportsDelegation(found.mode, found.harnessId, freshHarness?.skills)
  const dispatches = dispatchesCode ? dispatchMark(found?.dispatchPreferences) : undefined
  const permission = note ? (
    <PermissionNote {...note} detail={boundary ? `${note.detail} ${boundary}` : note.detail} panel={topicPanel} />
  ) : boundary ? (
    <IsolationNote name={name} panel={topicPanel} />
  ) : topicPanel ? (
    <PermissionNote words={topicPanel.view.label} detail={topicPanel.view.line} tone="neutral" panel={topicPanel} />
  ) : null
  const needsYou = useMemo(
    () => (canReadProfile ? agentNeedsYouCount(snapshot, owner, shell.stopping) : 0),
    [canReadProfile, snapshot, owner, shell.stopping],
  )
  const external = current !== null && viewMode === 'chat' && shell.external?.bySession.has(current)
  const showWorkTabs = canReadProfile && !phone && !found?.workComputer && !external
  const codeCount = useMemo(() => (showWorkTabs ? agentWork(snapshot, owner).code.length : 0), [showWorkTabs, snapshot, owner])
  const activeTab: 'chat' | 'overview' | 'code' | 'collaboration' =
    viewMode === 'chat'
      ? 'chat'
      : shell.route.entry === 'agents' && shell.route.myAgent?.work === 'code'
        ? 'code'
        : shell.route.entry === 'agents' && shell.route.myAgent?.work === 'collaboration'
          ? 'collaboration'
          : 'overview'
  const evidenceOpen = shell.profileShown?.section === 'evidence'
  // A topic GitHub started says so beside its title, with the way out to what woke it.
  const woken = current !== null && detail?.summary.id === current ? wakeChip(detail.summary.wake) : undefined
  const wakeSource = woken?.href ? (
    <ButtonLink
      variant="ghost"
      size="sm"
      className="agent-wake-chip"
      href={woken.href}
      target="_blank"
      rel="noopener noreferrer"
      title={woken.open}
      aria-label={woken.open}>
      <span className="agent-wake-words">{woken.words}</span>
      <span className="agent-wake-thing">{woken.thing}</span>
      <Icon icon={ExternalGlyph} size={phone ? 16 : 12} />
    </ButtonLink>
  ) : woken ? (
    <span className="agent-wake-chip" title={woken.line}>
      <span className="agent-wake-words">{woken.words}</span>
      <span className="agent-wake-thing">{woken.thing}</span>
    </span>
  ) : null
  return (
    <AgentFrame
      name={name}
      duty={found ? dutyLine(found) : undefined}
      avatar={found?.avatar ?? 'unknown'}
      state={frozen !== null && (state === 'running' || state === 'waiting') ? 'idle' : state}
      word={word}
      unavailable={unavailable}
      note={
        dispatches || (phone && wakeSource) ? (
          <>
            {permission}
            {dispatches && (
              <DispatchNote mark={dispatches} onSettings={canReadProfile ? () => shell.openProfile(owner, 'dispatch') : undefined} />
            )}
            {phone && wakeSource}
          </>
        ) : (
          permission
        )
      }
      topic={external ? undefined : title}
      phone={phone}
      profileOpen={shell.profileShown !== null && !evidenceOpen}
      onProfile={canReadProfile ? () => (evidenceOpen ? shell.openProfile(owner) : shell.toggleProfile(owner)) : undefined}
      actions={
        <>
          {external && canReadProfile && !phone && (
            <Button variant="ghost" size="sm" icon={OverviewGlyph} onClick={() => shell.openMyAgent({ id: owner, tab: 'home' })}>
              {COPY.homeTab}
            </Button>
          )}
          {showWorkTabs && (
            <SegmentedControl<'chat' | 'overview' | 'code' | 'collaboration'>
              className="agent-view-switch"
              label={COPY.viewSwitch}
              size="sm"
              value={activeTab}
              options={[
                { value: 'chat', label: COPY.chatTab },
                {
                  value: 'overview',
                  label: COPY.homeTab,
                  ...(needsYou > 0 && activeTab !== 'overview' ? { badge: <Count value={needsYou} tone="warn" /> } : {}),
                },
                {
                  value: 'code',
                  label: AGENT_SPACE_COPY.codeSessions,
                  ...(codeCount > 0 ? { badge: <Count value={codeCount} /> } : {}),
                },
                { value: 'collaboration', label: AGENT_SPACE_COPY.collaboration },
              ]}
              onValueChange={next => {
                if (next === activeTab) return
                if (next === 'chat') shell.openMyAgent({ id: owner, tab: 'delegate' })
                else if (next === 'overview') shell.openMyAgent({ id: owner, tab: 'home' })
                else shell.openMyAgent({ id: owner, tab: 'home', work: next })
              }}
            />
          )}
          {canReadProfile && !phone && !external && found?.workComputer && (
            <SegmentedControl<'chat' | 'home'>
              className="agent-view-switch"
              label={COPY.viewSwitch}
              size="sm"
              value={viewMode}
              options={[
                { value: 'chat', label: COPY.chatTab },
                {
                  value: 'home',
                  label: COPY.homeTab,
                  ...(needsYou > 0 && viewMode === 'chat' ? { badge: <Count value={needsYou} tone="warn" /> } : {}),
                },
              ]}
              onValueChange={next => {
                if (next === viewMode) return
                if (next === 'home') shell.openMyAgent({ id: owner, tab: 'home' })
                else shell.openMyAgent({ id: owner, tab: 'delegate' })
              }}
            />
          )}
          {canReadProfile && !phone && !external && viewMode === 'chat' && !found?.workComputer && canReviewSessions(snapshot) && (
            <IconButton
              icon={BookOpen}
              size="sm"
              label={COPY.evidence}
              data-agent-evidence=""
              pressed={evidenceOpen}
              onClick={() => (evidenceOpen ? shell.closeProfile() : shell.openProfile(owner, 'evidence'))}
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
          {canReadProfile && !phone && shell.catalog?.features?.automations && schedules.length > 0 && (
            <Button
              variant="ghost"
              size="sm"
              className="agent-schedule-chip"
              icon={ScheduleGlyph}
              onClick={() => shell.openMyAgent({ id: owner, tab: 'schedules' })}>
              <span className="agent-schedule-words">
                {schedules.length === 1 && schedules[0].enabled ? scheduleWords(schedules[0].schedule) : COPY.schedules(schedules.length)}
              </span>
            </Button>
          )}
          {!phone && wakeSource}
          {actions}
        </>
      }
    />
  )
}

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { EvidenceRail, RAIL_COPY } from './collaboration/EvidenceRail.tsx'
import { canReviewSessions } from './collaboration/evidence.ts'
import { ProfileSlot } from './ProfileSlot.tsx'

import {
  GENERAL_AGENT_ID,
  LADDER_MODE,
  canPropose,
  ownChoice,
  type AgentComputer,
  type AutomationSummary,
  type CustomAgent,
  type CustomAgentDetail,
  type CustomAgentList,
  type CustomAgentPatch,
  type HarnessInfo,
  type HostCatalog,
  type TaskDetail,
} from '@latch-code/protocol'
import {
  Button,
  CodeGlyph,
  Collapse,
  EmptyState,
  FileGlyph,
  FoldHeader,
  ICON_STROKE,
  IconButton,
  InlineNotice,
  LiveDot,
  Loading,
  MessageGlyph,
  OverviewGlyph,
  ScheduleGlyph,
  SettingsGlyph,
  Sheet,
  SegmentedControl,
  Switch,
  Tabs,
  ChevronLeftGlyph,
  CloseGlyph,
  EditGlyph,
  PlusGlyph,
} from '@latch-code/ui'
import { newRequestId } from '../core/api.ts'
import { currentShell } from '../core/shell.ts'
import { withStartChoices } from '../composerChoice.ts'
import { useApi } from '../core/hostScope.tsx'
import { snapshotAuthority } from '../core/useHarness.ts'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'
import { useLasting } from '../hooks/useMounted.ts'
import { isActive } from '../format.ts'
import { PanelAddMenu } from '../panel/PanelChoices.tsx'
import { closedFileName } from '../preview/useFileTabs.ts'
import { shortcutKeys } from '../workbenchShortcuts.ts'
import { agentPageTab, agentPageTarget } from '../shell/routes.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { AgentAvatar } from './AgentAvatar.tsx'
import { AgentHome } from './AgentHome.tsx'
import { AgentExport } from './AgentTransfer.tsx'
import { AgentForm, WriteNotice } from './AgentForm.tsx'
import { AvatarPicker } from './AvatarPicker.tsx'
import { personalChat, topicOwner, type ProfileSection } from './chat.ts'
import { ActivityTab, LibraryTab } from './Activity.tsx'
import { firstSchedule } from './templates.ts'
import { activityVersion, type SchedulePrefill } from './activity.ts'
import { useExecutionWrites } from './useExecutionWrites.ts'
import { useLearningWrites } from './useLearningWrites.ts'
import { improvementDraft } from './improvementDraft.ts'
import { workbenchDraftState } from './workbench.ts'
import { SkillHistory } from './SkillHistory.tsx'
import { AgentProjectSkills } from './AgentProjectSkills.tsx'
import { MemoryTab } from './Memory.tsx'
import { agentIndex } from './agentIndex.ts'
import { agentActivity, dutyLine, findAgent, scheduleWords } from './model.ts'
import { IdentityContractDialog, voiceStyleLabel } from './PersonaStudio.tsx'
import { Availability, LockedAgents, WakeSource } from './parts.tsx'
import { SchedulesTab } from './Schedules.tsx'
import { scheduleBlock, whenWords } from './scheduleModel.ts'
import { settingsTarget } from './settingsGroups.ts'
import { wakeChip } from './wakes.ts'
import {
  useAgentComputer,
  useAgentDetail,
  useAgentHome,
  useAgentList,
  useLearning,
  useProposals,
  useUserProfile,
  type AgentRead,
} from './useAgentData.ts'
import { AgentWorkComputerField, AgentWorkDestination } from './AgentWorkComputer.tsx'
import { ComputerSection, NotificationSection } from './Computer.tsx'
import { notificationsPatch } from './computer.ts'
import { McpSection } from './McpSection.tsx'
import { useAgentSettingsQueue, type SettingsPatch } from './agentSettingsQueue.ts'
import type { SkillChatSource } from './PersonalSkills.tsx'
import { builtinHarness } from '../composerChoice.ts'
import { effectWords } from './proposals.ts'
import { AGENT_SPACE_COPY } from './spaceCopy.ts'
import { useAgentWrites, writeFor, type AgentWrites } from './useAgentWrites.ts'
import { unreachableWords } from './connection.ts'

const NO_PLUGINS: CustomAgentList['plugins'] = []

const COPY = defineCopy(
  {
    pages: (name: string) => `${name} 的页面与设置`,
    home: '主页',
    tasks: '任务',
    autostart: '自动开始',
    schedulesCount: (count: number) => `${formatNumber(count)} 个定时任务`,
    noSchedules: '还没有定时任务',
    newSchedule: '新建定时',
    manageSchedules: '管理定时',
    viewSchedules: '查看定时',
    upcoming: '即将进行',
    schedules: '定时任务',
    next: (time: string) => `下次 ${time}`,
    enabled: (name: string) => `${name} 开启`,
    profile: '资料',
    back: '返回资料',
    sourceSettings: '这里修改原来的电脑上的配置。要调整新任务使用的技能和工具，请打开绑定的其他电脑上的 Agent。',
    missing: '找不到这个 Agent',
    missingDetail: '它可能已在别处删除。',
    readFailed: '读取失败',
    proposalsFailed: '未能同步提议',
    retry: '重试',
    confirmingDetail: '结果确认前不能读取或修改 Agent，Mac 会自己重试。',
    profileTabs: '资料页签',
    memory: '记忆',
    learning: '技能记录',
    library: '资料库',
    recentLog: '最近记录',
    loading: '正在读取',
    settings: '设置',
    joinedRooms: '所在聊天室',
    identityDoc: '身份.md',
    about: '关于这段对话',
  },
  {
    pages: (name: string) => `${name}’s pages and settings`,
    home: 'Home',
    tasks: 'Tasks',
    autostart: 'Starts by itself',
    schedulesCount: (count: number) => plural(count, { one: '{n} schedule', other: '{n} schedules' }),
    noSchedules: 'No schedules yet',
    newSchedule: 'New schedule',
    manageSchedules: 'Manage schedules',
    viewSchedules: 'View schedules',
    upcoming: 'Upcoming',
    schedules: 'Scheduled tasks',
    next: (time: string) => `Next ${time}`,
    enabled: (name: string) => `Enable ${name}`,
    profile: 'Profile',
    back: 'Back to profile',
    sourceSettings:
      'These settings belong to the original computer. Open the Agent on its linked computer to change the skills and tools for new tasks.',
    missing: 'Agent not found',
    missingDetail: 'It may have been deleted elsewhere.',
    readFailed: 'Couldn’t load the Agent',
    proposalsFailed: 'Couldn’t refresh proposals',
    retry: 'Retry',
    confirmingDetail: 'You can read or edit the Agent once your Mac confirms the result. Your Mac will retry automatically.',
    profileTabs: 'Profile tabs',
    memory: 'Memory',
    learning: 'Skill history',
    library: 'Library',
    recentLog: 'Recent history',
    loading: 'Loading',
    settings: 'Settings',
    joinedRooms: 'Joined rooms',
    identityDoc: '身份.md',
    about: 'About this chat',
  },
)

type View = 'main' | 'settings' | 'schedules' | 'evidence'

/** The drawer's page a link asks for: every setting is in 设置, whichever row of it the link names. */
const viewOf = (wanted: ProfileSection | undefined): View =>
  wanted === 'evidence' || wanted === 'schedules'
    ? wanted
    : wanted === 'settings'
        || wanted === 'dispatch'
        || wanted === 'consult'
        || wanted === 'autostart'
        || (typeof wanted === 'string' && wanted.startsWith('wake-'))
      ? 'settings'
      : 'main'
type ProfileTab = 'memory' | 'library' | 'learning'

function Upcoming({
  automations,
  writes,
  block,
  canRun,
}: {
  automations: AutomationSummary[]
  writes: AgentWrites
  block: string | undefined
  canRun: boolean
}) {
  const locked = writes.saving || writes.held
  return (
    <ul className="agent-upcoming" aria-label={COPY.schedules}>
      {automations.map(automation => {
        const state = writeFor(writes.state, `automation:${automation.id}`)
        return (
          <li key={automation.id}>
            <div className="agent-upcoming-row">
              <span className="agent-recent-text">
                <span className="agent-recent-title">{automation.name}</span>
                <span className="agent-schedule-meta">
                  {scheduleWords(automation.schedule)}
                  {automation.nextRunAt && automation.enabled ? ` · ${COPY.next(whenWords(automation.nextRunAt))}` : ''}
                </span>
              </span>
              <Switch
                label={COPY.enabled(automation.name)}
                checked={automation.enabled}
                disabled={!canRun || locked || (!automation.enabled && block !== undefined)}
                {...(!automation.enabled && block ? { title: block } : {})}
                onCheckedChange={enabled => {
                  void writes.run(`automation:${automation.id}`, `automations/${encodeURIComponent(automation.id)}/enabled`, 'POST', {
                    enabled,
                    baseRevision: automation.revision,
                  })
                }}
              />
            </div>
            <WriteNotice state={state} onRetry={() => void writes.retry()} />
          </li>
        )
      })}
    </ul>
  )
}

/**
 * The profile drawer presents two focused knowledge tabs (记忆 and 资料库) and one unified 设置 view that consolidates
 * Agent configuration, MCP servers, computer/keep-awake state, notifications, and export.
 */
export function AgentProfile({
  shell,
  owner,
  section,
  nonce,
  prefill,
  phone = false,
  onClose,
}: {
  shell: ShellState
  owner: string
  section?: ProfileSection | undefined
  /** Changes when a link asks for a section again. */
  nonce: number
  /** Opens a blank editor, a template suggestion or a pending schedule proposal. */
  prefill?: SchedulePrefill | undefined
  phone?: boolean
  onClose: () => void
}) {
  const api = useApi()
  const { snapshot, catalog, connection, access } = shell
  const unreachable = unreachableWords(connection, snapshot.hostName)
  const offline = unreachable !== undefined
  const general = owner === GENERAL_AGENT_ID
  const chat = personalChat(snapshot, owner)
  const currentChat =
    shell.route.entry === 'sessions'
    && !shell.route.start
    && !shell.board
    && !offline
    && access.scopes.has('view')
    && access.scopes.has('run')
    && snapshot.device.dataScope === 'all'
    && chat?.state === 'ready'
    && chat.sessionId === shell.selectedId
    && shell.current?.summary.id === chat.sessionId
    && topicOwner(shell.current.summary) === owner
    && !shell.current.summary.archived
      ? {
          key: JSON.stringify([snapshotAuthority(snapshot), owner, chat.sessionId]),
          summary: shell.current.summary,
          messages: shell.current.messages,
        }
      : undefined
  const [view, setView] = useState<View>(() => viewOf(section))
  const highlight = typeof section === 'object' ? section.skillUse : undefined
  const memoryLink = typeof section === 'object' && section.memoryId ? section : undefined
  const [tab, setTab] = useState<ProfileTab>(
    typeof section === 'object' && !memoryLink ? 'learning' : section === 'library' ? 'library' : 'memory',
  )
  const [logOpen, setLogOpen] = useState(false)
  const [identityOpen, setIdentityOpen] = useState(false)
  /** 「按时间」 was opened from 设置, which stays mounted under it: unsaved words there are still there on the way back. */
  const [fromSettings, setFromSettings] = useState<{ top: number; prefill?: SchedulePrefill | undefined }>()
  const tabsId = useId()
  const body = useRef<HTMLDivElement>(null)
  const settingsKept = view === 'settings' || (view === 'schedules' && fromSettings !== undefined)
  const { read: listRead, reload: reloadList } = useAgentList(snapshot, settingsKept)
  const detail = useAgentDetail(snapshot, owner)
  const learning = useLearning(snapshot, owner, view === 'main' && tab === 'learning')
  const home = useAgentHome(snapshot, owner, view === 'main' && tab === 'library')
  const { read: proposalRead, reload: reloadProposals } = useProposals(snapshot, view === 'main' && tab === 'memory' ? owner : null)
  const userProfile = useUserProfile(snapshot, view === 'main' && tab === 'memory' && !general)
  const { read: computerRead, reload: reloadComputer } = useAgentComputer(
    snapshot,
    view === 'settings' || view === 'schedules' ? owner : null,
  )
  const refreshShell = shell.refresh
  const { reload: reloadDetail } = detail
  const { reload: reloadUser } = userProfile
  const { reload: reloadHome } = home
  const settle = useCallback(() => {
    reloadList()
    reloadDetail()
    reloadProposals()
    reloadUser()
    reloadComputer()
    reloadHome()
    void refreshShell()
  }, [reloadList, reloadDetail, reloadProposals, reloadUser, reloadComputer, reloadHome, refreshShell])
  const settleAvatar = useCallback(() => {
    reloadDetail()
    void refreshShell()
  }, [reloadDetail, refreshShell])
  const batchMemorySavingRef = useRef(false)
  const settleMemoryOnly = useCallback(() => {
    if (batchMemorySavingRef.current) return
    reloadDetail()
    reloadProposals()
    void refreshShell()
  }, [reloadDetail, reloadProposals, refreshShell])
  const writes = useAgentWrites(settle)
  const canWriteMemory = access.scopes.has('view') && access.scopes.has('run') && snapshot.device.dataScope === 'all'
  const memoryWrites = useAgentWrites(settleMemoryOnly, undefined, { deviceId: snapshot.device.id, allowed: canWriteMemory })
  const skillWrites = useLearningWrites(
    owner,
    snapshot.device.id,
    access.scopes.has('run') && snapshot.device.dataScope === 'all',
    useCallback(() => {
      learning.reload()
      settleMemoryOnly()
    }, [learning.reload, settleMemoryOnly]),
  )
  const settleSchedule = useCallback(() => {
    reloadComputer()
    void refreshShell()
  }, [reloadComputer, refreshShell])
  const scheduleWrites = useAgentWrites(settleSchedule, undefined, {
    deviceId: snapshot.device.id,
    allowed: access.scopes.has('view') && access.scopes.has('run') && snapshot.device.dataScope === 'all',
  })
  useLasting(() => {
    setFromSettings(undefined)
    setView(viewOf(section))
    if (section === 'memory' || memoryLink) setTab('memory')
    else if (section === 'library') setTab('library')
    else if (typeof section === 'object') setTab('learning')
    body.current?.scrollTo({ top: 0 })
  }, [section, memoryLink, nonce])
  useLasting(() => {
    writes.clear()
    memoryWrites.clear()
  }, [owner, writes.clear, memoryWrites.clear])
  const locked = detail.read.state === 'locked'
  const value = detail.value
  const canLocateGrant = !!value && view === 'settings'
  const located = useRef<number>(undefined)
  useEffect(() => {
    if (!canLocateGrant || !value || located.current === nonce) return
    const target = settingsTarget(section, value.detail.agent)
    if (!target) return
    const frame = requestAnimationFrame(() => {
      // Once for each link: coming back from the schedules must not jump to it again.
      located.current = nonce
      const row = body.current?.querySelector<HTMLElement>(target.row)
      if (!row) return
      row.scrollIntoView({ block: section === 'autostart' ? 'start' : 'center' })
      for (const selector of target.controls) {
        const control = row.querySelector<HTMLElement>(selector)
        if (!control) continue
        control.focus({ preventScroll: true })
        break
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [canLocateGrant, section, nonce])
  const summary = value ? value.detail.agent : findAgent(snapshot, owner)
  const name = summary?.name ?? ''
  const duty = dutyLine(summary ?? {})
  const activity = summary ? agentActivity(snapshot, summary) : 'idle'
  const held = offline || writes.held || memoryWrites.held || skillWrites.held || skillWrites.saving
  const schedulesOn = catalog?.features?.automations === true
  const automations = snapshot.automations?.filter(item => item.customAgentId === owner)
  const canRun = access.scopes.has('run')
  const improveChat =
    tab === 'learning'
    && chat?.state === 'ready'
    && canRun
    && !held
    && connection === 'connected'
    && learning.fresh
    && !summary?.workComputer
    && access.scopes.has('view')
    && snapshot.device.dataScope === 'all'
      ? chat.sessionId
      : undefined
  const draft = improveChat ? workbenchDraftState(shell, owner) : undefined
  const harness = catalog?.harnesses.find(item => item.id === summary?.harnessId)
  const plugins = 'value' in listRead && listRead.value ? listRead.value.plugins : NO_PLUGINS
  const missedRunsCount = 'value' in computerRead ? (computerRead.value?.missed?.length ?? 0) : 0
  const memberRooms = (snapshot.agentRooms ?? []).filter(room => !room.archived && room.memberIds.includes(owner))
  const roomTitles = memberRooms.map(room => room.title)
  const persona = value?.detail.agent.persona
  const personaStyleWord =
    !general && !summary?.workComputer ? voiceStyleLabel(persona?.style ?? summary?.voiceStyle ?? 'colleague') : undefined

  const syncSavedToIdleChat = useCallback(
    async (saved: CustomAgent, patch?: Partial<CustomAgentPatch>) => {
      if (!patch || patch.switchHarness || !canRun || offline || chat?.state !== 'ready') return
      const chatTask = snapshot.tasks.find(item => item.id === chat.sessionId)
      if (!chatTask || chatTask.archived || isActive(chatTask.status)) return
      if (patch.model !== undefined) {
        shell.submission.setOverride(chat.sessionId, saved.model ?? catalog?.defaults.model)
      }
      const needsAccountMove = patch.harnessId !== undefined && !saved.model && (chatTask.account ?? chatTask.harnessId) !== saved.harnessId
      if (!needsAccountMove && patch.engineOptions === undefined) return
      const targetHarness = catalog?.harnesses.find(item => item.id === saved.harnessId)
      const targetModelOptId = targetHarness?.catalogue?.options.find(item => item.category === 'model')?.id
      const isCurrent = shell.current?.summary.id === chat.sessionId
      const readLiveConfig = async () => {
        // Read only the tail page so syncing options never downloads the full transcript of a long-lived chat.
        const latest = await api<TaskDetail>(`tasks/${encodeURIComponent(chat.sessionId)}?history=tail`)
        return withStartChoices(latest.config ?? [], latest.startChoices)
      }
      const writeLiveConfig = async (configId: string, value: string, account?: string) => {
        if (isCurrent) {
          const ok = await Promise.resolve(shell.setConfig(configId, value, { ...(account ? { account } : {}), inPlace: true }))
          return ok !== false
        }
        await api(`tasks/${encodeURIComponent(chat.sessionId)}/config`, {
          method: 'POST',
          body: { requestId: newRequestId(), configId, value, ...(account ? { account } : {}) },
        })
        return true
      }
      try {
        let targetConfig = isCurrent ? withStartChoices(shell.current?.config ?? [], shell.current?.startChoices) : await readLiveConfig()
        let movedAccount = false
        if (needsAccountMove) {
          const modelOption = targetConfig.find(item => item.category === 'model')
          if (modelOption) {
            const wantedModel =
              saved.engineOptions?.[modelOption.id] ?? (targetModelOptId ? saved.engineOptions?.[targetModelOptId] : undefined) ?? ''
            const value = chatTask.modelRoute !== undefined ? ownChoice(wantedModel) : wantedModel
            movedAccount = await writeLiveConfig(modelOption.id, value, saved.harnessId)
            if (movedAccount) targetConfig = await readLiveConfig()
          }
        }
        // Apply model first so model-specific thinking levels and model_config options refresh before writing them.
        if (!movedAccount && !saved.model) {
          const modelOption = targetConfig.find(item => item.category === 'model')
          if (modelOption) {
            const explicitModel = saved.engineOptions?.[modelOption.id]
            const defaultModel = targetHarness?.catalogue?.options.find(
              item => item.id === modelOption.id || item.category === 'model',
            )?.currentValue
            const wantedModel = explicitModel ?? defaultModel
            const acceptsModel =
              wantedModel !== undefined
              && (modelOption.options.length === 0
                || modelOption.options.some(item => item.value === wantedModel)
                || Boolean(explicitModel && targetHarness?.customModels?.includes(explicitModel)))
            if (acceptsModel && modelOption.currentValue !== wantedModel) {
              const changed = await writeLiveConfig(modelOption.id, wantedModel)
              if (changed) targetConfig = await readLiveConfig()
            }
          }
        }
        const activeModel = targetConfig.find(item => item.category === 'model')?.currentValue
        const catalogueModel = targetHarness?.catalogue?.options.find(item => item.category === 'model')?.currentValue
        for (const option of targetConfig) {
          if (option.category === 'model') continue
          const isMode = option.category === 'mode'
          const explicit = isMode
            ? (saved.engineOptions?.[option.id] ?? saved.engineOptions?.[LADDER_MODE])
            : saved.engineOptions?.[option.id]
          const defaultVal = isMode
            ? (targetHarness?.permission?.startMode
              ?? targetHarness?.catalogue?.options.find(item => item.category === 'mode')?.currentValue)
            : activeModel === catalogueModel
              ? targetHarness?.catalogue?.options.find(item => item.id === option.id)?.currentValue
              : undefined
          const wanted = explicit ?? defaultVal
          if (wanted === undefined) continue
          if (option.options.length > 0 && !option.options.some(item => item.value === wanted)) continue
          const shouldWrite = option.currentValue !== wanted || (movedAccount && option.category === 'thought_level')
          if (!shouldWrite) continue
          await writeLiveConfig(option.id, wanted)
        }
        if (!isCurrent) void refreshShell()
      } catch {
        // Best-effort background sync; live session controls also expose direct retry/verification.
      }
    },
    [api, settle, canRun, offline, chat, snapshot.tasks, catalog, shell, refreshShell],
  )

  const supportsEvidence = !!summary && !summary.workComputer && canReviewSessions(snapshot)
  const switchView =
    supportsEvidence && (view === 'main' || view === 'evidence') ? (
      <SegmentedControl<'evidence' | 'main'>
        label={RAIL_COPY.overview}
        value={view}
        size="sm"
        onValueChange={next => {
          if (next !== view) shell.openProfile(owner, next === 'evidence' ? 'evidence' : undefined)
        }}
        options={[
          { value: 'evidence', label: RAIL_COPY.head },
          { value: 'main', label: RAIL_COPY.profile },
        ]}
      />
    ) : undefined
  const openSection = (next: ProfileSection) => {
    writes.clear()
    shell.openProfile(owner, next)
  }
  const goToPage = (page: 'home' | 'tasks') => {
    if (phone) shell.closeProfile()
    shell.openMyAgent(agentPageTarget(owner, page))
  }
  const page = shell.route.entry === 'agents' && shell.route.myAgent?.id === owner ? agentPageTab(shell.route.myAgent) : undefined
  const autostart = !summary?.workComputer && (schedulesOn || (catalog?.features?.agentWakes === true && summary !== undefined))
  // What started the topic that is open now. A topic of another Agent, or none, has nothing to say here.
  const topic = shell.route.entry === 'sessions' && !shell.route.start ? shell.current?.summary : undefined
  const woken = topic && topicOwner(topic) === owner ? wakeChip(topic.wake) : undefined
  const openSchedules = () => {
    setFromSettings({
      top: body.current?.scrollTop ?? 0,
      prefill:
        automations?.length === 0 && !offline && summary?.available && !scheduleWrites.held && !scheduleWrites.saving
          ? firstSchedule(summary)
          : undefined,
    })
    setView('schedules')
    body.current?.scrollTo({ top: 0 })
  }
  const backToSettings = () => {
    const top = fromSettings?.top ?? 0
    setFromSettings(undefined)
    setView('settings')
    requestAnimationFrame(() => {
      body.current?.scrollTo({ top })
      body.current?.querySelector<HTMLElement>('[data-open-schedules]')?.focus({ preventScroll: true })
    })
  }
  const back = (
    <Button
      variant="ghost"
      size="sm"
      icon={ChevronLeftGlyph}
      onClick={() => {
        writes.clear()
        if (view === 'schedules' && fromSettings) backToSettings()
        else setView('main')
      }}>
      {view === 'schedules' && fromSettings ? COPY.settings : phone ? COPY.back : name}
    </Button>
  )
  return (
    <section
      className="agent-profile"
      aria-label={AGENT_SPACE_COPY.profileOf(name)}
      data-view={view}
      data-section={view === 'main' ? tab : undefined}
      data-phone={phone ? '' : undefined}
      onKeyDown={event => {
        // Escape closes the panel, unless a menu, picker or dialog inside it takes it first.
        if (phone || event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) return
        if (event.target instanceof Element && event.target.closest('dialog, [popover], [role="menu"], [role="listbox"]')) return
        event.preventDefault()
        onClose()
      }}>
      {!phone && (
        <header className="agent-profile-head">
          {switchView ?? (view === 'main' ? <h2>{COPY.profile}</h2> : back)}
          <span className="agent-profile-head-actions">
            {shell.profileColumn && (shell.panelChoiceList.length > 0 || shell.fileTabs.recent !== undefined) && (
              <PanelAddMenu
                choices={shell.panelChoiceList}
                recent={
                  shell.fileTabs.recent && {
                    name: closedFileName(shell.fileTabs.recent, shell.summary?.folders ?? shell.workspaceForFiles?.folders),
                    run: shell.fileTabs.reopen,
                  }
                }
                onChoose={shell.choosePanel}
                trigger={shell.panelAdd}
                shortcut={shortcutKeys('panel-add', currentShell() !== null)}
              />
            )}
            <IconButton label={AGENT_SPACE_COPY.closeProfile} icon={CloseGlyph} size="sm" onClick={onClose} />
          </span>
        </header>
      )}
      {phone && (switchView || view !== 'main') && <div className="agent-profile-subhead">{switchView ?? back}</div>}
      <div ref={body} className="agent-profile-body">
        {locked && <LockedAgents />}
        {!locked && detail.read.state === 'missing' && <EmptyState title={COPY.missing} description={COPY.missingDetail} />}
        {!locked && detail.read.state === 'failed' && (!value || (view === 'main' && tab === 'memory')) && (
          <InlineNotice tone="error" title={COPY.readFailed} action={<Button onClick={settle}>{COPY.retry}</Button>}>
            {detail.read.message}
          </InlineNotice>
        )}
        {!locked && detail.read.state === 'confirming' && (
          <InlineNotice tone="warn" title={AGENT_SPACE_COPY.confirming}>
            {COPY.confirmingDetail}
          </InlineNotice>
        )}
        {!locked && view === 'evidence' && supportsEvidence && (
          <EvidenceRail shell={shell} owner={owner} messages={currentChat?.messages} />
        )}
        {!locked && view === 'main' && detail.read.state !== 'missing' && (
          <>
            <div
              className="agent-profile-who"
              data-problem={summary && ((!summary.available && !summary.workComputer) || offline) ? '' : undefined}>
              {summary && canRun ? (
                <AvatarPicker agent={summary} state={activity} writes={writes} disabled={held} onReload={settleAvatar} />
              ) : (
                <AgentAvatar avatar={summary?.avatar ?? 'unknown'} size={56} state={activity} />
              )}
              <div className="agent-head-text">
                <h3>{name}</h3>
                {duty && <p>{duty}</p>}
                {(personaStyleWord || persona?.voice || (!phone && !general && value && !summary?.workComputer)) && (
                  <div className="agent-profile-persona-line">
                    {personaStyleWord && <span className="agent-persona-badge">{personaStyleWord}</span>}
                    {persona?.voice && <span className="agent-persona-voice">{persona.voice}</span>}
                    {!phone && !general && value && !summary?.workComputer && (
                      <button
                        type="button"
                        className="agent-identity-trigger"
                        onClick={() => {
                          setIdentityOpen(true)
                        }}>
                        <FileGlyph size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} aria-hidden="true" />
                        <code>{COPY.identityDoc}</code>
                      </button>
                    )}
                  </div>
                )}
                {summary && ((!summary.available && !summary.workComputer) || offline) && (
                  <Availability
                    available={summary.available}
                    reason={summary.unavailableReason}
                    offline={offline}
                    unreachable={unreachable}
                  />
                )}
              </div>
            </div>
            <div className="agent-profile-primary-actions">
              <nav className="agent-profile-links" aria-label={COPY.pages(name)}>
                <Button
                  size="sm"
                  variant="outline"
                  icon={OverviewGlyph}
                  aria-current={page === 'home' ? 'page' : undefined}
                  onClick={() => goToPage('home')}>
                  {COPY.home}
                </Button>
                {!summary?.workComputer && (
                  <Button
                    size="sm"
                    variant="outline"
                    icon={CodeGlyph}
                    aria-current={page === 'tasks' ? 'page' : undefined}
                    onClick={() => goToPage('tasks')}>
                    {COPY.tasks}
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="outline"
                  icon={SettingsGlyph}
                  className="agent-profile-settings"
                  disabled={!value}
                  onClick={() => openSection('settings')}>
                  {COPY.settings}
                </Button>
                {autostart && (
                  <Button size="sm" variant="outline" icon={ScheduleGlyph} disabled={!value} onClick={() => openSection('autostart')}>
                    {COPY.autostart}
                  </Button>
                )}
              </nav>
              {phone && !general && value && !summary?.workComputer && (
                <Button
                  size="sm"
                  variant="ghost"
                  icon={FileGlyph}
                  onClick={() => {
                    setIdentityOpen(true)
                  }}>
                  {COPY.identityDoc}
                </Button>
              )}
            </div>
            {woken && (
              <ul className="agent-profile-facts" aria-label={COPY.about}>
                <li>
                  <WakeSource chip={woken} phone={phone} />
                </li>
              </ul>
            )}
            {memberRooms.length > 0 && (
              <ul className="agent-profile-rooms" aria-label={COPY.joinedRooms}>
                {memberRooms.map(room => {
                  const speaking = (room.activeSpeakers?.length ?? 0) > 0
                  return (
                    <li key={room.id}>
                      <button
                        type="button"
                        className="agent-room-chip"
                        onClick={() => {
                          if (phone) shell.closeProfile()
                          shell.openAgentRoom(room.id)
                        }}>
                        {speaking ? (
                          <LiveDot live />
                        ) : (
                          <MessageGlyph size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} aria-hidden="true" />
                        )}
                        <span className="agent-room-chip-title">{room.title}</span>
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
            {!general && value && !summary?.workComputer && (
              <IdentityContractDialog
                open={identityOpen}
                name={value.detail.agent.name}
                description={value.detail.agent.description}
                persona={value.detail.agent.persona}
                instructions={value.detail.agent.instructions}
                rooms={roomTitles}
                onClose={() => setIdentityOpen(false)}
                onEditSettings={() => openSection('settings')}
              />
            )}
            {schedulesOn && automations && automations.length > 0 && !summary?.workComputer && (
              <div className="agent-profile-section" role="group" aria-labelledby={`${tabsId}-upcoming`}>
                <h3 id={`${tabsId}-upcoming`}>{COPY.upcoming}</h3>
                <Upcoming
                  automations={automations}
                  writes={scheduleWrites}
                  block={scheduleBlock({ offline, unreachable, canRun, agent: summary, trigger: 'schedule' })}
                  canRun={canRun}
                />
              </div>
            )}
            <div className="agent-profile-section">
              <WriteNotice
                state={tab === 'learning' || skillWrites.held ? skillWrites.state : null}
                onRetry={() => void skillWrites.retry()}
                onReload={() => {
                  skillWrites.clear()
                  learning.reload()
                }}
                onAbandon={skillWrites.abandonLearning}
              />
              <Tabs<ProfileTab>
                className="agent-profile-tabs"
                label={COPY.profileTabs}
                value={tab}
                options={[
                  { value: 'memory', label: COPY.memory, controls: `${tabsId}-memory` },
                  ...(!summary?.workComputer ? [{ value: 'learning' as const, label: COPY.learning, controls: `${tabsId}-learning` }] : []),
                  { value: 'library', label: COPY.library, controls: `${tabsId}-library` },
                ]}
                onValueChange={setTab}
              />
              <div
                id={`${tabsId}-memory`}
                className="agent-profile-pane"
                role="tabpanel"
                aria-label={COPY.memory}
                tabIndex={0}
                hidden={tab !== 'memory'}>
                {tab === 'memory' && proposalRead.state === 'failed' && detail.read.state !== 'failed' && (
                  <InlineNotice tone="error" title={COPY.proposalsFailed} action={<Button onClick={reloadProposals}>{COPY.retry}</Button>}>
                    {proposalRead.message}
                  </InlineNotice>
                )}
                {tab === 'memory'
                  && (value ? (
                    <MemoryTab
                      key={owner}
                      owner={owner}
                      memories={value.detail.memories}
                      changes={value.detail.memoryChanges}
                      proposals={
                        'value' in proposalRead && proposalRead.value
                          ? proposalRead.value.proposals.filter(item => item.kind !== 'schedule')
                          : []
                      }
                      effect={effectWords(harness)}
                      writes={memoryWrites}
                      disabled={held || !canWriteMemory}
                      automatic={
                        catalog?.features?.agentAutoMemory && summary && !summary.workComputer
                          ? {
                              agent: summary,
                              canLearn: !!harness && canPropose(harness),
                              deviceId: snapshot.device.id,
                              allowed: canWriteMemory,
                              onSaved: detail.adopt,
                            }
                          : undefined
                      }
                      link={memoryLink}
                      onReload={settleMemoryOnly}
                      onBatchSaveStateChange={active => {
                        batchMemorySavingRef.current = active
                        if (!active) settleMemoryOnly()
                      }}
                      onAdoptMemory={savedMem => {
                        const prev = value.detail
                        const exists = prev.memories.some(item => item.id === savedMem.id)
                        const nextMemories = exists
                          ? prev.memories.map(item => (item.id === savedMem.id ? savedMem : item))
                          : [...prev.memories, savedMem]
                        detail.adoptDetail({
                          ...prev,
                          agent: { ...prev.agent, memoryCount: nextMemories.length },
                          memories: nextMemories,
                        })
                      }}
                      onAdoptAgent={savedAgent => {
                        const prev = value.detail
                        detail.adoptDetail({
                          ...prev,
                          agent: {
                            ...prev.agent,
                            ...(savedAgent.ownSkills ? { ownSkills: savedAgent.ownSkills } : {}),
                            skillCount: savedAgent.skills.length + (savedAgent.ownSkills?.length ?? 0),
                            revision: savedAgent.revision,
                          },
                        })
                        reloadList()
                      }}
                      topicTitle={id => agentIndex(snapshot).tasks.get(id)?.title}
                      onOpenTopic={shell.choose}
                      sharedProfile={
                        summary && !general && !summary.workComputer
                          ? {
                              agent: summary,
                              canRun,
                              profile: 'value' in userProfile.read ? userProfile.read.value : undefined,
                              onSaved: saved => {
                                userProfile.adopt(saved)
                                reloadList()
                              },
                            }
                          : undefined
                      }
                    />
                  ) : (
                    <Loading label={COPY.loading} />
                  ))}
              </div>
              <div
                id={`${tabsId}-learning`}
                role="tabpanel"
                className="agent-profile-pane"
                aria-label={COPY.learning}
                tabIndex={0}
                hidden={tab !== 'learning'}>
                {tab === 'learning' && !summary?.workComputer && (
                  <>
                    <AgentProjectSkills shell={shell} owner={owner} disabled={held} />
                    <SkillHistory
                      key={owner + nonce}
                      highlight={highlight}
                      skillId={typeof section === 'object' ? section.skillId : undefined}
                      {...(improveChat && draft?.available && !draft.busy
                        ? {
                            improveSessionId: improveChat,
                            onImprove: (version, use) => {
                              if (use.sessionId !== improveChat || use.version !== version.version || !use.correction) return
                              shell.fillAgentDraft(owner, improvementDraft(version.skill.name, version.version), shell.closeProfile)
                            },
                          }
                        : {})}
                      owner={owner}
                      read={learning.read}
                      reload={learning.reload}
                      disabled={held || !canRun}
                      writes={skillWrites}
                      open={(sessionId, messageId) => {
                        shell.closeProfile()
                        if (messageId) shell.selectSearchHit({ sessionId, messageId })
                        else shell.choose(sessionId)
                      }}
                    />
                  </>
                )}
              </div>
              <div
                id={`${tabsId}-library`}
                className="agent-profile-pane"
                role="tabpanel"
                aria-label={COPY.library}
                tabIndex={0}
                hidden={tab !== 'library'}>
                {tab === 'library' && (
                  <>
                    <AgentHome key={owner} home={home.value} local={access.local} admin={access.admin} />
                    <LibraryTab
                      owner={owner}
                      version={activityVersion(snapshot, owner)}
                      canOpen={catalog?.features?.filePreview === true && snapshot.device.dataScope === 'all'}
                      onOpenFile={target => {
                        shell.openLibraryFile(owner, target)
                      }}
                      onOpenSession={shell.choose}
                    />
                    <div className="helper-fold">
                      <FoldHeader open={logOpen} onOpenChange={setLogOpen}>
                        {COPY.recentLog}
                      </FoldHeader>
                      <Collapse open={logOpen}>
                        <ActivityTab
                          owner={owner}
                          version={activityVersion(snapshot, owner)}
                          onOpenSession={shell.choose}
                          onMemory={() => setTab('memory')}
                        />
                      </Collapse>
                    </div>
                  </>
                )}
              </div>
            </div>
          </>
        )}
        {!locked && view === 'settings' && !value && detail.read.state === 'loading' && <Loading label={COPY.loading} />}
        {!locked && settingsKept && value && catalog && (
          <AgentSettingsView
            key={value.detail.agent.id}
            shown={view === 'settings'}
            section={section}
            nonce={nonce}
            avatar={
              canRun ? (
                <AvatarPicker agent={value.detail.agent} state={activity} writes={writes} disabled={held} onReload={settleAvatar} />
              ) : (
                <AgentAvatar avatar={value.detail.agent.avatar ?? 'unknown'} size={56} state={activity} />
              )
            }
            automations={automations}
            onSchedules={openSchedules}
            chatBusy={chat?.state === 'ready' && snapshot.tasks.some(task => task.id === chat.sessionId && isActive(task.status))}
            shell={shell}
            catalog={catalog}
            owner={owner}
            general={general}
            agent={value.detail.agent}
            rooms={roomTitles}
            harness={harness}
            plugins={plugins}
            chatSource={currentChat}
            computerRead={computerRead}
            schedulesOn={schedulesOn}
            canRun={canRun}
            offline={offline}
            unreachable={unreachable}
            phone={phone}
            writes={writes}
            scheduleWrites={scheduleWrites}
            missedRunsCount={missedRunsCount}
            onAdopt={(saved, patch) => {
              detail.adopt(saved)
              if ('keepAwakeForSchedules' in patch || 'workComputer' in patch) reloadComputer()
            }}
            onAdoptDetail={detail.adoptDetail}
            onDrained={(latestSaved, accumulatedPatch) => {
              void syncSavedToIdleChat(latestSaved, accumulatedPatch)
              void refreshShell()
            }}
            onReload={() => {
              writes.clear()
              reloadDetail()
              reloadComputer()
              void refreshShell()
            }}
            onOptionsRead={settle}
            onDeleted={notice => {
              onClose()
              shell.handleAgentDeleted(owner, notice)
              shell.openMyAgent()
            }}
          />
        )}
        {!locked && view === 'schedules' && schedulesOn && detail.read.state !== 'missing' && (
          <SchedulesTab
            catalog={catalog ?? undefined}
            access={access}
            agentId={owner}
            agent={summary}
            automations={automations}
            writes={scheduleWrites}
            offline={offline}
            unreachable={unreachable}
            timezone={snapshot.timezone}
            computerLabel={shell.layer ? shell.computer : undefined}
            onOpenSession={shell.choose}
            onReload={settle}
            onCreated={settleSchedule}
            prefill={fromSettings ? fromSettings.prefill : prefill}
            chatSource={summary && !summary.workComputer ? currentChat : undefined}
          />
        )}
      </div>
    </section>
  )
}

/** Unified Agent settings body sharing one optimistic revision-chained PATCH queue across all controls. */
function AgentSettingsView({
  shown,
  section,
  nonce,
  avatar,
  automations,
  onSchedules,
  chatBusy,
  shell,
  catalog,
  owner,
  general,
  agent,
  rooms,
  harness,
  plugins,
  chatSource,
  computerRead,
  schedulesOn,
  canRun,
  offline,
  unreachable,
  phone,
  writes,
  scheduleWrites,
  missedRunsCount,
  onAdopt,
  onAdoptDetail,
  onDrained,
  onReload,
  onOptionsRead,
  onDeleted,
}: {
  /** False while the schedules it opened stand in its place. */
  shown: boolean
  section: ProfileSection | undefined
  nonce: number
  avatar: ReactNode
  automations: AutomationSummary[] | undefined
  onSchedules: () => void
  chatBusy: boolean
  shell: ShellState
  catalog: HostCatalog
  owner: string
  general: boolean
  agent: CustomAgentDetail['agent']
  rooms: readonly string[]
  harness: HarnessInfo | undefined
  plugins: CustomAgentList['plugins']
  chatSource: SkillChatSource | undefined
  computerRead: AgentRead<AgentComputer>
  schedulesOn: boolean
  canRun: boolean
  offline: boolean
  unreachable: string | undefined
  phone: boolean
  writes: AgentWrites
  scheduleWrites: AgentWrites
  missedRunsCount: number
  onAdopt: (saved: CustomAgent, patch: SettingsPatch) => void
  onAdoptDetail: (detail: CustomAgentDetail) => void
  onDrained: (latestSaved: CustomAgent, accumulatedPatch: SettingsPatch) => void
  onReload: () => void
  onOptionsRead: () => void
  onDeleted: (notice?: string) => void
}) {
  const { snapshot, connection, access } = shell
  const execution = useExecutionWrites(shell, owner)
  const readOnly = offline || !canRun || writes.held || shell.agentRemovals.held || execution.held || execution.saving
  const settingsQueue = useAgentSettingsQueue({
    agent,
    disabled: readOnly,
    onAdopt,
    onAdoptDetail,
    onDrained,
    onConflictReload: onReload,
  })
  const effective = settingsQueue.effectiveAgent
  const controlDisabled = readOnly || settingsQueue.held
  const [mcpAttached, setMcpAttached] = useState(false)
  return (
    <div className="agent-settings-view" hidden={!shown}>
      {effective.workComputer && <InlineNotice>{COPY.sourceSettings}</InlineNotice>}
      <AgentForm
        peers={[...(snapshot.customAgents ?? []), ...(snapshot.generalAgent ? [snapshot.generalAgent] : [])]}
        catalog={catalog}
        access={access}
        settingsQueue={settingsQueue}
        execution={{
          shell,
          writes: execution,
          onSaved: saved => {
            onAdopt(saved, { switchHarness: true })
            shell.closeProfile()
            shell.setRoute({ entry: 'agents', myAgent: { id: owner } })
          },
        }}
        chatSource={chatSource}
        avatar={avatar}
        target={section}
        nonce={nonce}
        facts={{ schedules: automations?.length ?? 0, missed: missedRunsCount, mcp: mcpAttached }}
        chatBusy={chatBusy}
        schedules={schedulesOn && <ScheduleEntry automations={automations} canRun={canRun} onOpen={onSchedules} />}
        projectless={general}
        rooms={rooms}
        plugins={plugins}
        writes={shell.agentRemovals}
        disabled={readOnly}
        onReuseRole={() => {
          shell.closeProfile()
          shell.setRoute({ entry: 'agents', myAgent: { id: 'new', roleFrom: owner } })
        }}
        onOptionsRead={onOptionsRead}
        onDeleted={onDeleted}
        onReload={() => {
          settingsQueue.reset()
          onReload()
        }}
        {...(shell.owner ? { onManageProviders: shell.manageProviders } : {})}
        moreSkills={
          <>
            {!effective.workComputer && <AgentProjectSkills shell={shell} owner={owner} disabled={controlDisabled} />}
            {catalog.features?.mcp === true ? (
              <McpSection
                agentId={owner}
                assignable={!general}
                harness={harness}
                builtin={harness !== undefined && harness.id === builtinHarness(catalog)?.id}
                access={access}
                disabled={offline || writes.held || settingsQueue.held}
                onAttached={setMcpAttached}
              />
            ) : undefined}
          </>
        }
        runtime={
          <>
            {/* Converged legacy proxy binding: keep existing bindings inspectable/removable, do not create new proxies. */}
            {effective.workComputer && catalog.features?.agentWorkComputer && access.local && canRun && (
              <AgentWorkComputerField
                target={effective.workComputer}
                disabled={controlDisabled}
                onManage={() => shell.openSettings('computers')}
                onChange={async next => {
                  await settingsQueue.enqueue({ workComputer: next ?? null })
                }}
              />
            )}
            {phone && effective.workComputer && (
              <AgentWorkDestination
                owner={owner}
                target={effective.workComputer}
                onNavigateInline={(hostId, agentId) => shell.navigateComputer(hostId, { kind: 'agent', agentId })}
              />
            )}
            <ComputerSection
              hostName={snapshot.hostName}
              read={computerRead}
              reachable={connection === 'connected'}
              sleeping={shell.harness.hostNotice?.state === 'sleeping'}
              agent={effective}
              schedulesOn={schedulesOn}
              canRun={canRun}
              disabled={offline || writes.held || settingsQueue.held}
              runBlock={scheduleBlock({ offline, unreachable, canRun, agent: effective, trigger: 'manual' })}
              scheduleWrites={scheduleWrites}
              onKeepAwakeChange={on => {
                void settingsQueue.enqueue({ keepAwakeForSchedules: on })
              }}
            />
            <NotificationSection
              agent={effective}
              canRun={canRun}
              disabled={offline || writes.held || settingsQueue.held}
              onToggleNotification={(kind, on) => {
                void settingsQueue.enqueue({
                  notifications: notificationsPatch(effective.notifications, kind, on),
                })
              }}
            />
            {!general && <AgentExport agent={effective} offline={offline} unreachable={unreachable} />}
          </>
        }
      />
    </div>
  )
}

/** 「自动开始」 › 「按时间」 in 设置: how many tasks run on a schedule, when the next one does, and the way to them. */
function ScheduleEntry({
  automations,
  canRun,
  onOpen,
}: {
  automations: AutomationSummary[] | undefined
  canRun: boolean
  onOpen: () => void
}) {
  // The Host leaves them out of the snapshot while it confirms a write.
  if (!automations) return <Loading label={AGENT_SPACE_COPY.confirming} />
  const next = automations.flatMap(item => (item.enabled && item.nextRunAt ? [item.nextRunAt] : [])).toSorted()[0]
  const label = automations.length ? (canRun ? COPY.manageSchedules : COPY.viewSchedules) : canRun ? COPY.newSchedule : undefined
  return (
    <div className="agent-autostart-entry">
      <span className="agent-recent-text">
        <span className="agent-recent-title">{automations.length ? COPY.schedulesCount(automations.length) : COPY.noSchedules}</span>
        {next && <span className="agent-schedule-meta">{COPY.next(whenWords(next))}</span>}
      </span>
      {label && (
        <Button size="sm" variant="outline" icon={automations.length ? EditGlyph : PlusGlyph} data-open-schedules="" onClick={onOpen}>
          {label}
        </Button>
      )}
    </div>
  )
}

/** The responsive layout supplies a place, not another profile or another write controller. */
export { ProfileSlot }

/**
 * One profile for both desktop placements and the phone's existing Sheet. The portal target never changes: only its
 * container moves, so forms, pending writes, scroll and focused controls keep their React and DOM identities.
 */
export function ProfileLayer({ shell }: { shell: ShellState }) {
  const liveShown = shell.profileShown
  const shown = shell.phone ? liveShown : shell.profileRetained
  const [container] = useState(() => {
    if (typeof document === 'undefined') return null
    const element = document.createElement('div')
    element.className = 'agent-profile-mount'
    return element
  })
  const focused = useRef<HTMLElement | null>(null)
  const readable = shell.snapshot.device.dataScope === 'all' && shell.access.scopes.has('view')
  useLayoutEffect(() => {
    if (!container) return
    const remember = (event: FocusEvent) => {
      if (event.target instanceof HTMLElement) focused.current = event.target
    }
    container.addEventListener('focusin', remember)
    return () => {
      container.removeEventListener('focusin', remember)
      container.remove()
    }
  }, [container])
  useLayoutEffect(() => {
    if (!container) return
    const slot =
      shown && readable
        ? document.querySelector(
            `[data-agent-profile-slot="${shell.phone ? 'phone' : 'desktop'}"][data-agent-profile-owner="${CSS.escape(shown.owner)}"]`,
          )
        : null
    if (!slot) {
      container.remove()
      focused.current = null
      return
    }
    if (container.parentElement === slot) return
    // Opening a modal first moves focus to its empty body. Restore the control after it joins that active dialog.
    const target = container.contains(document.activeElement) ? document.activeElement : focused.current
    slot.append(container)
    if (target instanceof HTMLElement && target.isConnected && !target.closest('[inert]') && target.checkVisibility())
      target.focus({ preventScroll: true })
  })
  const name = !(shell.phone ? liveShown : shown)
    ? ''
    : (findAgent(shell.snapshot, (shell.phone ? liveShown : shown)!.owner)?.name ?? 'Agent')
  return (
    <>
      <Sheet
        open={shell.phone && liveShown !== null && readable}
        title={name}
        detent="large"
        className="agent-profile-sheet"
        onClose={() => {
          if (shell.phone) shell.closeProfile()
        }}>
        {liveShown && <ProfileSlot owner={liveShown.owner} phone />}
      </Sheet>
      {container
        && shown
        && readable
        && createPortal(
          <AgentProfile
            key={`${shell.snapshot.device.id}:${shown.owner}`}
            shell={shell}
            owner={shown.owner}
            section={shown.section}
            nonce={shown.nonce}
            prefill={shown.prefill}
            phone={shell.phone}
            onClose={shell.closeProfile}
          />,
          container,
        )}
    </>
  )
}

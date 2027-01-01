import { useEffect, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react'

import {
  GENERAL_AGENT_ID,
  type CustomAgent,
  type CustomAgentSummary,
  type HarnessInfo,
  type HostCatalog,
  type ModelRef,
  type WorktreeStart,
} from '@latch-code/protocol'
import { Badge, Button, ICON_STROKE, IconButton, HistoryGlyph, PlusGlyph, CloseGlyph } from '@latch-code/ui'
import { Composer } from '../composer/Composer.tsx'
import { ComposerControl } from '../composer/ComposerControl.tsx'
import { ComposerPermission, type ComposerPermissionState } from '../composer/ComposerPermission.tsx'
import { DraftModelControl } from '../composer/ModelPanel.tsx'
import { readOnSelect, readsOnPermission, useReading } from '../composer/harnessCatalogue.tsx'
import { draftPermission, draftRead } from '../composer/permission.ts'
import { harnessCommandSource } from '../composer/SlashCommands.tsx'
import type { PromptInput } from '../composer/PromptEditor.tsx'
import { FolderControl } from '../composer/FolderControl.tsx'
import { Menu, type MenuSection } from '../components/overlays.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import {
  cliStartMode,
  draftConfig,
  harnessFolderLimit,
  projectGitFolderCount,
  withCliStartMode,
  withLadderMode,
  worktreeProject,
  type ComposerChoice,
} from '../composerChoice.ts'
import { errorMessage, newRequestId } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { useLasting, useMounted } from '../hooks/useMounted.ts'
import { useAttachments } from '../hooks/useAttachments.ts'
import { projectFolders, projectName } from '../projects.tsx'
import { CODE_ROOT_COPY, computerName } from '../core/securityCopy.ts'
import { CONNECTION_COPY } from '../core/hostState.ts'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { AutoTeamEntry, type AutoTeamSelection } from '../teams/AutoTeamEntry.tsx'
import { canHostAutoTeam, supportsAutoTeam, supportsAutoTeamEdits, teamSpecialists } from '../teams/model.ts'
import { newTopicShowing, personalChat } from './chat.ts'
import {
  agentDefaultChoice,
  agentHarnesses,
  agentSessions,
  delegationChoice,
  delegationMode,
  delegationSubmission,
  usesHostModels,
  withAgentDefaultChoice,
  type AgentDraft,
} from './model.ts'
import { useExecutionWrites } from './useExecutionWrites.ts'
import { WriteNotice } from './AgentForm.tsx'
import { DispatchEntry } from './DispatchEntry.tsx'
import { directDispatch } from './directDispatch.ts'
import { CarryResults } from './CarryResults.tsx'
import { carriedText } from './scheduleModel.ts'
import { AGENT_SPACE_COPY } from './spaceCopy.ts'

const COPY = defineCopy(
  {
    clear: '清空上下文',
    clearHint: '下一条消息将带上近期对话',
    clearTeamHint: '普通消息会带上近期对话，自行组队时仅使用本次请求。',
    clearing: '正在确认运行设置…',
    carry: '带入上次成果…',
    noPrevious: '还没有之前的对话',
    inProject: '在项目里做',
    noProject: '不在项目里',
    folderLimit: (limit: number, count: number) => `最多用 ${formatNumber(limit)} 个文件夹，这个项目有 ${formatNumber(count)} 个`,
    more: '更多',
    released: '已在 设置 › 设备 里释放，请移除后重新添加。',
    cannotRun: '这台设备不能开始对话',
    confirming: '正在确认对话',
    continue: '打开对话继续',
    cannotStart: '现在不能开始',
    openWithDraft: '带上草稿打开对话',
    open: '打开对话',
    attachmentsBeforeOpen: '打开对话前请先在此移除附件，再到对话中添加。',
    message: (name: string) => `给${name}发消息`,
    placeholder: (name: string) => `给${name}发消息…`,
    refused: (message: string) => `没有开始：${message}`,
    addAttachmentsAgain: '附件需要重新添加。',
    where: '在哪里做',
    placeLead: '在 ',
    placeTail: ' 做',
    removeProject: '不在这个项目里做',
  },
  {
    clear: 'Clear context',
    clearHint: 'Your next message will include recent conversation',
    clearTeamHint: 'Your next message includes recent chat. Automatic team planning uses only your new request.',
    clearing: 'Checking execution settings…',
    carry: 'Bring in previous results…',
    noPrevious: 'No earlier chats yet',
    inProject: 'Work in a project',
    noProject: 'No project',
    folderLimit: (limit: number, count: number) =>
      `This Harness supports up to ${plural(limit, { one: '{n} folder', other: '{n} folders' })}. This project has ${formatNumber(count)}.`,
    more: 'More',
    released: 'These attachments were released in Settings › Devices. Remove them and add them again.',
    cannotRun: 'This device can’t start sessions',
    confirming: 'Confirming chat',
    continue: 'Open the chat to continue',
    cannotStart: 'Can’t start right now',
    openWithDraft: 'Open chat with draft',
    open: 'Open chat',
    attachmentsBeforeOpen: 'Remove attachments here before opening the chat, then add them there.',
    message: (name: string) => `Message ${name}`,
    placeholder: (name: string) => `Message ${name}…`,
    refused: (message: string) => `Couldn’t start. ${message}`,
    addAttachmentsAgain: 'Add the attachments again.',
    where: 'Where it works',
    placeLead: 'Working in ',
    placeTail: '',
    removeProject: 'Remove this project from the chat',
  },
)

/**
 * A helper's ＋: 带入上次成果 from its earlier topics, and 在项目里做 for this one topic (not for a kept 通用, whose chat
 * the Host keeps out of projects). The Harness, the model, thinking and permission are not here: they are the helper's,
 * in its 设置.
 */
/** No picks: the Agent is not known here, so nothing can start. */
const NO_CHOICE: ComposerChoice = { mode: 'agent', workspaceId: 'default' }

function topicSections({
  catalog,
  harness,
  allowRepositorySelection,
  general,
  workspaceId,
  canCarry,
  onCarry,
  onProject,
}: {
  catalog: HostCatalog
  harness: HarnessInfo | undefined
  allowRepositorySelection: boolean
  general: boolean
  workspaceId: string | undefined
  canCarry: boolean
  onCarry: () => void
  onProject: (id: string) => void
}) {
  const projects = catalog.workspaces.filter(workspace => workspace.id !== 'default')
  const sections: MenuSection[] = [
    {
      id: 'carry',
      items: [
        {
          id: 'carry',
          label: COPY.carry,
          leading: <HistoryGlyph size={14} nonScalingStroke strokeWidth={ICON_STROKE[14]} aria-hidden="true" />,
          ...(canCarry ? {} : { disabled: true, disabledReason: COPY.noPrevious }),
          onSelect: onCarry,
        },
      ],
    },
    ...(!general && projects.length
      ? [
          {
            id: 'project',
            label: COPY.inProject,
            items: [
              {
                id: 'default',
                label: COPY.noProject,
                checked: (workspaceId ?? 'default') === 'default',
                onSelect: () => onProject('default'),
              },
              ...projects.map(project => {
                // The same guards as the project picker: the Host's reason and the Harness's folder limit.
                const folders = projectFolders(project).length
                const limit = harness?.projectFolders?.access === 'all' ? harness.projectFolders.max : undefined
                const blocked =
                  project.unavailable
                  ?? (limit !== undefined && folders > limit && !(allowRepositorySelection && projectGitFolderCount(project) > 0)
                    ? COPY.folderLimit(limit, folders)
                    : undefined)
                return {
                  id: project.id,
                  label: projectName(project),
                  checked: project.id === workspaceId,
                  ...(project.codeRoot ? { tag: <Badge tone="warn">{CODE_ROOT_COPY.badge}</Badge> } : {}),
                  ...(blocked ? { disabled: true, disabledReason: blocked } : {}),
                  onSelect: () => onProject(project.id),
                }
              }),
            ],
          },
        ]
      : []),
  ]
  return sections
}

function TopicPlus({ sections, disabled }: { sections: MenuSection[]; disabled: boolean }) {
  return (
    <Menu
      label={COPY.more}
      placement="top-start"
      sections={sections}
      className="agent-topic-plus"
      trigger={props => <IconButton {...props} icon={PlusGlyph} label={COPY.more} disabled={disabled} className="attachment-button" />}
    />
  )
}

/**
 * The first message uses the Agent's Harness and model. A pending attempt retains its own requestId.
 */
export function NewTopic({
  shell,
  owner,
  agent,
  name,
  offline,
  unreachable,
  draftState,
  lead,
  showing,
  pendingInTranscript = false,
}: {
  /** Whether this input's place is still what is shown when the Host answers a start; an Agent's own new topic by default. */
  showing?: (route: ShellState['route']) => boolean
  shell: ShellState
  /** The words typed, where the place keeps them itself (the 总览 keeps them while its chip changes who is addressed). */
  draftState?: [string, Dispatch<SetStateAction<string>>]
  /** What stands over the input: the 总览's chip of who is addressed. */
  lead?: ReactNode
  /** True when the enclosing AgentChat renders the sent message bubble in its body while starting. */
  pendingInTranscript?: boolean
  owner: string
  /** Absent while the Host withholds it, or once it is gone. */
  agent: CustomAgentSummary | undefined
  name: string
  offline: boolean
  /** Why the Host cannot be reached, in place of the plain no-network words. */
  unreachable?: string | undefined
}) {
  const api = useApi()
  const { snapshot, delegation, access, preferences, coarse, catalog } = shell
  // A kept 通用's chat stays out of projects: the Host refuses a project or a worktree for it.
  const general = owner === GENERAL_AGENT_ID
  const ownDraft = useState('')
  const [draft, setDraft] = draftState ?? ownDraft
  const [choice, setChoice] = useState<ComposerChoice>(() => (agent ? delegationChoice(agent) : NO_CHOICE))
  const [pickedDefaults, setPickedDefaults] = useState<{ model?: ModelRef; engineOptions?: Record<string, string> }>(() => ({
    ...(agent?.model ? { model: agent.model } : {}),
    ...(agent?.engineOptions ? { engineOptions: agent.engineOptions } : {}),
  }))
  const [defaultsError, setDefaultsError] = useState('')
  const revisionRef = useRef(agent?.revision ?? 0)
  const writeQueue = useRef<Promise<boolean>>(Promise.resolve(true))
  // The start point picked in 新工作树 (HEAD or another one), sent as picked.
  const [worktree, setWorktree] = useState<WorktreeStart | undefined>(undefined)
  const [carrying, setCarrying] = useState(false)
  // The first task makes the chat while its form still waits for the answer: this input stays until that chat opens.
  const [dispatching, setDispatching] = useState<'form' | 'opening'>()
  const input = useRef<PromptInput>(null)
  // Where the person is when the Host answers, not when they sent.
  const route = useRef(shell.route)
  const mounted = useMounted()
  useEffect(() => {
    route.current = shell.route
  })
  // A new definition from the Host starts the picks again from its defaults.
  useLasting(() => {
    setChoice(agent ? delegationChoice(agent) : NO_CHOICE)
    setPickedDefaults({
      ...(agent?.model ? { model: agent.model } : {}),
      ...(agent?.engineOptions ? { engineOptions: agent.engineOptions } : {}),
    })
    setDefaultsError('')
    if (agent && agent.revision > revisionRef.current) revisionRef.current = agent.revision
    else if (agent) revisionRef.current = agent.revision
  }, [agent?.id, agent?.revision])
  // The helper's own Harness, never one picked here.
  const harness = agent && agentHarnesses(catalog ?? undefined).find(item => item.id === agent.harnessId)
  const draftReading = useReading(harness)
  const pending = delegation.pendingFor(owner)
  const sending = delegation.sendingFor(owner)
  const reason = delegation.reasonFor(owner)
  const chat = personalChat(snapshot, owner)
  const refused = delegation.refusedFor(owner)
  const execution = useExecutionWrites(shell, owner)
  const switching = execution.saving || execution.held
  const locked = sending || pending !== null || switching
  const attachable = catalog?.features?.attachments === true && access.scopes.has('run')
  const attachments = useAttachments({
    enabled: attachable,
    trayKey: `topic:${owner}`,
    selection: {
      harnessId: harness?.id ?? '',
      workspaceId: choice.workspaceId ?? 'default',
      mode: choice.mode,
      ...(harness?.capabilities.models.owner === 'latch' && choice.model ? { model: choice.model } : {}),
    },
    revision: JSON.stringify([harness?.status, harness?.attachmentsReported ?? null]),
    locked,
  })
  const accepted = (sessionId: string | undefined) => {
    if (!sessionId || !mounted.current) return
    setDraft('')
    setWorktree(undefined)
  }
  const opened = (sessionId: string | undefined) => {
    if (!sessionId || !mounted.current) return
    if (showing ? showing(route.current) : newTopicShowing(route.current, owner)) shell.choose(sessionId)
  }
  // Another device may already have sent the first message on the new Harness. Keep a local draft or pending send intact.
  useEffect(() => {
    if (
      showing
      || locked
      || dispatching
      || offline
      || draft
      || attachments.items.length
      || shell.profileShown
      || chat?.state !== 'ready'
      || !chat.history?.length
    )
      return
    if (newTopicShowing(shell.route, owner)) shell.choose(chat.sessionId)
  }, [showing, locked, dispatching, offline, draft, attachments.items.length, shell, chat, owner])
  // Back online with this Agent's first message unconfirmed: the same request goes once, and the Host answers it from
  // the chat it recorded if it took the first.
  const wasOffline = useRef(offline)
  useEffect(() => {
    const back = wasOffline.current && !offline
    wasOffline.current = offline
    if (back && pending !== null && !sending) void delegation.retry(owner, accepted).then(opened)
  }, [offline])
  useEffect(() => {
    if (refused?.code === 'attachment-released' && attachments.items.some(item => item.ref && item.status !== 'refused'))
      attachments.markReleased(COPY.released)
  }, [refused, attachments.items, attachments.markReleased])
  if (!catalog) return null
  const project = general ? undefined : worktreeProject(catalog, choice, false, worktree)
  const place = general ? undefined : catalog.workspaces.find(item => item.id === choice.workspaceId && item.id !== 'default')
  const sessions = agentSessions(snapshot.tasks, owner)
  const available = agent?.available === true
  const selectedCount = worktree?.from === 'selected-head' ? worktree.folderIds.length : undefined
  const folderLimit = project ? harnessFolderLimit(project, harness, selectedCount) : undefined
  const canStart =
    chat?.state === 'empty' && !switching && !offline && available && harness !== undefined && access.scopes.has('run') && !folderLimit
  const blockReason = switching
    ? COPY.clearing
    : offline
      ? (unreachable ?? CONNECTION_COPY.offline)
      : !access.scopes.has('run')
        ? COPY.cannotRun
        : catalog.features?.singleAgentChat !== true
          ? AGENT_SPACE_COPY.updateChat
          : !chat || chat.state === 'starting'
            ? COPY.confirming
            : chat.state === 'ready'
              ? COPY.continue
              : !available
                ? (agent?.unavailableReason ?? COPY.cannotStart)
                : !harness
                  ? COPY.cannotStart
                  : folderLimit
  const canAutoTeam =
    supportsAutoTeam(catalog, harness)
    && snapshot.device.dataScope === 'all'
    && access.scopes.has('run')
    && !!agent?.canDispatchCode
    && choice.mode === 'agent'
    && !shell.agentMentions.targetId
    && !shell.agentMentions.attempt
  const autoTeamProject = canHostAutoTeam(catalog, general ? undefined : choice.workspaceId)
  const send = async (autoTeam?: AutoTeamSelection): Promise<boolean> => {
    if (
      !harness
      || !canStart
      || locked
      || attachments.preparing
      || (autoTeam && (!canAutoTeam || !autoTeamProject || attachments.items.length > 0))
    )
      return false
    const prompt = draft.trim()
    if (!agent) return false
    const settled = await writeQueue.current
    if (!settled || !mounted.current) return false
    const submission = delegationSubmission({ agent, harness, choice, prompt, worktree, inProject: project !== undefined })
    const ids = await attachments.wait()
    if (!ids || !mounted.current) return false
    const sessionId = await delegation.start(
      {
        ...submission,
        ...(autoTeam ? { autoTeam: true, ...autoTeam } : {}),
        ...(ids.length ? { attachmentIds: ids } : {}),
      },
      accepted,
      { choice: modelChoice ?? choice, catalog },
    )
    opened(sessionId)
    return sessionId !== undefined
  }
  const draftLocked = locked || attachments.preparing
  const canEditDefaults = Boolean(
    agent && !agent.workComputer && harness && chat?.state === 'empty' && access.scopes.has('run') && !offline,
  )
  const baseDraft: AgentDraft | undefined =
    agent && harness
      ? {
          name: agent.name,
          description: agent.description,
          instructions: '',
          harnessId: agent.harnessId,
          mode: delegationMode(harness, agent.mode),
          ...(pickedDefaults.model ? { model: pickedDefaults.model } : {}),
          ...(pickedDefaults.engineOptions ? { engineOptions: pickedDefaults.engineOptions } : {}),
          ...(choice.workspaceId && choice.workspaceId !== 'default' ? { defaultProjectId: choice.workspaceId } : {}),
          skills: [],
        }
      : undefined
  const modelChoice = baseDraft ? agentDefaultChoice(catalog, baseDraft) : undefined
  const applyDefaultChoice = (patch: Partial<ComposerChoice>) => {
    if (!agent || !harness || !baseDraft || !canEditDefaults || draftLocked) return
    const next = withAgentDefaultChoice(catalog, baseDraft, patch)
    setPickedDefaults({
      ...(next.model ? { model: next.model } : {}),
      ...(next.engineOptions ? { engineOptions: next.engineOptions } : {}),
    })
    if (usesHostModels(harness)) setChoice(previous => ({ ...previous, model: next.model }))
    setDefaultsError('')
    const ownerId = agent.id
    writeQueue.current = writeQueue.current.then(async () => {
      try {
        const saved = await api<CustomAgent>(`custom-agents/${encodeURIComponent(ownerId)}`, {
          method: 'PATCH',
          body: {
            requestId: newRequestId(),
            baseRevision: revisionRef.current,
            model: next.model ?? null,
            engineOptions: next.engineOptions ?? null,
          },
        })
        revisionRef.current = saved.revision
        void shell.refresh()
        return true
      } catch (cause) {
        if (mounted.current) setDefaultsError(errorMessage(cause))
        void shell.refresh()
        return false
      }
    })
  }
  const draftCliMode = modelChoice ? cliStartMode(harness, modelChoice.config) : undefined
  const draftPermView =
    harness && modelChoice && !agent?.workComputer
      ? draftPermission(
          harness,
          modelChoice.mode,
          withCliStartMode(draftCliMode, withLadderMode(harness, draftConfig(harness, modelChoice.config)?.config, modelChoice.config)),
          draftRead(harness, access, draftReading),
          access.scopes,
          draftCliMode,
        )
      : undefined
  const draftPermState: ComposerPermissionState | undefined =
    draftPermView && canEditDefaults && !draftLocked
      ? {
          view: draftPermView,
          onChoose: value => {
            if (draftPermView.option) {
              applyDefaultChoice({ config: { ...modelChoice?.config, [draftPermView.option.id]: value } })
            }
          },
          onOpen: () => {
            if (readsOnPermission(api, harness, access)) readOnSelect(api, harness, shell.refresh)
          },
        }
      : draftPermView
        ? { view: draftPermView, onChoose: () => {} }
        : undefined
  // Keep permission and model chips steady while the first message is starting/sending so the input bar never jumps.
  const directEntry = directDispatch(shell, owner)
  const showDraftControls = Boolean(
    agent
    && !agent.workComputer
    && harness
    && modelChoice
    && (chat?.state === 'empty' || chat?.state === 'starting' || sending || pending !== null),
  )
  const computer = access.local ? undefined : computerName(snapshot.hostName)
  const chooseProject = (workspaceId: string) => {
    setChoice(previous => ({ ...previous, workspaceId }))
    setWorktree(undefined)
  }
  const menu = topicSections({
    catalog,
    harness,
    allowRepositorySelection: choice.mode === 'agent',
    general,
    workspaceId: choice.workspaceId,
    canCarry: sessions.length > 0,
    onCarry: () => setCarrying(true),
    onProject: chooseProject,
  })
  const ready = chat?.state === 'ready' && pending === null && !sending && !dispatching ? chat : undefined
  const teamEntry = canAutoTeam && chat?.state === 'empty' && (
    <AutoTeamEntry
      draft={draft}
      open={canStart && !draftLocked}
      projectReady={autoTeamProject}
      editsOffered={supportsAutoTeamEdits(catalog, access.scopes, harness)}
      hasOutsideContent={attachments.items.length > 0}
      completion={{ deviceId: snapshot.device.id, workspaceId: choice.workspaceId, dataScope: snapshot.device.dataScope }}
      specialists={teamSpecialists(snapshot.customAgents, owner)}
      onSend={send}
    />
  )
  const continueChat = ready ? (
    <div className="agent-continue">
      <Button
        variant="primary"
        disabled={attachments.items.length > 0}
        onClick={() => shell.choose(ready.sessionId, () => setDraft(''), draft.trim() ? { appendDraft: draft } : undefined)}>
        {draft.trim() ? COPY.openWithDraft : COPY.open}
      </Button>
      {attachments.items.length > 0 && <p>{COPY.attachmentsBeforeOpen}</p>}
    </div>
  ) : null
  return (
    <div className="agent-delegate">
      {lead}
      {chat?.state === 'empty' && chat.carryContextFrom && agent && access.scopes.has('run') && (
        <div className="agent-carry-context">
          <span>{canAutoTeam && autoTeamProject ? COPY.clearTeamHint : COPY.clearHint}</span>
          <Button
            size="xs"
            variant="ghost"
            disabled={locked || offline || execution.storageBlocked}
            onClick={() => void execution.submit({ baseRevision: agent.revision, clearCarryContext: true })}>
            {COPY.clear}
          </Button>
        </div>
      )}
      {!shell.profileShown && (execution.held || !!chat?.history?.length) && (
        <WriteNotice
          state={execution.state}
          stacked
          onRetry={() => void execution.retry()}
          onAbandon={() => void execution.abandonPending()}
          onReload={() => {
            execution.clear()
            void shell.refresh()
          }}
        />
      )}
      {continueChat}
      {(!ready || draft.trim() || attachments.items.length > 0) && (
        <Composer
          dictationScope={JSON.stringify([shell.snapshot.host.hostId, shell.snapshot.device.id, owner])}
          showSlashButton={false}
          commandSource={harnessCommandSource(harness, ready ? 'session' : 'before-session')}
          agentMentions={shell.agentMentions.source === owner ? shell.agentMentions : undefined}
          textareaRef={input}
          variant="new"
          label={COPY.message(name)}
          placeholder={COPY.placeholder(name)}
          draft={draft}
          onDraft={next => {
            setDraft(next)
            if (refused) delegation.dismissRefused(owner)
            if (defaultsError) setDefaultsError('')
          }}
          pending={pending}
          pendingInTranscript={pendingInTranscript}
          outgoingInTranscript={pendingInTranscript}
          sending={sending}
          error={refused ? COPY.refused(refused.message) : defaultsError}
          {...(refused || defaultsError
            ? {
                onDismissError: () => {
                  if (refused) delegation.dismissRefused(owner)
                  if (defaultsError) setDefaultsError('')
                },
              }
            : {})}
          {...(reason ? { pendingReason: reason } : {})}
          onRetry={() => {
            void delegation.retry(owner, accepted, { choice: modelChoice ?? choice, catalog }).then(opened)
          }}
          {...(pending !== null
            ? {
                onAbandon: () => {
                  const back = delegation.abandon(owner)
                  if (back) {
                    if (pending.attachmentIds?.length) {
                      attachments.clear()
                      attachments.explain(COPY.addAttachmentsAgain)
                    }
                    setDraft(previous => (previous.trim() ? previous : back.text))
                  }
                },
              }
            : {})}
          canSend={canStart}
          {...(blockReason ? { blockReason } : {})}
          onSubmit={() => {
            void send()
          }}
          sendKey={preferences.sendKey}
          coarse={coarse}
          secondary={
            !lead
            && directEntry && (
              <DispatchEntry
                shell={shell}
                owner={owner}
                draft={draft}
                attached={attachments.items.length > 0}
                reason={directEntry.reason}
                onOpen={open => setDispatching(last => (open ? 'form' : last === 'form' ? undefined : last))}
                onStarted={(used, sessionId) => {
                  setDraft(previous => (previous === used ? '' : previous))
                  setDispatching('opening')
                  void shell.refresh().finally(() => {
                    opened(sessionId)
                    if (mounted.current) setDispatching(undefined)
                  })
                }}
              />
            )
          }
          attachments={attachable ? attachments : undefined}
          attachmentMenu={menu}
          controls={
            !attachable || showDraftControls ? (
              <>
                {!attachable && <TopicPlus sections={menu} disabled={draftLocked || offline} />}
                {showDraftControls && modelChoice && (
                  <>
                    <ComposerControl name="permission">
                      <ComposerPermission permission={draftPermState} externalAgent={harness?.level === 'L3' ? name : undefined} draft />
                    </ComposerControl>
                    <ComposerControl name="model">
                      <DraftModelControl
                        withLevel
                        selectedCount={selectedCount}
                        catalog={catalog}
                        choice={modelChoice}
                        onChoice={applyDefaultChoice}
                        access={access}
                        disabled={!canEditDefaults || draftLocked}
                        onManageModels={shell.owner ? shell.manageProviders : undefined}
                        onProvidersChanged={() => {
                          void shell.refresh()
                        }}
                        onRead={shell.refresh}
                        computer={computer}
                      />
                    </ComposerControl>
                  </>
                )}
              </>
            ) : undefined
          }
          below={
            // One quiet line under the input, the same as under a new Code session's: where the work happens, then the
            // other way to hand it out.
            place || teamEntry ? (
              <div className="place-line agent-delegate-where" role="group" aria-label={COPY.where}>
                {place && (
                  <span className="agent-delegate-place">
                    <span className="agent-delegate-project">
                      {COPY.placeLead}
                      <VisibleText text={projectName(place)} />
                      {COPY.placeTail}
                    </span>
                    {place.id !== agent?.defaultProjectId && (
                      <IconButton
                        icon={CloseGlyph}
                        size="xs"
                        label={COPY.removeProject}
                        disabled={draftLocked || offline}
                        onClick={() => {
                          chooseProject(agent?.defaultProjectId ?? 'default')
                        }}
                      />
                    )}
                  </span>
                )}
                {project && (
                  <FolderControl
                    project={project}
                    worktree={worktree}
                    onWorktree={setWorktree}
                    disabled={draftLocked || offline}
                    repositories
                  />
                )}
                {teamEntry}
              </div>
            ) : undefined
          }
        />
      )}
      {!ready && sessions.length > 0 && (
        <CarryResults
          sessions={sessions}
          disabled={draftLocked}
          phone={shell.phone}
          asked={carrying}
          onClosed={() => {
            setCarrying(false)
          }}
          onCarry={results => {
            setDraft(previous => carriedText(previous, results))
            requestAnimationFrame(() => {
              input.current?.focus({ preventScroll: true })
            })
          }}
        />
      )}
    </div>
  )
}

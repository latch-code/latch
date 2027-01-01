import { draftFigures } from '../composer/imageReferences.ts'
import { useConversationReferences } from '../conversation/useConversationReferences.tsx'
import { firstMessageReferences } from '../conversation/conversationDraft.ts'
import { SHELL_COPY } from './copy.ts'
import { removeAgentAnswers } from '../core/sessionDrafts.ts'
import { SIDE_QUESTION_COPY, useCodeSideQuestionEditor, useCodeSideQuestions } from '../conversation/CodeSideQuestions.tsx'
import { useEffect, useMemo, useRef, useState } from 'react'
import { FAILURE_ACTION_LABEL, failureAction, type FailureStep } from '../conversation/failureAction.ts'
import { Eraser, GitFork } from 'lucide-react'
import {
  AUTO_CONTINUE_CONFIG_ID,
  NOT_ACCEPTED_5XX,
  type HarnessInfo,
  type HostCatalog,
  type ModelRef,
  type QueuedPromptContent,
  type SessionConfigOption,
  type TaskSummary,
  type WorkspaceInfo,
} from '@latch-code/protocol'
import {
  Button,
  CloseGlyph,
  IconButton,
  Collapse,
  Hint,
  Icon,
  InlineNotice,
  FolderGlyph,
  HistoryGlyph,
  MessageGlyph,
  LockGlyph,
  ShieldAlertGlyph,
  TerminalGlyph,
  CopyButton,
  Drawer,
  ValuePicker,
} from '@latch-code/ui'
import { escapeHiddenCharacters, VisibleText } from '../components/VisibleText.tsx'
import {
  draftConfig,
  findHarness,
  harnessName,
  isModeStartChoice,
  nothingInstalled,
  projectFor,
  sameModel,
  loginHarness,
  servicePick,
  moveTargets,
  sessionAccounts,
  startConfig,
  startPicks,
  cliStartMode,
  withCliStartMode,
  withLadderMode,
  withStartChoices,
  worktreeProject,
} from '../composerChoice.ts'
import { harnessCommandSource } from '../composer/SlashCommands.tsx'
import { hasLatchSlash } from '../composer/latchActions.ts'
import { sentPrompts } from '../composer/promptHistory.ts'
import { loadOlderHistory } from '../core/sessionHistory.ts'
import { FORK_CONTINUATION_PROMPT, forkSource } from '../forkChoice.ts'
import { APPROVAL_COPY, CODE_ROOT_COPY } from '../core/securityCopy.ts'
import { CONNECTION_COPY } from '../core/hostState.ts'
import { projectOf } from '../sessions.ts'
import { seedWaiting } from '../history/model.ts'
import { basename, isActive } from '../format.ts'
import { scopedTemplates } from '../hooks/usePromptTemplates.ts'
import { useDraftSelect } from '../hooks/draftStore.ts'
import { snapshotAuthority } from '../core/useHarness.ts'
import { useHarnessCommandsState } from '../hooks/useHarnessCommands.ts'
import { ApprovalDrawer } from '../composer/ApprovalDrawer.tsx'
import { Composer } from '../composer/Composer.tsx'
import { AutoTeamEntry } from '../teams/AutoTeamEntry.tsx'
import { TeamEntry } from '../teams/TeamEntry.tsx'
import { TeamStartComposer } from '../teams/TeamStartComposer.tsx'
import { canHostAutoTeam, canStartTeam, supportsAutoTeam, supportsAutoTeamEdits, teamOpen, teamSpecialists } from '../teams/model.ts'
import { isPersonalChat, topicOwner } from '../agents/chat.ts'
import { DispatchEntry } from '../agents/DispatchEntry.tsx'
import { directDispatch } from '../agents/directDispatch.ts'
import { agentDefaultChoice, chatOwnerForRun, delegationMode, findAgent, speakerOf } from '../agents/model.ts'
import { draftRound, leadTeamOf, memberChoices, useTeamRound } from '../teams/rounds.ts'
import { MemberTile } from '../teams/teamPrimitives.tsx'
import { TEAM_COPY, memberWords } from '../teams/copy.ts'
import { ComposerQuotaResetNotice, HarnessLimitChip, ServiceBudgetChip } from '../usage/UsageChip.tsx'
import { ComposerControl, openControlWhenShown } from '../composer/ComposerControl.tsx'
import { composerActions } from './composerActions.ts'
import { MoreMenu } from '../composer/Footer.tsx'
import { canSwitchBranch } from '../composer/BranchSwitch.tsx'
import { FolderControl } from '../composer/FolderControl.tsx'
import { SessionVitalsLine } from '../composer/VitalsStrip.tsx'
import {
  defaultModelOf,
  DraftHarnessControl,
  forkBusy,
  SessionHarnessControl,
  terminalResumeBusy,
  terminalResumeHandedOff,
  terminalResumeRouted,
  type SessionFork,
  type SessionTerminalResume,
} from '../composer/ModelControl.tsx'
import { errorMessage } from '../core/api.ts'
import { terminalFills } from '../panel/terminal/fills.ts'
import { DraftModelControl, SessionModelControl } from '../composer/ModelPanel.tsx'
import { ComposerPermission, type ComposerPermissionState } from '../composer/ComposerPermission.tsx'
import { ConfigFeedback, useSlowWrite } from '../composer/ThinkingControl.tsx'
import { composerOptions, configUnknownBar, ownModelName, REASONING_COPY } from '../composer/modelReasoning.ts'
import { draftPermission, draftRead, permissionView } from '../composer/permission.ts'
import { helperPermissionBlocked } from '../agents/personWords.ts'
import { forgetSelection } from '../handoffs/transcriptSelection.ts'
import { prefetchOnDraft, readOnSelect, readOnSlash, readsOnPermission, useReading } from '../composer/harnessCatalogue.tsx'
import { QuestionDrawer, useQuestionDrawer } from '../composer/QuestionDrawer.tsx'
import { QueueEditForm } from '../composer/QueueEditForm.tsx'
import { RejectNoteForm } from '../composer/RejectNoteForm.tsx'
import { QueueDrawer } from '../composer/QueueDrawer.tsx'
import { BackgroundStrip } from '../composer/BackgroundStrip.tsx'
import { GoalStrip } from '../composer/GoalStrip.tsx'
import { WorkspaceRecovery } from '../composer/WorkspaceRecovery.tsx'
import { InlineConfirm } from '../components/InlineConfirm.tsx'
import { ModeSwitch, ProjectPicker } from '../components/Pickers.tsx'
import { HarnessInstallCard, RemoteSetupCard, SetupCard } from '../newSession/NewSession.tsx'
import { StartSlot } from '../newSession/StartColumn.tsx'
import { StartComputer } from '../newSession/StartComputer.tsx'
import { hostView } from '../core/permissions.ts'
import { DraftLoginNotice } from '../components/HarnessLogin.tsx'
import { loginSurface } from '../panel/terminal/loginRuns.ts'
import { SendingMessage } from '../components/SendingMessage.tsx'
import {
  askSideQuestion,
  currentSideQuestion,
  ReplaceSideQuestionDialog,
  sideQuestionBlock,
  sideQuestionOf,
  sideQuestionRefusal,
  type SideQuestion,
} from '../conversation/SideQuestion.tsx'
import type { ShellState } from './useShellLayout.tsx'
import { privateSession } from './frontSession.ts'
import { RouteWarning } from '../agents/parts.tsx'
import { defineCopy } from '../core/i18n.ts'

const COMPOSER_COPY = defineCopy(
  {
    service: (harness: string) => `${harness} 用的模型服务`,
    privateChat: '私下聊',
    readOnly: '只读',
    runRecord: '记录只读，内容不会带入对话',
    currentChat: '打开当前对话',
    queueNotice: '排队消息无法搜索对话记录或项目会话。如需查询，请等本轮结束再发送。',
    rebuild: '第一条消息会把重建的对话文字一起发给',
    fork: (title: string) => `从「${title}」分叉`,
    moved: (title: string) => `接着「${title}」聊`,
    editFirst: (title: string) => `改写「${title}」的第一条`,
    askIn: '想在 ',
    askAfter: ' 里做什么？',
    ask: '想做什么？',
    pickProject: '选一个项目',
    addProject: '添加项目…',
    place: '在哪里开始',
    purpose: '模式',
    regular: '常规',
    creation: '创造模式',
    creatorTitle: '想为 Latch 做什么？',
    creatorHelp: '用对话制作插件、界面，或组合技能和工具。在专用文件夹以 Agent 模式开发，插件经你审阅和启用后生效。',
    creatorUnsupported: '请选择支持创造模式的 Harness。',
    creatorPrompt: '描述想要的功能、界面或工作方法',
    busy: '正在切换，请稍后。',
    messagePending: '请先确认上一条消息的发送结果。',
    dispatchReadOnly: '对话权限是「只看不改」，不能派活。',
    startingSettings: '显示发送时的选择，正在等待 Harness 确认设置。',
    pendingSettings: '下一条消息发出前会先设置这些选择。',
    accountIdle: '会话空闲后才能换账号',
    autoContinue: '截断时自动续写',
    autoContinueHelp: '单次输出达到长度上限（max_tokens）时自动续写，每轮最多 3 次',
    workItemReference: '待办不支持会话引用，请移除引用或直接新建会话。',
    sessions: '输入消息 · @ 引用会话',
    sessionsAndCommands: '输入消息 · @ 引用会话 · / 选择命令',
    sources: '输入消息 · @ 引用会话或文件',
    sourcesAndCommands: '输入消息 · @ 引用会话或文件 · / 选择命令',
    files: '输入消息 · @ 引用文件',
    commands: '输入消息 · / 选择命令',
    filesAndCommands: '输入消息 · @ 引用文件 · / 选择命令',
  },
  {
    service: (harness: string) => `Model service used by ${harness}`,
    privateChat: 'Private chat',
    readOnly: 'Read-only',
    runRecord: 'Read-only record. Its contents stay here.',
    currentChat: 'Open current chat',
    queueNotice: 'Queued messages can’t search chat history or project sessions. To search, send after this turn ends.',
    rebuild: 'The first message sends the reconstructed conversation to',
    fork: (title: string) => `Fork from “${title}”`,
    moved: (title: string) => `Continue “${title}”`,
    editFirst: (title: string) => `Edit the first message of “${title}”`,
    askIn: 'What should we build in ',
    askAfter: '?',
    ask: 'What should we build?',
    pickProject: 'Choose a project',
    addProject: 'Add project…',
    place: 'Where it starts',
    purpose: 'Mode',
    regular: 'Standard',
    creation: 'Creation mode',
    creatorTitle: 'What should we make for Latch?',
    creatorHelp:
      'Create plugins, interfaces or combinations of skills and tools with an agent in a dedicated folder. A plugin takes effect once you review and enable it.',
    creatorUnsupported: 'Choose a Harness that supports creation mode.',
    creatorPrompt: 'Describe the feature, interface or workflow you want',
    busy: 'Switching. Try again in a moment.',
    messagePending: 'Check the delivery of your previous message first.',
    dispatchReadOnly: 'This chat is set to “Read only”, so it can’t hand out tasks.',
    startingSettings: 'Showing the submitted choices while the Harness confirms the settings.',
    pendingSettings: 'These choices are set before the next message is sent.',
    accountIdle: 'Change accounts once the session is idle',
    autoContinue: 'Auto-continue on truncation',
    autoContinueHelp: 'Automatically continue up to 3 times per turn when output hits max_tokens',
    workItemReference: 'Remove conversation references to use a task, or start a new session directly.',
    sessions: 'Message · @ conversations',
    sessionsAndCommands: 'Message · @ conversations · / commands',
    sources: 'Message · @ conversations or files',
    sourcesAndCommands: 'Message · @ conversations or files · / commands',
    files: 'Message · @ mention files',
    commands: 'Message · / commands',
    filesAndCommands: 'Message · @ files · / commands',
  },
)

/** The message on its way, until the Host lists it. */
export function SendingBubble({ shell }: { shell: ShellState }) {
  const { sendingView } = shell
  if (!sendingView) return null
  return <SendingMessage key={sendingView.submission.requestId} view={sendingView} />
}

/** Saved projects by their newest session, newest first: the project list's 最近使用, read from the sessions themselves. */
export function recentProjects(tasks: readonly TaskSummary[], workspaces: readonly WorkspaceInfo[]): string[] {
  const newest = new Map<string, number>()
  for (const task of tasks) {
    const id = projectOf(task, workspaces)?.id
    const at = Date.parse(task.updatedAt)
    if (id === undefined || id === 'default' || !Number.isFinite(at)) continue
    if (at > (newest.get(id) ?? -Infinity)) newest.set(id, at)
  }
  return [...newest].sort((a, b) => b[1] - a[1]).map(([id]) => id)
}

/**
 * The start page's headline over its input: 「想在 〈项目〉 里做什么？」, the project's name with a dotted underline that
 * opens the project list (its hover: the whole name and where it is). With no project chosen it asks 「想做什么？」 and
 * the small line 「选一个项目」 under it opens the list; that line keeps its height when it is empty, so the input under
 * the headline stays put. What the list offers (不选项目, adding one, the reason a folder was refused) is the project
 * picker's own. With no saved project yet, where this device adds projects, the small line is 「添加项目…」 and opens the
 * system's folder panel at once; a refusal stands over the headline. A project that left the Host leaves only the way to
 * choose again: the notice says why.
 */
function HomeHeadline({ shell }: { shell: ShellState }) {
  const { catalog, choice, newChoicesLocked, access, owner, openSettings, createProject, projectAsk, chooseProject } = shell
  // Going on with another Harness is not a new question: the conversation so far stands where the headline would.
  if (!catalog || shell.submission.fork?.moved) return null
  if (shell.creator)
    return (
      <div className="home-headline" data-backdrop-clear="">
        <h2 className="home-headline-ask">{COMPOSER_COPY.creatorTitle}</h2>
        <div className="home-headline-sub" />
      </div>
    )
  const project = catalog.workspaces.find(item => item.id === choice.workspaceId && item.id !== 'default')
  const name = project ? escapeHiddenCharacters(project.name || basename(project.path)) : undefined
  const missing = shell.homeComposerState.block?.kind === 'project-required'
  if (!missing && name && shell.route.projectId === project?.id)
    return (
      <div className="home-headline" data-backdrop-clear="" data-project-direct="">
        <h2 className="home-headline-ask">
          {COMPOSER_COPY.askIn}
          <span className="home-headline-project">{name}</span>
          {COMPOSER_COPY.askAfter}
        </h2>
        <div className="home-headline-sub" />
      </div>
    )
  const firstProject = createProject && !catalog.workspaces.some(item => item.id !== 'default')
  const picker = (face: string | undefined) => (
    <ProjectPicker
      inline
      access={access}
      headless={shell.headless}
      catalog={catalog}
      value={project?.id ?? (choice.projectSkipped ? 'default' : undefined)}
      disabled={newChoicesLocked}
      harness={catalog.harnesses.find(item => item.id === choice.harnessId)}
      allowRepositorySelection={choice.mode === 'agent' && !shell.submission.fork}
      onManage={owner || shell.remoteControl ? () => openSettings('workspaces') : undefined}
      onCreate={createProject}
      onChange={id => {
        chooseProject(id)
        if (missing && shell.route.projectId) shell.showHome()
      }}
      openRequest={projectAsk.request}
      notice={projectAsk.notice}
      onClosed={projectAsk.clearNotice}
      recent={recentProjects(shell.snapshot.tasks, catalog.workspaces)}
      {...(face !== undefined ? { face } : {})}
    />
  )
  if (missing)
    return (
      <div className="home-headline" data-backdrop-clear="" data-missing-project="">
        {picker(COMPOSER_COPY.pickProject)}
      </div>
    )
  return (
    <div className="home-headline" data-backdrop-clear="">
      <h2 className="home-headline-ask">
        {name ? (
          <>
            {COMPOSER_COPY.askIn}
            <span className="home-headline-project">{picker(name)}</span>
            {COMPOSER_COPY.askAfter}
          </>
        ) : (
          COMPOSER_COPY.ask
        )}
      </h2>
      <div className="home-headline-sub">
        {!name
          && (firstProject ? (
            <button
              type="button"
              className="home-headline-add"
              data-add-project=""
              disabled={newChoicesLocked}
              onClick={() => {
                projectAsk.clearNotice()
                createProject()
              }}>
              {COMPOSER_COPY.addProject}
            </button>
          ) : (
            <span className="home-headline-pick">{picker(COMPOSER_COPY.pickProject)}</span>
          ))}
      </div>
      {!name && firstProject && projectAsk.notice && (
        <StartSlot at="above">
          <InlineNotice tone="error">{projectAsk.notice}</InlineNotice>
        </StartSlot>
      )}
    </div>
  )
}

/**
 * Where a session outside a saved project works, as 设置 names it: the Host's 默认文件夹 (不选项目 there, for a session or
 * one of 我的 Agent), never that folder's own name; a folder of its own goes by its name.
 */
export function placeName(summary: Pick<TaskSummary, 'cwd' | 'workspaceId' | 'sessionFolder'>): string | undefined {
  if (!summary.cwd) return undefined
  return summary.workspaceId === 'default' && !summary.sessionFolder ? SHELL_COPY.defaultFolder : basename(summary.cwd)
}

/** The sentence a fork's input starts with, as a fork from a turn's footer does. */

/**
 * Opens one of the four controls once the page that holds it is drawn, as its key would: the new-session page mounts
 * its own composer after the session's goes, so the trigger is looked for over the next frames.
 */

/**
 * A refused send's own next steps beside its reason, when its code names one this device can take. The text stayed in
 * the input, so 重试 sends it again; it is offered for a Harness that could not start, which may start the next time.
 */
export function composerFailure(
  code: string | undefined,
  owner: boolean,
  openSettings: (section: 'engines' | 'providers') => void,
  retry: () => void,
): { errorActions?: Array<{ label: string; run: () => void }> } {
  const step = failureAction(code)
  // The Harness answered with an error of its own (a session in use elsewhere): nothing was taken, and it may pass.
  if (step === 'retry' && code !== undefined && NOT_ACCEPTED_5XX.has(code))
    return { errorActions: [{ label: FAILURE_ACTION_LABEL.retry, run: retry }] }
  if (step !== 'model' && step !== 'harness' && step !== 'providers') return {}
  const actions: Array<{ label: string; run: () => void }> = []
  if ((owner ? OWNER_FAILURE_STEPS : DEVICE_FAILURE_STEPS).includes(step))
    actions.push({ label: FAILURE_ACTION_LABEL[step], run: () => takeFailureStep(step, openSettings) })
  if (step === 'harness') actions.push({ label: FAILURE_ACTION_LABEL.retry, run: retry })
  return actions.length ? { errorActions: actions } : {}
}

/** The failure steps a device takes: anyone may pick another model; only the owner changes 设置. */
export const OWNER_FAILURE_STEPS: readonly FailureStep[] = ['harness', 'model', 'providers']
export const DEVICE_FAILURE_STEPS: readonly FailureStep[] = ['model']

/**
 * The accounts the model panel offers a session. An Agent's own chat stays on one session store, so it moves only between
 * the accounts that share it.
 */
export function panelAccounts(
  catalog: HostCatalog | undefined,
  owner: HarnessInfo | undefined,
  running: HarnessInfo | undefined,
  personal: boolean,
): HarnessInfo[] {
  const accounts = sessionAccounts(catalog, owner, running)
  if (!personal) return accounts
  const shared = accounts.filter(
    account => account.id === running?.id || (account.sessionStore !== undefined && account.sessionStore === running?.sessionStore),
  )
  return shared.length > 1 ? shared : []
}

/** Takes a failure's next step: the composer's model menu, or the section of 设置 its fix is in. */
export function takeFailureStep(
  step: Exclude<FailureStep, 'reseed' | 'continue-turn'>,
  openSettings: (section: 'engines' | 'providers') => void,
): void {
  if (step === 'model') openControlWhenShown('model', 10, false)
  else openSettings(step === 'harness' ? 'engines' : 'providers')
}

/**
 * One of the composer's four controls, named for what a key that opens it looks for: the trigger is the button inside.
 * The pickers come from `@latch-code/ui` and draw their own trigger, so the name sits on this wrapper.
 */

/** The draft's real start choices, for the home's input. */
function useDraftHarnessCommands(shell: ShellState, enabled: boolean) {
  const { catalog, chosenHarness, choice, access, submission } = shell
  const queryEnabled =
    enabled
    && !!chosenHarness
    && !!chosenHarness.commandCatalogue
    && chosenHarness.status === 'ready'
    && access.scopes.has('view')
    && shell.connection === 'connected'
    && submission.pending === null
    && submission.fork === null
  const service = queryEnabled ? servicePick(catalog, chosenHarness, choice.config) : undefined
  const model = service ?? choice.model
  const picks = queryEnabled
    ? startConfig(chosenHarness, choice.config).filter(
        pick => !service || chosenHarness?.catalogue?.options.find(option => option.id === pick.configId)?.category !== 'model',
      )
    : []
  const project = queryEnabled ? catalog?.workspaces.find(item => item.id === (choice.workspaceId ?? 'default')) : undefined
  const provider = queryEnabled && model ? catalog?.providers.find(item => item.id === model.providerId) : undefined
  // A local keystroke must not rebuild and sort the project's session versions.
  const scope = useMemo(
    () =>
      queryEnabled
        ? JSON.stringify([
            shell.snapshot.instanceId,
            shell.snapshot.host.hostId,
            shell.snapshot.device.id,
            shell.snapshot.device.dataScope,
            shell.snapshot.device.scopes,
            chosenHarness.commandCatalogue?.generation,
            chosenHarness.commandCatalogue?.checked,
            chosenHarness.commandCatalogue?.reportedAt,
            Boolean(submission.worktree),
            project && [project.id, project.path, project.unavailable, project.folders],
            provider && [provider.id, provider.kind, model && provider.modelCapabilities?.[model.model]],
            shell.snapshot.tasks
              .filter(task => task.harnessId === chosenHarness.id && (task.workspaceId ?? 'default') === (choice.workspaceId ?? 'default'))
              .map(task => [task.id, task.commandsVersion ?? ''])
              .sort(([left], [right]) => left!.localeCompare(right!)),
          ])
        : '',
    [queryEnabled, shell.snapshot, chosenHarness, submission.worktree, project, provider, model?.model, choice.workspaceId],
  )
  const authority = snapshotAuthority(shell.snapshot)
  return useHarnessCommandsState(
    queryEnabled
      ? {
          harnessId: chosenHarness.id,
          workspaceId: choice.workspaceId,
          mode: choice.mode,
          ...(model ? { model } : {}),
          ...(picks.length ? { config: picks } : {}),
          ...(submission.worktree ? { worktree: true } : {}),
        }
      : undefined,
    scope,
    authority,
  )
}

/** The input of the open session, or the home's, which starts one. */
export function SessionComposer({
  shell: base,
  home = false,
  workItem = false,
  pendingInTranscript = false,
  visible = true,
  historyHint,
  sidePanel,
}: {
  shell: ShellState
  home?: boolean
  workItem?: boolean
  pendingInTranscript?: boolean
  visible?: boolean
  historyHint?: string | undefined
  sidePanel?: SideQuestion | undefined
}) {
  const shell = home
    ? { ...base, ...base.homeComposerState, composerRef: pendingInTranscript ? base.composerRef : base.homeComposerRef }
    : base.inputTarget === 'new'
      ? {
          ...base,
          submission: {
            ...base.submission,
            readDraft: () => base.sessionInput.storedDraft,
            pending: base.sessionInput.pending,
            sending: base.sessionInput.sending,
            pendingReason: base.sessionInput.pendingReason,
            sendingElsewhere: base.sessionInput.sendingElsewhere,
            error: base.sessionInput.error,
            errorCode: base.sessionInput.errorCode,
            sendingMessage: base.sessionInput.sendingMessage,
          },
          preparingSend: base.sessionInput.preparingSend,
          abandoning: base.sessionInput.abandoning,
          sendingView: base.sessionInput.sendingView,
          attachmentDraft: base.sessionInput.attachments,
        }
      : base
  const {
    chosenHarness,
    current,
    summary,
    composerRef,
    actionError,
    configBusy,
    configFeedback,
    clearConfigFeedback,
    catalog,
    access,
    owner,
    canQueue,
    steer,
    harnessInfo,
    runningInfo,
    submission,
    choice,
    attachmentDraft,
    setSubmissionDraft,
    mentionChoice,
    sendDraft,
    sendSplitDraft,
    retryDraft,
    abandonPending,
    abandoning,
    pendingQueued,
    setConfig,
    refreshConfig,
    retryConfig,
    abandonConfig,
    block,
    chosenScopeCaption,
    gate,
    sessionBlock,
    earlierDraft,
    rejectionNote,
    codeRootChoice,
    currentModel,
    effectiveModel,
    run,
    placeholder,
    coarse,
    preferences,
    phone,
    promptTemplates,
    openSettings,
    startNew,
    manageProviders,
    selectedId,
    refresh,
    approvals,
    approvalIndex,
    setApprovalIndex,
    gateFor,
    approvalBusy,
    statuses,
    onDecide,
    setToast,
    newChoicesLocked,
    workspaceChanged,
    recoveryProjects,
    setRecoveryProjects,
    cancelling,
    choose,
  } = shell
  // While the new-session input has the text, this one stands aside with the session's own draft, and typing there
  // does not render it.
  const parked = !home && base.inputTarget === 'new'
  const liveText = useDraftSelect(base.submission.draftStore, text => (parked ? '' : text))
  const draftText = parked ? base.sessionInput.storedDraft : liveText
  const sideQuestions = useCodeSideQuestions()
  const sideQuestionEditor = useCodeSideQuestionEditor('composer')
  const draftCommandsEnabled = visible && selectedId === null && (!home || shell.route.start === true)
  const draftPrefetchEnabled = draftCommandsEnabled && !newChoicesLocked && shell.connection === 'connected'
  const { catalogue: cachedCommands, loading: commandsLoading } = useDraftHarnessCommands(shell, draftCommandsEnabled)
  const commandsMissing = !commandsLoading && cachedCommands === undefined && submission.pending === null && submission.fork === null
  useEffect(() => {
    if (draftPrefetchEnabled) prefetchOnDraft(shell.api, chosenHarness, access, refresh, commandsMissing)
  }, [draftPrefetchEnabled, chosenHarness, access, refresh, commandsMissing])
  const commandHarness = selectedId === null ? chosenHarness : harnessInfo
  const manageEngines = owner ? () => openSettings('engines') : undefined
  // A refusal the new session's own block already says (a Harness found too old once sent) is said there once.
  const refusal = selectedId === null && block !== null && submission.error === block.message ? '' : submission.error
  // The open session leads a team: its members after `@`, and a draft that names them goes to them as a round.
  const leadTeam =
    catalog?.features?.teams && access.scopes.has('run') && selectedId !== null && current?.summary.id === selectedId
      ? leadTeamOf(shell.snapshot.teams, selectedId)
      : undefined
  const choices = leadTeam ? memberChoices(leadTeam, shell.snapshot.tasks) : undefined
  const textOnly =
    (attachmentDraft?.items.length ?? 0) > 0 || (mentionChoice?.refs.length ?? 0) > 0 || draftText.includes('[conversation-ref:')
  const named = choices ? draftRound(draftText, choices, mentionChoice.refs) : undefined
  const roundDraft = named && textOnly ? { ...named, ready: false, reason: TEAM_COPY.textOnly } : named
  const teamRound = useTeamRound(leadTeam?.id, refresh)
  const roundFailure = teamRound.status.state === 'failed' && teamRound.status.key === draftText ? teamRound.status.reason : ''
  const sendRound = async () => {
    if (!roundDraft?.ready) return
    const sent = await teamRound.send(
      roundDraft.itemIds.map(itemId => ({ itemId, prompt: roundDraft.prompt })),
      draftText,
    )
    if (sent) setSubmissionDraft('')
  }
  // A text rebuild sends its rebuilt conversation with the first message, to the service that answers it.
  const seedService =
    current && current.summary.id === selectedId && seedWaiting(current.summary, current.messages)
      ? (current.summary.providerId && shell.providerName(current.summary.providerId))
        || COMPOSER_COPY.service(runningInfo ? harnessName(runningInfo) : 'Harness')
      : undefined
  // Latch's own sentences name the computer on any page but the Latch app on it.
  const computer = access.local ? undefined : shell.computer
  const lastMessage = current?.summary.id === selectedId ? current?.messages.at(-1) : undefined
  // Sessions this page handed to the terminal, each with the message that was last then: the caption under the input
  // goes by itself once the conversation has a newer one, sent from here or anywhere else.
  const [terminalHandoffs, setTerminalHandoffs] = useState<ReadonlyMap<string, string>>(() => new Map())
  const handedToTerminal = lastMessage !== undefined && terminalHandoffs.get(current?.summary.id ?? '') === lastMessage.id
  // The latest turn into a new session, where the Host can fork and this device may start one. The Host refuses a turn
  // that has not ended, so the row says to wait instead.
  const fork: SessionFork | undefined =
    current && lastMessage && catalog?.features?.fork === true && access.scopes.has('run')
      ? {
          ...(shell.active ? { blocked: forkBusy() } : {}),
          onFork: () => {
            const draft = draftText.trim() ? draftText : FORK_CONTINUATION_PROMPT
            shell.startNewDraft({ draft }, () => {
              submission.setFork({
                taskId: current.summary.id,
                upToMessageId: lastMessage.id,
                title: current.summary.title,
                choice: {
                  harnessId: current.summary.harnessId,
                  workspaceId: projectFor(catalog, current.summary),
                  mode: current.summary.mode ?? 'agent',
                },
                source: forkSource(current, harnessInfo),
              })
              if (!phone) openControlWhenShown('harness')
            })
          },
          // The same conversation on another Harness that is ready here: its record goes along, and the two read as one.
          moves: moveTargets(catalog, current.summary, harnessInfo)
            .slice(0, 8)
            .map(item => ({
              harness: item,
              onMove: () => {
                const draft = draftText
                shell.startNewDraft({ draft }, () => {
                  submission.setFork({
                    taskId: current.summary.id,
                    upToMessageId: lastMessage.id,
                    moved: true,
                    title: current.summary.title,
                    choice: {
                      harnessId: item.id,
                      workspaceId: projectFor(catalog, current.summary),
                      mode: current.summary.mode ?? 'agent',
                    },
                    source: forkSource(current, harnessInfo),
                  })
                })
              },
            })),
        }
      : undefined
  const terminalResume: SessionTerminalResume | undefined =
    current
    && lastMessage
    && !seedService
    && catalog?.features?.terminal === true
    && runningInfo?.terminalResume === true
    && access.local
    && access.scopes.has('run')
      ? {
          ...(current.summary.modelRoute
            ? { blocked: terminalResumeRouted() }
            : shell.active || current.summary.status === 'waiting-approval' || current.questions?.some(item => !item.asyncReply)
              ? { blocked: terminalResumeBusy() }
              : {}),
          onResume: () => {
            const sessionId = current.summary.id
            const handedAt = lastMessage.id
            void shell
              .api<{ command: string }>(`tasks/${encodeURIComponent(sessionId)}/terminals/resume`, { method: 'POST' })
              .then(answer => {
                // The Host has stopped its process by now, so the caption holds even if typing the command fails.
                setTerminalHandoffs(before => new Map(before).set(sessionId, handedAt))
                return terminalFills.request(shell.api, sessionId, answer.command)
              })
              .catch((cause: unknown) => {
                setToast({ text: errorMessage(cause), tone: 'error' })
              })
          },
        }
      : undefined
  const draftReading = useReading(chosenHarness)
  const startingChoice = selectedId === null ? undefined : shell.startingChoice
  const delegationAccepted = selectedId === null ? undefined : shell.delegation.acceptedForSession(selectedId)
  // A personal Agent's persistent chat exposes model, thinking and permission directly on its composer bar while
  // keeping its Harness fixed; old read-only helper topics keep no live controls.
  const speaker =
    selectedId !== null
      ? speakerOf(shell.snapshot, summary ?? (delegationAccepted ? { agent: { customAgentId: delegationAccepted.owner } } : undefined))
      : undefined
  const personalAgentChat =
    speaker !== undefined
    && gate.kind !== 'stopped'
    && ((!!summary && isPersonalChat(shell.snapshot, summary)) || (summary === undefined && delegationAccepted !== undefined))
  const personalAgentRecord = personalAgentChat
    ? findAgent(shell.snapshot, (summary ? topicOwner(summary) : undefined) ?? delegationAccepted?.owner ?? '')
    : undefined
  const delegationStart =
    selectedId !== null
    && (!current || ((current.activity?.phase === 'starting' || current.activity?.phase === 'tracking') && !current.config?.length))
      ? delegationAccepted?.choice && delegationAccepted.catalog
        ? { choice: delegationAccepted.choice, catalog: delegationAccepted.catalog }
        : personalAgentRecord && !personalAgentRecord.workComputer && catalog
          ? {
              choice: agentDefaultChoice(catalog, {
                name: personalAgentRecord.name,
                description: personalAgentRecord.description,
                instructions: '',
                harnessId: personalAgentRecord.harnessId,
                mode: delegationMode(findHarness(catalog, personalAgentRecord.harnessId), personalAgentRecord.mode),
                ...(personalAgentRecord.model ? { model: personalAgentRecord.model } : {}),
                ...(personalAgentRecord.engineOptions ? { engineOptions: personalAgentRecord.engineOptions } : {}),
                ...(personalAgentRecord.defaultProjectId ? { defaultProjectId: personalAgentRecord.defaultProjectId } : {}),
                skills: [],
              }),
              catalog,
            }
          : undefined
      : undefined
  const displayedChoice = startingChoice?.choice ?? delegationStart?.choice ?? choice
  // What the Host still holds of the session's start, which the next send sets first: after a first turn stopped before
  // it was set, and on a page or device that did not send it. This page's own start under way shows its submitted choices.
  const heldChoices = selectedId !== null && !startingChoice && current?.summary.id === selectedId ? current.startChoices : undefined
  // Choices the Host carries across a new context or an account move repeat what the session already reports: only a
  // choice the report does not show yet changes what is drawn.
  const startChoices = heldChoices?.some(
    choice => current?.config?.find(option => option.id === choice.configId)?.currentValue !== choice.value,
  )
    ? heldChoices
    : undefined
  const permissionOpenRef = useRef(false)
  const modelOpenRef = useRef(false)
  const activeRunning = runningInfo ?? harnessInfo
  const sessionConfig = withStartChoices(current?.config ?? [], startChoices)
  // The chips show them as a draft would, over what the agent reported, from what the Harness lists: what follows the
  // model is the chosen model's. The open panels stay with the live session, with the choices marked where it offers them.
  const pendingStart =
    startChoices?.length && summary && catalog
      ? {
          choice: {
            mode: summary.mode ?? 'agent',
            harnessId: activeRunning?.id ?? summary.account ?? summary.harnessId,
            config: startPicks(
              findHarness(catalog, activeRunning?.id ?? summary.account ?? summary.harnessId),
              startChoices,
              current?.config,
            ),
          },
          catalog,
        }
      : undefined
  const shownStart = startingChoice ?? pendingStart ?? delegationStart
  const shownChoice = shownStart?.choice ?? choice
  const draftHarness = shownStart ? findHarness(shownStart.catalog, shownChoice.harnessId) : chosenHarness
  // The mode the Harness's own CLI is configured for, where this start would take it: shown as the one it starts in.
  const draftCliMode = cliStartMode(draftHarness, shownChoice.config)
  const draftMode =
    selectedId === null || shownStart
      ? draftPermission(
          draftHarness,
          shownChoice.mode,
          withCliStartMode(
            draftCliMode,
            withLadderMode(draftHarness, draftConfig(draftHarness, shownChoice.config)?.config, shownChoice.config),
          ),
          draftRead(draftHarness, access, draftReading),
          access.scopes,
          draftCliMode,
        )
      : undefined
  const shownStartHint =
    startingChoice || delegationStart || current?.activity?.phase === 'starting' || current?.activity?.phase === 'tracking'
      ? COMPOSER_COPY.startingSettings
      : COMPOSER_COPY.pendingSettings
  const permission =
    selectedId === null
      ? draftMode
      : !summary
        ? undefined
        : permissionView({
            harness: harnessInfo,
            mode: summary.mode,
            ...(current?.permission ? { permission: current.permission } : {}),
            config: sessionConfig,
            access,
            ...(gate.kind === 'open' ? {} : { locked: gate.kind === 'read-only' ? gate.text : SHELL_COPY.noInput }),
          })
  const pendingModeChoice = startChoices?.some(choice => isModeStartChoice(choice, current?.config)) === true
  const hasDeferredModel =
    startChoices?.some(
      choice =>
        choice.category === 'model'
        || (current?.config?.some(option => option.category === 'model' && option.id === choice.configId) ?? false),
    ) === true
  const pendingModelChoice =
    startChoices?.some(
      choice =>
        !isModeStartChoice(choice, current?.config)
        && choice.category !== 'collaboration'
        && !(current?.config?.some(option => option.category === 'collaboration' && option.id === choice.configId) ?? false),
    ) === true
  // Keep any active full-bypass (`amber` / `data-lock`) warning visible on the trigger chip while the running turn still executes in it.
  const livePermission =
    selectedId !== null && summary && pendingModeChoice && shell.active
      ? permissionView({
          harness: harnessInfo,
          mode: summary.mode,
          ...(current?.permission ? { permission: current.permission } : {}),
          config: current?.config ?? [],
          access,
          ...(gate.kind === 'open' ? {} : { locked: gate.kind === 'read-only' ? gate.text : SHELL_COPY.noInput }),
        })
      : undefined
  const shownPermissionSubmitted =
    startingChoice || delegationStart
      ? draftMode
        ? { view: draftMode, hint: shownStartHint }
        : undefined
      : pendingStart && pendingModeChoice && permission
        ? { view: livePermission?.amber ? livePermission : permission, hint: shownStartHint }
        : undefined
  const chooseOption = (option: SessionConfigOption, value: string) => {
    // A draft keeps the pick for its start; a session takes it now.
    if (selectedId === null) {
      submission.updateChoice({ config: { ...choice.config, [option.id]: value } })
      return
    }
    if (configBusy.has(selectedId)) return
    void Promise.resolve(setConfig(option.id, value))
  }
  const switchSessionModel = (model: ModelRef | undefined) => {
    if (!summary) return
    shell.clearAction(summary.id)
    submission.setOverride(summary.id, model && sameModel(model, currentModel) ? undefined : model)
  }
  const baseOtherOptions =
    selectedId === null
      ? composerOptions(draftConfig(draftHarness, shownChoice.config)?.config ?? [], draftHarness?.capabilities.models.owner === 'latch')
      : composerOptions(sessionConfig, harnessInfo?.capabilities.models.owner === 'latch')
  const autoContinueOption: SessionConfigOption | undefined =
    selectedId !== null
    && current !== null
    && current.summary.id === selectedId
    && harnessInfo?.capabilities.models.owner === 'harness'
    && !summary?.personal
    && access.scopes.has('run')
      ? {
          id: AUTO_CONTINUE_CONFIG_ID,
          name: COMPOSER_COPY.autoContinue,
          description: COMPOSER_COPY.autoContinueHelp,
          kind: 'boolean',
          currentValue: current.autoContinue === true ? 'true' : 'false',
          options: [
            { value: 'true', name: 'true' },
            { value: 'false', name: 'false' },
          ],
        }
      : undefined
  const otherOptions = autoContinueOption ? [...baseOtherOptions, autoContinueOption] : baseOtherOptions
  // A new-context send that did not start has cleared it on the Host already: there is nothing left to keep.
  const hostCleared = current?.contextCleared === true && current.summary.id === selectedId
  const showControls =
    (speaker === undefined && (selectedId === null || (!!summary && !summary.personal && gate.kind !== 'stopped'))) || personalAgentChat
  const composerAccounts = panelAccounts(catalog, harnessInfo, activeRunning, personalAgentChat)
  // After the start receipt the first summary can still be in flight. Only the submitted controls may be drawn then.
  const awaitingSummary = (!!startingChoice || !!delegationStart) && !summary && gate.kind === 'open'
  // What only the session's detail tells (its mode, what it used) is drawn with the conversation, never guessed before it.
  const awaitingDetail = selectedId !== null && !!summary && !current && !shownStart && !shell.sessionError
  const permissionChange = selectedId !== null ? configFeedback.get(selectedId) : undefined
  // The permission is a control of its own, right after the Harness: its glyph on the line, its modes in its popover.
  const configRequest = selectedId === null ? undefined : shell.configRequests.current.get(selectedId)
  const modeId = configRequest?.blocksSend === 'permission' ? configRequest.configId : permission?.option?.id
  const permissionWriting = selectedId !== null && modeId !== undefined && configBusy.get(selectedId) === modeId
  const slowPermission = useSlowWrite(permissionWriting)
  const slowConfig = useSlowWrite(selectedId !== null && configBusy.has(selectedId))
  const permissionPending = slowPermission
  const composerPermission: ComposerPermissionState | undefined =
    permission && catalog && (selectedId === null || summary)
      ? {
          // While another of the session's settings keeps waiting, the other modes wait for it, with why; a fast write
          // settles without flashing every segment disabled.
          view:
            selectedId !== null && slowConfig && permission.rows
              ? {
                  ...permission,
                  rows: permission.rows.map(row =>
                    row.current || row.disabledReason ? row : { ...row, disabledReason: COMPOSER_COPY.busy },
                  ),
                }
              : permission,
          onChoose: value => {
            if (!permission.option) return
            if (selectedId === null) {
              chooseOption(permission.option, value)
              return
            }
            if (configBusy.has(selectedId)) return
            void setConfig(permission.option.id, value, { inPlace: () => permissionOpenRef.current })
          },
          ...(permissionPending ? { pending: true } : {}),
          ...(permissionChange && modeId !== undefined && permissionChange.configId === modeId
            ? { feedback: <ConfigFeedback feedback={permissionChange} onRefresh={refreshConfig} /> }
            : {}),
          onOpen: () => {
            permissionOpenRef.current = true
            if (selectedId === null && !newChoicesLocked && chosenHarness && readsOnPermission(shell.api, chosenHarness, access)) {
              readOnSelect(shell.api, chosenHarness, refresh)
            }
          },
          onClose: () => {
            permissionOpenRef.current = false
            if (selectedId !== null) clearConfigFeedback(selectedId, [modeId])
          },
        }
      : undefined
  const helperBlocked =
    selectedId !== null && helperPermissionBlocked(current, permissionChange?.kind === 'unknown' ? permissionChange.configId : undefined)
  const permissionBlocked =
    helperBlocked || (modeId !== undefined && permissionChange?.kind === 'unknown' && permissionChange.configId === modeId)
  const settingsBlock = permissionBlocked
    ? SHELL_COPY.unverified
    : configRequest?.unknown && configRequest.blocksSend === 'model'
      ? REASONING_COPY.unknown
      : undefined
  const worktreeOffer = selectedId === null ? worktreeProject(catalog, choice, submission.fork !== null, submission.worktree) : undefined
  const selectedCount = worktreeOffer && submission.worktree?.from === 'selected-head' ? submission.worktree.folderIds.length : undefined
  const branchSwitchable = canSwitchBranch(shell.snapshot, shell.access, shell.connection)
  const status = (() => {
    // A session's input has no status line: where it works and what it used are the title row's. Only a route that
    // needs saying (a service the next turn fails on, a turn that went around Latch) is said, in its own short line.
    if (!summary || (!speaker && summary.personal)) return null
    return summary.modelRoute && catalog ? <RouteWarning catalog={catalog} route={summary.modelRoute} /> : null
  })()
  // A note for the shown approval is being written: its form takes the input's place, over the untouched draft.
  const noteMode = rejectionNote?.open ? rejectionNote : undefined
  const noting = noteMode !== undefined
  // A note whose approval went without the person: why, and the words, to put back in the input or copy.
  const noteLeft = home ? undefined : base.rejection.left
  const shownApprovalId = approvals[Math.min(approvalIndex, approvals.length - 1)]?.id
  const [queueEdit, setQueueEdit] = useState<{ sessionId: string; deviceId: string; id: string; content: QueuedPromptContent }>()
  // A queue edit has its own draft and uploads. Its content stays with the device and session that opened it.
  const editing =
    queueEdit
    && !home
    && current?.summary.id === queueEdit.sessionId
    && selectedId === queueEdit.sessionId
    && shell.snapshot.device.id === queueEdit.deviceId
    && gate.kind === 'open'
    && !noting
    && !shell.preparingSend
    && !submission.pending
    && !submission.sending
      ? queueEdit
      : undefined
  if (queueEdit && !editing) setQueueEdit(undefined)
  const editedIndex = editing ? (current?.queue?.findIndex(item => item.id === editing.id) ?? -1) : -1
  const editedItem = current?.queue?.[editedIndex]
  // Optional message replies never replace an approval or borrow the composer for an answer.
  const firstQuestion = current?.questions?.[0]
  const question =
    firstQuestion?.asyncReply
    && (approvals.length || shell.retainedDetail || shell.frozenAt !== undefined || selectedId !== current?.summary.id)
      ? undefined
      : firstQuestion
  const questionBlocked = (() => {
    if ((question?.dispatch || question?.asyncReply) && shell.connection !== 'connected')
      return shell.connection === 'offline' ? CONNECTION_COPY.offline : SHELL_COPY.reconnecting
    if (!question?.asyncReply) return undefined
    if (settingsBlock) return settingsBlock
    if (permissionWriting) return COMPOSER_COPY.busy
    if (submission.pending || submission.sending || shell.preparingSend) return COMPOSER_COPY.messagePending
    return undefined
  })()
  const questionActions = {
    privateSession: privateSession(current?.summary) || privateSession(summary),
    deviceId: shell.snapshot.device.id,
    canAnswer: gate.kind === 'open' && sessionBlock === undefined && questionBlocked === undefined,
    onChanged: refresh,
    onSettledElsewhere: (text: string) => setToast({ text, tone: 'ok' }),
  }
  const asked = useQuestionDrawer(question, selectedId ?? '', questionActions)
  // A dispatch needs its own explicit decision. The composer still holds the person's next message.
  const composerQuestion = asked?.question.asyncReply ? undefined : asked
  const answersQuestion =
    composerQuestion !== undefined
    && !composerQuestion.question.dispatch
    && !composerQuestion.question.canDecline
    && !composerQuestion.locked
    && gate.kind === 'open'
    && !earlierDraft.held
  const canDeliver =
    gate.kind === 'open' && sessionBlock === undefined && !submission.pending && !shell.retainedDetail && shell.connection === 'connected'
  // Keyed, in order: the stack slides each one in and out as it comes and goes.
  const drawers = [
    current && workspaceChanged.has(current.summary.id) && (
      <WorkspaceRecovery
        key="recovery"
        source={current}
        workspaces={catalog?.workspaces ?? []}
        workspaceId={recoveryProjects.get(current.summary.id)}
        onWorkspaceChange={workspaceId => setRecoveryProjects(previous => new Map(previous).set(current.summary.id, workspaceId))}
        forkSupported={catalog?.features?.fork === true}
        harness={harnessInfo}
        runGate={
          access.scopes.has('run') && harnessInfo?.status === 'ready'
            ? { allowed: true }
            : { allowed: false, reason: SHELL_COPY.restoreAccess }
        }
        phase={submission.pending ? 'unknown' : submission.sending || cancelling.has(current.summary.id) ? 'busy' : 'idle'}
        onFork={(taskId, upToMessageId, workspaceId) => {
          const draft = draftText
          shell.startNewDraft({ draft }, () => {
            submission.setFork({
              taskId,
              upToMessageId,
              title: current.summary.title,
              choice: { harnessId: current.summary.harnessId, workspaceId, mode: current.summary.mode ?? 'agent' },
              source: forkSource(current, harnessInfo),
            })
          })
        }}
      />
    ),
    asked && (
      <QuestionDrawer
        key="question"
        presentation="conversation"
        state={asked}
        asker={speaker?.name ?? (activeRunning ? harnessName(activeRunning) : 'Harness')}
        canAnswer={questionActions.canAnswer}
        disabledReason={questionBlocked}
        onOther={
          editing
            ? undefined
            : () => {
                earlierDraft.release()
                composerRef.current?.focus()
              }
        }
      />
    ),
    approvals.length > 0 && (
      <ApprovalDrawer
        key="approval"
        presentation="conversation"
        builtin={summary?.harnessId === 'standard'}
        {...(speaker ? { requester: speaker.name } : {})}
        approvals={approvals}
        messages={current?.messages ?? []}
        index={approvalIndex}
        onIndex={setApprovalIndex}
        gateFor={gateFor}
        busy={approvalBusy}
        statuses={statuses}
        onDecide={onDecide}
        canRetry={shell.canRetryApproval}
        onCheck={shell.checkApproval}
        canTrustPluginTool={shell.canTrustPluginTool}
        onTrustPluginTool={shell.trustPluginTool}
        {...(shell.access.admin ? { onOpenDevices: () => shell.openSettings('devices') } : {})}
        rejectWithNote={noteMode?.ready}
        noting={noting}
        {...(rejectionNote && !noting && !editing ? { onRejectWithNote: rejectionNote.begin } : {})}
        onInspectSubagent={shell.inspectSubagent}
        {...(run ? { onStop: run.onCancel } : {})}
      />
    ),
    noteLeft && !noting && (
      <Drawer key="note-left" className="note-left-drawer" label={APPROVAL_COPY.noteTitle}>
        <p role="status">
          {noteLeft.why === 'locked'
            ? APPROVAL_COPY.noteLeftLocked
            : noteLeft.why === 'elsewhere'
              ? APPROVAL_COPY.noteLeftElsewhere
              : APPROVAL_COPY.noteLeftSettled}
        </p>
        <span className="banner-actions">
          {noteLeft.why !== 'locked' && (
            <Button
              size="xs"
              onClick={() => {
                const input = composerRef.current
                if (!input || input.disabled) return
                const before = input.value.trim() === '' ? '' : '\n\n'
                input.focus({ preventScroll: true })
                input.setSelectionRange(input.value.length, input.value.length)
                if (input.insertText(before + noteLeft.text)) noteLeft.dismiss()
              }}>
              {APPROVAL_COPY.noteBack}
            </Button>
          )}
          <CopyButton size="xs" label={APPROVAL_COPY.noteCopy} text={noteLeft.text} />
          <IconButton size="xs" label={APPROVAL_COPY.noteLeftDismiss} icon={CloseGlyph} onClick={noteLeft.dismiss} />
        </span>
      </Drawer>
    ),
    selectedId !== null && (submission.clearing || hostCleared) && (
      <Drawer key="clearing" className="clearing-drawer" label={SHELL_COPY.clearContext}>
        <Icon icon={Eraser} size={14} />
        <p role="status">
          <strong>{SHELL_COPY.nextContext}</strong>
          {hostCleared && <span>{SHELL_COPY.cleared}</span>}
        </p>
        {!hostCleared && (
          <Button size="xs" onClick={() => shell.armClear(false)}>
            {SHELL_COPY.keepContext}
          </Button>
        )}
      </Drawer>
    ),
    // The previous Host instance's queue is not this one's: nothing of it is shown to act on until the new record arrives.
    selectedId !== null && selectedId === current?.summary.id && !shell.retainedDetail && current.queue && current.queue.length > 0 && (
      <QueueDrawer
        key={`queue:${selectedId}`}
        sessionId={selectedId}
        items={current.queue}
        canSend={canDeliver}
        deliveryBlocked={permissionWriting ? COMPOSER_COPY.busy : settingsBlock}
        canRemove={access.scopes.has('run') && shell.connection === 'connected'}
        queueControl={catalog?.features?.queueControl === true}
        queueResume={catalog?.features?.queueResume === true}
        runId={current.summary.runId ?? current.summary.live?.runId}
        steerRunId={steer ? current.summary.runId : undefined}
        steerAttachments={current.steerAttachments}
        interruptRunId={catalog?.features?.queueInterrupt ? current.summary.runId : undefined}
        stopping={shell.cancelState !== 'idle'}
        running={shell.active || current.approvals.length > 0}
        goalActive={current.goal?.status === 'active'}
        hasApprovals={current.approvals.length > 0}
        editingId={editing?.id}
        onEdit={
          composerQuestion || noting || submission.sending || shell.preparingSend
            ? undefined
            : (id, content) => setQueueEdit({ sessionId: selectedId, deviceId: shell.snapshot.device.id, id, content })
        }
        onRemovedUnknown={text => setToast({ text, tone: 'error' })}
        onChanged={refresh}
      />
    ),
  ]
  // A command goes as a message of its own, so it never uses up what was chosen for the next one, nor waits twice.
  const goalBlocked = (command: string) =>
    !canDeliver
    || settingsBlock !== undefined
    || permissionWriting
    || submission.sending
    || shell.preparingSend
    || hostCleared
    || (selectedId !== null && submission.hasNextChoice(selectedId))
    || (shell.active && !shell.canQueue && !shell.canSteerDraft(command, false))
    || current?.queue?.some(item => item.text === command) === true
  const words = placeholder
  // /btw: a side question beside this session, offered where its Harness can fork into a chat; it never joins the turn.
  // The name is Latch's with the built-in Harness only: any other Harness receives its own `/btw`.
  const sideOffered =
    selectedId !== null
    && !!current
    && current.summary.id === selectedId
    && !!summary
    && !summary.personal
    && access.scopes.has('run')
    && hasLatchSlash(harnessInfo)
  const sideRefusal = sideOffered ? sideQuestionRefusal(catalog, harnessInfo) : undefined
  const sideQuestion = sideOffered && !sideRefusal ? sideQuestionOf(draftText) : undefined
  // `/btw …` where it is not available stays in the input with the reason; it never goes to the Harness.
  const sideBlocked = sideQuestionBlock(draftText, sideOffered, sideRefusal)
  // No network on this device: the text stays a draft, and Enter obeys the same gate as the button.
  const offline = shell.connection === 'offline'
  const mayAskSide =
    current
    && sideOffered
    && !sideRefusal
    && visible
    && !offline
    && gate.kind === 'open'
    && !sessionBlock
    && !settingsBlock
    && !submission.pending
    && !submission.sending
      ? current
      : undefined
  const [replaceSide, setReplaceSide] = useState<{ draft: string; question: string; requestId: string }>()
  const replacement =
    mayAskSide && sidePanel && replaceSide?.requestId === sidePanel.body.requestId && replaceSide.draft === draftText
      ? replaceSide
      : undefined
  if (replaceSide && !replacement) setReplaceSide(undefined)
  const sendSideQuestion = (question: string) => {
    if (!mayAskSide || !question) return
    const previous = currentSideQuestion(shell.api, mayAskSide.summary.id)
    if (previous) {
      const draft = sideQuestion === question ? draftText : `/btw ${question}`
      if (draft !== draftText) setSubmissionDraft(draft)
      setReplaceSide({ draft, question, requestId: previous.body.requestId })
      return
    }
    const sent = askSideQuestion(shell.api, mayAskSide, question, projectFor(catalog, mayAskSide.summary), shell.active)
    if (sent) setSubmissionDraft('')
  }
  const answer = composerQuestion
    ? answersQuestion
      ? {
          kind: 'question' as const,
          onSubmit: () => {
            const reply = removeAgentAnswers(draftText).trim()
            if (!reply) return
            if (composerQuestion.answerOther(reply)) setSubmissionDraft('')
          },
        }
      : undefined
    : sideQuestion !== undefined && current
      ? {
          kind: 'question' as const,
          onSubmit: () => sendSideQuestion(sideQuestion),
        }
      : undefined
  // A Harness on its own login shows its subscription's limits; a draft or session on one of Latch's services shows that
  // service's budget instead, never the subscription's.
  const showHomeChrome = home && !pendingInTranscript
  const startOwnConfig = shownStart ? draftConfig(draftHarness, shownChoice.config)?.config : undefined
  const startOwnModel =
    startOwnConfig?.find(option => option.category === 'model')?.currentValue
    ?? ownModelName(startOwnConfig)
    ?? (shownStart ? defaultModelOf(draftHarness) : undefined)
  const startService = shownStart && catalog && draftHarness ? servicePick(catalog, draftHarness, shownChoice.config) : undefined
  const draftService = selectedId === null && catalog && chosenHarness ? servicePick(catalog, chosenHarness, choice.config) : undefined
  const sessionService =
    selectedId === null || !summary
      ? undefined
      : (summary.modelRoute?.providerId ?? (harnessInfo?.capabilities.models.owner === 'latch' ? summary.providerId : undefined))
  const serviceId = draftService?.providerId ?? sessionService ?? (!summary ? startService?.providerId : undefined)
  // A session's limits are the account it runs as, scoped to the model in use when the Harness groups limits by model.
  const ownLogin =
    selectedId === null ? (draftService ? undefined : chosenHarness) : !serviceId ? (summary ? runningInfo : draftHarness) : undefined
  const draftOwnConfig = selectedId === null ? draftConfig(chosenHarness, choice.config)?.config : undefined
  const ownModel =
    selectedId === null
      ? (draftOwnConfig?.find(option => option.category === 'model')?.currentValue
        ?? ownModelName(draftOwnConfig)
        ?? defaultModelOf(chosenHarness))
      : ((startingChoice ? startOwnModel : undefined)
        ?? current?.config?.find(option => option.category === 'model')?.currentValue
        ?? ownModelName(current?.config)
        ?? summary?.model
        ?? startOwnModel)
  const spendRevision = shell.active
    ? `active:${summary?.id ?? ''}:${Math.floor((Date.parse(summary?.updatedAt ?? '') || 0) / 15_000)}`
    : `settled:${summary?.id ?? ''}:${summary?.status ?? ''}:${current?.history?.total ?? current?.messages.length ?? 0}`
  const usageChip = !catalog ? undefined : serviceId ? (
    <ServiceBudgetChip
      providerId={serviceId}
      name={catalog.providers.find(provider => provider.id === serviceId)?.name ?? serviceId}
      revision={spendRevision}
    />
  ) : ownLogin && ownLogin.capabilities.models.owner === 'harness' ? (
    <HarnessLimitChip harness={ownLogin} model={ownModel} active={shell.active} />
  ) : undefined
  const quotaReset =
    !serviceId && ownLogin && ownLogin.capabilities.models.owner === 'harness' ? (
      <ComposerQuotaResetNotice
        harness={ownLogin}
        model={ownModel}
        supported={Boolean(catalog?.features?.quotaReset && ownLogin.capabilities.models.quotaReset)}
        asks={access.scopes.has('run')}
        offline={offline}
        active={shell.active}
      />
    ) : undefined
  const quotaResetNotice = quotaReset && showHomeChrome ? <StartSlot at="above">{quotaReset}</StartSlot> : quotaReset
  // Where in the project the new session starts, one quiet line under the input: the computer, then the project folder
  // or a new worktree, then the branch. The project itself is the headline's.
  const teamAvailable = Boolean(catalog?.features?.teams && access.scopes.has('run'))
  const homePlace = showHomeChrome ? (
    <div className="place-line home-place" role="group" aria-label={COMPOSER_COPY.place}>
      <StartComputer
        hostId={hostView(base.snapshot)?.hostId}
        // Where this device may not start sessions, another computer is the way on: only a start under way holds it.
        disabled={newChoicesLocked && (access.legacy || access.scopes.has('run'))}
        draftText={draftText}
        onSelectInline={nextHostId => {
          base.switchStartComputer(nextHostId, draftText, attachmentDraft.items.length > 0)
        }}
        onTransferredDraft={() => {
          if (!attachmentDraft.items.length) setSubmissionDraft('')
        }}
        onAddComputer={base.canAddComputer ? () => openSettings('computers', { addComputer: true }) : undefined}
      />
      {(teamAvailable || base.creatorAvailable || base.creator || base.teamMode) && !submission.fork && !base.board && (
        <span>
          <ValuePicker
            lazy
            label={COMPOSER_COPY.purpose}
            value={base.creator ? 'creator' : base.teamMode ? 'team' : 'regular'}
            size="xs"
            width="lg"
            align="start"
            disabled={newChoicesLocked}
            onValueChange={next => {
              if (next === 'team') {
                base.chooseTeamMode(true)
              } else {
                base.chooseTeamMode(false)
                base.chooseCreator(next === 'creator')
              }
            }}
            options={[
              { value: 'regular', label: COMPOSER_COPY.regular },
              ...(teamAvailable || base.teamMode
                ? [
                    {
                      value: 'team',
                      label: TEAM_COPY.modeLabel,
                      description: TEAM_COPY.modeHelp,
                      ...(base.referenceModeBlock ? { disabledReason: base.referenceModeBlock } : {}),
                    },
                  ]
                : []),
              ...(base.creatorAvailable || base.creator
                ? [
                    {
                      value: 'creator',
                      label: COMPOSER_COPY.creation,
                      description: COMPOSER_COPY.creatorHelp,
                      ...(!base.creatorAvailable || !chosenHarness?.pluginCreation || !chosenHarness.modes.includes('agent')
                        ? { disabledReason: COMPOSER_COPY.creatorUnsupported }
                        : base.creatorBlockedReason
                          ? { disabledReason: base.creatorBlockedReason }
                          : {}),
                    },
                  ]
                : []),
            ]}
          />
        </span>
      )}
      {!base.creator && worktreeOffer && (
        <FolderControl
          project={worktreeOffer}
          worktree={submission.worktree}
          onWorktree={submission.setWorktree}
          disabled={newChoicesLocked}
          branch={catalog?.workspaces.find(item => item.id === choice.workspaceId)?.branch}
          starts
          switchBranch={branchSwitchable}
        />
      )}
      {!phone && showControls && !base.teamMode && <span className="home-place-end">{usageChip}</span>}
    </div>
  ) : undefined
  // What the running turn takes from the input: queued behind it, or added to it now.
  const teamFigureIssue =
    catalog?.features?.attachments && selectedId !== null && attachmentDraft
      ? draftFigures(draftText, attachmentDraft).issue?.message
      : undefined
  const hasAttachments = (attachmentDraft?.items.length ?? 0) > 0
  const followUpQueueable = canQueue && !answer && (!hasAttachments || catalog?.features?.queueAttachments === true)
  const followUpSteerable = steer && !answer && shell.canSteerDraft(draftText, hasAttachments)
  // The input can take a request for the agent: nothing runs, waits or is being sent.
  const teamPrepare =
    gate.kind === 'open'
    && !shell.active
    && !sessionBlock
    && !sideBlocked
    && !settingsBlock
    && !answer
    && !submission.pending
    && !submission.sending
  // This session would take a message now, as the send button would: queued behind a running turn where the Host queues.
  const teamSend =
    !offline
    && gate.kind === 'open'
    && sessionBlock === undefined
    && !sideBlocked
    && !settingsBlock
    && !answer
    && !submission.pending
    && !submission.sending
    && (!shell.active || canQueue)
  const canSend =
    !offline
    && !(home && base.creator && base.creatorBlocked)
    && gate.kind === 'open'
    && (selectedId === null ? block === null : sessionBlock === undefined)
    && !sideBlocked
    && !settingsBlock
  const commands = selectedId === null ? cachedCommands?.commands : current?.commands
  const skills = selectedId === null ? cachedCommands?.skills : current?.skills
  const firstTurn = !!seedService || (!!summary?.agent && !current?.messages.some(message => message.role === 'user'))
  const source = cachedCommands?.source ?? (commands === undefined && (selectedId === null || firstTurn) ? 'before-session' : 'session')
  const readingDraftCommands = selectedId === null && !firstTurn && commands === undefined && (commandsLoading || draftReading)
  const requestDraftCommands =
    draftPrefetchEnabled && !firstTurn
      ? () => {
          if (commandsMissing) readOnSlash(shell.api, chosenHarness, access, refresh)
        }
      : undefined
  const actions = composerActions(shell, 'slash', sendSideQuestion)
  const templates = scopedTemplates(
    promptTemplates,
    selectedId === null
      ? (choice.workspaceId ?? catalog?.defaults.workspaceId)
      : summary && catalog
        ? projectOf(summary, catalog.workspaces)?.id
        : undefined,
    selectedId === null ? choice.harnessId : summary?.harnessId,
  )
  // During a turn or an answer, the placeholder says how to send that message.
  const showHints = canSend && !shell.active && !composerQuestion && !answer && !submission.pending && !submission.sending && !speaker
  const mentionFiles = showHints && mentionChoice.enabled && (selectedId === null ? !!mentionChoice.workspaceId : !!summary?.cwd)
  const chooseCommand =
    showHints
    && (selectedId === null ? choice.mode !== 'chat' : summary?.mode !== 'chat')
    && (actions.some(action => !action.unavailable) || !!commands?.length || !!skills?.length || templates.length > 0)
  const referenceDestination = home
    ? !workItem && !pendingInTranscript && !base.marketplaceOverHome
      ? base.draftReferenceTarget
      : undefined
    : current?.canReferenceConversation
        && current.summary.id === selectedId
        && !shell.agentMentions.targetId
        && !shell.agentMentions.attempt
        && !sideQuestionEditor
      ? current.summary
      : undefined
  const referenceTarget =
    !parked && visible && !answer && !editing && !noting && !submission.pending && !submission.sending && !shell.preparingSend && canSend
      ? referenceDestination
      : undefined
  const checkFirstMessage = home && !base.creator && !submission.pending && !submission.sending && !pendingInTranscript
  const referenceBlock = useMemo(() => {
    if (!checkFirstMessage) return
    const result = firstMessageReferences(draftText, workItem ? undefined : base.draftReferenceTarget?.selected)
    return workItem && result.blocked ? COMPOSER_COPY.workItemReference : result.blocked
  }, [checkFirstMessage, draftText, base.draftReferenceTarget, workItem])
  const references = useConversationReferences(
    JSON.stringify([shell.snapshot.instanceId, shell.snapshot.device.id, shell.snapshot.device.dataScope]),
    referenceTarget,
    shell.snapshot.tasks,
    composerRef,
    setToast,
    catalog,
    phone,
  )
  const inputHint = () => {
    if (showHints && referenceTarget) {
      if (mentionFiles) return chooseCommand ? COMPOSER_COPY.sourcesAndCommands : COMPOSER_COPY.sources
      return chooseCommand ? COMPOSER_COPY.sessionsAndCommands : COMPOSER_COPY.sessions
    }
    if (mentionFiles) return chooseCommand ? COMPOSER_COPY.filesAndCommands : COMPOSER_COPY.files
    return chooseCommand ? COMPOSER_COPY.commands : words
  }
  const sentMessages = current?.messages
  const prompts = useMemo(() => (sentMessages ? sentPrompts(sentMessages) : undefined), [sentMessages])
  // ↑ past the oldest prompt held reads one page before it, only then.
  const olderSessionId = current?.history?.hasOlder ? current.summary.id : undefined
  const olderPrompts = useMemo(() => (olderSessionId ? () => loadOlderHistory(olderSessionId) : undefined), [olderSessionId])
  const personalAutoTeam =
    !home
    && !seedService
    && current
    && selectedId === current.summary.id
    && isPersonalChat(shell.snapshot, current.summary)
    && !current.summary.archived
    && current.summary.mode !== 'chat'
    && supportsAutoTeam(catalog, harnessInfo)
    && shell.snapshot.device.dataScope === 'all'
    && access.scopes.has('run')
    && !!(current.summary.generalChat
      ? shell.snapshot.generalAgent?.canDispatchCode
      : shell.snapshot.customAgents?.find(agent => agent.id === current.summary.agent?.customAgentId && !agent.workComputer)
          ?.canDispatchCode)
    && !shell.snapshot.teams?.some(team => team.leadSessionId === current.summary.id && teamOpen(team))
    && !shell.agentMentions.targetId
    && !shell.agentMentions.attempt
  const runOwner =
    !home
    && selectedId
    && !historyHint
    && gate.kind === 'read-only'
    && !base.rebuiltInto
    && !base.retainedDetail
    && base.connection === 'connected'
      ? chatOwnerForRun(base.snapshot, selectedId)
      : undefined
  const chatOwner = selectedId && historyHint ? shell.external?.bySession.get(selectedId)?.agentId : runOwner
  // The words of an answer or of a message to somebody else are not this Agent's task.
  const dispatchOwner =
    !home
    && !answer
    && gate.kind === 'open'
    && summary
    && selectedId === summary.id
    && isPersonalChat(shell.snapshot, summary)
    && !shell.agentMentions.targetId
    && !shell.agentMentions.attempt
      ? personalAgentRecord?.id
      : undefined
  const directEntry = dispatchOwner === undefined ? undefined : directDispatch(shell, dispatchOwner)
  const readOnlyChat = current?.permission?.modeTiers?.[current.permission.expectedMode ?? '']?.tier === 'plan'
  const errorTarget = selectedId === null ? (base.creator ? 'creator' : 'new') : (`session:${selectedId}` as const)
  const shownActionError = selectedId !== null && actionError?.sessionId === selectedId ? actionError.text : ''
  const dismissibleError = refusal || roundFailure || shownActionError
  const composer = (
    <>
      {references.picker}
      <Composer
        browserAnchors={selectedId && !home ? shell.designDraft.anchors : undefined}
        dictationScope={JSON.stringify([
          shell.snapshot.host.hostId,
          shell.snapshot.device.id,
          home ? 'home' : base.inputTarget,
          selectedId,
        ])}
        covered={!visible}
        inPlaceForm={
          noteMode ? (
            <RejectNoteForm
              key={shownApprovalId}
              note={noteMode}
              busy={shownApprovalId !== undefined && approvalBusy.has(shownApprovalId)}
              sendKey={preferences.sendKey}
              coarse={coarse}
              onClose={noteMode.end}
              returnFocus={() => composerRef.current?.focus({ preventScroll: true })}
            />
          ) : chatOwner && gate.kind === 'read-only' && !gate.reason && !editing && !submission.pending ? (
            <div className="external-chat-footer">
              <span role="note" data-lock="">
                {historyHint ? (
                  <>
                    <Icon icon={LockGlyph} size={14} />
                    {historyHint}
                  </>
                ) : (
                  <Hint lead={<Icon icon={LockGlyph} size={14} />} label={COMPOSER_COPY.readOnly}>
                    {COMPOSER_COPY.runRecord}
                  </Hint>
                )}
              </span>
              {findAgent(shell.snapshot, chatOwner) && (
                <Button variant="outline" size="sm" icon={MessageGlyph} onClick={() => shell.openMyAgent({ id: chatOwner })}>
                  {runOwner ? COMPOSER_COPY.currentChat : COMPOSER_COPY.privateChat}
                </Button>
              )}
            </div>
          ) : (
            editing && (
              <QueueEditForm
                key={editing.id}
                sessionId={editing.sessionId}
                itemId={editing.id}
                position={editedIndex + 1}
                stale={!!editedItem && (editedItem.contentRevision ?? 0) !== editing.content.contentRevision}
                original={editing.content}
                commands={commands}
                skills={skills}
                selection={{ harnessId: summary?.harnessId ?? '', ...(editing.content.model ? { model: editing.content.model } : {}) }}
                allowAttachments={catalog?.features?.queueAttachments === true}
                writable={sessionBlock === undefined && !!editedItem && editedItem.state !== 'dropped' && !editedItem.delivery}
                online={shell.connection === 'connected'}
                sendKey={preferences.sendKey}
                coarse={coarse}
                onClose={() => {
                  setQueueEdit(undefined)
                  requestAnimationFrame(() => composerRef.current?.focus({ preventScroll: true }))
                }}
                onChanged={refresh}
              />
            )
          )
        }
        attachmentMenu={references.attachmentMenu}
        showSlashButton={speaker === undefined}
        textareaRef={composerRef}
        prompts={prompts}
        onOlderPrompts={olderPrompts}
        onPage={home ? undefined : base.reading.page}
        attachments={
          !(home && base.creator) && catalog?.features?.attachments === true && gate.kind === 'open' && !answer
            ? attachmentDraft
            : undefined
        }
        fileMentions={mentionChoice}
        conversationMentions={
          referenceTarget ? { target: referenceTarget, tasks: shell.snapshot.tasks, catalog, onChoose: references.add } : undefined
        }
        openReference={references.openReference}
        referenceWait={references.waiting ?? referenceBlock}
        referenceNotice={references.notice ?? (referenceBlock && <InlineNotice>{referenceBlock}</InlineNotice>)}
        agentMentions={
          !home
          && visible
          && speaker
          && !composerQuestion
          && !sideQuestion
          && gate.kind === 'open'
          && (selectedId === current?.summary.id || (current === null && (selectedId === summary?.id || delegationAccepted !== undefined)))
            ? shell.agentMentions
            : undefined
        }
        sideQuestionMentions={
          visible
          && !home
          && !composerQuestion
          && selectedId === current?.summary.id
          && sideQuestions?.canOpen
          && sideQuestions.targets.length
            ? {
                label: SIDE_QUESTION_COPY.agents,
                items: sideQuestions.targets.map(target => ({
                  id: `ask:${target.id}`,
                  token: `@${target.name}`,
                  name: `@${target.name}`,
                  title: SIDE_QUESTION_COPY.agents,
                  media: <MessageGlyph size={16} aria-hidden="true" />,
                  onChoose: () => {
                    const latest = current.messages.findLast(message => message.role === 'user' && !message.steered)
                    sideQuestions.open(
                      { kind: 'session', ...(latest ? { messageId: latest.id } : {}) },
                      'composer',
                      () => composerRef.current?.focus({ preventScroll: true }),
                      target.id,
                    )
                  },
                })),
              }
            : undefined
        }
        sideQuestionEditor={visible && !home && selectedId === current?.summary.id ? sideQuestionEditor : undefined}
        members={
          choices && catalog
            ? {
                mention: {
                  label: TEAM_COPY.member,
                  items: choices.map(choice => {
                    const harness = catalog.harnesses.find(item => item.id === choice.harnessId)
                    return {
                      id: choice.itemId,
                      token: choice.token,
                      name: choice.name,
                      title: choice.title,
                      media: <MemberTile harnessId={choice.harnessId} harnesses={catalog.harnesses} />,
                      // Its task under its name, then its Harness.
                      description: choice.name === choice.title ? (harness ? harnessName(harness) : choice.harnessId) : choice.title,
                      source: memberWords(choice.member.state),
                      ...(choice.disabled ? { disabled: choice.disabled } : {}),
                    }
                  }),
                },
                marks: choices.map(choice => ({
                  ...choice,
                  media: <MemberTile harnessId={choice.harnessId} harnesses={catalog.harnesses} size={14} />,
                })),
                ...(roundDraft ? { round: { ready: roundDraft.ready, ...(roundDraft.reason ? { reason: roundDraft.reason } : {}) } } : {}),
                sending: teamRound.status.state === 'sending',
                sendLabel: TEAM_COPY.sendToMembers,
              }
            : undefined
        }
        commands={commands}
        skills={skills}
        skillsTruncated={selectedId === null ? cachedCommands?.skillsTruncated : current?.skillsTruncated}
        commandSource={harnessCommandSource(commandHarness, source, commands)}
        readingCommands={readingDraftCommands}
        {...(requestDraftCommands ? { onSlashOpen: requestDraftCommands } : {})}
        firstTurn={firstTurn}
        actions={actions}
        historyScope={{ deviceId: shell.snapshot.device.id, harnessId: selectedId === null ? choice.harnessId : summary?.harnessId }}
        templates={templates}
        variant={selectedId === null ? 'new' : 'session'}
        label={selectedId === null ? SHELL_COPY.message : SHELL_COPY.continueChat}
        placeholder={home && base.creator ? COMPOSER_COPY.creatorPrompt : inputHint()}
        draft={draftText}
        onDraft={text => {
          // They have gone on to writing: what was selected in the conversation before does not go along.
          forgetSelection()
          setSubmissionDraft(text)
        }}
        onStartTyping={noting ? undefined : shell.warmSession}
        pending={submission.pending}
        pendingInTranscript={pendingInTranscript}
        outgoingInTranscript={shell.sendingView !== null}
        sending={submission.sending || shell.preparingSend}
        error={dismissibleError || (sideBlocked ?? '')}
        {...(dismissibleError
          ? {
              onDismissError: () => {
                if (refusal) base.submission.setError('', errorTarget)
                if (roundFailure) teamRound.clear()
                if (shownActionError && selectedId !== null) shell.clearAction(selectedId)
              },
            }
          : {})}
        {...(refusal
          ? composerFailure(submission.errorCode, owner, openSettings, () => {
              void sendDraft()
            })
          : {})}
        pendingReason={offline ? CONNECTION_COPY.offline : submission.pendingReason}
        onRetry={() => {
          void retryDraft()
        }}
        onAbandon={() => {
          void abandonPending()
        }}
        abandoning={abandoning}
        abandonHeld={submission.sendingElsewhere ? SHELL_COPY.retryElsewhere : undefined}
        pendingNote={pendingQueued === 'waiting' ? SHELL_COPY.queued : pendingQueued === 'parked' ? SHELL_COPY.parked : undefined}
        canSend={canSend}
        blockReason={
          offline
            ? CONNECTION_COPY.offline
            : home && base.creator && base.creatorBlocked
              ? COMPOSER_COPY.creatorUnsupported
              : (settingsBlock ?? block?.message ?? sessionBlock ?? sideBlocked)
        }
        readOnly={
          gate.kind === 'read-only'
            ? (historyHint ?? gate.text)
            : gate.kind === 'stopped'
              ? placeholder
              : helperBlocked
                ? SHELL_COPY.unverified
                : undefined
        }
        {...(gate.kind === 'read-only' && gate.reason ? { readOnlyReason: gate.reason } : {})}
        {...(answer ? { answer } : {})}
        approvalWaits={approvals.length > 0}
        drawers={drawers}
        goal={
          home || selectedId === null ? undefined : (
            <div className="goal-strips">
              <BackgroundStrip
                work={current?.summary.id === selectedId ? current.background : undefined}
                {...(catalog?.features?.backgroundWork && access.scopes.has('view') ? { onStop: shell.stopBackground } : {})}
              />
              <GoalStrip
                goal={current?.summary.id === selectedId ? current.goal : undefined}
                {...(gate.kind === 'read-only' ? {} : { onCommand: shell.sendCommand })}
                blocked={goalBlocked}
              />
            </div>
          )
        }
        stepBack={approvals.length > 0 || answersQuestion}
        status={home ? undefined : status}
        vitals={
          !home && selectedId !== null && summary && !speaker && !summary.personal ? (
            <SessionVitalsLine
              key={`vitals:${summary.id}`}
              summary={summary}
              detail={current}
              awaited={awaitingDetail}
              harness={activeRunning}
              phone={phone}
              onOpenContext={
                shell.access.scopes.has('view')
                  ? () => {
                      shell.showSurface({ kind: 'context' })
                    }
                  : undefined
              }
            />
          ) : undefined
        }
        below={
          showHomeChrome && selectedId === null && catalog ? (
            <>
              {!phone && homePlace}
              {/* Captions open under the input like disclosures, so the input and everything above it stay put. */}
              <StartSlot at="under">
                <Collapse open={codeRootChoice !== undefined}>
                  <p className="composer-notice" data-tint="warn" role="note">
                    <Icon icon={ShieldAlertGlyph} size={14} />
                    {codeRootChoice && CODE_ROOT_COPY.notice}
                  </p>
                </Collapse>
                <Collapse open={chosenScopeCaption !== undefined}>
                  <div className="composer-notice composer-scope" role="note">
                    {chosenScopeCaption && (
                      <Hint lead={<Icon icon={FolderGlyph} size={14} />} label={<VisibleText text={chosenScopeCaption.label} />}>
                        {chosenScopeCaption.detail && <VisibleText text={chosenScopeCaption.detail} />}
                      </Hint>
                    )}
                  </div>
                </Collapse>
              </StartSlot>
            </>
          ) : seedService ? (
            <div className="composer-notice composer-seed" data-tint="warn" role="note">
              {/* Where the rebuilt text goes is the words' tooltip; the short line keeps its amber. */}
              <Hint
                className="agent-permission-note is-warn"
                lead={<Icon icon={HistoryGlyph} size={14} />}
                label={SHELL_COPY.rebuildWarning}>
                {COMPOSER_COPY.rebuild} <VisibleText text={seedService} />
              </Hint>
            </div>
          ) : handedToTerminal ? (
            <p className="composer-notice" data-tint="warn" role="note">
              <Icon icon={TerminalGlyph} size={14} />
              {terminalResumeHandedOff()}
            </p>
          ) : undefined
        }
        vitalsLead={
          personalAutoTeam && current && catalog ? (
            <AutoTeamEntry
              key={current.summary.id}
              draft={draftText}
              open={teamSend && teamPrepare && !teamFigureIssue}
              projectReady={canHostAutoTeam(catalog, current.summary.workspaceId)}
              editsOffered={supportsAutoTeamEdits(catalog, access.scopes, harnessInfo)}
              hasOutsideContent={(attachmentDraft?.items.length ?? 0) > 0 || mentionChoice.refs.length > 0}
              completion={{
                deviceId: shell.snapshot.device.id,
                dataScope: shell.snapshot.device.dataScope,
                sessionId: current.summary.id,
                workspaceId: current.summary.workspaceId,
                commands,
                skills,
                templates,
              }}
              specialists={teamSpecialists(shell.snapshot.customAgents, current.summary.agent?.customAgentId)}
              onSend={({ acceptance, ...options }) => sendSplitDraft(acceptance, { autoTeam: true, ...options })}
            />
          ) : !seedService
            && current
            && selectedId === current.summary.id
            && shell.catalog?.features?.teams
            && access.scopes.has('run')
            && canStartTeam(current.summary, shell.snapshot.teams) ? (
            <TeamEntry
              key={current.summary.id}
              summary={current.summary}
              catalog={shell.catalog}
              deviceId={shell.snapshot.device.id}
              access={access}
              dataScope={shell.snapshot.device.dataScope}
              commands={commands}
              skills={skills}
              skillsTruncated={current.skillsTruncated}
              templates={templates}
              refresh={shell.refresh}
              onManageModels={manageProviders}
              onManagePresets={() => shell.openSettings('teams')}
              teamPresets={shell.snapshot.teamPresets}
              personalAgents={
                shell.snapshot.device.dataScope === 'all'
                  ? [...(shell.snapshot.customAgents ?? []), ...(shell.snapshot.generalAgent ? [shell.snapshot.generalAgent] : [])]
                  : undefined
              }
              computer={computer}
              specialists={
                current.summary.agentPrivate && shell.snapshot.device.dataScope === 'all'
                  ? teamSpecialists(shell.snapshot.customAgents)
                  : undefined
              }
              prepare={{
                draft: draftText,
                figureIssue: teamFigureIssue,
                hasAttachments: (attachmentDraft?.items.length ?? 0) > 0,
                hasFileRefs: mentionChoice.refs.length > 0,
                open: teamSend && teamPrepare,
                insertDraft: snippet => {
                  const prefix = draftText && !/\s$/u.test(draftText) ? ' ' : ''
                  setSubmissionDraft(`${draftText}${prefix}${snippet}`)
                },
                sendSplit: sendSplitDraft,
              }}
            />
          ) : undefined
        }
        // A phone keeps the place over its input, first in reading order as it is on screen.
        {...((phone && homePlace) || quotaResetNotice
          ? {
              over:
                phone && homePlace && quotaResetNotice ? (
                  <>
                    {quotaResetNotice}
                    {homePlace}
                  </>
                ) : (
                  (quotaResetNotice ?? homePlace)
                ),
            }
          : {})}
        confirmation={
          <InlineConfirm
            active={submission.sending || (selectedId === null && draftReading) || (selectedId !== null && configBusy.has(selectedId))}
            className="composer-confirm"
          />
        }
        onSubmit={() => {
          // Members named in it: a round to them, never a message to this session.
          if (roundDraft) void sendRound()
          else void sendDraft()
        }}
        onQueue={() => {
          void sendDraft(true)
        }}
        sendKey={preferences.sendKey}
        followUpDefault={preferences.followUpDefault}
        coarse={coarse}
        run={run}
        configUnknown={configUnknownBar(
          selectedId === null ? undefined : configFeedback.get(selectedId),
          runningInfo ? harnessName(runningInfo) : 'Harness',
          refreshConfig,
          retryConfig,
          abandonConfig,
        )}
        queueable={followUpQueueable}
        queueNotice={personalAgentChat && summary?.mode === 'agent' ? COMPOSER_COPY.queueNotice : undefined}
        steerable={followUpSteerable}
        attachmentsHeld={
          hasAttachments
          && !followUpQueueable
          && !followUpSteerable
          && ((canQueue && !answer) || (steer && !answer && shell.canSteerDraft(draftText, false)))
        }
        inline={phone}
        meta={!showControls || phone ? undefined : <MoreMenu options={otherOptions} disabled={newChoicesLocked} onOption={chooseOption} />}
        secondary={
          directEntry
          && dispatchOwner !== undefined && (
            <DispatchEntry
              key={selectedId}
              shell={shell}
              owner={dispatchOwner}
              draft={draftText}
              attached={hasAttachments || mentionChoice.refs.length > 0 || draftText.includes('[conversation-ref:')}
              reason={directEntry.reason ?? (readOnlyChat ? COMPOSER_COPY.dispatchReadOnly : undefined)}
              onStarted={used => submission.setDraft(previous => (previous === used ? '' : previous))}
            />
          )
        }
        // The limit arrives seconds after a turn starts and leaves with the Host's memory: last before send at every width,
        // so the controls before it stay where they are.
        // On the start page the limit ends the line that says where the session starts.
        usage={showControls && !(showHomeChrome && !phone) ? usageChip : undefined}
        controls={
          !showControls && !awaitingSummary ? null : !catalog ? (
            selectedId === null ? (
              <ModeSwitch
                value={choice.mode}
                disabled={newChoicesLocked}
                onChange={mode => {
                  submission.updateChoice({ mode })
                }}
              />
            ) : null
          ) : (
            <>
              {!personalAgentChat && (selectedId === null || awaitingSummary) ? (
                <ComposerControl name="harness">
                  <DraftHarnessControl
                    catalog={startingChoice?.catalog ?? catalog}
                    selectedCount={selectedCount}
                    choice={displayedChoice}
                    onChoice={submission.updateChoice}
                    access={access}
                    disabled={awaitingSummary || newChoicesLocked}
                    onManage={manageEngines}
                    onAdded={agent => {
                      submission.updateChoice({ harnessId: agent.id })
                      void refresh()
                    }}
                    onDefaultsChanged={async () => {
                      await refresh()
                      submission.forgetDraftPick()
                    }}
                    onRead={refresh}
                    computer={computer}
                  />
                </ComposerControl>
              ) : !personalAgentChat && runningInfo ? (
                <ComposerControl name="harness">
                  <SessionHarnessControl
                    lazy
                    harness={runningInfo}
                    admin={access.admin}
                    onNewSession={startNew}
                    fork={fork}
                    terminalResume={terminalResume}
                  />
                </ComposerControl>
              ) : null}
              <ComposerControl name="permission">
                <ComposerPermission
                  lazy
                  draft={selectedId === null || personalAgentChat}
                  permission={composerPermission}
                  externalAgent={personalAgentChat && (shownStart ? draftHarness : harnessInfo)?.level === 'L3' ? speaker.name : undefined}
                  awaited={awaitingDetail}
                  submitted={shownPermissionSubmitted}
                />
              </ComposerControl>
              <ComposerControl name="model">
                {selectedId === null || awaitingSummary ? (
                  <DraftModelControl
                    lazy
                    selectedCount={selectedCount}
                    chooseAccount={!personalAgentChat}
                    withLevel
                    catalog={startingChoice?.catalog ?? delegationStart?.catalog ?? catalog}
                    choice={displayedChoice}
                    onChoice={submission.updateChoice}
                    access={access}
                    disabled={!!startingChoice || !!delegationStart || newChoicesLocked}
                    readbackHint={startingChoice || delegationStart ? COMPOSER_COPY.startingSettings : undefined}
                    onManageModels={manageProviders}
                    onProvidersChanged={() => {
                      void refresh()
                    }}
                    onRead={refresh}
                    computer={computer}
                  />
                ) : summary ? (
                  <SessionModelControl
                    lazy
                    withLevel
                    // A service's model is the route's, which the start's picks do not name.
                    submitted={
                      startingChoice || delegationStart
                        ? { ...(startingChoice ?? delegationStart)!, hint: shownStartHint }
                        : pendingStart && pendingModelChoice && !summary.modelRoute
                          ? {
                              ...pendingStart,
                              hint: shownStartHint,
                              ...(current?.config?.length && !hasDeferredModel ? { keepSessionFace: true } : {}),
                            }
                          : undefined
                    }
                    catalog={catalog}
                    harness={runningInfo}
                    model={effectiveModel}
                    current={currentModel}
                    reported={summary.model}
                    onModel={switchSessionModel}
                    config={sessionConfig}
                    busy={configBusy.get(summary.id) ?? null}
                    {...(configFeedback.get(summary.id) ? { feedback: configFeedback.get(summary.id)! } : {})}
                    onRefresh={refreshConfig}
                    onConfig={(configId, value) => setConfig(configId, value, { inPlace: () => modelOpenRef.current })}
                    onOpenChange={open => {
                      modelOpenRef.current = open
                      if (!open) clearConfigFeedback(summary.id, undefined, modeId)
                    }}
                    {...(runningInfo?.presetId === 'codex'
                    && runningInfo.capabilities.models.accountSwitch
                    && !summary.modelRoute
                    && sessionConfig.some(option => option.category === 'model')
                      ? {
                          onPickSettings: (pick, level, account) =>
                            shell.pickModelSettings(pick, level, account, () => modelOpenRef.current),
                          preview: shell.modelPreviews.get(summary.id),
                        }
                      : {})}
                    onManageModels={manageProviders}
                    locked={gate.kind === 'read-only' ? gate.text : undefined}
                    route={summary.modelRoute}
                    routeRefreshNeeded={
                      (submission.errorCode === 'model-route-changed' || current?.messages.at(-1)?.errorCode === 'model-route-changed')
                      && Boolean(runningInfo?.capabilities.models.routeSwitch)
                    }
                    computer={computer}
                    accounts={composerAccounts}
                    accountReads={visible && shell.connection === 'connected' ? { access, onRead: refresh } : undefined}
                    catalogueReads={visible && shell.connection === 'connected' ? { access, onRead: refresh } : undefined}
                    onAccount={(account, configId, value) => setConfig(configId, value, { account, inPlace: () => modelOpenRef.current })}
                    accountBlocked={isActive(summary.status) ? COMPOSER_COPY.accountIdle : undefined}
                  />
                ) : null}
              </ComposerControl>
            </>
          )
        }
        trailing={
          showControls && catalog && phone && (selectedId === null || summary) ? (
            <MoreMenu options={otherOptions} disabled={newChoicesLocked} onOption={chooseOption} />
          ) : null
        }
      />
    </>
  )
  // The start page asks first, over its input; a session's input, and the start's input held under a pending send, do not.
  if (!home || pendingInTranscript)
    return (
      <>
        {!home && visible && shell.showCreatorDraft && !(shell.panelVisible && shell.panelSelected === 'changes') && (
          <div data-draft-place="conversation" ref={shell.setCreatorDraftTarget} />
        )}
        {composer}
        {replacement && mayAskSide && sidePanel && (
          <ReplaceSideQuestionDialog
            phase={sidePanel.phase}
            onKeep={() => setReplaceSide(undefined)}
            onReplace={() => {
              const firstStatus = shell.snapshot.tasks.find(task => task.id === sidePanel.forkId)?.status
              const sent = askSideQuestion(
                shell.api,
                mayAskSide,
                replacement.question,
                projectFor(catalog, mayAskSide.summary),
                shell.active,
                {
                  requestId: replacement.requestId,
                  status: firstStatus,
                },
              )
              setReplaceSide(undefined)
              if (sent) setSubmissionDraft('')
            }}
          />
        )}
      </>
    )
  if (home && selectedId === null && base.teamMode && catalog && !pendingInTranscript && !submission.fork) {
    return (
      <>
        <HomeHeadline shell={base} />
        <TeamStartComposer
          shell={shell}
          catalog={catalog}
          commands={commands}
          skills={skills}
          skillsTruncated={cachedCommands?.skillsTruncated}
          templates={templates}
          below={!phone ? homePlace : undefined}
          over={phone ? homePlace : undefined}
        />
      </>
    )
  }
  return (
    <>
      <HomeHeadline shell={base} />
      {composer}
    </>
  )
}

export function SetupNotices({ shell }: { shell: ShellState }) {
  const { catalog, access, owner, submission, block, setupTrigger, openSettings, refresh, chosenHarness, choice, snapshot } = shell
  return (
    <>
      <DraftLoginNotice
        harness={loginHarness(catalog, chosenHarness, choice.config)}
        allowed={access.scopes.has('run')}
        surface={loginSurface(catalog?.features)}
        hostId={snapshot.host?.hostId}
        onRead={refresh}
      />
      {/* A move to another Harness says itself on the line over the input, with its own way back. */}
      {submission.fork && !submission.fork.moved && (
        <InlineNotice
          tone="neutral"
          icon={GitFork}
          className="fork-notice"
          action={
            <Button size="xs" variant="ghost" onClick={() => submission.setFork(null)}>
              {SHELL_COPY.cancelFork}
            </Button>
          }>
          <Hint
            label={
              <VisibleText
                text={
                  submission.fork.moved
                    ? COMPOSER_COPY.moved(submission.fork.title ?? submission.fork.taskId)
                    : submission.fork.upToMessageId
                      ? COMPOSER_COPY.fork(submission.fork.title ?? submission.fork.taskId)
                      : COMPOSER_COPY.editFirst(submission.fork.title ?? submission.fork.taskId)
                }
              />
            }>
            {SHELL_COPY.forkFiles}
          </Hint>
          {submission.forkMissed.map(line => (
            <span key={line} className="fork-missed">
              {line}
            </span>
          ))}
        </InlineNotice>
      )}
      {block?.kind === 'project-required' ? (
        <InlineNotice className="project-destination-notice" tone="warn">
          {block.message}
        </InlineNotice>
      ) : shell.remoteControl && !owner && block ? (
        <RemoteSetupCard
          block={block}
          computer={shell.computer}
          remote={shell.remoteControl}
          onRecheck={refresh}
          onSaved={model => {
            if (model) submission.updateChoice({ model })
            void refresh()
          }}
        />
      ) : nothingInstalled(block, catalog, access) ? (
        <HarnessInstallCard
          access={access}
          onRecheck={refresh}
          onSettings={() => {
            openSettings('providers')
          }}
          onSaved={(model: ModelRef) => {
            submission.updateChoice({ model })
            void refresh()
          }}
        />
      ) : (
        block && (
          <SetupCard
            triggerRef={setupTrigger}
            block={block}
            owner={owner}
            headless={shell.headless}
            providers={
              owner && catalog
                ? {
                    access,
                    onSettings: () => openSettings('providers'),
                    onSaved: (model: ModelRef) => {
                      submission.updateChoice({ model })
                      void refresh()
                    },
                  }
                : undefined
            }
            onSetup={() => {
              openSettings(block.kind === 'model-required' ? 'providers' : catalog ? 'engines' : 'plugins')
            }}
          />
        )
      )}
    </>
  )
}

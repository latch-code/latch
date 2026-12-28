import { ProjectGovernance } from './ProjectGovernance.tsx'
import { useEffect, useState } from 'react'
import { Bot, Check, ChevronRight, FolderLock, History, Laptop, Plus, Trash2, TriangleAlert } from 'lucide-react'
import { Button, Dialog, IconButton } from '@latch-code/ui'
import { PROJECT_CONTEXT_LIMITS, type DispatchPreferences, type ProjectRolePreview } from '@latch-code/protocol'
import { defineCopy } from '../core/i18n.ts'
import { projectName } from '../projects.tsx'
import { findAgentTemplate } from '../agents/templates.ts'
import { LEVEL_COPY } from '../agents/dispatchLevels.ts'
import { AgentAvatar } from '../agents/AgentAvatar.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import type { ShellState } from './useShellLayout.tsx'
import type { ProjectController } from './useProjectController.ts'

const COPY = defineCopy(
  {
    role: '统筹角色',
    context: '目标与记忆',
    governance: '环境与治理',
    history: '往期',
    title: '项目统筹与记忆',
    save: '保存设置',
    choose: '指定统筹',
    cancel: '取消',
    close: '关闭',
    lead: '负责统筹的 Agent',
    template: '核对模板指令',
    draft: '未发送的统筹草稿会被清除。',
    destination: '电脑和项目',
    chief: '创建并指定「研发统筹」',
    chiefInfo: '项目使用此模板的指令，每次派活前都要你确认。不会添加定时任务。',
    empty: '这台电脑还没有可用的 Agent。',
    unavailable: '不可用',
    enable: '允许派活',
    disabled: '仅讨论，未开启派活',
    scope: '读取 Agent 个人记忆',
    sensitive: '此后统筹对话及派出的任务仅全部数据设备可见。个人指令和跨项目记忆会进入本期上下文。',
    shared: '有文件权限的设备可以参与统筹，个人记忆不会带入。普通代码任务和待办在工作范围内可见。',
    reviewRole: '角色指令与技能',
    published: '已共享本版',
    pendingPublish: '保存后共享本版',
    pendingRemove: '保存后停用',
    changedRole: '角色已更新，需重新核对',
    notPublished: '未共享',
    readRole: '正在读取角色…',
    readRoleError: '暂时无法核对角色，请关闭后重试。',
    noRole: '这个角色没有附加指令或技能。',
    roleHelp: '共享后，统筹可以在回复和派活时引用这些内容。之后修改角色需要重新核对。',
    releaseRole: '允许本项目使用以上内容',
    replace: '本次更改会开启新一期。原对话将只读，已派出的任务继续执行，结果保留在原交接记录。',
    handoff: '派活前确认',
    always: '每次都问我',
    smart: '熟悉的任务直接派出',
    defaults: '按默认设置直接派出',
    private: '仅全部数据设备可修改统筹和权限。',
    unlink: '解除统筹',
    retire: '开启新一期',
    startPending: '首条消息还没确认，请先在原设备重试。无法重试时，有全部数据和运行权限的设备可以核对。',
    checkStart: '核对首条消息',
    confirmStart: '若尚未启动，放弃原消息并开启新一期？',
    recoverInfo: '系统会核对发送记录。已接收就恢复原对话，无法确认时保持原状。只有确认未启动才会放弃原消息，项目目标和记忆会保留。',
    abandon: '核对并处理',
    confirmRetire: '开启新一期，保留项目记忆',
    confirmUnlink: '解除统筹，保留项目和任务',
    retireInfo: '不会停止已派出的代码任务。当前对话转为只读，之后的交回不会进入新对话。',
    goal: '当前目标',
    goalHint: '写下要交付的结果和验收要求',
    saveGoal: '保存目标',
    latest: '另一台设备已更新项目目标',
    acceptLatest: '使用新目标',
    keepMine: '保留我的编辑',
    emptyGoal: '未设置目标',
    combination: '目标或记忆尚未保存。保存统筹设置会放弃这些编辑。',
    discardInfo: '继续后，未保存的目标、记忆或统筹设置会丢失。',
    discardSave: '放弃编辑并保存设置',
    discardOpen: '放弃更改并查看',
    loading: '正在核对最新项目设置…',
    notes: '项目记忆',
    noteHint: '例如，验收时运行的命令、已经商定的接口约束',
    outside: '来自外部资料',
    remember: '加入记忆',
    forget: '移除记忆',
    removeInfo: '后续发送不再注入这条记忆。已有对话和交接记录会保留原文。',
    remove: '确认移除',
    none: '还没有项目记忆。',
    noHistory: '还没有往期统筹对话。',
    privateHistory: '历史对话保留原有的可见范围。',
    older: '第',
    period: '期',
    personal: '含个人记忆',
    public: '项目记忆',
    retry: '原号重试',
    drop: '放弃重试',
    memoryInfo: '保存后从下一条消息开始使用。外部资料只作参考。',
    privateNotes: '本期添加的目标和记忆只在该 Agent 读取个人记忆时可用。',
    readOnly: '此设备只可查看。',
    otherHost: '其他电脑',
    confirmDrop: '放弃重试不会撤回已经接收的操作。',
    notSaved: '更改尚未保存',
    discard: '放弃更改',
    stay: '继续编辑',
  },
  {
    role: 'Role',
    context: 'Goal & memory',
    governance: 'Governance',
    history: 'History',
    title: 'Project coordinator and memory',
    save: 'Save changes',
    choose: 'Assign coordinator',
    cancel: 'Cancel',
    close: 'Close',
    lead: 'Coordinator on this computer',
    template: 'Review template instructions',
    draft: 'The unsent coordinator draft will be cleared.',
    destination: 'Computer and project',
    chief: 'Create and assign a development lead',
    chiefInfo: 'Use this template’s instructions in the project. Review each dispatch. No schedules are added.',
    empty: 'No available agents on this computer.',
    unavailable: 'Unavailable',
    enable: 'Allow dispatching work',
    disabled: 'Discussion only · dispatching work is off',
    scope: 'Read personal agent memory',
    sensitive:
      'Only devices with full data access will see this chat and its tasks. Personal instructions and memory across projects will be included.',
    reviewRole: 'Role instructions and skills',
    published: 'Version shared',
    pendingPublish: 'Share on save',
    pendingRemove: 'Stop using on save',
    changedRole: 'Role changed · review again',
    notPublished: 'Not shared',
    readRole: 'Loading role…',
    readRoleError: 'Could not verify the role. Close and try again.',
    noRole: 'This role has no instructions or skills.',
    roleHelp: 'The coordinator may use these in responses and dispatched tasks. Changes to the role need a new review.',
    releaseRole: 'Use this version in this project',
    shared:
      'The shared chat uses project notes and repository guidance. Devices with file access can participate. Regular Code tasks are visible to work devices.',
    replace:
      'This starts a new milestone. The previous conversation becomes read-only. Its tasks keep running and results stay with the original handoffs.',
    handoff: 'Before dispatch',
    always: 'Ask every time',
    smart: 'Skip review for familiar work',
    defaults: 'Dispatch using defaults',
    private: 'Only devices with full data access can manage the coordinator.',
    unlink: 'Unlink coordinator',
    retire: 'New milestone',
    startPending: 'Retry the unconfirmed first message on the original device. If you cannot, review it with full data and run access.',
    checkStart: 'Review first message',
    confirmStart: 'If it never started, discard the message and start a new milestone?',
    recoverInfo:
      'Latch restores a confirmed conversation and leaves inconclusive records untouched. Only an unstarted message can be discarded. The goal and memories stay.',
    abandon: 'Check and resolve',
    confirmRetire: 'Start a milestone and keep project memory',
    confirmUnlink: 'Unlink and keep all project tasks',
    retireInfo: 'Existing Code tasks will continue. The current conversation becomes read-only and later results will stay with it.',
    goal: 'Current goal',
    goalHint: 'Describe the outcome and how to verify it',
    saveGoal: 'Save goal',
    latest: 'Another device changed the project goal',
    acceptLatest: 'Use new goal',
    keepMine: 'Keep my edits',
    emptyGoal: 'No goal set',
    combination: 'Saving coordinator settings will discard unsaved edits to the goal or memory.',
    discardInfo: 'You will lose any unsaved changes to the goal, memory or coordinator settings.',
    discardSave: 'Discard edits and save settings',
    discardOpen: 'Discard edits and view history',
    loading: 'Checking project settings…',
    notes: 'Project memory',
    noteHint: 'For example, a test command or an agreed API constraint',
    outside: 'External material',
    remember: 'Add memory',
    forget: 'Remove memory',
    removeInfo: 'Future messages will omit this memory. Existing conversations and handoffs keep their original text.',
    remove: 'Remove',
    none: 'No project memories yet.',
    noHistory: 'No previous conversations.',
    privateHistory: 'Previous conversations retain their original visibility.',
    older: 'Milestone ',
    period: '',
    personal: 'Includes personal memory',
    public: 'Project memory',
    retry: 'Retry same request',
    drop: 'Stop retrying',
    memoryInfo: 'Changes apply on the next message. External material is for reference.',
    privateNotes: 'Goals and notes added here are available only with this agent’s personal memory.',
    readOnly: 'This device has read-only access.',
    otherHost: 'Another computer',
    confirmDrop: 'Stopping retries does not undo a request that was already accepted.',
    notSaved: 'You have unsaved changes',
    discard: 'Discard',
    stay: 'Keep editing',
  },
)

export function ProjectError({ control }: { control: ProjectController }) {
  const [confirm, setConfirm] = useState(false)
  if (!control.error && !control.readFailure) return null
  return (
    <div className="pj-notice" role="alert">
      <span>{control.error || control.readFailure}</span>
      {control.uncertain && (
        <>
          <Button size="xs" onClick={() => void control.retry()}>
            {COPY.retry}
          </Button>
          <Button size="xs" variant="ghost" onClick={() => setConfirm(true)}>
            {COPY.drop}
          </Button>
        </>
      )}
      {!control.uncertain && control.error && (
        <Button size="xs" variant="ghost" onClick={control.dismiss}>
          {COPY.close}
        </Button>
      )}
      {!control.error && !control.locked && (
        <Button size="xs" variant="ghost" onClick={() => void control.refresh()}>
          {COPY.retry}
        </Button>
      )}
      {confirm && (
        <Dialog
          open
          title={COPY.drop}
          onClose={() => setConfirm(false)}
          footer={
            <>
              <Button onClick={() => setConfirm(false)}>{COPY.cancel}</Button>
              <Button
                variant="primary"
                onClick={() => {
                  control.dismiss()
                  setConfirm(false)
                }}>
                {COPY.drop}
              </Button>
            </>
          }>
          {COPY.confirmDrop}
        </Dialog>
      )}
    </div>
  )
}

function RoleReview({
  shell,
  projectId,
  id,
  revision,
  released,
  changed,
  pending,
  enabled,
  onRelease,
}: {
  shell: ShellState
  projectId: string
  id: string
  revision: number
  released: boolean
  changed: boolean
  pending: boolean
  enabled: boolean
  onRelease: (selected: boolean) => void
}) {
  const [review, setReview] = useState(false)
  const [content, setContent] = useState<string>()
  const [failed, setFailed] = useState(false)
  const { api } = shell
  const toggle = () => {
    setFailed(false)
    setContent(undefined)
    setReview(!review)
  }
  useEffect(() => {
    if (!review || !enabled) return undefined
    const controller = new AbortController()
    void api<ProjectRolePreview>('workspaces/' + encodeURIComponent(projectId) + '/coordinator/role?agentId=' + encodeURIComponent(id), {
      signal: controller.signal,
    })
      .then(data => {
        if (controller.signal.aborted) return
        if (data.agentId !== id || data.revision !== revision) {
          setFailed(true)
          return
        }
        setContent(data.content)
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true)
      })
    return () => controller.abort()
  }, [api, review, id, revision, enabled, projectId])
  return (
    <div className="pj-role-release">
      <button type="button" className="pj-role-brief" aria-expanded={review} disabled={!enabled && !review} onClick={toggle}>
        <ChevronRight size={14} aria-hidden="true" />
        <span>{COPY.reviewRole}</span>
        <small>
          {pending
            ? released
              ? COPY.pendingPublish
              : COPY.pendingRemove
            : released
              ? COPY.published
              : changed
                ? COPY.changedRole
                : COPY.notPublished}
        </small>
      </button>
      {review && (
        <>
          {failed ? (
            <p className="pj-warning" role="alert">
              {COPY.readRoleError}
            </p>
          ) : content === undefined ? (
            <p>{COPY.readRole}</p>
          ) : content ? (
            <div className="pj-role-text" tabIndex={0}>
              <VisibleText text={content} />
            </div>
          ) : (
            <p>{COPY.noRole}</p>
          )}
          {!!content && <p>{COPY.roleHelp}</p>}
          {(!!content || released) && (
            <label className="pj-option">
              {COPY.releaseRole}
              <input
                type="checkbox"
                disabled={!enabled || (!released && !content)}
                checked={released}
                onChange={event => onRelease(event.target.checked)}
              />
            </label>
          )}
        </>
      )}
    </div>
  )
}

function ProjectDestination({ shell, id }: { shell: ShellState; id: string }) {
  const project = shell.catalog?.workspaces.find(item => item.id === id)
  if (!project) return null
  return (
    <div className="pj-destination" role="group" aria-label={COPY.destination}>
      <Laptop size={15} aria-hidden="true" />
      <span>
        <VisibleText text={shell.computer} />
      </span>
      <ChevronRight size={13} aria-hidden="true" />
      <strong>
        <VisibleText text={projectName(project)} />
      </strong>
    </div>
  )
}

export function ProjectStartCheck({
  shell,
  control,
  unsaved,
  done,
}: {
  shell: ShellState
  control: ProjectController
  unsaved?: boolean
  done?: () => void
}) {
  const [revision, review] = useState<number>()
  const cancel = () => review(undefined)
  if (!control.coordinator?.startPending || !control.canManage || control.uncertain) return null
  const current = revision !== undefined && revision === control.detail?.revision && !control.disabled
  const accept = async () => {
    if (!current) return
    const resolved = await control.write('retire', { abandonStart: true })
    cancel()
    if (resolved) done?.()
  }
  return (
    <>
      <Button variant="outline" size="sm" disabled={control.disabled} onClick={() => review(control.detail?.revision)}>
        {COPY.checkStart}
      </Button>
      {revision !== undefined && (
        <Dialog
          open
          className="pj-dialog"
          title={COPY.confirmStart}
          dismissible={!control.busy}
          onClose={cancel}
          footer={
            <>
              <Button variant="ghost" disabled={control.busy} onClick={cancel}>
                {COPY.cancel}
              </Button>
              <Button variant="primary" disabled={!current} onClick={() => void accept()}>
                {COPY.abandon}
              </Button>
            </>
          }>
          <div className="pj-settings">
            <ProjectDestination shell={shell} id={control.id} />
            <div>{COPY.recoverInfo}</div>
            {(control.draft || unsaved) && (
              <p className="pj-warning">
                {control.draft && COPY.draft} {unsaved && COPY.discardInfo}
              </p>
            )}
          </div>
        </Dialog>
      )}
    </>
  )
}

type LeaveAction = 'close' | 'save' | 'create' | number
type Confirmation = 'retire' | 'unbind' | { discard: LeaveAction } | { remove: string }
export type ProjectSettingPage = 'role' | 'context' | 'history' | 'governance'

export function ProjectSettings({
  shell,
  control,
  initial,
  onPage,
  close,
  history,
}: {
  shell: ShellState
  control: ProjectController
  initial: ProjectSettingPage
  onPage: (page: ProjectSettingPage) => void
  close: () => void
  history: (milestone: number) => void
}) {
  const { coordinator, detail, canManage, canWrite } = control
  const disabled = control.disabled || !!coordinator?.startPending
  const [tab, setTab] = useState(initial)
  const [selected, select] = useState(coordinator?.agentId)
  const [release, setRelease] = useState<number | null>()
  const [personal, setPersonal] = useState(!!coordinator?.sharePersonalMemory)
  const [modeEdit, setMode] = useState<DispatchPreferences['mode']>()
  const changeMode = (value: string) => {
    if (value === 'always' || value === 'defaults' || value === 'smart') setMode(value)
  }
  const mode = modeEdit ?? (coordinator?.agentId === selected ? coordinator?.dispatchMode : undefined) ?? 'always'
  const [goalEdit, editGoal] = useState<{ base: string; value: string }>()
  const currentGoal = detail?.goal ?? ''
  const goal = goalEdit?.value ?? currentGoal
  const conflict = detail && goalEdit && goalEdit.base !== currentGoal && goal.trim() !== currentGoal
  const [text, setText] = useState('')
  const [outside, setOutside] = useState(false)
  const [confirm, setConfirm] = useState<Confirmation>()
  const list = [...(shell.snapshot.generalAgent ? [shell.snapshot.generalAgent] : []), ...(shell.snapshot.customAgents ?? [])].filter(
    a => !a.workComputer,
  )
  const choice = list.find(a => a.id === selected)
  const canDispatch = canManage ? choice?.canDispatchCode : coordinator?.canDispatch
  const harness =
    shell.catalog?.harnesses.find(
      h =>
        h.id === (shell.submission.choice.harnessId ?? shell.catalog?.defaults.harnessId)
        && h.modes.includes('agent')
        && h.agentContext
        && h.status === 'ready',
    ) ?? shell.catalog?.harnesses.find(h => h.modes.includes('agent') && h.agentContext && h.status === 'ready')
  const previousRole = coordinator && coordinator.agentId === selected ? coordinator.sharedRole : undefined
  const requestedRole = personal ? undefined : release
  const invalidRole = requestedRole != null && requestedRole !== choice?.revision
  const roleChanged = requestedRole === undefined ? false : requestedRole === null ? !!previousRole : previousRole !== 'current'
  const replacing = coordinator && (coordinator.agentId !== selected || coordinator.sharePersonalMemory !== personal || roleChanged)
  const dirty = !!selected && (!coordinator || replacing || mode !== coordinator.dispatchMode)
  // An offline Harness must not prevent the owner from requiring confirmation again.
  const tightening = coordinator && !replacing && (mode === 'always' || (coordinator.dispatchMode === 'defaults' && mode === 'smart'))
  const canSave = !disabled && !invalidRole && dirty && !!choice && (choice.available || tightening)
  const unsaved = !!text || (!!goalEdit && (!detail || goal.trim() !== currentGoal))
  const save = async () => {
    if (
      selected
      && !invalidRole
      && (await control.write('update', {
        agentId: selected,
        sharePersonalMemory: personal,
        dispatchMode: mode,
        ...(roleChanged ? { roleRevision: requestedRole } : {}),
      }))
    )
      close()
  }
  const leave = (action: LeaveAction, confirmed = false) => {
    if (control.busy) return
    if (!confirmed && (unsaved || (dirty && action !== 'save'))) {
      setConfirm({ discard: action })
      return
    }
    if (action === 'close') close()
    else if (typeof action === 'number') history(action)
    else if (action === 'save' && canSave) void save()
    else if (action === 'create' && !disabled && harness && !selected)
      void control.create(harness.id).then(ok => {
        if (ok) close()
      })
  }
  const closeChecked = () => leave('close')
  const drop = typeof confirm === 'object' && 'discard' in confirm ? confirm.discard : undefined
  const discardLabel = typeof drop === 'number' ? COPY.discardOpen : drop === 'save' || drop === 'create' ? COPY.discardSave : COPY.discard
  const pending =
    confirm === 'retire' ? COPY.confirmRetire : confirm === 'unbind' ? COPY.confirmUnlink : drop !== undefined ? COPY.notSaved : COPY.forget
  const accept = async () => {
    if (!confirm) return
    if (typeof confirm === 'object' && 'discard' in confirm) {
      setConfirm(undefined)
      leave(confirm.discard, true)
      return
    }
    const result = typeof confirm === 'string' ? await control.write(confirm) : await control.write('remove', { id: confirm.remove })
    setConfirm(undefined)
    if (result && typeof confirm === 'string') close()
  }
  return (
    <Dialog
      open
      onClose={closeChecked}
      dismissible={!control.busy}
      className="pj-dialog"
      title={COPY.title}
      size="lg"
      footer={
        <>
          <Button variant="ghost" disabled={control.busy} onClick={closeChecked}>
            {COPY.close}
          </Button>
          {tab === 'role' && canManage && !!list.length && (
            <Button variant="primary" disabled={!canSave} onClick={() => leave('save')}>
              {coordinator ? COPY.save : COPY.choose}
            </Button>
          )}
        </>
      }>
      <div className="pj-settings">
        <ProjectDestination shell={shell} id={control.id} />
        <div className="pj-tabs" role="group" aria-label={COPY.title}>
          {(['role', 'context', 'history', 'governance'] as const)
            .filter(id => id !== 'governance' || shell.catalog?.features?.projectGovernance)
            .map(id => (
              <button
                type="button"
                key={id}
                aria-pressed={id === tab}
                onClick={() => {
                  setTab(id)
                  onPage(id)
                }}>
                {COPY[id]}
              </button>
            ))}
        </div>
        <ProjectError control={control} />
        {coordinator?.startPending && (
          <>
            <p className="pj-warning" role="status">
              {COPY.startPending}
            </p>
            <ProjectStartCheck shell={shell} control={control} unsaved={dirty || unsaved} done={close} />
          </>
        )}
        {!detail && !control.readFailure && <p role="status">{COPY.loading}</p>}
        {tab === 'role' && detail && (
          <>
            <h3>{COPY.lead}</h3>
            {!canManage && (
              <>
                {coordinator && (
                  <strong>
                    <VisibleText text={coordinator.name} />
                  </strong>
                )}
                <p>{COPY.private}</p>
              </>
            )}
            {canManage && (
              <div className="pj-roster">
                {!list.length && <p>{COPY.empty}</p>}
                {list.map(agent => (
                  <button
                    type="button"
                    className="pj-person"
                    key={agent.id}
                    aria-pressed={selected === agent.id}
                    disabled={disabled || !agent.available}
                    onClick={() => {
                      select(!coordinator && selected === agent.id ? undefined : agent.id)
                      setRelease(undefined)
                      setPersonal(agent.id === coordinator?.agentId && coordinator.sharePersonalMemory)
                      setMode(undefined)
                    }}>
                    <AgentAvatar avatar={agent.avatar} size={30} still />
                    <span>
                      <strong>
                        <VisibleText text={agent.name} />
                      </strong>
                      <small>
                        {!agent.available
                          ? (agent.unavailableReason ?? COPY.unavailable)
                          : agent.canDispatchCode
                            ? COPY.enable
                            : COPY.disabled}
                      </small>
                    </span>
                    {selected === agent.id && <Check size={16} aria-hidden="true" />}
                  </button>
                ))}
              </div>
            )}
            {canManage && harness && !selected && (
              <button type="button" className="pj-person pj-create" disabled={disabled} onClick={() => leave('create')}>
                <Bot size={24} aria-hidden="true" />
                <span>
                  <strong>{COPY.chief}</strong>
                  <small>
                    {harness.capabilities.display.label} · {COPY.chiefInfo}
                  </small>
                </span>
                <Plus size={16} aria-hidden="true" />
              </button>
            )}
            {canManage && harness && !selected && (
              <details className="pj-template">
                <summary>{COPY.template}</summary>
                <div className="pj-role-text" tabIndex={0} role="region" aria-label={COPY.template}>
                  {findAgentTemplate('chief')?.instructions}
                </div>
              </details>
            )}
            {canDispatch && !canManage && (
              <div className="pj-option">
                {COPY.handoff}
                <strong>{COPY[mode]}</strong>
              </div>
            )}
            {canDispatch && canManage && (
              <label className="pj-option">
                {COPY.handoff}
                <span className="pj-select">
                  <select
                    className="pj-select-input"
                    disabled={disabled || !canManage}
                    value={mode}
                    onChange={e => changeMode(e.target.value)}>
                    {(['always', 'smart', 'defaults'] as const).map(value => (
                      <option key={value} value={value}>
                        {COPY[value]}
                      </option>
                    ))}
                  </select>
                </span>
              </label>
            )}
            {canDispatch && mode !== 'always' && (
              <>
                <p className="pj-warning">
                  <TriangleAlert size={15} aria-hidden="true" />
                  {LEVEL_COPY.levels[mode].description}
                </p>
                <p>{LEVEL_COPY.press}</p>
              </>
            )}
            {canManage && selected && (
              <label className="pj-option">
                <span>
                  <FolderLock size={16} aria-hidden="true" />
                  {COPY.scope}
                </span>
                <input type="checkbox" disabled={disabled} checked={personal} onChange={e => setPersonal(e.target.checked)} />
              </label>
            )}
            <p className={personal ? 'pj-warning' : ''}>{personal ? COPY.sensitive : COPY.shared}</p>
            {canManage && choice && !personal && (
              <RoleReview
                key={choice.id + ':' + choice.revision}
                shell={shell}
                projectId={control.id}
                id={choice.id}
                revision={choice.revision}
                enabled={!disabled && choice.available}
                pending={roleChanged && !invalidRole}
                changed={previousRole === 'changed' || invalidRole}
                released={requestedRole === undefined ? previousRole === 'current' : requestedRole === choice.revision}
                onRelease={allow => setRelease(allow ? choice.revision : null)}
              />
            )}
            {invalidRole && <p className="pj-warning">{COPY.changedRole}</p>}
            {unsaved && <p className="pj-warning">{COPY.combination}</p>}
            {replacing && (
              <p className="pj-warning">
                {COPY.replace} {control.draft && COPY.draft}
              </p>
            )}
            {coordinator && canWrite && !coordinator.startPending && (
              <div className="pj-actions">
                <Button variant="outline" size="sm" icon={History} disabled={disabled} onClick={() => setConfirm('retire')}>
                  {COPY.retire}
                </Button>
                {canManage && (
                  <Button variant="ghost" size="sm" disabled={disabled} onClick={() => setConfirm('unbind')}>
                    {COPY.unlink}
                  </Button>
                )}
              </div>
            )}
          </>
        )}
        {tab === 'context' && (
          <>
            <p>{coordinator?.sharePersonalMemory ? COPY.privateNotes : COPY.memoryInfo}</p>
            <label className="pj-field">
              {COPY.goal}
              <input
                disabled={disabled}
                maxLength={PROJECT_CONTEXT_LIMITS.goal}
                value={goal}
                onChange={e =>
                  editGoal(e.target.value === currentGoal ? undefined : { base: goalEdit?.base ?? currentGoal, value: e.target.value })
                }
                placeholder={COPY.goalHint}
              />
            </label>
            {conflict && (
              <div className="pj-notice pj-conflict" role="alert">
                <div>{COPY.latest}</div>
                <strong>
                  <VisibleText text={currentGoal || COPY.emptyGoal} />
                </strong>
                <div className="pj-actions">
                  <Button variant="outline" size="sm" onClick={() => editGoal(undefined)}>
                    {COPY.acceptLatest}
                  </Button>
                  <Button variant="outline" size="sm" onClick={() => editGoal({ base: currentGoal, value: goal })}>
                    {COPY.keepMine}
                  </Button>
                </div>
              </div>
            )}
            <div className="pj-actions">
              {canWrite && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={disabled || !!conflict || goal.trim() === currentGoal}
                  onClick={() =>
                    void control.write('update', { goal: goal.trim() }).then(ok => {
                      if (ok) editGoal(undefined)
                    })
                  }>
                  {COPY.saveGoal}
                </Button>
              )}
            </div>
            <h3>
              {COPY.notes} · {detail?.memories.length ?? 0}
            </h3>
            {!detail?.memories.length && <p>{COPY.none}</p>}
            {detail?.memories.map(note => (
              <div key={note.id} className="pj-note">
                <div>
                  {note.outsideMemory && <small>{COPY.outside}</small>}
                  <VisibleText text={note.text} />
                </div>
                {canWrite && (
                  <IconButton
                    label={COPY.forget}
                    size="sm"
                    icon={Trash2}
                    disabled={disabled}
                    onClick={() => setConfirm({ remove: note.id })}
                  />
                )}
              </div>
            ))}
            {canWrite ? (
              <>
                <textarea
                  aria-label={COPY.notes}
                  rows={3}
                  disabled={disabled}
                  maxLength={PROJECT_CONTEXT_LIMITS.memoryChars}
                  placeholder={COPY.noteHint}
                  value={text}
                  onChange={e => setText(e.target.value)}
                />
                <div className="pj-option">
                  <label>
                    <input type="checkbox" checked={outside} onChange={e => setOutside(e.target.checked)} />
                    {COPY.outside}
                  </label>
                  <Button
                    disabled={disabled || !text.trim()}
                    size="sm"
                    variant="primary"
                    onClick={() =>
                      void control.write('add', { text: text.trim(), ...(outside ? { outsideMemory: true } : {}) }).then(ok => {
                        if (ok) {
                          setText('')
                          setOutside(false)
                        }
                      })
                    }>
                    {COPY.remember}
                  </Button>
                </div>
              </>
            ) : (
              <p>{COPY.readOnly}</p>
            )}
          </>
        )}
        {tab === 'governance' && shell.catalog?.features?.projectGovernance && <ProjectGovernance shell={shell} projectId={control.id} />}
        {tab === 'history' && (
          <>
            <p>{COPY.privateHistory}</p>
            {!detail?.history.length && <p>{COPY.noHistory}</p>}
            {detail?.history.toReversed().map(item => (
              <button
                type="button"
                className="pj-person"
                key={item.sessionId}
                disabled={control.busy}
                onClick={() => leave(item.milestone)}>
                <History size={18} />
                <span>
                  <strong>
                    {COPY.older}
                    {item.milestone}
                    {COPY.period} · {list.find(a => a.id === item.agentId)?.name ?? COPY.unavailable}
                  </strong>
                  <small>
                    {item.retiredAt.slice(0, 10)} · {item.sharePersonalMemory ? COPY.personal : COPY.public}
                  </small>
                </span>
                <ChevronRight size={16} />
              </button>
            ))}
          </>
        )}
      </div>
      {confirm && (
        <Dialog
          open
          className="pj-dialog"
          title={pending}
          onClose={() => setConfirm(undefined)}
          footer={
            <>
              <Button variant="ghost" onClick={() => setConfirm(undefined)}>
                {drop !== undefined ? COPY.stay : COPY.cancel}
              </Button>
              <Button variant="primary" disabled={drop !== undefined ? control.busy : disabled} onClick={() => void accept()}>
                {confirm === 'retire' ? COPY.retire : confirm === 'unbind' ? COPY.unlink : drop !== undefined ? discardLabel : COPY.remove}
              </Button>
            </>
          }>
          {drop !== undefined ? (
            drop === 'save' || drop === 'create' ? (
              COPY.combination
            ) : (
              COPY.discardInfo
            )
          ) : typeof confirm === 'object' ? (
            COPY.removeInfo
          ) : (
            <>
              {COPY.retireInfo} {control.draft && COPY.draft} {(dirty || unsaved) && COPY.discardInfo}
            </>
          )}
        </Dialog>
      )}
    </Dialog>
  )
}

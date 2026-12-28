import { ProposalRow, matchesProposal, TaskExcerpts } from './ProjectLedger.tsx'
import type { LedgerController } from './useProjectLedger.ts'
import { useState, useMemo, useLayoutEffect, useRef } from 'react'
import {
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  CloudUpload,
  FileDiff,
  GitBranch,
  GitPullRequest,
  Play,
  Layers,
  ListChecks,
  MessageSquare,
} from 'lucide-react'
import { Button, CloseGlyph, IconButton, Modal, StatusWord } from '@latch-code/ui'
import { canReviewSessions, EVIDENCE_COPY } from '../agents/collaboration/evidence.ts'
import {
  projectSessionEligible,
  readsProjectFiles,
  type ProjectProposal,
  type TaskDetail,
  type TaskSummary,
  type WorkbenchDeliveryEntry,
} from '@latch-code/protocol'
import { canOfferCloudHandoff, CloudHandoffDialog } from '../handoffs/CloudHandoffDialog.tsx'
import { useSessionHandoffs } from '../handoffs/useHandoffs.ts'
import { useStableCallback } from '../hooks/useStableCallback.ts'
import { FilePreview } from '../components/SessionPanels.tsx'
import { FileTypeIcon } from '../components/FileTypeIcon.tsx'
import { FileOpenContext, FolderOpenContext } from '../preview/fileContext.ts'
import { OnStage } from './OnStage.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import { GROUP_LABELS, reasonWords, type BoardCard, type BoardColumnGroup } from '../board/model.ts'
import { ProjectProposalRecovery, ProposalReview } from '../board/ProposalReview.tsx'
import { defineCopy } from '../core/i18n.ts'
import { useHostNow, useTicker } from '../core/hostClock.ts'
import { livePhase } from '../conversation.ts'
import { MessageContent } from '../MessageContent.tsx'
import { harnessName, runningHarness } from '../composerChoice.ts'
import { rowStatus, workStatus } from '../sessions.ts'
import { HarnessTile } from '../components/BrandTile.tsx'
import { LazyChangesPanel as ChangesPanel, LazyDeliveryPanel as DeliveryPanel } from '../panel/lazyPanels.tsx'
import { useStagingWrites } from '../panel/changes/useStaging.ts'
import type { ChangesTarget } from '../panel/changes/ChangesPanel.tsx'
import { stopProjectRun } from './projectOperations.ts'
import { ProjectSessions } from './ProjectSessions.tsx'
import { DispatcherName, type LeadInput } from './DispatcherName.tsx'
import { ProjectReview } from './ProjectReview.tsx'
import { WorkbenchDecision } from './WorkbenchDecision.tsx'
import { useOutputSettlement, useWorkbenchSession, useWorkbenchDelivery, deliveryChecks } from './useWorkbenchEvidence.ts'
import type { ShellState } from './useShellLayout.tsx'
import {
  PROJECT_GROUPS,
  primaryTask,
  cardName,
  cardMembers,
  projectUpdates,
  type ProjectCards,
  type ProjectFocus,
  type TaskSurface,
} from './projectCards.ts'
import { ProjectTaskSearch, type ProjectFilter } from './ProjectTaskSearch.tsx'
import { ProjectAssignments } from './ProjectAssignments.tsx'
import { projectActors, projectAssignments, projectMatches, type ProjectActor, type ProjectStages } from './projectTaskFilter.ts'
import type { NewMode } from '../board/WorkBoardNew.tsx'
import type { TaskListView } from './projectPlace.ts'

const COPY = defineCopy(
  {
    open: '打开原会话',
    closePreview: '关闭文件预览',
    noPreview: '当前无法预览文件，请在原会话里查看。',
    handoff: '交给其他电脑继续',
    back: '返回任务',
    details: '进展',
    diff: '改动',
    delivery: '交付',
    earlier: '最近 7 天',
    untitled: '未命名会话',
    empty: '项目里还没有任务',
    hint: '直接开始会话，或先记一条待办。统筹派出的任务也会出现在这里。',
    new: '新建任务',
    start: '开始',
    more: '显示更多',
    accept: '审阅提议',
    suggest: '待办提议',
    loading: '正在读取…',
    working: '正在执行',
    stop: '停止',
    stopping: '正在停止…',
    retryStop: '核对停止结果',
    closed: '已结束',
    changed: (n: number) => n + ' 个文件有改动',
    waiting: '等待确认',
    waitingForReview: '需要你验收',
    viewItem: '查看待办与讨论',
    mixed: '这条待办还有其他项目或暂时不可见的会话。此处仅展示本项目的成员。',
    removed: '这项工作已移出本项目，或不在最近 7 天内。',
    pendingAccept: (count: number) => '接受 ' + count + ' 条提议',
    pendingDismiss: (count: number) => '拒绝 ' + count + ' 条提议',
    emptyResult: '还没有回复',
    reconnectResult: '连接恢复后可查看回复。',
    readError: '暂时读不到会话',
    retry: '重试',
    last: '最近进展',
    scope: '工作树',
    scheduled: '定时任务',
    manage: '管理定时任务',
    notChecked: '暂无改动信息',
    noChanges: '暂无待交付的改动',
    changesHint: '列出可交付、运行中和需要你处理的代码会话。打开会话查看实际文件和分支。',
    original: '查看原发言',
    private: '仅全部数据设备可见',
    tabs: '任务详情',
    other: '依赖其他会话',
    done: '已结束',
    unknown: '结果待核对',
    final: '最后回复',
    decision: '处理',
    changes: '查看改动',
    openFeed: '查看任务',
    updates: (n: number) => '上次查看后，' + n + ' 项有更新',
    updated: '已更新',
    filter: '有更新或需要你',
    all: '显示全部',
    reset: '清除筛选',
    none: '没有符合条件的任务',
    dispatch: '派出',
    unassigned: '待安排',
    sessions: (n: number) => n + ' 个会话',
  },
  {
    open: 'Open original session',
    closePreview: 'Close file preview',
    noPreview: 'Preview is unavailable. Open the file in the original session.',
    handoff: 'Hand off to another computer',
    back: 'Back to tasks',
    details: 'Progress',
    diff: 'Changes',
    delivery: 'Delivery',
    earlier: 'Last 7 days',
    untitled: 'Untitled session',
    empty: 'No tasks in this project',
    hint: 'Start a session or save a to-do. Tasks assigned by the coordinator will also appear here.',
    new: 'New task',
    start: 'Start',
    more: 'Show more',
    accept: 'Review proposal',
    suggest: 'Proposed task',
    loading: 'Loading…',
    working: 'Running',
    stop: 'Stop',
    stopping: 'Stopping…',
    retryStop: 'Check stop',
    closed: 'Ended',
    changed: (n: number) => n + ' changed files',
    waiting: 'Waiting for confirmation',
    waitingForReview: 'Ready for your review',
    viewItem: 'Open task and discussion',
    mixed: 'Other sessions belong to another project or are unavailable. Only this project’s sessions are shown here.',
    removed: 'This item has moved or is outside the seven-day window.',
    pendingAccept: (count: number) => 'Accept ' + count + ' proposals',
    pendingDismiss: (count: number) => 'Dismiss ' + count + ' proposals',
    emptyResult: 'No reply yet',
    reconnectResult: 'Reconnect to read the reply.',
    readError: 'Conversation unavailable',
    retry: 'Retry',
    last: 'Latest progress',
    scope: 'Worktree',
    scheduled: 'Scheduled tasks',
    manage: 'Manage schedules',
    notChecked: 'No change details yet',
    noChanges: 'No changes ready for delivery',
    changesHint: 'Code sessions needing attention, running, or ready for delivery. Open a session for its files and branch.',
    original: 'Original message',
    private: 'Full data access only',
    tabs: 'Task details',
    other: 'Waiting on another session',
    done: 'Ended',
    unknown: 'Check outcome',
    final: 'Last reply',
    decision: 'Review',
    changes: 'View changes',
    openFeed: 'View tasks',
    updates: (n: number) => (n === 1 ? 'One update since your last visit' : n + ' tasks updated since your last visit'),
    updated: 'Updated',
    filter: 'Updated or needs you',
    all: 'Show all',
    reset: 'Clear filters',
    none: 'No matching tasks',
    dispatch: 'dispatched',
    unassigned: 'Unassigned',
    sessions: (n: number) => n + ' sessions',
  },
)

function sessionScope(shell: ShellState) {
  const { device } = shell.snapshot
  return device.id + ':' + device.dataScope + ':' + device.scopes.join(',')
}

export function isCurrentTaskDetail(task: TaskSummary, detail: TaskDetail | undefined): detail is TaskDetail {
  if (!detail || detail.summary.id !== task.id || detail.summary.runId !== task.runId) return false
  return (task.status === 'running' && Boolean(task.runId)) || detail.summary.updatedAt === task.updatedAt
}

function TaskRunningStatus({
  task,
  detail,
  shell,
  showStep = false,
}: {
  task: TaskSummary
  detail?: TaskDetail | undefined
  shell: ShellState
  showStep?: boolean
}) {
  const connected = shell.connection === 'connected'
  const stopping = shell.stopping.has(task.id) || task.live?.activity === 'cancelling'
  useTicker(connected && shell.onStage && Boolean(task.live?.runStartedAt) ? 'second' : false)
  const now = useHostNow()
  const status = workStatus(task, { connected, now, stopping })
  const stepText = useMemo(() => {
    if (!showStep || !connected || !detail) return undefined
    const phase = livePhase(detail, { cancelling: stopping, approvals: detail.approvals.length, hostNow: 0 })
    return phase.kind === 'tool' ? phase.text : undefined
  }, [showStep, connected, detail, stopping])
  return (
    <>
      <StatusWord tone={status.tone}>{status.words}</StatusWord>
      {stepText && (
        <p className="pj-excerpt-step">
          <VisibleText text={stepText} />
        </p>
      )}
    </>
  )
}

function TaskExcerpt({
  task,
  shell,
  canReview,
  view,
}: {
  task: TaskSummary
  shell: ShellState
  canReview: boolean
  view?: TaskListView | undefined
}) {
  // The reply is read again after a way back; its room is held so what stands under it does not move.
  const [reserved] = useState(view?.excerpt)
  const settling = useOutputSettlement(task)
  const { element, detail, error, retry, loading } = useWorkbenchSession<HTMLDivElement>(
    task,
    sessionScope(shell),
    shell.onStage && shell.connection === 'connected',
    task.status === 'running' ? 1800 : settling ? 400 : undefined,
    settling,
  )
  const [source, setSource] = useState<TaskDetail>()
  const offer = canOfferCloudHandoff(shell, task)
  const running = task.status === 'running'
  const start = detail?.messages.findLastIndex(message => message.role === 'user' && !message.steered) ?? -1
  const current = isCurrentTaskDetail(task, detail)
  const last =
    current && start >= 0 ? detail.messages.slice(start + 1).findLast(message => message.role === 'assistant' && message.text) : undefined
  const reply = current ? detail.liveText || last?.text : undefined
  const ended = !running ? rowStatus(task) : undefined
  return (
    <>
      <div
        ref={element}
        className="pj-excerpt"
        data-error={error ? '' : undefined}
        style={reserved && !current && !error ? { minHeight: reserved } : undefined}>
        {error ? (
          <div className="pj-notice" role="alert">
            <span>{error || COPY.readError}</span>
            <Button size="xs" variant="outline" onClick={retry}>
              {COPY.retry}
            </Button>
          </div>
        ) : reply ? (
          <>
            <div className="pj-excerpt-head">
              <h4>{task.runOutcome === 'completed' && task.status === 'idle' && !last?.outputsPending ? COPY.final : COPY.last}</h4>
              {running && <TaskRunningStatus task={task} shell={shell} />}
            </div>
            <div className="message-text">
              <MessageContent text={reply} streaming={!!detail?.liveText} />
            </div>
          </>
        ) : running ? (
          <TaskRunningStatus task={task} detail={current ? detail : undefined} shell={shell} showStep />
        ) : !current && shell.connection !== 'connected' ? (
          <p className="pj-excerpt-empty">{COPY.reconnectResult}</p>
        ) : !current ? (
          loading || detail ? (
            <StatusWord tone="running">{COPY.loading}</StatusWord>
          ) : (
            <span aria-busy="true" />
          )
        ) : (
          <>
            {ended?.kind === 'ended' && <StatusWord tone="neutral">{ended.word}</StatusWord>}
            <p className="pj-excerpt-empty">{COPY.emptyResult}</p>
          </>
        )}
      </div>
      {(offer || canReview) && (
        <div className="pj-actions">
          {offer && (
            <Button
              size="sm"
              variant="outline"
              icon={CloudUpload}
              disabled={!detail || detail.summary.id !== task.id || shell.connection !== 'connected'}
              onClick={() => setSource(detail)}>
              {COPY.handoff}
            </Button>
          )}
          {canReview && (
            <Button variant="outline" size="sm" icon={ListChecks} onClick={() => shell.openEvidence({ sessionId: task.id })}>
              {EVIDENCE_COPY.manage}
            </Button>
          )}
          {source && source.summary.id === task.id && (
            <CloudHandoffDialog shell={shell} source={{ ...source, summary: task }} onClose={() => setSource(undefined)} />
          )}
        </div>
      )}
    </>
  )
}

function ProjectGit({
  task,
  shell,
  surface,
  show,
}: {
  task: TaskSummary
  shell: ShellState
  surface: TaskSurface
  show: (next: TaskSurface) => void
}) {
  const { snapshot, catalog, access, phone } = shell
  const { element, detail } = useWorkbenchSession<HTMLDivElement>(
    task,
    sessionScope(shell),
    shell.onStage && shell.connection === 'connected',
  )
  const delivering = surface === 'delivery'
  const [visited, setVisited] = useState(delivering)
  if (delivering && !visited) setVisited(true)
  const [file, setFile] = useState<{ path: string; root?: string }>()
  const closeFile = () => setFile(undefined)
  const stagingWrites = useStagingWrites(task, snapshot)
  const [target, setTarget] = useState<ChangesTarget>()
  const harness = runningHarness(catalog, task)
  const canRead = readsProjectFiles(snapshot.device.dataScope)
  const canRun = access.scopes.has('run') && !task.archived
  const offline = shell.connection !== 'connected'
  const canPreview = canRead && catalog?.features?.filePreview === true
  const preview = (path: string, root?: string) => {
    if (canPreview) setFile({ path, ...(root ? { root } : {}) })
    else shell.setToast({ tone: 'error', text: COPY.noPreview })
  }
  // The conversation behind this project can belong to a different worktree.
  const receipt = delivering ? snapshot.handoffs?.find(item => item.targetSessionId === task.id && item.hasDeliveryDraft) : undefined
  const { handoffs } = useSessionHandoffs({
    sessionId: task.id,
    summaries: snapshot.handoffs,
    enabled: !!receipt && canRead && canRun && shell.onStage && !offline && catalog?.features?.handoffs === true,
  })
  const draft =
    receipt
    && handoffs.find(
      item => item.id === receipt.id && item.targetSessionId === task.id && item.updatedAt === receipt.updatedAt && !item.contentRemoved,
    )?.deliveryDraft
  const onOutcome = useStableCallback(() => {
    void shell.refresh()
  })
  const common = { summary: task, canRun, phone, offline, ...(snapshot.hostName ? { hostName: snapshot.hostName } : {}) }
  return (
    <div ref={element} className="pj-git">
      {visited && (
        <OnStage away={!delivering}>
          <DeliveryPanel
            {...common}
            open={delivering}
            agentDraft={draft}
            revision={detail?.sync?.revision}
            canReadFiles={canRead}
            sync={catalog?.features?.gitSync === true}
            onOpenFile={(path, rootId) => {
              const root = rootId ?? task.folders?.[0]?.id
              if (!catalog?.features?.changes) return preview(path, root)
              setTarget({ scope: 'uncommitted', file: { path, ...(root ? { root } : {}) }, nonce: Date.now() })
              show('diff')
            }}
            onOutcome={onOutcome}
            onWorktreeChanged={text => {
              if (text) shell.setToast({ tone: 'ok', text })
              void shell.refresh()
            }}
          />
        </OnStage>
      )}
      {surface === 'diff' && (
        <ChangesPanel
          {...common}
          messages={detail?.messages ?? []}
          engine={harness ? harnessName(harness) : task.harnessId}
          local={access.local}
          stagingWrites={stagingWrites}
          canRead={canRead}
          canChooseComparisonBase={snapshot.device.dataScope === 'all'}
          gitHunks={catalog?.features?.gitHunks === true}
          {...(target ? { target } : {})}
          reviewNotes={catalog?.features?.reviewNotes === true}
          notesRevision={snapshot.reviewNotes?.find(note => note.sessionId === task.id)?.revision ?? 0}
          canQueue={catalog?.features?.queue === true}
          onOpenFile={item => preview(item.path, item.root)}
          onToast={(text, tone = 'ok') => shell.setToast({ text, tone })}
          {...(catalog?.features?.gitDelivery ? { onDeliver: () => show('delivery') } : {})}
        />
      )}
      {file && canPreview && (
        <Modal label={file.path} variant="page" className="pj-file-preview" onClose={closeFile}>
          <FolderOpenContext.Provider value={undefined}>
            <FileOpenContext.Provider value={undefined}>
              <FilePreview
                key={JSON.stringify([file.root, file.path])}
                tab={{
                  id: 'project-preview',
                  target: { sessionId: task.id, reference: file.path, ...(file.root ? { rootId: file.root } : {}) },
                }}
                readOnly
                local={access.local}
                deviceId={snapshot.device.id}
                rootLabel={COPY.scope}
                leadingIcon={<FileTypeIcon path={file.path} size={16} mention />}
                headerTrailing={
                  <IconButton size="xs" icon={CloseGlyph} label={COPY.closePreview} data-layer-close="" onClick={closeFile} />
                }
                onResolved={() => {}}
              />
            </FileOpenContext.Provider>
          </FolderOpenContext.Provider>
        </Modal>
      )}
    </div>
  )
}

function StopTask({ shell, task }: { shell: ShellState; task: TaskSummary }) {
  const pending = shell.cancelUncertain.has(task.id)
  if (!pending && task.status !== 'running' && task.status !== 'waiting-approval') return null
  const stopping = shell.stopping.has(task.id) || task.live?.activity === 'cancelling'
  const text = pending ? COPY.retryStop : stopping ? COPY.stopping : COPY.stop
  return (
    <Button
      variant="outline"
      size="xs"
      aria-label={text + ' ' + task.title}
      disabled={shell.connection !== 'connected' || (stopping && !pending)}
      onClick={() => stopProjectRun(shell, task.id, task.runId)}>
      {text}
    </Button>
  )
}

function Evidence({ entry }: { entry?: WorkbenchDeliveryEntry | undefined }) {
  if (!entry) return null
  const checks = deliveryChecks(entry)
  const pr = entry.pr?.pr
  return (
    <>
      {entry.state?.files ? (
        <span>
          <FileDiff size={12} />
          {COPY.changed(entry.state.files)}
        </span>
      ) : null}
      {pr && (
        <span>
          <GitPullRequest size={12} />#{pr.number}
          {checks ? ' · ' + checks : ''}
        </span>
      )}
    </>
  )
}

function ProjectTaskDetail({
  ledger,
  shell,
  card,
  focus,
  select,
  review,
  compose,
  actors,
  view,
  ...leading
}: LeadInput & {
  view?: TaskListView | undefined
  shell: ShellState
  ledger: LedgerController
  card: BoardCard
  actors: ReadonlyMap<string, ProjectActor>
  focus: ProjectFocus
  select: (focus?: ProjectFocus) => void
  review: (id: string) => void
  compose: (mode: NewMode) => void
}) {
  const members = cardMembers(card)
  const task = members.find(t => t.id === focus.id) ?? primaryTask(card)
  const pin = task && focus.id === card.id && card.kind === 'item' ? task.id : undefined
  useLayoutEffect(() => {
    // The first visible session is a starting point. Another run needing attention must never take over the open detail.
    if (pin) select({ ...focus, id: pin })
  }, [pin, focus, select])
  const back = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => {
    back.current?.focus({ preventScroll: true })
  }, [])
  const surface = focus.surface ?? 'details'
  const show = (next: TaskSurface) => select({ id: task?.id ?? card.id, surface: next })
  const { catalog } = shell
  const open = (id: string) => shell.choose(id)
  const details = surface === 'details' || !task
  const [visitedGit, setVisitedGit] = useState(!details)
  if (!details && !visitedGit) setVisitedGit(true)
  const singleHarness = members.length === 1 && task ? runningHarness(catalog, task) : undefined
  const singleBranch = members.length === 1 && task ? (task.worktree?.branch ?? task.branch) : undefined
  // Every member's, so that choosing another session leaves the head as it is.
  const dispatchers = new Map(members.flatMap(member => actors.get(member.id)?.dispatch ?? []).map(person => [person.id, person]))
  const needsDecision = !!task && (task.board?.group === 'attention' || task.status === 'waiting-approval' || !!task.pendingQuestions)
  const canReviewEvidence = !!task && canReviewSessions(shell.snapshot) && projectSessionEligible(task, task.workspaceId ?? 'default')
  return (
    <div className="pj-detail">
      <div className="pj-detail-head">
        <div className="pj-detail-top">
          <Button ref={back} size="xs" variant="ghost" onClick={() => select()}>
            <span aria-hidden="true">←</span> {COPY.back}
          </Button>
          {task && (
            <>
              <StopTask task={task} shell={shell} />
              <Button size="xs" variant="outline" icon={ArrowUpRight} onClick={() => open(task.id)}>
                {COPY.open}
              </Button>
            </>
          )}
        </div>
        <div className="pj-detail-title">
          <h3>
            <VisibleText text={cardName(card) || COPY.untitled} />
          </h3>
          {(singleHarness || singleBranch || dispatchers.size > 0) && (
            <div className="pj-detail-meta">
              {singleHarness && (
                <span className="pj-detail-fact">
                  <HarnessTile harness={singleHarness} size={14} />
                  <span>{harnessName(singleHarness)}</span>
                </span>
              )}
              {[...dispatchers.values()].map(person => (
                <span key={person.id} className="pj-dispatcher">
                  <DispatcherName person={person} {...leading} /> {COPY.dispatch}
                </span>
              ))}
              {singleBranch && (
                <span className="pj-detail-fact">
                  <GitBranch size={12} />
                  <span>
                    <VisibleText text={singleBranch} />
                  </span>
                </span>
              )}
            </div>
          )}
        </div>
        {members.length > 1 && task && (
          <ProjectSessions catalog={catalog} members={members} current={task.id} choose={id => select({ id })} />
        )}
        {task && (
          <div className="pj-tabs" role="group" aria-label={COPY.tabs}>
            <button type="button" aria-pressed={details} onClick={() => show('details')}>
              {COPY.details}
            </button>
            {catalog?.features?.changes && task.mode !== 'chat' && (
              <button type="button" aria-pressed={surface === 'diff'} onClick={() => show('diff')}>
                {COPY.diff}
              </button>
            )}
            {catalog?.features?.gitDelivery && task.mode !== 'chat' && (
              <button type="button" aria-pressed={surface === 'delivery'} onClick={() => show('delivery')}>
                {COPY.delivery}
              </button>
            )}
          </div>
        )}
      </div>
      {details && (
        <div className="pj-list">
          <TaskExcerpts ledger={ledger} shell={shell} item={card.id} />
          {task
            && (needsDecision ? (
              <>
                <WorkbenchDecision shell={shell} task={task} onOpenSession={open} emphasis />
                {canReviewEvidence && (
                  <div className="pj-actions">
                    <Button variant="outline" size="sm" icon={ListChecks} onClick={() => shell.openEvidence({ sessionId: task.id })}>
                      {EVIDENCE_COPY.manage}
                    </Button>
                  </div>
                )}
              </>
            ) : (
              <TaskExcerpt key={sessionScope(shell) + ':' + task.id} task={task} shell={shell} canReview={canReviewEvidence} view={view} />
            ))}
          {card.kind === 'item' && (
            <div className={task ? 'pj-item-section' : 'pj-item-body'}>
              {card.item.roomSource
                && shell.snapshot.agentRooms?.some(room => room.id === card.item.roomSource?.roomId && !room.archived) && (
                  <div className="pj-actions">
                    <Button
                      variant="ghost"
                      size="xs"
                      icon={ArrowUpRight}
                      onClick={() => shell.openAgentRoom(card.item.roomSource!.roomId, undefined, card.item.roomSource!.messageId)}>
                      {COPY.original}
                    </Button>
                  </div>
                )}
              <ProjectReview
                key={sessionScope(shell) + card.item.id}
                shell={shell}
                item={card.item}
                tasks={members}
                review={review}
                actions={
                  <>
                    <Button size="sm" variant="outline" icon={MessageSquare} onClick={() => shell.openItem(card.id)}>
                      {COPY.viewItem}
                    </Button>
                    {!card.item.closedAt && !card.item.sessionIds.length && shell.canStart && (
                      <Button size="sm" variant="primary" icon={Play} onClick={() => compose({ kind: 'start', item: card.item })}>
                        {COPY.start}
                      </Button>
                    )}
                  </>
                }
              />
              {card.item.sessionIds.length > members.length && <p className="pj-muted">{COPY.mixed}</p>}
            </div>
          )}
          {card.kind === 'proposal' && (
            <ProposalReview
              shell={shell}
              projectId={shell.route.projectId}
              proposal={card.proposal}
              writes={shell.proposalWrites}
              onClose={() => select()}
            />
          )}
        </div>
      )}
      {task && visitedGit && (
        <OnStage away={details}>
          <ProjectGit key={sessionScope(shell) + ':' + task.id} shell={shell} task={task} surface={surface} show={show} />
        </OnStage>
      )}
    </div>
  )
}

function TaskGroup({
  proposals,
  openProposal,
  actors,
  updates,
  filtered,
  group,
  cards,
  select,
  shell,
  entries,
  compose,
  changes,
  view,
}: {
  view?: TaskListView | undefined
  proposals: ProjectProposal[]
  openProposal: (id: string) => void
  group: BoardColumnGroup
  actors: ReadonlyMap<string, ProjectActor>
  updates: ReadonlySet<string>
  filtered: boolean
  cards: BoardCard[]
  shell: ShellState
  select: (focus: ProjectFocus) => void
  entries: ReadonlyMap<string, WorkbenchDeliveryEntry>
  compose: (mode: NewMode) => void
  changes: boolean
}) {
  const name = group + (filtered ? '-filtered' : '')
  const [closed, fold] = useState(() => view?.groups.get(name)?.closed)
  const folded = closed ?? (group === 'done' && !filtered)
  const [limit, more] = useState(() => view?.groups.get(name)?.limit ?? 16)
  useLayoutEffect(() => {
    view?.groups.set(name, { closed, limit })
    return () => {
      view?.groups.delete(name)
    }
  }, [view, name, closed, limit])
  const total = cards.length + proposals.length
  if (!total) return null
  return (
    <section className="pj-group" data-group={group}>
      <button type="button" className="pj-group-label" aria-expanded={!folded} onClick={() => fold(!folded)}>
        <ChevronDown size={14} aria-hidden="true" />
        <span>{GROUP_LABELS[group]}</span>
        <span className="pj-group-total">{total}</span>
        {group === 'done' && <small>{COPY.earlier}</small>}
      </button>
      {!folded && proposals.slice(0, limit).map(p => <ProposalRow key={p.id} p={p} shell={shell} show={openProposal} />)}
      {!folded
        && cards.slice(0, Math.max(0, limit - proposals.length)).map(card => {
          const task = primaryTask(card)
          const entry = task ? entries.get(task.id) : undefined
          const actor = task ? actors.get(task.id) : undefined
          const harness = runningHarness(shell.catalog, task)
          const branch = task?.worktree?.branch ?? entry?.state?.branch ?? task?.branch
          const text = cardName(card) || COPY.untitled
          const reason =
            group === 'attention' && task
              ? reasonWords(task)
              : card.kind === 'proposal'
                ? COPY.suggest
                : card.kind === 'item' && card.item.board.reason === 'settled'
                  ? COPY.waitingForReview
                  : undefined
          const show = () => select({ id: card.id, ...(changes && task ? { surface: 'diff' } : {}) })
          return (
            <div key={card.id} className="pj-card" data-kind={card.kind} data-project-card={card.id}>
              <button type="button" className="pj-card-main" onClick={show}>
                <span className="pj-card-icon">
                  {harness ? (
                    <HarnessTile harness={harness} size={16} />
                  ) : card.kind === 'item' ? (
                    <Layers size={15} />
                  ) : (
                    <ListChecks size={15} />
                  )}
                </span>
                <span className="pj-card-body">
                  <strong>
                    <VisibleText text={text} />
                  </strong>
                  <span className="pj-card-facts">
                    {reason && <span className="pj-reason">{reason}</span>}
                    {updates.has(card.id) && <span className="pj-updated">{COPY.updated}</span>}
                    {actor?.executor && (
                      <span className="pj-executor">
                        <VisibleText text={actor.executor} />
                      </span>
                    )}
                    {actor?.dispatcher && (
                      <span>
                        <VisibleText text={actor.dispatcher} /> {COPY.dispatch}
                      </span>
                    )}
                    {branch && (
                      <span>
                        <GitBranch size={12} />
                        <VisibleText text={branch} />
                      </span>
                    )}
                    <Evidence entry={entry} />
                    {!branch && !reason && !actor?.executor && !entry?.state?.files && !entry?.pr && (
                      <span>{group === 'todo' && !task ? COPY.unassigned : GROUP_LABELS[group]}</span>
                    )}
                    {card.kind === 'item' && card.sessions.length > 1 && (
                      <span>
                        <Layers size={12} />
                        {COPY.sessions(card.sessions.length)}
                      </span>
                    )}
                  </span>
                </span>
              </button>
              {task?.status === 'running' ? (
                <StopTask task={task} shell={shell} />
              ) : card.kind === 'item' && !card.item.sessionIds.length && !card.item.closedAt && shell.canStart ? (
                <Button variant="outline" size="xs" onClick={() => compose({ kind: 'start', item: card.item })}>
                  {COPY.start}
                </Button>
              ) : group === 'attention' || card.kind === 'proposal' ? (
                <Button variant="outline" size="xs" onClick={show}>
                  {card.kind === 'proposal' ? COPY.accept : COPY.decision}
                </Button>
              ) : (
                <ChevronRight size={15} aria-hidden="true" />
              )}
            </div>
          )
        })}
      {!folded && limit < total && (
        <Button size="sm" variant="ghost" onClick={() => more(limit + 32)}>
          {COPY.more}
        </Button>
      )}
    </section>
  )
}

export function ProjectTasks({
  stages,
  ledger,
  openProposal,
  shell,
  cards,
  lastVisit,
  filter,
  setFilter,
  changes,
  focus,
  select,
  review,
  compose,
  view,
  ...leading
}: LeadInput & {
  /** What the page keeps of this list for a way back. */
  view?: TaskListView | undefined
  shell: ShellState
  ledger: LedgerController
  stages: ProjectStages
  openProposal: (id: string) => void
  cards: ProjectCards
  filter: ProjectFilter
  setFilter: (next: ProjectFilter) => void
  lastVisit: number | undefined
  changes: boolean
  focus?: ProjectFocus | undefined
  select: (focus?: ProjectFocus) => void
  review: (id: string) => void
  compose: (mode: NewMode) => void
}) {
  const { groups } = cards
  const selected = focus && cards.byId.get(focus.id)
  const updates = useMemo(() => {
    const current = projectUpdates(groups, changes ? undefined : lastVisit)
    if (!changes && lastVisit !== undefined)
      for (const proposals of Object.values(stages.accepted))
        for (const proposal of proposals) {
          if (Date.parse(proposal.updatedAt ?? proposal.createdAt) > lastVisit) current.add(proposal.id)
        }
    return current
  }, [groups, changes, lastVisit, stages])
  const { snapshot, route } = shell
  const actors = useMemo(() => projectActors(snapshot, route.projectId ?? '', cards), [snapshot, route.projectId, cards])
  const recent = !!filter.recent && updates.size > 0 && !changes
  const assignments = useMemo(
    () => (!changes && (filter.assignments || filter.assignedTo) ? projectAssignments(groups, actors, { stages, snapshot }) : undefined),
    [changes, filter.assignments, filter.assignedTo, groups, actors, stages, snapshot],
  )
  const selectedTasks = filter.assignedTo ? assignments?.get(filter.assignedTo)?.cards : undefined
  const filtered = !changes && (recent || !!filter.group || !!filter.query?.trim() || !!filter.assignedTo)
  const list = useRef<HTMLDivElement>(null)
  const restore = useRef<{ id: string; top: number; trigger: HTMLElement | null } | undefined>(
    focus && view?.under !== undefined ? { id: focus.id, top: view.under, trigger: null } : undefined,
  )
  const start = (target: ProjectFocus) => {
    const trigger = document.activeElement
    restore.current = {
      id: target.id,
      top: list.current?.scrollTop ?? 0,
      trigger: trigger instanceof HTMLElement && list.current?.contains(trigger) ? trigger : null,
    }
    select(cards.byId.get(target.id)?.kind === 'proposal' ? { ...target, proposal: true } : target)
  }
  const proposalGone = !!focus?.proposal && !selected
  useLayoutEffect(() => {
    if (proposalGone) select()
  }, [proposalGone, select])
  useLayoutEffect(() => {
    const mark = restore.current
    if (!list.current) return
    if (selected) {
      restore.current ??= { id: selected.id, top: list.current.scrollTop, trigger: null }
      if (view) view.under = restore.current.top
      return
    }
    if (view) view.under = undefined
    if (!mark) return
    restore.current = undefined
    if (document.activeElement !== document.body && !list.current.contains(document.activeElement)) return
    const root = list.current
    root.scrollTop = mark.top
    const main = root.querySelector<HTMLElement>('[data-project-card="' + CSS.escape(mark.id) + '"] .pj-card-main')
    const node = mark.trigger?.isConnected && root.contains(mark.trigger) ? mark.trigger : (main ?? root)
    node.focus({ preventScroll: true })
    if (node !== root) node.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [selected, view])
  const ids = useMemo(
    () =>
      PROJECT_GROUPS.flatMap(group => (group === 'done' ? [] : groups[group].flatMap(card => cardMembers(card).map(t => t.id)))).slice(
        0,
        12,
      ),
    [groups],
  )
  const delivery = useWorkbenchDelivery(shell.snapshot, shell.connection, shell.onStage && !focus && ids.length > 0, ids)
  const shown = changes ? (['deliver', 'running', 'attention'] as const) : PROJECT_GROUPS
  const visible = shown.map(group => ({
    group,
    proposals:
      changes || (filter.group && filter.group !== group)
        ? []
        : stages.accepted[group].filter(
            p =>
              (!filter.assignedTo || selectedTasks?.has(p.id))
              && (!recent || group === 'attention' || updates.has(p.id))
              && matchesProposal(shell, p, filter.query ?? ''),
          ),
    items: changes
      ? groups[group].filter(card => cardMembers(card).some(t => t.mode !== 'chat'))
      : filter.group && filter.group !== group
        ? []
        : filtered
          ? groups[group].filter(
              card =>
                (!filter.assignedTo || selectedTasks?.has(card.id))
                && (!recent || group === 'attention' || updates.has(card.id))
                && projectMatches(card, actors, filter.query ?? ''),
            )
          : groups[group],
  }))
  const total = visible.reduce((sum, section) => sum + section.items.length + section.proposals.length, 0)
  return (
    <>
      {selected && focus && (
        <ProjectTaskDetail
          {...leading}
          actors={actors}
          ledger={ledger}
          shell={shell}
          card={selected}
          focus={focus}
          select={select}
          review={review}
          compose={compose}
          view={view}
        />
      )}
      <div ref={list} className="pj-list" tabIndex={-1} hidden={!!selected} aria-label={changes ? COPY.diff : COPY.openFeed}>
        {!changes && (filtered || total > 0) && (
          <ProjectTaskSearch
            filter={filter}
            setFilter={setFilter}
            counts={stages.counts}
            total={total}
            breakdown={
              !!filter.assignedTo
              || !!filter.assignments
              || actors.size > 0
              || Object.values(stages.accepted).some(items => items.length)
              || groups.todo.some(card => card.kind === 'item')
            }
          />
        )}
        {assignments && <ProjectAssignments filter={filter} setFilter={setFilter} rows={assignments} />}
        {updates.size > 0 && (
          <div className="pj-visit">
            <span>{COPY.updates(updates.size)}</span>
            <Button size="xs" variant="outline" aria-pressed={recent} onClick={() => setFilter(recent ? {} : { recent: true })}>
              {recent ? COPY.all : COPY.filter}
            </Button>
          </div>
        )}
        {[...shell.proposalWrites.states].map(([id, state]) => {
          if (state.state !== 'unknown' || !state.project || state.project.id !== shell.route.projectId) return null
          return (
            <div key={id} className="pj-notice pj-proposal-retry" role="alert">
              <strong>{(state.project.action === 'accept' ? COPY.pendingAccept : COPY.pendingDismiss)(state.project.count)}</strong>
              <ProjectProposalRecovery
                state={state}
                retry={() => void shell.proposalWrites.retry(id)}
                forget={() => shell.proposalWrites.forget(id)}
              />
            </div>
          )
        })}
        {focus && !selected && !proposalGone && (
          <div className="pj-notice" role="status">
            {COPY.removed}
            <Button size="xs" onClick={() => select()}>
              {COPY.back}
            </Button>
          </div>
        )}
        {changes && <p className="pj-description">{COPY.changesHint}</p>}
        {!total && filtered && (
          <div className="pj-empty">
            <h3>{COPY.none}</h3>
            <Button variant="outline" size="sm" onClick={() => setFilter({})}>
              {COPY.reset}
            </Button>
          </div>
        )}
        {!total && !filtered && (
          <div className="pj-empty">
            {changes ? <FileDiff size={26} /> : <ListChecks size={26} />}
            <h3>{changes ? COPY.noChanges : COPY.empty}</h3>
            {!changes && (
              <>
                <p>{COPY.hint}</p>
                {shell.canStart && (
                  <Button size="sm" variant="outline" onClick={() => compose({ kind: 'new' })}>
                    {COPY.new}
                  </Button>
                )}
              </>
            )}
          </div>
        )}
        {visible.map(({ group, items, proposals }) => (
          <TaskGroup
            proposals={proposals}
            openProposal={openProposal}
            key={group + (filtered ? '-filtered' : '')}
            actors={actors}
            group={group}
            cards={items}
            changes={changes}
            shell={shell}
            entries={delivery.entries}
            updates={updates}
            filtered={filtered}
            select={start}
            compose={compose}
            view={view}
          />
        ))}
        {changes && delivery.error && (
          <div className="pj-notice" role="alert">
            {delivery.error}
            <Button size="xs" onClick={delivery.refresh}>
              {COPY.retry}
            </Button>
          </div>
        )}
      </div>
    </>
  )
}

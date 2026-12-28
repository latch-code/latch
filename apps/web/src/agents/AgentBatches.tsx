import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useMinuteClock } from '../core/hostClock.ts'
import { useApi } from '../core/hostScope.tsx'
import type { AgentBatch, AgentBatchItem, AgentMention, Handoff, HandoffSummary } from '@latch-code/protocol'
import { Button, ChevronDownGlyph, ChevronRightGlyph, CodeGlyph, Icon, InlineNotice, MessageGlyph, StatusWord } from '@latch-code/ui'
import { VisibleText } from '../components/VisibleText.tsx'
import { quotedExcerpt } from '../composer/quotedExcerpt.ts'
import { defineCopy, formatList, formatNumber, plural, useLocale } from '../core/i18n.ts'
import { composerGate } from '../core/permissions.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { WorkbenchDecision } from '../shell/WorkbenchDecision.tsx'
import { AgentBatchControls } from './AgentBatchControls.tsx'
import { AgentMentionHistory, MENTION_COPY, readMention } from './AgentMentions.tsx'
import { AgentSessionResult } from './AgentSessionResult.tsx'
import { batchProgress, batchSettled } from './agentBatches.ts'
import { agentIndex } from './agentIndex.ts'
import { LEVEL_COPY } from './dispatchLevels.ts'
import { sessionActions } from './agentSessionList.ts'
import { findAgent } from './model.ts'
import { whenWords } from './scheduleModel.ts'
import { workbenchDraftState } from './workbench.ts'

const COPY = defineCopy(
  {
    title: '本次分工',
    unnamed: { code: '代码任务', consult: '咨询' },
    state: {
      queued: '排队中',
      waiting: '等前置工作',
      starting: '正在启动',
      running: '运行中',
      'waiting-approval': '需要你',
      returned: '已交回',
      completed: '已完成',
      failed: '失败',
      cancelled: '已取消',
      unknown: '结果未知',
      blocked: '前置未完成，未启动',
      stopping: '正在停止',
    },
    needs: (n: number) => formatNumber(n) + ' 个任务需要你',
    done: (n: number, total: number) => '已完成 ' + formatNumber(n) + ' / ' + formatNumber(total),
    issues: (n: number) => '未完成 ' + formatNumber(n),
    paused: '已暂停派活',
    additions: '本轮允许追加',
    depends: (names: string) => '等待' + names,
    blocked: (names: string) => names + ' 未完成',
    after: (names: string) => '前置工作 · ' + names,
    consult: '等回复',
    worktree: '独立工作树',
    delivery: { pending: '等待交回', sent: '已交回对话', carry: '等下次对话读取' },
    open: '打开任务',
    follow: '起草追问',
    draft: '写入原对话草稿，由你发送',
    held: '请先处理原对话中的待确认消息或收件人',
    askReply: '请结合这条回复继续核实，我想进一步了解',
    question: (id: string) => '请继续跟进原来的任务（代码会话 ID ' + id + '）。我想进一步了解',
    stale: '显示上次确认的状态',
    readFailed: '未能更新分工',
    reload: '重新读取',
    more: '查看更多',
  },
  {
    title: 'Work assigned',
    unnamed: { code: 'Code task', consult: 'Question' },
    state: {
      queued: 'Queued',
      waiting: 'Waiting on other work',
      starting: 'Starting',
      running: 'Running',
      'waiting-approval': 'Needs you',
      returned: 'Returned',
      completed: 'Completed',
      failed: 'Failed',
      cancelled: 'Cancelled',
      unknown: 'Outcome unknown',
      blocked: 'Blocked by earlier work',
      stopping: 'Stopping',
    },
    needs: (n: number) => plural(n, { one: '{n} task needs you', other: '{n} tasks need you' }),
    done: (n: number, total: number) => formatNumber(n) + ' / ' + formatNumber(total) + ' complete',
    issues: (n: number) => 'Incomplete · ' + formatNumber(n),
    paused: 'Dispatch paused',
    additions: 'Additions allowed this turn',
    depends: (names: string) => 'Waiting for ' + names,
    blocked: (names: string) => 'Blocked by ' + names,
    after: (names: string) => 'Depends on ' + names,
    consult: 'Waiting for reply',
    worktree: 'Separate worktree',
    delivery: { pending: 'Awaiting return', sent: 'Returned to chat', carry: 'Held for the next message' },
    open: 'Open task',
    follow: 'Draft a follow-up',
    draft: 'Add to your original chat draft for you to send',
    held: 'Resolve the pending message or recipient in chat first',
    askReply: 'Please follow up on this reply. I’d like to know ',
    question: (id: string) => 'Follow up with the original task (code session ID ' + id + '). I’d like to know ',
    stale: 'Showing last confirmed status',
    readFailed: 'Couldn’t refresh assigned work',
    reload: 'Reload',
    more: 'Show more',
  },
)

interface Context {
  shell: ShellState
  mentions: Map<string, AgentMention>
  handoffs: Map<string, HandoffSummary>
  results: Map<string, Handoff>
  renderResult?: ((item: Handoff) => ReactNode) | undefined
}
const BatchContext = createContext<Context | null>(null)

/** Placed transcript cards keep their identity as the surrounding shell updates. */
export function BatchProvider({
  shell,
  returned,
  renderResult,
  children,
}: {
  shell: ShellState
  returned?: Handoff[]
  renderResult?: (item: Handoff) => ReactNode
  children: ReactNode
}) {
  const { agentMentions, agentBatches, snapshot } = shell
  const mentions = useMemo(
    () =>
      new Map(
        agentMentions.rows
          .filter(item => item.sourceAgentId === agentBatches.source && item.initiator === 'agent')
          .map(item => [item.id, item]),
      ),
    [agentMentions.rows, agentBatches.source],
  )
  const active = agentBatches.rows.length > 0
  const handoffs = useMemo(() => new Map(active ? snapshot.handoffs?.map(row => [row.id, row]) : []), [snapshot.handoffs, active])
  const results = useMemo(() => new Map(returned?.map(item => [item.id, item])), [returned])
  return <BatchContext.Provider value={{ shell, mentions, handoffs, results, renderResult }}>{children}</BatchContext.Provider>
}

/** Expanding one old result should not read every page between that result and today. */
function useBatchMention(batch: AgentBatch, item: AgentBatchItem, view: Context) {
  const api = useApi()
  const { agentMentions } = view.shell
  const id = item.kind === 'consult' ? item.mentionId : undefined
  const live = id ? view.mentions.get(id) : undefined
  const source = batch.sourceAgentId
  const lookup = id && !live && agentMentions.source === source && agentMentions.online && agentMentions.loaded ? id : undefined
  const [read, setRead] = useState<{ id: string; receipt?: AgentMention | undefined }>()
  const [tick, setTick] = useState(0)
  useEffect(() => {
    if (!lookup) return undefined
    const controller = new AbortController()
    void readMention(api, source, lookup, controller.signal).then(
      receipt => {
        if (!controller.signal.aborted) setRead({ id: lookup, receipt })
      },
      () => {
        if (!controller.signal.aborted) setRead({ id: lookup })
      },
    )
    return () => controller.abort()
  }, [api, source, lookup, tick])
  const exact = lookup && read?.id === lookup ? read : undefined
  const receipt = live ?? exact?.receipt
  const mention =
    receipt?.initiator === 'agent'
    && receipt.sourceSessionId === batch.sourceSessionId
    && (!item.targetSessionId || receipt.targetSessionId === item.targetSessionId)
      ? receipt
      : undefined
  return {
    mention,
    failed: !!exact && !mention,
    retry: () => {
      setRead(undefined)
      setTick(n => n + 1)
    },
  }
}

function ItemDetail({ batch, item, dependencies, view }: { batch: AgentBatch; item: AgentBatchItem; dependencies: string; view: Context }) {
  const { shell, handoffs, results, renderResult } = view
  const { snapshot, agentBatches, agentMentions } = shell
  const owner = batch.sourceAgentId
  const anchor = useRef<HTMLButtonElement>(null)
  const { mention, failed, retry } = useBatchMention(batch, item, view)
  const summary = item.handoffId ? handoffs.get(item.handoffId) : undefined
  const handoff =
    summary && summary.sourceSessionId === batch.sourceSessionId && summary.targetSessionId === item.targetSessionId ? summary : undefined
  const target = item.targetSessionId
  const index = agentIndex(snapshot)
  const code = target && item.kind === 'code' ? index.work.get(owner)?.code.get(target) : undefined
  const task = handoff && target ? index.tasks.get(target) : undefined
  const actions =
    task && code && code.handoff.id === handoff?.id
      ? sessionActions(code, index.asking.has(task.id), shell.stopping.has(task.id))
      : undefined
  const decision = actions?.decision && !batchSettled(item)
  const agent = findAgent(snapshot, owner)
  const draft = workbenchDraftState(shell, owner)
  const codeFollow =
    task
    && actions?.follow
    && batchSettled(item)
    && agent?.canDispatchCode
    && composerGate({ summary: task, access: shell.access }).kind === 'open'
  const reply = mention?.reply?.text
  const follow = agentBatches.writable === batch.sourceSessionId && (codeFollow || !!reply)
  const followAction = follow && (
    <Button
      size="xs"
      variant="ghost"
      disabled={!agentBatches.online || !draft.available || !agent?.available}
      tooltip={draft.held ? COPY.held : COPY.draft}
      onClick={() => {
        if (reply) shell.fillAgentDraft(owner, quotedExcerpt('agent', reply) + '\n\n' + COPY.askReply)
        else if (task) shell.fillAgentDraft(owner, COPY.question(task.id))
      }}>
      {COPY.follow}
    </Button>
  )
  const returned = item.handoffId && results.get(item.handoffId)
  return (
    <div className="agent-batch-detail">
      {!mention && item.goal && (
        <p>
          <VisibleText text={item.goal} />
        </p>
      )}
      {dependencies && (
        <span className="agent-wb-row-meta">
          <VisibleText text={COPY.after(dependencies)} />
        </span>
      )}
      <span className="agent-wb-row-meta">
        {item.worktree && <span>{COPY.worktree}</span>}
        {item.mode && !mention && <span>{MENTION_COPY.modes[item.mode]}</span>}
        {item.delivery && <span>{COPY.delivery[item.delivery]}</span>}
      </span>
      {task && (
        <div className="agent-batch-actions">
          <Button
            size="xs"
            ref={anchor}
            data-agent-session={task.id}
            onClick={event => shell.openAgentSession(task.id, event.currentTarget, decision ? 'request' : 'session')}>
            {COPY.open}
          </Button>
          {followAction}
        </div>
      )}
      {mention ? (
        <AgentMentionHistory
          mentions={agentMentions}
          snapshot={snapshot}
          items={[mention]}
          replyAction={followAction}
          open={shell.openMentionTarget}
          reportError={false}
        />
      ) : returned && renderResult && !returned.contentRemoved && !returned.deliveryDraft ? (
        renderResult(returned)
      ) : !returned && task && handoff?.status === 'returned' && agentBatches.online ? (
        <AgentSessionResult
          key={JSON.stringify([handoff.id, handoff.updatedAt, handoff.hasDeliveryDraft])}
          summary={handoff}
          onRefresh={() => void shell.refresh()}
          onOpenMessage={id => {
            if (anchor.current) shell.openAgentSession(task.id, anchor.current, { messageId: id })
          }}
        />
      ) : (
        item.summary && (
          <p>
            <VisibleText text={item.summary} />
          </p>
        )
      )}
      {failed && (
        <InlineNotice
          tone="warn"
          action={
            <Button size="xs" onClick={retry}>
              {MENTION_COPY.reload}
            </Button>
          }>
          {MENTION_COPY.failedRead}
        </InlineNotice>
      )}
      {decision && task && agentBatches.online && <WorkbenchDecision task={task} shell={shell} onOpenSession={shell.openAgentSession} />}
    </div>
  )
}

function BatchItem({
  item,
  batch,
  progress,
  view,
  open,
  toggle,
}: {
  item: AgentBatchItem
  batch: AgentBatch
  progress: ReturnType<typeof batchProgress>
  view: Context
  open: boolean
  toggle: () => void
}) {
  const { status } = item
  const names = (item.after ?? []).flatMap(id => {
    const before = progress.byId.get(id)
    if (!before || ((status === 'waiting' || status === 'blocked') && (before.status === 'completed' || before.status === 'returned')))
      return []
    return [(before.kind === 'code' && before.goal ? before.goal.slice(0, 120) : before.name) || COPY.unnamed[before.kind]]
  })
  const dependencies = formatList(names)
  const tone =
    !view.shell.agentBatches.online && !batchSettled(item)
      ? 'neutral'
      : status === 'waiting-approval' || status === 'unknown'
        ? 'warn'
        : status === 'failed' || status === 'blocked'
          ? 'failed'
          : status === 'running' || status === 'starting'
            ? 'running'
            : status === 'completed' || status === 'returned'
              ? 'done'
              : 'neutral'
  const word =
    batch.paused && status === 'queued' ? COPY.paused : status === 'running' && item.kind === 'consult' ? COPY.consult : COPY.state[status]
  const showGoal = item.kind === 'code' && (item.summary || dependencies)
  const heading = item.name || COPY.unnamed[item.kind]
  const label = !open && showGoal && item.goal ? item.goal.slice(0, 240) + ' · ' + heading : heading
  const preview =
    status === 'waiting' && dependencies
      ? COPY.depends(dependencies)
      : status === 'blocked' && dependencies
        ? COPY.blocked(dependencies)
        : item.summary || item.goal
  return (
    <li className="agent-batch-item">
      <button type="button" className="agent-wb-row-main" aria-expanded={open} onClick={toggle}>
        <span className="agent-wb-row-icon">
          <Icon size={16} icon={item.kind === 'code' ? CodeGlyph : MessageGlyph} />
        </span>
        <span className="agent-wb-row-text">
          <span className="agent-wb-row-title">
            <VisibleText text={label} />
          </span>
          {!open && preview && (
            <span className="agent-inbox-preview">
              <VisibleText text={preview.slice(0, 240)} />
            </span>
          )}
        </span>
        <StatusWord tone={tone}>{word}</StatusWord>
        <Icon size={14} icon={open ? ChevronDownGlyph : ChevronRightGlyph} />
      </button>
      {open && <ItemDetail batch={batch} item={item} dependencies={dependencies} view={view} />}
    </li>
  )
}

const PAGE = 6

function BatchCard({ batch, view }: { batch: AgentBatch; view: Context }) {
  const now = useMinuteClock()
  const { shell } = view
  const { agentBatches } = shell
  // A burst of individual completion toasts would cover this very card. Leave the notification
  // center and every approval, failure and later turn alone.
  const { approvalToast, dismissApprovalToast } = shell
  useEffect(() => {
    if (
      approvalToast?.kind === 'completed'
      && agentBatches.online
      && batch.items.some(item => item.completionEventId === approvalToast.eventId)
    )
      dismissApprovalToast(approvalToast.eventId)
  }, [approvalToast, dismissApprovalToast, batch, agentBatches.online])
  const progress = useMemo(() => batchProgress(batch), [batch])
  const [limit, setLimit] = useState(PAGE)
  const [opened, setOpened] = useState(
    () =>
      batch.items.find(
        item =>
          (item.mentionId && item.mentionId === shell.restoringExchange)
          || (batch.id === shell.restoringBatch?.id && item.targetSessionId && item.targetSessionId === shell.restoringBatch.sessionId),
      )?.id,
  )
  const shown = progress.items.slice(0, limit)
  // Keep an opened row reachable when it returns and moves below pending work.
  const selected = opened && progress.byId.get(opened)
  if (selected && !shown.includes(selected)) shown.push(selected)
  const active = progress.unsettled > 0
  // Said once for the card, beside 停止本次: amber while the batch still runs, then only how it began.
  const unasked = batch.items.some(item => item.handoffId !== undefined && view.handoffs.get(item.handoffId)?.unasked)
  return (
    <section className="agent-wb-card agent-batch-card" aria-label={COPY.title} data-agent-batch-id={batch.id}>
      <header className="agent-wb-card-head">
        <div className="agent-wb-card-title">
          <h3>{COPY.title}</h3>
          <time className="agent-wb-row-meta" dateTime={batch.createdAt}>
            {whenWords(batch.createdAt, now)}
          </time>
        </div>
        <div className="agent-batch-counts" aria-live="polite">
          <span>{COPY.done(progress.finished, batch.items.length)}</span>
          {unasked && <StatusWord tone={active && agentBatches.online ? 'warn' : 'neutral'}>{LEVEL_COPY.unasked}</StatusWord>}
          {progress.attention > 0 && <StatusWord tone="warn">{COPY.needs(progress.attention)}</StatusWord>}
          {progress.issues > 0 && <StatusWord tone="failed">{COPY.issues(progress.issues)}</StatusWord>}
          {!agentBatches.online || agentBatches.error ? (
            <StatusWord tone="warn">{COPY.stale}</StatusWord>
          ) : batch.stopping && active ? (
            <StatusWord>{COPY.state.stopping}</StatusWord>
          ) : (
            batch.paused && <StatusWord>{COPY.paused}</StatusWord>
          )}
          {batch.allowAdditions && <StatusWord>{COPY.additions}</StatusWord>}
        </div>
      </header>
      <ul className="agent-batch-items">
        {shown.map(item => (
          <BatchItem
            key={item.id}
            item={item}
            batch={batch}
            progress={progress}
            view={view}
            open={opened === item.id}
            toggle={() => setOpened(opened === item.id ? undefined : item.id)}
          />
        ))}
      </ul>
      {shown.length < batch.items.length && (
        <Button variant="ghost" size="xs" onClick={() => setLimit(n => n + 20)}>
          {COPY.more} · {formatNumber(batch.items.length - shown.length)}
        </Button>
      )}
      {agentBatches.writable === batch.sourceSessionId && (
        <AgentBatchControls batch={batch} shell={shell} active={progress.canStop} waiting={progress.waiting > 0} />
      )}
    </section>
  )
}

export function BatchCards({ batches }: { batches: AgentBatch[] }) {
  useLocale()
  const view = useContext(BatchContext)
  const [limit, setLimit] = useState(PAGE)
  const [restored] = useState(() => {
    const { restoringBatch, restoringExchange } = view?.shell ?? {}
    if (restoringBatch) return restoringBatch.id
    if (restoringExchange) return batches.find(batch => batch.items.some(item => item.mentionId === restoringExchange))?.id
    return undefined
  })
  if (!view || !batches.length) return null
  const shown = batches.slice(0, limit)
  const selected = restored && batches.find(batch => batch.id === restored)
  if (selected && !shown.includes(selected)) shown.push(selected)
  return (
    <div className="agent-batches">
      {shown.map(batch => (
        <BatchCard key={JSON.stringify([view.shell.agentBatches.authority, batch.id])} batch={batch} view={view} />
      ))}
      {batches.length > shown.length && (
        <Button variant="ghost" onClick={() => setLimit(n => n + PAGE)}>
          {COPY.more} · {formatNumber(batches.length - shown.length)}
        </Button>
      )}
    </div>
  )
}

export function BatchReadError({ shell }: { shell: ShellState }) {
  const { error, reload, online } = shell.agentBatches
  return error ? (
    <InlineNotice
      tone="warn"
      title={COPY.readFailed}
      action={
        <Button size="xs" disabled={!online} onClick={reload}>
          {COPY.reload}
        </Button>
      }>
      {error}
    </InlineNotice>
  ) : null
}

export function AgentBatches({ shell }: { shell: ShellState }) {
  const { rows } = shell.agentBatches
  const ordered = useMemo(() => {
    const rank = (batch: AgentBatch) =>
      batch.items.some(item => item.status === 'waiting-approval') ? 0 : batch.items.some(item => !batchSettled(item)) ? 1 : 2
    return rows
      .map(batch => ({ batch, rank: rank(batch) }))
      .toSorted((a, b) => a.rank - b.rank || b.batch.createdAt.localeCompare(a.batch.createdAt))
      .map(row => row.batch)
  }, [rows])
  return (
    <BatchProvider shell={shell}>
      <BatchReadError shell={shell} />
      {ordered.length > 0 && <BatchCards batches={ordered} />}
    </BatchProvider>
  )
}

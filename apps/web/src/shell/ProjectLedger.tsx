import { useEffect, useState } from 'react'
import { BookOpen, ChevronRight, FolderGit2, Lightbulb, MessageSquareText, NotebookText, ShieldCheck } from 'lucide-react'
import { Button, Dialog } from '@latch-code/ui'
import {
  projectSessionEligible,
  type ProjectDecisionRecord,
  type ProjectExcerptNote,
  type ProjectGovernanceDetail,
  type ProjectProposal,
  type ProjectProposalAction,
  type TaskSummary,
} from '@latch-code/protocol'
import { ReviewedAction } from '../agents/collaboration/ReviewedAction.tsx'
import { sourceVersion, sourceCurrent } from '../agents/collaboration/evidence.ts'
import { projectTimeStamp } from '../agents/projectWork.ts'
import { findAgent } from '../agents/model.ts'
import { AgentAvatar } from '../agents/AgentAvatar.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import { snapshotAuthority } from '../core/useHarness.ts'
import { defineCopy } from '../core/i18n.ts'
import { errorMessage } from '../core/api.ts'
import { projectName } from '../projects.tsx'
import type { ShellState } from './useShellLayout.tsx'
import type { ProjectController } from './useProjectController.ts'
import { postLedger, projectPath, type LedgerController } from './useProjectLedger.ts'
import type { ProjectCards } from './projectCards.ts'
import { ProjectProofSummary } from './ProjectProof.tsx'
import '../styles/lazy/project-ledger.css'
const C = defineCopy(
  {
    overview: '项目总览',
    search: '搜索决议、待办或摘录',
    moreResults: '显示更多记录',
    noResults: '没有匹配的记录。可以按编号或关键词查找。',
    discussion: '讨论室等你决定',
    gov: '环境与治理',
    author: '我',
    lead: '统筹',
    noLead: '指定统筹',
    unknown: '原同事',
    materials: '项目摘录',
    decision: '项目决议',
    pending: '待接纳提议',
    assigned: '待启动',
    unassigned: '待指派',
    running: '核查中',
    pending_verify: '待核对',
    completed: '已完成',
    dismissed: '未纳入',
    open: '待接纳',
    proposal: '待办提议',
    tasks: '项目待办',
    noActivity: '还没有决议或摘录。可以从会话分享一条摘要，或在项目讨论室记录决定。',
    attach: '关联任务',
    continue: '核对执行范围',
    prepare: '加入原会话草稿',
    save: '写入项目约定',
    saved: '已写入项目约定',
    source: '回到讨论',
    task: '查看任务',
    patch: '起草 AGENTS.md 补丁',
    draftOnly: '预览新段落，不会写入文件。合并前请先核对已有约定。',
    load: '正在核对项目记录…',
    refresh: '重新读取',
    retryWrite: '原号重试',
    dropWrite: '放弃重试',
    accept: '接受为项目待办',
    dismiss: '暂不纳入',
    pick: '指定负责人',
    changeOwner: '更换负责人',
    assign: '保存分工',
    owner: '负责人',
    start: '发起只读核查',
    'start-readonly': '确认只读执行',
    complete: '核对并完成',
    retry: '重新分配',
    failure: '核查未完成。可以重新分配后再试。',
    checking: '暂时无法读取核查结果。正在重新读取原会话，不会再次启动。',
    unreadable: '暂不可读',
    recover: '核对原启动',
    release: '核对原启动，查无记录则放弃',
    releaseNote: '查到启动记录时只关联原会话。确认未启动时放弃原请求，回到已分工状态。不会再次执行。',
    waiting: '等待确认启动结果，请使用原请求核对。',
    unavailable: '目标已变化，请在项目中核对最新状态。',
    warning: '只发送标题和已确认的提议。使用同事的内置模型，仅返回文字，不载入私聊、其他摘录或个人指令，不调用工具。',
    limit: '签收只读结果不会通过项目验收。',
    noRun: '接纳、分工都不会启动执行。',
    external: '外部巡检',
    room: '聊天室',
    choose: '请选择本机同事',
    needAgent: '只读核查需要使用内置模型的本机 Agent。',
    session: '核查会话',
    scope: '当前决定会追加到已有草稿。确认发送前不会执行，不授权提交、推送或合并。',
    chooseSession: '选择本项目的会话',
    noSession: '这项任务还没有可用的执行会话。',
    version: '项目技能',
    recovery: '重试安全',
    verification: '交付复核',
    period: '期次',
    handoff: '等待你核对',
    more: '全部记录',
    draft: '已填入原会话草稿，核对后再发送。',
    privateSource: '仅显示经确认的文字，原会话保持独立。',
  },
  {
    overview: 'Project overview',
    search: 'Search decisions, tasks and excerpts',
    moreResults: 'Show more records',
    noResults: 'No matches. Try a record number or keyword.',
    discussion: 'Discussion needs a decision',
    gov: 'Governance',
    author: 'Me',
    lead: 'Coordinator',
    noLead: 'Assign lead',
    unknown: 'Former colleague',
    materials: 'Project excerpts',
    decision: 'Decisions',
    pending: 'Pending proposals',
    assigned: 'Ready to start',
    unassigned: 'Unassigned',
    running: 'Checking',
    pending_verify: 'Needs verification',
    completed: 'Completed',
    dismissed: 'Dismissed',
    open: 'Proposed',
    proposal: 'Proposal',
    tasks: 'Project tasks',
    noActivity: 'No decisions or excerpts yet. Share a summary from a session or record a decision in the project room.',
    attach: 'Linked task',
    continue: 'Review execution scope',
    prepare: 'Add to the session draft',
    save: 'Save as project rule',
    saved: 'Saved as project rule',
    source: 'Back to discussion',
    task: 'View task',
    patch: 'Draft AGENTS.md patch',
    draftOnly: 'Preview only. Check existing rules before applying. No file will change.',
    load: 'Checking project records…',
    refresh: 'Reload',
    retryWrite: 'Retry original',
    dropWrite: 'Stop retrying',
    accept: 'Accept as task',
    dismiss: 'Dismiss',
    pick: 'Assign owner',
    changeOwner: 'Change owner',
    assign: 'Save assignment',
    owner: 'Owner',
    start: 'Start read-only check',
    'start-readonly': 'Confirm read-only run',
    complete: 'Verify and complete',
    retry: 'Reassign',
    failure: 'The check did not finish. Reassign it and try again.',
    checking: 'The result is unavailable. Checking the original session again without restarting it.',
    unreadable: 'Unavailable',
    recover: 'Check original start',
    release: 'Check and release if never started',
    releaseNote: 'A matching session will be reattached. A confirmed missing start returns to assigned. Nothing is started again.',
    waiting: 'Start unconfirmed. Check with the original request.',
    unavailable: 'The target changed. Check the latest project state.',
    warning:
      'Only the title and reviewed proposal go to the colleague’s built-in model. Text only, with no private chats, additional excerpts, personal instructions or tools.',
    limit: 'Confirming this result does not accept the project delivery.',
    noRun: 'Accepting and assigning do not start work.',
    external: 'External patrol',
    room: 'Room',
    choose: 'Select a local colleague',
    needAgent: 'Read-only checks require a local agent using the built-in model.',
    session: 'Check session',
    scope: 'Append this decision to an existing draft. Review and send separately. This does not authorize a commit, push or merge.',
    chooseSession: 'Select a session in this project',
    noSession: 'No eligible execution session for this task yet.',
    version: 'Project skill',
    recovery: 'Retry safety',
    verification: 'Delivery review',
    period: 'Milestone',
    handoff: 'Check needed',
    more: 'All records',
    draft: 'Added to the existing draft. Review it before sending.',
    privateSource: 'Only the reviewed text is shown. The source stays separate.',
  },
)
interface Props {
  shell: ShellState
  control: ProjectController
  ledger: LedgerController
  cards: ProjectCards
  show: (id: string) => void
  review: (id: string) => void
  settings: (tab: 'role' | 'governance') => void
}
function author(shell: ShellState, id: string) {
  return id === 'standard'
    ? 'Latch'
    : id === 'agent'
      ? 'Agent'
      : id === 'user'
        ? C.author
        : (findAgent(shell.snapshot, id)?.name ?? (id.startsWith('agt_') ? C.unknown : id))
}
export function matchesProposal(shell: ShellState, p: ProjectProposal, query: string) {
  if (!query.trim()) return true
  const text = ['LT-' + p.no, p.title, p.text, p.owner && author(shell, p.owner), C[p.state]].join(' ').toLowerCase()
  return query
    .trim()
    .toLowerCase()
    .split(/\s+/u)
    .every(part => text.includes(part))
}
export function ProposalRow({ shell, p, show }: { shell: ShellState; p: ProjectProposal; show: (key: string) => void }) {
  const owner = p.owner && findAgent(shell.snapshot, p.owner)
  return (
    <button type="button" className="pl-entry" data-proposal={p.id} onClick={() => show('proposal:' + p.id)}>
      {p.no ? <span className="pl-code">LT-{p.no}</span> : <Lightbulb size={16} aria-hidden />}
      <span className="pl-grow">
        <strong>
          <VisibleText text={p.title} />
        </strong>
        <small>{p.owner ? author(shell, p.owner) : p.external ? C.external : C.room}</small>
      </span>
      {owner && <AgentAvatar avatar={owner.avatar} size={22} still />}
      <span
        className="pl-status"
        data-needs={p.unavailable || p.failed || p.state === 'open' || p.state === 'pending_verify' ? '' : undefined}>
        {p.unavailable ? C.unreadable : p.failed ? C.retry : C[p.state]}
      </span>
      <ChevronRight size={14} aria-hidden />
    </button>
  )
}
function Notes({ ledger, shell, item }: { ledger: LedgerController; shell: ShellState; item?: string | undefined }) {
  const rows = ledger.value?.excerpts.filter(n => item === undefined || n.workItemId === item)
  return rows?.length ? <ExcerptList rows={rows} shell={shell} /> : null
}
function ExcerptList({ rows, shell }: { rows: ProjectExcerptNote[]; shell: ShellState }) {
  return (
    <div className="pl-stack">
      <strong>{C.materials}</strong>
      {rows
        .slice()
        .reverse()
        .map(n => (
          <div className="pl-block" key={n.id}>
            <small>
              {n.id} · <VisibleText text={author(shell, n.author)} /> · {projectTimeStamp(Date.parse(n.sourceAt ?? n.createdAt))}
            </small>
            <p>
              <VisibleText text={n.text} />
            </p>
          </div>
        ))}
    </div>
  )
}
export function TaskExcerpts({ ledger, shell, item }: { ledger: LedgerController; shell: ShellState; item: string }) {
  return <Notes ledger={ledger} shell={shell} item={item} />
}
function ProposalDetail({
  shell,
  control,
  ledger,
  proposal: p,
  close,
}: {
  shell: ShellState
  control: ProjectController
  ledger: LedgerController
  proposal: ProjectProposal
  close: () => void
}) {
  const [pick, choose] = useState(p.owner ?? '')
  const [action, change] = useState<ProjectProposalAction>()
  const [skill, load] = useState<ProjectGovernanceDetail>()
  const [error, fail] = useState('')
  const full = shell.snapshot.device.dataScope === 'all'
  const canRun = ledger.canWrite && full
  const id = control.id,
    api = shell.api
  useEffect(() => {
    if (action !== 'start-readonly' || !shell.catalog?.features?.projectGovernance) return
    const abort = new AbortController()
    void api<ProjectGovernanceDetail>(projectPath(id) + 'governance', { signal: abort.signal })
      .then(v => {
        if (!abort.signal.aborted) load(v)
      })
      .catch(e => {
        if (!abort.signal.aborted) fail(errorMessage(e))
      })
    return () => abort.abort()
  }, [api, id, action, shell.catalog?.features?.projectGovernance])
  const practice = skill?.practices.find(r => r.agentId === p.owner && r.active)
  const unconfirmed = full && p.state === 'running' && !p.sessionId
  const heading = p.no ? 'LT-' + p.no : C.proposal
  const owner = p.owner ? author(shell, p.owner) : C.unassigned
  const assignments = shell.snapshot.customAgents?.filter(a => !a.workComputer && a.harnessId === 'standard' && a.available !== false) ?? []
  const record = (
    <div className="pl-stack">
      <div className="pl-line">
        <span>
          {p.external ? C.external : C.room} · <VisibleText text={author(shell, p.author)} />
        </span>
        <small>{C[p.state]}</small>
      </div>
      <strong>
        <VisibleText text={p.title} />
      </strong>
      <div className="pl-block">
        <VisibleText text={p.text} />
      </div>
    </div>
  )
  const back = () => {
    load(undefined)
    fail('')
    change(undefined)
  }
  if (action) {
    const ownerId = action === 'assign' ? pick : action === 'start-readonly' ? p.owner : undefined
    return (
      <ReviewedAction
        shell={shell}
        title={unconfirmed ? C.recover : action === 'start-readonly' ? C.start : C[action]}
        action={unconfirmed ? C.release : C[action]}
        close={back}
        receipt={undefined}
        heldSummary={record}
        valid={
          ledger.canWrite
          && (action !== 'start-readonly' || (canRun && !!skill && !error))
          && (action !== 'assign' || (canRun && assignments.some(a => a.id === pick)))
        }
        submit={requestId =>
          postLedger(shell, id, {
            requestId,
            baseRevision: ledger.value!.revision,
            milestone: ledger.milestone,
            kind: 'transition',
            proposalId: p.id,
            action,
            ...(ownerId ? { owner: ownerId } : {}),
            ...(practice ? { skillVersion: practice.version } : {}),
          })
        }
        done={() => {
          back()
          ledger.reload()
          if (action === 'dismiss' || action === 'complete') close()
        }}>
        <div className="pl-form" data-lock="">
          {record}
          {action === 'assign' && (
            <label>
              {C.owner}
              <select value={pick} onChange={e => choose(e.target.value)}>
                <option value="">{C.choose}</option>
                {assignments.map(a => (
                  <option value={a.id} key={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          {action === 'start-readonly' && (
            <>
              <div className="pl-line">
                <span>{C.owner}</span>
                <strong>
                  <VisibleText text={owner} />
                </strong>
              </div>
              {practice?.active && (
                <div>
                  {C.version} · {C[practice.active]} v{practice.version}
                </div>
              )}
              <p>
                <ShieldCheck size={15} aria-hidden /> {C.warning}
              </p>
              {error && <p role="alert">{error}</p>}
            </>
          )}
          {action === 'complete' && (
            <>
              <p>
                <VisibleText text={p.result ?? ''} />
              </p>
              <small>{C.limit}</small>
            </>
          )}
          {action === 'accept' && <small>{C.noRun}</small>}
          {unconfirmed && <p>{C.releaseNote}</p>}
        </div>
      </ReviewedAction>
    )
  }
  return (
    <Dialog open title={heading} size="lg" onClose={close}>
      <div className="pl-form" data-lock="">
        {record}
        {p.no && (
          <div className="pl-line">
            <span>{C.owner}</span>
            <strong>
              <VisibleText text={owner} />
            </strong>
          </div>
        )}
        <Notes ledger={ledger} shell={shell} item={p.id} />
        {(p.sessionId || p.result) && (
          <div className="pl-block">
            {p.sessionId && (
              <small>
                {C.session} · {p.sessionId.slice(0, 12)}…{p.skillVersion ? ' · v' + p.skillVersion : ''}
              </small>
            )}
            {p.result && (
              <p>
                <VisibleText text={p.result} />
              </p>
            )}
          </div>
        )}
        {p.unavailable && <p role="status">{C.checking}</p>}
        {p.failed && <p role="alert">{C.failure}</p>}
        {unconfirmed && (
          <>
            <p>{C.waiting}</p>
            <Button disabled={!canRun} onClick={() => change('retry')}>
              {C.recover}
            </Button>
          </>
        )}
        {p.state === 'open' && <small>{C.noRun}</small>}
        {p.state === 'unassigned' && !assignments.length && <small>{C.needAgent}</small>}
        <div className="pl-actions">
          {p.state === 'open' && (
            <>
              <Button disabled={!ledger.canWrite} onClick={() => change('dismiss')}>
                {C.dismiss}
              </Button>
              <Button variant="primary" disabled={!ledger.canWrite} onClick={() => change('accept')}>
                {C.accept}
              </Button>
            </>
          )}
          {['unassigned', 'assigned'].includes(p.state) && (
            <Button disabled={!canRun || !assignments.length} onClick={() => change('assign')}>
              {p.owner ? C.changeOwner : C.pick}
            </Button>
          )}
          {p.state === 'assigned' && (
            <Button variant="primary" disabled={!canRun} onClick={() => change('start-readonly')}>
              {C.start}
            </Button>
          )}
          {p.failed && (
            <Button disabled={!canRun} onClick={() => change('retry')}>
              {C.retry}
            </Button>
          )}
          {p.state === 'pending_verify' && (
            <Button variant="primary" disabled={!ledger.canWrite} onClick={() => change('complete')}>
              {C.complete}
            </Button>
          )}
        </div>
      </div>
    </Dialog>
  )
}

function Decision({ props, d, close, initial }: { initial: boolean; props: Props; d: ProjectDecisionRecord; close: () => void }) {
  const { cards, control, shell, ledger } = props
  const [expand, set] = useState(initial && ledger.canWrite)
  const [pick, select] = useState('')
  const [patch, preview] = useState(false)
  const item = d.workItemId ? cards.byId.get(d.workItemId) : undefined
  const current = ledger.value?.decisions.findLast(x => x.workItemId === d.workItemId && x.milestone === control.milestone)?.id === d.id
  const memory = '[' + d.id + '] ' + d.choice
  const applied = control.detail?.memories.some(n => n.text === memory)
  const sessions = (item?.kind === 'item' ? item.sessions : d.workItemId ? [] : cards.tasks).filter(
    t => projectSessionEligible(t, control.id) && !t.archived && !t.permissionDrift && !t.worktree?.removed,
  )
  const target = sessions.find(t => t.id === pick) ?? (!pick && sessions.length === 1 ? sessions[0] : undefined)
  const add = (task: TaskSummary) => {
    const version = sourceVersion(task),
      authority = snapshotAuthority(shell.snapshot),
      revision = ledger.value?.revision
    close()
    shell.choose(task.id, () => shell.setToast({ text: C.draft, tone: 'ok' }), {
      appendDraft: memory,
      destination: {
        unavailable: C.unavailable,
        matches(snapshot, selected) {
          const found = snapshot.tasks.find(row => row.id === selected)
          return (
            snapshotAuthority(snapshot) === authority
            && snapshot.device.scopes.includes('run')
            && selected === task.id
            && !!found
            && !found.archived
            && projectSessionEligible(found, control.id)
            && sourceCurrent(found, version)
            && snapshot.projectCoordinators?.find(p => p.projectId === control.id)?.ledgerRevision === revision
          )
        },
      },
    })
  }
  const lines = memory.split('\n')
  return (
    <section className="pl-block">
      <div className="pl-line">
        <strong>
          {d.id} · {C.period} {d.milestone}
        </strong>
        <small>{projectTimeStamp(d.decidedAt)}</small>
      </div>
      <p>
        <VisibleText text={d.choice} />
      </p>
      {item?.kind === 'item' && (
        <div className="pl-line">
          <span>
            {C.attach} · <VisibleText text={item.item.title} />
          </span>
          <Button
            size="xs"
            onClick={() => {
              close()
              props.show(item.id)
            }}>
            {C.task}
          </Button>
        </div>
      )}
      {current && item?.kind === 'item' && (
        <ProjectProofSummary
          key={d.id}
          shell={shell}
          projectId={control.id}
          item={item.item}
          tasks={item.sessions}
          review={id => {
            close()
            props.review(id)
          }}
        />
      )}
      <div className="pl-actions">
        {d.source && shell.snapshot.agentRooms?.some(r => r.id === d.source?.roomId) && (
          <Button
            size="xs"
            onClick={() => {
              if (d.source) {
                close()
                shell.openAgentRoom(d.source.roomId, undefined, d.source.messageId)
              }
            }}>
            {C.source}
          </Button>
        )}
        {current && (
          <Button
            variant="outline"
            size="xs"
            icon={BookOpen}
            disabled={!!applied || control.disabled}
            onClick={() => void control.write('add', { text: memory, outsideMemory: true })}>
            {applied ? C.saved : C.save}
          </Button>
        )}
        <Button size="xs" onClick={() => preview(v => !v)}>
          {C.patch}
        </Button>
        {current && ledger.canWrite && (
          <Button size="xs" variant="primary" onClick={() => set(v => !v)}>
            {C.continue}
          </Button>
        )}
      </div>
      {current && control.error && (
        <div className="pl-line" role="alert">
          <span>{control.error}</span>
          {control.uncertain && (
            <span className="pl-actions">
              <Button size="xs" onClick={() => void control.retry()}>
                {C.retryWrite}
              </Button>
              <Button size="xs" variant="ghost" onClick={control.dismiss}>
                {C.dropWrite}
              </Button>
            </span>
          )}
        </div>
      )}
      {patch && (
        <>
          <small>{C.draftOnly}</small>
          <pre className="pl-codeblock">
            {'--- a/AGENTS.md\n+++ b/AGENTS.md\n@@ -0,0 +1,'
              + lines.length
              + ' @@\n'
              + lines
                .map((line, i) => (i ? '+  ' + line : '+ - ' + line))
                .join('\n')
                .replace(/^\+ - /u, '+- ')
              + '\n'}
          </pre>
        </>
      )}
      {expand && current && ledger.canWrite && (
        <div className="pl-form">
          <label>
            {C.chooseSession}
            <select value={target?.id ?? ''} onChange={e => select(e.target.value)}>
              <option value="">{C.chooseSession}</option>
              {sessions.map(t => (
                <option key={t.id} value={t.id}>
                  {t.title}
                </option>
              ))}
            </select>
          </label>
          {target ? (
            <div className="pl-line">
              <VisibleText
                text={[shell.snapshot.hostName, target.harnessId, target.worktree?.branch ?? target.branch].filter(Boolean).join(' · ')}
              />
            </div>
          ) : (
            !sessions.length && <small>{C.noSession}</small>
          )}
          <small>{C.scope}</small>
          <Button
            variant="primary"
            disabled={!target || !!shell.submission.isTargetBusy(`session:${target.id}`)}
            onClick={() => {
              if (target) add(target)
            }}>
            {C.prepare}
          </Button>
        </div>
      )}
    </section>
  )
}
function LedgerRecords({
  props,
  selected,
  select,
  close,
}: {
  props: Props
  selected: string
  select: (key: string) => void
  close: () => void
}) {
  const { shell, ledger, cards } = props
  const [query, search] = useState('')
  const [limit, more] = useState(6)
  const view = ledger.value
  if (!view) return null
  const terms = query.toLowerCase().trim().split(/\s+/u)
  const matches = (...fields: (string | undefined)[]) => {
    const content = fields.join(' ').toLowerCase()
    return terms.every(term => content.includes(term))
  }
  const choices = query.trim() ? view.proposals.filter(p => matchesProposal(shell, p, query)) : view.proposals
  const open = choices.filter(p => p.state === 'open')
  const accepted = choices.filter(p => p.no).reverse()
  const dismissed = choices.filter(p => p.state === 'dismissed')
  const decisions = view.decisions.toReversed().filter(d => !query.trim() || matches(d.id, d.choice, cards.labels.get(d.workItemId ?? '')))
  const notes = view.excerpts.filter(
    n =>
      selected !== 'excerpt:' + n.id
      && (!query.trim() || matches(n.id, n.text, author(shell, n.author), cards.labels.get(n.workItemId ?? ''))),
  )
  return (
    <>
      {view.decisions.length + view.excerpts.length + view.proposals.length >= 3 && (
        <input
          type="search"
          aria-label={C.search}
          placeholder={C.search}
          value={query}
          maxLength={160}
          onKeyDown={event => {
            if (event.key !== 'Escape' || event.nativeEvent.isComposing || !query) return
            event.stopPropagation()
            event.preventDefault()
            search('')
            more(6)
          }}
          onChange={event => {
            search(event.currentTarget.value)
            more(6)
          }}
        />
      )}
      {!!open.length && (
        <section className="pl-proposals">
          <small>
            {C.pending} · {open.length}
          </small>
          {open.slice(0, limit).map(p => (
            <ProposalRow key={p.id} p={p} shell={shell} show={id => select(id)} />
          ))}
        </section>
      )}
      {!!decisions.length && (
        <section className="pl-stack">
          <strong>{C.decision}</strong>
          {decisions.slice(0, limit).map(d => (
            <Decision key={d.id} initial={selected === 'decision:' + d.id} d={d} props={props} close={close} />
          ))}
        </section>
      )}
      {!!accepted.length && (
        <section>
          <strong>
            {C.tasks} · {accepted.length}
          </strong>
          {accepted.slice(0, limit).map(p => (
            <ProposalRow key={p.id} p={p} shell={shell} show={id => select(id)} />
          ))}
        </section>
      )}
      {!!notes.length && <ExcerptList shell={shell} rows={notes.slice(-limit)} />}
      {!decisions.length && !notes.length && !open.length && !accepted.length && !dismissed.length && !selected.startsWith('excerpt:') && (
        <p role="status">{query.trim() ? C.noResults : C.noActivity}</p>
      )}
      {!!dismissed.length && (
        <details open={query.trim() ? true : undefined}>
          <summary>
            {C.dismissed} · {dismissed.length}
          </summary>
          {dismissed.slice(0, limit).map(p => (
            <ProposalRow key={p.id} p={p} shell={shell} show={select} />
          ))}
        </details>
      )}
      {Math.max(decisions.length, notes.length, open.length, accepted.length, dismissed.length) > limit && (
        <Button size="sm" variant="outline" onClick={() => more(n => n + 12)}>
          {C.moreResults}
        </Button>
      )}
    </>
  )
}

export function ProjectLog({
  shell,
  control,
  ledger,
  cards,
  show,
  review,
  settings,
  selected,
  select,
}: { selected: string | undefined; select: (key?: string) => void } & Props) {
  const view = ledger.value
  const lead = control.coordinator
  const room = shell.snapshot.agentRooms?.find(r => r.workspaceId === control.id && !r.archived && r.decision)
  const choices = view?.proposals ?? []
  const open = choices.filter(p => p.state === 'open')
  const accepted = choices.filter(p => !!p.no)
  const waiting = choices.find(p => p.state === 'pending_verify' || p.failed || p.unavailable)
  const decision = view?.decisions.findLast(x => x.milestone === control.milestone)
  const excerpt = view?.excerpts.at(-1)
  const active = choices.find(p => 'proposal:' + p.id === selected)
  const focus = view?.excerpts.find(e => 'excerpt:' + e.id === selected)
  const card = decision?.workItemId ? cards.byId.get(decision.workItemId) : undefined
  const close = () => select()
  const title = lead?.name
  const newest = waiting ?? open[0]
  const hasContent = !!(lead || newest || decision || excerpt || room || accepted.length || ledger.error)
  if (!ledger.visible || !ledger.online || control.locked) return null
  const props = { shell, control, ledger, cards, show, review, settings }
  const goTask = (target: string) => {
    if (accepted.some(p => p.id === target)) {
      select('proposal:' + target)
      return
    }
    close()
    show(target)
  }
  const where = shell.catalog?.workspaces.find(w => w.id === control.id)
  return (
    <>
      <div data-project-drop="" className="pl-overview" data-compact={!hasContent ? '' : undefined}>
        <div className="pl-strip">
          <button type="button" className="pl-primary" onClick={() => select('all')}>
            {lead ? (
              <AgentAvatar avatar={findAgent(shell.snapshot, lead.agentId)?.avatar ?? 'unknown'} size={28} still />
            ) : (
              <NotebookText size={16} aria-hidden />
            )}
            <span className="pl-grow">
              <span>
                {C.overview}
                {title && (
                  <>
                    {' '}
                    · {C.lead} <VisibleText text={title} />
                  </>
                )}
              </span>
              {hasContent && (
                <strong>
                  <VisibleText
                    text={
                      ledger.error
                      ?? (room
                        ? C.discussion
                        : decision
                          ? decision.id + ' · ' + decision.choice
                          : excerpt
                            ? excerpt.id + ' · ' + excerpt.text
                            : newest
                              ? newest.title
                              : control.detail?.goal || C.more)
                    }
                  />
                </strong>
              )}
            </span>
            <ChevronRight size={14} aria-hidden />
          </button>
          {newest && (
            <button type="button" className="pl-highlight" onClick={() => select('proposal:' + newest.id)}>
              <Lightbulb size={15} aria-hidden />
              {waiting ? C.handoff : C.pending}
              {!waiting && ' · ' + open.length}
            </button>
          )}
          {shell.catalog?.features?.projectGovernance && (
            <Button size="xs" variant="ghost" icon={FolderGit2} onClick={() => settings('governance')}>
              {C.gov}
            </Button>
          )}
        </div>
        {card?.kind === 'item' && decision && !selected && (
          <ProjectProofSummary
            key={decision.id}
            shell={shell}
            projectId={control.id}
            item={card.item}
            tasks={card.sessions}
            review={review}
          />
        )}
      </div>
      {selected && active ? (
        <ProposalDetail key={active.id} shell={shell} ledger={ledger} control={control} proposal={active} close={close} />
      ) : (
        selected && (
          <Dialog open size="lg" title={C.overview} onClose={close}>
            <div className="pl-form" data-lock="">
              <div className="pl-line">
                <strong>
                  <VisibleText text={where ? projectName(where) : control.id} />
                </strong>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    close()
                    settings('role')
                  }}>
                  {lead ? (
                    <>
                      {C.lead} · <VisibleText text={lead.name} />
                    </>
                  ) : (
                    C.noLead
                  )}
                </Button>
              </div>
              {control.detail?.goal && (
                <strong>
                  <VisibleText text={control.detail.goal} />
                </strong>
              )}
              {ledger.error ? (
                <div role="alert">
                  {ledger.error}{' '}
                  <Button size="sm" onClick={ledger.reload}>
                    {C.refresh}
                  </Button>
                </div>
              ) : !view ? (
                <p>{C.load}</p>
              ) : (
                <>
                  {room && (
                    <Button
                      icon={MessageSquareText}
                      onClick={() => {
                        close()
                        shell.openAgentRoom(room.id, undefined, room.decision?.id)
                      }}>
                      {C.discussion}
                    </Button>
                  )}
                  {focus && (
                    <section className="pl-block">
                      <strong>
                        {focus.id} · {author(shell, focus.author)}
                      </strong>
                      <p>
                        <VisibleText text={focus.text} />
                      </p>
                      <small>{C.privateSource}</small>
                      {focus.workItemId && <Button onClick={() => goTask(focus.workItemId!)}>{C.task}</Button>}
                    </section>
                  )}
                  <LedgerRecords key={selected} selected={selected} props={props} select={select} close={close} />
                </>
              )}
            </div>
          </Dialog>
        )
      )}
    </>
  )
}

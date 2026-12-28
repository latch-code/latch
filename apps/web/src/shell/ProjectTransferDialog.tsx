import { useState, useEffect } from 'react'
import {
  PROJECT_LEDGER_TEXT_LIMIT,
  looksSecret,
  TASK_HISTORY_QUERY,
  TASK_HISTORY_TAIL,
  type Message,
  type TaskDetail,
} from '@latch-code/protocol'
import { ArrowUpRight } from 'lucide-react'
import { Button, Dialog } from '@latch-code/ui'
import { defineCopy } from '../core/i18n.ts'
import { errorMessage } from '../core/api.ts'
import { projectName } from '../projects.tsx'
import { ReviewedAction } from '../agents/collaboration/ReviewedAction.tsx'
import { hasLocalPath, SHARE_TEXT } from '../agents/collaboration/shareText.ts'
import { VisibleText } from '../components/VisibleText.tsx'
import type { ShellState } from './useShellLayout.tsx'
import type { TransferSource, TransferTarget } from './ProjectTransfer.tsx'
import { postLedger, useProjectLedger } from './useProjectLedger.ts'
import '../styles/lazy/project-ledger.css'
const C = defineCopy(
  {
    share: '摘录到项目',
    propose: '提炼为项目待办',
    title: '待办标题',
    project: '目标项目',
    note: '核对摘录',
    target: '关联到',
    only: '只补充项目背景',
    attach: '确认转入项目',
    suggest: '生成待办提议',
    wait: '正在核对来源…',
    missing: '未找到可摘录的已完成消息。请打开会话选择一条消息。',
    shared: '只共享下方文字、作者和时间。项目成员和统筹可见，原对话和后续消息保持独立。',
    hold: '提议先交由项目成员确认。接纳、指定负责人和开始核查分别操作。',
    done: '已记录',
    open: '在项目中查看',
    different: '这是另一个项目，请核对摘录范围。',
    again: '重新核对',
    saved: '已将确认的摘录写入项目。原会话仍由你管理。',
    sent: '提议等待接纳，尚未开始执行。',
    blank: '仅分享愿意带进项目的内容',
    unavailable: '请连接原来的电脑后再操作。',
  },
  {
    share: 'Share excerpt with project',
    propose: 'Propose a project task',
    title: 'Task title',
    project: 'Destination',
    note: 'Review excerpt',
    target: 'Attach to',
    only: 'Project background only',
    attach: 'Share excerpt',
    suggest: 'Create proposal',
    wait: 'Checking source…',
    missing: 'No settled message found. Open the conversation and select one.',
    shared:
      'Only the edited text, author and time will be visible to project members and the coordinator. The conversation stays separate.',
    hold: 'The project reviews the proposal. Acceptance, assignment and starting a check are separate actions.',
    done: 'Recorded',
    open: 'View in project',
    different: 'Check the excerpt before sharing it with a different project.',
    again: 'Check again',
    saved: 'The reviewed excerpt was shared. The original conversation stays under your control.',
    sent: 'The proposal is awaiting acceptance. No work has started.',
    blank: 'Include only the content you want to share',
    unavailable: 'Reconnect to the original computer to continue.',
  },
)
function prefill(value: string) {
  if (looksSecret(value) || hasLocalPath(value)) return ''
  return Array.from(value.trim()).slice(0, 480).join('')
}
function suggestProposalTitle(value: string) {
  const cleaned = prefill(value)
    .replace(/^(@\S+\s*)+/u, '')
    .split(/[\r\n]+/u)[0]
    ?.replace(/\s+/gu, ' ')
    .trim()
  if (!cleaned) return ''
  const clause = cleaned.split(/[。！？；!?;]/u)[0]?.trim() || cleaned
  return Array.from(clause).slice(0, 42).join('')
}

export default function ProjectTransferDialog({
  shell,
  source,
  close,
  onNavigate,
  transferred,
}: {
  shell: ShellState
  source: TransferSource
  close: () => void
  onNavigate?: () => void
  transferred: (target: TransferTarget) => void
}) {
  const room = 'roomId' in source
  const task = !room ? shell.snapshot.tasks.find(t => t.id === source.sessionId) : undefined
  const sourceProject = room
    ? shell.snapshot.agentRooms?.find(r => r.id === source.roomId)?.workspaceId
    : (source.projectId ?? task?.workspaceId)
  const projects = shell.catalog?.workspaces.filter(w => w.id !== 'default' && !w.unavailable) ?? []
  const [project, setProject] = useState(
    () => projects.find(w => w.id === ((!room && source.targetProjectId) || sourceProject))?.id ?? projects[0]?.id ?? '',
  )
  const workspace = projects.find(w => w.id === project)
  const [item, link] = useState('')
  const [fresh, setFresh] = useState<Pick<Message, 'id' | 'text'>>()
  const [error, fail] = useState('')
  const [edit, write] = useState<string>()
  const [title, setTitle] = useState(() => (room ? suggestProposalTitle(source.text) : ''))
  const [saved, save] = useState<TransferTarget>()
  const messageId = source.messageId ?? fresh?.id
  const text = edit ?? prefill(source.text ?? fresh?.text ?? '')
  const view = useProjectLedger(shell, project)
  const api = shell.api
  useEffect(() => {
    if ('roomId' in source || source.messageId || !view.online) return
    const abort = new AbortController()
    void api<TaskDetail>('tasks/' + encodeURIComponent(source.sessionId) + '?' + TASK_HISTORY_QUERY + '=' + TASK_HISTORY_TAIL, {
      signal: abort.signal,
    })
      .then(detail => {
        if (abort.signal.aborted) return
        const m = detail.messages.findLast(
          m => m.role === 'assistant' && m.text.trim() && !m.interrupted && (!m.state || m.state === 'completed'),
        )
        if (m) setFresh({ id: m.id, text: m.text })
        else fail(C.missing)
      })
      .catch(err => {
        if (!abort.signal.aborted) fail(errorMessage(err))
      })
    return () => abort.abort()
  }, [source, api, view.online])
  const recorded = room
    ? view.value?.proposals.find(p => p.source?.roomId === source.roomId && p.source.messageId === messageId)
    : view.value?.excerpts.find(
        x => x.source?.sessionId === source.sessionId && x.source?.messageId === messageId && x.workItemId === (item || undefined),
      )
  const target = recorded?.id
  const secret = looksSecret(text) || looksSecret(title)
  const items = (shell.snapshot.items ?? []).filter(i => i.projectId === project && !i.private && !i.closedAt)
  const ready = !!workspace && !!messageId && view.canWrite && !!text.trim() && !secret && !error && (!room || !!title.trim()) && !target
  const destination = (id: string): TransferTarget => ({ projectId: project, record: (room ? 'proposal:' : 'excerpt:') + id })
  const navigate = (entry: TransferTarget) => {
    if (!view.online || !projects.some(w => w.id === entry.projectId)) {
      shell.setToast({ tone: 'error', text: C.unavailable })
      return
    }
    close()
    onNavigate?.()
    shell.showProject(entry.projectId, entry.record)
  }
  if (saved)
    return (
      <Dialog open title={C.done} onClose={close} size="md">
        <p>{room ? C.sent : C.saved}</p>
        <Button variant="primary" icon={ArrowUpRight} onClick={() => navigate(saved)}>
          {C.open}
        </Button>
      </Dialog>
    )
  return (
    <ReviewedAction<TransferTarget>
      shell={shell}
      close={close}
      title={room ? C.propose : C.share}
      action={room ? C.suggest : C.attach}
      valid={ready}
      note={room ? C.hold : C.shared}
      heldSummary={<VisibleText text={[workspace?.name, title, text].filter(Boolean).join(' · ')} />}
      receipt={undefined}
      submit={requestId => {
        if (!messageId || !ready || !view.value) return Promise.resolve(undefined)
        const common = { requestId, milestone: view.milestone, baseRevision: view.value.revision, messageId }
        return postLedger(
          shell,
          project,
          room
            ? { ...common, kind: 'proposal', roomId: source.roomId, text, title }
            : { ...common, kind: 'excerpt', sessionId: source.sessionId, text, ...(item ? { workItemId: item } : {}) },
        ).then(receipt => (receipt ? destination(receipt.id) : undefined))
      }}
      done={entry => {
        save(entry)
        transferred(entry)
      }}>
      <div className="pl-form" data-lock="">
        <label>
          {C.project}
          <select
            value={project}
            onChange={e => {
              setProject(e.target.value)
              link('')
            }}>
            {projects.map(w => (
              <option key={w.id} value={w.id}>
                {projectName(w)}
              </option>
            ))}
          </select>
        </label>
        {room ? (
          <label>
            {C.title}
            <input maxLength={120} value={title} onChange={e => setTitle(e.target.value)} />
          </label>
        ) : (
          <label>
            {C.target}
            <select value={item} onChange={e => link(e.target.value)}>
              <option value="">{C.only}</option>
              {items.map(i => (
                <option key={i.id} value={i.id}>
                  {i.title}
                </option>
              ))}
              {view.value?.proposals
                .filter(p => p.no)
                .map(p => (
                  <option key={p.id} value={p.id}>
                    LT-{p.no} · {p.title}
                  </option>
                ))}
            </select>
          </label>
        )}
        {target ? (
          <div className="pl-row">
            <VisibleText text={recorded?.text ?? ''} />
            <Button
              size="sm"
              onClick={() => {
                const entry = destination(target)
                transferred(entry)
                navigate(entry)
              }}>
              {C.open}
            </Button>
          </div>
        ) : (
          <label>
            {C.note}
            <textarea
              value={text}
              rows={5}
              maxLength={PROJECT_LEDGER_TEXT_LIMIT}
              placeholder={C.blank}
              onChange={e => write(e.target.value)}
            />
          </label>
        )}
        {view.error || error || !view.online ? (
          <p role="alert">
            {error || view.error || C.unavailable} {view.error && <Button onClick={view.reload}>{C.again}</Button>}
          </p>
        ) : !messageId ? (
          <p role="status">{C.wait}</p>
        ) : secret ? (
          <p role="alert">{SHARE_TEXT.secret}</p>
        ) : hasLocalPath(text, workspace) ? (
          <p>{SHARE_TEXT.path}</p>
        ) : (
          sourceProject && sourceProject !== project && <p>{C.different}</p>
        )}
      </div>
    </ReviewedAction>
  )
}

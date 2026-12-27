import { useState } from 'react'
import { flushSync } from 'react-dom'
import { Folder, MessageCircle } from 'lucide-react'
import { Icon, SegmentedControl, TextAreaField, TextField, ValuePicker } from '@latch-code/ui'
import {
  escapeSecurityText,
  WORK_ITEM_LIMITS,
  type AgentRoomMessage,
  type AgentRoomSummary,
  type SessionSourceVersion,
  type WorkItemCreateAnswer,
  type WorkItemCreateInput,
} from '@latch-code/protocol'
import { VisibleText } from '../../components/VisibleText.tsx'
import { useApi } from '../../core/hostScope.tsx'
import { defineCopy } from '../../core/i18n.ts'
import { projectTimeStamp } from '../projectWork.ts'
import { continueInDraft, useRoomDestinations } from './roomDraft.ts'
import { destinationMatches } from './sourcePresentation.ts'
import { roomAddress } from './roomAddress.ts'
import { sourceCurrent, sourceVersion } from './evidence.ts'
import { ReviewedAction } from './ReviewedAction.tsx'
import type { ShellState } from '../../shell/useShellLayout.tsx'

const COPY = defineCopy(
  {
    title: '把决定带回项目',
    pick: '去哪里继续',
    project: '选择项目',
    one: '继续原会话',
    create: '新建待办',
    work: '待办标题',
    prompt: '要带回的文字',
    save: '只保存待办',
    next: '加入原会话草稿',
    source: '来自聊天室',
    target: '目标会话',
    choose: '选择要继续的会话',
    empty: '项目里还没有可以继续的普通代码会话。',
    note: '只加入草稿，不会自动执行或授权。发送后，能查看原会话的设备都可见。',
    scope: '保存私有待办和原发言链接，仅有全部数据权限的设备可见。由你决定何时开始。',
    saved: '待办已保存，尚未开始。',
    stale: '会话已有更新，请重新选择会话后核对。',
    missing: '原发言或项目已不可用。请返回聊天室重新选择。',
    during: '会话正在处理其他请求，当前只能填入草稿。',
    manual: '还没有保存的项目。请先前往「项目与代码」添加项目。',
    origin: '查看原发言',
    name: '待办',
    again: '选择最新一轮',
    context: '请核对整理后的文字。只会带走下方内容。',
  },
  {
    title: 'Take the decision to a project',
    pick: 'Where to continue',
    project: 'Choose a project',
    one: 'Continue session',
    create: 'New task',
    work: 'Task title',
    prompt: 'Text to take back',
    save: 'Save task only',
    next: 'Add to session draft',
    source: 'From room',
    target: 'Session',
    choose: 'Choose a session',
    empty: 'There are no eligible code sessions in this project.',
    note: 'This appends to your existing draft. Once you send it, other devices with access to the session can see this text. No execution or approval is triggered.',
    scope: 'This task links to the original message and is visible only on devices with full access. You decide when to start it.',
    saved: 'Saved. No work started.',
    stale: 'The session changed. Select it again to check the latest state.',
    missing: 'The message or project is unavailable. Go back to the room and choose again.',
    during: 'The session is busy. You can still add to its draft.',
    manual: 'Save a project in Projects and code first.',
    origin: 'Original message',
    name: 'Task',
    again: 'Use latest turn',
    context: 'Check the edited text below. Only this excerpt goes with you.',
  },
)

type Destination = { kind: 'draft'; target: SessionSourceVersion } | { kind: 'task'; id: string }
export function RoomWork({
  shell,
  room,
  source,
  close,
}: {
  shell: ShellState
  room: AgentRoomSummary
  source: AgentRoomMessage
  close: () => void
}) {
  const api = useApi()
  const { snapshot, catalog } = shell
  const projects = catalog?.workspaces.filter(w => w.id !== 'default') ?? []
  const [initial] = useState(room)
  const [projectId, pick] = useState(initial.workspaceId ?? '')
  const project = projects.find(w => w.id === projectId)
  const [target, select] = useState<SessionSourceVersion>()
  const [title, name] = useState(() =>
    Array.from(source.text.trim().split('\n')[0] ?? '')
      .slice(0, 54)
      .join(''),
  )
  const [text, write] = useState(source.text)
  const { candidates, choices } = useRoomDestinations(shell, project?.id)
  const [mode, change] = useState<'draft' | 'task'>(() => (source.author.kind === 'person' && candidates.length ? 'draft' : 'task'))
  const draft = mode === 'draft'
  const task = candidates.find(t => t.id === target?.sessionId)
  const current = !!target && sourceCurrent(task, target)
  const available = snapshot.agentRooms?.some(r => r.id === room.id && !r.archived && roomAddress(r) === roomAddress(initial))
  const valid =
    !!project
    && !!available
    && !!text.trim()
    && Array.from(text).length <= WORK_ITEM_LIMITS.promptChars
    && (draft
      ? current && !!task && !shell.submission.isTargetBusy(`session:${task.id}`)
      : !!title.trim() && Array.from(title).length <= WORK_ITEM_LIMITS.titleChars)
  const choose = (id: string) => {
    const candidate = candidates.find(t => t.id === id)
    select(candidate ? sourceVersion(candidate) : undefined)
  }
  const save = async (requestId: string): Promise<Destination | undefined> => {
    if (draft && task && target && current) return { kind: 'draft', target }
    if (draft) return undefined
    const body: WorkItemCreateInput = {
      requestId,
      projectId,
      title: title.trim(),
      prompt: text.trim(),
      roomSource: { roomId: room.id, messageId: source.id },
    }
    const response = await api<WorkItemCreateAnswer>('work/items', { method: 'POST', body })
    return response.requestId === requestId
      && response.item?.roomSource?.messageId === source.id
      && response.item.roomSource.roomId === room.id
      ? { kind: 'task', id: response.item.id }
      : undefined
  }
  return (
    <ReviewedAction
      shell={shell}
      title={COPY.title}
      heldSummary={
        <div className="collab-block">
          <strong>
            <VisibleText text={title} />
          </strong>
          <span className="collab-detail">
            <VisibleText text={[snapshot.hostName, project?.name, COPY.save].filter(Boolean).join(' · ')} />
          </span>
        </div>
      }
      receipt={draft ? undefined : { kind: 'task', roomId: room.id, messageId: source.id }}
      action={draft ? COPY.next : COPY.save}
      valid={valid}
      close={close}
      submit={save}
      done={result => {
        flushSync(close)
        if (result.kind === 'task') {
          shell.showProject(projectId, result.id)
          shell.setToast({ text: COPY.saved, tone: 'ok' })
        } else continueInDraft(shell, initial, projectId, result.target, text.trim())
      }}>
      <div className="collab-scope">
        <Icon icon={MessageCircle} size={16} />
        <div>
          <strong>
            <VisibleText text={room.title} />
          </strong>
          <p>
            {COPY.source} · <VisibleText text={snapshot.hostName} /> · {projectTimeStamp(Date.parse(source.at))}
          </p>
        </div>
      </div>
      {!available || (room.workspaceId && !project) ? (
        <p role="alert" className="collab-warn">
          {COPY.missing}
        </p>
      ) : !room.workspaceId ? (
        projects.length ? (
          <ValuePicker<string>
            label={COPY.project}
            lazy
            searchable={projects.length > 5}
            value={projectId || undefined}
            options={projects.map(p => ({ value: p.id, label: escapeSecurityText(p.name) }))}
            placeholder={COPY.project}
            onValueChange={value => {
              pick(value)
              select(undefined)
            }}
          />
        ) : (
          <p className="collab-detail">{COPY.manual}</p>
        )
      ) : (
        project && (
          <div className="collab-scope">
            <Icon icon={Folder} size={16} />
            <VisibleText text={project.name} />
          </div>
        )
      )}
      {source.author.kind === 'person' && (
        <SegmentedControl<'draft' | 'task'>
          size="md"
          label={COPY.pick}
          value={mode}
          options={[
            { value: 'draft', label: COPY.one, disabled: !candidates.length },
            { value: 'task', label: COPY.create },
          ]}
          onValueChange={change}
        />
      )}
      <p className="collab-detail">{draft ? COPY.note : COPY.scope}</p>
      {draft ? (
        <div className="collab-block">
          <ValuePicker<string>
            label={COPY.target}
            placeholder={COPY.choose}
            value={task?.id}
            options={choices}
            lazy
            searchable={choices.length > 5}
            reselect
            searchMatch={destinationMatches}
            onValueChange={choose}
          />
          {task && (
            <p className="collab-detail" title={task.id}>
              <VisibleText text={choices.find(choice => choice.value === task.id)?.description ?? ''} />
            </p>
          )}
          {target && !current && (
            <p className="collab-warn" role="alert">
              {COPY.stale}
              {task && (
                <button type="button" className="collab-select" onClick={() => choose(task.id)}>
                  {COPY.again}
                </button>
              )}
            </p>
          )}
          {task && (task.status === 'running' || task.status === 'waiting-approval') && <p className="collab-detail">{COPY.during}</p>}
        </div>
      ) : (
        <>
          {!!project && !candidates.length && <p className="collab-detail">{COPY.empty}</p>}
          <TextField label={COPY.work} value={title} maxLength={WORK_ITEM_LIMITS.titleChars} onChange={e => name(e.target.value)} />
        </>
      )}
      <TextAreaField
        label={COPY.prompt}
        value={text}
        rows={4}
        maxLength={WORK_ITEM_LIMITS.promptChars}
        onChange={e => write(e.target.value)}
      />
    </ReviewedAction>
  )
}

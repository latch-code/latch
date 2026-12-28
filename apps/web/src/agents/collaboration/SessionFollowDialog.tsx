import { useState } from 'react'
import { Bell, Check, Link2 } from 'lucide-react'
import { Checkbox, Icon, SegmentedControl } from '@latch-code/ui'
import { SESSION_FOLLOW_LIMITS } from '@latch-code/protocol'
import type {
  CustomAgentSummary,
  SessionFollow,
  SessionFollowChange,
  SessionFollowDuration,
  SessionFollowEvent,
  SessionFollowNotice,
  SessionFollowReceipt,
  TaskSummary,
} from '@latch-code/protocol'
import { VisibleText } from '../../components/VisibleText.tsx'
import { defineCopy } from '../../core/i18n.ts'
import { useApi } from '../../core/hostScope.tsx'
import type { ShellState } from '../../shell/useShellLayout.tsx'
import { AgentAvatar } from '../AgentAvatar.tsx'
import { destinationChoices, sourceByline } from './sourcePresentation.ts'
import { EVIDENCE_COPY as C, followSelectionCurrent, sourceGroup, sourceVersion } from './evidence.ts'
import { ReviewedAction } from './ReviewedAction.tsx'

const COPY = defineCopy(
  {
    title: '设置跟进',
    device: '仅这台设备',
    range: '固定范围',
    who: '提醒送到主对话和「需要你」。不调用模型，也不代你审批。',
    fixed: '不含后来加入的会话',
    empty: '请至少选择一条会话。',
    limit: '一次最多选择 ' + SESSION_FOLLOW_LIMITS.sources + ' 条会话。',
    duration: '跟到什么时候',
    events: '什么时候告诉我',
    one: '只看这条会话',
    group: '从待办选择会话',
    overlap: '已有跟进。请取消勾选重复的会话，或先停止原跟进。',
    once: '下一次后',
    task: '待办完成时',
    manual: '手动停止',
    result: '新结果',
    attention: '需要你',
    both: '两者都看',
    onceInfo: '下一次符合条件的提醒送达后自动结束。',
    taskInfo: '待办确认完成后，停止跟进所选会话。',
    manualInfo: '持续到你手动停止、来源移除或权限收回。',
    start: '开始跟进',
    started: '跟进已开启',
    stopped: '已停止跟进',
    read: '已标为已读',
    stopInfo: '将移除这项跟进和未读提醒，原会话会继续运行。',
    ackInfo: '只清除这条提醒，原会话的审批和提问仍需单独处理。',
    stale: '所选来源已经变化。请返回查看后重新设置。',
    at: '这台电脑',
    private: '主对话',
    lost: '这条提醒已经变化，请关闭后查看最新状态。',
  },
  {
    title: 'Set up a follow',
    device: 'This device only',
    range: 'Fixed scope',
    who: 'Notices appear in your main chat and under Needs you. No model calls or approvals.',
    fixed: 'Excludes later additions',
    empty: 'Select at least one session.',
    limit: 'Choose up to ' + SESSION_FOLLOW_LIMITS.sources + ' sessions.',
    duration: 'When to stop',
    events: 'Notify me about',
    one: 'This session only',
    group: 'Choose sessions from task',
    overlap: 'Uncheck sessions with an active follow or stop their current follow first.',
    once: 'Next event',
    task: 'Task completion',
    manual: 'Until stopped',
    result: 'Results',
    attention: 'Decisions',
    both: 'Both',
    onceInfo: 'Ends after the next matching notice.',
    taskInfo: 'Ends when you confirm task completion.',
    manualInfo: 'Ends when stopped, when a source is removed or when access is revoked.',
    start: 'Start following',
    started: 'Following started',
    stopped: 'Following stopped',
    read: 'Marked as read',
    stopInfo: 'This removes the follow and unread notices. Source sessions keep running.',
    ackInfo: 'Clears only this notice. Questions and approvals still need your attention.',
    stale: 'The sources changed. Go back and review them again.',
    at: 'This computer',
    private: 'Main chat',
    lost: 'This notice has changed. Close it to review the latest status.',
  },
)
export type FollowIntent =
  | { kind: 'start'; task: TaskSummary }
  | { kind: 'stop'; row: SessionFollow }
  | { kind: 'ack'; row: SessionFollow; notice: SessionFollowNotice }
export function SessionFollowDialog({
  shell,
  agent,
  intent,
  close,
  done,
}: {
  shell: ShellState
  agent: CustomAgentSummary
  intent: FollowIntent
  close: () => void
  done: () => void
}) {
  const api = useApi()
  const { snapshot } = shell
  const starting = intent.kind === 'start'
  const [group] = useState(() => (starting ? sourceGroup(snapshot, intent.task) : undefined))
  const [byTask, pick] = useState(false)
  const [selection, select] = useState(() => {
    const members = group?.members ?? []
    return new Set(members.length > SESSION_FOLLOW_LIMITS.sources && starting ? [intent.task.id] : members.map(t => t.id))
  })
  const [events, notify] = useState<SessionFollowEvent>('result')
  const [duration, until] = useState<SessionFollowDuration>('once')
  const tasks = starting
    ? byTask && group
      ? group.members.filter(t => selection.has(t.id))
      : [intent.task]
    : snapshot.tasks.filter(t => intent.row.sessionIds.includes(t.id))
  const current = starting ? undefined : snapshot.sessionFollows?.find(f => f.id === intent.row.id && f.agentId === agent.id)
  const projectId = starting ? (intent.task.workspaceId ?? 'default') : intent.row.projectId
  const project = shell.catalog?.workspaces.find(p => p.id === projectId)
  const watched = new Set(snapshot.sessionFollows?.filter(row => row.agentId === agent.id && !row.finished).flatMap(row => row.sessionIds))
  const overlap = starting && tasks.some(t => watched.has(t.id))
  const limit = tasks.length > SESSION_FOLLOW_LIMITS.sources
  const conditions = starting ? [C.sessions(tasks.length), C[events], C[duration]].join(' · ') : undefined
  const valid = starting
    ? (!byTask || !!group) && followSelectionCurrent(snapshot, projectId, tasks, byTask ? group : undefined) && !overlap
    : !!current && (intent.kind === 'stop' || current.notices.some(n => n.id === intent.notice.id))
  const title = starting ? COPY.title : intent.kind === 'stop' ? C.stop : C.ack
  const save = async (requestId: string) => {
    const body: SessionFollowChange = starting
      ? {
          requestId,
          op: 'start',
          agentId: agent.id,
          projectId,
          events,
          duration,
          sources: tasks.map(sourceVersion),
          ...(byTask && group ? { itemId: group.item.id } : {}),
        }
      : intent.kind === 'stop'
        ? { op: 'stop', id: intent.row.id, requestId }
        : { op: 'ack', id: intent.row.id, noticeId: intent.notice.id, requestId }
    const answer = await api<SessionFollowReceipt>('agent-context/follows', { method: 'POST', body })
    return answer?.requestId === requestId && answer.id && (starting || answer.id === intent.row.id) ? answer : undefined
  }
  return (
    <ReviewedAction
      shell={shell}
      title={title}
      note={conditions}
      heldSummary={
        <div className="collab-block">
          <strong>
            <VisibleText text={agent.name} /> · {starting ? COPY.start : title}
          </strong>
          <span className="collab-detail">
            <VisibleText
              text={[snapshot.hostName, project?.name, byTask && group ? group.item.title : tasks[0]?.title].filter(Boolean).join(' · ')}
            />
          </span>
          {byTask && tasks.length > 0 && (
            <ul className="collab-follow-chosen">
              {tasks.map(task => (
                <li key={task.id}>
                  <VisibleText text={task.title || task.id} />
                </li>
              ))}
            </ul>
          )}
          {conditions && <span className="collab-detail">{conditions}</span>}
        </div>
      }
      receipt={{ kind: 'follow' }}
      action={starting ? COPY.start : title}
      valid={valid}
      close={close}
      submit={save}
      done={() => {
        shell.setToast({ tone: 'ok', text: starting ? COPY.started : intent.kind === 'stop' ? COPY.stopped : COPY.read })
        done()
      }}>
      <div className="collab-scope">
        <AgentAvatar avatar={agent.avatar ?? 'unknown'} size={36} />
        <div>
          <strong>
            <VisibleText text={agent.name} />
          </strong>
          <p>
            <VisibleText text={[snapshot.hostName ?? COPY.at, project?.name, COPY.private].filter(Boolean).join(' · ')} />
          </p>
        </div>
      </div>
      <div className="collab-scope collab-order collab-follow-policy">
        <Icon icon={intent.kind === 'ack' ? Check : Bell} size={16} />
        <p>
          <strong>{COPY.device}</strong>
          {' · '}
          {starting ? COPY.who : intent.kind === 'stop' ? COPY.stopInfo : COPY.ackInfo}
        </p>
      </div>
      {starting && group && (
        <Checkbox
          checked={byTask}
          label={
            <>
              {COPY.group} · <VisibleText text={group.item.title} />
            </>
          }
          onChange={e => {
            pick(e.target.checked)
            if (!e.target.checked && duration === 'task') until('once')
          }}
        />
      )}
      <div className="collab-block collab-follow-scope">
        {starting && (
          <div className="collab-line">
            <strong>
              {COPY.range} · {C.sessions(tasks.length)}
            </strong>
            <span>{byTask ? COPY.fixed : COPY.one}</span>
          </div>
        )}
        {byTask && group
          ? destinationChoices(shell.catalog, group.members, []).map(option => (
              <Checkbox
                key={option.value}
                className="collab-source collab-follow-check"
                checked={selection.has(option.value)}
                label={<VisibleText text={option.label} />}
                description={<VisibleText text={[watched.has(option.value) && C.work, option.description].filter(Boolean).join(' · ')} />}
                onChange={e => {
                  const next = new Set(selection)
                  if (e.target.checked) next.add(option.value)
                  else next.delete(option.value)
                  select(next)
                }}
              />
            ))
          : tasks.map(t => (
              <div className="collab-scope collab-source" key={t.id}>
                <Icon icon={Link2} size={16} />
                <div>
                  <strong>
                    <VisibleText text={t.title || t.id} />
                  </strong>
                  <p>
                    <VisibleText text={sourceByline(shell.catalog, t)} />
                  </p>
                </div>
              </div>
            ))}
      </div>
      {starting && (
        <>
          <div className="collab-block">
            <strong>{COPY.events}</strong>
            <SegmentedControl<SessionFollowEvent>
              size="md"
              label={COPY.events}
              value={events}
              onValueChange={notify}
              options={[
                { value: 'result', label: COPY.result },
                { value: 'attention', label: COPY.attention },
                { value: 'both', label: COPY.both },
              ]}
            />
          </div>
          <div className="collab-block">
            <strong>{COPY.duration}</strong>
            <SegmentedControl<SessionFollowDuration>
              size="md"
              label={COPY.duration}
              value={duration}
              onValueChange={until}
              options={[
                { value: 'once', label: COPY.once },
                ...(byTask ? [{ value: 'task' as const, label: COPY.task }] : []),
                { value: 'manual', label: COPY.manual },
              ]}
            />
            <p className="collab-detail">{duration === 'once' ? COPY.onceInfo : duration === 'task' ? COPY.taskInfo : COPY.manualInfo}</p>
          </div>
        </>
      )}
      {!valid && (
        <p className="collab-warn" role="alert">
          {!starting ? COPY.lost : !tasks.length ? COPY.empty : limit ? COPY.limit : overlap ? COPY.overlap : COPY.stale}
        </p>
      )}
    </ReviewedAction>
  )
}

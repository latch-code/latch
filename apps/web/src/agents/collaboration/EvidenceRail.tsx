import { useMemo } from 'react'
import { ArrowUpRight, Bell, ChevronRight, Folder, MessagesSquare, Monitor, Search } from 'lucide-react'
import { Button, Icon, StatusWord } from '@latch-code/ui'
import type { Message } from '@latch-code/protocol'
import { VisibleText } from '../../components/VisibleText.tsx'
import { defineCopy, formatNumber } from '../../core/i18n.ts'
import { currentTurnEvidence, inspectionChanged } from '../../conversation/projectSessionResults.ts'
import type { ShellState } from '../../shell/useShellLayout.tsx'
import { projectSourceTask, projectTimeStamp, projectWorkIndex } from '../projectWork.ts'
import { AgentAvatar } from '../AgentAvatar.tsx'
import { findAgent } from '../model.ts'
import { EVIDENCE_COPY as C, sessionWatches, watchSummary } from './evidence.ts'

export const RAIL_COPY = defineCopy(
  {
    head: '本次依据',
    profile: '资料与记忆',
    show: '查看本次依据',
    opened: '本轮会话来源',
    listed: '仅列表',
    empty: '这轮还没有已确认的会话来源。',
    summary: '会话列表',
    truncated: '只展示了部分结果。',
    open: '查看会话依据',
    elsewhere: '有些来源已不可用。',
    following: '跟进中的会话',
    off: '还没有跟进。先选一条会话，再决定什么时候提醒你。',
    name: '所在聊天室',
    feedback: '邀请室内成员评审',
    waiting: '等待下次更新',
    privacy: '「仅列表」表示只看过列表摘要。私聊内容不会自动分享给聊天室。',
    later: '本次依据来自先前的答复。',
    proof: '查看详情',
    finished: '已交回',
    read: '已查阅',
    look: '挑选会话',
    overview: '对话详情',
    offline: '重新连接后再查看本轮来源。',
    handoff: '去讨论',
    updated: '已有更新',
  },
  {
    head: 'Sources',
    profile: 'Profile & memory',
    show: 'Show sources for this turn',
    opened: 'Sources this turn',
    listed: 'Listed only',
    empty: 'No confirmed sources for this turn yet.',
    summary: 'Session listing',
    truncated: 'Only some results are shown.',
    open: 'Review session sources',
    elsewhere: 'Some sources are no longer available.',
    following: 'Followed sessions',
    off: 'Choose a session first, then decide when to be notified.',
    name: 'Rooms',
    feedback: 'Invite a room review',
    waiting: 'Waiting for updates',
    privacy:
      'Listed only means the Agent saw the listing without opening the session. Your private chat stays private until you share an excerpt.',
    later: 'These sources belong to an earlier reply.',
    proof: 'Details',
    finished: 'Returned',
    read: 'Checked',
    look: 'Choose a session',
    overview: 'Conversation details',
    offline: 'Reconnect to review these sources.',
    handoff: 'Discuss',
    updated: 'Updated',
  },
)
const R = RAIL_COPY
/** A source is evidence only when the same turn had a settled Host tool result and its target is still visible. */
export function EvidenceRail({ shell, owner, messages }: { shell: ShellState; owner: string; messages: readonly Message[] | undefined }) {
  const { snapshot, catalog } = shell
  const visible = useMemo(() => projectWorkIndex(snapshot.tasks, catalog?.workspaces ?? []), [snapshot.tasks, catalog?.workspaces])
  const evidence = useMemo(() => currentTurnEvidence(messages), [messages])
  const sources = evidence.sources.flatMap(row => {
    const task = projectSourceTask(visible, row)
    return task ? [{ task, read: row.inspection, project: catalog?.workspaces.find(w => w.id === row.projectId) }] : []
  })
  const follows = sessionWatches(snapshot.sessionFollows, owner, visible.sessions)
  const ids = new Set(sources.map(row => row.task.id))
  const others = [...follows].filter(([key]) => !ids.has(key))
  const rooms = snapshot.agentRooms?.filter(r => !r.archived && r.memberIds.includes(owner)) ?? []
  const open = (sessionId?: string) => shell.openEvidence({ agentId: owner, ...(sessionId ? { sessionId } : {}) })
  if (shell.connection !== 'connected') return <p className="collab-detail">{R.offline}</p>
  return (
    <div className="collab-stack evidence-rail">
      <div className="collab-scope collab-detail">
        <Icon icon={Monitor} size={14} />
        <VisibleText text={snapshot.hostName} />
      </div>
      <section className="collab-block">
        <div className="collab-line">
          <strong>
            {R.opened}
            {sources.length ? ' · ' + formatNumber(sources.length) : ''}
          </strong>
          <button type="button" className="collab-select" onClick={() => open()}>
            <Icon icon={Search} size={14} />
            {R.look}
          </button>
        </div>
        {sources.map(({ task, read, project }) => {
          const updated = read && inspectionChanged(task, read)
          const watch = follows.get(task.id)
          return (
            <button
              key={task.id}
              type="button"
              data-inspected={read ? '' : undefined}
              className="collab-evidence-row"
              onClick={() => open(task.id)}>
              <span className="collab-line">
                <strong>
                  <VisibleText text={task.title || task.id} />
                </strong>
                <StatusWord tone={updated ? 'waiting' : 'neutral'}>{updated ? R.updated : read ? R.read : R.listed}</StatusWord>
              </span>
              <span className="collab-detail">
                <VisibleText
                  text={[project?.name, task.worktree?.branch ?? task.branch, read ? C[read.part] : R.summary].filter(Boolean).join(' · ')}
                />
              </span>
              {read?.excerpt && !updated && (
                <span className="collab-snippet">
                  <VisibleText text={read.excerpt} />
                </span>
              )}
              {watch && (
                <span className="collab-watch" data-unread={watch.notices ? '' : undefined}>
                  <Icon icon={Bell} size={14} />
                  {watchSummary(watch)}
                </span>
              )}
              <span className="collab-line collab-detail">
                {read ? projectTimeStamp(Date.parse(read.updatedAt)) : R.proof}
                <Icon icon={ArrowUpRight} size={14} />
              </span>
            </button>
          )
        })}
        {!evidence.sources.length && <p className="collab-detail">{R.empty}</p>}
        {evidence.sources.length > sources.length && <p className="collab-detail">{R.elsewhere}</p>}
        {evidence.truncated && <p className="collab-detail">{R.truncated}</p>}
      </section>
      <section className="collab-block">
        {!follows.size && <p className="collab-detail">{R.off}</p>}
        {others.length > 0 && <strong>{ids.size ? C.otherFollow : C.watched}</strong>}
        {others.map(([id, watch]) => {
          const task = visible.sessions.get(id)!
          return (
            <button className="collab-member-row" type="button" key={id} onClick={() => open(id)}>
              <Icon icon={Bell} size={16} />
              <span>
                <strong>
                  <VisibleText text={task.title || id} />
                </strong>
                <small>{watchSummary(watch)}</small>
              </span>
              <Icon icon={ChevronRight} size={14} />
            </button>
          )
        })}
        <Button variant="outline" size="sm" icon={Folder} onClick={() => open()}>
          {C.manage}
        </Button>
      </section>
      {!!rooms.length && (
        <section className="collab-block">
          <strong>{R.name}</strong>
          {rooms.map(room => (
            <button className="collab-member-row" key={room.id} type="button" onClick={() => shell.openAgentRoom(room.id)}>
              <span className="evidence-people">
                {room.memberIds.slice(0, 3).map(id => (
                  <AgentAvatar avatar={findAgent(snapshot, id)?.avatar ?? 'unknown'} size={24} key={id} />
                ))}
              </span>
              <span>
                <strong>
                  <VisibleText text={room.title} />
                </strong>
                <small>
                  <VisibleText
                    text={room.memberIds
                      .map(id => findAgent(snapshot, id)?.name)
                      .filter(Boolean)
                      .join('、')}
                  />
                </small>
              </span>
              <Icon icon={MessagesSquare} size={14} />
            </button>
          ))}
        </section>
      )}
      <p className="collab-detail">{R.privacy}</p>
    </div>
  )
}

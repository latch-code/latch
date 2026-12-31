import { useState, type Ref } from 'react'
import type { AgentRoomDetail, AgentRoomMessage } from '@latch-code/protocol'
import { Button, Icon, SegmentedControl } from '@latch-code/ui'
import { ArrowUpRight, CornerDownRight, MessageSquarePlus, NotebookPen } from 'lucide-react'
import { VisibleText } from '../../components/VisibleText.tsx'
import { defineCopy, formatNumber } from '../../core/i18n.ts'
import type { ShellState } from '../../shell/useShellLayout.tsx'
import { AgentAvatar } from '../AgentAvatar.tsx'
import { findAgent } from '../model.ts'
import { indexRoomBatchAgents, isRoomGatherReply, latestRoomRound } from '../rooms/roomsModel.ts'
import { EXCHANGE_COPY as C, type ExchangeOrigin } from './RoomExchange.tsx'

const COPY = defineCopy(
  {
    timeline: '本轮',
    people: '成员',
    material: '资料',
    tabs: '协作详情',
    latest: '最近发起',
    locate: '定位发言',
    ended: '已回应',
    notStarted: '尚未开始',
    queued: '排队中',
    missing: '暂无进度',
    speaking: '正在回应',
    cancelled: '已停止',
    failed: '未完成',
    waiting: '需要你',
    paused: '已暂停',
    yours: '你的决定',
    newRoom: '还没有发言。选择回应人，再告诉大家要讨论什么。',
    noMaterial: '还没有分享会话或文件。',
    source: '查看来源',
    preceded: (name: string) => '接 ' + name + ' 的发言',
    gathered: '收拢同批结论',
    proposal: '带回项目',
    project: '回到项目',
    unknown: '核对投递结果',
    files: '查看全部文件与附件',
    excerpt: '分享的文字',
    reply: '回复',
    attachment: '附件或文件',
    responseCount: (complete: number, total: number) => formatNumber(complete) + ' / ' + formatNumber(total) + ' 已回应',
    routeStep: (i: string) => '第 ' + i + ' 位',
  },
  {
    timeline: 'Round',
    people: 'People',
    material: 'Sources',
    tabs: 'Collaboration',
    latest: 'Latest prompt',
    locate: 'Locate reply',
    ended: 'Replied',
    notStarted: 'Not started',
    queued: 'Queued',
    missing: 'No update yet',
    speaking: 'Responding',
    cancelled: 'Stopped',
    failed: 'Incomplete',
    waiting: 'Needs you',
    paused: 'Paused',
    yours: 'Your decision',
    newRoom: 'No messages yet. Choose who should respond and ask the room.',
    noMaterial: 'No sessions or files have been shared yet.',
    source: 'View source',
    preceded: (name: string) => 'After ' + name,
    gathered: 'Round summary',
    proposal: 'Take to project',
    project: 'Open project',
    unknown: 'Check delivery',
    files: 'All files and attachments',
    excerpt: 'Shared text',
    reply: 'Reply',
    attachment: 'Attachments or files',
    responseCount: (complete: number, total: number) => formatNumber(complete) + ' / ' + formatNumber(total) + ' replied',
    routeStep: (i: string) => 'Responder ' + i,
  },
)

function stepLabel(message?: AgentRoomMessage) {
  if (!message) return COPY.notStarted
  const label: Record<NonNullable<AgentRoomMessage['status']>, string> = {
    completed: COPY.ended,
    failed: COPY.failed,
    'waiting-approval': COPY.waiting,
    unknown: COPY.unknown,
    cancelled: COPY.cancelled,
    sending: COPY.speaking,
    running: COPY.speaking,
  }
  return label[message.status ?? 'running']
}

export function RoomRound({
  ref,
  detail,
  shell,
  canWrite,
  act,
  locate,
  onProfile,
  onTask,
  files,
  decidedReplyIds,
}: {
  detail: AgentRoomDetail
  shell: ShellState
  canWrite: boolean
  act: (value: ExchangeOrigin) => void
  locate: (id: string) => void
  onProfile: (id: string) => void
  onTask?: (msg: AgentRoomMessage) => void
  files: () => void
  ref?: Ref<HTMLDivElement>
  decidedReplyIds?: ReadonlySet<string>
}) {
  const [tab, show] = useState<'round' | 'people' | 'sources'>('round')
  const { room, messages } = detail
  const messageById = new Map(messages.map(m => [m.id, m]))
  const batchAgentsByTrigger = indexRoomBatchAgents(messages)
  const name = (id: string) => findAgent(shell.snapshot, id)?.name ?? C.other
  const { prompt, replies, decision, sources, taskSource } = latestRoomRound(messages)
  const plan = prompt?.plan
  const steps = replies.flatMap(msg => (msg.author.kind === 'agent' ? [{ id: msg.author.agentId, msg }] : []))
  const ids = new Set(steps.map(x => x.id))
  const route: Array<{ id: string; msg?: AgentRoomMessage }> = steps
  if (plan?.mode === 'relay' || plan?.mode === 'answer') for (const id of plan.responders) if (!ids.has(id)) route.push({ id })

  return (
    <div className="collab-round" ref={ref}>
      <SegmentedControl
        label={COPY.tabs}
        value={tab}
        onValueChange={show}
        options={[
          { value: 'round', label: COPY.timeline },
          { value: 'people', label: COPY.people },
          { value: 'sources', label: COPY.material },
        ]}
      />
      <div className="collab-scroll">
        {tab === 'round' && (
          <>
            {prompt && (
              <div className="collab-block collab-start">
                <div className="collab-line">
                  <h3>
                    {route.length > 0
                      ? COPY.responseCount(route.filter(step => step.msg?.status === 'completed').length, route.length)
                      : COPY.latest}
                  </h3>
                </div>
                <button className="collab-quote" type="button" onClick={() => locate(prompt.id)}>
                  <span>
                    <VisibleText text={prompt.text || COPY.attachment} />
                  </span>
                </button>
              </div>
            )}
            {!prompt && !replies.length && <p className="collab-detail">{COPY.newRoom}</p>}
            {route.map(({ id, msg }, i) => {
              const agent = findAgent(shell.snapshot, id)
              const source = msg?.triggerMessageId ? messages.find(m => m.id === msg.triggerMessageId) : undefined
              const canDecide = Boolean(msg && canWrite && msg.status === 'completed' && msg.text.trim()) && !decidedReplyIds?.has(msg!.id)
              return (
                <div
                  key={msg?.id ?? id}
                  className="collab-step"
                  data-planned={!msg ? '' : undefined}
                  data-ordered={plan?.mode === 'relay' || msg?.relayDepth || route[i + 1]?.msg?.relayDepth ? '' : undefined}>
                  <AgentAvatar avatar={agent?.avatar ?? 'unknown'} size={28} state={msg?.status === 'running' ? 'running' : 'idle'} />
                  <div className="collab-step-main">
                    <div className="collab-line">
                      <strong>
                        {plan?.mode === 'relay' && (
                          <span className="collab-route-index" aria-label={COPY.routeStep(formatNumber(i + 1))}>
                            {formatNumber(i + 1)}
                          </span>
                        )}
                        <VisibleText text={agent?.name ?? (msg?.author.kind === 'agent' ? (msg.author.agentName ?? C.other) : C.other)} />
                      </strong>
                      <span>
                        {!msg && plan?.mode === 'answer'
                          ? room.waiting?.some(w => w.messageId === prompt?.id && w.agentId === id)
                            ? COPY.queued
                            : COPY.missing
                          : !msg && (!room.autoRelay || decision)
                            ? COPY.paused
                            : stepLabel(msg)}
                      </span>
                    </div>
                    {source?.author.kind === 'agent' && (
                      <button type="button" className="collab-select" onClick={() => locate(source.id)}>
                        <Icon icon={CornerDownRight} size={14} />
                        <VisibleText
                          text={
                            msg && isRoomGatherReply(messages, msg, messageById, batchAgentsByTrigger)
                              ? COPY.gathered
                              : COPY.preceded(name(source.author.agentId))
                          }
                        />
                      </button>
                    )}
                    {!!msg?.text && msg.status === 'completed' && (
                      <p className="collab-snippet">
                        <VisibleText text={msg.text} />
                      </p>
                    )}
                    <div className="collab-line">
                      {msg && (
                        <button type="button" className="collab-select" onClick={() => locate(msg.id)}>
                          {COPY.locate}
                          <Icon icon={ArrowUpRight} size={14} />
                        </button>
                      )}
                      {msg && canDecide && (
                        <button type="button" className="collab-select" onClick={() => act({ kind: 'decision', question: msg })}>
                          <Icon icon={NotebookPen} size={14} />
                          <span>{C.answer}</span>
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              )
            })}
            {decision && decision.id !== prompt?.id && (
              <div className="collab-block">
                <h3>{COPY.yours}</h3>
                <button className="collab-quote" type="button" onClick={() => locate(decision.id)}>
                  <VisibleText text={decision.text} />
                </button>
              </div>
            )}
          </>
        )}
        {tab === 'people' && (
          <>
            {room.memberIds.map(id => {
              const info = findAgent(shell.snapshot, id)
              return (
                <button key={id} className="collab-member-row" type="button" onClick={() => onProfile(id)} disabled={!info}>
                  <AgentAvatar avatar={info?.avatar ?? 'unknown'} size={32} />
                  <span>
                    <strong>
                      <VisibleText text={name(id)} />
                    </strong>
                    {info?.description && (
                      <small>
                        <VisibleText text={info.description} />
                      </small>
                    )}
                  </span>
                  <Icon icon={ArrowUpRight} size={16} />
                </button>
              )
            })}
          </>
        )}
        {tab === 'sources' && (
          <>
            <Button variant="outline" onClick={files}>
              {COPY.files}
            </Button>
            {room.workspaceId && room.workspaceId !== 'default' && (
              <Button variant="ghost" onClick={() => shell.showProject(room.workspaceId!)}>
                {COPY.project}
              </Button>
            )}
            {!sources.length && <p className="collab-detail">{COPY.noMaterial}</p>}
            {sources.toReversed().map(msg => (
              <button key={msg.id} type="button" className="collab-quote" onClick={() => locate(msg.id)}>
                <strong>
                  {msg.plan?.mode === 'answer'
                    ? COPY.reply
                    : msg.plan?.mode === 'decision'
                      ? COPY.yours
                      : msg.plan?.excerptOnly
                        ? COPY.excerpt
                        : msg.sessionRefs?.length
                          ? COPY.source
                          : COPY.attachment}
                </strong>
                <span className="collab-snippet">
                  <VisibleText text={msg.text} />
                </span>
              </button>
            ))}
          </>
        )}
      </div>
      {canWrite && (
        <div className="collab-footer">
          {taskSource && onTask && (
            <Button size="sm" variant="outline" onClick={() => onTask(taskSource)}>
              {COPY.proposal}
            </Button>
          )}
          <Button variant="outline" size="sm" icon={MessageSquarePlus} onClick={() => act({ kind: 'discuss' })}>
            {C.plan}
          </Button>
        </div>
      )}
    </div>
  )
}

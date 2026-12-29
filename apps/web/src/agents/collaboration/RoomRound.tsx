import { memo, useId, useState, type ReactNode, type Ref } from 'react'
import type { AgentRoomDetail, AgentRoomMessage } from '@latch-code/protocol'
import {
  Button,
  ChevronRightGlyph,
  CloseGlyph,
  Collapse,
  Count,
  FoldHeader,
  Icon,
  IconButton,
  SegmentedControl,
  StatusWord,
  Tooltip,
} from '@latch-code/ui'
import { ArrowUpRight, CornerDownRight, MessageSquarePlus } from 'lucide-react'
import { VisibleText } from '../../components/VisibleText.tsx'
import { defineCopy, formatNumber, plural } from '../../core/i18n.ts'
import type { ShellState } from '../../shell/useShellLayout.tsx'
import { QUESTION_COPY, QuestionMenu, type SelectReply } from '../rooms/QuestionReply.tsx'
import { AgentAvatar } from '../AgentAvatar.tsx'
import { findAgent } from '../model.ts'
import { latestRoomRound, plainRoomQuoteExcerpt } from '../rooms/roomsModel.ts'
import type { RoomResponseDrafts } from './roomResponseDrafts.ts'
import { EXCHANGE_COPY as C, type ExchangeOrigin } from './RoomExchange.tsx'

const COPY = defineCopy(
  {
    timeline: '本轮',
    people: '成员',
    material: '资料',
    tabs: '协作详情',
    readOnly: '只读',
    latest: '最近发起',
    locate: '定位发言',
    pending: '需要你决定',
    ignore: '忽略此问题',
    ignored: '已忽略的问题',
    restore: '恢复提醒',
    earlierIgnored: '查看更早忽略的问题',
    remaining: (n: number) => '还有 ' + formatNumber(n) + ' 个问题需要你决定',
    nextQuestion: '下一条问题',
    otherQuestions: (n: string) => '还有 ' + n + ' 条更早的问题，处理后可继续查看。',
    ended: '已回应',
    notStarted: '尚未开始',
    queued: '排队中',
    missing: '暂无进度',
    speaking: '正在回应',
    cancelled: '已停止',
    failed: '未完成',
    waiting: '需要你',
    paused: '已暂停',
    ask: '查看原问题',
    yours: '你的决定',
    participant: '查看资料',
    newRoom: '还没有发言。选择回应人，再告诉大家要讨论什么。',
    noMaterial: '还没有分享会话或文件。',
    source: '查看来源',
    preceded: (name: string) => '接 ' + name + ' 的发言',
    order: '按用户指定的顺序',
    proposal: '带回项目',
    project: '回到项目',
    discuss: '发起讨论',
    unknown: '核对投递结果',
    files: '查看全部文件与附件',
    excerpt: '分享的文字',
    reply: '回复',
    yoursOnly: '你的发言',
    unavailable: '请定位原问题，载入更早的消息。',
    view: '回到发言',
    attachment: '附件或文件',
    askMe: '成员请你决定',
    responseCount: (complete: number, total: number) => formatNumber(complete) + ' / ' + formatNumber(total) + ' 已回应',
    yourTurn: '请你决定',
    chooseQuestion: '选择需要你决定的问题',
    recorded: '只记录决定，不会启动任务。',
    visibility: '决定对全室可见，不会启动任务。',
    backToPrompt: '查看发起内容',
    routeStep: (i: string) => '第 ' + i + ' 位',
    reviewQuestion: '当前提问',
  },
  {
    timeline: 'Round',
    people: 'People',
    material: 'Sources',
    tabs: 'Collaboration',
    readOnly: 'Read only',
    latest: 'Latest prompt',
    locate: 'Locate reply',
    pending: 'Your decision',
    ignore: 'Ignore this question',
    ignored: 'Ignored questions',
    restore: 'Restore reminder',
    earlierIgnored: 'View earlier ignored questions',
    remaining: (n: number) => plural(n, { one: '{n} question still needs a decision', other: '{n} questions still need a decision' }),
    nextQuestion: 'Next question',
    otherQuestions: (n: string) => n + ' earlier questions will be available after these.',
    ended: 'Replied',
    notStarted: 'Not started',
    queued: 'Queued',
    missing: 'No update yet',
    speaking: 'Responding',
    cancelled: 'Stopped',
    failed: 'Incomplete',
    waiting: 'Needs you',
    paused: 'Paused',
    ask: 'Original question',
    yours: 'Your decision',
    participant: 'Open profile',
    newRoom: 'No messages yet. Choose who should respond and ask the room.',
    noMaterial: 'No sessions or files have been shared yet.',
    source: 'View source',
    preceded: (name: string) => 'After ' + name,
    order: 'In your chosen order',
    proposal: 'Take to project',
    project: 'Open project',
    discuss: 'Start discussion',
    unknown: 'Check delivery',
    files: 'All files and attachments',
    excerpt: 'Shared text',
    reply: 'Reply',
    yoursOnly: 'Your message',
    unavailable: 'Locate the question to load earlier messages.',
    view: 'Locate message',
    attachment: 'Attachments or files',
    askMe: 'A member needs your decision',
    responseCount: (complete: number, total: number) => formatNumber(complete) + ' / ' + formatNumber(total) + ' replied',
    yourTurn: 'Your decision',
    chooseQuestion: 'Choose a pending question',
    recorded: 'Records a decision. No work starts.',
    visibility: 'Everyone can see the decision. No task starts.',
    backToPrompt: 'View initial message',
    routeStep: (i: string) => 'Responder ' + i,
    reviewQuestion: 'Current question',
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

export type QuestionReminders = {
  busy: boolean
  ignore: (id: string) => void
  restore: (id: string) => void
}

export function RemainingQuestions({ count, open }: { count: number; open: () => void }) {
  return (
    <button type="button" className="collab-select collab-remaining" onClick={open}>
      {COPY.remaining(count)}
      <Icon icon={ChevronRightGlyph} size={12} />
    </button>
  )
}

const IgnoredPreview = memo(function IgnoredPreview({ text }: { text: string }) {
  return (
    <span className="collab-snippet">
      <VisibleText text={plainRoomQuoteExcerpt(text)} />
    </span>
  )
})

type IgnoredListProps = {
  ids: string[]
  messages: AgentRoomMessage[]
  name: (id: string) => string
  locate: (id: string) => void
  reminders?: QuestionReminders | undefined
}

function IgnoredQuestions(props: IgnoredListProps) {
  const [open, setOpen] = useState(false)
  const prefix = useId()
  return (
    <section className="collab-ignored">
      <FoldHeader
        open={open}
        onOpenChange={setOpen}
        aria-label={COPY.ignored}
        aria-controls={prefix}
        meta={<Count value={props.ids.length} />}>
        {COPY.ignored}
      </FoldHeader>
      <Collapse id={prefix} open={open} onReveal={() => setOpen(true)} lazy>
        <IgnoredRows {...props} />
      </Collapse>
    </section>
  )
}

function IgnoredRows({ ids, messages, name, locate, reminders }: IgnoredListProps) {
  const prefix = useId()
  const byId = new Map(messages.map(msg => [msg.id, msg]))
  const earlier = ids.find(id => !byId.has(id))
  return (
    <>
      {ids.map(id => {
        const question = byId.get(id)
        if (question?.author.kind !== 'agent') return null
        const previewId = prefix + id
        return (
          <div key={id} className="collab-ignored-row">
            <button type="button" className="collab-select" id={previewId} aria-description={COPY.ask} onClick={() => locate(id)}>
              <strong>
                <VisibleText text={name(question.author.agentId)} />
                <Icon icon={ArrowUpRight} size={12} />
              </strong>
              <IgnoredPreview text={question.text} />
            </button>
            {reminders && (
              <Button
                size="sm"
                variant="ghost"
                aria-describedby={previewId}
                disabled={reminders.busy}
                onClick={() => reminders.restore(id)}>
                {COPY.restore}
              </Button>
            )}
          </div>
        )
      })}
      {earlier && (
        <Button size="sm" variant="ghost" onClick={() => locate(earlier)}>
          {COPY.earlierIgnored}
        </Button>
      )}
    </>
  )
}

export function DecisionBar({
  drafts,
  question,
  from,
  act,
  reply,
  locate,
  reminders,
}: {
  drafts: RoomResponseDrafts
  question: AgentRoomMessage
  from?: string | undefined
  act: (value: ExchangeOrigin) => void
  reply?: SelectReply | undefined
  locate: (id: string) => void
  reminders?: QuestionReminders | undefined
}) {
  return (
    <div className="collab-decision" key={question.id}>
      <Tooltip content={from ? COPY.ask : undefined} describe={false}>
        <button className="collab-select" type="button" aria-label={COPY.ask} onClick={() => locate(question.id)}>
          <Icon icon={CornerDownRight} size={14} />
          {from ? (
            <>
              <strong>
                <VisibleText text={from} />
              </strong>
              {COPY.yourTurn}
            </>
          ) : (
            COPY.ask
          )}
        </button>
      </Tooltip>
      <div className="collab-actions">
        <Button
          size="sm"
          variant="outline"
          disabled={!!reminders?.busy}
          onClick={() => (reply ? reply(question, 'clarify') : act({ kind: 'clarify', question }))}>
          {drafts.get(question.id, 'clarify') ? C.continueAsking : C.clarify}
        </Button>
        <Button
          size="sm"
          variant="primary"
          disabled={!!reminders?.busy}
          aria-description={reply ? QUESTION_COPY.scope : COPY.recorded}
          onClick={() => (reply ? reply(question, 'answer') : act({ kind: 'decision', question }))}>
          {reply
            ? drafts.get(question.id, 'answer')
              ? QUESTION_COPY.resume
              : QUESTION_COPY.reply
            : drafts.get(question.id, 'decision')
              ? C.continueDecision
              : C.decision}
        </Button>
        {reply && (
          <QuestionMenu
            disabled={!!reminders?.busy}
            recordDraft={!!drafts.get(question.id, 'decision')}
            record={() => act({ kind: 'decision', question })}
          />
        )}
        {reminders && (
          <IconButton icon={CloseGlyph} label={COPY.ignore} disabled={reminders.busy} onClick={() => reminders.ignore(question.id)} />
        )}
      </div>
    </div>
  )
}

export function RoomRound({
  ref,
  drafts,
  detail,
  shell,
  canWrite,
  act,
  reply,
  locate,
  onProfile,
  onTask,
  files,
  waiting,
  question,
  chooseQuestion,
  reminders,
  feedback,
}: {
  drafts: RoomResponseDrafts
  detail: AgentRoomDetail
  shell: ShellState
  canWrite: boolean
  act: (value: ExchangeOrigin) => void
  reply?: SelectReply | undefined
  locate: (id: string) => void
  onProfile: (id: string) => void
  onTask?: (msg: AgentRoomMessage) => void
  files: () => void
  ref?: Ref<HTMLDivElement>
  waiting: readonly AgentRoomMessage[]
  question: AgentRoomMessage | undefined
  chooseQuestion: (id: string | undefined) => void
  reminders?: QuestionReminders | undefined
  feedback?: ReactNode
}) {
  const [tab, show] = useState<'round' | 'people' | 'sources'>('round')
  const { room, messages } = detail
  const name = (id: string) => findAgent(shell.snapshot, id)?.name ?? C.other
  const pendingIds = new Set(waiting.map(m => m.id))
  const position = waiting.findIndex(m => m.id === question?.id)
  const earlier = (room.decision?.count ?? 0) - waiting.length
  const asker = question?.author.kind === 'agent' ? findAgent(shell.snapshot, question.author.agentId) : undefined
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
      {feedback}
      <div className="collab-scroll">
        {tab === 'round' && (
          <>
            {room.decision && (
              <section className="collab-cue">
                <div className="collab-line">
                  <div className="collab-person">
                    {asker && <AgentAvatar avatar={asker.avatar} size={24} still />}
                    {question?.author.kind === 'agent' && (
                      <strong>
                        <VisibleText text={name(question.author.agentId)} />
                      </strong>
                    )}
                    <StatusWord tone="waiting">{COPY.pending}</StatusWord>
                  </div>
                  {question && waiting.length > 1 && (
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={COPY.nextQuestion}
                      onClick={() => chooseQuestion(waiting[(position + 1) % waiting.length]?.id)}>
                      {COPY.nextQuestion} · {formatNumber(position + 1)}/{formatNumber(waiting.length)}
                    </Button>
                  )}
                </div>
                {waiting.length > 1 && (
                  <div className="collab-questions" role="group" aria-label={COPY.chooseQuestion}>
                    {waiting.map((item, index) => (
                      <button
                        key={item.id}
                        className="collab-select"
                        type="button"
                        aria-pressed={item.id === question?.id}
                        onClick={() => chooseQuestion(item.id)}>
                        {formatNumber(index + 1)} ·{' '}
                        <VisibleText text={item.author.kind === 'agent' ? name(item.author.agentId) : C.other} />
                      </button>
                    ))}
                  </div>
                )}
                {question ? (
                  <button type="button" className="collab-question" onClick={() => locate(question.id)}>
                    <VisibleText text={question.text} />
                  </button>
                ) : (
                  <Button size="sm" variant="ghost" onClick={() => locate(room.decision!.id)}>
                    {COPY.unavailable}
                  </Button>
                )}
                {question && earlier > 0 && <small>{COPY.otherQuestions(formatNumber(earlier))}</small>}
                {question && canWrite && (
                  <>
                    <p className="collab-detail">{reply ? QUESTION_COPY.scope : COPY.visibility}</p>
                    <DecisionBar reply={reply} drafts={drafts} question={question} act={act} locate={locate} reminders={reminders} />
                  </>
                )}
              </section>
            )}
            {!!detail.ignoredQuestionIds?.length && (
              <IgnoredQuestions
                key={room.id}
                ids={detail.ignoredQuestionIds}
                messages={messages}
                name={name}
                locate={locate}
                reminders={canWrite ? reminders : undefined}
              />
            )}
            {prompt && (
              <div className="collab-block collab-start">
                <div className="collab-line">
                  <h3>
                    {route.length > 0
                      ? COPY.responseCount(route.filter(step => step.msg?.status === 'completed').length, route.length)
                      : COPY.latest}
                  </h3>
                </div>
                {question ? (
                  <button className="collab-select" type="button" onClick={() => locate(prompt.id)}>
                    {COPY.backToPrompt}
                    <Icon icon={ArrowUpRight} size={14} />
                  </button>
                ) : (
                  <button className="collab-quote" type="button" onClick={() => locate(prompt.id)}>
                    <span>
                      <VisibleText text={prompt.text || COPY.attachment} />
                    </span>
                  </button>
                )}
              </div>
            )}
            {!prompt && !replies.length && <p className="collab-detail">{COPY.newRoom}</p>}
            {route.map(({ id, msg }, i) => {
              const agent = findAgent(shell.snapshot, id)
              const source = msg?.triggerMessageId ? messages.find(m => m.id === msg.triggerMessageId) : undefined
              return (
                <div
                  key={msg?.id ?? id}
                  className="collab-step"
                  data-pending={msg && pendingIds.has(msg.id) ? '' : undefined}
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
                        {msg && pendingIds.has(msg.id)
                          ? msg.id === question?.id
                            ? COPY.reviewQuestion
                            : COPY.pending
                          : !msg && plan?.mode === 'answer'
                            ? room.waiting?.some(w => w.messageId === prompt?.id && w.agentId === id)
                              ? COPY.queued
                              : COPY.missing
                            : !msg && (!room.autoRelay || decision || replies.some(r => r.asksPerson))
                              ? COPY.paused
                              : stepLabel(msg)}
                      </span>
                    </div>
                    {source?.author.kind === 'agent' && (
                      <button type="button" className="collab-select" onClick={() => locate(source.id)}>
                        <Icon icon={CornerDownRight} size={14} />
                        <VisibleText text={COPY.preceded(name(source.author.agentId))} />
                      </button>
                    )}
                    {msg?.id !== question?.id && !!msg?.text && msg.status === 'completed' && !pendingIds.has(msg.id) && (
                      <p className="collab-snippet">
                        <VisibleText text={msg.text} />
                      </p>
                    )}
                    {msg && pendingIds.has(msg.id) && msg.id !== question?.id && (
                      <button type="button" className="collab-question-link collab-select" onClick={() => chooseQuestion(msg.id)}>
                        <VisibleText text={msg.text} />
                      </button>
                    )}
                    {msg && (
                      <button type="button" className="collab-select" onClick={() => locate(msg.id)}>
                        {COPY.locate}
                        <Icon icon={ArrowUpRight} size={14} />
                      </button>
                    )}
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
      {canWrite && (!question || tab !== 'round') && (
        <div className="collab-footer">
          {question ? (
            <DecisionBar reply={reply} drafts={drafts} question={question} act={act} locate={locate} reminders={reminders} />
          ) : (
            <>
              {taskSource && onTask && (
                <Button size="sm" variant="outline" onClick={() => onTask(taskSource)}>
                  {COPY.proposal}
                </Button>
              )}
              <Button variant="outline" size="sm" icon={MessageSquarePlus} onClick={() => act({ kind: 'discuss' })}>
                {C.plan}
              </Button>
            </>
          )}
        </div>
      )}
    </div>
  )
}

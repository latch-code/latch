import { useRef, useState } from 'react'
import {
  AGENT_ROOM_LIMITS,
  looksSecret,
  type AgentRoomDetail,
  type AgentRoomMessage,
  type AgentRoomPlan,
  type CustomAgentSummary,
} from '@latch-code/protocol'
import { Button, IconButton, InlineNotice, Menu, MoreGlyph } from '@latch-code/ui'
import { NotebookPen } from 'lucide-react'
import { errorMessage, isUncertain, newRequestId } from '../../core/api.ts'
import { useApi } from '../../core/hostScope.tsx'
import { defineCopy } from '../../core/i18n.ts'
import { useLasting, useMounted } from '../../hooks/useMounted.ts'
import { DropCheck } from '../collaboration/DropCheck.tsx'
import type { CollaborationPending } from '../collaboration/receipt.ts'
import { EXCHANGE_COPY } from '../collaboration/RoomExchange.tsx'
import { matchesRoomPost, postAgentRoomMessage, roomMemberLabel, ROOM_COPY, type roomRecipients } from './roomsModel.ts'

export const QUESTION_COPY = defineCopy(
  {
    reply: '回复',
    resume: '继续回复',
    more: '更多操作',
    actions: '答复操作',
    record: '记入项目决定',
    project: '带回项目',
    cancel: '取消引用',
    answer: (name: string) => '回复 ' + name + '…',
    clarify: (name: string) => '向 ' + name + ' 追问…',
    answerTo: (names: string) => '全室可见 · 由 ' + names + ' 继续',
    ask: (name: string) => '全室可见 · 向 ' + name + ' 追问，保留原问题',
    waiting: (names: string) => names + ' 忙完后继续',
    scope: '全室可见，回复后由提问者继续。也可以 @ 其他成员。',
    local: '请 @ 聊天室内可用的本机成员，或只记录决定。',
    askOne: '追问只能发给一位成员。要请多人继续，请切换到回复。',
    restricted: '请移除可能的密钥或登录信息后再发送。',
    long: '回复过长，请精简后发送。',
    blocked: '请先核对上次操作，再发送回复。',
    unknown: '回复可能已经送达。核对时会使用原请求，不会重复发送。',
    retry: '核对原请求',
    unavailable: '原问题或成员已变化，请取消引用后重新核对。',
    quote: '仅引用，不回答问题',
    occupied: '已有普通草稿或引用。请先取消本次回复，处理原草稿后再引用。',
  },
  {
    reply: 'Reply',
    resume: 'Resume reply',
    more: 'More actions',
    actions: 'Answer actions',
    record: 'Record project decision',
    project: 'Take to project',
    cancel: 'Cancel quote',
    answer: (name: string) => 'Reply to ' + name + '…',
    clarify: (name: string) => 'Ask ' + name + ' a follow-up…',
    answerTo: (names: string) => 'Visible to the room · ' + names + ' will continue',
    ask: (name: string) => 'Visible to the room · Ask ' + name + ' and keep the question open',
    waiting: (names: string) => names + ' will continue when free',
    scope: 'Visible to everyone. The person asking will continue unless you @mention other members.',
    local: 'Mention an available room member on this computer, or record the decision only.',
    askOne: 'Ask one member at a time. Switch to Reply for several members.',
    restricted: 'Remove possible keys or credentials before sending.',
    long: 'Shorten your reply before sending.',
    blocked: 'Check the previous action before replying.',
    unknown: 'This reply may have arrived. Checking uses the original request to avoid duplicates.',
    retry: 'Check original',
    unavailable: 'The question or members changed. Cancel the quote and review the room.',
    quote: 'Quote without answering',
    occupied: 'There’s already a draft or quote. Cancel this reply and finish that draft before quoting.',
  },
)

export type ReplyMode = 'answer' | 'clarify'
export type SelectReply = (question: AgentRoomMessage, mode: ReplyMode) => void

export interface QuestionReply {
  question: AgentRoomMessage
  mode: ReplyMode
  valid: boolean
  draft: string
  audience: string[]
  workspaceId: string | null
  ledger: CollaborationPending
  recordDraft: boolean
  hasOrdinaryQuote?: boolean
  change: (text: string, next: ReplyMode | 'record' | 'quote' | 'cancel') => void
  sent: () => void
}

export function QuestionMenu({
  disabled,
  recordDraft,
  record,
  quote,
}: {
  disabled: boolean
  recordDraft: boolean
  record: () => void
  quote?: () => void
}) {
  return (
    <Menu
      label={QUESTION_COPY.more}
      side="top"
      align="end"
      trigger={props => <IconButton {...props} size="sm" label={QUESTION_COPY.more} icon={MoreGlyph} disabled={disabled} />}
      sections={() => [
        {
          id: 'answer',
          items: [
            {
              id: 'record',
              icon: NotebookPen,
              label: recordDraft ? EXCHANGE_COPY.continueDecision : EXCHANGE_COPY.answer,
              onSelect: record,
            },
            ...(quote ? [{ id: 'quote', label: QUESTION_COPY.quote, onSelect: quote }] : []),
          ],
        },
      ]}
    />
  )
}

/** Only explicit @s replace the asker. Never fall back to the room's default, even on a stale quote. */
export function questionAddress(
  reply: QuestionReply,
  recipients: ReturnType<typeof roomRecipients>,
  agents: readonly CustomAgentSummary[],
  draft: string,
  speaking: string,
) {
  const { question, mode, audience, workspaceId } = reply
  if (!reply.valid || question.author.kind !== 'agent' || !audience.includes(question.author.agentId))
    return { problem: QUESTION_COPY.unavailable }
  if (looksSecret(draft)) return { problem: QUESTION_COPY.restricted }
  if (draft.trim().length > AGENT_ROOM_LIMITS.messageChars) return { problem: QUESTION_COPY.long }
  if (recipients.ambiguous) return { problem: ROOM_COPY.ambiguousAddress(recipients.ambiguous) }
  if (recipients.unknown) return { problem: ROOM_COPY.unknownAddress(recipients.unknown) }
  const responders = recipients.targets.length ? recipients.targets : [question.author.agentId]
  if (mode === 'clarify' && responders.length !== 1) return { problem: QUESTION_COPY.askOne }
  const names: string[] = []
  const busy: string[] = []
  const active = new Set(speaking.split(','))
  for (const id of responders) {
    const member = agents.find(a => a.id === id)
    if (!member?.available || member.workComputer || !audience.includes(id)) return { problem: QUESTION_COPY.local }
    const name = roomMemberLabel(member, agents)
    names.push(name)
    if (active.has(id)) busy.push(name)
  }
  const plan: AgentRoomPlan = { mode, audience, workspaceId, responders }
  return {
    plan,
    line: mode === 'answer' ? QUESTION_COPY.answerTo(names.join('、')) : QUESTION_COPY.ask(names[0]),
    waits: busy.length && mode === 'answer' ? QUESTION_COPY.waiting(busy.join('、')) : undefined,
  }
}

type Request = { requestId: string; text: string; plan: AgentRoomPlan; replyToId: string }

/** Keep the composer locked to the same question until a verified echo or explicit abandonment. */
export function useQuestionWrite(
  roomId: string,
  reply: QuestionReply | undefined,
  canWrite: boolean,
  update: (detail: AgentRoomDetail) => void,
  refresh: () => void,
  warn: (message: string) => void,
) {
  const api = useApi()
  const mounted = useMounted()
  const [busy, setBusy] = useState(false)
  const [held, hold] = useState<Request>()
  const request = useRef<Request | undefined>(undefined)
  const running = useRef<Request | undefined>(undefined)
  const ledger = reply?.ledger
  useLasting(() => {
    setBusy(false)
    hold(undefined)
    return () => {
      // Leave only the receipt with the shell. Another draft must never retry this request.
      if (request.current) ledger?.release(request.current.requestId)
      request.current = undefined
      running.current = undefined
    }
  }, [ledger, roomId, reply?.question.id, reply?.mode])
  const finish = () => {
    if (request.current) ledger?.finish(request.current.requestId)
    request.current = undefined
    hold(undefined)
  }
  const send = async (text: string, plan: AgentRoomPlan) => {
    if (!reply || !ledger || !canWrite || running.current || !text.trim()) return
    const retry = request.current
    const post = retry ?? { requestId: newRequestId(), text: text.trim(), replyToId: reply.question.id, plan }
    if (!retry && !ledger.begin({ kind: 'post', roomId, mode: post.plan.mode, replyToId: post.replyToId, requestId: post.requestId })) {
      warn(QUESTION_COPY.blocked)
      return
    }
    request.current = post
    running.current = post
    setBusy(true)
    try {
      const result = await postAgentRoomMessage(api, roomId, post)
      if (!mounted.current || request.current !== post) return
      if (result?.room?.room?.id !== roomId || !matchesRoomPost(result.message, post)) {
        hold(post)
        return
      }
      finish()
      update(result.room)
      reply.sent()
      refresh()
    } catch (error) {
      if (!mounted.current || request.current !== post) return
      if (retry || isUncertain(error)) hold(post)
      else {
        finish()
        warn(errorMessage(error))
        refresh()
      }
    } finally {
      if (running.current === post) {
        running.current = undefined
        if (mounted.current) setBusy(false)
      }
    }
  }
  const notice = held && (
    <InlineNotice
      tone="warn"
      title={QUESTION_COPY.unknown}
      action={
        <div className="agent-room-unknown-actions">
          <Button size="xs" variant="primary" disabled={busy || !canWrite} onClick={() => void send(held.text, held.plan)}>
            {QUESTION_COPY.retry}
          </Button>
          <DropCheck busy={busy} forget={finish} />
        </div>
      }
    />
  )
  return { locked: busy || !!held, send, notice }
}

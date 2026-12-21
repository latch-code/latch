import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { parsePluginReplyFence, type AppSnapshot, type Message, type PluginReplySummary, type PluginReplyView } from '@latch-code/protocol'
import { Button, ChevronRightGlyph, Skeleton, StatusWord } from '@latch-code/ui'
import { VisibleText } from '../components/VisibleText.tsx'
import { defineCopy } from '../core/i18n.ts'
import { decidedLine } from './conversationSource.ts'
import { useTranscriptSourceReply } from './useAgentData.ts'

const COPY = defineCopy(
  {
    source: '飞书来信',
    private: '飞书私聊',
    group: '飞书群',
    preview: '原消息摘要',
    original: '查看原始输入',
    loading: '正在读取来信…',
    reload: '重新读取来信',
    draft: '起草回复',
    review: '审阅回复',
    details: '发送详情',
    check: '核对发送状态',
    internal: 'Agent 工作记录',
    status: {
      available: '尚未回复',
      draft: '待审阅',
      sending: '正在发送到飞书',
      sent: '已发送到飞书',
      unknown: '飞书发送结果未知',
      unavailable: '无法发送到飞书',
      rejected: '已拒绝',
      expired: '回复已过期',
    },
  },
  {
    source: 'Lark message',
    private: 'Lark direct message',
    group: 'Lark group',
    preview: 'Message excerpt',
    original: 'Show original input',
    loading: 'Loading message…',
    reload: 'Reload message',
    draft: 'Draft reply',
    review: 'Review reply',
    details: 'Delivery details',
    check: 'Check delivery',
    internal: 'Agent work',
    status: {
      available: 'No reply yet',
      draft: 'Awaiting review',
      sending: 'Sending to Lark',
      sent: 'Sent to Lark',
      unknown: 'Lark delivery unknown',
      unavailable: 'Could not send to Lark',
      rejected: 'Rejected',
      expired: 'Reply expired',
    },
  },
)

interface FeishuTurn {
  pending?: boolean
  incoming?: string | undefined
  byline: ReactNode
  original: boolean
  outgoing?: string | undefined
  markdown: boolean
  delivery: ReactNode
}
const FeishuTurnContext = createContext<FeishuTurn | undefined>(undefined)
export const useFeishuTurn = () => useContext(FeishuTurnContext)

/** Only used to remove the transport wrapper in a private transcript. Delivery always uses the Host's recorded text. */
export function feishuDraftText(text: string): string {
  return parsePluginReplyFence(text) ?? text
}

/** The final model message may be an earlier version of the draft a person edited before it was sent. */
export function feishuAnswerAnchor(replies: readonly Message[], recordedText: string | undefined) {
  if (recordedText === undefined) return undefined
  const answer = replies.findLast(message => message.role === 'assistant')
  if (
    !answer
    || answer.imported
    || answer.interrupted
    || answer.clipped?.includes('text')
    || (answer.state && answer.state !== 'completed')
    || answer.codexPhase === 'commentary'
    || answer.codexPhase === 'partial_answer'
    || answer.codexPhase === 'unconfirmed'
  )
    return undefined
  return answer.text.trim() === recordedText.trim() || feishuDraftText(answer.text) !== answer.text ? answer : undefined
}

export function FeishuIncoming({ source, message, children }: { source: FeishuTurn; message: Message; children: ReactNode }) {
  const [showOriginal, setShowOriginal] = useState(false)
  return (
    <div className="source-chat-incoming">
      {source.byline}
      {source.incoming === undefined ? <div className="message-user" data-message-id={message.id} /> : children}
      {source.original && (
        <details className="source-chat-original" onToggle={event => setShowOriginal(event.currentTarget.open)}>
          <summary>{COPY.original}</summary>
          {showOriginal && (
            <p>
              <VisibleText text={message.text} />
            </p>
          )}
        </details>
      )}
    </div>
  )
}

/** While a topic's reply index is unavailable, keep approval cards live without displaying transport envelopes. */
export function AwaitingSourceTurn({ children }: { children: ReactNode }) {
  return (
    <FeishuTurnContext.Provider
      value={{ pending: true, byline: <Skeleton width="42%" />, original: false, markdown: false, delivery: null }}>
      {children}
    </FeishuTurnContext.Provider>
  )
}

export function FeishuInternalAnswer({ children }: { children: ReactNode }) {
  const [expanded, setExpanded] = useState(false)
  if (useFeishuTurn()?.pending) return null
  return (
    <details className="source-chat-local" onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary>{COPY.internal}</summary>
      {expanded && children}
    </details>
  )
}

// Prefetching near the viewport is not evidence that the reader saw this message.
function observeIncoming(incoming: Element | null | undefined, onVisible: () => void) {
  if (!incoming || typeof IntersectionObserver !== 'function') return
  const observer = new IntersectionObserver(entries => {
    if (entries.some(entry => entry.isIntersecting) && !incoming.closest('[inert]')) {
      observer.disconnect()
      onVisible()
    }
  })
  observer.observe(incoming)
  return () => observer.disconnect()
}

/** A receive-only turn has no reply record. Watch its mounted user row, never the preceding receipt. */
export function ObserveSourceInput({ messageId, onVisible }: { messageId: string; onVisible: () => void }) {
  useEffect(() => {
    const row = document.querySelector('.transcript .message-user[data-message-id="' + CSS.escape(messageId) + '"]')
    return observeIncoming(row, onVisible)
  }, [messageId, onVisible])
  return null
}

/** Only mounted turns fetch private message bodies. The topic index stays bounded even with long edited replies. */
export function FeishuConversationTurn({
  device,
  row,
  onVisible,
  open,
  children,
}: {
  device: AppSnapshot['device']
  row: PluginReplySummary
  onVisible?: (() => void) | undefined
  open(): void
  children?: ReactNode
}) {
  const label = useRef<HTMLDivElement>(null)
  const [seen, setSeen] = useState(() => typeof IntersectionObserver !== 'function')
  useEffect(() => {
    const element = label.current
    if (!element || seen) return
    // Find can mount the entire history. Only the messages near the reader need their private bodies.
    const observer = new IntersectionObserver(
      entries => {
        if (entries.some(entry => entry.isIntersecting)) setSeen(true)
      },
      { rootMargin: '360px 0px' },
    )
    observer.observe(element)
    return () => observer.disconnect()
  }, [seen])
  const { read, reload } = useTranscriptSourceReply(device, row, seen)
  const fetched = 'value' in read ? read.value?.reply : undefined
  const reply =
    fetched?.id === row.id
    && fetched.sessionId === row.sessionId
    && fetched.turnRequestId === row.turnRequestId
    && fetched.pluginId === 'lark'
      ? fetched
      : undefined
  const chat = reply?.chat
  const body = chat?.body ?? reply?.message
  // Once a newer revision is known, an earlier body must never appear beside its delivery confirmation.
  const current = reply && reply.revision >= row.revision ? reply : undefined
  useEffect(() => {
    if (current && read.state === 'ready' && onVisible) return observeIncoming(label.current?.parentElement, onVisible)
  }, [current, read.state, onVisible])
  const status = current && current.revision > row.revision ? current.status : row.status
  const tone =
    status === 'sent'
      ? 'done'
      : status === 'sending'
        ? 'running'
        : status === 'draft' || status === 'unknown'
          ? 'warn'
          : status === 'unavailable'
            ? 'failed'
            : 'neutral'
  const channel =
    chat?.kind === 'private' || (!chat && reply?.policy?.audience === 'private')
      ? COPY.private
      : chat?.kind === 'group' || (!chat && reply?.policy?.audience === 'group-mention')
        ? COPY.group
        : COPY.source
  const action =
    status === 'available' && device.scopes.includes('run')
      ? COPY.draft
      : status === 'draft'
        ? COPY.review
        : status === 'unknown'
          ? COPY.check
          : undefined
  const byline = (
    <div ref={label} className="source-chat-byline">
      {chat?.sender && (
        <strong>
          <VisibleText text={chat.sender} />
        </strong>
      )}
      <span>{channel}</span>
      {chat?.title && chat.title !== chat.sender && (
        <span>
          <VisibleText text={chat.title} />
        </span>
      )}
      {reply && (!chat || chat.truncated) && <span>{COPY.preview}</span>}
      {!reply && read.state === 'loading' && <span role="status">{COPY.loading}</span>}
      {(read.state === 'failed' || read.state === 'missing') && (
        <Button size="xs" variant="ghost" onClick={reload}>
          {COPY.reload}
        </Button>
      )}
    </div>
  )
  const deliveryState = <StatusWord tone={tone}>{COPY.status[status]}</StatusWord>
  const delivery = (
    <div className="source-chat-delivery" data-source-reply={row.id}>
      {/* A question of this turn that was answered in the conversation itself: who chose, where and what. */}
      {reply?.decided?.map(item => (
        <span key={item.at} className="source-chat-decided">
          <VisibleText text={decidedLine('lark', item)} />
        </span>
      ))}
      {!action ? (
        <Button size="xs" variant="ghost" title={COPY.details} aria-label={`${COPY.status[status]} · ${COPY.details}`} onClick={open}>
          {deliveryState}
          <ChevronRightGlyph size={12} />
        </Button>
      ) : (
        <>
          {deliveryState}
          <Button size="xs" variant={status === 'draft' ? 'outline' : 'ghost'} onClick={open}>
            {action}
          </Button>
        </>
      )}
    </div>
  )
  return (
    <FeishuTurnContext.Provider
      value={{
        incoming: body,
        byline,
        pending: read.state !== 'ready' && read.state !== 'failed',
        original: read.state === 'failed' || (!!current && (!chat || !!chat.truncated)),
        outgoing: current?.text,
        markdown: status === 'sent' && current?.status === 'sent' && !!current.receipt && current.format === 'markdown',
        delivery,
      }}>
      {children}
    </FeishuTurnContext.Provider>
  )
}

export function feishuReviewCopy(row: PluginReplyView) {
  return row.pluginId === 'lark' && row.status !== 'available' && row.status !== 'draft' ? COPY.details : undefined
}

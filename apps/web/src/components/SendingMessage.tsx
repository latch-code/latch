import { useEffect, useState } from 'react'
import { Count, Spinner } from '@latch-code/ui'
import type { SendingMessage as SendingView } from '../core/sendingMessage.ts'
import { useApi } from '../core/hostScope.tsx'
import { defineCopy } from '../core/i18n.ts'
import { peekLocalAttachmentRefs } from '../preview/mediaCache.ts'
import { MessageRow, SpeakerLine, type Speaker } from './MessageRow.tsx'

const COPY = defineCopy(
  {
    attachments: (count: number) => (
      <>
        已添加 <Count value={count} /> 个附件
      </>
    ),
    unknown: '未确认送达 · 在输入框重试或放弃这次提交',
    sending: '发送中…',
    worktree: '正在准备工作树…',
    preparing: '在准备',
  },
  {
    attachments: (count: number) => (
      <>
        Added <Count value={count} /> {count === 1 ? 'attachment' : 'attachments'}
      </>
    ),
    unknown: 'Delivery unconfirmed · Retry or discard from the input box',
    sending: 'Sending…',
    worktree: 'Preparing worktree…',
    preparing: 'Getting ready',
  },
)

const paintedRequests = new Set<string>()
function markSendingBubblePainted(requestId: string): void {
  paintedRequests.add(requestId)
  while (paintedRequests.size > 16) paintedRequests.delete(paintedRequests.values().next().value!)
}
/** True once `SendingMessage` stayed on screen through at least one animation frame for this request. */
export function wasSendingBubblePainted(requestId: string): boolean {
  return paintedRequests.has(requestId)
}

/** The text is immediate; the quiet delivery label waits 500ms to avoid flicker on a fast acknowledgement. */
export function SendingMessage({
  view,
  showUnknown = true,
  speaker,
}: {
  view: SendingView
  showUnknown?: boolean
  /** When starting a personal Agent's turn, show the calm in-message reply loading state right under the bubble. */
  speaker?: Speaker | undefined
}) {
  const api = useApi()
  const [slow, setSlow] = useState(false)
  useEffect(() => {
    setSlow(false)
    const timer = setTimeout(() => setSlow(true), Math.max(0, 500 - (Date.now() - view.startedAt)))
    return () => clearTimeout(timer)
  }, [view.startedAt])
  const shownAttachments = view.attachments?.length ? view.attachments : peekLocalAttachmentRefs(api, view.submission.attachmentIds)
  const totalAttachments = view.submission.attachmentIds?.length ?? shownAttachments.length
  const unshownAttachments = Math.max(0, totalAttachments - shownAttachments.length)
  const showMessage = Boolean(view.submission.prompt) || shownAttachments.length > 0
  const showReplyLoading = speaker !== undefined && (view.state === 'sending' || view.state === 'accepted')
  return (
    <div
      className="sending-message"
      data-pending-request-id={view.submission.requestId}
      onAnimationStart={event => {
        if (event.animationName === 'message-rise') markSendingBubblePainted(view.submission.requestId)
      }}>
      {showMessage && (
        <MessageRow
          message={{
            id: `pending:${view.submission.requestId}`,
            requestId: view.submission.requestId,
            role: 'user',
            text: view.submission.prompt,
            ...(shownAttachments.length ? { attachments: shownAttachments } : {}),
            ...(view.submission.fileRefs?.length ? { fileRefs: view.submission.fileRefs } : {}),
          }}
          arrived={view.state === 'sending'}
        />
      )}
      {unshownAttachments > 0 && <p className="sending-attachments">{COPY.attachments(unshownAttachments)}</p>}
      {((view.state === 'unknown' && showUnknown) || (!showReplyLoading && view.state === 'sending' && slow)) && (
        <div className="sending-message-status" data-state={view.state} role="status">
          {view.state === 'unknown' ? COPY.unknown : view.submission.worktree ? COPY.worktree : COPY.sending}
        </div>
      )}
      {showReplyLoading && (
        <div className="turn-reply sending-message-reply">
          <SpeakerLine speaker={speaker} />
          <div className="thinking-line" role="status">
            <Spinner size={12} />
            <span>{COPY.preparing}</span>
          </div>
        </div>
      )}
    </div>
  )
}

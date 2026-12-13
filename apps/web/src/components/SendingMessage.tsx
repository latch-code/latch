import { useEffect, useState } from 'react'
import { Count } from '@latch-code/ui'
import type { SendingMessage as SendingView } from '../core/sendingMessage.ts'
import { defineCopy } from '../core/i18n.ts'
import { peekLocalAttachmentRefs } from '../preview/mediaCache.ts'
import { MessageRow } from './MessageRow.tsx'

const COPY = defineCopy(
  {
    attachments: (count: number) => (
      <>
        已添加 <Count value={count} /> 个附件
      </>
    ),
    unknown: '未确认送达 · 在输入框重试或放弃这次提交',
    sending: '发送中…',
  },
  {
    attachments: (count: number) => (
      <>
        Added <Count value={count} /> {count === 1 ? 'attachment' : 'attachments'}
      </>
    ),
    unknown: 'Delivery unconfirmed · Retry or discard from the input box',
    sending: 'Sending…',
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
export function SendingMessage({ view, showUnknown = true }: { view: SendingView; showUnknown?: boolean }) {
  const [slow, setSlow] = useState(false)
  useEffect(() => {
    setSlow(false)
    const timer = setTimeout(() => setSlow(true), Math.max(0, 500 - (Date.now() - view.startedAt)))
    return () => clearTimeout(timer)
  }, [view.startedAt])
  const shownAttachments = view.attachments?.length ? view.attachments : peekLocalAttachmentRefs(view.submission.attachmentIds)
  const totalAttachments = view.submission.attachmentIds?.length ?? shownAttachments.length
  const unshownAttachments = Math.max(0, totalAttachments - shownAttachments.length)
  const showMessage = Boolean(view.submission.prompt) || shownAttachments.length > 0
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
          }}
          arrived={view.state === 'sending'}
        />
      )}
      {unshownAttachments > 0 && <p className="sending-attachments">{COPY.attachments(unshownAttachments)}</p>}
      {((view.state === 'unknown' && showUnknown) || (view.state === 'sending' && slow)) && (
        <div className="sending-message-status" data-state={view.state} role="status">
          {view.state === 'unknown' ? COPY.unknown : COPY.sending}
        </div>
      )}
    </div>
  )
}

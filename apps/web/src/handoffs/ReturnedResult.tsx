import { TextQuote } from 'lucide-react'
import type { Handoff } from '@latch-code/protocol'
import { Button, ICON_STROKE, EnterGlyph, FileGlyph, LockGlyph, MessageGlyph, StatusWord } from '@latch-code/ui'
import { MessageContent } from '../MessageContent.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import { evidenceRow } from './model.ts'
import { defineCopy } from '../core/i18n.ts'
import { DeliveryDraft, type DeliveryAccess } from './DeliveryDraft.tsx'

const COPY = defineCopy(
  {
    result: '交回的结果',
    delivery: '交付',
    removed: '内容已随会话删除',
    withheld: '无权查看',
    evidence: '证据',
    openCode: '打开代码会话',
    insert: '带入输入框',
  },
  {
    result: 'Returned result',
    delivery: 'Delivery',
    removed: 'Content deleted with the session',
    withheld: 'Unavailable to this device',
    evidence: 'Evidence',
    openCode: 'Open code session',
    insert: 'Add to composer',
  },
)

/**
 * 交回的结果 in the source's timeline, built from the handoff record, never a message: the summary, each piece of evidence
 * as a link (or 无权查看 when this reader may not read it), and 带入输入框, which only puts the summary in the draft. A
 * person's handoff stops here; the result of a Code session an Agent dispatched also reaches that Agent from the Host,
 * as a turn in this chat or with the person's next message here, so nobody needs to carry it over. `agentDelivery` says
 * on the card which of those happened, in the words the Agent's home uses, with the reason when the result still waits.
 */
export function ReturnedResult({
  handoff,
  targetTitle,
  onOpenTarget,
  onOpenFile,
  onOpenMessage,
  onQuote,
  delivery,
  agentDelivery,
}: {
  handoff: Handoff
  targetTitle?: string | undefined
  onOpenTarget?: (() => void) | undefined
  onOpenFile?: ((file: { root: string; path: string }) => void) | undefined
  onOpenMessage?: ((messageId: string) => void) | undefined
  /** Absent when this device may not write here now. */
  onQuote?: ((summary: string) => void) | undefined
  /** Absent when this device may not run the target session's delivery: the Agent's draft is then only shown. */
  delivery?: DeliveryAccess | undefined
  /** Whether the Agent that dispatched the session has this result (`agentDeliveryWords`); absent for a person's handoff. */
  agentDelivery?: { word: string; tone: 'running' | 'warn' | 'done' | 'failed'; reason?: string } | undefined
}) {
  const result = handoff.result
  const draft = !handoff.contentRemoved && handoff.targetSessionId ? handoff.deliveryDraft : undefined
  const title = result || handoff.contentRemoved ? COPY.result : COPY.delivery
  const actions = (
    <>
      {onOpenTarget && (
        <Button size="xs" variant="ghost" onClick={onOpenTarget}>
          {COPY.openCode}
        </Button>
      )}
      {onQuote && result?.summary && !handoff.contentRemoved && (
        <Button size="xs" icon={TextQuote} onClick={() => onQuote(result.summary!)}>
          {COPY.insert}
        </Button>
      )}
    </>
  )
  return (
    <section className="handoff-result" role="group" aria-label={title} data-handoff-id={handoff.id}>
      <header className="handoff-result-head">
        <EnterGlyph size={14} nonScalingStroke strokeWidth={ICON_STROKE[14]} aria-hidden="true" />
        <strong>{title}</strong>
        {targetTitle && (
          <span className="handoff-muted">
            <VisibleText text={targetTitle} />
          </span>
        )}
        {agentDelivery && (
          <StatusWord className="handoff-result-delivery" tone={agentDelivery.tone} title={agentDelivery.reason}>
            {agentDelivery.word}
          </StatusWord>
        )}
      </header>
      {agentDelivery?.reason && <p className="handoff-result-reason">{agentDelivery.reason}</p>}
      <div className="handoff-result-body">
        {handoff.contentRemoved ? (
          <p className="handoff-muted">{COPY.removed}</p>
        ) : !result ? null : result.summaryWithheld ? (
          <p className="handoff-withheld">
            <LockGlyph size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} aria-hidden="true" />
            {COPY.withheld}
          </p>
        ) : (
          <div className="message-text">
            <MessageContent text={result.summary ?? ''} />
          </div>
        )}
        {result && !handoff.contentRemoved && result.evidence.length > 0 && (
          <ul className="handoff-evidence-list" aria-label={COPY.evidence}>
            {result.evidence.map((item, index) => {
              const row = evidenceRow(item)
              if (row.kind === 'withheld' || item.kind === 'withheld')
                return (
                  <li key={index} className="handoff-withheld">
                    <LockGlyph size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} aria-hidden="true" />
                    {COPY.withheld}
                  </li>
                )
              const Glyph = item.kind === 'file' ? FileGlyph : MessageGlyph
              const open =
                item.kind === 'file' ? onOpenFile && (() => onOpenFile(item.file)) : onOpenMessage && (() => onOpenMessage(item.messageId))
              return (
                <li key={index}>
                  <Glyph size={14} nonScalingStroke strokeWidth={ICON_STROKE[14]} aria-hidden="true" />
                  {open ? (
                    <button type="button" className={item.kind === 'file' ? 'handoff-link is-mono' : 'handoff-link'} onClick={open}>
                      <VisibleText text={row.label} />
                    </button>
                  ) : (
                    <span className={item.kind === 'file' ? 'is-mono' : undefined}>
                      <VisibleText text={row.label} />
                    </span>
                  )}
                </li>
              )
            })}
          </ul>
        )}
        {draft && handoff.targetSessionId ? (
          // A newer draft replaces texts nobody edited; edited ones stay, and the newer one is offered beside them.
          <DeliveryDraft sessionId={handoff.targetSessionId} draft={draft} access={delivery} actions={actions} heading={!!result} />
        ) : (
          <div className="handoff-result-actions">{actions}</div>
        )}
      </div>
    </section>
  )
}

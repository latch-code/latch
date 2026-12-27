import { TextQuote } from 'lucide-react'
import { handoffAcceptanceLine, type Handoff } from '@latch-code/protocol'
import { Button, ICON_STROKE, EnterGlyph, FileGlyph, LockGlyph, MessageGlyph, StatusWord } from '@latch-code/ui'
import { MessageContent } from '../MessageContent.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import { evidenceRow } from './model.ts'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'
import { absoluteTime, messageTime } from '../format.ts'
import { DeliveryDraft, type DeliveryAccess } from './DeliveryDraft.tsx'

const COPY = defineCopy(
  {
    result: '交回的结果',
    reply: '代码会话回复',
    delivery: '交付',
    removed: '内容已随会话删除',
    withheld: '无权查看',
    evidence: '证据',
    acceptance: '核对验收标准',
    summaryOnly: '本次只约定交回摘要。',
    missing: '这次没有附上证据。',
    files: (n: number) => `${formatNumber(n)} 个文件`,
    messages: (n: number) => `${formatNumber(n)} 条消息`,
    message: (n: number) => `代码会话消息 ${formatNumber(n)}`,
    returnedAt: (at: string) => `${at} 交回`,
    openCode: '打开代码会话',
    insert: '带入输入框',
  },
  {
    result: 'Returned result',
    reply: 'Code session reply',
    delivery: 'Delivery',
    removed: 'Content deleted with the session',
    withheld: 'Unavailable to this device',
    evidence: 'Evidence',
    acceptance: 'Review acceptance criteria',
    summaryOnly: 'Only a summary was requested.',
    missing: 'No evidence was attached.',
    files: (n: number) => plural(n, { one: '{n} file', other: '{n} files' }),
    messages: (n: number) => plural(n, { one: '{n} message', other: '{n} messages' }),
    message: (n: number) => `Code session message ${formatNumber(n)}`,
    returnedAt: (at: string) => `Returned ${at}`,
    openCode: 'Open code session',
    insert: 'Add to composer',
  },
)

// A person can return first, even on an automatic handoff. Never infer authorship from the words or action type.
function Summary({ handoff, review }: { handoff: Handoff; review: boolean }) {
  const { result, acceptance, locale } = handoff
  const summary = result?.summary ?? ''
  const boundary = summary.indexOf('\n\n')
  if (!review || !result?.byHost || boundary < 1) return <MessageContent text={summary} />
  const [status = '', ...facts] = summary.slice(0, boundary).split('\n')
  // Only remove an exact repeat of the separately displayed contract, never any part of the reply.
  if (acceptance && facts[0] === handoffAcceptanceLine(locale, acceptance.replace(/\s+/gu, ' ').trim())) facts.shift()
  return (
    <>
      <div className="agent-return-facts">
        <strong>
          <VisibleText text={status} />
        </strong>
        {!!facts.length && (
          <span>
            <VisibleText text={facts.join('\n')} />
          </span>
        )}
      </div>
      <div className="agent-return-author">{COPY.reply}</div>
      <MessageContent text={summary.slice(boundary + 2)} />
    </>
  )
}

type EvidenceActions = {
  revealAcceptance?: boolean | undefined
  onOpenFile?: ((file: { root: string; path: string }) => void) | undefined
  onOpenMessage?: ((messageId: string) => void) | undefined
}

// The Host does not assign evidence to criteria or report per-criterion verdicts. Keep the contract verbatim.
function ReviewSources({ handoff, onOpenFile, onOpenMessage, revealAcceptance }: EvidenceActions & { handoff: Handoff }) {
  const { result, acceptance, contentRemoved, returnScope } = handoff
  if (!result || contentRemoved || result.summaryWithheld || (!acceptance && !result.evidence.length)) return null
  const at = Date.parse(result.at)
  const evidence = result.evidence
  const files = evidence.filter(item => item.kind === 'file').length
  const messages = evidence.filter(item => item.kind === 'message').length
  let messageNumber = 0
  return (
    <div className="handoff-review-sources">
      {acceptance && (
        <details open={(!handoff.autoReturn || revealAcceptance) && acceptance.length <= 160}>
          <summary>{COPY.acceptance}</summary>
          <p>
            <VisibleText text={acceptance} />
          </p>
        </details>
      )}
      <div className="handoff-evidence-meta">
        {evidence.length > 0 ? (
          <>
            <strong>{COPY.evidence}</strong>
            {files > 0 && <span>{COPY.files(files)}</span>}
            {messages > 0 && <span>{COPY.messages(messages)}</span>}
          </>
        ) : (
          <span>{returnScope === 'summary' ? COPY.summaryOnly : COPY.missing}</span>
        )}
        {Number.isFinite(at) && (
          <time dateTime={result.at} title={absoluteTime(at)}>
            {COPY.returnedAt(messageTime(at, Date.now()))}
          </time>
        )}
      </div>
      {evidence.length > 0 && (
        <ul className="handoff-evidence-list" aria-label={COPY.evidence}>
          {evidence.map((item, index) => {
            if (item.kind === 'withheld')
              return (
                <li key={index} className="handoff-withheld">
                  <LockGlyph size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} aria-hidden="true" />
                  {COPY.withheld}
                </li>
              )
            const Glyph = item.kind === 'file' ? FileGlyph : MessageGlyph
            const open =
              item.kind === 'file' ? onOpenFile && (() => onOpenFile(item.file)) : onOpenMessage && (() => onOpenMessage(item.messageId))
            const label = item.kind === 'message' && messages > 1 ? COPY.message(++messageNumber) : evidenceRow(item).label
            return (
              <li key={index}>
                <Glyph size={14} nonScalingStroke strokeWidth={ICON_STROKE[14]} aria-hidden="true" />
                {open ? (
                  <button type="button" className={item.kind === 'file' ? 'handoff-link is-mono' : 'handoff-link'} onClick={open}>
                    <VisibleText text={label} />
                  </button>
                ) : (
                  <span className={item.kind === 'file' ? 'is-mono' : undefined}>
                    <VisibleText text={label} />
                  </span>
                )}
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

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
  revealAcceptance,
  onQuote,
  delivery,
  agentDelivery,
}: EvidenceActions & {
  handoff: Handoff
  targetTitle?: string | undefined
  onOpenTarget?: (() => void) | undefined
  /** Absent when this device may not write here now. */
  onQuote?: ((summary: string) => void) | undefined
  /** Absent when this device may not run the target session's delivery: the Agent's draft is then only shown. */
  delivery?: DeliveryAccess | undefined
  /** Whether the Agent that dispatched the session has this result (`agentDeliveryWords`); absent for a person's handoff. */
  agentDelivery?: { word: string; tone: 'running' | 'warn' | 'done' | 'failed'; reason?: string } | undefined
}) {
  const result = handoff.contentRemoved ? undefined : handoff.result
  const draft = !handoff.contentRemoved && handoff.targetSessionId ? handoff.deliveryDraft : undefined
  const title = result || handoff.contentRemoved ? COPY.result : COPY.delivery
  const actions = (
    <>
      {onOpenTarget && (
        <Button size="xs" variant="ghost" onClick={onOpenTarget}>
          {COPY.openCode}
        </Button>
      )}
      {onQuote && result?.summary && !result.summaryWithheld && (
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
            <Summary handoff={handoff} review={!!revealAcceptance} />
          </div>
        )}
        <ReviewSources handoff={handoff} onOpenFile={onOpenFile} onOpenMessage={onOpenMessage} revealAcceptance={revealAcceptance} />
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

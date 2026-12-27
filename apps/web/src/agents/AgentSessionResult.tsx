import { useEffect, useId, useRef, useState } from 'react'
import type { Handoff, HandoffSummary } from '@latch-code/protocol'
import { Button, ChevronDownGlyph, ChevronUpGlyph, CodeGlyph, Icon, InlineNotice, Loading } from '@latch-code/ui'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import type { AgentCodeSession } from './agentIndex.ts'
import { whenWords } from './scheduleModel.ts'
import { UnaskedWord } from './UnaskedMark.tsx'
import { errorMessage } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { defineCopy } from '../core/i18n.ts'
import { ReturnedResult } from '../handoffs/ReturnedResult.tsx'

const COPY = defineCopy(
  {
    loading: '正在读取结果',
    changed: '交接记录已更新，请重新读取。',
    retry: '重新读取',
    returned: '最近交回',
    code: '代码会话',
    review: '核对结果',
    close: '收起结果',
  },
  {
    loading: 'Loading result',
    changed: 'The handoff changed. Reload the result.',
    retry: 'Reload',
    returned: 'Last return',
    code: 'Code session',
    review: 'Review result',
    close: 'Hide result',
  },
)

/** Mounted for one expanded, authorized handoff revision. A later read must agree with the row before it can show any text. */
export function AgentSessionResult({
  summary,
  onRefresh,
  onOpenMessage,
  onOpenTarget,
}: {
  summary: HandoffSummary
  onOpenTarget?: () => void
  onRefresh: () => void
  onOpenMessage: (messageId: string) => void
}) {
  const api = useApi()
  const [attempt, setAttempt] = useState(0)
  const [read, setRead] = useState<{ handoff: Handoff } | { error: unknown }>()
  useEffect(() => {
    const controller = new AbortController()
    void api<Handoff>(`handoffs/${encodeURIComponent(summary.id)}`, { signal: controller.signal }).then(
      handoff => {
        if (!controller.signal.aborted) setRead({ handoff })
      },
      (error: unknown) => {
        if (!controller.signal.aborted) setRead({ error })
      },
    )
    return () => controller.abort()
  }, [api, summary.id, attempt])

  if (!read) return <Loading label={COPY.loading} />
  if ('handoff' in read) {
    const { handoff } = read
    if (
      handoff.id === summary.id
      && handoff.sourceSessionId === summary.sourceSessionId
      && handoff.targetSessionId === summary.targetSessionId
      && handoff.updatedAt === summary.updatedAt
      && handoff.status === 'returned'
      && handoff.result
      && !handoff.contentRemoved
      && !!handoff.deliveryDraft === !!summary.hasDeliveryDraft
    )
      return <ReturnedResult revealAcceptance handoff={handoff} onOpenMessage={onOpenMessage} onOpenTarget={onOpenTarget} />
  }
  return (
    <InlineNotice
      tone="error"
      action={
        <Button
          size="xs"
          variant="outline"
          onClick={() => {
            setRead(undefined)
            onRefresh()
            setAttempt(value => value + 1)
          }}>
          {COPY.retry}
        </Button>
      }>
      {'error' in read ? errorMessage(read.error) : COPY.changed}
    </InlineNotice>
  )
}

/** A single disclosure on the overview. Only the person's click mounts the authorized evidence read. */
export function ChatReturn({ shell, result, name, now }: { shell: ShellState; result: AgentCodeSession; name: string; now: number }) {
  const { handoff, task } = result
  const [expanded, setExpanded] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const id = useId()
  const open = (messageId?: string) => {
    if (trigger.current) shell.openAgentSession(task.id, trigger.current, messageId ? { messageId } : 'session')
  }
  return (
    <div className="agent-chat-return">
      <button
        type="button"
        className="agent-follow-open"
        ref={trigger}
        data-delegated-session={task.id}
        aria-controls={id}
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}>
        <Icon icon={CodeGlyph} size={16} />
        <span className="agent-follow-detail">
          <span className="agent-follow-origin">
            <span>{COPY.returned}</span>
            <UnaskedWord handoff={handoff} target={task} />
            <span>
              <VisibleText text={name} />
            </span>
            <time dateTime={handoff.updatedAt}>{whenWords(handoff.updatedAt, now)}</time>
          </span>
          <strong>
            <VisibleText text={task.title || COPY.code} />
          </strong>
        </span>
        <span className="agents-home-link">
          {expanded ? COPY.close : COPY.review}
          <Icon icon={expanded ? ChevronUpGlyph : ChevronDownGlyph} size={14} />
        </span>
      </button>
      <div id={id} hidden={!expanded}>
        {expanded && (
          <AgentSessionResult summary={handoff} onRefresh={() => void shell.refresh()} onOpenTarget={() => open()} onOpenMessage={open} />
        )}
      </div>
    </div>
  )
}

import { useEffect, useState } from 'react'
import type { Handoff, HandoffSummary } from '@latch-code/protocol'
import { Button, InlineNotice, Loading } from '@latch-code/ui'
import { errorMessage } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { defineCopy } from '../core/i18n.ts'
import { ReturnedResult } from '../handoffs/ReturnedResult.tsx'

const COPY = defineCopy(
  { loading: '正在读取结果', changed: '交接记录已更新，请重新读取。', retry: '重新读取' },
  { loading: 'Loading result', changed: 'The handoff changed. Reload the result.', retry: 'Reload' },
)

/** Mounted for one expanded, authorized handoff revision. A later read must agree with the row before it can show any text. */
export function AgentSessionResult({
  summary,
  onRefresh,
  onOpenMessage,
}: {
  summary: HandoffSummary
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
      return <ReturnedResult handoff={handoff} onOpenMessage={onOpenMessage} />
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

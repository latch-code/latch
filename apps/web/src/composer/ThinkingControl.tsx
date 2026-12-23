import { useEffect, useState } from 'react'
import type { HarnessInfo } from '@latch-code/protocol'
import { Button, InlineNotice, useLayerClose } from '@latch-code/ui'
import { VisibleText } from '../components/VisibleText.tsx'
import { readModelOnSelect } from './harnessCatalogue.tsx'
import type { SessionConfigFeedback } from './modelReasoning.ts'
import { useApi } from '../core/hostScope.tsx'
import { defineCopy } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    check: '核对',
  },
  {
    check: 'Check',
  },
)

/** Reads what the model a draft picked offers, once, as soon as it is picked. Draws nothing. */
export function ReadPickedModel({
  harness,
  model,
  onRead,
}: {
  harness: HarnessInfo
  model: string
  onRead?: (() => void | Promise<void>) | undefined
}) {
  const api = useApi()
  useEffect(() => {
    readModelOnSelect(api, harness, model, onRead)
  }, [api, harness, model, onRead])
  return null
}

/** A config write that failed or whose outcome is unknown, in the menu of the control it blocks; the latter offers a refresh. */
export function ConfigFeedback({
  feedback,
  onRefresh,
}: {
  feedback: SessionConfigFeedback
  onRefresh?: (() => void | Promise<void>) | undefined
}) {
  return (
    <InlineNotice
      tone={feedback.kind === 'unknown' ? 'warn' : 'error'}
      action={feedback.kind === 'unknown' && onRefresh ? <RefreshConfig refresh={onRefresh} /> : undefined}>
      <VisibleText text={feedback.message} />
    </InlineNotice>
  )
}

/** A config write still unanswered after this long says whose answer it waits for. */
export const SLOW_WRITE_MS = 2_000

export function useSlowWrite(writing: boolean): boolean {
  const [slow, setSlow] = useState(false)
  useEffect(() => {
    setSlow(false)
    if (!writing) return
    const timer = setTimeout(() => {
      setSlow(true)
    }, SLOW_WRITE_MS)
    return () => {
      clearTimeout(timer)
    }
  }, [writing])
  return slow && writing
}

function RefreshConfig({ refresh }: { refresh: () => void | Promise<void> }) {
  const close = useLayerClose()
  return (
    <Button
      size="xs"
      onClick={() => {
        void Promise.resolve(refresh())
          .then(close)
          .catch(() => {})
      }}>
      {COPY.check}
    </Button>
  )
}

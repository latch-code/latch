import { useCallback, useMemo, useState, type ComponentProps } from 'react'
import { ConfirmDialog, InlineNotice } from '@latch-code/ui'
import { isLatestScheduleFailure, type AutomationSummary } from '@latch-code/protocol'
import { VisibleText } from '../components/VisibleText.tsx'
import { defineCopy } from '../core/i18n.ts'
import { WriteNotice } from './AgentForm.tsx'
import { ResultCard } from './ResultCard.tsx'
import { isWriteId, useRetainedAgentWrites, type RetainedWritePolicy } from './useRetainedAgentWrites.ts'

const COPY = defineCopy(
  {
    run: '立即运行',
    title: '再运行一次？',
    again: '再运行一次',
    confirm: (name: string) => `上次可能已执行了部分操作，请先核对，避免重复。确认后将按「${name}」当前的设置新开对话。`,
    stop: '放弃等待这次运行？',
    detail: '任务可能已经启动。放弃等待不会停止任务，请先核对运行记录。',
    abandon: '放弃等待',
    unavailable: '无法发起运行',
    pending: '上次运行请求的结果尚未确认。请重试同一请求，或先核对运行记录。',
    unread: '原请求无法核对或定时设置已变更。请先核对运行记录，再决定是否放弃等待。',
    storage: '浏览器无法保留运行请求。请允许浏览器存储后重试。',
    invalid: '无法确定要运行的定时任务，请刷新后重试。',
  },
  {
    run: 'Run now',
    title: 'Run again?',
    again: 'Run again',
    confirm: (name: string) =>
      `The last run may have performed some actions. Check it first to avoid repeating them. This starts a new session using the current settings for “${name}”.`,
    stop: 'Stop waiting for this run?',
    detail: 'The task may already have started. Stopping the wait does not stop the task. Check the run history first.',
    abandon: 'Stop waiting',
    unavailable: 'Cannot start this run',
    pending: 'The last run request is unconfirmed. Retry that request or check the run history first.',
    unread: 'The original request cannot be verified or this schedule has changed. Check run history before you stop waiting.',
    storage: 'Your browser could not keep the run request. Allow browser storage and try again.',
    invalid: 'The schedule could not be identified. Refresh and try again.',
  },
)

const runPath = (id: string) => `automations/${encodeURIComponent(id)}/run`

// The current Host record determines the path. Only an ID and the reviewed revision can be replayed.
function runPolicy(id: string, revision: number, resultId: string, guarded: boolean): RetainedWritePolicy {
  const operation = `automation:${id}:run:${guarded ? 'bound' : revision}`
  return {
    bucket: `result-run.${resultId}`,
    emptyKey: operation,
    memoryOnly: false,
    build(_owner, key, body) {
      if (key !== operation || !body || typeof body !== 'object' || !('requestId' in body) || !isWriteId(body.requestId)) return null
      const command = { key, path: runPath(id), method: 'POST' as const }
      const { requestId } = body
      if (!guarded) return Object.keys(body).length === 1 ? { ...command, body: { requestId } } : null
      if (!('fromResult' in body) || !body.fromResult || typeof body.fromResult !== 'object') return null
      const from = body.fromResult
      if (
        !('id' in from)
        || from.id !== resultId
        || !('baseRevision' in from)
        || typeof from.baseRevision !== 'number'
        || !Number.isSafeInteger(from.baseRevision)
        || from.baseRevision < 1
      )
        return null
      return { ...command, body: { requestId, fromResult: { id: resultId, baseRevision: from.baseRevision } } }
    },
    copy: COPY,
  }
}

/** Shown only for a retryable result of a schedule still owned by this Agent. */
export function RetryableResult({
  schedule,
  guarded,
  deviceId,
  refresh,
  ...card
}: Omit<ComponentProps<typeof ResultCard>, 'nextStep'> & {
  schedule: AutomationSummary
  guarded: boolean
  deviceId: string
  refresh: () => unknown
}) {
  const { result } = card
  const policy = useMemo(
    () => runPolicy(schedule.id, schedule.revision, result.id, guarded),
    [schedule.id, schedule.revision, result.id, guarded],
  )
  const settled = useCallback(() => void refresh(), [refresh])
  const writes = useRetainedAgentWrites(policy, result.owner, deviceId, true, settled)
  const [question, ask] = useState<'start' | { abandon: string }>()
  const pending = writes.held ? writes.state?.write.body.requestId : undefined
  const close = () => ask(undefined)
  const disabled = writes.held || writes.saving || writes.storageBlocked || schedule.state === 'running'
  const guard = result.outcome === 'interrupted' || !!result.sessionId || !!result.contentRemoved || !!result.files?.length
  const start = () =>
    writes.run(
      policy.emptyKey,
      runPath(schedule.id),
      'POST',
      guarded ? { fromResult: { id: result.id, baseRevision: schedule.revision } } : {},
    )
  // A newer session already supersedes this card. A lost response still belongs to the original card.
  if (!writes.held && !writes.saving && !isLatestScheduleFailure(schedule, result)) return <ResultCard {...card} />
  const notice = writes.storageBlocked ? (
    <InlineNotice tone="warn" title={COPY.unavailable}>
      {COPY.storage}
    </InlineNotice>
  ) : (
    <WriteNotice
      state={writes.state}
      stacked
      onRetry={() => void writes.retry()}
      onAbandon={() => {
        if (pending !== undefined) ask({ abandon: pending })
      }}
    />
  )
  return (
    <>
      <ResultCard
        {...card}
        nextStep={{
          label: COPY.run,
          busy: writes.saving,
          dialog: guard,
          disabled,
          run: () => {
            if (guard) ask('start')
            else void start()
          },
          notice,
        }}
      />
      {question === 'start' && !disabled && (
        <ConfirmDialog
          title={COPY.title}
          message={<VisibleText text={COPY.confirm(schedule.name)} />}
          confirmLabel={COPY.again}
          onClose={close}
          onConfirm={async () => {
            await start()
          }}
        />
      )}
      {typeof question === 'object' && question.abandon === pending && (
        <ConfirmDialog
          title={COPY.stop}
          message={COPY.detail}
          confirmLabel={COPY.abandon}
          onClose={close}
          onConfirm={async () => {
            await writes.abandonPending()
          }}
        />
      )}
    </>
  )
}

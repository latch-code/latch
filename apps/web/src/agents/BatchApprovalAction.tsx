import { useLayoutEffect, useRef, useState } from 'react'
import type { TaskSummary } from '@latch-code/protocol'
import { Badge, Button, Checkbox, CircleCheckGlyph, Dialog } from '@latch-code/ui'
import { VisibleText } from '../components/VisibleText.tsx'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { snapshotAuthority } from '../core/useHarness.ts'
import { collectBatchApprovals, type BatchApprovalItem } from './batchApproval.ts'

const COPY = defineCopy(
  {
    trigger: (count: number) => `一键允许全部（${formatNumber(count)}）`,
    title: (count: number) => `确认批量允许（${formatNumber(count)} 项）`,
    description: '每项都会按「允许一次」分别提交并写入安全记录。可以取消勾选需要单独查看的请求。',
    changed: '请求列表已更新。新增或变动的请求不在本次确认范围内。',
    empty: '这批请求已处理或不再可用。',
    cancel: '取消',
    confirm: (count: number) => `确认允许（${formatNumber(count)} 项）`,
    running: (done: number, total: number) => `正在处理 ${formatNumber(done)} / ${formatNumber(total)}…`,
    allDone: (count: number) => `已提交 ${formatNumber(count)} 项批准`,
    partialDone: (sent: number, skipped: number) => `已提交 ${formatNumber(sent)} 项批准，另有 ${formatNumber(skipped)} 项未提交或已处理`,
    riskR1: '普通',
    riskR2: '高风险',
    riskAdvisory: '外部 Harness',
    pluginTag: (name: string) => `插件 · ${name}`,
    untitled: '未命名会话',
  },
  {
    trigger: (count: number) => `Approve all (${formatNumber(count)})`,
    title: (count: number) => plural(count, { one: 'Approve {n} request', other: 'Approve {n} requests' }),
    description:
      'Each selected item is submitted individually as “Allow once” and recorded in the audit log. Uncheck anything you want to inspect separately.',
    changed: 'The list changed. New or modified requests are excluded from this review.',
    empty: 'These requests were resolved or are no longer available.',
    cancel: 'Cancel',
    confirm: (count: number) => plural(count, { one: 'Allow {n} item', other: 'Allow {n} items' }),
    running: (done: number, total: number) => `Approving ${formatNumber(done)} / ${formatNumber(total)}…`,
    allDone: (count: number) => plural(count, { one: 'Submitted {n} approval', other: 'Submitted {n} approvals' }),
    partialDone: (sent: number, skipped: number) =>
      `Submitted ${formatNumber(sent)}. Skipped or already resolved ${formatNumber(skipped)}.`,
    riskR1: 'Standard',
    riskR2: 'High risk',
    riskAdvisory: 'External Harness',
    pluginTag: (name: string) => `Plugin · ${name}`,
    untitled: 'Untitled session',
  },
)

function riskBadge(item: BatchApprovalItem): { label: string; tone: 'neutral' | 'warn' | 'err' } {
  if (item.riskKind === 'advisory') return { label: COPY.riskAdvisory, tone: 'warn' }
  if (item.riskKind === 'R2') return { label: COPY.riskR2, tone: 'err' }
  return { label: COPY.riskR1, tone: 'neutral' }
}

type Props = {
  shell: ShellState
  tasks: readonly TaskSummary[]
  agentNameFor?: ((task: TaskSummary) => string | undefined) | undefined
}

/** A different authority must start a new review, even if it still sees the same approvals. */
export function BatchApprovalAction(props: Props) {
  const { shell } = props
  const { device } = shell.snapshot
  if (shell.connection !== 'connected' || device.status !== 'active' || device.dataScope !== 'all' || !device.scopes.includes('view'))
    return null
  const scope = snapshotAuthority(shell.snapshot)
  return <BatchReview key={scope} {...props} />
}

/** Keep the exact preview and option in memory only. A new ID, changed request or different turn cannot match. */
function reviewItems(items: BatchApprovalItem[], tasks: readonly TaskSummary[]) {
  const sessions = new Map(tasks.map(task => [task.id, task]))
  const result = new Map<string, BatchApprovalItem>()
  for (const item of items) {
    const task = sessions.get(item.taskId)!
    const key = JSON.stringify([item.approval, item.optionId, item.agentName, item.taskTitle, task.runId, task.harnessId, task.workspaceId])
    result.set(key, item)
  }
  return result
}

function BatchReview({ shell, tasks, agentNameFor }: Props) {
  const items = collectBatchApprovals({
    approvals: shell.snapshot.approvals,
    tasks,
    gateFor: shell.gateFor,
    statuses: shell.statuses,
    busy: shell.approvalBusy,
    agentNameFor,
  })
  const [review, setReview] = useState<readonly string[]>()
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(() => new Set())
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  const live = review ? reviewItems(items, tasks) : new Map<string, BatchApprovalItem>()
  // A request that left the review must not rejoin it after another snapshot or a failed attempt elsewhere.
  const remaining = review?.filter(key => live.has(key)) ?? []
  if (review && remaining.length < review.length) setReview(remaining)
  const current = useRef<{ eligible: typeof live; decide: ShellState['decideApproval'] } | null>(null)
  useLayoutEffect(() => {
    const eligible = new Map(remaining.map(key => [key, live.get(key)!]))
    current.current = { eligible, decide: shell.decideApproval }
    return () => {
      current.current = null
    }
  })
  if (items.length < 2 && !review) return null
  const selected = remaining.filter(key => !excluded.has(live.get(key)!.approval.id))
  const busy = progress !== null

  const openDialog = () => {
    setExcluded(new Set())
    setReview([...reviewItems(items, tasks).keys()])
  }

  const toggle = (id: string, checked: boolean) => {
    setExcluded(previous => {
      const next = new Set(previous)
      if (checked) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const confirmAll = async () => {
    if (busy || selected.length === 0) return
    const queue = selected
    let sent = 0
    setProgress({ done: 0, total: queue.length })
    try {
      for (const [idx, key] of queue.entries()) {
        // An earlier decision can settle another request or change the permissions before its turn.
        const latest = current.current
        if (!latest) return
        const item = latest.eligible.get(key)
        if (item && (await latest.decide(item.approval, 'allow', item.optionId)) === true) sent += 1
        if (!current.current) return
        setProgress({ done: idx + 1, total: queue.length })
      }
      setReview(undefined)
      if (sent === queue.length) shell.setToast({ text: COPY.allDone(sent), tone: 'ok' })
      else shell.setToast({ text: COPY.partialDone(sent, queue.length - sent), tone: 'error' })
    } finally {
      setProgress(null)
    }
  }

  return (
    <>
      {items.length >= 2 && (
        <Button size="xs" variant="outline" icon={CircleCheckGlyph} className="agents-batch-approve" disabled={busy} onClick={openDialog}>
          {COPY.trigger(items.length)}
        </Button>
      )}
      <Dialog
        open={review !== undefined}
        secure
        size="md"
        dismissible={!busy}
        title={COPY.title(remaining.length)}
        onClose={() => {
          if (!busy) setReview(undefined)
        }}
        footer={
          <>
            <Button variant="ghost" disabled={busy} onClick={() => setReview(undefined)}>
              {COPY.cancel}
            </Button>
            <Button
              variant="primary"
              loading={busy}
              disabled={busy || selected.length === 0}
              onClick={() => {
                void confirmAll()
              }}>
              {progress ? COPY.running(progress.done, progress.total) : COPY.confirm(selected.length)}
            </Button>
          </>
        }>
        <p className="batch-approval-desc">{!busy && remaining.length === 0 ? COPY.empty : COPY.description}</p>
        {!busy && live.size > remaining.length && (
          <p className="batch-approval-desc" role="status">
            {COPY.changed}
          </p>
        )}
        <ul className="batch-approval-list">
          {remaining.map(key => {
            const item = live.get(key)!
            const checked = !excluded.has(item.approval.id)
            const badge = riskBadge(item)
            const meta = [item.agentName, item.taskTitle || COPY.untitled].filter(Boolean).join(' · ')
            return (
              <li key={item.approval.id} className="batch-approval-item">
                <Checkbox
                  label={
                    <span className="batch-approval-label">
                      <span className="batch-approval-action">
                        <VisibleText text={item.action} />
                      </span>
                      <span className="batch-approval-tags">
                        {item.pluginName && <Badge tone="neutral">{COPY.pluginTag(item.pluginName)}</Badge>}
                        <Badge tone={badge.tone}>{badge.label}</Badge>
                      </span>
                    </span>
                  }
                  description={meta}
                  checked={checked}
                  disabled={busy}
                  onChange={event => toggle(item.approval.id, event.target.checked)}
                />
              </li>
            )
          })}
        </ul>
      </Dialog>
    </>
  )
}

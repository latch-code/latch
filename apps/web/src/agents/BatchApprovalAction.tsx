import { useMemo, useState } from 'react'
import type { TaskSummary } from '@latch-code/protocol'
import { Badge, Button, Checkbox, CircleCheckGlyph, Dialog } from '@latch-code/ui'
import { VisibleText } from '../components/VisibleText.tsx'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { collectBatchApprovals, type BatchApprovalItem } from './batchApproval.ts'

const COPY = defineCopy(
  {
    trigger: (count: number) => `一键允许全部（${formatNumber(count)}）`,
    title: (count: number) => `确认批量允许（${formatNumber(count)} 项）`,
    description: '每项都会按「允许一次」分别提交并写入安全记录；如某项需要单独细看，可先取消勾选。',
    cancel: '取消',
    confirm: (count: number) => `确认允许（${formatNumber(count)} 项）`,
    running: (done: number, total: number) => `正在处理 ${formatNumber(done)} / ${formatNumber(total)}…`,
    allDone: (count: number) => `已一键允许 ${formatNumber(count)} 项操作`,
    partialDone: (ok: number, skipped: number) => `已允许 ${formatNumber(ok)} 项，另有 ${formatNumber(skipped)} 项需单独处理`,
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
    cancel: 'Cancel',
    confirm: (count: number) => plural(count, { one: 'Allow {n} item', other: 'Allow {n} items' }),
    running: (done: number, total: number) => `Approving ${formatNumber(done)} / ${formatNumber(total)}…`,
    allDone: (count: number) => plural(count, { one: 'Allowed {n} request', other: 'Allowed {n} requests' }),
    partialDone: (ok: number, skipped: number) => `Allowed ${formatNumber(ok)}; ${formatNumber(skipped)} need individual review`,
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

/**
 * One-click impact-aware batch approval button + secure review sheet for Personal Agent overview & workbench lanes.
 * Renders only when 2+ approvable items are queued for this device.
 */
export function BatchApprovalAction({
  shell,
  tasks,
  agentNameFor,
}: {
  shell: ShellState
  tasks: readonly TaskSummary[]
  agentNameFor?: ((task: TaskSummary) => string | undefined) | undefined
}) {
  const online = shell.connection === 'connected'
  const items = useMemo(
    () =>
      online
        ? collectBatchApprovals({
            approvals: shell.snapshot.approvals,
            tasks,
            gateFor: shell.gateFor,
            statuses: shell.statuses,
            busy: shell.approvalBusy,
            agentNameFor,
          })
        : [],
    [online, shell.snapshot.approvals, tasks, shell.gateFor, shell.statuses, shell.approvalBusy, agentNameFor],
  )
  const [open, setOpen] = useState(false)
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(() => new Set())
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)

  if (items.length < 2 && !open) return null

  const selected = items.filter(item => !excluded.has(item.approval.id))
  const busy = progress !== null

  const openDialog = () => {
    setExcluded(new Set())
    setOpen(true)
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
    const queue = [...selected]
    let ok = 0
    let skipped = 0
    setProgress({ done: 0, total: queue.length })
    try {
      for (const [idx, item] of queue.entries()) {
        const applied = await shell.decideApproval(item.approval, 'allow', item.optionId)
        if (applied) ok += 1
        else skipped += 1
        setProgress({ done: idx + 1, total: queue.length })
      }
      setOpen(false)
      if (ok > 0 && skipped === 0) shell.setToast({ text: COPY.allDone(ok), tone: 'ok' })
      else if (ok > 0) shell.setToast({ text: COPY.partialDone(ok, skipped), tone: 'error' })
    } finally {
      setProgress(null)
    }
  }

  return (
    <>
      {items.length >= 2 && (
        <Button
          size="xs"
          variant="outline"
          icon={CircleCheckGlyph}
          className="agents-batch-approve"
          disabled={busy || !online}
          onClick={openDialog}>
          {COPY.trigger(items.length)}
        </Button>
      )}
      <Dialog
        open={open}
        secure
        size="md"
        dismissible={!busy}
        title={COPY.title(items.length)}
        onClose={() => {
          if (!busy) setOpen(false)
        }}
        footer={
          <>
            <Button variant="ghost" disabled={busy} onClick={() => setOpen(false)}>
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
        <p className="batch-approval-desc">{COPY.description}</p>
        <ul className="batch-approval-list">
          {items.map(item => {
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

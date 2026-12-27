import { Copy } from 'lucide-react'
import { Button, useCopy } from '@latch-code/ui'
import { sharedLabel } from '../agents/collaboration/shareText.ts'
import { looksSecret, projectSessionEligible, type AppSnapshot, type WorkItemSummary } from '@latch-code/protocol'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'
import type { ReviewResult } from './ReviewResult.tsx'

const COPY = defineCopy(
  {
    title: '查看核对清单',
    name: '核对清单',
    scope: '只包含下方的标题、时间和核对数量。复制前请检查这些文字是否适合分享。',
    task: '待办版本',
    verified: '已逐项核对，尚未确认完成。',
    unknown: '文件记录不完整',
    counts: (files: number, notes: number) => '观察到的文件变化 ' + formatNumber(files) + ' 项 · 已复核反馈 ' + formatNumber(notes) + ' 条',
    idle: '复制核对清单',
    copied: '已复制清单',
    failed: '复制失败，请手动复制',
  },
  {
    title: 'Preview checklist',
    name: 'Review checklist',
    scope: 'Only the titles, timestamps and counts below will be copied. Check these details before sharing.',
    task: 'Task revision',
    verified: 'Each result was checked. Completion is still pending.',
    unknown: 'Incomplete file history',
    counts: (files: number, notes: number) =>
      plural(files, { one: '{n} observed file change', other: '{n} observed file changes' })
      + ' · '
      + plural(notes, { one: '{n} reviewed comment', other: '{n} reviewed comments' }),
    idle: 'Copy checklist',
    copied: 'Checklist copied',
    failed: 'Copy failed. Select the text instead.',
  },
)

/** A human-readable preflight, never a Host receipt. Do not include replies, file paths, device, session or run IDs. */
export function reviewChecklist(snapshot: AppSnapshot, item: WorkItemSummary, rows: ReviewResult[]) {
  const project = item.projectId ?? rows[0]?.task.workspaceId
  const { device } = snapshot
  if (
    !project
    || !rows.length
    || item.private
    || item.roomSource
    || item.closedAt
    || device.status !== 'active'
    || device.dataScope !== 'all'
    || !device.scopes.includes('view')
    || !device.scopes.includes('run')
  )
    return undefined
  const ids = new Set(item.sessionIds)
  if (ids.size !== rows.length || item.sessionIds.length !== ids.size) return undefined
  const workspace = snapshot.catalog?.workspaces.find(w => w.id === project)
  if (!workspace?.name || !item.title) return undefined
  const line = (value: string) => sharedLabel(value, workspace)
  const text = [
    COPY.name + ' · ' + line(workspace.name),
    line(item.title) + ' · ' + COPY.task + ' ' + formatNumber(item.revision),
    COPY.verified,
  ]
  for (const [i, row] of rows.entries()) {
    const task = row.task
    const visible = snapshot.tasks.find(t => t.id === task.id)
    if (
      !ids.delete(task.id)
      || row.blocked
      || !visible
      || visible.archived
      || !visible.title
      || visible.title !== task.title
      || !projectSessionEligible(visible, project)
      || visible.runId !== task.runId
      || !task.runId
      || visible.updatedAt !== task.updatedAt
      || !Number.isFinite(Date.parse(task.updatedAt))
    )
      return undefined
    text.push(
      '',
      formatNumber(i + 1) + '. ' + line(visible.title),
      new Date(task.updatedAt).toISOString(),
      [COPY.counts(row.changes, row.notes?.reviewed ?? 0), row.partial && COPY.unknown].filter(Boolean).join(' · '),
    )
  }
  const value = text.join('\n')
  return looksSecret(value) ? undefined : value
}

export function ReviewChecklist({ text }: { text: string }) {
  const { state, copy } = useCopy()
  return (
    <details className="pj-review-copy">
      <summary>{COPY.title}</summary>
      <div role="region" tabIndex={0} className="pj-handoff-preview" aria-label={COPY.name}>
        {text}
      </div>
      <div className="collab-line">
        <span className="collab-detail">{COPY.scope}</span>
        <Button variant="outline" size="sm" icon={Copy} onClick={() => void copy(text)}>
          {COPY[state]}
        </Button>
      </div>
    </details>
  )
}

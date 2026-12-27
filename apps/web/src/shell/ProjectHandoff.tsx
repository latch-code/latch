import { useMemo, useState } from 'react'
import { looksSecret } from '@latch-code/protocol'
import { hasLocalPath, SHARE_TEXT } from '../agents/collaboration/shareText.ts'
import { Copy, MessagesSquare } from 'lucide-react'
import { Button, Checkbox, Dialog, InlineNotice, SearchField, TextAreaField, useCopy } from '@latch-code/ui'
import { ShareToRoom } from '../agents/collaboration/ShareToRoom.tsx'
import { defineCopy, formatNumber } from '../core/i18n.ts'
import { projectHandoffRows, projectHandoffText } from './projectHandoff.ts'
import type { ProjectCards } from './projectCards.ts'
import type { ShellState } from './useShellLayout.tsx'

export const HANDOFF = defineCopy(
  {
    title: '项目交接',
    short: '交接',
    work: '选择交接任务',
    search: '搜索可交接的任务',
    next: '下一步（可选）',
    hint: '说明接手人要做的事，以及需要确认的决定。',
    preview: '交接预览',
    check: '核对交接内容',
    edit: '返回修改',
    only: '只包含预览中的文字。请先检查任务标题和下一步是否适合分享。',
    skip: '不列出私有、跨项目和未接受的任务。不附会话原文、文件或项目记忆。',
    missing: '没有可交接的任务。',
    empty: '选择任务后，在这里核对要分享的文字。',
    none: '没有匹配的任务。',
    reset: '清空选择',
    updated: '选中的任务已变化。请重新查看当前内容，再选择要交接的任务。',
    review: '请聊天室评审',
    idle: '复制交接清单',
    copied: '已复制清单',
    failed: '复制失败，请手动复制',
    selected: (n: number) => '已选 ' + formatNumber(n) + ' 项',
    long: '聊天室摘录最多 1,200 个字符。请减少任务或精简下一步。',
    offline: '连接中断，重新连接后再核对。',
  },
  {
    title: 'Project handoff',
    short: 'Handoff',
    work: 'Select tasks',
    search: 'Search eligible tasks',
    next: 'Next steps (optional)',
    hint: 'What should the next person do? What still needs a decision?',
    preview: 'Handoff preview',
    check: 'Review handoff',
    edit: 'Back to edit',
    only: 'Only this preview will be copied. Check that the titles and next steps are suitable to share.',
    skip: 'Private work, mixed projects and proposals are excluded. No conversation text, files or memories are included.',
    missing: 'No tasks are available to hand off.',
    none: 'No matching tasks.',
    empty: 'Select tasks to review the exact text before sharing.',
    reset: 'Clear selection',
    updated: 'Selected tasks changed. Review the current details and select the tasks again.',
    review: 'Review in a room',
    idle: 'Copy handoff',
    copied: 'Copied',
    failed: 'Copy failed. Copy manually.',
    selected: (n: number) => formatNumber(n) + ' selected',
    long: 'Room excerpts allow up to 1,200 characters. Select fewer tasks or shorten the next steps.',
    offline: 'Reconnect to review the handoff.',
  },
)

export function ProjectHandoff({
  shell,
  cards,
  id,
  name,
  close,
}: {
  shell: ShellState
  cards: ProjectCards
  id: string
  name: string
  close: () => void
}) {
  const { snapshot } = shell
  const rows = useMemo(() => projectHandoffRows(snapshot, id, cards), [snapshot, id, cards])
  const [preview, show] = useState(false)
  const compact = shell.phone
  const editing = !compact || !preview
  const [query, search] = useState('')
  const [note, write] = useState('')
  const [selection, select] = useState(new Map<string, string>())
  const [sharing, share] = useState<string>()
  const [project, setProject] = useState(name)
  const [order] = useState(() => new Map(rows.map((row, index) => [row.id, index])))
  const { copy, state } = useCopy()
  const ordered = rows.toSorted((a, b) => (order.get(a.id) ?? rows.length) - (order.get(b.id) ?? rows.length))
  const shown = ordered.filter(row => (row.label + ' ' + row.summary).toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))
  const chosen = ordered.filter(row => selection.get(row.id) === row.version)
  const stale = chosen.length !== selection.size || (!!selection.size && project !== name)
  const online = shell.connection === 'connected'
  const workspace = shell.catalog?.workspaces.find(w => w.id === id)
  const secret = looksSecret(note)
  const text = !online || !chosen.length || stale || secret ? '' : projectHandoffText(name, chosen, note, workspace)
  const canShare = shell.access.scopes.has('run') && shell.catalog?.features?.roomCollaboration
  const long = Array.from(text).length > 1200
  if (sharing && canShare)
    return (
      <ShareToRoom shell={shell} excerpt={{ projectId: id, text: sharing, sourceStale: sharing !== text }} close={() => share(undefined)} />
    )
  return (
    <Dialog
      open
      size="xl"
      className="pj-handoff collab-dialog"
      title={editing ? HANDOFF.title : HANDOFF.preview}
      onClose={close}
      note={<span role="status">{state === 'idle' ? HANDOFF.selected(chosen.length) : HANDOFF[state]}</span>}
      footer={
        <>
          {compact && editing ? (
            <Button variant="primary" disabled={!text} onClick={() => show(true)}>
              {HANDOFF.check}
            </Button>
          ) : (
            <>
              <Button variant="outline" icon={Copy} disabled={!text} onClick={() => void copy(text)}>
                {HANDOFF.idle}
              </Button>
              {canShare && (
                <Button variant="primary" icon={MessagesSquare} disabled={!text || long} onClick={() => share(text)}>
                  {HANDOFF.review}
                </Button>
              )}
            </>
          )}
        </>
      }>
      {!online ? (
        <InlineNotice tone="warn">{HANDOFF.offline}</InlineNotice>
      ) : (
        <div className="pj-handoff-content">
          {editing && (
            <section className="collab-block">
              <div className="collab-line">
                <strong>{HANDOFF.work}</strong>
                {!!selection.size && (
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => {
                      select(new Map())
                      setProject(name)
                    }}>
                    {HANDOFF.reset}
                  </Button>
                )}
              </div>
              {rows.length > 5 && <SearchField label={HANDOFF.search} placeholder={HANDOFF.search} value={query} onValueChange={search} />}
              <div className="pj-handoff-list">
                {shown.map(row => (
                  <Checkbox
                    key={row.id}
                    checked={selection.get(row.id) === row.version}
                    label={
                      <span>
                        {row.label}
                        <small>{row.summary}</small>
                      </span>
                    }
                    onChange={event => {
                      if (!selection.size) setProject(name)
                      const next = new Map(selection)
                      if (event.target.checked) next.set(row.id, row.version)
                      else next.delete(row.id)
                      select(next)
                    }}
                  />
                ))}
                {!shown.length && <p className="collab-detail">{rows.length ? HANDOFF.none : HANDOFF.missing}</p>}
              </div>
              <p className="collab-detail">{HANDOFF.skip}</p>
            </section>
          )}
          <section className="collab-stack">
            {editing && (
              <TextAreaField
                label={HANDOFF.next}
                rows={3}
                value={note}
                placeholder={HANDOFF.hint}
                maxLength={480}
                onChange={event => write(event.target.value)}
              />
            )}
            {secret ? (
              <InlineNotice tone="warn">{SHARE_TEXT.next}</InlineNotice>
            ) : (
              hasLocalPath(note, workspace) && <InlineNotice tone="warn">{SHARE_TEXT.path}</InlineNotice>
            )}
            {(!compact || preview || stale) && (
              <div className="collab-block">
                {compact && preview ? (
                  <Button size="sm" variant="ghost" onClick={() => show(false)}>
                    {HANDOFF.edit}
                  </Button>
                ) : (
                  <strong>{HANDOFF.preview}</strong>
                )}
                {stale ? (
                  <InlineNotice tone="warn">{HANDOFF.updated}</InlineNotice>
                ) : text ? (
                  <div tabIndex={0} role="region" aria-label={HANDOFF.preview} className="pj-handoff-preview">
                    {text}
                  </div>
                ) : (
                  <p className="collab-detail">{HANDOFF.empty}</p>
                )}
                {text && <p className="collab-detail">{HANDOFF.only}</p>}
                {long && canShare && <InlineNotice tone="warn">{HANDOFF.long}</InlineNotice>}
              </div>
            )}
          </section>
        </div>
      )}
    </Dialog>
  )
}

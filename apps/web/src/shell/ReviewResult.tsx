import { useId } from 'react'
import { ArrowUpRight, MessagesSquare } from 'lucide-react'
import { Button, Checkbox, DiffGlyph, StatusWord } from '@latch-code/ui'
import { outstandingReviewNotes, type ReviewNoteCounts, type TaskDetail, type TaskSummary } from '@latch-code/protocol'
import { VisibleText } from '../components/VisibleText.tsx'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    open: '打开原会话',
    discuss: '发回聊天室评审',
    examine: '查看改动',
    handle: '处理行级反馈',
    changed: (n: number) => '本轮观察到 ' + formatNumber(n) + ' 个文件变化',
    partial: '本轮文件记录不完整',
    notes: (n: number) => '还有 ' + formatNumber(n) + ' 条行级反馈需要你处理',
    checked: (n: number) => '已复核 ' + formatNumber(n) + ' 条行级反馈',
    restricted: '请在有文件权限的设备上处理反馈。',
    queue: '还有排队消息，请先回原会话处理。',
    source: '会话答复',
    accept: '已核对这条结果',
    acceptTitle: (number: string) => '已核对第 ' + number + ' 条结果',
    inspectShort: '改动',
    original: '原会话',
    review: '讨论',
  },
  {
    open: 'Open session',
    discuss: 'Review in a room',
    examine: 'View changes',
    handle: 'Resolve feedback',
    changed: (n: number) => plural(n, { one: 'Observed {n} changed file this turn', other: 'Observed {n} changed files this turn' }),
    partial: 'Incomplete file history for this turn',
    notes: (n: number) => plural(n, { one: '{n} open line comment', other: '{n} open line comments' }),
    checked: (n: number) => plural(n, { one: '{n} reviewed comment', other: '{n} reviewed comments' }),
    restricted: 'Resolve feedback on a device with file access.',
    queue: 'There are queued messages. Resolve them in the original session.',
    source: 'Session reply',
    accept: 'Checked this result',
    acceptTitle: (number: string) => 'Checked result ' + number,
    inspectShort: 'Changes',
    original: 'Session',
    review: 'Discuss',
  },
)

/** File observations are bounded by the same turn as the reply. A reported result is not an independent test verdict. */
export function reviewResult(task: TaskSummary, detail: Pick<TaskDetail, 'messages' | 'queue'>, reply: string, notes?: ReviewNoteCounts) {
  const start = detail.messages.findLastIndex(m => m.role === 'user' && !m.steered)
  const turn = start < 0 ? [] : detail.messages.slice(start)
  const changed = new Set(turn.flatMap(message => message.outputs?.map(file => JSON.stringify([file.root, file.path])) ?? []))
  const partial = turn.some(message => message.outputsTruncated || message.outputsUnavailable || !!message.outputsReason)
  const outstanding = outstandingReviewNotes(notes)
  const queued = !!detail.queue?.length
  return { task, reply, notes, partial, changes: changed.size, outstanding, queued, blocked: queued || outstanding > 0 }
}
export type ReviewResult = ReturnType<typeof reviewResult>

export function ReviewResultRow({
  result,
  number,
  checked,
  change,
  byline,
  open,
  inspect,
  discuss,
}: {
  result: ReviewResult
  number: number
  checked: boolean
  change: ((value: boolean) => void) | undefined
  byline: string
  open: () => void
  inspect: (() => void) | undefined
  discuss: (() => void) | undefined
}) {
  const { task, reply, notes, outstanding, queued, partial, changes } = result
  const heading = useId()
  return (
    <section className="collab-block collab-result" tabIndex={-1} aria-labelledby={heading} data-confirmed={checked ? '' : undefined}>
      <div className="collab-result-head" id={heading}>
        <span className="collab-ordinal">{formatNumber(number)}</span>
        <strong>
          <VisibleText text={task.title || task.id} />
        </strong>
        <span className="collab-detail">
          <VisibleText text={byline} />
        </span>
      </div>
      <blockquote className="collab-quote" tabIndex={0} aria-label={COPY.source} aria-describedby={heading}>
        <VisibleText text={reply} />
      </blockquote>
      {outstanding > 0 && (
        <div className="collab-line">
          <StatusWord tone="waiting">{COPY.notes(outstanding)}</StatusWord>
          {!inspect && <span>{COPY.restricted}</span>}
        </div>
      )}
      {queued && <StatusWord tone="waiting">{COPY.queue}</StatusWord>}
      {inspect && (changes > 0 || partial || !!notes?.reviewed) && (
        <p className="collab-detail">
          {[changes ? COPY.changed(changes) : '', partial ? COPY.partial : '', notes?.reviewed ? COPY.checked(notes.reviewed) : '']
            .filter(Boolean)
            .join(' · ')}
        </p>
      )}
      <div className="collab-actions">
        {inspect && (
          <Button
            size="sm"
            variant={outstanding ? 'outline' : 'ghost'}
            icon={DiffGlyph}
            onClick={inspect}
            aria-label={outstanding ? COPY.handle : COPY.examine}
            aria-describedby={heading}>
            {outstanding ? COPY.handle : COPY.inspectShort}
          </Button>
        )}
        <Button size="sm" variant="ghost" icon={ArrowUpRight} onClick={open} aria-label={COPY.open} aria-describedby={heading}>
          {COPY.original}
        </Button>
        {discuss && (
          <Button size="sm" variant="ghost" icon={MessagesSquare} onClick={discuss} aria-label={COPY.discuss} aria-describedby={heading}>
            {COPY.review}
          </Button>
        )}
      </div>
      {change && (
        <Checkbox
          className="collab-review-accept"
          checked={checked}
          label={COPY.accept}
          aria-label={COPY.acceptTitle(formatNumber(number))}
          aria-describedby={heading}
          onChange={event => change(event.target.checked)}
        />
      )}
    </section>
  )
}

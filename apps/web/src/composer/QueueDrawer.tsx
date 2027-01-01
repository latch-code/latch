import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react'
import type { PromptQueueItem, QueuedPromptContent } from '@latch-code/protocol'
import { ArrowDown, ArrowUp, GripVertical, ListOrdered } from 'lucide-react'
import {
  AlertGlyph,
  Button,
  ChevronDownGlyph,
  ChevronRightGlyph,
  ClipGlyph,
  Collapse,
  Drawer,
  EditGlyph,
  Icon,
  IconButton,
  InlineNotice,
  Menu,
  MOTION,
  SendGlyph,
  Tooltip,
  TrashGlyph,
  type MenuSection,
} from '@latch-code/ui'
import { ApiError, errorMessage, inlineError } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { useMinuteValue } from '../core/hostClock.ts'
import { defineCopy, formatNumber } from '../core/i18n.ts'
import { dueTime } from '../format.ts'
import { useLasting } from '../hooks/useMounted.ts'
import { VisibleText, escapeHiddenCharacters } from '../components/VisibleText.tsx'
import { rowOf } from '../components/overlays.tsx'
import { useClipped } from '../components/useClipped.ts'

const CONTINUE_QUEUE_REASON = /^发送第一条后，后续消息将依次发送$/u

function trimConfirmSuffix(reason: string | undefined): string | undefined {
  if (!reason || CONTINUE_QUEUE_REASON.test(reason)) return undefined
  const trimmed = reason.replace(/[，,。]?\s*请(?:确认|核对|检查)(?:队列|后(?:继续)?发送)[。.]?$/u, '').trim()
  return trimmed || undefined
}

const COPY = defineCopy(
  {
    attachments: (count: number) => `${formatNumber(count)} 个附件`,
    paused: '已暂停 · 请确认队列',
    awaitingNextTurn: '下一轮完成后自动发送',
    awaitingGoal: '目标结束后发送',
    sendsAt: (time: string) => `${time} 发送`,
    deliveryUnknown: '发送结果未确认',
    checkQueue: '未发送 · 请检查排队内容',
    next: (count: number) => `接下来 · ${formatNumber(count)}`,
    more: (count: number) => `查看更多（还剩 ${formatNumber(count)} 条）`,
    removedUnknown: '排队项已移除；此前的发送结果仍未确认，请核对会话记录。',
    queue: '排队发送',
    expand: '展开排队消息',
    collapse: '收起排队消息',
    sending: '正在发送',
    notSent: (reason: string) => `未发送：${reason}`,
    changed: '权限或会话已变化',
    retry: '重试',
    sendNow: '发送',
    sendNowHint: '立即开始发送这条消息',
    confirmQueue: '确认恢复',
    confirmQueueAll: (count: number) => `确认全部恢复 (${formatNumber(count)})`,
    armRunningSummary: (cause: string | undefined, count: number) =>
      `${cause ? `${cause} · ` : ''}${count > 1 ? '确认后恢复排队，本轮完成将依次自动发送' : '确认后恢复排队，本轮完成将自动发送'}`,
    armIdleSummary: (cause: string | undefined, count: number) =>
      `${cause ? `${cause} · ` : ''}${count > 1 ? '确认后恢复排队，下一轮完成将依次自动发送' : '确认后恢复排队，下一轮完成将自动发送'}`,
    pausedSummaryReadOnly: (cause: string | undefined) => cause ?? '排队已暂停',
    resumeUnsupported: '当前电脑暂不支持直接恢复排队，请等空闲时手动发送或更新应用。',
    uncertainHeadNotice: '第 1 条发送结果未确认，请核对会话记录后再重试或移除。',
    steerUnknownNotice: '追加结果未确认，请核对会话记录并移除后再继续。',
    droppedAllNotice: '全部排队消息因权限或配置变化无法发送。',
    droppedSomeNotice: (count: number, hasParked: boolean) =>
      hasParked
        ? `有 ${formatNumber(count)} 条失效消息阻塞队列，移除后可确认恢复。`
        : `有 ${formatNumber(count)} 条失效消息阻塞队列，移除后恢复正常排队。`,
    removeDropped: (count: number) => (count === 1 ? '移除失效项' : `移除 ${formatNumber(count)} 条失效项`),
    clear: '清空',
    clearAll: '清空队列',
    confirmClearPrompt: (count: number, hasUnknown: boolean) =>
      hasUnknown ? `确认清空全部 ${formatNumber(count)} 条（含未确认项）？` : `确认清空全部 ${formatNumber(count)} 条排队消息？`,
    confirmClear: '确认清空',
    cancel: '取消',
    steerHint: '追加到正在运行的这一轮',
    steer: '引导',
    interrupt: '打断并发送',
    steerUnavailable: '本轮暂不能从队列引导',
    steerAttachmentsUnavailable: '本轮不能接收附件',
    steerItemUnavailable: '本轮不能接收这条消息',
    order: '调整顺序',
    actions: '排队消息操作',
    up: '上移',
    down: '下移',
    edit: '编辑',
    editing: '编辑中',
    remove: '移除',
  },
  {
    attachments: (count: number) => (count === 1 ? '1 attachment' : `${formatNumber(count)} attachments`),
    paused: 'Paused · Confirm queue',
    awaitingNextTurn: 'Sends after next turn',
    awaitingGoal: 'Sends after the goal ends',
    sendsAt: (time: string) => `Sends ${time}`,
    deliveryUnknown: 'Delivery unconfirmed',
    checkQueue: 'Unsent · Review the queue',
    next: (count: number) => `Up next · ${formatNumber(count)}`,
    more: (count: number) => `Show more (${formatNumber(count)} left)`,
    removedUnknown: 'Removed from the queue. The earlier send is still unconfirmed. Check the conversation.',
    queue: 'Queued messages',
    expand: 'Expand queued messages',
    collapse: 'Collapse queued messages',
    sending: 'Sending',
    notSent: (reason: string) => `Unsent · ${reason}`,
    changed: 'Permissions or session changed',
    retry: 'Retry',
    sendNow: 'Send',
    sendNowHint: 'Send this message now',
    confirmQueue: 'Confirm queue',
    confirmQueueAll: (count: number) => `Confirm all (${formatNumber(count)})`,
    armRunningSummary: (cause: string | undefined, count: number) =>
      `${cause ? `${cause} · ` : ''}${count > 1 ? 'Confirm to resume; will send in order after this turn' : 'Confirm to resume; will send after this turn'}`,
    armIdleSummary: (cause: string | undefined, count: number) =>
      `${cause ? `${cause} · ` : ''}${count > 1 ? 'Confirm to resume; will send in order after the next turn' : 'Confirm to resume; will send after the next turn'}`,
    pausedSummaryReadOnly: (cause: string | undefined) => cause ?? 'Queue paused',
    resumeUnsupported: 'This computer cannot restore a paused queue without sending. Send manually when idle or update Latch.',
    uncertainHeadNotice: 'The first message’s delivery is unconfirmed. Check the conversation, then retry or remove it.',
    steerUnknownNotice: 'An added message is unconfirmed. Check the conversation and remove it before resuming.',
    droppedAllNotice: 'No queued messages can be sent after permission or session changes.',
    droppedSomeNotice: (count: number, hasParked: boolean) =>
      `${formatNumber(count)} unsent ${count === 1 ? 'message blocks' : 'messages block'} the queue. ${hasParked ? 'Remove to confirm the rest.' : 'Remove to continue.'}`,
    removeDropped: (count: number) => (count === 1 ? 'Remove unsent' : `Remove ${formatNumber(count)} unsent`),
    clear: 'Clear',
    clearAll: 'Clear queue',
    confirmClearPrompt: (count: number, hasUnknown: boolean) =>
      hasUnknown
        ? `Clear all ${formatNumber(count)} messages (including unconfirmed)?`
        : `Clear all ${formatNumber(count)} queued messages?`,
    confirmClear: 'Clear all',
    cancel: 'Cancel',
    steerHint: 'Add to the running turn',
    steer: 'Steer',
    interrupt: 'Interrupt and send',
    steerUnavailable: 'Queue steering unavailable for this turn',
    steerAttachmentsUnavailable: 'This turn cannot receive attachments',
    steerItemUnavailable: 'This turn cannot receive this message',
    order: 'Reorder',
    actions: 'Queued message actions',
    up: 'Move up',
    down: 'Move down',
    edit: 'Edit',
    editing: 'Editing',
    remove: 'Remove',
  },
)

/** Each line has its own clipping boundary, including a long reason supplied by the Host. */
function QueueText({ text, reason = false }: { text: string; reason?: boolean }) {
  const [ref, clipped] = useClipped<HTMLSpanElement>(text)
  return (
    <Tooltip content={clipped ? escapeHiddenCharacters(text) : undefined} describe={false}>
      <span ref={ref} className={reason ? 'prompt-queue-reason' : 'prompt-queue-text'} tabIndex={clipped ? 0 : undefined}>
        <VisibleText text={text} />
      </span>
    </Tooltip>
  )
}

function QueueRow({ open, arrived, children }: { open: boolean; arrived: boolean; children: ReactNode }) {
  const [entered, setEntered] = useState(!arrived)
  useEffect(() => {
    if (entered) return undefined
    const frame = requestAnimationFrame(() => setEntered(true))
    return () => cancelAnimationFrame(frame)
  }, [entered])
  return (
    <li aria-hidden={!open || undefined}>
      <Collapse open={open && entered}>{children}</Collapse>
    </li>
  )
}

// Only the presentation is batched. A move always uses the complete Host order and its original revision.
const QUEUE_BATCH = 24
const QUEUE_DRAG = 'application/x-latch-queue-item'

interface QueueDrag {
  from: number
  order: string[]
  revision: number
  marker?: { row: number; edge: 'before' | 'after' } | undefined
}

/** Paint the edge under the pointer, even if the other side of the gap has already scrolled out of view. */
function insertion(event: DragEvent, from: number, row: number) {
  const { top, height } = event.currentTarget.getBoundingClientRect()
  const middle = top + height / 2
  const after = event.clientY > middle || (event.clientY === middle && row > from)
  const gap = row + (after ? 1 : 0)
  const to = gap > from ? gap - 1 : gap
  return { to, marker: to === from ? undefined : { row, edge: after ? ('after' as const) : ('before' as const) } }
}

/** Retain removed rows only for the shared 140ms disclosure exit; their controls are already inert. */
function QueueRows({
  items,
  reveal,
  render,
}: {
  items: PromptQueueItem[]
  reveal: string | undefined
  render(item: PromptQueueItem, index: number): ReactNode
}) {
  const [limit, setLimit] = useState(QUEUE_BATCH)
  const [previous, setPrevious] = useState(items)
  const [rows, setRows] = useState(() => items.map((item, index) => ({ item, index, arrived: false })))
  if (previous !== items) {
    const priorIds = new Set(previous.map(item => item.id))
    setPrevious(items)
    // Keep exiting rows at their old positions and fill the other slots in the new order in one pass.
    const live = new Set(items.map(item => item.id))
    const next = items.map((item, index) => ({ item, index, arrived: !priorIds.has(item.id) }))
    let cursor = 0
    const merged = rows.map(row => (live.has(row.item.id) ? next[cursor++]! : { ...row, index: -1 }))
    setRows(merged.concat(next.slice(cursor)))
  }
  const leaving = rows
    .filter(row => row.index < 0)
    .map(row => row.item.id)
    .join(',')
  // The summary may point beyond the first page. Reveal just enough, keeping subsequent scrolling batched.
  const required = reveal ? items.findIndex(item => item.id === reveal) + 1 : 0
  if (required > limit) setLimit(required)
  let liveShown = 0
  let exitingShown = 0
  const shownRows = rows.filter(row => (row.index >= 0 ? liveShown++ < limit : exitingShown++ < QUEUE_BATCH))
  useEffect(() => {
    if (!leaving) return undefined
    const timer = setTimeout(() => setRows(current => current.filter(row => row.index >= 0)), MOTION.panelExit)
    return () => clearTimeout(timer)
  }, [leaving])
  return (
    <div
      className="prompt-queue-list"
      onScroll={({ currentTarget }) => {
        const { scrollHeight, scrollTop, clientHeight } = currentTarget
        if (limit < items.length && scrollTop + 2 * clientHeight >= scrollHeight) setLimit(limit + QUEUE_BATCH)
      }}>
      <ol>
        {shownRows.map(row => (
          <QueueRow key={row.item.id} open={row.index >= 0} arrived={row.arrived && row.index < QUEUE_BATCH}>
            {render(row.item, row.index)}
          </QueueRow>
        ))}
      </ol>
      {items.length > limit && (
        <Button size="xs" variant="ghost" onClick={() => setLimit(limit + QUEUE_BATCH)}>
          {COPY.more(items.length - limit)}
        </Button>
      )}
    </div>
  )
}

interface QueueDrawerProps {
  sessionId: string
  items: PromptQueueItem[]
  canSend: boolean
  deliveryBlocked?: string | undefined
  canRemove: boolean
  queueControl: boolean
  queueResume?: boolean | undefined
  runId?: string | undefined
  steerRunId?: string | undefined
  steerAttachments?: boolean | undefined
  /** The run that can be stopped for the first waiting item, where the Host does that. */
  interruptRunId?: string | undefined
  /** The run was asked to stop: it takes nothing more, and nothing says so here. */
  stopping?: boolean | undefined
  running: boolean
  /** The running turn is a goal's: it ends only with the goal. */
  goalActive?: boolean | undefined
  hasApprovals?: boolean | undefined
  onEdit: ((id: string, content: QueuedPromptContent) => void) | undefined
  editingId?: string | undefined
  onRemovedUnknown(message: string): void
  onChanged(): Promise<void>
}

/** The Host answers once the run has really ended; its own stop gives up after half a minute. */
const INTERRUPT_TIMEOUT_MS = 60_000

/** The open panel belongs to one non-empty queue. Switching sessions or draining it also ends in-flight reads. */
export function QueueDrawer(props: QueueDrawerProps) {
  return props.items.length ? <SessionQueue key={props.sessionId} {...props} /> : null
}

interface QueueSummary {
  allFreeOfDelivery: boolean
  hasWaitingFree: boolean
  hasSending: boolean
  hasUnknownDelivery: boolean
  hasSteerUnknown: boolean
  uncertainHead: PromptQueueItem | undefined
  droppedItems: PromptQueueItem[]
  parkedTotal: number
  resumable: PromptQueueItem[]
  resumableIds: ReadonlySet<string>
  unknown: PromptQueueItem | undefined
  dropped: PromptQueueItem | undefined
  parked: PromptQueueItem | undefined
  /** The one that waits for its time (`sendAt`), listed last. */
  timed: PromptQueueItem | undefined
  /** The others, in the order they are sent. */
  ordered: readonly PromptQueueItem[]
  clearKey: string
}

/** Single-pass queue analysis memoized per items snapshot. */
function analyzeQueue(items: readonly PromptQueueItem[], revision: number): QueueSummary {
  let allFreeOfDelivery = true
  let hasWaitingFree = false
  let hasSending = false
  let hasUnknownDelivery = false
  let hasSteerUnknown = false
  let parkedTotal = 0
  let unknown: PromptQueueItem | undefined
  let dropped: PromptQueueItem | undefined
  let parked: PromptQueueItem | undefined
  let timed: PromptQueueItem | undefined
  const ordered: PromptQueueItem[] = []
  const droppedItems: PromptQueueItem[] = []
  const resumable: PromptQueueItem[] = []
  const ids: string[] = []
  let prefixOpen = true

  for (const item of items) {
    ids.push(item.id)
    if (item.sendAt !== undefined) {
      timed = item
      continue
    }
    ordered.push(item)
    if (item.delivery) {
      allFreeOfDelivery = false
      if (item.delivery === 'sending') hasSending = true
      if (item.delivery === 'steer-unknown') {
        hasSteerUnknown = true
        hasUnknownDelivery = true
        unknown ??= item
      } else if (item.delivery === 'uncertain') {
        hasUnknownDelivery = true
        unknown ??= item
      }
      prefixOpen = false
    } else if (item.state === 'dropped') {
      dropped ??= item
      droppedItems.push(item)
      prefixOpen = false
    } else if (item.state === 'waiting') {
      hasWaitingFree = true
    } else if (item.state === 'parked') {
      parkedTotal++
      parked ??= item
      if (prefixOpen) resumable.push(item)
    }
  }
  // Resolve invalid (`dropped`), in-flight (`sending`), or unconfirmed items first so confirmation always restores the entire list.
  const effectiveResumable = !allFreeOfDelivery || hasSteerUnknown || droppedItems.length > 0 ? [] : resumable
  return {
    allFreeOfDelivery,
    hasWaitingFree,
    hasSending,
    hasUnknownDelivery,
    hasSteerUnknown,
    uncertainHead: items[0]?.delivery === 'uncertain' ? items[0] : undefined,
    droppedItems,
    parkedTotal,
    resumable: effectiveResumable,
    resumableIds: new Set(effectiveResumable.map(entry => entry.id)),
    unknown,
    dropped,
    parked,
    timed,
    ordered,
    clearKey: `${revision}:${ids.join(',')}`,
  }
}

function SessionQueue({
  sessionId,
  items,
  canSend,
  deliveryBlocked,
  canRemove,
  queueControl,
  queueResume,
  runId,
  steerRunId,
  steerAttachments,
  interruptRunId,
  stopping = false,
  running,
  goalActive = false,
  hasApprovals,
  onEdit,
  editingId,
  onRemovedUnknown,
  onChanged,
}: QueueDrawerProps) {
  const api = useApi()
  const [expanded, setExpanded] = useState(false)
  const [reveal, setReveal] = useState<string>()
  const toggleRef = useRef<HTMLButtonElement>(null)
  const barRef = useRef<HTMLDivElement>(null)
  const restoreFocusToToggle = useRef(false)
  const blockedRow = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (!reveal) return
    const row = blockedRow.current
    const list = row?.closest('.prompt-queue-list')
    if (row && list) {
      const top = row.getBoundingClientRect().top - list.getBoundingClientRect().top
      list.scrollTop += top - (list.clientHeight - row.offsetHeight) / 2
      row.focus({ preventScroll: true })
    }
    setReveal(undefined)
  }, [reveal])
  const panelId = useId()
  const summaryId = useId()
  const [busy, setBusy] = useState<string | null>(null),
    [notice, setNotice] = useState<{ cause: unknown }>()
  // An item that was to go after an interrupt, and why it did not.
  const [unsent, setUnsent] = useState<{ id: string; text: string }>()
  const [confirmClearKey, setConfirmClearKey] = useState<string | null>(null)
  const changing = useRef(false)
  const [drag, setDrag] = useState<QueueDrag | null>(null)
  const revision = items[0]?.orderRevision ?? 0
  const analysis = useMemo(() => analyzeQueue(items, revision), [items, revision])
  const idle = !editingId && busy === null
  const canOrder = queueControl && canSend && analysis.ordered.length > 1 && analysis.allFreeOfDelivery
  const {
    allFreeOfDelivery,
    clearKey,
    hasSteerUnknown,
    uncertainHead,
    droppedItems,
    parkedTotal,
    resumable,
    resumableIds,
    unknown,
    dropped,
    parked,
    timed,
    ordered,
    hasWaitingFree,
    hasSending,
    hasUnknownDelivery,
  } = analysis
  const due = useMinuteValue(now => (timed ? dueTime(Date.parse(timed.sendAt!), now) : ''))
  const confirmingClear = expanded && confirmClearKey === clearKey && idle
  // A refresh can unmount the drag source without ever delivering dragend.
  if (
    drag
    && (!idle
      || !canOrder
      || drag.revision !== revision
      || drag.order.length !== ordered.length
      || ordered.some((item, i) => item.id !== drag.order[i]))
  ) {
    setDrag(null)
  }
  const queuePath = `tasks/${encodeURIComponent(sessionId)}/queue`
  const editRead = useRef<AbortController | undefined>(undefined)
  useLasting(() => () => editRead.current?.abort(), [])
  const openEditor = async (item: PromptQueueItem, path: string) => {
    if (changing.current || editRead.current) return
    const controller = new AbortController()
    editRead.current = controller
    setBusy(item.id + '/edit')
    setNotice(undefined)
    try {
      const content = await api<QueuedPromptContent>(path, { signal: controller.signal })
      if (!controller.signal.aborted) onEdit?.(item.id, content)
    } catch (cause) {
      if (!controller.signal.aborted) setNotice({ cause })
    } finally {
      editRead.current = undefined
      if (!controller.signal.aborted) setBusy(null)
    }
  }
  const canResumeApi = queueResume ?? queueControl
  const activeRunId = runId ?? steerRunId
  const canSteerRun = running && queueControl && !!steerRunId
  const steerable = (item: PromptQueueItem) =>
    canSteerRun
    && item.canSteer === true
    && (!item.attachmentCount || steerAttachments === true)
    && !item.delivery
    && item.state !== 'dropped'
  const firstWaiting = ordered.find(item => item.state === 'waiting' && !item.delivery)
  // The button stays in its place while its own request stops the run.
  const interrupting = items.find(item => busy === item.id + '/interrupt')
  const interruptId = (
    interrupting
    ?? (canSend && running && !stopping && interruptRunId !== undefined && firstWaiting && !steerable(firstWaiting)
      ? firstWaiting
      : undefined)
  )?.id
  const showSteerUnavailable = canSend && running && !stopping && !canSteerRun && hasWaitingFree && interruptId === undefined
  const canConfirm = canSend && canResumeApi && resumable.length > 0 && (!running || !!activeRunId)
  const sharedPauseRaw = resumable[0]?.reason ?? parked?.reason
  const sharedCause = trimConfirmSuffix(sharedPauseRaw)
  const confirmLabel = resumable.length === 1 ? COPY.confirmQueue : COPY.confirmQueueAll(resumable.length)
  const barSummary = hasSteerUnknown
    ? COPY.steerUnknownNotice
    : uncertainHead
      ? COPY.uncertainHeadNotice
      : droppedItems.length > 0
        ? droppedItems.length === items.length
          ? COPY.droppedAllNotice
          : COPY.droppedSomeNotice(droppedItems.length, parkedTotal > 0)
        : resumable.length > 0
          ? canConfirm
            ? running
              ? COPY.armRunningSummary(sharedCause, resumable.length)
              : COPY.armIdleSummary(sharedCause, resumable.length)
            : canSend && !canResumeApi
              ? COPY.resumeUnsupported
              : COPY.pausedSummaryReadOnly(sharedCause ?? sharedPauseRaw)
          : undefined
  const showBar = !!barSummary
  const barTone = droppedItems.length > 0 && !hasSteerUnknown && !uncertainHead ? 'error' : 'warn'
  const showFooterClear = !showBar && canRemove && items.length > 1
  const blocked = unknown ?? dropped ?? parked
  const status = unknown
    ? COPY.deliveryUnknown
    : dropped
      ? COPY.checkQueue
      : parked
        ? COPY.paused
        : hasSending
          ? COPY.sending
          : timed
            ? COPY.sendsAt(due)
            : !hasWaitingFree
              ? undefined
              : !running
                ? COPY.awaitingNextTurn
                : goalActive
                  ? COPY.awaitingGoal
                  : undefined
  const tone = unknown ? 'warn' : dropped ? 'error' : parked ? 'warn' : undefined
  const queueHealthy = !parked && !dropped && allFreeOfDelivery
  const error = notice && inlineError(notice.cause)
  useLayoutEffect(() => {
    if (!showBar && restoreFocusToToggle.current) {
      restoreFocusToToggle.current = false
      toggleRef.current?.focus({ preventScroll: true })
    }
  }, [showBar])
  const change = async (id: string, write: () => Promise<unknown>) => {
    if (changing.current) return
    changing.current = true
    restoreFocusToToggle.current = Boolean(barRef.current && document.activeElement && barRef.current.contains(document.activeElement))
    setBusy(id)
    setNotice(undefined)
    setUnsent(undefined)
    setConfirmClearKey(null)
    try {
      await write()
    } catch (cause) {
      restoreFocusToToggle.current = false
      setNotice({ cause })
    }
    try {
      // A lost response or another device's reorder may already have changed the authoritative list.
      await onChanged()
    } catch (cause) {
      restoreFocusToToggle.current = false
      setNotice(previous => previous ?? { cause })
    } finally {
      changing.current = false
      setBusy(null)
    }
  }
  const move = (from: number, to: number, baseOrder = ordered.map(item => item.id), baseRevision = revision) => {
    if (!canOrder || !idle || changing.current || from === to) return
    const id = baseOrder[from]
    if (!id || !baseOrder[to]) return
    const order = baseOrder.slice()
    order.splice(from, 1)
    order.splice(to, 0, id)
    void change(id + '/order', () => api(queuePath, { method: 'PUT', body: { baseOrder, order, baseRevision } }))
  }
  const resumeQueue = () => {
    if (!canConfirm || !idle || deliveryBlocked) return
    void change('queue/resume', () =>
      api(queuePath + '/resume', {
        method: 'POST',
        body: {
          orderRevision: revision,
          items: resumable.map(entry => ({ id: entry.id, contentRevision: entry.contentRevision ?? 0 })),
          mode: 'arm',
          ...(running && activeRunId ? { runId: activeRunId } : {}),
        },
      }),
    )
  }
  const interrupt = (item: PromptQueueItem, itemPath: string) => {
    void change(item.id + '/interrupt', async () => {
      try {
        await api(itemPath + '/interrupt', {
          method: 'POST',
          body: { runId: interruptRunId, contentRevision: item.contentRevision ?? 0 },
          timeoutMs: INTERRUPT_TIMEOUT_MS,
        })
      } catch (cause) {
        if (!(cause instanceof ApiError && cause.code === 'queue-run-unsettled')) throw cause
        setUnsent({ id: item.id, text: errorMessage(cause) })
      }
    })
  }
  const clearItems = (scope: 'all' | 'dropped', target: readonly PromptQueueItem[]) => {
    if (!canRemove || !idle || !target.length) return
    const ids = target.map(entry => entry.id)
    void change(`queue/clear/${scope}`, async () => {
      if (canResumeApi) {
        const result = await api<{ deliveryUnknownCount?: number }>(queuePath + '/clear', {
          method: 'POST',
          body: { scope, orderRevision: revision, ids },
        })
        if (result.deliveryUnknownCount) onRemovedUnknown(COPY.removedUnknown)
        return
      }
      let unknownRemoved = false
      for (const id of ids) {
        const result = await api<{ deliveryUnknown?: boolean }>(`${queuePath}/${encodeURIComponent(id)}`, { method: 'DELETE' })
        if (result.deliveryUnknown) unknownRemoved = true
      }
      if (unknownRemoved) onRemovedUnknown(COPY.removedUnknown)
    })
  }
  return (
    <Drawer className="prompt-queue" label={COPY.queue} data-tone={tone}>
      <Button
        ref={toggleRef}
        variant="ghost"
        block
        className="prompt-queue-toggle"
        aria-label={expanded ? COPY.collapse : COPY.expand}
        aria-expanded={expanded}
        aria-controls={panelId}
        aria-describedby={summaryId}
        onClick={() => {
          setDrag(null)
          setConfirmClearKey(null)
          if (!expanded) setReveal(blocked?.id)
          setExpanded(open => !open)
        }}>
        <Icon icon={tone ? AlertGlyph : ListOrdered} size={16} />
        <span className="prompt-queue-summary" role="status" aria-atomic="true" id={summaryId}>
          <span className="prompt-queue-title">{COPY.next(items.length)}</span>
          {status && <span className="prompt-queue-state">{status}</span>}
        </span>
        <Icon icon={expanded ? ChevronDownGlyph : ChevronRightGlyph} size={14} />
      </Button>
      <Collapse id={panelId} open={expanded} lazy onReveal={() => setExpanded(true)} aria-hidden={!expanded || undefined}>
        {showBar && (
          <div
            ref={barRef}
            className="prompt-queue-bar"
            data-tone={barTone}
            onKeyDown={event => {
              if (event.key === 'Escape' && confirmingClear) {
                event.stopPropagation()
                setConfirmClearKey(null)
              }
            }}>
            {confirmingClear ? (
              <>
                <span className="prompt-queue-bar-copy">{COPY.confirmClearPrompt(items.length, hasUnknownDelivery || hasSending)}</span>
                <span className="prompt-queue-bar-actions">
                  <Button size="xs" variant="ghost" disabled={!idle} onClick={() => setConfirmClearKey(null)}>
                    {COPY.cancel}
                  </Button>
                  <Button
                    size="xs"
                    variant="danger"
                    loading={busy === 'queue/clear/all'}
                    disabled={!idle}
                    onClick={() => clearItems('all', items)}>
                    {COPY.confirmClear}
                  </Button>
                </span>
              </>
            ) : (
              <>
                <span className="prompt-queue-bar-copy">
                  <VisibleText text={barSummary} />
                </span>
                <span className="prompt-queue-bar-actions">
                  {canConfirm && (
                    <Button
                      size="xs"
                      variant={hasApprovals ? 'outline' : 'primary'}
                      tooltip={deliveryBlocked}
                      loading={busy === 'queue/resume'}
                      disabled={!!deliveryBlocked || !idle}
                      onClick={resumeQueue}>
                      {confirmLabel}
                    </Button>
                  )}
                  {canRemove && droppedItems.length > 0 && (
                    <Button
                      size="xs"
                      variant="outline"
                      loading={busy === 'queue/clear/dropped'}
                      disabled={!idle}
                      onClick={() => clearItems('dropped', droppedItems)}>
                      {COPY.removeDropped(droppedItems.length)}
                    </Button>
                  )}
                  {canRemove && items.length > 1 && droppedItems.length < items.length && (
                    <Button size="xs" variant="ghost" disabled={!idle} onClick={() => setConfirmClearKey(clearKey)}>
                      {COPY.clear}
                    </Button>
                  )}
                </span>
              </>
            )}
          </div>
        )}
        {showSteerUnavailable && <p className="prompt-queue-steer-hint">{COPY.steerUnavailable}</p>}
        <QueueRows
          items={items}
          reveal={reveal}
          render={(item, index) => {
            const itemPath = `${queuePath}/${encodeURIComponent(item.id)}`
            const previous = items[index - 1]
            const coveredByBar =
              showBar
              && resumableIds.has(item.id)
              && (!item.reason || item.reason === sharedPauseRaw || CONTINUE_QUEUE_REASON.test(item.reason))
            const repeatedPause =
              !coveredByBar
              && item.state === 'parked'
              && !item.delivery
              && previous?.state === 'parked'
              && !previous.delivery
              && previous.reason === item.reason
            const steerAttachmentsBlocked = !!item.attachmentCount && !steerAttachments
            const canSteer = steerable(item)
            const canInterrupt = item.id === interruptId
            const canRetry = !running && index === 0 && item.delivery === 'uncertain'
            const waitsForTime = item.sendAt !== undefined
            const canSendNow =
              !running
              && !item.delivery
              && (waitsForTime
                || (index === 0 && ((queueHealthy && item.state === 'waiting') || (!canResumeApi && item.state === 'parked'))))
            const rowBlocked = item.state === 'dropped' || item.delivery === 'uncertain' || item.delivery === 'steer-unknown'
            const neighbors = [
              { to: index - 1, label: COPY.up, icon: ArrowUp },
              { to: index + 1, label: COPY.down, icon: ArrowDown },
            ]
            const selected = item.id === editingId
            const editable = canSend && !!onEdit && item.state !== 'dropped' && !item.delivery
            const remove = () => {
              void change(item.id + '/remove', async () => {
                const result = await api<{ deliveryUnknown?: boolean }>(itemPath, { method: 'DELETE' })
                if (result.deliveryUnknown) onRemovedUnknown(COPY.removedUnknown)
              })
            }
            // One list of the row's actions: the grip opens it, and so do a right click and a press and hold on the row.
            const sections: MenuSection[] = idle
              ? [
                  {
                    id: 'order',
                    items:
                      canOrder && index >= 0 && !waitsForTime
                        ? neighbors.flatMap(({ to, label, icon }) =>
                            ordered[to] ? [{ id: ordered[to].id, label, icon, onSelect: () => move(index, to) }] : [],
                          )
                        : [],
                  },
                  {
                    id: 'item',
                    items: [
                      ...(editable
                        ? [{ id: 'edit', label: COPY.edit, icon: EditGlyph, onSelect: () => void openEditor(item, itemPath) }]
                        : []),
                      ...(canRemove ? [{ id: 'remove', label: COPY.remove, icon: TrashGlyph, onSelect: remove }] : []),
                    ],
                  },
                ]
              : []
            const hasMenu = sections.some(section => section.items.length > 0)
            return (
              <div
                className="prompt-queue-row"
                ref={item.id === reveal ? blockedRow : undefined}
                tabIndex={-1}
                aria-current={selected || undefined}
                data-blocked={rowBlocked ? '' : undefined}
                data-dragging={drag?.from === index ? '' : undefined}
                data-drop={drag?.marker?.row === index ? drag.marker.edge : undefined}
                onDragOver={event => {
                  if (!drag || index < 0 || waitsForTime || !event.dataTransfer.types.includes(QUEUE_DRAG)) return
                  event.preventDefault()
                  event.dataTransfer.dropEffect = 'move'
                  const { marker } = insertion(event, drag.from, index)
                  if (drag.marker?.row !== marker?.row || drag.marker?.edge !== marker?.edge) setDrag({ ...drag, marker })
                }}
                onDragLeave={event => {
                  if (
                    drag?.marker?.row !== index
                    || (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))
                  )
                    return
                  setDrag({ ...drag, marker: undefined })
                }}
                onDrop={event => {
                  if (!drag || index < 0 || waitsForTime || !event.dataTransfer.types.includes(QUEUE_DRAG)) return
                  event.preventDefault()
                  event.stopPropagation()
                  move(drag.from, insertion(event, drag.from, index).to, drag.order, drag.revision)
                  setDrag(null)
                }}>
                {canOrder && waitsForTime && <span className="prompt-queue-no-grip" aria-hidden="true" />}
                {canOrder && index >= 0 && !waitsForTime ? (
                  <Menu
                    label={COPY.actions}
                    context={rowOf('.prompt-queue-row')}
                    trigger={props => (
                      <IconButton
                        {...props}
                        className="prompt-queue-grip"
                        label={COPY.order}
                        icon={GripVertical}
                        size="xs"
                        disabled={!idle}
                        draggable={idle}
                        onDragStart={event => {
                          if (!idle || changing.current) {
                            event.preventDefault()
                            return
                          }
                          event.dataTransfer.setData(QUEUE_DRAG, 'move')
                          event.dataTransfer.effectAllowed = 'move'
                          setDrag({ from: index, order: ordered.map(entry => entry.id), revision })
                        }}
                        onDragEnd={() => setDrag(null)}
                      />
                    )}
                    sections={sections}
                  />
                ) : (
                  hasMenu && <Menu label={COPY.actions} context={rowOf('.prompt-queue-row')} sections={sections} />
                )}
                <div className="prompt-queue-content">
                  <div className="prompt-queue-line">
                    {item.text && <QueueText text={item.text} />}
                    {!!item.attachmentCount && (
                      <span className={item.text ? 'prompt-queue-files' : 'prompt-queue-text'}>
                        <Icon icon={ClipGlyph} size={12} />
                        {COPY.attachments(item.attachmentCount)}
                      </span>
                    )}
                  </div>
                  {waitsForTime && <QueueText reason text={COPY.sendsAt(due)} />}
                  {item.state === 'dropped' && <QueueText reason text={COPY.notSent(item.reason ?? COPY.changed)} />}
                  {(item.delivery === 'steer-unknown' || item.delivery === 'uncertain') && !item.reason && (
                    <QueueText reason text={COPY.deliveryUnknown} />
                  )}
                  {(item.state === 'parked' || item.delivery === 'sending')
                    && item.reason
                    && !coveredByBar
                    && (repeatedPause ? (
                      <span className="sr-only">
                        <VisibleText text={item.reason} />
                      </span>
                    ) : (
                      <QueueText reason text={item.reason} />
                    ))}
                  {unsent?.id === item.id && <QueueText reason text={unsent.text} />}
                  {canSend && canSteerRun && !canSteer && !canInterrupt && !waitsForTime && item.state === 'waiting' && !item.delivery && (
                    <QueueText reason text={steerAttachmentsBlocked ? COPY.steerAttachmentsUnavailable : COPY.steerItemUnavailable} />
                  )}
                </div>
                {selected ? (
                  <span className="prompt-queue-editing">{COPY.editing}</span>
                ) : (
                  <span className="prompt-queue-actions">
                    {canInterrupt && (
                      <Button
                        size="xs"
                        variant="ghost"
                        icon={SendGlyph}
                        tooltip={deliveryBlocked}
                        loading={item === interrupting}
                        disabled={!!deliveryBlocked || !idle}
                        onClick={() => interrupt(item, itemPath)}>
                        {COPY.interrupt}
                      </Button>
                    )}
                    {(canSteer || canSendNow || canRetry) && canSend && !canInterrupt && (
                      <Button
                        size="xs"
                        variant={canSteer || canSendNow ? 'ghost' : hasApprovals ? 'outline' : 'primary'}
                        icon={canSteer || canSendNow ? SendGlyph : undefined}
                        tooltip={deliveryBlocked ?? (canSteer ? COPY.steerHint : canSendNow ? COPY.sendNowHint : undefined)}
                        loading={busy === itemPath}
                        disabled={!!deliveryBlocked || !idle}
                        onClick={() => {
                          void change(itemPath, () =>
                            canSteer
                              ? api(itemPath + '/steer', {
                                  method: 'POST',
                                  body: { runId: steerRunId, contentRevision: item.contentRevision ?? 0 },
                                })
                              : api(itemPath + '/send', {
                                  method: 'POST',
                                  body: { contentRevision: item.contentRevision ?? 0 },
                                }),
                          )
                        }}>
                        {canSteer ? COPY.steer : canSendNow ? COPY.sendNow : COPY.retry}
                      </Button>
                    )}
                    {editable && (
                      <IconButton
                        className="prompt-queue-hover"
                        size="xs"
                        label={COPY.edit}
                        icon={EditGlyph}
                        disabled={!idle}
                        busy={busy === item.id + '/edit'}
                        onClick={() => void openEditor(item, itemPath)}
                      />
                    )}
                    {canRemove && (
                      <IconButton
                        className={rowBlocked ? undefined : 'prompt-queue-hover'}
                        size="xs"
                        icon={TrashGlyph}
                        label={COPY.remove}
                        busy={busy === item.id + '/remove'}
                        disabled={!idle}
                        onClick={remove}
                      />
                    )}
                  </span>
                )}
              </div>
            )
          }}
        />
        {showFooterClear && (
          <div
            className="prompt-queue-foot"
            onKeyDown={event => {
              if (event.key === 'Escape' && confirmingClear) {
                event.stopPropagation()
                setConfirmClearKey(null)
              }
            }}>
            {confirmingClear ? (
              <>
                <span className="prompt-queue-bar-copy">{COPY.confirmClearPrompt(items.length, hasSending)}</span>
                <span className="prompt-queue-bar-actions">
                  <Button size="xs" variant="ghost" disabled={!idle} onClick={() => setConfirmClearKey(null)}>
                    {COPY.cancel}
                  </Button>
                  <Button
                    size="xs"
                    variant="danger"
                    loading={busy === 'queue/clear/all'}
                    disabled={!idle}
                    onClick={() => clearItems('all', items)}>
                    {COPY.confirmClear}
                  </Button>
                </span>
              </>
            ) : (
              <Button size="xs" variant="ghost" disabled={!idle} onClick={() => setConfirmClearKey(clearKey)}>
                {COPY.clearAll}
              </Button>
            )}
          </div>
        )}
      </Collapse>
      {error && <InlineNotice tone="warn">{error}</InlineNotice>}
    </Drawer>
  )
}

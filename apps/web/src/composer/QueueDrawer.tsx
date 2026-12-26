import { useEffect, useId, useLayoutEffect, useRef, useState, type DragEvent, type ReactNode } from 'react'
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
import { inlineError } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { defineCopy, formatNumber } from '../core/i18n.ts'
import { useLasting } from '../hooks/useMounted.ts'
import { VisibleText, escapeHiddenCharacters } from '../components/VisibleText.tsx'
import { rowOf } from '../components/overlays.tsx'
import { useClipped } from '../components/useClipped.ts'

const COPY = defineCopy(
  {
    attachments: (count: number) => `${formatNumber(count)} 个附件`,
    paused: '已暂停 · 请确认后发送',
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
    send: '发送',
    steerHint: '追加到正在运行的这一轮',
    steer: '引导',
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
    paused: 'Paused · Confirm to send',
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
    send: 'Send',
    steerHint: 'Add to the running turn',
    steer: 'Steer',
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
    setPrevious(items)
    // Keep exiting rows at their old positions and fill the other slots in the new order in one pass.
    const live = new Set(items.map(item => item.id))
    const next = items.map((item, index) => ({ item, index, arrived: true }))
    let cursor = 0
    const merged = rows.map(row => (live.has(row.item.id) ? next[cursor++]! : { ...row, index: -1 }))
    setRows(merged.concat(next.slice(cursor)))
  }
  const leaving = rows
    .filter(row => row.index < 0)
    .map(row => row.item.id)
    .join(',')
  // The summary may point beyond the first page. Reveal just enough, keeping subsequent scrolling batched.
  const required = reveal ? rows.findIndex(row => row.item.id === reveal) + 1 : 0
  if (required > limit) setLimit(required)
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
        {rows.slice(0, limit).map(row => (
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
  steerRunId?: string | undefined
  steerAttachments?: boolean | undefined
  running: boolean
  onEdit: ((id: string, content: QueuedPromptContent) => void) | undefined
  editingId?: string | undefined
  onRemovedUnknown(message: string): void
  onChanged(): Promise<void>
}

/** The open panel belongs to one non-empty queue. Switching sessions or draining it also ends in-flight reads. */
export function QueueDrawer(props: QueueDrawerProps) {
  return props.items.length ? <SessionQueue key={props.sessionId} {...props} /> : null
}

function SessionQueue({
  sessionId,
  items,
  canSend,
  deliveryBlocked,
  canRemove,
  queueControl,
  steerRunId,
  steerAttachments,
  running,
  onEdit,
  editingId,
  onRemovedUnknown,
  onChanged,
}: QueueDrawerProps) {
  const api = useApi()
  const [expanded, setExpanded] = useState(false)
  const [reveal, setReveal] = useState<string>()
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
  const changing = useRef(false)
  const [drag, setDrag] = useState<QueueDrag | null>(null)
  const idle = !editingId && busy === null
  const canOrder = queueControl && canSend && items.length > 1 && items.every(item => !item.delivery)
  const revision = items[0]?.orderRevision ?? 0
  // A refresh can unmount the drag source without ever delivering dragend.
  if (
    drag
    && (!idle
      || !canOrder
      || drag.revision !== revision
      || drag.order.length !== items.length
      || items.some((item, i) => item.id !== drag.order[i]))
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
  const canSteerRun = running && queueControl && !!steerRunId
  const showSteerUnavailable = canSend && running && !canSteerRun && items.some(item => item.state === 'waiting' && !item.delivery)
  const unknown = items.find(item => item.delivery === 'steer-unknown' || item.delivery === 'uncertain')
  const dropped = items.find(item => item.state === 'dropped')
  const parked = items.find(item => item.state === 'parked')
  const blocked = unknown ?? dropped ?? parked
  const status = unknown
    ? COPY.deliveryUnknown
    : dropped
      ? COPY.checkQueue
      : parked
        ? COPY.paused
        : items.some(item => item.delivery === 'sending')
          ? COPY.sending
          : undefined
  const tone = unknown ? 'warn' : dropped ? 'error' : parked ? 'warn' : undefined
  const error = notice && inlineError(notice.cause)
  const change = async (id: string, write: () => Promise<unknown>) => {
    if (changing.current) return
    changing.current = true
    setBusy(id)
    setNotice(undefined)
    try {
      await write()
    } catch (cause) {
      setNotice({ cause })
    }
    try {
      // A lost response or another device's reorder may already have changed the authoritative list.
      await onChanged()
    } catch (cause) {
      setNotice(previous => previous ?? { cause })
    } finally {
      changing.current = false
      setBusy(null)
    }
  }
  const move = (from: number, to: number, baseOrder = items.map(item => item.id), baseRevision = revision) => {
    if (!canOrder || !idle || changing.current || from === to) return
    const id = baseOrder[from]
    if (!id || !baseOrder[to]) return
    const order = baseOrder.slice()
    order.splice(from, 1)
    order.splice(to, 0, id)
    void change(id + '/order', () => api(queuePath, { method: 'PUT', body: { baseOrder, order, baseRevision } }))
  }
  return (
    <Drawer className="prompt-queue" label={COPY.queue} data-tone={tone}>
      <Button
        variant="ghost"
        block
        className="prompt-queue-toggle"
        aria-label={expanded ? COPY.collapse : COPY.expand}
        aria-expanded={expanded}
        aria-controls={panelId}
        aria-describedby={summaryId}
        onClick={() => {
          setDrag(null)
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
        {showSteerUnavailable && <p className="prompt-queue-steer-hint">{COPY.steerUnavailable}</p>}
        <QueueRows
          items={items}
          reveal={reveal}
          render={(item, index) => {
            const itemPath = `${queuePath}/${encodeURIComponent(item.id)}`
            const previous = items[index - 1]
            const repeatedPause =
              item.state === 'parked'
              && !item.delivery
              && previous?.state === 'parked'
              && !previous.delivery
              && previous.reason === item.reason
            const steerAttachmentsBlocked = !!item.attachmentCount && !steerAttachments
            const canSteer = canSteerRun && item.canSteer && !steerAttachmentsBlocked && !item.delivery && item.state !== 'dropped'
            const canResume = !running && index === 0 && item.state === 'parked' && item.delivery !== 'steer-unknown'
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
                      canOrder && index >= 0
                        ? neighbors.flatMap(({ to, label, icon }) =>
                            items[to] ? [{ id: items[to].id, label, icon, onSelect: () => move(index, to) }] : [],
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
                data-dragging={drag?.from === index ? '' : undefined}
                data-drop={drag?.marker?.row === index ? drag.marker.edge : undefined}
                onDragOver={event => {
                  if (!drag || index < 0 || !event.dataTransfer.types.includes(QUEUE_DRAG)) return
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
                  if (!drag || index < 0 || !event.dataTransfer.types.includes(QUEUE_DRAG)) return
                  event.preventDefault()
                  event.stopPropagation()
                  move(drag.from, insertion(event, drag.from, index).to, drag.order, drag.revision)
                  setDrag(null)
                }}>
                {canOrder && index >= 0 ? (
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
                          setDrag({ from: index, order: items.map(entry => entry.id), revision })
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
                  {item.state === 'dropped' && <QueueText reason text={COPY.notSent(item.reason ?? COPY.changed)} />}
                  {(item.delivery === 'steer-unknown' || item.delivery === 'uncertain') && !item.reason && (
                    <QueueText reason text={COPY.deliveryUnknown} />
                  )}
                  {(item.state === 'parked' || item.delivery === 'sending')
                    && item.reason
                    && (repeatedPause ? (
                      <span className="sr-only">
                        <VisibleText text={item.reason} />
                      </span>
                    ) : (
                      <QueueText reason text={item.reason} />
                    ))}
                  {canSend && canSteerRun && !canSteer && item.state === 'waiting' && !item.delivery && (
                    <QueueText reason text={steerAttachmentsBlocked ? COPY.steerAttachmentsUnavailable : COPY.steerItemUnavailable} />
                  )}
                </div>
                {selected ? (
                  <span className="prompt-queue-editing">{COPY.editing}</span>
                ) : (
                  <span className="prompt-queue-actions">
                    {(canSteer || canResume) && canSend && (
                      <Button
                        size="xs"
                        variant={canSteer ? 'ghost' : 'primary'}
                        icon={canSteer ? SendGlyph : undefined}
                        tooltip={deliveryBlocked ?? (canSteer ? COPY.steerHint : undefined)}
                        loading={busy === itemPath}
                        disabled={!!deliveryBlocked || !idle}
                        onClick={() => {
                          void change(itemPath, () =>
                            canSteer
                              ? api(itemPath + '/steer', {
                                  method: 'POST',
                                  body: { runId: steerRunId, contentRevision: item.contentRevision ?? 0 },
                                })
                              : api(itemPath + '/send', { method: 'POST' }),
                          )
                        }}>
                        {canSteer ? COPY.steer : COPY.send}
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
                        className="prompt-queue-hover"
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
      </Collapse>
      {error && <InlineNotice tone="warn">{error}</InlineNotice>}
    </Drawer>
  )
}

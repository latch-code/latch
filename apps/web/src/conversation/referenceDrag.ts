import { createContext, useEffect, useMemo, useRef, useState, type DragEvent, type RefObject } from 'react'
import type { TaskSummary } from '@latch-code/protocol'
import { newRequestId } from '../core/api.ts'
import { defineCopy } from '../core/i18n.ts'
import { useStableCallback } from '../hooks/useStableCallback.ts'

const TYPE = 'application/x-latch-conversation'
export const DROP_COPY = defineCopy(
  {
    project: '松开以摘录到当前项目',
    review: '先核对分享内容，确认后才会写入项目',
    title: '松开以引用会话',
    scope: '本轮可按需读取已结束的问答，不含工具输出',
  },
  {
    project: 'Drop to share a project excerpt',
    review: 'Review the excerpt before sharing it with the project.',
    title: 'Drop to reference this conversation',
    scope: 'This turn can read settled messages on demand, without tool outputs.',
  },
)
interface Receiver {
  accepts(source: TaskSummary): boolean
  add(source: TaskSummary): void
}
interface Channel {
  receiver: RefObject<Receiver | null>
  project: RefObject<Receiver | null>
  start(event: DragEvent, source: TaskSummary): void
  end(): void
}
export const ReferenceDrag = createContext<Channel | undefined>(undefined)

/**
 * Only the live drag in this window identifies a source. No titles, IDs or grants on the system clipboard.
 *
 * Every listed row reads the channel, so it is one object for as long as rows can be dragged at all (`draggable`):
 * whether what is open takes references (`enabled`) is asked as a drag starts, or each session opened would draw the
 * whole list again, twice.
 */
export function useReferenceDrag(draggable: boolean, enabled: boolean) {
  const receiver = useRef<Receiver | null>(null)
  const project = useRef<Receiver | null>(null)
  const drag = useRef<{ source: TaskSummary; destination: Receiver | null; project: Receiver | null; nonce: string } | null>(null)
  const [over, setOver] = useState<false | 'project' | 'reference'>(false)
  const clear = useStableCallback(() => {
    drag.current = null
    setOver(false)
  })
  useEffect(() => {
    if (!draggable) return
    window.addEventListener('dragend', clear)
    return () => window.removeEventListener('dragend', clear)
  }, [draggable, clear])
  const start = useStableCallback((event: DragEvent, source: TaskSummary) => {
    const destination = enabled && receiver.current?.accepts(source) ? receiver.current : null
    const excerpt = project.current?.accepts(source) ? project.current : null
    if (!destination && !excerpt) {
      event.preventDefault()
      return
    }
    const nonce = newRequestId()
    drag.current = { source, destination, project: excerpt, nonce }
    event.dataTransfer.effectAllowed = 'copy'
    event.dataTransfer.setData(TYPE, nonce)
  })
  const channel = useMemo<Channel>(
    () => ({
      receiver,
      project,
      start,
      end: clear,
    }),
    [start, clear],
  )
  const active = (event: DragEvent) => {
    const item = drag.current
    if (!item || !event.dataTransfer.types.includes(TYPE)) return
    if (event.target instanceof Element && event.target.closest('[data-project-drop]')) {
      if (item.project && item.project === project.current) return { kind: 'project' as const, receiver: item.project, item }
      return
    }
    if (enabled && item.destination && item.destination === receiver.current)
      return { kind: 'reference' as const, receiver: item.destination, item }
  }
  return {
    channel: draggable ? channel : undefined,
    over,
    enter(event: DragEvent) {
      const target = active(event)
      if (!target) {
        if (over) setOver(false)
        return false
      }
      event.preventDefault()
      event.dataTransfer.dropEffect = 'copy'
      if (over !== target.kind) setOver(target.kind)
      return true
    },
    leave() {
      setOver(false)
    },
    drop(event: DragEvent) {
      if (!event.dataTransfer.types.includes(TYPE)) return false
      event.preventDefault()
      event.stopPropagation()
      const target = active(event)
      channel.end()
      if (target && event.dataTransfer.getData(TYPE) === target.item.nonce && target.receiver.accepts(target.item.source))
        target.receiver.add(target.item.source)
      return true
    },
  }
}

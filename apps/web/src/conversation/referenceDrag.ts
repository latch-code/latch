import { createContext, useMemo, useRef, useState, type DragEvent, type RefObject } from 'react'
import type { TaskSummary } from '@latch-code/protocol'
import { newRequestId } from '../core/api.ts'
import { defineCopy } from '../core/i18n.ts'

const TYPE = 'application/x-latch-conversation'
export const DROP_COPY = defineCopy(
  { title: '松开以引用会话', scope: '本轮可按需读取已结束的问答，不含工具输出' },
  { title: 'Drop to reference this conversation', scope: 'This turn can read settled messages on demand, without tool outputs.' },
)
interface Receiver {
  accepts(source: TaskSummary): boolean
  add(source: TaskSummary): void
}
interface Channel {
  draft: boolean
  receiver: RefObject<Receiver | null>
  start(event: DragEvent, source: TaskSummary): void
  end(): void
}
export const ReferenceDrag = createContext<Channel | undefined>(undefined)

/** Only the live drag in this window identifies a source. No titles, IDs or grants on the system clipboard. */
export function useReferenceDrag(enabled: boolean, draft: boolean) {
  const receiver = useRef<Receiver | null>(null)
  const drag = useRef<{ source: TaskSummary; destination: Receiver; nonce: string } | null>(null)
  const [over, setOver] = useState(false)
  const channel = useMemo<Channel>(
    () => ({
      draft,
      receiver,
      start(event, source) {
        const destination = receiver.current
        if (!destination?.accepts(source)) {
          event.preventDefault()
          return
        }
        const nonce = newRequestId()
        drag.current = { source, destination, nonce }
        event.dataTransfer.effectAllowed = 'copy'
        event.dataTransfer.setData(TYPE, nonce)
      },
      end() {
        drag.current = null
        setOver(false)
      },
    }),
    [draft],
  )
  const active = (event: DragEvent) => {
    const item = drag.current
    return enabled && item && item.destination === receiver.current && event.dataTransfer.types.includes(TYPE) ? item : undefined
  }
  return {
    channel: enabled ? channel : undefined,
    over: enabled && over,
    enter(event: DragEvent) {
      if (!active(event)) return false
      event.preventDefault()
      event.dataTransfer.dropEffect = 'copy'
      setOver(true)
      return true
    },
    leave() {
      setOver(false)
    },
    drop(event: DragEvent) {
      if (!event.dataTransfer.types.includes(TYPE)) return false
      event.preventDefault()
      event.stopPropagation()
      const item = active(event)
      channel.end()
      if (item && event.dataTransfer.getData(TYPE) === item.nonce && item.destination.accepts(item.source))
        item.destination.add(item.source)
      return true
    },
  }
}

import { useEffectEvent, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from 'react'
import { isLayoutMoving, watchLayoutMoving } from '@latch-code/ui'

/** The shell knows when the review moves. The review owns the scroll areas and the editor it contains. */
export interface ChangesViewport {
  leave(): void
  enter(width: number): void
}

function visibleEditor(list: HTMLElement | null) {
  if (!list) return undefined
  for (const field of list.querySelectorAll<HTMLElement>('[data-editing] textarea')) {
    const box = field.getBoundingClientRect()
    const viewport = list.getBoundingClientRect()
    if (box.bottom > viewport.top && box.top < viewport.bottom) return { field, top: box.top - viewport.top }
  }
  return undefined
}

export function useChangesViewport(handle?: Ref<ChangesViewport>) {
  const panel = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const offsets = useRef<Array<{ area: HTMLElement; left: number; top: number }>>([])
  const reading = useRef<ReturnType<typeof visibleEditor>>(undefined)
  const [size, setSize] = useState({ width: 660, moved: false })
  useImperativeHandle(
    handle,
    () => ({
      leave() {
        const node = panel.current
        if (!node) return
        reading.current = visibleEditor(listRef.current)
        offsets.current = []
        for (const area of node.querySelectorAll<HTMLElement>('.changes-list, .changes-tree, .diff-lines, .diff-split-side')) {
          if (area.scrollTop || area.scrollLeft) offsets.current.push({ area, top: area.scrollTop, left: area.scrollLeft })
        }
      },
      enter(width) {
        // Use the empty slot's width before laying out hundreds of rows in their old arrangement.
        if (width) setSize({ width, moved: true })
      },
    }),
    [],
  )
  const resized = useEffectEvent((width: number) => {
    if (!width || width === size.width) return
    reading.current = visibleEditor(listRef.current)
    setSize({ width, moved: false })
  })
  useLayoutEffect(() => {
    const element = panel.current
    if (!element) return undefined
    const measure = () => resized(element.clientWidth)
    measure()
    if (typeof ResizeObserver !== 'function') return undefined
    let deferred = false
    let settleFrame = 0
    const observer = new ResizeObserver(() => {
      if (isLayoutMoving()) {
        deferred = true
        return
      }
      measure()
    })
    const unwatch = watchLayoutMoving(() => {
      if (!isLayoutMoving() && deferred) {
        deferred = false
        if (!settleFrame) {
          settleFrame = requestAnimationFrame(() => {
            settleFrame = 0
            measure()
          })
        }
      }
    })
    observer.observe(element)
    return () => {
      if (settleFrame) cancelAnimationFrame(settleFrame)
      unwatch()
      observer.disconnect()
    }
  }, [])
  useLayoutEffect(() => {
    if (size.moved) {
      for (const { area, top, left } of offsets.current) {
        if (panel.current?.contains(area)) area.scrollTo(left, top)
      }
      offsets.current = []
    }
    const anchor = reading.current
    reading.current = undefined
    const list = listRef.current
    if (anchor && list?.contains(anchor.field)) {
      list.scrollTop += anchor.field.getBoundingClientRect().top - list.getBoundingClientRect().top - anchor.top
    }
  }, [size])
  // Menu choices can reflow the code without resizing its container.
  const beforeReflow = () => {
    const editor = visibleEditor(listRef.current)
    if (!editor) return
    reading.current = editor
    setSize({ width: size.width, moved: false })
  }
  return { panel, listRef, width: size.width, beforeReflow }
}

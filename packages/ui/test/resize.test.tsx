import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { userEvent } from 'vitest/browser'
import { render } from 'vitest-browser-react'
import {
  beginPaneTransition,
  isLayoutMoving,
  isWidthDragging,
  isWidthResizing,
  ResizeHandle,
  watchLayoutMoving,
  type ResizePhase,
} from '../src/index.ts'

/** A column on the left with its handle on its end edge; widths are clamped by the owner, as the page does. */
function Column({ onChange, onDragStart }: { onChange?: (width: number, phase: ResizePhase) => void; onDragStart?: () => void }) {
  const [width, setWidth] = useState(264)
  const [collapsed, setCollapsed] = useState(false)
  return (
    <div style={{ position: 'relative', height: 200 }}>
      <ResizeHandle
        label="调整侧栏宽度"
        value={collapsed ? 0 : width}
        min={220}
        max={480}
        collapsed={collapsed}
        style={{ top: 0, bottom: 0, left: (collapsed ? 0 : width) - 3 }}
        onDragStart={onDragStart}
        onResize={(next, phase) => {
          onChange?.(next, phase)
          setWidth(Math.round(Math.min(480, Math.max(220, next))))
          setCollapsed(false)
        }}
        onReset={() => {
          setWidth(264)
        }}
        onToggle={() => {
          setCollapsed(value => !value)
        }}
      />
    </div>
  )
}

const pointer = (type: string, x: number, init: PointerEventInit = {}) =>
  new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, isPrimary: true, clientX: x, clientY: 100, button: 0, ...init })

describe('resize handle', () => {
  it('renders a non-focusable separator so Tab and Shift never select layout borders', async () => {
    const onResize = vi.fn()
    const onReset = vi.fn()
    const screen = await render(
      <ResizeHandle
        label="调整终端高度"
        orientation="horizontal"
        edge="start"
        value={220}
        min={140}
        max={520}
        style={{ left: 0, right: 0, top: 20 }}
        onResize={onResize}
        onReset={onReset}
      />,
    )
    const handle = screen.getByRole('separator', { name: '调整终端高度' })
    await expect.element(handle).toHaveAttribute('aria-orientation', 'horizontal')
    await expect.element(handle).not.toHaveAttribute('tabindex')
    expect(getComputedStyle(handle.element()).cursor).toBe('row-resize')
    await userEvent.tab()
    expect(document.activeElement).not.toBe(handle.element())
    await userEvent.dblClick(handle)
    expect(onReset).toHaveBeenCalledOnce()

    // Two consecutive drags within double-click timing must not trigger a reset on the second release.
    const node = handle.element() as HTMLElement
    vi.spyOn(node, 'setPointerCapture').mockImplementation(() => {})
    node.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerId: 1, isPrimary: true, clientY: 100 }))
    node.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, pointerId: 1, isPrimary: true, clientY: 140 }))
    node.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, pointerId: 1, isPrimary: true, clientY: 140 }))
    node.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }))
    expect(onReset).toHaveBeenCalledOnce()
  })

  it('exposes vertical separator metrics without entering the keyboard tab order', async () => {
    const screen = await render(<Column />)
    const handle = screen.getByRole('separator', { name: '调整侧栏宽度' })
    await expect.element(handle).toHaveAttribute('aria-orientation', 'vertical')
    await expect.element(handle).toHaveAttribute('aria-valuenow', '264')
    await expect.element(handle).toHaveAttribute('aria-valuemin', '220')
    await expect.element(handle).toHaveAttribute('aria-valuemax', '480')
    await expect.element(handle).not.toHaveAttribute('tabindex')
    await userEvent.tab()
    expect(document.activeElement).not.toBe(handle.element())
  })

  it('reports the width under the pointer while dragging and once more on release, holding the pointer and the selection', async () => {
    const changes: Array<[number, ResizePhase]> = []
    const onDragStart = vi.fn()
    const screen = await render(<Column onDragStart={onDragStart} onChange={(width, phase) => changes.push([width, phase])} />)
    const handle = screen.getByRole('separator', { name: '调整侧栏宽度' }).element()
    if (!(handle instanceof HTMLElement)) throw new Error('Expected the handle to be an HTML element')
    const capture = vi.spyOn(handle, 'setPointerCapture').mockImplementation(() => {})
    handle.dispatchEvent(pointer('pointerdown', 264))
    expect(capture).toHaveBeenCalledWith(1)
    expect(onDragStart).toHaveBeenCalledOnce()
    expect(document.documentElement.dataset.resizing).toBe('')
    await expect.poll(() => handle.hasAttribute('data-dragging')).toBe(true)
    handle.dispatchEvent(pointer('pointermove', 300))
    handle.dispatchEvent(pointer('pointermove', 120))
    handle.dispatchEvent(pointer('pointerup', 130))
    expect(changes).toEqual([
      [300, 'drag'],
      [120, 'drag'],
      [130, 'commit'],
    ])
    expect(document.documentElement.dataset.resizing).toBeUndefined()
    await expect.poll(() => handle.hasAttribute('data-dragging')).toBe(false)
    // Another button, or moves after the release, report nothing.
    handle.dispatchEvent(pointer('pointermove', 400))
    handle.dispatchEvent(pointer('pointerdown', 264, { button: 2 }))
    expect(changes).toHaveLength(3)
  })

  it('ends a drag at the last reported size when the capture is lost or the handle goes away mid-drag', async () => {
    const changes: Array<[number, ResizePhase]> = []
    const screen = await render(<Column onChange={(width, phase) => changes.push([width, phase])} />)
    const handle = screen.getByRole('separator', { name: '调整侧栏宽度' }).element()
    if (!(handle instanceof HTMLElement)) throw new Error('Expected the handle to be an HTML element')
    vi.spyOn(handle, 'setPointerCapture').mockImplementation(() => {})
    handle.dispatchEvent(pointer('pointerdown', 264))
    handle.dispatchEvent(pointer('pointermove', 320))
    // A lost capture carries no position of its own.
    handle.dispatchEvent(pointer('lostpointercapture', 0))
    expect(changes).toEqual([
      [320, 'drag'],
      [320, 'commit'],
    ])
    changes.length = 0
    await expect.poll(() => handle.getAttribute('aria-valuenow')).toBe('320')
    handle.dispatchEvent(pointer('pointerdown', 320))
    handle.dispatchEvent(pointer('pointermove', 360))
    await screen.unmount()
    expect(changes).toEqual([
      [360, 'drag'],
      [360, 'commit'],
    ])
    expect(document.documentElement.dataset.resizing).toBeUndefined()
  })

  it('goes back to where a drag began on Escape, before anything else hears the key', async () => {
    const changes: Array<[number, ResizePhase]> = []
    const heard = vi.fn()
    document.addEventListener('keydown', heard)
    const screen = await render(<Column onChange={(width, phase) => changes.push([width, phase])} />)
    const handle = screen.getByRole('separator', { name: '调整侧栏宽度' }).element()
    if (!(handle instanceof HTMLElement)) throw new Error('Expected the handle to be an HTML element')
    vi.spyOn(handle, 'setPointerCapture').mockImplementation(() => {})
    handle.dispatchEvent(pointer('pointerdown', 264))
    handle.dispatchEvent(pointer('pointermove', 400))
    await expect.poll(() => handle.getAttribute('aria-valuenow')).toBe('400')
    // The press leaves the focus where it was, so the key does not go to the handle.
    expect(document.activeElement).not.toBe(handle)
    await userEvent.keyboard('{Escape}')
    // One more move first, so that an owner which paints the page itself paints the old size before the drag ends.
    await expect
      .poll(() => changes)
      .toEqual([
        [400, 'drag'],
        [264, 'drag'],
        [264, 'commit'],
      ])
    expect(heard).not.toHaveBeenCalled()
    await expect.poll(() => handle.getAttribute('aria-valuenow')).toBe('264')
    await expect.poll(() => handle.hasAttribute('data-dragging')).toBe(false)
    expect(document.documentElement.dataset.resizing).toBeUndefined()
    // The button is still down: the rest of the gesture reports nothing, and Escape is the page's again.
    handle.dispatchEvent(pointer('pointermove', 420))
    handle.dispatchEvent(pointer('pointerup', 420))
    expect(changes).toHaveLength(3)
    await userEvent.keyboard('{Escape}')
    expect(heard).toHaveBeenCalledOnce()
    document.removeEventListener('keydown', heard)
  })

  it('ignores the pointer between Escape and the end of the drag, and ends it if the handle goes away then', async () => {
    const changes: Array<[number, ResizePhase]> = []
    const screen = await render(<Column onChange={(width, phase) => changes.push([width, phase])} />)
    const handle = screen.getByRole('separator', { name: '调整侧栏宽度' }).element()
    if (!(handle instanceof HTMLElement)) throw new Error('Expected the handle to be an HTML element')
    vi.spyOn(handle, 'setPointerCapture').mockImplementation(() => {})
    handle.dispatchEvent(pointer('pointerdown', 264))
    handle.dispatchEvent(pointer('pointermove', 400))
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    handle.dispatchEvent(pointer('pointermove', 420))
    handle.dispatchEvent(pointer('pointerup', 420))
    expect(changes).toEqual([
      [400, 'drag'],
      [264, 'drag'],
    ])
    await screen.unmount()
    await new Promise(resolve => requestAnimationFrame(resolve))
    expect(changes.slice(2)).toEqual([[264, 'commit']])
    expect(document.documentElement.dataset.resizing).toBeUndefined()
  })

  it('takes the pointer over 8px, the extra 2 away from the scrollbar side, with its line where it was', async () => {
    const onResize = vi.fn()
    const props = { min: 100, max: 400, value: 200, onResize, onReset: vi.fn() }
    const screen = await render(
      <div style={{ position: 'fixed', inset: 0 }}>
        <ResizeHandle label="竖" {...props} style={{ top: 0, bottom: 0, left: 197 }} />
        <ResizeHandle label="横" orientation="horizontal" {...props} style={{ left: 300, right: 0, top: 197 }} />
      </div>,
    )
    const upright = screen.getByRole('separator', { name: '竖' }).element()
    const level = screen.getByRole('separator', { name: '横' }).element()
    const taken = (handle: Element, at: (edge: number) => [number, number]) =>
      Array.from({ length: 20 }, (_, index) => 190 + index).filter(edge => document.elementFromPoint(...at(edge)) === handle)
    const zone = [197, 198, 199, 200, 201, 202, 203, 204]
    expect(taken(upright, x => [x, 50])).toEqual(zone)
    expect(taken(level, y => [350, y])).toEqual(zone)
    expect(getComputedStyle(upright, '::after').left).toBe('3px')
    expect(getComputedStyle(level, '::after').top).toBe('3px')
  })

  it('resets on a double click', async () => {
    const screen = await render(<Column />)
    const handle = screen.getByRole('separator', { name: '调整侧栏宽度' })
    const el = handle.element()
    if (!(el instanceof HTMLElement)) throw new Error('Expected HTML element')
    vi.spyOn(el, 'setPointerCapture').mockImplementation(() => {})
    el.dispatchEvent(pointer('pointerdown', 264))
    el.dispatchEvent(pointer('pointermove', 480))
    el.dispatchEvent(pointer('pointerup', 480))
    await expect.element(handle).toHaveAttribute('aria-valuenow', '480')
    await userEvent.dblClick(handle)
    await expect.element(handle).toHaveAttribute('aria-valuenow', '264')
  })

  it('draws its line in line-strong only after a 300ms hover, at once while dragging, and takes no room', async () => {
    const screen = await render(<Column />)
    const handle = screen.getByRole('separator', { name: '调整侧栏宽度' }).element()
    if (!(handle instanceof HTMLElement)) throw new Error('Expected HTML element')
    vi.spyOn(handle, 'setPointerCapture').mockImplementation(() => {})
    const line = () => getComputedStyle(handle, '::after')
    expect([line().opacity, line().width, line().backgroundColor]).toEqual(['0', '1px', 'rgba(18, 18, 28, 0.14)'])
    expect(getComputedStyle(handle).position).toBe('absolute')
    expect(getComputedStyle(handle).cursor).toBe('col-resize')
    await userEvent.hover(handle)
    // The hover waits before the line shows, so passing over the edge does not flicker.
    expect(line().transitionDelay).toBe('0.3s')
    await userEvent.unhover(handle)
    handle.dispatchEvent(pointer('pointerdown', 264))
    expect(line().transitionDelay).toBe('0s')
    await expect.poll(() => line().opacity).toBe('1')
    handle.dispatchEvent(pointer('pointerup', 264))
  })

  it('tracks pane drags and transitions through shared layout-motion helpers without mutating :root on transitions', async () => {
    const events: Array<[boolean, boolean]> = []
    const stop = watchLayoutMoving(() => {
      events.push([isLayoutMoving(), isWidthResizing()])
    })
    try {
      expect([isLayoutMoving(), isWidthResizing()]).toEqual([false, false])
      const endWidth = beginPaneTransition(200)
      expect([isLayoutMoving(), isWidthResizing()]).toEqual([true, true])
      expect(isWidthDragging()).toBe(false)
      expect(document.documentElement.dataset.resizing).toBeUndefined()
      endWidth()
      expect([isLayoutMoving(), isWidthResizing()]).toEqual([false, false])

      const endHeight = beginPaneTransition(200, { width: false })
      expect([isLayoutMoving(), isWidthResizing()]).toEqual([true, false])
      endHeight()
      expect([isLayoutMoving(), isWidthResizing()]).toEqual([false, false])

      document.documentElement.dataset.motion = 'reduce'
      const endReduced = beginPaneTransition(200)
      expect([isLayoutMoving(), isWidthResizing()]).toEqual([false, false])
      endReduced()
      delete document.documentElement.dataset.motion

      expect(events).toEqual([
        [true, true],
        [false, false],
        [true, false],
        [false, false],
      ])
    } finally {
      stop()
      delete document.documentElement.dataset.motion
    }
  })

  it('updates data-dragging and notifies layout-motion watchers synchronously on pointerdown and pointerup', async () => {
    const seen: boolean[] = []
    const stop = watchLayoutMoving(() => seen.push(isLayoutMoving()))
    const screen = await render(<Column />)
    try {
      const handle = screen.getByRole('separator', { name: '调整侧栏宽度' }).element()
      if (!(handle instanceof HTMLElement)) throw new Error('Expected the handle to be an HTML element')
      vi.spyOn(handle, 'setPointerCapture').mockImplementation(() => {})
      handle.dispatchEvent(pointer('pointerdown', 264))
      expect(handle.hasAttribute('data-dragging')).toBe(true)
      expect(isLayoutMoving()).toBe(true)
      expect(isWidthResizing()).toBe(true)
      expect(isWidthDragging()).toBe(true)
      handle.dispatchEvent(pointer('pointerup', 280))
      expect(handle.hasAttribute('data-dragging')).toBe(false)
      expect(isLayoutMoving()).toBe(false)
      expect(isWidthDragging()).toBe(false)
      expect(seen).toEqual([true, false])
    } finally {
      stop()
    }
  })

  it('clears layout-motion locks even if onResize throws during commit', async () => {
    const screen = await render(
      <Column
        onChange={(_, phase) => {
          if (phase === 'commit') throw new Error('boom')
        }}
      />,
    )
    const handle = screen.getByRole('separator', { name: '调整侧栏宽度' }).element()
    if (!(handle instanceof HTMLElement)) throw new Error('Expected the handle to be an HTML element')
    vi.spyOn(handle, 'setPointerCapture').mockImplementation(() => {})
    handle.dispatchEvent(pointer('pointerdown', 264))
    expect(isLayoutMoving()).toBe(true)
    expect(document.documentElement.dataset.resizing).toBe('')
    const onError = (event: ErrorEvent) => event.preventDefault()
    window.addEventListener('error', onError)
    try {
      handle.dispatchEvent(pointer('pointerup', 280))
    } finally {
      window.removeEventListener('error', onError)
    }
    expect(isLayoutMoving()).toBe(false)
    expect(isWidthResizing()).toBe(false)
    expect(document.documentElement.dataset.resizing).toBeUndefined()
    expect(handle.hasAttribute('data-dragging')).toBe(false)
  })
})

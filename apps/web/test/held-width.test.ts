// @vitest-environment happy-dom
import { act, createElement, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { useHeldWidth } from '../src/core/useHeldWidth.ts'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root

function Timeline({ secure = false }: { secure?: boolean }) {
  const scroller = useRef<HTMLDivElement>(null)
  useHeldWidth(scroller)
  return createElement('div', { ref: scroller, id: 'timeline' }, secure ? createElement('div', { 'data-secure': '' }) : null)
}

const draw = async (secure = false) => {
  await act(async () => root.render(createElement(Timeline, { secure })))
  const timeline = document.getElementById('timeline')!
  timeline.getBoundingClientRect = () => ({ width: 912.5 }) as DOMRect
  return timeline
}
/** What a handle of packages/ui writes on the page for the length of a drag; the hook hears of it as a mutation. */
const drag = async (value: string | undefined) => {
  if (value === undefined) delete document.documentElement.dataset.resizing
  else document.documentElement.dataset.resizing = value
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve))
  })
}

beforeEach(() => {
  root = createRoot(document.body.appendChild(document.createElement('div')))
})
afterEach(async () => {
  await act(async () => root.unmount())
  delete document.documentElement.dataset.resizing
  document.body.replaceChildren()
})

describe('a scroller that keeps its width during a drag', () => {
  it('is held at its width while a width handle is dragged and let go on release', async () => {
    const timeline = await draw()
    expect(timeline.dataset.holdWidth).toBeUndefined()
    await drag('')
    expect(timeline.dataset.holdWidth).toBe('')
    expect(timeline.style.getPropertyValue('--held-width')).toBe('912.5px')
    // The width it had when the drag began, whatever the pane has become since.
    timeline.getBoundingClientRect = () => ({ width: 640 }) as DOMRect
    await drag('')
    expect(timeline.style.getPropertyValue('--held-width')).toBe('912.5px')
    await drag(undefined)
    expect(timeline.dataset.holdWidth).toBeUndefined()
    expect(timeline.style.getPropertyValue('--held-width')).toBe('')
  })

  it('is left alone by a handle that changes a height', async () => {
    const timeline = await draw()
    await drag('horizontal')
    expect(timeline.dataset.holdWidth).toBeUndefined()
  })

  it('never holds secure content, which the edge of the pane must not cut', async () => {
    const timeline = await draw(true)
    await drag('')
    expect(timeline.dataset.holdWidth).toBeUndefined()
    expect(timeline.style.getPropertyValue('--held-width')).toBe('')
  })

  it('lets go when it leaves the page in the middle of a drag', async () => {
    const timeline = await draw()
    await drag('')
    expect(timeline.dataset.holdWidth).toBe('')
    await act(async () => root.render(null))
    expect(timeline.dataset.holdWidth).toBeUndefined()
  })
})

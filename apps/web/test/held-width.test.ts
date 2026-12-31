// @vitest-environment happy-dom
import { act, createElement, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { beginPaneTransition } from '@latch-code/ui'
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

  it('marks data-pane-moving during pane transitions without freezing width out of sync with the column', async () => {
    const timeline = await draw()
    let endHeight = () => {}
    await act(async () => {
      endHeight = beginPaneTransition(500, { width: false })
    })
    expect(timeline.dataset.holdWidth).toBeUndefined()
    expect(timeline.hasAttribute('data-pane-moving')).toBe(true)
    await act(async () => {
      endHeight()
    })
    expect(timeline.hasAttribute('data-pane-moving')).toBe(false)

    let endWidth = () => {}
    await act(async () => {
      endWidth = beginPaneTransition(500)
    })
    expect(timeline.dataset.holdWidth).toBeUndefined()
    expect(timeline.style.getPropertyValue('--held-width')).toBe('')
    expect(timeline.hasAttribute('data-pane-moving')).toBe(true)
    await act(async () => {
      endWidth()
    })
    expect(timeline.hasAttribute('data-pane-moving')).toBe(false)
  })

  it('immediately releases a held width if a [data-secure] surface arrives mid-drag', async () => {
    const timeline = await draw()
    await drag('')
    expect(timeline.dataset.holdWidth).toBe('')
    expect(timeline.style.getPropertyValue('--held-width')).toBe('912.5px')

    // A confirmation or approval surface arriving mid-drag must unhold immediately so the moving edge never clips it.
    const secure = document.createElement('div')
    secure.setAttribute('data-secure', '')
    timeline.appendChild(secure)
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve))
    })
    expect(timeline.dataset.holdWidth).toBeUndefined()
    expect(timeline.style.getPropertyValue('--held-width')).toBe('')
    await drag(undefined)
  })
})

// @vitest-environment happy-dom
import { act, createElement, useRef, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useHeightTransition } from '../src/hooks/useHeightTransition.ts'

describe('useHeightTransition', () => {
  let root: Root | undefined
  let container: HTMLElement | undefined

  afterEach(async () => {
    if (root) await act(async () => root!.unmount())
    container?.remove()
    root = undefined
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('restores clamped ancestor scrollTop and keeps vertical overflow when both endpoints scroll vertically', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const sheet = document.createElement('style')
    sheet.textContent = '.box { overflow-x: auto; overflow-y: auto; } .box.is-collapsed { overflow-y: hidden; }'
    container = document.createElement('div')
    container.append(sheet)
    document.body.append(container)
    root = createRoot(container.appendChild(document.createElement('div')))

    function Harness() {
      const box = useRef<HTMLDivElement>(null)
      const prepare = useHeightTransition(box)
      const [expanded, setExpanded] = useState(true)
      return createElement(
        'div',
        { className: 'scroller' },
        createElement(
          'div',
          {
            ref: box,
            className: 'box',
            'data-expanded': expanded ? 'true' : 'false',
          },
          'content',
        ),
        createElement(
          'button',
          {
            type: 'button',
            onClick: () => {
              prepare(!expanded)
              setExpanded(!expanded)
            },
          },
          'toggle',
        ),
      )
    }

    await act(async () => root!.render(createElement(Harness)))
    const scroller = container.querySelector<HTMLElement>('.scroller')!
    const box = container.querySelector<HTMLElement>('.box')!
    const button = container.querySelector<HTMLButtonElement>('button')!

    scroller.scrollTop = 870
    box.scrollTop = 250
    Object.defineProperty(box, 'scrollHeight', { configurable: true, get: () => 1800 })
    vi.spyOn(box, 'getBoundingClientRect').mockImplementation(() => {
      const isExpanded = box.getAttribute('data-expanded') === 'true'
      const height = isExpanded ? 480 : 248
      // Simulate browser scroll clamping on the ancestor scroller when layout measures the collapsed target height.
      if (!isExpanded && box.style.height === '' && scroller.scrollTop > 638) scroller.scrollTop = 638
      return { x: 0, y: 0, top: 0, left: 0, right: 600, bottom: height, width: 600, height, toJSON: () => ({}) } as DOMRect
    })

    let finished: (() => void) | null = null
    const animate = vi.fn<Element['animate']>(() => {
      const anim = {
        onfinish: null as (() => void) | null,
        oncancel: null as (() => void) | null,
        cancel: vi.fn(),
      }
      finished = () => anim.onfinish?.()
      return anim as unknown as Animation
    })
    box.animate = animate

    await act(async () => button.click())

    expect(animate).toHaveBeenCalledTimes(1)
    expect(animate.mock.calls[0]?.[0]).toEqual([{ height: '480px' }, { height: '248px' }])
    expect(box.scrollTop).toBe(0)
    expect(scroller.scrollTop).toBe(870)
    expect(scroller.style.overflowAnchor).toBe('none')
    // Both 480px and 248px are smaller than scrollHeight (1800px), so overflowY stays untouched without hiding the scrollbar.
    expect(box.style.overflowY).toBe('')
    expect(getComputedStyle(box).overflowY).toBe('auto')
    expect(box.style.height).toBe('')

    act(() => finished?.())
    expect(box.style.maxHeight).toBe('')
    expect(scroller.style.overflowAnchor).toBe('')
  })

  it('hides transient vertical overflow when one endpoint does not scroll vertically', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const sheet = document.createElement('style')
    sheet.textContent = '.box { overflow-x: auto; overflow-y: auto; } .box.is-collapsed { overflow-y: hidden; }'
    container = document.createElement('div')
    container.append(sheet)
    document.body.append(container)
    root = createRoot(container.appendChild(document.createElement('div')))

    function Harness() {
      const box = useRef<HTMLDivElement>(null)
      const prepare = useHeightTransition(box)
      const [expanded, setExpanded] = useState(false)
      return createElement(
        'div',
        null,
        createElement('div', {
          ref: box,
          className: expanded ? 'box' : 'box is-collapsed',
          'data-expanded': expanded ? 'true' : 'false',
        }),
        createElement(
          'button',
          {
            type: 'button',
            onClick: () => {
              prepare(!expanded)
              setExpanded(!expanded)
            },
          },
          'toggle',
        ),
      )
    }

    await act(async () => root!.render(createElement(Harness)))
    const box = container.querySelector<HTMLElement>('.box')!
    const button = container.querySelector<HTMLButtonElement>('button')!
    Object.defineProperty(box, 'scrollHeight', { configurable: true, get: () => 360 })
    vi.spyOn(box, 'getBoundingClientRect').mockImplementation(() => {
      const height = box.getAttribute('data-expanded') === 'true' ? 360 : 180
      return { x: 0, y: 0, top: 0, left: 0, right: 600, bottom: height, width: 600, height, toJSON: () => ({}) } as DOMRect
    })

    let finished: (() => void) | null = null
    box.animate = vi.fn(() => {
      const anim = { onfinish: null as (() => void) | null, oncancel: null as (() => void) | null, cancel: vi.fn() }
      finished = () => anim.onfinish?.()
      return anim as unknown as Animation
    })

    await act(async () => button.click())
    expect(box.style.overflowY).toBe('hidden')

    act(() => finished?.())
    expect(box.style.overflowY).toBe('')
  })
})

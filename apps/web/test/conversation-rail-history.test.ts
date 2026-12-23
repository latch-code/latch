// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Message } from '@latch-code/protocol'
import { ConversationRail } from '../src/components/ConversationRail.tsx'
import { turnsOf } from '../src/conversation.ts'
import { registerHistoryLoader } from '../src/core/sessionHistory.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const turnsFrom = (from: number, to: number): Message[] =>
  Array.from({ length: to - from }, (_, i) => [
    { id: `u${from + i}`, role: 'user', text: `prompt ${from + i}` } as Message,
    { id: `a${from + i}`, role: 'assistant', text: `reply ${from + i}` } as Message,
  ]).flat()

let root: Root
let unregister = () => {}
let container: HTMLElement
let shownFrom = 90
const render = () =>
  act(() =>
    root.render(
      createElement(ConversationRail, {
        turns: turnsOf(turnsFrom(shownFrom, 100)),
        sessionId: 's',
        earlierTurns: shownFrom,
        older: shownFrom > 0,
        getReadingMessageId: () => null,
        subscribeToReadingAnchor: () => () => {},
        onReveal: () => {},
      }),
    ),
  )
const marks = () => [...container.querySelectorAll<HTMLButtonElement>('[data-turn-index]')]
const press = (target: HTMLElement, key: string) =>
  act(() => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
  })

beforeEach(() => {
  shownFrom = 90
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  unregister()
})

describe('the conversation rail of a session that holds only its newest pages', () => {
  it('numbers each mark in the whole session', async () => {
    await render()
    expect(marks()[0]!.getAttribute('aria-label')).toBe('91 · prompt 90')
    expect(marks().at(-1)!.getAttribute('aria-label')).toBe('100 · prompt 99')
  })

  it('reads the rest of the history on Home and lands on the session’s first turn', async () => {
    const until = vi.fn(async () => {
      shownFrom = 0
      await render()
      return true
    })
    unregister = registerHistoryLoader({ older: async () => false, until })
    await render()
    const last = marks().at(-1)!
    last.focus()
    await press(last, 'Home')
    await act(async () => {})
    expect(until).toHaveBeenCalledWith('s', 'all')
    expect(marks()).toHaveLength(100)
    expect(document.activeElement?.getAttribute('aria-label')).toBe('1 · prompt 0')
  })

  it('reads one older page on ↑ from the first held mark and lands on the turn right before it', async () => {
    const older = vi.fn(async () => {
      shownFrom = 50
      await render()
      return true
    })
    unregister = registerHistoryLoader({ older, until: async () => false })
    await render()
    const first = marks()[0]!
    first.focus()
    await press(first, 'ArrowUp')
    await act(async () => {})
    expect(older).toHaveBeenCalledTimes(1)
    expect(document.activeElement?.getAttribute('aria-label')).toBe('90 · prompt 89')
  })
})

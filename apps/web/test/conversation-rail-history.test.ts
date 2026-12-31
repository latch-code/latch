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
  it('numbers each mark in the whole session and keeps tick marks out of the keyboard tab order', async () => {
    await render()
    expect(marks()[0]!.getAttribute('aria-label')).toBe('91 · prompt 90')
    expect(marks().at(-1)!.getAttribute('aria-label')).toBe('100 · prompt 99')
    expect(marks().every(mark => mark.tabIndex === -1)).toBe(true)
  })
})

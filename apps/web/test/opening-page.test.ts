// @vitest-environment happy-dom
import { act, createElement, StrictMode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OPENING_HOLD_MS } from '../src/components/FileReferences.tsx'
import { useOpeningPage } from '../src/hooks/useOpeningPage.ts'
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

type State = Parameters<typeof useOpeningPage>[0]
const silent: State = { answered: false, failed: false, settling: false }

let root: Root
let container: HTMLElement

function Page(state: State) {
  return useOpeningPage(state) ? null : 'drawn'
}
const draw = (state: Partial<State>) =>
  act(async () => root.render(createElement(StrictMode, null, createElement(Page, { ...silent, ...state }))))

beforeEach(() => {
  vi.useFakeTimers()
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  vi.useRealTimers()
})

describe('the page before it has anything to show', () => {
  it('draws nothing until the Host answers', async () => {
    await draw({})
    await act(async () => vi.advanceTimersByTime(60_000))
    expect(container.childNodes).toHaveLength(0)
    await draw({ answered: true })
    expect(container.textContent).toBe('drawn')
  })

  it('shows why the Host cannot be reached, and stays through the retry', async () => {
    await draw({ failed: true })
    expect(container.textContent).toBe('drawn')
    await draw({})
    expect(container.textContent).toBe('drawn')
  })

  it('draws the workbench together with the session it opens on', async () => {
    await draw({ answered: true, settling: true })
    expect(container.childNodes).toHaveLength(0)
    await draw({ answered: true })
    expect(container.textContent).toBe('drawn')
    await draw({ answered: true, settling: true })
    expect(container.textContent).toBe('drawn')
  })

  it('waits for that session only a moment, however often the page renders meanwhile', async () => {
    await draw({ answered: true, settling: true })
    await act(async () => vi.advanceTimersByTime(OPENING_HOLD_MS - 1))
    await draw({ answered: true, settling: true })
    expect(container.childNodes).toHaveLength(0)
    await act(async () => vi.advanceTimersByTime(1))
    expect(container.textContent).toBe('drawn')
  })
})

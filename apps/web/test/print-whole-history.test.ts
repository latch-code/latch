// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { emptyHistoryFacts, type TaskDetail } from '@latch-code/protocol'
import { registerHistoryLoader } from '../src/core/sessionHistory.ts'
import { usePrintWholeHistory } from '../src/shell/OlderHistory.tsx'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

type Held = Pick<TaskDetail, 'summary' | 'history'>
const held = (id: string): Held =>
  ({
    summary: { id },
    history: { total: 100, start: 60, hasOlder: true, cursor: 'c', earlier: { ...emptyHistoryFacts(), turns: 30 } },
  }) as unknown as Held

let root: Root
let unregister = () => {}
let container: HTMLElement
const failed = vi.fn<(text: string) => void>()
const print = vi.fn()

function Probe({ detail }: { detail: Held | null }) {
  usePrintWholeHistory(detail, failed)
  return null
}
const show = (detail: Held | null) => act(() => root.render(createElement(Probe, { detail })))
const pressPrint = () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', metaKey: true, cancelable: true }))
const frames = async () => {
  for (let i = 0; i < 3; i++) await new Promise(resolve => setTimeout(resolve, 20))
}

beforeEach(() => {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  window.print = print
  vi.stubGlobal('requestAnimationFrame', (run: FrameRequestCallback) => setTimeout(() => run(0), 0))
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  unregister()
  failed.mockReset()
  print.mockReset()
  vi.unstubAllGlobals()
})

describe('the print shortcut on a session that holds only its newest pages', () => {
  it('prints once every page is in', async () => {
    unregister = registerHistoryLoader({ older: async () => true, until: async () => true })
    await show(held('a'))
    await act(async () => {
      pressPrint()
      await frames()
    })
    expect(print).toHaveBeenCalledTimes(1)
    expect(failed).not.toHaveBeenCalled()
  })

  it('prints nothing and says so when an older page fails to load', async () => {
    unregister = registerHistoryLoader({ older: async () => false, until: async () => false })
    await show(held('a'))
    await act(async () => {
      pressPrint()
      await frames()
    })
    expect(print).not.toHaveBeenCalled()
    expect(failed).toHaveBeenCalledTimes(1)
  })

  it('prints nothing once the reader has moved to another session', async () => {
    let finish!: (whole: boolean) => void
    unregister = registerHistoryLoader({ older: async () => true, until: () => new Promise<boolean>(resolve => (finish = resolve)) })
    await show(held('a'))
    await act(async () => {
      pressPrint()
    })
    await show(held('b'))
    await act(async () => {
      finish(true)
      await frames()
    })
    expect(print).not.toHaveBeenCalled()
    expect(failed).not.toHaveBeenCalled()
  })
})

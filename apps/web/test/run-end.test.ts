// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { useRunEnd } from '../src/hooks/useRunEnd.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

it('sees a run end in the session in view, and none when a running session is left for an idle one', () => {
  const ended = vi.fn()
  function View({ sessionId, active }: { sessionId: string; active: boolean }) {
    useRunEnd(sessionId, active, () => ended(sessionId))
    return null
  }
  const root = createRoot(document.createElement('div'))
  const show = (sessionId: string, active: boolean) => act(() => root.render(createElement(View, { sessionId, active })))

  show('task-1', true)
  show('task-2', false)
  show('task-1', true)
  expect(ended).not.toHaveBeenCalled()

  show('task-1', false)
  expect(ended.mock.calls).toEqual([['task-1']])
  act(() => root.unmount())
})

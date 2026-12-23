// @vitest-environment happy-dom
import { act, createElement, memo, useContext, type DragEvent } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { TaskSummary } from '@latch-code/protocol'
import { ReferenceDrag, useReferenceDrag } from '../src/conversation/referenceDrag.ts'

const source: TaskSummary = { id: 'source', title: 'source', status: 'idle', harnessId: 'standard', updatedAt: '2026-12-01T00:00:00Z' }

let rowDraws: number
let channel: NonNullable<ReturnType<typeof useReferenceDrag>['channel']>
let root: ReturnType<typeof createRoot>

const Row = memo(function Row() {
  channel = useContext(ReferenceDrag)!
  rowDraws++
  return null
})
const row = createElement(Row)
function Shell({ enabled }: { enabled: boolean }) {
  return createElement(ReferenceDrag.Provider, { value: useReferenceDrag(true, enabled).channel }, row)
}
const show = (enabled: boolean) => act(async () => root.render(createElement(Shell, { enabled })))

function start() {
  const preventDefault = vi.fn()
  const setData = vi.fn()
  channel.start({ preventDefault, dataTransfer: { setData } } as unknown as DragEvent, source)
  return { refused: preventDefault.mock.calls.length > 0, carries: setData.mock.calls.length > 0 }
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  rowDraws = 0
  root = createRoot(document.createElement('div'))
})
afterEach(async () => {
  await act(async () => root.unmount())
  vi.unstubAllGlobals()
})

it('does not draw the listed rows again when what is open starts or stops taking references', async () => {
  await show(false)
  await show(true)
  await show(false)
  expect(rowDraws).toBe(1)
})

it('starts a drag only while what is open takes this conversation', async () => {
  await show(false)
  const accepts = vi.fn(() => true)
  channel.receiver.current = { accepts, add: () => {} }
  expect(start()).toEqual({ refused: true, carries: false })
  await show(true)
  expect(start()).toEqual({ refused: false, carries: true })
  accepts.mockReturnValue(false)
  expect(start()).toEqual({ refused: true, carries: false })
  accepts.mockReturnValue(true)
  await show(false)
  expect(start()).toEqual({ refused: true, carries: false })
})

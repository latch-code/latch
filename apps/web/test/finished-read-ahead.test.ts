// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { TaskStatus, TaskSummary } from '@latch-code/protocol'
import { mayReadAhead } from '../src/shell/frontSession.ts'
import { useFinishedReadAhead } from '../src/shell/useFinishedReadAhead.ts'

const task = (id: string, status: TaskStatus): TaskSummary => ({ id, harnessId: 'codex', title: id, status, updatedAt: '2026-12-30' })

it('reads a session that ends while others run, once, one at a time, and never the open one', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const root = createRoot(document.createElement('div'))
  const reads: Array<{ id: string; done: () => void }> = []
  const read = (id: string) => new Promise<boolean>(done => reads.push({ id, done: () => done(true) }))
  const reader = { privateVisible: false, view: true, connected: true, selectedId: 'open' }
  function App({ tasks }: { tasks: TaskSummary[] }) {
    useFinishedReadAhead(tasks, item => mayReadAhead(item, reader), read)
    return null
  }
  const show = (statuses: Record<string, TaskStatus>) =>
    act(async () => root.render(createElement(App, { tasks: Object.entries(statuses).map(([id, status]) => task(id, status)) })))
  const ids = () => reads.map(item => item.id)
  try {
    // A session that had ended when the page first saw it did not just end.
    await show({ open: 'running', a: 'running', b: 'running', c: 'running', old: 'idle' })
    await show({ open: 'running', a: 'waiting-approval', b: 'running', c: 'running', old: 'idle' })
    expect(ids()).toEqual([])
    await show({ open: 'idle', a: 'idle', b: 'failed', c: 'running', old: 'idle' })
    expect(ids()).toEqual(['a'])
    await act(async () => reads[0]!.done())
    expect(ids()).toEqual(['a', 'b'])
    await act(async () => reads[1]!.done())
    await show({ open: 'idle', a: 'idle', b: 'failed', c: 'running', old: 'idle' })
    expect(ids()).toEqual(['a', 'b'])
    // The last one to end leaves the page to its ordinary reading ahead.
    await show({ open: 'idle', a: 'idle', b: 'failed', c: 'idle', old: 'idle' })
    expect(ids()).toEqual(['a', 'b'])
  } finally {
    await act(async () => root.unmount())
    vi.unstubAllGlobals()
  }
})

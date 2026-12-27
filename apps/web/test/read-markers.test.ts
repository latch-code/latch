// @vitest-environment happy-dom
import { act, createElement, useLayoutEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { TaskDetail, TaskSummary } from '@latch-code/protocol'
import { useReadMarkers } from '../src/hooks/useReadMarkers.ts'
import { LiveDetail } from '../src/core/liveDetail.ts'
import { markUnread, readSeen } from '../src/sessions.ts'

const NOW = Date.parse('2026-12-01T00:00:00Z')
const row = (minute: number): TaskSummary => ({
  id: 'open',
  title: 'open',
  status: 'idle',
  harnessId: 'standard',
  updatedAt: new Date(NOW + minute * 60_000).toISOString(),
})

let commits: boolean[]
let markers: ReturnType<typeof useReadMarkers>
let root: ReturnType<typeof createRoot>

function Row({ task, viewing, live, device = 'device' }: { task: TaskSummary; viewing: boolean; live?: LiveDetail; device?: string }) {
  const current = useReadMarkers('origin', device, [task], task, viewing, live)
  const unread = current.unread(task)
  useLayoutEffect(() => {
    markers = current
    commits.push(unread)
  })
  return null
}
const show = async (task: TaskSummary, viewing = true) => {
  commits = []
  await act(async () => root.render(createElement(Row, { task, viewing })))
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers({ now: NOW })
  localStorage.clear()
  root = createRoot(document.createElement('div'))
})
afterEach(async () => {
  await act(async () => root.unmount())
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('draws the session being read once per message, never as unread', async () => {
  await show(row(1))
  expect(commits).toEqual([false])
  await show(row(2))
  expect(commits).toEqual([false])
})

it('keeps the open session unread once it is marked so, until something new is read', async () => {
  await show(row(1))
  await act(async () => markers.setSeen(previous => markUnread(previous, 'open')))
  expect(commits.at(-1)).toBe(true)
  await show(row(1))
  expect(commits).toEqual([true])
  await show(row(2))
  expect(commits).toEqual([false])
})

it('records an observed body without rerendering, releases the newest clock on blur and isolates another device', async () => {
  const live = new LiveDetail()
  const publish = vi.fn()
  const task = row(1)
  const next: TaskDetail = { summary: row(2), cursor: 0, liveText: '', approvals: [], messages: [] }
  const render = (viewing: boolean, device = 'device') => act(async () => root.render(createElement(Row, { task, viewing, live, device })))
  commits = []
  await render(true)
  live.set(next, true)
  // No transcript has subscribed yet.
  expect(live.recordReading(next, publish)).toBe(false)
  const dispose = live.subscribe(() => {})
  expect(live.recordReading(next, publish)).toBe(true)
  expect(readSeen(markers.seenKey)?.seen.open).toBe(next.summary.updatedAt)
  expect(commits).toEqual([false])
  await render(false)
  expect(publish).toHaveBeenCalledOnce()
  expect(live.recordReading(next, publish)).toBe(false)
  expect(markers.unread(row(2))).toBe(false)
  expect(markers.unread(row(3))).toBe(true)
  await render(false, 'another')
  expect(markers.unread(task)).toBe(true)
  await render(true)
  await act(async () => markers.setSeen(previous => markUnread(previous, 'open')))
  expect(live.recordReading(next, publish)).toBe(false)
  expect(markers.unread(task)).toBe(true)
  dispose()
})

it('leaves a session unread while nobody looks, and reads it on return', async () => {
  await show(row(1))
  await show(row(2), false)
  expect(commits).toEqual([true])
  await show(row(2))
  expect(commits).toEqual([false])
})

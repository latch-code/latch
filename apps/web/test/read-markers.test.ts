// @vitest-environment happy-dom
import { act, createElement, useLayoutEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { TaskSummary } from '@latch-code/protocol'
import { useReadMarkers } from '../src/hooks/useReadMarkers.ts'
import { markUnread } from '../src/sessions.ts'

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

function Row({ task, viewing }: { task: TaskSummary; viewing: boolean }) {
  markers = useReadMarkers('origin', 'device', [task], task, viewing)
  const unread = markers.unread(task)
  useLayoutEffect(() => {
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

it('leaves a session unread while nobody looks, and reads it on return', async () => {
  await show(row(1))
  await show(row(2), false)
  expect(commits).toEqual([true])
  await show(row(2))
  expect(commits).toEqual([false])
})

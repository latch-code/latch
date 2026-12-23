// @vitest-environment happy-dom
import { act, createElement, useLayoutEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { TaskStatus, TaskSummary } from '@latch-code/protocol'
import { useRunStart } from '../src/hooks/useRunStart.ts'

it('only remembers the start of an observed run, and time passing commits nothing', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers({ now: 1000 })
  const root = createRoot(document.createElement('div'))
  const commits: Array<number | undefined> = []
  const task = (id: string, status: TaskStatus): TaskSummary => ({ id, title: id, status, harnessId: 'standard', updatedAt: '' })
  function Clock({ tasks, selected }: { tasks: TaskSummary[]; selected: string | null }) {
    const start = useRunStart(tasks, selected)
    useLayoutEffect(() => {
      commits.push(start)
    })
    return null
  }
  const show = async (status: TaskStatus, selected: string | null) => {
    await act(async () => root.render(createElement(Clock, { tasks: [task('seen', status), task('already', 'running')], selected })))
  }
  try {
    await show('idle', 'already')
    expect(commits.at(-1)).toBeUndefined()
    commits.length = 0
    await show('idle', 'seen')
    expect(commits).toEqual([undefined])
    await act(async () => {
      vi.advanceTimersByTime(500)
    })
    await show('running', 'seen')
    expect(commits.at(-1)).toBe(1500)
    expect(vi.getTimerCount()).toBe(0)
    const ran = commits.length
    await act(async () => {
      vi.advanceTimersByTime(2000)
    })
    expect(commits).toHaveLength(ran)
    await show('waiting-approval', null)
    expect(commits.at(-1)).toBeUndefined()
    expect(vi.getTimerCount()).toBe(0)
    await act(async () => {
      vi.advanceTimersByTime(1000)
    })
    await show('waiting-approval', 'seen')
    expect(commits.at(-1)).toBe(1500)
    commits.length = 0
    await show('idle', 'seen')
    expect(commits).toEqual([undefined])
    // The Host's own start is shown: a run that begins or ends is drawn once.
    commits.length = 0
    await show('running', null)
    await show('idle', null)
    expect(commits).toEqual([undefined, undefined])
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    await act(async () => root.unmount())
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

import { expect, test, vi } from 'vitest'
import type { TaskSummary } from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { openedRun, UnattendedRuns } from '../src/unattended-runs.ts'

type Seen = Pick<TaskSummary, 'status' | 'runId' | 'harnessId'>

function runs(initial: Seen) {
  let clock = 1_000_000
  const state = {
    summary: initial as Seen | undefined,
    cancels: [] as Array<[string, string | undefined]>,
    cancelFails: false,
    logs: [] as string[],
  }
  const watcher = new UnattendedRuns({
    now: () => clock,
    async summary() {
      if (!state.summary) throw new AppError(404, 'task-not-found', '找不到该任务')
      return state.summary
    },
    async cancel(sessionId, runId) {
      if (state.cancelFails) throw new AppError(503, 'harness-unavailable', 'Harness 当前不可用')
      state.cancels.push([sessionId, runId])
      if (state.summary) state.summary = { ...state.summary, status: 'cancelled' }
    },
    approvalTtlMs: harnessId => (harnessId === 'standard' ? 60_000 : 30_000),
    log: text => state.logs.push(text),
    tickMs: 3_600_000,
  })
  return { state, watcher, advance: (ms: number) => (clock += ms) }
}

test('cancels the run once its approval has waited as long as an unattended one may, naming that run', async () => {
  const { state, watcher, advance } = runs({ status: 'running', runId: 'run-1', harnessId: 'standard' })
  let released = 0
  watcher.watch('chat', () => released++)
  await watcher.tick()
  state.summary = { status: 'waiting-approval', runId: 'run-1', harnessId: 'standard' }
  advance(59_000)
  await watcher.tick()
  expect(state.cancels).toEqual([])
  advance(1_000)
  state.cancelFails = true
  await watcher.tick()
  expect(state.cancels).toEqual([])
  expect(state.logs).toHaveLength(1)
  // Tried again at the next look.
  state.cancelFails = false
  await watcher.tick()
  expect(state.cancels).toEqual([['chat', 'run-1']])
  await watcher.tick()
  expect(watcher.has('chat')).toBe(false)
  expect(released).toBe(1)
  watcher.close()
})

test('watches the run its own message opened, not one a person has begun since', () => {
  const row = { id: 'row', role: 'user', text: '', createdAt: '' } as const
  expect(openedRun({ status: 'running', runId: 'run-2' }, { ...row, turnId: 'run-1' })).toBe('run-1')
  expect(openedRun({ status: 'running', runId: 'run-2' }, row)).toBe('run-2')
  expect(openedRun({ status: 'idle', runId: 'run-2' }, undefined)).toBeUndefined()
})

test('a run that ended before it could be watched is let go at once, not at the next look', async () => {
  const { state, watcher } = runs({ status: 'idle', runId: 'run-1', harnessId: 'acp' })
  let released = 0
  watcher.watch('chat', () => released++, 'run-1')
  await vi.waitFor(() => expect(watcher.has('chat')).toBe(false))
  // A person's turn has begun meanwhile.
  state.summary = { status: 'running', runId: 'run-2', harnessId: 'acp' }
  watcher.watch('chat', () => released++, 'run-1')
  await vi.waitFor(() => expect(watcher.has('chat')).toBe(false))
  expect(released).toBe(2)
  expect(state.cancels).toEqual([])
  // One that is not known yet may still have to begin.
  state.summary = { status: 'idle', runId: 'run-2', harnessId: 'acp' }
  watcher.watch('chat')
  await new Promise(resolve => setImmediate(resolve))
  expect(watcher.has('chat')).toBe(true)
  watcher.close()
})

test('stops watching, and cancels nothing, once its run ends or a later run of the session starts', async () => {
  const { state, watcher, advance } = runs({ status: 'running', runId: 'run-1', harnessId: 'acp' })
  let released = 0
  watcher.watch('chat', () => released++)
  await watcher.tick()
  state.summary = { status: 'waiting-approval', runId: 'run-2', harnessId: 'acp' }
  advance(3_600_000)
  await watcher.tick()
  expect(state.cancels).toEqual([])
  expect(watcher.has('chat')).toBe(false)
  expect(released).toBe(1)

  watcher.watch('gone', () => released++)
  state.summary = undefined
  await watcher.tick()
  expect(watcher.has('gone')).toBe(false)
  expect(released).toBe(2)
  watcher.close()
})

test('a settled run ends its watch at once; another run settling leaves a watch that knows its run', async () => {
  const { watcher } = runs({ status: 'running', runId: 'run-2', harnessId: 'standard' })
  let released = 0
  watcher.watch('chat', () => released++, 'run-2')
  watcher.settled('chat', 'run-1')
  expect(watcher.has('chat')).toBe(true)
  watcher.settled('chat', 'run-2')
  expect(watcher.has('chat')).toBe(false)
  expect(released).toBe(1)
  // A watch that has not learnt its run yet is not ended by a run settling.
  watcher.watch('other')
  watcher.settled('other', 'run-0')
  expect(watcher.has('other')).toBe(true)
  watcher.close()
})

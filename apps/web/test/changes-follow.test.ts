// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { ChangeList, TaskSummary, TurnChanges } from '@latch-code/protocol'
import { pageApi } from '../src/core/api.ts'
import { FOLLOW_MS, useChanges } from '../src/panel/changes/useChanges.ts'

vi.mock('../src/core/api.ts', async original => ({
  ...(await original<typeof import('../src/core/api.ts')>()),
  pageApi: (await import('./host-api.ts')).fakeHostApi(),
}))
const api = vi.mocked(pageApi)

let root: Root | undefined
let container: HTMLElement | undefined
afterEach(async () => {
  if (root) await act(async () => root!.unmount())
  container?.remove()
  root = undefined
  container = undefined
  vi.useRealTimers()
  vi.unstubAllGlobals()
  api.mockReset()
})

const turn: TurnChanges = { turnId: 't1', startedAt: '2026-12-08T00:00:00.000Z', state: 'running', files: 1 }
const listOf = (paths: string[]): ChangeList => ({
  scope: 'turn',
  turnId: 't1',
  running: true,
  files: paths.map(path => ({ root: 'default', path, status: 'M', add: 1, del: 0 })),
  totals: { files: paths.length, add: paths.length, del: 0 },
})

/** A session whose turn runs, its changes list mounted as the panel mounts it (`follow` on or off). */
async function mount(id: string, follow: boolean, status: TaskSummary['status'] = 'running') {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  let files = ['a.ts']
  const reads: string[] = []
  api.mockImplementation(async (path: string) => {
    reads.push(path)
    if (path.endsWith('/changes/turns')) return { turns: [{ ...turn, state: status === 'running' ? 'running' : 'settled' }] }
    return listOf(files)
  })
  const seen: Array<{ files: string[] | undefined; revision: number }> = []
  function Probe() {
    const { list, revision } = useChanges({ id, status, runId: 'r1' }, { kind: 'latest' }, false, follow)
    seen.push({ files: list?.files.map(file => file.path), revision })
    return null
  }
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => root!.render(createElement(Probe)))
  await act(async () => {})
  const tick = async () => {
    await act(async () => {
      vi.advanceTimersByTime(FOLLOW_MS)
    })
    await act(async () => {})
  }
  return {
    reads,
    seen,
    tick,
    change: (next: string[]) => {
      files = next
    },
  }
}

const lists = (reads: string[]) => reads.filter(path => path.includes('/changes?'))

it('reads a running turn’s list again on its own while it is in front, and draws only what changed', async () => {
  const { reads, seen, tick, change } = await mount('follow-1', true)
  expect(lists(reads)).toHaveLength(1)
  expect(seen.at(-1)?.files).toEqual(['a.ts'])
  const revision = seen.at(-1)!.revision
  const draws = seen.length

  await tick()
  expect(lists(reads)).toHaveLength(2)
  // The same answer: nothing draws again and the open files keep their reading.
  expect(seen).toHaveLength(draws)

  change(['a.ts', 'b.ts'])
  await tick()
  expect(lists(reads)).toHaveLength(3)
  expect(seen.at(-1)?.files).toEqual(['a.ts', 'b.ts'])
  expect(seen.at(-1)!.revision).toBe(revision + 1)
})

it('keeps the last list without a word when a quiet read fails', async () => {
  const { reads, seen, tick } = await mount('follow-2', true)
  api.mockImplementation(async (path: string) => {
    reads.push(path)
    throw new TypeError('Failed to fetch')
  })
  const draws = seen.length
  await tick()
  expect(seen).toHaveLength(draws)
  expect(seen.at(-1)?.files).toEqual(['a.ts'])
})

it('does not read again by itself where nobody follows the list, or once the turn has ended', async () => {
  const unfollowed = await mount('follow-3', false)
  await unfollowed.tick()
  expect(lists(unfollowed.reads)).toHaveLength(1)
  await act(async () => root!.unmount())
  root = undefined
  vi.useRealTimers()

  const settled = await mount('follow-4', true, 'idle')
  await settled.tick()
  expect(lists(settled.reads)).toHaveLength(1)
})

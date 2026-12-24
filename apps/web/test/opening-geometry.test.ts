// @vitest-environment happy-dom
import { act, createElement, useLayoutEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Message } from '@latch-code/protocol'
import { ApiError, pageApi } from '../src/core/api.ts'
import { bindSessionCacheAuthority } from '../src/core/sessionCache.ts'
import { usePrFollowNotice } from '../src/panel/delivery/PrFollow.tsx'
import { OverviewAgentSection } from '../src/shell/OverviewAgentSection.tsx'
import { overviewAgents } from '../src/shell/overviewAgents.ts'

vi.mock('../src/core/api.ts', async original => ({
  ...(await original<typeof import('../src/core/api.ts')>()),
  pageApi: (await import('./host-api.ts')).fakeHostApi(),
}))
const api = vi.mocked(pageApi)

let host: HTMLElement
let root: Root
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  bindSessionCacheAuthority('device-1')
  host = document.createElement('div')
  root = createRoot(host)
})
afterEach(() => {
  act(() => root.unmount())
  vi.unstubAllGlobals()
  api.mockReset()
  bindSessionCacheAuthority(null)
})

it('draws a session’s last PR notice with the session, and keeps it when the next read fails', async () => {
  const drawn: Array<[string, number | undefined]> = []
  function Probe({ sessionId }: { sessionId: string }) {
    const { notice, dismiss } = usePrFollowNotice(sessionId, true)
    useLayoutEffect(() => void drawn.push([sessionId, notice?.comments]))
    return createElement('button', { onClick: dismiss })
  }
  const open = (sessionId: string) => act(async () => root.render(createElement(Probe, { sessionId })))
  api.mockImplementation(async (path: string) => ({
    follow: path.includes('tasks/a/') ? { enabled: true, revision: 'r', notice: { at: '1', comments: 2, failures: 0 } } : null,
  }))
  await open('a')
  expect(drawn.at(-1)).toEqual(['a', 2])
  await open('b')
  expect(drawn.filter(([id]) => id === 'b').every(([, comments]) => comments === undefined)).toBe(true)
  api.mockRejectedValue(new Error('offline'))
  drawn.length = 0
  await open('a')
  expect(drawn.every(([, comments]) => comments === 2)).toBe(true)
  act(() => host.querySelector('button')!.click())
  expect(drawn.at(-1)).toEqual(['a', undefined])
  // Neither a refusal nor a change of device or permissions leaves it to be drawn again.
  const unseen = async () => {
    await open('b')
    drawn.length = 0
    api.mockRejectedValue(new Error('offline'))
    await open('a')
    expect(drawn.every(([, comments]) => comments === undefined)).toBe(true)
  }
  await open('b')
  api.mockRejectedValue(new ApiError(403, 'forbidden', 'refused'))
  await open('a')
  await unseen()
  await open('b')
  api.mockResolvedValue({ follow: { enabled: true, revision: 'r', notice: { at: '2', comments: 1, failures: 0 } } })
  await open('a')
  expect(drawn.at(-1)).toEqual(['a', 1])
  bindSessionCacheAuthority('device-2')
  await unseen()
})

it('counts the agents of turns not read yet and keeps the places of their rows', () => {
  const agent = (id: string): Message => ({
    id,
    role: 'tool',
    text: '',
    subagent: { title: id, status: 'done', steps: [] },
  })
  const onShowAll = vi.fn()
  const draw = (held: number, unread: number) =>
    act(() => {
      const rows = overviewAgents(
        's',
        [],
        Array.from({ length: held }, (_, index) => agent(`a${index}`)),
        [],
      ).children
      const actions = { openSession: vi.fn(), inspect: vi.fn(), reveal: vi.fn(), review: vi.fn() }
      root.render(createElement(OverviewAgentSection, { rows, unread, onShowAll, harnesses: [], connected: true, actions }))
    })
  draw(1, 6)
  expect(host.querySelectorAll('li')).toHaveLength(4)
  expect(host.querySelectorAll('li[aria-hidden]')).toHaveLength(3)
  expect(host.querySelector('.overview-agents-heading')!.textContent).toContain('7')
  act(() => host.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')!.click())
  expect(onShowAll).toHaveBeenCalledOnce()
  draw(7, 0)
  expect(host.querySelectorAll('li')).toHaveLength(7)
  expect(host.querySelector('.overview-agents-heading')!.textContent).toContain('7')
})

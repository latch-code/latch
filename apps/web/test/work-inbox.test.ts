// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { TaskSummary } from '@latch-code/protocol'
import { ApiError } from '../src/core/api.ts'
import { setLocale } from '../src/core/i18n.ts'
import { needsYouKey, type NeedsYouItem } from '../src/core/needsYou.ts'
import type { ShellState } from '../src/shell/useShellLayout.tsx'
import WorkInbox from '../src/shell/WorkInbox.tsx'

const at = '2026-12-28T00:00:00.000Z'
/** A failure the Host still holds, whose notice this device has read or muted. */
const failed = {
  id: 'broken',
  title: '修复超时',
  status: 'failed',
  harnessId: 'standard',
  updatedAt: at,
  board: { card: true, group: 'attention', reason: 'failed', settle: 'run-1' },
} as TaskSummary
const item = {
  key: needsYouKey('here', 'session', 'broken'),
  hostId: 'here',
  kind: 'session',
  spaces: ['code'],
  projects: [],
  agents: [],
  sessions: ['broken'],
  requests: 1,
  notices: [],
  notification: { eventId: 'e', category: 'problem', kind: 'failed', at, active: true, unread: true, sessionId: 'broken' },
} as NeedsYouItem

let root: Root
let container: HTMLElement
const api = vi.fn()
const refresh = vi.fn(async () => {})
const open = (scopes: string[]) =>
  act(async () =>
    root.render(
      createElement(WorkInbox, {
        shell: {
          api,
          refresh,
          needsYou: [item],
          route: { entry: 'sessions', inbox: true },
          connection: 'connected',
          onStage: true,
          ownHostId: 'here',
          preferences: {},
          windowWidth: 1600,
          panelLeft: 0,
          quickChatBeside: 0,
          access: { legacy: false, scopes: new Set(scopes) },
          catalog: { harnesses: [], workspaces: [] },
          snapshot: { tasks: [failed], approvals: [], device: { scopes, dataScope: 'all' } },
        } as unknown as ShellState,
      }),
    ),
  )
const button = () => [...container.querySelectorAll<HTMLButtonElement>('.inbox-detail button')].find(one => one.textContent === '标记已读')

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  setLocale('zh-CN')
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  api.mockReset()
  refresh.mockClear()
  vi.unstubAllGlobals()
})

it('lets a failure with no notice go through the Host, and says so when the Host did not take it', async () => {
  await open(['view', 'run'])
  api.mockRejectedValueOnce(new ApiError(503, 'storage-unavailable', '暂时无法保存，请重试。'))
  await act(async () => button()!.click())
  expect(api).toHaveBeenCalledExactlyOnceWith('tasks/broken/attend', { method: 'POST', body: { settle: 'run-1', opened: true } })
  expect(container.querySelector('.inbox-detail > [role="alert"]')!.textContent).toBe('暂时无法保存，请重试。')
  // It can be pressed again, and a run settled anew meanwhile is only read again.
  api.mockRejectedValueOnce(new ApiError(409, 'attend-stale', '会话已有新的结果，请刷新后再试。'))
  await act(async () => button()!.click())
  expect(container.querySelector('.inbox-detail > [role="alert"]')).toBeNull()
  expect(refresh).toHaveBeenCalledTimes(2)
})

it('offers a device that may not tell the Host nothing it could not do', async () => {
  await open(['run'])
  expect(container.querySelector('.inbox-detail h2')!.textContent).not.toBe('')
  expect(button()).toBeUndefined()
})

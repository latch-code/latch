// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { ComputersView } from '../src/core/shell.ts'
import { ComputersSettings } from '../src/settings/ComputersSettings.tsx'

const localId = 'a'.repeat(52)
const remoteId = 'b'.repeat(52)

afterEach(() => {
  document.body.replaceChildren()
  delete window.latchShell
  vi.unstubAllGlobals()
})

async function openRemove(computer: Record<string, unknown>, boundAgents?: (hostId: string) => string[]) {
  const view: ComputersView = {
    computers: [
      { hostId: localId, name: 'studio', local: true, state: 'online' },
      { hostId: remoteId, name: 'linux-srv', local: false, state: 'online', ...computer },
    ],
  } as ComputersView
  const remove = vi.fn(async () => ({ ok: true as const, revokedThere: true }))
  window.latchShell = {
    kind: 'electron',
    platform: 'darwin',
    devMode: true,
    computers: { list: async () => view, subscribe: () => () => {}, open: async () => ({ ok: true }), remove },
  } as unknown as typeof window.latchShell
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  await act(async () => {
    root.render(createElement(ComputersSettings, { initialComputer: remoteId, ...(boundAgents ? { boundAgents } : {}) }))
  })
  const row = container.querySelector<HTMLElement>(`[data-computer="${remoteId}"]`)!
  await act(async () => [...row.querySelectorAll('button')].find(button => button.textContent === '移除')!.click())
  return { dialog: document.querySelector<HTMLElement>('.confirm-dialog')!, remove, unmount: () => act(() => root.unmount()) }
}

it('says before removing a computer which Agents work on it and that running work stops reporting back', async () => {
  const bound = vi.fn((hostId: string) => (hostId === remoteId ? ['云端助手', '发布助手'] : []))
  const { dialog, remove, unmount } = await openRemove({ running: 1 }, bound)
  expect(dialog.textContent).toContain('这台 Mac 上保存的它的连接与页面数据会被删除。')
  expect(dialog.textContent).toContain('这些 Agent 的工作电脑是它：云端助手、发布助手')
  expect(dialog.textContent).toContain('还在执行的委托，这台 Mac 之后收不到结果')
  // It warns and leaves the choice: nothing is removed until the person confirms.
  expect(remove).not.toHaveBeenCalled()
  unmount()
})

it('adds nothing to the question when nothing depends on that computer', async () => {
  const { dialog, unmount } = await openRemove({})
  expect(dialog.textContent).toContain('这台 Mac 上保存的它的连接与页面数据会被删除。')
  expect(dialog.textContent).not.toContain('工作电脑是它')
  expect(dialog.textContent).not.toContain('收不到结果')
  unmount()
})

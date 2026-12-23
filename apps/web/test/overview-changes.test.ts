// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { ChangeList, TaskDetail } from '@latch-code/protocol'
import { pageApi } from '../src/core/api.ts'
import { OverviewChangesSection } from '../src/shell/OverviewChangesSection.tsx'

vi.mock('../src/core/api.ts', async original => ({
  ...(await original<typeof import('../src/core/api.ts')>()),
  pageApi: (await import('./host-api.ts')).fakeHostApi(),
}))
const api = vi.mocked(pageApi)

it('opens the displayed scope, and replaces legacy observations with the retained Host list when available', async () => {
  const detail: TaskDetail = {
    summary: { id: 's', title: 't', harnessId: 'standard', status: 'idle', updatedAt: '' },
    messages: [{ id: 'u', role: 'user', text: 'edit', outputs: [{ root: 'temp', path: 'watch.txt', change: 'created' }] }],
    cursor: 0,
    liveText: '',
    approvals: [],
  }
  let list: ChangeList = {
    scope: 'turn',
    turnId: 'run',
    partial: true,
    files: Array.from({ length: 105 }, (_, i) => ({ root: `folder-${i}`, path: 'same.txt', status: 'M' })),
    totals: { files: 105, add: 0, del: 0 },
  }
  const read = api.mockImplementation(async (path: string) => (path.endsWith('/turns') ? { turns: [] } : list))
  const open = vi.fn()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.createElement('div')
  const root = createRoot(host)
  const draw = async (current: TaskDetail) =>
    act(async () => {
      root.render(
        createElement(OverviewChangesSection, { detail: current, summary: current.summary, canRead: true, readRecord: true, onOpen: open }),
      )
    })
  try {
    await draw(detail)
    host.querySelector('button')!.click()
    expect(open).toHaveBeenLastCalledWith({ scope: 'latest' })
    expect(read).not.toHaveBeenCalled()
    await draw({ ...detail, summary: { ...detail.summary, runId: 'run' } })
    expect(host.textContent).toContain('至少 105 个文件')
    expect(host.textContent).toContain('显示前 6 个文件')
    expect(host.textContent).not.toContain('watch.txt')
    const buttons = host.querySelectorAll<HTMLButtonElement>('li button')
    expect(buttons).toHaveLength(6)
    buttons[1]!.click()
    expect(open).toHaveBeenLastCalledWith({ turnId: 'run', file: { root: 'folder-1', path: 'same.txt' } })
    list = { scope: 'turn', turnId: 'next', files: [], totals: { files: 0, add: 0, del: 0 } }
    await draw({ ...detail, summary: { ...detail.summary, runId: 'next' } })
    expect(host.textContent).not.toContain('watch.txt')
    expect(host.textContent).not.toContain('105 个文件')
  } finally {
    act(() => root.unmount())
    vi.unstubAllGlobals()
    read.mockRestore()
  }
})

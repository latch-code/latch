// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { HarnessCommandCatalogue } from '@latch-code/protocol'
import { pageApi } from '../src/core/api.ts'
import { hasCatalogueTokens, peekHarnessCommands, useHarnessCommandsState } from '../src/hooks/useHarnessCommands.ts'

vi.mock('../src/core/api.ts', async original => ({
  ...(await original<typeof import('../src/core/api.ts')>()),
  pageApi: (await import('./host-api.ts')).fakeHostApi(),
}))
const api = vi.mocked(pageApi)

function Draft({ index, scope, harnessId }: { index: number; scope: string; harnessId: string }) {
  const { catalogue, loading } = useHarnessCommandsState({ harnessId, mode: 'agent' }, scope)
  return createElement('output', { 'data-index': index }, catalogue?.commands[0]?.name ?? (loading ? 'loading' : 'empty'))
}

it('shares a pending lookup within the same authority and ignores a stale catalogue when the selection changes', async () => {
  type Reply = { catalogue: HarnessCommandCatalogue }
  const requests: Array<{ signal: AbortSignal; finish: (name: string) => void }> = []
  api.mockImplementation((_path, options) => {
    const signal = options?.signal
    if (!signal) throw new Error('Expected a cancellable lookup')
    return new Promise<Reply>(resolve => {
      requests.push({
        signal,
        finish: name => resolve({ catalogue: { commands: [{ name }], source: 'harness', reportedAt: 'now' } }),
      })
    })
  })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  const host = document.createElement('div')
  const root = createRoot(host)
  const render = (selection: string, second?: string) =>
    act(() => {
      root.render([
        createElement(Draft, { key: 'one', index: 1, scope: 'host/device-one', harnessId: selection }),
        ...(second ? [createElement(Draft, { key: 'two', index: 2, scope: second, harnessId: 'first' })] : []),
      ])
    })
  const visible = () => Array.from(host.querySelectorAll('output'), output => output.textContent)
  try {
    render('first', 'host/device-one')
    expect(requests).toHaveLength(1)
    render('second', 'host/device-one')
    expect(requests).toHaveLength(2)
    expect(requests[0]!.signal.aborted).toBe(false)
    await act(async () => requests[0]!.finish('shared'))
    expect(visible()).toEqual(['loading', 'shared'])
    render('first', 'host/device-two')
    expect(requests).toHaveLength(4)
    expect(requests[1]!.signal.aborted).toBe(true)
    await act(async () => requests[1]!.finish('stale'))
    expect(visible()).toEqual(['loading', 'loading'])
    await act(async () => {
      requests[2]!.finish('own')
      requests[3]!.finish('other')
    })
    expect(visible()).toEqual(['own', 'other'])
  } finally {
    act(() => root.unmount())
    hidden.mockRestore()
    vi.unstubAllGlobals()
  }
})

it('synchronously peeks the resolved catalogue under the same authority, skips polling when poll is false, and clears on authority change', async () => {
  expect(hasCatalogueTokens('/plan 设计方案')).toBe(true)
  expect(hasCatalogueTokens('  ／model')).toBe(true)
  expect(hasCatalogueTokens('请用 $lark-apps 检查')).toBe(true)
  expect(hasCatalogueTokens('普通文本 /Users/alex/notes.md')).toBe(false)
  expect(hasCatalogueTokens('https://example.com/plan')).toBe(false)

  api.mockResolvedValue({
    catalogue: {
      commands: [{ name: 'plan', description: 'Switch to plan mode', inputHint: '[open|<description>]' }],
      skills: [{ name: 'lark-apps', invocation: '$lark-apps', description: '飞书应用' }],
      source: 'harness',
      reportedAt: 'now',
    },
  })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false)
  const setIntervalSpy = vi.spyOn(window, 'setInterval')
  const host = document.createElement('div')
  const root = createRoot(host)
  function OneShot({ authority }: { authority: string }) {
    const { catalogue, loading } = useHarnessCommandsState(
      { harnessId: 'codex', workspaceId: 'ws_1', mode: 'agent' },
      `scope:${authority}`,
      { authority, poll: false },
    )
    return createElement('output', null, loading ? 'loading' : (catalogue?.commands[0]?.name ?? 'none'))
  }
  try {
    setIntervalSpy.mockClear()
    await act(async () => {
      root.render(createElement(OneShot, { authority: 'auth-1' }))
    })
    expect(host.textContent).toBe('plan')
    expect(setIntervalSpy).not.toHaveBeenCalled()
    expect(peekHarnessCommands(api.scope, 'auth-1', 'codex', 'ws_1')?.commands[0]?.name).toBe('plan')
    // A different authority never sees the previous authority's cached catalogue, and switching wipes it immediately.
    expect(peekHarnessCommands(api.scope, 'auth-2', 'codex', 'ws_1')).toBeUndefined()
    await act(async () => {
      root.render(createElement(OneShot, { authority: 'auth-2' }))
    })
    expect(peekHarnessCommands(api.scope, 'auth-1', 'codex', 'ws_1')).toBeUndefined()
  } finally {
    act(() => root.unmount())
    setIntervalSpy.mockRestore()
    hidden.mockRestore()
    vi.unstubAllGlobals()
  }
})

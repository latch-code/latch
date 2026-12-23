// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { HarnessCommandCatalogue } from '@latch-code/protocol'
import { pageApi } from '../src/core/api.ts'
import { useHarnessCommandsState } from '../src/hooks/useHarnessCommands.ts'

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

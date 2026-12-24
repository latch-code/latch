// @vitest-environment happy-dom
// What belongs to one Host stays with it when the page shows several: every case here has two Hosts on screen that use
// the same ids, so only the Host tells them apart.
import { act, createElement, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AppSnapshot, TaskSummary, UiPanelInfo } from '@latch-code/protocol'
import {
  resetRoomCreateStore,
  submitRoomCreate,
  useRoomCreateDraft,
  type RoomCreateDraftState,
} from '../src/agents/rooms/roomCreateStore.ts'
import { askJoinItem, ItemJoinDialog } from '../src/board/ItemPageJoin.tsx'
import { ClientPluginPanel, panelModuleUrl } from '../src/components/ClientPluginPanel.tsx'
import { ApiTimeoutError, hostApi, pageApi, type HostApi } from '../src/core/api.ts'
import { onAppData, onAppUpdated, publishAppData, publishAppUpdated } from '../src/core/appEvents.ts'
import { bindAllAuthorities, bindPeerAuthorities, registerAuthorityHandler } from '../src/core/authorityRegistry.ts'
import { HostScope } from '../src/core/hostScope.tsx'
import { onPluginSettingsSaved, pluginSettingsSaved } from '../src/settings/pluginSettingsChanges.ts'
import type { ShellState } from '../src/shell/useShellLayout.tsx'
import { closeUsage, openUsage, useUsageRequest, type UsageRequest } from '../src/usage/surface.ts'
import { fakeHostApi } from './host-api.ts'

const HOST_A = 'b'.repeat(52)
const HOST_B = 'c'.repeat(52)
const HASH = '0123456789abcdef'.repeat(4)

let root: Root
let container: HTMLElement
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  closeUsage()
  resetRoomCreateStore()
  vi.unstubAllGlobals()
})

/** `make()` once under each Host's scope, as the two workbenches stand side by side. */
const render = (hosts: Record<string, HostApi>, make: (name: string) => ReactNode) =>
  act(async () =>
    root.render(
      Object.entries(hosts).map(([name, api]) =>
        createElement(HostScope, { key: name, api, children: createElement('section', { 'data-host': name }, make(name)) }),
      ),
    ),
  )
const place = (name: string) => container.querySelector<HTMLElement>(`[data-host="${name}"]`)!

it('names a panel’s module only for the page’s own Host and a whole content hash', () => {
  const panel = (moduleHash: unknown) => ({ id: 'context insights', moduleHash }) as Pick<UiPanelInfo, 'id' | 'moduleHash'>
  expect(panelModuleUrl(pageApi, panel(HASH))).toBe(`/link/api/ui-modules/context%20insights/${HASH}.mjs`)
  expect(panelModuleUrl(hostApi(HOST_A), panel(HASH))).toBeUndefined()
  const wrong = [`../${HASH.slice(3)}`, `../${HASH}`, HASH.toUpperCase(), HASH.slice(1), `${HASH}0`, `${HASH}\n`, undefined, 1, [HASH]]
  for (const hash of wrong) expect(panelModuleUrl(pageApi, panel(hash)), JSON.stringify(hash)).toBeUndefined()
})

it('never imports another computer’s panel module, and says where its view is', async () => {
  const imported: string[] = []
  const address = (api: HostApi) => api.url(`ui-modules/board/${HASH}.mjs`)
  for (const api of [pageApi, hostApi(HOST_A)])
    vi.doMock(address(api), () => {
      imported.push(address(api))
      return { default: () => createElement('p', null, `module of ${address(api)}`) }
    })
  const panel = { id: 'board', pluginId: 'board', pluginName: 'Board', title: 'Board', moduleHash: HASH } as UiPanelInfo
  const summary: TaskSummary = { harnessId: 'standard', id: 's1', title: 's1', status: 'idle', updatedAt: '' }
  try {
    await render({ own: pageApi, other: hostApi(HOST_A) }, () =>
      createElement(ClientPluginPanel, { panel, summary, canCompose: true, onCompose: () => {} }),
    )
    await act(async () => vi.dynamicImportSettled())
    // The same panel is imported and drawn on the page's own Host, so an import on the other one would show here.
    expect(place('own').textContent).toBe(`module of ${address(pageApi)}`)
    expect(imported).toEqual([address(pageApi)])
    expect(place('other').textContent).toBe('这个插件的界面只在那台电脑自己的窗口里显示。')
  } finally {
    for (const api of [pageApi, hostApi(HOST_A)]) vi.doUnmock(address(api))
  }
})

it('lets a panel read in its first effect when its module is already loaded', async () => {
  const api = fakeHostApi()
  api.mockResolvedValue({})
  const address = api.url(`ui-modules/checks/${HASH}.mjs`)
  const reads: string[] = []
  type Props = { react: typeof import('react'); readData: (id: string) => Promise<unknown> }
  vi.doMock(address, () => ({
    default: ({ react, readData }: Props) => {
      react.useEffect(() => {
        void readData('criteria').then(
          () => reads.push('read'),
          () => reads.push('refused'),
        )
      }, [])
      return null
    },
  }))
  const panel = { id: 'checks', pluginId: 'checks', pluginName: 'Checks', title: 'Checks', moduleHash: HASH } as UiPanelInfo
  const summary: TaskSummary = { harnessId: 'standard', id: 's1', title: 's1', status: 'idle', updatedAt: '' }
  const draw = (key: string) =>
    render({ own: api }, () => createElement(ClientPluginPanel, { key, panel, summary, canCompose: true, onCompose: () => {} }))
  try {
    await draw('first')
    await act(async () => vi.dynamicImportSettled())
    expect(reads).toEqual(['read'])
    // The module is held now, so the panel is drawn in the same commit as the component around it.
    await draw('again')
    expect(reads).toEqual(['read', 'read'])
    expect(api).toHaveBeenCalledTimes(2)
    expect(api.mock.lastCall?.[0]).toBe('tasks/s1/ui-panels/checks%3Acriteria')
  } finally {
    vi.doUnmock(address)
  }
})

it('shows 额度与用量 only on the Host it was opened for, and only that Host shuts it', async () => {
  const seen: Record<string, UsageRequest | null> = {}
  function Probe({ name }: { name: string }) {
    seen[name] = useUsageRequest()
    return null
  }
  const [a, b] = [fakeHostApi(HOST_A), fakeHostApi(HOST_B)]
  await render({ a, b }, name => createElement(Probe, { name }))
  act(() => openUsage(a, { view: 'usage', harnessId: 'codex' }))
  expect(seen.a).toMatchObject({ view: 'usage', harnessId: 'codex' })
  expect(seen.b).toBeNull()
  act(() => closeUsage(b))
  expect(seen.a).toMatchObject({ view: 'usage', harnessId: 'codex' })
  act(() => closeUsage(a))
  expect(seen.a).toBeNull()
})

it('keeps a group whose creation stayed unknown on its Host through another computer’s change, and retries it there', async () => {
  const [a, b] = [fakeHostApi(HOST_A), fakeHostApi(HOST_B)]
  // A device without private access stores nothing, so what is kept here is kept by the store itself.
  const snapshotWith = (scopes: string[]) =>
    ({
      instanceId: 'host',
      host: { hostId: 'host', devMode: false, presence: { status: 'unavailable' }, tls: null },
      device: { id: 'device-1', listener: 'unix', status: 'active', scopes, dataScope: 'work' },
      tasks: [],
      approvals: [],
    }) as unknown as AppSnapshot
  let snapshot = snapshotWith(['view', 'run'])
  const seen: Record<string, RoomCreateDraftState> = {}
  function Probe({ name }: { name: string }) {
    seen[name] = useRoomCreateDraft(snapshot)
    return null
  }
  const draw = () => render({ a, b }, name => createElement(Probe, { name }))
  const send = () =>
    submitRoomCreate(a, {
      snapshot,
      effectiveSelected: ['agt_11111111-1111-1111-1111-111111111111'],
      directRemoteByKey: new Map(),
      title: '协作',
      autoTitle: '',
      workspaceId: '',
      worktree: false,
      hasRemoteSelected: false,
      syncRemoteReplies: true,
      refresh: async () => {},
    })
  const published: Array<string | null> = []
  bindAllAuthorities('page')
  bindPeerAuthorities(['other-computer'])
  const stop = registerAuthorityHandler(authority => published.push(authority))
  try {
    await draw()
    a.mockRejectedValueOnce(new ApiTimeoutError())
    await act(async () => expect(await send()).toEqual({ ok: false }))
    const attempt = seen.a!.frozenAttempt
    expect(attempt).toMatchObject({ title: '协作', requestId: expect.stringMatching(/^[0-9a-f-]{36}$/u) })
    expect(seen.b!.frozenAttempt).toBeNull()
    expect(seen.b!.title).toBe('')

    // The other computer leaves the window: the page's authority moves, still signed in.
    published.length = 0
    await act(async () => bindPeerAuthorities([]))
    expect(published).toEqual([expect.stringMatching(/^page\n/u)])
    expect(seen.a!.frozenAttempt).toEqual(attempt)

    a.mockResolvedValueOnce({ room: { room: { id: 'rm_made' } } })
    await act(async () => expect(await send()).toEqual({ ok: true, roomId: 'rm_made' }))
    expect(a.mock.calls.map(([path, options]) => [path, (options?.body as { requestId: string }).requestId])).toEqual([
      ['agent-rooms', attempt!.requestId],
      ['agent-rooms', attempt!.requestId],
    ])
    expect(b).not.toHaveBeenCalled()

    // What this device may do on that Host changing does drop one.
    a.mockRejectedValueOnce(new ApiTimeoutError())
    await act(async () => expect(await send()).toEqual({ ok: false }))
    expect(seen.a!.frozenAttempt).not.toBeNull()
    snapshot = snapshotWith(['view'])
    await draw()
    expect(seen.a!.frozenAttempt).toBeNull()
  } finally {
    stop()
    bindPeerAuthorities([])
    bindAllAuthorities(null)
  }
})

it('asks 加入待办 on the session’s own Host and adds it there', async () => {
  const [a, b] = [fakeHostApi(HOST_A), fakeHostApi(HOST_B)]
  a.mockResolvedValue({})
  const shell = {
    phone: false,
    snapshot: { items: [{ id: 'itm_1', title: '同名待办', sessionIds: [], createdAt: '', updatedAt: '2026-12-08T00:00:00.000Z' }] },
    refresh: vi.fn(async () => {}),
  } as unknown as ShellState
  const options = () => [...document.querySelectorAll<HTMLButtonElement>('.item-pick-option')]
  act(() => askJoinItem(a, 's1'))
  await render({ b }, () => createElement(ItemJoinDialog, { shell }))
  expect(options()).toHaveLength(0)
  expect(place('b').childElementCount).toBe(0)
  await render({ a, b }, () => createElement(ItemJoinDialog, { shell }))
  expect(options()).toHaveLength(1)
  await act(async () => options()[0]!.click())
  expect(a).toHaveBeenCalledExactlyOnceWith('work/items/itm_1/sessions', { method: 'POST', body: { sessionId: 's1' } })
  expect(b).not.toHaveBeenCalled()
  expect(options()).toHaveLength(0)
})

it('passes what one computer’s stream says, and what is saved there, to that computer’s places only', () => {
  const heard: string[] = []
  const listen = (name: string, api: HostApi) => [
    onAppData(api, change => heard.push(`${name} data ${change.version}`)),
    onAppUpdated(api, id => heard.push(`${name} updated ${id}`)),
    onPluginSettingsSaved(api, id => heard.push(`${name} saved ${id}`)),
  ]
  const [mac, other] = [fakeHostApi(), fakeHostApi(HOST_A)]
  const stops = [...listen('mac', mac), ...listen('other', other)]
  const event = { instanceId: 'i1', pluginId: 'notes' }
  publishAppData(other, JSON.stringify({ ...event, type: 'app.data', scope: 'global', key: 'list', version: 3 }), 'i1')
  expect(publishAppUpdated(other, JSON.stringify({ ...event, type: 'app.updated' }), 'i1')).toBe(true)
  pluginSettingsSaved(other, 'notes')
  expect(heard).toEqual(['other data 3', 'other updated notes', 'other saved notes'])
  for (const stop of stops) stop()
  pluginSettingsSaved(mac, 'notes')
  expect(heard).toHaveLength(3)
})

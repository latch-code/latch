import { describe, expect, it, vi } from 'vitest'
import type { HarnessInfo } from '@latch-code/protocol'
import {
  panelCatalogueTarget,
  prefetchAccountCatalogues,
  prefetchOnDraft,
  readHarnessCatalogue,
  readModelOnSelect,
  readNeedsLogin,
  readOnSelect,
  readOnSlash,
  readsOnPermission,
  readsOnSelect,
  slashCatalogueTarget,
} from '../src/composer/harnessCatalogue.tsx'
import { saveOfferedPreset } from '../src/core/offeredHarness.ts'
import { bindAllAuthorities } from '../src/core/authorityRegistry.ts'
import { fakeHostApi } from './host-api.ts'

vi.mock('../src/core/offeredHarness.ts', () => ({ saveOfferedPreset: vi.fn() }))

const api = fakeHostApi()
const access = { scopes: new Set(['view', 'run'] as const) }
const harness = (read: HarnessInfo['catalogueRead']) =>
  ({ id: 'agent-one', status: 'ready', catalogueRead: read }) as unknown as HarnessInfo

describe('reading a draft’s model and thinking panel', () => {
  const local = { ...access, local: true, admin: true }
  const request = harness({ when: 'request', modes: true })
  const read = { when: 'request', modes: true } as const
  const list = { options: [], perModel: [], reportedAt: '2026-11-08T00:00:00Z', source: 'check' as const }

  it('asks for a missing list or just the selected model’s missing levels, leaving cached and failed reads alone', () => {
    expect(panelCatalogueTarget(api, request, local)).toEqual({})
    expect(readsOnSelect(api, request, access)).toBe(false)
    expect(panelCatalogueTarget(api, { ...request, catalogue: list }, local)).toBeUndefined()
    // A session-sourced catalogue that omitted models (with no prior explicit read) still requests a catalogue read on panel open.
    expect(panelCatalogueTarget(api, { ...request, catalogue: { ...list, source: 'session' } }, local)).toEqual({})
    expect(
      panelCatalogueTarget(
        api,
        {
          ...request,
          catalogue: { ...list, source: 'session' },
          catalogueRead: { ...read, last: { at: '2026-11-08T00:00:00Z', ok: true } },
        },
        local,
      ),
    ).toBeUndefined()
    expect(panelCatalogueTarget(api, { ...request, catalogue: list }, local, 'large')).toEqual({ model: 'large' })
    expect(
      panelCatalogueTarget(api, { ...request, catalogueRead: { ...read, modes: false }, catalogue: list }, local, 'large'),
    ).toBeUndefined()
    expect(
      panelCatalogueTarget(api, { ...request, catalogueRead: { ...read, last: { at: '2026-11-08T00:00:00Z', ok: false } } }, local),
    ).toBeUndefined()
    expect(panelCatalogueTarget(api, { ...request, catalogueRead: { ...read, running: true } }, local)).toBeUndefined()
    expect(panelCatalogueTarget(api, request, { ...local, scopes: new Set(['view']) })).toBeUndefined()
  })

  it('only saves a ready offered preset for a local admin with run', () => {
    const offered = { ...request, offer: { presetId: 'pi' } }
    expect(panelCatalogueTarget(api, offered, local)).toEqual({})
    expect(panelCatalogueTarget(api, offered, { ...local, local: false })).toBeUndefined()
    expect(panelCatalogueTarget(api, offered, { ...local, admin: false })).toBeUndefined()
    expect(panelCatalogueTarget(api, { ...offered, status: 'unavailable' }, local)).toBeUndefined()
  })

  it('joins the save and first read even if the panel receives the registered Harness while saving', async () => {
    api.mockClear().mockResolvedValue({ ran: true })
    let saved!: (value: boolean) => void
    vi.mocked(saveOfferedPreset).mockReturnValueOnce(
      new Promise(resolve => {
        saved = resolve
      }),
    )
    const first = readHarnessCatalogue(api, { ...request, offer: { presetId: 'pi' } }, false)
    const second = readHarnessCatalogue(api, request, false)
    expect(first).toBe(second)
    expect(saveOfferedPreset).toHaveBeenCalledExactlyOnceWith(api, 'pi')
    expect(api).not.toHaveBeenCalled()
    saved(true)
    await first
    expect(api).toHaveBeenCalledExactlyOnceWith('agents/agent-one/catalogue', { method: 'POST', body: { auto: false } })
    api.mockClear()
  })
  it('retains a failed model read across panel openings but permits a manual retry or a new catalogue', async () => {
    const target = { ...request, id: 'retry-test', catalogue: list }
    api.mockRejectedValueOnce(new Error('Read failed'))
    await expect(readHarnessCatalogue(api, target, false, 'large')).rejects.toThrow('Read failed')
    expect(panelCatalogueTarget(api, target, local, 'large')).toBeUndefined()
    expect(panelCatalogueTarget(api, target, local, 'small')).toEqual({ model: 'small' })
    expect(panelCatalogueTarget(api, { ...target, catalogue: { ...list, reportedAt: '2026-11-09T00:00:00Z' } }, local, 'large')).toEqual({
      model: 'large',
    })
    api.mockResolvedValueOnce({ ran: true })
    await readHarnessCatalogue(api, target, false, 'large')
    expect(api).toHaveBeenLastCalledWith('agents/retry-test/catalogue', { method: 'POST', body: { auto: false, model: 'large' } })
    api.mockClear()
  })
  it('also leaves a failed automatic list for a manual retry when selecting the same Harness again', async () => {
    const target = { ...harness({ when: 'select', modes: true }), id: 'offline-list' }
    api.mockRejectedValueOnce(new Error('Offline'))
    await expect(readHarnessCatalogue(api, target, true)).rejects.toThrow('Offline')
    expect(readsOnSelect(api, target, access)).toBe(false)
    expect(readsOnPermission(api, target, access)).toBe(false)
    expect(panelCatalogueTarget(api, target, local)).toBeUndefined()
    expect(readsOnSelect(api, { ...target, commandCatalogue: { generation: 'new definition' } }, access)).toBe(true)
    api.mockClear()
  })
})

describe('reading a Harness by selection', () => {
  it('reads once while it runs, and again when the Host has no read of a changed definition', async () => {
    let finish!: () => void
    api.mockReturnValue(new Promise(resolve => (finish = () => resolve({ ran: true }))))
    const unread = harness({ when: 'select', modes: true })
    expect(readsOnPermission(api, unread, access)).toBe(true)
    const done = new Promise<void>(resolve => readOnSelect(api, unread, resolve))
    // Asked already: opening 权限 again starts nothing more.
    expect(readsOnSelect(api, unread, access)).toBe(false)
    finish()
    await done
    expect(api).toHaveBeenCalledTimes(1)
    // The Host reports the read it kept, so nothing more is due for this definition.
    expect(readsOnPermission(api, harness({ when: 'select', modes: true, last: { at: '2026-11-08T00:00:00Z', ok: true } }), access)).toBe(
      false,
    )
    // Its definition changed and the Host has no read of the new one: opening 权限 reads it, as its note says.
    expect(readsOnPermission(api, unread, access)).toBe(true)
  })
})

describe('a visible draft prefetching its Harness by itself', () => {
  it('discards late account results and retries a previous failure after the authority changes', async () => {
    const remote = fakeHostApi('identity')
    const peer = { ...harness({ when: 'select', modes: false }), id: 'peer', presetId: 'codex' }
    const current = { ...peer, id: 'codex' }
    const done = vi.fn()
    const pick = () => prefetchAccountCatalogues(remote, current, [current, peer], access, done)
    let fail!: (cause: Error) => void
    remote.mockReturnValueOnce(
      new Promise((_, reject) => {
        fail = reject
      }),
    )
    let finish!: () => void
    remote.mockReturnValueOnce(
      new Promise(resolve => {
        finish = () => resolve({ ran: true })
      }),
    )
    try {
      bindAllAuthorities('first')
      pick()
      const previous = readHarnessCatalogue(remote, peer, true)
      bindAllAuthorities('second')
      pick()
      expect(remote).toHaveBeenCalledTimes(2)
      fail(new Error('old identity'))
      await expect(previous).rejects.toThrow('old identity')
      expect(done).not.toHaveBeenCalled()
      expect(readsOnSelect(remote, peer, access)).toBe(false)
      finish()
      await vi.waitFor(() => expect(done).toHaveBeenCalledTimes(1))
      expect(readsOnSelect(remote, peer, access)).toBe(true)
      remote.mockRejectedValueOnce(new Error('offline'))
      await expect(readHarnessCatalogue(remote, peer, false)).rejects.toThrow('offline')
      expect(readsOnSelect(remote, peer, access)).toBe(false)
      bindAllAuthorities('third')
      expect(readsOnSelect(remote, peer, access)).toBe(true)
    } finally {
      fail(new Error('finished'))
      finish()
      bindAllAuthorities(null)
    }
  })
  it('only prefetches missing saved Codex accounts with run access and shares reads with a quick switch', async () => {
    const remote = fakeHostApi('peer')
    const current = { ...harness({ when: 'select', modes: false }), id: 'codex', presetId: 'codex' }
    const work = { ...current, id: 'codex-work', account: true as const }
    const accounts: HarnessInfo[] = [
      current,
      { ...work, id: 'different', presetId: 'claude-agent' },
      { ...work, id: 'offered', offer: { presetId: 'codex' } },
      { ...work, id: 'disabled', status: 'unavailable' },
      { ...work, id: 'request', catalogueRead: { when: 'request', modes: false } },
      { ...work, id: 'session', catalogueRead: { when: 'select', modes: true } },
      { ...work, id: 'running', catalogueRead: { when: 'select', modes: false, running: true } },
      { ...work, id: 'failed', catalogueRead: { when: 'select', modes: false, last: { at: 'now', ok: false } } },
      { ...work, id: 'cached', catalogue: { options: [], perModel: [], reportedAt: 'now', source: 'check' } },
      work,
    ]
    const done = vi.fn()
    remote.mockResolvedValue({ ran: true })
    prefetchAccountCatalogues(remote, current, accounts, { scopes: new Set(['view']) }, done)
    expect(remote).not.toHaveBeenCalled()
    prefetchAccountCatalogues(remote, current, accounts, access, done)
    prefetchOnDraft(remote, work, access, done)
    prefetchAccountCatalogues(remote, current, accounts, access, done)
    expect(readsOnSelect(api, work, access)).toBe(true)
    await vi.waitFor(() => expect(done).toHaveBeenCalledTimes(1))
    prefetchAccountCatalogues(remote, current, accounts, access, done)
    expect(remote).toHaveBeenCalledExactlyOnceWith('agents/codex-work/catalogue', { method: 'POST', body: { auto: true } })
  })

  it('limits background reads across reopenings and prioritizes the tab actually picked', async () => {
    const remote = fakeHostApi('many')
    const current = { ...harness({ when: 'select', modes: false }), id: 'codex', presetId: 'codex' }
    const accounts = ['one', 'two', 'three', 'four'].map(id => ({ ...current, id, account: true as const }))
    remote.mockResolvedValue({ ran: true })
    const done = vi.fn()
    prefetchAccountCatalogues(remote, current, accounts, access, done)
    prefetchAccountCatalogues(remote, current, accounts, access, done)
    expect(remote).toHaveBeenCalledTimes(2)
    prefetchAccountCatalogues(remote, current, accounts, access, done, 'four')
    expect(remote.mock.calls.map(([path]) => path)).toEqual(['agents/one/catalogue', 'agents/two/catalogue', 'agents/four/catalogue'])
    await vi.waitFor(() => expect(done).toHaveBeenCalledTimes(3))
  })

  it('asks once per Host observation, so a refused read and the snapshot it brings back ask nothing more', async () => {
    api.mockClear().mockResolvedValue({ ran: false })
    const unconfirmed = { ...harness({ when: 'select', modes: true }), id: 'unconfirmed-agent', commandCatalogue: { generation: 'one' } }
    const onDone = vi.fn()
    prefetchOnDraft(api, unconfirmed, access, onDone)
    await vi.waitFor(() => expect(onDone).toHaveBeenCalledTimes(1))
    // The refresh after `ran: false` carries an equal Harness in a new object: the draft's effect sees it again.
    prefetchOnDraft(api, structuredClone(unconfirmed), access, onDone)
    prefetchOnDraft(api, structuredClone(unconfirmed), access, onDone)
    expect(api).toHaveBeenCalledTimes(1)
    // A replaced driver is a new observation.
    prefetchOnDraft(api, { ...unconfirmed, commandCatalogue: { generation: 'two' } }, access, onDone)
    await vi.waitFor(() => expect(onDone).toHaveBeenCalledTimes(2))
    expect(api).toHaveBeenCalledTimes(2)
    api.mockClear()
  })

  it('reads the slash menu’s commands once per observation, even when the read ends before the snapshot that records it', async () => {
    api.mockClear().mockResolvedValue({ ran: true })
    const unchecked = {
      ...harness({ when: 'select', modes: true }),
      id: 'unchecked-agent',
      capabilities: { permission: { enforcement: 'agent' } },
      commandCatalogue: { generation: 'one' },
    } as unknown as HarnessInfo
    const onDone = vi.fn()
    const remote = { ...access, local: false, admin: false }
    readOnSlash(api, unchecked, remote, onDone)
    await vi.waitFor(() => expect(onDone).toHaveBeenCalledTimes(1))
    readOnSlash(api, structuredClone(unchecked), remote, onDone)
    expect(api).toHaveBeenCalledTimes(1)
    expect(api).toHaveBeenCalledWith('agents/unchecked-agent/catalogue', { method: 'POST', body: { auto: false } })
    api.mockClear()
  })

  it('prefetches missing commands on an older model catalogue and shares the attempt with the slash menu', async () => {
    const target = {
      ...harness({ when: 'select', modes: true, last: { ok: true, at: 'before' } }),
      id: 'legacy-commands',
      capabilities: { permission: { enforcement: 'agent' } },
      catalogue: { options: [], perModel: [], reportedAt: 'before', source: 'session' },
      commandCatalogue: { generation: 'one' },
    } as unknown as HarnessInfo
    const remote = { ...access, local: false, admin: false }
    const onDone = vi.fn()
    api.mockClear()
    prefetchOnDraft(api, target, remote, onDone)
    expect(api).not.toHaveBeenCalled()
    let finish!: (value: { ran: boolean }) => void
    api.mockReturnValueOnce(new Promise(resolve => (finish = resolve)))
    prefetchOnDraft(api, target, remote, onDone, true)
    readOnSlash(api, target, remote, onDone)
    expect(api).toHaveBeenCalledExactlyOnceWith('agents/legacy-commands/catalogue', { method: 'POST', body: { auto: true } })
    finish({ ran: true })
    await vi.waitFor(() => expect(onDone).toHaveBeenCalledTimes(1))
    readOnSlash(api, target, remote, onDone)
    expect(api).toHaveBeenCalledTimes(1)
  })

  it('allows opening slash to request a read after automatic launch was refused', async () => {
    const target = {
      ...harness({ when: 'select', modes: true, last: { ok: true, at: 'before' } }),
      id: 'legacy-unconfirmed',
      capabilities: { permission: { enforcement: 'agent' } },
      catalogue: { options: [], perModel: [], reportedAt: 'before', source: 'session' },
      commandCatalogue: { generation: 'one' },
    } as unknown as HarnessInfo
    const remote = { ...access, local: false, admin: false }
    const onDone = vi.fn()
    api.mockClear().mockResolvedValueOnce({ ran: false }).mockResolvedValueOnce({ ran: true })
    prefetchOnDraft(api, target, remote, onDone, true)
    await vi.waitFor(() => expect(onDone).toHaveBeenCalledTimes(1))
    prefetchOnDraft(api, target, remote, onDone, true)
    readOnSlash(api, target, remote, onDone)
    await vi.waitFor(() => expect(onDone).toHaveBeenCalledTimes(2))
    expect(api.mock.calls).toEqual([
      ['agents/legacy-unconfirmed/catalogue', { method: 'POST', body: { auto: true } }],
      ['agents/legacy-unconfirmed/catalogue', { method: 'POST', body: { auto: false } }],
    ])
  })
})

it('reads a model again after the Host replaces the catalogue for a changed definition', async () => {
  api.mockClear().mockResolvedValue({ ran: true })
  const onDone = vi.fn()
  const first = {
    ...harness({ when: 'select', modes: true }),
    id: 'per-model-agent',
    catalogue: { options: [], perModel: [], reportedAt: '2026-11-13T00:00:00Z', source: 'check' as const },
  }
  readModelOnSelect(api, first, 'large', onDone)
  await vi.waitFor(() => expect(onDone).toHaveBeenCalledTimes(1))
  expect(api).toHaveBeenCalledTimes(1)
  readModelOnSelect(api, first, 'large', onDone)
  expect(api).toHaveBeenCalledTimes(1)
  readModelOnSelect(api, { ...first, catalogue: { ...first.catalogue, reportedAt: '2026-11-13T01:00:00Z' } }, 'large', onDone)
  await vi.waitFor(() => expect(onDone).toHaveBeenCalledTimes(2))
  expect(api).toHaveBeenCalledTimes(2)
})

describe('a read refused for want of a login', () => {
  const at = '2026-11-15T03:00:00.000Z'
  const refused = { when: 'select', modes: true, last: { at, ok: false, loginRequired: true, message: 'Qwen Code 还没登录。' } } as const
  const list = (reportedAt: string) => ({ options: [], perModel: [], reportedAt, source: 'session' as const })

  it('goes by the Host’s mark of the Harness’s error code, never by the words of the failure', () => {
    expect(readNeedsLogin(harness(refused))).toBe(true)
    // The same sentence without the mark is any other failure.
    const { loginRequired: _mark, ...unmarked } = refused.last
    expect(readNeedsLogin(harness({ ...refused, last: unmarked }))).toBe(false)
    expect(readNeedsLogin(harness({ when: 'select', modes: true, last: { at, ok: true } }))).toBe(false)
    expect(readNeedsLogin(harness({ when: 'select', modes: true }))).toBe(false)
    expect(readNeedsLogin(undefined)).toBe(false)
  })

  it('stops once something newer says it is logged in: a running process, or a session started since', () => {
    expect(readNeedsLogin({ ...harness(refused), login: { checkable: true } })).toBe(false)
    expect(readNeedsLogin({ ...harness(refused), login: { reported: { status: 'authenticated' } } })).toBe(false)
    expect(readNeedsLogin({ ...harness(refused), login: { reported: { status: 'unknown' } } })).toBe(true)
    expect(readNeedsLogin({ ...harness(refused), catalogue: list('2026-11-15T03:05:00.000Z') })).toBe(false)
    // A list from before the refusal says nothing about now.
    expect(readNeedsLogin({ ...harness(refused), catalogue: list('2026-11-14T00:00:00.000Z') })).toBe(true)
  })
})

describe('reading Harness commands when opening a draft slash menu', () => {
  const local = { ...access, local: true, admin: true }
  const request = {
    ...harness({ when: 'request', modes: true }),
    capabilities: { permission: { enforcement: 'harness' } },
    extensionSupport: { reports: ['commands'] },
    commandCatalogue: { generation: 'g1' },
  } as unknown as HarnessInfo

  it('asks once for unread request or select Harnesses, including upgraded definitions with an older model catalogue', () => {
    expect(slashCatalogueTarget(api, request, local)).toBe(true)
    expect(
      slashCatalogueTarget(
        api,
        {
          ...request,
          catalogue: { options: [], perModel: [], reportedAt: '2026-11-08T00:00:00Z', source: 'session' },
          catalogueRead: { when: 'request', modes: true, last: { at: '2026-11-08T00:00:00Z', ok: true } },
        },
        local,
      ),
    ).toBe(true)
    expect(slashCatalogueTarget(api, { ...request, commandCatalogue: { generation: 'g1', checked: true } }, local)).toBe(false)
    expect(
      slashCatalogueTarget(
        api,
        { ...request, catalogueRead: { when: 'request', modes: true, last: { at: '2026-11-08T00:00:00Z', ok: false } } },
        local,
      ),
    ).toBe(false)
    expect(slashCatalogueTarget(api, { ...request, extensionSupport: { reports: [] } }, local)).toBe(false)
    expect(slashCatalogueTarget(api, request, { ...local, scopes: new Set(['view']) })).toBe(false)
  })
})

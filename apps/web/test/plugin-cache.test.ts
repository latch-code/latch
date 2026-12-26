// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AppSnapshot, PluginInfo, PluginPackageDetail, PluginPackageSummary } from '@latch-code/protocol'
import { createPluginPackageTemplate } from '@latch-code/protocol'
import { pageApi } from '../src/core/api.ts'
import type { DeviceAccess } from '../src/core/permissions.ts'
import {
  invalidatePluginCache,
  peekPluginDetail,
  peekPluginList,
  peekPluginPackages,
  pluginAudienceKey,
  pluginSnapshotKey,
  prefetchPluginDetail,
  readPluginDetail,
  readPluginList,
  readPluginPackages,
  resetPluginCache,
} from '../src/settings/pluginCache.ts'

afterEach(() => {
  resetPluginCache()
  vi.unstubAllGlobals()
})

function snapshot(overrides: Partial<AppSnapshot> = {}): AppSnapshot {
  return {
    revision: 1,
    instanceId: 'host-a',
    host: { hostId: 'h1', name: 'Mac' },
    device: { id: 'dev-1', dataScope: 'all' },
    tasks: [],
    apps: [],
    catalog: { uiPanels: [], skills: [], providers: [], unusableProviders: [], harnesses: [], workspacePages: [] },
    ...overrides,
  } as unknown as AppSnapshot
}

function access(overrides: Partial<DeviceAccess> = {}): DeviceAccess {
  return {
    legacy: false,
    local: true,
    admin: true,
    scopes: new Set(['view', 'admin']),
    device: { id: 'dev-1', dataScope: 'all' } as AppSnapshot['device'],
    ...overrides,
  }
}

const summary = (id: string, revision: string): PluginPackageSummary => ({
  id,
  name: id,
  version: '1.0.0',
  description: '',
  revision,
  appliedRevision: revision,
  enabled: true,
  trusted: false,
  capabilities: ['skill:guide'],
  state: 'applied',
})

const detail = (id: string, revision: string): PluginPackageDetail => ({
  ...summary(id, revision),
  bundle: createPluginPackageTemplate('skill', id),
  review: {
    revision,
    version: '1.0.0',
    source: { kind: 'local' },
    baseAppliedRevision: revision,
    confirmationRequired: false,
    hostModules: [],
    toolNames: [],
    panels: [],
    pages: [],
    skills: [],
    dataPanels: [],
    findings: [],
  },
})

describe('pluginCache', () => {
  it('keeps a late read from replacing a fresher list or restoring an invalidated detail', async () => {
    let resolveOld!: (reply: Response) => void
    let resolveStale!: (reply: Response) => void
    const fetch = vi
      .fn()
      .mockReturnValueOnce(
        new Promise<Response>(resolve => {
          resolveOld = resolve
        }),
      )
      .mockResolvedValueOnce(Response.json({ plugins: [{ id: 'new' }] }))
      .mockReturnValueOnce(
        new Promise<Response>(resolve => {
          resolveStale = resolve
        }),
      )
    vi.stubGlobal('fetch', fetch)
    const audience = pluginAudienceKey(snapshot(), access())
    const first = readPluginList(pageApi, audience)
    await readPluginList(pageApi, audience, { fresh: true })
    resolveOld(Response.json({ plugins: [{ id: 'old' }] }))
    await first
    expect(peekPluginList(audience)?.[0]?.id).toBe('new')
    const pending = readPluginDetail(pageApi, audience, 'alpha', { revision: 'a' })
    invalidatePluginCache(audience, 'alpha')
    resolveStale(Response.json({ package: detail('alpha', 'a') }))
    await pending
    expect(peekPluginDetail(audience, 'alpha')).toBeUndefined()
  })

  it('isolates cached packages, plugins and details across Host, device and scope changes', async () => {
    const rev = 'a'.repeat(64)
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith('/plugin-packages')) return Response.json({ packages: [summary('alpha', rev)] })
      if (url.endsWith('/plugins')) return Response.json({ plugins: [{ id: 'alpha', name: 'Alpha', enabled: true, capabilities: [] }] })
      if (url.endsWith('/plugin-packages/alpha')) return Response.json({ package: detail('alpha', rev) })
      return new Response(null, { status: 404 })
    })
    vi.stubGlobal('fetch', fetch)

    const a = pluginAudienceKey(snapshot({ instanceId: 'host-a' }), access())
    const b = pluginAudienceKey(snapshot({ instanceId: 'host-b' }), access())
    const remote = pluginAudienceKey(snapshot({ instanceId: 'host-a' }), access({ local: false, admin: false }))
    expect(a).not.toBe(b)
    expect(a).not.toBe(remote)

    await Promise.all([readPluginPackages(pageApi, a), readPluginList(pageApi, a), readPluginDetail(pageApi, a, 'alpha')])
    expect(peekPluginPackages(a)).toHaveLength(1)
    expect(peekPluginList(a)).toHaveLength(1)
    expect(peekPluginDetail(a, 'alpha', rev)?.id).toBe('alpha')

    // Another Host or permission scope sees nothing from audience A and clears A on read.
    expect(peekPluginPackages(b)).toBeUndefined()
    expect(peekPluginList(b)).toBeUndefined()
    expect(peekPluginDetail(b, 'alpha', rev)).toBeUndefined()
    await readPluginPackages(pageApi, b)
    expect(peekPluginPackages(a)).toBeUndefined()
    expect(peekPluginDetail(a, 'alpha')).toBeUndefined()
  })

  it('deduplicates concurrent reads, supports prefetch and evicts stale details when revisions move', async () => {
    let rev = '1'.repeat(64)
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith('/plugin-packages')) return Response.json({ packages: [summary('alpha', rev)] })
      if (url.endsWith('/plugins')) {
        const plugins: Partial<PluginInfo>[] = [{ id: 'alpha', name: 'Alpha', enabled: true, capabilities: [] }]
        return Response.json({ plugins })
      }
      if (url.endsWith('/plugin-packages/alpha')) return Response.json({ package: detail('alpha', rev) })
      return new Response(null, { status: 404 })
    })
    vi.stubGlobal('fetch', fetch)

    const audience = pluginAudienceKey(snapshot(), access())
    const [p1, p2] = await Promise.all([readPluginPackages(pageApi, audience), readPluginPackages(pageApi, audience)])
    expect(p1).toBe(p2)
    expect(fetch).toHaveBeenCalledTimes(1)

    prefetchPluginDetail(pageApi, audience, 'alpha', rev, rev)
    const d = await readPluginDetail(pageApi, audience, 'alpha', { revision: rev, appliedRevision: rev })
    expect(d.revision).toBe(rev)
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(peekPluginDetail(audience, 'alpha', rev, rev)?.id).toBe('alpha')
    expect(peekPluginDetail(audience, 'alpha', '2'.repeat(64))).toBeUndefined()

    // Moving the package revision evicts the old detail automatically on fresh list read.
    rev = '2'.repeat(64)
    await readPluginPackages(pageApi, audience, { fresh: true })
    expect(peekPluginDetail(audience, 'alpha')).toBeUndefined()

    invalidatePluginCache(audience)
    expect(peekPluginPackages(audience)).toBeUndefined()
  })

  it('keeps pluginSnapshotKey stable across unrelated revision and task streaming updates', () => {
    const base = snapshot({ revision: 1 })
    const streamed = snapshot({
      revision: 99,
      tasks: [{ id: 't1', title: 'Streaming chat', status: 'running' } as AppSnapshot['tasks'][number]],
    })
    expect(pluginSnapshotKey(base)).toBe(pluginSnapshotKey(streamed))

    const withApp = snapshot({
      revision: 100,
      apps: [
        {
          pluginId: 'bridge',
          appId: 'settings',
          title: 'Bridge',
          pluginName: 'Bridge',
          version: '1.0.0',
          revision: 'r'.repeat(64),
          capabilities: {},
          dataVersion: 1,
          placement: 'settings',
          status: 'ready',
          bundleHash: 'b'.repeat(64),
        },
      ],
    })
    expect(pluginSnapshotKey(withApp)).not.toBe(pluginSnapshotKey(base))
    // A draft the Host imported or built by itself: nothing else of the snapshot says so.
    const packages = (pluginPackagesVersion: string) =>
      snapshot({ catalog: { harnesses: [], providers: [], workspaces: [], defaults: {} as never, pluginPackagesVersion } })
    expect(pluginSnapshotKey(packages('2'))).not.toBe(pluginSnapshotKey(packages('1')))
  })
})

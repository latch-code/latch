// @vitest-environment happy-dom
import { act, createElement, useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPluginPackageTemplate, PLUGIN_MARKETPLACE_PAGE, type AppSnapshot, type PluginPackageDetail } from '@latch-code/protocol'
import { hostApi, pageApi } from '../src/core/api.ts'
import { oldHostWords } from '../src/core/build.ts'
import { deviceAccess, isHeadlessHost } from '../src/core/permissions.ts'
import { shellRemoteControl, type LatchShell, type ShellRemoteControl } from '../src/core/shell.ts'
import { SettingsPage, settingsSections } from '../src/settings/SettingsPage.tsx'
import { SettingsNavigationProvider, SettingsPages } from '../src/settings/navigation.tsx'

import { PluginsSettings } from '../src/settings/PluginsSettings.tsx'
import { LarkAutoReplySettings } from '../src/settings/LarkAutoReplySettings.tsx'
import { PluginDetailView, pluginItems } from '../src/settings/PluginDetailView.tsx'
import { canEditPluginPackages, packageReach } from '../src/settings/pluginAssets.ts'
import { PluginMutationReviewBody } from '../src/settings/PluginMutationReview.tsx'
import * as hostRegistry from '../src/core/hostRegistry.tsx'
import { pluginAudienceKey, resetPluginCache } from '../src/settings/pluginCache.ts'
import { RemoteSetupCard, SetupCard } from '../src/newSession/NewSession.tsx'
import { RemoteProviderForm } from '../src/components/RemoteProviderForm.tsx'
import { AboutSettings } from '../src/settings/AboutSettings.tsx'

afterEach(() => {
  resetPluginCache()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  delete window.latchShell
  document.body.replaceChildren()
})

function stubRemoteControl(): ShellRemoteControl {
  return {
    browse: vi.fn(async () => ({
      ok: true as const,
      data: {
        path: '/home/dev',
        parent: '/home',
        home: '/home/dev',
        roots: [{ label: '~', path: '/home/dev' }],
        entries: [],
        source: 'latch' as const,
      },
    })),
    addProject: vi.fn(async () => ({
      ok: true as const,
      data: { workspace: { id: 'p1', name: 'repo', path: '/home/dev/repo' }, added: [], refused: [] },
    })),
    addProjectFolders: vi.fn(async () => ({
      ok: true as const,
      data: { workspace: { id: 'p1', name: 'repo', path: '/home/dev/repo' }, added: [], refused: [] },
    })),
    removeProject: vi.fn(async () => ({ ok: true as const, data: { id: 'p1' } })),
    cloneProject: vi.fn(async () => ({ ok: true as const, data: { workspace: { id: 'p1', name: 'repo', path: '/home/dev/repo' } } })),
    listHarnesses: vi.fn(async () => ({ ok: true as const, data: { harnesses: [] } })),
    enableHarness: vi.fn(async () => ({ ok: true as const, data: { agent: { id: 'claude', name: 'Claude Code' } } })),
    disableHarness: vi.fn(async () => ({ ok: true as const, data: { id: 'claude' } })),
    listProviders: vi.fn(async () => ({ ok: true as const, data: { providers: [] } })),
    addProvider: vi.fn(async () => ({
      ok: true as const,
      data: {
        provider: {
          id: 'p1',
          name: 'OpenAI',
          kind: 'openai-responses' as const,
          baseURL: 'https://api.openai.com/v1',
          models: ['gpt-4.1'],
          defaultModel: 'gpt-4.1',
          enabled: true,
          hasKey: true,
          originConfirmed: true,
        },
      },
    })),
    setProviderKey: vi.fn(async () => ({ ok: false as const, error: 'failed', message: 'fail' })),
    removeProvider: vi.fn(async () => ({ ok: true as const, data: { id: 'p1' } })),
    restartHost: vi.fn(async () => ({ ok: true as const, data: { status: 'restarted' as const } })),
  }
}

function makeSnapshot(overrides: Partial<AppSnapshot> = {}): AppSnapshot {
  return {
    version: '0.1.0',
    hostName: 'n37-192-097',
    host: {
      hostId: 'a'.repeat(52),
      devMode: false,
      presence: { status: 'available' },
      tls: null,
      runtime: { platform: 'linux', headless: true, presenceBackend: 'cli' },
    },
    device: {
      id: 'dev_1',
      name: 'Macbook',
      listener: 'loopback-tcp',
      scopes: ['view', 'run', 'approve:standard'],
      dataScope: 'all',
    },
    catalog: {
      defaults: { workspaceId: 'default', harnessId: 'standard' },
      harnesses: [],
      providers: [],
      workspaces: [],
      features: { mcp: true, extensions: true, data: true },
    },
    tasks: [],
    ...overrides,
  } as unknown as AppSnapshot
}

function larkSnapshot(): AppSnapshot {
  const base = makeSnapshot()
  return makeSnapshot({
    catalog: { ...base.catalog!, features: { ...base.catalog!.features, pluginPackages: true } },
    device: { ...base.device, status: 'active', pairedBy: { method: 'invitation' }, scopes: ['view', 'run', 'approve:elevated'] },
  })
}

describe('headless SSH host detection and copy', () => {
  it('identifies headless hosts from runtime.headless or platform === linux', () => {
    expect(isHeadlessHost(makeSnapshot())).toBe(true)
    expect(
      isHeadlessHost(
        makeSnapshot({
          host: {
            hostId: 'a'.repeat(52),
            devMode: false,
            presence: { status: 'available' },
            tls: null,
            runtime: { platform: 'darwin', headless: false, presenceBackend: 'macos-helper' },
          },
        }),
      ),
    ).toBe(false)
  })

  it('produces SSH remote-restart copy and headless CLI copy without macOS presence repin', () => {
    const remoteWords = oldHostWords('n37-192-097', false, { headless: true, canRemoteRestart: true })
    expect(remoteWords.label).toContain('重启远端 Latch')
    expect(remoteWords.detail).not.toContain('presence repin')

    const headlessCliWords = oldHostWords('n37-192-097', false, { headless: true, canRemoteRestart: false })
    expect(headlessCliWords.detail).toContain('host restart')
    expect(headlessCliWords.detail).not.toContain('presence repin')
  })
})

describe('SSH control plane settings unlocking and headless components', () => {
  it('unlocks workspaces, engines, providers, and plugins on non-admin SSH views while keeping host-only admin sections hidden', () => {
    const snapshot = makeSnapshot({
      catalog: {
        defaults: { workspaceId: 'default', harnessId: 'standard' },
        harnesses: [],
        providers: [],
        workspaces: [],
        features: { mcp: true, extensions: true, data: true, pluginPackages: true },
      } as unknown as AppSnapshot['catalog'],
    })
    const remoteControl = stubRemoteControl()
    const shell = {
      kind: 'electron',
      remote: true,
      devMode: true,
      platform: 'darwin',
      remoteControl,
    } as unknown as LatchShell
    window.latchShell = shell

    const access = deviceAccess(snapshot, shell, pageApi)
    expect(access.admin).toBe(false)
    expect(access.local).toBe(false)
    const remoteManaged = shellRemoteControl(pageApi) !== null
    const allowed = settingsSections(snapshot, access, remoteManaged)
    expect(allowed).toContain('workspaces')
    expect(allowed).toContain('engines')
    expect(allowed).toContain('providers')
    expect(allowed).toContain('plugins')
    expect(settingsSections(snapshot, access, true, false)).not.toContain('plugins')
    expect(settingsSections(snapshot, access, true, false)).toContain('providers')
    expect(allowed).not.toContain('relays')
    expect(allowed).not.toContain('mcp')
    expect(allowed).not.toContain('data')

    // Non-SSH remote devices stay read-only; SSH-managed devices with dataScope 'all' unlock plugin packages.
    expect(canEditPluginPackages(snapshot, access, false)).toBe(false)
    expect(canEditPluginPackages({ ...snapshot, uiMode: 'bundled' }, access, true)).toBe(true)
    const mac = {
      ...snapshot,
      host: { ...snapshot.host, runtime: { platform: 'darwin', headless: false, presenceBackend: 'macos-helper' } },
    } as const
    const older = { ...snapshot, host: { ...snapshot.host } }
    delete older.host.runtime
    for (const target of [mac, older]) {
      expect(settingsSections(target, access, true)).toEqual(expect.arrayContaining(['workspaces', 'engines', 'providers']))
      expect(settingsSections(target, access, true)).not.toContain('plugins')
      expect(canEditPluginPackages(target, access, true)).toBe(false)
    }
    expect(pluginAudienceKey(snapshot, access, false)).not.toBe(pluginAudienceKey(snapshot, access, true))
    const workOnlySnapshot = makeSnapshot({
      device: { ...snapshot.device, dataScope: 'work' },
      catalog: snapshot.catalog,
    })
    expect(canEditPluginPackages(workOnlySnapshot, deviceAccess(workOnlySnapshot, shell, pageApi), true)).toBe(false)
    const viewOnly = makeSnapshot({ device: { ...snapshot.device, scopes: ['view'] }, catalog: snapshot.catalog })
    const restricted = deviceAccess(viewOnly, shell, pageApi)
    expect(canEditPluginPackages(viewOnly, restricted, true)).toBe(false)
    expect(settingsSections(viewOnly, restricted, true)).not.toContain('plugins')
  })

  it('unlocks plugin management actions and inline Marketplace inside PluginsSettings for SSH-managed Linux hosts', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const sshPluginManagement = vi.fn(async () => true)
    window.latchShell = {
      kind: 'electron',
      remote: true,
      platform: 'darwin',
      remoteControl: stubRemoteControl(),
      sshPluginManagement,
    } as unknown as LatchShell
    const snapshot = makeSnapshot({
      catalog: {
        defaults: { workspaceId: 'default', harnessId: 'standard' },
        harnesses: [],
        providers: [],
        workspaces: [],
        workspacePages: [PLUGIN_MARKETPLACE_PAGE],
        features: {
          pluginPackages: true,
          pluginNpmRegistry: true,
          pluginExternalSources: true,
          appPages: 1,
        },
      } as unknown as AppSnapshot['catalog'],
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/plugins')) {
          return Response.json({
            plugins: [
              { id: 'safe-tools', name: '安全文件工具', description: '安全写入', enabled: true, activeRuns: 0, capabilities: ['tool:t1'] },
            ],
          })
        }
        if (url.endsWith('/plugin-packages')) return Response.json({ packages: [] })
        if (url.endsWith('/plugin-catalog')) return Response.json({ plugins: [] })
        if (url.endsWith('/plugin-packages/catalog/check')) return Response.json({ checkedAt: new Date().toISOString(), plugins: [] })
        return Response.json({})
      }),
    )

    const access = deviceAccess(snapshot, null, pageApi)
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    await act(async () => {
      root.render(
        createElement(PluginsSettings, {
          snapshot,
          access,
          onChanged: () => {},
          onCreatePlugin: vi.fn(),
        }),
      )
    })

    const buttons = [...container.querySelectorAll('button')].map(btn => btn.textContent?.trim())
    expect(buttons).toContain('添加插件…')
    expect(buttons).toContain('导入文件…')
    expect(buttons).toContain('新建工具')
    expect(buttons).not.toContain('创建插件…')
    expect(buttons).toContain('浏览插件市场')

    // Clicking "浏览插件市场" opens the inline remote PluginMarketplace sub-level right inside PluginsSettings.
    const browseBtn = [...container.querySelectorAll('button')].find(btn => btn.textContent?.includes('浏览插件市场'))!
    await act(async () => {
      browseBtn.click()
    })
    expect(container.querySelector('.plugin-market')).not.toBeNull()
    const disabled = { ...snapshot, catalog: { ...snapshot.catalog!, workspacePages: [] } }
    await act(async () => {
      root.render(createElement(PluginsSettings, { snapshot: disabled, access, onChanged: () => {} }))
    })
    expect(container.querySelector('.plugin-market')).toBeNull()
    expect(container.textContent).not.toContain('浏览插件市场')
    const add = [...container.querySelectorAll('button')].find(btn => btn.textContent?.includes('添加插件…'))!
    await act(async () => {
      add.click()
    })
    expect(container.querySelector('.plugin-market')).not.toBeNull()
    expect(container.querySelector('.plugin-market-source')).toBeNull()
    expect(sshPluginManagement).toHaveBeenCalledOnce()
    act(() => root.unmount())
  })

  it('does not show the previous computer’s plugins while switching settings to a slower SSH Host', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const own = makeSnapshot({ device: { ...makeSnapshot().device, scopes: ['view', 'run', 'admin'] } })
    const id = 'b'.repeat(52)
    const other = makeSnapshot({ host: { ...own.host!, hostId: id } })
    const remoteControl = stubRemoteControl()
    vi.spyOn(hostRegistry, 'useHostRegistry').mockReturnValue({
      stageHostId: own.host!.hostId,
      computers: [
        { hostId: own.host!.hostId, local: true, state: 'online', name: 'Mac' },
        { hostId: id, local: false, state: 'online', name: 'Linux', sshTarget: 'linux' },
      ],
      entries: new Map([[id, { api: hostApi(id), snapshot: other, harness: {} }]]),
      remoteControlFor: () => remoteControl,
    } as unknown as hostRegistry.HostRegistryValue)
    const list = (name: string) =>
      Response.json({ plugins: [{ id: 'example', name, description: '', enabled: true, activeRuns: 0, capabilities: [] }] })
    let answer!: (response: Response) => void
    const pending = new Promise<Response>(resolve => {
      answer = resolve
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => (url === hostApi(id).url('plugins') ? pending : list('Mac-only'))),
    )
    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    const show = async (targetHostId: string) =>
      act(async () => {
        root.render(
          createElement(SettingsPage, {
            snapshot: own,
            targetHostId,
            section: 'plugins',
            onClose: vi.fn(),
            onChanged: vi.fn(),
            onSection: vi.fn(),
          }),
        )
      })
    await show(own.host!.hostId)
    expect(container.textContent).toContain('Mac-only')
    await show(id)
    expect(container.textContent).not.toContain('Mac-only')
    await act(async () => {
      answer(list('Linux-only'))
    })
    expect(container.textContent).toContain('Linux-only')
    act(() => root.unmount())
  })

  it('offers a separate Lark grant only on a verified SSH installation and retries an unknown change with the same request', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const snapshot = larkSnapshot()
    const access = deviceAccess(snapshot, null, pageApi)
    const installId = 'a'.repeat(22)
    const appliedRevision = 'b'.repeat(64)
    const detail: PluginPackageDetail = {
      id: 'lark',
      name: '飞书',
      version: '1.3.1',
      description: '',
      revision: appliedRevision,
      appliedRevision,
      enabled: true,
      trusted: true,
      capabilities: [],
      state: 'applied',
      bundle: createPluginPackageTemplate('skill', 'lark'),
      review: {
        revision: appliedRevision,
        version: '1.3.1',
        source: { kind: 'local' },
        baseAppliedRevision: appliedRevision,
        installId,
        confirmationRequired: false,
        hostModules: [],
        toolNames: [],
        panels: [],
        pages: [],
        skills: [],
        dataPanels: [],
        findings: [],
      },
    }
    const [item] = pluginItems([], [detail])
    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    const display = async (canEdit: boolean, device = snapshot.device) =>
      act(async () => {
        root.render(
          createElement(PluginDetailView, {
            item: item!,
            detail,
            snapshot: { ...snapshot, device },
            access: device === snapshot.device ? access : deviceAccess({ ...snapshot, device }, null, pageApi),
            canEdit,
            busy: false,
            error: '',
            reach: [],
            status: null,
            control: null,
            onEdit: vi.fn(),
            onExport: vi.fn(),
            onChanged: vi.fn(),
          }),
        )
      })
    const writes: Array<{ requestId: string; enabled: boolean }> = []
    let available = false
    let revokedElsewhere = false
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe('/link/api/plugins/lark/auto-reply')
      if (init.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as { requestId: string; enabled: boolean }
        writes.push(body)
        if (writes.length === 1) throw new TypeError('connection interrupted')
        if (writes.length === 4) {
          revokedElsewhere = true
          return Response.json({ error: 'plugin-package-changed', message: 'changed' }, { status: 409 })
        }
        return Response.json({ available, enabled: body.enabled })
      }
      return Response.json({ available, enabled: false })
    })
    vi.stubGlobal('fetch', fetch)
    await display(true)
    window.latchShell = { kind: 'electron', remote: true, platform: 'darwin', remoteControl: stubRemoteControl() } as unknown as LatchShell
    await display(true)
    window.latchShell = { ...window.latchShell, sshPluginManagement: async () => false }
    await display(true)
    window.latchShell = { ...window.latchShell, sshPluginManagement: async () => true }
    await display(false)
    await display(true, { ...snapshot.device, scopes: ['view', 'run'] })
    await display(true, { ...snapshot.device, pairedBy: { method: 'offline' } })
    await display(true, { ...snapshot.device, status: 'revoked' })
    expect(fetch).not.toHaveBeenCalled()
    await display(true)
    expect(fetch).toHaveBeenCalledOnce()
    expect(container.textContent).not.toContain('允许飞书自动回复')
    await display(false)
    available = true
    await display(true)
    const toggle = () => container.querySelector<HTMLButtonElement>('[role="switch"][aria-label="允许飞书自动回复"]')!
    expect(toggle().getAttribute('aria-checked')).toBe('false')
    expect(container.textContent).toContain('开启时绑定这台设备')
    expect(writes).toHaveLength(0)
    await act(async () => {
      toggle().click()
    })
    expect(container.textContent).toContain('结果未知')
    await display(false)
    expect(container.textContent).not.toContain('结果未知')
    await display(true)
    expect(toggle().getAttribute('aria-disabled')).toBe('true')
    await act(async () => {
      const retry = [...container.querySelectorAll('button')].find(button => button.textContent === '重试同一请求')
      retry!.click()
    })
    expect(writes[0]).toEqual({ enabled: true, requestId: expect.stringMatching(/^[0-9a-f-]{36}$/u), installId, appliedRevision })
    expect(writes[1]).toEqual(writes[0])
    expect(toggle().getAttribute('aria-checked')).toBe('true')
    await act(async () => {
      toggle().click()
    })
    expect(writes[2]?.enabled).toBe(false)
    expect(writes[2]?.requestId).not.toBe(writes[0]?.requestId)
    expect(toggle().getAttribute('aria-checked')).toBe('false')
    const beforeConflict = fetch.mock.calls.length
    await act(async () => {
      toggle().click()
    })
    expect(revokedElsewhere).toBe(true)
    expect(fetch.mock.calls.slice(beforeConflict).map(([, request]) => request.method)).toEqual(['PUT', 'GET'])
    expect(container.textContent).toContain('插件或授权已变化')
    await display(true, { ...snapshot.device, status: 'review' })
    expect(container.textContent).not.toContain('允许飞书自动回复')
    act(() => root.unmount())
  })

  it('refreshes a Lark grant changed elsewhere and keeps older reads from overwriting a pending write', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const snapshot = larkSnapshot()
    const access = deviceAccess(snapshot, null, pageApi)
    const installation = { installId: 'a'.repeat(22), appliedRevision: 'b'.repeat(64) }
    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    const show = async (sourceReplyRevision: string) =>
      act(async () => {
        root.render(
          createElement(LarkAutoReplySettings, {
            snapshot: { ...snapshot, sourceReplyRevision },
            access,
            installation,
            computer: snapshot.hostName,
            disabled: false,
            onRecovered: vi.fn(),
          }),
        )
      })
    const grant = (enabled: boolean) => Response.json({ available: true, enabled })
    let finishRead!: (value: Response) => void
    let finishWrite!: (value: Response) => void
    const oldRead = new Promise<Response>(resolve => {
      finishRead = resolve
    })
    const saving = new Promise<Response>(resolve => {
      finishWrite = resolve
    })
    const fetch = vi
      .fn<(_url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(grant(false))
      .mockResolvedValueOnce(grant(true))
      .mockReturnValueOnce(oldRead)
      .mockReturnValueOnce(saving)
      .mockResolvedValueOnce(grant(false))
    vi.stubGlobal('fetch', fetch)
    const toggle = () => container.querySelector<HTMLButtonElement>('[role="switch"]')!
    await show('first')
    expect(toggle().getAttribute('aria-checked')).toBe('false')
    await show('changed-elsewhere')
    expect(toggle().getAttribute('aria-checked')).toBe('true')
    await show('older-read')
    await act(async () => {
      toggle().click()
    })
    await show('while-saving')
    expect(fetch.mock.calls.map(([, request]) => request.method)).toEqual(['GET', 'GET', 'GET', 'PUT'])
    expect(toggle().getAttribute('aria-disabled')).toBe('true')
    await act(async () => {
      finishWrite(grant(false))
    })
    expect(fetch.mock.calls.at(-1)?.[1].method).toBe('GET')
    await act(async () => {
      finishRead(grant(true))
    })
    expect(toggle().getAttribute('aria-checked')).toBe('false')
    act(() => root.unmount())
  })

  it('retries only the original Lark grant from the same authorized device when the package and grant reads are blocked', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    window.latchShell = {
      kind: 'electron',
      remote: true,
      platform: 'darwin',
      remoteControl: stubRemoteControl(),
      sshPluginManagement: async () => true,
    } as unknown as LatchShell
    const snapshot = larkSnapshot()
    const installation = { installId: 'c'.repeat(22), appliedRevision: 'd'.repeat(64) }
    const writes: unknown[] = []
    const blocked = () => Response.json({ error: 'plugin-package-write-unknown', message: 'pending' }, { status: 503 })
    let forbidden = false
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith('/plugins/lark/auto-reply')) {
        if (init.method === 'PUT') {
          writes.push(JSON.parse(String(init.body)))
          if (writes.length === 2) return Response.json({ error: 'gesture-required', message: 'click again' }, { status: 403 })
          if (writes.length === 3) return Response.json({ error: 'device-scope-changed', message: 'expired' }, { status: 409 })
          return writes.length === 1 ? blocked() : Response.json({ available: true, enabled: true })
        }
        if (forbidden) return Response.json({ error: 'scope-required', message: 'forbidden' }, { status: 403 })
        if (writes.length === 0) return Response.json({ available: true, enabled: false })
      }
      if (writes.length === 1) return blocked()
      return Response.json(url.endsWith('/plugins') ? { plugins: [] } : { packages: [] })
    })
    vi.stubGlobal('fetch', fetch)
    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    const showList = async (target: AppSnapshot) => {
      await act(async () => {
        root.render(null)
      })
      await act(async () => {
        root.render(
          createElement(PluginsSettings, {
            snapshot: target,
            access: deviceAccess(target, null, pageApi),
            onChanged: vi.fn(),
            initialPluginId: 'lark',
          }),
        )
      })
    }
    const retry = () => [...container.querySelectorAll('button')].find(button => button.textContent === '重试同一请求')
    await act(async () => {
      root.render(
        createElement(LarkAutoReplySettings, {
          snapshot,
          access: deviceAccess(snapshot, null, pageApi),
          installation,
          computer: snapshot.hostName,
          disabled: false,
          onRecovered: vi.fn(),
        }),
      )
    })
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[role="switch"]')!.click()
    })
    expect(writes[0]).toEqual({ ...installation, enabled: true, requestId: expect.stringMatching(/^[0-9a-f-]{36}$/u) })
    expect(retry()).toBeDefined()
    await showList({ ...snapshot, host: { ...snapshot.host, hostId: 'z'.repeat(52) } })
    expect(retry()).toBeUndefined()
    await showList({ ...snapshot, device: { ...snapshot.device, id: 'dev_other' } })
    expect(retry()).toBeUndefined()
    await showList({ ...snapshot, device: { ...snapshot.device, scopes: ['view'] } })
    expect(retry()).toBeUndefined()
    await showList({ ...snapshot, device: { ...snapshot.device, status: 'revoked' } })
    expect(retry()).toBeUndefined()
    forbidden = true
    await showList(snapshot)
    expect(retry()).toBeUndefined()
    forbidden = false
    await showList(snapshot)
    expect(container.textContent).toContain('开启飞书自动回复的结果未知')
    expect(writes).toHaveLength(1)
    await act(async () => {
      retry()!.click()
    })
    expect(writes).toHaveLength(2)
    expect(writes[1]).toEqual(writes[0])
    await act(async () => {
      retry()!.click()
    })
    expect(writes).toHaveLength(3)
    expect(writes[2]).toEqual(writes[0])
    await act(async () => {
      retry()!.click()
    })
    expect(writes).toHaveLength(4)
    expect(writes[3]).toEqual(writes[0])
    expect(retry()).toBeUndefined()
    act(() => root.unmount())
  })

  it('renders CLI guidance on SetupCard when headless without remoteControl', () => {
    const html = renderToStaticMarkup(
      createElement(SetupCard, {
        block: { kind: 'model-required', message: '还没有模型服务。' },
        owner: false,
        headless: true,
        onSetup: () => {},
      }),
    )
    expect(html).toContain('harness list')
    expect(html).not.toContain('设置 › 模型服务')
  })

  it('renders RemoteSetupCard, RemoteProviderForm, and AboutSettings remote service controls', () => {
    const remoteControl = stubRemoteControl()
    const setupHtml = renderToStaticMarkup(
      createElement(RemoteSetupCard, {
        block: { kind: 'model-required', message: '还没有模型服务。' },
        computer: 'n37-192-097',
        remote: remoteControl,
        onRecheck: async () => {},
        onSaved: () => {},
      }),
    )
    expect(setupHtml).toContain('添加模型服务')
    expect(setupHtml).toContain('重新检测')

    const formHtml = renderToStaticMarkup(
      createElement(RemoteProviderForm, {
        remote: remoteControl,
        onSaved: () => {},
      }),
    )
    expect(formHtml).toContain('API 密钥')
    expect(formHtml).toContain('自定义地址')

    const shell = {
      kind: 'electron',
      remote: true,
      devMode: true,
      platform: 'darwin',
      remoteControl,
    } as unknown as LatchShell
    vi.stubGlobal('window', { latchShell: shell })
    const aboutHtml = renderToStaticMarkup(
      createElement(AboutSettings, {
        snapshot: makeSnapshot(),
        access: { legacy: false, local: false },
      }),
    )
    expect(aboutHtml).toContain('Linux · 无界面模式')
    expect(aboutHtml).toContain('重启远端 Latch')
  })

  it('attributes host execution and permission warnings to the remote Linux computer when SSH-managed', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    window.latchShell = { kind: 'electron', platform: 'darwin' } as unknown as LatchShell
    const localReach = packageReach(undefined, { capabilities: ['tool:demo', 'skill:guide'] })
    expect(localReach.find(item => item.id === 'host')?.label).toBe('在这台 Mac 上运行，不隔离')

    const remoteReach = packageReach(undefined, { capabilities: ['tool:demo', 'skill:guide'] }, 'ubuntu-gpu-01')
    expect(remoteReach.find(item => item.id === 'host')?.label).toBe('在 ubuntu-gpu-01 上运行，不隔离')
    expect(remoteReach.find(item => item.id === 'text')?.body).toContain('交给 ubuntu-gpu-01 上的 Latch 内置')

    const remoteControl = stubRemoteControl()
    const shell = {
      kind: 'electron',
      remote: true,
      devMode: true,
      platform: 'darwin',
      remoteControl,
      sshPluginManagement: async () => true,
    } as unknown as LatchShell
    window.latchShell = shell
    const review = createElement(PluginMutationReviewBody, {
      review: null,
      error: '',
      onRetry: vi.fn(),
      fallback: {
        revision: 'r1',
        version: '1.5.0',
        baseAppliedRevision: null,
        confirmationRequired: true,
        source: { kind: 'catalog', version: '1.5.0', commit: 'a'.repeat(40) },
        hostModules: ['lib/host.mjs'],
        toolNames: ['lark_list_chats'],
        panels: [],
        pages: [],
        skills: [],
        dataPanels: [],
        findings: [],
      },
    })
    const container = document.body.appendChild(document.createElement('div'))
    const root = createRoot(container)
    await act(async () =>
      root.render(
        createElement(hostRegistry.HostRegistryProvider, {
          localHarness: {} as Parameters<typeof hostRegistry.HostRegistryProvider>[0]['localHarness'],
          localSnapshot: makeSnapshot({ hostName: 'ubuntu-gpu-01' }),
          children: review,
        }),
      ),
    )
    const riskHtml = container.textContent
    expect(riskHtml).toContain('此插件的代码会获得 ubuntu-gpu-01 上 Latch 工作台进程的权限。')
    expect(riskHtml).toContain('确认后将在 ubuntu-gpu-01 上立即生效')
    expect(riskHtml).not.toContain('这台 Mac')
    act(() => root.unmount())
  })

  it('keeps SettingsPages subpage iframe DOM node mounted without remounting across desktop <-> phone breakpoint transitions', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const host = document.createElement('div')
    const layers = document.createElement('div')
    layers.className = 'settings-levels'
    document.body.append(host, layers)
    const root = createRoot(host)
    let mounts = 0
    let unmounts = 0
    const FrameProbe = () => {
      useEffect(() => {
        mounts++
        return () => {
          unmounts++
        }
      }, [])
      return createElement('div', { className: 'app-frame-probe', 'data-frame': 'lark' })
    }

    const renderAt = (phone: boolean) =>
      act(() => {
        root.render(
          createElement(
            SettingsNavigationProvider,
            {
              value: {
                phone,
                section: '插件',
                layers,
                layered: true,
                panelLabelledBy: 'settings-tab-plugins',
                setDepth: () => {},
              },
            },
            createElement(SettingsPages, {
              main: createElement('div', null, 'Main Grid'),
              levels: [{ key: 'package:lark', title: '飞书 / Lark', content: createElement(FrameProbe), onBack: () => {} }],
            }),
          ),
        )
      })

    renderAt(false)
    const desktopFrame = layers.querySelector('.app-frame-probe')
    expect(desktopFrame).not.toBeNull()
    expect(mounts).toBe(1)
    expect(unmounts).toBe(0)
    expect(layers.querySelector('.settings-back')).not.toBeNull()
    expect(layers.querySelector('.settings-bar')).toBeNull()

    // Cross from desktop/tablet (phone=false) to phone (phone=true) and back: exact same DOM node stays alive!
    renderAt(true)
    expect(layers.querySelector('.app-frame-probe')).toBe(desktopFrame)
    expect(mounts).toBe(1)
    expect(unmounts).toBe(0)
    expect(layers.querySelector('.settings-bar')).not.toBeNull()
    expect(layers.querySelector('.settings-back')).toBeNull()

    renderAt(false)
    expect(layers.querySelector('.app-frame-probe')).toBe(desktopFrame)
    expect(mounts).toBe(1)
    expect(unmounts).toBe(0)
    act(() => root.unmount())
  })
})

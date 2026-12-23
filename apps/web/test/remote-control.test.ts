import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AppSnapshot } from '@latch-code/protocol'
import { pageApi } from '../src/core/api.ts'
import { oldHostWords } from '../src/core/build.ts'
import { deviceAccess, isHeadlessHost } from '../src/core/permissions.ts'
import { shellRemoteControl, type LatchShell, type ShellRemoteControl } from '../src/core/shell.ts'
import { settingsSections } from '../src/settings/SettingsPage.tsx'
import { RemoteSetupCard, SetupCard } from '../src/newSession/NewSession.tsx'
import { RemoteProviderForm } from '../src/components/RemoteProviderForm.tsx'
import { AboutSettings } from '../src/settings/AboutSettings.tsx'

afterEach(() => {
  vi.unstubAllGlobals()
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
  it('unlocks workspaces, engines, and providers on non-admin SSH views while keeping host-only admin sections hidden', () => {
    const snapshot = makeSnapshot()
    const remoteControl = stubRemoteControl()
    const shell = {
      kind: 'electron',
      remote: true,
      devMode: true,
      platform: 'darwin',
      remoteControl,
    } as unknown as LatchShell
    vi.stubGlobal('window', { latchShell: shell })

    const access = deviceAccess(snapshot, shell, pageApi)
    expect(access.admin).toBe(false)
    const allowed = settingsSections(snapshot, access, shellRemoteControl(pageApi) !== null)
    expect(allowed).toContain('workspaces')
    expect(allowed).toContain('engines')
    expect(allowed).toContain('providers')
    expect(allowed).not.toContain('plugins')
    expect(allowed).not.toContain('relays')
    expect(allowed).not.toContain('mcp')
    expect(allowed).not.toContain('data')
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
})

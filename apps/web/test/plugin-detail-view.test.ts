// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createPluginPackageTemplate,
  type AppSnapshot,
  type PluginInfo,
  type PluginPackageDetail,
  type PluginPackageSummary,
} from '@latch-code/protocol'
import { setLocale } from '../src/core/i18n.ts'
import { PluginDetailView, pluginItems } from '../src/settings/PluginDetailView.tsx'
import { resetPluginCache } from '../src/settings/pluginCache.ts'

afterEach(() => {
  resetPluginCache()
  vi.unstubAllGlobals()
  document.body.replaceChildren()
})

const revision = '9'.repeat(64)

function baseSnapshot(overrides: Partial<AppSnapshot> = {}): AppSnapshot {
  return {
    revision: 1,
    instanceId: 'host-1',
    host: { hostId: 'h1', name: 'Mac' },
    device: { id: 'owner', dataScope: 'all' },
    tasks: [],
    apps: [],
    catalog: {
      features: { pluginPackages: true, appPages: 1 },
      uiPanels: [],
      skills: [],
      providers: [],
      unusableProviders: [],
      harnesses: [],
      workspacePages: [],
    },
    ...overrides,
  } as unknown as AppSnapshot
}

function makeSettingsPlugin(): { record: PluginPackageSummary; detail: PluginPackageDetail; plugin: PluginInfo } {
  const manifest = {
    formatVersion: 2 as const,
    id: 'bridge-demo',
    version: '1.2.0',
    name: 'Bridge Demo',
    description: 'Connect an external channel to your personal Agent.',
    requires: { appSdk: '^1' },
    settings: [{ key: 'appId', type: 'text' as const, title: 'App ID' }],
    apps: [
      {
        id: 'settings',
        title: 'Bridge Settings',
        entry: 'src/settings.tsx',
        placement: 'settings' as const,
        capabilities: {},
        dataVersion: 1,
      },
    ],
  }
  const record: PluginPackageSummary = {
    id: 'bridge-demo',
    name: 'Bridge Demo',
    version: '1.2.0',
    description: manifest.description,
    revision,
    appliedRevision: revision,
    appliedVersion: '1.2.0',
    enabled: true,
    trusted: false,
    capabilities: ['setting:appId'],
    state: 'applied',
    pages: 1,
    catalog: { revision, version: '1.2.0' },
  }
  const detail: PluginPackageDetail = {
    ...record,
    bundle: { manifest, files: [{ path: 'src/settings.tsx', content: 'export default function Page() { return null }' }] },
    review: {
      revision,
      version: '1.2.0',
      source: { kind: 'catalog', version: '1.2.0' },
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
  }
  const plugin: PluginInfo = {
    id: 'bridge-demo',
    name: 'Bridge Demo',
    version: '1.2.0',
    description: manifest.description,
    enabled: true,
    activeRuns: 0,
    settings: true,
    capabilities: ['setting:appId'],
  }
  return { record, detail, plugin }
}

describe('PluginDetailView', () => {
  it('declutters installed marketplace settings plugins, folds raw options and offers direct uninstall', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    setLocale('zh-CN')
    const { record, detail, plugin } = makeSettingsPlugin()
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/settings')) {
          return Response.json({
            schema: [{ key: 'appId', type: 'string', label: 'App ID' }],
            values: { appId: 'cli_demo' },
            secretSet: {},
            paths: {},
          })
        }
        if (url.endsWith('/provides')) return Response.json({ models: [], harnesses: [] })
        if (url.endsWith('/services')) return Response.json({ services: [] })
        if (url.endsWith('/tool-trust')) return Response.json({ tools: [] })
        return Response.json({ package: detail })
      }),
    )

    const snapshot = baseSnapshot({
      apps: [
        {
          pluginId: 'bridge-demo',
          appId: 'settings',
          title: 'Bridge Settings',
          pluginName: 'Bridge Demo',
          version: '1.2.0',
          revision,
          capabilities: {},
          dataVersion: 1,
          placement: 'settings',
          status: 'ready',
          bundleHash: 'b'.repeat(64),
        },
      ],
    })

    const onDelete = vi.fn()
    const onOpenApp = vi.fn()
    const [item] = pluginItems([plugin], [record])
    const access = {
      legacy: false,
      local: true,
      admin: true,
      scopes: new Set(['view', 'admin'] as const),
      device: snapshot.device,
    }
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)

    await act(async () =>
      root.render(
        createElement(PluginDetailView, {
          surface: 'workspace',
          item: item!,
          snapshot,
          access,
          detail,
          canEdit: true,
          busy: false,
          error: '',
          reach: [],
          status: null,
          control: null,
          onChanged: vi.fn(),
          onEdit: vi.fn(),
          onDelete,
          onExport: vi.fn(async () => {}),
          onOpenApp,
        }),
      ),
    )

    // Installed marketplace plugin must NOT show lingering build/review cards.
    expect(host.querySelector('.new-app-card')).toBeNull()
    expect(host.querySelector('.creator-plugin-review')).toBeNull()
    // Settings-placement page must NOT be mislabeled as a sidebar page or offer an Open button.
    expect(host.textContent).not.toContain('页面 · 侧栏入口')
    expect(host.textContent).not.toContain('打开 Bridge Settings')
    // Custom settings page is rendered front-and-center; raw options are folded behind disclosure.
    expect(host.querySelector('.plugin-detail-settings-section')).not.toBeNull()
    expect(host.textContent).toContain('原始选项（高级）')
    // Direct uninstall is available beside Edit without entering the code editor.
    const uninstall = [...host.querySelectorAll('button')].find(button => button.textContent === '卸载')
    expect(uninstall).toBeDefined()
    await act(async () => uninstall!.click())
    expect(onDelete).toHaveBeenCalledExactlyOnceWith(record)
  })

  it('shows AppDraftCard when a format-2 page package still has an unapplied draft', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    setLocale('zh-CN')
    const bundle = createPluginPackageTemplate('react-ui', 'draft-app')
    bundle.manifest = {
      formatVersion: 2,
      id: 'draft-app',
      version: '1.0.0',
      name: 'Draft App',
      description: 'An unapplied page draft.',
      requires: { appSdk: '^1' },
      apps: [{ id: 'main', title: 'Draft App', entry: 'src/index.tsx', capabilities: {}, dataVersion: 1 }],
    } as unknown as PluginPackageDetail['bundle']['manifest']
    const record: PluginPackageSummary = {
      id: 'draft-app',
      name: 'Draft App',
      version: '1.0.0',
      description: 'An unapplied page draft.',
      revision,
      enabled: false,
      trusted: false,
      capabilities: [],
      state: 'draft',
      pages: 1,
    }
    const detail: PluginPackageDetail = {
      ...record,
      bundle,
      review: {
        revision,
        version: '1.0.0',
        source: { kind: 'local' },
        baseAppliedRevision: null,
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
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/plugin-packages/draft-app')) return Response.json({ package: detail })
        return Response.json({ models: [], harnesses: [], services: [], tools: [] })
      }),
    )

    const snapshot = baseSnapshot()
    const access = {
      legacy: false,
      local: true,
      admin: true,
      scopes: new Set(['view', 'admin'] as const),
      device: snapshot.device,
    }
    const [item] = pluginItems([], [record])
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    await act(async () =>
      root.render(
        createElement(PluginDetailView, {
          surface: 'settings',
          item: item!,
          snapshot,
          access,
          detail,
          canEdit: true,
          busy: false,
          error: '',
          reach: [],
          status: null,
          control: null,
          onEdit: vi.fn(),
          onExport: vi.fn(async () => {}),
          onChanged: vi.fn(),
        }),
      ),
    )

    expect(host.querySelector('.new-app-card')).not.toBeNull()
  })
})

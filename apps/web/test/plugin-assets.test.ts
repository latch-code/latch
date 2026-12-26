// @vitest-environment happy-dom
import { act, createElement, Fragment } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import {
  createPluginPackageTemplate,
  type AppSnapshot,
  type PluginCatalogList,
  type PluginCatalogListing,
  type PluginCatalogPreview,
  type PluginCatalogStage,
  type PluginNpmStage,
  type PluginPackageSummary,
} from '@latch-code/protocol'
import { setLocale } from '../src/core/i18n.ts'
import { setAuthHooks } from '../src/core/api.ts'
import { beforeHan, hereComputer } from '../src/core/securityCopy.ts'
import {
  addPluginSource,
  editPluginSource,
  readPluginBundle,
  needsPageBuild,
  manifestReach,
  packageReach,
  pluginReach,
  typedManifest,
} from '../src/settings/pluginAssets.ts'
import { pluginItems } from '../src/settings/PluginsSettings.tsx'
import { usePluginAssets } from '../src/settings/PluginAssetsSettings.tsx'
import { usePluginAddMarketplace } from '../src/plugin-marketplace/PluginAddMarketplace.tsx'
import { PluginMarketplace } from '../src/plugin-marketplace/PluginMarketplace.tsx'
import { usePluginCatalog } from '../src/plugin-marketplace/usePluginCatalog.ts'
import catalogSource from '../../../examples/latch.catalog.json' with { type: 'json' }

describe('editable plugin imports', () => {
  it('preserves an exported format-2 page and routes TypeScript to the Host builder', () => {
    const page = { id: 'main', title: 'Checklist', entry: 'index.tsx', capabilities: { 'tasks.read': true }, dataVersion: 1 }
    const manifest = {
      formatVersion: 2,
      id: 'checklist',
      version: '1.0.0',
      name: 'Checklist',
      description: '',
      requires: { appSdk: '^1' },
      apps: [page],
    }
    const bundle = { manifest, files: [{ path: 'index.tsx', content: 'export default {}' }] }
    const restored = readPluginBundle(JSON.stringify(bundle))
    expect(restored).toEqual(bundle)
    expect(needsPageBuild(restored.manifest)).toBe(true)
    expect(needsPageBuild({ ...restored.manifest, apps: [{ ...restored.manifest.apps![0]!, entry: 'built.js' }] })).toBe(false)
    expect(() => readPluginBundle(JSON.stringify({ ...bundle, manifest: { ...manifest, apps: [null] } }))).toThrow()
  })
  it.each(['skill', 'tool', 'react-ui'] as const)('round-trips the %s template without executing its source', kind => {
    const bundle = createPluginPackageTemplate(kind)
    expect(readPluginBundle(JSON.stringify(bundle))).toEqual(bundle)
  })
  it('preserves all unrelated contributions while editing and adding sources', () => {
    const bundle = createPluginPackageTemplate('skill')
    const next = addPluginSource(editPluginSource(bundle, 'SKILL.md', '按项目事实完成工作。'), 'tools/format.mjs')
    expect(next.manifest).toEqual(bundle.manifest)
    expect(next.files).toEqual([
      { path: 'SKILL.md', content: '按项目事实完成工作。' },
      { path: 'tools/format.mjs', content: '' },
    ])
    expect(bundle.files[0]!.content).not.toBe(next.files[0]!.content)
  })
  it.each(['../outside', '/root.mjs', 'a//b', 'a/./b', 'C:/x', 'a\\x', 'SKILL.md', 'skill.MD', 'SKILL.md/child', 'latch-plugin.json'])(
    'refuses an ambiguous file path %s',
    path => {
      expect(() => addPluginSource(createPluginPackageTemplate('skill'), path)).toThrow()
    },
  )
  it.each([null, [], {}, { manifest: {} }, { manifest: { ...createPluginPackageTemplate('skill').manifest, skills: [null] }, files: [] }])(
    'refuses an import the editor cannot render safely',
    input => {
      expect(() => readPluginBundle(JSON.stringify(input))).toThrow()
    },
  )
  it('counts UTF-8 bytes and bounds file contents before putting them in the editor', () => {
    const bundle = createPluginPackageTemplate('skill')
    bundle.files[0]!.content = '文'.repeat(340000)
    expect(() => readPluginBundle(JSON.stringify(bundle))).toThrow()
  })

  it('reads once more when a change arrives while the list is being read, and no more than that', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const answers: Array<(names: string[]) => void> = []
    vi.stubGlobal(
      'fetch',
      () =>
        new Promise<Response>(resolve => {
          answers.push(names => resolve(Response.json({ packages: names.map(id => ({ id })) })))
        }),
    )
    const host = document.createElement('div')
    const root = createRoot(host)
    let assets!: ReturnType<typeof usePluginAssets>
    function List() {
      assets = usePluginAssets({ canEdit: true, onChanged: () => {}, onPreview: () => {} })
      return createElement('p', null, assets.records?.map(record => record.id).join())
    }
    const answer = (index: number, names: string[]) => act(async () => answers[index]!(names))
    try {
      await act(async () => root.render(createElement(List)))
      await answer(0, ['draft'])
      act(() => assets.reload())
      expect(answers).toHaveLength(2)
      // Imported, then built, while the first of the two is still on its way.
      act(() => {
        assets.reload()
        assets.reload()
      })
      expect(answers).toHaveLength(2)
      await answer(1, ['imported'])
      expect(answers).toHaveLength(3)
      await answer(2, ['built'])
      expect(host.textContent).toBe('built')
      expect(answers).toHaveLength(3)
    } finally {
      act(() => root.unmount())
      vi.unstubAllGlobals()
    }
  })

  it('ignores a file read from before editing access was restored and keeps a new read locked until it finishes', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('fetch', async () => Response.json({ packages: [] }))
    const host = document.createElement('div')
    document.body.append(host)
    const root = createRoot(host)
    function ImportEditor({ canEdit }: { canEdit: boolean }) {
      const assets = usePluginAssets({ canEdit, onChanged: () => {}, onPreview: () => {} })
      return createElement(
        Fragment,
        null,
        createElement('button', { disabled: !canEdit || assets.locked, onClick: assets.importFile }, '导入文件…'),
        assets.dialogs,
      )
    }
    const render = (canEdit: boolean) => act(async () => root.render(createElement(ImportEditor, { canEdit })))
    const button = () => host.querySelector('button')!
    const chooseFile = (id: string) => {
      const input = host.querySelector<HTMLInputElement>('input[type="file"]')!
      const file = new File([], `${id}.latch-plugin.json`)
      let finish!: (text: string) => void
      vi.spyOn(file, 'text').mockReturnValue(
        new Promise(resolve => {
          finish = resolve
        }),
      )
      const data = new DataTransfer()
      data.items.add(file)
      act(() => {
        input.files = data.files
        input.dispatchEvent(new Event('change', { bubbles: true }))
      })
      const bundle = createPluginPackageTemplate('skill', id)
      bundle.manifest.name = id
      return () => act(async () => finish(JSON.stringify(bundle)))
    }
    try {
      await render(true)
      const finishOld = chooseFile('old-plugin')
      expect(button().disabled).toBe(true)
      await render(false)
      await render(true)
      expect(button().disabled).toBe(false)

      const finishNew = chooseFile('new-plugin')
      await finishOld()
      expect(button().disabled).toBe(true)
      expect(host.querySelector('dialog[open]')).toBeNull()
      await finishNew()
      expect(button().disabled).toBe(false)
      expect(host.querySelector<HTMLInputElement>('dialog[open] input')?.value).toBe('new-plugin')
    } finally {
      act(() => root.unmount())
      host.remove()
      vi.unstubAllGlobals()
    }
  })
})

describe('where a plugin runs', () => {
  const manifest = { formatVersion: 1 as const, id: 'p', name: 'p', version: '1', description: '' }
  const ids = (reach: Array<{ id: string }>) => reach.map(item => item.id)

  it('names each part the manifest holds, as it is edited', () => {
    expect(ids(manifestReach(manifest))).toEqual([])
    expect(ids(manifestReach({ ...manifest, panels: [{ id: 'a', title: 'a', entry: 'a.mjs' }] }))).toEqual(['page'])
    expect(ids(manifestReach({ ...manifest, host: ['a.mjs'] }))).toEqual(['host'])
    expect(ids(manifestReach({ ...manifest, skills: [{ id: 's', name: 's', description: '', file: 's.md' }] }))).toEqual(['text'])
  })

  it('follows the manifest as typed in the advanced tab, since applying there applies that text', () => {
    const typed = JSON.stringify({ ...manifest, panels: [{ id: 'a', title: 'a', entry: 'a.mjs' }] })
    expect(ids(manifestReach(typedManifest(typed, manifest)))).toEqual(['page'])
    expect(typedManifest('{ not json', manifest)).toBe(manifest)
    expect(typedManifest('[]', manifest)).toBe(manifest)
  })

  it('counts a connection plugin as code on the Mac', () => {
    expect(ids(pluginReach({ capabilities: ['transport:relay'] }))).toEqual(['host'])
  })

  it('names a panel a Host module registered, which its manifest never declares', () => {
    expect(ids(packageReach({ ...manifest, host: ['a.mjs'] }, { capabilities: ['ui:a'] }))).toEqual(['page', 'host'])
  })

  it('keeps naming a panel the applied revision delivers after a draft removed it', () => {
    expect(ids(packageReach(manifest, { capabilities: ['ui:a'] }))).toEqual(['page'])
  })

  it('says what the Host runs before the manifest is read, or when it cannot be', () => {
    expect(ids(packageReach(undefined, { capabilities: ['tool:a'] }))).toEqual(['host'])
    expect(ids(packageReach(undefined, { capabilities: [] }))).toEqual([])
  })

  it('reads the same from what a loaded plugin provides', () => {
    expect(ids(pluginReach({ capabilities: ['ui:panel', 'tool:read'] }))).toEqual(['page', 'host'])
    expect(ids(pluginReach({ capabilities: ['skill:x'] }))).toEqual(['text'])
    expect(ids(pluginReach({ capabilities: [] }))).toEqual([])
  })
})

describe('plugin inventory', () => {
  it('leaves services and Harnesses to their own pages, but not a package of the person', () => {
    const plugin = { id: 'x', name: 'x', version: '1', description: '', enabled: true, activeRuns: 0 }
    const listed = pluginItems(
      [
        { ...plugin, id: 'service', capabilities: ['provider:openai'], managed: 'provider' as const },
        { ...plugin, id: 'agent', capabilities: ['harness:codex'], managed: 'agent' as const },
        { ...plugin, id: 'standard', capabilities: ['harness:standard'], managed: 'core' as const },
        { ...plugin, id: 'ask', capabilities: ['tool:ask'], managed: 'core' as const },
        { ...plugin, id: 'own', capabilities: ['provider:mine'] },
      ],
      [],
    )
    expect(listed.map(item => item.key)).toEqual(['plugin:ask', 'plugin:own'])
  })

  it('lists a multi-contribution package once, with its saved state, alongside other plugins', () => {
    const plugin = {
      id: 'mine',
      name: 'mine',
      version: '1',
      description: '',
      enabled: true,
      activeRuns: 0,
      capabilities: ['tool:read', 'skill:x', 'ui:overview'],
    }
    const other = { ...plugin, id: 'core', name: 'core', capabilities: ['tool:read'], managed: 'core' as const }
    const record = {
      id: 'mine',
      name: '我的技能',
      version: '1',
      description: '',
      revision: 'r',
      enabled: true,
      trusted: false,
      capabilities: ['tool:read', 'skill:x', 'ui:overview'],
      state: 'applied' as const,
    }
    expect(pluginItems([plugin, other], [record]).map(item => [item.key, item.name, item.state])).toEqual([
      ['package:mine', '我的技能', '已开启'],
      ['plugin:core', 'core', '始终开启'],
    ])
  })
})

const catalogManifests = {
  'shift-handoff': { name: 'Shift handoff', version: '1.0.0' },
  'release-review': { name: 'Release checklist panel', version: '1.0.0' },
  'release-check': { name: 'Release check history', version: '1.0.0' },
  'context-insights': { name: 'Context', version: '1.0.0' },
  lark: { name: '飞书 / Lark', version: '1.5.0' },
}
/** What a Host that has read the official repository lists: the page carries no catalog of its own. */
const catalogList = (): PluginCatalogList => ({
  plugins: catalogSource.plugins.map(({ id, facets, zh, en }) => ({
    id,
    ...catalogManifests[id as keyof typeof catalogManifests],
    listing: { facets, zh, en } as PluginCatalogListing,
  })),
})

it('finds official plugins by their displayed English filter labels', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('fetch', async (url: string) =>
    url.endsWith('/plugin-catalog') ? Response.json(catalogList()) : new Response(null, { status: 404 }),
  )
  const element = document.createElement('div')
  document.body.append(element)
  const root = createRoot(element)
  setLocale('en')
  try {
    await act(async () =>
      root.render(
        createElement(PluginMarketplace, {
          open: true,
          showBundled: true,
          source: 'bundled',
          onSourceChange: vi.fn(),
          snapshot: { revision: 0, device: { id: 'catalog-viewer' } } as AppSnapshot,
          access: { legacy: false, local: false, admin: false, scopes: new Set(['view'] as const), device: null },
          onManage: vi.fn(),
        }),
      ),
    )
    const search = element.querySelector('input[type="search"]') as HTMLInputElement
    const nativeInputSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
    for (const [term, titles] of [
      ['App pages', ['Release check history', 'Lark / Feishu']],
      ['Tools', ['Release checklist panel', 'Lark / Feishu']],
    ] as const) {
      await act(async () => {
        nativeInputSetter.call(search, term)
        search.dispatchEvent(new Event('input', { bubbles: true }))
      })
      expect(Array.from(element.querySelectorAll('h3'), item => item.textContent)).toEqual(titles)
    }
  } finally {
    act(() => root.unmount())
    element.remove()
    setLocale('zh-CN')
    vi.unstubAllGlobals()
  }
})

it('separates locally installed plugins sharing an official ID from confirmed official installations', async () => {
  const local: Omit<PluginPackageSummary, 'id'> = {
    name: 'Local copy',
    description: '',
    version: '3.0.0',
    revision: 'draft',
    appliedRevision: 'applied',
    appliedVersion: '2.0.0',
    state: 'update-available',
    enabled: true,
    trusted: true,
    capabilities: [],
  }
  const packages: PluginPackageSummary[] = [
    { ...local, id: 'context-insights', catalogUpdate: { version: '1.0.0', status: 'different-source' } },
    { ...local, id: 'shift-handoff' },
    { ...local, id: 'release-review', catalog: { version: '2.0.0', revision: 'applied' } },
  ]
  const device = { id: 'catalog-viewer', dataScope: 'all' } as AppSnapshot['device']
  const element = document.createElement('div')
  document.body.append(element)
  const root = createRoot(element)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) =>
      url.endsWith('/plugin-packages')
        ? Response.json({ packages })
        : url.endsWith('/plugin-catalog')
          ? Response.json(catalogList())
          : new Response(null, { status: 404 }),
    ),
  )
  try {
    await act(async () =>
      root.render(
        createElement(PluginMarketplace, {
          open: true,
          showBundled: true,
          source: 'bundled',
          onSourceChange: vi.fn(),
          snapshot: { device, catalog: { features: { pluginPackages: true } } } as AppSnapshot,
          access: { legacy: false, local: true, admin: true, scopes: new Set(['view', 'admin'] as const), device },
          onManage: vi.fn(),
        }),
      ),
    )
    const versions = (parent: ParentNode) =>
      [...parent.querySelectorAll('.plugin-market-versions > span')].map(element => element.textContent)
    const card = (title: string) =>
      [...element.querySelectorAll('.plugin-market-card')].find(item => item.querySelector('h3')?.textContent === title)!
    // Off a Mac (this test's browser), the same row says 「这台电脑」.
    const collision = ['v1.0.0', `${beforeHan(hereComputer())}上的同标识插件 · v2.0.0`]
    expect(versions(card('交接清单'))).toEqual(collision)
    expect(versions(card('发布清单面板'))).toEqual(['v1.0.0', '已安装 v2.0.0', '本地修改待确认 v3.0.0'])
    const explicitConflict = card('上下文')
    expect(versions(explicitConflict)).toEqual(collision)
    await act(async () => explicitConflict.querySelector('button')?.click())
    const dialog = element.querySelector('dialog.plugin-market-dialog')!
    expect(versions(dialog)).toEqual(collision)
    expect(dialog.textContent).toContain('查看已有插件')
    expect(dialog.textContent).not.toContain('审阅并安装')
  } finally {
    act(() => root.unmount())
    element.remove()
    vi.unstubAllGlobals()
  }
})

it('cancels a download-list lookup when opening Installed and lets the same plugin be checked there', async () => {
  const registry = 'https://registry.example.test/npm/'
  const record: PluginPackageSummary = {
    id: 'local-plugin',
    name: 'Local plugin',
    version: '1.0.0',
    description: '',
    revision: 'a'.repeat(64),
    appliedRevision: 'a'.repeat(64),
    enabled: true,
    trusted: true,
    capabilities: [],
    state: 'applied',
    npm: { name: '@example/plugin', registry, version: '1.0.0', revision: 'a'.repeat(64), integrity: 'sha512-' + 'A'.repeat(86) + '==' },
  }
  const reads: { request: RequestInit; finish: (response: Response) => void }[] = []
  const writes: unknown[] = []
  let settings = { registry, revision: 'b'.repeat(64) }
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    if (url.endsWith('/registry')) {
      if (init.method === 'PUT') {
        writes.push(JSON.parse(String(init.body)))
        settings = { registry, revision: 'd'.repeat(64) }
      }
      return Promise.resolve(Response.json(settings))
    }
    return new Promise<Response>(finish => {
      reads.push({ request: init, finish })
    })
  })
  const element = document.createElement('div')
  const root = createRoot(element)
  const noop = vi.fn()
  function Market({ installedView }: { installedView: boolean }) {
    const add = usePluginAddMarketplace({
      active: true,
      editable: true,
      npmEnabled: true,
      externalEnabled: false,
      installedView,
      storageKey: 'npm-tab-switch',
      records: [record],
      onStage: noop,
      onReview: noop,
      onManage: noop,
    })
    return createElement(Fragment, null, installedView && add.browsing && add.updateAction(record), add.content)
  }
  const render = (installedView: boolean) => act(async () => root.render(createElement(Market, { installedView })))
  const check = () => [...element.querySelectorAll('button')].find(button => button.textContent === '检查更新')!
  try {
    await render(false)
    await act(async () => check().click())
    expect(reads).toHaveLength(1)
    await render(true)
    expect(reads[0].request.signal?.aborted).toBe(true)
    await act(async () => reads[0].finish(Response.json({ error: 'old-preview' }, { status: 400 })))
    expect(element.querySelector('[role="alert"]')).toBeNull()
    await act(async () => check().click())
    expect(JSON.parse(String(reads[1].request.body))).toEqual({ name: '@example/plugin', pluginId: record.id, registry })
    const otherRegistry = 'https://other.example.test/'
    settings = { registry: otherRegistry, revision: 'c'.repeat(64) }
    await act(async () => reads[1].finish(Response.json({ error: 'plugin-npm-registry-changed' }, { status: 409 })))
    expect(element.textContent).toContain('重试')
    const switchSource = [...element.querySelectorAll('button')].find(button => button.textContent === '切换 npm 源')!
    await act(async () => switchSource.click())
    expect(writes).toEqual([{ registry, baseRegistry: otherRegistry, baseRevision: 'c'.repeat(64), requestId: expect.any(String) }])
    expect(JSON.parse(String(reads[2].request.body))).toEqual({ name: '@example/plugin', pluginId: record.id, registry })
    await act(async () => reads[2].finish(Response.json({ error: 'last-preview' }, { status: 400 })))
  } finally {
    act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it.each(['source', 'stage', 'ssh-source', 'ssh-stage', 'ssh-public'] as const)('keeps npm %s retries scoped', async mode => {
  const kind = mode.endsWith('source') ? 'source' : 'stage'
  const sshOrigin = mode.startsWith('ssh-') ? 'latch://h-' + 'a'.repeat(52) : undefined
  const publicNpm = mode === 'ssh-public'
  const registry = publicNpm ? 'https://registry.npmjs.org/' : 'https://registry.example.test/npm/'
  const stage: PluginNpmStage = {
    release: { registry, name: '@example/plugin', version: '2.0.0', integrity: 'sha512-' + 'A'.repeat(86) + '==' },
    revision: '1'.repeat(64),
    requestId: 'original-request',
    update: { pluginId: 'existing', baseRevision: '2'.repeat(64), installId: 'i'.repeat(22), replaceLocalDraft: true },
  }
  const source = { registry, baseRegistry: null, baseRevision: '3'.repeat(64), requestId: 'source-request' }
  const request = kind === 'source' ? source : stage
  const storageKey = 'example-npm-tab'
  const pendingKey = storageKey + ':' + kind
  const durableKey = `latch.ssh-plugin-market.${sshOrigin}.${pendingKey}`
  const saved = () => (publicNpm ? localStorage.getItem(durableKey) : sessionStorage.getItem(pendingKey))
  sessionStorage.setItem(pendingKey, JSON.stringify(request))
  let response: 'denied' | 'busy' | 'saved' = 'denied'
  const send = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'GET') return Response.json({ registry, revision: 'source-revision' })
    if (response === 'denied') return Response.json({ error: 'plugin-package-scope' }, { status: 403 })
    if (response === 'busy') return Response.json({ error: kind === 'source' ? 'rate-limited' : 'plugin-package-busy' }, { status: 429 })
    return Response.json(url.endsWith('/registry') ? { registry, revision: 'source-revision' } : { package: { id: 'existing' } })
  })
  const onStage = vi.fn()
  const onManage = vi.fn()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('fetch', send)
  const element = document.createElement('div')
  const root = createRoot(element)
  function Market({ editable }: { editable: boolean }) {
    return usePluginAddMarketplace({
      active: true,
      editable,
      npmEnabled: true,
      externalEnabled: false,
      storageKey,
      sshOrigin,
      records: [],
      onStage,
      onManage,
      onReview: onManage,
    }).content
  }
  const render = (editable: boolean) => act(async () => root.render(createElement(Market, { editable })))
  const retry = () => [...element.querySelectorAll('button')].find(button => button.textContent === '重试同一请求')
  const writes = () => send.mock.calls.filter(([, init]) => init?.method === 'POST' || init?.method === 'PUT')
  try {
    await render(true)
    expect(retry()).toBeDefined()
    await act(async () => retry()!.click())
    expect(writes()).toHaveLength(1)
    if (!publicNpm) expect(localStorage.getItem(durableKey)).toBeNull()
    expect(saved()).toBe(JSON.stringify(request))
    await act(async () => root.render(null))
    if (publicNpm) sessionStorage.clear()
    send.mockClear()
    await render(false)
    expect(retry()).toBeUndefined()
    expect(send).not.toHaveBeenCalled()
    expect(saved()).toBe(JSON.stringify(request))
    response = 'busy'
    await render(true)
    expect(retry()).toBeDefined()
    await act(async () => retry()!.click())
    expect(saved()).toBe(JSON.stringify(request))
    response = 'saved'
    await act(async () => retry()!.click())
    expect(writes().map(([, init]) => JSON.parse(init!.body as string))).toEqual([request, request])
    expect(saved()).toBeNull()
    expect(onStage).toHaveBeenCalledTimes(kind === 'stage' ? 1 : 0)
  } finally {
    act(() => root.unmount())
    sessionStorage.removeItem(pendingKey)
    localStorage.removeItem(durableKey)
    vi.unstubAllGlobals()
  }
})

it.each([false, true])('keeps catalog retries on the original Host and device (SSH: %s)', async ssh => {
  const keyFor = (hostId: string, deviceId: string) => 'latch:catalog-market:' + JSON.stringify([hostId, deviceId])
  const storageKey = keyFor('host-1', 'device-1')
  const sshOrigin = ssh ? 'latch://h-' + 'a'.repeat(52) : undefined
  const store = ssh ? localStorage : sessionStorage
  const pendingKey = ssh ? `latch.ssh-plugin-market.${sshOrigin}.${storageKey}` : storageKey
  const id = 'bundled-example'
  const revision = '4'.repeat(64)
  const bundle = createPluginPackageTemplate('skill', id)
  const preview: PluginCatalogPreview = {
    bundle,
    review: {
      revision,
      version: bundle.manifest.version,
      source: { kind: 'catalog', version: bundle.manifest.version },
      baseAppliedRevision: null,
      confirmationRequired: false,
      hostModules: [],
      toolNames: [],
      panels: [],
      pages: [],
      skills: bundle.manifest.skills ?? [],
      dataPanels: bundle.manifest.dataPanels ?? [],
      findings: [],
    },
  }
  const writes: PluginCatalogStage[] = []
  const renew = vi.fn(async () => true)
  const uninstallRenew = setAuthHooks({ renew })
  let inFlight: AbortSignal | null | undefined
  let finish!: (response: Response) => void
  const send = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/preview')) return Response.json(preview)
    writes.push(JSON.parse(init!.body as string) as PluginCatalogStage)
    if (writes.length === 1 || writes.length === 3) return Response.json({ error: 'plugin-package-busy' }, { status: 429 })
    if (writes.length === 2) return Response.json({ error: 'plugin-package-write-unknown' }, { status: 503 })
    if (writes.length === 4) {
      inFlight = init?.signal
      return new Promise<Response>(resolve => {
        finish = resolve
      })
    }
    return Response.json({ package: { id } })
  })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('fetch', send)
  const element = document.createElement('div')
  const root = createRoot(element)
  const onStage = vi.fn()
  function Market({ editable, keyForDevice }: { editable: boolean; keyForDevice: string }) {
    const catalog = usePluginCatalog({
      selectedId: id,
      local: undefined,
      active: true,
      editable,
      connected: true,
      storageKey: keyForDevice,
      sshOrigin,
      audience: keyForDevice,
      onStage,
    })
    return createElement(
      Fragment,
      null,
      catalog.preview && editable ? createElement('button', { onClick: catalog.stageSelected }, '暂存') : null,
      catalog.stagePending ? createElement('button', { onClick: catalog.retryStage }, '重试同一请求') : null,
    )
  }
  const render = (editable: boolean, keyForDevice = storageKey) =>
    act(async () => root.render(createElement(Market, { editable, keyForDevice })))
  const button = (label: string) => [...element.querySelectorAll('button')].find(item => item.textContent === label)
  const click = (label: string) => act(async () => button(label)!.click())
  try {
    await render(true)
    await click('暂存')
    expect(store.getItem(pendingKey)).toBeNull()
    expect(button('重试同一请求')).toBeUndefined()
    await click('暂存')
    expect(writes[0]?.requestId).not.toBe(writes[1]?.requestId)
    const request = writes[1]
    expect(request).toMatchObject({ pluginId: id, revision })
    expect(store.getItem(pendingKey)).toBe(JSON.stringify(request))
    await act(async () => root.render(null))
    if (ssh) sessionStorage.clear()
    await render(false)
    expect(button('重试同一请求')).toBeUndefined()
    expect(store.getItem(pendingKey)).toBe(JSON.stringify(request))
    for (const unrelated of [keyFor('host-2', 'device-1'), keyFor('host-1', 'device-2')]) {
      await render(true, unrelated)
      expect(button('重试同一请求')).toBeUndefined()
      expect(writes).toHaveLength(2)
    }
    await render(true)
    await click('重试同一请求')
    expect(store.getItem(pendingKey)).toBe(JSON.stringify(request))
    expect(writes[2]).toEqual(request)
    await click('重试同一请求')
    expect(writes[3]).toEqual(request)
    expect(inFlight?.aborted).toBe(false)
    await render(true, keyFor('host-2', 'device-1'))
    expect(inFlight?.aborted).toBe(true)
    await act(async () => finish(Response.json({ error: 'renewal-required' }, { status: 401 })))
    expect(renew).not.toHaveBeenCalled()
    expect(writes).toHaveLength(4)
    expect(button('重试同一请求')).toBeUndefined()
    expect(store.getItem(pendingKey)).toBe(JSON.stringify(request))
    await render(true)
    await click('重试同一请求')
    expect(writes[4]).toEqual(request)
    expect(onStage).toHaveBeenCalledOnce()
    expect(store.getItem(pendingKey)).toBeNull()
  } finally {
    act(() => root.unmount())
    uninstallRenew()
    store.removeItem(pendingKey)
    vi.unstubAllGlobals()
  }
})

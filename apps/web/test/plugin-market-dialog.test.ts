// @vitest-environment happy-dom
import { act, createElement, Fragment } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  createPluginPackageTemplate,
  type AppSnapshot,
  type PluginCatalogCheckResult,
  type PluginCatalogList,
  type PluginCatalogListing,
  type PluginCatalogPreview,
  type PluginPackageDetail,
  type PluginPackageReview,
  type PluginPackageSummary,
} from '@latch-code/protocol'
import { PluginMarketplace } from '../src/plugin-marketplace/PluginMarketplace.tsx'
import { useInstalledPluginSwitch } from '../src/plugin-marketplace/InstalledPluginSwitch.tsx'
import { provideSessionLinks } from '../src/core/sessionLinks.ts'
import { resetPluginCache } from '../src/settings/pluginCache.ts'
import catalogSource from '../../../examples/latch.catalog.json' with { type: 'json' }

const catalogManifests = {
  'shift-handoff': { name: 'Shift handoff', version: '1.0.0' },
  'release-review': { name: 'Release checklist panel', version: '1.0.0' },
  'release-check': { name: 'Release check history', version: '1.0.0' },
  'context-insights': { name: 'Context', version: '1.0.0' },
  lark: { name: '飞书 / Lark', version: '1.5.0' },
}
type OfficialId = keyof typeof catalogManifests
/** The copy the official repository carries for each plugin: the page has none of its own. */
const listings = Object.fromEntries(
  catalogSource.plugins.map(({ id: pluginId, facets, zh, en }) => [pluginId, { facets, zh, en } as PluginCatalogListing]),
) as Record<OfficialId, PluginCatalogListing>
const officialIds = Object.keys(catalogManifests) as OfficialId[]
/** What a Host that has read the official repository lists to any device that may view it. */
const catalogList = (): PluginCatalogList => ({
  plugins: officialIds.map(pluginId => ({ id: pluginId, ...catalogManifests[pluginId], listing: listings[pluginId] })),
})
/** Stubs `fetch` with a test's own routes behind the Host's catalog list, which every market page reads first. */
function stubHost(routes: (url: string, init: RequestInit) => unknown, list: () => unknown = () => Response.json(catalogList())) {
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => (url.endsWith('/plugin-catalog') ? list() : routes(url, init ?? {})))
}
const id = 'shift-handoff'
const revision = '7'.repeat(64)
const installId = 'i'.repeat(22)
const bundle = createPluginPackageTemplate('skill', id)
const review: PluginPackageReview = {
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
}
const summary: PluginPackageSummary = {
  id,
  name: bundle.manifest.name,
  version: bundle.manifest.version,
  description: '',
  revision,
  enabled: false,
  trusted: false,
  capabilities: ['skill:guide'],
  state: 'draft',
  catalog: { revision, version: bundle.manifest.version },
}

let element: HTMLDivElement
let root: ReturnType<typeof createRoot>
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  element = document.createElement('div')
  document.body.append(element)
  root = createRoot(element)
})
afterEach(() => {
  act(() => root.unmount())
  element.remove()
  resetPluginCache()
  vi.unstubAllGlobals()
})

const render = (props: {
  snapshot: AppSnapshot
  access: Parameters<typeof PluginMarketplace>[0]['access']
  connected?: boolean
  open?: boolean
  source?: Parameters<typeof PluginMarketplace>[0]['source']
  onManage?: (id: string) => void
  managingPluginId?: string | null
  onManagingPluginChange?: (id: string | null) => void
  onOpenApp?: (target: { pluginId: string; appId: string }) => void
}) =>
  act(async () =>
    root.render(
      createElement(PluginMarketplace, {
        open: props.open ?? true,
        showBundled: true,
        connected: props.connected ?? true,
        source: props.source ?? 'bundled',
        onSourceChange: vi.fn(),
        onManage: props.onManage ?? vi.fn(),
        ...(props.managingPluginId !== undefined ? { managingPluginId: props.managingPluginId } : {}),
        ...(props.onManagingPluginChange ? { onManagingPluginChange: props.onManagingPluginChange } : {}),
        ...(props.onOpenApp ? { onOpenApp: props.onOpenApp } : {}),
        snapshot: props.snapshot,
        access: props.access,
      }),
    ),
  )
const buttons = (parent: ParentNode, label: string) => [...parent.querySelectorAll('button')].filter(item => item.textContent === label)
const card = (title: string) =>
  [...element.querySelectorAll<HTMLButtonElement>('.plugin-market-card-heading')].find(item => item.textContent === title)!
const dialog = () => element.querySelector<HTMLDialogElement>('dialog.plugin-market-dialog')!
const enabled = (button: HTMLButtonElement) => button.getAttribute('aria-disabled') !== 'true'
const settle = () => act(async () => await new Promise(resolve => setTimeout(resolve, 0)))
const admin = (hostId: string) => {
  const device = { id: 'owner', dataScope: 'all' } as AppSnapshot['device']
  return {
    snapshot: { revision: 0, device, host: { hostId }, catalog: { features: { pluginPackages: true } } } as AppSnapshot,
    access: { legacy: false, local: true, admin: true, scopes: new Set(['view', 'admin'] as const), device },
  }
}
function checkedCatalog(version: string): PluginCatalogCheckResult {
  return {
    plugins: officialIds.map(pluginId => ({
      id: pluginId,
      name: catalogManifests[pluginId].name,
      version,
      revision,
      commit: 'a'.repeat(40),
      listing: listings[pluginId],
      ...(pluginId === id ? { updateStatus: 'available' as const } : {}),
    })),
  }
}

it.each([false, true])('binds and retries installed plugin switches (SSH: %s)', async ssh => {
  const requests: unknown[] = []
  const onChanged = vi.fn()
  let uncertain = true
  let activeRuns = 1
  let state = true
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith('/plugins')) return Response.json({ plugins: [{ id, enabled: state, activeRuns }] })
    if (url.includes('/review?')) {
      expect(new URL(url, 'http://latch.invalid').searchParams.get('revision')).toBe(revision)
      return Response.json({ review: { ...review, baseAppliedRevision: revision, installId } })
    }
    if (!url.endsWith('/enabled')) throw new Error('unexpected route')
    const body = JSON.parse(String(init.body))
    requests.push(body)
    if (uncertain) return Response.json({ error: 'plugin-package-write-unknown' }, { status: 503 })
    state = body.enabled
    return Response.json({ package: { id, enabled: state } })
  })
  stubHost(fetch)
  function Card({ storageKey, editable, snapshotRevision }: { storageKey: string; editable: boolean; snapshotRevision: number }) {
    const controls = useInstalledPluginSwitch({
      active: true,
      editable,
      connected: true,
      storageKey,
      sshOrigin: ssh ? 'latch://h-' + 'a'.repeat(52) : undefined,
      revision: snapshotRevision,
      onChanged,
    })
    const record = { ...summary, installId, revision: 'a'.repeat(64), appliedRevision: revision, enabled: state }
    return createElement(Fragment, null, controls.control(record, '交接'), controls.feedback)
  }
  const draw = (storageKey: string, editable: boolean, snapshotRevision = 0) =>
    act(async () => root.render(createElement(Card, { storageKey, editable, snapshotRevision })))
  const toggle = () => element.querySelector<HTMLButtonElement>('[role="switch"]')!
  const retry = () => buttons(element, '重试同一请求')
  await draw('switch-test', true)
  expect(enabled(toggle())).toBe(false)
  await act(async () => toggle().click())
  expect(requests).toEqual([])
  activeRuns = 0
  await draw('switch-test', true, 1)
  await act(async () => toggle().click())
  expect(requests).toHaveLength(1)
  expect(requests[0]).toEqual({ enabled: false, requestId: expect.any(String), ...(ssh ? { reviewedInstallId: installId } : {}) })
  expect(toggle().getAttribute('aria-checked')).toBe('true')
  expect(retry()).toHaveLength(1)
  if (ssh) {
    await act(async () => root.render(null))
    sessionStorage.clear()
  }
  await draw('switch-test', false)
  expect(retry()).toHaveLength(0)
  expect(enabled(toggle())).toBe(false)
  await draw('other-device', true)
  expect(retry()).toHaveLength(0)
  uncertain = false
  await draw('switch-test', true)
  await act(async () => retry()[0].click())
  expect(requests[1]).toEqual(requests[0])
  expect(retry()).toHaveLength(0)
  expect(toggle().getAttribute('aria-checked')).toBe('false')
  await act(async () => toggle().click())
  expect(requests).toHaveLength(2)
  const approve = buttons(element, '确认启用')[0]
  expect(enabled(approve)).toBe(true)
  await act(async () => approve.click())
  expect(requests[2]).toMatchObject({ enabled: true, reviewedInstallId: installId, baseAppliedRevision: revision })
  expect(toggle().getAttribute('aria-checked')).toBe('true')
  expect(onChanged).toHaveBeenCalledTimes(2)
  await act(async () => root.render(null))
  await draw('switch-test', true)
  expect(retry()).toHaveLength(0)
})

it('opens an official plugin in a dialog without install actions or package reads on a view-only device', async () => {
  const fetch = vi.fn(async () => new Response(null, { status: 404 }))
  stubHost(fetch)
  await render({
    snapshot: { revision: 0, device: { id: 'viewer' } } as AppSnapshot,
    access: { legacy: false, local: false, admin: false, scopes: new Set(['view'] as const), device: null },
  })
  const listing = card('交接清单')
  expect(listing.getAttribute('aria-haspopup')).toBe('dialog')
  expect(dialog().open).toBe(false)
  await act(async () => listing.click())
  expect(dialog().open).toBe(true)
  expect(dialog().querySelector('.ui-dialog-title')?.textContent).toBe('交接清单')
  expect(dialog().textContent).toContain('运行权限')
  expect(dialog().textContent).toContain('请用 Latch 桌面端安装插件。')
  expect(buttons(dialog(), '审阅并安装')).toHaveLength(0)
  expect(buttons(dialog(), '确认安装')).toHaveLength(0)
  expect(buttons(element, '检查更新')).toHaveLength(0)
  // The list stays underneath, with its cards' versions free of the old prefix.
  expect(element.querySelector('.plugin-market-gallery')).not.toBeNull()
  expect(element.textContent).not.toContain('随附 v')
  await act(async () => buttons(dialog(), '取消')[0]!.click())
  expect(dialog().open).toBe(false)
  expect(fetch).not.toHaveBeenCalled()
})

it('says the Host has not read the catalog on a view-only device, and offers to read the list again when it fails', async () => {
  let listed!: (value: Response) => void
  let answer: () => Response | Promise<Response> = () => new Promise<Response>(resolve => (listed = resolve))
  let reads = 0
  const fetch = vi.fn(async () => new Response(null, { status: 404 }))
  stubHost(fetch, () => {
    reads++
    return answer()
  })
  const viewer = {
    snapshot: { revision: 0, device: { id: 'viewer' }, hostName: '办公室 Mac' } as AppSnapshot,
    access: { legacy: false, local: false, admin: false, scopes: new Set(['view'] as const), device: null },
  }
  await render(viewer)
  // Until the Host answers, the gallery holds placeholder cards of the size the real ones take.
  expect(element.querySelector('[role="status"][aria-label="正在读取官方插件目录…"]')).not.toBeNull()
  expect(element.querySelectorAll('.plugin-market-card[data-loading]')).toHaveLength(6)
  await act(async () => listed(Response.json({ plugins: [] } satisfies PluginCatalogList)))
  await settle()
  expect(element.querySelectorAll('.plugin-market-card')).toHaveLength(0)
  expect(element.querySelector('.ui-empty-title')?.textContent).toBe('办公室 Mac 尚未读取官方目录')
  expect(buttons(element, '重试')).toHaveLength(0)
  expect(buttons(element, '检查更新')).toHaveLength(0)

  // A list the page cannot read is an error with a way to ask again, not an empty market.
  resetPluginCache()
  answer = () => Response.json({ error: 'not-found', message: '接口不存在。' }, { status: 404 })
  await render({ ...viewer, snapshot: { ...viewer.snapshot, device: { id: 'other-viewer' } } as AppSnapshot })
  await settle()
  expect(element.querySelector('.ui-empty-title')).toBeNull()
  expect(element.querySelector('.plugin-market-list .ui-notice')).not.toBeNull()
  answer = () => Response.json(catalogList())
  await act(async () => buttons(element, '重试')[0]!.click())
  await settle()
  expect(element.querySelectorAll('.plugin-market-card')).toHaveLength(5)
  expect(element.querySelector('.plugin-market-list .ui-notice')).toBeNull()
  expect(reads).toBe(3)
  expect(fetch).not.toHaveBeenCalled()
})

it('shows placeholder cards while a Host without a catalog reads GitHub for the first time, then the failure or the catalog', async () => {
  const requests: Array<{ force?: true }> = []
  const answers: Array<(value: Response) => void> = []
  stubHost(
    async (url: string, init: RequestInit) => {
      if (url.endsWith('/catalog/check')) {
        requests.push(JSON.parse(String(init.body)) as { force?: true })
        return new Promise<Response>(resolve => answers.push(resolve))
      }
      if (url.endsWith('/plugin-packages')) return Response.json({ packages: [] })
      return new Response(null, { status: 404 })
    },
    () => Response.json({ plugins: [] } satisfies PluginCatalogList),
  )
  await render(admin('first-read'))
  await settle()
  expect(requests).toEqual([{}])
  expect(element.querySelectorAll('.plugin-market-card[data-loading]')).toHaveLength(6)
  expect(element.querySelector('.plugin-market-check-status')?.textContent).toBe('正在检查官方插件目录…')
  expect(element.querySelector('.ui-empty-title')).toBeNull()

  // GitHub refused and the Host has nothing from before: the page says so, with nothing invented in its place.
  const refusal = { status: 429, code: 'plugin-external-github-rate-limit' }
  await act(async () => answers[0]!(Response.json({ plugins: [], failure: refusal } satisfies PluginCatalogCheckResult)))
  await settle()
  expect(element.querySelectorAll('.plugin-market-card')).toHaveLength(0)
  const notice = () => element.querySelector('.plugin-market-list .ui-notice')
  expect(notice()?.textContent).toContain('未能读取官方目录。')
  expect(notice()?.textContent).toContain('GitHub 暂时限制匿名读取')
  expect(notice()?.textContent).not.toContain('已有的版本')
  // The notice is the whole state: one reason and one way to try again, with no second line saying the same.
  expect(element.querySelector('.ui-empty')).toBeNull()
  expect(buttons(notice()!, '重试')).toHaveLength(1)

  // Asking again from the empty market is the person's own check: the placeholder cards return while it is read.
  await act(async () => buttons(notice()!, '重试')[0]!.click())
  expect(requests).toEqual([{}, { force: true }])
  expect(notice()).toBeNull()
  expect(element.querySelectorAll('.plugin-market-card[data-loading]')).toHaveLength(6)

  // Refused again: the same notice, and the next try reads again.
  await act(async () => answers[1]!(Response.json({ plugins: [], failure: refusal } satisfies PluginCatalogCheckResult)))
  await settle()
  expect(element.querySelectorAll('.plugin-market-card')).toHaveLength(0)
  expect(notice()?.textContent).toContain('未能读取官方目录。')
  await act(async () => buttons(notice()!, '重试')[0]!.click())
  expect(requests).toEqual([{}, { force: true }, { force: true }])
  await act(async () => answers[2]!(Response.json(checkedCatalog('1.0.0'))))
  await settle()
  expect(element.querySelectorAll('.plugin-market-card:not([data-loading])')).toHaveLength(5)
  expect(notice()).toBeNull()
  expect(element.querySelector('.ui-empty')).toBeNull()
})

it('manages an applied package with no release source by its local identity and hides it when access is revoked', async () => {
  const owner = admin('inventory')
  const { catalog: _catalog, ...local } = summary
  const record = { ...local, name: '本机自建交接', description: '自定义交接流程', state: 'applied', appliedRevision: revision }
  const official = { ...summary, id: 'context-insights', appliedRevision: revision }
  const fetch = vi.fn(async (url: string) =>
    url.endsWith('/plugin-packages') ? Response.json({ packages: [record, official] }) : Response.json(checkedCatalog('2.0.0')),
  )
  stubHost(fetch)
  const onManage = vi.fn()
  await render({ ...owner, source: 'installed', onManage })
  await settle()
  const panel = element.querySelector('[role="tabpanel"]:not([hidden])')!
  const cards = [...panel.querySelectorAll('li')]
  expect(cards).toHaveLength(2)
  expect(cards[0]!.parentElement).toBe(cards[1]!.parentElement)
  const custom = cards.find(card => card.textContent?.includes(record.name))!
  expect(custom.textContent).toContain(record.description)
  expect(custom.textContent).toContain(record.version)
  expect(buttons(custom, '检查更新')).toHaveLength(0)
  expect(buttons(custom, '审阅更新')).toHaveLength(0)
  await act(async () => buttons(custom, '管理')[0]!.click())
  expect(onManage).toHaveBeenCalledExactlyOnceWith(record.id)

  fetch.mockClear()
  await render({ ...owner, source: 'installed', access: { ...owner.access, admin: false, scopes: new Set(['view']) } })
  expect(element.textContent).not.toContain(record.name)
  expect([...element.querySelectorAll('[role="tab"]')].some(tab => tab.textContent === '已安装')).toBe(false)
  expect(fetch).not.toHaveBeenCalled()
})

it('keeps the listed catalog after a failed check, then refreshes every card and the open update dialog on a manual retry', async () => {
  const version = '2.0.0'
  const newBundle = { ...bundle, manifest: { ...bundle.manifest, version, description: '官方新版本的说明' } }
  const remoteRevision = '8'.repeat(64)
  const commit = 'a'.repeat(40)
  const checked = checkedCatalog(version)
  const published = checked.plugins.find(plugin => plugin.id === id)!
  published.revision = remoteRevision
  // The copy on the card and in the dialog is the catalog's own, so a new release brings its own words.
  published.listing = { ...published.listing, zh: { ...published.listing.zh, summary: '官方新版本的说明' } }
  const current = { ...summary, state: 'applied' as const, enabled: true, appliedVersion: summary.version, appliedRevision: revision }
  const requests: Array<{ force?: true }> = []
  const stage = vi.fn()
  let release!: () => void
  const held = new Promise<void>(done => {
    release = done
  })
  let online = false
  stubHost(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/catalog/check')) {
      requests.push(JSON.parse(String(init?.body)) as { force?: true })
      if (requests.length === 1)
        return Response.json({ error: 'plugin-external-github-rate-limit', message: 'untrusted details' }, { status: 429 })
      await held
      online = true
      return Response.json(checked)
    }
    if (url.endsWith('/plugin-packages')) {
      return Response.json({
        packages: [
          { ...current, catalogUpdate: { version: online ? version : summary.version, status: online ? 'available' : 'current' } },
        ],
      })
    }
    if (url.endsWith('/catalog/preview')) {
      return Response.json({
        bundle: online ? newBundle : bundle,
        review: online ? { ...review, revision: remoteRevision, version, source: { kind: 'catalog', version, commit } } : review,
        installed: { id, installId, revision, version: summary.version, modified: false },
        updateAvailable: online,
        updateStatus: online ? 'available' : 'current',
      } satisfies PluginCatalogPreview)
    }
    if (url.endsWith('/catalog/stage')) {
      stage(JSON.parse(String(init?.body)) as unknown)
      return Response.json({ package: { ...current, version, revision: remoteRevision } })
    }
    return new Response(null, { status: 404 })
  })
  await render(admin('fixture'))
  await settle()
  expect(requests).toEqual([{}])
  expect(element.textContent).toContain('未能检查官方目录')
  expect(element.textContent).toContain('GitHub 暂时限制匿名读取')
  expect(element.textContent).not.toContain('untrusted details')
  expect(element.textContent).not.toContain('没有可用更新')
  await act(async () => card('交接清单').click())
  expect(dialog().textContent).toContain('已安装 v1.0.0')
  expect(dialog().textContent).not.toContain('已保存此官方版本')
  expect(dialog().textContent).toContain('运行权限与风险')
  await act(async () => buttons(dialog(), '检查更新')[0]!.click())
  expect(requests).toEqual([{}, { force: true }])
  expect(dialog().textContent).toContain('正在检查官方插件目录')
  await act(async () => release())
  await settle()
  for (const metadata of element.querySelectorAll('.plugin-market-card .plugin-market-versions'))
    expect(metadata.textContent).toContain('v2.0.0')
  expect(dialog().textContent).toContain('可更新到 v2.0.0')
  expect(dialog().textContent).toContain('官方新版本的说明')
  expect(dialog().querySelector('a[href*="/tree/"]')?.getAttribute('href')).toBe(
    `https://github.com/latch-code/plugin-market/tree/${commit}/plugins/${id}`,
  )
  expect(dialog().querySelector('a[href*="/commit/"]')?.getAttribute('href')).toBe(
    `https://github.com/latch-code/plugin-market/commit/${commit}`,
  )
  expect(stage).not.toHaveBeenCalled()
  await act(async () => buttons(dialog(), '审阅更新')[0]!.click())
  expect(stage).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ pluginId: id, revision: remoteRevision, update: { installId, baseRevision: revision } }),
  )
})

it('lets a plugin be installed while the first automatic check is still out, and holds it only for a check a person asked for', async () => {
  const requests: Array<{ force?: true }> = []
  const answers: Array<(value: Response) => void> = []
  stubHost(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/catalog/check')) {
      requests.push(JSON.parse(String(init?.body)) as { force?: true })
      return new Promise<Response>(resolve => answers.push(resolve))
    }
    if (url.endsWith('/plugin-packages')) return Response.json({ packages: [] })
    if (url.endsWith('/catalog/preview')) return Response.json({ bundle, review } satisfies PluginCatalogPreview)
    return new Response(null, { status: 404 })
  })
  await render(admin('waiting'))
  await settle()
  // GitHub has not answered. The page says so beside an ordinary button, and the cards the Host listed are already there.
  const check = () => buttons(element.querySelector('.plugin-market-check')!, '检查更新')[0]!
  expect(element.querySelector('.plugin-market-check-status')?.textContent).toBe('正在检查官方插件目录…')
  expect(element.querySelector('.plugin-market-check-status .ui-spinner')).not.toBeNull()
  expect(check().getAttribute('aria-busy')).toBeNull()
  expect(enabled(check())).toBe(true)
  expect(element.querySelectorAll('.plugin-market-card')).toHaveLength(5)
  await act(async () => card('交接清单').click())
  await settle()
  expect(requests).toEqual([{}])
  expect(enabled(buttons(dialog(), '审阅并安装')[0]!)).toBe(true)

  // The person asks: that check is waited for, on the button, and installing waits with it.
  await act(async () => buttons(dialog(), '检查更新')[0]!.click())
  expect(requests).toEqual([{}, { force: true }])
  expect(buttons(dialog(), '检查更新')[0]!.getAttribute('aria-busy')).toBe('true')
  expect(dialog().querySelector('.plugin-market-check-status .ui-spinner')).toBeNull()
  expect(enabled(buttons(dialog(), '审阅并安装')[0]!)).toBe(false)
  await act(async () => answers[1]!(Response.json(checkedCatalog('1.0.0'))))
  await settle()
  expect(buttons(dialog(), '检查更新')[0]!.getAttribute('aria-busy')).toBeNull()
  expect(enabled(buttons(dialog(), '审阅并安装')[0]!)).toBe(true)
})

it('shows the catalog it already has when the market is opened again, and asks the Host again after a minute or a lost connection', async () => {
  let checks = 0
  let previews = 0
  stubHost(async (url: string) => {
    if (url.endsWith('/catalog/check')) {
      checks++
      return Response.json(checkedCatalog('2.0.0'))
    }
    if (url.endsWith('/plugin-packages')) return Response.json({ packages: [] })
    if (url.endsWith('/catalog/preview')) {
      previews++
      return Response.json({ bundle, review } satisfies PluginCatalogPreview)
    }
    return new Response(null, { status: 404 })
  })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))
  try {
    const owner = admin('again')
    await render(owner)
    await pass(0)
    expect(checks).toBe(1)
    expect(element.querySelector('.plugin-market-gallery')?.textContent).toContain('v2.0.0')
    // Passing over a card reads nothing. Resting on it reads its review, so the dialog opens with it, ready to act on.
    act(() => void card('发布清单面板').dispatchEvent(new PointerEvent('pointerover', { bubbles: true })))
    act(() => void card('发布清单面板').dispatchEvent(new PointerEvent('pointerout', { bubbles: true })))
    act(() => void card('交接清单').dispatchEvent(new PointerEvent('pointerover', { bubbles: true })))
    await pass(100)
    expect(previews).toBe(1)
    act(() => card('交接清单').click())
    expect(dialog().textContent).toContain('运行权限与风险')
    expect(dialog().textContent).not.toContain('正在读取插件审阅信息')
    expect(enabled(buttons(dialog(), '审阅并安装')[0]!)).toBe(true)
    await pass(0)
    await act(async () => buttons(dialog(), '取消')[0]!.click())

    // Hidden and shown again, then a whole new page of the market: the same catalog at once, and no second question.
    await render({ ...owner, open: false })
    await render(owner)
    act(() => root.unmount())
    root = createRoot(element)
    act(() =>
      root.render(
        createElement(PluginMarketplace, { open: true, showBundled: true, source: 'bundled', onSourceChange: vi.fn(), ...owner }),
      ),
    )
    expect(element.querySelector('.plugin-market-gallery')?.textContent).toContain('v2.0.0')
    expect(element.querySelector('.plugin-market-check-status')?.textContent).toBe('已检查官方目录。')
    await pass(59_000)
    await render({ ...owner, open: false })
    await render(owner)
    await pass(0)
    expect(checks).toBe(1)

    await pass(2_000)
    await render({ ...owner, open: false })
    await render(owner)
    await pass(0)
    expect(checks).toBe(2)
    // That second answer is the same catalog: nothing was announced and the status never left.
    expect(element.querySelector('.plugin-market-check-status')?.textContent).toBe('已检查官方目录。')

    // The Host may have changed while it could not be reached: a connection that returns asks at once, however recent
    // the last answer, and as quietly.
    await render({ ...owner, connected: false })
    await render(owner)
    expect(element.querySelector('.plugin-market-check-status')?.textContent).toBe('已检查官方目录。')
    await pass(0)
    expect(checks).toBe(3)
    expect(element.querySelector('.plugin-market-check-status')?.textContent).toBe('已检查官方目录。')
  } finally {
    vi.useRealTimers()
  }
})

it('goes by the catalog the Host still uses when GitHub refuses, and keeps that failure in place through a retry', async () => {
  const answers: Array<(value: Response) => void> = []
  let checks = 0
  stubHost(async (url: string) => {
    if (url.endsWith('/catalog/check')) {
      checks++
      if (checks === 1)
        return Response.json({ ...checkedCatalog('3.0.0'), failure: { status: 429, code: 'plugin-external-github-rate-limit' } })
      return new Promise<Response>(resolve => answers.push(resolve))
    }
    if (url.endsWith('/plugin-packages')) return Response.json({ packages: [] })
    return new Response(null, { status: 404 })
  })
  await render(admin('refused'))
  await settle()
  // The Host verified 3.0.0 earlier: the cards show what it will preview and install, in place of what it listed first.
  expect(element.querySelector('.plugin-market-gallery')?.textContent).toContain('v3.0.0')
  const notice = () => element.querySelector('.plugin-market-list .ui-notice')
  expect(notice()?.textContent).toContain('未能检查官方目录')
  expect(notice()?.textContent).toContain('GitHub 暂时限制匿名读取')
  const check = buttons(element.querySelector('.plugin-market-check')!, '检查更新')[0]!
  await act(async () => check.click())
  expect(check.getAttribute('aria-busy')).toBe('true')
  expect(notice()?.textContent).toContain('GitHub 暂时限制匿名读取')
  await act(async () => answers[0]!(Response.json(checkedCatalog('3.0.0'))))
  await settle()
  expect(notice()).toBeNull()
  expect(element.querySelector('.plugin-market-check-status')?.textContent).toBe('已检查官方目录。')
})

it('discards a late catalog from another Host, including a response that arrives after abort', async () => {
  let finish!: (value: Response) => void
  let count = 0
  stubHost(async (url: string) => {
    if (url.endsWith('/catalog/check')) {
      count++
      if (count === 1)
        return new Promise<Response>(resolve => {
          finish = resolve
        })
      return Response.json(checkedCatalog('2.0.0'))
    }
    return Response.json({ packages: [] })
  })
  await render(admin('first'))
  await render(admin('second'))
  await act(async () => finish(Response.json(checkedCatalog('9.0.0'))))
  await settle()
  const gallery = element.querySelector('.plugin-market-gallery')!
  expect(gallery.textContent).toContain('v2.0.0')
  expect(gallery.textContent).not.toContain('v9.0.0')
  expect(count).toBe(2)
})

it.each([true, false])(
  'keeps the installed version and the official draft distinct after a successful check (applied: %s)',
  async applied => {
    const version = '2.0.0'
    const previous = '6'.repeat(64)
    const result = checkedCatalog(version)
    result.plugins.find(plugin => plugin.id === id)!.updateStatus = 'current'
    const record: PluginPackageSummary = {
      ...summary,
      version,
      catalog: { version, revision },
      catalogUpdate: { version, status: 'current' },
      appliedVersion: applied ? version : '1.0.0',
      appliedRevision: applied ? revision : previous,
      state: applied ? 'applied' : 'update-available',
    }
    stubHost(async (url: string) => {
      if (url.endsWith('/catalog/check')) return Response.json(result)
      if (url.endsWith('/plugin-packages')) return Response.json({ packages: [record] })
      if (url.endsWith('/catalog/preview'))
        return Response.json({
          bundle: { ...bundle, manifest: { ...bundle.manifest, version } },
          review: { ...review, version, source: { kind: 'catalog', version, commit: 'a'.repeat(40) } },
          installed: { id, revision, installId, version, modified: false },
          updateStatus: 'current',
          updateAvailable: false,
        } satisfies PluginCatalogPreview)
      return new Response(null, { status: 404 })
    })
    await render(admin('fixture'))
    await settle()
    await act(async () => card('交接清单').click())
    expect(dialog().textContent).toContain(applied ? '已安装 v2.0.0' : '已安装 v1.0.0')
    expect(dialog().textContent).toContain(applied ? '没有可用更新' : '待更新 v2.0.0')
    expect(buttons(dialog(), '审阅更新')).toHaveLength(applied ? 0 : 1)
    expect(dialog().textContent?.includes('没有可用更新')).toBe(applied)
  },
)

it('keeps the installation review open through Mac confirmation, refusal and a lost receipt', async () => {
  const detail: PluginPackageDetail = { ...summary, bundle, review }
  let packages: PluginPackageSummary[] = []
  let releaseReview!: () => void
  const reviewHeld = new Promise<void>(resolve => {
    releaseReview = resolve
  })
  const ticket = {
    id: 'sample-ticket',
    status: 'pending',
    action: 'plugin.package.apply',
    expiresAt: new Date(Date.now() + 120_000).toISOString(),
  }
  let releaseTicket!: () => void
  let writes = 0
  const calls: Array<{ method: string; path: string; body?: unknown }> = []
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(url, 'http://host.test').pathname.replace(/^.*\/plugin-packages/u, 'plugin-packages')
    const query = new URL(url, 'http://host.test').search
    const method = init?.method ?? 'GET'
    calls.push({ method, path: path + query, ...(init?.body ? { body: JSON.parse(init.body as string) as unknown } : {}) })
    if (path === 'plugin-packages') return Response.json({ packages })
    if (path === 'plugin-packages/catalog/preview') return Response.json({ bundle, review } satisfies PluginCatalogPreview)
    if (path === 'plugin-packages/catalog/stage') {
      packages = [summary]
      return Response.json({ package: summary })
    }
    if (path === `plugin-packages/${id}`) return Response.json({ package: detail })
    if (path === `plugin-packages/${id}/review`) {
      await reviewHeld
      return Response.json({ review: { ...review, installId } })
    }
    if (url.endsWith('/confirmations/sample-ticket')) return Response.json({ confirmation: { ...ticket, status: 'denied' } })
    if (path === `plugin-packages/${id}/apply`) {
      writes++
      if (writes === 1) {
        await new Promise<void>(resolve => {
          releaseTicket = resolve
        })
        return Response.json({ error: 'stepup-required', confirmation: ticket }, { status: 403 })
      }
      if (writes === 2) return new Response(null, { status: 502 })
      packages = [{ ...summary, state: 'applied', appliedRevision: revision, appliedVersion: summary.version, enabled: true }]
      return Response.json({ package: { ...detail, ...packages[0] } })
    }
    return new Response(null, { status: 404 })
  })
  stubHost(fetch)
  const onManage = vi.fn()
  const device = { id: 'owner', dataScope: 'all' } as AppSnapshot['device']
  await render({
    snapshot: { revision: 0, device, catalog: { features: { pluginPackages: true } } } as AppSnapshot,
    access: { legacy: false, local: true, admin: true, scopes: new Set(['view', 'admin'] as const), device },
    onManage,
  })
  await act(async () => card('交接清单').click())
  await settle()
  const install = buttons(dialog(), '审阅并安装')[0]!
  expect(enabled(install)).toBe(true)
  // The catalog revision's risk facts come before saving anything.
  expect(dialog().textContent).toContain('运行权限与风险')
  expect(dialog().querySelector('.ui-dialog-footer')?.textContent).toContain('下一步核对来源和权限，确认后安装。')
  await act(async () => install.click())
  await settle()
  expect(calls.find(call => call.path === 'plugin-packages/catalog/stage')?.body).toMatchObject({ pluginId: id, revision })
  // The draft's files are readable while the Host's review is still on its way, and Apply waits for it.
  expect(dialog().open).toBe(true)
  expect(dialog().getAttribute('data-secure')).toBe('')
  const files = buttons(dialog(), '文件与源码')[0]!.closest<HTMLElement>('.settings-disclosure')!
  const filesToggle = files.querySelector<HTMLButtonElement>('.ui-fold-header')!
  expect(filesToggle.getAttribute('aria-expanded')).toBe('false')
  expect(files.querySelector('pre')).toBeNull()
  await act(async () => filesToggle.click())
  expect(filesToggle.getAttribute('aria-expanded')).toBe('true')
  expect(files.querySelector('.creator-plugin-source')?.textContent).toBe(bundle.files[0]!.content)
  expect(dialog().textContent).toContain('在哪里运行')
  const apply = () => buttons(dialog(), '确认安装')[0]!
  expect(enabled(apply())).toBe(false)
  // A click on the waiting button sends nothing.
  await act(async () => apply().click())
  await act(async () => releaseReview())
  await settle()
  expect(dialog().textContent).toContain('运行权限与风险')
  expect(enabled(apply())).toBe(true)
  expect(calls.some(call => call.path === `plugin-packages/${id}/apply`)).toBe(false)
  const originalDialog = dialog()
  const footer = originalDialog.querySelector('.ui-dialog-footer')!
  await act(async () => apply().click())
  await act(async () => releaseTicket())
  expect(footer.textContent).toContain('在系统窗口中确认')
  await expect
    .poll(
      async () => {
        await settle()
        return footer.textContent
      },
      { timeout: 5000 },
    )
    .toContain('确认没有通过')
  expect(dialog()).toBe(originalDialog)
  expect(dialog().open).toBe(true)
  expect(enabled(apply())).toBe(true)
  await act(async () => apply().click())
  expect(footer.textContent).toContain('重试同一请求')
  expect(buttons(footer, '取消')).toHaveLength(0)
  expect(buttons(footer, '返回')).toHaveLength(0)
  await act(async () => originalDialog.querySelector<HTMLButtonElement>('[data-layer-close]')!.click())
  expect(dialog().open).toBe(true)
  expect(dialog().getAttribute('data-secure')).toBe('')
  await act(async () => buttons(footer, '重试同一请求')[0]!.click())
  await settle()
  const applied = calls.filter(call => call.path === `plugin-packages/${id}/apply`)
  expect(applied).toHaveLength(3)
  expect(applied[2]?.body).toEqual(applied[1]?.body)
  expect(applied[0]).toMatchObject({ method: 'POST', body: { revision, reviewedInstallId: installId, baseAppliedRevision: null } })
  expect(dialog().textContent).toContain('已安装 v1.0.0')
  expect(onManage).not.toHaveBeenCalled()
  await act(async () => buttons(dialog(), '完成')[0]!.click())
  expect(dialog().open).toBe(false)
})

it('holds a confirmation back while a full-access session runs without moving or re-reading the review', async () => {
  const needsMac = { ...review, confirmationRequired: true }
  const detail: PluginPackageDetail = { ...summary, bundle, review: needsMac }
  const task = {
    id: 'session-1',
    title: '修复设置页',
    harnessId: 'codex',
    level: 'L3',
    status: 'running',
    updatedAt: '2026-01-01T00:00:00Z',
  }
  let releaseApply!: () => void
  const calls: string[] = []
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(url, 'http://host.test').pathname.replace(/^.*\/plugin-packages/u, 'plugin-packages')
    calls.push(path)
    if (path === 'plugin-packages') return Response.json({ packages: [summary] })
    if (path === 'plugin-packages/catalog/preview') return Response.json({ bundle, review: needsMac } satisfies PluginCatalogPreview)
    if (path === 'plugin-packages/catalog/stage') return Response.json({ package: summary })
    if (path === `plugin-packages/${id}`) return Response.json({ package: detail })
    if (path === `plugin-packages/${id}/review`) return Response.json({ review: { ...needsMac, installId } })
    if (path === `plugin-packages/${id}/apply`) {
      await new Promise<void>(resolve => {
        releaseApply = resolve
      })
      const { id: taskId, title, harnessId } = task
      return Response.json(
        { error: 'presence-blocked', action: 'plugin.package.apply', blockingTasks: [{ id: taskId, title, harnessId }] },
        { status: 409 },
      )
    }
    return new Response(null, { status: 404 })
  })
  stubHost(fetch)
  const stop = vi.fn(async () => undefined)
  const links = (tasks: unknown[]) => act(async () => provideSessionLinks({ snapshot: { tasks } as AppSnapshot, open: vi.fn(), stop }))
  try {
    await links([])
    await render(admin('hold-host'))
    await act(async () => card('交接清单').click())
    await settle()
    await act(async () => buttons(dialog(), '审阅并安装')[0]!.click())
    await settle()
    await settle()
    const footer = dialog().querySelector('.ui-dialog-footer')!
    const apply = () => buttons(dialog(), '确认安装')[0]!
    const applies = () => calls.filter(path => path.endsWith('/apply')).length
    const reads = () => calls.filter(path => path === `plugin-packages/${id}` || path.endsWith('/review')).length
    // The snapshot lags: the Host refuses, names the session, and the review it described stays as it was.
    expect(enabled(apply())).toBe(true)
    const readBefore = reads()
    await act(async () => apply().click())
    expect(dialog().textContent).toContain('继续后需在这台 Mac 上完成确认。')
    await act(async () => releaseApply())
    await settle()
    expect(footer.textContent).toContain('正在运行「修复设置页」，结束后才能应用插件。')
    expect(buttons(footer, '停止')).toHaveLength(1)
    expect(buttons(footer, '查看')).toHaveLength(0)
    expect(reads()).toBe(readBefore)
    expect(dialog().textContent).toContain('运行权限与风险')
    // Asking again keeps the same line in place while the request is out.
    await act(async () => apply().click())
    expect(applies()).toBe(2)
    expect(footer.textContent).toContain('正在运行「修复设置页」')
    expect(dialog().textContent).toContain('继续后需在这台 Mac 上完成确认。')
    await act(async () => releaseApply())
    await settle()
    expect(dialog().open).toBe(true)
    // A running L3 session in the snapshot does not preemptively lock out Desktop apply; the Host's presence-blocked fallback still offers stop & dismiss.
    await links([task])
    expect(enabled(apply())).toBe(true)
    expect(footer.textContent).toContain('正在运行「修复设置页」，结束后才能应用插件。')
    await act(async () => buttons(footer, '停止')[0]!.click())
    expect(stop).toHaveBeenCalledWith('session-1')
    await links([{ ...task, status: 'cancelled' }])
    expect(enabled(apply())).toBe(true)
    expect(footer.textContent).toContain('「修复设置页」已经结束，可以再试一次了。')
    await act(async () => buttons(footer, '好')[0]!.click())
    expect(footer.textContent).not.toContain('修复设置页')
  } finally {
    provideSessionLinks(null)
  }
})

it('keeps the open dialog steady across update checks, draft review transitions and closing', async () => {
  const draftVersion = '1.2.0'
  const draftRevision = '9'.repeat(64)
  const commit = 'b'.repeat(40)
  const draftBundle = { ...bundle, manifest: { ...bundle.manifest, version: draftVersion } }
  const draftReview: PluginPackageReview = {
    ...review,
    revision: draftRevision,
    version: draftVersion,
    baseAppliedRevision: revision,
    source: { kind: 'catalog', version: draftVersion, commit },
    comparison: {
      revision,
      version: summary.version,
      expandedPageCapabilities: false,
      changedExecution: false,
      manifestChanged: true,
      changedSource: false,
      changedFiles: [{ path: 'SKILL.md', change: 'modified' }],
    },
  }
  const record: PluginPackageSummary = {
    ...summary,
    version: draftVersion,
    revision: draftRevision,
    catalog: { version: draftVersion, revision: draftRevision, commit },
    catalogUpdate: { version: draftVersion, status: 'current' },
    appliedVersion: summary.version,
    appliedRevision: revision,
    state: 'update-available',
  }
  let published = commit
  const checked = (): PluginCatalogCheckResult => ({
    plugins: officialIds.map(pluginId => ({
      id: pluginId,
      version: pluginId === id ? draftVersion : '1.0.0',
      revision: pluginId === id ? draftRevision : revision,
      commit: published,
      listing: listings[pluginId],
      ...(pluginId === id ? { updateStatus: 'current' as const } : {}),
    })),
  })
  let previewReads = 0
  let packageReads = 0
  let holdPreview = false
  let releasePreview!: () => void
  let holdDraft = false
  let releaseDraft!: () => void
  let holdMutationReview = false
  let releaseMutationReview!: () => void
  let draftReads = 0
  let mutationReads = 0
  stubHost(async (url: string) => {
    const path = new URL(url, 'http://host.test').pathname.replace(/^.*\/plugin-packages/u, 'plugin-packages')
    if (path === 'plugin-packages/catalog/check') return Response.json(checked())
    if (path === 'plugin-packages') {
      packageReads++
      return Response.json({ packages: [record] })
    }
    if (path === 'plugin-packages/catalog/preview') {
      previewReads++
      if (holdPreview) {
        await new Promise<void>(resolve => {
          releasePreview = resolve
        })
      }
      return Response.json({
        bundle: draftBundle,
        review: draftReview,
        installed: { id, installId, revision: draftRevision, version: draftVersion, modified: false },
        updateStatus: 'current',
        updateAvailable: false,
      } satisfies PluginCatalogPreview)
    }
    if (path === `plugin-packages/${id}`) {
      draftReads++
      if (holdDraft) {
        await new Promise<void>(resolve => {
          releaseDraft = resolve
        })
      }
      return Response.json({ package: { ...record, bundle: draftBundle, review: draftReview } satisfies PluginPackageDetail })
    }
    if (path === `plugin-packages/${id}/review`) {
      mutationReads++
      if (holdMutationReview) {
        await new Promise<void>(resolve => {
          releaseMutationReview = resolve
        })
      }
      return Response.json({ review: { ...draftReview, installId } })
    }
    return new Response(null, { status: 404 })
  })

  await render(admin('steady'))
  await settle()
  await act(async () => card('交接清单').click())
  await settle()
  expect(dialog().textContent).toContain('文件与源码')
  expect(dialog().textContent).toContain('运行权限与风险')

  // A check that finds the same catalog reads neither the preview nor the package list again.
  const reads = { previewReads, packageReads }
  await act(async () => buttons(dialog(), '检查更新')[0]!.click())
  await settle()
  expect({ previewReads, packageReads }).toEqual(reads)
  expect(enabled(buttons(dialog(), '审阅更新')[0]!)).toBe(true)

  // A check that finds another release refreshes the preview without dropping the existing one to a loading spinner.
  published = 'c'.repeat(40)
  holdPreview = true
  await act(async () => buttons(dialog(), '检查更新')[0]!.click())
  await settle()
  expect(previewReads).toBe(reads.previewReads + 1)
  expect(dialog().textContent).toContain('文件与源码')
  expect(dialog().textContent).toContain('运行权限与风险')
  expect(dialog().textContent).not.toContain('正在读取插件审阅信息')
  holdPreview = false
  await act(async () => releasePreview())
  await settle()

  // Clicking 审阅更新 reads the draft and its apply review in parallel without collapsing the dialog to 正在读取待审阅版本…
  holdDraft = true
  holdMutationReview = true
  await act(async () => buttons(dialog(), '审阅更新')[0]!.click())
  await settle()
  expect(draftReads).toBe(1)
  expect(mutationReads).toBe(1)
  expect(dialog().textContent).not.toContain('正在读取待审阅版本')
  expect(dialog().textContent).toContain('文件与源码')
  holdDraft = false
  holdMutationReview = false
  await act(async () => {
    releaseDraft()
    releaseMutationReview()
  })
  await settle()
  expect(dialog().getAttribute('data-secure')).toBe('')
  expect(dialog().textContent).toContain('在哪里运行')
  expect(dialog().textContent).toContain('运行权限与风险')
  expect(draftReads).toBe(1)

  expect(dialog().querySelector('.ui-dialog-footer')?.textContent).toContain('确认后会切换到这个版本并启用插件')

  // Closing from the secure review step keeps data-secure for immediate dismissal and never renders a stray 完成 footer.
  await act(async () => buttons(dialog(), '取消')[0]!.click())
  expect(dialog().open).toBe(false)
  expect(dialog().getAttribute('data-secure')).toBe('')
  expect(buttons(dialog(), '完成')).toHaveLength(0)
})

it('can explicitly stop checking a lost installation receipt while offline without resending it', async () => {
  let writes = 0
  stubHost(async (url: string) => {
    if (url.endsWith('/plugin-packages')) return Response.json({ packages: [summary] })
    if (url.endsWith('/catalog/preview'))
      return Response.json({
        bundle,
        review,
        installed: { id, installId, revision, version: summary.version, modified: false },
        updateStatus: 'current',
      } satisfies PluginCatalogPreview)
    if (url.endsWith('/' + id)) return Response.json({ package: { ...summary, bundle, review } })
    if (url.includes('/review?')) return Response.json({ review: { ...review, installId } })
    if (url.endsWith('/apply')) {
      writes++
      return new Response(null, { status: 502 })
    }
    return Response.json({})
  })
  const owner = admin('offline')
  await render(owner)
  await act(async () => card('交接清单').click())
  await act(async () => buttons(dialog(), '审阅安装')[0]!.click())
  await act(async () => buttons(dialog(), '确认安装')[0]!.click())
  await render({ ...owner, connected: false })
  const footer = dialog().querySelector('.ui-dialog-footer')!
  expect(footer.textContent).toContain('已提交的操作仍可能完成')
  expect(enabled(buttons(footer, '重试同一请求')[0]!)).toBe(false)
  await act(async () => buttons(footer, '放弃查询并关闭')[0]!.click())
  expect(dialog().open).toBe(false)
  await render(owner)
  await settle()
  expect(writes).toBe(1)
})

it('checks installed external plugin updates in place without loading banners, disabled tabs, or jumping away from the list', async () => {
  const extId = 'feishu-lark'
  const extRev = '5'.repeat(64)
  const nextRev = '6'.repeat(64)
  const extToken = 't'.repeat(32)
  const extBundle = createPluginPackageTemplate('skill', extId, '飞书 / Lark')
  extBundle.manifest.version = '0.3.2'
  const extRecord: PluginPackageSummary = {
    id: extId,
    name: '飞书 / Lark',
    version: '0.3.2',
    appliedVersion: '0.3.2',
    description: '在会话中访问飞书文档与消息。',
    revision: extRev,
    appliedRevision: extRev,
    enabled: true,
    trusted: true,
    capabilities: ['skill:guide'],
    state: 'applied',
    external: {
      source: {
        kind: 'git',
        repository: 'https://git.example.test/fe/plugins.git',
        ref: 'main',
        commit: 'c'.repeat(40),
      },
      pluginId: extId,
      path: 'plugins/feishu-lark',
      version: '0.3.2',
      revision: extRev,
    },
  }
  let releasePreview!: () => void
  let available = false
  let staged = false
  const extSource = {
    kind: 'git' as const,
    repository: 'https://git.example.test/fe/plugins.git',
    ref: 'main',
    commit: 'c'.repeat(40),
  }
  const extDetail = (version: string, rev: string): PluginPackageDetail => ({
    ...extRecord,
    version,
    revision: rev,
    state: rev === extRev ? 'applied' : 'update-available',
    bundle: { ...extBundle, manifest: { ...extBundle.manifest, version } },
    review: {
      ...review,
      revision: rev,
      version,
      baseAppliedRevision: extRev,
      ...(rev !== extRev
        ? {
            comparison: {
              revision: extRev,
              version: '0.3.2',
              expandedPageCapabilities: false,
              changedExecution: false,
              manifestChanged: true,
              changedSource: false,
              changedFiles: [{ path: 'SKILL.md', change: 'modified' as const }],
            },
          }
        : {}),
      source: {
        kind: 'external',
        source: extSource,
        pluginId: extId,
        path: 'plugins/feishu-lark',
        version,
      },
    },
  })
  stubHost(async (url: string) => {
    const path = new URL(url, 'http://host.test').pathname.replace(/^.*\/(plugin-packages|plugins)/u, '$1')
    if (path === 'plugins') return Response.json({ plugins: [{ id: extId, enabled: true, activeRuns: 0 }] })
    if (path === 'plugin-packages')
      return Response.json({
        packages: [staged ? { ...extRecord, version: '0.4.0', revision: nextRev, state: 'update-available' } : extRecord],
      })
    if (path === 'plugin-packages/catalog/check') return Response.json(checkedCatalog('1.0.0'))
    if (path === 'plugin-packages/external/find') {
      const version = available ? '0.4.0' : '0.3.2'
      return Response.json({
        token: extToken,
        source: extSource,
        packages: [{ id: extId, name: '飞书 / Lark', path: 'plugins/feishu-lark', version, description: extRecord.description }],
      })
    }
    if (path === 'plugin-packages/external/preview') {
      await new Promise<void>(resolve => {
        releasePreview = resolve
      })
      const version = available ? '0.4.0' : '0.3.2'
      const rev = available ? nextRev : extRev
      return Response.json({
        token: extToken,
        source: extSource,
        revision: rev,
        entry: { id: extId, name: '飞书 / Lark', path: 'plugins/feishu-lark', version, description: extRecord.description },
        bundle: { ...extBundle, manifest: { ...extBundle.manifest, version } },
        review: extDetail(version, rev).review,
        installed: { id: extId, installId, revision: extRev, version: '0.3.2', modified: false },
        updateAvailable: available,
        updateStatus: available ? 'available' : 'current',
      })
    }
    if (path === 'plugin-packages/external/stage') {
      staged = true
      return Response.json({ package: extDetail('0.4.0', nextRev) })
    }
    if (path === `plugin-packages/${extId}`) return Response.json({ package: extDetail('0.4.0', nextRev) })
    if (path === `plugin-packages/${extId}/review`) return Response.json({ review: { ...extDetail('0.4.0', nextRev).review, installId } })
    return new Response(null, { status: 404 })
  })

  const device = { id: 'owner', dataScope: 'all' } as AppSnapshot['device']
  const owner = {
    snapshot: {
      revision: 0,
      device,
      host: { hostId: 'external-inline' },
      catalog: { features: { pluginPackages: true, pluginExternalSources: true } },
    } as AppSnapshot,
    access: { legacy: false, local: true, admin: true, scopes: new Set(['view', 'admin'] as const), device },
  }
  await render({ ...owner, source: 'installed' })
  await settle()

  const panel = () => element.querySelector('[role="tabpanel"]:not([hidden])')!
  const checkBtn = () => buttons(panel(), '检查更新')[0]!
  await act(async () => checkBtn().click())
  await settle()

  // While checking: button spins in place, no top loading banner shifts the grid, and top tabs stay enabled.
  expect(checkBtn().getAttribute('aria-busy')).toBe('true')
  expect(panel().querySelector('.ui-loading')).toBeNull()
  expect([...element.querySelectorAll('[role="tab"]')].every(tab => tab.getAttribute('aria-disabled') !== 'true')).toBe(true)

  // Up-to-date result stays right on the installed list and shows status inside the card's version line.
  await act(async () => releasePreview())
  await settle()
  expect(panel().querySelector('.plugin-installed-list')).not.toBeNull()
  expect(panel().querySelector('.plugin-installed-version .plugin-installed-status')?.textContent).toBe('已是最新')
  expect(buttons(panel(), '返回已安装')).toHaveLength(0)

  // Available update also stays on the installed list and offers an in-place 审阅更新 button opening the review dialog.
  available = true
  await act(async () => checkBtn().click())
  await settle()
  await act(async () => releasePreview())
  await settle()
  expect(panel().querySelector('.plugin-installed-list')).not.toBeNull()
  expect(panel().querySelector('.plugin-installed-version .plugin-installed-status')?.textContent).toBe('可更新到 v0.4.0')
  const reviewUpdate = buttons(panel(), '审阅更新')[0]!
  await act(async () => reviewUpdate.click())
  await settle()
  expect(dialog().open).toBe(true)
  expect(dialog().getAttribute('data-secure')).toBe('')
  expect(buttons(dialog(), '确认更新')).toHaveLength(1)
})

it('lists and stages an official plugin that a catalog check added', async () => {
  const extraRevision = 'c'.repeat(64)
  const commit = 'd'.repeat(40)
  const stage = vi.fn()
  const remoteCatalog: PluginCatalogCheckResult = {
    plugins: [
      ...checkedCatalog('2.0.0').plugins,
      {
        id: 'extra-connector',
        name: '团队连接器',
        version: '1.3.1',
        revision: extraRevision,
        commit,
        listing: {
          facets: ['tool', 'skill'],
          zh: {
            name: '团队连接器',
            kind: '工具 · 技能',
            summary: '连接外部协作渠道和个人 Agent。',
            use: '安装 CLI 后在插件设置中选择个人 Agent。',
            agent: '将外部消息送入对应个人 Agent 的独立话题会话。',
            access: '可信本机 Host 模块与回环桥接服务。',
          },
          en: {
            name: 'Team Connector',
            kind: 'Tools · Skill',
            summary: 'Connect an external channel to a Personal Agent.',
            use: 'Connect your bot and select a Personal Agent.',
            agent: 'Routes external messages into dedicated threads.',
            access: 'Trusted local Host module and loopback bridge service.',
          },
        },
      },
    ],
  }
  const extraBundle = {
    manifest: {
      formatVersion: 1 as const,
      id: 'extra-connector',
      name: '团队连接器',
      version: '1.3.1',
      description: '连接外部协作渠道和个人 Agent。',
      host: [],
      config: {},
      skills: [{ id: 'connector', name: '渠道协作', description: '协作说明。', file: 'SKILL.md' }],
      panels: [],
    },
    files: [{ path: 'SKILL.md', content: '# Connector\n' }],
  }
  stubHost(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/catalog/check')) return Response.json(remoteCatalog)
    if (url.endsWith('/plugin-packages')) return Response.json({ packages: [] })
    if (url.endsWith('/catalog/preview')) {
      expect(JSON.parse(String(init?.body))).toEqual({ pluginId: 'extra-connector' })
      return Response.json({
        bundle: extraBundle,
        review: {
          ...review,
          revision: extraRevision,
          version: '1.3.1',
          source: { kind: 'catalog', version: '1.3.1', commit },
        },
      } satisfies PluginCatalogPreview)
    }
    if (url.endsWith('/catalog/stage')) {
      stage(JSON.parse(String(init?.body)) as unknown)
      return Response.json({
        package: { ...summary, id: 'extra-connector', name: '团队连接器', version: '1.3.1', revision: extraRevision },
      })
    }
    if (url.includes('/plugin-packages/extra-connector/review')) {
      return Response.json({
        review: {
          ...review,
          revision: extraRevision,
          version: '1.3.1',
          source: { kind: 'catalog', version: '1.3.1', commit },
        },
      })
    }
    return new Response(null, { status: 404 })
  })

  await render(admin('official-extra'))
  await settle()

  // Bundled lark plugin is visible right alongside remote-only official plugins.
  expect(card('飞书 / Lark')).toBeDefined()
  const extraCard = card('团队连接器')
  expect(extraCard).toBeDefined()
  expect(element.textContent).toContain('连接外部协作渠道和个人 Agent。')
  expect(element.textContent).toContain('v1.3.1')

  await act(async () => extraCard.click())
  await settle()
  expect(dialog().textContent).toContain('安装 CLI 后在插件设置中选择个人 Agent。')
  expect(dialog().querySelector('a[href*="/tree/"]')?.getAttribute('href')).toBe(
    `https://github.com/latch-code/plugin-market/tree/${commit}/plugins/extra-connector`,
  )
  await act(async () => buttons(dialog(), '审阅并安装')[0]!.click())
  expect(stage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ pluginId: 'extra-connector', revision: extraRevision }))
})

it('auto-builds a settings-page TSX plugin inside install review and routes straight to configuration', async () => {
  const settingsRev = revision
  const bundleHash = 'f'.repeat(64)
  const buildCalls: unknown[] = []
  let failOnce = true
  const onManagingPluginChange = vi.fn()
  const onManage = vi.fn()
  const settingsManifest = {
    formatVersion: 2 as const,
    id: 'release-check',
    version: '1.0.0',
    name: 'Bridge Settings Demo',
    description: 'Configure your bridge directly.',
    requires: { appSdk: '^1' },
    settings: [{ key: 'token', type: 'secret' as const, title: 'Token' }],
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
  const settingsDetail: PluginPackageDetail = {
    id: 'release-check',
    name: 'Bridge Settings Demo',
    version: '1.0.0',
    description: 'Configure your bridge directly.',
    revision: settingsRev,
    enabled: false,
    trusted: false,
    capabilities: ['setting:token'],
    state: 'draft',
    pages: 1,
    catalog: { revision: settingsRev, version: '1.0.0' },
    bundle: { manifest: settingsManifest, files: [{ path: 'src/settings.tsx', content: 'export default () => null' }] },
    review: {
      ...review,
      revision: settingsRev,
      version: '1.0.0',
      pages: [{ id: 'settings', title: 'Bridge Settings', capabilities: {}, dataVersion: 1 }],
    },
  }
  const settingsReview: PluginPackageReview = settingsDetail.review
  stubHost(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/catalog/check')) return Response.json(checkedCatalog('1.0.0'))
    if (url.endsWith('/catalog/preview')) {
      return Response.json({ bundle: settingsDetail.bundle, review: settingsReview } satisfies PluginCatalogPreview)
    }
    if (url.endsWith('/catalog/stage') && init?.method === 'POST') {
      return Response.json({ package: settingsDetail })
    }
    if (url.endsWith('/plugin-packages')) return Response.json({ packages: [] })
    if (url.endsWith('/plugin-packages/release-check')) return Response.json({ package: settingsDetail })
    if (url.includes('/plugin-packages/release-check/review')) return Response.json({ review: { ...settingsReview, installId } })
    if (url.endsWith('/plugin-packages/release-check/build') && init?.method === 'POST') {
      buildCalls.push(JSON.parse(String(init.body)))
      if (failOnce) {
        failOnce = false
        return Response.json({
          build: {
            id: 'b-fail',
            revision: settingsRev,
            status: 'failed',
            at: new Date().toISOString(),
            durationMs: 12,
            typeChecked: true,
            modules: [],
            diagnostics: [{ tool: 'tsc', file: 'src/settings.tsx', line: 1, column: 1, message: 'syntax error' }],
          },
        })
      }
      return Response.json({
        build: {
          id: 'b-ok',
          revision: settingsRev,
          status: 'ok',
          at: new Date().toISOString(),
          durationMs: 18,
          typeChecked: true,
          modules: [{ appId: 'settings', bundleHash, bytes: 128 }],
          diagnostics: [],
        },
      })
    }
    if (url.endsWith('/plugin-packages/release-check/apply') && init?.method === 'POST') {
      return Response.json({ package: { ...settingsDetail, state: 'applied', appliedRevision: settingsRev, enabled: true } })
    }
    if (url.endsWith('/plugins')) return Response.json({ plugins: [] })
    return new Response(null, { status: 404 })
  })

  const state = admin('auto-build-settings')
  state.snapshot.catalog = { features: { pluginPackages: true, appPages: 1 } } as AppSnapshot['catalog']
  await render({ ...state, source: 'bundled', onManage, onManagingPluginChange })
  await settle()

  // Open the catalog card and click 审阅并安装 -> stages draft and immediately auto-builds inside the review dialog.
  await act(async () => card('发布检查记录').click())
  await settle()
  const stageBtn = buttons(dialog(), '审阅并安装')[0]!
  expect(stageBtn).toBeDefined()
  await act(async () => stageBtn.click())
  await settle()

  // Must NEVER show the old redirect cliff "在插件设置中构建"; first build failed so retry is shown.
  expect(dialog().textContent).not.toContain('在插件设置中构建')
  expect(dialog().textContent).toContain('syntax error')
  expect(enabled(buttons(dialog(), '确认安装')[0]!)).toBe(false)

  // Retry build inside the same dialog — succeeds and enables 确认安装 with no broken settings sample preview.
  await act(async () => buttons(dialog(), '重新构建')[0]!.click())
  await settle()
  expect(buildCalls).toHaveLength(2)
  expect(dialog().textContent).not.toContain('样例预览')
  const confirm = buttons(dialog(), '确认安装')[0]!
  expect(enabled(confirm)).toBe(true)

  // Confirm install -> done screen offers 前往配置 as the primary CTA and routes into in-workspace detail.
  await act(async () => confirm.click())
  await settle()
  const configureNow = buttons(dialog(), '前往配置')[0]!
  expect(configureNow).toBeDefined()
  await act(async () => configureNow.click())
  expect(onManagingPluginChange).toHaveBeenCalledWith('release-check')
  expect(onManage).not.toHaveBeenCalled()
})

it('renders plugin detail and configuration directly inside the marketplace workspace without leaving to Settings', async () => {
  const onManagingPluginChange = vi.fn()
  const onManage = vi.fn()
  const appliedRecord: PluginPackageSummary = {
    ...summary,
    state: 'applied',
    appliedRevision: revision,
    appliedVersion: '1.0.0',
    enabled: true,
    capabilities: ['setting:mode'],
  }
  const appliedDetail: PluginPackageDetail = { ...appliedRecord, bundle, review: { ...review, baseAppliedRevision: revision } }
  stubHost(async (url: string) => {
    if (url.endsWith('/catalog/check')) return Response.json(checkedCatalog('1.0.0'))
    if (url.endsWith('/plugin-packages')) return Response.json({ packages: [appliedRecord] })
    if (url.endsWith('/plugin-packages/' + id)) return Response.json({ package: appliedDetail })
    if (url.endsWith('/plugins')) {
      return Response.json({
        plugins: [{ id, name: bundle.manifest.name, version: '1.0.0', enabled: true, capabilities: ['setting:mode'], managed: 'package' }],
      })
    }
    if (url.endsWith('/settings')) return Response.json({ schema: [], values: {}, secretSet: {}, paths: {} })
    if (url.endsWith('/provides')) return Response.json({ models: [], harnesses: [] })
    if (url.endsWith('/services')) return Response.json({ services: [] })
    if (url.endsWith('/tool-trust')) return Response.json({ tools: [] })
    return new Response(null, { status: 404 })
  })

  const state = admin('in-workspace-detail')
  await render({ ...state, source: 'installed', managingPluginId: null, onManage, onManagingPluginChange })
  await settle()

  const configureBtn = buttons(element, '配置')[0]!
  expect(configureBtn).toBeDefined()
  await act(async () => configureBtn.click())
  expect(onManagingPluginChange).toHaveBeenCalledExactlyOnceWith(id)
  expect(onManage).not.toHaveBeenCalled()

  // Now render with managingPluginId set -> full-canvas detail renders inside the marketplace with a Back button.
  await render({ ...state, source: 'installed', managingPluginId: id, onManage, onManagingPluginChange })
  await settle()
  expect(element.querySelector('.plugin-market-detail')).not.toBeNull()
  expect(element.querySelector('.plugin-detail-view[data-surface="workspace"]')).not.toBeNull()
  const backBtn = buttons(element, '返回已安装')[0]!
  expect(backBtn).toBeDefined()
  await act(async () => backBtn.click())
  expect(onManagingPluginChange).toHaveBeenLastCalledWith(null)
})

it('shows external update failures and up-to-date status inline on each Add-tab row and lets pending drafts open management', async () => {
  const cueId = 'cue-agent'
  const traeId = 'trae'
  const cueRev = '1'.repeat(64)
  const traeRev = '2'.repeat(64)
  const extToken = 'k'.repeat(32)
  const traeBundle = createPluginPackageTemplate('skill', traeId, 'Trae')
  traeBundle.manifest.version = '0.2.0'
  const traeSource = {
    kind: 'git' as const,
    repository: 'git@git.example.test:fe/plugins.git',
    ref: 'HEAD',
    commit: 'a'.repeat(40),
  }
  const cueRecord: PluginPackageSummary = {
    id: cueId,
    name: 'Manus Cue',
    version: '1.0.0',
    description: 'Pending draft removed from its local folder.',
    revision: cueRev,
    enabled: false,
    trusted: false,
    capabilities: ['skill:guide'],
    state: 'draft',
    external: {
      source: { kind: 'local-folder', directory: '/Users/example/plugin-market' },
      pluginId: cueId,
      path: 'plugins/cue-agent',
      version: '1.0.0',
      revision: cueRev,
    },
  }
  const traeRecord: PluginPackageSummary = {
    id: traeId,
    name: 'Trae',
    version: '0.2.0',
    appliedVersion: '0.2.0',
    description: 'ACP harness plugin.',
    revision: traeRev,
    appliedRevision: traeRev,
    enabled: true,
    trusted: true,
    capabilities: ['skill:guide'],
    state: 'applied',
    external: {
      source: traeSource,
      pluginId: traeId,
      path: 'plugins/trae',
      version: '0.2.0',
      revision: traeRev,
    },
  }
  const traeDetail: PluginPackageDetail = {
    ...traeRecord,
    bundle: traeBundle,
    review: {
      ...review,
      revision: traeRev,
      version: '0.2.0',
      baseAppliedRevision: traeRev,
      source: { kind: 'external', source: traeSource, pluginId: traeId, path: 'plugins/trae', version: '0.2.0' },
    },
  }
  let traeMissing = false
  const onManagingPluginChange = vi.fn()
  stubHost(async (url: string, init?: RequestInit) => {
    const path = new URL(url, 'http://host.test').pathname.replace(/^.*\/(plugin-packages|plugins)/u, '$1')
    if (path === 'plugins') return Response.json({ plugins: [{ id: traeId, enabled: true, activeRuns: 0 }] })
    if (path === 'plugin-packages') return Response.json({ packages: [traeRecord, cueRecord] })
    if (path === 'plugin-packages/catalog/check') return Response.json(checkedCatalog('1.0.0'))
    if (path === `plugin-packages/${traeId}`) return Response.json({ package: traeDetail })
    if (path === 'plugin-packages/external/find') {
      const body = JSON.parse(String(init?.body)) as { pluginId?: string }
      if (body.pluginId === cueId || (body.pluginId === traeId && traeMissing)) {
        return Response.json({ error: 'plugin-external-missing-in-source', message: 'missing' }, { status: 404 })
      }
      return Response.json({
        token: extToken,
        source: traeSource,
        packages: [{ id: traeId, name: 'Trae', path: 'plugins/trae', version: '0.2.0', description: traeRecord.description }],
      })
    }
    if (path === 'plugin-packages/external/preview') {
      return Response.json({
        token: extToken,
        source: traeSource,
        revision: traeRev,
        entry: { id: traeId, name: 'Trae', path: 'plugins/trae', version: '0.2.0', description: traeRecord.description },
        bundle: traeBundle,
        review: traeDetail.review,
        installed: { id: traeId, installId, revision: traeRev, version: '0.2.0', modified: false },
        updateAvailable: false,
        updateStatus: 'current',
      })
    }
    return new Response(null, { status: 404 })
  })

  const device = { id: 'owner', dataScope: 'all' } as AppSnapshot['device']
  const owner = {
    snapshot: {
      revision: 0,
      device,
      host: { hostId: 'external-add-inline' },
      catalog: { features: { pluginPackages: true, pluginExternalSources: true } },
    } as AppSnapshot,
    access: { legacy: false, local: true, admin: true, scopes: new Set(['view', 'admin'] as const), device },
  }
  await render({ ...owner, source: 'bundled', managingPluginId: null, onManagingPluginChange })
  await settle()
  expect([...element.querySelectorAll<HTMLElement>('.plugin-market-scroll')].map(scroller => scroller.tabIndex)).toEqual([-1, -1])

  await render({ ...owner, source: 'add', managingPluginId: null, onManagingPluginChange })
  await settle()
  expect([...element.querySelectorAll<HTMLElement>('.plugin-market-scroll')].map(scroller => scroller.tabIndex)).toEqual([-1, -1])

  const panel = () => element.querySelector('[role="tabpanel"]:not([hidden])')!
  const rowFor = (title: string) =>
    [...panel().querySelectorAll<HTMLElement>('.marketplace-fact')].find(row => row.textContent?.includes(title))!

  // Checking updates for a draft removed from its source reports the specific reason inside that row, not a top banner.
  await act(async () => buttons(rowFor('Manus Cue'), '检查更新')[0]!.click())
  await settle()
  expect(panel().querySelector('.ui-notice[data-tone="error"]')).toBeNull()
  const cueFeedback = rowFor('Manus Cue').querySelector<HTMLElement>('.plugin-market-row-feedback[data-tone="error"]')
  expect(cueFeedback?.textContent).toBe('原来的来源里已找不到这个插件，可能已被移除、切换了分支，或插件标识已变化。')
  expect(rowFor('Trae').querySelector('.plugin-market-row-feedback')).toBeNull()

  // Checking updates for an up-to-date plugin stays on the list and shows 已是最新 inline on its own row.
  await act(async () => buttons(rowFor('Trae'), '检查更新')[0]!.click())
  await settle()
  expect(rowFor('Trae').querySelector('.plugin-market-row-status')?.textContent).toBe('已是最新')
  expect(buttons(panel(), '返回查找')).toHaveLength(0)

  // Pending drafts expose a direct 管理 button so the user can inspect or delete them without being trapped in 审阅安装.
  await act(async () => buttons(rowFor('Manus Cue'), '管理')[0]!.click())
  expect(onManagingPluginChange).toHaveBeenCalledExactlyOnceWith(cueId)

  // Inside the detail view, checking updates displays up-to-date and error notices in place.
  await render({ ...owner, source: 'add', managingPluginId: traeId, onManagingPluginChange })
  await settle()
  expect(element.querySelector<HTMLElement>('.plugin-market-detail-scroll')?.tabIndex).toBe(-1)
  expect(element.querySelector('.plugin-market-detail')?.textContent).toContain('已是最新版本。')
  traeMissing = true
  await act(async () => buttons(element.querySelector('.plugin-market-detail')!, '检查更新')[0]!.click())
  await settle()
  const detailNotice = element.querySelector('.plugin-market-detail .ui-notice[data-tone="error"]')
  expect(detailNotice?.textContent).toContain('原来的来源里已找不到这个插件')
})

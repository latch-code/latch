import { describe, expect, it, vi } from 'vitest'
import { isAppShellMessage, type AppCapabilities, type AppShellMessage, type AppSnapshot, type AppSummary } from '@latch-code/protocol'
import { ApiError } from '../src/core/api.ts'
import { hostInfo } from '../src/plugin-pages/AppFrame.tsx'
import { capabilityAllows, linkAllowed, listedApps, settingsPage } from '../src/plugin-pages/model.ts'
import { createParentBridge, type ParentBridgeDeps } from '../src/plugin-pages/parentBridge.ts'
import { createPreviewBridge } from '../src/plugin-pages/previewBridge.ts'

const WRITE: AppCapabilities = {
  'plugin.methods': ['status.read'],
  'plugin.settings': 'write',
  links: ['https://docs.example.com', 'https://*.example.org'],
}
const page = (capabilities: AppCapabilities = WRITE): AppSummary => ({
  pluginId: 'gateway-panel',
  appId: 'options',
  title: '选项',
  pluginName: '网关面板',
  version: '1.0.0',
  revision: 'a'.repeat(64),
  capabilities,
  placement: 'settings',
  dataVersion: 1,
  status: 'ready',
  bundleHash: 'b'.repeat(64),
})
const SNAPSHOT = {
  tasks: [],
  approvals: [],
  device: { id: 'd', scopes: ['view', 'run', 'admin'], dataScope: 'all' },
  apps: [],
} as unknown as AppSnapshot
const VIEW = {
  revision: 'c'.repeat(64),
  fields: [
    { key: 'mode', title: 'Mode', type: 'text' },
    { key: 'token', title: 'Token', type: 'secret' },
    { key: 'folder', title: 'Folder', type: 'path' },
  ],
  values: { mode: 'fast', token: 'should-never-pass' },
  secrets: { token: { set: true } },
  pluginId: 'gateway-panel',
}

function bridge(overrides: Partial<ParentBridgeDeps> = {}, capabilities?: AppCapabilities) {
  const sent: AppShellMessage[] = []
  const api = vi.fn(async (path: string, _options?: unknown): Promise<unknown> => (path.includes('/settings') ? VIEW : {}))
  const deps: ParentBridgeDeps = {
    page: page(capabilities),
    snapshot: () => SNAPSHOT,
    online: () => true,
    info: () => hostInfo('light', true, true),
    api: api as ParentBridgeDeps['api'],
    send: message => sent.push(message),
    openSession: vi.fn(),
    setView: vi.fn(),
    covered: () => false,
    activated: () => true,
    local: () => true,
    ...overrides,
  }
  const parent = createParentBridge(deps)
  let id = 0
  const call = async (method: string, params: unknown) => {
    const before = sent.length
    parent.call({ t: 'call', id: ++id, method: method as never, params })
    await vi.waitFor(() => expect(sent.slice(before).some(message => message.t === 'result' && message.id === id)).toBe(true))
    return sent.slice(before).find(message => message.t === 'result' && message.id === id) as Extract<AppShellMessage, { t: 'result' }>
  }
  return { api, call, sent }
}

describe('the bridge to the page’s own plugin', () => {
  it('routes only a managed settings page’s own plugin calls over SSH, including after a grant changes', async () => {
    const { placement: _placement, ...standalone } = page()
    for (const ordinary of [standalone, { ...standalone, placement: 'panel' as const }]) {
      const other = bridge({ page: ordinary, sshSettings: () => true })
      await other.call('plugin.call', { name: 'status.read' })
      expect(other.api.mock.calls[0]?.[0]).toBe('apps/gateway-panel/pages/options/methods/status.read')
    }
    let managed = true
    const sshLogin = vi.fn()
    const { api, call } = bridge({
      sshSettings: () => managed,
      sshLogin,
      page: page({ ...WRITE, 'tasks.start': { projects: 'any' } }),
      login: async (_key, open) => {
        await open()
      },
    })
    const requestId = crypto.randomUUID()
    await call('plugin.call', { name: 'status.read' })
    await call('plugin.settings.get', {})
    await call('plugin.settings.set', { requestId, values: { mode: 'fast' }, baseRevision: VIEW.revision })
    await call('plugin.status', {})
    await call('plugin.services.restart', { id: 'gateway', requestId })
    expect(await call('plugin.login', { target: { service: 'gateway' } })).toMatchObject({ ok: true })
    expect(sshLogin).toHaveBeenCalledWith({ kind: 'service', id: 'gateway' })
    expect(api.mock.calls.map(([path]) => path.split('?')[0])).toEqual(
      ['methods/status.read', 'settings', 'settings', 'status', 'services/gateway/restart'].map(
        path => `ssh-plugin-settings/gateway-panel/pages/options/${path}`,
      ),
    )
    await call('tasks.lookup', { requestId })
    expect(api.mock.calls.at(-1)?.[0]).toContain(`apps/gateway-panel/pages/options/lookup/${requestId}`)
    managed = false
    await call('plugin.login', { target: { service: 'gateway' } })
    expect(api.mock.calls.at(-1)?.[0]).toBe('apps/gateway-panel/pages/options/login')
    await call('plugin.call', { name: 'status.read' })
    expect(api.mock.calls.at(-1)?.[0]).toBe('apps/gateway-panel/pages/options/methods/status.read')
  })

  it('calls only a listed method, through the page route with via, and hands back the result', async () => {
    const { api, call } = bridge()
    api.mockResolvedValueOnce({ result: { ok: 1 } })
    expect(await call('plugin.call', { name: 'status.read', input: { a: 1 } })).toMatchObject({ ok: true, value: { result: { ok: 1 } } })
    expect(api).toHaveBeenLastCalledWith('apps/gateway-panel/pages/options/methods/status.read', {
      method: 'POST',
      timeoutMs: 125_000,
      body: { via: { app: 'gateway-panel/options', revision: 'a'.repeat(64) }, input: { a: 1 } },
    })
    const calls = api.mock.calls.length
    expect(await call('plugin.call', { name: 'other', input: null })).toMatchObject({ ok: false, code: 'capability-denied' })
    expect(await call('plugin.call', { name: 'status.read', input: 'x'.repeat(64 * 1024 + 1) })).toMatchObject({ code: 'invalid-input' })
    expect(api.mock.calls.length).toBe(calls)
  })

  it('passes on only a method’s own failure message; every other Host answer is a code', async () => {
    const { api, call } = bridge()
    api.mockRejectedValueOnce(new ApiError(422, 'plugin-method-failed', 'shown', {}, 'the plugin said no'))
    const failed = await call('plugin.call', { name: 'status.read', input: null })
    expect(failed).toEqual({ t: 'result', id: failed.id, ok: false, code: 'failed', message: 'the plugin said no' })
    expect(isAppShellMessage(failed)).toBe(true)
    api.mockRejectedValueOnce(new ApiError(504, 'plugin-method-timeout', 'late', {}, 'Host words'))
    expect(await call('plugin.call', { name: 'status.read', input: null })).toEqual(
      expect.not.objectContaining({ message: expect.anything() }),
    )
    api.mockRejectedValueOnce(new ApiError(403, 'local-only', 'x', {}, 'Host words'))
    const refused = await call('plugin.call', { name: 'status.read', input: null })
    expect(refused).toMatchObject({ code: 'forbidden' })
    expect('message' in refused).toBe(false)
    // The runtime drops a message on any other code.
    expect(isAppShellMessage({ t: 'result', id: 1, ok: false, code: 'forbidden', message: 'Host words' })).toBe(false)
    expect(isAppShellMessage({ t: 'result', id: 1, ok: false, code: 'failed', message: 'x'.repeat(501) })).toBe(false)
  })

  it('tells the shell when the page saved the options, and only then', async () => {
    const settingsSaved = vi.fn()
    const { api, call } = bridge({ settingsSaved })
    await call('plugin.settings.set', { values: { mode: 'slow' }, baseRevision: 'c'.repeat(64), requestId: crypto.randomUUID() })
    expect(settingsSaved).toHaveBeenCalledTimes(1)
    api.mockRejectedValueOnce(new ApiError(409, 'plugin-settings-changed', 'x', {}, 'Host words'))
    await call('plugin.settings.set', { values: { mode: 'x' }, baseRevision: 'c'.repeat(64), requestId: crypto.randomUUID() })
    expect(settingsSaved).toHaveBeenCalledTimes(1)
  })

  it('reads the options without a secret’s value, and writes only with `write`', async () => {
    const { api, call } = bridge()
    const read = await call('plugin.settings.get', {})
    expect(read).toMatchObject({ ok: true })
    expect(JSON.stringify(read)).not.toContain('should-never-pass')
    expect(JSON.stringify(read)).not.toContain('pluginId')
    expect(api).toHaveBeenLastCalledWith(`apps/gateway-panel/pages/options/settings?revision=${'a'.repeat(64)}`, {})
    const requestId = crypto.randomUUID()
    await call('plugin.settings.set', { values: { mode: 'slow' }, baseRevision: 'c'.repeat(64), requestId })
    expect(api.mock.calls.at(-1)?.[1]).toMatchObject({
      method: 'PUT',
      body: { requestId, baseRevision: 'c'.repeat(64), values: { mode: 'slow' } },
    })
    // Options saved elsewhere meanwhile: read again and retry, not a refusal.
    api.mockRejectedValueOnce(new ApiError(409, 'plugin-settings-changed', 'x', {}, 'Host words'))
    expect(
      await call('plugin.settings.set', { values: { mode: 'x' }, baseRevision: 'c'.repeat(64), requestId: crypto.randomUUID() }),
    ).toMatchObject({
      ok: false,
      code: 'invalid-input',
    })
    const reader = bridge({}, { 'plugin.settings': 'read' })
    for (const [method, params] of [
      ['plugin.settings.set', { values: {}, baseRevision: 'c'.repeat(64), requestId }],
      ['plugin.settings.edit', { key: 'mode' }],
      ['plugin.services.restart', { id: 'gateway', requestId }],
      ['plugin.login', { target: { service: 'gateway' } }],
    ] as const)
      expect(await reader.call(method, params)).toMatchObject({ ok: false, code: 'capability-denied' })
    expect((await reader.call('plugin.status', {})).ok).toBe(true)
  })

  it('opens Latch’s own editor for one field after a click, and secrets and paths only on this computer', async () => {
    const editSetting = vi.fn(async () => ({ saved: true }))
    const here = bridge({ editSetting })
    expect(await here.call('plugin.settings.edit', { key: 'token' })).toMatchObject({ ok: true, value: { saved: true } })
    expect(editSetting).toHaveBeenCalledWith('token')
    expect(await here.call('plugin.settings.edit', { key: 'nothing' })).toMatchObject({ code: 'not-found' })
    const remote = bridge({ editSetting, local: () => false })
    expect(await remote.call('plugin.settings.edit', { key: 'token' })).toMatchObject({ code: 'forbidden' })
    expect(await remote.call('plugin.settings.edit', { key: 'folder' })).toMatchObject({ code: 'forbidden' })
    expect(await remote.call('plugin.settings.edit', { key: 'mode' })).toMatchObject({ ok: true })
    const noGesture = bridge({ editSetting, activated: () => false })
    expect(await noGesture.call('plugin.settings.edit', { key: 'mode' })).toMatchObject({ code: 'forbidden' })
    const covered = bridge({ editSetting, covered: () => true })
    expect(await covered.call('plugin.settings.edit', { key: 'mode' })).toMatchObject({ code: 'forbidden' })
    expect(editSetting).toHaveBeenCalledTimes(2)
  })

  it('restarts a service and opens a login only on this computer, a login only after a click', async () => {
    const login = vi.fn(async (_key: string, open: (terminal?: { cols: number; rows: number }) => Promise<unknown>) => {
      await open({ cols: 80, rows: 24 })
    })
    const here = bridge({ login })
    const requestId = crypto.randomUUID()
    expect((await here.call('plugin.services.restart', { id: 'gateway', requestId })).ok).toBe(true)
    expect(here.api).toHaveBeenLastCalledWith('apps/gateway-panel/pages/options/services/gateway/restart', {
      method: 'POST',
      timeoutMs: 60_000,
      body: { via: { app: 'gateway-panel/options', revision: 'a'.repeat(64) }, requestId },
    })
    expect((await here.call('plugin.login', { target: { harness: 'vendor' } })).ok).toBe(true)
    expect(here.api.mock.calls.at(-1)).toEqual([
      'apps/gateway-panel/pages/options/login',
      expect.objectContaining({ body: expect.objectContaining({ target: { harness: 'vendor' }, terminal: { cols: 80, rows: 24 } }) }),
    ])
    expect(await here.call('plugin.login', { target: { harness: 'a', service: 'b' } })).toMatchObject({ code: 'invalid-input' })
    const remote = bridge({ login, local: () => false })
    expect(await remote.call('plugin.services.restart', { id: 'gateway', requestId })).toMatchObject({ code: 'forbidden' })
    expect(await remote.call('plugin.login', { target: { service: 'gateway' } })).toMatchObject({ code: 'forbidden' })
    const noGesture = bridge({ login, activated: () => false })
    expect(await noGesture.call('plugin.login', { target: { service: 'gateway' } })).toMatchObject({ code: 'forbidden' })
    expect(remote.api).not.toHaveBeenCalled()
  })

  it('opens a link only of a listed origin, over https, right after a click', async () => {
    const openLink = vi.fn()
    const here = bridge({ openLink })
    expect((await here.call('nav.openLink', { url: 'https://docs.example.com/guide?x=1' })).ok).toBe(true)
    expect((await here.call('nav.openLink', { url: 'https://a.b.example.org/' })).ok).toBe(true)
    for (const url of [
      'http://docs.example.com/',
      'https://docs.example.com:8443/',
      'https://me@docs.example.com/',
      'https://example.org/',
      'https://evilexample.org/',
      'https://docs.example.com.evil.test/',
      'javascript:alert(1)',
    ])
      expect(await here.call('nav.openLink', { url })).toMatchObject({ code: 'forbidden' })
    expect(await bridge({ openLink, activated: () => false }).call('nav.openLink', { url: 'https://docs.example.com/' })).toMatchObject({
      code: 'forbidden',
    })
    expect(await bridge({ openLink }, {}).call('nav.openLink', { url: 'https://docs.example.com/' })).toMatchObject({
      code: 'capability-denied',
    })
    expect(openLink.mock.calls).toEqual([['https://docs.example.com/guide?x=1'], ['https://a.b.example.org/']])
    expect(linkAllowed('https://DOCS.example.com./x', ['https://docs.example.com'])).toBe(true)
  })

  it('checks write and the listed names before anything else', () => {
    expect(capabilityAllows({ 'plugin.settings': 'read' }, 'plugin.settings.get')).toBe(true)
    expect(capabilityAllows({ 'plugin.settings': 'read' }, 'plugin.settings.set')).toBe(false)
    expect(capabilityAllows({ 'plugin.methods': ['a'] }, 'plugin.call', { name: 'b' })).toBe(false)
    expect(capabilityAllows({ 'plugin.methods': ['a'] }, 'plugin.call', { name: 'a' })).toBe(true)
  })

  it('shows a settings page in 设置 › 插件 only, never under 「应用」', () => {
    const settings = page()
    const other = { ...page({}), appId: 'main', placement: undefined }
    const snapshot = { ...SNAPSHOT, apps: [settings, other] } as unknown as AppSnapshot
    expect(listedApps(snapshot).map(item => item.appId)).toEqual(['main'])
    expect(settingsPage(snapshot, 'gateway-panel')?.appId).toBe('options')
    expect(
      settingsPage({ ...snapshot, apps: [{ ...settings, status: 'disabled' }] } as unknown as AppSnapshot, 'gateway-panel'),
    ).toBeUndefined()
  })
})

describe('the preview bridge and the plugin', () => {
  it('never reaches a Host module, options or services: the declared fields with defaults, and `preview` for the rest', () => {
    const sent: AppShellMessage[] = []
    const onPreviewOnly = vi.fn()
    const preview = createPreviewBridge({
      page: { pluginId: 'gateway-panel', appId: 'options', capabilities: WRITE },
      settings: [
        { key: 'mode', title: 'Mode', type: 'text', default: 'fast' },
        { key: 'token', title: 'Token', type: 'secret' },
      ],
      info: () => hostInfo('light', true, false, { preview: true }),
      send: message => sent.push(message),
      setView: vi.fn(),
      onPreviewOnly,
    })
    const call = (id: number, method: string, params: unknown) => {
      preview.call({ t: 'call', id, method: method as never, params })
      return sent.find(message => message.t === 'result' && message.id === id)
    }
    expect(call(1, 'plugin.settings.get', {})).toMatchObject({
      ok: true,
      value: { fields: [{ key: 'mode', default: 'fast' }, { key: 'token' }], values: {}, secrets: { token: { set: false } } },
    })
    const requestId = crypto.randomUUID()
    const rest: Array<[string, unknown]> = [
      ['plugin.call', { name: 'status.read', input: null }],
      ['plugin.settings.set', { values: {}, baseRevision: 'c'.repeat(64), requestId }],
      ['plugin.settings.edit', { key: 'mode' }],
      ['plugin.status', {}],
      ['plugin.services.restart', { id: 'gateway', requestId }],
      ['plugin.login', { target: { service: 'gateway' } }],
      ['nav.openLink', { url: 'https://docs.example.com/' }],
    ]
    rest.forEach(([method, params], index) => expect(call(10 + index, method, params)).toMatchObject({ ok: false, code: 'preview' }))
    expect(onPreviewOnly).toHaveBeenCalledTimes(rest.length)
    // The manifest's capabilities are checked the same way.
    expect(call(30, 'plugin.call', { name: 'other', input: null })).toMatchObject({ code: 'capability-denied' })
  })
})

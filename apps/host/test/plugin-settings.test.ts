import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createPluginPackageTemplate,
  type ConfirmationTicket,
  type PluginInfo,
  type PluginPackageBundle,
  type PluginPackageDetail,
  type PluginSettingField,
  type PluginSettingsView,
} from '@latch-code/protocol'
import type { HarnessPlugin } from '@latch-code/sdk'
import { redactKnownSecrets } from '@latch-code/core/node-kit'
import type { TestDevice } from '@latch-code/testkit'
import { pluginManifestSchema } from '../src/plugin-packages.ts'
import { PluginSettingsStore } from '../src/plugin-settings.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

// No credential shape of its own: masked only because the Host knows it.
const SECRET = 'opaque-plugin-value-4817'
const FIELDS: PluginSettingField[] = [
  {
    key: 'mode',
    title: 'Mode',
    type: 'select',
    options: [
      { value: 'fast', label: 'Fast' },
      { value: 'slow', label: 'Slow' },
    ],
    default: 'fast',
  },
  { key: 'limit', title: 'Limit', type: 'number', default: 3 },
  { key: 'name', title: 'Name', type: 'text', required: true, default: 'notes' },
  { key: 'verbose', title: 'Verbose', type: 'boolean' },
  { key: 'folder', title: 'Folder', type: 'path' },
  { key: 'token', title: 'Token', type: 'secret' },
]

/** A `--plugin` module that records what each activation reads, and refuses to start with `limit` 13. */
function probe() {
  const seen: Array<Record<string, unknown>> = []
  const plugin: HarnessPlugin = {
    id: 'settings-probe',
    name: 'Settings probe',
    version: '1.0.0',
    description: '',
    settings: FIELDS,
    activate(context) {
      const read = {
        mode: context.settings.get('mode'),
        limit: context.settings.get('limit'),
        name: context.settings.get('name'),
        verbose: context.settings.get('verbose'),
        folder: context.settings.get('folder'),
        token: context.settings.secret('token'),
        tokenByGet: context.settings.get('token'),
        undeclared: context.settings.get('constructor'),
      }
      seen.push(read)
      if (read.limit === 13) throw new Error(`refused with ${String(read.token)}`)
    },
  }
  return { plugin, seen }
}

async function fixture(options: Parameters<typeof startTestHost>[0] = {}) {
  const lines: string[] = []
  const host = await startTestHost({ log: line => lines.push(line), ...options })
  cleanup.push(() => host.close())
  return { host, lines, owner: await host.enroll({ listener: 'unix' }) }
}
const route = (id: string) => `plugins/${encodeURIComponent(id)}/settings`
const read = (device: TestDevice, id: string) => device.json<PluginSettingsView>(route(id))
const put = (device: TestDevice, id: string, baseRevision: string, values: Record<string, unknown>, requestId = randomUUID()) =>
  device.request(route(id), { method: 'PUT', body: { requestId, baseRevision, values } })
const auditLines = async (host: TestHost) => (await readFile(join(host.dataDir, 'audit', 'audit.jsonl'), 'utf8')).trim().split('\n')

describe('plugin settings declarations', () => {
  const manifest = (settings: unknown) => ({ formatVersion: 1, id: 'p', name: 'P', version: '1.0.0', description: '', settings })
  it.each([
    ['a key that starts with a capital', [{ key: 'Mode', title: 'Mode', type: 'text' }]],
    ['a key with a dash', [{ key: 'my-key', title: 'Key', type: 'text' }]],
    [
      'a duplicate key',
      [
        { key: 'a', title: 'A', type: 'text' },
        { key: 'a', title: 'B', type: 'number' },
      ],
    ],
    ['a default of another type', [{ key: 'a', title: 'A', type: 'number', default: '3' }]],
    ['a default for a secret', [{ key: 'a', title: 'A', type: 'secret', default: 'abcdefgh' }]],
    ['a default for a path', [{ key: 'a', title: 'A', type: 'path', default: '/tmp' }]],
    [
      'a select default outside its options',
      [{ key: 'a', title: 'A', type: 'select', options: [{ value: 'x', label: 'X' }], default: 'y' }],
    ],
    ['a select without options', [{ key: 'a', title: 'A', type: 'select' }]],
    ['options on a text field', [{ key: 'a', title: 'A', type: 'text', options: [{ value: 'x', label: 'X' }] }]],
    ['an unknown type', [{ key: 'a', title: 'A', type: 'color' }]],
    ['an unknown field', [{ key: 'a', title: 'A', type: 'text', hidden: true }]],
    ['more than 32 fields', Array.from({ length: 33 }, (_, index) => ({ key: `k${index}`, title: 'K', type: 'text' }))],
  ])('refuses %s', (_name, settings) => {
    expect(pluginManifestSchema.safeParse(manifest(settings)).success).toBe(false)
  })
  it('accepts every type with matching defaults, and leaves a manifest without settings as it was', () => {
    expect(pluginManifestSchema.safeParse(manifest(FIELDS)).success).toBe(true)
    const parsed = pluginManifestSchema.parse({ formatVersion: 1, id: 'p', name: 'P', version: '1.0.0', description: '' })
    expect('settings' in parsed).toBe(false)
  })
})

describe('plugin settings over HTTP', () => {
  it('reads and saves values, re-activates the plugin with them, and keeps the secret on the Host', async () => {
    const { plugin, seen } = probe()
    const { host, owner, lines } = await fixture({ plugins: [plugin] })
    expect(seen).toEqual([
      {
        mode: 'fast',
        limit: 3,
        name: 'notes',
        verbose: undefined,
        folder: undefined,
        token: undefined,
        tokenByGet: undefined,
        undeclared: undefined,
      },
    ])
    const listed = (await owner.json<{ plugins: PluginInfo[] }>('plugins')).plugins.find(item => item.id === plugin.id)
    expect(listed?.settings).toBe(true)
    const first = await read(owner, plugin.id)
    expect(first).toMatchObject({ pluginId: plugin.id, fields: FIELDS, values: {}, secrets: { token: { set: false } } })

    const saved = await put(owner, plugin.id, first.revision, {
      mode: 'slow',
      limit: 7,
      verbose: true,
      folder: '/tmp/notes',
      token: SECRET,
    })
    expect(saved.status).toBe(200)
    const view = (await saved.json()) as PluginSettingsView
    expect(view.values).toEqual({ mode: 'slow', limit: 7, verbose: true, folder: '/tmp/notes' })
    expect(view.secrets).toEqual({ token: { set: true } })
    expect(view.revision).not.toBe(first.revision)
    expect(seen.at(-1)).toMatchObject({ mode: 'slow', limit: 7, name: 'notes', verbose: true, folder: '/tmp/notes', token: SECRET })
    expect(seen.at(-1)!.tokenByGet).toBeUndefined()
    expect(host.host.registry.list().find(item => item.id === plugin.id)?.enabled).toBe(true)

    // Never to a device: not in the settings, the plugin list, the snapshot, the audit or a log line.
    for (const body of [
      JSON.stringify(await read(owner, plugin.id)),
      JSON.stringify(await owner.json('plugins')),
      JSON.stringify(await owner.json('snapshot')),
      ...(await auditLines(host)),
      ...lines,
    ])
      expect(body).not.toContain(SECRET)
    const entry = (await auditLines(host)).map(line => JSON.parse(line)).find(item => item.action === 'plugin.settings.changed')
    expect(entry).toMatchObject({ target: plugin.id, detail: { pluginId: plugin.id, set: 5, cleared: 0, secret: true, path: true } })
    expect(Object.keys(entry.detail).toSorted()).toEqual(['cleared', 'path', 'pluginId', 'secret', 'set'])

    // On disk only in the private directory, apart from the other values.
    const directory = join(host.dataDir, 'plugin-settings')
    expect((await stat(directory)).mode & 0o777).toBe(0o700)
    for (const file of ['values.json', 'secrets.json']) expect((await stat(join(directory, file))).mode & 0o777).toBe(0o600)
    expect(await readFile(join(directory, 'values.json'), 'utf8')).not.toContain(SECRET)
    expect(await readFile(join(directory, 'secrets.json'), 'utf8')).toContain(SECRET)
    expect(redactKnownSecrets(`token ${SECRET} end`)).toBe('token [redacted] end')

    // A retry of the same request is answered from its receipt; another body under the same ID is refused.
    const requestId = randomUUID()
    const current = await read(owner, plugin.id)
    expect((await put(owner, plugin.id, current.revision, { limit: 8 }, requestId)).status).toBe(200)
    const activations = seen.length
    const again = await put(owner, plugin.id, current.revision, { limit: 8 }, requestId)
    expect(again.status).toBe(200)
    expect(seen).toHaveLength(activations)
    expect((await put(owner, plugin.id, current.revision, { limit: 9 }, requestId)).status).toBe(409)
    // An old revision is refused.
    expect((await put(owner, plugin.id, current.revision, { limit: 10 })).status).toBe(409)

    // Clearing a secret drops it from the plugin and from what is masked.
    const cleared = await put(owner, plugin.id, (await read(owner, plugin.id)).revision, { token: null, verbose: null })
    expect(cleared.status).toBe(200)
    expect(((await cleared.json()) as PluginSettingsView).secrets.token).toEqual({ set: false })
    expect(seen.at(-1)).toMatchObject({ token: undefined, verbose: undefined, limit: 8 })
    expect(redactKnownSecrets(`token ${SECRET} end`)).toContain(SECRET)
  })

  it('refuses unknown keys, wrong types, clearing a required field and remote writes of secrets and paths', async () => {
    const { plugin } = probe()
    const { host, owner } = await fixture({ plugins: [plugin] })
    const revision = (await read(owner, plugin.id)).revision
    const refused = async (device: TestDevice, values: Record<string, unknown>) => {
      const response = await put(device, plugin.id, revision, values)
      return { status: response.status, code: ((await response.json()) as { error?: string }).error }
    }
    expect(await refused(owner, { other: 'x' })).toEqual({ status: 400, code: 'plugin-settings-invalid' })
    expect(await refused(owner, { limit: '3' })).toEqual({ status: 400, code: 'plugin-settings-invalid' })
    expect(await refused(owner, { mode: 'medium' })).toEqual({ status: 400, code: 'plugin-settings-invalid' })
    expect(await refused(owner, { folder: 'relative/path' })).toEqual({ status: 400, code: 'plugin-settings-invalid' })
    expect(await refused(owner, { name: null })).toEqual({ status: 400, code: 'plugin-settings-invalid' })

    const browser = await host.enroll({ scopes: ['view', 'admin'] })
    const viewer = await host.enroll({ scopes: ['view'] })
    expect((await viewer.request(route(plugin.id))).status).toBe(403)
    const remote = await read(browser, plugin.id)
    expect(remote.secrets).toEqual({ token: { set: false } })
    for (const values of [{ token: SECRET }, { token: null }, { folder: '/tmp' }, { folder: null, limit: 4 }])
      expect((await put(browser, plugin.id, remote.revision, values)).status).toBe(403)
    const allowed = await put(browser, plugin.id, remote.revision, { limit: 4, name: 'remote' })
    expect(allowed.status).toBe(200)
    expect(((await allowed.json()) as PluginSettingsView).values).toEqual({ limit: 4, name: 'remote' })
    expect((await owner.request(route('workspace-files'))).status).toBe(404)
  })

  it('keeps the running generation and saves nothing when the plugin fails to start with the new values', async () => {
    const { plugin, seen } = probe()
    const { host, owner, lines } = await fixture({ plugins: [plugin] })
    const before = await read(owner, plugin.id)
    const failed = await put(owner, plugin.id, before.revision, { limit: 13, token: SECRET })
    expect(failed.status).toBe(502)
    expect(await failed.text()).not.toContain(SECRET)
    expect(seen.at(-1)).toMatchObject({ limit: 13, token: SECRET })
    expect(await read(owner, plugin.id)).toEqual(before)
    expect(host.host.registry.list().find(item => item.id === plugin.id)?.enabled).toBe(true)
    expect(lines.some(line => line.includes('[redacted]'))).toBe(true)
    expect(lines.join('\n')).not.toContain(SECRET)
    expect(redactKnownSecrets(SECRET)).toBe(SECRET)
  })

  it('records a clear that it cannot audit, and refuses a change that sets a value', async () => {
    const { plugin } = probe()
    const { host, owner } = await fixture({ plugins: [plugin] })
    const first = await read(owner, plugin.id)
    expect((await put(owner, plugin.id, first.revision, { limit: 5 })).status).toBe(200)
    const audit = host.host.security.audit
    const append = audit.append.bind(audit)
    audit.append = async event => {
      if (event.action === 'plugin.settings.changed') throw new Error('audit write failed')
      return append(event)
    }
    try {
      const revision = (await read(owner, plugin.id)).revision
      expect((await put(owner, plugin.id, revision, { limit: 6 })).status).toBe(500)
      expect((await read(owner, plugin.id)).values).toEqual({ limit: 5 })
      const cleared = await put(owner, plugin.id, revision, { limit: null })
      expect(cleared.status).toBe(200)
      expect(cleared.headers.get('x-latch-audit')).toBe('failed')
      expect((await read(owner, plugin.id)).values).toEqual({})
    } finally {
      audit.append = append
    }
  })
})

describe('plugin settings of an installed plugin', () => {
  const withSettings = (bundle: PluginPackageBundle, settings: PluginSettingField[]) => ({
    ...bundle,
    manifest: { ...bundle.manifest, settings },
  })
  async function create(owner: TestDevice, bundle: PluginPackageBundle) {
    return (await owner.json<{ package: PluginPackageDetail }>('plugin-packages', { body: { requestId: randomUUID(), bundle } })).package
  }
  async function apply(owner: TestDevice, record: PluginPackageDetail) {
    const input = { requestId: randomUUID(), revision: record.revision },
      path = `plugin-packages/${record.id}/apply`
    const first = await owner.request(path, { body: input })
    if (first.status === 200) return
    expect(first.status).toBe(403)
    const confirmation = ((await first.json()) as { confirmation: ConfirmationTicket }).confirmation
    await expect
      .poll(async () => (await owner.json<{ confirmation: ConfirmationTicket }>(`confirmations/${confirmation.id}`)).confirmation.status)
      .toBe('approved')
    await owner.json(path, { body: input, confirmation: confirmation.id })
  }

  it('activates the same loaded module again with the new values', async () => {
    const { host, owner } = await fixture()
    const marker = join(host.root, 'activation.log')
    const template = createPluginPackageTemplate('tool', 'local-mode')
    template.files[0]!.content =
      `import {appendFile} from 'node:fs/promises';await appendFile(${JSON.stringify(marker)},'imported\\n');`
      + template.files[0]!.content.replace(
        'activate(ctx) {',
        `async activate(ctx) { await appendFile(${JSON.stringify(marker)},'activated '+ctx.settings.get('mode')+' '+(ctx.settings.secret('token') ? 'secret' : 'none')+'\\n');`,
      )
    const draft = await create(owner, withSettings(template, [FIELDS[0]!, FIELDS[5]!]))
    await apply(owner, draft)
    expect(await readFile(marker, 'utf8')).toBe('imported\nactivated fast none\n')
    const view = await read(owner, draft.id)
    expect((await put(owner, draft.id, view.revision, { mode: 'slow', token: SECRET })).status).toBe(200)
    expect(await readFile(marker, 'utf8')).toBe('imported\nactivated fast none\nactivated slow secret\n')
    const exported = await owner.json<{ bundle: PluginPackageBundle }>(`plugin-packages/${draft.id}/export`)
    expect(JSON.stringify(exported)).not.toContain(SECRET)
    expect(exported.bundle.manifest.settings).toEqual([FIELDS[0], FIELDS[5]])
  })

  it('drops values a new version no longer declares as they were, and deletes them with the plugin', async () => {
    const { host, owner } = await fixture()
    const fields: PluginSettingField[] = [
      { key: 'keep', title: 'Keep', type: 'text' },
      { key: 'retype', title: 'Retype', type: 'text' },
      { key: 'gone', title: 'Gone', type: 'number' },
      { key: 'token', title: 'Token', type: 'secret' },
    ]
    const draft = await create(owner, withSettings(createPluginPackageTemplate('skill', 'my-guide'), fields))
    await apply(owner, draft)
    const view = await read(owner, draft.id)
    expect((await put(owner, draft.id, view.revision, { keep: 'a', retype: 'b', gone: 1, token: SECRET })).status).toBe(200)

    const next = withSettings(createPluginPackageTemplate('skill', 'my-guide'), [
      fields[0]!,
      { key: 'retype', title: 'Retype', type: 'number' },
    ])
    const saved = (
      await owner.json<{ package: PluginPackageDetail }>(`plugin-packages/${draft.id}`, {
        method: 'PUT',
        body: { requestId: randomUUID(), baseRevision: draft.revision, bundle: next },
      })
    ).package
    await apply(owner, saved)
    await expect.poll(async () => (await read(owner, draft.id)).values).toEqual({ keep: 'a' })
    // The check runs after the apply answers; the file is replaced before the Host stops masking the value.
    await expect.poll(() => redactKnownSecrets(SECRET)).toBe(SECRET)
    expect(await readFile(join(host.dataDir, 'plugin-settings', 'secrets.json'), 'utf8')).not.toContain(SECRET)

    expect(
      (
        await owner.request(`plugin-packages/${draft.id}`, {
          method: 'DELETE',
          body: { requestId: randomUUID(), baseRevision: saved.revision },
        })
      ).status,
    ).toBe(200)
    const values = JSON.parse(await readFile(join(host.dataDir, 'plugin-settings', 'values.json'), 'utf8')) as { plugins: unknown[] }
    expect(values.plugins).toEqual([])
    // Installed again under the same ID, it starts empty.
    const again = await create(owner, withSettings(createPluginPackageTemplate('skill', 'my-guide'), fields))
    await apply(owner, again)
    expect((await read(owner, again.id)).values).toEqual({})
  })
})

describe('plugin settings across a restart', () => {
  it("starts each plugin with what was saved and keeps an installed plugin's values", async () => {
    const root = await mkdtemp(join(tmpdir(), 'latch-plugin-settings-restart-'))
    cleanup.push(() => rm(root, { recursive: true, force: true }))
    const dirs = { dataDir: join(root, 'data'), workspaceRoot: join(root, 'workspace') }
    await mkdir(dirs.workspaceRoot, { recursive: true })
    const first = probe()
    const { host, owner } = await fixture({ ...dirs, plugins: [first.plugin] })
    const view = await read(owner, first.plugin.id)
    expect((await put(owner, first.plugin.id, view.revision, { limit: 9, token: SECRET })).status).toBe(200)
    const bundle = createPluginPackageTemplate('skill', 'kept-guide')
    const draft = (
      await owner.json<{ package: PluginPackageDetail }>('plugin-packages', {
        body: { requestId: randomUUID(), bundle: { ...bundle, manifest: { ...bundle.manifest, settings: [FIELDS[2]!] } } },
      })
    ).package
    expect(
      (await owner.request(`plugin-packages/${draft.id}/apply`, { body: { requestId: randomUUID(), revision: draft.revision } })).status,
    ).toBe(200)
    expect((await put(owner, draft.id, (await read(owner, draft.id)).revision, { name: 'kept' })).status).toBe(200)
    await host.close()

    const second = probe()
    const restarted = await fixture({ ...dirs, plugins: [second.plugin] })
    expect(second.seen[0]).toMatchObject({ limit: 9, token: SECRET })
    expect((await read(restarted.owner, draft.id)).values).toEqual({ name: 'kept' })
    expect(redactKnownSecrets(SECRET)).toBe('[redacted]')
  })
})

describe('the settings store', () => {
  it('keeps values per installation and masks secrets only while set', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'latch-plugin-settings-'))
    cleanup.push(() => rm(dir, { recursive: true, force: true }))
    const store = await PluginSettingsStore.open(dir)
    const fields = [FIELDS[1]!, FIELDS[5]!]
    const plan = store.plan('p', 'A'.repeat(22), fields, { limit: 2, token: SECRET })!
    await store.commit(plan)
    expect(store.describe('p', 'B'.repeat(22), fields).values).toEqual({})
    expect(store.settingsFor('p', 'A'.repeat(22), fields).secret('token')).toBe(SECRET)
    expect(redactKnownSecrets(`x${SECRET}x`)).toBe('x[redacted]x')
    const reopened = await PluginSettingsStore.open(dir)
    expect(reopened.describe('p', 'A'.repeat(22), fields)).toMatchObject({ values: { limit: 2 }, secrets: { token: { set: true } } })
    await reopened.remove(id => id === 'p')
    expect(redactKnownSecrets(`x${SECRET}x`)).toBe(`x${SECRET}x`)
  })
})

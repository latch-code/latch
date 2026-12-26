import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import {
  createPluginPackageTemplate,
  type PluginExternalFind,
  type PluginExternalPreview,
  type PluginExternalStage,
  type PluginPackageBundle,
  type PluginPackageDetail,
} from '@latch-code/protocol'
import { serveGitHttp, type TestDevice } from '@latch-code/testkit'
import { startTestHost } from './helpers/host.ts'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const remove of cleanup.splice(0).toReversed()) await remove()
})
const routes = 'plugin-packages/external'
const pluginId = 'external-sample'

async function fixture(options: Parameters<typeof startTestHost>[0] = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-external-')))
  cleanup.push(() => rm(root, { recursive: true, force: true }))
  const host = await startTestHost(options)
  cleanup.push(() => host.close())
  const owner = await host.enroll({ listener: 'unix' })
  const file = join(root, 'sample.latch-plugin.json')
  return { root, owner, host, file }
}

function bundle(version: string, description = 'Externally supplied plugin'): PluginPackageBundle {
  const value = createPluginPackageTemplate('tool', pluginId, 'External Sample')
  return { ...value, manifest: { ...value.manifest, description, version } }
}

const writeBundle = (file: string, version: string, description?: string) =>
  writeFile(file, JSON.stringify(bundle(version, description)), { mode: 0o600 })

async function preview(device: TestDevice, selector: { input: string } | { pluginId: string }) {
  const found = await device.confirmedJson<PluginExternalFind>(`${routes}/find`, { body: selector })
  expect(found.packages).toMatchObject([{ id: pluginId }])
  return device.json<PluginExternalPreview>(`${routes}/preview`, { body: { token: found.token, path: found.packages[0].path } })
}

function stageInput(view: PluginExternalPreview): PluginExternalStage {
  return {
    requestId: randomUUID(),
    token: view.token,
    revision: view.revision,
    ...(view.installed && { update: { installId: view.installed.installId, baseRevision: view.installed.revision } }),
  }
}

const stage = (owner: TestDevice, body: PluginExternalStage) => owner.json<{ package: PluginPackageDetail }>(`${routes}/stage`, { body })

async function refusal(response: Response, status: number, code: string) {
  expect(response.status).toBe(status)
  expect(await response.json()).toMatchObject({ error: code })
}

it('restricts external reads to the full local admin and binds staged bytes and replays to their preview', async () => {
  const { owner, host, file } = await fixture()
  await writeBundle(file, '1.0.0')
  const browser = await host.enroll({ scopes: ['view', 'run', 'admin'] })
  const reduced = await host.enroll({ listener: 'unix', scopes: ['view', 'admin'], dataScope: 'work' })
  for (const device of [browser, reduced]) {
    const response = await device.request(`${routes}/find`, { body: { input: file } })
    expect(response.status).toBe(403)
    expect(await response.text()).not.toContain(file)
  }
  const another = await host.enroll({ listener: 'unix' })
  const first = await preview(owner, { input: file })
  expect(first.review).toMatchObject({
    source: { kind: 'external', source: { kind: 'local-bundle', file }, path: '', version: '1.0.0' },
    confirmationRequired: true,
  })
  await refusal(await another.request(`${routes}/stage`, { body: stageInput(first) }), 409, 'plugin-external-preview-expired')
  await writeBundle(file, '1.0.0', 'Updated after preview')
  await refusal(await owner.request(`${routes}/stage`, { body: stageInput(first) }), 409, 'plugin-package-changed')
  const viewed = await preview(owner, { input: file })
  const request = stageInput(viewed)
  expect((await owner.request(`${routes}/stage`, { body: { ...request, source: { kind: 'catalog' } } })).status).toBe(400)
  const staged = await stage(owner, request)
  expect(staged.package).toMatchObject({
    id: pluginId,
    state: 'draft',
    enabled: false,
    trusted: false,
    external: { source: { kind: 'local-bundle', file }, version: '1.0.0', revision: viewed.revision },
  })
  expect(staged.package.catalog).toBeUndefined()
  expect(host.host.registry.list().some(plugin => plugin.id === pluginId)).toBe(false)
  const response = await apply(owner, staged.package)
  expect(response.status).toBe(403)
  expect(await response.json()).toMatchObject({ confirmation: { action: 'plugin.package.apply' } })
  await rm(file)
  expect(await stage(owner, request)).toEqual(staged)
  await refusal(await owner.request(`${routes}/stage`, { body: { ...request, revision: '0'.repeat(64) } }), 409, 'request-conflict')
})

it('joins the same in-flight stage after its preview expires and rejects a different payload', async () => {
  const repository = 'https://git.example.test/ext-plugins.git'
  let directory = ''
  let startStageRead = () => {}
  const stageReadStarted = new Promise<void>(resolve => {
    startStageRead = resolve
  })
  let releaseStageRead = () => {}
  const stageReadReleased = new Promise<void>(resolve => {
    releaseStageRead = resolve
  })
  let pauseDownload = false
  let stageDownloads = 0
  const { owner, root, host } = await fixture({
    async pluginRegistryFetch(input, init) {
      const url = new URL(input)
      expect(url.href.startsWith(repository + '/')).toBe(true)
      if (pauseDownload && init.method === 'POST' && (await new Response(init.body).text()).includes('command=fetch')) {
        stageDownloads++
        startStageRead()
        await stageReadReleased
      }
      return serveGitHttp(directory, url, init)
    },
  })
  directory = join(root, 'served')
  await mkdir(directory)
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', ...args], {
      cwd: directory,
      env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    })
  git('init', '-b', 'main')
  await writeBundle(join(directory, 'latch-plugin.json'), '1.0.0')
  git('add', 'latch-plugin.json')
  git('-c', 'user.name=Latch Test', '-c', 'user.email=latch@example.test', 'commit', '-m', 'first')
  const approvals = host.presence.requests.length
  const viewed = await preview(owner, { input: repository })
  expect(viewed.source).toMatchObject({ kind: 'git', repository, ref: 'HEAD' })
  expect(host.presence.requests).toHaveLength(approvals + 1)
  const request = stageInput(viewed)
  const clock = vi.spyOn(performance, 'now')
  pauseDownload = true
  const first = owner.request(`${routes}/stage`, { body: request })
  let retry: Promise<Response> | undefined
  try {
    await stageReadStarted
    clock.mockReturnValue(performance.now() + 16 * 60 * 1000)
    await refusal(
      await owner.request(`${routes}/stage`, { body: { ...request, requestId: randomUUID() } }),
      409,
      'plugin-external-preview-expired',
    )
    await refusal(await owner.request(`${routes}/stage`, { body: { ...request, revision: '0'.repeat(64) } }), 409, 'request-conflict')
    retry = owner.request(`${routes}/stage`, { body: request })
    // Both stage requests stay in progress in the write pool until the reader releases its bytes; reads stay open.
    await expect
      .poll(async () => (await owner.request(`${routes}/stage`, { body: { ...request, requestId: randomUUID() } })).status)
      .toBe(429)
    expect((await owner.request('plugin-packages')).status).toBe(200)
    releaseStageRead()
    const [original, joined] = await Promise.all([first, retry])
    expect(original.status).toBe(201)
    expect(joined.status).toBe(201)
    const receipt: unknown = await original.json()
    expect(await joined.json()).toEqual(receipt)
    expect(await stage(owner, request)).toEqual(receipt)
    expect(stageDownloads).toBe(1)
  } finally {
    releaseStageRead()
    clock.mockRestore()
    await Promise.allSettled([first, retry])
  }
  pauseDownload = false
  await writeBundle(join(directory, 'latch-plugin.json'), '1.1.0')
  git('add', 'latch-plugin.json')
  git('-c', 'user.name=Latch Test', '-c', 'user.email=latch@example.test', 'commit', '-m', 'update')
  const update = await preview(owner, { pluginId })
  expect(update).toMatchObject({ source: { kind: 'git', repository, ref: 'HEAD' }, updateAvailable: true })
  expect(update.source).not.toEqual(viewed.source)
  expect(host.presence.requests).toHaveLength(approvals + 1)
  expect((await stage(owner, stageInput(update))).package.external).toMatchObject({ source: update.source, version: '1.1.0' })
})

it('reads a repository on the local network only with the allowance its confirmation lists, and takes it back when the read fails', async () => {
  const repository = 'https://git.lan.example.test/team/plugins.git'
  let directory = ''
  let served = false
  const { owner, root, host } = await fixture({
    headless: true,
    egressLookup: (hostname, _options, callback) =>
      callback(null, [{ address: hostname === 'metadata.example.test' ? '169.254.169.254' : '10.20.30.40', family: 4 }]),
    async pluginRegistryFetch(input, init) {
      return served ? serveGitHttp(directory, new URL(input), init) : new Response('', { status: 404 })
    },
  })
  directory = join(root, 'served')
  await mkdir(directory)
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', ...args], {
      cwd: directory,
      env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    })
  git('init', '-b', 'main')
  await writeBundle(join(directory, 'latch-plugin.json'), '1.0.0')
  git('add', 'latch-plugin.json')
  git('-c', 'user.name=Latch Test', '-c', 'user.email=latch@example.test', 'commit', '-m', 'first')
  const allowed = async () => (await owner.json<{ policy: { hostEgressAllow: string[] } }>('policy')).policy.hostEgressAllow
  const allowance = { label: '出站许可', value: '允许 Host 访问 git.lan.example.test:443（局域网或私网地址）' }

  // Unreadable: the confirmation lists the allowance, and the failed read leaves nothing allowed.
  const asked = host.presence.requests.length
  const failed = await owner.confirmed(`${routes}/find`, { body: { input: repository } })
  expect(failed.status).toBe(404)
  expect(host.presence.requests).toHaveLength(asked + 1)
  expect(host.presence.requests.at(-1)?.preview.lines).toContainEqual(allowance)
  expect(await allowed()).toEqual([])

  served = true
  // Shell reads must not add a lasting allowance or borrow a desktop confirmation.
  const shell = (step: string, body: object) => host.raw('unix', `api/cli/${routes}/${step}`, { method: 'POST', body })
  const found = (await (await shell('find', { input: repository })).json()) as PluginExternalFind
  expect(found.packages).toMatchObject([{ id: pluginId }])
  expect(await allowed()).toEqual([])
  await refusal(
    await owner.request(`${routes}/preview`, { body: { token: found.token, path: '' } }),
    409,
    'plugin-external-preview-expired',
  )
  const view = (await (await shell('preview', { token: found.token, path: '' })).json()) as PluginExternalPreview
  expect((await shell('stage', stageInput(view))).status).toBe(201)
  expect((await shell('find', { pluginId })).status).toBe(200)
  await refusal(await shell('find', { input: 'https://metadata.example.test/plugins.git' }), 403, 'egress-denied')
  expect(await allowed()).toEqual([])
  expect(host.presence.requests).toHaveLength(asked + 1)

  expect((await preview(owner, { input: repository })).source).toMatchObject({ kind: 'git', repository })
  expect(host.presence.requests.at(-1)?.preview.lines).toContainEqual(allowance)
  expect(await allowed()).toEqual(['git.lan.example.test:443'])
  // An already approved source can be refreshed during L3 without asking again.
  const l3 = vi
    .spyOn(host.host.security.presence, 'activeBlockingTasks')
    .mockResolvedValue([{ id: 'task-l3', title: 'Full Access Run', harnessId: 'claude' }])
  try {
    expect((await shell('find', { pluginId })).status).toBe(200)
  } finally {
    l3.mockRestore()
  }
  // Allowed now: the next confirmation is for the address alone.
  await preview(owner, { input: repository })
  expect(host.presence.requests.at(-1)?.preview.lines).not.toContainEqual(expect.objectContaining({ label: '出站许可' }))

  const metadata = host.presence.requests.length
  await refusal(
    await owner.request(`${routes}/find`, { body: { input: 'https://metadata.example.test/plugins.git' } }),
    403,
    'egress-denied',
  )
  expect(host.presence.requests).toHaveLength(metadata)
})

it('reads an SSH address with your ssh after a confirmation that says so, without the outbound policy', async () => {
  const address = 'git@git.example.test:team/plugins.git'
  const looked: string[] = []
  const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-ssh-')))
  cleanup.push(() => rm(root, { recursive: true, force: true }))
  const served = join(root, 'served')
  await mkdir(served)
  // A stand-in for ssh that counts its runs and serves the repository with Git's own upload-pack.
  const program = join(root, 'fake-ssh')
  const runs = join(root, 'ssh-runs')
  await writeFile(program, `#!/bin/sh\necho run >> '${runs}'\nunset GIT_DIR\nexec git upload-pack '${served}'\n`, { mode: 0o700 })
  const ran = async () => (await readFile(runs, 'utf8').catch(() => '')).split('\n').filter(Boolean).length
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', ...args], {
      cwd: served,
      env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    })
  git('init', '-b', 'main')
  await writeBundle(join(served, 'latch-plugin.json'), '1.0.0')
  git('add', 'latch-plugin.json')
  git('-c', 'user.name=Latch Test', '-c', 'user.email=latch@example.test', 'commit', '-m', 'first')

  const without = await fixture()
  const asked = without.host.presence.requests.length
  await refusal(await without.owner.request(`${routes}/find`, { body: { input: address } }), 503, 'plugin-external-ssh-missing')
  expect(without.host.presence.requests).toHaveLength(asked)

  const { owner, host } = await fixture({
    pluginGitSsh: { program, env: { PATH: process.env.PATH } },
    egressLookup: (hostname, _options, callback) => {
      looked.push(hostname)
      callback(Object.assign(new Error('no network in tests'), { code: 'ENOTFOUND' }), [])
    },
  })
  const viewed = await preview(owner, { input: address })
  expect(viewed.source).toMatchObject({ kind: 'git', repository: address, ref: 'HEAD' })
  expect(host.presence.requests.at(-1)?.preview.lines).toContainEqual({
    label: '读取方式',
    value: '用这台 Mac 上你的 ssh、SSH 密钥与 ~/.ssh/config，不经 Host 的出站策略',
  })
  expect((await stage(owner, stageInput(viewed))).package.external).toMatchObject({ source: viewed.source, version: '1.0.0' })
  await writeBundle(join(served, 'latch-plugin.json'), '1.1.0')
  git('add', 'latch-plugin.json')
  git('-c', 'user.name=Latch Test', '-c', 'user.email=latch@example.test', 'commit', '-m', 'update')
  // Your keys are used only for a device on this Mac: another admin device cannot make the Host check for an update.
  const remote = await host.enroll({ scopes: ['view', 'run', 'admin'] })
  const before = await ran()
  expect((await remote.request(`${routes}/find`, { body: { pluginId } })).status).toBe(403)
  expect(await ran()).toBe(before)
  const confirmations = host.presence.requests.length
  expect(await preview(owner, { pluginId })).toMatchObject({ source: { kind: 'git', repository: address }, updateAvailable: true })
  expect(await ran()).toBeGreaterThan(before)
  expect(host.presence.requests).toHaveLength(confirmations)
  expect(looked).toEqual([])
})

function apply(owner: TestDevice, record: PluginPackageDetail) {
  return owner.request(`plugin-packages/${record.id}/apply`, { body: { requestId: randomUUID(), revision: record.revision } })
}

it('only stages newer exact releases from the original source and preserves edits or a replacement installation', async () => {
  const { owner, root, file } = await fixture()
  await writeBundle(file, '1.0.0')
  const firstRequest = stageInput(await preview(owner, { input: file }))
  const first = (await stage(owner, firstRequest)).package
  await writeBundle(file, '1.0.0+different', 'Same precedence')
  const sameVersion = await preview(owner, { pluginId })
  expect(sameVersion.updateStatus).toBe('same-version-changed')
  await refusal(await owner.request(`${routes}/stage`, { body: stageInput(sameVersion) }), 409, 'plugin-external-version-conflict')

  const otherDir = join(root, 'other')
  await mkdir(otherDir)
  const other = join(otherDir, 'sample.latch-plugin.json')
  await writeBundle(other, '3.0.0')
  const otherSource = await preview(owner, { input: other })
  expect(otherSource.updateStatus).toBe('different-source')
  await refusal(await owner.request(`${routes}/stage`, { body: stageInput(otherSource) }), 409, 'plugin-external-source-mismatch')

  await writeBundle(file, '2.0.0')
  const update = await preview(owner, { pluginId })
  expect(update).toMatchObject({
    updateStatus: 'available',
    updateAvailable: true,
    installed: { revision: first.revision, modified: false },
  })
  const staged = (await stage(owner, stageInput(update))).package
  await writeBundle(file, '3.0.0')
  const stale = await preview(owner, { pluginId })
  const edited = (
    await owner.json<{ package: PluginPackageDetail }>(`plugin-packages/${pluginId}`, {
      method: 'PUT',
      body: { requestId: randomUUID(), baseRevision: staged.revision, bundle: bundle('2.0.0', 'Local edits') },
    })
  ).package
  expect(edited.review.source).toMatchObject({ kind: 'external', modified: true, version: '2.0.0' })
  await refusal(await owner.request(`${routes}/stage`, { body: stageInput(stale) }), 409, 'plugin-package-changed')
  const modified = await preview(owner, { pluginId })
  expect(modified).toMatchObject({ updateStatus: 'local-changes', installed: { revision: edited.revision, modified: true } })
  await refusal(await owner.request(`${routes}/stage`, { body: stageInput(modified) }), 409, 'plugin-external-local-changes')
  expect((await owner.json<{ package: PluginPackageDetail }>(`plugin-packages/${pluginId}`)).package.revision).toBe(edited.revision)

  await owner.json(`plugin-packages/${pluginId}`, { method: 'DELETE', body: { requestId: randomUUID(), baseRevision: edited.revision } })
  await owner.json('plugin-packages', { body: { requestId: randomUUID(), bundle: bundle('4.0.0') } })
  await refusal(await owner.request(`${routes}/stage`, { body: firstRequest }), 410, 'plugin-package-removed')
})

it('updates a catalog release whose content-addressed package filename changes', async () => {
  const { owner, root } = await fixture()
  const publish = async (version: string) => {
    const bytes = JSON.stringify(bundle(version))
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const file = `${pluginId}-${version}-${sha256.slice(0, 12)}.latch-plugin.json`
    await writeFile(join(root, file), bytes)
    await writeFile(
      join(root, 'latch.catalog.json'),
      JSON.stringify({
        formatVersion: 1,
        plugins: [{ id: pluginId, bundle: file, sha256, version }],
      }),
    )
    return file
  }
  const firstFile = await publish('1.0.0')
  const first = await preview(owner, { input: root })
  expect(first.entry.path).toBe(firstFile)
  const initial = (await stage(owner, stageInput(first))).package
  const nextFile = await publish('2.0.0')
  await rm(join(root, firstFile))
  const next = await preview(owner, { pluginId })
  expect(next).toMatchObject({ entry: { path: nextFile, version: '2.0.0' }, updateStatus: 'available' })
  const nextRecord = (await stage(owner, stageInput(next))).package
  expect(nextRecord).toMatchObject({
    external: { pluginId, path: nextFile, version: '2.0.0', source: { kind: 'local-folder', directory: root } },
    state: 'draft',
    review: { installId: initial.review.installId },
  })
})

it('reports plugin-external-missing-in-source when the original catalog or bundle no longer carries the plugin ID', async () => {
  const { owner, root, file } = await fixture()
  const otherId = 'other-plugin'
  const otherBundle = createPluginPackageTemplate('tool', otherId, 'Other Plugin')
  const writeCatalogEntry = async (id: string, data: PluginPackageBundle) => {
    const bytes = JSON.stringify(data)
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const name = `${id}.latch-plugin.json`
    await writeFile(join(root, name), bytes)
    return { id, bundle: name, sha256, version: data.manifest.version }
  }
  const sampleEntry = await writeCatalogEntry(pluginId, bundle('1.0.0'))
  const otherEntry = await writeCatalogEntry(otherId, otherBundle)
  await writeFile(join(root, 'latch.catalog.json'), JSON.stringify({ formatVersion: 1, plugins: [sampleEntry, otherEntry] }))
  const found = await owner.confirmedJson<PluginExternalFind>(`${routes}/find`, { body: { input: root } })
  const first = await owner.json<PluginExternalPreview>(`${routes}/preview`, {
    body: { token: found.token, path: sampleEntry.bundle },
  })
  await stage(owner, stageInput(first))

  // Removing the plugin from the original catalog directory reports missing-in-source rather than source-mismatch.
  await writeFile(join(root, 'latch.catalog.json'), JSON.stringify({ formatVersion: 1, plugins: [otherEntry] }))
  await refusal(await owner.request(`${routes}/find`, { body: { pluginId } }), 404, 'plugin-external-missing-in-source')

  // Replacing a local bundle file with a plugin carrying another ID also reports missing-in-source.
  await writeBundle(file, '1.0.0')
  const bundlePluginId = 'bundle-only'
  const bundleData = createPluginPackageTemplate('tool', bundlePluginId, 'Bundle Only')
  await writeFile(file, JSON.stringify(bundleData), { mode: 0o600 })
  const bundleFound = await owner.confirmedJson<PluginExternalFind>(`${routes}/find`, { body: { input: file } })
  const bundlePreview = await owner.json<PluginExternalPreview>(`${routes}/preview`, {
    body: { token: bundleFound.token, path: bundleFound.packages[0].path },
  })
  await stage(owner, stageInput(bundlePreview))
  await writeFile(file, JSON.stringify(otherBundle), { mode: 0o600 })
  await refusal(await owner.request(`${routes}/find`, { body: { pluginId: bundlePluginId } }), 404, 'plugin-external-missing-in-source')

  // Checking updates for a non-external plugin still reports plugin-external-source-mismatch.
  const localId = 'local-only'
  await owner.json('plugin-packages', {
    body: { requestId: randomUUID(), bundle: createPluginPackageTemplate('tool', localId, 'Local Only') },
  })
  await refusal(await owner.request(`${routes}/find`, { body: { pluginId: localId } }), 409, 'plugin-external-source-mismatch')
})

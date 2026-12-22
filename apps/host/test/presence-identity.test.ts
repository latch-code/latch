import { EventEmitter } from 'node:events'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AuditLog } from '../src/audit.ts'
import { PolicyStore, defaultPolicy, parsePolicyFile } from '../src/policy.ts'
import { presenceIdentity, RELEASE_TEAM } from '../src/presence-identity.ts'
import { createPresenceBackend, buildPreview, type ChildProcessLike, type ExecFileLike } from '../src/presence.ts'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const clean of cleanup.splice(0).reverse()) await clean()
})
const identity = presenceIdentity('ABCDE12345')
const official = presenceIdentity(RELEASE_TEAM)

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-identity-')))
  cleanup.push(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'dist/native'), { recursive: true })
  for (const name of ['latch-presence', 'latch-presence-launch'])
    await writeFile(join(root, 'dist/native', name), 'fixture', { mode: 0o700 })
  const audit = await AuditLog.open(join(root, 'audit'))
  let closing: Promise<void> | undefined
  const closeAudit = () => (closing ??= audit.close())
  cleanup.push(closeAudit)
  const policy = await PolicyStore.open({ dataDir: root, audit, platform: 'darwin' })
  return { root, audit, policy, closeAudit }
}

function pluginRequest() {
  return {
    ...buildPreview({
      hostId: 'a'.repeat(52),
      action: 'plugin.package.apply',
      requester: { listener: 'unix', remoteAddress: '本机' },
      subject: { form: 'plugin.package.apply-pages', slots: { plugin: '日程', capabilities: '读取会话' } },
      lines: [],
      warnings: [],
      now: Date.now(),
    }),
    requireBiometric: true,
    signal: new AbortController().signal,
  }
}

describe('a source checkout with an existing release pin', () => {
  it('verifies the installed pair for each plugin request and never spawns the local helper or changes trust', async () => {
    const source = await fixture()
    const app = await fixture()
    const { policy, audit } = source
    await policy.pinHelperIdentity(official.hash)
    const head = audit.head(),
      initial = policy.get()
    const execFile = vi.fn<ExecFileLike>().mockResolvedValue({ code: 0, stdout: '', stderr: '' })
    const children: Array<EventEmitter & { stdin: PassThrough; stdout: PassThrough }> = []
    const spawn = vi.fn(() => {
      const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill: vi.fn(() => true) })
      children.push(child)
      return child
    })
    const backend = createPresenceBackend({
      platform: 'darwin',
      policy,
      codeRoot: source.root,
      installedRoots: () => [join(app.root, 'missing'), app.root],
      execFile,
      spawn,
    })
    await expect(backend.availability()).resolves.toEqual({ status: 'available', backend: 'macos-helper', installedHelper: true })
    const request = pluginRequest()
    const pending = backend.confirm(request)
    await vi.waitFor(() => expect(children).toHaveLength(1))
    const pair = ['latch-presence', 'latch-presence-launch'].map(name => join(app.root, 'dist/native', name))
    expect(execFile.mock.calls.map(([, args]) => args[3])).toEqual([...pair, ...pair])
    expect(execFile.mock.calls.map(([, args]) => args[2])).toEqual(
      [official.requirement, official.launcherRequirement, official.requirement, official.launcherRequirement].map(rule => `-R=${rule}`),
    )
    expect(spawn).toHaveBeenCalledWith(pair[1], [], { env: {}, cwd: '/', stdio: ['pipe', 'pipe', 'ignore'] })
    const first = children[0]
    expect(JSON.parse(first.stdin.read().toString()).preview).toEqual(request.preview)
    first.stdout.write(
      JSON.stringify({ v: 1, result: 'approved', method: 'password', nonce: request.preview.nonce, previewHash: request.previewHash }),
    )
    first.emit('exit', 0, null)
    await expect(pending).resolves.toMatchObject({ result: 'approved', method: 'password' })

    const incompatible = backend.confirm(pluginRequest())
    await vi.waitFor(() => expect(children).toHaveLength(2))
    children[1].stdout.write('{"result":"error","error":"preview-invalid"}\n')
    children[1].emit('exit', 1, null)
    await expect(incompatible).resolves.toMatchObject({ result: 'error', failure: 'helper-incompatible' })
    execFile.mockImplementation(async (_, args) => ({ code: args[3] === pair[1] ? 1 : 0, stdout: '', stderr: '' }))
    await expect(backend.confirm(pluginRequest())).resolves.toMatchObject({ result: 'error' })
    expect(spawn).toHaveBeenCalledTimes(2)
    expect(policy.get()).toEqual(initial)
    expect(audit.head()).toEqual(head)
  })

  it.each(['no-audit', 'no-policy', 'different-audit', 'other-publisher'] as const)(
    'refuses %s before looking for an app',
    async caseName => {
      const { policy, audit, root } = await fixture()
      if (caseName !== 'no-audit') await policy.pinHelperIdentity(caseName === 'no-policy' ? official.hash : identity.hash)
      if (caseName !== 'other-publisher') {
        const presence =
          caseName === 'no-policy'
            ? { backend: 'macos-helper', mode: 'cdhash', helperCdhash: 'c'.repeat(40) }
            : { backend: 'macos-helper', mode: 'identity', helperCdhash: null, identityHash: official.hash }
        await writeFile(join(root, 'policy.json'), JSON.stringify({ ...policy.get(), presence }))
      }
      const reopened = await PolicyStore.open({ dataDir: root, audit, platform: 'darwin' })
      const installedRoots = vi.fn(() => [root]),
        execFile = vi.fn<ExecFileLike>(),
        spawn = vi.fn()
      const backend = createPresenceBackend({ platform: 'darwin', policy: reopened, codeRoot: root, installedRoots, execFile, spawn })
      const head = audit.head()
      await expect(backend.availability()).resolves.toMatchObject({ status: 'unavailable', reason: 'helper-signature' })
      await expect(backend.confirm(pluginRequest())).resolves.toMatchObject({ result: 'error' })
      expect(installedRoots).not.toHaveBeenCalled()
      expect(execFile).not.toHaveBeenCalled()
      expect(spawn).not.toHaveBeenCalled()
      expect(audit.head()).toEqual(head)
    },
  )

  it('never combines two incomplete pairs or follows a linked directory, and recovers after the application is repaired', async () => {
    const source = await fixture(),
      system = await fixture(),
      user = await fixture()
    await source.policy.pinHelperIdentity(official.hash)
    const linked = join(source.root, 'linked')
    await symlink(source.root, linked)
    await rm(join(system.root, 'dist/native/latch-presence-launch'))
    const helper = join(user.root, 'dist/native/latch-presence')
    await chmod(helper, 0o777)
    const execFile = vi.fn<ExecFileLike>().mockResolvedValue({ code: 0, stdout: '', stderr: '' })
    const changed = vi.fn()
    const backend = createPresenceBackend({
      platform: 'darwin',
      policy: source.policy,
      codeRoot: source.root,
      installedRoots: () => [linked, system.root, user.root],
      onAvailabilityChange: changed,
      execFile,
      spawn: vi.fn(),
    })
    await expect(backend.availability()).resolves.toMatchObject({ status: 'unavailable', reason: 'helper-signature' })
    expect(execFile).toHaveBeenCalledTimes(1)
    await chmod(helper, 0o600)
    await expect(backend.availability(true)).resolves.toMatchObject({ status: 'unavailable' })
    expect(changed).not.toHaveBeenCalled()
    await chmod(helper, 0o700)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6_000)
    try {
      // Ordinary status polling stays non-blocking and notifies open settings once verification finishes.
      await expect(backend.availability()).resolves.toMatchObject({ status: 'unavailable' })
      await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1))
      await expect(backend.availability()).resolves.toMatchObject({ status: 'available', installedHelper: true })
      await rm(helper)
      await expect(backend.confirm(pluginRequest())).resolves.toMatchObject({ result: 'error' })
      expect(changed).toHaveBeenCalledTimes(2)
    } finally {
      clock.mockRestore()
    }
  })
})

describe('release presence identity', () => {
  it('requires explicit migration from a pinned development component, audits first, and refuses a different publisher', async () => {
    const { policy, root, audit } = await fixture()
    await policy.pinHelperCdhash('a'.repeat(40))
    await expect(policy.pinHelperIdentity(identity.hash)).rejects.toMatchObject({ code: 'presence-repin-required' })
    await policy.pinHelperIdentity(identity.hash, true)
    expect(policy.get().presence).toEqual({ backend: 'macos-helper', mode: 'identity', helperCdhash: null, identityHash: identity.hash })
    expect(audit.latest(['presence.helper.identity-pinned'])).toMatchObject({
      stepup: 'offline',
      detail: { identityHash: identity.hash, migration: true },
    })
    expect(JSON.parse(await readFile(join(root, 'policy.json'), 'utf8')).presence.mode).toBe('identity')
    await expect(policy.pinHelperIdentity(presenceIdentity('OTHER12345').hash, true)).rejects.toMatchObject({
      code: 'presence-identity-changed',
    })
    await expect(policy.pinHelperCdhash('b'.repeat(40))).rejects.toMatchObject({ code: 'presence-identity-required' })
  })

  it('never repins automatically after an identity record is removed from policy', async () => {
    const { root, policy, audit } = await fixture()
    await policy.pinHelperIdentity(identity.hash)
    await writeFile(join(root, 'policy.json'), JSON.stringify(defaultPolicy('darwin')))
    const reopened = await PolicyStore.open({ dataDir: root, audit, platform: 'darwin' })
    await expect(reopened.pinHelperIdentity(identity.hash)).rejects.toMatchObject({ code: 'presence-repin-required' })
    await expect(reopened.pinHelperCdhash('b'.repeat(40))).rejects.toMatchObject({ code: 'presence-identity-required' })
    await expect(createPresenceBackend({ platform: 'darwin', codeRoot: root, policy: reopened }).availability()).resolves.toMatchObject({
      status: 'unavailable',
      reason: 'helper-signature',
    })
    expect(reopened.get().presence.mode).not.toBe('identity')
    await reopened.pinHelperIdentity(identity.hash, true)
    expect(reopened.get().presence).toMatchObject({ mode: 'identity', identityHash: identity.hash })
    expect(audit.latest(['presence.helper.identity-pinned'])).toMatchObject({ stepup: 'offline' })
  })

  it('remembers a legacy first offline CDHash repin after the policy file is lost and the audit is reopened', async () => {
    const { root, audit, policy, closeAudit } = await fixture()
    const actor = { listener: 'cli', via: 'cli' } as const
    const initial = policy.get()
    await policy.update({ ...initial, presence: { ...initial.presence, helperCdhash: 'c'.repeat(40) } }, actor, 'offline')
    expect(audit.lastOf('policy.changed')?.detail.fields).toEqual(['presence.helperCdhash'])
    expect(audit.lastOf('presence.helper.pinned')).toBeUndefined()
    await policy.update({ ...policy.get(), hostEgressAllow: ['example.test:443'] }, actor, 'offline')
    expect(audit.lastOf('policy.changed')?.detail.fields).toEqual(['hostEgressAllow'])

    const auditPath = join(root, 'audit/audit.jsonl')
    const original = await readFile(auditPath, 'utf8')
    await rm(join(root, 'policy.json'))
    const lost = await PolicyStore.open({ dataDir: root, audit, platform: 'darwin' })
    const rebuilt = await readFile(auditPath, 'utf8')
    expect(rebuilt.startsWith(original)).toBe(true)
    expect(audit.lastOf('policy.changed-outside')).toBeDefined()
    await expect(lost.pinHelperIdentity(identity.hash)).rejects.toMatchObject({ code: 'presence-repin-required' })
    await closeAudit()
    const reopenedAudit = await AuditLog.open(join(root, 'audit'))
    cleanup.push(() => reopenedAudit.close())
    const reopened = await PolicyStore.open({ dataDir: root, audit: reopenedAudit, platform: 'darwin' })
    await expect(reopened.pinHelperIdentity(identity.hash)).rejects.toMatchObject({ code: 'presence-repin-required' })
    await expect(reopened.pinHelperCdhash('d'.repeat(40))).rejects.toMatchObject({ code: 'presence-repin-required' })
    expect(await readFile(auditPath, 'utf8')).toBe(rebuilt)

    await reopened.pinHelperIdentity(identity.hash, true)
    expect(reopenedAudit.lastOf('presence.helper.identity-pinned')).toMatchObject({ stepup: 'offline' })
  })

  it('requires an offline repin when the policy has an identity and the audit has no previous pin', async () => {
    const { root, audit } = await fixture()
    const present = { backend: 'macos-helper', mode: 'identity', helperCdhash: null, identityHash: identity.hash }
    await writeFile(join(root, 'policy.json'), JSON.stringify({ ...defaultPolicy('darwin'), presence: present }))
    const reopened = await PolicyStore.open({ dataDir: root, audit, platform: 'darwin' })
    await expect(reopened.pinHelperIdentity(identity.hash)).rejects.toMatchObject({ code: 'presence-repin-required' })
    expect(reopened.get().presence).toEqual(present)
    expect(audit.latest(['presence.helper.identity-pinned'])).toBeUndefined()
    await expect(reopened.pinHelperCdhash('b'.repeat(40))).rejects.toMatchObject({ code: 'presence-identity-required' })

    await reopened.pinHelperIdentity(identity.hash, true)
    expect(audit.latest(['presence.helper.identity-pinned'])).toMatchObject({
      stepup: 'offline',
      detail: { identityHash: identity.hash, migration: true },
    })
    await expect(reopened.pinHelperIdentity(identity.hash)).resolves.toBeUndefined()
  })

  it('does not change trust when its audit fails', async () => {
    const { policy, audit } = await fixture()
    vi.spyOn(audit, 'append').mockRejectedValueOnce(new Error('disk full'))
    await expect(policy.pinHelperIdentity(identity.hash)).rejects.toThrow('disk full')
    expect(policy.get().presence.mode).not.toBe('identity')
  })

  it('rejects an identity rule supplied through policy and invalid mode combinations', () => {
    const base = defaultPolicy('darwin')
    for (const presence of [
      { ...base.presence, mode: 'identity' },
      { ...base.presence, identityHash: identity.hash },
      { ...base.presence, mode: 'identity', identityHash: identity.hash, teamId: identity.teamId },
      { ...base.presence, mode: 'identity', identityHash: identity.hash, helperCdhash: 'a'.repeat(40) },
    ])
      expect(parsePolicyFile({ ...base, presence }).success).toBe(false)
  })

  it('checks the helper and launcher against exact release requirements on every invocation before starting the launcher', async () => {
    const { root, policy } = await fixture()
    const execFile = vi.fn<ExecFileLike>().mockResolvedValue({ code: 0, stdout: '', stderr: '' })
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      kill: vi.fn(() => true),
    }) as ChildProcessLike
    const spawn = vi.fn(() => child)
    const backend = createPresenceBackend({ platform: 'darwin', codeRoot: root, policy, identity, execFile, spawn })
    await expect(backend.availability()).resolves.toMatchObject({ status: 'available' })
    expect(execFile.mock.calls.map(call => call[1][2])).toEqual([`-R=${identity.requirement}`, `-R=${identity.launcherRequirement}`])
    const preview = buildPreview({
      hostId: 'a'.repeat(52),
      action: 'device.enroll',
      requester: { listener: 'unix', remoteAddress: '本机' },
      subject: { form: 'device.enroll-named', slots: { device: '桌面' } },
      lines: [],
      warnings: [],
      now: Date.now(),
    })
    const pending = backend.confirm({ ...preview, requireBiometric: true, signal: new AbortController().signal })
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1))
    expect(execFile).toHaveBeenCalledTimes(4)
    expect(spawn).toHaveBeenCalledWith(join(root, 'dist/native/latch-presence-launch'), [], {
      env: {},
      cwd: '/',
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    child.stdout!.emit('data', Buffer.from('{"result":"cancelled"}\n'))
    ;(child as ChildProcessLike & EventEmitter).emit('exit', 0, null)
    await expect(pending).resolves.toEqual({ result: 'cancelled' })
    execFile.mockResolvedValue({ code: 1, stdout: '', stderr: '' })
    await expect(backend.confirm({ ...preview, requireBiometric: true, signal: new AbortController().signal })).resolves.toMatchObject({
      result: 'error',
    })
    expect(spawn).toHaveBeenCalledTimes(1)
  })
})

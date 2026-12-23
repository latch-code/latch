import { chmod, lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const sshControl = require('../src/ssh-control.cjs') as {
  SSH_CONTROL_CHANNELS: Record<string, string>
  buildPosixBrowseCommand(fence: string): string
  parsePosixBrowseOutput(stdout: string, fence: string, limit?: number): Record<string, unknown> | undefined
  latchRemoteCommand(args: string): string
  validateBrowseInput(raw: unknown): Record<string, unknown> | undefined
  validateAddProjectInput(raw: unknown): { paths: string[]; name?: string } | undefined
  validateAddProjectFoldersInput(raw: unknown): { projectId: string; paths: string[] } | undefined
  validateCloneInput(raw: unknown): { url: string; parent: string } | undefined
  validateProviderAddInput(raw: unknown): Record<string, unknown> | undefined
  validateProviderKeyInput(raw: unknown): Record<string, unknown> | undefined
  createSshControl(options?: {
    sshPath?: string
    env?: NodeJS.ProcessEnv
    requireIdentity?: (hostId: string) => boolean
    sharedMaster?: () => string
    authorized?: () => boolean
  }): {
    listHarnesses(input: Record<string, unknown>): Promise<Record<string, unknown>>
    listProviders(input: Record<string, unknown>): Promise<Record<string, unknown>>
    cloneProject(input: Record<string, unknown>): Promise<Record<string, unknown>>
    browse(input: Record<string, unknown>): Promise<Record<string, unknown>>
    addProject(input: Record<string, unknown>): Promise<Record<string, unknown>>
    addProvider(input: Record<string, unknown>): Promise<Record<string, unknown>>
    restartHost(input: Record<string, unknown>): Promise<Record<string, unknown>>
    startHost(input: Record<string, unknown>): Promise<Record<string, unknown>>
    close(hostId: string): Promise<void>
    closeAll(): Promise<void>
  }
  createSshControlHandlers(options: {
    senderOf: (event: unknown) => { kind: string; hostId?: string } | undefined
    gestureOf: (event: unknown) => boolean
    sshBinding: (hostId: string) => { sshTarget: string; managedKey?: boolean } | undefined
    control: Record<string, (...args: unknown[]) => Promise<unknown>>
    onMutated?: (hostId: string) => void
  }): Record<string, (event: unknown, ...args: unknown[]) => Promise<Record<string, unknown>>>
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'lt-sctl-test-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

describe('ssh-control input validation and POSIX fallback parser', () => {
  it('strictly validates browse, project, clone, and provider inputs', () => {
    expect(sshControl.validateBrowseInput({})).toEqual({})
    expect(sshControl.validateBrowseInput({ path: '~/work', showHidden: true, limit: 100 })).toEqual({
      path: '~/work',
      showHidden: true,
      limit: 100,
    })
    expect(sshControl.validateBrowseInput({ path: 'bad\npath' })).toBeUndefined()
    expect(sshControl.validateBrowseInput({ extra: 1 })).toBeUndefined()
    expect(sshControl.validateBrowseInput({ limit: 9999 })).toBeUndefined()

    expect(sshControl.validateAddProjectInput({ paths: ['/data/repo'], name: 'Repo' })).toEqual({
      paths: ['/data/repo'],
      name: 'Repo',
    })
    // Relative paths, empty lists, control chars and >8 folders are refused
    expect(sshControl.validateAddProjectInput({ paths: ['relative/path'] })).toBeUndefined()
    expect(sshControl.validateAddProjectInput({ paths: [] })).toBeUndefined()
    expect(sshControl.validateAddProjectInput({ paths: ['/a', '/b', '/c', '/d', '/e', '/f', '/g', '/h', '/i'] })).toBeUndefined()
    expect(sshControl.validateAddProjectInput({ paths: ['/data/repo'], name: 'bad\u202ename' })).toBeUndefined()

    expect(sshControl.validateAddProjectFoldersInput({ projectId: 'default', paths: ['/data/a'] })).toBeUndefined()
    expect(sshControl.validateAddProjectFoldersInput({ projectId: 'repo_1', paths: ['/data/a'] })).toEqual({
      projectId: 'repo_1',
      paths: ['/data/a'],
    })

    expect(sshControl.validateCloneInput({ url: 'https://example.com/a/b.git', parent: '/home/dev' })).toEqual({
      url: 'https://example.com/a/b.git',
      parent: '/home/dev',
    })
    expect(sshControl.validateCloneInput({ url: 'https://a.com/x; rm -rf /', parent: '/home/dev' })).toBeUndefined()
    expect(sshControl.validateCloneInput({ url: 'https://a.com/x', parent: 'relative' })).toBeUndefined()

    expect(
      sshControl.validateProviderAddInput({
        name: 'OpenAI',
        kind: 'openai-responses',
        baseURL: 'https://api.openai.com/v1',
        apiKey: 'sk-valid-key',
        models: ['gpt-4.1'],
      }),
    ).toMatchObject({ name: 'OpenAI', kind: 'openai-responses' })
    expect(
      sshControl.validateProviderAddInput({
        name: 'Bad',
        kind: 'gemini',
        baseURL: 'https://api.openai.com/v1',
      }),
    ).toBeUndefined()
    expect(sshControl.validateProviderKeyInput({ id: 'p1', apiKey: 'sk-1\n2' })).toBeUndefined()
  })

  it('strips remote login banners using the random fence and parses POSIX browse entries cleanly', () => {
    const fence = 'LATCH_BROWSE_deadbeef'
    const stdout = [
      'Welcome to Ubuntu 24.04 LTS!',
      'Last login: Fri Dec 18 00:00:00 2026',
      fence,
      'HOME:/home/dev',
      'PWD:/home/dev/code',
      'E:D:1:my-repo',
      'E:L:0:linked-dir',
      'E:D:0:bad/slash',
      'E:D:0:alpha',
    ].join('\n')

    const parsed = sshControl.parsePosixBrowseOutput(stdout, fence, 100)
    expect(parsed).toEqual({
      path: '/home/dev/code',
      parent: '/home/dev',
      home: '/home/dev',
      roots: [
        { label: '~', path: '/home/dev' },
        { label: '/', path: '/' },
      ],
      entries: [
        { name: 'alpha', path: '/home/dev/code/alpha', kind: 'dir' },
        { name: 'linked-dir', path: '/home/dev/code/linked-dir', kind: 'symlink-dir' },
        { name: 'my-repo', path: '/home/dev/code/my-repo', kind: 'dir', isGitRepo: true },
      ],
      source: 'posix-fallback',
    })
  })
})

describe('createSshControl execution, stdin-only secrets, ControlMaster reuse, and fallback', () => {
  it('checks the Host without a body and sends a key only through that still-authorized master', async () => {
    const root = await tempDir()
    const socket = join(root, 'm')
    const server = createServer()
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(socket, resolve))
    cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())))
    const sshPath = join(root, 'ssh')
    const id = 'a'.repeat(52)
    const marker = join(root, 'sent')
    const script = (hostId: string) =>
      writeFile(
        sshPath,
        `#!/bin/sh
case "$*" in
  *"status --json --expect-host=${id}"*)
    [ "$(wc -c)" -eq 0 ] || exit 1
    echo '{"status":"running","hostId":"${hostId}","loopbackPort":4317}'
    ;;
  *"ControlMaster=no"*"ProxyCommand=/usr/bin/false"*"provider add"*)
    [ "$(wc -c)" -gt 0 ] || exit 1
    touch "$(dirname "$0")/sent"
    echo 'do not reflect this diagnostic' >&2
    exit 1
    ;;
  *) exit 2 ;;
esac
`,
        { mode: 0o700 },
      )
    let allowed = true
    const control = sshControl.createSshControl({
      sshPath,
      sharedMaster: () => socket,
      requireIdentity: () => true,
      authorized: () => allowed,
    })
    cleanups.push(() => control.closeAll())
    const input = { hostId: id, sshTarget: 'test', provider: { apiKey: 'fixture-value' } }
    await script('b'.repeat(52))
    expect(await control.addProvider(input)).toMatchObject({ ok: false, error: 'wrong-host' })
    await expect(lstat(marker)).rejects.toMatchObject({ code: 'ENOENT' })
    await script(id)
    allowed = false
    expect(await control.addProvider(input)).toMatchObject({ ok: false, error: 'forbidden' })
    await expect(lstat(marker)).rejects.toMatchObject({ code: 'ENOENT' })
    allowed = true
    const failed = await control.addProvider(input)
    expect(failed).toMatchObject({ ok: false, error: 'remote-command-failed' })
    expect(JSON.stringify(failed)).not.toContain('diagnostic')
    expect((await lstat(marker)).isFile()).toBe(true)
  })

  it('adapts actual CLI lists and project results, rejects malformed responses and never echoes provider secrets', async () => {
    const root = await tempDir()
    const fake = join(root, 'test-ssh')
    const hostId = 'a'.repeat(52)
    const provider = {
      id: 'local',
      name: 'Local',
      kind: 'openai-compatible',
      baseURL: 'https://example.invalid/v1',
      models: [],
      enabled: true,
      hasKey: true,
      originConfirmed: true,
    }
    const harness = { id: 'claude', name: 'Claude', status: 'missing', enabled: false, saved: false }
    const workspace = { id: 'alpha', name: 'Alpha', path: '/work/alpha' }
    await writeFile(
      fake,
      `#!/bin/sh
case "$*" in *"--expect-host=${hostId}"*) ;; *) exit 42 ;; esac
case "$*" in
  *"harness list --recheck"*) echo '{"bad":"shape"}' ;;
  *"harness list"*) echo '${JSON.stringify([harness])}' ;;
  *"provider list"*) echo '${JSON.stringify([{ ...provider, apiKey: 'must-be-removed' }])}' ;;
  *"project add"*) echo '${JSON.stringify({ workspace, refused: [] })}' ;;
  *"project clone"*) echo '{"clone":{"status":"done","workspaceId":"alpha"}}' ;;
  *"fs browse"*) echo 'SSH 目标与已配对的 Host 不符。' >&2; exit 1 ;;
  *) exit 43 ;;
esac
`,
      { mode: 0o700 },
    )
    const control = sshControl.createSshControl({ sshPath: fake, requireIdentity: () => true })
    cleanups.push(() => control.closeAll())
    const input = { hostId, sshTarget: 'test' }
    expect(await control.listHarnesses(input)).toEqual({ ok: true, data: { harnesses: [harness] } })
    expect(await control.listProviders(input)).toEqual({ ok: true, data: { providers: [provider] } })
    expect(await control.listHarnesses({ ...input, recheck: true })).toMatchObject({ ok: false, error: 'invalid-response' })
    expect(await control.addProject({ ...input, paths: ['/work/alpha'] })).toEqual({ ok: true, data: { workspace, refused: [] } })
    expect(await control.cloneProject({ ...input, url: 'https://example.invalid/a', parent: '/work' })).toMatchObject({
      ok: true,
      data: { workspace: { id: 'alpha' } },
    })
    expect(await control.browse(input)).toMatchObject({ ok: false, error: 'wrong-host' })
  })
  it('passes all user parameters and secrets over stdin JSON (never argv/env) and reuses ControlPath per host', async () => {
    const dir = await tempDir()
    const logFile = join(dir, 'ssh-invocations.jsonl')
    const fakeSsh = join(dir, 'fake-ssh.mjs')
    await writeFile(
      fakeSsh,
      `#!${process.execPath}
import { appendFileSync, readFileSync } from 'node:fs'
const stdin = readFileSync(0, 'utf8')
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args, stdin, envKeys: Object.keys(process.env) }) + '\\n')
const cmd = args.at(-1) ?? ''
if (cmd.includes('fs browse')) {
  process.stdout.write(JSON.stringify({
    path: '/home/dev/work',
    parent: '/home/dev',
    home: '/home/dev',
    roots: [{ label: '~', path: '/home/dev' }],
    entries: [{ name: 'app', path: '/home/dev/work/app', kind: 'dir', isGitRepo: true }],
    source: 'latch',
  }))
} else if (cmd.includes('provider add')) {
  process.stdout.write(JSON.stringify({ provider: { id: 'p1', name: 'OpenAI', kind: 'openai-responses', baseURL: 'https://api.openai.com/v1', models: [], enabled: true, hasKey: true, originConfirmed: true } }))
} else {
  process.stdout.write(JSON.stringify({ ok: true }))
}
`,
      { mode: 0o755 },
    )
    await chmod(fakeSsh, 0o755)

    const control = sshControl.createSshControl({ sshPath: fakeSsh })
    cleanups.push(() => control.closeAll())

    const hostId = 'a'.repeat(52)
    const browseRes = await control.browse({
      hostId,
      sshTarget: 'dev@box.internal',
      path: '/home/dev/work/$(touch /tmp/pwned)',
    })
    expect(browseRes.ok).toBe(true)

    const secret = 'sk-super-secret-stdin-only-token'
    const provRes = await control.addProvider({
      hostId,
      sshTarget: 'dev@box.internal',
      provider: {
        name: 'OpenAI',
        kind: 'openai-responses',
        baseURL: 'https://api.openai.com/v1',
        apiKey: secret,
        models: ['gpt-4.1'],
      },
    })
    expect(provRes.ok).toBe(true)

    const records = (await readFile(logFile, 'utf8'))
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as { args: string[]; stdin: string; envKeys: string[] })
    expect(records).toHaveLength(2)

    // Neither user paths nor API keys ever appear in ssh argv!
    expect(records[0]!.args.join(' ')).not.toContain('touch /tmp/pwned')
    expect(JSON.parse(records[0]!.stdin)).toEqual({ path: '/home/dev/work/$(touch /tmp/pwned)' })
    expect(records[1]!.args.join(' ')).not.toContain(secret)
    expect(JSON.parse(records[1]!.stdin).apiKey).toBe(secret)

    // Both calls shared the same 0700 ControlMaster ControlPath directory.
    const cp1 = records[0]!.args.find(arg => arg.startsWith('ControlPath='))
    const cp2 = records[1]!.args.find(arg => arg.startsWith('ControlPath='))
    expect(cp1).toBeTruthy()
    expect(cp1).toBe(cp2)

    const masterDir = cp1!.slice('ControlPath='.length).replace(/\/m$/u, '')
    expect((await lstat(masterDir)).mode & 0o777).toBe(0o700)
    await control.close(hostId)
    await expect(lstat(masterDir)).rejects.toThrow()
  })

  it('transparently falls back to fenced POSIX directory listing when remote Host predates latch fs browse', async () => {
    const dir = await tempDir()
    const fakeSsh = join(dir, 'fake-old-ssh.mjs')
    await writeFile(
      fakeSsh,
      `#!${process.execPath}
const args = process.argv.slice(2)
const cmd = args.at(-1) ?? ''
if (cmd.includes('fs browse')) {
  process.stderr.write('unknown command: fs\\n')
  process.exit(1)
}
const match = /LATCH_BROWSE_[0-9a-f]+/u.exec(cmd)
const fence = match ? match[0] : ''
process.stdout.write('Banner line\\n' + fence + '\\nHOME:/home/dev\\nPWD:/home/dev\\nE:D:1:legacy-repo\\n')
`,
      { mode: 0o755 },
    )
    await chmod(fakeSsh, 0o755)

    const control = sshControl.createSshControl({ sshPath: fakeSsh })
    cleanups.push(() => control.closeAll())

    const res = await control.browse({ hostId: 'b'.repeat(52), sshTarget: 'dev@old-box' })
    expect(res).toMatchObject({
      ok: true,
      data: {
        path: '/home/dev',
        source: 'posix-fallback',
        entries: [{ name: 'legacy-repo', path: '/home/dev/legacy-repo', kind: 'dir', isGitRepo: true }],
      },
    })
  })
})

describe('createSshControlHandlers authorization and gesture enforcement', () => {
  it('enforces explicit hostId for Mac unified shell, remote sender binding, and user gesture on mutations', async () => {
    const browse = vi.fn(async () => ({ ok: true, data: { path: '/', entries: [], roots: [], home: '/', parent: null, source: 'latch' } }))
    const addProject = vi.fn(async () => ({
      ok: true,
      data: { workspace: { id: 'p1', name: 'Repo', path: '/repo' }, added: [], refused: [] },
    }))
    const doctor = vi.fn(async () => ({ ok: true, data: { version: '0.1.1', issues: [] } }))
    const logs = vi.fn(async () => ({ ok: true, data: { lines: ['ok'], truncated: false } }))
    const onMutated = vi.fn()
    let sender: { kind: string; hostId?: string } | undefined = { kind: 'full' }
    let hasGesture = false
    const sshHostId = 'c'.repeat(52)
    const httpsHostId = 'd'.repeat(52)

    const handlers = sshControl.createSshControlHandlers({
      senderOf: () => sender,
      gestureOf: () => hasGesture,
      sshBinding: hostId => (hostId === sshHostId ? { sshTarget: 'dev@ssh-box', managedKey: true } : undefined),
      control: { browse, addProject, doctor, logs },
      onMutated,
    })

    // Local Mac ('full') sender must supply an explicit valid hostId
    expect(await handlers[sshControl.SSH_CONTROL_CHANNELS.browse]!({}, {})).toMatchObject({ ok: false, error: 'invalid-input' })
    // Unbound / HTTPS hostId from Mac is forbidden
    expect(await handlers[sshControl.SSH_CONTROL_CHANNELS.browse]!({}, httpsHostId, {})).toMatchObject({ ok: false, error: 'forbidden' })
    // Bound SSH hostId from Mac unified shell can read, doctor, and logs without gesture
    expect(await handlers[sshControl.SSH_CONTROL_CHANNELS.browse]!({}, sshHostId, { path: '~' })).toMatchObject({ ok: true })
    expect(await handlers[sshControl.SSH_CONTROL_CHANNELS.doctor]!({}, sshHostId)).toMatchObject({ ok: true })
    expect(await handlers[sshControl.SSH_CONTROL_CHANNELS.logs]!({}, sshHostId, 50)).toMatchObject({ ok: true })
    expect(await handlers[sshControl.SSH_CONTROL_CHANNELS.logs]!({}, sshHostId, 999)).toMatchObject({ ok: false, error: 'invalid-input' })
    // Write from Mac without gesture is refused, with gesture succeeds
    hasGesture = false
    expect(await handlers[sshControl.SSH_CONTROL_CHANNELS.addProject]!({}, sshHostId, { paths: ['/repo'] })).toMatchObject({
      ok: false,
      error: 'gesture-required',
    })
    hasGesture = true
    expect(await handlers[sshControl.SSH_CONTROL_CHANNELS.addProject]!({}, sshHostId, { paths: ['/repo'] })).toMatchObject({ ok: true })
    expect(onMutated).toHaveBeenCalledWith(sshHostId)

    // Non-SSH (HTTPS) remote host is forbidden
    sender = { kind: 'remote', hostId: httpsHostId }
    expect(await handlers[sshControl.SSH_CONTROL_CHANNELS.browse]!({}, {})).toMatchObject({ ok: false, error: 'forbidden' })

    // SSH remote host window can still read without gesture and write with gesture
    sender = { kind: 'remote', hostId: sshHostId }
    expect(await handlers[sshControl.SSH_CONTROL_CHANNELS.browse]!({}, { path: '~' })).toMatchObject({ ok: true })
    expect(browse).toHaveBeenCalledTimes(2)

    hasGesture = false
    expect(await handlers[sshControl.SSH_CONTROL_CHANNELS.addProject]!({}, { paths: ['/repo'] })).toMatchObject({
      ok: false,
      error: 'gesture-required',
    })
    expect(addProject).toHaveBeenCalledTimes(1)

    hasGesture = true
    expect(await handlers[sshControl.SSH_CONTROL_CHANNELS.addProject]!({}, { paths: ['/repo'] })).toMatchObject({ ok: true })
    expect(addProject).toHaveBeenCalledTimes(2)
  })
})

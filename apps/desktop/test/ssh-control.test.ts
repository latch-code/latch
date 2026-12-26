import { chmod, lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { HOST_API_VERSION } from '@latch-code/protocol'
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
    adminRequest(input: Record<string, unknown>): Promise<{
      ok: boolean
      status: number
      headers?: Record<string, string | string[] | undefined>
      body?: Buffer
      error?: string
      message?: string
    }>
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

const sshPluginAdmin = require('../src/ssh-plugin-admin.cjs') as {
  classifySshPluginAdminRoute(
    method: string,
    pathname: string,
  ):
    | {
        cliPath: string
        isRead: boolean
        mutatesHost: boolean
        requiresGesture: boolean
        bodyLimit: number
        timeoutMs: number
      }
    | undefined
  createSshPluginAdminHandler(options: {
    sshBinding: (hostId: string) => { sshTarget: string; managedKey?: boolean } | undefined
    control: {
      adminRequest(input: Record<string, unknown>): Promise<{
        ok: boolean
        status: number
        headers?: Record<string, string | string[] | undefined>
        body?: Buffer
        error?: string
        message?: string
      }>
    }
    onMutated?: (hostId: string) => void
    localRequest?: (method: string, path: string, body?: unknown) => Promise<{ status: number; json?: Record<string, unknown> }>
  }): (input: {
    hostId: string
    request: Request
    hasGesture: () => boolean
    current: () => boolean
    origin: string
    deviceId?: string
    prepareAutoReply?: (body: Buffer) => Promise<Response>
  }) => Promise<Response | undefined>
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

describe('SSH host.sock plugin admin bridge and Mac-assisted offline catalog fallback', () => {
  const paired = 'dev_' + 'p'.repeat(22)
  it('classifies plugin management and Format-2 plugin settings routes while leaving data-plane routes untouched', () => {
    expect(sshPluginAdmin.classifySshPluginAdminRoute('GET', '/link/api/snapshot')).toBeUndefined()
    expect(
      sshPluginAdmin.classifySshPluginAdminRoute('GET', '/link/api/app-modules/lark/settings/' + 'a'.repeat(64) + '.js'),
    ).toBeUndefined()
    expect(sshPluginAdmin.classifySshPluginAdminRoute('GET', '/link/api/apps/lark/data')).toBeUndefined()
    expect(sshPluginAdmin.classifySshPluginAdminRoute('GET', '/link/api/apps/lark/diagnostics')).toBeUndefined()
    expect(sshPluginAdmin.classifySshPluginAdminRoute('PUT', '/link/api/plugin-packages/demo/dev')).toBeUndefined()
    for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
      expect(sshPluginAdmin.classifySshPluginAdminRoute(method, '/link/api/plugin-packages/import')).toBeUndefined()
      expect(sshPluginAdmin.classifySshPluginAdminRoute(method, '/link/api/plugin-packages/session-draft')).toBeUndefined()
    }

    expect(sshPluginAdmin.classifySshPluginAdminRoute('GET', '/link/api/plugin-packages')).toMatchObject({
      cliPath: '/link/api/cli/ssh/plugin-packages',
      isRead: true,
      requiresGesture: false,
    })
    expect(sshPluginAdmin.classifySshPluginAdminRoute('POST', '/link/api/plugin-packages/catalog/stage')).toMatchObject({
      cliPath: '/link/api/cli/ssh/plugin-packages/catalog/stage',
      isRead: false,
      requiresGesture: true,
    })
    expect(sshPluginAdmin.classifySshPluginAdminRoute('POST', '/link/api/plugin-packages/lark/build')).toMatchObject({
      cliPath: '/link/api/cli/ssh/plugin-packages/lark/build',
      isRead: false,
      requiresGesture: false,
    })
    expect(sshPluginAdmin.classifySshPluginAdminRoute('POST', '/link/api/plugin-packages/lark/apply')).toMatchObject({
      cliPath: '/link/api/cli/ssh/plugin-packages/lark/apply',
      isRead: false,
      requiresGesture: true,
    })
    expect(sshPluginAdmin.classifySshPluginAdminRoute('PUT', '/link/api/plugins/lark/settings')).toMatchObject({
      cliPath: '/link/api/cli/ssh/plugins/lark/settings',
      isRead: false,
      requiresGesture: true,
    })
    expect(sshPluginAdmin.classifySshPluginAdminRoute('GET', '/link/api/apps/lark/pages/settings/settings')).toBeUndefined()
    expect(sshPluginAdmin.classifySshPluginAdminRoute('POST', '/link/api/apps/lark/pages/settings/methods/status')).toBeUndefined()
    expect(sshPluginAdmin.classifySshPluginAdminRoute('POST', '/link/api/ssh-plugin-settings/lark/pages/settings/login')).toBeUndefined()
    expect(sshPluginAdmin.classifySshPluginAdminRoute('POST', '/link/api/plugin-packages/demo/dev')).toBeUndefined()
    expect(sshPluginAdmin.classifySshPluginAdminRoute('GET', '/link/api/ssh-plugin-settings/lark/pages/settings/settings')).toMatchObject({
      cliPath: '/link/api/cli/ssh/apps/lark/pages/settings/settings',
      isRead: true,
      requiresGesture: false,
    })
    expect(
      sshPluginAdmin.classifySshPluginAdminRoute('POST', '/link/api/ssh-plugin-settings/lark/pages/settings/methods/status'),
    ).toMatchObject({
      cliPath: '/link/api/cli/ssh/apps/lark/pages/settings/methods/status',
      isRead: false,
      requiresGesture: false,
    })
  })

  it('tunnels over host.sock with stdio relay fallback when -O forward fails, checks hostId, and translates 401 to 409 outdated', async () => {
    const root = await tempDir()
    const hostId = 'e'.repeat(52)
    const remoteSock = join(root, 'remote-host.sock')
    let deviceBoundPlugins = true
    let legacy401 = false
    let identity = hostId
    let version = HOST_API_VERSION
    let authorize = true
    const cancel = new AbortController()
    const requests: string[] = []
    const bindings: unknown[] = []
    const remoteServer = createHttpServer((req, res) => {
      if (req.url === '/link/api/health') {
        cancel.abort()
        if (deviceBoundPlugins) res.setHeader('x-latch-ssh-plugins', '1')
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, hostId: identity, apiVersion: version }))
        return
      }
      requests.push(req.url!)
      bindings.push([req.headers['x-latch-ssh-device-id'], req.headers['x-latch-ssh-gesture']])
      if (legacy401 && req.url?.startsWith('/link/api/cli/ssh/')) {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'unauthorized', message: '需要设备凭据' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ packages: [{ id: 'lark' }], url: req.url }))
    })
    await new Promise<void>((resolve, reject) => remoteServer.once('error', reject).listen(remoteSock, resolve))
    cleanups.push(() => new Promise<void>(resolve => remoteServer.close(() => resolve())))

    // Fake `ssh` where `-O forward` fails (simulating `StreamLocalForwarding no`) and stdio exec connects directly to `remoteSock`.
    const sshPath = join(root, 'ssh')
    await writeFile(join(root, 'latch'), '#!/bin/sh\nexit 1\n', { mode: 0o700 })
    await writeFile(
      sshPath,
      `#!/bin/sh
case "$*" in
  *"-O check"*)
    exit 0
    ;;
  *"-O forward"*)
    echo "StreamLocalForwarding disabled" >&2
    exit 255
    ;;
  *"status --json"*)
    printf '{"status":"running","hostId":"${hostId}","socketPath":"${remoteSock}"}\\n'
    exit 0
    ;;
  *"net.connect"*)
    # Run the production sh -c command, including PATH discovery and the actual Node relay.
    for cmd do :; done
    PATH="${root}:${dirname(process.execPath)}:/usr/bin:/bin" exec /bin/sh -c "$cmd"
    ;;
esac
exit 0
`,
      { mode: 0o700 },
    )
    await chmod(sshPath, 0o700)

    const masterSock = join(root, 'm')
    const masterDummy = createServer()
    await new Promise<void>((resolve, reject) => masterDummy.once('error', reject).listen(masterSock, resolve))
    cleanups.push(() => new Promise<void>(resolve => masterDummy.close(() => resolve())))

    const control = sshControl.createSshControl({
      sshPath,
      sharedMaster: () => masterSock,
      authorized: () => authorize,
    })
    cleanups.push(() => control.closeAll())

    const write = {
      hostId,
      deviceId: paired,
      sshTarget: 'dev@linux-box',
      method: 'POST',
      path: '/link/api/cli/ssh/plugin-packages/demo/apply',
    }
    expect(await control.adminRequest({ ...write, deviceId: undefined })).toMatchObject({ status: 403 })
    expect(await control.adminRequest({ ...write, path: '/link/api/cli/plugin-packages/demo/apply' })).toMatchObject({ status: 403 })
    expect(await control.adminRequest({ ...write, signal: cancel.signal })).toMatchObject({ status: 499, error: 'aborted' })
    expect(requests).toEqual([])
    authorize = false
    expect(await control.adminRequest(write)).toMatchObject({ status: 403 })
    authorize = true
    expect(await control.adminRequest({ ...write, current: () => false })).toMatchObject({ status: 403 })
    expect(requests).toEqual([])

    const res1 = await control.adminRequest({
      hostId,
      deviceId: paired,
      sshTarget: 'dev@linux-box',
      method: 'GET',
      path: '/link/api/cli/ssh/plugin-packages?fresh=1',
    })
    expect(res1.ok).toBe(true)
    expect(res1.status).toBe(200)
    expect(JSON.parse(res1.body!.toString('utf8'))).toEqual({
      packages: [{ id: 'lark' }],
      url: '/link/api/cli/ssh/plugin-packages?fresh=1',
    })
    expect(bindings).toEqual([[paired, undefined]])
    await control.adminRequest({ ...write, path: '/link/api/cli/ssh/apps/demo/pages/options/methods/test', methodGesture: true })
    expect(bindings.at(-1)).toEqual([paired, '1'])

    // Simulate an outdated remote Host returning 401 on `/link/api/cli/ssh/*`: translated cleanly to 409 outdated.
    legacy401 = true
    const outdatedRes = await control.adminRequest({
      hostId,
      deviceId: paired,
      sshTarget: 'dev@linux-box',
      method: 'GET',
      path: '/link/api/cli/ssh/plugin-packages',
    })
    expect(outdatedRes).toMatchObject({ ok: false, status: 409, error: 'outdated' })
    const sent = [...requests]
    await control.close(hostId)
    deviceBoundPlugins = false
    expect(await control.adminRequest(write)).toMatchObject({ status: 409, error: 'outdated' })
    expect(requests).toEqual(sent)
    await control.close(hostId)
    deviceBoundPlugins = true
    identity = 'x'.repeat(52)
    expect(await control.adminRequest(write)).toMatchObject({ status: 502 })
    identity = hostId
    version = HOST_API_VERSION + 1
    expect(await control.adminRequest(write)).toMatchObject({ status: 502 })
    expect(requests).toEqual(sent)
  })

  const hostId = 'f'.repeat(52)
  const origin = 'latch://app'
  const rev = '1'.repeat(64)
  const commit = 'a'.repeat(40)
  const entry = { id: 'lark', version: '1.2.0', revision: rev, commit }
  const bundle = { manifest: { id: entry.id, version: entry.version }, files: [{ path: 'SKILL.md', content: '# Lark' }] }
  const review = { revision: rev, source: { kind: 'catalog', version: entry.version, commit } }
  const installed = { id: 'lark', installId: 'i'.repeat(22), revision: '2'.repeat(64) }
  const update = { installId: installed.installId, baseRevision: installed.revision }
  const stage = { pluginId: 'lark', requestId: '00000000-0000-4000-8000-000000000002', revision: rev, update }
  const reply = (status: number, json: unknown) => ({
    ok: true,
    status,
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify(json)),
  })

  function fixture() {
    let valid = true
    const localRequest = vi.fn(async (_method: string, path: string): Promise<{ status: number; json?: Record<string, unknown> }> => {
      if (path === '/link/api/plugin-catalog') return { status: 200, json: { plugins: [{ id: entry.id }] } }
      if (path.endsWith('/check')) return { status: 200, json: { plugins: [{ ...entry, updateStatus: 'current' }] } }
      if (path.endsWith('/preview')) return { status: 200, json: { bundle, review } }
      return { status: 404 }
    })
    const adminRequest = vi.fn(async (input: Record<string, unknown>) => {
      const path = String(input.path)
      const data = input.body ? JSON.parse((input.body as Buffer).toString()) : undefined
      if (path === '/link/api/cli/ssh/plugin-catalog') return reply(200, { plugins: [] })
      const failure = { status: 502, code: 'plugin-external-github-unreachable' }
      if (path.endsWith('/catalog/check')) {
        if (!data.offlineCatalog) return reply(200, { plugins: [], failure })
        expect(data.offlineCatalog).toEqual([entry])
        return reply(200, { plugins: [{ id: entry.id, updateStatus: 'available' }] })
      }
      if (path.endsWith('/catalog/preview')) {
        if (!data.offlineCatalog) return reply(502, { error: failure.code })
        expect(data.offlineCatalog).toEqual({ bundle, commit })
        return reply(200, {
          bundle,
          review: { ...review, installId: installed.installId },
          installed,
          updateStatus: 'available',
          updateAvailable: true,
        })
      }
      if (path.endsWith('/catalog/stage')) {
        if (!data.offlineCatalog) return reply(409, { error: 'plugin-package-changed' })
        expect(data).toEqual({ ...stage, offlineCatalog: { bundle, commit } })
        return reply(201, { package: { id: entry.id, revision: rev } })
      }
      return reply(200, { applied: true })
    })
    const onMutated = vi.fn()
    const handle = sshPluginAdmin.createSshPluginAdminHandler({
      sshBinding: id => (id === hostId ? { sshTarget: 'dev@airgapped-linux' } : undefined),
      localRequest,
      control: { adminRequest },
      onMutated,
    })
    const call = (path: string, data?: unknown, hasGesture = () => false, from = origin) =>
      handle({
        hostId,
        origin,
        deviceId: paired,
        current: () => valid,
        hasGesture,
        request: new Request(`latch://h-${hostId}/link/api/${path}`, {
          method: data === undefined ? 'GET' : 'POST',
          headers: {
            'content-type': 'application/json',
            origin: from,
            'x-latch-ssh-gesture': '1',
            'x-latch-ssh-device-id': 'dev_' + 'x'.repeat(22),
          },
          body: JSON.stringify(data),
        }),
      })
    return {
      call,
      adminRequest,
      localRequest,
      onMutated,
      revoke: () => {
        valid = false
      },
    }
  }

  it('rejects other origins, lost authority, forged offline archives and catalog entries before SSH', async () => {
    const { call, adminRequest, revoke } = fixture()
    for (const from of ['null', 'latch://other']) {
      expect((await call('plugin-packages', undefined, () => true, from))?.status).toBe(403)
    }
    for (const action of ['check', 'preview', 'stage']) {
      expect((await call('plugin-packages/catalog/' + action, { ...stage, offlineCatalog: { bundle, commit } }, () => true))?.status).toBe(
        400,
      )
    }
    revoke()
    expect((await call('plugin-packages', undefined))?.status).toBe(403)
    expect(adminRequest).not.toHaveBeenCalled()
  })

  it('binds every request to the paired device and separately prepares auto-reply grants', async () => {
    const adminRequest = vi.fn(async (_input: Record<string, unknown>) => reply(200, {}))
    const handle = sshPluginAdmin.createSshPluginAdminHandler({
      sshBinding: () => ({ sshTarget: 'linux' }),
      control: { adminRequest },
    })
    const prepareAutoReply = vi.fn(async (_body: Buffer) => new Response(null, { status: 202 }))
    const grant = { enabled: true, requestId: 'c6fa95a6-006b-4f62-acaf-12769932e1b8', installId: 'i'.repeat(22), appliedRevision: rev }
    const call = (path: string, method: string, hasGesture: boolean, deviceId?: string) =>
      handle({
        hostId,
        origin,
        current: () => true,
        hasGesture: () => hasGesture,
        ...(deviceId ? { deviceId } : {}),
        prepareAutoReply,
        request: new Request(`latch://h-${hostId}/link/api/plugins/lark/${path}`, {
          method,
          ...(method === 'PUT' ? { body: JSON.stringify(grant) } : {}),
          headers: { origin, 'x-latch-ssh-device-id': 'dev_' + 'f'.repeat(22) },
        }),
      })
    expect((await call('auto-reply', 'GET', false))?.status).toBe(403)
    expect((await call('settings', 'GET', false))?.status).toBe(403)
    expect((await call('auto-reply', 'PUT', false, paired))?.status).toBe(403)
    expect(prepareAutoReply).not.toHaveBeenCalled()
    prepareAutoReply.mockResolvedValueOnce(new Response(null, { status: 403 }))
    expect((await call('auto-reply', 'PUT', true, paired))?.status).toBe(403)
    expect(adminRequest).not.toHaveBeenCalled()
    for (const method of ['GET', 'PUT']) {
      expect((await call('auto-reply', method, method === 'PUT', paired))?.status).toBe(200)
      expect(adminRequest.mock.calls.at(-1)?.[0]).toMatchObject({
        path: '/link/api/cli/ssh/plugins/lark/auto-reply',
        method,
        ...(method === 'PUT' ? { body: Buffer.from(JSON.stringify(grant)) } : {}),
        deviceId: paired,
      })
    }
    await call('settings', 'GET', false, paired)
    expect(prepareAutoReply).toHaveBeenCalledTimes(2)
    expect(prepareAutoReply).toHaveBeenLastCalledWith(Buffer.from(JSON.stringify(grant)))
    expect(adminRequest.mock.calls.at(-1)?.[0]).toMatchObject({ deviceId: paired })
    expect(adminRequest.mock.calls.at(-1)?.[0].headers).not.toHaveProperty('x-latch-ssh-device-id')
  })

  it('only spends a gesture on a pre-execution challenge, never on polling or a plugin failure', async () => {
    const { call, adminRequest, onMutated } = fixture()
    const path = 'ssh-plugin-settings/demo/pages/settings/methods/test'
    const gesture = vi.fn(() => true)
    const challenge = {
      ...reply(403, { error: 'gesture-required' }),
      headers: { 'content-type': 'application/json', 'x-latch-ssh-gesture': 'required' },
    }
    expect((await call(path, {}, gesture))?.status).toBe(200)
    expect(gesture).not.toHaveBeenCalled()
    expect(onMutated).not.toHaveBeenCalled()
    const initial = adminRequest.mock.calls[0]?.[0]
    expect(initial).toMatchObject({ deviceId: paired, methodGesture: false })
    expect(initial?.headers).not.toHaveProperty('x-latch-ssh-gesture')
    adminRequest.mockResolvedValueOnce(reply(403, { error: 'gesture-required' }))
    expect((await call(path, {}, gesture))?.status).toBe(403)
    expect(gesture).not.toHaveBeenCalled()
    adminRequest.mockResolvedValueOnce(challenge)
    expect((await call(path, {}, () => false))?.status).toBe(403)
    adminRequest.mockResolvedValueOnce(challenge)
    expect((await call(path, { input: 'value' }, gesture))?.status).toBe(200)
    expect(gesture).toHaveBeenCalledTimes(1)
    expect(adminRequest).toHaveBeenCalledTimes(5)
    const first = adminRequest.mock.calls[3]?.[0]
    expect(adminRequest.mock.calls[4]?.[0]).toMatchObject({ deviceId: paired, methodGesture: true, body: first?.body, path: first?.path })
    expect(onMutated).toHaveBeenCalledTimes(1)
  })

  it('discards a late response without declaring a sent write refused when its authorisation disappears', async () => {
    const stale = fixture()
    stale.adminRequest.mockResolvedValueOnce(reply(403, { error: 'device-scope-changed' }))
    expect((await stale.call('plugin-packages/lark/apply', {}, () => true))?.status).toBe(502)
    for (const write of [true, false]) {
      const { call, adminRequest, revoke, onMutated } = fixture()
      adminRequest.mockImplementationOnce(async () => {
        revoke()
        return reply(200, { privateDetails: true })
      })
      const response = await call(write ? 'plugin-packages/lark/apply' : 'plugin-packages', write ? {} : undefined, () => true)
      expect(response?.status).toBe(write ? 502 : 403)
      expect(await response?.json()).not.toHaveProperty('privateDetails')
      expect(onMutated).not.toHaveBeenCalled()
    }
  })

  it('consumes one gesture for typed sources or writes, leaving refresh and automatic builds alone', async () => {
    const { call, adminRequest, onMutated } = fixture()
    const gesture = vi.fn(() => false).mockReturnValueOnce(true)
    expect((await call('plugin-packages/external/find', { pluginId: entry.id }, gesture))?.status).toBe(200)
    expect((await call('plugin-packages/lark/build', {}, gesture))?.status).toBe(200)
    expect(gesture).not.toHaveBeenCalled()
    expect((await call('plugin-packages/external/find', { input: 'owner/repo' }, gesture))?.status).toBe(200)
    for (const [path, data] of [
      ['external/find', { input: 'owner/repo' }],
      ['external/find', { pluginId: entry.id, input: 'owner/repo' }],
      ['catalog/stage', stage],
      ['external/stage', {}],
      ['npm/stage', {}],
      ['lark/apply', {}],
    ] as const) {
      expect((await call('plugin-packages/' + path, data, gesture))?.status).toBe(403)
    }
    expect(adminRequest).toHaveBeenCalledTimes(3)
    expect((await call('plugin-packages/lark/apply', { revision: rev }, () => true))?.status).toBe(200)
    expect(onMutated).toHaveBeenCalledWith(hostId)
  })

  it('uses the remote installation ID and status, preserving the exact reviewed update through offline stage', async () => {
    const { call, adminRequest } = fixture()
    expect(await (await call('plugin-catalog'))?.json()).toEqual({ plugins: [{ id: entry.id }] })
    expect(await (await call('plugin-packages/catalog/check', {}))?.json()).toEqual({ plugins: [{ ...entry, updateStatus: 'available' }] })
    const preview = await call('plugin-packages/catalog/preview', { pluginId: entry.id })
    expect(await preview?.json()).toMatchObject({ installed, updateAvailable: true, review: { installId: installed.installId } })
    expect((await call('plugin-packages/catalog/stage', stage, () => true))?.status).toBe(201)
    expect(adminRequest.mock.calls.at(-1)?.[0].path).toBe('/link/api/cli/ssh/plugin-packages/catalog/stage')
    expect(adminRequest.mock.calls.every(([request]) => request.deviceId === paired)).toBe(true)
  })

  it('keeps the refusal if the catalog or local preview changes, and never falls back on authorization failures', async () => {
    const { call, adminRequest, localRequest } = fixture()
    adminRequest.mockResolvedValueOnce(reply(403, { error: 'presence-blocked' }))
    expect((await call('plugin-packages/catalog/preview', { pluginId: entry.id }))?.status).toBe(403)
    expect(localRequest).not.toHaveBeenCalled()
    localRequest.mockResolvedValueOnce({ status: 200, json: { plugins: [{ ...entry, commit: undefined }] } })
    expect((await call('plugin-packages/catalog/stage', stage, () => true))?.status).toBe(409)
    localRequest
      .mockResolvedValueOnce({ status: 200, json: { plugins: [entry] } })
      .mockResolvedValueOnce({ status: 200, json: { bundle, review: { ...review, source: { ...review.source, commit: 'b'.repeat(40) } } } })
    expect((await call('plugin-packages/catalog/stage', stage, () => true))?.status).toBe(409)
    expect(adminRequest).toHaveBeenCalledTimes(4)
  })
})

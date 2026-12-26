import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

interface Setup {
  directory: string
  cache: string
  pathProbe: string
  expectedHost?: string
  signal?: AbortSignal
  execute: (cmd: string, files?: unknown[], progress?: (n: number) => void) => Promise<{ code: number; output: string }>
  onPrompt: (prompt: unknown) => Promise<unknown>
  onStep: (step: string, n?: number) => void
}
const {
  NODE_FLOORS,
  compatibleNode,
  runtimeBaseUrl,
  defaultRuntimeFetch,
  fetchRuntime,
  installCommand,
  installLinuxHost,
  configureLinuxSystemd,
  prepareRemote,
} = createRequire(import.meta.url)('../src/linux-host.cjs') as {
  NODE_FLOORS: number[][]
  compatibleNode(version: string): boolean
  runtimeBaseUrl(env?: Record<string, string | undefined>): string
  defaultRuntimeFetch(electronOverride?: unknown): ((url: string, init?: RequestInit) => Promise<Response>) | undefined
  fetchRuntime(
    url: string,
    destination: string,
    signal: AbortSignal | undefined,
    fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>,
  ): Promise<void>
  installCommand(
    pkg: { sha256: string; bytes: number },
    runtime: { sha256: string } | undefined,
    expectedHost: string | undefined,
    pathProbe: string,
    arch: string,
    reuseRuntime: boolean,
    previousDigest?: string,
    options?: { configureSystemd?: boolean },
  ): string
  installLinuxHost(options: Setup): Promise<string>
  configureLinuxSystemd(options: {
    execute: Setup['execute']
    expectedHost: string
    pathProbe?: string
    onSystemdStatus?: (status: string) => void
  }): Promise<string>
  prepareRemote(options: Setup & { reason: string; loopbackPort?: number }): Promise<void>
}
const { PATH_PROBE } = createRequire(import.meta.url)('../src/ssh-computers.cjs') as { PATH_PROBE: string }
const host = 'b'.repeat(52)
const temporary: string[] = []
afterEach(async () => {
  for (const dir of temporary.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function fixture(version = '24.22.1') {
  const directory = await mkdtemp(join(tmpdir(), 'latch-setup-'))
  temporary.push(directory)
  const bytes = Buffer.from('unpacked only on the remote fixture')
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const filename = 'latch-code-cli-1.2.3.tgz'
  const path = join(directory, filename)
  await writeFile(path, bytes)
  await writeFile(
    join(directory, 'linux.json'),
    JSON.stringify({ name: '@latch-code/cli', filename, version: '1.2.3', bytes: bytes.length, sha256 }),
  )
  const execute = vi.fn<Setup['execute']>().mockResolvedValueOnce({ code: 0, output: 'latch-linux arm64 ' + version })
  const onPrompt = vi.fn<Setup['onPrompt']>().mockResolvedValue({ accept: true })
  const onStep = vi.fn()
  return { options: { directory, cache: directory, pathProbe: 'true', execute, onPrompt, onStep }, path, sha256, bytes: bytes.length }
}

describe('Linux Host distribution over an authenticated master', () => {
  it('uses the same minimum patch versions as the management runtime', () => {
    for (const version of ['22.23.4', '24.22.1', '26.12.1', '27.0.0']) expect(compatibleNode(version)).toBe(true)
    for (const version of ['none', '22.23.3', '23.99.9', '24.22.0', '25.0.0', '26.12.0', '24.22.1-rc', '24.22.1\n'])
      expect(compatibleNode(version)).toBe(false)
  })

  it('accepts the Node versions the Host command line accepts', async () => {
    // The command line runs on import, so its table is read from its source.
    const source = await readFile('apps/host/scripts/latch.ts', 'utf8')
    const table = /const NODE_FLOORS\b[^=]*= (\[[\s\d,[\]]+\])/u.exec(source)?.[1]
    expect(JSON.parse(table!.replace(/,(\s*\])/gu, '$1'))).toEqual(NODE_FLOORS)
  })

  it('asks before runtime retrieval or transfer and does not send a corrupt tarball', async () => {
    const { options, path, bytes } = await fixture('none')
    options.onPrompt.mockResolvedValueOnce({ accept: false })
    await expect(installLinuxHost(options)).rejects.toMatchObject({ code: 'add-cancelled' })
    expect(options.onPrompt).toHaveBeenCalledWith({ kind: 'install', arch: 'arm64', version: '1.2.3', bytes, runtime: '24.22.1' })
    expect(options.execute).toHaveBeenCalledTimes(1)
    expect(options.onStep).not.toHaveBeenCalled()
    await writeFile(path, Buffer.alloc(bytes))
    options.execute.mockResolvedValueOnce({ code: 0, output: 'latch-linux x64 24.22.1' })
    await expect(installLinuxHost(options)).rejects.toMatchObject({ code: 'ssh-package' })
    expect(options.onPrompt).toHaveBeenCalledTimes(1)
    expect(options.execute).toHaveBeenCalledTimes(2)
  })

  it('sends just the verified package for a compatible Node and requires a completion marker', async () => {
    const { options, path, bytes, sha256 } = await fixture()
    options.execute.mockImplementationOnce(async (_cmd, files, progress) => {
      expect(files).toEqual([{ version: '1.2.3', uiMode: 'bundled', path, bytes, sha256 }])
      progress?.(35)
      progress?.(100)
      return { code: 0, output: 'latch-ready' }
    })
    expect(await installLinuxHost(options)).toBe('installed')
    expect(options.onPrompt).toHaveBeenCalledWith({ kind: 'install', arch: 'arm64', version: '1.2.3', bytes })
    expect(options.onStep.mock.calls).toEqual([
      ['transfer', 0],
      ['transfer', 35],
      ['starting', 100],
    ])
    const incomplete = await fixture()
    incomplete.options.execute.mockResolvedValueOnce({ code: 0, output: '' })
    await expect(installLinuxHost(incomplete.options)).rejects.toMatchObject({ code: 'ssh-install-failed' })
  })

  it('refuses a wrong identity, never mutates a matching build, and respects an in-flight cancellation', async () => {
    const { options, sha256 } = await fixture()
    const target = { ...options, expectedHost: host }
    options.execute.mockResolvedValueOnce({ code: 0, output: sha256 + ' none Latch 1.2.3' })
    expect(await installLinuxHost(target)).toBe('current')
    expect(options.execute.mock.calls[1]?.[0]).toContain('--expect-host=' + host)
    expect(options.onPrompt).not.toHaveBeenCalled()
    options.execute.mockResolvedValueOnce({ code: 0, output: 'latch-linux x64 24.22.1' }).mockResolvedValueOnce({ code: 35, output: '' })
    await expect(installLinuxHost(target)).rejects.toMatchObject({ code: 'wrong-host' })
    options.execute
      .mockResolvedValueOnce({ code: 0, output: 'latch-linux x64 24.22.1' })
      .mockResolvedValueOnce({ code: 0, output: 'b'.repeat(64) + ' none Latch 1.3.0' })
    await expect(installLinuxHost(target)).rejects.toMatchObject({ code: 'ssh-newer-version' })
    expect(options.onPrompt).not.toHaveBeenCalled()
    const abort = new AbortController()
    options.onPrompt.mockImplementationOnce(async () => {
      abort.abort()
      return { accept: true }
    })
    options.execute.mockResolvedValueOnce({ code: 0, output: 'latch-linux x64 24.22.1' })
    await expect(installLinuxHost({ ...options, signal: abort.signal })).rejects.toMatchObject({ code: 'add-cancelled' })
    expect(options.onStep).not.toHaveBeenCalled()
  })

  it.each([
    [31, 'ssh-install-conflict'],
    [32, 'ssh-integrity'],
    [34, 'ssh-host-unavailable'],
    [36, 'ssh-host-busy'],
  ] as const)('keeps the known install on a refused upgrade (%i)', async (code, error) => {
    const { options } = await fixture('none')
    options.execute
      .mockResolvedValueOnce({ code: 0, output: 'c'.repeat(64) + ' 24.22.1 Latch 1.1.3' })
      .mockResolvedValueOnce({ code, output: 'not shown' })
    await expect(installLinuxHost({ ...options, expectedHost: host })).rejects.toMatchObject({ code: error })
    expect(options.onPrompt).toHaveBeenCalledWith(expect.objectContaining({ kind: 'update' }))
    expect(options.execute.mock.calls[2]?.[1]).toHaveLength(1)
    expect(options.execute.mock.calls[2]?.[0]).not.toContain('--force')
  })

  it('requests the original port and identity on reconnect and never silently restarts busy work', async () => {
    const { options } = await fixture()
    const execute = options.execute.mockReset().mockResolvedValueOnce({ code: 0, output: '{"status":"started"}' })
    const start = { ...options, expectedHost: host, reason: 'ssh-host-unavailable', loopbackPort: 32017 }
    await prepareRemote(start)
    expect(execute.mock.calls[0]?.[0]).toContain('host start --daemon --json --expect-host=' + host + ' --port=32017')
    await expect(prepareRemote({ ...start, loopbackPort: 70000 })).rejects.toMatchObject({ code: 'wrong-host' })
    expect(execute).toHaveBeenCalledTimes(1)
    execute.mockResolvedValueOnce({ code: 0, output: '{"status":"busy"}' })
    await expect(prepareRemote({ ...options, reason: 'ssh-restart-required' })).rejects.toMatchObject({ code: 'ssh-host-busy' })
    expect(execute).toHaveBeenCalledTimes(2)
  })

  it('uses an isolated main-only Electron session for Node downloads, keeps systemd opt-in with ownership guard, and flags bundled->headless upgrades', async () => {
    expect(runtimeBaseUrl({})).toBe('https://nodejs.org/dist')
    expect(runtimeBaseUrl({ LATCH_NODE_MIRROR: 'https://mirror.example.com/node/' })).toBe('https://mirror.example.com/node')
    expect(runtimeBaseUrl({ LATCH_NODE_MIRROR: 'http://insecure.example.com/node' })).toBe('https://nodejs.org/dist')
    expect(runtimeBaseUrl({ LATCH_NODE_MIRROR: 'https://user:pass@mirror.example.com/node' })).toBe('https://nodejs.org/dist')

    // Must use a dedicated main-only non-persistent partition rather than defaultSession/net.fetch.
    const isolatedFetch = vi.fn(async () => new Response('ok', { status: 200 }))
    const fromPartition = vi.fn(() => ({ fetch: isolatedFetch }))
    const defaultNetFetch = vi.fn()
    const resolvedFetch = defaultRuntimeFetch({ session: { fromPartition }, net: { fetch: defaultNetFetch } })
    expect(resolvedFetch).toBeTypeOf('function')
    expect(fromPartition).toHaveBeenCalledWith('latch-main-runtime-fetch', { cache: false })
    await resolvedFetch!('https://nodejs.org/dist/test')
    expect(isolatedFetch).toHaveBeenCalledTimes(1)
    expect(defaultNetFetch).not.toHaveBeenCalled()

    const dir = await mkdtemp(join(tmpdir(), 'latch-fetch-'))
    temporary.push(dir)
    const dest = join(dir, 'node.tgz')
    const payload = Buffer.from('node-runtime-bytes')
    const fakeFetch = vi.fn(async () => new Response(payload, { status: 200, headers: { 'content-length': String(payload.length) } }))
    await fetchRuntime('https://nodejs.org/dist/v24.22.1/node.tar.gz', dest, undefined, fakeFetch)
    expect(fakeFetch).toHaveBeenCalledTimes(1)
    await expect(
      fetchRuntime('http://nodejs.org/dist/v24.22.1/node.tar.gz', join(dir, 'bad.tgz'), undefined, fakeFetch),
    ).rejects.toMatchObject({
      code: 'ssh-runtime',
    })

    const { sha256, bytes } = await fixture()
    // Default install does NOT touch systemd or linger without explicit opt-in.
    const defaultCmd = installCommand({ sha256, bytes }, { sha256: 'a'.repeat(64) }, undefined, 'true', 'x64', false)
    expect(defaultCmd).not.toContain('head -c')
    expect(defaultCmd).toContain('cat >"$d/latch.tgz"')
    expect(defaultCmd).toContain('.runtime-cache/node-v24.22.1-linux-x64.tar.gz')
    expect(defaultCmd).toContain('.latch-package')
    expect(defaultCmd).not.toContain('latch-host.service')
    expect(defaultCmd).not.toContain('enable-linger')
    expect(defaultCmd).toContain('$base/previous')

    // Opt-in systemd configuration guards foreign unit files with `# Managed-By: latch-ssh` and uses Type=simple + --foreground (S3).
    const optInCmd = installCommand({ sha256, bytes }, { sha256: 'a'.repeat(64) }, undefined, 'true', 'x64', false, undefined, {
      configureSystemd: true,
    })
    expect(optInCmd).toContain('# Managed-By: latch-ssh')
    expect(optInCmd).toContain('grep -q "^# Managed-By: latch-ssh$" "$unit"')
    expect(optInCmd).toContain('latch-host.service')
    expect(optInCmd).toContain('Type=simple')
    expect(optInCmd).toContain('ExecStart=%h/.local/share/latch/ssh/current/bin/latch host start --foreground')
    expect(optInCmd).toContain('Restart=on-failure')
    expect(optInCmd).not.toContain('Type=oneshot')
    expect(optInCmd).not.toContain('ExecStart=%h/.local/share/latch/ssh/current/bin/latch host start --daemon')

    // S5: Dedicated `configureLinuxSystemd` runs persistence checks even when the installed package hash is already current.
    const systemdSeen: string[] = []
    const systemdExecute = vi.fn(async (_cmd: string) => ({ code: 0, output: 'latch-systemd:enabled\nlatch-ready' }))
    expect(await configureLinuxSystemd({ execute: systemdExecute, expectedHost: host, onSystemdStatus: s => systemdSeen.push(s) })).toBe(
      'enabled',
    )
    expect(systemdSeen).toEqual(['enabled'])
    expect(systemdExecute).toHaveBeenCalledTimes(1)
    expect(systemdExecute.mock.calls[0]?.[0]).toContain(`--expect-host=${host}`)
    expect(systemdExecute.mock.calls[0]?.[0]).toContain('Type=simple')

    // Upgrading from a bundled install (`w=1`) to a headless package flags `dropsBundledWeb: true` and `systemdAvailable: true`.
    const headlessDir = await mkdtemp(join(tmpdir(), 'latch-headless-pkg-'))
    temporary.push(headlessDir)
    const tgz = Buffer.from('headless-pkg')
    const pkgHash = createHash('sha256').update(tgz).digest('hex')
    await writeFile(join(headlessDir, 'latch-code-cli-1.2.0.tgz'), tgz)
    await writeFile(
      join(headlessDir, 'linux.json'),
      JSON.stringify({
        name: '@latch-code/cli',
        version: '1.2.0',
        uiMode: 'headless',
        filename: 'latch-code-cli-1.2.0.tgz',
        bytes: tgz.length,
        sha256: pkgHash,
      }),
    )
    const { options } = await fixture('24.22.1')
    options.directory = headlessDir
    options.execute
      .mockReset()
      .mockResolvedValueOnce({ code: 0, output: 'latch-linux x64 24.22.1 1' })
      .mockResolvedValueOnce({ code: 0, output: 'c'.repeat(64) + ' 24.22.1 1 Latch 1.1.3' })
      .mockResolvedValueOnce({ code: 0, output: 'latch-ready' })
    await installLinuxHost({ ...options, expectedHost: host })
    expect(options.onPrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'update',
        systemdAvailable: true,
        dropsBundledWeb: true,
      }),
    )

    // Systemd opt-in reports exact distinct outcomes instead of flattening failures into plain installed success.
    for (const status of ['enabled', 'enabled-no-linger', 'skipped-external', 'unavailable', 'failed'] as const) {
      const seen: string[] = []
      const run = await fixture('24.22.1')
      run.options.onPrompt.mockResolvedValueOnce({ accept: true, configureSystemd: true })
      run.options.execute
        .mockReset()
        .mockResolvedValueOnce({ code: 0, output: 'latch-linux arm64 24.22.1 1' })
        .mockResolvedValueOnce({ code: 0, output: `latch-systemd:${status}\nlatch-ready` })
      expect(await installLinuxHost({ ...run.options, onSystemdStatus: (s: string) => seen.push(s) } as Setup)).toBe('installed')
      expect(seen).toEqual([status])
    }
  })

  it('runs the persistence script under a stripped SSH environment and only writes for the verified Host', async () => {
    const home = await mkdtemp(join(tmpdir(), 'latch-systemd-'))
    temporary.push(home)
    const root = join(home, '.local/share/latch/ssh/current')
    const bin = join(home, '.local/bin')
    const nvm = join(home, '.nvm/versions/node/v24.22.1/bin')
    const record = join(root, '.latch-node-bin')
    const unit = join(home, '.config/systemd/user/latch-host.service')
    for (const dir of [bin, nvm, join(root, 'bin')]) await mkdir(dir, { recursive: true })
    await writeFile(join(root, '.latch-package'), 'fixture')
    await symlink(process.execPath, join(nvm, 'node'))
    await symlink(join(root, 'bin/latch'), join(bin, 'latch'))
    await writeFile(join(root, 'bin/latch'), '#!/bin/sh\n[ "$3" = "--expect-host=' + host + '" ]\n', { mode: 0o700 })
    for (const tool of ['systemctl', 'loginctl']) await writeFile(join(bin, tool), '#!/bin/sh\nexit 0\n', { mode: 0o700 })
    const setup = (path: string, expectedHost = host) =>
      configureLinuxSystemd({
        pathProbe: PATH_PROBE,
        expectedHost,
        execute: async command => {
          const result = spawnSync('/bin/sh', ['-c', command], { env: { HOME: home, PATH: path }, encoding: 'utf8', timeout: 20_000 })
          return { code: result.status ?? -1, output: result.stdout.trim() }
        },
      })
    const minimal = bin + ':/usr/bin:/bin'
    await expect(setup(nvm + ':' + minimal, 'a'.repeat(52))).rejects.toMatchObject({ code: 'wrong-host' })
    await expect(stat(record)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await setup(nvm + ':' + minimal)).toBe('enabled')
    expect(await readFile(record, 'utf8')).toBe(nvm + '\n')
    expect((await stat(unit)).mode & 0o777).toBe(0o600)
    expect(await readFile(unit, 'utf8')).toContain('Environment=PATH=' + nvm + ':')
    expect(await setup(minimal)).toBe('enabled')
    await writeFile(join(bin, 'node'), '#!/bin/sh\nexit 29\n', { mode: 0o700 })
    expect(await setup(minimal)).toBe('enabled')
    expect(await readFile(record, 'utf8')).toBe(nvm + '\n')
    await writeFile(unit, 'external')
    expect(await setup(minimal)).toBe('skipped-external')
    expect(await readFile(unit, 'utf8')).toBe('external')
    await rm(join(home, '.config'), { recursive: true })
    await writeFile(join(home, '.config'), 'occupied')
    expect(await setup(minimal)).toBe('failed')
    await rm(join(nvm, 'node'))
    await writeFile(join(nvm, 'node'), '#!/bin/sh\nexit 38\n', { mode: 0o700 })
    await expect(setup(minimal)).rejects.toMatchObject({ code: 'ssh-runtime-incompatible' })
    await rm(join(nvm, 'node'))
    await expect(setup(minimal)).rejects.toMatchObject({ code: 'ssh-runtime-missing' })
  })

  it('persists .latch-node-bin & systemd Environment=PATH for nvm-only Node and distinguishes missing runtime from wrong-host (R5 P1 #4)', async () => {
    const { sha256, bytes } = await fixture()

    // 1. Non-private-runtime install (e.g. nvm Node) records `.latch-node-bin` and exits 37 if node disappears.
    const nvmInstallCmd = installCommand({ sha256, bytes }, undefined, undefined, 'PATH="$HOME/.nvm/bin:$PATH"', 'x64', false, undefined, {
      configureSystemd: true,
    })
    expect(nvmInstallCmd).toContain('.latch-node-bin')
    expect(nvmInstallCmd).toContain('exit 37')
    expect(nvmInstallCmd).toContain('Environment=PATH=$nd:/usr/local/bin:/usr/bin:/bin')

    // 2. Upgrade switches `current` before `host restart` (so systemd restarts the new release) and rolls back on failure/busy.
    const upgradeCmd = installCommand({ sha256, bytes }, undefined, host, 'true', 'x64', true, 'c'.repeat(64), {
      configureSystemd: true,
    })
    expect(upgradeCmd.indexOf('ln -sfn "$v" "$base/current"')).toBeLessThan(upgradeCmd.indexOf('host restart --json --expect-host='))
    expect(upgradeCmd).toContain('ln -sfn "$prev_target" "$base/current"')

    // 3. `configureLinuxSystemd` runs `pathProbe`, writes `.latch-node-bin`, and maps exit 37 to `ssh-runtime-missing` (NOT `wrong-host`).
    const probeExecute = vi.fn(async (_cmd: string) => ({ code: 0, output: 'latch-systemd:enabled\nlatch-ready' }))
    expect(
      await configureLinuxSystemd({
        execute: probeExecute,
        expectedHost: host,
        pathProbe: 'PATH="$HOME/.nvm/versions/node/v24.22.1/bin:$PATH"',
      }),
    ).toBe('enabled')
    expect(probeExecute.mock.calls[0]?.[0]).toContain('PATH="$HOME/.nvm/versions/node/v24.22.1/bin:$PATH"')
    expect(probeExecute.mock.calls[0]?.[0]).toContain('.latch-node-bin')
    expect(probeExecute.mock.calls[0]?.[0]).toContain('exit 37')

    const missingRuntimeExecute = vi.fn(async () => ({ code: 37, output: '' }))
    await expect(
      configureLinuxSystemd({
        execute: missingRuntimeExecute,
        expectedHost: host,
        pathProbe: 'true',
      }),
    ).rejects.toMatchObject({ code: 'ssh-runtime-missing' })
  })

  it('guides macOS remotes read-only on retry, requires explicit start-host consent when stopped, and skips start when already running', async () => {
    // 1. Stopped remote macOS Host: retry finds `latch`, prompts `start-host`, and cancelling never runs `host start`.
    const cancelPrompts: unknown[] = []
    const cancelCommands: string[] = []
    const cancelExecute = vi.fn<Setup['execute']>(async cmd => {
      cancelCommands.push(cmd)
      if (cancelCommands.length === 1) return { code: 0, output: 'latch-darwin' }
      if (cancelCommands.length === 2) return { code: 3, output: '' }
      if (cancelCommands.length === 3) return { code: 0, output: 'stopped' }
      return { code: 0, output: JSON.stringify({ status: 'started', pid: 4242 }) }
    })
    await expect(
      prepareRemote({
        reason: 'ssh-latch-missing',
        directory: '/tmp',
        cache: '/tmp',
        pathProbe: PATH_PROBE,
        execute: cancelExecute,
        onPrompt: async prompt => {
          cancelPrompts.push(prompt)
          return { accept: typeof prompt === 'object' && prompt !== null && Reflect.get(prompt, 'kind') !== 'start-host' }
        },
        onStep: vi.fn(),
      }),
    ).rejects.toMatchObject({ code: 'add-cancelled' })
    expect(cancelPrompts).toEqual([{ kind: 'macos-install' }, { kind: 'macos-install', retry: true }, { kind: 'start-host' }])
    expect(cancelCommands.some(cmd => cmd.includes('host start --daemon'))).toBe(false)

    // 2. Accepting `start-host` after finding `latch` starts the remote Host and proceeds to pairing.
    const prompts: unknown[] = []
    const steps: Array<[string, number | undefined]> = []
    const execute = vi
      .fn<Setup['execute']>()
      .mockResolvedValueOnce({ code: 0, output: 'latch-darwin' })
      .mockResolvedValueOnce({ code: 0, output: 'stopped' })
      .mockResolvedValueOnce({ code: 0, output: JSON.stringify({ status: 'started', pid: 4242 }) })
    await prepareRemote({
      reason: 'ssh-latch-missing',
      directory: '/tmp',
      cache: '/tmp',
      pathProbe: PATH_PROBE,
      execute,
      onPrompt: async prompt => {
        prompts.push(prompt)
        return { accept: true }
      },
      onStep: (step, n) => steps.push([step, n]),
    })
    expect(prompts).toEqual([{ kind: 'macos-install' }, { kind: 'start-host' }])
    expect(steps).toEqual([
      ['starting', undefined],
      ['pairing', undefined],
    ])

    // 3. When remote `latch` is already running, proceeds directly to pairing without prompting `start-host`.
    const runningPrompts: unknown[] = []
    const runningExecute = vi
      .fn<Setup['execute']>()
      .mockResolvedValueOnce({ code: 0, output: 'latch-darwin' })
      .mockResolvedValueOnce({ code: 0, output: 'running' })
    await prepareRemote({
      reason: 'ssh-latch-missing',
      directory: '/tmp',
      cache: '/tmp',
      pathProbe: PATH_PROBE,
      execute: runningExecute,
      onPrompt: async prompt => {
        runningPrompts.push(prompt)
        return { accept: true }
      },
      onStep: vi.fn(),
    })
    expect(runningPrompts).toEqual([{ kind: 'macos-install' }])

    // 4. Direct `installLinuxHost` (such as Linux update checks) still rejects Darwin with `ssh-unsupported`.
    const directExecute = vi.fn<Setup['execute']>().mockResolvedValueOnce({ code: 0, output: 'latch-darwin' })
    await expect(
      installLinuxHost({
        directory: '/tmp',
        cache: '/tmp',
        pathProbe: 'true',
        execute: directExecute,
        onPrompt: vi.fn(),
        onStep: vi.fn(),
      }),
    ).rejects.toMatchObject({ code: 'ssh-unsupported' })
  })
})

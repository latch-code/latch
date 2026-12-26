import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { buildSourceCliLauncher } from '../../host/scripts/source-cli-launcher.ts'

const run = promisify(execFile)
const require = createRequire(import.meta.url)
const { createCliLink } = require('../src/cli-link.cjs') as {
  createCliLink(options: { target: string; available: boolean | (() => boolean | Promise<boolean>); home?: string; path?: string }): {
    view(): Promise<{ status: string; path: string; target: string; inPath: boolean }>
    install(): Promise<{ status: string; path: string; target: string; inPath: boolean }>
  }
}
const { cliVisibility, createSshReadiness, localSshTargets, matchesDefaultHostDataDir, probeLocalSshPort } =
  require('../src/ssh-readiness.cjs') as {
    probeLocalSshPort(options?: { host?: string; port?: number; timeoutMs?: number }): Promise<boolean>
    matchesDefaultHostDataDir(options?: {
      hostStatePath?: string
      home?: string
      appData?: string
      platform?: NodeJS.Platform
    }): Promise<boolean>
    localSshTargets(options?: {
      username?: string
      hostName?: string
      interfaces?: Record<string, Array<{ address: string; internal: boolean }> | undefined>
    }): string[]
    cliVisibility(options: {
      packaged: boolean
      target?: string
      home?: string
      cliStatus: string
      fileExists?: (path: string) => boolean | Promise<boolean>
    }): Promise<'bundled' | 'linked' | 'unlinked' | 'occupied' | 'unavailable'>
    createSshReadiness(options: {
      cli?: { view(): Promise<{ status: string; path?: string }> }
      packaged: boolean
      target?: string
      home?: string
      appData?: string
      platform?: NodeJS.Platform
      localHostId?: string
      hostStatePath?: string
      getUsername?: () => string
      getHostname?: () => string
      getInterfaces?: () => Record<string, Array<{ address: string; internal: boolean }> | undefined>
      probePort?: () => Promise<boolean>
      probeCliHost?: (
        cliPath: string,
        options: { home: string },
      ) => Promise<
        | { ok: true; status?: string; hostId?: string; dataDir?: string; nodeCompatible?: boolean }
        | { ok: false; reason: 'runtime-incompatible' | 'failed' }
      >
      fileExists?: (path: string) => boolean | Promise<boolean>
    }): {
      inspect(): Promise<{
        remoteLogin: 'on' | 'off'
        cli: 'bundled' | 'linked' | 'unlinked' | 'occupied' | 'host-mismatch' | 'runtime-incompatible' | 'unavailable'
        targets: string[]
      }>
      invalidate(): void
    }
  }

const HOST_DEFAULT = 'a'.repeat(52)
const HOST_CUSTOM = 'b'.repeat(52)

describe('macOS incoming SSH readiness', () => {
  it('detects whether a local TCP listener accepts SSH connections', async () => {
    const server = createServer(socket => socket.end())
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    const port = typeof address === 'object' && address ? address.port : 0
    expect(await probeLocalSshPort({ port })).toBe(true)
    await new Promise<void>(resolve => server.close(() => resolve()))
    expect(await probeLocalSshPort({ port, timeoutMs: 150 })).toBe(false)
  })

  it('produces validated copy-ready user@host targets for Bonjour, LAN IPv4 and Tailscale CGNAT without internal addresses', () => {
    expect(
      localSshTargets({
        username: 'dev_user',
        hostName: 'Studio-Mac.local.',
        interfaces: {
          lo0: [{ address: '127.0.0.1', internal: true }],
          en0: [
            { address: '169.254.10.20', internal: false },
            { address: '192.168.31.42', internal: false },
          ],
          utun4: [{ address: '100.88.12.5', internal: false }],
        },
      }),
    ).toEqual(['dev_user@Studio-Mac.local', 'dev_user@192.168.31.42', 'dev_user@100.88.12.5'])

    // Unsafe usernames or malformed hostnames never produce shell-unsafe targets.
    expect(localSshTargets({ username: '-bad', hostName: 'Studio-Mac' })).toEqual([])
    expect(localSshTargets({ username: 'alice bob', hostName: 'Studio-Mac' })).toEqual([])
    expect(
      localSshTargets({
        username: 'alice',
        hostName: 'bad host!name',
        interfaces: { en0: [{ address: '10.0.1.9', internal: false }] },
      }),
    ).toEqual(['alice@10.0.1.9'])
  })

  it('recognizes standard Latch.app bundle paths, surfaces occupied ~/.local/bin/latch shadowing, and deduplicates concurrent probes', async () => {
    expect(
      await cliVisibility({
        packaged: true,
        target: '/Applications/Latch.app/Contents/Resources/bin/latch',
        home: '/Users/alice',
        cliStatus: 'unlinked',
        fileExists: path => path === '/Applications/Latch.app/Contents/Resources/bin/latch',
      }),
    ).toBe('bundled')

    expect(
      await cliVisibility({
        packaged: true,
        target: '/Users/alice/Applications/Latch.app/Contents/Resources/bin/latch',
        home: '/Users/alice',
        cliStatus: 'unlinked',
        fileExists: async path => path === '/Users/alice/Applications/Latch.app/Contents/Resources/bin/latch',
      }),
    ).toBe('bundled')

    // An occupied ~/.local/bin/latch shadows /Applications/Latch.app in PATH_PROBE and must not be reported as bundled.
    expect(
      await cliVisibility({
        packaged: true,
        target: '/Applications/Latch.app/Contents/Resources/bin/latch',
        home: '/Users/alice',
        cliStatus: 'occupied',
        fileExists: () => true,
      }),
    ).toBe('occupied')

    // Source runs or non-standard app locations still report unlinked until `~/.local/bin/latch` is linked.
    expect(
      await cliVisibility({
        packaged: false,
        target: '/Users/alice/latch/dist/bin/latch',
        home: '/Users/alice',
        cliStatus: 'unlinked',
        fileExists: () => true,
      }),
    ).toBe('unlinked')

    let probeCalls = 0
    const readiness = createSshReadiness({
      packaged: false,
      target: '/Users/alice/latch/dist/bin/latch',
      home: '/Users/alice',
      cli: { view: async () => ({ status: 'linked' }) },
      getUsername: () => 'alice',
      getHostname: () => 'MacBook-Air',
      getInterfaces: () => ({ en0: [{ address: '192.168.1.9', internal: false }] }),
      probePort: async () => {
        probeCalls += 1
        await new Promise(resolve => setTimeout(resolve, 15))
        return false
      },
    })
    const [first, second, third] = await Promise.all([readiness.inspect(), readiness.inspect(), readiness.inspect()])
    expect(probeCalls).toBe(1)
    expect(first).toEqual({
      remoteLogin: 'off',
      cli: 'linked',
      targets: ['alice@MacBook-Air.local', 'alice@192.168.1.9'],
    })
    expect(second).toEqual(first)
    expect(third).toEqual(first)
  })

  it('verifies CLI Host identity and rejects custom --data-dir coexistence or incompatible Node runtimes before reporting ready', async () => {
    const root = await mkdtemp(join(tmpdir(), 'latch-ssh-host-id-'))
    try {
      const home = join(root, 'home')
      const defaultHostDir = join(home, '.latch', 'host')
      const legacyHostDir = join(home, 'Library', 'Application Support', 'Latch', 'Host')
      const customHostDir = join(root, 'custom-data')
      const launcherFile = join(root, 'dist-bin-latch')
      await mkdir(defaultHostDir, { recursive: true })
      await mkdir(legacyHostDir, { recursive: true })
      await mkdir(customHostDir, { recursive: true })
      await writeFile(launcherFile, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
      await writeFile(join(defaultHostDir, 'host.json'), JSON.stringify({ hostId: HOST_DEFAULT }), { mode: 0o600 })

      expect(await matchesDefaultHostDataDir({ hostStatePath: join(defaultHostDir, 'host.json'), home, platform: 'darwin' })).toBe(true)
      // Once ~/.latch/host exists on disk, legacy Application Support/Latch/Host is no longer selected by SSH `latch`.
      expect(await matchesDefaultHostDataDir({ hostStatePath: join(legacyHostDir, 'host.json'), home, platform: 'darwin' })).toBe(false)
      expect(await matchesDefaultHostDataDir({ hostStatePath: join(customHostDir, 'host.json'), home, platform: 'darwin' })).toBe(false)

      // 1. Default directory matches current window's Host identity -> reports 'linked' and caches healthy CLI across focus refreshes without re-spawning subprocesses, while still catching live host.json changes.
      let cliSubprocessCalls = 0
      const matching = createSshReadiness({
        packaged: false,
        target: launcherFile,
        home,
        platform: 'darwin',
        localHostId: HOST_DEFAULT,
        hostStatePath: join(defaultHostDir, 'host.json'),
        cli: { view: async () => ({ status: 'linked', path: launcherFile }) },
        probePort: async () => true,
        probeCliHost: async () => {
          cliSubprocessCalls += 1
          return { ok: true, status: 'running', hostId: HOST_DEFAULT, nodeCompatible: true }
        },
      })
      expect((await matching.inspect()).cli).toBe('linked')
      expect((await matching.inspect()).cli).toBe('linked')
      expect(cliSubprocessCalls).toBe(1)

      // Real-time host.json swap is caught in <1ms via file read without needing a subprocess spawn.
      await writeFile(join(defaultHostDir, 'host.json'), JSON.stringify({ hostId: HOST_CUSTOM }), { mode: 0o600 })
      expect((await matching.inspect()).cli).toBe('host-mismatch')
      expect(cliSubprocessCalls).toBe(1)

      // Deleting host.json invalidates the healthy cache key so the CLI probe re-runs instead of returning stale green.
      await rm(join(defaultHostDir, 'host.json'), { force: true })
      expect((await matching.inspect()).cli).toBe('linked')
      expect(cliSubprocessCalls).toBe(2)
      await writeFile(join(defaultHostDir, 'host.json'), JSON.stringify({ hostId: HOST_DEFAULT }), { mode: 0o600 })

      // 2. Desktop runs with custom --data-dir while default directory runs another Host (or is stopped) -> 'host-mismatch'.
      const customWindow = createSshReadiness({
        packaged: false,
        target: join(root, 'dist/bin/latch'),
        home,
        platform: 'darwin',
        localHostId: HOST_CUSTOM,
        hostStatePath: join(customHostDir, 'host.json'),
        cli: { view: async () => ({ status: 'linked', path: join(home, '.local/bin/latch') }) },
        probePort: async () => true,
        probeCliHost: async () => ({ ok: true, status: 'running', hostId: HOST_DEFAULT, nodeCompatible: true }),
      })
      expect((await customWindow.inspect()).cli).toBe('host-mismatch')

      // 3. Even if hostStatePath matched, a CLI answering with a different running hostId or incompatible Node is caught.
      const wrongHostCli = createSshReadiness({
        packaged: false,
        target: join(root, 'dist/bin/latch'),
        home,
        platform: 'darwin',
        localHostId: HOST_CUSTOM,
        hostStatePath: join(defaultHostDir, 'host.json'),
        cli: { view: async () => ({ status: 'linked', path: join(home, '.local/bin/latch') }) },
        probePort: async () => true,
        probeCliHost: async () => ({ ok: true, status: 'running', hostId: HOST_DEFAULT, nodeCompatible: true }),
      })
      expect((await wrongHostCli.inspect()).cli).toBe('host-mismatch')

      const badRuntimeCli = createSshReadiness({
        packaged: false,
        target: join(root, 'dist/bin/latch'),
        home,
        platform: 'darwin',
        localHostId: HOST_DEFAULT,
        hostStatePath: join(defaultHostDir, 'host.json'),
        cli: { view: async () => ({ status: 'linked', path: join(home, '.local/bin/latch') }) },
        probePort: async () => true,
        probeCliHost: async () => ({ ok: false, reason: 'runtime-incompatible' }),
      })
      expect((await badRuntimeCli.inspect()).cli).toBe('runtime-incompatible')
    } finally {
      await rm(root, { force: true, recursive: true })
    }
  })

  it('pins the build Node binary in source CLI launcher even when minimal SSH PATH puts an incompatible Node 26.5.0 first', async () => {
    const root = await mkdtemp(join(tmpdir(), 'latch-pinned-node-'))
    try {
      const fakeCheckout = join(root, "Developer's Latch")
      const distDir = join(fakeCheckout, 'dist')
      const distBinDir = join(distDir, 'bin')
      const hostileBin = join(root, 'homebrew-bin')
      const userBin = join(root, 'local-bin')
      await mkdir(distBinDir, { recursive: true })
      await mkdir(hostileBin, { recursive: true })
      await mkdir(userBin, { recursive: true })

      // Fake incompatible Node 26.5.0 sitting first on non-interactive SSH PATH.
      await writeFile(join(hostileBin, 'node'), '#!/bin/sh\necho "ran-incompatible-node-26.5.0" >&2\nexit 71\n', { mode: 0o755 })
      // Fake dist/latch.js echoing the actual Node binary, version, and execArgv (--disable-sigusr1).
      await writeFile(
        join(distDir, 'latch.js'),
        'process.stdout.write(JSON.stringify({ execPath: process.execPath, version: process.versions.node, execArgv: process.execArgv, argv: process.argv.slice(2), nodeOptions: process.env.NODE_OPTIONS ?? null }) + "\\n")\n',
      )
      const launcherPath = join(distBinDir, 'latch')
      await writeFile(launcherPath, buildSourceCliLauncher(process.execPath), { mode: 0o755 })
      const linkedLatch = join(userBin, 'latch')
      await symlink(launcherPath, linkedLatch)

      const { stdout } = await run(linkedLatch, ['host', 'doctor', '--json'], {
        cwd: root,
        env: {
          HOME: root,
          PATH: `${hostileBin}:/usr/bin:/bin`,
          NODE_OPTIONS: '--inspect',
          ELECTRON_RUN_AS_NODE: '1',
        },
      })
      const parsed = JSON.parse(stdout) as {
        execPath: string
        version: string
        execArgv: string[]
        argv: string[]
        nodeOptions: string | null
      }
      expect(parsed).toEqual({
        execPath: process.execPath,
        version: process.versions.node,
        execArgv: ['--disable-sigusr1'],
        argv: ['host', 'doctor', '--json'],
        nodeOptions: null,
      })
    } finally {
      await rm(root, { force: true, recursive: true })
    }
  })

  it('evaluates CLI launcher availability lazily without synchronous startup checks', async () => {
    const root = await mkdtemp(join(tmpdir(), 'latch-cli-lazy-'))
    try {
      const target = join(root, 'dist-latch')
      let checks = 0
      const cli = createCliLink({
        target,
        home: root,
        path: '/usr/bin',
        available: async () => {
          checks += 1
          return checks >= 2
        },
      })
      expect(checks).toBe(0)
      expect((await cli.view()).status).toBe('unavailable')
      await writeFile(target, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
      expect((await cli.view()).status).toBe('unlinked')
      expect((await cli.install()).status).toBe('linked')
    } finally {
      await rm(root, { force: true, recursive: true })
    }
  })
})

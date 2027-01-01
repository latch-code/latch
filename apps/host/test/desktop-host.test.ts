import { spawnSync } from 'node:child_process'
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DESKTOP_LAUNCH_FILE,
  desktopLaunchOptions,
  desktopShellEnvironment,
  ensureDesktopHost,
  hostSettingsInEnvironment,
  ignoredLaunch,
  probeDesktopHost,
  REBUILT_NOTICE,
  reuseNotice,
} from '../scripts/desktop-host.ts'
import { queryHostInfo, readHostState } from '../src/host-state.ts'
import { defaultPolicy } from '../src/policy.ts'
import { planHostFormat, recordHostFormat } from '../src/data-format.ts'
import { runStop } from '../scripts/stop-core.ts'
import { presenceIdentity, RELEASE_TEAM } from '../src/presence-identity.ts'

const require = createRequire(import.meta.url)
const TSX = pathToFileURL(require.resolve('tsx/esm')).href
const FAKE_HOST_ID = 'fpi3wdcevcl4gct2ucmrzxry3adc7zcb3zinud2gqjjuj5qc5atq'
const SECRET_MARKERS = ['ldc1.', 'lpi1-', 'lpo1-', 'token=', 'harness_link=']

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function directory() {
  const path = await mkdtemp(join(tmpdir(), 'latch-desktop-'))
  cleanups.push(() => rm(path, { recursive: true, force: true }))
  return path
}

function alive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Stops a Host this test started, and only that one. */
function stopLater(pid: number) {
  cleanups.push(async () => {
    if (!alive(pid)) return
    process.kill(pid, 'SIGTERM')
    await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 10_000 })
  })
}

/** A stand-in Host: serves host-info on its own 0700 socket dir, writes host.json v2 and records how it was launched. */
const FAKE_HOST = `
import { createServer } from 'node:http'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
const args = process.argv.slice(2)
const dataDir = args[args.indexOf('--data-dir') + 1]
const runtime = join(dataDir, 'run')
mkdirSync(runtime, { recursive: true, mode: 0o700 })
const socketPath = join(runtime, 'host.sock')
const instanceId = randomUUID()
const startedAt = new Date().toISOString()
writeFileSync(join(dataDir, 'launch-' + process.pid + '.json'), JSON.stringify({ argv: args, execArgv: process.execArgv, env: process.env }))
// As readCodeBuild: this script's bytes as it started, and no page build beside it.
const build = createHash('sha256').update(readFileSync(process.argv[1])).update('\0').update('').digest('hex')
const info = { product: 'Latch', version: '0.1.0', hostId: '${FAKE_HOST_ID}', instanceId, pid: process.pid, startedAt,
  loopbackOrigin: 'http://h-${FAKE_HOST_ID}.localhost:1', tlsOrigin: null, devMode: true, presence: { status: 'unavailable' }, activeSessions: 0, build }
const server = createServer((req, res) => {
  if (req.url !== '/link/api/host-info') { res.writeHead(404); res.end(); return }
  // <data>/busy.json: the sessions running and waiting that the test sets.
  let activity = { running: 0, waiting: 0 }
  try { activity = JSON.parse(readFileSync(join(dataDir, 'busy.json'), 'utf8')) } catch {}
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ ...info, activeSessions: activity.running + activity.waiting, activity, terminals: activity.terminals, restartBlocked: activity.restartBlocked }))
})
server.listen(socketPath, () => {
  const state = { version: 2, pid: process.pid, hostId: info.hostId, instanceId, socketPath, loopbackOrigin: info.loopbackOrigin, tlsOrigin: null, startedAt, dataDir }
  writeFileSync(join(dataDir, '.host.tmp'), JSON.stringify(state), { mode: 0o600 })
  renameSync(join(dataDir, '.host.tmp'), join(dataDir, 'host.json'))
})
process.on('SIGTERM', () => server.close(() => process.exit(0)))
`

async function fakeHostScript() {
  const path = join(await directory(), 'fake-host.mjs')
  await writeFile(path, FAKE_HOST)
  return path
}

function cleanEnvironment(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  // Neither the developer's Host settings nor runner flags such as LATCH_BROWSER_PATH are part of this fixture's.
  for (const name of Object.keys(env)) if (/^(?:LATCH|HARNESS)_/u.test(name)) delete env[name]
  return { ...env, ...extra }
}

describe('desktop Host launch', () => {
  it('requires an upgrade before writing remote room fields even when the audit actions match', async () => {
    const dataDir = await directory()
    const path = join(dataDir, 'host-format.json')
    await recordHostFormat(dataDir)
    const { actions } = JSON.parse(await readFile(path, 'utf8'))
    const previous = JSON.stringify({ v: 1, revision: 1, actions })
    await writeFile(path, previous)

    expect(await planHostFormat(dataDir, false)).toBe('ask')
    expect(await planHostFormat(dataDir, true)).toBe('record')
    expect(await readFile(path, 'utf8')).toBe(previous)
    await recordHostFormat(dataDir)
    expect(await planHostFormat(dataDir, false)).toBe('unchanged')
  })

  it('records the format only after an accepted start and never replays that choice on the next rebuild', async () => {
    const home = await directory()
    const dataDir = join(home, 'data')
    await mkdir(dataDir, { mode: 0o700 })
    const before = JSON.stringify({
      ...defaultPolicy('darwin'),
      presence: {
        backend: 'none',
        mode: 'identity',
        identityHash: presenceIdentity(RELEASE_TEAM).hash,
        helperCdhash: null,
      },
    })
    await writeFile(join(dataDir, 'policy.json'), before, { mode: 0o600 })
    const flags = ['--data-dir', dataDir, '--demo', '--port', '0', '--workspace', join(home, 'workspace')]
    const options = desktopLaunchOptions([...flags, '--allow-data-upgrade'], home, cleanEnvironment({ HOME: home }))
    const startup = { script: resolve('apps/host/scripts/start.ts'), nodeArgs: ['--import', TSX], home }
    const host = await ensureDesktopHost(options, startup)
    stopLater(host.pid)
    expect(host.reused).toBe(false)
    const record = JSON.parse(await readFile(join(dataDir, DESKTOP_LAUNCH_FILE), 'utf8'))
    expect(record.launch.args).toEqual(flags)
    const marker = JSON.parse(await readFile(join(dataDir, 'host-format.json'), 'utf8'))
    expect(marker.actions).toMatch(/^[a-f0-9]{64}$/u)
    expect(JSON.parse(await readFile(join(dataDir, 'policy.json'), 'utf8')).presence).toEqual(JSON.parse(before).presence)
    expect(await planHostFormat(dataDir, false)).toBe('unchanged')
  }, 90_000)

  it('runs a separate, repeatable development Host alongside an existing Host and never forwards its settings', async () => {
    const root = await directory()
    const env = cleanEnvironment({
      HOME: root,
      LATCH_DATA_DIR: join(root, 'daily'),
      LATCH_PORT: '4317',
      LATCH_MODEL: 'daily',
      LATCH_WORKSPACE: join(root, 'personal'),
      LATCH_TLS_KEY: 'private',
    })
    const script = await fakeHostScript()
    const regular = desktopLaunchOptions([], root, env)
    const options = desktopLaunchOptions(['--dev', '--demo'], root, env, root)
    expect(options.desktopDataDir).toBeTruthy()
    expect(regular.desktopDataDir).toBeUndefined()
    expect(options.dataDir).not.toBe(regular.dataDir)
    expect(options.repeatable).toBe(true)
    expect(options.args).toEqual(['--data-dir', options.dataDir, '--dev', '--demo'])
    expect(Object.keys(options.env).filter(key => key.startsWith('LATCH_'))).toEqual([])
    const daily = await ensureDesktopHost(regular, { script, home: root })
    stopLater(daily.pid)
    const separate = await ensureDesktopHost(options, { script, home: root })
    stopLater(separate.pid)
    expect(separate.pid).not.toBe(daily.pid)
    expect(await ensureDesktopHost(options, { script, home: root })).toMatchObject({ pid: separate.pid, reused: true })
    expect(await probeDesktopHost(regular.dataDir)).toMatchObject({ pid: daily.pid })
    expect(JSON.parse(await readFile(join(options.dataDir, DESKTOP_LAUNCH_FILE), 'utf8')).launch.args).toEqual(options.args)
  })

  it('reports a release Host from verified host-info even with no launch record, and leaves it running', async () => {
    const root = await directory()
    const script = await fakeHostScript()
    await writeFile(script, FAKE_HOST.replace('devMode: true', 'devMode: false'))
    const options = desktopLaunchOptions(['--data-dir', join(root, 'host')], root, cleanEnvironment())
    const host = await ensureDesktopHost(options, { script })
    stopLater(host.pid)
    await writeFile(script, FAKE_HOST)
    for (const record of [true, false]) {
      if (!record) await rm(join(options.dataDir, DESKTOP_LAUNCH_FILE))
      const reused = await ensureDesktopHost(options, { script })
      expect(reused).toMatchObject({ reused: true, pid: host.pid })
      expect(reused.notice).toContain('正式版 Host')
      expect(reused.notice).toContain('pnpm desktop:dev')
    }
  })

  it('starts a Host in the chosen directory, verifies it over host.sock and reuses only that instance', async () => {
    const root = await directory()
    const cwd = join(root, 'cwd')
    await mkdir(cwd)
    const dataDir = join(root, 'data')
    // No local confirmation backend: the spawned Host neither builds nor runs the macOS helper.
    await mkdir(dataDir, { mode: 0o700 })
    await writeFile(
      join(dataDir, 'policy.json'),
      JSON.stringify({ ...defaultPolicy(process.platform), presence: { backend: 'none', helperCdhash: null } }),
      { mode: 0o600 },
    )
    const env = cleanEnvironment({ LATCH_DATA_DIR: join(root, 'environment') })
    const options = desktopLaunchOptions(['--data-dir', dataDir, '--demo', '--port', '0', '--workspace', join(root, 'workspace')], cwd, env)
    expect(options.args.filter(arg => arg === '--data-dir')).toHaveLength(1)
    const host = await ensureDesktopHost(options, { script: resolve('apps/host/scripts/start.ts'), nodeArgs: ['--import', TSX] })
    stopLater(host.pid)
    expect(host.reused).toBe(false)
    expect(host.hostStatePath).toBe(join(dataDir, 'host.json'))
    const state = await readHostState(dataDir)
    expect(state).toMatchObject({ version: 2, pid: host.pid, hostId: host.hostId, instanceId: host.instanceId })
    expect((await stat(join(dataDir, 'host.json'))).mode & 0o777).toBe(0o600)
    expect(await queryHostInfo(state!.socketPath)).toMatchObject({
      product: 'Latch',
      pid: host.pid,
      hostId: host.hostId,
      instanceId: host.instanceId,
    })
    await expect(stat(join(root, 'environment'))).rejects.toMatchObject({ code: 'ENOENT' })

    // The unknown Harness would make a fresh start fail, so success proves the live instance was reused.
    const reused = await ensureDesktopHost(desktopLaunchOptions(['--data-dir', dataDir, '--harness', 'missing-harness'], cwd, env))
    expect(reused).toMatchObject({ pid: host.pid, hostId: host.hostId, instanceId: host.instanceId, reused: true })
    expect(reused.notice).toContain('这次传的 --harness 没有应用')
    expect(reused.notice).not.toContain('missing-harness')

    // SIGUSR1 is what process._debugProcess sends; the Host ignores it instead of opening an inspector.
    process.kill(host.pid, 'SIGUSR1')
    await delay(300)
    expect(await probeDesktopHost(dataDir, 2_000, host.pid)).toMatchObject({ instanceId: host.instanceId })

    const log = await readFile(join(dataDir, 'host.log'), 'utf8')
    expect(log).not.toMatch(/debugger listening|inspector/iu)
    expect((await stat(join(dataDir, 'host.log'))).mode & 0o777).toBe(0o600)
    for (const marker of SECRET_MARKERS) expect(log).not.toContain(marker)
    const hostJson = await readFile(join(dataDir, 'host.json'), 'utf8')
    for (const marker of SECRET_MARKERS) expect(hostJson).not.toContain(marker)
  }, 90_000)

  // The move itself is macOS's (data-home.test.ts covers its rules on every platform).
  it.runIf(process.platform === 'darwin')(
    'moves the old default data directory before starting a Host, and leaves a running one where it is',
    async () => {
      // A short home: the stand-in Host listens on a socket inside the data directory, and a socket path is at most 103 bytes.
      const home = await mkdtemp('/tmp/lh-')
      cleanups.push(() => rm(home, { recursive: true, force: true }))
      const cwd = join(home, 'cwd')
      await mkdir(cwd)
      const old = join(home, 'Library', 'Application Support', 'Latch', 'Host')
      const now = join(home, '.latch', 'host')
      await mkdir(old, { recursive: true, mode: 0o700 })
      await writeFile(join(old, 'kept.json'), '{}', { mode: 0o600 })
      const script = await fakeHostScript()
      const env = cleanEnvironment()
      // As `pnpm desktop` with no flag finds it: the old place, not named by the person.
      const found = { ...desktopLaunchOptions(['--data-dir', old], cwd, env), dataDirExplicit: false }

      // A Host still running from the old place is reused there: nothing moves under it.
      const running = await ensureDesktopHost(found, { script })
      stopLater(running.pid)
      const again = await ensureDesktopHost(found, { script, home })
      expect(again).toMatchObject({ pid: running.pid, reused: true, hostStatePath: join(old, 'host.json') })
      expect((await lstat(old)).isDirectory()).toBe(true)
      // The packaged app asks for the new place while that Host runs: refused, nothing created there.
      await expect(ensureDesktopHost(desktopLaunchOptions(['--data-dir', now], cwd, env), { script, home })).rejects.toMatchObject({
        code: 'data-dir-move-busy',
      })
      await expect(lstat(now)).rejects.toMatchObject({ code: 'ENOENT' })

      // A new build: the launcher stops that Host, moves the directory, and starts and waits for the Host at the new
      // place (not at the old one, where nothing will ever appear).
      await writeFile(script, `${FAKE_HOST}\n// a newer build\n`)
      const moved = await ensureDesktopHost(found, { script, home, timeoutMs: 15_000 })
      stopLater(moved.pid)
      expect(alive(running.pid)).toBe(false)
      expect(moved.reused).toBe(false)
      expect(moved.hostStatePath).toBe(join(now, 'host.json'))
      expect(moved.notice).toContain(now)
      expect(moved.notice).toContain(REBUILT_NOTICE)
      expect(await readFile(join(now, 'kept.json'), 'utf8')).toBe('{}')
      expect((await lstat(old)).isFile()).toBe(true)
      const launched = JSON.parse(await readFile(join(now, `launch-${moved.pid}.json`), 'utf8')) as { argv: string[] }
      expect(launched.argv.slice(0, 2)).toEqual(['--data-dir', now])
      expect(alive(moved.pid)).toBe(true)

      // A launch that still names the old place (a record from before the move) reaches the Host where the data is.
      const stale = await ensureDesktopHost(desktopLaunchOptions(['--data-dir', old], cwd, env), { script, home })
      expect(stale).toMatchObject({ pid: moved.pid, reused: true, hostStatePath: join(now, 'host.json') })
    },
    90_000,
  )

  it('launches the Host without adding a URL or token to its environment', async () => {
    const root = await directory()
    const dataDir = join(root, 'data')
    const parent = cleanEnvironment({
      LATCH_DESKTOP_URL: 'http://127.0.0.1:1/link/#token=leak',
      ELECTRON_RUN_AS_NODE: '1',
    })
    const options = desktopLaunchOptions(['--data-dir', dataDir, '--demo'], root, parent)
    const host = await ensureDesktopHost(options, { script: await fakeHostScript(), timeoutMs: 10_000 })
    stopLater(host.pid)
    expect(host).toMatchObject({ reused: false, hostId: FAKE_HOST_ID, info: { pid: host.pid, instanceId: host.instanceId } })
    const launch = JSON.parse(await readFile(join(dataDir, `launch-${host.pid}.json`), 'utf8')) as {
      argv: string[]
      execArgv: string[]
      env: Record<string, string>
    }
    expect(launch.argv).toEqual(['--data-dir', dataDir, '--demo'])
    expect(launch.execArgv).toEqual(['--disable-sigusr1'])
    expect(launch.env.LATCH_DESKTOP_URL).toBeUndefined()
    expect(launch.env.ELECTRON_RUN_AS_NODE).toBeUndefined()
    const added = Object.keys(launch.env).filter(name => !(name in parent) && name !== '__CF_USER_TEXT_ENCODING')
    expect(added).toEqual([])
    for (const [name, value] of Object.entries(launch.env)) {
      for (const marker of SECRET_MARKERS) expect(value, name).not.toContain(marker)
    }
    expect((await stat(join(dataDir, 'host.log'))).mode & 0o777).toBe(0o600)

    const reused = await ensureDesktopHost(options, { script: await fakeHostScript() })
    expect(reused).toMatchObject({ reused: true, pid: host.pid, instanceId: host.instanceId })
  })

  it('records how it started the Host, without the launch when the environment carries Host settings', async () => {
    const root = await directory()
    const script = await fakeHostScript()
    const dataDir = join(root, 'data')
    const options = desktopLaunchOptions(['--data-dir', dataDir, '--demo'], root, cleanEnvironment({ LATCH_DATA_DIR: join(root, 'x') }))
    expect(options.repeatable).toBe(true)
    const host = await ensureDesktopHost(options, { script, timeoutMs: 10_000 })
    stopLater(host.pid)
    const recordPath = join(dataDir, DESKTOP_LAUNCH_FILE)
    expect((await stat(recordPath)).mode & 0o777).toBe(0o600)
    expect(JSON.parse(await readFile(recordPath, 'utf8'))).toEqual({
      version: 1,
      pid: host.pid,
      hostId: FAKE_HOST_ID,
      launch: { node: process.execPath, nodeArgs: [], script, args: ['--data-dir', dataDir, '--demo'], cwd: root },
    })
    // Reusing the Host leaves the record of the launch that started it.
    await ensureDesktopHost(desktopLaunchOptions(['--data-dir', dataDir, '--harness', 'other'], root, cleanEnvironment()), { script })
    expect(JSON.parse(await readFile(recordPath, 'utf8'))).toMatchObject({
      pid: host.pid,
      launch: { args: ['--data-dir', dataDir, '--demo'] },
    })

    // The desktop app runs without Host settings in its environment, so it could not start this Host the same way.
    for (const name of ['MODEL', 'API_KEY', 'TLS_CERT', 'PORT', 'WORKSPACE', 'AGENTS_DIR']) {
      expect(hostSettingsInEnvironment({ [`LATCH_${name}`]: 'x' }), name).toBe(true)
    }
    // The data directory becomes an argument; other LATCH_ variables (a build's Go toolchain, test switches) are no settings.
    expect(
      hostSettingsInEnvironment({ LATCH_DATA_DIR: 'x', LATCH_DESKTOP_URL: 'x', LATCH_RELAY_GO: 'go', LATCH_VISUAL_BASELINE: '1' }),
    ).toBe(false)
    const other = join(root, 'other')
    const fromEnvironment = desktopLaunchOptions(['--data-dir', other], root, { ...cleanEnvironment(), LATCH_MODEL: 'gpt-test' })
    expect(fromEnvironment.repeatable).toBe(false)
    const second = await ensureDesktopHost(fromEnvironment, { script, timeoutMs: 10_000 })
    stopLater(second.pid)
    expect(JSON.parse(await readFile(join(other, DESKTOP_LAUNCH_FILE), 'utf8'))).toEqual({
      version: 1,
      pid: second.pid,
      hostId: FAKE_HOST_ID,
      launch: null,
    })
  })

  it('restarts an idle Host it started from an older build, and keeps a busy one or one it did not start', async () => {
    const root = await directory()
    const script = await fakeHostScript()
    const dataDir = join(root, 'data')
    const options = desktopLaunchOptions(['--data-dir', dataDir], root, cleanEnvironment())
    const first = await ensureDesktopHost(options, { script, timeoutMs: 10_000 })
    stopLater(first.pid)
    // The same build: reused as before, and with no flags of this launch's own there is nothing to say.
    const same = await ensureDesktopHost(options, { script })
    expect(same).toMatchObject({ pid: first.pid, reused: true })
    expect(same.notice).toBeUndefined()
    const stopIo = { cwd: root, env: cleanEnvironment(), program: 'pnpm latch', out: vi.fn(), error: vi.fn() }
    expect(await runStop([...options.args, '--reason', 'restart'], stopIo, 'earlier-instance')).toBe(1)
    expect(stopIo.error).toHaveBeenCalledWith(expect.stringContaining('已变化'))
    expect(alive(first.pid)).toBe(true)

    // A rebuild while a session waits for an approval: kept, and said so.
    const rebuild = (mark: string) => writeFile(script, `${FAKE_HOST}\n// ${mark}\n`)
    await rebuild('second build')
    await writeFile(join(dataDir, 'busy.json'), JSON.stringify({ running: 0, waiting: 1 }))
    const busy = await ensureDesktopHost(options, { script })
    expect(busy).toMatchObject({ pid: first.pid, reused: true })
    expect(busy.notice?.split('\n')[0]).toBe('检测到新的构建，但有会话正在运行或等待审批，未重启 Host；结束后在 Latch 中点「重启 Latch」。')
    expect(alive(first.pid)).toBe(true)

    // Subagents that go on after their turn are work too, for a plain stop as well; commands left running are not.
    await writeFile(join(dataDir, 'busy.json'), JSON.stringify({ running: 0, waiting: 0, backgroundTasks: 1, backgroundCommands: 1 }))
    expect(await runStop(options.args, stopIo, first.instanceId)).toBe(1)
    expect(stopIo.error).toHaveBeenLastCalledWith(expect.stringContaining('有 1 个会话仍在后台工作'))
    expect((await ensureDesktopHost(options, { script })).notice).toContain('有会话仍在后台工作，未重启 Host')
    expect(alive(first.pid)).toBe(true)

    for (const extra of [{ terminals: 1 }, { restartBlocked: true }]) {
      await writeFile(join(dataDir, 'busy.json'), JSON.stringify({ running: 0, waiting: 0, ...extra }))
      expect(await runStop([...options.args, '--reason', 'restart'], stopIo, first.instanceId)).toBe(1)
      expect(await ensureDesktopHost(options, { script })).toMatchObject({
        pid: first.pid,
        reused: true,
        notice: expect.stringContaining('未完成的操作'),
      })
    }
    await rm(join(dataDir, 'busy.json'))
    // A live, idle Host must survive a preflight refusal, even for an explicit upgrade.
    const marker = join(dataDir, 'host-format.json')
    await writeFile(marker, JSON.stringify({ v: 1, revision: 999, actions: 'a'.repeat(64) }))
    await expect(ensureDesktopHost({ ...options, allowUpgrade: true }, { script })).rejects.toMatchObject({ code: 'host-format-newer' })
    expect(await probeDesktopHost(dataDir)).toMatchObject({ pid: first.pid })
    await rm(marker)

    // Idle: stopped (announced, SIGTERM, waited for) and started again from the build on disk.
    const restarted = await ensureDesktopHost(options, { script, timeoutMs: 10_000 })
    stopLater(restarted.pid)
    expect(restarted.reused).toBe(false)
    expect(restarted.notice).toBe(REBUILT_NOTICE)
    expect(restarted.pid).not.toBe(first.pid)
    expect(alive(first.pid)).toBe(false)
    expect(JSON.parse(await readFile(join(dataDir, DESKTOP_LAUNCH_FILE), 'utf8'))).toMatchObject({ pid: restarted.pid })
    expect(await ensureDesktopHost(options, { script })).toMatchObject({ pid: restarted.pid, reused: true })

    // A Host the record does not name is kept and identified as a different build.
    await rebuild('third build')
    const recordPath = join(dataDir, DESKTOP_LAUNCH_FILE)
    const record = JSON.parse(await readFile(recordPath, 'utf8'))
    await writeFile(recordPath, JSON.stringify({ ...record, pid: restarted.pid + 1 }))
    const foreign = await ensureDesktopHost(options, { script })
    expect(foreign).toMatchObject({ pid: restarted.pid, reused: true })
    expect(foreign.notice).toContain('另一构建')
    // Settings from the environment that this launch does not have: kept, rather than started without them.
    await writeFile(recordPath, JSON.stringify({ ...record, launch: null }))
    const environment = await ensureDesktopHost(options, { script })
    expect(environment).toMatchObject({ pid: restarted.pid, reused: true })
    expect(environment.notice).toContain('设置来自环境变量，未重启')
    expect(environment.notice).toContain('在终端中直接运行 pnpm desktop')
    expect(alive(restarted.pid)).toBe(true)
  }, 60_000)

  it('keeps the Host it started when the launch record cannot be written, and says what that means', async () => {
    const root = await directory()
    const script = await fakeHostScript()
    const dataDir = join(root, 'data')
    // A directory in the record's place: the atomic rename onto it fails.
    await mkdir(join(dataDir, DESKTOP_LAUNCH_FILE, 'occupied'), { recursive: true, mode: 0o700 })
    const host = await ensureDesktopHost(desktopLaunchOptions(['--data-dir', dataDir], root, cleanEnvironment()), {
      script,
      timeoutMs: 10_000,
    })
    stopLater(host.pid)
    expect(host.reused).toBe(false)
    expect(host.notice).toBe(
      `无法写入 ${join(dataDir, DESKTOP_LAUNCH_FILE)}（EISDIR）。Host 已启动，但它意外退出后桌面端不会自动重新启动它。`,
    )
    expect(await probeDesktopHost(dataDir, 2_000, host.pid)).toMatchObject({ pid: host.pid })
  })

  it('does not reuse a Host whose socket directory, pid or identity does not check out', async () => {
    const root = await directory()
    const dataDir = join(root, 'data')
    const host = await ensureDesktopHost(desktopLaunchOptions(['--data-dir', dataDir], root, cleanEnvironment()), {
      script: await fakeHostScript(),
      timeoutMs: 10_000,
    })
    stopLater(host.pid)
    const state = (await readHostState(dataDir))!
    expect(await probeDesktopHost(dataDir)).toMatchObject({ pid: host.pid, instanceId: host.instanceId })
    expect(await probeDesktopHost(dataDir, 2_000, host.pid + 1)).toBeUndefined()

    await chmod(join(dataDir, 'run'), 0o755)
    expect(await probeDesktopHost(dataDir)).toBeUndefined()
    await chmod(join(dataDir, 'run'), 0o700)
    expect(await probeDesktopHost(dataDir)).toBeDefined()

    const write = (value: unknown) => writeFile(join(dataDir, 'host.json'), JSON.stringify(value), { mode: 0o600 })
    const exited = spawnSync(process.execPath, ['-e', ''])
    await write({ ...state, pid: exited.pid })
    expect(await probeDesktopHost(dataDir)).toBeUndefined()
    await write({ ...state, instanceId: '00000000-0000-4000-8000-000000000000' })
    expect(await probeDesktopHost(dataDir)).toBeUndefined()
    await write({ pid: state.pid, origin: 'http://127.0.0.1:1', instanceId: state.instanceId })
    expect(await probeDesktopHost(dataDir)).toBeUndefined()
    await write(state)
    expect(await probeDesktopHost(dataDir)).toBeDefined()
  })

  it('refuses a symlinked host.log and stops a Host that never becomes ready', async () => {
    const root = await directory()
    const dataDir = join(root, 'data')
    await mkdir(dataDir, { mode: 0o700 })
    const target = join(root, 'elsewhere.txt')
    await writeFile(target, 'untouched')
    await symlink(target, join(dataDir, 'host.log'))
    await expect(
      ensureDesktopHost(desktopLaunchOptions(['--data-dir', dataDir], root, cleanEnvironment()), { script: await fakeHostScript() }),
    ).rejects.toMatchObject({ code: 'ELOOP' })
    expect(await readFile(target, 'utf8')).toBe('untouched')
    expect((await lstat(join(dataDir, 'host.log'))).isSymbolicLink()).toBe(true)

    const silent = join(root, 'silent.mjs')
    const pidFile = join(root, 'silent.pid')
    await writeFile(
      silent,
      `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`,
    )
    const otherData = join(root, 'other')
    await expect(
      ensureDesktopHost(desktopLaunchOptions(['--data-dir', otherData], root, cleanEnvironment()), { script: silent, timeoutMs: 1_000 }),
    ).rejects.toThrow('Latch 服务启动失败')
    const pid = Number(await readFile(pidFile, 'utf8'))
    await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 5_000 })

    const crashing = join(root, 'crash.mjs')
    await writeFile(crashing, 'process.exit(3)')
    await expect(
      ensureDesktopHost(desktopLaunchOptions(['--data-dir', otherData], root, cleanEnvironment()), { script: crashing, timeoutMs: 10_000 }),
    ).rejects.toThrow(join(otherData, 'host.log'))
  })

  it('says it is starting a Host, and on failure shows the last lines that launch wrote, redacted', async () => {
    const root = await directory()
    const dataDir = join(root, 'data')
    await mkdir(dataDir, { mode: 0o700 })
    await writeFile(join(dataDir, 'host.log'), 'an earlier launch\n', { mode: 0o600 })
    const credential = `ldc1.dev_${'A'.repeat(22)}.${'B'.repeat(43)}`
    const crashing = join(root, 'crash.mjs')
    await writeFile(
      crashing,
      `for (let line = 1; line <= 30; line++) console.error('line ' + line)
console.error('credential ${credential} \\u202e\\u0007end')
process.exit(3)`,
    )
    const progress: number[] = []
    const failure = await ensureDesktopHost(desktopLaunchOptions(['--data-dir', dataDir], root, cleanEnvironment()), {
      script: crashing,
      timeoutMs: 10_000,
      onProgress: elapsed => progress.push(elapsed),
    }).then(
      () => undefined,
      (error: unknown) => (error instanceof Error ? error.message : ''),
    )
    expect(progress[0]).toBe(0)
    const lines = failure!.split('\n')
    expect(lines[0]).toBe(`Latch 服务启动失败，请查看 ${join(dataDir, 'host.log')}`)
    expect(lines[1]).toBe('host.log 最后 20 行：')
    expect(lines.slice(2)).toHaveLength(20)
    expect(lines[2]).toBe('  line 12')
    expect(lines.at(-1)).toBe('  credential [redacted]   end')
    expect(failure).not.toContain('an earlier launch')
    expect(failure).not.toContain('ldc1.')
  })

  it('refuses to start a Host from a checkout that has not been built, before anything runs', async () => {
    const root = await directory()
    const dataDir = join(root, 'data')
    const options = desktopLaunchOptions(['--data-dir', dataDir], root, cleanEnvironment())
    await expect(ensureDesktopHost(options)).rejects.toThrow(`找不到 ${join(root, 'dist', 'start.js')}，请先运行 pnpm build。`)
    // The script alone is not a build: the page it serves is missing.
    await mkdir(join(root, 'dist'))
    await writeFile(join(root, 'dist', 'start.js'), 'process.exit(3)')
    await expect(ensureDesktopHost(options)).rejects.toThrow(`找不到 ${join(root, 'dist', 'web', 'index.html')}，请先运行 pnpm build。`)
    await expect(stat(join(dataDir, 'host.log'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('resolves the data directory once, like the Host, and rejects ambiguous values', async () => {
    const root = await directory()
    expect(desktopLaunchOptions(['--demo', '--data-dir=chosen'], root, { LATCH_DATA_DIR: 'ignored' }).args).toEqual([
      '--data-dir',
      join(root, 'chosen'),
      '--demo',
    ])
    expect(desktopLaunchOptions([], root, { LATCH_DATA_DIR: 'environment' }).dataDir).toBe(join(root, 'environment'))
    await mkdir(join(root, '.runtime'))
    const legacy = desktopLaunchOptions([], root, {})
    expect(legacy.dataDir).toBe(join(root, '.runtime'))
    expect(legacy.warnings.join('\n')).toContain('旧的数据目录')
    expect(legacy.hostStatePath).toBe(join(root, '.runtime', 'host.json'))
    expect(desktopLaunchOptions([], root, { LATCH_DESKTOP_URL: 'http://x/#token=y', PATH: '/bin' }).env).toEqual({ PATH: '/bin' })
    expect(() => desktopLaunchOptions(['--data-dir', '--demo'])).toThrow('requires a value')
    expect(() => desktopLaunchOptions(['--data-dir', 'one', '--data-dir=two'])).toThrow('only be specified once')
  })

  it('says a reused Host ignored a launch only when its flags or settings really differ, naming flags but not values', () => {
    const host = { pid: 41, hostId: 'h1' }
    const args = ['--data-dir', '/d', '--demo', '--workspace=/secret/place']
    const record = { pid: 41, hostId: 'h1', launch: { args } }
    // The same launch again: the running Host already has these flags.
    expect(ignoredLaunch(record, host, { args, repeatable: true })).toBeUndefined()
    // No flags of its own and no settings from the environment: nothing to say.
    expect(ignoredLaunch(record, host, { args: ['--data-dir', '/d'], repeatable: true })).toBeUndefined()
    // Another launch's flags, or a Host this launcher did not start.
    expect(ignoredLaunch(record, host, { args: ['--data-dir', '/d', '--harness', 'codex'], repeatable: true })).toEqual({
      flags: ['--harness'],
      environment: false,
    })
    expect(ignoredLaunch(undefined, host, { args, repeatable: true })).toEqual({ flags: ['--demo', '--workspace'], environment: false })
    expect(ignoredLaunch(undefined, host, { args: ['--data-dir', '/d', '--dev'], repeatable: true })).toBeUndefined()
    expect(ignoredLaunch({ ...record, pid: 7 }, host, { args, repeatable: false })).toEqual({
      flags: ['--demo', '--workspace'],
      environment: true,
    })
    const words = reuseNotice('/d', { flags: ['--demo', '--workspace'], environment: true })
    expect(words).toBe(
      '复用已在运行的 Latch 服务（/d），这次传的 --demo、--workspace 没有应用，环境变量里的 Host 设置没有应用。要改启动配置，请先运行 pnpm stop -- --data-dir /d 停止这个 Latch 服务，或换一个 --data-dir。',
    )
    expect(words).not.toContain('/secret')
  })

  it('treats --port 0 and a matching listening port as satisfied on reuse, and names latch stop in packaged builds', () => {
    const running = {
      pid: 99,
      hostId: 'h1',
      loopbackOrigin: 'http://127.0.0.1:4317',
      info: { loopbackOrigin: 'http://h-test.localhost:4317' },
    }
    const staleRecord = { pid: 41, hostId: 'h1', launch: { args: ['--data-dir', '/d', '--port', '0'] } }
    // Packaged Latch.app internally passes --port 0; reopening after an independent Host restart must not warn on --port.
    expect(ignoredLaunch(staleRecord, running, { args: ['--data-dir', '/d', '--port', '0'], repeatable: true })).toBeUndefined()
    expect(ignoredLaunch(undefined, running, { args: ['--data-dir', '/d', '--port=0'], repeatable: true })).toBeUndefined()
    // An explicit port matching the reused Host's actual loopback port is already satisfied; a different port is reported.
    expect(ignoredLaunch(undefined, running, { args: ['--data-dir', '/d', '--port', '4317'], repeatable: true })).toBeUndefined()
    expect(ignoredLaunch(undefined, running, { args: ['--data-dir', '/d', '--port=4317'], repeatable: true })).toBeUndefined()
    expect(ignoredLaunch(undefined, running, { args: ['--data-dir', '/d', '--port', '8080'], repeatable: true })).toEqual({
      flags: ['--port'],
      environment: false,
    })
    // Other unapplied flags alongside --port 0 are still reported, and malformed or duplicate --port flags are not silently dropped.
    expect(ignoredLaunch(staleRecord, running, { args: ['--data-dir', '/d', '--port', '0', '--demo'], repeatable: true })).toEqual({
      flags: ['--demo'],
      environment: false,
    })
    expect(ignoredLaunch(undefined, running, { args: ['--data-dir', '/d', '--port', 'abc'], repeatable: true })).toEqual({
      flags: ['--port'],
      environment: false,
    })
    expect(ignoredLaunch(undefined, running, { args: ['--data-dir', '/d', '--port', '0', '--port', '4317'], repeatable: true })).toEqual({
      flags: ['--port'],
      environment: false,
    })
    expect(reuseNotice('/d', { flags: ['--port'], environment: false }, true)).toContain('请先运行 latch stop --data-dir /d')
    expect(reuseNotice('/d', { flags: ['--port'], environment: false }, true)).not.toContain('pnpm stop')
  })

  it('gives the shell no Host settings, model keys or debugging hooks', () => {
    expect(
      desktopShellEnvironment({
        PATH: '/bin',
        HOME: '/home/me',
        LANG: 'zh_CN.UTF-8',
        LATCH_API_KEY: 'sk-x',
        LATCH_DATA_DIR: '/d',
        LATCH_DESKTOP_URL: 'http://x/#token=y',
        NODE_OPTIONS: '--inspect',
        ELECTRON_RUN_AS_NODE: '1',
      }),
    ).toEqual({ PATH: '/bin', HOME: '/home/me', LANG: 'zh_CN.UTF-8' })
  })
})

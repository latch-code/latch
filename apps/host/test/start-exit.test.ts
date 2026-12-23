// How the Host program ends: what host.json says afterwards tells the desktop app a crash from a stop
// (docs/ARCHITECTURE.md#host-的生命周期).
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { readHostState } from '../src/host-state.ts'
import { loadOrCreateHostIdentity } from '../src/identity.ts'
import { runtimeDirPath } from '../src/paths.ts'
import { defaultPolicy } from '../src/policy.ts'

const TSX_LOADER = pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href
const START = resolve('apps/host/scripts/start.ts')

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** start.ts in a process of its own, with a plugin whose `activate` is `body`; `flag` is a file for the two to signal by. */
async function start(body: string) {
  const root = await mkdtemp(join(tmpdir(), 'lt-exit-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const dataDir = join(root, 'data')
  const flag = join(root, 'flag')
  await mkdir(dataDir, { mode: 0o700 })
  // Local confirmation off: a test never builds or shows the real helper.
  await writeFile(
    join(dataDir, 'policy.json'),
    JSON.stringify({ ...defaultPolicy(process.platform), presence: { backend: 'none', helperCdhash: null } }),
    { mode: 0o600 },
  )
  const { hostId } = await loadOrCreateHostIdentity(dataDir)
  const runtimeDir = await runtimeDirPath(hostId.slice(0, 8))
  cleanups.push(() => rm(runtimeDir, { recursive: true, force: true }))
  const plugin = join(root, 'plugin.mjs')
  await writeFile(
    plugin,
    `import { existsSync } from 'node:fs'
const until = async () => { while (!existsSync(${JSON.stringify(flag)})) await new Promise(done => setTimeout(done, 25)) }
export default { id: 'exit', name: 'Exit', version: '0.0.1', description: '', async activate() { ${body} } }
`,
  )
  const child = spawn(
    process.execPath,
    [
      '--disable-sigusr1',
      '--import',
      TSX_LOADER,
      START,
      '--data-dir',
      dataDir,
      '--workspace',
      join(root, 'workspace'),
      '--port',
      '0',
      '--demo',
      '--plugin',
      plugin,
    ],
    { cwd: root, env: { PATH: process.env.PATH, HOME: root, SHELL: '/bin/sh', TMPDIR: tmpdir() }, stdio: ['ignore', 'ignore', 'pipe'] },
  )
  let errors = ''
  child.stderr!.on('data', chunk => (errors += String(chunk)))
  const exited = once(child, 'exit') as Promise<[number | null, NodeJS.Signals | null]>
  cleanups.push(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await exited
  })
  const reaches = (check: () => unknown) =>
    expect
      .poll(
        async () => {
          if (child.exitCode !== null || child.signalCode !== null) throw new Error(`the Host ended early: ${errors}`)
          return Boolean(await check())
        },
        { timeout: 30_000 },
      )
      .toBe(true)
  return {
    child,
    exited,
    raise: () => writeFile(flag, ''),
    /** host.json is written: the Host is up. */
    up: () => reaches(() => readHostState(dataDir)),
    /** Inside startServer, which waits for the plugin. */
    starting: () => reaches(() => existsSync(join(dataDir, 'audit', 'audit.jsonl'))),
    state: () => readHostState(dataDir),
    left: () => ({ lock: existsSync(join(dataDir, 'host.lock')), runtime: existsSync(runtimeDir) }),
  }
}

describe('the end of a running Host', () => {
  it('leaves host.json after a fatal error, as a crash does, and gives everything else back', async () => {
    const host = await start(`void until().then(() => setTimeout(() => { throw new Error('broken') }))`)
    await host.up()
    await host.raise()
    expect(await host.exited).toEqual([1, null])
    expect(await host.state()).toMatchObject({ pid: host.child.pid })
    expect(host.left()).toEqual({ lock: false, runtime: false })
  }, 60_000)

  it.each(['SIGTERM', 'SIGINT', 'SIGHUP'] as const)(
    'removes host.json when %s stops it',
    async signal => {
      const host = await start('')
      await host.up()
      host.child.kill(signal)
      expect(await host.exited).toEqual([0, null])
      expect(await host.state()).toBeUndefined()
      expect(host.left()).toEqual({ lock: false, runtime: false })
    },
    60_000,
  )

  it('removes host.json when a fatal error comes up during a stop someone asked for', async () => {
    const host = await start(`process.on('SIGTERM', () => setImmediate(() => { throw new Error('broken') }))`)
    await host.up()
    host.child.kill('SIGTERM')
    expect(await host.exited).toEqual([0, null])
    expect(await host.state()).toBeUndefined()
  }, 60_000)
})

describe('a signal while the Host starts', () => {
  it.each(['SIGTERM', 'SIGHUP'] as const)(
    'closes what %s found started, and never announces the Host',
    async signal => {
      const host = await start('await until()')
      await host.starting()
      host.child.kill(signal)
      await new Promise(done => setTimeout(done, 200))
      await host.raise()
      expect(await host.exited).toEqual([0, null])
      expect(await host.state()).toBeUndefined()
      expect(host.left()).toEqual({ lock: false, runtime: false })
    },
    60_000,
  )

  it('does not wait for a start that hangs', async () => {
    const host = await start('await until()')
    await host.starting()
    const asked = Date.now()
    host.child.kill('SIGTERM')
    expect(await host.exited).toEqual([0, null])
    // The desktop app gives a start it ended ten seconds before it starts another, which needs the lock.
    expect(Date.now() - asked).toBeLessThan(9000)
    expect(host.left().lock).toBe(false)
  }, 60_000)
})

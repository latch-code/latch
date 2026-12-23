// A service process ends with the Host that started it, however that Host ended (docs/PLUGIN-DEVELOPMENT.md#托管服务).
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { SERVICE_LIFELINE, type PluginServices } from '../src/plugin-services.ts'
import { openServices, SERVICE_PLUGIN, serviceDeclaration } from './helpers/plugin-service-host.ts'

const TSX_LOADER = pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href
const SERVER = fileURLToPath(new URL('./fixtures/plugin-service/lib/server.mjs', import.meta.url))
const HOST = fileURLToPath(new URL('./helpers/plugin-service-host.ts', import.meta.url))

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
const gone = (pids: number[], timeout = 5000) => expect.poll(() => pids.filter(alive), { timeout }).toEqual([])

/** The services this test's data directory started, by the pid each wrote as it began. */
async function started(root: string): Promise<number[]> {
  const homes = join(root, 'data', 'plugin-services', 'homes')
  const names = await readdir(homes).catch(() => [] as string[])
  const logs = await Promise.all(names.map(name => readFile(join(homes, name, 'starts.log'), 'utf8').catch(() => '')))
  return logs.flatMap(text => text.split('\n').filter(Boolean)).map(line => Number(line.split(' ')[0]))
}

/** A folder with the package; whatever its services left running is ended with it. */
async function folder(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'latch-lifeline-'))
  cleanup.push(async () => {
    for (const pid of await started(root)) {
      try {
        process.kill(-pid, 'SIGKILL')
      } catch {
        // Gone, as it should be.
      }
    }
    await rm(root, { recursive: true, force: true })
  })
  await mkdir(join(root, 'pkg', 'lib'), { recursive: true })
  await mkdir(join(root, 'workspace'))
  await copyFile(SERVER, join(root, 'pkg', 'lib', 'server.mjs'))
  await writeFile(
    join(root, 'pkg', 'latch-plugin.json'),
    JSON.stringify({
      formatVersion: 1,
      id: SERVICE_PLUGIN,
      name: 'Lifeline',
      version: '1.0.0',
      description: '',
      services: [{ ...serviceDeclaration(), script: './lib/server.mjs' }],
    }),
  )
  return root
}

async function portOf(root: string): Promise<number> {
  const file = JSON.parse(await readFile(join(root, 'data', 'plugin-services', 'ports.json'), 'utf8')) as {
    services: Array<{ port: number }>
  }
  return file.services[0]!.port
}

interface Info {
  pid: number
  child: number
  execArgv: string[]
}
async function infoOf(root: string): Promise<Info> {
  let found: Info | undefined
  await expect
    .poll(
      async () => {
        found = await fetch(`http://127.0.0.1:${await portOf(root)}/info`).then(
          response => response.json() as Promise<Info>,
          () => undefined,
        )
        return found?.pid
      },
      { timeout: 10_000 },
    )
    .toBeGreaterThan(0)
  return found!
}

/** The Host's part in a process of its own, set up and running. */
async function hostProcess(mode: 'class' | 'host', root: string, greeting = 'hello'): Promise<ChildProcess> {
  const child = spawn(process.execPath, ['--disable-sigusr1', '--import', TSX_LOADER, HOST, mode, root, greeting], {
    env: { PATH: process.env.PATH, HOME: root, TMPDIR: tmpdir() },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  cleanup.push(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return
    child.kill('SIGKILL')
    await once(child, 'exit')
  })
  let output = ''
  child.stdout!.on('data', chunk => (output += String(chunk)))
  await expect.poll(() => output.includes('\n') || child.exitCode !== null, { timeout: 15_000 }).toBe(true)
  const ready = JSON.parse(output) as { root?: string }
  if (ready.root) cleanup.push(() => rm(ready.root!, { recursive: true, force: true }))
  return child
}

describe('the lifeline of a service', () => {
  it.each([
    ['a Host', 'class', 'hello'],
    ['a Host, with a process in the group that ignores SIGTERM', 'class', 'stubborn'],
    ['a test Host', 'host', 'hello'],
  ] as const)(
    'ends the whole group when %s is killed',
    async (_name, mode, greeting) => {
      const root = await folder()
      const host = await hostProcess(mode, root, greeting)
      const { pid, child } = await infoOf(root)
      expect([pid, child].filter(alive)).toEqual([pid, child])
      host.kill('SIGKILL')
      await once(host, 'exit')
      await gone([pid, child])
    },
    40_000,
  )

  it('leaves the service as it was: its streams, its Node options, a fork with a channel, and the orderly stop', async () => {
    const root = await folder()
    const services = await openServices(root)
    cleanup.push(() => services.close())
    const { pid, child, execArgv } = await infoOf(root)
    expect(execArgv).toEqual(['--disable-sigusr1'])
    const forked = await fetch(`http://127.0.0.1:${await portOf(root)}/fork`, { signal: AbortSignal.timeout(5000) })
    expect(await forked.json()).toEqual({ execArgv: ['--disable-sigusr1'] })
    expect(services.logs(SERVICE_PLUGIN, 'gateway').lines.map(({ stream, text }) => [stream, text])).toEqual(
      expect.arrayContaining([
        ['stdout', 'starting with token [redacted]'],
        ['stderr', 'greeting hello'],
      ]),
    )
    await services.close()
    expect([pid, child].filter(alive)).toEqual([])
    expect(services.views(SERVICE_PLUGIN, true)).toMatchObject([{ state: 'stopped' }])
  })

  it.each([
    ['with nothing at fd 3', ['ignore', 'ignore', 'ignore'], true],
    ['with a pipe at fd 3 and nothing left to do', ['ignore', 'ignore', 'ignore', 'pipe'], true],
    ['outside a process group of its own', ['ignore', 'ignore', 'ignore', 'pipe'], false],
  ] as const)('keeps no process alive and ends none %s', async (_name, stdio, detached) => {
    const child = spawn(process.execPath, [SERVICE_LIFELINE, '-e', 'setTimeout(() => {}, 200)'], { stdio: [...stdio], detached })
    cleanup.push(async () => void child.kill('SIGKILL'))
    // Outside a group of its own the end of the pipe means nothing to it.
    if (!detached) (child.stdio[3] as unknown as { destroy(): void }).destroy()
    expect(await once(child, 'exit')).toEqual([0, null])
  })
})

describe('a service whose port is taken', () => {
  /** Something else listens on the port kept for the service. */
  async function taken(root: string): Promise<{ port: number; free(): Promise<void> }> {
    const blocker = createServer()
    blocker.listen(0, '127.0.0.1')
    await once(blocker, 'listening')
    const free = () => new Promise<void>(done => blocker.close(() => done()))
    cleanup.push(free)
    const { port } = blocker.address() as AddressInfo
    await mkdir(join(root, 'data', 'plugin-services'), { recursive: true })
    await writeFile(
      join(root, 'data', 'plugin-services', 'ports.json'),
      JSON.stringify({ v: 1, services: [{ pluginId: SERVICE_PLUGIN, owner: 'startup', serviceId: 'gateway', port }] }),
    )
    return { port, free }
  }
  const view = (services: PluginServices) => services.views(SERVICE_PLUGIN, true)![0]

  it('starts on it once it is free again', async () => {
    const root = await folder()
    const { port, free } = await taken(root)
    const services = await openServices(root)
    cleanup.push(() => services.close())
    expect(view(services)).toMatchObject({ state: 'starting', port })
    await new Promise(done => setTimeout(done, 2000))
    await free()
    await expect.poll(() => view(services), { timeout: 10_000 }).toMatchObject({ state: 'running', port, restarts: 0 })
    expect(await started(root)).toHaveLength(1)
  })

  it('says so when it stays taken, and stops waiting when it is stopped', async () => {
    const root = await folder()
    const { port, free } = await taken(root)
    const services = await openServices(root, 'hello', { portWaitsMs: [50, 100, 150] })
    cleanup.push(() => services.close())
    await expect.poll(() => view(services), { timeout: 5000 }).toMatchObject({ state: 'port-in-use', port, restarts: 0 })

    // Asked again, it waits again; closed meanwhile, it does not start on the port that comes free.
    await services.restart(SERVICE_PLUGIN, 'gateway', { listener: 'host' })
    expect(view(services)).toMatchObject({ state: 'starting' })
    await services.close()
    expect(view(services)).toMatchObject({ state: 'stopped' })
    await free()
    await new Promise(done => setTimeout(done, 400))
    expect(view(services)).toMatchObject({ state: 'stopped' })
    expect(await started(root)).toEqual([])
  })
})

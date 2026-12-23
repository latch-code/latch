// Services a plugin package declares (docs/PLUGIN-DEVELOPMENT.md#托管服务): a `.mjs` file of the package, run with the
// Host's own Node on a loopback port the Host picks once and keeps, in a private home per installation. Only reviewed
// package code runs: the script is part of the execution hash confirmed at apply. It has the Host user's permissions;
// nothing here is a sandbox.
//
// A generation of the plugin claims its services once its modules activated; the generation the registry publishes runs
// them, so a candidate activating beside the running one never competes for the port. Starting is on record first.
import { spawn, type ChildProcess } from 'node:child_process'
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { createServer, type Socket } from 'node:net'
import { join } from 'node:path'
import { z } from 'zod'
import type {
  PluginServiceDeclaration,
  PluginServiceError,
  PluginServiceLogs,
  PluginServiceState,
  PluginServiceView,
} from '@latch-code/protocol'
import { AppError, type PluginContext, type PluginSettings } from '@latch-code/sdk'
import { redactKnownSecrets, sha256Hex, writeFileAtomic } from '@latch-code/core/node-kit'
import type { AuditActor } from './audit.ts'
import { signal } from './git-delivery.ts'
import { serverEnvironment } from './mcp.ts'
import { DEFAULT_STARTUP_TIMEOUT_MS, placeholders, serviceScript, usesTokenFile } from './plugin-services-schema.ts'
import { newServiceToken, type OfferTokens } from './plugin-service-tokens.ts'

export const PLUGIN_SERVICES_DIRECTORY = 'plugin-services'
const PORTS_FILE = 'ports.json'
const HOMES = 'homes'
const LOG_LINES = 200
const LOG_LINE_CHARS = 1000
/** A partial line longer than this is cut and kept as a line. */
const PARTIAL_CHARS = 8192
const MAX_ENTRIES = 512

export interface PluginServiceTimings {
  /** Wait before each automatic restart; one more crash within `crashWindowMs` than there are waits means failed. */
  backoffMs: readonly number[]
  crashWindowMs: number
  /** Wait before each look at a port something else holds; still taken after the last means `port-in-use`. */
  portWaitsMs: readonly number[]
  /** Between readiness polls while starting. */
  startPollMs: number
  /** Between health checks while running; three failures in a row count as a crash. */
  healthIntervalMs: number
  healthRequestMs: number
  /** After SIGTERM to the process group, until SIGKILL. */
  killGraceMs: number
}
const DEFAULT_TIMINGS: PluginServiceTimings = {
  backoffMs: [2000, 4000, 8000],
  crashWindowMs: 10 * 60_000,
  portWaitsMs: [1000, 2000, 3000, 4000, 5000],
  startPollMs: 250,
  healthIntervalMs: 10_000,
  healthRequestMs: 2000,
  killGraceMs: 10_000,
}
const HEALTH_FAILURES = 3

/**
 * Ends a service with its Host, whatever ended the Host. Only the Host holds the other end of the service's fd 3 and it
 * never writes there, so that pipe closing means the Host is gone: the service's process group gets SIGTERM and, once the
 * service exits or after two seconds, SIGKILL, as the group can hold a process that ignores the first.
 *
 * Node runs it before the service's script. It is a `data:` URL rather than a file, so it needs no build entry and no
 * path that differs between a checkout, `dist/`, the npm package and the app. A `fork` in the service would pass the
 * option on, to a child whose fd 3 is its IPC channel: it takes itself out of `process.execArgv`, and does nothing
 * outside the leader of a group. libuv makes the pipe a socket pair; with none, fd 3 is Node's own kqueue or epoll.
 */
const LIFELINE_SCRIPT = `
import { fstatSync } from 'node:fs'
import { Socket } from 'node:net'
import { isMainThread } from 'node:worker_threads'
const signalGroup = name => { try { return process.kill(-process.pid, name) } catch { return false } }
const connected = () => { try { return fstatSync(3).isSocket() } catch { return false } }
if (isMainThread) {
  const at = process.execArgv.indexOf('--import=' + import.meta.url)
  if (at >= 0) process.execArgv.splice(at, 1)
  if (signalGroup(0) && connected()) {
    let ended = false
    const end = () => {
      if (ended) return
      ended = true
      process.on('SIGTERM', () => {})
      process.on('exit', () => signalGroup('SIGKILL'))
      signalGroup('SIGTERM')
      setTimeout(() => signalGroup('SIGKILL'), 2000).unref()
    }
    new Socket({ fd: 3, readable: true, writable: false }).on('error', end).on('end', end).on('close', end).resume().unref()
  }
}
`
/** The Node option that gives a service its lifeline; it holds no secret, as anyone can read a command line. */
export const SERVICE_LIFELINE = `--import=data:text/javascript,${encodeURIComponent(LIFELINE_SCRIPT)}`

/** What a package hands the Host once its modules activated (plugin-packages.ts). */
export interface PluginServiceHost {
  claim(input: { pluginId: string; root: string; services: readonly PluginServiceDeclaration[]; context: PluginContext }): void
}

type AuditEvent =
  | { action: 'plugin.service.started'; detail: { pluginId: string; serviceId: string; port: number; restarts: number } }
  | { action: 'plugin.service.stopped'; detail: { pluginId: string; serviceId: string } }
  | { action: 'plugin.service.failed'; detail: { pluginId: string; serviceId: string; reason: PluginServiceError; restarts: number } }
  | { action: 'plugin.service.port-changed'; detail: { pluginId: string; serviceId: string; port: number } }

export interface PluginServicesOptions {
  dataDir: string
  /** Private and removed with the Host's runtime directory: each run's secret files go in a directory of their own here. */
  tmpRoot: string
  /** Whose service this is: an asset's install identity, `startup` for a `--plugin` package; the settings' rule. */
  owner(pluginId: string): string | undefined
  /** Whether the registry publishes an enabled generation of the plugin now. */
  enabled(pluginId: string): boolean
  audit(event: AuditEvent & { actor: AuditActor; target: string }): Promise<unknown>
  log(text: string): void
  /** A service's state changed: offers and clients read again. */
  changed(): void
  timings?: Partial<PluginServiceTimings>
  hostEnv?: NodeJS.ProcessEnv
  /**
   * Where the Host finds programs (its command search, the person's login-shell PATH): a service's PATH, as an MCP
   * server's, so a service script can start a CLI the person installed.
   */
  directories?: () => readonly string[]
}

const HOST_ACTOR: AuditActor = { listener: 'host' }

interface Generation {
  pluginId: string
  owner: string
  root: string
  services: readonly PluginServiceDeclaration[]
  settings: PluginSettings
  released: boolean
}

interface Running {
  child: ChildProcess
  pid: number
  runDir: string
  exited: Promise<void>
  /** Set once the Host ends it: its exit is then not a crash. */
  ending: boolean
  /** Its own `lst1.` token, when it reads one through `{tokenFile}`: gone with the process. */
  token?: string
  /** The code it exited with, once it did by itself. */
  code?: number | null
  healthTimer?: ReturnType<typeof setTimeout>
}

interface Slot {
  pluginId: string
  serviceId: string
  gen?: Generation
  state: PluginServiceState
  error?: PluginServiceError
  startedAt?: string
  restarts: number
  crashes: number[]
  running?: Running
  retry?: ReturnType<typeof setTimeout>
  /** Bumped by every start and stop, so a poll or retry of an earlier one does nothing. */
  epoch: number
  logs: PluginServiceLogs['lines']
  port?: number
}

const portsFile = z.strictObject({
  v: z.literal(1),
  services: z
    .array(
      z.strictObject({
        pluginId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u),
        owner: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u),
        serviceId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u),
        port: z.number().int().min(1024).max(65_535),
      }),
    )
    .max(MAX_ENTRIES),
})
type PortsFile = z.infer<typeof portsFile>

const slotKey = (pluginId: string, serviceId: string) => `${pluginId}\0${serviceId}`
/** A home's directory name: one per installation and service, the same on a case-insensitive disk. */
const homeName = (pluginId: string, owner: string, serviceId: string) =>
  sha256Hex(`latch-plugin-service-home-v1\0${pluginId}\0${owner}\0${serviceId}`).slice(0, 32)

/** A free loopback port as the system hands one out now. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(() => (typeof address === 'object' && address ? resolve(address.port) : reject(new Error('no port'))))
    })
  })
}

/** Whether something already listens on the port on loopback. */
function portInUse(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const server = createServer()
    server.once('error', () => resolve(true))
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(false)))
  })
}

/** One `GET` on loopback with the Host's own client, not the egress fetch: 2xx or not. */
function healthy(port: number, path: string, timeoutMs: number): Promise<boolean> {
  return new Promise(resolve => {
    const req = request({ host: '127.0.0.1', port, path, method: 'GET', agent: false, timeout: timeoutMs }, res => {
      res.resume()
      resolve((res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300)
    })
    req.once('timeout', () => req.destroy())
    req.once('error', () => resolve(false))
    req.end()
  })
}

/** Whether any process of the group is left: `kill(-pgid, 0)` fails with ESRCH only once none is. */
function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms).unref())

export class PluginServices implements PluginServiceHost, OfferTokens {
  private readonly timings: PluginServiceTimings
  private readonly generations = new Map<string, Generation[]>()
  /** The generation the registry published, as of its last change; a candidate that claimed since is not it yet. */
  private readonly published = new Map<string, Generation>()
  private readonly slots = new Map<string, Slot>()
  private readonly queues = new Map<string, Promise<unknown>>()
  private ports: PortsFile
  private portWrites: Promise<unknown> = Promise.resolve()
  private closing = false

  private constructor(
    private readonly options: PluginServicesOptions,
    private readonly directory: string,
    ports: PortsFile,
  ) {
    this.timings = { ...DEFAULT_TIMINGS, ...options.timings }
    this.ports = ports
  }

  static async open(options: PluginServicesOptions): Promise<PluginServices> {
    const directory = join(options.dataDir, PLUGIN_SERVICES_DIRECTORY)
    for (const path of [directory, join(directory, HOMES)]) {
      await mkdir(path, { recursive: true, mode: 0o700 })
      const info = await lstat(path)
      if (!info.isDirectory() || info.isSymbolicLink()) throw new AppError(500, 'plugin-services-insecure', '插件服务的目录不安全。')
      await chmod(path, 0o700)
    }
    let raw: unknown
    try {
      raw = JSON.parse(await readFile(join(directory, PORTS_FILE), 'utf8')) as unknown
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new AppError(500, 'config-corrupt', '插件服务的端口记录无法读取。')
    }
    const parsed = raw === undefined ? { success: true as const, data: { v: 1 as const, services: [] } } : portsFile.safeParse(raw)
    if (!parsed.success) throw new AppError(500, 'config-corrupt', '插件服务的端口记录格式无效。')
    await chmod(join(directory, PORTS_FILE), 0o600).catch(() => {})
    return new PluginServices(options, directory, parsed.data)
  }

  // --- generations -------------------------------------------------------------------------------------------------

  claim({ pluginId, root, services, context }: Parameters<PluginServiceHost['claim']>[0]): void {
    const owner = this.options.owner(pluginId)
    if (owner === undefined) throw new AppError(409, 'plugin-services-unavailable', '这个插件不能运行服务。')
    const gen: Generation = { pluginId, owner, root, services, settings: context.settings, released: false }
    for (const service of services)
      for (const offer of service.offers ?? [])
        context.registerModelService({
          id: offer.id,
          name: offer.name,
          kind: offer.kind,
          // Its own token is the key: the person never types one.
          ...(usesTokenFile(service) ? { requiresKey: false } : offer.requiresKey === undefined ? {} : { requiresKey: offer.requiresKey }),
          help: `随「${service.title}」运行。`,
          endpoint: () => {
            const slot = this.slots.get(slotKey(pluginId, service.id))
            return slot?.gen === gen && slot.state === 'running' && slot.port !== undefined
              ? `http://127.0.0.1:${slot.port}${offer.path}`
              : undefined
          },
        })
    this.generations.set(pluginId, [...(this.generations.get(pluginId) ?? []), gen])
    // Before the generation's own disposers: its services stop before the package copy they run from goes.
    context.onDispose(() => this.release(gen))
  }

  private release(gen: Generation): Promise<void> {
    gen.released = true
    if (this.published.get(gen.pluginId) === gen) this.published.delete(gen.pluginId)
    this.generations.set(
      gen.pluginId,
      (this.generations.get(gen.pluginId) ?? []).filter(item => item !== gen),
    )
    return this.serial(gen.pluginId, async () => {
      for (const slot of this.slotsOf(gen.pluginId)) if (slot.gen === gen) await this.stop(slot)
    })
  }

  /** The registry changed what it publishes for this plugin: the current generation's services run, no other's. */
  reconcile(pluginId: string): Promise<void> {
    // Read now, as the registry tells it: the newest claim is what it just published.
    const newest = this.options.enabled(pluginId) ? (this.generations.get(pluginId) ?? []).filter(gen => !gen.released).at(-1) : undefined
    if (newest) this.published.set(pluginId, newest)
    else this.published.delete(pluginId)
    return this.serial(pluginId, async () => {
      const current = this.current(pluginId)
      for (const slot of this.slotsOf(pluginId)) if (slot.gen && slot.gen !== current) await this.stop(slot)
      if (!current || this.closing) return
      for (const slot of this.slotsOf(pluginId))
        if (!current.services.some(service => service.id === slot.serviceId)) this.slots.delete(slotKey(pluginId, slot.serviceId))
      for (const service of current.services) {
        const slot = this.slot(pluginId, service.id)
        if (slot.gen === current && slot.state !== 'stopped') continue
        slot.gen = current
        slot.restarts = 0
        slot.crashes = []
        delete slot.error
        await this.start(slot, HOST_ACTOR)
      }
    })
  }

  private current(pluginId: string): Generation | undefined {
    const gen = this.published.get(pluginId)
    return gen && !gen.released && this.options.enabled(pluginId) ? gen : undefined
  }

  private slot(pluginId: string, serviceId: string): Slot {
    const key = slotKey(pluginId, serviceId)
    let slot = this.slots.get(key)
    if (!slot) {
      slot = { pluginId, serviceId, state: 'stopped', restarts: 0, crashes: [], epoch: 0, logs: [] }
      this.slots.set(key, slot)
    }
    return slot
  }

  private slotsOf(pluginId: string): Slot[] {
    return [...this.slots.values()].filter(slot => slot.pluginId === pluginId)
  }

  private serial<T>(pluginId: string, work: () => Promise<T>): Promise<T> {
    const run = (this.queues.get(pluginId) ?? Promise.resolve()).then(work)
    const settled = run.catch(() => {})
    this.queues.set(pluginId, settled)
    void settled.then(() => {
      if (this.queues.get(pluginId) === settled) this.queues.delete(pluginId)
    })
    return run
  }

  // --- what devices see --------------------------------------------------------------------------------------------

  /** The services the plugin's current (or last) generation declares; undefined when it declares none. */
  views(pluginId: string, local: boolean): PluginServiceView[] | undefined {
    const gen = this.current(pluginId)
    const declared = gen?.services ?? this.slotsOf(pluginId).map(slot => slot.gen?.services.find(item => item.id === slot.serviceId))
    const services = declared.filter((item): item is PluginServiceDeclaration => item !== undefined)
    if (!services.length) return undefined
    return services.map(service => {
      const slot = this.slots.get(slotKey(pluginId, service.id))
      return {
        id: service.id,
        title: service.title,
        state: slot?.state ?? 'stopped',
        ...(local && slot?.port !== undefined ? { port: slot.port } : {}),
        ...(slot?.startedAt && slot.state === 'running' ? { startedAt: slot.startedAt } : {}),
        restarts: slot?.restarts ?? 0,
        ...(slot?.error ? { error: slot.error } : {}),
      }
    })
  }

  /**
   * The token of the service that offers `offerId` of the running generation, with the offer's address on its current
   * port: only while that service runs, reads `{tokenFile}`, and has passed its health check.
   */
  offerToken(pluginId: string, offerId: string): { token: string; baseURL: string } | undefined {
    const gen = this.current(pluginId)
    const service = gen?.services.find(item => item.offers?.some(offer => offer.id === offerId))
    const offer = service?.offers?.find(item => item.id === offerId)
    const slot = service && this.slots.get(slotKey(pluginId, service.id))
    const token = slot?.running?.token
    if (!offer || !slot || slot.gen !== gen || slot.state !== 'running' || slot.port === undefined || !token) return undefined
    return { token, baseURL: `http://127.0.0.1:${slot.port}${offer.path}` }
  }

  /**
   * Connection details for one of `pluginId`'s own declared services of the running generation, for that plugin's own
   * Host module only. `token` is included only while the service runs with `{tokenFile}` and has passed its health check.
   */
  connection(
    pluginId: string,
    serviceId: string,
  ): { baseURL: string; port: number; state: PluginServiceState; token?: string } | undefined {
    const gen = this.current(pluginId)
    const service = gen?.services.find(item => item.id === serviceId)
    if (!gen || !service) return undefined
    const slot = this.slots.get(slotKey(pluginId, serviceId))
    if (!slot || slot.gen !== gen || slot.port === undefined) return undefined
    const token = slot.state === 'running' ? slot.running?.token : undefined
    return {
      baseURL: `http://127.0.0.1:${slot.port}`,
      port: slot.port,
      state: slot.state,
      ...(token ? { token } : {}),
    }
  }

  /** The declared service IDs of the generation that runs now, for the plugin list. */
  declared(pluginId: string): string[] {
    return (this.current(pluginId)?.services ?? []).map(service => service.id)
  }

  logs(pluginId: string, serviceId: string): PluginServiceLogs {
    const slot = this.known(pluginId, serviceId)
    return { lines: structuredClone(slot.logs) }
  }

  /**
   * The login a service of the running generation declares. It runs as the person would run it in their own terminal,
   * with their own `HOME`: the login of their command-line tool, not one kept in the service's home. Undefined when the
   * service declares none or does not run now.
   */
  loginOf(pluginId: string, serviceId: string): { command: string; args: readonly string[] } | undefined {
    const service = this.current(pluginId)?.services.find(item => item.id === serviceId)
    if (!service?.login) return undefined
    return { command: service.login.command, args: [...service.login.args] }
  }

  private known(pluginId: string, serviceId: string): Slot {
    const views = this.views(pluginId, false)
    if (!views?.some(view => view.id === serviceId)) throw new AppError(404, 'plugin-service-not-found', '这个插件没有这项服务。')
    return this.slot(pluginId, serviceId)
  }

  // --- what a person does ------------------------------------------------------------------------------------------

  /** 重启: stops it if it runs and starts it again, with a fresh count of automatic restarts. */
  restart(pluginId: string, serviceId: string, actor: AuditActor): Promise<void> {
    this.known(pluginId, serviceId)
    return this.serial(pluginId, async () => {
      const current = this.current(pluginId)
      if (!current?.services.some(service => service.id === serviceId))
        throw new AppError(409, 'plugin-service-stopped', '插件没有启用，服务不能启动。')
      const slot = this.slot(pluginId, serviceId)
      await this.stop(slot)
      slot.gen = current
      slot.restarts = 0
      slot.crashes = []
      delete slot.error
      await this.start(slot, actor)
    })
  }

  /** 换端口: a new loopback port, kept from now on, on record before it is used; the service starts again on it. */
  changePort(pluginId: string, serviceId: string, actor: AuditActor): Promise<void> {
    this.known(pluginId, serviceId)
    return this.serial(pluginId, async () => {
      const current = this.current(pluginId)
      if (!current?.services.some(service => service.id === serviceId))
        throw new AppError(409, 'plugin-service-stopped', '插件没有启用，服务不能换端口。')
      const slot = this.slot(pluginId, serviceId)
      const port = await this.unusedPort()
      // On record first: a refused record leaves the service as it was.
      await this.options.audit({
        action: 'plugin.service.port-changed',
        actor,
        target: pluginId,
        detail: { pluginId, serviceId, port },
      })
      await this.stop(slot)
      await this.savePort(pluginId, current.owner, serviceId, port)
      slot.gen = current
      slot.restarts = 0
      slot.crashes = []
      delete slot.error
      await this.start(slot, actor)
    })
  }

  /** The plugin's installation is gone: its ports and homes go with it. */
  async removeData(drop: (pluginId: string, owner: string) => boolean): Promise<void> {
    // A stop the registry asked for (a retired generation) settles first: no process runs in a home being removed.
    await Promise.all([...this.queues.values()])
    for (const [key, slot] of this.slots)
      if (slot.gen && !slot.running && drop(slot.pluginId, slot.gen.owner) && !this.current(slot.pluginId)) this.slots.delete(key)
    const gone = this.ports.services.filter(item => drop(item.pluginId, item.owner))
    if (!gone.length) return
    await this.writePorts(file => ({ ...file, services: file.services.filter(item => !drop(item.pluginId, item.owner)) }))
    for (const item of gone)
      await rm(join(this.directory, HOMES, homeName(item.pluginId, item.owner, item.serviceId)), { recursive: true, force: true })
  }

  /** Every service stops; nothing starts after this. */
  async close(): Promise<void> {
    this.closing = true
    await Promise.all(
      [...new Set([...this.slots.values()].map(slot => slot.pluginId))].map(pluginId =>
        this.serial(pluginId, async () => {
          for (const slot of this.slotsOf(pluginId)) await this.stop(slot)
        }),
      ),
    )
  }

  // --- ports -------------------------------------------------------------------------------------------------------

  private async portOf(pluginId: string, owner: string, serviceId: string): Promise<number> {
    const saved = this.ports.services.find(item => item.pluginId === pluginId && item.owner === owner && item.serviceId === serviceId)
    if (saved) return saved.port
    const port = await this.unusedPort()
    await this.savePort(pluginId, owner, serviceId, port)
    return port
  }

  /** A free port no other service keeps, so two services never share one. */
  private async unusedPort(): Promise<number> {
    for (let attempt = 0; attempt < 16; attempt++) {
      const port = await freePort()
      if (port >= 1024 && !this.ports.services.some(item => item.port === port)) return port
    }
    throw new AppError(503, 'plugin-service-port', '没有可用的本机端口。')
  }

  private savePort(pluginId: string, owner: string, serviceId: string, port: number): Promise<void> {
    return this.writePorts(file => ({
      ...file,
      services: [
        ...file.services.filter(item => !(item.pluginId === pluginId && item.owner === owner && item.serviceId === serviceId)),
        { pluginId, owner, serviceId, port },
      ],
    }))
  }

  private writePorts(edit: (file: PortsFile) => PortsFile): Promise<void> {
    const run = this.portWrites.then(async () => {
      const next = portsFile.parse(edit(structuredClone(this.ports)))
      await writeFileAtomic(join(this.directory, PORTS_FILE), `${JSON.stringify(next, null, 2)}\n`)
      this.ports = next
    })
    this.portWrites = run.catch(() => {})
    return run
  }

  // --- one process -------------------------------------------------------------------------------------------------

  private set(slot: Slot, state: PluginServiceState, error?: PluginServiceError): void {
    slot.state = state
    if (error) slot.error = error
    else delete slot.error
    if (state !== 'running') delete slot.startedAt
    this.options.changed()
  }

  /** Spawns the slot's generation's service, on record first; readiness is watched in the background. */
  private async start(slot: Slot, actor: AuditActor, portTries = 0): Promise<void> {
    const gen = slot.gen
    const service = gen?.services.find(item => item.id === slot.serviceId)
    if (!gen || !service || gen.released || this.closing || this.current(gen.pluginId) !== gen) return
    const epoch = ++slot.epoch
    clearTimeout(slot.retry)
    delete slot.retry
    this.set(slot, 'starting', slot.error)
    try {
      await this.spawn(slot, epoch, gen, service, actor, portTries)
    } catch (error) {
      this.options.log(
        `插件 ${gen.pluginId} 的服务 ${service.id} 没有启动：${redactKnownSecrets(error instanceof Error ? error.message : String(error))}`,
      )
      if (slot.epoch === epoch && !slot.running) this.set(slot, 'failed', 'spawn-failed')
    }
  }

  private async spawn(
    slot: Slot,
    epoch: number,
    gen: Generation,
    service: PluginServiceDeclaration,
    actor: AuditActor,
    portTries: number,
  ): Promise<void> {
    const port = await this.portOf(gen.pluginId, gen.owner, service.id)
    slot.port = port
    if (await portInUse(port)) return this.portBusy(slot, epoch, actor, portTries)
    const home = join(this.directory, HOMES, homeName(gen.pluginId, gen.owner, service.id))
    await mkdir(home, { recursive: true, mode: 0o700 })
    await chmod(home, 0o700)
    const runDir = await mkdtemp(join(this.options.tmpRoot, 'plugin-service-'))
    const discard = () => rm(runDir, { recursive: true, force: true }).catch(() => {})
    // New at every start; only in this process's memory and the run directory's file.
    const token = usesTokenFile(service) ? newServiceToken() : undefined
    const expanded = await this.expand(service, gen.settings, { port, home, runDir, token }).catch(async error => {
      await discard()
      throw error
    })
    if (!expanded) {
      await discard()
      return this.set(slot, 'failed', 'setting-missing')
    }
    try {
      await this.options.audit({
        action: 'plugin.service.started',
        actor,
        target: gen.pluginId,
        detail: { pluginId: gen.pluginId, serviceId: service.id, port, restarts: slot.restarts },
      })
    } catch {
      await discard()
      this.options.log(`插件 ${gen.pluginId} 的服务 ${service.id} 没有启动：审计记录写入失败。`)
      return this.set(slot, 'failed', 'audit')
    }
    if (slot.epoch !== epoch || gen.released || this.closing) return void (await discard())
    let child: ChildProcess
    try {
      child = spawn(
        process.execPath,
        ['--disable-sigusr1', SERVICE_LIFELINE, join(gen.root, ...serviceScript(service.script).split('/')), ...expanded.args],
        {
          cwd: home,
          env: serverEnvironment(
            process.execPath,
            { ...expanded.env, HOME: home },
            this.options.directories?.() ?? [],
            this.options.hostEnv,
          ),
          stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
          detached: true,
          shell: false,
        },
      )
    } catch {
      await discard()
      return this.crashed(slot, epoch, 'spawn-failed')
    }
    const pid = child.pid
    if (pid === undefined) {
      child.once('error', () => {})
      await discard()
      return this.crashed(slot, epoch, 'spawn-failed')
    }
    const lifeline = child.stdio[3] as Socket
    lifeline.on('error', () => {})
    lifeline.unref()
    let exited!: () => void
    const running: Running = {
      child,
      pid,
      runDir,
      exited: new Promise<void>(resolve => (exited = resolve)),
      ending: false,
      ...(token ? { token } : {}),
    }
    child.once('error', () => {})
    child.once('exit', code => {
      running.code = code
      exited()
    })
    slot.running = running
    void running.exited
      .then(async () => {
        // What it left behind in its group goes too, and its secret files with it.
        if (groupAlive(pid)) signal(pid, 'SIGKILL')
        clearTimeout(running.healthTimer)
        await discard()
        if (running.ending || slot.running !== running) return
        delete slot.running
        const waits = running.code ? service.waits?.[String(running.code)] : undefined
        await (waits ? this.waiting(slot, epoch, waits) : this.crashed(slot, epoch, 'exited'))
      })
      .catch(this.noted)
    this.capture(slot, child, 'stdout')
    this.capture(slot, child, 'stderr')
    void this.watchReady(slot, epoch, running, port, service).catch(this.noted)
  }

  /** Something else holds its port, perhaps a service of a Host that just ended: looks again after each wait. */
  private portBusy(slot: Slot, epoch: number, actor: AuditActor, tries: number): void {
    if (slot.epoch !== epoch || this.closing) return
    const wait = this.timings.portWaitsMs[tries]
    if (wait === undefined) return this.set(slot, 'port-in-use')
    slot.retry = setTimeout(() => {
      void this.serial(slot.pluginId, async () => {
        if (slot.epoch === epoch) await this.start(slot, actor, tries + 1)
      }).catch(this.noted)
    }, wait)
    slot.retry.unref?.()
  }

  /** What a background step of a service threw: said in the Host's log, never left unhandled. */
  private readonly noted = (error: unknown): void => {
    this.options.log(`插件服务出错：${redactKnownSecrets(error instanceof Error ? error.message : String(error))}`)
  }

  /** Placeholders in `args` and `env`; secrets go into 0600 files of the run's own directory. Undefined when a setting it needs is unset. */
  private async expand(
    service: PluginServiceDeclaration,
    settings: PluginSettings,
    at: { port: number; home: string; runDir: string; token: string | undefined },
  ): Promise<{ args: string[]; env: Record<string, string> } | undefined> {
    const files = new Map<string, string>()
    const one = async (text: string): Promise<string | undefined> => {
      let out = ''
      for (const part of placeholders(text) ?? []) {
        if (part.kind === 'text') out += part.text
        else if (part.kind === 'port') out += String(at.port)
        else if (part.kind === 'home') out += at.home
        else if (part.kind === 'tokenFile') {
          if (at.token === undefined) return undefined
          let path = files.get('\0token')
          if (!path) {
            path = join(at.runDir, 'token')
            await writeFile(path, at.token, { mode: 0o600, flag: 'wx' })
            files.set('\0token', path)
          }
          out += path
        } else if (part.kind === 'setting') {
          const value = settings.get(part.key)
          if (value === undefined) return undefined
          out += String(value)
        } else {
          let path = files.get(part.key)
          if (!path) {
            const value = settings.secret(part.key)
            if (value === undefined) return undefined
            path = join(at.runDir, `secret-${files.size}`)
            await writeFile(path, value, { mode: 0o600, flag: 'wx' })
            files.set(part.key, path)
          }
          out += path
        }
      }
      return out
    }
    const args: string[] = []
    for (const arg of service.args ?? []) {
      const value = await one(arg)
      if (value === undefined) return undefined
      args.push(value)
    }
    const env: Record<string, string> = {}
    for (const [name, text] of Object.entries(service.env ?? {})) {
      const value = await one(text)
      if (value === undefined) return undefined
      env[name] = value
    }
    return { args, env }
  }

  /** Its output, line by line, masked; kept in memory only, never in the Host's log. */
  private capture(slot: Slot, child: ChildProcess, stream: 'stdout' | 'stderr'): void {
    const source = child[stream]
    if (!source) return
    source.setEncoding('utf8')
    let partial = ''
    const keep = (text: string) => {
      slot.logs.push({ at: new Date().toISOString(), stream, text: redactKnownSecrets(text).slice(0, LOG_LINE_CHARS) })
      if (slot.logs.length > LOG_LINES) slot.logs.splice(0, slot.logs.length - LOG_LINES)
    }
    source.on('data', (chunk: string) => {
      partial += chunk
      for (let at = partial.indexOf('\n'); at >= 0; at = partial.indexOf('\n')) {
        keep(partial.slice(0, at).replace(/\r$/u, ''))
        partial = partial.slice(at + 1)
      }
      if (partial.length > PARTIAL_CHARS) {
        keep(partial)
        partial = ''
      }
    })
    source.once('end', () => {
      if (partial) keep(partial)
      partial = ''
    })
    source.on('error', () => {})
  }

  /** Polls the health path until 2xx or the deadline; then checks it while it runs. */
  private async watchReady(slot: Slot, epoch: number, running: Running, port: number, service: PluginServiceDeclaration): Promise<void> {
    const deadline = Date.now() + (service.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS)
    const live = () => slot.epoch === epoch && slot.running === running && !running.ending
    while (live()) {
      if (await healthy(port, service.health.path, this.timings.healthRequestMs)) break
      if (!live()) return
      if (Date.now() >= deadline) return this.fail(slot, epoch, running, 'health-timeout')
      await sleep(this.timings.startPollMs)
    }
    if (!live()) return
    slot.startedAt = new Date().toISOString()
    this.set(slot, 'running')
    let failures = 0
    const check = () => {
      running.healthTimer = setTimeout(() => {
        void healthy(port, service.health.path, this.timings.healthRequestMs).then(ok => {
          if (!live()) return
          failures = ok ? 0 : failures + 1
          if (failures >= HEALTH_FAILURES) void this.fail(slot, epoch, running, 'health-failed').catch(this.noted)
          else check()
        }, this.noted)
      }, this.timings.healthIntervalMs)
      running.healthTimer.unref?.()
    }
    check()
  }

  /** Ends a process that did not come up or stopped answering, then counts it as a crash. */
  private async fail(slot: Slot, epoch: number, running: Running, reason: PluginServiceError): Promise<void> {
    await this.serial(slot.pluginId, async () => {
      if (slot.epoch !== epoch || slot.running !== running) return
      await this.end(slot, running)
      await this.crashed(slot, epoch, reason)
    })
  }

  /** It exited with a code it declares as waiting for the person: no retry and no count until restarted or set again. */
  private async waiting(slot: Slot, epoch: number, waits: 'login' | 'setting'): Promise<void> {
    if (slot.epoch !== epoch || this.closing) return
    this.set(slot, waits === 'login' ? 'waiting-login' : 'waiting-setting')
    await this.options
      .audit({
        action: 'plugin.service.stopped',
        actor: HOST_ACTOR,
        target: slot.pluginId,
        detail: { pluginId: slot.pluginId, serviceId: slot.serviceId },
      })
      .catch(() => this.options.log(`审计记录写入失败（plugin.service.stopped）`))
  }

  /** After a crash: another try after the next wait, or `failed` once the waits within the window are used up. */
  private async crashed(slot: Slot, epoch: number, reason: PluginServiceError): Promise<void> {
    if (slot.epoch !== epoch || this.closing) return
    const now = Date.now()
    slot.crashes = [...slot.crashes.filter(at => now - at < this.timings.crashWindowMs), now]
    const wait = this.timings.backoffMs[slot.crashes.length - 1]
    if (wait === undefined) {
      this.set(slot, 'failed', reason)
      await this.options
        .audit({
          action: 'plugin.service.failed',
          actor: HOST_ACTOR,
          target: slot.pluginId,
          detail: { pluginId: slot.pluginId, serviceId: slot.serviceId, reason, restarts: slot.restarts },
        })
        .catch(() => this.options.log(`审计记录写入失败（plugin.service.failed）`))
      return
    }
    this.set(slot, 'starting', reason)
    slot.retry = setTimeout(() => {
      void this.serial(slot.pluginId, async () => {
        if (slot.epoch !== epoch || slot.running) return
        slot.restarts++
        await this.start(slot, HOST_ACTOR)
      }).catch(this.noted)
    }, wait)
    slot.retry.unref?.()
  }

  /** SIGTERM to its process group, SIGKILL after the grace; settles once no process of the group is left. */
  private async end(slot: Slot, running: Running): Promise<void> {
    running.ending = true
    if (slot.running === running) delete slot.running
    clearTimeout(running.healthTimer)
    signal(running.pid, 'SIGTERM')
    const deadline = Date.now() + this.timings.killGraceMs
    const killed = setTimeout(() => signal(running.pid, 'SIGKILL'), this.timings.killGraceMs)
    killed.unref?.()
    await running.exited
    while (groupAlive(running.pid) && Date.now() < deadline) await sleep(25)
    clearTimeout(killed)
    if (groupAlive(running.pid)) signal(running.pid, 'SIGKILL')
    for (let tries = 0; tries < 80 && groupAlive(running.pid); tries++) await sleep(25)
    await rm(running.runDir, { recursive: true, force: true }).catch(() => {})
  }

  /** Stops whatever the slot runs or waits to retry; on record afterwards, as a narrowing. */
  private async stop(slot: Slot): Promise<void> {
    slot.epoch++
    clearTimeout(slot.retry)
    delete slot.retry
    const running = slot.running
    if (running) {
      await this.end(slot, running)
      await this.options
        .audit({
          action: 'plugin.service.stopped',
          actor: HOST_ACTOR,
          target: slot.pluginId,
          detail: { pluginId: slot.pluginId, serviceId: slot.serviceId },
        })
        .catch(() => this.options.log(`审计记录写入失败（plugin.service.stopped）`))
    }
    if (slot.state !== 'stopped' || slot.error) this.set(slot, 'stopped')
  }
}

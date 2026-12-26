import { createHash } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import {
  APP_FAILURE_MESSAGE_CHARS,
  APP_METHOD_NAME,
  isLocalListener,
  type AppCapabilities,
  type AppDataEvent,
  type AppLastReply,
  type AppLookup,
  type AppManifestEntry,
  type AppPluginSettings,
  type AppPluginStatus,
  type AppSummary,
  type HostFeatures,
  type ModelRef,
  type PluginSettingsView,
  type TaskDetail,
} from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { canonicalJson, redactKnownSecrets, sha256Hex } from '@latch-code/core/node-kit'
import { settingsAllow, withinApproved } from '../app-capabilities.ts'
import type { AgentLoginRoutes, AppServiceLogin } from './agent-login.ts'
import { DOCUMENT_BYTES, PLUGIN_BYTES, scopeKind, scopeSchema, keySchema, type AppDataStore, type DataOwner } from '../app-data.ts'
import type { AppDiagnostics } from '../app-diagnostics.ts'
import { json, jsonBody, KIB, safeDecode } from '../http-util.ts'
import { installIdOf, type PluginAssets } from '../plugin-assets.ts'
import { APP_REF, type PageOrigin } from '../session-meta.ts'
import type { TaskHead } from '../hub.ts'
import type { DeviceCaller, RouteContext, RouteModule } from './registry.ts'

/** Starts and new input per page, per device, per minute; and diagnostics a device may report per minute. */
export const APP_STARTS_PER_MINUTE = 6
export const APP_DIAGNOSTICS_PER_MINUTE = 20
/** Document writes per page, per device, per minute. */
export const APP_WRITES_PER_MINUTE = 60
/** The longest reply text a page reads back. */
export const LAST_REPLY_BYTES = 64 * KIB
/** Calls of the plugin's own Host methods per page, per device, per minute, by the method's access. */
export const APP_VIEW_CALLS_PER_MINUTE = 120
export const APP_WRITE_CALLS_PER_MINUTE = 30
/** Calls of one plugin's methods running at once, from all its pages and devices. */
export const APP_METHOD_CONCURRENCY = 8
export const METHOD_INPUT_BYTES = 64 * KIB
export const METHOD_RESULT_BYTES = 256 * KIB
const MINUTE = 60_000

const hex = z.string().regex(/^[a-f0-9]{64}$/u)
export const viaSchema = z.strictObject({ app: z.string().regex(APP_REF), revision: hex })
const uuid = z.string().uuid()
const modelRef = z.strictObject({ providerId: z.string().min(1).max(64), model: z.string().trim().min(1).max(200) })
/** A page's start: no fork, worktree, Agent, files, attachments or options; the project's default permission mode. */
const startSchema = z.strictObject({
  via: viaSchema,
  requestId: uuid,
  prompt: z.string().trim().min(1).max(16_000),
  title: z.string().trim().min(1).max(120).optional(),
  workspaceId: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/u)
    .optional(),
  harnessId: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/u)
    .optional(),
  model: modelRef.optional(),
})
const promptSchema = z.strictObject({ via: viaSchema, requestId: uuid, prompt: z.string().trim().min(1).max(16_000) })
const writeSchema = z.strictObject({ via: viaSchema, requestId: uuid, ifVersion: z.number().int().min(0), value: z.unknown() })
const removeSchema = z.strictObject({ via: viaSchema, requestId: uuid, ifVersion: z.number().int().min(1) })
const leaseSchema = z.strictObject({ via: viaSchema })
const migrateSchema = z.strictObject({
  via: viaSchema,
  requestId: uuid,
  lease: z.string().regex(/^[A-Za-z0-9_-]{22}$/u),
  fromGeneration: z.number().int().min(1),
  toVersion: z.number().int().min(1),
  documents: z.array(z.strictObject({ scope: scopeSchema, key: keySchema, value: z.unknown() })).max(2000),
})
const callSchema = z.strictObject({ via: viaSchema, input: z.unknown() })
const settingsSchema = z.strictObject({
  via: viaSchema,
  requestId: uuid,
  baseRevision: hex,
  values: z.record(z.string().max(64), z.union([z.string().max(8192), z.number(), z.boolean(), z.null()])),
})
const restartSchema = z.strictObject({ via: viaSchema, requestId: uuid })
const loginSchema = z.strictObject({
  via: viaSchema,
  target: z.union([
    z.strictObject({ harness: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/u) }),
    z.strictObject({ service: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/u) }),
  ]),
  terminal: z.strictObject({ cols: z.number().int().min(10).max(500), rows: z.number().int().min(4).max(300) }).optional(),
})
const diagnosticSchema = z.strictObject({
  via: viaSchema,
  source: z.enum(['runtime', 'handshake', 'bridge']),
  code: z
    .string()
    .regex(/^[a-z0-9.-]{1,64}$/u)
    .optional(),
  message: z
    .string()
    .min(1)
    .max(8 * KIB),
})

export type AppCapability = keyof AppCapabilities
interface Gate {
  pluginId: string
  appId: string
  app: AppManifestEntry
  /** The applied code's data version. */
  codeVersion: number
  /** The plugin record this page belongs to: its data and its sessions are this record's alone. */
  data: DataOwner
}
export interface StartInput {
  requestId: string
  prompt: string
  workspaceId?: string
  harnessId?: string
  model?: ModelRef
}

export interface AppRouteDeps {
  assets: () => PluginAssets
  /** A page's bundle from the Host's build of that revision (`.ts`, `.tsx` entries). */
  builtModule?(pluginId: string, revision: string, appId: string): Promise<{ hash: string; bytes: Buffer } | undefined>
  /** Whether the registry runs the plugin now. */
  pluginEnabled(id: string): boolean
  data: AppDataStore
  diagnostics: AppDiagnostics
  /**
   * Throws unless a page may use the session for this device: never a private one (judged from the Host's own records
   * before anything that can fail to find it), then the device's scope (`run` with `write`) and the session existing.
   */
  pageSession(caller: DeviceCaller, sessionId: string, write?: boolean): Promise<void>
  /** Sends `app.data` to the streams whose device may read that scope; `restricted`: only to devices with all data. */
  broadcast(event: Omit<AppDataEvent, 'type' | 'instanceId'>, restricted?: boolean): void
  /** The plugin's own options, status, services and login, for its pages; absent, those calls answer 404. */
  plugin?: AppPluginDeps
}

/** What a page reaches of its own plugin, through the routes a person's own settings use. */
export interface AppPluginDeps {
  describeSettings(pluginId: string): PluginSettingsView
  /** `PUT /plugins/:id/settings` with the body's `{ requestId, baseRevision, values }`. */
  updateSettings(caller: DeviceCaller, pluginId: string, body: unknown, res?: ServerResponse): Promise<PluginSettingsView>
  status(pluginId: string): Promise<AppPluginStatus>
  /** `POST /plugins/:id/services/:sid/restart`. */
  restartService(caller: DeviceCaller, pluginId: string, serviceId: string, requestId: string): Promise<void>
  /** The Harness definition the person added from this plugin's offer, by agent ID. */
  offerAgent(pluginId: string, offerId: string): string | undefined
  /** A running service's declared login with its program found on PATH; `missing` when the program is not found. */
  serviceLogin(pluginId: string, serviceId: string): Promise<AppServiceLogin | 'missing' | undefined>
  openLogin: AgentLoginRoutes['openLogin']
}

export interface AppRoutes extends RouteModule {
  /** `POST /tasks` with `via`: `start` is the Host's own `startSession` with the input the page may give. */
  start(caller: DeviceCaller, body: unknown, start: (input: StartInput) => Promise<{ sessionId: string }>): Promise<{ sessionId: string }>
  /** `POST /tasks/:id/prompt` with `via`, for a session this page started. */
  continueSession(
    caller: DeviceCaller,
    sessionId: string,
    body: unknown,
    send: (input: { requestId: string; prompt: string }) => Promise<void>,
  ): Promise<void>
  summaries(): Promise<AppSummary[]>
}

/**
 * A request ID of the page's, made into the one the driver keeps: another page's, another record's under the same plugin
 * ID, or a person's cannot collide with it.
 */
export function driverRequestId(app: string, install: string, requestId: string): string {
  const bytes = createHash('sha256')
    .update(canonicalJson(['app-start', app, install, requestId]))
    .digest()
    .subarray(0, 16)
  bytes[6] = (bytes[6]! & 0x0f) | 0x50
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const text = bytes.toString('hex')
  return `${text.slice(0, 8)}-${text.slice(8, 12)}-${text.slice(12, 16)}-${text.slice(16, 20)}-${text.slice(20)}`
}

class Window {
  private readonly hits = new Map<string, number[]>()
  constructor(
    private readonly limit: number,
    private readonly now: () => number,
  ) {}
  take(key: string): boolean {
    const since = this.now() - MINUTE
    const recent = (this.hits.get(key) ?? []).filter(at => at > since)
    if (recent.length >= this.limit) {
      this.hits.set(key, recent)
      return false
    }
    recent.push(this.now())
    this.hits.set(key, recent)
    if (this.hits.size > 10_000) for (const [name, list] of this.hits) if (!list.some(at => at > since)) this.hits.delete(name)
    return true
  }
}

function viaFromQuery(url: URL, pluginId: string, appId?: string): z.infer<typeof viaSchema> {
  const app = appId ? `${pluginId}/${appId}` : url.searchParams.get('app')
  const parsed = viaSchema.safeParse({ app, revision: url.searchParams.get('revision') })
  if (!parsed.success) throw new AppError(400, 'invalid-input', '缺少页面与版本。')
  return parsed.data
}

const requestUrl = (url: string | undefined) => new URL(url ?? '/', 'http://latch.invalid')
const key = (page: Gate, requestId: string) => `${page.pluginId}/${page.appId}\n${requestId}`

const ROOT = '/link/api/apps/'
const PLUGIN = '([A-Za-z0-9_-]{1,64})'
/** A page's built module: the hash in the path is the current one, or 404. */
const MODULE = new RegExp(`^/link/api/app-modules/${PLUGIN}/${PLUGIN}/([a-f0-9]{64})\\.js$`, 'u')
const DATA = new RegExp(`^/link/api/apps/${PLUGIN}/data(?:/([^/]+)(?:/([^/]+))?)?$`, 'u')
const DIAGNOSTICS = new RegExp(`^/link/api/apps/${PLUGIN}/diagnostics$`, 'u')
const PAGE = new RegExp(`^/link/api/apps/${PLUGIN}/pages/${PLUGIN}/(lookup|sessions)/([^/]+)(/last-reply)?$`, 'u')
/** The page's own plugin: a Host method, its options, its status, a service restart, a login. */
const OWN = new RegExp(
  `^/link/api/apps/${PLUGIN}/pages/${PLUGIN}/(?:methods/([^/]+)|(settings|status|login)|services/${PLUGIN}/restart)$`,
  'u',
)

/**
 * Plugin pages reach the Host through these routes and `via` on task starts and input. The Host trusts only its own
 * applied manifest: the plugin must be enabled, `via.revision` must be the applied revision, and the capability must be
 * declared and approved; then the device's own scope applies as for any other request.
 */
export function createAppRoutes(context: RouteContext, deps: AppRouteDeps): AppRoutes {
  const starts = new Window(APP_STARTS_PER_MINUTE, context.now)
  const reports = new Window(APP_DIAGNOSTICS_PER_MINUTE, context.now)
  const writes = new Window(APP_WRITES_PER_MINUTE, context.now)
  /** Starts on their way, by page and request ID, so a lookup can say `pending`. */
  const pending = new Map<string, number>()
  /** Prebuilt page modules by applied revision and page, with their hash; a new revision makes new entries. */
  const modules = new Map<string, { hash: string; bytes: Buffer } | null>()

  /**
   * A page's module: the Host's successful build of the applied revision for a `.ts` or `.tsx` entry (apply requires
   * one), or a package's prebuilt `.js` entry as it is.
   */
  async function moduleOf(record: ReturnType<PluginAssets['get']>, appId: string): Promise<{ hash: string; bytes: Buffer } | undefined> {
    const revision = record.appliedRevision
    const bundle = record.appliedBundle
    if (!revision || !bundle) return undefined
    const app = bundle.manifest.apps?.find(item => item.id === appId)
    if (app && /\.tsx?$/iu.test(app.entry)) return deps.builtModule?.(record.id, revision, appId)
    const name = `${revision}/${appId}`
    if (!modules.has(name)) {
      const file = app && /\.js$/iu.test(app.entry) ? bundle.files.find(item => item.path === app.entry) : undefined
      const bytes = file ? Buffer.from(file.content, 'utf8') : undefined
      if (modules.size >= 64) modules.clear()
      modules.set(name, bytes ? { bytes, hash: createHash('sha256').update(bytes).digest('hex') } : null)
    }
    return modules.get(name) ?? undefined
  }

  function refuse(pluginId: string, appId: string, deviceId: string, capability: string): never {
    // A refused call is a diagnostic, within the device's report budget so a page cannot fill the disk with them.
    if (reports.take(deviceId))
      void deps.diagnostics.record(pluginId, { appId, source: 'bridge', code: 'capability-denied', message: capability }).catch(() => {})
    throw new AppError(403, 'app-capability-denied', '这个页面没有这项能力。', { capability })
  }

  /** Every page call starts here. `capability` undefined: only the page itself must be current (diagnostics). */
  function gate(caller: DeviceCaller, via: z.infer<typeof viaSchema>, capability?: AppCapability, pluginInPath?: string): Gate {
    const [pluginId = '', appId = ''] = via.app.split('/')
    if (pluginInPath !== undefined && pluginInPath !== pluginId) throw new AppError(400, 'invalid-input', '页面与插件不一致。')
    const assets = deps.assets()
    if (!assets.has(pluginId)) throw new AppError(404, 'app-not-found', '找不到这个页面。')
    const record = assets.get(pluginId)
    const bundle = record.appliedBundle
    const app = bundle?.manifest.apps?.find(item => item.id === appId)
    if (!bundle || !app) throw new AppError(404, 'app-not-found', '找不到这个页面。')
    // SSH administration can serve an installed settings page only. Panels and standalone apps keep device authority.
    if (caller.cliAdmin && app.placement !== 'settings') refuse(pluginId, appId, caller.device.id, 'placement:settings')
    if (!record.enabled || !deps.pluginEnabled(pluginId)) throw new AppError(409, 'app-disabled', '这个插件已停用。')
    if (record.appliedRevision !== via.revision) throw new AppError(409, 'app-revision-stale', '页面版本已更新，请重新加载。')
    // The applied set must still be what this computer approved; a stored record never widens on its own.
    if (!withinApproved({ [appId]: app.capabilities }, record.approvedApps)) refuse(pluginId, appId, caller.device.id, 'approval')
    if (capability && !app.capabilities[capability]) refuse(pluginId, appId, caller.device.id, capability)
    return { pluginId, appId, app, codeVersion: app.dataVersion, data: { id: pluginId, owner: installIdOf(record) } }
  }

  /** A session this page started, under this plugin record. */
  function owned(page: Gate, sessionId: string): PageOrigin | undefined {
    const origin = context.hub.originOf(sessionId)
    return origin?.app === `${page.pluginId}/${page.appId}` && origin.install === page.data.owner ? origin : undefined
  }

  /** The storage scope must be declared, and the device must be able to read (or write) what the scope names. */
  async function scopeAccess(caller: DeviceCaller, page: Gate, scope: string, write: boolean): Promise<void> {
    if (!page.app.capabilities.storage?.includes(scopeKind(scope)))
      refuse(page.pluginId, page.appId, caller.device.id, `storage:${scopeKind(scope)}`)
    if (scopeKind(scope) === 'session') await deps.pageSession(caller, scope.slice('session:'.length), write)
    context.recheck(caller, write ? 'run' : 'view')
  }

  const viewCalls = new Window(APP_VIEW_CALLS_PER_MINUTE, context.now)
  const writeCalls = new Window(APP_WRITE_CALLS_PER_MINUTE, context.now)
  /** Method calls still running per plugin, counted until each really settles, including one answered as timed out. */
  const running = new Map<string, number>()
  /** Every call still running: the Host stopping aborts them and waits for them to settle (bounded by the lifecycle). */
  const calls = new Set<{ controller: AbortController; settled: Promise<unknown> }>()
  context.lifecycle.on('hostStopping', async () => {
    for (const item of calls) item.controller.abort()
    await Promise.all([...calls].map(item => item.settled))
  })

  /** A page's call of its plugin's Host method `name` (docs/APP-PAGES.md#插件自己的方法). */
  async function callMethod(caller: DeviceCaller, page: Gate, name: string, input: unknown, res: ServerResponse): Promise<void> {
    if (!page.app.capabilities['plugin.methods']!.includes(name))
      refuse(page.pluginId, page.appId, caller.device.id, `plugin.methods:${name}`)
    const probe = context.plugins.acquireMethod(page.pluginId, name)
    if (!probe) throw new AppError(404, 'plugin-method-not-found', '插件没有提供这个方法。')
    let lease: typeof probe | undefined = probe
    try {
      const { access, local: localOnly, timeoutMs } = probe.method
      if (caller.sshPlugin && access !== 'view' && !caller.sshPlugin.methodGesture) {
        // Only this pre-execution response may be retried by main with the original click.
        res.setHeader('x-latch-ssh-gesture', 'required')
        throw new AppError(403, 'gesture-required', '请在 Latch 页面上点按后再试。')
      }
      context.requireScope(caller, access)
      const local = isLocalListener(caller.connection.listener)
      if (localOnly) context.requireLocal(caller)
      if (Buffer.byteLength(JSON.stringify(input ?? null)) > METHOD_INPUT_BYTES)
        throw new AppError(413, 'plugin-method-input-too-large', '输入超过 64 KiB。')
      const window = access === 'view' ? viewCalls : writeCalls
      if (!window.take(`${page.pluginId}/${page.appId}\n${caller.device.id}`))
        throw new AppError(429, 'app-rate-limited', '这个页面调用太频繁，请稍后再试。', { retryAfter: 60 })
      if ((running.get(page.pluginId) ?? 0) >= APP_METHOD_CONCURRENCY)
        throw new AppError(429, 'plugin-method-busy', '这个插件同时进行的调用太多，请稍后再试。', { retryAfter: 1 })
      // On record before it runs; a run or admin call whose record cannot be written does not run.
      if (access !== 'view')
        await context.audited({
          action: 'plugin.method.called',
          actor: context.actorOf(caller),
          target: page.pluginId,
          detail: { pluginId: page.pluginId, appId: page.appId, method: name, local },
        })
      context.recheck(caller, access)
      running.set(page.pluginId, (running.get(page.pluginId) ?? 0) + 1)
      const held = lease
      lease = undefined
      const controller = new AbortController()
      let settled: Promise<unknown>
      try {
        settled = Promise.resolve(held.method.run(structuredClone(input ?? null), { signal: controller.signal, local }))
      } catch (error) {
        settled = Promise.reject(error)
      }
      // The generation and the slot are held until the method really settles, not when the page is answered.
      const item = {
        controller,
        settled: settled
          .catch(() => {})
          .finally(() => {
            calls.delete(item)
            held.release()
            const left = (running.get(page.pluginId) ?? 1) - 1
            if (left > 0) running.set(page.pluginId, left)
            else running.delete(page.pluginId)
          }),
      }
      calls.add(item)
      let timer: ReturnType<typeof setTimeout> | undefined
      const outcome = await Promise.race([
        settled.then(
          value => ({ kind: 'value' as const, value }),
          (error: unknown) => ({ kind: 'error' as const, error }),
        ),
        new Promise<{ kind: 'timeout' }>(resolve => {
          timer = setTimeout(() => resolve({ kind: 'timeout' }), timeoutMs)
        }),
      ])
      clearTimeout(timer)
      if (outcome.kind === 'timeout') {
        controller.abort()
        throw new AppError(504, 'plugin-method-timeout', '插件方法没有按时完成。')
      }
      if (outcome.kind === 'error') {
        const raw = outcome.error instanceof Error ? outcome.error.message : ''
        throw new AppError(422, 'plugin-method-failed', redactKnownSecrets(String(raw)).slice(0, APP_FAILURE_MESSAGE_CHARS))
      }
      let text: string | undefined
      try {
        text = JSON.stringify(outcome.value ?? null)
      } catch {
        throw new AppError(502, 'plugin-method-result-invalid', '插件方法的结果不是 JSON。')
      }
      if (Buffer.byteLength(text) > METHOD_RESULT_BYTES)
        throw new AppError(502, 'plugin-method-result-too-large', '插件方法的结果超过 256 KiB。')
      context.recheck(caller, access)
      json(res, { result: JSON.parse(text) as unknown })
    } finally {
      lease?.release()
    }
  }

  /** The page's own plugin; `plugin.settings` at `level`, then the device's own scope as the person's routes ask it. */
  async function own(
    caller: DeviceCaller,
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    method: string,
    match: [string, string, string, string?, string?, string?],
  ): Promise<void> {
    const [, pluginId, appId, methodName, kind, serviceId] = match
    if (methodName !== undefined) {
      if (method !== 'POST') throw new AppError(404, 'not-found', '接口不存在。')
      const name = safeDecode(methodName)
      if (!APP_METHOD_NAME.test(name)) throw new AppError(400, 'invalid-input', '方法名无效。')
      const input = callSchema.parse(await jsonBody(req, METHOD_INPUT_BYTES + 4 * KIB))
      const page = gate(caller, input.via, 'plugin.methods', pluginId)
      if (input.via.app !== `${pluginId}/${appId}`) throw new AppError(400, 'invalid-input', '页面与插件不一致。')
      await callMethod(caller, page, name, input.input, res)
      return
    }
    const plugin = deps.plugin
    if (!plugin) throw new AppError(404, 'not-found', '接口不存在。')
    const pageOf = async (level: 'read' | 'write'): Promise<{ page: Gate; body?: unknown }> => {
      const body = method === 'GET' ? undefined : await jsonBody(req, 64 * KIB)
      const via = method === 'GET' ? viaFromQuery(url, pluginId, appId) : viaSchema.parse((body as { via?: unknown } | null)?.via)
      if (via.app !== `${pluginId}/${appId}`) throw new AppError(400, 'invalid-input', '页面与插件不一致。')
      const page = gate(caller, via, 'plugin.settings', pluginId)
      if (!settingsAllow(page.app.capabilities, level)) refuse(pluginId, appId, caller.device.id, `plugin.settings:${level}`)
      return { page, body }
    }
    if (kind === 'settings' && method === 'GET') {
      await pageOf('read')
      context.requireScope(caller, 'admin')
      const { pluginId: _omitted, ...view } = plugin.describeSettings(pluginId)
      json(res, view satisfies AppPluginSettings)
      return
    }
    if (kind === 'settings' && method === 'PUT') {
      const { body } = await pageOf('write')
      const input = settingsSchema.parse(body)
      context.requireScope(caller, 'admin')
      // Only this plugin's ordinary options: a secret or a path is Latch's own editor's, on this computer.
      const types = new Map(plugin.describeSettings(pluginId).fields.map(field => [field.key, field.type]))
      for (const key of Object.keys(input.values)) {
        const type = types.get(key)
        if (type === undefined || type === 'secret' || type === 'path')
          throw new AppError(400, 'invalid-input', '页面只能修改插件的普通选项。')
      }
      const { pluginId: _omitted, ...view } = await plugin.updateSettings(
        caller,
        pluginId,
        { requestId: input.requestId, baseRevision: input.baseRevision, values: input.values },
        res,
      )
      json(res, view satisfies AppPluginSettings)
      return
    }
    if (kind === 'status' && method === 'GET') {
      await pageOf('read')
      context.requireScope(caller, 'admin')
      // Reading the status probes the plugin's services: the same budget as the page's view calls.
      if (!viewCalls.take(`${pluginId}/${appId}\n${caller.device.id}`))
        throw new AppError(429, 'app-rate-limited', '这个页面调用太频繁，请稍后再试。', { retryAfter: 60 })
      const status = await plugin.status(pluginId)
      context.recheck(caller, 'admin')
      json(res, status)
      return
    }
    if (serviceId !== undefined && method === 'POST') {
      const { body } = await pageOf('write')
      const input = restartSchema.parse(body)
      await plugin.restartService(caller, pluginId, safeDecode(serviceId), input.requestId)
      json(res, { restarted: true })
      return
    }
    if (kind === 'login' && method === 'POST') {
      const { body } = await pageOf('write')
      const input = loginSchema.parse(body)
      context.requireLocal(caller)
      context.requireScope(caller, 'run')
      let opened
      if ('harness' in input.target) {
        const agentId = plugin.offerAgent(pluginId, input.target.harness)
        if (!agentId) throw new AppError(404, 'plugin-login-not-found', '还没有添加这个插件提供的 Harness。')
        opened = await plugin.openLogin(caller, { harness: agentId }, input.terminal)
      } else {
        const login = await plugin.serviceLogin(pluginId, input.target.service)
        if (!login) throw new AppError(404, 'plugin-login-not-found', '这项服务没有登录命令。')
        if (login === 'missing') throw new AppError(409, 'plugin-login-missing', '这台电脑上找不到这项服务的登录程序。')
        opened = await plugin.openLogin(caller, { service: login }, input.terminal)
      }
      json(res, opened)
      return
    }
    throw new AppError(404, 'not-found', '接口不存在。')
  }

  context.lifecycle.on('sessionDeleted', async ({ sessionId }) => {
    try {
      // The session is gone, and with it the record of whether it was private: only devices with all data hear of it.
      for (const change of await deps.data.removeSession(sessionId))
        for (const item of change.documents)
          deps.broadcast({ pluginId: change.pluginId, scope: item.scope, key: item.key, version: 0 }, true)
    } catch {
      context.log('未能清理已删除会话的插件数据')
    }
  })

  return {
    features: () => ({ appPages: 1 }) satisfies HostFeatures,

    async start(caller, body, start) {
      context.requireScope(caller, 'run')
      const input = startSchema.parse(body)
      const page = gate(caller, input.via, 'tasks.start')
      const allowed = page.app.capabilities['tasks.start']!.projects
      const project = input.workspaceId ?? 'default'
      if (allowed !== 'any' && !allowed.includes(project)) refuse(page.pluginId, page.appId, caller.device.id, 'tasks.start:project')
      const app = input.via.app
      const existing = context.hub.findOrigin(app, input.requestId, page.data.owner)
      if (existing) {
        await deps.pageSession(caller, existing)
        return { sessionId: existing }
      }
      if (!starts.take(`start\n${app}\n${caller.device.id}`))
        throw new AppError(429, 'app-rate-limited', '这个页面开始会话太频繁，请稍后再试。', { retryAfter: 60 })
      const marker = key(page, input.requestId)
      pending.set(marker, (pending.get(marker) ?? 0) + 1)
      try {
        // The page and its request are on record before anything starts; the start's own audits follow as usual.
        await context.audited({
          action: 'app.task.start',
          actor: context.actorOf(caller),
          detail: {
            pluginId: page.pluginId,
            appId: page.appId,
            revision: input.via.revision,
            requestHash: sha256Hex(canonicalJson([app, input.requestId])),
            workspaceId: project,
            ...(input.harnessId ? { harnessId: input.harnessId } : {}),
          },
        })
        context.recheck(caller, 'run')
        const created = await start({
          requestId: driverRequestId(app, page.data.owner, input.requestId),
          prompt: input.prompt,
          workspaceId: project,
          ...(input.harnessId ? { harnessId: input.harnessId } : {}),
          ...(input.model ? { model: input.model } : {}),
        })
        // Another device replaying this request ID gets the session only if it may read it.
        await deps.pageSession(caller, created.sessionId)
        try {
          // The baseline is what the start asked for: the Harness's level and its default mode, never a mode read back
          // after the start, which a person may already have changed. A change made before this record still counts.
          const { level } = permissionOf(await context.hub.detailHead(created.sessionId))
          await context.hub.recordOrigin(
            created.sessionId,
            { app, requestId: input.requestId, install: page.data.owner, level },
            input.title,
          )
        } catch (cause) {
          if (cause instanceof AppError && cause.status === 409) throw cause
          throw new AppError(503, 'app-origin-unknown', '会话已开始，来源记录尚未确认。请用同一个请求重试。')
        }
        return created
      } finally {
        const left = (pending.get(marker) ?? 1) - 1
        if (left > 0) pending.set(marker, left)
        else pending.delete(marker)
      }
    },

    async continueSession(caller, sessionId, body, send) {
      context.requireScope(caller, 'run')
      const input = promptSchema.parse(body)
      const page = gate(caller, input.via, 'tasks.continue')
      const origin = owned(page, sessionId)
      if (!origin) refuse(page.pluginId, page.appId, caller.device.id, 'tasks.continue:session')
      await deps.pageSession(caller, sessionId, true)
      // A person who changed the session's permissions took it over; new page code cannot drive what they widened.
      const now = permissionOf(await context.hub.detailHead(sessionId))
      if (origin.changed || now.level !== origin.level || (now.mode !== undefined && now.mode !== now.defaultMode))
        throw new AppError(409, 'app-session-changed', '这个会话的权限已被人改过，页面不能再继续它。')
      if (!starts.take(`continue\n${input.via.app}\n${caller.device.id}`))
        throw new AppError(429, 'app-rate-limited', '这个页面发送太频繁，请稍后再试。', { retryAfter: 60 })
      await send({ requestId: input.requestId, prompt: input.prompt })
    },

    async summaries() {
      const assets = deps.assets()
      const groups = await Promise.all(
        assets.list().map(async (record): Promise<AppSummary[]> => {
          const bundle = record.appliedBundle
          if (!bundle?.manifest.apps?.length || !record.appliedRevision) return []
          const enabled = record.enabled && deps.pluginEnabled(record.id)
          const codeVersion = bundle.manifest.apps[0]!.dataVersion
          const owner = { id: record.id, owner: installIdOf(record) }
          const status = !enabled
            ? 'disabled'
            : (await deps.data.claim(owner).catch(() => undefined)) === 'other'
              ? 'ready'
              : (await deps.data.status(owner, codeVersion).catch(() => undefined))?.status
          if (!status) return []
          return Promise.all(
            bundle.manifest.apps.map(async (app): Promise<AppSummary> => {
              const built = await moduleOf(record, app.id)
              return {
                pluginId: record.id,
                appId: app.id,
                title: app.title,
                ...(app.icon ? { icon: app.icon } : {}),
                pluginName: bundle.manifest.name,
                version: bundle.manifest.version,
                revision: record.appliedRevision!,
                capabilities: structuredClone(app.capabilities),
                ...(app.placement ? { placement: app.placement } : {}),
                dataVersion: app.dataVersion,
                status,
                ...(built ? { bundleHash: built.hash } : {}),
              }
            }),
          )
        }),
      )
      return groups.flat()
    },

    async route({ req, res, caller, path, method }) {
      const moduleMatch = MODULE.exec(path)
      if (moduleMatch) {
        context.requireScope(caller, 'view')
        if (method !== 'GET' && method !== 'HEAD') throw new AppError(404, 'not-found', '接口不存在。')
        // Only the shell's own fetch takes the bytes; a script, frame or navigation never runs them on its origin.
        const dest = req.headers['sec-fetch-dest']
        if (dest !== undefined && dest !== 'empty') throw new AppError(403, 'app-module-refused', '页面代码只交给页面框。')
        const [, pluginId, appId, hash] = moduleMatch as unknown as [string, string, string, string]
        const assets = deps.assets()
        const revision = assets.has(pluginId) ? assets.get(pluginId).appliedRevision : undefined
        if (!revision) throw new AppError(404, 'app-not-found', '找不到这个页面。')
        // The same checks as any page call, at the applied revision: enabled, the page exists, approval still holds.
        gate(caller, { app: `${pluginId}/${appId}`, revision }, undefined, pluginId)
        const record = assets.get(pluginId)
        let built = await moduleOf(record, appId)
        // The version applied before this one stays available, so a frame whose new version will not open can fall
        // back to it (its calls are refused as stale: it only shows).
        if (built?.hash !== hash) {
          const earlier = record.history?.[0]
          built = earlier
            ? await moduleOf({ ...record, appliedRevision: earlier.revision, appliedBundle: earlier.bundle }, appId)
            : undefined
        }
        if (!built || built.hash !== hash) throw new AppError(404, 'app-module-not-found', '这个页面版本已不可用，请重新加载。')
        context.recheck(caller, 'view')
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'x-content-type-options': 'nosniff',
          'content-length': String(built.bytes.length),
          'cache-control': 'no-store',
        })
        res.end(method === 'HEAD' ? undefined : built.bytes)
        return true
      }
      if (!path.startsWith(ROOT)) return false
      context.requireScope(caller, 'view')
      const url = requestUrl(req.url)
      const ownMatch = OWN.exec(path)
      if (ownMatch) {
        await own(caller, req, res, url, method, ownMatch as unknown as [string, string, string, string?, string?, string?])
        return true
      }
      const pageMatch = PAGE.exec(path)
      if (pageMatch) {
        const [, pluginId, appId, kind, id, lastReply] = pageMatch as unknown as [string, string, string, string, string, string?]
        if (method !== 'GET') throw new AppError(404, 'not-found', '接口不存在。')
        const target = safeDecode(id)
        if (kind === 'lookup' && !lastReply) {
          if (!uuid.safeParse(target).success) throw new AppError(400, 'invalid-input', '请求标识无效。')
          const page = gate(caller, viaFromQuery(url, pluginId, appId), 'tasks.start')
          const found = context.hub.findOrigin(`${pluginId}/${appId}`, target, page.data.owner)
          let answer: AppLookup
          if (found) {
            await deps.pageSession(caller, found)
            answer = { status: 'found', sessionId: found }
          } else answer = pending.has(key(page, target)) ? { status: 'pending' } : { status: 'not-found' }
          context.recheck(caller, 'view')
          json(res, answer)
          return true
        }
        if (kind === 'sessions' && lastReply) {
          const page = gate(caller, viaFromQuery(url, pluginId, appId), 'tasks.readOwn')
          if (target.length > 256 || !owned(page, target)) refuse(pluginId, appId, caller.device.id, 'tasks.readOwn:session')
          await deps.pageSession(caller, target)
          const spoken = await context.hub.detailRows(target, 'spoken')
          context.recheck(caller, 'view')
          json(res, lastReplyOf(spoken))
          return true
        }
        throw new AppError(404, 'not-found', '接口不存在。')
      }
      const diagnostics = DIAGNOSTICS.exec(path)
      if (diagnostics) {
        const pluginId = diagnostics[1]!
        if (method === 'GET') {
          const page = gate(caller, viaFromQuery(url, pluginId), undefined, pluginId)
          json(res, { diagnostics: await deps.diagnostics.list(pluginId, page.appId) })
          return true
        }
        if (method === 'POST') {
          const input = diagnosticSchema.parse(await jsonBody(req, 16 * KIB))
          const page = gate(caller, input.via, undefined, pluginId)
          if (!reports.take(caller.device.id))
            throw new AppError(429, 'app-rate-limited', '诊断上报太频繁，请稍后再试。', { retryAfter: 60 })
          const entry = await deps.diagnostics.record(pluginId, {
            appId: page.appId,
            source: input.source,
            ...(input.code ? { code: input.code } : {}),
            message: input.message,
          })
          json(res, { diagnostic: entry }, 201)
          return true
        }
        throw new AppError(404, 'not-found', '接口不存在。')
      }
      const data = DATA.exec(path)
      if (!data) throw new AppError(404, 'not-found', '接口不存在。')
      const pluginId = data[1]!
      const first = data[2] === undefined ? undefined : safeDecode(data[2])
      const second = data[3] === undefined ? undefined : safeDecode(data[3])
      if (first === undefined && method === 'GET') {
        const page = gate(caller, viaFromQuery(url, pluginId), 'storage', pluginId)
        const scope = scopeSchema.safeParse(url.searchParams.get('scope'))
        if (!scope.success) throw new AppError(400, 'invalid-input', '请指定数据作用域。')
        await scopeAccess(caller, page, scope.data, false)
        json(res, { documents: await deps.data.list(page.data, page.codeVersion, scope.data) })
        return true
      }
      if (first === 'status' && second === undefined && method === 'GET') {
        const page = gate(caller, viaFromQuery(url, pluginId), 'storage', pluginId)
        json(res, await deps.data.status(page.data, page.codeVersion))
        return true
      }
      if (first === 'migrate' && method === 'POST') {
        context.requireScope(caller, 'run')
        if (second === 'lease') {
          const input = leaseSchema.parse(await jsonBody(req))
          const page = gate(caller, input.via, 'storage', pluginId)
          // Only the scopes this page declares, and only sessions a page may use from this device, leave the Host; any
          // session that cannot be judged readable counts as unreadable. The rest is carried forward unchanged.
          const usable = new Set<string>()
          for (const sessionId of await deps.data.sessionScopes(page.data, page.codeVersion))
            if (
              await deps.pageSession(caller, sessionId, true).then(
                () => true,
                () => false,
              )
            )
              usable.add(sessionId)
          context.recheck(caller, 'run')
          const declared = page.app.capabilities.storage!
          json(
            res,
            await deps.data.lease(page.data, page.codeVersion, caller.device.id, scope => {
              const kind = scopeKind(scope)
              return declared.includes(kind) && (kind !== 'session' || usable.has(scope.slice('session:'.length)))
            }),
          )
          return true
        }
        if (second !== undefined) throw new AppError(404, 'not-found', '接口不存在。')
        const input = migrateSchema.parse(await jsonBody(req, PLUGIN_BYTES + PLUGIN_BYTES / 4 + 1024 * KIB))
        const page = gate(caller, input.via, 'storage', pluginId)
        for (const item of input.documents)
          if (!page.app.capabilities.storage!.includes(scopeKind(item.scope)))
            refuse(pluginId, page.appId, caller.device.id, `storage:${scopeKind(item.scope)}`)
        for (const named of new Set(input.documents.map(item => item.scope).filter(item => scopeKind(item) === 'session')))
          await deps.pageSession(caller, named.slice('session:'.length), true)
        context.recheck(caller, 'run')
        const result = await deps.data.migrate(page.data, page.codeVersion, caller.device.id, input, async change => {
          await context.audited({
            action: 'app.data.migrate',
            actor: context.actorOf(caller),
            detail: { pluginId, ...change, toVersion: input.toVersion },
          })
        })
        if (!result.replay)
          void deps.diagnostics
            .record(pluginId, {
              appId: page.appId,
              source: 'migration',
              message: `数据已更新到版本 ${input.toVersion}（第 ${result.generation} 代）`,
            })
            .catch(() => {})
        context.refresh()
        json(res, result)
        return true
      }
      if (first === undefined || second === undefined || first === 'status' || first === 'migrate')
        throw new AppError(404, 'not-found', '接口不存在。')
      const scope = scopeSchema.safeParse(first)
      const docKey = keySchema.safeParse(second)
      if (!scope.success || !docKey.success) throw new AppError(400, 'invalid-input', '数据作用域或键无效。')
      if (method === 'GET') {
        const page = gate(caller, viaFromQuery(url, pluginId), 'storage', pluginId)
        await scopeAccess(caller, page, scope.data, false)
        const document = await deps.data.get(page.data, page.codeVersion, scope.data, docKey.data)
        if (!document) throw new AppError(404, 'app-data-not-found', '找不到这个文档。')
        json(res, { document })
        return true
      }
      if (method === 'PUT' || method === 'DELETE') {
        context.requireScope(caller, 'run')
        const body = await jsonBody(req, DOCUMENT_BYTES + 64 * KIB)
        const input = method === 'PUT' ? writeSchema.parse(body) : removeSchema.parse(body)
        const page = gate(caller, input.via, 'storage', pluginId)
        await scopeAccess(caller, page, scope.data, true)
        if (!writes.take(`${input.via.app}\n${caller.device.id}`))
          throw new AppError(429, 'app-rate-limited', '这个页面保存太频繁，请稍后再试。', { retryAfter: 60 })
        const result =
          method === 'PUT'
            ? await deps.data.put(page.data, page.codeVersion, caller.device.id, {
                scope: scope.data,
                key: docKey.data,
                requestId: input.requestId,
                ifVersion: input.ifVersion,
                value: (input as z.infer<typeof writeSchema>).value,
              })
            : await deps.data.remove(page.data, page.codeVersion, caller.device.id, {
                scope: scope.data,
                key: docKey.data,
                requestId: input.requestId,
                ifVersion: input.ifVersion,
              })
        if (!result.replay) deps.broadcast({ pluginId, scope: scope.data, key: docKey.data, version: result.version })
        json(res, result)
        return true
      }
      throw new AppError(404, 'not-found', '接口不存在。')
    },
  }
}

/** The permission a session runs with, as a page start records it and a page's input compares it. */
export function permissionOf(detail: TaskHead): { level: 'L1' | 'L3'; mode?: string; defaultMode?: string } {
  return {
    level: detail.permission?.level ?? detail.summary.level ?? 'L1',
    ...(detail.permission?.expectedMode !== undefined ? { mode: detail.permission.expectedMode } : {}),
    ...(detail.permission?.defaultMode !== undefined ? { defaultMode: detail.permission.defaultMode } : {}),
  }
}

/** The last reply of a session as plain text, at most 64 KiB, with its end state. */
function lastReplyOf(detail: Awaited<ReturnType<RouteContext['hub']['detailRows']>>): AppLastReply {
  const reply = detail.messages.findLast(message => message.role === 'assistant' && message.text.trim())
  let text = reply?.text ?? ''
  let truncated = false
  if (Buffer.byteLength(text) > LAST_REPLY_BYTES) {
    truncated = true
    text = Buffer.from(text).subarray(0, LAST_REPLY_BYTES).toString('utf8').replace(/�+$/u, '')
  }
  return {
    sessionId: detail.summary.id,
    status: detail.summary.status,
    ...(detail.summary.runOutcome ? { runOutcome: detail.summary.runOutcome } : {}),
    ...(reply ? { reply: { messageId: reply.id, text, ...(truncated ? { truncated: true as const } : {}) } } : {}),
  }
}

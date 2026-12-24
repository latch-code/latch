import { randomUUID } from 'node:crypto'
import { Context, type Fiber } from 'cordis'
import {
  APP_METHOD_NAME,
  PROVIDER_KINDS,
  validHarnessQueueMeta,
  type PluginInfo,
  type SkillInfo,
  type UiPanelInfo,
} from '@latch-code/protocol'
import {
  AppError,
  type PluginAgentBridge,
  type PluginAgentTriggerInput,
  type PluginDecisionHandler,
  type PluginDecisionInput,
  type PluginDecisionSettledHandler,
  type PluginFeedbackHandler,
  type PluginReplyHandler,
  type PluginMethodContext,
  type PluginMethodDefinition,
  type PluginServiceConnection,
  type HarnessDriver,
  type HarnessOffer,
  type CapabilityLease,
  type HarnessLease,
  type HarnessPlugin,
  type ModelProvider,
  type ModelServiceOffer,
  type PluginContext,
  type PluginSettings,
  type RuntimeRegistry,
  type ToolDefinition,
  type UiPanelDefinition,
  type UiPanelLease,
  type ClientPanelDefinition,
  type ClientPanelLease,
  type SkillDefinition,
  type TransportDriver,
  type TransportLease,
} from '@latch-code/sdk'
import { z } from 'zod'
import { checkedClientPanel, checkedUiPanel, renderUiPanel } from './ui-panels.ts'
import { sha256Hex } from './node-kit/digest.ts'
import { redactKnownSecrets } from './node-kit/redact.ts'

const skillSchema = z
  .object({
    id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/u),
    name: z.string().trim().min(1).max(80),
    description: z.string().max(500),
    content: z.string().trim().min(1).max(32_000),
  })
  .strict()

const modelServiceSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/u),
  name: z.string().trim().min(1).max(80),
  kind: z.enum(PROVIDER_KINDS),
  requiresKey: z.boolean().optional(),
  help: z.string().max(240).optional(),
  endpoint: z.custom<ModelServiceOffer['endpoint']>(value => typeof value === 'function'),
})

/** At most this many Harness offers per plugin, as `harnesses` in latch-plugin.json allows. */
export const MAX_HARNESS_OFFERS = 8
const HARNESS_OFFER_VALUE_BYTES = 1024
/** A plain argument: no NUL and no `{…}` placeholder, since nothing fills one in. */
const harnessOfferArg = z
  .string()
  .max(HARNESS_OFFER_VALUE_BYTES)
  .refine(text => Buffer.byteLength(text) <= HARNESS_OFFER_VALUE_BYTES && !text.includes('\0') && !/\{[^{}]*\}/u.test(text))
/**
 * A Harness offer (`HarnessOffer`). The command is a program name only, found on PATH at add time: a path would name a
 * file of the plugin's choosing rather than a program the person installed. Mirrored for the manifest in the Host's
 * `plugin-harness-offers-schema.ts`, which `latch-plugin check` bundles without this registry.
 */
export const harnessOfferSchema = z.strictObject({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/u),
  name: z.string().trim().min(1).max(80),
  description: z.string().max(240).optional(),
  command: z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9._+-]{0,127}$/u),
  args: z.array(harnessOfferArg).max(32),
  login: z.strictObject({ args: z.array(harnessOfferArg).max(32) }).optional(),
  install: z.string().max(240).optional(),
  queue: z.strictObject({ meta: z.string().max(260).refine(validHarnessQueueMeta) }).optional(),
})

const METHOD_TIMEOUT_MS = 30_000
export const MAX_METHOD_TIMEOUT_MS = 120_000
const methodSchema = z.strictObject({
  name: z.string().regex(APP_METHOD_NAME),
  access: z.enum(['view', 'run', 'admin']).optional(),
  local: z.boolean().optional(),
  timeoutMs: z.number().int().min(1).max(MAX_METHOD_TIMEOUT_MS).optional(),
  run: z.custom<PluginMethodDefinition['run']>(value => typeof value === 'function'),
})

/** A Host method as the Host calls it: its defaults filled in (`admin`, this computer only, 30 s). */
export interface RegisteredMethod {
  name: string
  access: 'view' | 'run' | 'admin'
  local: boolean
  timeoutMs: number
  run(input: unknown, context: PluginMethodContext): unknown
}

/** A call of one method holds the generation that registered it until `release`: a replacement waits for it. */
export interface PluginMethodLease {
  method: RegisteredMethod
  release(): void
}

/** A Harness offer with the plugin that registered it. */
export interface RegisteredHarnessOffer {
  pluginId: string
  pluginName: string
  enabled: boolean
  offer: Readonly<HarnessOffer>
}

/** A model service offer with the plugin that registered it, as the Host reads it. */
export interface RegisteredModelService {
  pluginId: string
  pluginName: string
  enabled: boolean
  offer: Readonly<ModelServiceOffer>
}

interface Entry {
  revision?: string
  activation: string
  plugin: HarnessPlugin
  managed?: PluginInfo['managed']
  enabled: boolean
  /** Every lease: runs and harness mounts. A plugin with any cannot be disabled, removed or collected. */
  leases: number
  /** Leases of runs only (`acquire`), which is what the plugin list calls in use; a mounted harness is not a run. */
  runs: number
  providers: ModelProvider[]
  tools: ToolDefinition[]
  harnesses: HarnessDriver[]
  transports: TransportDriver[]
  transportLeases: Set<{ invalidate(): void; done: Promise<void> }>
  panels: UiPanelDefinition[]
  clientPanels: Array<ClientPanelDefinition & { hash: string }>
  skills: SkillDefinition[]
  modelServices: Array<Readonly<ModelServiceOffer>>
  harnessOffers: Array<Readonly<HarnessOffer>>
  reply?: { handler: PluginReplyHandler; outboundTools: ReadonlySet<string> }
  decisions?: { handler: PluginDecisionHandler; settled?: PluginDecisionSettledHandler }
  feedback?: { handler: PluginFeedbackHandler }
  methods: RegisteredMethod[]
  disposers: Array<() => void | Promise<void>>
  cleanupFailures: unknown[]
  fiber?: Fiber
}

export interface RegisterOptions {
  /** Host-verified complete applied source/config revision. Absence means this activation only. */
  revision?: string
  managed?: PluginInfo['managed']
}
export interface ReplaceOptions extends RegisterOptions {
  /** Keep a plugin the user disabled disabled; the new generation is installed without activation. */
  preserveEnabled?: boolean
}
export interface AcquireOptions {
  sourceReplyPlugin?: { id: string; revision: string }
  /** A saved execution grant must still name exactly these enabled plugin revisions. */
  expectedRevisions?: Readonly<Record<string, string>>
  /** `pluginId:skillId` to lease, from any enabled plugin; `pluginIds` then limits tools only. */
  skillIds?: string[]
  /** Explicit capability owners; an empty list leases no tools or skills. Provider availability is independent. */
  pluginIds?: ReadonlyArray<string>
  /** `false` leases only the provider's plugin, so tool plugins stay free to change during chat runs. */
  tools?: boolean
}
export interface PluginRevisionSnapshot {
  revisions: Record<string, string>
  persistent: boolean
}
export type RegistryLogger = (message: string, error: unknown) => void
/** What one activation of a plugin reads as `context.settings`; read once per activation. */
export type PluginSettingsSource = (plugin: HarnessPlugin) => PluginSettings

/** Declared defaults only, for a registry without a Host store: secrets are never set. */
function defaultPluginSettings(plugin: HarnessPlugin): PluginSettings {
  const fields = plugin.settings ?? []
  return Object.freeze({
    get: (key: string) => {
      const field = fields.find(item => item.key === key)
      return field && field.type !== 'secret' ? field.default : undefined
    },
    secret: () => undefined,
  })
}

/** One argument of a Cordis log message as text: an error by its message, never its stack. */
function cordisArgument(value: unknown): string {
  if (value instanceof Error) return value.message
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

const IN_USE = '任务、界面读取或当前加载的 Harness 正在使用此插件，请结束任务或关闭 Latch 服务后再'

/** Cordis owns plugin fibers; leases and staged publication are application policy. */
export class PluginRegistry implements RuntimeRegistry {
  private readonly root: Context
  private readonly log: RegistryLogger
  private readonly entries = new Map<string, Entry>()
  private readonly mutating = new Set<string>()
  private readonly staged = new Map<string, Entry>()
  /** Replaced generations that still serve leases; each is disposed when its last lease ends. */
  private readonly retired = new Set<Entry>()
  private readonly disposals = new Set<Promise<void>>()
  private settingsSource: PluginSettingsSource = defaultPluginSettings
  private contextExtension: (plugin: HarnessPlugin) => Readonly<Record<symbol, unknown>> = () => ({})
  private commandFinder: (name: string) => string | undefined = () => undefined
  private agentBridgeFactory: (pluginId: string) => PluginAgentBridge | undefined = () => undefined
  private serviceConnectionLookup: (pluginId: string, serviceId: string) => PluginServiceConnection | undefined = () => undefined
  private readonly watchers = new Set<(id: string) => void>()

  constructor(
    root: Context = new Context(),
    log: RegistryLogger = (message, error) => console.error(`[Latch] ${message}:`, error instanceof Error ? error.message : error),
  ) {
    this.root = root
    this.log = log
    // What Cordis catches itself (an effect, a listener or an unload that threw) goes to its logger, which exports
    // nowhere by default: errors and warnings come here, masked, under the plugin whose fiber raised them.
    root.logger.exporter({
      levels: { default: 1 },
      export: message => {
        const name = message.fiber?.deref()?.name
        const text = redactKnownSecrets(message.args.map(cordisArgument).join(' '))
        this.log(redactKnownSecrets(name && name !== 'root' ? `Plugin ${name}: Cordis ${message.type}` : `Cordis ${message.type}`), text)
      },
    })
  }

  /** Where activations read their settings from; set before the first plugin is enabled. */
  useSettings(source: PluginSettingsSource): void {
    this.settingsSource = source
  }

  /** How `context.findCommand` finds a program: the Host's own lookup. Without one, nothing is found. */
  useCommands(find: (name: string) => string | undefined): void {
    this.commandFinder = find
  }

  /** How `context.agents` lists and triggers Personal Agents for an active plugin generation. */
  useAgents(factory: (pluginId: string) => PluginAgentBridge | undefined): void {
    this.agentBridgeFactory = factory
  }

  /** How `context.service(id)` reads connection details of a plugin's own declared services. */
  useServiceConnections(lookup: (pluginId: string, serviceId: string) => PluginServiceConnection | undefined): void {
    this.serviceConnectionLookup = lookup
  }

  /**
   * Host-only members of every activation context, under symbols: what the SDK does not offer plugin authors but a
   * Host-side loader (a package's declared services) reads. Set before the first plugin is enabled.
   */
  extendContext(extension: (plugin: HarnessPlugin) => Readonly<Record<symbol, unknown>>): void {
    this.contextExtension = extension
  }

  /**
   * Told after a plugin's published state changed: a generation was enabled, replaced, disabled, retired or removed.
   * The listener reads the registry for what is current now; it runs synchronously and its errors are logged.
   */
  watch(listener: (id: string) => void): () => void {
    this.watchers.add(listener)
    return () => this.watchers.delete(listener)
  }

  private changed(id: string): void {
    for (const listener of this.watchers) {
      try {
        listener(id)
      } catch (error) {
        this.log(`Plugin ${id} change listener failed`, error)
      }
    }
  }

  /** The settings the current generation of a plugin declares, if any. */
  declaredSettings(id: string): HarnessPlugin['settings'] {
    return this.entries.get(id)?.plugin.settings
  }

  /**
   * Activates the current plugin object again (its saved settings changed), keeping its revision and owner. `enabled`
   * is whether the plugin should run: one that should but failed to start is started now. A failure leaves the
   * running generation and nothing of `beforeCommit` happens.
   */
  async reactivate(id: string, beforeCommit: () => Promise<void>, enabled: boolean): Promise<void> {
    const entry = this.entry(id)
    await this.replace(entry.plugin, beforeCommit, {
      ...(entry.revision ? { revision: entry.revision } : {}),
      ...(entry.managed ? { managed: entry.managed } : {}),
      preserveEnabled: !enabled,
    })
  }

  private newEntry(plugin: HarnessPlugin, managed?: PluginInfo['managed'], revision?: string): Entry {
    if (revision !== undefined && !/^[a-f0-9]{64}$/u.test(revision))
      throw new AppError(400, 'plugin-revision-invalid', '插件修订摘要无效。')
    return {
      plugin,
      activation: randomUUID(),
      ...(revision ? { revision } : {}),
      ...(managed ? { managed } : {}),
      enabled: false,
      leases: 0,
      runs: 0,
      providers: [],
      tools: [],
      harnesses: [],
      transports: [],
      transportLeases: new Set(),
      panels: [],
      clientPanels: [],
      skills: [],
      modelServices: [],
      harnessOffers: [],
      methods: [],
      disposers: [],
      cleanupFailures: [],
    }
  }

  register(plugin: HarnessPlugin, options: RegisterOptions = {}): void {
    if (this.mutating.has(plugin.id)) throw new AppError(409, 'plugin-busy', '插件正在更新，请稍后重试')
    if (this.entries.has(plugin.id)) throw new AppError(409, 'plugin-exists', `插件 ${plugin.id} 已安装`)
    this.entries.set(plugin.id, this.newEntry(plugin, options.managed, options.revision))
  }

  async enable(id: string): Promise<void> {
    const entry = this.entry(id)
    if (entry.enabled) return
    if (this.mutating.has(id)) throw new AppError(409, 'plugin-busy', '插件正在更新，请稍后重试')
    this.mutating.add(id)
    try {
      await this.activate(entry)
      entry.enabled = true
      this.changed(id)
    } catch (error) {
      try {
        await this.dispose(entry)
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'Plugin activation and cleanup failed')
      }
      throw error
    } finally {
      this.mutating.delete(id)
    }
  }

  private async activate(entry: Entry, previous?: Entry): Promise<void> {
    entry.activation = randomUUID()
    // A retired generation is no longer acquirable, so its registrations do not block a new one.
    const candidates = () => [...this.entries.values(), ...this.staged.values()].filter(other => other !== previous)
    const source = this.settingsSource(entry.plugin)
    const settings: PluginSettings = Object.freeze({ get: (key: string) => source.get(key), secret: (key: string) => source.secret(key) })
    const rawAgents = this.agentBridgeFactory(entry.plugin.id)
    const loading = this.root.plugin({
      name: entry.plugin.id,
      apply: async (ctx: Context) => {
        const assertLive = () => {
          try {
            ctx.fiber.assertActive()
          } catch {
            throw new AppError(409, 'plugin-disabled', '插件已停用。')
          }
          if (this.retired.has(entry)) throw new AppError(409, 'plugin-disabled', '插件已停用或已替换。')
        }
        const assertPublished = () => {
          assertLive()
          if (this.entries.get(entry.plugin.id) !== entry || !entry.enabled)
            throw new AppError(409, 'plugin-disabled', '插件尚未生效或已停用。')
        }
        // One effect preserves awaited LIFO cleanup even though Cordis unloads
        // independent effects concurrently and only logs their exceptions.
        ctx.effect(() => () => this.cleanup(entry), 'Latch plugin contributions')
        const context: PluginContext = {
          registerProvider: provider => {
            ctx.fiber.assertActive()
            if (candidates().some(e => e.providers.some(p => p.id === provider.id))) {
              throw new AppError(409, 'provider-exists', `模型接口 ${provider.id} 已注册`)
            }
            entry.providers.push(provider)
          },
          registerTool: tool => {
            ctx.fiber.assertActive()
            if (!/^[a-zA-Z0-9_-]{1,64}$/.test(tool.name)) throw new Error('Invalid tool name')
            if (candidates().some(e => e.tools.some(t => t.name === tool.name))) {
              throw new AppError(409, 'tool-exists', `工具 ${tool.name} 已注册`)
            }
            entry.tools.push(tool)
          },
          registerHarness: driver => {
            ctx.fiber.assertActive()
            if (!/^[a-zA-Z0-9_-]{1,64}$/.test(driver.id)) throw new Error('Invalid harness id')
            if (candidates().some(e => e.harnesses.some(h => h.id === driver.id))) {
              throw new AppError(409, 'harness-exists', `Harness ${driver.id} 已注册`)
            }
            entry.harnesses.push(driver)
          },
          registerTransport: driver => {
            ctx.fiber.assertActive()
            if (
              !/^[A-Za-z0-9_-]{1,64}$/u.test(driver.id)
              || !['native-stream-v1', 'latch-relay-v1', 'latch-relay-v2'].includes(driver.profile)
              || typeof driver.open !== 'function'
              || (driver.listen !== undefined && typeof driver.listen !== 'function')
            )
              throw new AppError(400, 'transport-invalid', '连接插件的传输声明无效。')
            if (candidates().some(e => e.transports.some(item => item.id === driver.id)))
              throw new AppError(409, 'transport-exists', '连接传输标识已注册。')
            const descriptors = z
              .array(
                z.strictObject({
                  version: z.literal(1),
                  driverId: z.literal(driver.id),
                  channelId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u),
                  endpoint: z.string().min(1).max(1024),
                }),
              )
              .max(16)
              .parse(driver.descriptors ?? [])
            if (new Set(descriptors.map(value => value.channelId)).size !== descriptors.length)
              throw new AppError(400, 'transport-invalid', '连接通道标识重复。')
            if (
              candidates().reduce(
                (sum, owner) => sum + owner.transports.reduce((count, item) => count + (item.descriptors?.length ?? 0), 0),
                0,
              )
                + descriptors.length
              > 8
            )
              throw new AppError(409, 'transport-limit', '最多启用八个插件连接通道。')
            entry.transports.push({
              id: driver.id,
              profile: driver.profile,
              descriptors: Object.freeze(descriptors.map(value => Object.freeze(value))),
              open: input => driver.open(input),
              ...(driver.listen ? { listen: input => driver.listen!(input) } : {}),
            })
          },
          registerUiPanel: panel => {
            ctx.fiber.assertActive()
            const checked = checkedUiPanel(panel)
            if ([...entry.panels, ...entry.clientPanels].some(item => item.id === checked.id))
              throw new AppError(409, 'ui-panel-exists', '扩展面板标识重复。')
            entry.panels.push(checked)
          },
          registerClientPanel: panel => {
            ctx.fiber.assertActive()
            const checked = checkedClientPanel(panel)
            if ([...entry.panels, ...entry.clientPanels].some(item => item.id === checked.id))
              throw new AppError(409, 'ui-panel-exists', '扩展面板标识重复。')
            entry.clientPanels.push({ ...checked, hash: sha256Hex(checked.source) })
          },
          registerSkill: skill => {
            ctx.fiber.assertActive()
            const checked = skillSchema.parse(skill)
            if (entry.skills.some(item => item.id === checked.id)) throw new AppError(409, 'skill-exists', '技能标识重复。')
            entry.skills.push(checked)
          },
          registerModelService: offer => {
            ctx.fiber.assertActive()
            const { endpoint, ...checked } = modelServiceSchema.parse(offer)
            if (entry.modelServices.some(item => item.id === checked.id))
              throw new AppError(409, 'model-service-exists', '模型服务标识重复。')
            entry.modelServices.push(
              Object.freeze({ ...checked, endpoint: (context: { signal: AbortSignal }) => endpoint.call(offer, context) }),
            )
          },
          registerHarnessOffer: offer => {
            ctx.fiber.assertActive()
            const checked = harnessOfferSchema.parse(offer)
            if (entry.harnessOffers.some(item => item.id === checked.id))
              throw new AppError(409, 'harness-offer-exists', 'Harness 提供的标识重复。')
            if (entry.harnessOffers.length >= MAX_HARNESS_OFFERS)
              throw new AppError(400, 'harness-offer-limit', `一个插件至多提供 ${MAX_HARNESS_OFFERS} 个 Harness。`)
            entry.harnessOffers.push(Object.freeze(structuredClone(checked)))
          },
          registerMethod: method => {
            ctx.fiber.assertActive()
            const checked = methodSchema.parse(method)
            if (entry.methods.some(item => item.name === checked.name))
              throw new AppError(409, 'plugin-method-exists', `方法 ${checked.name} 已注册`)
            const run = checked.run
            entry.methods.push(
              Object.freeze({
                name: checked.name,
                access: checked.access ?? 'admin',
                local: checked.local ?? true,
                timeoutMs: checked.timeoutMs ?? METHOD_TIMEOUT_MS,
                run: (input: unknown, context: PluginMethodContext) => run.call(method, input, context),
              }),
            )
          },
          onDispose: disposer => {
            ctx.fiber.assertActive()
            entry.disposers.push(disposer)
          },
          settings,
          findCommand: name => (typeof name === 'string' && name ? this.commandFinder(name) : undefined),
          ...(rawAgents
            ? {
                agents: Object.freeze({
                  ...(rawAgents.conversationReplies ? { conversationReplies: true as const } : {}),
                  ...(rawAgents.conversationReplyTiming ? { conversationReplyTiming: true as const } : {}),
                  registerReplyHandler: (handler: PluginReplyHandler, options: { outboundTools: readonly string[] }) => {
                    assertLive()
                    if (entry.enabled || entry.reply || typeof handler !== 'function')
                      throw new AppError(409, 'plugin-reply-registration', '此插件只能在启用时登记一次回复处理器。')
                    const names = z
                      .array(z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/u))
                      .max(64)
                      .parse(options.outboundTools)
                    entry.reply = { handler, outboundTools: new Set(names) }
                  },
                  ...(rawAgents.conversationDecisions && rawAgents.decide
                    ? {
                        conversationDecisions: true as const,
                        registerDecisionHandler: (handler: PluginDecisionHandler, options?: { settled?: PluginDecisionSettledHandler }) => {
                          assertLive()
                          const settled = options?.settled
                          // A decision is shown where its reply would go: no reply handler, no decisions.
                          if (
                            entry.enabled
                            || entry.decisions
                            || !entry.reply
                            || typeof handler !== 'function'
                            || (settled !== undefined && typeof settled !== 'function')
                          )
                            throw new AppError(
                              409,
                              'plugin-decision-registration',
                              '此插件只能在启用时、登记回复处理器之后登记一次决定处理器。',
                            )
                          entry.decisions = { handler, ...(settled ? { settled } : {}) }
                        },
                        decide: async (input: PluginDecisionInput) => {
                          assertPublished()
                          return rawAgents.decide!(input)
                        },
                      }
                    : {}),
                  ...(rawAgents.conversationFeedback
                    ? {
                        conversationFeedback: true as const,
                        registerFeedbackHandler: (handler: PluginFeedbackHandler) => {
                          assertLive()
                          if (entry.enabled || entry.feedback || !entry.reply || typeof handler !== 'function')
                            throw new AppError(
                              409,
                              'plugin-feedback-registration',
                              '此插件只能在启用时、登记回复处理器之后登记一次进度反馈处理器。',
                            )
                          entry.feedback = { handler }
                        },
                      }
                    : {}),
                  list: async () => {
                    assertLive()
                    return rawAgents.list()
                  },
                  trigger: async (input: PluginAgentTriggerInput) => {
                    assertPublished()
                    return rawAgents.trigger(input)
                  },
                }),
              }
            : {}),
          service: serviceId => {
            if (this.entries.get(entry.plugin.id) !== entry || !entry.enabled || typeof serviceId !== 'string' || !serviceId)
              return undefined
            try {
              ctx.fiber.assertActive()
            } catch {
              return undefined
            }
            return this.serviceConnectionLookup(entry.plugin.id, serviceId)
          },
          ...this.contextExtension(entry.plugin),
        }
        await entry.plugin.activate(context)
      },
    })
    // Save the handle before awaiting: a failed activation still owns a fiber.
    entry.fiber = loading
    await loading
  }

  /** Updates a plugin's displayed name in place without replacing its active generation. */
  rename(id: string, name: string): void {
    const entry = this.entries.get(id)
    if (!entry || entry.plugin.name === name) return
    entry.plugin = { ...entry.plugin, name }
    this.changed(id)
  }

  async disable(id: string, options?: { retire?: boolean }): Promise<void> {
    const entry = this.entry(id)
    const transports = this.transportLeases(id)
    if (this.leases(id) > transports.length) {
      if (options?.retire) {
        this.retire(id)
        return
      }
      throw new AppError(409, 'plugin-in-use', `${IN_USE}停用`)
    }
    if (this.mutating.has(id)) throw new AppError(409, 'plugin-busy', '插件正在更新，请稍后重试')
    this.mutating.add(id)
    try {
      entry.enabled = false
      this.changed(id)
      for (const lease of transports) lease.invalidate()
      await Promise.all(transports.map(lease => lease.done))
      await this.dispose(entry)
    } finally {
      this.mutating.delete(id)
    }
  }

  /** Stop new acquisitions immediately; existing leases own the old generation until their real settlement. */
  retire(id: string, forget = false): void {
    const entry = this.entry(id)
    if (this.mutating.has(id)) throw new AppError(409, 'plugin-busy', '插件正在更新，请稍后重试')
    entry.enabled = false
    for (const lease of entry.transportLeases) lease.invalidate()
    if (forget) this.entries.delete(id)
    else this.entries.set(id, this.newEntry(entry.plugin, entry.managed, entry.revision))
    if (entry.leases) this.retired.add(entry)
    else this.collect(entry)
    this.changed(id)
  }

  /** Disables and forgets a plugin. The entry is forgotten even when its cleanup reports failures. */
  async unregister(id: string): Promise<void> {
    const entry = this.entry(id)
    const transports = this.transportLeases(id)
    if (this.leases(id) > transports.length) throw new AppError(409, 'plugin-in-use', `${IN_USE}删除`)
    if (this.mutating.has(id)) throw new AppError(409, 'plugin-busy', '插件正在更新，请稍后重试')
    this.mutating.add(id)
    try {
      entry.enabled = false
      for (const lease of transports) lease.invalidate()
      await Promise.all(transports.map(lease => lease.done))
      await this.dispose(entry)
    } finally {
      if (this.entries.get(id) === entry) this.entries.delete(id)
      this.mutating.delete(id)
      this.changed(id)
    }
  }

  private async dispose(entry: Entry): Promise<void> {
    entry.enabled = false
    const fiber = entry.fiber
    entry.fiber = undefined
    await fiber?.dispose()
    const failures = entry.cleanupFailures.splice(0)
    if (failures.length) throw new AggregateError(failures, 'Plugin cleanup failed')
  }

  private async cleanup(entry: Entry): Promise<void> {
    entry.enabled = false
    entry.providers = []
    entry.tools = []
    entry.harnesses = []
    entry.transports = []
    entry.panels = []
    entry.clientPanels = []
    entry.skills = []
    entry.modelServices = []
    entry.harnessOffers = []
    delete entry.reply
    delete entry.decisions
    delete entry.feedback
    entry.methods = []
    const disposers = entry.disposers.splice(0).reverse()
    for (const dispose of disposers) {
      try {
        await dispose()
      } catch (error) {
        entry.cleanupFailures.push(error)
      }
    }
  }

  /** Leases (or with `runs`, run leases) held by every generation of a plugin, including retired ones still finishing runs. */
  private transportLeases(id: string): Array<{ invalidate(): void; done: Promise<void> }> {
    return [...this.entries.values(), ...this.retired].filter(entry => entry.plugin.id === id).flatMap(entry => [...entry.transportLeases])
  }

  private leases(id: string, count: 'leases' | 'runs' = 'leases'): number {
    let total = this.entries.get(id)?.[count] ?? 0
    for (const entry of this.retired) if (entry.plugin.id === id) total += entry[count]
    return total
  }

  /** `run`: the lease of a run, counted in the plugin list; a harness mount holds the other kind. */
  private lease(entries: Entry[], run: boolean): () => void {
    for (const entry of entries) {
      entry.leases++
      if (run) entry.runs++
    }
    let released = false
    return () => {
      if (released) return
      released = true
      for (const entry of entries) {
        entry.leases--
        if (run) entry.runs--
        if (!entry.leases && this.retired.delete(entry)) this.collect(entry)
      }
    }
  }

  /** Disposes a retired generation outside the caller's stack; nobody awaits a lease release. */
  private collect(entry: Entry): void {
    const disposal = this.dispose(entry).catch(error => {
      this.log(`Retired plugin ${entry.plugin.id} cleanup failed`, error)
    })
    this.disposals.add(disposal)
    void disposal.finally(() => this.disposals.delete(disposal))
  }

  /** A conservative revision for legacy closures; only a Host-supplied content revision survives restart. */
  revisionSnapshot(ids: ReadonlyArray<string>): PluginRevisionSnapshot {
    if (ids.length > 128 || ids.some(id => !/^[A-Za-z0-9_-]{1,64}$/u.test(id)))
      throw new AppError(400, 'plugin-revision-invalid', '插件修订范围无效。')
    const revisions = new Map<string, string>()
    let persistent = true
    for (const id of [...new Set(ids)].sort()) {
      const entry = this.entries.get(id)
      if (!entry?.enabled) throw new AppError(409, 'plugin-unavailable', '需要的插件已停用或移除。')
      if (this.mutating.has(id)) throw new AppError(409, 'plugin-busy', '需要的插件正在更新，请稍后重试。')
      revisions.set(id, entry.revision ?? sha256Hex('latch-plugin-activation-v1\0' + entry.activation))
      if (entry.revision === undefined) persistent = false
    }
    return { revisions: Object.fromEntries(revisions), persistent }
  }
  providerOwner(providerId: string): string | undefined {
    return [...this.entries.values()].find(entry => entry.enabled && entry.providers.some(provider => provider.id === providerId))?.plugin
      .id
  }

  acquire(providerId: string, options: AcquireOptions = {}): CapabilityLease {
    if (options.expectedRevisions !== undefined) {
      const ids = Object.keys(options.expectedRevisions)
      const current = this.revisionSnapshot(ids)
      if (ids.some(id => current.revisions[id] !== options.expectedRevisions![id]))
        throw new AppError(409, 'plugin-revision-changed', '插件已更新，原执行授权暂停，请重新确认设置。')
    }
    if (options.sourceReplyPlugin) {
      const { id, revision } = options.sourceReplyPlugin
      if (this.revisionSnapshot([id]).revisions[id] !== revision)
        throw new AppError(409, 'plugin-revision-changed', '来源插件已更新，不能继续原消息回复。')
    }
    const selected = [...this.entries.values()].filter(e => e.enabled)
    const owner = selected.find(e => e.providers.some(p => p.id === providerId))
    const provider = owner?.providers.find(p => p.id === providerId)
    if (!owner || !provider) throw new AppError(409, 'provider-unavailable', '请先配置并启用模型接口')
    const withTools = options.tools !== false
    const requested = options.pluginIds === undefined ? undefined : new Set(options.pluginIds)
    if (requested && [...requested].some(id => !selected.some(entry => entry.plugin.id === id)))
      throw new AppError(409, 'agent-plugin-unavailable', '选择的插件已停用或移除，请更新这个 Agent。')
    const capabilities = selected.filter(entry => requested === undefined || requested.has(entry.plugin.id))
    const skillIds = options.skillIds === undefined ? undefined : new Set(options.skillIds)
    const skillOwners = skillIds
      ? selected.filter(entry => entry.skills.some(skill => skillIds.has(`${entry.plugin.id}:${skill.id}`)))
      : capabilities
    const contributors = [
      ...new Set([owner, ...capabilities.filter(e => withTools && e.tools.length), ...skillOwners.filter(e => e.skills.length)]),
    ]
    // Only what the run actually receives: a plugin giving it nothing, such as an engine, is not part of the authority.
    if (options.expectedRevisions !== undefined && contributors.some(entry => !Object.hasOwn(options.expectedRevisions!, entry.plugin.id)))
      throw new AppError(409, 'plugin-revision-missing', '执行授权缺少实际插件修订，请重新确认设置。')
    if (contributors.some(entry => this.mutating.has(entry.plugin.id))) {
      throw new AppError(409, 'plugin-busy', '本次任务需要的插件正在更新，请稍后重试')
    }
    const tools = withTools
      ? capabilities.flatMap(entry => {
          if (entry.plugin.id !== options.sourceReplyPlugin?.id) return entry.tools
          // A replacement without a reply handler cannot provide a parallel outbound path.
          return entry.reply ? entry.tools.filter(tool => !entry.reply!.outboundTools.has(tool.name)) : []
        })
      : []
    const skills = skillOwners
      .flatMap(entry => entry.skills.map(skill => ({ ...skill, id: `${entry.plugin.id}:${skill.id}` })))
      .filter(skill => skillIds === undefined || skillIds.has(skill.id))
    if (skillIds && skills.length !== skillIds.size)
      throw new AppError(409, 'agent-skill-unavailable', '选择的技能已停用或移除，请更新这个 Agent。')
    if (skills.reduce((size, skill) => size + skill.content.length, 0) > 256_000) {
      throw new AppError(409, 'skills-too-large', '已启用技能的总长度超过 256 KB，请停用部分插件后重试。')
    }
    return { provider, tools, ...(skills.length ? { skills } : {}), release: this.lease(contributors, true) }
  }

  /** The text of enabled skills by `pluginId:skillId`, for the skills server; same limit as a lease. */
  skillBodies(ids: readonly string[]): Array<{ id: string; name: string; description: string; content: string }> {
    const wanted = new Set(ids)
    const skills = [...this.entries.values()]
      .filter(entry => entry.enabled)
      .flatMap(entry => entry.skills.map(skill => ({ ...skill, id: `${entry.plugin.id}:${skill.id}` })))
      .filter(skill => wanted.has(skill.id))
    if (skills.length !== wanted.size) throw new AppError(409, 'agent-skill-unavailable', '选择的技能已停用或移除，请更新这个 Agent。')
    if (skills.reduce((size, skill) => size + skill.content.length, 0) > 256_000)
      throw new AppError(409, 'skills-too-large', '已启用技能的总长度超过 256 KB，请停用部分插件后重试。')
    return skills.map(({ id, name, description, content }) => ({ id, name, description, content }))
  }

  /** Providers of enabled plugins, for catalogs. Use `acquire` to run one. */
  providers(): ModelProvider[] {
    return [...this.entries.values()].filter(e => e.enabled).flatMap(e => e.providers)
  }

  /** Harness drivers of enabled plugins, for catalogs. Use `acquireHarness` to run one. */
  harnesses(): HarnessDriver[] {
    return [...this.entries.values()].filter(e => e.enabled).flatMap(e => e.harnesses)
  }

  skills(): SkillInfo[] {
    return [...this.entries.values()]
      .filter(entry => entry.enabled)
      .flatMap(entry =>
        entry.skills.map(skill => ({
          id: `${entry.plugin.id}:${skill.id}`,
          pluginId: entry.plugin.id,
          pluginName: entry.plugin.name,
          name: skill.name,
          description: skill.description,
        })),
      )
  }

  /** Model service offers with their owner; a disabled plugin has none. The Host reads `endpoint`; nothing here calls it. */
  modelServices(): RegisteredModelService[] {
    return [...this.entries.values()].flatMap(entry =>
      entry.modelServices.map(offer => ({ pluginId: entry.plugin.id, pluginName: entry.plugin.name, enabled: entry.enabled, offer })),
    )
  }

  /** Harness offers with their owner; the Host lists those of enabled plugins and checks them again when one is added. */
  harnessOffers(): RegisteredHarnessOffer[] {
    return [...this.entries.values()].flatMap(entry =>
      entry.harnessOffers.map(offer => ({ pluginId: entry.plugin.id, pluginName: entry.plugin.name, enabled: entry.enabled, offer })),
    )
  }

  /** Pins the verified plugin generation until its approved source reply settles. */
  acquireReplyHandler(id: string, revision: string): { handler: PluginReplyHandler; isCurrent(): boolean; release(): void } {
    const entry = this.entries.get(id)
    if (this.revisionSnapshot([id]).revisions[id] !== revision || !entry?.reply)
      throw new AppError(409, 'plugin-reply-unavailable', '来源插件已变更或不再支持回复。')
    return {
      handler: entry.reply.handler,
      isCurrent: () => this.entries.get(id) === entry && entry.enabled && !this.mutating.has(id),
      release: this.lease([entry], false),
    }
  }

  /** Whether this generation of a plugin can show a decision in its conversation. Takes no lease. */
  offersDecisions(id: string, revision: string): boolean {
    const entry = this.entries.get(id)
    return this.revisionSnapshot([id]).revisions[id] === revision && entry?.decisions !== undefined && entry.enabled
  }

  /** Pins the plugin generation that received the event until one decision was shown, or its settlement was told. */
  acquireDecisionHandler(
    id: string,
    revision: string,
  ): { handler: PluginDecisionHandler; settled?: PluginDecisionSettledHandler; isCurrent(): boolean; release(): void } {
    const entry = this.entries.get(id)
    if (this.revisionSnapshot([id]).revisions[id] !== revision || !entry?.decisions || !entry.enabled)
      throw new AppError(409, 'plugin-decision-unavailable', '来源插件已变更或不支持在对话里作决定。')
    return {
      ...entry.decisions,
      isCurrent: () => this.entries.get(id) === entry && entry.enabled && !this.mutating.has(id),
      release: this.lease([entry], false),
    }
  }

  /** Whether any active plugin registered a turn feedback handler. */
  anyFeedback(): boolean {
    return [...this.entries.values()].some(entry => entry.enabled && entry.feedback !== undefined)
  }

  /** Whether this generation of a plugin receives turn feedback. Takes no lease and never throws. */
  offersFeedback(id: string, revision: string): boolean {
    const entry = this.entries.get(id)
    if (!entry?.enabled || !entry.feedback || this.mutating.has(id)) return false
    try {
      return this.revisionSnapshot([id]).revisions[id] === revision
    } catch {
      return false
    }
  }

  /** Pins the plugin generation that received the event until one feedback notification settles. */
  acquireFeedbackHandler(id: string, revision: string): { handler: PluginFeedbackHandler; isCurrent(): boolean; release(): void } {
    const entry = this.entries.get(id)
    if (this.revisionSnapshot([id]).revisions[id] !== revision || !entry?.feedback || !entry.enabled)
      throw new AppError(409, 'plugin-feedback-unavailable', '来源插件已变更或不支持进度反馈。')
    return {
      ...entry.feedback,
      isCurrent: () => this.entries.get(id) === entry && entry.enabled && !this.mutating.has(id),
      release: this.lease([entry], false),
    }
  }

  /** Tools registered by an enabled plugin, for Settings › Plugins tool-approval trust. */
  pluginTools(pluginId: string): Array<{ name: string; title?: string; description?: string }> {
    const entry = this.entries.get(pluginId)
    if (!entry || !entry.enabled) return []
    return entry.tools.map(tool => ({
      name: tool.name,
      ...(tool.title ? { title: tool.title } : {}),
      ...(tool.description ? { description: tool.description } : {}),
    }))
  }

  private panelInfo(entry: Entry, panel: UiPanelDefinition | (ClientPanelDefinition & { hash: string })): UiPanelInfo {
    return {
      id: `${entry.plugin.id}:${panel.id}`,
      pluginId: entry.plugin.id,
      pluginName: entry.plugin.name,
      title: panel.title,
      ...(panel.description === undefined ? {} : { description: panel.description }),
      ...(panel.harnessIds === undefined ? {} : { harnessIds: [...panel.harnessIds] }),
      ...('hash' in panel ? { moduleHash: panel.hash, ...(panel.context ? { context: true } : {}) } : {}),
    }
  }

  uiPanels(): UiPanelInfo[] {
    return [...this.entries.values()]
      .filter(entry => entry.enabled)
      .flatMap(entry =>
        [...entry.panels.filter(panel => panel.listed !== false), ...entry.clientPanels].map(panel => this.panelInfo(entry, panel)),
      )
  }

  acquireClientPanel(id: string, hash: string): ClientPanelLease {
    const entry = [...this.entries.values()].find(
      item => item.enabled && item.clientPanels.some(panel => `${item.plugin.id}:${panel.id}` === id && panel.hash === hash),
    )
    const panel = entry?.clientPanels.find(item => `${entry.plugin.id}:${item.id}` === id && item.hash === hash)
    if (!entry || !panel) throw new AppError(404, 'ui-panel-unavailable', '这个界面模块已更新或停用，请刷新。')
    if (this.mutating.has(entry.plugin.id)) throw new AppError(409, 'plugin-busy', '面板插件正在更新，请稍后重试。')
    return { info: this.panelInfo(entry, panel), source: panel.source, release: this.lease([entry], false) }
  }

  acquireUiPanel(id: string): UiPanelLease {
    const entry = [...this.entries.values()].find(item => item.enabled && item.panels.some(panel => `${item.plugin.id}:${panel.id}` === id))
    const panel = entry?.panels.find(item => `${entry.plugin.id}:${item.id}` === id)
    if (!entry || !panel) throw new AppError(404, 'ui-panel-unavailable', '这个扩展面板已停用或移除。')
    if (this.mutating.has(entry.plugin.id)) throw new AppError(409, 'plugin-busy', '面板插件正在更新，请稍后重试。')
    return {
      info: this.panelInfo(entry, panel),
      render: context => renderUiPanel(panel, context, this.log),
      release: this.lease([entry], false),
    }
  }

  list(): PluginInfo[] {
    return [...this.entries.values()].map(entry => this.describe(entry))
  }

  /** One plugin as `list` gives it. A caller that asks about one plugin does not have every plugin described for it. */
  info(id: string): PluginInfo | undefined {
    const entry = this.entries.get(id)
    return entry && this.describe(entry)
  }

  /**
   * Whether a plugin is registered, and then whether it is enabled and what the Host manages it as: the questions asked
   * most, many times in one request, answered without listing what any plugin offers.
   */
  state(id: string): { enabled: boolean; managed?: PluginInfo['managed'] } | undefined {
    const entry = this.entries.get(id)
    return entry && { enabled: entry.enabled, ...(entry.managed ? { managed: entry.managed } : {}) }
  }

  private describe(e: Entry): PluginInfo {
    return {
      id: e.plugin.id,
      name: e.plugin.name,
      version: e.plugin.version,
      description: e.plugin.description,
      ...(e.plugin.package ? { package: e.plugin.package } : {}),
      enabled: e.enabled,
      activeRuns: this.leases(e.plugin.id, 'runs'),
      capabilities: [
        ...e.providers.map(p => `provider:${p.id}`),
        ...e.tools.map(t => `tool:${t.name}`),
        ...e.harnesses.map(h => `harness:${h.id}`),
        ...e.transports.map(driver => `transport:${driver.id}`),
        ...e.panels.map(panel => `${panel.listed === false ? 'data' : 'ui'}:${panel.id}`),
        ...e.clientPanels.flatMap(panel => [`ui:${panel.id}`, ...(panel.context ? [`ui-context:${panel.id}`] : [])]),
        ...e.skills.map(skill => `skill:${skill.id}`),
        ...e.modelServices.map(offer => `model-service:${offer.id}`),
        ...e.harnessOffers.map(offer => `harness-offer:${offer.id}`),
      ],
      ...(e.managed ? { managed: e.managed } : {}),
      ...(e.plugin.settings?.length ? { settings: true as const } : {}),
    }
  }

  transports(): Array<{
    id: string
    profile: TransportDriver['profile']
    descriptors: ReadonlyArray<import('@latch-code/sdk').TransportDescriptor>
  }> {
    return [...this.entries.values()]
      .filter(entry => entry.enabled)
      .flatMap(entry =>
        entry.transports.map(driver => ({
          id: driver.id,
          profile: driver.profile,
          descriptors: driver.descriptors ?? [],
        })),
      )
  }

  acquireTransport(id: string): TransportLease {
    const entry = [...this.entries.values()].find(entry => entry.enabled && entry.transports.some(driver => driver.id === id))
    const driver = entry?.transports.find(driver => driver.id === id)
    if (!entry || !driver) throw new AppError(409, 'transport-unavailable', '请先安装并启用这个连接插件。')
    if (this.mutating.has(entry.plugin.id)) throw new AppError(409, 'plugin-busy', '连接插件正在更新，请稍后重试。')
    let invalidate!: () => void,
      finish!: () => void,
      released = false
    const invalidated = new Promise<void>(resolve => {
        invalidate = resolve
      }),
      done = new Promise<void>(resolve => {
        finish = resolve
      }),
      reference = { invalidate, done },
      release = this.lease([entry], false)
    entry.transportLeases.add(reference)
    return {
      driver,
      isCurrent: () => this.entries.get(entry.plugin.id) === entry && entry.enabled && !this.mutating.has(entry.plugin.id),
      invalidated,
      release() {
        if (released) return
        released = true
        entry.transportLeases.delete(reference)
        release()
        finish()
      },
    }
  }

  /**
   * A method of the generation that runs now, held until `release`: a replacement (a settings save, an update) publishes
   * its new generation at once but disposes this one only after the call settled. Undefined when the plugin is not
   * enabled or its current generation registered no such method.
   */
  acquireMethod(pluginId: string, name: string): PluginMethodLease | undefined {
    const entry = this.entries.get(pluginId)
    const method = entry?.enabled ? entry.methods.find(item => item.name === name) : undefined
    if (!entry || !method) return undefined
    return { method, release: this.lease([entry], false) }
  }

  acquireHarness(id: string): HarnessLease {
    const entry = [...this.entries.values()].find(entry => entry.enabled && entry.harnesses.some(driver => driver.id === id))
    const driver = entry?.harnesses.find(driver => driver.id === id)
    if (!entry || !driver) throw new AppError(409, 'harness-unavailable', `请先配置并启用 Harness ${id}`)
    if (this.mutating.has(entry.plugin.id)) throw new AppError(409, 'plugin-busy', 'Harness 插件正在更新，请稍后重试')
    return { driver, release: this.lease([entry], false) }
  }

  /**
   * Stage activation, persist external state, then publish the new generation without another await.
   * A previous generation that still holds leases keeps serving them and is disposed after the last
   * release. Once published, cleanup failures of the old generation are logged, not thrown.
   */
  async replace(plugin: HarnessPlugin, beforeCommit?: () => Promise<void>, options: ReplaceOptions = {}): Promise<void> {
    const previous = this.entries.get(plugin.id)
    if (this.mutating.has(plugin.id)) throw new AppError(409, 'plugin-busy', '插件正在更新，请稍后重试')
    const staged = this.newEntry(plugin, options.managed ?? previous?.managed, options.revision)
    const keepDisabled = options.preserveEnabled === true && previous !== undefined && !previous.enabled
    this.mutating.add(plugin.id)
    this.staged.set(plugin.id, staged)
    let committed = false
    try {
      if (!keepDisabled) await this.activate(staged, previous)
      await beforeCommit?.()
      staged.enabled = !keepDisabled
      this.entries.set(plugin.id, staged)
      if (previous) for (const lease of previous.transportLeases) lease.invalidate()
      committed = true
      this.changed(plugin.id)
      if (previous?.leases) this.retired.add(previous)
      else if (previous)
        await this.dispose(previous).catch(error => {
          this.log(`Replaced plugin ${plugin.id} cleanup failed`, error)
        })
    } catch (error) {
      if (!committed) {
        try {
          await this.dispose(staged)
        } catch (cleanupError) {
          throw new AggregateError([error, cleanupError], 'Plugin replacement and cleanup failed')
        }
      }
      throw error
    } finally {
      this.staged.delete(plugin.id)
      this.mutating.delete(plugin.id)
    }
  }

  async close(): Promise<void> {
    if (this.retired.size || [...this.entries.values()].some(entry => entry.leases)) {
      throw new AppError(409, 'plugin-in-use', '关闭插件前必须释放任务与 Harness')
    }
    if (this.mutating.size) throw new AppError(409, 'plugin-busy', '插件正在更新，请稍后关闭')
    const failures: unknown[] = []
    for (const id of [...this.entries.keys()].reverse()) {
      try {
        await this.disable(id)
      } catch (error) {
        failures.push(error)
      }
    }
    await Promise.all(this.disposals)
    await this.root.fiber.dispose()
    if (failures.length) throw new AggregateError(failures, 'Plugin registry cleanup failed')
  }

  private entry(id: string): Entry {
    const entry = this.entries.get(id)
    if (!entry) throw new AppError(404, 'plugin-not-found', '找不到该插件')
    return entry
  }
}

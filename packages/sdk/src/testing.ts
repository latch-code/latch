// `@latch-code/plugin-sdk/testing` (apps/host/scripts/build-plugin-sdk.ts): a recording `PluginContext` for an author's unit
// tests. Platform-neutral and without imports at run time, so it runs under `node --test`, Vitest or a browser runner.
import type { HarnessDriver } from './harness.ts'
import type {
  ClientPanelDefinition,
  HarnessOffer,
  ModelProvider,
  ModelServiceOffer,
  PluginAgentBridge,
  PluginContext,
  PluginMethodDefinition,
  PluginServiceConnection,
  PluginSettings,
  PluginSettingValue,
  SkillDefinition,
  ToolDefinition,
  UiPanelDefinition,
} from './plugins.ts'
import type { TransportDriver } from './transports.ts'

export interface TestContextOptions {
  /** What `context.settings.get` returns by key; the manifest's defaults are not applied. */
  settings?: Readonly<Record<string, PluginSettingValue>>
  /** What `context.settings.secret` returns by key. */
  secrets?: Readonly<Record<string, string>>
  /** The host module's `config`, as `activate(context, context.config)` receives it. */
  config?: Readonly<Record<string, unknown>>
  /** What `context.findCommand` finds, by program name: its absolute path. Anything else is not found. */
  commands?: Readonly<Record<string, string>>
  /** Optional `context.agents` stub for testing inbound triggers. */
  agents?: PluginAgentBridge
  /** Optional `context.service(id)` stub for testing managed service calls. */
  services?: Readonly<Record<string, PluginServiceConnection>>
}

export interface TestCallOptions {
  /** As if the call came from this computer (`host.sock`). Default true. */
  local?: boolean
  /** Overrides the method's own `timeoutMs` (default 30000). */
  timeoutMs?: number
}

/** Why `call` rejected: the thrown `Error`'s message is the `message` of `failed`. */
export type TestCallErrorCode = 'not-found' | 'local-only' | 'invalid-input' | 'failed' | 'timeout' | 'result-invalid'

export class TestCallError extends Error {
  readonly code: TestCallErrorCode
  constructor(code: TestCallErrorCode, message: string) {
    super(message)
    this.name = 'TestCallError'
    this.code = code
  }
}

/**
 * A `PluginContext` that records every registration, for activating a host module in a test. It runs a registered
 * method the way the Host does (`call`) and the disposers in reverse (`dispose`). It checks none of the Host's security:
 * no device scope, no audit, no page `via` or capability, no rate limit, and errors are not masked; test those against
 * a real Latch.
 */
export interface TestContext extends PluginContext {
  readonly config: Readonly<Record<string, unknown>>
  readonly providers: ModelProvider[]
  readonly modelServices: ModelServiceOffer[]
  readonly harnessOffers: HarnessOffer[]
  readonly methods: PluginMethodDefinition[]
  readonly tools: ToolDefinition[]
  readonly harnesses: HarnessDriver[]
  readonly transports: TransportDriver[]
  readonly skills: SkillDefinition[]
  readonly uiPanels: UiPanelDefinition[]
  readonly clientPanels: ClientPanelDefinition[]
  readonly disposers: Array<() => void | Promise<void>>
  /**
   * Runs a registered method as a page's `latch.plugin.call` reaches it: the input and the result go through JSON (at
   * most 64 KiB and 256 KiB), `signal` aborts at the timeout, which rejects at once, and a thrown `Error`'s message
   * becomes a `failed` rejection. A method that is `local` (the default) refuses `{ local: false }`.
   */
  call<T = unknown>(name: string, input?: unknown, options?: TestCallOptions): Promise<T>
  /** Runs the disposers in reverse order, each awaited; failures are thrown together afterwards as an `AggregateError`. */
  dispose(): Promise<void>
}

const METHOD_NAME = /^[a-z][a-zA-Z0-9_.-]{0,63}$/u
const DEFAULT_TIMEOUT_MS = 30_000
const INPUT_BYTES = 64 * 1024
const RESULT_BYTES = 256 * 1024
const bytes = (text: string) => new TextEncoder().encode(text).length

/** A fresh recording context; see `TestContext`. */
export function createTestContext(options: TestContextOptions = {}): TestContext {
  const settings = { ...options.settings },
    secrets = { ...options.secrets },
    commands = { ...options.commands }
  const view: PluginSettings = Object.freeze({
    get: (key: string) => (Object.hasOwn(settings, key) ? settings[key] : undefined),
    secret: (key: string) => (Object.hasOwn(secrets, key) ? secrets[key] : undefined),
  }) as PluginSettings
  const context: TestContext = {
    config: Object.freeze({ ...options.config }),
    providers: [],
    modelServices: [],
    harnessOffers: [],
    methods: [],
    tools: [],
    harnesses: [],
    transports: [],
    skills: [],
    uiPanels: [],
    clientPanels: [],
    disposers: [],
    settings: view,
    findCommand: name => (Object.hasOwn(commands, name) ? commands[name] : undefined),
    ...(options.agents ? { agents: options.agents } : {}),
    ...(options.services ? { service: (id: string) => (Object.hasOwn(options.services!, id) ? options.services![id] : undefined) } : {}),
    registerProvider: provider => void context.providers.push(provider),
    registerModelService: offer => void context.modelServices.push(offer),
    registerHarnessOffer: offer => void context.harnessOffers.push(offer),
    registerMethod: method => {
      if (typeof method.name !== 'string' || !METHOD_NAME.test(method.name)) throw new Error(`方法名 ${String(method.name)} 不合规则`)
      if (typeof method.run !== 'function') throw new Error(`方法 ${method.name} 没有 run`)
      if (context.methods.some(item => item.name === method.name)) throw new Error(`方法 ${method.name} 已注册`)
      context.methods.push(method)
    },
    registerTool: tool => void context.tools.push(tool),
    registerHarness: driver => void context.harnesses.push(driver),
    registerTransport: driver => void context.transports.push(driver),
    registerUiPanel: panel => void context.uiPanels.push(panel),
    registerClientPanel: panel => void context.clientPanels.push(panel),
    registerSkill: skill => void context.skills.push(skill),
    onDispose: dispose => void context.disposers.push(dispose),
    async call<T>(name: string, input?: unknown, call: TestCallOptions = {}): Promise<T> {
      const method = context.methods.find(item => item.name === name)
      if (!method) throw new TestCallError('not-found', `没有注册方法 ${name}`)
      const local = call.local ?? true
      if ((method.local ?? true) && !local) throw new TestCallError('local-only', `方法 ${name} 只接受这台电脑的调用`)
      let text: string | undefined
      try {
        text = JSON.stringify(input ?? null)
      } catch {
        // The page sends JSON; a value that has none cannot reach the method.
      }
      if (text === undefined || bytes(text) > INPUT_BYTES) throw new TestCallError('invalid-input', '输入不是至多 64 KiB 的 JSON')
      const controller = new AbortController()
      let settled: Promise<unknown>
      try {
        settled = Promise.resolve(method.run.call(method, JSON.parse(text), { signal: controller.signal, local }))
      } catch (error) {
        settled = Promise.reject(error)
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      const outcome = await Promise.race([
        settled.then(
          value => ({ kind: 'value' as const, value }),
          (error: unknown) => ({ kind: 'error' as const, error }),
        ),
        new Promise<{ kind: 'timeout' }>(resolve => {
          timer = setTimeout(() => resolve({ kind: 'timeout' }), call.timeoutMs ?? method.timeoutMs ?? DEFAULT_TIMEOUT_MS)
        }),
      ])
      clearTimeout(timer)
      if (outcome.kind === 'timeout') {
        controller.abort()
        // The method may still be running, as on the Host; it is not awaited.
        settled.catch(() => {})
        throw new TestCallError('timeout', `方法 ${name} 没有按时完成`)
      }
      if (outcome.kind === 'error') throw new TestCallError('failed', outcome.error instanceof Error ? outcome.error.message : '')
      let result: string | undefined
      try {
        result = JSON.stringify(outcome.value ?? null)
      } catch {
        // Reported below.
      }
      if (result === undefined || bytes(result) > RESULT_BYTES) throw new TestCallError('result-invalid', '结果不是至多 256 KiB 的 JSON')
      return JSON.parse(result) as T
    },
    async dispose(): Promise<void> {
      const errors: unknown[] = []
      for (const dispose of context.disposers.splice(0).reverse()) {
        try {
          await dispose()
        } catch (error) {
          errors.push(error)
        }
      }
      if (errors.length) throw new AggregateError(errors, '清理失败')
    },
  }
  return context
}

// The `services` a plugin package declares in latch-plugin.json (docs/PLUGIN-DEVELOPMENT.md#托管服务): programs of the
// package the Host runs with its own Node. Apart from the manager so `latch-plugin check` bundles only this with the
// manifest schema.
import { z } from 'zod'
import { isReservedAgentEnvName, PROVIDER_KINDS, type PluginServiceDeclaration, type PluginSettingField } from '@latch-code/protocol'

/** Every service's offers together: one package registers at most this many model service offers through them. */
const MAX_SERVICES = 8
const VALUE_BYTES = 1024
/** A path as a loopback endpoint may carry it (model-service-offers.ts), without the leading slash. */
const PATH_TAIL = "[A-Za-z0-9._~!$&'()*+,;=:@%/-]"
const healthPath = z.string().regex(new RegExp(`^/${PATH_TAIL}{0,255}$`, 'u'))
const offerPath = z.string().regex(new RegExp(`^(?:/${PATH_TAIL}{0,255})?$`, 'u'))
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/u)
/** What the Host sets itself or what decides which code loads; a service sets none of them. */
const envName = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u)
  .refine(name => !isReservedAgentEnvName(name) && name.toUpperCase() !== 'NODE_PATH', 'reserved')
const value = z
  .string()
  .max(VALUE_BYTES)
  .refine(text => Buffer.byteLength(text) <= VALUE_BYTES && !text.includes('\0'), 'too long')
const serviceSchema = z.strictObject({
  id,
  title: z.string().trim().min(1).max(48),
  script: z
    .string()
    .min(1)
    .max(256)
    .regex(/\.mjs$/u)
    .refine(path => !path.startsWith('/') && !path.includes('\\') && !path.split('/').includes('..'), 'outside the package'),
  args: z.array(value).max(32).optional(),
  env: z
    .record(envName, value)
    .refine(env => Object.keys(env).length <= 32, 'too many')
    .optional(),
  health: z.strictObject({ path: healthPath }),
  startupTimeoutMs: z.number().int().min(1000).max(120_000).optional(),
  offers: z
    .array(
      z.strictObject({
        id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/u),
        name: z.string().trim().min(1).max(80),
        kind: z.enum(PROVIDER_KINDS),
        path: offerPath,
        /** Ignored when the service uses `{tokenFile}`: its own token is the key. */
        requiresKey: z.boolean().optional(),
        // A secret setting holding the key, read when the Host calls it (plugin-model-services-schema.ts checks the kind).
        key: z.strictObject({ setting: z.string().regex(/^[a-z][a-zA-Z0-9_]{0,63}$/u) }).optional(),
      }),
    )
    .max(8)
    .optional(),
  /** Exit codes (1–255) that mean the service waits for the person: no restart, no backoff, until restarted or set again. */
  waits: z
    .record(z.string().regex(/^(?:[1-9]|[1-9][0-9]|1[0-9]{2}|2[0-4][0-9]|25[0-5])$/u), z.enum(['login', 'setting']))
    .refine(waits => Object.keys(waits).length <= 8, 'too many')
    .optional(),
  /**
   * A program the person installed (a name found on PATH, never a path of the package's choosing) and its arguments,
   * run in Latch's login terminal when a page asks; plain arguments, since nothing fills a placeholder in.
   */
  login: z
    .strictObject({
      command: z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9._+-]{0,127}$/u),
      args: z.array(value.refine(text => !/\{[^{}]*\}/u.test(text), 'placeholder')).max(32),
    })
    .optional(),
})
/** `services` in latch-plugin.json. Optional without a default, so a package without it keeps its revision. */
export const pluginServicesSchema = z
  .array(serviceSchema)
  .min(1)
  .max(MAX_SERVICES)
  .refine(services => new Set(services.map(service => service.id)).size === services.length, 'duplicate id')
  .refine(services => {
    const offers = services.flatMap(service => (service.offers ?? []).map(offer => offer.id))
    return new Set(offers).size === offers.length && offers.length <= 32
  }, 'duplicate offer')

export const DEFAULT_STARTUP_TIMEOUT_MS = 30_000

export type Placeholder =
  | { kind: 'port' }
  | { kind: 'home' }
  | { kind: 'setting'; key: string }
  | { kind: 'secretFile'; key: string }
  | { kind: 'tokenFile' }
  | { kind: 'text'; text: string }

/**
 * `{port}`, `{home}`, `{tokenFile}`, `{setting:<key>}` and `{secretFile:<key>}` between plain text; undefined for any
 * other `{…}`.
 */
export function placeholders(text: string): Placeholder[] | undefined {
  const parts: Placeholder[] = []
  let rest = text
  while (rest.length) {
    const open = rest.indexOf('{')
    const close = rest.indexOf('}')
    if (open < 0) {
      if (close >= 0) return undefined
      parts.push({ kind: 'text', text: rest })
      break
    }
    if (close >= 0 && close < open) return undefined
    if (open > 0) parts.push({ kind: 'text', text: rest.slice(0, open) })
    const end = rest.indexOf('}', open)
    if (end < 0) return undefined
    const name = rest.slice(open + 1, end)
    const keyed = /^(setting|secretFile):([a-z][a-zA-Z0-9_]{0,63})$/u.exec(name)
    if (name === 'port' || name === 'home' || name === 'tokenFile') parts.push({ kind: name })
    else if (keyed) parts.push({ kind: keyed[1] as 'setting' | 'secretFile', key: keyed[2]! })
    else return undefined
    rest = rest.slice(end + 1)
  }
  return parts
}

/**
 * What a schema cannot say alone: every placeholder is known, and a setting it names is declared with the matching kind,
 * `{setting:…}` for a non-secret field and `{secretFile:…}` for a secret. Undefined when all is well, else why not.
 */
export function serviceDeclarationProblem(
  services: readonly PluginServiceDeclaration[] | undefined,
  settings: readonly Pick<PluginSettingField, 'key' | 'type'>[] | undefined,
): string | undefined {
  const types = new Map((settings ?? []).map(field => [field.key, field.type]))
  for (const service of services ?? []) {
    for (const text of [...(service.args ?? []), ...Object.values(service.env ?? {})]) {
      const parts = placeholders(text)
      if (!parts) return `服务 ${service.id} 用了未知的占位符。`
      for (const part of parts) {
        if (part.kind === 'setting' && (types.get(part.key) ?? 'secret') === 'secret')
          return `服务 ${service.id} 引用的设置 ${part.key} 不存在或是密钥；密钥只能用 {secretFile:…}。`
        if (part.kind === 'secretFile' && types.get(part.key) !== 'secret')
          return `服务 ${service.id} 的 {secretFile:${part.key}} 必须引用密钥类型的设置。`
      }
    }
  }
  return undefined
}

/** Whether the service reads its own token (`{tokenFile}`) in an argument or a variable. */
export const usesTokenFile = (service: Pick<PluginServiceDeclaration, 'args' | 'env'>): boolean =>
  [...(service.args ?? []), ...Object.values(service.env ?? {})].some(text => placeholders(text)?.some(part => part.kind === 'tokenFile'))

/** The package path of a service's script, without a leading `./`. */
export const serviceScript = (script: string): string => (script.startsWith('./') ? script.slice(2) : script)

/**
 * The Host's hook on an activation context: a package with services hands it its declarations and its root once its
 * modules activated. Absent outside a Host (the registry's own tests, `latch-plugin check`).
 */
export const PLUGIN_SERVICE_HOST = Symbol('latch.plugin-services')

// The `modelServices` a plugin package declares in latch-plugin.json (docs/PLUGIN-DEVELOPMENT.md#本机模型服务): model
// services on this computer that Latch does not start, wired when the package is installed. Data only; apart from the
// wiring so `latch-plugin check` bundles only this with the manifest schema.
import { z } from 'zod'
import {
  PROVIDER_KINDS,
  type PluginModelServiceDeclaration,
  type PluginServiceDeclaration,
  type PluginSettingField,
} from '@latch-code/protocol'

/** A path as a loopback endpoint may carry it (model-service-offers.ts): `/`, then at most 255 of these, no `..` or query. */
const path = z
  .string()
  .regex(/^\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]{0,255}$/u)
  .refine(text => !text.split('/').includes('..'), 'outside')
const settingRef = z.strictObject({ setting: z.string().regex(/^[a-z][a-zA-Z0-9_]{0,63}$/u) })
const modelServiceSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/u),
  name: z.string().trim().min(1).max(80),
  kind: z.enum(PROVIDER_KINDS),
  port: settingRef,
  // Empty: the origin itself, as an Anthropic Messages service is addressed (the client appends `/v1/messages`).
  path: z.literal('').or(path),
  health: z.strictObject({ path }).optional(),
  key: settingRef.optional(),
})

/** `modelServices` in latch-plugin.json. Optional without a default, so a package without it keeps its revision. */
export const pluginModelServicesSchema = z
  .array(modelServiceSchema)
  .min(1)
  .max(8)
  .refine(services => new Set(services.map(service => service.id)).size === services.length, 'duplicate id')

/** Whether `value` is a port a model service may listen on. */
export const validPort = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65_535

/**
 * What the schema cannot say alone: a `port.setting` names a declared `number` setting whose default, if any, is a port;
 * a `key.setting` (of a model service or a managed service's offer) names a declared `secret` setting; and a model
 * service's ID is not also a managed service offer's, since both are offers of the same plugin. Undefined when all is well.
 */
export function modelServicesProblem(
  modelServices: readonly PluginModelServiceDeclaration[] | undefined,
  services: readonly PluginServiceDeclaration[] | undefined,
  settings: readonly Pick<PluginSettingField, 'key' | 'type' | 'default'>[] | undefined,
): string | undefined {
  const fields = new Map((settings ?? []).map(field => [field.key, field]))
  const secret = (key: string) => fields.get(key)?.type === 'secret'
  const offers = new Set((services ?? []).flatMap(service => (service.offers ?? []).map(offer => offer.id)))
  for (const service of modelServices ?? []) {
    const port = fields.get(service.port.setting)
    if (port?.type !== 'number' || (port.default !== undefined && !validPort(port.default)))
      return `模型服务 ${service.id} 的端口必须引用数字类型的设置，默认值是 1–65535 的整数。`
    if (service.key && !secret(service.key.setting)) return `模型服务 ${service.id} 的密钥必须引用密钥类型的设置。`
    if (offers.has(service.id)) return `模型服务 ${service.id} 与服务提供的模型服务同名。`
  }
  for (const service of services ?? [])
    for (const offer of service.offers ?? [])
      if (offer.key && !secret(offer.key.setting)) return `服务 ${service.id} 提供的 ${offer.id} 的密钥必须引用密钥类型的设置。`
  return undefined
}

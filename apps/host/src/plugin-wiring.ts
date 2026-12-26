// What an installed plugin's manifest offers, wired when the person applies it (docs/PLUGIN-DEVELOPMENT.md#安装时接好):
// its model services (`modelServices`, `services[].offers`) as saved model services and its Harnesses (`harnesses`) as
// Harness definitions, all under the apply's one confirmation. The plan is read at apply time (settings, PATH), shown
// row by row, bound to the confirmation by its hash and persisted with the applied snapshot; the Host derives the
// records' confirmed addresses, egress and keys from it, so nothing about them is written to the policy.
import { basename } from 'node:path'
import { z } from 'zod'
import {
  PROVIDER_KINDS,
  PROVIDER_WIRES,
  WIRE_NAMES,
  validHarnessQueueMeta,
  type PluginPackageManifest,
  type PluginPackageReview,
  type ProviderKind,
} from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { canonicalJson, containsSecret, redactKnownSecrets, sha256Hex } from '@latch-code/core/node-kit'
import { validPort } from './plugin-model-services-schema.ts'

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/u)
const settingKey = z.string().regex(/^[a-z][a-zA-Z0-9_]{0,63}$/u)
const loopback = z.string().regex(/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}(?:\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]{0,255})?$/u)
const wiredModelSchema = z
  .strictObject({
    id,
    name: z.string().min(1).max(80),
    kind: z.enum(PROVIDER_KINDS),
    /** A model service the person runs: the confirmed address. */
    address: loopback.optional(),
    /** A service the Host runs: which one, and the path under its current port. */
    service: z.strictObject({ id, path: z.string().max(256) }).optional(),
    /** The secret setting its key is read from. */
    key: settingKey.optional(),
  })
  .refine(item => (item.address === undefined) !== (item.service === undefined), 'address or service')
const wiredHarnessSchema = z.strictObject({
  id,
  name: z.string().min(1).max(80),
  command: z.string().min(1).max(128),
  /** The program the confirmation named. */
  path: z.string().min(2).max(4096).startsWith('/'),
  args: z.array(z.string().max(1024)).max(32),
  login: z.strictObject({ args: z.array(z.string().max(1024)).max(32) }).optional(),
  /** Where the program reports its service's queue: read-only display, outside the confirmation and the signature. */
  queue: z.strictObject({ meta: z.string().max(260).refine(validHarnessQueueMeta) }).optional(),
})
/** Persisted with the applied snapshot (plugin-assets.ts): exactly what the last confirmation wired. */
export const appliedWiringSchema = z.strictObject({
  hash: z.string().regex(/^[0-9a-f]{64}$/u),
  models: z.array(wiredModelSchema).max(16),
  harnesses: z.array(wiredHarnessSchema).max(8),
})
export type AppliedWiring = z.infer<typeof appliedWiringSchema>
export type WiredModel = AppliedWiring['models'][number]
export type WiredHarness = AppliedWiring['harnesses'][number]

/** One row of the confirmation: what is wired, or why an item is not. */
export type PlannedItem =
  | { type: 'model'; id: string; name: string; kind: ProviderKind; address: string }
  | { type: 'model'; id: string; name: string; kind: ProviderKind; service: string; path: string }
  | { type: 'model'; id: string; name: string; kind: ProviderKind; skipped: 'port' }
  | { type: 'harness'; id: string; name: string; path: string; args: string[]; login?: string[] }
  | { type: 'harness'; id: string; name: string; command: string; skipped: 'missing' }

export interface WiringPlan {
  /** Every row, in manifest order; bound to the confirmation by `hash`. */
  items: PlannedItem[]
  hash: string
  /** What is wired once this plan is applied. Undefined when the manifest offers nothing to wire. */
  wiring: AppliedWiring | undefined
  /** Something new or changed is wired: the apply needs the confirmation. */
  widens: boolean
  /** Something wired before is withdrawn. */
  narrows: boolean
  /** A Harness wired before reports its queue elsewhere: no confirmation, but it is mounted again. */
  remounts: boolean
}

export interface WiringInput {
  /** The value of one of the candidate's settings now (saved or default). */
  setting(key: string): unknown
  /** Where a command resolves now, or undefined when it is not found. */
  resolve(command: string): string | undefined
  /** An offer the person already added the old way: it is not wired a second time. */
  added(type: 'model' | 'harness', id: string): boolean
}

/**
 * What makes an item the same one: everything but its name, which a rename-only update may change freely, and where a
 * Harness reports its queue, which only changes what a running turn shows.
 */
const signature = (item: WiredModel | WiredHarness): string => {
  const { name: _name, ...rest } = item
  const { queue: _queue, ...kept } = rest as typeof rest & { queue?: unknown }
  return canonicalJson(kept)
}
const queueOf = (item: WiredModel | WiredHarness) => ('queue' in item ? (item.queue?.meta ?? null) : null)
/** Whether `next` wires `item` exactly as before (its name aside): a new queue path remounts its Harness too. */
export const sameWiredItem = (item: WiredModel | WiredHarness, next: WiredModel | WiredHarness): boolean =>
  signature(item) === signature(next) && queueOf(item) === queueOf(next)
const keyOf = (type: 'model' | 'harness', id: string) => `${type}\0${id}`

/** What applying `manifest` wires, read now, against what `previous` wired. */
export function planWiring(manifest: PluginPackageManifest, previous: AppliedWiring | undefined, input: WiringInput): WiringPlan {
  const items: PlannedItem[] = []
  const models: WiredModel[] = []
  const harnesses: WiredHarness[] = []
  for (const service of manifest.modelServices ?? []) {
    if (input.added('model', service.id)) continue
    const port = input.setting(service.port.setting)
    if (!validPort(port)) {
      items.push({ type: 'model', id: service.id, name: service.name, kind: service.kind, skipped: 'port' })
      continue
    }
    const address = `http://127.0.0.1:${port}${service.path}`
    items.push({ type: 'model', id: service.id, name: service.name, kind: service.kind, address })
    models.push({ id: service.id, name: service.name, kind: service.kind, address, ...(service.key ? { key: service.key.setting } : {}) })
  }
  for (const service of manifest.services ?? [])
    for (const offer of service.offers ?? []) {
      if (input.added('model', offer.id)) continue
      items.push({ type: 'model', id: offer.id, name: offer.name, kind: offer.kind, service: service.id, path: offer.path })
      models.push({
        id: offer.id,
        name: offer.name,
        kind: offer.kind,
        service: { id: service.id, path: offer.path },
        ...(offer.key ? { key: offer.key.setting } : {}),
      })
    }
  for (const offer of manifest.harnesses ?? []) {
    if (input.added('harness', offer.id)) continue
    const path = input.resolve(offer.command)
    if (!path) {
      items.push({ type: 'harness', id: offer.id, name: offer.name, command: offer.command, skipped: 'missing' })
      continue
    }
    items.push({
      type: 'harness',
      id: offer.id,
      name: offer.name,
      path,
      args: [...offer.args],
      ...(offer.login ? { login: [...offer.login.args] } : {}),
    })
    harnesses.push({
      id: offer.id,
      name: offer.name,
      command: offer.command,
      path,
      args: [...offer.args],
      ...(offer.login ? { login: { args: [...offer.login.args] } } : {}),
      ...(offer.queue ? { queue: { meta: offer.queue.meta } } : {}),
    })
  }
  const hash = sha256Hex(canonicalJson(items))
  const wiring = models.length || harnesses.length ? { hash, models, harnesses } : undefined
  const before = new Map<string, string>([
    ...(previous?.models ?? []).map(item => [keyOf('model', item.id), signature(item)] as const),
    ...(previous?.harnesses ?? []).map(item => [keyOf('harness', item.id), signature(item)] as const),
  ])
  const after = new Map<string, string>([
    ...models.map(item => [keyOf('model', item.id), signature(item)] as const),
    ...harnesses.map(item => [keyOf('harness', item.id), signature(item)] as const),
  ])
  return {
    items,
    hash,
    wiring,
    widens: [...after].some(([key, value]) => before.get(key) !== value),
    narrows: [...before.keys()].some(key => !after.has(key)),
    remounts: harnesses.some(item => {
      const earlier = previous?.harnesses.find(other => other.id === item.id)
      return earlier !== undefined && queueOf(earlier) !== queueOf(item)
    }),
  }
}

/** Refuses an apply whose plan changed since the person confirmed it (or that now needs a confirmation it did not get). */
export function assertSamePlan(confirmed: WiringPlan | undefined, fresh: WiringPlan | undefined): void {
  if (!fresh?.widens && !confirmed?.widens) return
  if (confirmed?.hash !== fresh?.hash)
    throw new AppError(409, 'plugin-wiring-changed', '插件要接好的模型服务或 Harness 在确认之后变了，请重新应用。')
}

// Keep the actual executable in the plan hash. Only the local Presence sheet receives arbitrary absolute paths.
export function reviewWiring(plan: WiringPlan, home: string): NonNullable<PluginPackageReview['wiring']> {
  const visible = plan.items.map(item => {
    if (item.type !== 'harness' || 'skipped' in item) return item
    const path = item.path.startsWith(home + '/')
      ? '~' + item.path.slice(home.length)
      : /^\/(?:usr\/(?:local\/)?bin|bin|opt\/homebrew\/bin)\/[^/]+$/u.test(item.path)
        ? item.path
        : `…/${basename(item.path)} [${sha256Hex(item.path).slice(0, 12)}]`
    return { ...item, path }
  })
  const lines = wiringLines(visible, value => (containsSecret(value) ? '***' : redactKnownSecrets(value)))
  return { hash: plan.hash, widens: plan.widens, lines }
}

/** The confirmation's rows: one per item, every value as the sheet's other rows are masked. */
export function wiringLines(items: readonly PlannedItem[], mask: (text: string) => string): Array<{ label: string; value: string }> {
  return items.map(item => {
    if (item.type === 'model') {
      const label = `模型服务「${mask(item.name)}」`
      const protocol = WIRE_NAMES[PROVIDER_WIRES[item.kind]]
      if ('skipped' in item) return { label, value: `${protocol} · 端口未设置，不接` }
      return { label, value: `${protocol} · ${'address' in item ? mask(item.address) : '本机服务，由 Latch 启动'}` }
    }
    const label = `Harness「${mask(item.name)}」`
    if ('skipped' in item) return { label, value: `${mask(item.command)} · 未安装，不接` }
    const command = mask([item.path, ...item.args].join(' '))
    return { label, value: item.login ? `${command} · 登录：${mask([item.path, ...item.login].join(' '))}` : command }
  })
}

/**
 * The key of a plugin-owned service, read when it is called: the secret setting its wiring names, and only while the
 * service is at the address the Host derives for it now (`liveAddress`), so it never goes anywhere else. '' without one.
 */
export function ownedServiceKey(
  record: { baseURL: string; offer?: { id: string; owned?: true } },
  wired: WiredModel | undefined,
  liveAddress: string | undefined,
  secret: (key: string) => string | undefined,
): string {
  if (!record.offer?.owned || !wired?.key || liveAddress === undefined || liveAddress !== record.baseURL) return ''
  return secret(wired.key) ?? ''
}

/** What the package routes ask the Host about wiring; absent outside a Host. */
export interface PluginWiringHooks<Caller> {
  /** The plan for applying `manifest` to plugin `id` now. Undefined when there is nothing to wire or withdraw. */
  plan(id: string, manifest: PluginPackageManifest): WiringPlan | undefined
  /** Refuses (409 `plugin-in-use`) while a session uses a record this change withdraws: all of them without `keep`. */
  assertIdle(id: string, keep?: AppliedWiring): Promise<void>
  /** On record before a widening plan is applied; a failure refuses the apply. */
  audit(caller: Caller, id: string, plan: WiringPlan): Promise<void>
  /** Makes the plugin's owned records match its applied wiring and state; withdrawing proceeds without its audit. */
  settle(id: string): Promise<{ audited: boolean }>
}

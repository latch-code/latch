import { CLI_COMMAND } from './distribution.ts'
import { isIPv6 } from 'node:net'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { AppError } from '@latch-code/sdk'
import { canonicalJson, sha256Hex, writeFileAtomic } from '@latch-code/core/node-kit'
import type { AuditActor, AuditLog, AuditRecord, StepupMethod } from './audit.ts'
import { INITIAL_NPM_REGISTRY_REVISION, type PluginToolTrust } from '@latch-code/protocol'
import { npmRegistrySchema } from './npm-source.ts'

const FILE = 'policy.json'

const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u

/** Exact `host:port`: lowercase host name or IPv4, bracketed IPv6, explicit port. */
export function isEgressEntry(value: string): boolean {
  if (typeof value !== 'string' || value.length > 260) return false
  const match = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+):([1-9][0-9]{0,4})$/u.exec(value)
  if (!match || Number(match[2]) > 65535) return false
  const host = match[1]!
  if (host.startsWith('[')) return isIPv6(host.slice(1, -1))
  return host.length <= 253 && host.split('.').every(label => HOST_LABEL.test(label))
}

/**
 * A confirmed model-service address: the canonical origin as `originOf` writes it (`http(s)://host:port`, lowercase host
 * in punycode, bracketed IPv6, explicit port), then the path as a saved key is bound to it (`keyPathOf`: WHATWG
 * normalized, percent-encoded, no trailing slash, '' at the root). Nothing else: no user, query or fragment. A service
 * counts as confirmed only at exactly this origin and path, since gateways tell tenants apart by the path.
 */
export function isConfirmedAddressEntry(value: string): boolean {
  if (typeof value !== 'string' || value.length > 2400) return false
  const match = /^(https?):\/\/([^/]+)(\/.*)?$/u.exec(value)
  if (!match || !isEgressEntry(match[2]!)) return false
  try {
    const url = new URL(value)
    if (url.username || url.password || url.search || url.hash) return false
    const origin = `${url.protocol}//${url.hostname}:${url.port || (url.protocol === 'https:' ? '443' : '80')}`
    return `${origin}${url.pathname.replace(/\/+$/u, '')}` === value
  } catch {
    return false
  }
}

const level = z.enum(['L0', 'L1', 'L2', 'L3'])
const LEVEL_RANK: Record<z.infer<typeof level>, number> = { L0: 0, L1: 1, L2: 2, L3: 3 }

export type PluginToolTrustLevel = Exclude<PluginToolTrust, 'ask'>
const PLUGIN_TOOL_TRUST_RANK: Record<PluginToolTrust, number> = { ask: 0, session: 1, auto: 2 }

export const PLUGIN_TOOL_TRUST_PLUGIN_ID = /^[A-Za-z0-9_-]{1,64}$/u
export const PLUGIN_TOOL_TRUST_TOOL_NAME = /^[A-Za-z0-9_.:-]{1,128}$/u

export const pluginToolTrustEntrySchema = z.strictObject({
  pluginId: z.string().regex(PLUGIN_TOOL_TRUST_PLUGIN_ID, '插件标识格式无效'),
  toolName: z.string().regex(PLUGIN_TOOL_TRUST_TOOL_NAME, '工具名称格式无效'),
  trust: z.enum(['session', 'auto']),
})
export type PluginToolTrustEntry = z.infer<typeof pluginToolTrustEntrySchema>

export const policySchema = z.strictObject({
  version: z.literal(1),
  insecureLan: z.strictObject({ enabled: z.literal(false) }),
  /** The operator channel is not implemented yet; entries are ignored with a startup warning. */
  operators: z.array(z.unknown()).max(16),
  presence: z
    .strictObject({
      backend: z.enum(['macos-helper', 'cli', 'none']),
      /** Absent only in an older policy; it means the original CDHash rule. */
      mode: z.enum(['cdhash', 'identity']).optional(),
      identityHash: z
        .string()
        .regex(/^[0-9a-f]{64}$/u)
        .optional(),
      helperCdhash: z
        .string()
        .regex(/^[0-9a-f]{40}$/u)
        .nullable(),
    })
    .refine(
      value =>
        value.mode === 'identity' ? value.helperCdhash === null && value.identityHash !== undefined : value.identityHash === undefined,
      '确认组件的模式与固定值不一致',
    ),
  hostEgressAllow: z
    .array(z.string().refine(isEgressEntry, '出站白名单条目必须是 host:port'))
    .max(64)
    .refine(list => new Set(list).size === list.length, '出站白名单条目不能重复'),
  /**
   * Model-service addresses (origin and path) confirmed once on this computer (or added offline). A provider at any
   * other address, except a preset's HTTPS origin, is saved but never sent a request. Absent in files written before it
   * existed; the Host fills it once at startup (`migrateConfirmedAddresses`), so its absence never reads as a change
   * made outside Latch.
   */
  confirmedAddresses: z
    .array(z.string().refine(isConfirmedAddressEntry, '已确认的模型服务地址必须是 http(s)://host:port 加路径'))
    .max(256)
    .refine(list => new Set(list).size === list.length, '已确认的模型服务地址不能重复')
    .optional(),
  /** One confirmed credential-free npm registry, or an explicit opt-out. */
  pluginNpmRegistry: npmRegistrySchema.optional(),
  /**
   * Per-tool approval relaxations explicitly confirmed on this computer for third-party plugins.
   * Absent entries stay at the R2 fallback (`ask`). Built-in and Host tools ignore this table.
   */
  pluginToolTrust: z
    .array(pluginToolTrustEntrySchema)
    .max(256)
    .refine(list => new Set(list.map(item => `${item.pluginId}:${item.toolName}`)).size === list.length, '插件工具权限条目不能重复')
    .optional(),
  keyBackend: z.literal('file'),
  /** Scheduled runs enforce this ceiling, idle limit and approval TTL; no automatic approvals. */
  unattended: z.strictObject({
    maxLevel: level,
    allowAutoApproveRules: z.boolean(),
    approvalTtlHours: z.strictObject({ standard: z.number().int().min(1).max(720), acp: z.number().int().min(1).max(720) }),
    pauseAfterIdleDays: z.number().int().min(1).max(365),
  }),
})
export type Policy = z.infer<typeof policySchema>

export function defaultPolicy(platform: NodeJS.Platform): Policy {
  return {
    version: 1,
    insecureLan: { enabled: false },
    operators: [],
    presence: { backend: platform === 'darwin' ? 'macos-helper' : platform === 'linux' ? 'cli' : 'none', helperCdhash: null },
    hostEgressAllow: [],
    confirmedAddresses: [],
    keyBackend: 'file',
    unattended: { maxLevel: 'L3', allowAutoApproveRules: false, approvalTtlHours: { standard: 8, acp: 1 }, pauseAfterIdleDays: 14 },
  }
}

function flatten(value: unknown, prefix: string, output: Map<string, unknown>): void {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [key, item] of Object.entries(value)) flatten(item, prefix ? `${prefix}.${key}` : key, output)
  } else output.set(prefix, value)
}

function leaves(policy: Policy): Map<string, unknown> {
  const output = new Map<string, unknown>()
  flatten(policy, '', output)
  return output
}

function display(value: unknown): string {
  if (value === undefined) return '（无）'
  return typeof value === 'string' ? value : canonicalJson(value)
}

/** Display lines for a confirmation preview: one entry per changed leaf (arrays are leaves). */
export function policyDiff(prev: Policy, next: Policy): Array<{ path: string; before: string; after: string }> {
  const before = leaves(prev)
  const after = leaves(next)
  const paths = [...new Set([...before.keys(), ...after.keys()])].sort()
  return paths.flatMap(path => {
    const a = before.get(path)
    const b = after.get(path)
    if (a !== undefined && b !== undefined && canonicalJson(a) === canonicalJson(b)) return []
    return [{ path, before: display(a), after: display(b) }]
  })
}

function isSubset(next: readonly string[], prev: readonly string[]): boolean {
  const allowed = new Set(prev)
  return next.every(item => allowed.has(item))
}

/** True iff every changed field moves to a stricter value. Anything else (including presence and unattended) raises. */
export function isLowering(prev: Policy, next: Policy): boolean {
  for (const { path } of policyDiff(prev, next)) {
    switch (path) {
      case 'hostEgressAllow':
        if (!isSubset(next.hostEgressAllow, prev.hostEgressAllow)) return false
        break
      case 'confirmedAddresses':
        if (!isSubset(next.confirmedAddresses ?? [], prev.confirmedAddresses ?? [])) return false
        break
      case 'pluginNpmRegistry.registry':
      case 'pluginNpmRegistry.revision':
        if (next.pluginNpmRegistry?.registry != null) return false
        break
      case 'pluginToolTrust': {
        const prevRank = new Map(
          (prev.pluginToolTrust ?? []).map(item => [`${item.pluginId}:${item.toolName}`, PLUGIN_TOOL_TRUST_RANK[item.trust]]),
        )
        for (const item of next.pluginToolTrust ?? []) {
          const before = prevRank.get(`${item.pluginId}:${item.toolName}`) ?? 0
          if (PLUGIN_TOOL_TRUST_RANK[item.trust] > before) return false
        }
        break
      }
      case 'unattended.maxLevel':
        if (LEVEL_RANK[next.unattended.maxLevel] > LEVEL_RANK[prev.unattended.maxLevel]) return false
        break
      case 'unattended.allowAutoApproveRules':
        if (next.unattended.allowAutoApproveRules) return false
        break
      case 'unattended.approvalTtlHours.standard':
        if (next.unattended.approvalTtlHours.standard > prev.unattended.approvalTtlHours.standard) return false
        break
      case 'unattended.approvalTtlHours.acp':
        if (next.unattended.approvalTtlHours.acp > prev.unattended.approvalTtlHours.acp) return false
        break
      default:
        return false
    }
  }
  return true
}

function sortPluginToolTrust(entries: readonly PluginToolTrustEntry[]): PluginToolTrustEntry[] {
  return [...entries].sort((a, b) => a.pluginId.localeCompare(b.pluginId) || a.toolName.localeCompare(b.toolName))
}

/** Returns a copy of `policy` with one third-party plugin tool's trust set (or removed when set back to `ask`). */
export function withPluginToolTrust(policy: Policy, pluginId: string, toolName: string, trust: PluginToolTrust): Policy {
  const next = structuredClone(policy)
  const rest = (next.pluginToolTrust ?? []).filter(item => !(item.pluginId === pluginId && item.toolName === toolName))
  const list = trust === 'ask' ? rest : sortPluginToolTrust([...rest, { pluginId, toolName, trust }])
  if (list.length > 0) next.pluginToolTrust = list
  else delete next.pluginToolTrust
  return next
}

/** Returns a copy of `policy` with every saved tool-trust relaxation for `pluginId` removed. */
export function withoutPluginToolTrust(policy: Policy, pluginId: string): Policy {
  const next = structuredClone(policy)
  const rest = (next.pluginToolTrust ?? []).filter(item => item.pluginId !== pluginId)
  if (rest.length > 0) next.pluginToolTrust = sortPluginToolTrust(rest)
  else delete next.pluginToolTrust
  return next
}

/** Files from before device scopes became the one limit on what a device may do hold `local` and `remote`; they mean nothing now. */
export function parsePolicyFile(raw: unknown): ReturnType<typeof policySchema.safeParse> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return policySchema.safeParse(raw)
  const { local: _local, remote: _remote, ...current } = raw as Record<string, unknown>
  return policySchema.safeParse(current)
}

function invalid(detail: string): AppError {
  return new AppError(500, 'policy-invalid', `安全策略文件 policy.json 无效，原文件已保留：${detail}`)
}

/** Only two absent records permit CDHash. One missing or conflicting side must never choose a different helper. */
export function presencePin(current: Policy['presence'], previous: AuditRecord | undefined) {
  if (current.mode !== 'identity' && !previous) return { mode: 'cdhash' } as const
  if (current.mode === 'identity' && current.identityHash && previous?.detail.identityHash === current.identityHash)
    return { mode: 'identity', hash: current.identityHash } as const
  return { mode: 'inconsistent', missing: !previous || current.mode !== 'identity' } as const
}

/** `<data>/policy.json`: where the Host may connect and its security switches. Out-of-band edits are detected and audited, not blocked. */
export class PolicyStore {
  private queue: Promise<unknown> = Promise.resolve()
  /** Chinese startup warnings (never secrets). */
  readonly warnings: string[] = []
  /** The file predates `confirmedAddresses`; the Host fills it once from the saved providers. */
  get needsAddressMigration(): boolean {
    return this.policy.confirmedAddresses === undefined
  }
  get pluginNpmRegistry(): NonNullable<Policy['pluginNpmRegistry']> {
    return this.policy.pluginNpmRegistry
      ? { ...this.policy.pluginNpmRegistry }
      : { registry: null, revision: INITIAL_NPM_REGISTRY_REVISION }
  }
  pluginToolTrust(pluginId: string, toolName: string): PluginToolTrustLevel | undefined {
    return this.policy.pluginToolTrust?.find(item => item.pluginId === pluginId && item.toolName === toolName)?.trust
  }
  pluginToolTrustEntries(pluginId?: string): PluginToolTrustEntry[] {
    const list = this.policy.pluginToolTrust ?? []
    return (pluginId ? list.filter(item => item.pluginId === pluginId) : list).map(item => ({ ...item }))
  }

  private constructor(
    private readonly dataDir: string,
    private readonly audit: AuditLog,
    private policy: Policy,
  ) {}

  static async open(options: { dataDir: string; audit: AuditLog; platform?: NodeJS.Platform }): Promise<PolicyStore> {
    const path = join(options.dataDir, FILE)
    let text: string | undefined
    try {
      text = await readFile(path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw invalid((error as NodeJS.ErrnoException).code ?? '读取失败')
    }
    // The last hash this Host knowingly wrote or started with; anything else was edited outside Latch.
    const last = options.audit.latest(['host.started', 'policy.created', 'policy.changed'])
    const expected = last ? String(last.action === 'host.started' ? last.detail.policyHash : last.detail.after) : undefined
    if (text === undefined) {
      const policy = defaultPolicy(options.platform ?? process.platform)
      const store = new PolicyStore(options.dataDir, options.audit, policy)
      // A missing file after this Host has run before was deleted outside Latch; the defaults are not what it knew.
      if (expected && expected !== store.hash()) {
        await options.audit.append({
          action: 'policy.changed-outside',
          actor: { listener: 'host', via: 'startup' },
          detail: { expected, actual: store.hash() },
        })
        store.warnings.push('policy.json 在 Latch 之外被删除，已按默认值重建并记入审计。')
      }
      await options.audit.append({
        action: 'policy.created',
        actor: { listener: 'host', via: 'startup' },
        detail: { before: '', after: store.hash(), fields: [], lowering: false },
      })
      await writeFileAtomic(join(options.dataDir, FILE), `${JSON.stringify(policy, null, 2)}\n`, { prefix: '.policy-' })
      return store
    }
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch {
      throw invalid('JSON 格式无效')
    }
    const insecure = (raw as { insecureLan?: { enabled?: unknown } } | null)?.insecureLan?.enabled
    if (insecure === true) {
      throw new AppError(
        500,
        'insecure-lan-removed',
        '明文局域网接入已移除。请把 policy.json 中的 insecureLan.enabled 改为 false，并用 HTTPS 入口接入手机。',
      )
    }
    const parsed = parsePolicyFile(raw)
    if (!parsed.success) throw invalid(parsed.error.issues.map(issue => `${issue.path.join('.') || '（根）'}：${issue.message}`).join('；'))
    const store = new PolicyStore(options.dataDir, options.audit, parsed.data)
    if (parsed.data.operators.length) store.warnings.push('policy.json 中的 operators 已忽略：无界面确认通道尚未实现。')
    // The whole file's hash, too: dropping what `parsePolicyFile` drops is no edit made outside Latch.
    if (expected && expected !== store.hash() && expected !== sha256Hex(canonicalJson(raw))) {
      await options.audit.append({
        action: 'policy.changed-outside',
        actor: { listener: 'host', via: 'startup' },
        detail: { expected, actual: store.hash() },
      })
      store.warnings.push('policy.json 在 Latch 之外被修改过，已记入审计。')
    }
    return store
  }

  get(): Policy {
    return structuredClone(this.policy)
  }

  hash(): string {
    return sha256Hex(canonicalJson(this.policy))
  }

  /**
   * Audits 'policy.changed' first, then writes atomically. Raising changes need a step-up (local confirmation, or the
   * offline CLI while the Host is stopped); lowering changes do not, and still apply when the audit log fails
   * (`audited: false`; callers answer `x-latch-audit: failed`). With `expectedBaseHash` (the policy a confirmation
   * showed), the change applies only while the policy still hashes to it, checked on this store's queue.
   */
  update(next: Policy, actor: AuditActor, stepup: StepupMethod, expectedBaseHash?: string): Promise<{ audited: boolean }> {
    const run = this.queue.then(async () => {
      if (expectedBaseHash !== undefined && expectedBaseHash !== this.hash())
        throw new AppError(409, 'policy-changed', '安全策略已被修改，请刷新后重试')
      const parsed = policySchema.safeParse(next)
      if (!parsed.success)
        throw new AppError(400, 'invalid-policy', `安全策略无效：${parsed.error.issues.map(issue => issue.message).join('；')}`)
      const prev = this.policy
      const candidate = parsed.data
      const diff = policyDiff(prev, candidate)
      if (diff.length === 0) return { audited: true }
      const lowering = isLowering(prev, candidate)
      if (!lowering && stepup === 'none') throw new AppError(403, 'stepup-required', '需要在本机确认', { stepup: { where: 'this-device' } })
      return this.commit(
        candidate,
        diff.map(item => item.path),
        lowering,
        actor,
        stepup,
      )
    })
    this.queue = run.catch(() => {})
    return run
  }

  /**
   * Startup only, no confirmation: trust-on-first-use pin of the presence helper's code directory hash. Only the first
   * pin is automatic; once the audit log holds one, an empty pin means policy.json was reset, and re-pinning whatever
   * binary is present would accept a swapped helper, so it needs `pnpm latch presence repin`. Runs on the same queue as
   * `update`, so a confirmed change based on the unpinned policy is refused afterwards.
   */
  pinHelperCdhash(cdhash: string): Promise<void> {
    const run = this.queue.then(async () => {
      if (this.policy.presence.mode === 'identity' || this.audit.lastOf('presence.helper.identity-pinned'))
        throw new AppError(
          409,
          'presence-identity-required',
          '此数据目录已固定发布签名身份，不能改用开发确认组件。请打开已签名的 Latch 应用。',
        )
      if (!/^[0-9a-f]{40}$/u.test(cdhash)) throw new AppError(500, 'presence-cdhash-invalid', '本机确认组件的签名摘要格式无效')
      const pinned = this.policy.presence.helperCdhash
      if (pinned === cdhash) return
      if (pinned !== null)
        throw new AppError(
          409,
          'presence-already-pinned',
          `本机确认组件记录了其他签名；如需更换，请停止 Host 后运行 ${CLI_COMMAND} presence repin。`,
        )
      if (this.audit.hasPresenceCdhashHistory()) {
        throw new AppError(
          409,
          'presence-repin-required',
          `本机确认组件的签名记录已丢失（policy.json 被修改或删除）。请停止 Host 后运行 ${CLI_COMMAND} presence repin。`,
        )
      }
      await this.audit.append({ action: 'presence.helper.pinned', actor: { listener: 'host', via: 'startup' }, detail: { cdhash } })
      const candidate = structuredClone(this.policy)
      candidate.presence.helperCdhash = cdhash
      await this.commit(candidate, ['presence.helperCdhash'], false, { listener: 'host', via: 'startup' }, 'none')
    })
    this.queue = run.catch(() => {})
    return run
  }

  async presencePin() {
    await this.audit.assertVerified()
    return presencePin(this.policy.presence, this.audit.lastOf('presence.helper.identity-pinned'))
  }

  /** First release install, or an explicit offline migration. Never silently replace a previous trust decision. */
  pinHelperIdentity(identityHash: string, migrate = false): Promise<void> {
    const run = this.queue.then(async () => {
      if (!/^[0-9a-f]{64}$/u.test(identityHash)) throw new AppError(500, 'presence-identity-invalid', '发布签名要求的摘要无效')
      await this.audit.assertVerified()
      const previous = this.audit.lastOf('presence.helper.identity-pinned')
      const current = this.policy.presence
      if (previous && previous.detail.identityHash !== identityHash)
        throw new AppError(409, 'presence-identity-changed', '发布签名身份已变化，必须使用原发布者提供的迁移版本。')
      if (current.mode === 'identity' && current.identityHash !== identityHash)
        throw new AppError(409, 'presence-identity-changed', '发布签名身份与此数据目录的记录不符。')
      if (current.mode === 'identity' && previous) return
      if (!migrate && (current.mode === 'identity' || previous || current.helperCdhash !== null || this.audit.hasPresenceCdhashHistory()))
        throw new AppError(409, 'presence-repin-required', '本机确认记录不完整或需要迁移。请停止 Host 后运行 latch presence repin。')
      const actor: AuditActor = migrate ? { listener: 'cli', via: 'cli' } : { listener: 'host', via: 'startup' }
      await this.audit.append({
        action: 'presence.helper.identity-pinned',
        actor,
        stepup: migrate ? 'offline' : 'none',
        detail: { identityHash, migration: migrate },
      })
      const candidate = structuredClone(this.policy)
      candidate.presence = { backend: current.backend, mode: 'identity', helperCdhash: null, identityHash }
      await this.commit(
        candidate,
        ['presence.mode', 'presence.helperCdhash', 'presence.identityHash'],
        false,
        actor,
        migrate ? 'offline' : 'none',
      )
    })
    this.queue = run.catch(() => {})
    return run
  }

  /**
   * Startup and offline commands only, no confirmation: the one-time upgrade that records which model-service
   * addresses were already confirmed before `confirmedAddresses` existed (see `addressesConfirmedBefore`). Does nothing
   * once the field exists, so it can never add an address later.
   */
  migrateConfirmedAddresses(addresses: readonly string[], actor: AuditActor = { listener: 'host', via: 'startup' }): Promise<void> {
    const run = this.queue.then(async () => {
      if (this.policy.confirmedAddresses !== undefined) return
      const candidate = structuredClone(this.policy)
      candidate.confirmedAddresses = [...new Set(addresses.filter(isConfirmedAddressEntry))].slice(0, 256)
      await this.commit(candidate, ['confirmedAddresses'], false, actor, 'none')
    })
    this.queue = run.catch(() => {})
    return run
  }

  /**
   * Startup only, no confirmation: upgrades legacy policies still holding the old `L1` default ceiling to `L3` when
   * no person ever explicitly lowered `unattended.maxLevel`, so user-added external Harnesses can run schedules and
   * plugin triggers out of the box (still stopping at every approval). Explicit tightenings to `L1` are preserved.
   */
  migrateUnattendedDefault(actor: AuditActor = { listener: 'host', via: 'startup' }): Promise<void> {
    const run = this.queue.then(async () => {
      if (this.policy.unattended.maxLevel !== 'L1' || this.audit.hasExplicitUnattendedLevelChange()) return
      const candidate = structuredClone(this.policy)
      candidate.unattended.maxLevel = 'L3'
      await this.commit(candidate, ['unattended.maxLevel'], false, actor, 'none')
    })
    this.queue = run.catch(() => {})
    return run
  }

  /** Lowering changes are privilege-reducing: an audit failure is reported, never allowed to keep the wider policy. */
  private async commit(
    candidate: Policy,
    fields: string[],
    lowering: boolean,
    actor: AuditActor,
    stepup: StepupMethod,
  ): Promise<{ audited: boolean }> {
    const before = this.hash()
    const after = sha256Hex(canonicalJson(candidate))
    let seq: number | undefined
    try {
      seq = (await this.audit.append({ action: 'policy.changed', actor, stepup, detail: { before, after, fields, lowering } })).seq
    } catch (error) {
      if (!lowering || !(error instanceof AppError && error.code === 'audit-unavailable')) throw error
    }
    try {
      await writeFileAtomic(join(this.dataDir, FILE), `${JSON.stringify(candidate, null, 2)}\n`, { prefix: '.policy-' })
    } catch (error) {
      if (seq !== undefined) await this.audit.append({ action: 'action.failed', actor, detail: { refSeq: seq } }).catch(() => {})
      throw error
    }
    this.policy = candidate
    return { audited: seq !== undefined }
  }
}

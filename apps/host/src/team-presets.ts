import { randomBytes } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { AppError } from '@latch-code/sdk'
import {
  BUILTIN_MODES,
  containsSecret,
  CUSTOM_AGENT_ID,
  GENERAL_AGENT_ID,
  TEAM_PRESET_ID,
  TEAM_PRESET_LIMITS,
  TEAM_ROLE_ID,
  TEAM_ROLE_SPEEDS,
  TEAM_ROLE_THINKING,
  type TeamPreset,
  type TeamPresetCreate,
  type TeamPresetLead,
  type TeamPresetPatch,
  type TeamPresetRoleInput,
  type TeamRoleSlot,
} from '@latch-code/protocol'
import { canonicalJson, redactKnownSecrets, sha256Hex, writeFileAtomic } from '@latch-code/core/node-kit'
import { checkedAcceptance, checkedOwns, HARNESS_ID, modelRefSchema, ownsSchema } from './work-items.ts'

export const TEAM_PRESETS_FILE = join('work', 'team-presets.json')
const RECEIPT_LIMIT = 256
const RECEIPT_TTL_MS = 7 * 24 * 60 * 60 * 1000

const isoTime = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u)
const hex64 = z.string().regex(/^[a-f0-9]{64}$/u)
const requestIdSchema = z.string().regex(/^[A-Za-z0-9_-]{8,128}$/u)
const ONE_LINE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u
// Controls other than tab, line feed and carriage return; bidi/hidden format chars refused too.
// eslint-disable-next-line no-control-regex
const TEXT_REFUSED = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\p{Cf}]/u
const customAgentRefSchema = z.string().refine(id => id === GENERAL_AGENT_ID || CUSTOM_AGENT_ID.test(id))

const startConfigSchema = z
  .array(z.strictObject({ configId: z.string().min(1).max(128), value: z.string().max(1024) }))
  .min(1)
  .max(16)
  .refine(entries => new Set(entries.map(entry => entry.configId)).size === entries.length)

const leadSchema = z.strictObject({
  customAgentId: customAgentRefSchema.optional(),
  harnessId: z.string().regex(HARNESS_ID),
  model: modelRefSchema.optional(),
  config: startConfigSchema.optional(),
  ownModel: z.literal(true).optional(),
  thinking: z.enum(TEAM_ROLE_THINKING).optional(),
  speed: z.enum(TEAM_ROLE_SPEEDS).optional(),
  permissionTier: z.enum(BUILTIN_MODES).optional(),
})

const roleSchema = z.strictObject({
  id: z.string().regex(TEAM_ROLE_ID),
  name: z.string().refine(value => {
    const length = [...value].length
    return length >= 1 && length <= TEAM_PRESET_LIMITS.roleNameChars && value === value.trim() && !ONE_LINE.test(value)
  }),
  duty: z
    .string()
    .refine(value => {
      const length = [...value].length
      return length >= 1 && length <= TEAM_PRESET_LIMITS.dutyChars && value === value.trim() && !TEXT_REFUSED.test(value)
    })
    .optional(),
  customAgentId: customAgentRefSchema.optional(),
  harnessId: z.string().regex(HARNESS_ID),
  model: modelRefSchema.optional(),
  config: startConfigSchema.optional(),
  ownModel: z.literal(true).optional(),
  thinking: z.enum(TEAM_ROLE_THINKING).optional(),
  speed: z.enum(TEAM_ROLE_SPEEDS).optional(),
  permissionTier: z.enum(BUILTIN_MODES).optional(),
  owns: ownsSchema.optional(),
  after: z
    .array(z.string().regex(TEAM_ROLE_ID))
    .min(1)
    .max(TEAM_PRESET_LIMITS.roles - 1)
    .optional(),
})

const presetSchema = z
  .strictObject({
    id: z.string().regex(TEAM_PRESET_ID),
    name: z.string().refine(value => {
      const length = [...value].length
      return length >= 1 && length <= TEAM_PRESET_LIMITS.nameChars && value === value.trim() && !ONE_LINE.test(value)
    }),
    description: z
      .string()
      .refine(value => {
        const length = [...value].length
        return length >= 1 && length <= TEAM_PRESET_LIMITS.descriptionChars && value === value.trim() && !ONE_LINE.test(value)
      })
      .optional(),
    splitWay: z.enum(['agent', 'manual']),
    lead: leadSchema.optional(),
    roles: z.array(roleSchema).min(1).max(TEAM_PRESET_LIMITS.roles),
    maxRunning: z.number().int().min(1).max(TEAM_PRESET_LIMITS.roles).optional(),
    acceptance: z
      .string()
      .refine(value => {
        const length = [...value].length
        return length >= 1 && length <= TEAM_PRESET_LIMITS.acceptanceChars && value === value.trim() && !TEXT_REFUSED.test(value)
      })
      .optional(),
    notesShared: z.literal(true).optional(),
    revision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    createdAt: isoTime,
    updatedAt: isoTime,
  })
  .superRefine((preset, ctx) => {
    if (new Set(preset.roles.map(role => role.id)).size !== preset.roles.length)
      ctx.addIssue({ code: 'custom', message: 'duplicate role id' })
    if (new Set(preset.roles.map(role => role.name)).size !== preset.roles.length)
      ctx.addIssue({ code: 'custom', message: 'duplicate role name' })
  })

const receiptSchema = z.strictObject({
  deviceId: z.string().min(1).max(64),
  requestId: requestIdSchema,
  hash: hex64,
  op: z.enum(['create', 'patch', 'delete']),
  presetId: z.string().regex(TEAM_PRESET_ID),
  at: isoTime,
})

const fileSchema = z
  .strictObject({
    version: z.literal(1),
    presets: z.array(presetSchema).max(TEAM_PRESET_LIMITS.presets),
    receipts: z.array(receiptSchema).max(RECEIPT_LIMIT),
  })
  .superRefine((file, ctx) => {
    if (new Set(file.presets.map(item => item.id)).size !== file.presets.length)
      ctx.addIssue({ code: 'custom', message: 'duplicate preset id' })
  })

type PresetReceipt = z.infer<typeof receiptSchema>

export const newTeamPresetId = (): string => `tpr_${randomBytes(16).toString('base64url')}`
export const newTeamRoleId = (): string => `rol_${randomBytes(9).toString('base64url')}`

function assertNoSecret(text: string | undefined, fieldLabel: string): void {
  if (!text) return
  if (containsSecret(text) || redactKnownSecrets(text) !== text)
    throw new AppError(422, 'team-preset-secret', `${fieldLabel}疑似包含密钥或凭据，不能写入团队编制。`)
}

export function checkedRoleDuty(duty: string | undefined): string | undefined {
  if (duty === undefined) return undefined
  const trimmed = duty.trim()
  if (!trimmed) return undefined
  if ([...trimmed].length > TEAM_PRESET_LIMITS.dutyChars)
    throw new AppError(400, 'invalid-input', `角色职责最多 ${TEAM_PRESET_LIMITS.dutyChars} 个字。`)
  if (TEXT_REFUSED.test(trimmed)) throw new AppError(400, 'invalid-input', '角色职责包含不支持的控制字符。')
  assertNoSecret(trimmed, '角色职责')
  return trimmed
}

function checkedPresetName(raw: string): string {
  const trimmed = raw.trim()
  const len = [...trimmed].length
  if (len < 1 || len > TEAM_PRESET_LIMITS.nameChars || ONE_LINE.test(trimmed))
    throw new AppError(400, 'invalid-input', `团队编制名称需要 1–${TEAM_PRESET_LIMITS.nameChars} 个单行字符。`)
  assertNoSecret(trimmed, '团队编制名称')
  return trimmed
}

function checkedDescription(raw: string | null | undefined): string | undefined {
  if (raw === undefined || raw === null) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if ([...trimmed].length > TEAM_PRESET_LIMITS.descriptionChars || ONE_LINE.test(trimmed))
    throw new AppError(400, 'invalid-input', `编制说明最多 ${TEAM_PRESET_LIMITS.descriptionChars} 个单行字符。`)
  assertNoSecret(trimmed, '编制说明')
  return trimmed
}

function checkedRoleName(raw: string): string {
  const trimmed = raw.replace(/^@+/u, '').trim()
  const len = [...trimmed].length
  if (len < 1 || len > TEAM_PRESET_LIMITS.roleNameChars || ONE_LINE.test(trimmed) || /\s/u.test(trimmed))
    throw new AppError(400, 'invalid-input', `角色名需要 1–${TEAM_PRESET_LIMITS.roleNameChars} 个不含空格的单行字符。`)
  assertNoSecret(trimmed, '角色名')
  return trimmed
}

function checkedConfig(
  raw: Array<{ configId: string; value: string }> | undefined,
): Array<{ configId: string; value: string }> | undefined {
  if (!raw?.length) return undefined
  const parsed = startConfigSchema.safeParse(raw)
  if (!parsed.success) throw new AppError(400, 'invalid-input', '角色启动选项格式不正确。')
  for (const entry of parsed.data) assertNoSecret(entry.value, '角色启动选项')
  return parsed.data
}

function checkedLead(raw: TeamPresetLead | null | undefined): TeamPresetLead | undefined {
  if (!raw) return undefined
  if (!HARNESS_ID.test(raw.harnessId)) throw new AppError(400, 'invalid-input', '带队 Harness 标识无效。')
  if (raw.customAgentId !== undefined && !customAgentRefSchema.safeParse(raw.customAgentId).success)
    throw new AppError(400, 'invalid-input', '绑定的个人 Agent 标识无效。')
  const model = raw.model ? modelRefSchema.parse(raw.model) : undefined
  const config = checkedConfig(raw.config)
  const thinking = raw.thinking ? z.enum(TEAM_ROLE_THINKING).parse(raw.thinking) : undefined
  const speed = raw.speed ? z.enum(TEAM_ROLE_SPEEDS).parse(raw.speed) : undefined
  const permissionTier = raw.permissionTier ? z.enum(BUILTIN_MODES).parse(raw.permissionTier) : undefined
  return {
    ...(raw.customAgentId ? { customAgentId: raw.customAgentId } : {}),
    harnessId: raw.harnessId,
    ...(model ? { model } : {}),
    ...(config ? { config } : {}),
    ...(raw.ownModel ? { ownModel: true as const } : {}),
    ...(thinking ? { thinking } : {}),
    ...(speed ? { speed } : {}),
    ...(permissionTier ? { permissionTier } : {}),
  }
}

function checkedRoles(inputs: readonly TeamPresetRoleInput[]): TeamRoleSlot[] {
  if (inputs.length < 1 || inputs.length > TEAM_PRESET_LIMITS.roles)
    throw new AppError(400, 'invalid-input', `团队编制需要 1–${TEAM_PRESET_LIMITS.roles} 个角色。`)
  const usedIds = new Set<string>()
  const usedNames = new Set<string>()
  const preliminary = inputs.map(input => {
    const id = input.id && TEAM_ROLE_ID.test(input.id) && !usedIds.has(input.id) ? input.id : newTeamRoleId()
    usedIds.add(id)
    const name = checkedRoleName(input.name)
    if (usedNames.has(name)) throw new AppError(400, 'team-role-duplicate', `角色名「${name}」重复，每个角色需要不同呼号。`)
    usedNames.add(name)
    if (!HARNESS_ID.test(input.harnessId)) throw new AppError(400, 'invalid-input', `角色「${name}」的 Harness 标识无效。`)
    if (input.customAgentId !== undefined && !customAgentRefSchema.safeParse(input.customAgentId).success)
      throw new AppError(400, 'invalid-input', `角色「${name}」绑定的个人 Agent 标识无效。`)
    const duty = checkedRoleDuty(input.duty)
    const model = input.model ? modelRefSchema.parse(input.model) : undefined
    const config = checkedConfig(input.config)
    const thinking = input.thinking ? z.enum(TEAM_ROLE_THINKING).parse(input.thinking) : undefined
    const speed = input.speed ? z.enum(TEAM_ROLE_SPEEDS).parse(input.speed) : undefined
    const permissionTier = input.permissionTier ? z.enum(BUILTIN_MODES).parse(input.permissionTier) : undefined
    const owns = checkedOwns(input.owns)
    return {
      slot: {
        id,
        name,
        ...(duty ? { duty } : {}),
        ...(input.customAgentId ? { customAgentId: input.customAgentId } : {}),
        harnessId: input.harnessId,
        ...(model ? { model } : {}),
        ...(config ? { config } : {}),
        ...(input.ownModel ? { ownModel: true as const } : {}),
        ...(thinking ? { thinking } : {}),
        ...(speed ? { speed } : {}),
        ...(permissionTier ? { permissionTier } : {}),
        ...(owns ? { owns } : {}),
      } satisfies TeamRoleSlot,
      rawAfter: input.after,
    }
  })

  // Validate `after` role IDs exist within this preset and form a DAG without cycles.
  const idSet = new Set(preliminary.map(entry => entry.slot.id))
  const afterById = new Map<string, string[]>()
  for (const entry of preliminary) {
    if (!entry.rawAfter?.length) continue
    const deduped = [...new Set(entry.rawAfter)]
    if (deduped.some(target => target === entry.slot.id || !idSet.has(target)))
      throw new AppError(400, 'team-after-invalid', `角色「${entry.slot.name}」的前置依赖无效。`)
    afterById.set(entry.slot.id, deduped)
  }
  const visiting = new Set<string>()
  const visited = new Set<string>()
  const visit = (id: string): void => {
    if (visited.has(id)) return
    if (visiting.has(id)) throw new AppError(400, 'team-after-invalid', '角色的前置依赖不能绕成环。')
    visiting.add(id)
    for (const dep of afterById.get(id) ?? []) visit(dep)
    visiting.delete(id)
    visited.add(id)
  }
  for (const id of idSet) visit(id)

  return preliminary.map(({ slot }) => {
    const after = afterById.get(slot.id)
    return after?.length ? { ...slot, after } : slot
  })
}

export class TeamPresetStore {
  readonly #path: string
  readonly #now: () => number
  #presets: TeamPreset[]
  #receipts: PresetReceipt[]
  #queue: Promise<void> = Promise.resolve()

  private constructor(path: string, presets: TeamPreset[], receipts: PresetReceipt[], now: () => number) {
    this.#path = path
    this.#presets = presets
    this.#receipts = receipts
    this.#now = now
  }

  static async open(dataDir: string, options: { now?: () => number } = {}): Promise<TeamPresetStore> {
    const path = join(dataDir, TEAM_PRESETS_FILE)
    const now = options.now ?? Date.now
    let raw: string | undefined
    try {
      raw = await readFile(path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (!raw) return new TeamPresetStore(path, [], [], now)
    let jsonValue: unknown
    try {
      jsonValue = JSON.parse(raw)
    } catch {
      throw new AppError(500, 'config-corrupt', `团队编制文件 ${path} 无法读取，原文件已保留；请修复或移走后重启`)
    }
    const parsed = fileSchema.safeParse(jsonValue)
    if (!parsed.success) throw new AppError(500, 'config-corrupt', `团队编制文件 ${path} 格式不符，原文件已保留；请修复或移走后重启`)
    return new TeamPresetStore(path, parsed.data.presets, parsed.data.receipts, now)
  }

  list(): TeamPreset[] {
    return structuredClone(this.#presets)
  }

  get(id: string): TeamPreset | undefined {
    const found = this.#presets.find(item => item.id === id)
    return found ? structuredClone(found) : undefined
  }

  findReceipt(deviceId: string, requestId: string): PresetReceipt | undefined {
    const cutoff = this.#now() - RECEIPT_TTL_MS
    return this.#receipts.find(row => row.deviceId === deviceId && row.requestId === requestId && Date.parse(row.at) >= cutoff)
  }

  async create(
    deviceId: string,
    input: TeamPresetCreate,
    beforeCommit: (preset: TeamPreset) => Promise<void>,
  ): Promise<{ preset: TeamPreset; replayed?: true }> {
    const { requestId, ...rest } = input
    const hash = sha256Hex(canonicalJson(['create', rest]))
    return this.#exclusive(async () => {
      const prior = this.findReceipt(deviceId, requestId)
      if (prior) {
        if (prior.hash !== hash || prior.op !== 'create') throw new AppError(409, 'request-conflict', '同一个请求标识不能用于不同内容。')
        const existing = this.get(prior.presetId)
        if (!existing) throw new AppError(404, 'team-preset-not-found', '找不到这套团队编制。')
        return { preset: existing, replayed: true as const }
      }
      if (this.#presets.length >= TEAM_PRESET_LIMITS.presets)
        throw new AppError(409, 'team-preset-limit', `最多保存 ${TEAM_PRESET_LIMITS.presets} 套团队编制。`)
      const name = checkedPresetName(input.name)
      const description = checkedDescription(input.description)
      const acceptance = checkedAcceptance(input.acceptance)
      assertNoSecret(acceptance, '验收要求')
      const roles = checkedRoles(input.roles)
      const lead = checkedLead(input.lead)
      const maxRunning = input.maxRunning
      if (maxRunning !== undefined && (!Number.isInteger(maxRunning) || maxRunning < 1 || maxRunning > TEAM_PRESET_LIMITS.roles))
        throw new AppError(400, 'invalid-input', '同时运行角色数无效。')
      const at = new Date(this.#now()).toISOString()
      const preset: TeamPreset = {
        id: newTeamPresetId(),
        name,
        ...(description ? { description } : {}),
        splitWay: input.splitWay,
        ...(lead ? { lead } : {}),
        roles,
        ...(maxRunning ? { maxRunning } : {}),
        ...(acceptance ? { acceptance } : {}),
        ...(input.notesShared ? { notesShared: true as const } : {}),
        revision: 1,
        createdAt: at,
        updatedAt: at,
      }
      await beforeCommit(preset)
      await this.#save([...this.#presets, preset], this.#withReceipt({ deviceId, requestId, hash, op: 'create', presetId: preset.id, at }))
      return { preset: structuredClone(preset) }
    })
  }

  async patch(
    deviceId: string,
    id: string,
    input: TeamPresetPatch,
    beforeCommit: (preset: TeamPreset) => Promise<void>,
  ): Promise<{ preset: TeamPreset; replayed?: true }> {
    const { requestId, ...rest } = input
    const hash = sha256Hex(canonicalJson(['patch', id, rest]))
    return this.#exclusive(async () => {
      const prior = this.findReceipt(deviceId, requestId)
      if (prior) {
        if (prior.hash !== hash || prior.op !== 'patch' || prior.presetId !== id)
          throw new AppError(409, 'request-conflict', '同一个请求标识不能用于不同内容。')
        const existing = this.get(id)
        if (!existing) throw new AppError(404, 'team-preset-not-found', '找不到这套团队编制。')
        return { preset: existing, replayed: true as const }
      }
      const index = this.#presets.findIndex(item => item.id === id)
      if (index < 0) throw new AppError(404, 'team-preset-not-found', '找不到这套团队编制。')
      const current = this.#presets[index]!
      if (current.revision !== input.baseRevision) throw new AppError(409, 'team-preset-conflict', '这套团队编制已被修改，请刷新后再试。')

      const name = input.name !== undefined ? checkedPresetName(input.name) : current.name
      const description =
        input.description === null
          ? undefined
          : input.description !== undefined
            ? checkedDescription(input.description)
            : current.description
      const splitWay = input.splitWay ?? current.splitWay
      const lead = input.lead === null ? undefined : input.lead !== undefined ? checkedLead(input.lead) : current.lead
      const roles = input.roles !== undefined ? checkedRoles(input.roles) : current.roles
      const maxRunning = input.maxRunning === null ? undefined : input.maxRunning !== undefined ? input.maxRunning : current.maxRunning
      if (maxRunning !== undefined && (!Number.isInteger(maxRunning) || maxRunning < 1 || maxRunning > TEAM_PRESET_LIMITS.roles))
        throw new AppError(400, 'invalid-input', '同时运行角色数无效。')
      const acceptance =
        input.acceptance === null ? undefined : input.acceptance !== undefined ? checkedAcceptance(input.acceptance) : current.acceptance
      assertNoSecret(acceptance, '验收要求')
      const notesShared = input.notesShared !== undefined ? (input.notesShared ? (true as const) : undefined) : current.notesShared
      const at = new Date(this.#now()).toISOString()
      const updated: TeamPreset = {
        id: current.id,
        name,
        ...(description ? { description } : {}),
        splitWay,
        ...(lead ? { lead } : {}),
        roles,
        ...(maxRunning ? { maxRunning } : {}),
        ...(acceptance ? { acceptance } : {}),
        ...(notesShared ? { notesShared } : {}),
        revision: current.revision + 1,
        createdAt: current.createdAt,
        updatedAt: at,
      }
      await beforeCommit(updated)
      const next = [...this.#presets]
      next[index] = updated
      await this.#save(next, this.#withReceipt({ deviceId, requestId, hash, op: 'patch', presetId: id, at }))
      return { preset: structuredClone(updated) }
    })
  }

  async remove(
    deviceId: string,
    id: string,
    requestId: string,
    beforeCommit?: () => void | Promise<void>,
  ): Promise<{ removed: boolean; replayed?: true }> {
    const hash = sha256Hex(canonicalJson(['delete', id]))
    return this.#exclusive(async () => {
      const prior = this.findReceipt(deviceId, requestId)
      if (prior) {
        if (prior.hash !== hash || prior.op !== 'delete' || prior.presetId !== id)
          throw new AppError(409, 'request-conflict', '同一个请求标识不能用于不同内容。')
        return { removed: false, replayed: true as const }
      }
      const index = this.#presets.findIndex(item => item.id === id)
      if (index < 0) throw new AppError(404, 'team-preset-not-found', '找不到这套团队编制。')
      await beforeCommit?.()
      const at = new Date(this.#now()).toISOString()
      const next = this.#presets.filter(item => item.id !== id)
      await this.#save(next, this.#withReceipt({ deviceId, requestId, hash, op: 'delete', presetId: id, at }))
      return { removed: true }
    })
  }

  flush(): Promise<void> {
    return this.#queue
  }

  /** Strips dangling `customAgentId` bindings for a deleted Agent while preserving each role's Harness, model, and duty. */
  forgetAgent(agentId: string): Promise<boolean> {
    return this.#pruneAgents(id => id !== agentId)
  }

  /** Startup reconciliation: strips `customAgentId` references pointing to Agents no longer present on this Host. */
  pruneDeletedAgents(liveAgentIds: ReadonlySet<string>): Promise<boolean> {
    return this.#pruneAgents(id => liveAgentIds.has(id))
  }

  #pruneAgents(keep: (agentId: string) => boolean): Promise<boolean> {
    return this.#exclusive(async () => {
      let changed = false
      const next = this.#presets.map(preset => {
        let presetChanged = false
        let lead = preset.lead
        if (lead?.customAgentId && !keep(lead.customAgentId)) {
          const { customAgentId: _removed, ...restLead } = lead
          lead = restLead
          presetChanged = true
        }
        const roles = preset.roles.map(role => {
          if (role.customAgentId && !keep(role.customAgentId)) {
            const { customAgentId: _removed, ...restRole } = role
            presetChanged = true
            return restRole
          }
          return role
        })
        if (!presetChanged) return preset
        changed = true
        return {
          ...preset,
          ...(lead ? { lead } : {}),
          roles,
          revision: preset.revision + 1,
        }
      })
      if (!changed) return false
      await this.#save(next, this.#receipts)
      return true
    })
  }

  #withReceipt(receipt: PresetReceipt): PresetReceipt[] {
    const cutoff = this.#now() - RECEIPT_TTL_MS
    const kept = this.#receipts.filter(row => Date.parse(row.at) >= cutoff)
    kept.push(receipt)
    return kept.length > RECEIPT_LIMIT ? kept.slice(kept.length - RECEIPT_LIMIT) : kept
  }

  async #save(presets: TeamPreset[], receipts: PresetReceipt[]): Promise<void> {
    const payload = { version: 1 as const, presets, receipts }
    if (!fileSchema.safeParse(payload).success) throw new AppError(500, 'team-preset-invalid', '团队编制内容不符合格式，没有写入。')
    try {
      await mkdir(join(this.#path, '..'), { recursive: true })
      await writeFileAtomic(this.#path, `${JSON.stringify(payload, null, 2)}\n`)
    } catch {
      throw new AppError(503, 'team-preset-write-unknown', '团队编制没有确认保存，请重试同一次操作。')
    }
    this.#presets = presets
    this.#receipts = receipts
  }

  #exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(fn, fn)
    this.#queue = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }
}

import type { PermissionTier } from './sessions.ts'
import type { ModelRef } from './settings.ts'
import type { TeamStartConfig } from './teams.ts'

export const TEAM_PRESET_ID = /^tpr_[A-Za-z0-9_-]{22}$/u
export const TEAM_ROLE_ID = /^rol_[A-Za-z0-9_-]{12}$/u

export const TEAM_ROLE_THINKING = ['minimal', 'low', 'medium', 'high', 'xhigh'] as const
export type TeamRoleThinking = (typeof TEAM_ROLE_THINKING)[number]

export const TEAM_ROLE_SPEEDS = ['standard', 'fast'] as const
export type TeamRoleSpeed = (typeof TEAM_ROLE_SPEEDS)[number]

export type TeamPresetSplitWay = 'agent' | 'manual'

export const TEAM_PRESET_LIMITS = {
  presets: 32,
  roles: 8,
  suggestedRoles: 4,
  nameChars: 40,
  descriptionChars: 200,
  roleNameChars: 16,
  dutyChars: 2000,
  acceptanceChars: 4000,
  ownsPaths: 20,
  ownsChars: 200,
} as const

/** Optional default configuration for the lead session when starting a team from a preset. */
export interface TeamPresetLead {
  /** Optional Personal Agent ID (`agt_…` or `general`) this lead profile was linked from, for display and re-sync. */
  customAgentId?: string
  harnessId: string
  model?: ModelRef
  config?: TeamStartConfig
  ownModel?: true
  thinking?: TeamRoleThinking
  speed?: TeamRoleSpeed
  permissionTier?: PermissionTier
}

/** One reusable role in a Team Preset: its handle, standing duty, bound Agent/Harness, compute pacing, scope and order. */
export interface TeamRoleSlot {
  /** `rol_` and 12 base64url characters, stable across edits so `after` references survive renames. */
  id: string
  /** Short role handle (at most 16 characters, e.g. `前端`, `后端`, `安全审阅`), used for `@角色` directives and member names. */
  name: string
  /** Standing responsibility and conventions injected on the execution side whenever this role runs. */
  duty?: string
  /** Optional Personal Agent ID (`agt_…` or `general`) bound to this role for avatar/identity display; private memories stay separate. */
  customAgentId?: string
  harnessId: string
  model?: ModelRef
  config?: TeamStartConfig
  ownModel?: true
  /** Portable thinking strength preference, mapped to the model's or Harness's declared levels when supported. */
  thinking?: TeamRoleThinking
  /** Portable generation speed preference (`standard` or `fast`), mapped to the Harness's speed setting when supported. */
  speed?: TeamRoleSpeed
  /** Desired permission ceiling for this role, clamped to the starting device's scopes at launch. */
  permissionTier?: PermissionTier
  /** Default relative paths or folders in a project this role is responsible for. */
  owns?: string[]
  /** Other `TeamRoleSlot.id`s in the same preset that must finish `done` before this role starts. */
  after?: string[]
}

export interface TeamPresetConfig {
  name: string
  description?: string
  /** `agent`: Lead drafts tasks into these fixed role slots; `manual`: person dispatches directly to the role slots. */
  splitWay: TeamPresetSplitWay
  lead?: TeamPresetLead
  roles: TeamRoleSlot[]
  /** Concurrency / rate ceiling: at most this many roles running simultaneously (`1..8`). */
  maxRunning?: number
  /** Standing acceptance criteria checked by the lead when results return. */
  acceptance?: string
  /** Turn on inter-member `team_note` sharing automatically when a team starts from this preset. */
  notesShared?: true
}

export interface TeamPreset extends TeamPresetConfig {
  /** `tpr_` and 22 base64url characters. */
  id: string
  revision: number
  createdAt: string
  updatedAt: string
}

export interface TeamPresetRoleInput extends Omit<TeamRoleSlot, 'id'> {
  /** Optional on create/add: the Host keeps a valid `rol_…` ID or assigns a fresh one. */
  id?: string
}

export interface TeamPresetCreate extends Omit<TeamPresetConfig, 'roles' | 'notesShared'> {
  requestId: string
  roles: TeamPresetRoleInput[]
  notesShared?: boolean
}

export interface TeamPresetPatch {
  requestId: string
  baseRevision: number
  name?: string
  description?: string | null
  splitWay?: TeamPresetSplitWay
  lead?: TeamPresetLead | null
  roles?: TeamPresetRoleInput[]
  maxRunning?: number | null
  acceptance?: string | null
  notesShared?: boolean
}

export interface TeamPresetDelete {
  requestId: string
}

export interface TeamPresetAnswer {
  preset: TeamPreset
}

export interface TeamPresetList {
  presets: TeamPreset[]
}

export interface ParsedRoleDirectives {
  /** Shared goal text written before the first `@角色` directive. */
  sharedGoal: string
  /** Role name → combined instruction for each explicitly `@角色` addressed role, in appearance order. */
  directed: ReadonlyMap<string, string>
}

const escapePattern = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')

/**
 * Parses `@角色名` directives out of a user's prompt so a single composer input like
 * `实现团队预设导出。@前端 做导出按钮与弹窗 @后端 加脱敏校验接口` can address specific roles directly.
 * Longest role names match first so `@前端审阅` is never swallowed by `@前端`.
 */
export function parseRoleDirectives(text: string, roleNames: readonly string[]): ParsedRoleDirectives {
  const unique = [...new Set(roleNames.map(name => name.trim()).filter(Boolean))].toSorted((a, b) => b.length - a.length)
  const trimmed = text.trim()
  if (!trimmed || !unique.length) return { sharedGoal: trimmed, directed: new Map() }
  const pattern = new RegExp(`(?:^|(?<=\\s))@(${unique.map(escapePattern).join('|')})(?=$|\\s|[：:，,。；;])`, 'gu')
  const matches = [...trimmed.matchAll(pattern)]
  if (!matches.length) return { sharedGoal: trimmed, directed: new Map() }
  const firstAt = matches[0]!.index ?? 0
  const sharedGoal = trimmed.slice(0, firstAt).trim()
  const segments = new Map<string, string[]>()
  for (const [at, match] of matches.entries()) {
    const roleName = match[1]!
    const bodyStart = (match.index ?? 0) + match[0].length
    const nextStart = matches[at + 1]?.index ?? trimmed.length
    const raw = trimmed
      .slice(bodyStart, nextStart)
      .replace(/^[：:，,。；;\s]+/u, '')
      .trim()
    const list = segments.get(roleName) ?? []
    if (raw) list.push(raw)
    segments.set(roleName, list)
  }
  const directed = new Map<string, string>()
  for (const [roleName, items] of segments) {
    const specific = items.join('\n').trim()
    const combined = sharedGoal && specific ? `${specific}\n\n总任务背景：\n${sharedGoal}` : specific || sharedGoal
    if (combined) directed.set(roleName, combined)
  }
  return { sharedGoal, directed }
}

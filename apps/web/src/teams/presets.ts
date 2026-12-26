import { useCallback, useEffect, useRef, useState } from 'react'
import {
  parseRoleDirectives,
  TEAM_LIMITS,
  TEAM_PRESET_LIMITS,
  type CustomAgentSummary,
  type DeviceScope,
  type HarnessInfo,
  type HostCatalog,
  type PermissionTier,
  type SessionConfigOption,
  type TeamPreset,
  type TeamPresetAnswer,
  type TeamPresetCreate,
  type TeamPresetPatch,
  type TeamPresetRoleInput,
  type TeamRoleSlot,
  type TeamRoleSpeed,
  type TeamRoleThinking,
  type TeamStartConfig,
  type TeamSummary,
  type TeamTaskInput,
} from '@latch-code/protocol'
import { draftConfig, findHarness, type ComposerChoice } from '../composerChoice.ts'
import { errorMessage, newRequestId } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { defineCopy } from '../core/i18n.ts'
import { unconfirmedReason } from '../core/sendingMessage.ts'
import { storageGet, storageSet } from '../preferences.ts'
import { applyMemberTier, autoPickHarnesses, memberChoice, memberStart, withPick, type MemberPick } from './memberModel.ts'
import { afterOf, nextHarness, ownsOf, rowTooLong, taskOf, type TeamRow } from './model.ts'

export type TeamStarterBlueprintId = 'fullstack' | 'review' | 'duel'

export interface TeamStarterBlueprint {
  id: TeamStarterBlueprintId
  name: string
  tagline: string
  description: string
  splitWay: 'agent' | 'manual'
  maxRunning: number
  notesShared?: true
  acceptance: string
  roles: Array<{
    key: string
    name: string
    duty: string
    thinking: TeamRoleThinking
    speed: TeamRoleSpeed
    permissionTier: PermissionTier
    owns?: string[]
    afterKeys?: string[]
  }>
}

export const PRESET_WORDS = defineCopy(
  {
    thinkingLabels: {
      default: '默认思考',
      minimal: '极简思考',
      low: '低思考',
      medium: '中思考',
      high: '高思考',
      xhigh: '最高思考',
    } as const,
    thinkingShort: {
      minimal: '极简',
      low: '低思考',
      medium: '中思考',
      high: '高思考',
      xhigh: '最高思考',
    } as const,
    speedLabels: {
      standard: '标准速度',
      fast: '快速优先',
    } as const,
    speedShort: {
      standard: '标准',
      fast: '快速',
    } as const,
    blueprints: {
      fullstack: {
        name: '全栈功能交付',
        tagline: '@前端 ∥ @后端 → @测试审阅',
        description: '前后端在独立工作树并行开发并互通接口改动，完成后自动触发高思考审阅岗核对测试与安全边界。',
        acceptance: '所有改动通过类型检查与关联测试，不留未提交文件，无越权、秘密泄漏或边界缺陷。',
        roles: [
          {
            key: 'fe',
            name: '前端',
            duty: '负责前端组件、交互状态、深浅色与窄屏响应式，遵守设计系统令牌与键盘焦点无障碍约定。',
            thinking: 'medium' as const,
            speed: 'standard' as const,
            permissionTier: 'ask' as const,
          },
          {
            key: 'be',
            name: '后端',
            duty: '负责服务端路由、严格参数校验、幂等回执与操作记录；对外协议有变化时用 team_note 通知其他角色。',
            thinking: 'medium' as const,
            speed: 'fast' as const,
            permissionTier: 'ask' as const,
          },
          {
            key: 'qa',
            name: '测试审阅',
            duty: '核对前后端接口契约一致性，运行相关单测并按安全不变量审查越权与边界问题。',
            thinking: 'high' as const,
            speed: 'standard' as const,
            permissionTier: 'plan' as const,
            afterKeys: ['fe', 'be'],
          },
        ],
      },
      review: {
        name: '代码多维会诊',
        tagline: '@正确性 ∥ @安全边界 ∥ @测试体验（只读直派）',
        description: '写一句审查目标即可同时唤醒三位只读专家从逻辑、安全、测试体验三路独立会诊，汇总给带队出结论。',
        acceptance: '去重合并三路意见，按必须修复（阻塞项）与建议优化分级列出确切文件、根因与修改建议。',
        roles: [
          {
            key: 'logic',
            name: '正确性',
            duty: '专注审查核心业务逻辑、状态机流转、异步取消/重试竞态与错误回退处理，不修改项目文件。',
            thinking: 'high' as const,
            speed: 'standard' as const,
            permissionTier: 'plan' as const,
          },
          {
            key: 'sec',
            name: '安全边界',
            duty: '专注审查设备与范围鉴权、密钥脱敏、输入严格校验与外部内容隔离，只报确有依据的 P0/P1 隐患。',
            thinking: 'xhigh' as const,
            speed: 'standard' as const,
            permissionTier: 'plan' as const,
          },
          {
            key: 'ux',
            name: '测试体验',
            duty: '专注审查单测覆盖缺口、异常/加载/空状态交互完整性及跨端响应式表现。',
            thinking: 'low' as const,
            speed: 'fast' as const,
            permissionTier: 'plan' as const,
          },
        ],
      },
      duel: {
        name: '疑难问题双路排查',
        tagline: '@排查甲 ∥ @排查乙（双路对照）',
        description: '对棘手缺陷或性能退化同时派出两路独立工作树从不同假设切入排查与验证修复，择优采纳。',
        acceptance: '对比两路复现证据与修复代价，确认唯一根因并指出改动最小、回归风险最低的方案。',
        roles: [
          {
            key: 'a',
            name: '排查甲',
            duty: '从主调用链、状态同步与数据持久化路径定位根因，构造最小复现并验证修复。',
            thinking: 'high' as const,
            speed: 'standard' as const,
            permissionTier: 'ask' as const,
          },
          {
            key: 'b',
            name: '排查乙',
            duty: '从边界条件、异常时序、环境配置与近期关联改动切入独立排查对照，避免单一假设盲区。',
            thinking: 'medium' as const,
            speed: 'fast' as const,
            permissionTier: 'ask' as const,
          },
        ],
      },
    },
  },
  {
    thinkingLabels: {
      default: 'Default thinking',
      minimal: 'Minimal thinking',
      low: 'Low thinking',
      medium: 'Medium thinking',
      high: 'High thinking',
      xhigh: 'Max thinking',
    } as const,
    thinkingShort: {
      minimal: 'Minimal',
      low: 'Low',
      medium: 'Medium',
      high: 'High',
      xhigh: 'Max',
    } as const,
    speedLabels: {
      standard: 'Standard speed',
      fast: 'Fast priority',
    } as const,
    speedShort: {
      standard: 'Standard',
      fast: 'Fast',
    } as const,
    blueprints: {
      fullstack: {
        name: 'Full-stack delivery',
        tagline: '@Frontend ∥ @Backend → @Review',
        description:
          'Frontend and backend work in parallel worktrees sharing interface notes, followed by a high-thinking read-only review.',
        acceptance:
          'All changes pass typecheck and related tests, leave no uncommitted files, and introduce no security or boundary regressions.',
        roles: [
          {
            key: 'fe',
            name: 'Frontend',
            duty: 'Own UI components, state transitions, dark mode, responsive layout, and keyboard focus accessibility.',
            thinking: 'medium' as const,
            speed: 'standard' as const,
            permissionTier: 'ask' as const,
          },
          {
            key: 'be',
            name: 'Backend',
            duty: 'Own server routes, strict validation, idempotent receipts, and operation records; share contract changes via team_note.',
            thinking: 'medium' as const,
            speed: 'fast' as const,
            permissionTier: 'ask' as const,
          },
          {
            key: 'qa',
            name: 'Review',
            duty: 'Verify contract alignment across branches, run focused tests, and audit security invariants.',
            thinking: 'high' as const,
            speed: 'standard' as const,
            permissionTier: 'plan' as const,
            afterKeys: ['fe', 'be'],
          },
        ],
      },
      review: {
        name: 'Multi-angle review',
        tagline: '@Logic ∥ @Security ∥ @Quality (read-only)',
        description:
          'Write one review prompt to dispatch three read-only specialists in parallel across logic, security, and test coverage.',
        acceptance: 'Deduplicate findings and rank blocking issues vs. optional improvements with exact file references.',
        roles: [
          {
            key: 'logic',
            name: 'Logic',
            duty: 'Audit core state transitions, concurrency/cancellation races, and failure handling without editing files.',
            thinking: 'high' as const,
            speed: 'standard' as const,
            permissionTier: 'plan' as const,
          },
          {
            key: 'sec',
            name: 'Security',
            duty: 'Audit device scopes, secret redaction, strict schemas, and untrusted input boundaries for P0/P1 risks.',
            thinking: 'xhigh' as const,
            speed: 'standard' as const,
            permissionTier: 'plan' as const,
          },
          {
            key: 'ux',
            name: 'Quality',
            duty: 'Audit test coverage gaps, loading/error/empty states, and responsive UX consistency.',
            thinking: 'low' as const,
            speed: 'fast' as const,
            permissionTier: 'plan' as const,
          },
        ],
      },
      duel: {
        name: 'Dual-track diagnosis',
        tagline: '@TrackA ∥ @TrackB (competing hypotheses)',
        description: 'Investigate hard bugs or regressions from two independent angles in separate worktrees and compare fixes.',
        acceptance: 'Compare reproduction evidence from both tracks, confirm the root cause, and select the minimal safe fix.',
        roles: [
          {
            key: 'a',
            name: 'TrackA',
            duty: 'Trace the primary execution and state persistence path, reproduce minimally, and verify a fix.',
            thinking: 'high' as const,
            speed: 'standard' as const,
            permissionTier: 'ask' as const,
          },
          {
            key: 'b',
            name: 'TrackB',
            duty: 'Investigate edge timing, configuration boundaries, and recent regressions independently.',
            thinking: 'medium' as const,
            speed: 'fast' as const,
            permissionTier: 'ask' as const,
          },
        ],
      },
    },
  },
)

export function starterBlueprints(): TeamStarterBlueprint[] {
  const b = PRESET_WORDS.blueprints
  return [
    {
      id: 'fullstack',
      name: b.fullstack.name,
      tagline: b.fullstack.tagline,
      description: b.fullstack.description,
      splitWay: 'agent',
      maxRunning: 2,
      notesShared: true,
      acceptance: b.fullstack.acceptance,
      roles: [
        {
          key: 'fe',
          name: b.fullstack.roles[0].name,
          duty: b.fullstack.roles[0].duty,
          thinking: 'medium',
          speed: 'standard',
          permissionTier: 'ask',
        },
        {
          key: 'be',
          name: b.fullstack.roles[1].name,
          duty: b.fullstack.roles[1].duty,
          thinking: 'medium',
          speed: 'fast',
          permissionTier: 'ask',
        },
        {
          key: 'qa',
          name: b.fullstack.roles[2].name,
          duty: b.fullstack.roles[2].duty,
          thinking: 'high',
          speed: 'standard',
          permissionTier: 'plan',
          afterKeys: ['fe', 'be'],
        },
      ],
    },
    {
      id: 'review',
      name: b.review.name,
      tagline: b.review.tagline,
      description: b.review.description,
      splitWay: 'manual',
      maxRunning: 3,
      acceptance: b.review.acceptance,
      roles: [
        {
          key: 'logic',
          name: b.review.roles[0].name,
          duty: b.review.roles[0].duty,
          thinking: 'high',
          speed: 'standard',
          permissionTier: 'plan',
        },
        {
          key: 'sec',
          name: b.review.roles[1].name,
          duty: b.review.roles[1].duty,
          thinking: 'xhigh',
          speed: 'standard',
          permissionTier: 'plan',
        },
        {
          key: 'ux',
          name: b.review.roles[2].name,
          duty: b.review.roles[2].duty,
          thinking: 'low',
          speed: 'fast',
          permissionTier: 'plan',
        },
      ],
    },
    {
      id: 'duel',
      name: b.duel.name,
      tagline: b.duel.tagline,
      description: b.duel.description,
      splitWay: 'manual',
      maxRunning: 2,
      acceptance: b.duel.acceptance,
      roles: [
        {
          key: 'a',
          name: b.duel.roles[0].name,
          duty: b.duel.roles[0].duty,
          thinking: 'high',
          speed: 'standard',
          permissionTier: 'ask',
        },
        {
          key: 'b',
          name: b.duel.roles[1].name,
          duty: b.duel.roles[1].duty,
          thinking: 'medium',
          speed: 'fast',
          permissionTier: 'ask',
        },
      ],
    },
  ]
}

const THINKING_RANK: readonly TeamRoleThinking[] = ['minimal', 'low', 'medium', 'high', 'xhigh']

function closestThinkingValue(target: TeamRoleThinking, offered: readonly string[]): string | undefined {
  if (!offered.length) return undefined
  if (offered.includes(target)) return target
  if (target === 'xhigh' && offered.includes('max')) return 'max'
  if (target === 'minimal' && offered.includes('none')) return 'none'
  const targetIdx = THINKING_RANK.indexOf(target)
  let best: { value: string; dist: number } | undefined
  for (const candidate of offered) {
    const normalized: TeamRoleThinking | undefined =
      candidate === 'max' ? 'xhigh' : candidate === 'none' ? 'minimal' : (THINKING_RANK.find(item => item === candidate) ?? undefined)
    if (!normalized) continue
    const dist = Math.abs(THINKING_RANK.indexOf(normalized) - targetIdx)
    if (!best || dist < best.dist) best = { value: candidate, dist }
  }
  return best?.value
}

function matchSpeedValue(speed: TeamRoleSpeed, option: SessionConfigOption): string | undefined {
  const values = option.options.filter(item => !item.unavailable).map(item => item.value)
  if (!values.length) return undefined
  if (values.includes(speed)) return speed
  if (speed === 'fast') return values.find(v => /fast|priority|turbo|quick/iu.test(v))
  return values.find(v => /standard|normal|default|regular/iu.test(v))
}

export function configRecordOf(entries: TeamStartConfig | undefined): Record<string, string> | undefined {
  if (!entries?.length) return undefined
  return Object.fromEntries(entries.map(entry => [entry.configId, entry.value]))
}

export function configEntriesOf(record: Record<string, string> | undefined): TeamStartConfig | undefined {
  if (!record) return undefined
  const entries = Object.entries(record)
    .filter(([id, value]) => Boolean(id && value !== undefined))
    .map(([configId, value]) => ({ configId, value }))
  return entries.length ? entries : undefined
}

/**
 * Resolves a role slot's saved model, config, portable `thinking`, `speed` and `permissionTier` against the live
 * `HostCatalog` and starting device's `scopes`, returning a `MemberPick` ready for `TeamMemberList` or launch.
 */
export function resolveRolePick(
  catalog: HostCatalog,
  remembered: Partial<ComposerChoice> | null,
  role: Pick<TeamRoleSlot, 'harnessId' | 'model' | 'config' | 'thinking' | 'speed' | 'permissionTier'>,
  place: { projectId?: string | undefined; access?: { legacy: boolean; local: boolean } | undefined },
  scopes?: ReadonlySet<DeviceScope>,
): { harnessId: string; pick?: MemberPick | undefined } {
  const ready = autoPickHarnesses(catalog)
  const targetHarness = findHarness(catalog, role.harnessId)
  const harnessId =
    targetHarness && targetHarness.status === 'ready' ? targetHarness.id : (ready[0]?.id ?? targetHarness?.id ?? role.harnessId)
  const harness = findHarness(catalog, harnessId)
  const base = harnessId ? memberChoice(catalog, remembered, harnessId, place) : undefined
  if (!base || !harness) return { harnessId }

  let nextConfig: Record<string, string> = {
    ...base.config,
    ...(harnessId === role.harnessId ? configRecordOf(role.config) : {}),
  }
  let nextModel = harnessId === role.harnessId && role.model ? { ...role.model } : base.model

  // Apply portable thinking preference if no explicit level was already set or when adapting to available levels.
  if (role.thinking) {
    if (harness.capabilities.models.owner === 'latch' && nextModel) {
      const provider = catalog.providers.find(p => p.id === nextModel!.providerId)
      const declared = provider?.modelCapabilities?.[nextModel.model]?.thinking ?? []
      const effort =
        nextModel.effort && declared.includes(nextModel.effort) ? nextModel.effort : closestThinkingValue(role.thinking, declared)
      if (effort) nextModel = { ...nextModel, effort }
    } else {
      const shown = draftConfig(harness, nextConfig)?.config ?? []
      const thoughtOpt = shown.find(opt => opt.category === 'thought_level')
      if (thoughtOpt && !nextConfig[thoughtOpt.id]) {
        const matched = closestThinkingValue(
          role.thinking,
          thoughtOpt.options.filter(item => !item.unavailable).map(item => item.value),
        )
        if (matched) nextConfig = { ...nextConfig, [thoughtOpt.id]: matched }
      }
    }
  }

  // Apply portable speed preference when the Harness offers a speed / model_config option.
  if (role.speed) {
    const shown = draftConfig(harness, nextConfig)?.config ?? []
    const speedOpt = shown.find(opt => opt.category === 'model_config' || /speed/iu.test(opt.id))
    if (speedOpt && !nextConfig[speedOpt.id]) {
      const matched = matchSpeedValue(role.speed, speedOpt)
      if (matched) nextConfig = { ...nextConfig, [speedOpt.id]: matched }
    }
  }

  let pick: MemberPick = {
    ...(nextModel ? { model: nextModel } : {}),
    ...(Object.keys(nextConfig).length ? { config: nextConfig } : {}),
  }

  if (role.permissionTier) {
    const withCurrent = withPick(catalog, base, pick)
    const tiered = applyMemberTier(catalog, withCurrent, pick, role.permissionTier, scopes)
    if (tiered) pick = tiered
  }

  const hasPick = pick.model !== undefined || (pick.config !== undefined && Object.keys(pick.config).length > 0)
  return { harnessId, ...(hasPick ? { pick } : {}) }
}

/** Converts a `TeamPreset` into editable `TeamRow[]` preserving role handles, duties, compute picks, scopes and DAG links. */
export function presetToTeamRows(
  preset: Pick<TeamPreset, 'roles'>,
  catalog: HostCatalog,
  remembered: Partial<ComposerChoice> | null,
  place: { projectId?: string | undefined; access?: { legacy: boolean; local: boolean } | undefined },
  scopes?: ReadonlySet<DeviceScope>,
): TeamRow[] {
  const rowIdsByRoleId = new Map<string, string>()
  const preliminary = preset.roles.map(role => {
    const rowId = `role-${role.id}-${newRequestId()}`
    rowIdsByRoleId.set(role.id, rowId)
    const resolved = resolveRolePick(catalog, remembered, role, place, scopes)
    return {
      role,
      row: {
        id: rowId,
        text: '',
        harnessId: resolved.harnessId,
        name: role.name,
        roleId: role.id,
        ...(role.duty ? { roleDuty: role.duty } : {}),
        ...(role.customAgentId ? { customAgentId: role.customAgentId } : {}),
        ...(role.thinking ? { thinking: role.thinking } : {}),
        ...(role.speed ? { speed: role.speed } : {}),
        ...(role.permissionTier ? { permissionTier: role.permissionTier } : {}),
        ...(role.owns?.length ? { owns: role.owns.join(' ') } : {}),
        ...(resolved.pick ? { pick: resolved.pick } : {}),
      } satisfies TeamRow,
    }
  })
  return preliminary.map(({ role, row }) => {
    const after = (role.after ?? []).flatMap(depId => {
      const targetRowId = rowIdsByRoleId.get(depId)
      return targetRowId && targetRowId !== row.id ? [targetRowId] : []
    })
    return after.length ? { ...row, after } : row
  })
}

/** Materialises a `TeamStarterBlueprint` into a draft `TeamPresetCreate` payload using ready Harnesses on this Host. */
export function blueprintToPresetInput(
  blueprint: TeamStarterBlueprint,
  catalog: HostCatalog,
  leadHarnessId?: string,
): Omit<TeamPresetCreate, 'requestId'> {
  const ready = autoPickHarnesses(catalog)
  const chosen: Array<{ harnessId: string }> = []
  const roleIdByKey = new Map<string, string>(
    blueprint.roles.map((role, index) => [role.key, `rol_bp_${blueprint.id}_${index + 1}`.slice(0, 16)]),
  )
  // Generate valid `rol_` + 12 base64url char IDs for blueprint roles so `after` links work before and after saving.
  for (const role of blueprint.roles) {
    const suffix = `${blueprint.id}_${role.key}`
      .replace(/[^A-Za-z0-9_-]/gu, '')
      .padEnd(12, '0')
      .slice(0, 12)
    roleIdByKey.set(role.key, `rol_${suffix}`)
  }
  const roles: TeamPresetRoleInput[] = blueprint.roles.map(role => {
    const harnessId = nextHarness(chosen, ready, leadHarnessId) ?? leadHarnessId ?? ready[0]?.id ?? 'standard'
    chosen.push({ harnessId })
    const after = (role.afterKeys ?? []).flatMap(key => {
      const target = roleIdByKey.get(key)
      return target ? [target] : []
    })
    return {
      id: roleIdByKey.get(role.key)!,
      name: role.name,
      duty: role.duty,
      harnessId,
      thinking: role.thinking,
      speed: role.speed,
      permissionTier: role.permissionTier,
      ...(role.owns?.length ? { owns: role.owns } : {}),
      ...(after.length ? { after } : {}),
    }
  })
  const defaultLead = leadHarnessId ?? ready[0]?.id
  return {
    name: blueprint.name,
    description: blueprint.description,
    splitWay: blueprint.splitWay,
    ...(defaultLead ? { lead: { harnessId: defaultLead, thinking: 'high', speed: 'standard' } } : {}),
    roles,
    maxRunning: blueprint.maxRunning,
    acceptance: blueprint.acceptance,
    ...(blueprint.notesShared ? { notesShared: true } : {}),
  }
}

/**
 * Resolves `TeamRow[]` + the main composer's `goalText` into ready-to-launch `TeamTaskInput[]`.
 * Supports:
 * 1. Explicit per-row instructions typed into individual role cards;
 * 2. `@角色名 ...` directives typed directly in `goalText` (dispatches only addressed roles + any explicitly filled rows);
 * 3. Shared `goalText` broadcast across all active (`!skipped`) preset roles when individual role boxes are left blank.
 */
export function assignedTeamRows(rows: readonly TeamRow[], goalText: string, presetActive: boolean) {
  const roleNames = rows.flatMap(row => (!row.skipped && row.name?.trim() ? [row.name.trim()] : []))
  const parsed = parseRoleDirectives(goalText, roleNames)
  const hasDirectives = parsed.directed.size > 0
  const anyRowTyped = rows.some(row => !row.skipped && Boolean(row.text.trim()))

  const resolvedPromptFor = (row: TeamRow): string | undefined => {
    if (row.skipped) return undefined
    if (row.text.trim()) return row.text.trim()
    const handle = row.name?.trim()
    if (hasDirectives) return handle ? parsed.directed.get(handle) : undefined
    // Broadcast shared goal across active preset roles when no individual row was hand-typed.
    if (presetActive && !anyRowTyped && parsed.sharedGoal) return parsed.sharedGoal
    return undefined
  }

  return rows.flatMap(row => {
    const fallback = row.text.trim() ? undefined : resolvedPromptFor(row)
    const built = taskOf(row, fallback)
    return built ? [{ row, built }] : []
  })
}

export function resolveTeamTasks(
  rows: readonly TeamRow[],
  goalText: string,
  startOf: (row: TeamRow) => Pick<TeamTaskInput, 'model' | 'config' | 'ownModel'> = () => ({}),
  existing: readonly string[] = [],
  presetActive = false,
): TeamTaskInput[] | undefined {
  const candidates = assignedTeamRows(rows, goalText, presetActive)
  if (!candidates.length || candidates.length > TEAM_LIMITS.members) return undefined
  if (rows.some(rowTooLong) || candidates.some(item => !item.built.harnessId)) return undefined
  const keptRows = candidates.map(item => item.row)
  return candidates.map(({ row, built }) => {
    const after = [...(afterOf(row, keptRows) ?? []), ...(row.after ?? []).filter(id => existing.includes(id))]
    return {
      ...built,
      ...(after.length ? { after } : {}),
      ...startOf(row),
    }
  })
}

/**
 * Matches proposed `WorkProposal` entries against a `TeamPreset`'s role slots (by exact or normalized `@角色名`),
 * automatically binding each matched entry's Harness, compute pick, roleDuty, default scope, and fallback DAG dependencies.
 */
export function applyPresetToProposalRows(
  rows: readonly TeamRow[],
  preset: Pick<TeamPreset, 'roles'>,
  catalog: HostCatalog,
  remembered: Partial<ComposerChoice> | null,
  place: { projectId?: string | undefined; access?: { legacy: boolean; local: boolean } | undefined },
  scopes?: ReadonlySet<DeviceScope>,
): TeamRow[] {
  const norm = (value: string | undefined) => (value ?? '').replace(/^@+/u, '').trim().toLocaleLowerCase()
  const roleByName = new Map(preset.roles.map(role => [norm(role.name), role]))
  const matched = rows.map(row => {
    const role = roleByName.get(norm(row.name))
    if (!role) return { row, role: undefined }
    const resolved = resolveRolePick(catalog, remembered, role, place, scopes)
    return {
      role,
      row: {
        ...row,
        name: role.name,
        roleId: role.id,
        harnessId: resolved.harnessId,
        ...(role.duty ? { roleDuty: role.duty } : {}),
        ...(role.customAgentId ? { customAgentId: role.customAgentId } : {}),
        ...(role.thinking ? { thinking: role.thinking } : {}),
        ...(role.speed ? { speed: role.speed } : {}),
        ...(role.permissionTier ? { permissionTier: role.permissionTier } : {}),
        ...(!row.owns?.trim() && role.owns?.length ? { owns: role.owns.join(' ') } : {}),
        ...(resolved.pick ? { pick: resolved.pick } : {}),
      } satisfies TeamRow,
    }
  })
  const rowIdByRoleId = new Map<string, string>()
  for (const item of matched) {
    if (item.role && !rowIdByRoleId.has(item.role.id)) rowIdByRoleId.set(item.role.id, item.row.id)
  }
  return matched.map(({ row, role }) => {
    if (row.after?.length || !role?.after?.length) return row
    const after = role.after.flatMap(depRoleId => {
      const depRowId = rowIdByRoleId.get(depRoleId)
      return depRowId && depRowId !== row.id ? [depRowId] : []
    })
    return after.length ? { ...row, after } : row
  })
}

/** Extracts a `TeamPresetCreate` draft from the current `TeamRow[]` editor state (or a running `TeamSummary`). */
export function rowsToPresetInput(
  rows: readonly TeamRow[],
  catalog: HostCatalog,
  remembered: Partial<ComposerChoice> | null,
  place: { projectId?: string | undefined; access?: { legacy: boolean; local: boolean } | undefined },
  options: {
    name: string
    description?: string | undefined
    splitWay: 'agent' | 'manual'
    leadHarnessId?: string | undefined
    acceptance?: string | undefined
    maxRunning?: number | undefined
    notesShared?: boolean | undefined
  },
): Omit<TeamPresetCreate, 'requestId'> {
  const roleIds = rows.map((row, index) =>
    row.roleId && /^rol_[A-Za-z0-9_-]{12}$/u.test(row.roleId) ? row.roleId : `rol_saved_${String(index + 1).padStart(6, '0')}`,
  )
  const roleIdByRowId = new Map(rows.map((row, index) => [row.id, roleIds[index]!]))
  const usedNames = new Set<string>()
  const roles: TeamPresetRoleInput[] = rows.slice(0, TEAM_PRESET_LIMITS.roles).map((row, index) => {
    const rawBase =
      row.name?.replace(/^@+/u, '').trim()
      || row.text
        .trim()
        .split(/[\s\n：:，,]/u, 1)[0]
        ?.slice(0, 8)
      || `角色${index + 1}`
    const cleanBase = rawBase.replace(/\s+/gu, '').slice(0, TEAM_PRESET_LIMITS.roleNameChars - 2) || `角色${index + 1}`
    let handle = cleanBase
    let suffix = 2
    while (usedNames.has(handle)) {
      handle = `${cleanBase}${suffix}`
      suffix++
    }
    usedNames.add(handle)
    const baseChoice = row.harnessId ? memberChoice(catalog, remembered, row.harnessId, place) : undefined
    const started = memberStart(catalog, baseChoice && withPick(catalog, baseChoice, row.pick))
    const owns = ownsOf(row.owns)
    const after = (row.after ?? []).flatMap(depRowId => {
      const mapped = roleIdByRowId.get(depRowId)
      return mapped && mapped !== roleIds[index] ? [mapped] : []
    })
    const duty = row.roleDuty?.trim() || undefined
    return {
      id: roleIds[index]!,
      name: handle,
      ...(duty ? { duty } : {}),
      ...(row.customAgentId ? { customAgentId: row.customAgentId } : {}),
      harnessId: row.harnessId || options.leadHarnessId || 'standard',
      ...(started.model ? { model: started.model } : {}),
      ...(started.config?.length ? { config: started.config } : {}),
      ...(started.ownModel ? { ownModel: true as const } : {}),
      ...(row.thinking ? { thinking: row.thinking } : {}),
      ...(row.speed ? { speed: row.speed } : {}),
      ...(row.permissionTier ? { permissionTier: row.permissionTier } : {}),
      ...(owns.length ? { owns } : {}),
      ...(after.length ? { after } : {}),
    }
  })
  return {
    name: options.name.trim(),
    ...(options.description?.trim() ? { description: options.description.trim() } : {}),
    splitWay: options.splitWay,
    ...(options.leadHarnessId ? { lead: { harnessId: options.leadHarnessId } } : {}),
    roles,
    ...(options.maxRunning ? { maxRunning: options.maxRunning } : {}),
    ...(options.acceptance?.trim() ? { acceptance: options.acceptance.trim() } : {}),
    ...(options.notesShared ? { notesShared: true } : {}),
  }
}

/** Extracts a `TeamPresetCreate` draft from a live or completed `TeamSummary` card (`⋯ › 存为团队编制…`). */
export function teamSummaryToPresetInput(
  team: TeamSummary,
  name: string,
  description?: string,
  leadHarnessId?: string,
): Omit<TeamPresetCreate, 'requestId'> {
  const roleIds = team.members.map((member, index) =>
    member.roleId && /^rol_[A-Za-z0-9_-]{12}$/u.test(member.roleId) ? member.roleId : `rol_from_${String(index + 1).padStart(7, '0')}`,
  )
  const roleIdByItemId = new Map(team.members.map((member, index) => [member.itemId, roleIds[index]!]))
  const usedNames = new Set<string>()
  const roles: TeamPresetRoleInput[] = team.members.slice(0, TEAM_PRESET_LIMITS.roles).map((member, index) => {
    const clean = (member.name || `角色${index + 1}`).replace(/^@+/u, '').replace(/\s+/gu, '').slice(0, 14) || `角色${index + 1}`
    let handle = clean
    let suffix = 2
    while (usedNames.has(handle)) {
      handle = `${clean}${suffix}`
      suffix++
    }
    usedNames.add(handle)
    const after = (member.after ?? []).flatMap(itemId => {
      const target = roleIdByItemId.get(itemId)
      return target && target !== roleIds[index] ? [target] : []
    })
    return {
      id: roleIds[index]!,
      name: handle,
      harnessId: member.harnessId,
      ...(member.mode ? { config: [{ configId: '~mode', value: member.mode }] } : {}),
      ...(member.owns?.length ? { owns: [...member.owns] } : {}),
      ...(after.length ? { after } : {}),
    }
  })
  return {
    name: name.trim(),
    ...(description?.trim() ? { description: description.trim() } : {}),
    splitWay: 'agent',
    ...(leadHarnessId ? { lead: { harnessId: leadHarnessId } } : {}),
    roles,
    ...(team.maxRunning ? { maxRunning: team.maxRunning } : {}),
    ...(team.acceptance?.trim() ? { acceptance: team.acceptance.trim() } : {}),
    ...(team.notesShared ? { notesShared: true } : {}),
  }
}

/** Populates a role slot from one of `我的 Agent` (`CustomAgentSummary`). */
export function bindPersonalAgentToRole(
  agent: CustomAgentSummary,
): Pick<TeamRoleSlot, 'customAgentId' | 'harnessId' | 'model' | 'config'> & { suggestedDuty?: string } {
  const config = configEntriesOf(agent.engineOptions)
  return {
    customAgentId: agent.id,
    harnessId: agent.harnessId,
    ...(agent.model ? { model: { ...agent.model } } : {}),
    ...(config ? { config } : {}),
    ...(agent.description?.trim() ? { suggestedDuty: agent.description.trim() } : {}),
  }
}

const presetStorageKey = (deviceId: string) => `latch.activeTeamPreset.${deviceId}`

/** Remembers the active Team Preset ID for this device (`undefined` means ad-hoc temporary team). */
export function useRememberedTeamPreset(
  deviceId: string,
  presets: readonly TeamPreset[] | undefined,
): [string | undefined, (presetId: string | undefined) => void] {
  const [selectedId, setSelectedId] = useState<string | undefined>(() => {
    const saved = storageGet(presetStorageKey(deviceId))?.trim()
    return saved || undefined
  })
  useEffect(() => {
    const saved = storageGet(presetStorageKey(deviceId))?.trim()
    setSelectedId(saved || undefined)
  }, [deviceId])
  const validId = selectedId && presets?.some(item => item.id === selectedId) ? selectedId : undefined
  const choose = useCallback(
    (next: string | undefined) => {
      storageSet(presetStorageKey(deviceId), next ?? '')
      setSelectedId(next)
    },
    [deviceId],
  )
  return [validId, choose]
}

export type PresetWriteState =
  | { state: 'idle' }
  | { state: 'saving' }
  | { state: 'unknown'; reason: string }
  | { state: 'error'; reason: string }

/** Idempotent write controller for creating, updating, and deleting `TeamPreset`s, preserving `requestId` on unknown outcomes. */
export function useTeamPresetWrites(refresh: () => void | Promise<void>) {
  const api = useApi()
  const [status, setStatus] = useState<PresetWriteState>({ state: 'idle' })
  const pendingRef = useRef<{ path: string; method: 'POST' | 'PATCH' | 'DELETE'; body: object } | null>(null)
  const flying = useRef(false)

  const send = useCallback(
    async <T>(path: string, method: 'POST' | 'PATCH' | 'DELETE', buildBody: (requestId: string) => object): Promise<T | undefined> => {
      if (flying.current) return undefined
      const request =
        pendingRef.current && pendingRef.current.path === path && pendingRef.current.method === method
          ? pendingRef.current
          : { path, method, body: buildBody(newRequestId()) }
      pendingRef.current = request
      flying.current = true
      setStatus({ state: 'saving' })
      try {
        const result = await api<T>(request.path, { method: request.method, body: request.body })
        pendingRef.current = null
        await Promise.resolve(refresh()).catch(() => {})
        setStatus({ state: 'idle' })
        return result
      } catch (cause) {
        const unknown = unconfirmedReason(cause)
        if (unknown !== null) {
          setStatus({ state: 'unknown', reason: unknown })
          return undefined
        }
        pendingRef.current = null
        setStatus({ state: 'error', reason: errorMessage(cause) })
        return undefined
      } finally {
        flying.current = false
      }
    },
    [api, refresh],
  )

  const create = useCallback(
    async (input: Omit<TeamPresetCreate, 'requestId'>): Promise<TeamPreset | undefined> => {
      const answer = await send<TeamPresetAnswer>('team-presets', 'POST', requestId => ({ requestId, ...input }))
      return answer?.preset
    },
    [send],
  )

  const patch = useCallback(
    async (id: string, input: Omit<TeamPresetPatch, 'requestId'>): Promise<TeamPreset | undefined> => {
      const answer = await send<TeamPresetAnswer>(`team-presets/${encodeURIComponent(id)}`, 'PATCH', requestId => ({
        requestId,
        ...input,
      }))
      return answer?.preset
    },
    [send],
  )

  const remove = useCallback(
    async (id: string): Promise<boolean> => {
      const answer = await send<{ id: string }>(`team-presets/${encodeURIComponent(id)}`, 'DELETE', requestId => ({ requestId }))
      return answer !== undefined
    },
    [send],
  )

  const retry = useCallback(async (): Promise<unknown> => {
    const held = pendingRef.current
    if (!held) return undefined
    return send(held.path, held.method, () => held.body)
  }, [send])

  const abandon = useCallback(() => {
    if (flying.current) return
    pendingRef.current = null
    setStatus({ state: 'idle' })
  }, [])

  const clearError = useCallback(() => {
    if (status.state === 'error') setStatus({ state: 'idle' })
  }, [status.state])

  return { status, create, patch, remove, retry, abandon, clearError }
}

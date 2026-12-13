import { z } from 'zod'
import {
  BUILTIN_MODES,
  TEAM_PRESET_ID,
  TEAM_PRESET_LIMITS,
  TEAM_ROLE_SPEEDS,
  TEAM_ROLE_THINKING,
  type HostFeatures,
  type TeamPresetAnswer,
  type TeamPresetList,
} from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { json, jsonBody } from '../http-util.ts'
import type { TeamPresetStore } from '../team-presets.ts'
import { CONFIG_BODY_LIMIT, type RouteContext, type RouteModule } from './registry.ts'

export interface TeamPresetRouteDeps {
  store: () => TeamPresetStore
  changed: () => void
}

const requestId = z.string().regex(/^[A-Za-z0-9_-]{8,128}$/u)
const startConfigInput = z
  .array(z.strictObject({ configId: z.string().min(1).max(128), value: z.string().max(1024) }))
  .max(16)
  .optional()
const modelInput = z
  .strictObject({
    providerId: z.string().min(1).max(64),
    model: z.string().min(1).max(200),
    effort: z.string().min(1).max(32).optional(),
  })
  .optional()

const leadInput = z.strictObject({
  customAgentId: z.string().min(1).max(128).optional(),
  harnessId: z.string().min(1).max(64),
  model: modelInput,
  config: startConfigInput,
  ownModel: z.literal(true).optional(),
  thinking: z.enum(TEAM_ROLE_THINKING).optional(),
  speed: z.enum(TEAM_ROLE_SPEEDS).optional(),
  permissionTier: z.enum(BUILTIN_MODES).optional(),
})

const roleInput = z.strictObject({
  id: z.string().min(1).max(64).optional(),
  name: z.string().min(1).max(64),
  duty: z
    .string()
    .max(TEAM_PRESET_LIMITS.dutyChars * 2)
    .optional(),
  customAgentId: z.string().min(1).max(128).optional(),
  harnessId: z.string().min(1).max(64),
  model: modelInput,
  config: startConfigInput,
  ownModel: z.literal(true).optional(),
  thinking: z.enum(TEAM_ROLE_THINKING).optional(),
  speed: z.enum(TEAM_ROLE_SPEEDS).optional(),
  permissionTier: z.enum(BUILTIN_MODES).optional(),
  owns: z
    .array(z.string().max(TEAM_PRESET_LIMITS.ownsChars * 2))
    .max(TEAM_PRESET_LIMITS.ownsPaths)
    .optional(),
  after: z.array(z.string().min(1).max(64)).max(TEAM_PRESET_LIMITS.roles).optional(),
})

const createBody = z.strictObject({
  requestId,
  name: z.string().min(1).max(200),
  description: z.string().max(800).optional(),
  splitWay: z.enum(['agent', 'manual']),
  lead: leadInput.optional(),
  roles: z.array(roleInput).min(1).max(TEAM_PRESET_LIMITS.roles),
  maxRunning: z.number().int().min(1).max(TEAM_PRESET_LIMITS.roles).optional(),
  acceptance: z
    .string()
    .max(TEAM_PRESET_LIMITS.acceptanceChars * 2)
    .optional(),
  notesShared: z.boolean().optional(),
})

const patchBody = z.strictObject({
  requestId,
  baseRevision: z.number().int().min(1),
  name: z.string().min(1).max(200).optional(),
  description: z.string().max(800).nullable().optional(),
  splitWay: z.enum(['agent', 'manual']).optional(),
  lead: leadInput.nullable().optional(),
  roles: z.array(roleInput).min(1).max(TEAM_PRESET_LIMITS.roles).optional(),
  maxRunning: z.number().int().min(1).max(TEAM_PRESET_LIMITS.roles).nullable().optional(),
  acceptance: z
    .string()
    .max(TEAM_PRESET_LIMITS.acceptanceChars * 2)
    .nullable()
    .optional(),
  notesShared: z.boolean().optional(),
})

const deleteBody = z.strictObject({ requestId })
const ONE = /^\/link\/api\/team-presets\/(tpr_[A-Za-z0-9_-]{22})$/u

export function createTeamPresetRoutes(context: RouteContext, deps: TeamPresetRouteDeps): RouteModule {
  return {
    features: () => ({ teamPresets: true }) satisfies HostFeatures,
    async route({ req, res, caller, path, method }) {
      if (path !== '/link/api/team-presets' && !path.startsWith('/link/api/team-presets/')) return false
      context.requireScope(caller, 'view')
      const store = deps.store()
      if (path === '/link/api/team-presets' && method === 'GET') {
        json(res, { presets: store.list() } satisfies TeamPresetList)
        return true
      }

      context.requireScope(caller, 'run')
      const deviceId = caller.device.id
      if (path === '/link/api/team-presets' && method === 'POST') {
        context.limits.classC.take(deviceId)
        const parsed = createBody.parse(await jsonBody(req, CONFIG_BODY_LIMIT))
        context.recheck(caller, 'run')
        const result = await store.create(deviceId, parsed, async preset => {
          context.recheck(caller, 'run')
          try {
            await context.audited({
              action: 'team.preset.saved',
              actor: context.actorOf(caller),
              target: preset.id,
              detail: { presetId: preset.id, roles: preset.roles.length, created: true },
            })
          } catch {
            throw new AppError(503, 'audit-unavailable', '审计记录暂时无法保存，团队编制没有写入，请重试。')
          }
        })
        if (!result.replayed) deps.changed()
        context.recheck(caller, 'view')
        json(res, { preset: result.preset } satisfies TeamPresetAnswer, result.replayed ? 200 : 201)
        return true
      }

      const match = ONE.exec(path)
      if (!match) throw new AppError(404, 'not-found', '接口不存在。')
      const id = match[1]!
      if (!TEAM_PRESET_ID.test(id)) throw new AppError(404, 'not-found', '接口不存在。')

      if (method === 'PATCH') {
        context.limits.classC.take(deviceId)
        const parsed = patchBody.parse(await jsonBody(req, CONFIG_BODY_LIMIT))
        context.recheck(caller, 'run')
        const result = await store.patch(deviceId, id, parsed, async preset => {
          context.recheck(caller, 'run')
          try {
            await context.audited({
              action: 'team.preset.saved',
              actor: context.actorOf(caller),
              target: preset.id,
              detail: { presetId: preset.id, roles: preset.roles.length, created: false },
            })
          } catch {
            throw new AppError(503, 'audit-unavailable', '审计记录暂时无法保存，团队编制没有写入，请重试。')
          }
        })
        if (!result.replayed) deps.changed()
        context.recheck(caller, 'view')
        json(res, { preset: result.preset } satisfies TeamPresetAnswer)
        return true
      }

      if (method === 'DELETE') {
        context.limits.classC.take(deviceId)
        const parsed = deleteBody.parse(await jsonBody(req, CONFIG_BODY_LIMIT))
        context.recheck(caller, 'run')
        const result = await store.remove(deviceId, id, parsed.requestId, () => {
          context.recheck(caller, 'run')
        })
        let audited = true
        if (result.removed) {
          deps.changed()
          try {
            await context.audited({
              action: 'team.preset.deleted',
              actor: context.actorOf(caller),
              target: id,
              detail: { presetId: id },
            })
          } catch {
            audited = false
          }
        }
        context.recheck(caller, 'view')
        if (!audited) res.setHeader('x-latch-audit', 'failed')
        json(res, { id })
        return true
      }

      throw new AppError(404, 'not-found', '接口不存在。')
    },
  }
}

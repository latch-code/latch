import { AppError } from '@latch-code/sdk'
import { sha256Hex } from '@latch-code/core/node-kit'
import { setupMatches, setupOwner, type SetupGrant, type SetupInspection } from '../project-setup.ts'
import type { ProjectGovernanceDetail } from '@latch-code/protocol'
import { json, jsonBody } from '../http-util.ts'
import { coordinatorChanged, coordinatorScope } from '../project-coordinators.ts'
import { governanceWrite, type ProjectGovernance } from '../project-governance.ts'
import { type DeviceCaller, type RouteContext, type RouteModule } from './registry.ts'

export interface GovernanceDeps {
  store: ProjectGovernance
  exists: (id: string) => boolean
  agent: (id: string) => void
  requireDesktop: (caller: DeviceCaller) => void
  pauseSetup: (projectId: string, grant: SetupGrant) => Promise<void>
  inspect: (projectId: string) => Promise<SetupInspection>
  rework: (projectId: string) => ProjectGovernanceDetail['rework']
  patrols: (projectId: string) => ProjectGovernanceDetail['patrols']
  propose: (
    source: { projectId: string; sourceId: string; title: string; text: string },
    check: () => void,
    audit: () => Promise<void>,
  ) => Promise<void>
  changed: () => void
}

/** No one gets project spending, patrol metadata or the skill catalogue via a less privileged body window. */
export function createGovernanceRoutes(context: RouteContext, deps: GovernanceDeps): RouteModule {
  const guard = (caller: DeviceCaller, projectId: string, writing: boolean) => {
    context.recheck(caller, 'view')
    if (writing) context.recheck(caller, 'run')
    if (context.devices.get(caller.device.id)?.dataScope !== 'all') throw coordinatorScope()
    if (projectId === 'default' || !deps.exists(projectId)) throw new AppError(404, 'workspace-unavailable', '找不到这个项目，请重新选择。')
  }
  return {
    features: caller => (caller.device?.dataScope === 'all' ? { projectGovernance: true } : {}),
    async route({ path, caller, req, res, method }) {
      const matched = /^\/link\/api\/workspaces\/([a-z0-9][a-z0-9_-]{0,63})\/governance(\/approve-hook)?$/u.exec(path)
      if (!matched) return false
      context.requireScope(caller, 'view')
      const projectId = matched[1]!
      const ownerHash = () => setupOwner(caller.device.id, context.devices.replyEpoch(caller.device.id))
      const originalOwner = ownerHash()
      const approving = !!matched[2]
      const opening = caller.nativeOpening?.windowHash
      const check = () => {
        guard(caller, projectId, method !== 'GET')
        if (caller.nativeOpening?.windowHash !== opening) throw coordinatorScope()
        if (approving) {
          context.requireLocal(caller)
          deps.requireDesktop(caller)
          context.recheck(caller, 'admin')
          context.recheck(caller, 'approve:elevated')
          if (ownerHash() !== originalOwner || !context.devices.standsBehind(caller.device.id)) throw coordinatorScope()
        }
      }
      check()
      await deps.store.recover()
      check()
      if (method === 'GET' && !approving) {
        const previous = deps.store.setup(projectId)
        const candidate = await deps.inspect(projectId)
        check()
        if (previous && !setupMatches(previous, candidate, previous.ownerHash)) await deps.pauseSetup(projectId, previous)
        const grant = deps.store.setup(projectId)
        const setupState = grant
          ? setupMatches(grant, candidate, ownerHash())
            ? 'enabled'
            : 'changed'
          : deps.store.setupPaused(projectId)
            ? 'changed'
            : undefined
        const setup = candidate && 'sha256' in candidate ? { sha256: candidate.sha256, commit: candidate.commit } : candidate
        check()
        const rework = deps.rework(projectId)
        json(res, {
          ...deps.store.detail(projectId, deps.patrols(projectId)),
          ...(setup ? { setup } : {}),
          ...(setupState ? { setupState } : {}),
          ...(rework ? { rework } : {}),
        })
        return true
      }
      if (method !== 'POST') throw new AppError(405, 'method-not-allowed', '不支持这个方法。')
      context.requireScope(caller, 'run')
      context.limits.classC.take(caller.device.id)
      const input = governanceWrite.parse(await jsonBody(req, 4096))
      if (approving !== (input.operation === 'approve-hook')) throw new AppError(400, 'invalid-input', '请使用本机工作树脚本授权入口。')
      check()
      const agentId = 'agentId' in input ? input.agentId : undefined
      const actor = context.actorOf(caller)
      const recorded = await context.serial(caller, 'run', () =>
        deps.store.change(projectId, input, {
          deviceId: caller.device.id,
          check,
          async approve() {
            check()
            const source = await deps.inspect(projectId)
            check()
            if (
              input.operation !== 'approve-hook'
              || !source
              || !('sha256' in source)
              || source.sha256 !== input.sha256
              || source.commit !== input.commit
            )
              throw coordinatorChanged()
            const params = { projectId, ...source, ownerHash: originalOwner, requestId: input.requestId, baseRevision: input.baseRevision }
            await context.confirm(
              req,
              caller,
              'project.setup.apply',
              params,
              { form: 'project.setup.apply', slots: { project: projectId, hash: source.sha256.slice(0, 12) } },
              [
                { label: '项目', value: projectId },
                { label: '命令', value: '/bin/sh · latch-worktree-setup.sh' },
                { label: '脚本 SHA-256', value: source.sha256 },
                { label: '基线提交', value: source.commit },
              ],
              [
                '此后从本机设备为团队新建匹配基线的工作树时会自动执行。脚本以你的系统身份运行，可读写本机文件和访问网络。仅授权你已审阅且信任的代码。',
              ],
            )
            check()
            const grant = { ...source, ownerHash: originalOwner }
            if (!setupMatches(grant, await deps.inspect(projectId), originalOwner)) throw coordinatorChanged()
            check()
            return grant
          },
          async audit(reduction, revision) {
            if (input.operation === 'approve-hook' || input.operation === 'disable-hook') {
              const seq =
                input.operation === 'approve-hook'
                  ? await context.audited({
                      action: 'project.setup.approved',
                      actor,
                      target: projectId,
                      detail: { projectId, requestHash: input.sha256 },
                    })
                  : await context.audited({ action: 'project.setup.revoked', actor, target: projectId, detail: { projectId } }, true)
              check()
              return seq !== undefined
            }
            if (agentId && input.operation !== 'rollback') deps.agent(agentId)
            const seq = await context.audited(
              {
                action: 'project.governance.changed',
                actor,
                target: projectId,
                detail: {
                  projectId,
                  operation: input.operation,
                  revision,
                  requestHash: sha256Hex(input.requestId),
                  ...(agentId ? { customAgentId: agentId } : {}),
                },
              },
              reduction ? true : undefined,
            )
            check()
            if (agentId && input.operation !== 'rollback') deps.agent(agentId)
            return seq !== undefined
          },
          async propose(id) {
            const find = () => {
              check()
              const patrol = deps.patrols(projectId).find(row => row.id === id)
              if (!patrol) throw coordinatorChanged()
              return patrol
            }
            const source = find()
            // Only the fact and time of a run leave the personal result card. No reply, filenames or private instructions.
            await deps.propose(
              {
                projectId,
                sourceId: id,
                title: source.github ? '核对 GitHub 事件' : source.failed ? '检查未完成的项目巡检' : '核对项目巡检发现',
                text:
                  source.at
                  + (source.github
                    ? ' 的 GitHub 事件已触发值守，请核对后再决定下一步。'
                    : source.failed
                      ? ' 的巡检未能完成，请核对运行情况。'
                      : ' 的巡检有待核对的结果，请检查项目状态。'),
              },
              () => {
                find()
              },
              async () => {
                await context.audited({
                  action: 'project.patrol.proposed',
                  actor,
                  target: projectId,
                  detail: { projectId, requestHash: sha256Hex(id) },
                })
                find()
              },
            )
          },
        }),
      )
      check()
      deps.changed()
      if (!recorded) res.setHeader('x-latch-audit', 'failed')
      json(res, { requestId: input.requestId, ...(!recorded ? { auditMissing: true } : {}) })
      return true
    },
  }
}

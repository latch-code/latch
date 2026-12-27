import { projectSessionEligible, type ChangedFile } from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { json, jsonBody } from '../http-util.ts'
import { codeSessionInspectUnavailable, formatCodeSessionInspection } from '../project-session-lookup.ts'
import { followInput, inspectionInput, sameVersion, sourceChanged, type SessionFollows } from '../session-follows.ts'
import type { WorkItemStore } from '../work-items.ts'
import { CONFIG_BODY_LIMIT, type RouteContext, type RouteModule } from './registry.ts'

export interface FollowDeps {
  store: SessionFollows
  project: (id: string) => string | undefined
  agent: (id: string) => 'allow' | 'suspend' | 'remove'
  item: WorkItemStore['get']
  waiting: (id: string) => string[]
  files: (id: string) => Promise<ChangedFile[] | undefined>
  changed: () => void
}

/** The only background read is a summary + opaque pending IDs. It never fetches a transcript or starts a run. */
export function bindSessionFollows(context: RouteContext, deps: FollowDeps) {
  const { hub, devices, lifecycle } = context
  deps.store.bind({
    access(row) {
      const device = devices.get(row.deviceId)
      if (
        !device
        || !devices.standsBehind(row.deviceId)
        || device.dataScope !== 'all'
        || !device.scopes.includes('run')
        || !device.scopes.includes('view')
        || (devices.prFollowEpoch(row.deviceId) ?? null) !== row.epoch
        || !deps.project(row.projectId)
      )
        return 'remove'
      if (row.cursors.some(c => hub.agentPrivate(c.sessionId) || hub.sessionRecord(c.sessionId)?.archived)) return 'remove'
      if (row.itemId) {
        const item = deps.item(row.itemId)
        if (
          !item
          || (item.projectId && item.projectId !== row.projectId)
          || (row.duration === 'task' && item.closedAt)
          || row.cursors.some(c => !item.sessionIds.includes(c.sessionId))
        )
          return 'remove'
      }
      return deps.agent(row.agentId)
    },
    async observe(id) {
      if (hub.agentPrivate(id) || !hub.ownerOf(id)) return undefined
      const task = await hub.summary(id).catch(() => undefined)
      if (!task || hub.agentPrivate(id)) return undefined
      return {
        task,
        waiting: [
          ...deps.waiting(id),
          ...hub
            .approvals()
            .filter(a => a.sessionId === id)
            .map(a => a.id),
        ],
      }
    },
    changed: deps.changed,
    failed: () => context.log('会话跟进暂时无法同步，将在下一次状态变化时重试。'),
  })
  lifecycle.on('runSettled', ({ sessionId }) => deps.store.touch(sessionId))
  lifecycle.on('sessionArchived', ({ sessionId }) => deps.store.withdraw(sessionId))
  lifecycle.on('sessionDeleted', ({ sessionId }) => deps.store.withdraw(sessionId))
}

export function createSessionFollowRoutes(context: RouteContext, deps: FollowDeps): RouteModule {
  const { hub, devices } = context
  return {
    features: caller => (caller.device?.dataScope === 'all' && caller.device.scopes.includes('run') ? { sessionFollows: true } : {}),
    async route({ req, res, caller, path, method }) {
      if (method !== 'POST' || (path !== '/link/api/agent-context/inspect' && path !== '/link/api/agent-context/follows')) return false
      context.requireScope(caller, 'view')
      context.requireScope(caller, 'run')
      const deviceId = caller.device.id
      context.limits.classC.take(deviceId)
      const epoch = devices.prFollowEpoch(deviceId) ?? null
      const window = caller.nativeOpening?.windowHash
      const authorize = () => {
        context.recheck(caller, 'view')
        context.recheck(caller, 'run')
        if (
          devices.get(deviceId)?.dataScope !== 'all'
          || (devices.prFollowEpoch(deviceId) ?? null) !== epoch
          || caller.nativeOpening?.windowHash !== window
        )
          throw new AppError(403, 'agent-scope-required', '需要完整数据权限才能查看此 Agent 的会话依据。')
      }
      authorize()
      const raw = await jsonBody(req, CONFIG_BODY_LIMIT)
      authorize()
      if (path === '/link/api/agent-context/inspect') {
        const input = inspectionInput.parse(raw)
        const { agentId, projectId, sessionId, part } = input
        const check = () => {
          authorize()
          const name = deps.project(projectId)
          if (!name || deps.agent(agentId) !== 'allow' || hub.agentPrivate(sessionId) || !hub.ownerOf(sessionId))
            throw codeSessionInspectUnavailable()
          return name
        }
        async function current() {
          check()
          const task = await hub.summary(sessionId).catch(() => undefined)
          check()
          if (!task || !projectSessionEligible(task, projectId)) throw codeSessionInspectUnavailable()
          if (!sameVersion(task, input)) throw sourceChanged()
          return task
        }
        await current()
        await context.audited({
          action: 'agent.session.inspected',
          actor: context.actorOf(caller),
          target: sessionId,
          detail: { customAgentId: agentId, projectId, targetSessionId: sessionId, part },
        })
        check()
        const [detail, files] = await Promise.all([
          part === 'changes' ? undefined : hub.detail(sessionId).catch(() => undefined),
          part === 'recent_turns' ? undefined : deps.files(sessionId).catch(() => undefined),
        ])
        const task = await current()
        const name = check()
        if (part !== 'changes' && (!detail || !projectSessionEligible(detail.summary, projectId))) throw codeSessionInspectUnavailable()
        if (detail && !sameVersion(detail.summary, input)) throw sourceChanged()
        const result = formatCodeSessionInspection({
          task: { ...task, pendingQuestions: deps.waiting(sessionId).length },
          project: { id: projectId, name },
          part,
          ...(detail ? { messages: detail.messages } : {}),
          ...(files ? { files } : {}),
        })
        json(res, { ...result, ...(part !== 'recent_turns' && !files ? { changesUnavailable: true } : {}) })
        return true
      }
      const input = followInput.parse(raw)
      const result = await deps.store.change(input, { deviceId, epoch, authorize }, async row => {
        const written = await context.audited(
          {
            action: 'agent.session.follow',
            actor: context.actorOf(caller),
            target: row.id,
            detail: {
              customAgentId: row.agentId,
              projectId: row.projectId,
              operation: input.op,
              count: row.sessionIds.length,
              events: row.events,
              duration: row.duration,
            },
          },
          input.op === 'start' ? undefined : true,
        )
        return written !== undefined
      })
      authorize()
      if (result.auditMissing) res.setHeader('x-latch-audit', 'failed')
      json(res, result)
      return true
    },
  }
}

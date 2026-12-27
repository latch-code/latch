import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { sha256Hex } from '@latch-code/core/node-kit'
import {
  PROJECT_CONTEXT_LIMITS,
  PROJECT_GOAL,
  PROJECT_MULTILINE,
  SESSION_PROMPT_CHARS,
  readsProjectFiles,
  type ProjectCoordinatorDetail,
  type ProjectCoordinatorInput,
  type ProjectCoordinatorSummary,
  type ProjectRolePreview,
  type TaskDetail,
  type TaskSummary,
} from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { json, jsonBody } from '../http-util.ts'
import type { Handoffs } from '../handoffs.ts'
import { nativeProjectPage, projectMessages, projectRead } from '../project-messages.ts'
import {
  coordinatorAgentId,
  coordinatorChanged,
  coordinatorScope,
  projectDispatchMode,
  projectGoal,
  projectMemories,
  visibleProject,
  type ActiveProject,
  type ProjectCoordinators,
  type ProjectRecord,
  type PendingProjectStart,
} from '../project-coordinators.ts'
import { CONFIG_BODY_LIMIT, type DeviceCaller, type RouteContext, type RouteModule } from './registry.ts'

export interface CoordinatorDeps {
  store: ProjectCoordinators
  projectReplies: Handoffs['projectReplies']
  exists: (id: string) => boolean
  agent: (
    agentId: string,
  ) => Pick<NonNullable<ProjectCoordinatorSummary['coordinator']>, 'name' | 'canDispatch' | 'unavailable'> & { agentRevision?: number }
  harness: (agentId: string) => string
  role: (id: string) => ProjectRolePreview
  available: (id: string) => Promise<void>
  execute: (
    req: IncomingMessage,
    res: ServerResponse,
    caller: DeviceCaller,
    project: ActiveProject,
    input: ProjectCoordinatorInput,
    replay: boolean,
    authorize: () => void,
  ) => Promise<string>
  verifyStart: (pending: PendingProjectStart) => Promise<string | undefined>
  idle: (sessionId: string) => Promise<void>
  decisions: (task: TaskSummary, full: boolean) => Promise<Pick<ProjectCoordinatorDetail, 'questions' | 'approvals'>>
  changed: () => void
}

const PATH = /^\/link\/api\/workspaces\/([a-z0-9][a-z0-9_-]{0,63})\/(coordinator(?:\/(?:messages|retire|role))?|memories)$/u
const write = z.strictObject({ requestId: z.string().uuid(), baseRevision: z.number().int().nonnegative() })
const retire = write.extend({ abandonStart: z.literal(true).optional() })
const update = write
  .extend({
    agentId: coordinatorAgentId.optional(),
    sharePersonalMemory: z.boolean().optional(),
    roleRevision: z.number().int().positive().nullable().optional(),
    dispatchMode: projectDispatchMode.optional(),
    goal: z.string().trim().max(PROJECT_CONTEXT_LIMITS.goal).regex(PROJECT_GOAL).optional(),
  })
  .refine(
    input =>
      (input.goal !== undefined)
      !== (input.agentId !== undefined
        || input.sharePersonalMemory !== undefined
        || input.roleRevision !== undefined
        || input.dispatchMode !== undefined),
  )
const memory = write.extend({
  text: z.string().trim().min(1).max(PROJECT_CONTEXT_LIMITS.memoryChars).regex(PROJECT_MULTILINE),
  outsideMemory: z.literal(true).optional(),
})
const remove = write.extend({ id: z.string().uuid() })
const message = write.extend({
  milestone: z.number().int().positive(),
  prompt: z.string().trim().min(1).max(SESSION_PROMPT_CHARS).regex(PROJECT_MULTILINE),
})
const notFound = () => new AppError(404, 'workspace-unavailable', '找不到这个项目，请重新选择。')

/** A withdrawal must not publish another role, enable personal memory or allow more automatic dispatches. */
function tightensSettings(previous: ProjectRecord['coordinator'], current: ProjectRecord['coordinator']) {
  if (!previous || !current || previous.agentId !== current.agentId) return false
  if (current.sharePersonalMemory && !previous.sharePersonalMemory) return false
  if (current.roleRevision !== undefined && current.roleRevision !== previous.roleRevision) return false
  if (current.dispatchMode !== previous.dispatchMode) return current.dispatchMode === 'always' || previous.dispatchMode === 'defaults'
  return previous.sharePersonalMemory !== current.sharePersonalMemory || previous.roleRevision !== current.roleRevision
}

/** A project conversation never grants general access to an Agent, its configuration or the raw backing session. */
export function createCoordinatorRoutes(context: RouteContext, deps: CoordinatorDeps): RouteModule {
  const { store } = deps
  const scope = (caller: DeviceCaller) => context.devices.get(caller.device.id)?.dataScope
  function check(caller: DeviceCaller, projectId: string, writing: boolean, full = false) {
    context.recheck(caller, 'view')
    if (writing) context.recheck(caller, 'run')
    const range = scope(caller)
    if (!readsProjectFiles(range) || (full && range !== 'all')) throw coordinatorScope()
    if (projectId === 'default' || !deps.exists(projectId)) throw notFound()
    const current = store.get(projectId)
    if (!visibleProject(current, range)) throw coordinatorScope()
    return current
  }

  async function read(caller: DeviceCaller, row: ProjectRecord, url: string): Promise<ProjectCoordinatorDetail> {
    const params = new URL(url, 'http://latch.invalid').searchParams
    const requested = params.get('milestone')
    const before = params.get('before')
    const historical = requested !== null && requested !== String(row.milestone)
    if (historical) {
      const prior = row.history.find(entry => String(entry.milestone) === requested)
      if (!prior || (prior.sharePersonalMemory && scope(caller) !== 'all')) throw notFound()
      // A historical projection must never inherit the current goal or notes.
      row = {
        projectId: row.projectId,
        revision: row.revision,
        milestone: prior.milestone,
        memories: [],
        history: [],
        coordinator: {
          agentId: prior.agentId,
          sharePersonalMemory: prior.sharePersonalMemory,
          dispatchMode: 'always',
          sessionId: prior.sessionId,
        },
      }
    }
    const offset = params.get('end')
    if (offset !== null && (!before || !/^[1-9][0-9]{0,12}$/u.test(offset))) throw coordinatorChanged()
    let detail: TaskDetail | undefined
    const id = row.coordinator?.sessionId
    const full = scope(caller) === 'all'
    let task: TaskSummary | undefined
    if (id) {
      detail = await context.hub.detail(id)
      const source = detail.summary.projectCoordinatorOf
      if (
        !source
        || source.projectId !== row.projectId
        || source.milestone !== row.milestone
        || source.agentId !== row.coordinator?.agentId
        || !!source.personalMemoryTainted !== row.coordinator.sharePersonalMemory
      )
        throw coordinatorChanged()
      task = detail.summary
    } else if (before !== null) throw coordinatorChanged()
    const goal = projectGoal(row)
    const fields = {
      ...store.summary(row, deps.agent, () => task),
      ...(!before && goal ? { goal } : {}),
      memories: before ? [] : projectMemories(row),
      history: before ? [] : row.history.filter(h => full || !h.sharePersonalMemory),
      ...(task && !historical && !before ? await deps.decisions(task, full) : {}),
    }
    const page = (nativeUnits?: number) =>
      detail && id
        ? projectMessages(detail, before, offset === null ? undefined : Number(offset), nativeUnits, historical ? undefined : task?.runId, {
            session: id,
            replies: deps.projectReplies,
          })
        : { messages: [] }
    return caller.nativeOpening ? nativeProjectPage(fields, page) : { ...fields, ...page() }
  }

  return {
    features: caller => (readsProjectFiles(caller.device?.dataScope) ? { projectCoordinators: true } : {}),
    async route({ req, res, method, path, caller }) {
      const match = PATH.exec(path)
      if (!match) return false
      context.requireScope(caller, 'view')
      const projectId = match[1]
      const resource = match[2]
      await store.recover()
      const initial = check(caller, projectId, method !== 'GET')
      const range = scope(caller)
      if (resource === 'coordinator/role') {
        if (method !== 'GET') return false
        check(caller, projectId, true, true)
        const id = coordinatorAgentId.parse(new URL(req.url ?? '/', 'http://latch.invalid').searchParams.get('agentId'))
        deps.harness(id)
        json(res, deps.role(id))
        return true
      }
      if (method === 'GET' && (resource === 'coordinator' || resource === 'memories')) {
        const window = caller.nativeOpening?.windowHash
        const result =
          resource === 'memories'
            ? { revision: initial.revision, memories: projectMemories(initial) }
            : await read(caller, initial, req.url ?? '/')
        const final = check(caller, projectId, false)
        if (
          scope(caller) !== range
          || window !== caller.nativeOpening?.windowHash
          || final.revision !== initial.revision
          || final.coordinator?.sessionId !== initial.coordinator?.sessionId
        )
          throw coordinatorChanged()
        const query = new URL(req.url ?? '/', 'http://latch.invalid').searchParams
        if ('messages' in result && !query.has('milestone') && !query.has('before')) {
          const current = projectRead(
            result,
            [context.hostId, caller.device.id, range ?? ''],
            query.get('live') === '1' ? req.headers['if-none-match'] : undefined,
          )
          if (current.etag) res.setHeader('etag', current.etag)
          if (current.value) json(res, current.value)
          else {
            res.writeHead(304, { 'cache-control': 'private, no-store' })
            res.end()
          }
        } else json(res, result)
        return true
      }
      context.requireScope(caller, 'run')
      context.limits.classC.take(caller.device.id)
      const body = await jsonBody(req, CONFIG_BODY_LIMIT)
      const deviceId = caller.device.id
      if (resource === 'coordinator/messages' && method === 'POST') {
        const input = message.parse(body)
        const authorize = () => {
          const current = check(caller, projectId, true)
          if (current.milestone !== input.milestone || scope(caller) !== range) throw coordinatorChanged()
        }
        let started = false
        const receipt = await store
          .send(projectId, input, { deviceId, authorize }, deps.harness, async ({ project, replay, first }) => {
            started = first
            await deps.available(projectId)
            authorize()
            await context.audited({
              action: 'project.coordinator.sent',
              actor: context.actorOf(caller),
              target: projectId,
              detail: {
                projectId,
                customAgentId: project.coordinator.agentId,
                milestone: project.milestone,
                requestHash: sha256Hex(input.requestId),
              },
            })
            authorize()
            return deps.execute(req, res, caller, project, input, replay, authorize)
          })
          .catch((error: unknown) => {
            if (started) deps.changed()
            throw error
          })
        deps.changed()
        authorize()
        json(res, receipt)
        return true
      }
      const change =
        resource === 'coordinator' && method === 'PUT'
          ? { kind: 'update' as const, input: update.parse(body) }
          : resource === 'coordinator' && method === 'DELETE'
            ? { kind: 'unbind' as const, input: write.parse(body) }
            : resource === 'coordinator/retire' && method === 'POST'
              ? { kind: 'retire' as const, input: retire.parse(body) }
              : resource === 'memories' && method === 'POST'
                ? { kind: 'memory-add' as const, input: memory.parse(body) }
                : resource === 'memories' && method === 'DELETE'
                  ? { kind: 'memory-remove' as const, input: remove.parse(body) }
                  : undefined
      if (!change) throw new AppError(405, 'method-not-allowed', '不支持这个方法。')
      const full =
        change.kind === 'unbind'
        || (change.kind === 'retire' && !!change.input.abandonStart)
        || (change.kind === 'update' && change.input.goal === undefined)
      const authorize = () => {
        check(caller, projectId, true, full)
        if (scope(caller) !== range) throw coordinatorScope()
      }
      const audited = await store.change(
        projectId,
        change,
        { deviceId, authorize },
        async (operation, row, previous) => {
          const current = row.coordinator
          const replacing = row.milestone !== previous.milestone
          if (replacing && previous.coordinator?.sessionId) await deps.idle(previous.coordinator.sessionId)
          const reduction =
            operation === 'unbind'
            || operation === 'memory-remove'
            || (operation === 'settings' && tightensSettings(previous.coordinator, current))
          if (!reduction && current && (operation === 'bind' || operation === 'settings')) {
            deps.harness(current.agentId)
            await deps.available(projectId)
            if (
              change.kind === 'update'
              && change.input.roleRevision != null
              && deps.role(current.agentId).revision !== change.input.roleRevision
            )
              throw coordinatorChanged()
          }
          authorize()
          const sequence = await context.audited(
            {
              action: 'project.coordinator.changed',
              actor: context.actorOf(caller),
              target: projectId,
              detail: {
                projectId,
                operation,
                milestone: row.milestone,
                revision: row.revision,
                ...(current ? { customAgentId: current.agentId, dispatchMode: current.dispatchMode } : {}),
                ...(current?.roleRevision ? { roleRevision: current.roleRevision } : {}),
                sharePersonalMemory: current?.sharePersonalMemory ?? false,
              },
            },
            reduction ? true : undefined,
          )
          return sequence !== undefined
        },
        deps.verifyStart,
      )
      deps.changed()
      authorize()
      if (!audited) res.setHeader('x-latch-audit', 'failed')
      json(res, { requestId: change.input.requestId, revision: store.get(projectId).revision, ...(!audited ? { auditMissing: true } : {}) })
      return true
    },
  }
}

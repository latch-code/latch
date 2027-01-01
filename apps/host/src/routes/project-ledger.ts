import type { ServerResponse } from 'node:http'
import { canonicalJson, redactKnownSecrets, sha256Hex } from '@latch-code/core/node-kit'
import {
  readsProjectFiles,
  reviewedReply,
  containsSecret,
  PROJECT_MULTILINE,
  PROJECT_LEDGER_TEXT_LIMIT,
  refusedBeforeAccepting,
  type ProjectLedgerInput,
} from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import type { AgentRoomRecord } from '../agent-rooms.ts'
import { validateRoomAudience } from '../room-collaboration.ts'
import { json, jsonBody } from '../http-util.ts'
import { coordinatorScope, visibleProject, type ProjectCoordinators } from '../project-coordinators.ts'
import { ledgerChanged, ledgerInput, type LedgerEntry, type ProjectLedger, type LedgerReadResult } from '../project-ledger.ts'
import { derivedUuid } from '../teams.ts'
import { CONFIG_BODY_LIMIT, type DeviceCaller, type RouteContext, type RouteModule } from './registry.ts'

export interface LedgerDeps {
  ledger: ProjectLedger
  projects: ProjectCoordinators
  exists: (id: string) => boolean
  target: (projectId: string, itemId: string) => boolean
  agent: (owner: string) => boolean
  room: (roomId: string) => AgentRoomRecord | undefined
  assertSession: (caller: DeviceCaller, id: string) => Promise<void>
  skill: (projectId: string, id: string) => { version: number; rule: string } | undefined
  findLaunch: (projectId: string, proposalId: string, requestId: string, authorize: () => void) => Promise<string | undefined>
  start: (
    caller: DeviceCaller,
    res: ServerResponse,
    projectId: string,
    entry: LedgerEntry,
    requestId: string,
    authorize: () => void,
  ) => Promise<string>
}
const PATH =
  /^\/link\/api\/workspaces\/([a-z0-9][a-z0-9_-]{0,63})\/(ledger|excerpts|proposals|decisions|proposals\/([a-f0-9-]+)\/transition)$/u
export function createLedgerRoutes(context: RouteContext, deps: LedgerDeps) {
  const { ledger } = deps
  const scope = (caller: DeviceCaller) => context.devices.get(caller.device.id)?.dataScope
  function check(caller: DeviceCaller, projectId: string, write: boolean, full: boolean) {
    context.recheck(caller, 'view')
    if (write) context.recheck(caller, 'run')
    const row = deps.projects.get(projectId)
    if (!visibleProject(row, scope(caller)) || (full && scope(caller) !== 'all')) throw coordinatorScope()
    if (projectId === 'default' || !deps.exists(projectId)) throw ledgerChanged()
    return row
  }
  async function read(projectId: string, p: LedgerEntry, preview = false): Promise<LedgerReadResult> {
    if (!p.sessionId) return {}
    if (preview) {
      const { status } = await context.hub.summary(p.sessionId)
      if (status === 'running' || status === 'waiting-approval') return {}
    }
    const task = await context.hub.detail(p.sessionId)
    if (task.summary.reviewOf?.sourceSessionId !== p.id || task.summary.mode !== 'chat' || task.summary.harnessId !== 'standard')
      throw ledgerChanged()
    if (task.summary.status === 'running' || task.summary.status === 'waiting-approval') return {}
    if (task.summary.workspaceId !== projectId) throw ledgerChanged()
    const reply = reviewedReply(task)
    const result = reply?.text.trim()
    if (
      !result
      || reply?.interrupted
      || task.summary.pendingQuestions
      || task.queue?.length
      || (task.summary.runEnd?.unknownResultCount ?? task.summary.runEnd?.unknownResults?.length ?? 0) > 0
      || !PROJECT_MULTILINE.test(result)
      || containsSecret(result)
      || redactKnownSecrets(result) !== result
    )
      return { failed: true }
    return {
      text:
        result.length <= PROJECT_LEDGER_TEXT_LIMIT
          ? result
          : result.slice(0, PROJECT_LEDGER_TEXT_LIMIT - 2).replace(/[\ud800-\udbff]$/u, '') + '…',
    }
  }
  // There is one launch and one eventual receipt, even across two simultaneous retries from the same device.
  const launching = new Set<string>()
  const unknown = () => new AppError(503, 'agent-write-unknown', '还不能确认核查会话是否已启动。请核对原请求。')
  async function write(caller: DeviceCaller, projectId: string, input: ProjectLedgerInput, res?: ServerResponse) {
    if (input.kind !== 'transition' || input.action !== 'start-readonly') return publish(caller, projectId, input, res)
    const key = sha256Hex(canonicalJson([caller.device.id, input.requestId]))
    const opening = caller.nativeOpening?.windowHash
    const authorizeReceipt = () => {
      check(caller, projectId, true, true)
      if (caller.nativeOpening?.windowHash !== opening) throw coordinatorScope()
    }
    authorizeReceipt()
    if (launching.has(key)) throw unknown()
    launching.add(key)
    try {
      const known = ledger.launchReceipt(projectId, input, caller.device.id)
      if (!known) return await publish(caller, projectId, input, res, authorizeReceipt)
      if (known.pending) {
        const sessionId = await deps.findLaunch(projectId, input.proposalId, derivedUuid(['project-check', key]), authorizeReceipt)
        authorizeReceipt()
        if (!sessionId) throw unknown()
        await ledger.commitSession(projectId, input.proposalId, key, sessionId, authorizeReceipt)
        context.refresh()
      }
      authorizeReceipt()
      if (known.auditMissing) res?.setHeader('x-latch-audit', 'failed')
      return known.receipt
    } finally {
      launching.delete(key)
    }
  }
  async function publish(
    caller: DeviceCaller,
    projectId: string,
    input: ProjectLedgerInput,
    res?: ServerResponse,
    receiptOnly?: () => void,
  ) {
    const range = scope(caller)
    const op = input.kind === 'transition' ? input.action : input.kind
    const opening = caller.nativeOpening?.windowHash
    const full = input.kind !== 'transition' || op === 'assign' || op === 'start-readonly' || op === 'retry'
    let recheckAnswer: (() => void) | undefined
    const authorize = () => {
      const project = check(caller, projectId, true, full)
      recheckAnswer?.()
      if (range !== scope(caller) || opening !== caller.nativeOpening?.windowHash || input.milestone !== project.milestone)
        throw ledgerChanged()
      if (
        'workItemId' in input
        && input.workItemId
        && !deps.target(projectId, input.workItemId)
        && !(input.kind === 'excerpt' && ledger.get(projectId).proposals.some(p => p.id === input.workItemId && p.no))
      )
        throw ledgerChanged()
    }
    const deviceId = caller.device.id
    authorize()
    const outcome = await ledger.write(
      projectId,
      input,
      {
        deviceId,
        authorize,
        audit: async reduction =>
          (await context.audited(
            {
              action: 'project.ledger.changed',
              actor: context.actorOf(caller),
              target: projectId,
              detail: { projectId, operation: op, requestHash: sha256Hex(input.requestId) },
            },
            reduction ? true : undefined,
          )) !== undefined,
      },
      async row => {
        if (input.kind === 'excerpt') {
          await deps.assertSession(caller, input.sessionId)
          authorize()
          const { summary, messages } = await context.hub.detailRows(input.sessionId, { id: input.messageId })
          const msg = messages.find(m => m.id === input.messageId)
          if (
            !msg
            || !['user', 'assistant'].includes(msg.role)
            || msg.interrupted
            || (msg.state && msg.state !== 'completed')
            || summary.roomOf
            || summary.reviewOf
            || summary.projectCoordinatorOf
          )
            throw ledgerChanged()
          return {
            origin: {
              author: msg.role === 'user' ? 'user' : (summary.agent?.customAgentId ?? summary.harnessId),
              at: msg.createdAt ?? msg.completedAt,
            },
          }
        }
        if (input.kind === 'proposal' || input.kind === 'decision') {
          const room = deps.room(input.roomId),
            msg = room?.messages.find(m => m.id === input.messageId)
          if (!room || room.archived || !msg || msg.author.kind === 'system' || (msg.status && msg.status !== 'completed'))
            throw ledgerChanged()
          if (
            input.kind === 'decision'
            && (room.workspaceId !== projectId
              || msg.author.kind !== 'person'
              || (msg.plan?.mode !== 'decision' && msg.plan?.mode !== 'answer')
              || msg.plan.workspaceId !== projectId)
          )
            throw ledgerChanged()
          if (input.kind === 'decision' && msg.plan?.mode === 'answer') {
            // Copy only this saved reply, with its original project and audience, even if the room changes during audit.
            const plan = msg.plan
            recheckAnswer = () => {
              const current = deps.room(input.roomId)
              validateRoomAudience(plan, current)
              const saved = current.messages.find(m => m.id === input.messageId)
              if (!saved?.replyToId || saved.author.kind !== 'person' || saved.plan?.mode !== 'answer' || saved.text !== msg.text)
                throw ledgerChanged()
            }
          }
          return { origin: { author: msg.author.kind === 'person' ? 'user' : msg.author.agentId, at: msg.at, choice: msg.text } }
        }
        const p = row.proposals.find(p => p.id === input.proposalId)
        if (!p) throw ledgerChanged()
        if (input.action === 'retry' && p.state === 'running' && !p.sessionId) {
          if (!p.launchKey || launching.has(p.launchKey)) throw ledgerChanged()
          const sessionId = await deps.findLaunch(projectId, p.id, derivedUuid(['project-check', p.launchKey]), authorize)
          authorize()
          return { origin: { author: 'user' }, result: sessionId ? { recoveredSessionId: sessionId } : { failed: true } }
        }
        if (['assign', 'start-readonly'].includes(input.action) && (!input.owner || !deps.agent(input.owner)))
          throw new AppError(409, 'agent-unavailable', '请选择已配置内置模型的本机同事。')
        if (input.action === 'start-readonly' && input.owner && input.skillVersion !== deps.skill(projectId, input.owner)?.version)
          throw ledgerChanged()
        return { origin: { author: 'user' }, ...(['complete', 'retry'].includes(input.action) ? { result: await read(projectId, p) } : {}) }
      },
    )
    const { receipt: result, auditMissing } = outcome
    if (auditMissing) res?.setHeader('x-latch-audit', 'failed')
    if (input.kind === 'transition' && input.action === 'start-readonly' && res && receiptOnly) {
      const current = ledger.get(projectId).proposals.find(x => x.id === result.id)
      const key = sha256Hex(canonicalJson([deviceId, input.requestId]))
      if (current?.launchKey === key && !current.sessionId) {
        let sessionId: string
        try {
          authorize()
          sessionId = await deps.start(caller, res, projectId, current, derivedUuid(['project-check', key]), authorize)
        } catch (error) {
          if (error instanceof AppError && refusedBeforeAccepting(error.status, error.code)) {
            receiptOnly()
            const session = await deps.findLaunch(projectId, current.id, derivedUuid(['project-check', key]), receiptOnly)
            await ledger.commitSession(projectId, current.id, key, session, receiptOnly)
            context.refresh()
            if (session) return result
          }
          throw error
        }
        await ledger.commitSession(projectId, current.id, key, sessionId, receiptOnly)
      }
    }
    context.refresh()
    if (receiptOnly) receiptOnly()
    else authorize()
    return result
  }
  const routes: RouteModule = {
    features: caller => (readsProjectFiles(caller.device?.dataScope) ? { projectLedger: true } : {}),
    async route({ req, res, method, path, caller }) {
      const match = PATH.exec(path)
      if (!match) return false
      context.requireScope(caller, 'view')
      const [, projectId, resource, proposalId] = match
      const range = scope(caller),
        opening = caller.nativeOpening?.windowHash
      check(caller, projectId, method !== 'GET', false)
      await ledger.recover()
      check(caller, projectId, method !== 'GET', false)
      if (resource === 'ledger' && method === 'GET') {
        context.limits.files.take(caller.device.id)
        const value = await ledger.view(projectId, range === 'all', p => read(projectId, p, true))
        check(caller, projectId, false, false)
        if (scope(caller) !== range || caller.nativeOpening?.windowHash !== opening) throw coordinatorScope()
        json(res, value)
        return true
      }
      if (method !== 'POST' || resource === 'ledger') return false
      context.requireScope(caller, 'run')
      context.limits.classC.take(caller.device.id)
      const input = ledgerInput.parse(await jsonBody(req, CONFIG_BODY_LIMIT))
      if (scope(caller) !== range || caller.nativeOpening?.windowHash !== opening) throw coordinatorScope()
      if (input.kind === 'transition' ? proposalId !== input.proposalId : resource !== input.kind + 's') throw ledgerChanged()
      const response = await write(caller, projectId, input, res)
      json(res, response)
      return true
    },
  }
  return {
    routes,
    checkDecision(caller: DeviceCaller, projectId: string, choice: string, target: { milestone: number; workItemId?: string | undefined }) {
      const project = check(caller, projectId, true, true)
      if (project.milestone !== target.milestone || (target.workItemId && !deps.target(projectId, target.workItemId))) throw ledgerChanged()
      ledger.assertDecision(projectId, choice)
    },
    async decision(caller: DeviceCaller, roomId: string, messageId: string) {
      const room = deps.room(roomId),
        msg = room?.messages.find(m => m.id === messageId)
      const target = msg?.plan?.decisionFor
      if (!room?.workspaceId || !target || msg?.plan?.mode !== 'decision') return
      const projectId = room.workspaceId
      const range = scope(caller),
        opening = caller.nativeOpening?.windowHash
      const accessible = () => {
        const project = check(caller, projectId, true, true)
        if (range !== scope(caller) || opening !== caller.nativeOpening?.windowHash) throw coordinatorScope()
        const latestRoom = deps.room(roomId),
          latestMsg = latestRoom?.messages.find(m => m.id === messageId)
        if (
          !latestRoom
          || latestRoom.archived
          || latestRoom.workspaceId !== projectId
          || !latestMsg
          || latestMsg.author.kind !== 'person'
          || latestMsg.plan?.mode !== 'decision'
          || latestMsg.plan.workspaceId !== projectId
        )
          throw ledgerChanged()
        return project
      }
      // A committed decision remains a valid receipt after a milestone change. Only a new write needs a live target.
      accessible()
      const row = ledger.get(projectId)
      if (row.decisions.some(d => d.source.roomId === roomId && d.source.messageId === messageId)) return
      const authorize = () => {
        const project = accessible()
        if (target.milestone !== project.milestone || (target.workItemId && !deps.target(projectId, target.workItemId)))
          throw ledgerChanged()
      }
      authorize()
      const requestId = derivedUuid(['project-decision', roomId, messageId])
      await ledger.recordRoomDecision(
        projectId,
        {
          roomId,
          messageId,
          milestone: target.milestone,
          workItemId: target.workItemId,
          choice: msg.text,
        },
        {
          deviceId: caller.device.id,
          requestId,
          authorize,
          audit: async () => {
            await context.audited({
              action: 'project.ledger.changed',
              actor: context.actorOf(caller),
              target: projectId,
              detail: { projectId, operation: 'decision', requestHash: sha256Hex(requestId) },
            })
          },
        },
      )
      context.refresh()
      authorize()
    },
  }
}

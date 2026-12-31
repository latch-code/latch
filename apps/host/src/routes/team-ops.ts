import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { AppError } from '@latch-code/sdk'
import {
  canPropose,
  TEAM_CONTINUE_PROMPT,
  TEAM_LIMITS,
  TEAM_PRESET_LIMITS,
  TEAM_ROLE_ID,
  type TaskSummary,
  type TeamMemberState,
} from '@latch-code/protocol'
import { canonicalJson, sha256Hex } from '@latch-code/core/node-kit'
import { errorText, jsonBody, KIB } from '../http-util.ts'
import {
  checkedAfter,
  checkedName,
  derivedUuid,
  keptChoices,
  memberEnded,
  membersAtWork,
  projectMemberRoom,
  modePickOf,
  distinctNames,
  nameOf,
  pastRound,
  queuedPlan,
  roundOf,
  teamMemberBrief,
  teamOpen,
  type TeamMemberRecord,
  type TeamOpReceipt,
  type TeamRecord,
} from '../teams.ts'
import { checkedRoleDuty } from '../team-presets.ts'
import { checkedOwns, checkedPrompt, checkedTitle, HARNESS_ID, ownsInput } from '../work-items.ts'
import type { DeviceCaller, RouteContext } from './registry.ts'
import type { WorkItemRoutes } from './work-items.ts'
import type { TeamRouteDeps } from './teams.ts'
import type { TeamNotes } from './team-notes.ts'
import { actorOf, type TeamQueue } from './team-queue.ts'

export interface TeamOpsEnv {
  context: RouteContext
  deps: TeamRouteDeps
  itemRoutes: Pick<WorkItemRoutes, 'createItem' | 'startItem'>
  exclusive: <T>(work: () => Promise<T>) => Promise<T>
  starting: Set<string>
  published: (team: TeamRecord | undefined, sessionIds?: readonly string[]) => void
  visible: (caller: DeviceCaller, id: string) => TeamRecord
  answer: (res: ServerResponse, caller: DeviceCaller, id: string, status?: number) => void
  advance: (id: string) => Promise<void>
  sweep: () => void
  leadOf: (caller: DeviceCaller, sessionId: string) => Promise<TaskSummary>
  fullData: (caller: DeviceCaller) => boolean
  queue: TeamQueue
  /** Members' notes that concern a member and have not reached it ride on its next turn. */
  notes: Pick<TeamNotes, 'pending'>
}

const BODY_LIMIT = 256 * KIB
const MAX_OP_RECEIPTS = 64
const requestId = z.string().regex(/^[A-Za-z0-9_-]{8,128}$/u)
const ITEM_ID = /^itm_[A-Za-z0-9_-]{22}$/u

const startConfig = z
  .array(z.strictObject({ configId: z.string().min(1).max(128), value: z.string().max(1024) }))
  .max(16)
  .refine(entries => new Set(entries.map(entry => entry.configId)).size === entries.length, '每个设置只能选一次')
  .optional()

const addMembersSchema = z.strictObject({
  requestId,
  tasks: z
    .array(
      z.strictObject({
        title: z.string().max(4 * KIB),
        prompt: z.string().max(TEAM_LIMITS.promptChars * 2),
        harnessId: z.string().regex(HARNESS_ID),
        name: z
          .string()
          .max(4 * KIB)
          .optional(),
        roleId: z.string().regex(TEAM_ROLE_ID).optional(),
        roleDuty: z
          .string()
          .max(TEAM_PRESET_LIMITS.dutyChars * 2)
          .optional(),
        owns: ownsInput,
        // A number: another task of this list, by position; a string: a member the team has.
        after: z
          .array(
            z.union([
              z
                .number()
                .int()
                .min(0)
                .max(TEAM_LIMITS.members - 1),
              z.string().regex(ITEM_ID),
            ]),
          )
          .max(TEAM_LIMITS.members - 1)
          .optional(),
        model: z.unknown().optional(),
        config: startConfig,
        ownModel: z.literal(true).optional(),
      }),
    )
    .min(1)
    .max(TEAM_LIMITS.members),
})

const holdSchema = z.strictObject({ requestId })
const resumeSchema = z.strictObject({
  requestId,
  prompts: z
    .array(
      z.strictObject({
        itemId: z.string().regex(ITEM_ID),
        prompt: z
          .string()
          .max(TEAM_LIMITS.promptChars * 2)
          .optional(),
      }),
    )
    .max(TEAM_LIMITS.members)
    .optional(),
})

const memberActionSchema = z.discriminatedUnion('op', [
  z.strictObject({ requestId, op: z.literal('stop'), when: z.enum(['now', 'after-turn']).optional() }),
  z.strictObject({
    requestId,
    op: z.literal('continue'),
    prompt: z
      .string()
      .max(TEAM_LIMITS.promptChars * 2)
      .optional(),
  }),
  z.strictObject({
    requestId,
    op: z.literal('steer'),
    prompt: z.string().max(TEAM_LIMITS.promptChars * 2),
    delivery: z.enum(['queue', 'steer', 'interrupt']).optional(),
  }),
  z.strictObject({ requestId, op: z.literal('release') }),
  z.strictObject({ requestId, op: z.literal('start-now') }),
])

const conflict = () => new AppError(409, 'request-conflict', '同一个请求标识不能用于不同内容。')
const RELEASED_QUEUED = '你选了不再等它，这个成员没有开始。'
const notQueued = (member: TeamMemberRecord) =>
  new AppError(409, 'team-member-started', `「${member.title}」已经开始或不在排队，请刷新后再试。`)
const unknownMember = () => new AppError(404, 'team-member-not-found', '这个团队里没有这个成员。')
const teamEnded = () => new AppError(409, 'team-ended', '这个团队已经结束了。')

function checkReceipt(team: TeamRecord, deviceId: string, request: string, hash: string): TeamOpReceipt | undefined {
  const found = team.opReceipts?.find(entry => entry.deviceId === deviceId && entry.requestId === request)
  if (found && found.hash !== hash) throw conflict()
  return found
}

export function appendOpReceipt(row: TeamRecord, deviceId: string, request: string, hash: string, at: string): void {
  const existing = row.opReceipts?.find(entry => entry.deviceId === deviceId && entry.requestId === request)
  if (existing) {
    if (existing.hash !== hash) throw conflict()
    return
  }
  const next = [...(row.opReceipts ?? []), { deviceId, requestId: request, hash, at }]
  row.opReceipts = next.slice(-MAX_OP_RECEIPTS)
}

function promptTextOf(raw: string | undefined, fallback?: string): string {
  const source = raw?.trim() ? raw : fallback
  if (!source?.trim()) throw new AppError(400, 'invalid-input', `每个成员的要求要 1–${TEAM_LIMITS.promptChars} 个字符。`)
  let prompt: string
  try {
    prompt = checkedPrompt(source)
  } catch (error) {
    throw error instanceof AppError && error.code === 'item-secret'
      ? error
      : new AppError(400, 'invalid-input', `每个成员的要求要 1–${TEAM_LIMITS.promptChars} 个字符。`)
  }
  if (!prompt || prompt.length > TEAM_LIMITS.promptChars)
    throw new AppError(400, 'invalid-input', `每个成员的要求要 1–${TEAM_LIMITS.promptChars} 个字符。`)
  return prompt
}

export function createTeamOps(env: TeamOpsEnv) {
  const context: RouteContext = env.context
  const { deps, itemRoutes, exclusive, starting, published, visible, answer, advance, sweep, leadOf, fullData, queue, notes } = env
  const { store, items } = deps
  const hub = context.hub

  async function assertMemberSession(caller: DeviceCaller, member: TeamMemberRecord): Promise<string> {
    const sessionId = member.sessionId
    if (!sessionId) throw new AppError(409, 'team-member-unstarted', `「${member.title}」没有开始过，不能继续。`)
    if (hub.agentPrivate(sessionId) && !fullData(caller))
      throw new AppError(403, 'agent-scope-required', 'Agent 含有私有记忆，请先在电脑上允许这台设备使用。')
    if (hub.sessionRecord(sessionId)?.archived) throw new AppError(409, 'team-member-archived', `「${member.title}」的会话已归档或不在了。`)
    const summary = await hub.summary(sessionId).catch(() => undefined)
    if (!summary || summary.archived) throw new AppError(409, 'team-member-archived', `「${member.title}」的会话已归档或不在了。`)
    return sessionId
  }

  /** A queued member is still queued and not being started now. */
  const stillQueued = (member: TeamMemberRecord) => member.state === 'queued' && !queue.waking.has(member.itemId)

  /** 「停下」 on a queued member: it is held, so it is not started when those it waits for are done. */
  async function holdQueued(
    res: ServerResponse,
    caller: DeviceCaller,
    id: string,
    member: TeamMemberRecord,
    request: string,
    hash: string,
  ) {
    const itemId = member.itemId
    if (member.held) return answer(res, caller, id)
    context.recheck(caller, 'run')
    // A narrowing, as any stop: it goes ahead when the audit cannot be written, and the answer says so.
    await context.audited(
      { action: 'team.member.stopped', actor: context.actorOf(caller), target: id, detail: { teamId: id, itemId, afterTurn: false } },
      res,
    )
    const updated = await exclusive(async () => {
      context.recheck(caller, 'run')
      return store.update(id, (row, at) => {
        if (row.state !== 'running') throw teamEnded()
        const target = row.members.find(one => one.itemId === itemId)
        if (!target) throw unknownMember()
        if (!stillQueued(target)) throw notQueued(target)
        target.held = true
        appendOpReceipt(row, caller.device.id, request, hash, at)
      })
    })
    published(updated)
    answer(res, caller, id)
  }

  /**
   * 「现在开始」 and 「改了再开始」 on a queued member: started now as this device, without waiting for anyone, with the
   * handoff of whatever those it waited for left. On record first, then claimed; a refusal leaves it queued and held
   * with why, and is the answer.
   */
  async function startNow(
    req: IncomingMessage,
    res: ServerResponse,
    caller: DeviceCaller,
    id: string,
    member: TeamMemberRecord,
    prompt: string | undefined,
    request: string,
    hash: string,
  ) {
    const itemId = member.itemId
    const startRequestId = derivedUuid(['team-start-now', caller.device.id, id, itemId, request])
    if (!stillQueued(member)) throw notQueued(member)
    context.recheck(caller, 'run')
    try {
      await context.audited({
        action: 'team.member.started',
        actor: context.actorOf(caller),
        target: id,
        detail: { teamId: id, itemId, by: 'person' },
      })
    } catch {
      throw new AppError(503, 'audit-unavailable', '审计记录暂时无法保存，成员没有开始，请重试。')
    }
    const claimed = await exclusive(async () => {
      context.recheck(caller, 'run')
      return store.update(id, row => {
        if (row.state !== 'running') throw teamEnded()
        const target = row.members.find(one => one.itemId === itemId)
        if (!target) throw unknownMember()
        if (!stillQueued(target)) throw notQueued(target)
        const memberProject = (key: string, sessionId?: string, leadSessionId?: string) => {
          const own = sessionId ? hub.projectOf(sessionId) : undefined
          if (own && own !== 'default') return own
          const item = items.get(key)?.projectId
          if (item && item !== 'default') return item
          const lead = leadSessionId ? hub.projectOf(leadSessionId) : undefined
          return lead ?? own ?? item
        }
        const projectId = memberProject(target.itemId, target.sessionId, row.leadSessionId) ?? 'default'
        if (projectMemberRoom(store.list(), projectId, deps.projectLimit?.(projectId), memberProject) <= 0)
          throw new AppError(409, 'team-changed', '当前项目的并行名额已用完，成员仍在排队。')
        target.state = 'starting'
        target.queuedBy = actorOf(caller)
        if (row.automaticMembers?.includes(itemId)) target.startRequest = { deviceId: caller.device.id, requestId: startRequestId }
        if (prompt) target.prompt = prompt
        delete target.held
        delete target.refusal
      })
    })
    published(claimed)
    await queue.begin(id, itemId, caller, {
      by: 'person',
      req,
      res,
      requestId: startRequestId,
      ...(prompt ? { prompt } : {}),
    })
    const done = await exclusive(() => store.update(id, (row, at) => appendOpReceipt(row, caller.device.id, request, hash, at)))
    published(done)
    answer(res, caller, id)
  }

  /** 「不等它」 on a queued member: it ends unstarted, and the round goes on without it. */
  async function releaseQueued(
    res: ServerResponse,
    caller: DeviceCaller,
    id: string,
    member: TeamMemberRecord,
    request: string,
    hash: string,
  ) {
    const itemId = member.itemId
    context.recheck(caller, 'run')
    await context.audited({ action: 'team.member.released', actor: context.actorOf(caller), target: id, detail: { teamId: id, itemId } })
    await exclusive(async () => {
      context.recheck(caller, 'run')
      const updated = await store.update(id, (row, at) => {
        if (row.state !== 'running') throw teamEnded()
        const target = row.members.find(one => one.itemId === itemId)
        if (!target) throw unknownMember()
        if (!stillQueued(target)) throw notQueued(target)
        target.state = 'unstarted'
        target.refusal = RELEASED_QUEUED
        target.endedAt = at
        for (const key of ['held', 'queuedBy', 'start'] as const) delete target[key]
        appendOpReceipt(row, caller.device.id, request, hash, at)
      })
      published(updated)
      await advance(id)
    })
    answer(res, caller, id)
  }

  /**
   * 「这一轮做完再停」: no cancel; the member is marked `stopAfterTurn`, and once its turn ends it is held (in `advance`),
   * so the round waits until the person continues or releases it. One that has already ended is held now.
   */
  async function stopAfterTurn(
    res: ServerResponse,
    caller: DeviceCaller,
    id: string,
    member: TeamMemberRecord,
    request: string,
    hash: string,
  ) {
    const itemId = member.itemId
    if (member.stopAfterTurn || (memberEnded(member) && member.held)) return answer(res, caller, id)
    await assertMemberSession(caller, member)
    context.recheck(caller, 'run')
    // A narrowing, as the stop now: it goes ahead when the audit cannot be written, and the answer says so.
    await context.audited(
      { action: 'team.member.stopped', actor: context.actorOf(caller), target: id, detail: { teamId: id, itemId, afterTurn: true } },
      res,
    )
    const updated = await exclusive(async () => {
      context.recheck(caller, 'run')
      return store.update(id, (row, at) => {
        if (row.state !== 'running') throw teamEnded()
        const target = row.members.find(one => one.itemId === itemId)
        if (!target) throw unknownMember()
        if (memberEnded(target)) target.held = true
        else target.stopAfterTurn = true
        appendOpReceipt(row, caller.device.id, request, hash, at)
      })
    })
    published(updated)
    answer(res, caller, id)
  }

  /** Stops one working member and marks `held: true` so the round waits until the person continues or releases it. */
  async function stopOneMember(
    res: ServerResponse,
    caller: DeviceCaller,
    id: string,
    itemId: string,
    request: string,
    hash: string,
    when: 'now' | 'after-turn',
  ): Promise<void> {
    const current = visible(caller, id)
    if (checkReceipt(current, caller.device.id, request, hash)) return answer(res, caller, id)
    if (current.state !== 'running') throw teamEnded()
    if (starting.has(current.leadSessionId)) throw new AppError(409, 'team-starting', '团队正在开始或派活，稍后再试。')
    const member = current.members.find(one => one.itemId === itemId)
    if (!member) throw unknownMember()
    if (stillQueued(member)) return holdQueued(res, caller, id, member, request, hash)
    if (when === 'after-turn') return stopAfterTurn(res, caller, id, member, request, hash)
    if (memberEnded(member)) {
      if (member.held) return answer(res, caller, id)
      throw new AppError(409, 'team-member-ended', `「${member.title}」已经结束了。`)
    }
    const sessionId = await assertMemberSession(caller, member)
    context.recheck(caller, 'run')
    // Stopping is a narrowing: it goes ahead when the audit cannot be written, and the answer says so.
    await context.audited(
      {
        action: 'team.member.stopped',
        actor: context.actorOf(caller),
        target: id,
        detail: { teamId: id, itemId, afterTurn: false },
      },
      res,
    )
    // Hold before cancelling so another member finishing while this cancel settles cannot hand the round back.
    const heldTeam = await exclusive(async () => {
      context.recheck(caller, 'run')
      return store.update(id, row => {
        if (row.state !== 'running') return false
        const target = row.members.find(one => one.itemId === itemId)
        if (!target) return false
        target.held = true
        delete target.stopAfterTurn
      })
    })
    published(heldTeam)
    const runId = (await hub.summary(sessionId).catch(() => undefined))?.runId
    await deps
      .cancel(caller, sessionId, runId, res)
      .catch(error => context.log(`团队 ${id} 的成员 ${itemId} 没有停下：${errorText(error)}`))
    const settled = await exclusive(async () => {
      const summary = await hub.summary(sessionId).catch(() => undefined)
      const endedState: TeamMemberState =
        summary?.status === 'running' || summary?.status === 'waiting-approval' ? member.state : 'cancelled'
      const updated = await store.update(id, (row, at) => {
        const target = row.members.find(one => one.itemId === itemId)
        if (!target) return false
        target.held = true
        if (endedState === 'cancelled') {
          target.state = 'cancelled'
          target.endedAt = at
        }
        appendOpReceipt(row, caller.device.id, request, hash, at)
      })
      published(updated, [sessionId])
      await advance(id)
      return updated
    })
    void settled
    answer(res, caller, id)
  }

  /** Sends a new turn to an ended (or interrupted) member within the current round and clears `held`. */
  async function continueOneMember(
    res: ServerResponse,
    caller: DeviceCaller,
    id: string,
    itemId: string,
    prompt: string,
    edited: boolean,
    interrupted: boolean,
    request: string,
    hash: string,
  ): Promise<void> {
    const current = visible(caller, id)
    if (checkReceipt(current, caller.device.id, request, hash)) return answer(res, caller, id)
    if (!teamOpen(current) || current.state === 'stopping') throw teamEnded()
    const lead = current.leadSessionId
    if (starting.has(lead)) throw new AppError(409, 'team-starting', '团队正在开始或派活，稍后再试。')
    const member = current.members.find(one => one.itemId === itemId)
    if (!member) throw unknownMember()
    const sessionId = await assertMemberSession(caller, member)
    if (!interrupted) {
      const summary = await hub.summary(sessionId).catch(() => undefined)
      if (
        !memberEnded(member)
        || summary?.status === 'running'
        || summary?.status === 'waiting-approval'
        || deps.questions(sessionId) > 0
        || deps.queued(sessionId) > 0
      )
        throw new AppError(409, 'team-member-busy', `「${member.title}」还在运行或需要你处理，请先停下或改用发话。`)
    }
    context.recheck(caller, 'run')
    await context.audited({
      action: 'team.member.continued',
      actor: context.actorOf(caller),
      target: id,
      detail: { teamId: id, itemId, edited, interrupted },
    })
    starting.add(lead)
    try {
      if (interrupted) {
        const heldFirst = await exclusive(() =>
          store.update(id, row => {
            if (!teamOpen(row) || row.state === 'stopping') return false
            const target = row.members.find(one => one.itemId === itemId)
            if (!target) return false
            target.held = true
          }),
        )
        published(heldFirst)
        const runId = (await hub.summary(sessionId).catch(() => undefined))?.runId
        await deps.cancel(caller, sessionId, runId, res)
      }
      const sendRequestId = derivedUuid(['team-member-continue', caller.device.id, id, itemId, request])
      const leadPrivate = current.private === true || hub.agentPrivate(lead)
      const outside = hub.outsideStartOf(lead)
      const beforeState = structuredClone(store.get(id)?.members.find(one => one.itemId === itemId))
      const prepared = await exclusive(async () => {
        context.recheck(caller, 'run')
        return store.update(id, row => {
          if (!teamOpen(row) || row.state === 'stopping') throw teamEnded()
          const target = row.members.find(one => one.itemId === itemId)
          if (!target) throw unknownMember()
          if (row.state === 'returning') row.state = 'running'
          if (row.round && !row.round.itemIds.includes(itemId)) row.round.itemIds.push(itemId)
          for (const key of [
            'said',
            'result',
            'resultCut',
            'refusal',
            'failureReason',
            'endedAt',
            'held',
            'stopAfterTurn',
            'outOfBounds',
            'stuck',
          ] as const)
            delete target[key]
          target.state = 'starting'
          target.sendRequestId = sendRequestId
          target.prompt = prompt
        })
      })
      published(prepared, [sessionId])
      // Notes that concern it and have not reached it ride on this turn, on the execution side.
      const pending = prepared ? notes.pending(prepared, itemId) : undefined
      try {
        await deps.sendToMember(
          caller,
          sessionId,
          { requestId: sendRequestId, prompt },
          {
            agent: false,
            outside: outside || pending !== undefined,
            withoutPrivateContext: !leadPrivate,
            ...(pending ? { guide: pending.guide } : {}),
          },
        )
        await pending?.done()
      } catch (error) {
        const taken = (await hub.detailRows(sessionId, { requestId: sendRequestId }).catch(() => undefined))?.messages.length
        if (!taken) {
          const restored = await exclusive(() =>
            store.update(id, row => {
              const target = row.members.find(one => one.itemId === itemId)
              if (!target || !beforeState) return false
              for (const key of Object.keys(target)) delete (target as Record<string, unknown>)[key]
              Object.assign(target, beforeState)
              if (interrupted) {
                target.state = 'cancelled'
                target.held = true
              }
            }),
          )
          published(restored, [sessionId])
          throw error
        }
      }
      const running = await exclusive(() =>
        store.update(id, (row, at) => {
          const target = row.members.find(one => one.itemId === itemId)
          if (!target) return false
          delete target.held
          target.state = 'running'
          target.startedAt = at
          appendOpReceipt(row, caller.device.id, request, hash, at)
        }),
      )
      published(running, [sessionId])
    } finally {
      starting.delete(lead)
      sweep()
    }
    answer(res, caller, id)
  }

  async function releaseOneMember(
    res: ServerResponse,
    caller: DeviceCaller,
    id: string,
    itemId: string,
    request: string,
    hash: string,
  ): Promise<void> {
    const current = visible(caller, id)
    if (checkReceipt(current, caller.device.id, request, hash)) return answer(res, caller, id)
    if (!teamOpen(current) || current.state === 'stopping') throw teamEnded()
    const member = current.members.find(one => one.itemId === itemId)
    if (!member) throw unknownMember()
    if (stillQueued(member)) return releaseQueued(res, caller, id, member, request, hash)
    if (!member.held) return answer(res, caller, id)
    context.recheck(caller, 'run')
    await context.audited({
      action: 'team.member.released',
      actor: context.actorOf(caller),
      target: id,
      detail: { teamId: id, itemId },
    })
    await exclusive(async () => {
      context.recheck(caller, 'run')
      const updated = await store.update(id, (row, at) => {
        const target = row.members.find(one => one.itemId === itemId)
        if (!target) return false
        delete target.held
        delete target.stopAfterTurn
        appendOpReceipt(row, caller.device.id, request, hash, at)
      })
      published(updated)
      await advance(id)
    })
    answer(res, caller, id)
  }

  async function steerOneMember(
    res: ServerResponse,
    caller: DeviceCaller,
    id: string,
    itemId: string,
    prompt: string,
    delivery: 'queue' | 'steer' | 'interrupt',
    request: string,
    hash: string,
  ): Promise<void> {
    if (delivery === 'interrupt') return continueOneMember(res, caller, id, itemId, prompt, true, true, request, hash)
    const current = visible(caller, id)
    if (checkReceipt(current, caller.device.id, request, hash)) return answer(res, caller, id)
    if (current.state !== 'running') throw teamEnded()
    const member = current.members.find(one => one.itemId === itemId)
    if (!member) throw unknownMember()
    if (member.state === 'queued')
      throw new AppError(409, 'team-member-queued', `「${member.title}」还在排队，没有开始，请用「现在开始」或「改了再开始」。`)
    if (memberEnded(member)) throw new AppError(409, 'team-member-ended', `「${member.title}」已经结束，请用「继续」发下一轮。`)
    const sessionId = await assertMemberSession(caller, member)
    if (delivery === 'steer') {
      const detail = await hub.detailHead(sessionId).catch(() => undefined)
      if (detail && (detail.summary.status === 'running' || detail.summary.status === 'waiting-approval') && !detail.steer)
        throw new AppError(409, 'steer-unavailable', `「${member.title}」当前不支持并入这一轮，请改用排队或打断。`)
    }
    const leadPrivate = current.private === true || hub.agentPrivate(current.leadSessionId)
    const turnRequestId = derivedUuid(['team-member-deliver', caller.device.id, id, itemId, request])
    await deps.deliverToMember(
      caller,
      sessionId,
      {
        requestId: turnRequestId,
        prompt,
        ...(delivery === 'steer' ? { steer: true } : { queue: true }),
      },
      !leadPrivate,
    )
    const updated = await exclusive(() =>
      store.update(id, (row, at) => {
        appendOpReceipt(row, caller.device.id, request, hash, at)
      }),
    )
    published(updated, [sessionId])
    sweep()
    answer(res, caller, id)
  }

  async function memberAction(req: IncomingMessage, res: ServerResponse, caller: DeviceCaller, id: string, itemId: string): Promise<void> {
    context.requireScope(caller, 'run')
    context.limits.classC.take(caller.device.id)
    if (!ITEM_ID.test(itemId)) throw unknownMember()
    const body = memberActionSchema.parse(await jsonBody(req, BODY_LIMIT))
    const { requestId: request, ...fields } = body
    const hash = sha256Hex(canonicalJson({ teamId: id, itemId, ...fields }))
    if (body.op === 'stop') return stopOneMember(res, caller, id, itemId, request, hash, body.when ?? 'now')
    if (body.op === 'release') return releaseOneMember(res, caller, id, itemId, request, hash)
    if (body.op === 'start-now' || body.op === 'continue') {
      const current = visible(caller, id)
      const member = current.members.find(one => one.itemId === itemId)
      if (!member) throw unknownMember()
      if (member.state === 'queued') {
        if (checkReceipt(current, caller.device.id, request, hash)) return answer(res, caller, id)
        if (current.state !== 'running') throw teamEnded()
        // Its first message: the person's edit, else what it was to start with, never 「接着做」.
        const edited = body.op === 'continue' && body.prompt?.trim() ? promptTextOf(body.prompt) : undefined
        return startNow(req, res, caller, id, member, edited, request, hash)
      }
      if (body.op === 'start-now') throw notQueued(member)
    }
    if (body.op === 'continue') {
      const edited = Boolean(body.prompt?.trim())
      const prompt = promptTextOf(body.prompt, TEAM_CONTINUE_PROMPT)
      return continueOneMember(res, caller, id, itemId, prompt, edited, false, request, hash)
    }
    const prompt = promptTextOf(body.prompt)
    return steerOneMember(res, caller, id, itemId, prompt, body.delivery ?? 'queue', request, hash)
  }

  /**
   * `POST /teams/:id/hold`: stop every currently working member and mark each `held: true`; a queued one is held as it
   * is, so it is not started either.
   */
  async function hold(req: IncomingMessage, res: ServerResponse, caller: DeviceCaller, id: string): Promise<void> {
    context.requireScope(caller, 'run')
    context.limits.classC.take(caller.device.id)
    const body = holdSchema.parse(await jsonBody(req))
    const hash = sha256Hex(canonicalJson({ op: 'hold', teamId: id }))
    const current = visible(caller, id)
    if (checkReceipt(current, caller.device.id, body.requestId, hash)) return answer(res, caller, id)
    if (current.state !== 'running') throw teamEnded()
    if (starting.has(current.leadSessionId)) throw new AppError(409, 'team-starting', '团队正在开始或派活，稍后再试。')
    const waiting = current.members.filter(member => stillQueued(member) && !member.held)
    const working = current.members.filter(member => !memberEnded(member) && member.sessionId)
    const beingStarted = current.members.some(member => queue.waking.has(member.itemId))
    if (!working.length && !waiting.length && !beingStarted) {
      if (current.members.some(member => member.held)) return answer(res, caller, id)
      throw new AppError(409, 'team-member-ended', '当前没有正在运行的成员可以停下。')
    }
    for (const member of working) await assertMemberSession(caller, member)
    context.recheck(caller, 'run')
    const stopped = (member: TeamMemberRecord) =>
      context.audited(
        {
          action: 'team.member.stopped',
          actor: context.actorOf(caller),
          target: id,
          detail: { teamId: id, itemId: member.itemId, afterTurn: false },
        },
        res,
      )
    for (const member of [...working, ...waiting]) await stopped(member)
    // The queued first, so none of them is started while the rest stop.
    if (waiting.length) {
      const queuedHeld = await exclusive(async () => {
        context.recheck(caller, 'run')
        return store.update(id, row => {
          if (row.state !== 'running') return false
          for (const member of row.members) if (stillQueued(member)) member.held = true
        })
      })
      published(queuedHeld)
    }
    // A member the Host was starting has its session once that start ends: it is stopped with the rest.
    await queue.settled(id)
    const now = store.get(id)
    const stopping = (now?.members ?? []).filter(member => !memberEnded(member) && member.sessionId)
    for (const member of stopping) if (!working.some(one => one.itemId === member.itemId)) await stopped(member)
    const heldTeam = await exclusive(async () => {
      context.recheck(caller, 'run')
      return store.update(id, row => {
        if (row.state !== 'running') return false
        for (const member of row.members)
          if (stopping.some(one => one.itemId === member.itemId)) {
            member.held = true
            delete member.stopAfterTurn
          }
      })
    })
    published(heldTeam)
    await Promise.all(
      stopping.map(async member => {
        const sessionId = member.sessionId!
        const runId = (await hub.summary(sessionId).catch(() => undefined))?.runId
        await deps
          .cancel(caller, sessionId, runId, res)
          .catch(error => context.log(`团队 ${id} 的成员 ${member.itemId} 没有停下：${errorText(error)}`))
      }),
    )
    await exclusive(async () => {
      // Only a member its session shows as stopped is recorded cancelled; one still running settles through the sweep.
      const stillWorking = new Set<string>()
      for (const member of stopping) {
        const summary = await hub.summary(member.sessionId!).catch(() => undefined)
        if (summary?.status === 'running' || summary?.status === 'waiting-approval') stillWorking.add(member.itemId)
      }
      const updated = await store.update(id, (row, at) => {
        for (const member of row.members) {
          if (!stopping.some(one => one.itemId === member.itemId)) continue
          member.held = true
          if (stillWorking.has(member.itemId)) continue
          member.state = 'cancelled'
          member.endedAt = at
        }
        appendOpReceipt(row, caller.device.id, body.requestId, hash, at)
      })
      published(
        updated,
        stopping.map(member => member.sessionId!),
      )
      await advance(id)
    })
    answer(res, caller, id)
  }

  /** `POST /teams/:id/resume`: continue held members, sending edited prompts or `TEAM_CONTINUE_PROMPT`. */
  async function resume(req: IncomingMessage, res: ServerResponse, caller: DeviceCaller, id: string): Promise<void> {
    context.requireScope(caller, 'run')
    context.limits.classC.take(caller.device.id)
    const body = resumeSchema.parse(await jsonBody(req, BODY_LIMIT))
    const hash = sha256Hex(canonicalJson({ op: 'resume', teamId: id, prompts: body.prompts ?? [] }))
    const current = visible(caller, id)
    if (checkReceipt(current, caller.device.id, body.requestId, hash)) return answer(res, caller, id)
    if (!teamOpen(current) || current.state === 'stopping') throw teamEnded()
    const lead = current.leadSessionId
    if (starting.has(lead)) throw new AppError(409, 'team-starting', '团队正在开始或派活，稍后再试。')
    const heldMembers = current.members.filter(member => member.held)
    if (!heldMembers.length) throw new AppError(409, 'team-not-held', '当前没有停下等待继续的成员。')
    const byId = new Map<string, string | undefined>()
    for (const entry of body.prompts ?? []) {
      if (byId.has(entry.itemId)) throw new AppError(400, 'invalid-input', '同一个成员只能写一次。')
      if (!heldMembers.some(member => member.itemId === entry.itemId)) throw unknownMember()
      byId.set(entry.itemId, entry.prompt)
    }
    const targets = body.prompts?.length ? heldMembers.filter(member => byId.has(member.itemId)) : heldMembers
    // A queued one goes back in the queue, as this device, with its edit: it starts once those it waits for are done.
    const requeued = targets.filter(stillQueued).map(member => {
      const raw = byId.get(member.itemId)
      return { member, edited: Boolean(raw?.trim()), prompt: raw?.trim() ? promptTextOf(raw) : undefined }
    })
    const planned = await Promise.all(
      targets
        .filter(member => !stillQueued(member))
        .map(async member => {
          const sessionId = await assertMemberSession(caller, member)
          const raw = byId.get(member.itemId)
          const edited = Boolean(raw?.trim())
          const prompt = promptTextOf(raw, TEAM_CONTINUE_PROMPT)
          return {
            member,
            sessionId,
            prompt,
            edited,
            sendRequestId: derivedUuid(['team-resume', caller.device.id, id, member.itemId, body.requestId]),
          }
        }),
    )
    context.recheck(caller, 'run')
    for (const entry of [...planned, ...requeued])
      await context.audited({
        action: 'team.member.continued',
        actor: context.actorOf(caller),
        target: id,
        detail: { teamId: id, itemId: entry.member.itemId, edited: entry.edited, interrupted: false },
      })
    const leadPrivate = current.private === true || hub.agentPrivate(lead)
    const outside = hub.outsideStartOf(lead)
    starting.add(lead)
    try {
      const prepared = await exclusive(async () => {
        context.recheck(caller, 'run')
        return store.update(id, row => {
          if (!teamOpen(row) || row.state === 'stopping') throw teamEnded()
          if (row.state === 'returning') row.state = 'running'
          for (const entry of requeued) {
            const target = row.members.find(one => one.itemId === entry.member.itemId)
            if (!target || !stillQueued(target)) continue
            delete target.held
            delete target.refusal
            target.queuedBy = actorOf(caller)
            if (entry.prompt) target.prompt = entry.prompt
          }
          for (const entry of planned) {
            const target = row.members.find(one => one.itemId === entry.member.itemId)
            if (!target) continue
            if (row.round && !row.round.itemIds.includes(target.itemId)) row.round.itemIds.push(target.itemId)
            for (const key of [
              'said',
              'result',
              'resultCut',
              'refusal',
              'failureReason',
              'endedAt',
              'held',
              'stopAfterTurn',
              'outOfBounds',
              'stuck',
            ] as const)
              delete target[key]
            target.state = 'starting'
            target.sendRequestId = entry.sendRequestId
            target.prompt = entry.prompt
          }
        })
      })
      published(
        prepared,
        planned.map(entry => entry.sessionId),
      )
      const failures = new Map<string, string>()
      await Promise.all(
        planned.map(async entry => {
          const pending = prepared ? notes.pending(prepared, entry.member.itemId) : undefined
          try {
            await deps.sendToMember(
              caller,
              entry.sessionId,
              { requestId: entry.sendRequestId, prompt: entry.prompt },
              {
                agent: false,
                outside: outside || pending !== undefined,
                withoutPrivateContext: !leadPrivate,
                ...(pending ? { guide: pending.guide } : {}),
              },
            )
            await pending?.done()
          } catch (error) {
            const taken = (await hub.detailRows(entry.sessionId, { requestId: entry.sendRequestId }).catch(() => undefined))?.messages
              .length
            if (!taken) failures.set(entry.member.itemId, (error instanceof AppError ? error.message : '').slice(0, 300) || '没有继续。')
          }
        }),
      )
      const done = await exclusive(() =>
        store.update(id, (row, at) => {
          for (const entry of planned) {
            const target = row.members.find(one => one.itemId === entry.member.itemId)
            if (!target) continue
            const refusal = failures.get(target.itemId)
            if (refusal !== undefined) {
              target.state = 'cancelled'
              target.held = true
              target.refusal = refusal
              target.endedAt = at
            } else {
              delete target.held
              target.state = 'running'
              target.startedAt = at
            }
          }
          if (failures.size < planned.length || requeued.length) appendOpReceipt(row, caller.device.id, body.requestId, hash, at)
        }),
      )
      published(
        done,
        planned.map(entry => entry.sessionId),
      )
      if (planned.length && failures.size === planned.length && !requeued.length)
        throw new AppError(409, 'team-resume-failed', [...failures.values()][0] ?? '没有成员能够继续。')
    } finally {
      starting.delete(lead)
      sweep()
    }
    answer(res, caller, id)
  }

  /** `POST /teams/:id/members`: person adds 1..N members (up to 8 total) when the team is not `kept`. */
  async function addMembers(req: IncomingMessage, res: ServerResponse, caller: DeviceCaller, id: string): Promise<void> {
    context.requireScope(caller, 'run')
    context.limits.classC.take(caller.device.id)
    const body = addMembersSchema.parse(await jsonBody(req, BODY_LIMIT))
    const hash = sha256Hex(canonicalJson({ op: 'add-members', teamId: id, tasks: body.tasks }))
    const current = visible(caller, id)
    if (checkReceipt(current, caller.device.id, body.requestId, hash)) return answer(res, caller, id)
    if (current.state === 'kept' || current.state === 'stopping') throw teamEnded()
    const leadId = current.leadSessionId
    if (starting.has(leadId)) throw new AppError(409, 'team-starting', '团队正在开始或派活，稍后再试。')
    if (current.state === 'returned' && store.list().some(other => other.id !== id && other.leadSessionId === leadId && teamOpen(other)))
      throw new AppError(409, 'team-open', '这个会话已有一个还没结束的团队，等它结束或停止后再加成员。')
    if (current.members.length + body.tasks.length > TEAM_LIMITS.members)
      throw new AppError(400, 'invalid-input', `一个团队最多 ${TEAM_LIMITS.members} 个成员。`)
    const lead = await leadOf(caller, leadId)
    const plan = body.tasks.map(task => {
      let prompt: string
      try {
        prompt = checkedPrompt(task.prompt)
      } catch (error) {
        throw error instanceof AppError && error.code === 'item-secret'
          ? error
          : new AppError(400, 'invalid-input', `每个成员的要求要 1–${TEAM_LIMITS.promptChars} 个字符。`)
      }
      if (!prompt || prompt.length > TEAM_LIMITS.promptChars)
        throw new AppError(400, 'invalid-input', `每个成员的要求要 1–${TEAM_LIMITS.promptChars} 个字符。`)
      const name = checkedName(task.name)
      const roleDuty = checkedRoleDuty(task.roleDuty)
      const owns = checkedOwns(task.owns)
      return {
        title: checkedTitle(task.title),
        prompt,
        harnessId: task.harnessId,
        ...(name ? { name } : {}),
        ...(task.roleId ? { roleId: task.roleId } : {}),
        ...(roleDuty ? { roleDuty } : {}),
        ...(owns ? { owns } : {}),
        ...(task.model !== undefined ? { model: task.model } : {}),
        ...(task.config?.length ? { config: task.config } : {}),
        ...(task.ownModel ? { ownModel: true as const } : {}),
      }
    })
    // Whom each waits for, over the team as it would stand: the members it has, then these. A member the team has
    // waits for none of these, so any circle is among these alone.
    const base = current.members.length
    const waits = checkedAfter([
      ...current.members.map(() => undefined),
      ...body.tasks.map(task =>
        task.after?.map(one => {
          if (typeof one === 'number') return base + one
          const at = current.members.findIndex(member => member.itemId === one)
          if (at < 0) throw new AppError(400, 'team-after-invalid', '要等的成员不在这个团队里。')
          return at
        }),
      ),
    ]).slice(base)
    const kept = plan.map(member => keptChoices(member))
    const deviceId = caller.device.id
    const projectId = lead.workspaceId ?? 'default'
    const leadPrivate = () => current.private === true || hub.agentPrivate(leadId)
    const outsideStart = hub.outsideStartOf(leadId)
    const worktree = await deps.worktrees(projectId)
    const opensNewRound = current.state === 'returned'
    const nextRound = roundOf(current) + 1
    context.recheck(caller, 'run')
    await context.audited({
      action: 'team.member.added',
      actor: context.actorOf(caller),
      target: id,
      detail: {
        teamId: id,
        count: plan.length,
        harnessIds: [...new Set(plan.map(member => member.harnessId))],
      },
    })
    if (opensNewRound)
      await context.audited({
        action: 'team.round.started',
        actor: context.actorOf(caller),
        target: id,
        detail: { teamId: id, round: nextRound, by: 'person', members: plan.length },
      })
    starting.add(leadId)
    try {
      const itemIds: string[] = []
      for (const [index, member] of plan.entries()) {
        const made = await itemRoutes.createItem(
          res,
          caller,
          {
            requestId: sha256Hex(canonicalJson(['team-add-item', deviceId, id, body.requestId, index])),
            title: member.title,
            prompt: member.prompt,
            projectId,
            harnessId: member.harnessId,
          },
          leadPrivate(),
        )
        itemIds.push(made.item.id)
      }
      const messageId = opensNewRound ? (await hub.detailRows(leadId, 'last-turn').catch(() => undefined))?.messages.at(-1)?.id : undefined
      let before: TeamRecord | undefined
      const baseIndex = current.members.length
      const added = await exclusive(async () => {
        context.recheck(caller, 'run')
        return store.transact((draft, at) => {
          const row = draft.find(one => one.id === id)
          if (!row) throw new AppError(404, 'team-not-found', '找不到这个团队。')
          if (checkReceipt(row, deviceId, body.requestId, hash)) return { result: row, changed: false }
          if (row.state === 'kept' || row.state === 'stopping') throw teamEnded()
          if (row.members.length + itemIds.length > TEAM_LIMITS.members)
            throw new AppError(400, 'invalid-input', `一个团队最多 ${TEAM_LIMITS.members} 个成员。`)
          // Positions were read from the team as the request found it: a member added since moves them.
          if (row.members.length !== base) throw new AppError(409, 'team-changed', '团队的成员有变化，请刷新后再试。')
          before = structuredClone(row)
          const everyone = [...row.members.map(member => member.itemId), ...itemIds]
          const actor = actorOf(caller)
          const names = distinctNames(
            itemIds.map((itemId, index) => plan[index]!.name ?? nameOf(items.get(itemId)?.title ?? plan[index]!.title)),
            row.members.map(member => member.name ?? nameOf(member.title)),
          )
          const memberProject = (key: string, sessionId?: string, leadSessionId?: string) => {
            const own = sessionId ? hub.projectOf(sessionId) : undefined
            if (own && own !== 'default') return own
            const item = items.get(key)?.projectId
            if (item && item !== 'default') return item
            const lead = leadSessionId ? hub.projectOf(leadSessionId) : undefined
            return lead ?? own ?? item
          }
          const capacity = worktree ? projectMemberRoom(draft, projectId, deps.projectLimit?.(projectId), memberProject) : Infinity
          const queued = queuedPlan(waits, Math.min((row.maxRunning ?? Infinity) - membersAtWork(row), capacity))
          const records: TeamMemberRecord[] = itemIds.map((itemId, index) => {
            const chosenMode = modePickOf(plan[index]!.config, hub.info(plan[index]!.harnessId))
            const after = waits[index]?.map(position => everyone[position]!)
            return {
              itemId,
              title: items.get(itemId)?.title ?? plan[index]!.title,
              name: names[index]!,
              ...(plan[index]!.roleId ? { roleId: plan[index]!.roleId } : {}),
              ...(plan[index]!.roleDuty ? { roleDuty: plan[index]!.roleDuty } : {}),
              harnessId: plan[index]!.harnessId,
              ...(chosenMode ? { mode: chosenMode } : {}),
              ...(plan[index]!.owns ? { owns: plan[index]!.owns } : {}),
              ...(after ? { after } : {}),
              prompt: items.get(itemId)?.prompt ?? plan[index]!.prompt,
              ...(queued[index] ? { queuedBy: actor, ...(kept[index] ? { start: kept[index] } : {}) } : {}),
              state: queued[index] ? ('queued' as const) : ('starting' as const),
            }
          })
          row.members.push(...records)
          if (row.state === 'returned') {
            row.history = [...(row.history ?? []), pastRound(before)].slice(-TEAM_LIMITS.history)
            row.round = {
              round: roundOf(before) + 1,
              by: 'person',
              itemIds: [...itemIds],
              request: { deviceId, requestId: body.requestId, hash },
              ...(messageId ? { messageId } : {}),
              createdAt: at,
            }
            row.state = 'running'
            delete row.kept
            delete row.returnedMessageId
            row.returnRequestId = derivedUuid(['team-return', id, row.round.round])
            row.actor = {
              deviceId,
              listener: caller.connection.listener,
              ...(caller.nativeOpening?.windowHash ? { nativeWindowHash: caller.nativeOpening.windowHash } : {}),
            }
          } else {
            if (row.state === 'returning') row.state = 'running'
            if (row.round) row.round.itemIds.push(...itemIds)
          }
          appendOpReceipt(row, deviceId, body.requestId, hash, at)
          row.updatedAt = at
          return { result: row, changed: true }
        })
      })
      published(added)
      const refusals: unknown[] = []
      await Promise.all(
        itemIds.map(async (itemId, index) => {
          // Queued: the Host starts it once those it waits for are done, or room is made (`queue.step`).
          if (added.members[baseIndex + index]?.state !== 'starting') return
          let sessionId: string | undefined
          let refusal: string | undefined
          const choices = plan[index]!
          try {
            const unconfirmed = deps.harnessRefusal(choices.harnessId)
            if (unconfirmed) throw new AppError(409, 'harness-unconfirmed', unconfirmed)
            const item = items.get(itemId)
            if (!item) throw new AppError(404, 'item-not-found', '找不到这条待办。')
            const harness = hub.info(choices.harnessId)
            const ownTree = worktree && harness?.modes.includes('agent') === true
            const started = await itemRoutes.startItem(
              req,
              res,
              caller,
              itemId,
              {
                requestId: derivedUuid(['team-add-member', deviceId, id, body.requestId, index]),
                baseRevision: item.revision,
                workspaceId: projectId,
                harnessId: choices.harnessId,
                ...(ownTree ? { worktree: true } : {}),
                ...(choices.model !== undefined ? { model: choices.model } : {}),
                ...(choices.config?.length ? { config: choices.config } : {}),
                ...(choices.ownModel ? { ownModel: true as const } : {}),
              },
              {
                withoutPrivateContext: !leadPrivate(),
                ...(leadPrivate() ? { privateFrom: `team:${leadId}` } : {}),
                outsideStart,
                // The whole team as it stands with these added, from the record this request made.
                turnGuide: teamMemberBrief(
                  added,
                  added.members.findIndex(one => one.itemId === itemId),
                  deps.harnessName,
                  { ownTree, notes: harness !== undefined && canPropose(harness) },
                ),
                teamMember: true,
              },
            )
            sessionId = started.sessionId
          } catch (error) {
            sessionId = items.get(itemId)?.sessionIds.at(-1)
            if (!sessionId) {
              refusals[index] = error
              refusal = (error instanceof AppError ? error.message : '').slice(0, 300) || '会话没有开始。'
            }
          }
          const updated = await store
            .update(id, (row, at) => {
              const target = row.members[baseIndex + index] ?? row.members.find(one => one.itemId === itemId)
              if (!target) return false
              if (sessionId) Object.assign(target, { sessionId, state: 'running', startedAt: at })
              else Object.assign(target, { state: 'unstarted', refusal, endedAt: at })
            })
            .catch(() => undefined)
          published(updated, sessionId ? [sessionId] : [])
        }),
      )
      if (itemIds.every((_, index) => refusals[index] !== undefined) && before) {
        const restored = before
        const back = await exclusive(() =>
          store.update(id, row => {
            for (const key of Object.keys(row)) delete (row as Record<string, unknown>)[key]
            Object.assign(row, structuredClone(restored))
          }),
        )
        published(back)
        throw refusals[0] ?? new AppError(409, 'team-unstarted', '新加的成员没有开始。')
      }
    } finally {
      starting.delete(leadId)
      sweep()
    }
    answer(res, caller, id, 201)
  }

  return { memberAction, hold, resume, addMembers }
}

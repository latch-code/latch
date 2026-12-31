import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { AppError } from '@latch-code/sdk'
import { canPropose } from '@latch-code/protocol'
import { errorText } from '../http-util.ts'
import {
  authorizeTeamFileEdits,
  blockedPredecessorReason,
  membersAtWork,
  projectMemberRoom,
  nameOf,
  predecessorHandoff,
  startedMemberSession,
  teamFileEditsActor,
  teamMemberBrief,
  teamOpen,
  waitState,
  type HandoffSource,
  type TeamActor,
  type TeamMemberRecord,
  type TeamRecord,
} from '../teams.ts'
import type { ChangeRoutes } from './changes.ts'
import type { DeviceCaller, RouteContext } from './registry.ts'
import type { TeamNotes } from './team-notes.ts'
import type { TeamRouteDeps } from './teams.ts'
import type { WorkItemRoutes } from './work-items.ts'

export interface TeamQueueEnv {
  context: RouteContext
  deps: TeamRouteDeps
  itemRoutes: Pick<WorkItemRoutes, 'startItem'>
  changes?: Pick<ChangeRoutes, 'sessionFiles'>
  published: (team: TeamRecord | undefined, sessionIds?: readonly string[]) => void
  sweep: () => void
  /** Members' notes written before it started that concern it: its first turn carries them. */
  notes: Pick<TeamNotes, 'pending'>
}

/** How a queued member is started: by the Host once those it waits for are done, or by a person's 「现在开始」. */
export type QueuedStart =
  | { by: 'dependency' }
  | { by: 'person'; req: IncomingMessage; res: ServerResponse; requestId: string; prompt?: string }

export const RESTARTED_QUEUED = 'Latch 重新启动时这个成员还在排队，没有再替你开始。'
const WAKE_GONE = '排它的设备已被移除或不再有「运行」权限，没有替你开始。'
const WAKE_WAIT = '排它的设备要重新验证：在那台设备上打开 Latch 后就会开始。'
const WAKE_AUDIT = '审计记录暂时无法保存，没有替你开始。'
const STOPPED_BEFORE = '团队停止了，这个成员没有开始。'

/** The device a request came from, as a team keeps it to act as it later (`TeamRecord.actor`). */
export function actorOf(caller: DeviceCaller): TeamActor {
  return {
    deviceId: caller.device.id,
    listener: caller.connection.listener,
    ...(caller.nativeOpening?.windowHash ? { nativeWindowHash: caller.nativeOpening.windowHash } : {}),
  }
}

/**
 * The queue of a team's members that wait (`after`, `maxRunning`): which can start, as whom, and the start itself. A
 * member is started by the Host only while its team runs, once every member it waits for has ended `done` and is not
 * held, as the device that queued it, which must still be there, have `run` and be able to act now (a phone past its
 * verification window keeps it queued, said, until it can); the start is on record first (`team.member.started`,
 * `by: 'dependency'`). Whatever else keeps it from starting holds it (`held`) with the reason, for the person: nothing is
 * tried again by itself.
 */
export function createTeamQueue(env: TeamQueueEnv) {
  const { context, deps, itemRoutes, published } = env
  const { store, items } = deps
  const hub = context.hub
  /** Members being started now: their record says `starting` with no session yet, which nothing else may read as lost. */
  const waking = new Set<string>()
  /** Starts under way, by team: a stop waits for them before it cancels. */
  const inFlight = new Map<string, Promise<void>>()

  const settled = (teamId: string): Promise<void> => inFlight.get(teamId) ?? Promise.resolve()

  const memberProject = (itemId: string, sessionId?: string, leadSessionId?: string) => {
    const own = sessionId ? hub.projectOf(sessionId) : undefined
    if (own && own !== 'default') return own
    const item = items.get(itemId)?.projectId
    if (item && item !== 'default') return item
    const lead = leadSessionId ? hub.projectOf(leadSessionId) : undefined
    return lead ?? own ?? item
  }

  const autoSettlesBlocked = (row: TeamRecord): boolean =>
    row.automatic === true
    || row.agentDispatched === true
    || (row.dispatch !== undefined && deps.dispatchRefusal(row.dispatch.deviceId) === undefined)

  /**
   * Under the team's turn (`exclusive`), after its members' states are read: holds every queued member that cannot
   * start now (or settles blocked predecessors directly to `unstarted` on automatic / self-dispatching teams so the
   * team can return to the lead instead of hanging), and claims (`starting`) the ones that can, up to `maxRunning`;
   * their starts then run outside the turn.
   */
  async function step(team: TeamRecord): Promise<TeamRecord | undefined> {
    if (team.state !== 'running') return team
    const queued = team.members.filter(member => member.state === 'queued' && !member.held && !waking.has(member.itemId))
    if (!queued.length) return team
    const available = (teams: readonly TeamRecord[], projectId: string) =>
      projectMemberRoom(teams, projectId, deps.projectLimit?.(projectId), memberProject)
    let teamRoom = (team.maxRunning ?? Infinity) - membersAtWork(team)
    const projectRooms = new Map<string, number>()
    const roomFor = (teams: readonly TeamRecord[], cache: Map<string, number>, projectId: string) => {
      let left = cache.get(projectId)
      if (left === undefined) {
        left = available(teams, projectId)
        cache.set(projectId, left)
      }
      return left
    }
    const blocked = new Set<string>()
    const holds = new Map<string, string | undefined>()
    /** Ready, but the device that queued it cannot act now (a phone past its verification window): said, and kept queued. */
    const later = new Set<string>()
    const wakes: Array<{ itemId: string; caller: DeviceCaller }> = []
    for (const member of queued) {
      const where = waitState(member, team.members)
      if (where === 'waiting') continue
      if (where === 'blocked') {
        blocked.add(member.itemId)
        holds.set(member.itemId, blockedPredecessorReason(member, team.members))
        continue
      }
      if (teamRoom <= 0) continue
      const projectId = memberProject(member.itemId, member.sessionId, team.leadSessionId) ?? 'default'
      const projectLeft = roomFor(store.list(), projectRooms, projectId)
      if (projectLeft <= 0) continue
      const caller = member.queuedBy ? deps.callerOf(member.queuedBy) : 'gone'
      if (caller === 'gone') {
        holds.set(member.itemId, WAKE_GONE)
        continue
      }
      // As the results wait to go back to the lead: started once that device can act again, never as anyone else.
      if (caller === 'wait') {
        if (member.refusal !== WAKE_WAIT) later.add(member.itemId)
        continue
      }
      wakes.push({ itemId: member.itemId, caller })
      teamRoom -= 1
      projectRooms.set(projectId, projectLeft - 1)
    }
    if (!holds.size && !wakes.length && !later.size) return team
    const claimed = new Set<string>()
    const updated = await store.update(team.id, (row, at) => {
      if (row.state !== 'running') return false
      const settleBlocked = autoSettlesBlocked(row)
      // Another team's reservation may have won the journal turn after the optimistic read above.
      let capacity = (row.maxRunning ?? Infinity) - membersAtWork(row)
      const currentRooms = new Map<string, number>()
      const allTeams = store.list()
      for (const member of row.members) {
        if (member.state !== 'queued' || member.held) continue
        if (holds.has(member.itemId)) {
          const refusal = holds.get(member.itemId) ?? blockedPredecessorReason(member, row.members)
          if (settleBlocked && blocked.has(member.itemId)) {
            member.state = 'unstarted'
            member.endedAt = at
            member.refusal = refusal.slice(0, 1000)
            for (const key of ['held', 'queuedBy', 'start'] as const) delete member[key]
          } else {
            member.held = true
            if (refusal) member.refusal = refusal.slice(0, 1000)
            else delete member.refusal
          }
        } else if (later.has(member.itemId)) member.refusal = WAKE_WAIT
        else {
          const wake = wakes.find(wake => wake.itemId === member.itemId)
          if (!wake || capacity <= 0) continue
          const projectId = memberProject(member.itemId, member.sessionId, row.leadSessionId) ?? 'default'
          const projectLeft = roomFor(allTeams, currentRooms, projectId)
          if (projectLeft <= 0) continue
          capacity--
          currentRooms.set(projectId, projectLeft - 1)
          member.state = 'starting'
          const previous = member.startRequest
          if (row.automaticMembers?.includes(member.itemId) && !(previous?.automatic && previous.deviceId === wake.caller.device.id))
            member.startRequest = {
              deviceId: wake.caller.device.id,
              requestId: randomUUID(),
              automatic: true,
            }
          claimed.add(member.itemId)
        }
      }
      // Cascade newly settled or newly held predecessors to downstream queued dependents in one transaction.
      let cascaded = true
      while (cascaded) {
        cascaded = false
        for (const member of row.members) {
          if (member.state !== 'queued' || member.held || waking.has(member.itemId)) continue
          if (waitState(member, row.members) !== 'blocked') continue
          const refusal = blockedPredecessorReason(member, row.members).slice(0, 1000)
          if (settleBlocked) {
            member.state = 'unstarted'
            member.endedAt = at
            member.refusal = refusal
            for (const key of ['held', 'queuedBy', 'start'] as const) delete member[key]
          } else {
            member.held = true
            member.refusal = refusal
          }
          cascaded = true
        }
      }
    })
    published(updated)
    const starting = wakes.filter(wake => claimed.has(wake.itemId))
    if (starting.length) launch(team.id, starting)
    return updated
  }

  function launch(teamId: string, wakes: Array<{ itemId: string; caller: DeviceCaller }>): void {
    for (const wake of wakes)
      void begin(teamId, wake.itemId, wake.caller, { by: 'dependency' }).catch(error =>
        context.log(`团队 ${teamId} 的成员 ${wake.itemId} 没有开始：${errorText(error)}`),
      )
  }

  /**
   * One claimed member's start, tracked: nothing reads it as lost while it runs, and a stop of its team waits for it.
   * A person's start answers with its refusal.
   */
  function begin(teamId: string, itemId: string, caller: DeviceCaller, how: QueuedStart): Promise<void> {
    waking.add(itemId)
    const run = startQueued(teamId, itemId, caller, how)
    const chained: Promise<void> = Promise.all([inFlight.get(teamId), run]).then(
      () => {},
      () => {},
    )
    inFlight.set(teamId, chained)
    // Once this and every start before it have ended: a later one has chained itself on, and is left in place.
    void chained.then(() => {
      if (inFlight.get(teamId) === chained) inFlight.delete(teamId)
    })
    return run.finally(() => {
      waking.delete(itemId)
      env.sweep()
    })
  }

  /** A member's record changed under the team's turn of the store; undefined when the team or member is gone. */
  function updateMember(teamId: string, itemId: string, change: (member: TeamMemberRecord, at: string) => boolean | void) {
    return store.update(teamId, (row, at) => {
      const member = row.members.find(one => one.itemId === itemId)
      if (!member) return false
      return change(member, at)
    })
  }

  /**
   * A member that did not start: back in the queue, held with why, for the person, its choices and who queued it kept
   * for a start later; or, once its team is stopping (or automatic / self-dispatching on a dependency block), ended
   * unstarted, so the team can settle without deadlocking.
   */
  function park(row: TeamRecord, member: TeamMemberRecord, refusal: string, at: string, settleUnstarted = false): void {
    member.refusal = refusal.slice(0, 1000)
    if (row.state === 'running' && !settleUnstarted) {
      member.state = 'queued'
      member.held = true
      return
    }
    member.state = 'unstarted'
    member.endedAt = at
    for (const key of ['held', 'queuedBy', 'start'] as const) delete member[key]
  }

  async function holdBack(teamId: string, itemId: string, refusal: string, fromDependency = false): Promise<void> {
    const updated = await store.update(teamId, (row, at) => {
      const member = row.members.find(one => one.itemId === itemId)
      if (!member || member.sessionId) return false
      park(row, member, refusal, at, fromDependency && autoSettlesBlocked(row))
    })
    published(updated)
  }

  async function running(teamId: string, itemId: string, sessionId: string): Promise<void> {
    const updated = await updateMember(teamId, itemId, (member, at) => {
      member.sessionId = sessionId
      member.state = 'running'
      member.startedAt = at
      for (const key of ['queuedBy', 'start', 'held', 'refusal'] as const) delete member[key]
    })
    published(updated, [sessionId])
  }

  /**
   * What a waiting member is handed of the members it waited for: each one's branch and changed files from the Host's
   * record, what its worktree left uncommitted, and its conclusion unless it is private while the team is not.
   */
  async function sources(team: TeamRecord, member: TeamMemberRecord, leadPrivate: boolean): Promise<HandoffSource[]> {
    const before = (member.after ?? []).flatMap(itemId => team.members.filter(one => one.itemId === itemId))
    return Promise.all(
      before.map(async one => {
        const files = one.sessionId ? ((await env.changes?.sessionFiles(one.sessionId)) ?? []).map(file => file.path) : []
        const uncommitted = one.sessionId && one.branch ? await deps.uncommitted(one.sessionId).catch(() => undefined) : undefined
        const withheld = !leadPrivate && one.sessionId !== undefined && hub.agentPrivate(one.sessionId)
        return {
          name: one.name ?? nameOf(one.title),
          harness: deps.harnessName(one.harnessId),
          ...(one.branch ? { branch: one.branch } : {}),
          files,
          ...(uncommitted ? { uncommitted } : {}),
          ...(withheld ? { withheld: true as const } : one.result ? { result: one.result } : {}),
        } satisfies HandoffSource
      }),
    )
  }

  /**
   * Starts one claimed member (`starting`, no session) through its 待办's own start, as `caller`, with its brief and
   * the handoff of the members it waited for. Its worktree is made from the branch of the one member it waited for,
   * when there is exactly one with a branch; else as any member's. A dependency start goes on record first and is not
   * made over uncommitted work it would miss; whatever stops it holds the member with why. A person's start throws.
   */
  async function startQueued(teamId: string, itemId: string, caller: DeviceCaller, how: QueuedStart): Promise<void> {
    const team = store.get(teamId)
    const member = team?.members.find(one => one.itemId === itemId)
    if (!team || !member || member.state !== 'starting' || member.sessionId) return
    const refuse = async (refusal: string, error?: unknown, settleOnAutoBlock = false) => {
      await holdBack(teamId, itemId, refusal, how.by === 'dependency' && settleOnAutoBlock)
      if (how.by === 'person') throw error ?? new AppError(409, 'team-member-unstarted', refusal)
    }
    if (how.by === 'dependency')
      try {
        await context.audited({
          action: 'team.member.started',
          actor: context.actorOf(caller),
          target: teamId,
          detail: { teamId, itemId, by: 'dependency' },
        })
      } catch {
        return refuse(WAKE_AUDIT)
      }
    const lead = team.leadSessionId
    // Stopped while it waited for its turn to start: it is not started now.
    if (store.get(teamId)?.state !== 'running') return refuse(STOPPED_BEFORE)
    try {
      const unconfirmed = deps.harnessRefusal(member.harnessId)
      if (unconfirmed) throw new AppError(409, 'harness-unconfirmed', unconfirmed)
      const item = items.get(itemId)
      if (!item) throw new AppError(404, 'item-not-found', '找不到这条待办。')
      const made = startedMemberSession(items, team, member)
      if (made) return await running(teamId, itemId, made)
      const projectId = item.projectId ?? 'default'
      const ownTree = (await deps.worktrees(projectId)) && hub.info(member.harnessId)?.modes.includes('agent') === true
      const automatic = how.by === 'dependency' && team.automaticMembers?.includes(itemId) === true
      if (automatic) {
        if (projectId !== team.automaticProjectId || item.model || item.worktree === 'project')
          return await refuse('项目、模型或工作树设置已变化，这个成员没有自动开始。')
        if (projectId !== 'default' && !ownTree) return await refuse('项目已不能创建独立工作树，这个成员没有开始。')
      }
      const leadPrivate = team.private === true || hub.agentPrivate(lead)
      const handed = await sources(team, member, leadPrivate)
      const dirty = handed.find(source => source.uncommitted)
      if (how.by === 'dependency' && dirty)
        return await refuse(
          `「${dirty.name}」的工作树里还有 ${dirty.uncommitted} 个未提交的文件，不在它的分支上，所以没有替你开始：让它提交后再选「现在开始」，或直接开始。`,
          undefined,
          true,
        )
      const branch = handed.length === 1 && ownTree ? handed[0]!.branch : undefined
      const index = team.members.findIndex(one => one.itemId === itemId)
      const harness = hub.info(member.harnessId)
      const brief = teamMemberBrief(team, index, deps.harnessName, { ownTree, notes: harness !== undefined && canPropose(harness) })
      const handoff = handed.length ? predecessorHandoff(handed, branch ? { branch } : {}) : ''
      const notes = env.notes.pending(store.get(teamId) ?? team, itemId)
      if (member.specialist && !(leadPrivate && context.devices.get(caller.device.id)?.dataScope === 'all'))
        throw new AppError(403, 'team-specialist-private', '当前设备无权读取所选助手。')
      const role = member.specialist ? deps.specialistInstructions(member.specialist) : undefined
      const prompt = (how.by === 'person' ? how.prompt : undefined) ?? member.prompt
      const callerActor = actorOf(caller)
      const startRequestId = member.startRequest?.requestId ?? (how.by === 'person' ? how.requestId : randomUUID())
      const started = await itemRoutes.startItem(
        how.by === 'person' ? how.req : undefined,
        how.by === 'person' ? how.res : undefined,
        caller,
        itemId,
        {
          requestId: startRequestId,
          baseRevision: item.revision,
          workspaceId: projectId,
          harnessId: member.harnessId,
          ...(prompt && prompt !== item.prompt ? { prompt } : {}),
          ...(ownTree ? { worktree: branch ? { from: 'commit', ref: branch } : true } : {}),
          ...(member.start?.model ? { model: member.start.model } : {}),
          ...(member.start?.config ? { config: member.start.config } : {}),
          ...(member.start?.ownModel ? { ownModel: true as const } : {}),
        },
        {
          withoutPrivateContext: automatic || !leadPrivate,
          ...(automatic || team.agentDispatched ? { withoutDeviceGrant: true as const } : {}),
          ...(leadPrivate ? { privateFrom: `team:${lead}` } : {}),
          // The conclusions and notes are other agents' words: its context holds outside content from its first turn.
          outsideStart: automatic || hub.outsideStartOf(lead) || handed.some(source => source.result !== undefined) || notes !== undefined,
          turnGuide: [brief, role, handoff, notes?.guide].filter(Boolean).join('\n\n'),
          teamMember: true,
          ...(automatic && teamFileEditsActor(team, callerActor)
            ? { teamFileEdits: () => authorizeTeamFileEdits(store, teamId, itemId, callerActor, { firstRequestId: startRequestId }) }
            : {}),
        },
      )
      await running(teamId, itemId, started.sessionId)
      await notes?.done()
    } catch (error) {
      const made = startedMemberSession(items, team, member)
      if (made) return running(teamId, itemId, made)
      return refuse((error instanceof AppError ? error.message : '').slice(0, 300) || '会话没有开始。', error)
    }
  }

  /**
   * After a restart: nothing queued is started by itself. Every queued member is held, and one whose start was under
   * way is held again, or taken as started when its 待办 shows the session.
   */
  async function restarted(): Promise<void> {
    for (const team of store.list().filter(teamOpen)) {
      const left = team.members.filter(
        member => (member.state === 'queued' && !member.held) || (member.state === 'starting' && !member.sessionId && member.queuedBy),
      )
      if (!left.length) continue
      const updated = await store
        .update(team.id, (row, at) => {
          let changed = false
          for (const member of row.members) {
            if (!left.some(one => one.itemId === member.itemId)) continue
            const made = startedMemberSession(items, row, member)
            if (member.state === 'starting' && made) {
              Object.assign(member, { sessionId: made, state: 'running', startedAt: at })
              for (const key of ['queuedBy', 'start', 'held', 'refusal'] as const) delete member[key]
            } else park(row, member, RESTARTED_QUEUED, at)
            changed = true
          }
          return changed
        })
        .catch(error => context.log(`团队 ${team.id} 的排队成员没有更新：${errorText(error)}`))
      if (updated) published(updated)
    }
  }

  return { step, settled, begin, restarted, waking }
}

export type TeamQueue = ReturnType<typeof createTeamQueue>

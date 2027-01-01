import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { AppError } from '@latch-code/sdk'
import {
  canPropose,
  isFileReference,
  readsProjectFiles,
  TEAM_LIMITS,
  TEAM_PRESET_ID,
  TEAM_PRESET_LIMITS,
  TEAM_ROLE_ID,
  teamSplitGuide,
  WORK_ITEM_LIMITS,
  WORK_PROPOSAL_LIMITS,
  type DataScope,
  type FileMention,
  type HostFeatures,
  type Message,
  type TaskSummary,
  type TeamAnswer,
  type TeamCreateAnswer,
  type TeamDeleteAnswer,
  type TeamLeadStartInput,
  type TeamMemberState,
  type TeamPreset,
  type TeamSummary,
} from '@latch-code/protocol'
import { canonicalJson, sha256Hex } from '@latch-code/core/node-kit'
import { errorText, json, jsonBody, KIB, safeDecode } from '../http-util.ts'
import { runFailureReason } from '../run-failure.ts'
import { checkedRoleDuty } from '../team-presets.ts'
import type { TeamSpecialistAssignment, TeamSpecialistRef } from '../team-specialists.ts'
import {
  authorizeTeamFileEdits,
  checkedAfter,
  derivedUuid,
  keptChoices,
  memberEnded,
  modePickOf,
  newTeamId,
  resultOf,
  roundMembers,
  roundOf,
  saidOf,
  startedMemberSession,
  stuckOf,
  teamOpen,
  outOfBoundsPaths,
  queuedPlan,
  projectMemberRoom,
  teamMemberBrief,
  teamReturnText,
  teamSummary,
  checkedName,
  distinctNames,
  nameOf,
  type TeamMemberRecord,
  type TeamRecord,
  type TeamStore,
} from '../teams.ts'
import {
  checkedAcceptance,
  checkedGoal,
  checkedOwns,
  checkedPrompt,
  checkedTitle,
  HARNESS_ID,
  ownsInput,
  type WorkItemStore,
} from '../work-items.ts'
import type { ChangeRoutes } from './changes.ts'
import type { DeviceCaller, RouteContext, RouteModule } from './registry.ts'
import { createTeamOps } from './team-ops.ts'
import type { BranchConflicts } from '../worktrees.ts'
import { createTeamMerge, mergeFor } from './team-merge.ts'
import { createTeamNotes } from './team-notes.ts'
import { actorOf, createTeamQueue } from './team-queue.ts'
import type { WorkItemRoutes } from './work-items.ts'
import type { WorkProposalRoutes } from './work-proposals.ts'
import { createTeamRounds } from './team-rounds.ts'

export interface TeamRouteDeps {
  store: TeamStore
  items: WorkItemStore
  preset?: (id: string) => TeamPreset | undefined
  specialistInstructions: (ref: TeamSpecialistRef) => string
  /**
   * Whether members start in a new worktree each: a saved project of one folder that is a Git repository. A repository
   * that refuses a worktree now still answers true, so each member is refused with the reason instead of sharing a folder.
   */
  worktrees: (projectId: string) => Promise<boolean>
  projectLimit?: (projectId: string) => number
  /** Why this Harness cannot start a member without a confirmation of its own on this Mac; undefined when it can. */
  harnessRefusal: (harnessId: string) => string | undefined
  harnessName: (harnessId: string) => string
  /**
   * The device that started a team, as it stands now, to send the results as: `gone` once it is removed, inactive or
   * without `run`; `wait` while it cannot send but may again (a phone whose verification window ended).
   */
  callerOf: (actor: TeamRecord['actor']) => DeviceCaller | 'gone' | 'wait'
  /** A person's message to a session through the checked path, marked as carrying outside content. */
  send: (
    caller: DeviceCaller,
    sessionId: string,
    input: { requestId: string; prompt: string },
    origin?: 'agent' | { teamId: string; verify: boolean },
  ) => Promise<void>
  /** Messages waiting in the session's queue, and questions waiting for the person. */
  queued: (sessionId: string) => number
  questions: (sessionId: string) => number
  /** The cancel a person's 停止 makes, with its audit and receipts. */
  cancel: (caller: DeviceCaller, sessionId: string, runId: string | undefined, res: ServerResponse) => Promise<void>
  /** A team changed: clients read again, and each named session's summary; a private one only tells the full data scope. */
  changed: (team: TeamRecord, sessionIds: readonly string[]) => void
  /**
   * A later round's message to a member, through the same checked path as a person's message, as `caller`. `agent`: the
   * lead's agent wrote it, so it is outside content for the member and carries no device's grant.
   */
  sendToMember: (
    caller: DeviceCaller,
    sessionId: string,
    input: { requestId: string; prompt: string },
    /** `guide`: execution-side text for that turn only (members' notes that had not reached it). */
    how: {
      agent: boolean
      outside: boolean
      withoutPrivateContext: boolean
      guide?: string
      verification?: true
      teamFileEdits?: () => void
    },
  ) => Promise<void>
  /** What these member sessions' agents read of their team changed: their drivers read it again. */
  membersChanged: (sessionIds: readonly string[]) => void
  /**
   * Why the lead's agent cannot send a round as the device that let it, now: that device is gone or lost `run`. The
   * person's 「让它自己派活」 is the trust in these members, so no Harness level holds a round back.
   */
  dispatchRefusal: (deviceId: string) => string | undefined
  /** Why the lead's Harness gives its agent no team tools (no agent channel); undefined when it does. */
  channelRefusal: (leadSessionId: string) => string | undefined
  /** What the lead's agent may read of its team changed: its driver reads it again. */
  rosterChanged: (leadSessionId: string) => void
  /** Starts the lead session for `POST /teams` through `startPersonSession`, optionally waiting idle or carrying a split guide. */
  startLead: (
    req: IncomingMessage,
    res: ServerResponse,
    caller: DeviceCaller,
    input: TeamLeadStartInput & {
      requestId: string
      turnGuide?: string
      teamLeadWait?: true
      autoTeam?: true
      autoTeamEdits?: true
      acceptance?: string
      autoTeamAgents?: string[]
    },
  ) => Promise<{ sessionId: string }>
  /** Records that the turn with `requestId` asked the lead to split work, so its `propose_todos` carries `teamSplit` and `acceptance`. */
  noteSplitTurn: (requestId: string, acceptance?: string, teamPresetId?: string) => void
  /** Delivers a queued or steered message to a running member session through the checked prompt path. */
  deliverToMember: (
    caller: DeviceCaller,
    sessionId: string,
    input: { requestId: string; prompt: string; queue?: boolean; steer?: boolean },
    withoutPrivateContext: boolean,
  ) => Promise<'steered' | 'queued' | 'accepted'>
  /** Files left uncommitted in a session's own worktree; undefined when it has none or it cannot be read. */
  uncommitted: (sessionId: string) => Promise<number | undefined>
  /** A trial merge of members' branches in the project's repository (`Worktrees.conflicts`), changing nothing. */
  mergeCheck: (projectId: string, branches: readonly string[]) => Promise<BranchConflicts>
  /** How often open teams are looked at, in milliseconds. */
  pollMs?: number
}

interface Parts {
  itemRoutes: Pick<WorkItemRoutes, 'createItem' | 'startItem'>
  proposals: Pick<WorkProposalRoutes, 'acceptTodos' | 'isPrivate'>
  changes?: Pick<ChangeRoutes, 'sessionTotals' | 'sessionFiles' | 'recording'>
}

const START = /^\/link\/api\/tasks\/([^/]+)\/team$/u
const ONE = /^\/link\/api\/teams\/(tem_[A-Za-z0-9_-]{22})(?:\/(stop|rounds|hold|resume|members)(?:\/([^/]+))?)?$/u
const BODY_LIMIT = 256 * KIB
/** In the snapshot: every open team, and the most recent ended ones up to this many in all. */
const SNAPSHOT_TEAMS = 32
const POLL_MS = 500
const VERIFICATION_MS = 10 * 60_000
/** A member idle with no outcome on record and no reply: after this long its Harness is taken to have ended it unsaid. */
const SILENT_END_MS = 60_000
/**
 * A member idle while its run's changes are still being put on record is read again, up to this long, so its changed
 * files (越界, the handoff, the check before the return) are its whole turn's; past it, it ends with what is there.
 */
const RECORDING_WAIT_MS = 15_000
/** A running member's tool calls are read for 「可能卡住」 at most this often. */
const STUCK_LOOK_MS = 30_000
const requestId = z.string().regex(/^[A-Za-z0-9_-]{8,128}$/u)
/** A member's start choices from its Harness's own options, bounded as `POST /tasks` bounds `config`; checked by that start. */
const startConfig = z
  .array(z.strictObject({ configId: z.string().min(1).max(128), value: z.string().max(1024) }))
  .max(16)
  .refine(entries => new Set(entries.map(entry => entry.configId)).size === entries.length, '每个设置只能选一次')
  .optional()
/** What a member starts on beside its Harness: a service's model, its Harness's own choices, or its own default model. */
const startChoices = {
  // Checked by the session's own start, as a 待办's is.
  model: z.unknown().optional(),
  config: startConfig,
  ownModel: z.literal(true).optional(),
}
type StartChoices = { model?: unknown; config?: Array<{ configId: string; value: string }>; ownModel?: true }
/** Whom a task of a list waits for: other tasks of the same list, by position (`checkedAfter`). */
const afterIndexes = z
  .array(
    z
      .number()
      .int()
      .min(0)
      .max(TEAM_LIMITS.members - 1),
  )
  .max(TEAM_LIMITS.members - 1)
  .optional()
const maxRunningInput = z.number().int().min(1).max(TEAM_LIMITS.members).optional()
const startSchema = z
  .strictObject({
    requestId,
    proposal: z
      .strictObject({
        id: z.string().regex(/^wpp_[A-Za-z0-9_-]{22}$/u),
        baseRevision: z.number().int().min(1),
        entries: z
          .array(
            z.strictObject({
              index: z
                .number()
                .int()
                .min(0)
                .max(WORK_PROPOSAL_LIMITS.entries - 1),
              title: z
                .string()
                .max(4 * KIB)
                .optional(),
              prompt: z
                .string()
                .max(WORK_ITEM_LIMITS.promptChars * 2)
                .optional(),
              harnessId: z.string().regex(HARNESS_ID).optional(),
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
              after: z
                .array(
                  z
                    .number()
                    .int()
                    .min(0)
                    .max(WORK_PROPOSAL_LIMITS.entries - 1),
                )
                .max(TEAM_LIMITS.members - 1)
                .optional(),
              ...startChoices,
            }),
          )
          .min(1)
          .max(TEAM_LIMITS.members)
          .optional(),
      })
      .optional(),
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
          after: afterIndexes,
          ...startChoices,
        }),
      )
      .min(1)
      .max(TEAM_LIMITS.members)
      .optional(),
    presetId: z.string().regex(TEAM_PRESET_ID).optional(),
    notesShared: z.boolean().optional(),
    maxRunning: maxRunningInput,
    goal: z
      .string()
      .max(TEAM_LIMITS.promptChars * 2)
      .optional(),
    acceptance: z
      .string()
      .max(TEAM_LIMITS.acceptanceChars * 2)
      .optional(),
  })
  .refine(body => (body.proposal === undefined) !== (body.tasks === undefined), '要么从一条提议开始，要么写一个任务列表')
const stopSchema = z.strictObject({ requestId })
const deleteSchema = z.strictObject({ requestId })
const taskInputSchema = z.strictObject({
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
  after: afterIndexes,
  ...startChoices,
})
const createSchema = z.strictObject({
  requestId,
  lead: z.strictObject({
    prompt: z.string().max(16_000),
    harnessId: z.string().regex(HARNESS_ID),
    workspaceId: z.string().min(1).max(64).optional(),
    mode: z.enum(['chat', 'agent']).optional(),
    model: z.unknown().optional(),
    config: startConfig,
    ownModel: z.literal(true).optional(),
    worktree: z.unknown().optional(),
    fileRefs: z.array(z.custom<FileMention>(isFileReference)).max(32).optional(),
    attachmentIds: z
      .array(z.string().regex(/^[A-Za-z0-9_-]{22}$/u))
      .max(8)
      .optional(),
  }),
  acceptance: z
    .string()
    .max(TEAM_LIMITS.acceptanceChars * 2)
    .optional(),
  goal: z
    .string()
    .max(TEAM_LIMITS.promptChars * 2)
    .optional(),
  tasks: z.array(taskInputSchema).min(1).max(TEAM_LIMITS.members).optional(),
  autoTeam: z.literal(true).optional(),
  autoTeamEdits: z.literal(true).optional(),
  autoTeamAgents: z.array(z.string().min(1).max(128)).min(1).max(TEAM_LIMITS.autoMembers).optional(),
  presetId: z.string().regex(TEAM_PRESET_ID).optional(),
  notesShared: z.boolean().optional(),
  maxRunning: maxRunningInput,
})

/**
 * Whom each chosen entry of a proposal waits for, by its position among the chosen: the person's edit (`after`, by the
 * proposal's indexes), else the names the agent gave, which must each name one entry. Refused when one names an entry
 * that is not started with it.
 */
function proposalAfter(
  chosen: ReadonlyArray<{ index: number; after?: number[] }>,
  entries: ReadonlyArray<{ name?: string; title?: string; after?: string[] } | undefined>,
): Array<number[] | undefined> {
  const position = new Map(chosen.map((edit, at) => [edit.index, at]))
  const called = (index: number) => entries[index]?.name ?? entries[index]?.title ?? '一项'
  return chosen.map(edit => {
    const indexes =
      edit.after
      ?? (entries[edit.index]?.after ?? []).map(name => {
        const found = entries.flatMap((entry, index) => (entry?.name === name ? [index] : []))
        if (found.length !== 1)
          throw new AppError(
            409,
            'team-after-invalid',
            `「${called(edit.index)}」要等的「${name}」在名单里对不上，请在名单里改一下再开始。`,
          )
        return found[0]!
      })
    if (!indexes.length) return undefined
    return indexes.map(index => {
      const at = position.get(index)
      if (at === undefined)
        throw new AppError(400, 'team-after-invalid', `「${called(edit.index)}」要等的「${called(index)}」不在这次开始的名单里。`)
      return at
    })
  })
}

/** A member's scope: the person's edit when they sent one (`[]` clears it), else what the agent proposed. */
function ownsOf(edit: string[] | undefined, proposed: string[] | undefined): { owns?: string[] } {
  const owns = edit !== undefined ? checkedOwns(edit) : proposed
  return owns ? { owns } : {}
}

/** Only the start choices that were given. */
const choicesOf = (from: StartChoices | undefined): StartChoices => ({
  ...(from?.model !== undefined ? { model: from.model } : {}),
  ...(from?.config?.length ? { config: from.config } : {}),
  ...(from?.ownModel ? { ownModel: true as const } : {}),
})

const notFound = () => new AppError(404, 'team-not-found', '找不到这个团队。')
const conflict = () => new AppError(409, 'request-conflict', '同一个请求标识不能用于不同内容。')
const teamOpenError = () => new AppError(409, 'team-open', '这个会话已有一个还没结束的团队，等它结束或停止后再开始下一个。')
const scopeRequired = () => new AppError(403, 'agent-scope-required', 'Agent 含有私有记忆，请先在电脑上允许这台设备使用。')
const RESTARTED = 'Latch 重新启动时这个成员还没有开始，没有再替你开始。'
const STOPPED_QUEUED = '团队停止了，这个成员还在排队，没有开始。'

/** A member's state from its session's summary; undefined: its first run has not been seen to end, look again. */
function observed(summary: TaskSummary, questions: number): TeamMemberState | undefined {
  if (summary.status === 'running') return 'running'
  if (summary.status === 'waiting-approval' || questions > 0) return 'waiting'
  if (summary.status === 'failed') return 'failed'
  if (summary.status === 'cancelled') return 'cancelled'
  if (summary.status === 'interrupted') return 'unknown'
  if (summary.runOutcome === 'failed') return 'failed'
  if (summary.runOutcome === 'cancelled') return 'cancelled'
  if (summary.runOutcome === 'interrupted') return 'unknown'
  return summary.runOutcome === 'completed' ? 'done' : undefined
}

/** What follows the latest instruction a member was sent; undefined while that message is not on its session's record. */
function sinceInstruction(member: Pick<TeamMemberRecord, 'sendRequestId'>, messages: readonly Message[]): readonly Message[] | undefined {
  if (!member.sendRequestId) return messages
  const from = messages.findIndex(message => message.role === 'user' && message.requestId === member.sendRequestId)
  return from < 0 ? undefined : messages.slice(from)
}

/**
 * Teams: a person starts one for a session, the lead; its members are ordinary 待办 started through the
 * 待办's own start, each on its Harness, at the same time, except those that wait for others (`after`) or for room
 * (`maxRunning`), which are queued. The Host watches them, starts a queued one as the device that queued it once the
 * ones it waits for are done (`team-queue.ts`), and, once every one has ended, sends their results to the lead as one
 * message of the device that started the team. Nothing else starts on its own: a member that had not started when the
 * Host stopped stays unstarted, and a queued one is held.
 */
export function createTeamRoutes(context: RouteContext, deps: TeamRouteDeps, parts: Parts) {
  const { store, items } = deps
  const hub = context.hub
  const scopeOf = (caller: DeviceCaller): DataScope => context.devices.get(caller.device.id)?.dataScope ?? 'work'
  const fullData = (caller: DeviceCaller) => scopeOf(caller) === 'all'
  const filesData = (caller: DeviceCaller) => readsProjectFiles(scopeOf(caller))
  /** Leads with a start under way in this process: its members are being started, so nothing else touches the team. */
  const starting = new Set<string>()
  const automaticStarts = new Map<string, Promise<void>>()
  /** Zero until the first return; after it, the end of the short window in which its lead can verify. */
  const automaticVerification = new Map<string, number>()
  /** Teams whose return is on record in this process; a later try writes no second line. */
  const returnAudited = new Set<string>()
  /** Why members of a round being returned failed, read once per end (`endedAt`), so every try sends the same words. */
  const failures = new Map<string, { endedAt: string | undefined; reason: string | undefined }>()
  const logged = new Set<string>()
  /** Members seen idle while their changes were still being recorded, since when. */
  const recordingSince = new Map<string, number>()
  /** Running members' latest tool calls of this turn, with when they were read. */
  const toolLooks = new Map<string, { at: number; tools: Parameters<typeof stuckOf>[1] }>()
  let timer: ReturnType<typeof setInterval> | undefined
  let chain: Promise<unknown> = Promise.resolve()
  let sweepWaiting = false

  /** Private once marked, and while its lead is private now. */
  const isPrivate = (team: TeamRecord) => team.private === true || hub.agentPrivate(team.leadSessionId)
  const memberReadable = (full: boolean) => (sessionId: string) => full || !hub.agentPrivate(sessionId)

  /** Every change to a team after its start takes its turn here, so a stop and a return never cross. */
  function exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = chain.then(work, work)
    chain = run.then(
      () => {},
      () => {},
    )
    return run
  }

  async function trackAutomatic(id: string, flight: Promise<void>): Promise<void> {
    automaticStarts.set(id, flight)
    try {
      await flight
    } finally {
      automaticStarts.delete(id)
    }
  }

  function visible(caller: DeviceCaller, id: string): TeamRecord {
    const team = store.get(id)
    if (!team || (isPrivate(team) && !fullData(caller))) throw notFound()
    return team
  }

  function answer(res: ServerResponse, caller: DeviceCaller, id: string, status = 200): void {
    context.recheck(caller, 'view')
    const team = visible(caller, id)
    json(
      res,
      { team: teamSummary(team, memberReadable(fullData(caller)), rounds.refusalOf(team), filesData(caller)) } satisfies TeamAnswer,
      status,
    )
  }

  function published(team: TeamRecord | undefined, sessionIds: readonly string[] = []): void {
    if (team) {
      deps.changed(team, [team.leadSessionId, ...sessionIds])
      deps.rosterChanged(team.leadSessionId)
      notes.membersChanged(team)
    }
    watch()
  }

  /** The timer runs only while a team is open. */
  function watch(): void {
    const open = store.list().some(teamOpen)
    if (open && !timer && !context.closing()) {
      timer = setInterval(sweep, deps.pollMs ?? POLL_MS)
      timer.unref()
    } else if (!open && timer) {
      clearInterval(timer)
      timer = undefined
    }
  }

  function sweep(): void {
    if (sweepWaiting || context.closing()) return
    sweepWaiting = true
    void exclusive(async () => {
      sweepWaiting = false
      for (const team of store.list().filter(teamOpen)) {
        if (context.closing()) return
        if (starting.has(team.leadSessionId)) continue
        await advance(team.id).catch(error => noteOnce(`${team.id}:advance`, `团队 ${team.id} 的状态没有更新：${errorText(error)}`))
      }
      watch()
    }).catch(error => {
      sweepWaiting = false
      context.log(`团队状态巡检失败：${errorText(error)}`)
    })
  }

  function noteOnce(key: string, text: string): void {
    if (logged.has(key)) return
    logged.add(key)
    context.log(text)
  }

  /**
   * Deleted: every Harness is mounted and has listed its sessions, and none lists it. A Harness still mounting after a
   * restart lists nothing and proves nothing.
   */
  async function gone(sessionId: string): Promise<boolean> {
    const listing = await hub.listTasksProven().catch(() => undefined)
    return listing?.complete === true && !listing.tasks.some(task => task.id === sessionId)
  }

  /** What a member's session says of it now; undefined when nothing changed or it cannot be read yet. */
  async function look(team: TeamRecord, member: TeamMemberRecord, at: string): Promise<Partial<TeamMemberRecord> | undefined> {
    const { members } = team
    if (!member.sessionId) {
      // The Host stopped between the session's start and the team recording it.
      const sessionId = startedMemberSession(items, team, member)
      return sessionId ? { sessionId, state: 'running', startedAt: at } : { state: 'unstarted', refusal: RESTARTED, endedAt: at }
    }
    const sessionId = member.sessionId
    const summary = await hub.summary(sessionId).catch(() => undefined)
    if (!summary) return (await gone(sessionId)) ? { state: 'unknown', endedAt: at } : undefined
    let state = observed(summary, deps.questions(sessionId))
    // At work again: a wait for its last turn's changes, if any, is over.
    if (state === 'running' || state === 'waiting') recordingSince.delete(member.itemId)
    if (state === 'running') {
      const stuck = await stuckNow(member, summary)
      return state === member.state && stuck === member.stuck ? undefined : { state, ...(stuck ? { stuck } : {}) }
    }
    toolLooks.delete(member.itemId)
    if (state === 'waiting') return state === member.state && !member.stuck ? undefined : { state }
    if (deps.queued(sessionId) > 0) return member.state === 'running' ? undefined : { state: 'running' }
    if (parts.changes?.recording(sessionId)) {
      const since = recordingSince.get(member.itemId) ?? context.now()
      recordingSince.set(member.itemId, since)
      if (context.now() - since < RECORDING_WAIT_MS) return undefined
    }
    recordingSince.delete(member.itemId)
    const detail = await hub.detail(sessionId).catch(() => undefined)
    if (!detail) return undefined
    // A later round: only what follows its own message counts; before that message is on record, the earlier round's
    // outcome still stands in the summary, so nothing is read from it.
    const since = sinceInstruction(member, detail.messages)
    if (!since) {
      if (context.now() - Date.parse(member.startedAt ?? at) < SILENT_END_MS) return undefined
      return { state: 'unknown', endedAt: at }
    }
    if (state === undefined) {
      // Idle with no outcome on record (a Harness that records none, or a first run not yet begun): done once it has
      // replied; with no reply it is waited for, then counted as ended nobody knows how.
      if (since.some(message => message.role === 'assistant')) state = 'done'
      else if (context.now() - Date.parse(member.startedAt ?? at) < SILENT_END_MS) return undefined
      else state = 'unknown'
    }
    const reply = since.findLast(message => message.role === 'assistant' && message.text.trim())?.text ?? ''
    const said = saidOf(reply)
    const { result, cut } = resultOf(reply)
    const diff = await parts.changes?.sessionTotals(sessionId)
    // After the totals, which wait for the run's changes to settle: the same record names the files.
    const outside = members.some(other => other.itemId !== member.itemId && other.owns)
      ? outOfBoundsPaths(
          member,
          members,
          ((await parts.changes?.sessionFiles(sessionId)) ?? []).map(file => file.path),
        )
      : []
    return {
      state,
      endedAt: at,
      ...(said ? { said } : {}),
      ...(result ? { result } : {}),
      ...(cut ? { resultCut: true as const } : {}),
      ...(summary.worktree && !summary.worktree.removed ? { branch: summary.worktree.branch.slice(0, 256) } : {}),
      ...(diff ? { diff } : {}),
      ...(outside.length ? { outOfBounds: outside } : {}),
    }
  }

  /**
   * Whether a running member may be stuck (`stuckOf`), for the person: its tool calls of this turn are read again at most
   * every `STUCK_LOOK_MS`; how long it has been quiet is read from the summary at every look.
   */
  async function stuckNow(member: TeamMemberRecord, summary: TaskSummary): Promise<TeamMemberRecord['stuck']> {
    const now = context.now()
    let seen = toolLooks.get(member.itemId)
    if (!seen || now - seen.at >= STUCK_LOOK_MS) {
      const detail = await hub.detail(member.sessionId!).catch(() => undefined)
      const since = detail && sinceInstruction(member, detail.messages)
      const tools = since
        ? since
            .filter(message => message.role === 'tool')
            .slice(-8)
            // Only what the rule reads: a call's output may be large.
            .map(({ role, toolName, state, tool }) => ({
              role,
              ...(toolName ? { toolName } : {}),
              ...(state ? { state } : {}),
              ...(tool?.input ? { tool: { input: tool.input.slice(0, 2000) } } : {}),
            }))
        : (seen?.tools ?? [])
      seen = { at: now, tools }
      toolLooks.set(member.itemId, seen)
    }
    return stuckOf(summary, seen.tools, now)
  }

  /** One team's next step: its members' states, then the return or the keep once every one has ended. */
  async function advance(id: string): Promise<void> {
    let team = store.get(id)
    if (!team || !teamOpen(team)) return
    if (!team.private && hub.agentPrivate(team.leadSessionId)) team = (await store.update(id, row => void (row.private = true))) ?? team
    if (team.state === 'running' || team.state === 'stopping') {
      const at = new Date(context.now()).toISOString()
      const changes = new Map<string, Partial<TeamMemberRecord>>()
      for (const member of team.members) {
        // Queued has no session to read; one being started has none yet, which is not a lost start; one being given notes
        // in a turn of its own is between turns.
        if (memberEnded(member) || member.state === 'queued' || queue.waking.has(member.itemId) || notes.following.has(member.itemId))
          continue
        const change = await look(team, member, at)
        if (change) changes.set(member.itemId, change)
      }
      if (changes.size) {
        const follow: string[] = []
        team = await store.update(id, row => {
          for (const member of row.members) {
            const change = changes.get(member.itemId)
            if (!change || memberEnded(member)) continue
            // Notes written for it while it was at work: it does not end yet, it gets them in a turn of their own.
            if (
              change.state === 'done'
              && !member.held
              && !member.stopAfterTurn
              && row.state === 'running'
              && notes.dueFor(row, member.itemId).length
            ) {
              follow.push(member.itemId)
              continue
            }
            Object.assign(member, change)
            if (!change.stuck) delete member.stuck
            if (!memberEnded(member)) continue
            if (!change.outOfBounds) delete member.outOfBounds
            // 「这一轮做完再停」: it ended its turn, so it is held and the round waits for the person.
            if (member.stopAfterTurn) {
              delete member.stopAfterTurn
              member.held = true
            }
          }
        })
        published(
          team,
          [...changes.values()].flatMap(change => (change.sessionId ? [change.sessionId] : [])),
        )
        // Outside the turn every team's changes take, as a round's sends are.
        for (const itemId of follow) {
          notes.following.add(itemId)
          void notes.follow(id, itemId)
        }
      }
      // Those that waited start now that the ones they waited for are done, or are held when one of those failed.
      if (team?.state === 'running') team = await queue.step(team)
      if (!team || !team.members.every(memberEnded)) return
      if (team.state === 'stopping') return keep(id, 'stopped')
      if (team.members.some(member => member.held)) return
      team = await store.update(id, row => {
        if (row.state !== 'running' || row.members.some(member => member.held)) return false
        row.state = 'returning'
      })
      published(team)
    }
    if (team?.state === 'returning') await giveBack(team)
  }

  async function keep(id: string, reason: NonNullable<TeamRecord['kept']>): Promise<void> {
    const before = store.get(id)
    if (!before || !teamOpen(before)) return
    automaticVerification.delete(id)
    // A reduction: the results stay where they are whether or not the line is written.
    await context.audit
      .append({ action: 'team.kept', actor: { listener: 'host' }, target: id, detail: { teamId: id, reason } })
      .catch(error => context.log(`审计记录写入失败（team.kept）：${errorText(error)}`))
    const team = await store.update(id, row => {
      if (!teamOpen(row)) return false
      row.state = 'kept'
      row.kept = reason
      // An ended team passes nothing more on.
      delete row.notesShared
    })
    for (const member of before.members) failures.delete(member.itemId)
    if (before.notesShared && team?.state === 'kept') await notes.ended(id, 'ended')
    published(team)
  }

  async function returned(id: string, messageId: string | undefined, verify = false): Promise<void> {
    if (verify && messageId) automaticVerification.set(id, context.now() + VERIFICATION_MS)
    else automaticVerification.delete(id)
    const team = await store.update(id, row => {
      if (row.state !== 'returning') return false
      if (!verify || !messageId) row.state = 'returned'
      if (messageId) row.returnedMessageId = messageId
    })
    for (const member of team?.members ?? []) failures.delete(member.itemId)
    published(team)
  }

  /**
   * Why this round's members failed, by `itemId`, from their own sessions: neither the record nor a device holds it. A
   * session that is `hidden` from the lead is not read, and one that cannot be read gives no reason.
   */
  async function failureReasons(team: TeamRecord, hidden: (sessionId: string) => boolean): Promise<Map<string, string>> {
    const reasons = new Map<string, string>()
    for (const member of roundMembers(team)) {
      const { itemId, sessionId, endedAt } = member
      if ((member.state !== 'failed' && member.state !== 'unknown') || !sessionId || hidden(sessionId)) continue
      let read = failures.get(itemId)
      if (!read || read.endedAt !== endedAt) {
        const detail = await hub.detail(sessionId).catch(() => undefined)
        const since = detail && sinceInstruction(member, detail.messages)
        read = { endedAt, reason: since && runFailureReason(since, detail.summary.runEnd) }
        failures.set(itemId, read)
      }
      if (read.reason) reasons.set(itemId, read.reason)
    }
    return reasons
  }

  /**
   * The results go to the lead, once: as the device that started the team, checked as its own message would be, when
   * the lead is idle with nothing queued and nothing asked. A lead that is busy, or a device that cannot send for now,
   * leaves the team `returning` for the next look. The message carries one request ID for good, and the lead's own record
   * is read for it before every try, so a try whose answer was lost is never sent again.
   */
  async function giveBack(team: TeamRecord): Promise<void> {
    const lead = team.leadSessionId
    if (hub.sessionRecord(lead)?.archived) return keep(team.id, 'lead-gone')
    const summary = await hub.summary(lead).catch(() => undefined)
    if (!summary) {
      if (await gone(lead)) await keep(team.id, 'lead-gone')
      return
    }
    if (summary.archived) return keep(team.id, 'lead-gone')
    const caller = deps.callerOf(team.actor)
    if (caller === 'gone') return keep(team.id, 'device-removed')
    if (caller === 'wait') return
    if (team.returnedMessageId) {
      const stillVerifying =
        (automaticVerification.get(team.id) ?? 0) > context.now() && (summary.status === 'running' || summary.status === 'waiting-approval')
      if (!stillVerifying) await returned(team.id, team.returnedMessageId)
      return
    }
    // Not while the lead is at work or waits for the person, nor ahead of what the person queued for it.
    if (summary.status === 'running' || summary.status === 'waiting-approval' || deps.questions(lead) > 0 || deps.queued(lead) > 0) return
    const sent = () => hub.detailRows(lead, { requestId: team.returnRequestId }).then(({ messages }) => messages[0])
    // The lead's own record is read only now, when the message would go: a try whose answer was lost left it there.
    let already: Awaited<ReturnType<typeof sent>>
    try {
      already = await sent()
    } catch {
      return
    }
    if (already) return returned(team.id, already.id)
    const now = store.get(team.id)
    if (context.closing() || now?.state !== 'returning') return
    // The check of the members' work goes with the results: made once, on its own, and waited for on later looks.
    if (!merge.ready(now, summary.workspaceId ?? 'default')) return
    team = now
    // A member that is private now, while the lead is not: its words stay in its own session.
    const hidden = (sessionId: string) => !hub.agentPrivate(lead) && hub.agentPrivate(sessionId)
    const reasons = await failureReasons(team, hidden)
    // A team that changed during those reads, as when a member was sent on, is looked at again from the start.
    if (context.closing() || store.get(team.id)?.updatedAt !== team.updatedAt) return
    // Asked after those reads: one that turned private during them is withheld too.
    const withheld = new Set(team.members.flatMap(member => (member.sessionId && hidden(member.sessionId) ? [member.sessionId] : [])))
    const withheldItems = new Set(
      team.members.flatMap(member => (member.sessionId && withheld.has(member.sessionId) ? [member.itemId] : [])),
    )
    const prompt = teamReturnText(
      {
        members: roundMembers(team),
        ...(team.goal ? { goal: team.goal } : {}),
        ...(team.acceptance ? { acceptance: team.acceptance } : {}),
      },
      deps.harnessName,
      {
        withheld,
        roster: team.members,
        reasons,
        notes: notes.forLead(team),
        ...(team.merge ? { merge: mergeFor(team.merge, withheldItems) } : {}),
      },
    )
    const once = `${team.id}:${roundOf(team)}`
    if (!returnAudited.has(once)) {
      try {
        await context.audited({
          action: 'team.returned',
          actor: context.actorOf(caller),
          target: team.id,
          detail: { teamId: team.id, leadSessionId: lead, members: roundMembers(team).length, promptHash: sha256Hex(prompt) },
        })
      } catch {
        return
      }
      returnAudited.add(once)
    }
    const verify = team.automatic === true && automaticVerification.get(team.id) === 0
    try {
      const origin = team.automatic ? { teamId: team.id, verify } : team.agentDispatched ? 'agent' : undefined
      await deps.send(caller, lead, { requestId: team.returnRequestId, prompt }, origin)
    } catch (error) {
      const code = error instanceof AppError ? error.code : undefined
      // The device lost what a message of its own needs: it is not sent as anyone else.
      if (error instanceof AppError && (error.status === 401 || error.status === 403) && code !== 'native-verification-required')
        return keep(team.id, 'device-removed')
      noteOnce(`${once}:${code ?? 'send'}`, `团队 ${team.id} 的结果还没有发给来源会话：${errorText(error)}`)
      return
    }
    await returned(team.id, (await sent().catch(() => undefined))?.id, verify)
  }

  /** The session a team may be started for: a Code session this device can read, not archived, not a page's, not a member. */
  async function leadOf(caller: DeviceCaller, sessionId: string): Promise<TaskSummary> {
    const readable = () => {
      if (hub.agentPrivate(sessionId) && !fullData(caller)) throw scopeRequired()
    }
    readable()
    const summary = await hub.summary(sessionId)
    context.recheck(caller, 'run')
    readable()
    const refuse = (message: string) => new AppError(409, 'team-lead', message)
    if (summary.agent || summary.generalChat || summary.personal || summary.automationId) throw refuse('只有代码会话可以带团队。')
    if (hub.pageOriginOf(sessionId)) throw refuse('插件页面开始的会话不能带团队。')
    if (summary.archived) throw refuse('会话已归档，先取消归档再组队。')
    if (store.memberOf(sessionId)) throw refuse('团队的成员不能再带团队。')
    return summary
  }

  /**
   * `POST /link/api/teams`: start page team creation. Creates the lead session, and either starts `tasks` at once
   * (`我来分`, lead waits idle for member results) or asks the lead's agent to propose a split (`让带队 Agent 拆`).
   * Idempotent by `(deviceId, requestId)` across retries and restarts.
   */
  async function create(req: IncomingMessage, res: ServerResponse, caller: DeviceCaller): Promise<void> {
    context.requireScope(caller, 'run')
    context.limits.classC.take(caller.device.id)
    const body = createSchema.parse(await jsonBody(req, BODY_LIMIT))
    const deviceId = caller.device.id
    if (
      (!body.autoTeam && (body.autoTeamAgents || body.autoTeamEdits))
      || (body.autoTeam
        && (body.tasks || body.maxRunning || body.goal !== undefined || body.presetId !== undefined || body.notesShared !== undefined))
    )
      throw new AppError(400, 'auto-team-input', '自动组队只需要一条任务要求。')
    const { requestId: request, ...fields } = body
    const hash = sha256Hex(canonicalJson(fields))
    const existing = store.findCreate(deviceId, request)
    if (existing) {
      context.recheck(caller, 'run')
      if (existing.hash !== hash) throw conflict()
      if ((existing.private || hub.agentPrivate(existing.leadSessionId)) && !fullData(caller)) throw scopeRequired()
      if (existing.teamId) {
        const team = visible(caller, existing.teamId)
        json(res, {
          leadSessionId: existing.leadSessionId,
          team: teamSummary(team, memberReadable(fullData(caller)), rounds.refusalOf(team), filesData(caller)),
        } satisfies TeamCreateAnswer)
        return
      }
      if (!body.tasks) {
        json(res, { leadSessionId: existing.leadSessionId } satisfies TeamCreateAnswer)
        return
      }
    }
    const acceptance = checkedAcceptance(body.acceptance)
    const goal = body.goal !== undefined ? checkedGoal(body.goal) : body.tasks ? checkedGoal(body.lead.prompt) : undefined
    if (body.lead.mode === 'chat') throw new AppError(400, 'invalid-mode', '团队的带队会话必须使用 Agent 模式。')
    const leadHarness = hub.info(body.lead.harnessId)
    if (!leadHarness || !hub.has(body.lead.harnessId))
      throw new AppError(409, 'harness-unavailable', `Harness ${body.lead.harnessId} 当前不可用`)
    if (!body.tasks && !canPropose(leadHarness))
      throw new AppError(
        409,
        'team-split-unsupported',
        `${leadHarness.capabilities.display.label} 不支持提出分工方案，请改用「我来分」或换一个带队 Agent。`,
      )
    if (body.tasks) {
      for (const task of body.tasks) {
        const prompt = checkedPrompt(task.prompt)
        if (!prompt || prompt.length > TEAM_LIMITS.promptChars)
          throw new AppError(400, 'invalid-input', `每个成员的要求要 1–${TEAM_LIMITS.promptChars} 个字符。`)
        checkedTitle(task.title)
        checkedOwns(task.owns)
        checkedRoleDuty(task.roleDuty)
      }
      // Before the lead starts: a list that cannot be started leaves no lead behind.
      const waits = checkedAfter(body.tasks.map(task => task.after))
      queuedPlan(waits, body.maxRunning).forEach((queued, index) => (queued ? keptChoices(body.tasks![index]!) : undefined))
    }
    const splitPreset = !body.tasks && !body.autoTeam && body.presetId ? deps.preset?.(body.presetId) : undefined
    if (!body.tasks && !body.autoTeam && body.presetId && !splitPreset)
      throw new AppError(404, 'team-preset-not-found', '找不到这套团队编制。')
    const leadRequestId = derivedUuid(['team-lead', deviceId, request])
    if (!body.tasks && !body.autoTeam) deps.noteSplitTurn(leadRequestId, acceptance, splitPreset?.id)
    const leadCanWait = Boolean(body.tasks && hub.acceptsTeamLeadWait(body.lead.harnessId))
    const createdLead = existing
      ? { sessionId: existing.leadSessionId }
      : await deps.startLead(req, res, caller, {
          ...(body.lead as TeamLeadStartInput),
          mode: 'agent',
          requestId: leadRequestId,
          ...(body.autoTeam
            ? {
                autoTeam: true as const,
                ...(body.autoTeamEdits ? { autoTeamEdits: body.autoTeamEdits } : {}),
                ...(acceptance ? { acceptance } : {}),
                ...(body.autoTeamAgents ? { autoTeamAgents: body.autoTeamAgents } : {}),
              }
            : !body.tasks
              ? { turnGuide: teamSplitGuide(acceptance, false, splitPreset) }
              : leadCanWait
                ? { teamLeadWait: true as const }
                : { turnGuide: '成员已开始，结果会交回。请简短确认已知晓总任务，不要自己修改文件，等成员结果交回后再核对。' }),
        })
    const leadId = createdLead.sessionId
    const leadPrivate = hub.agentPrivate(leadId)
    await store.recordCreate({
      deviceId,
      requestId: request,
      hash,
      leadSessionId: leadId,
      ...(leadPrivate ? { private: true as const } : {}),
    })
    if (!body.tasks) {
      context.recheck(caller, 'view')
      json(res, { leadSessionId: leadId } satisfies TeamCreateAnswer, existing ? 200 : 201)
      return
    }
    const startHash = sha256Hex(
      canonicalJson({
        leadId,
        tasks: body.tasks,
        ...(goal ? { goal } : {}),
        ...(acceptance ? { acceptance } : {}),
        ...(body.presetId ? { presetId: body.presetId } : {}),
        ...(body.notesShared !== undefined ? { notesShared: body.notesShared } : {}),
        ...(body.maxRunning ? { maxRunning: body.maxRunning } : {}),
      }),
    )
    const priorTeam = store.list().find(team => team.actor.deviceId === deviceId && team.request.requestId === request)
    if (priorTeam) {
      await store.recordCreate({
        deviceId,
        requestId: request,
        hash,
        leadSessionId: leadId,
        teamId: priorTeam.id,
        ...(leadPrivate ? { private: true as const } : {}),
      })
      const team = visible(caller, priorTeam.id)
      json(res, {
        leadSessionId: leadId,
        team: teamSummary(team, memberReadable(fullData(caller)), rounds.refusalOf(team), filesData(caller)),
      } satisfies TeamCreateAnswer)
      return
    }
    const lead = await leadOf(caller, leadId)
    if (starting.has(leadId) || store.openOf(leadId).length >= TEAM_LIMITS.openPerLead) throw teamOpenError()
    starting.add(leadId)
    let teamId: string
    try {
      teamId = await startMembers(
        req,
        res,
        caller,
        lead,
        {
          requestId: request,
          tasks: body.tasks,
          ...(goal ? { goal } : {}),
          ...(acceptance ? { acceptance } : {}),
          ...(body.presetId ? { presetId: body.presetId } : {}),
          ...(body.notesShared !== undefined ? { notesShared: body.notesShared } : {}),
          ...(body.maxRunning ? { maxRunning: body.maxRunning } : {}),
        },
        startHash,
      )
    } finally {
      starting.delete(leadId)
    }
    await store.recordCreate({
      deviceId,
      requestId: request,
      hash,
      leadSessionId: leadId,
      teamId,
      ...(leadPrivate ? { private: true as const } : {}),
    })
    sweep()
    context.recheck(caller, 'view')
    const team = visible(caller, teamId)
    json(
      res,
      {
        leadSessionId: leadId,
        team: teamSummary(team, memberReadable(fullData(caller)), rounds.refusalOf(team), filesData(caller)),
      } satisfies TeamCreateAnswer,
      201,
    )
  }

  async function start(req: IncomingMessage, res: ServerResponse, caller: DeviceCaller, leadId: string): Promise<void> {
    context.requireScope(caller, 'run')
    context.limits.classC.take(caller.device.id)
    const body = startSchema.parse(await jsonBody(req, BODY_LIMIT))
    const { requestId: request, ...fields } = body
    const hash = sha256Hex(canonicalJson({ leadId, ...fields }))
    const replay = () => {
      const prior = store.list().find(team => team.actor.deviceId === caller.device.id && team.request.requestId === request)
      if (prior && (prior.request.hash !== hash || prior.leadSessionId !== leadId)) throw conflict()
      return prior
    }
    const prior = replay()
    if (prior) return answer(res, caller, prior.id)
    const lead = await leadOf(caller, leadId)
    if (starting.has(leadId) || store.openOf(leadId).length >= TEAM_LIMITS.openPerLead) throw teamOpenError()
    starting.add(leadId)
    let teamId: string | undefined
    try {
      teamId = await startMembers(req, res, caller, lead, body, hash)
    } finally {
      starting.delete(leadId)
    }
    sweep()
    answer(res, caller, teamId, 201)
  }

  /** Starts a preset-backed team on an already-created Code lead session from an authorized Personal Agent dispatch. */
  async function startForLead(caller: DeviceCaller, leadId: string, raw: unknown): Promise<{ teamId: string; members: number }> {
    context.requireScope(caller, 'run')
    const body = startSchema.parse(raw)
    const { requestId: request, ...fields } = body
    const hash = sha256Hex(canonicalJson({ leadId, ...fields }))
    const prior = store.list().find(team => team.actor.deviceId === caller.device.id && team.request.requestId === request)
    if (prior) {
      if (prior.request.hash !== hash || prior.leadSessionId !== leadId) throw conflict()
      return { teamId: prior.id, members: prior.members.length }
    }
    const lead = await leadOf(caller, leadId)
    if (starting.has(leadId) || store.openOf(leadId).length >= TEAM_LIMITS.openPerLead) throw teamOpenError()
    starting.add(leadId)
    let teamId: string
    try {
      teamId = await startMembers(undefined, undefined, caller, lead, body, hash, 'agent')
    } finally {
      starting.delete(leadId)
    }
    sweep()
    return { teamId, members: store.get(teamId)?.members.length ?? 0 }
  }

  /** One auto-start, after the Host has checked who explicitly requested this split and which turn proposed it. */
  async function startAutomatic(
    caller: DeviceCaller,
    lead: TaskSummary,
    request: string,
    proposal: {
      id: string
      revision: number
      count: number
      messageId: string
      goal: string
      edits?: true
      acceptance?: string
      specialists?: readonly (TeamSpecialistAssignment | undefined)[]
    },
    authorize: () => void,
  ): Promise<void> {
    const leadId = lead.id
    const teamRequestId = derivedUuid(['auto-team', caller.device.id, leadId, request])
    if (store.list().some(team => team.actor.deviceId === caller.device.id && team.request.requestId === teamRequestId)) return
    await context.assertSessionInput(caller, leadId)
    if (starting.has(leadId) || store.openOf(leadId).length >= TEAM_LIMITS.openPerLead) throw teamOpenError()
    authorize()
    starting.add(leadId)
    try {
      const row = items.proposal(proposal.id)
      const usableWorkerHarness = (id: string | undefined): id is string => {
        if (!id || !hub.has(id) || hub.trustOf(id)?.kind === 'plugin' || deps.harnessRefusal(id) !== undefined) return false
        const info = hub.info(id)
        return Boolean(info && info.status === 'ready' && info.modes.includes('agent'))
      }
      const body = {
        requestId: teamRequestId,
        goal: proposal.goal,
        proposal: {
          id: proposal.id,
          baseRevision: proposal.revision,
          entries: Array.from({ length: proposal.count }, (_, index) => {
            const specialist = proposal.specialists?.[index]
            const proposedHarness = row?.entries?.[index]?.harnessId
            const harnessId =
              [proposedHarness, specialist?.harnessId, lead.harnessId, 'standard'].find(usableWorkerHarness) ?? lead.harnessId
            return { index, harnessId, ...(specialist ? { name: nameOf(specialist.name) } : {}) }
          }),
        },
        ...(proposal.acceptance ? { acceptance: proposal.acceptance } : {}),
      }
      const hash = sha256Hex(canonicalJson({ leadId, ...body, ...(proposal.edits ? { automaticEdits: true } : {}) }))
      await startMembers(undefined, undefined, caller, lead, body, hash, {
        messageId: proposal.messageId,
        ...(proposal.edits ? { edits: proposal.edits } : {}),
        specialists: proposal.specialists?.map(specialist => specialist?.ref),
        authorize,
      })
    } finally {
      starting.delete(leadId)
      sweep()
    }
  }

  /** The members' 待办, the team's record, then every member's start at once. Answers the team's ID. */
  async function startMembers(
    req: IncomingMessage | undefined,
    res: ServerResponse | undefined,
    caller: DeviceCaller,
    lead: TaskSummary,
    body: z.infer<typeof startSchema>,
    hash: string,
    origin?:
      | 'agent'
      | {
          messageId: string
          edits?: true
          specialists?: readonly (TeamSpecialistRef | undefined)[] | undefined
          authorize: () => void
        },
  ): Promise<string> {
    const automatic = origin === 'agent' ? undefined : origin
    const leadId = lead.id,
      deviceId = caller.device.id,
      projectId = lead.workspaceId ?? 'default'
    const derived = (kind: string, index?: number) => sha256Hex(canonicalJson([kind, deviceId, leadId, body.requestId, index ?? 0]))
    const memberRequest = (index: number) => derivedUuid(['team-member', deviceId, leadId, body.requestId, index])
    const goalText = body.goal?.trim() ? checkedGoal(body.goal) : undefined
    const row = body.proposal ? items.proposal(body.proposal.id) : undefined
    const acceptance = body.acceptance !== undefined ? checkedAcceptance(body.acceptance) : row?.acceptance
    const presetId = body.presetId ?? row?.teamPresetId
    const preset = presetId ? deps.preset?.(presetId) : undefined
    let plan: Array<
      {
        index?: number
        title?: string
        prompt?: string
        harnessId: string
        name?: string
        roleId?: string
        roleDuty?: string
        owns?: string[]
        after?: number[]
      } & StartChoices
    >
    // A retry of a start whose members were all refused: its entries were accepted then, and are those 待办 now.
    const acceptedBefore = body.proposal ? items.receipt('accept', deviceId, derived('team-accept'))?.itemIds : undefined
    if (body.proposal) {
      if (!row?.entries || (parts.proposals.isPrivate(row) && !fullData(caller)))
        throw new AppError(404, 'proposal-not-found', '找不到这条提议。')
      if (row.from.sessionId !== leadId)
        throw new AppError(409, 'team-proposal', '这条提议不是这个会话提出的，不能从它开始这个会话的团队。')
      if (acceptedBefore) {
        const made = acceptedBefore.map(id => items.get(id))
        if (made.some(item => !item)) throw new AppError(409, 'proposal-decided', '这条提议已经处理过了。')
        // What each was to start on comes with the retry, as the first request named it.
        const chosen =
          body.proposal.entries ?? acceptedBefore.map(itemId => ({ index: row.entries!.findIndex(entry => entry.itemId === itemId) }))
        const waits = proposalAfter(chosen, row.entries)
        plan = made.map((item, index) => {
          const entryEdit = body.proposal!.entries?.[index]
          const roleDuty = checkedRoleDuty(entryEdit?.roleDuty)
          return {
            ...choicesOf(entryEdit),
            index,
            title: item!.title,
            ...(row.entries?.[index]?.name ? { name: row.entries[index].name } : {}),
            ...(entryEdit?.roleId ? { roleId: entryEdit.roleId } : {}),
            ...(roleDuty ? { roleDuty } : {}),
            ...ownsOf(entryEdit?.owns, row.entries?.[index]?.owns),
            ...(waits[index] ? { after: waits[index] } : {}),
            harnessId: item!.harnessId ?? lead.harnessId,
          }
        })
      } else {
        if (row.revision !== body.proposal.baseRevision) throw new AppError(409, 'proposal-changed', '提议已有变化，请刷新后再试。')
        const pending = row.entries.flatMap((entry, index) => (entry.state === 'pending' ? [index] : []))
        const chosen: Array<
          {
            index: number
            title?: string
            prompt?: string
            harnessId?: string
            name?: string
            roleId?: string
            roleDuty?: string
            owns?: string[]
            after?: number[]
          } & StartChoices
        > = body.proposal.entries ?? pending.map(index => ({ index }))
        if (new Set(chosen.map(edit => edit.index)).size !== chosen.length) throw new AppError(400, 'invalid-input', '同一项只能开始一次。')
        if (!chosen.length || chosen.some(edit => !pending.includes(edit.index)))
          throw new AppError(409, 'proposal-decided', '这条提议已经处理过了。')
        // A member runs on the Harness its entry names; one that names none runs on the lead's.
        // The name the agent gave each piece of work, unless the person renamed it here.
        // The scope and whom it waits for too, unless the person changed them here (`[]` clears either).
        const waits = proposalAfter(chosen, row.entries)
        plan = chosen.map(({ owns: _owns, after: _after, roleDuty: rawDuty, ...edit }, at) => {
          const roleDuty = checkedRoleDuty(rawDuty)
          return {
            ...edit,
            ...(roleDuty ? { roleDuty } : {}),
            harnessId: edit.harnessId ?? row.entries![edit.index]!.harnessId ?? lead.harnessId,
            name: checkedName(edit.name) ?? row.entries![edit.index]!.name,
            ...ownsOf(_owns, row.entries![edit.index]!.owns),
            ...(waits[at] ? { after: waits[at] } : {}),
          }
        })
      }
    } else {
      plan = body.tasks!.map(task => {
        const prompt = checkedPrompt(task.prompt)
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
          ...(task.after?.length ? { after: task.after } : {}),
          ...choicesOf(task),
        }
      })
    }
    if (plan.length > TEAM_LIMITS.members) throw new AppError(400, 'invalid-input', `一个团队最多 ${TEAM_LIMITS.members} 个成员。`)
    const waits = checkedAfter(plan.map(member => member.after))
    // A project slot may be claimed by another team before the records are saved.
    const kept = plan.map(member => keptChoices(member))
    const goal = goalText ?? row?.goal
    const leadPrivate = () => hub.agentPrivate(leadId)
    if (automatic?.specialists?.some(Boolean) && !(leadPrivate() && fullData(caller))) throw scopeRequired()
    const outsideStart = automatic !== undefined || hub.outsideStartOf(leadId) || row?.external === true
    const worktree = await deps.worktrees(projectId)
    if (automatic && projectId !== 'default' && !worktree)
      throw new AppError(409, 'auto-team-project', '自动组队需要为每个成员创建独立工作树。')
    automatic?.authorize()
    context.recheck(caller, 'run')
    const id = newTeamId()
    // Executing: nothing is accepted, made or started without the line.
    try {
      await context.audited({
        action: 'team.started',
        actor: context.actorOf(caller),
        target: id,
        detail: {
          teamId: id,
          leadSessionId: leadId,
          members: plan.length,
          harnessIds: [...new Set(plan.map(member => member.harnessId))],
          ...(row ? { proposalId: row.id } : {}),
          ...(presetId ? { presetId } : {}),
          ...(automatic ? { automatic: true as const } : {}),
          ...(automatic?.edits ? { automaticEdits: automatic.edits } : {}),
        },
      })
      if (body.notesShared === true)
        await context.audited({
          action: 'team.notes.allowed',
          actor: context.actorOf(caller),
          target: id,
          detail: { teamId: id, leadSessionId: leadId },
        })
    } catch {
      throw new AppError(503, 'audit-unavailable', '审计记录暂时无法保存，团队没有开始，请重试。')
    }
    automatic?.authorize()
    // The members' 待办: a proposal's entries accepted as edited, in the lead's project; or one 待办 per task written.
    let itemIds: string[]
    if (acceptedBefore) itemIds = acceptedBefore
    else if (body.proposal) {
      const accepted = await parts.proposals.acceptTodos(caller, body.proposal.id, {
        requestId: derived('team-accept'),
        baseRevision: body.proposal.baseRevision,
        entries: plan.map(member => ({
          index: member.index!,
          ...(member.title !== undefined ? { title: member.title } : {}),
          ...(member.prompt !== undefined ? { prompt: member.prompt } : {}),
          harnessId: member.harnessId,
          projectId,
        })),
      })
      itemIds = accepted.itemIds
    } else {
      itemIds = []
      for (const [index, member] of plan.entries()) {
        const made = await parts.itemRoutes.createItem(
          res,
          caller,
          {
            requestId: derived('team-item', index),
            title: member.title!,
            prompt: member.prompt!,
            projectId,
            harnessId: member.harnessId,
          },
          leadPrivate(),
        )
        itemIds.push(made.item.id)
      }
    }
    if (itemIds.length !== plan.length) throw new AppError(409, 'proposal-decided', '这条提议已经处理过了。')
    context.recheck(caller, 'run')
    const messageId =
      automatic?.messageId ?? row?.from.messageId ?? (await hub.detailRows(leadId, 'last-turn').catch(() => undefined))?.messages.at(-1)?.id
    const actor = actorOf(caller)
    // Two tasks that begin alike are told apart by name everywhere the team is shown or described.
    const names = distinctNames(
      itemIds.map((itemId, index) => plan[index]!.name ?? nameOf(items.get(itemId)?.title ?? plan[index]!.title ?? '成员')),
    )
    const team = await store.transact((draft, at) => {
      automatic?.authorize()
      if (draft.some(one => one.actor.deviceId === deviceId && one.request.requestId === body.requestId)) throw conflict()
      if (draft.filter(one => one.leadSessionId === leadId && teamOpen(one)).length >= TEAM_LIMITS.openPerLead) throw teamOpenError()
      if (draft.length >= TEAM_LIMITS.stored && draft.every(teamOpen))
        throw new AppError(409, 'team-store-full', '这台电脑上的团队记录已满，请先等一些结束。')
      const memberProject = (key: string, sessionId?: string, leadSessionId?: string) => {
        const own = sessionId ? hub.projectOf(sessionId) : undefined
        if (own && own !== 'default') return own
        const item = items.get(key)?.projectId
        if (item && item !== 'default') return item
        const lead = leadSessionId ? hub.projectOf(leadSessionId) : undefined
        return lead ?? own ?? item
      }
      const capacity = worktree ? projectMemberRoom(draft, projectId, deps.projectLimit?.(projectId), memberProject) : Infinity
      const queued = queuedPlan(waits, Math.min(body.maxRunning ?? Infinity, capacity))
      const record: TeamRecord = {
        id,
        leadSessionId: leadId,
        ...(messageId ? { messageId } : {}),
        ...(row ? { proposalId: row.id } : {}),
        ...(preset ? { presetId: preset.id, presetName: preset.name } : presetId ? { presetId } : {}),
        ...(origin === 'agent' ? { agentDispatched: true as const } : {}),
        ...(automatic ? { automatic: true as const, automaticProjectId: projectId, automaticMembers: itemIds } : {}),
        ...(automatic?.edits ? { automaticEdits: automatic.edits, automaticEditsActor: actor } : {}),
        ...(goal ? { goal } : {}),
        ...(acceptance ? { acceptance } : {}),
        ...(body.notesShared === true ? { notesShared: { ...actor, at } } : {}),
        actor,
        request: { requestId: body.requestId, hash },
        ...(leadPrivate() ? { private: true as const } : {}),
        members: itemIds.map((itemId, index) => {
          const chosenMode = modePickOf(plan[index]!.config, hub.info(plan[index]!.harnessId))
          const prompt = automatic ? row?.entries?.[index]?.prompt : (items.get(itemId)?.prompt ?? plan[index]!.prompt)
          const after = waits[index]?.map(position => itemIds[position]!)
          const specialist = automatic?.specialists?.[index]
          return {
            itemId,
            ...(specialist ? { specialist } : {}),
            title: items.get(itemId)?.title ?? plan[index]!.title ?? '成员',
            name: names[index]!,
            ...(plan[index]!.roleId ? { roleId: plan[index]!.roleId } : {}),
            ...(plan[index]!.roleDuty ? { roleDuty: plan[index]!.roleDuty } : {}),
            harnessId: plan[index]!.harnessId,
            ...(chosenMode ? { mode: chosenMode } : {}),
            ...(plan[index]!.owns ? { owns: plan[index]!.owns } : {}),
            ...(after ? { after } : {}),
            ...(prompt ? { prompt } : {}),
            ...(queued[index] ? { queuedBy: actor, ...(kept[index] ? { start: kept[index] } : {}) } : {}),
            ...(automatic && !queued[index] ? { startRequest: { deviceId, requestId: randomUUID(), automatic: true as const } } : {}),
            state: queued[index] ? ('queued' as const) : ('starting' as const),
          }
        }),
        ...(body.maxRunning ? { maxRunning: body.maxRunning } : {}),
        state: 'running',
        returnRequestId: derivedUuid(['team-return', id]),
        createdAt: at,
        updatedAt: at,
      }
      draft.push(record)
      return { result: record, changed: true }
    })
    const refusals: unknown[] = []
    const flight = Promise.all(
      team.members.map(async (member, index) => {
        // Queued: the Host starts it once those it waits for are done, or room is made (`queue.step`).
        if (member.state === 'queued') return
        let sessionId: string | undefined
        let refusal: string | undefined
        try {
          if (automatic && store.get(id)?.state !== 'running') throw new AppError(409, 'team-stopped', STOPPED_QUEUED)
          const unconfirmed = deps.harnessRefusal(member.harnessId)
          if (unconfirmed) throw new AppError(409, 'harness-unconfirmed', unconfirmed)
          const item = items.get(member.itemId)
          if (!item) throw new AppError(404, 'item-not-found', '找不到这条待办。')
          // Its own new worktree where the project takes them and the Harness works in files; never the lead's mode or model.
          const harness = hub.info(member.harnessId)
          const ownTree = worktree && harness?.modes.includes('agent') === true
          if (automatic && projectId !== 'default' && !ownTree)
            throw new AppError(409, 'auto-team-project', '自动组队需要为每个成员创建独立工作树。')
          const choices = plan[index]!
          if (member.specialist && !(leadPrivate() && fullData(caller))) throw scopeRequired()
          const brief = teamMemberBrief(team, index, deps.harnessName, { ownTree, notes: harness !== undefined && canPropose(harness) })
          const role = member.specialist ? deps.specialistInstructions(member.specialist) : ''
          const startRequestId = member.startRequest?.requestId ?? memberRequest(index)
          const started = await parts.itemRoutes.startItem(
            req,
            res,
            caller,
            member.itemId,
            {
              requestId: startRequestId,
              // Automatic start uses the to-do as accepted, before later edits.
              baseRevision: automatic ? 1 : item.revision,
              workspaceId: projectId,
              harnessId: member.harnessId,
              ...(ownTree ? { worktree: true } : {}),
              // The person's own choice for this member's Harness; never the lead's.
              ...choicesOf(choices),
            },
            {
              // A lead that is not private gets its members' replies: they start without private context.
              withoutPrivateContext: automatic !== undefined || !leadPrivate(),
              ...(automatic || team.agentDispatched ? { withoutDeviceGrant: true as const } : {}),
              ...(leadPrivate() ? { privateFrom: `team:${leadId}` } : {}),
              outsideStart,
              // Its first turn only, beside its own prompt: the team it is part of and what each member owns.
              turnGuide: role ? `${brief}\n\n${role}` : brief,
              teamMember: true,
              ...(team.automaticEdits
                ? { teamFileEdits: () => authorizeTeamFileEdits(store, id, member.itemId, actor, { firstRequestId: startRequestId }) }
                : {}),
            },
          )
          sessionId = started.sessionId
        } catch (error) {
          sessionId = startedMemberSession(items, team, member)
          if (!sessionId) {
            refusals[index] = error
            refusal = (error instanceof AppError ? error.message : '').slice(0, 300) || '会话没有开始。'
          }
        }
        const done = await store
          .update(id, (record, at) => {
            const target = record.members[index]!
            if (sessionId) Object.assign(target, { sessionId, state: 'running', startedAt: at })
            else Object.assign(target, { state: 'unstarted', refusal, endedAt: at })
          })
          .catch(() => undefined)
        published(done, sessionId ? [sessionId] : [])
      }),
    ).then(() => {})
    if (automatic) automaticVerification.set(id, 0)
    const tracked = automatic ? trackAutomatic(id, flight) : flight
    published(team)
    await tracked
    const settled = store.get(id)
    if (!automatic && settled && !settled.members.some(member => member.sessionId)) {
      // No member started: no team is kept, and the first refusal is the answer.
      await store.transact(draft => {
        const index = draft.findIndex(one => one.id === id)
        if (index >= 0) draft.splice(index, 1)
        return { result: undefined, changed: index >= 0 }
      })
      published(settled)
      throw refusals.find(error => error !== undefined) ?? new AppError(409, 'team-unstarted', '没有一个成员开始，团队没有建立。')
    }
    return id
  }

  /** 停止: every member still at work is cancelled as a person's 停止 would; the results are kept, never sent. */
  async function stop(req: IncomingMessage, res: ServerResponse, caller: DeviceCaller, id: string): Promise<void> {
    context.requireScope(caller, 'run')
    context.limits.classC.take(caller.device.id)
    stopSchema.parse(await jsonBody(req))
    const current = visible(caller, id)
    if (current.kept === 'stopped' || current.state === 'stopping') return answer(res, caller, id)
    if (!teamOpen(current)) throw new AppError(409, 'team-ended', '这个团队已经结束了。')
    if (starting.has(current.leadSessionId) && !current.automatic) throw new AppError(409, 'team-starting', '团队正在开始，稍后再停止。')
    context.recheck(caller, 'run')
    await context.audited({ action: 'team.stopped', actor: context.actorOf(caller), target: id, detail: { teamId: id } }, res)
    const team = await exclusive(async () => {
      context.recheck(caller, 'run')
      automaticVerification.delete(id)
      const marked = await store.update(id, (row, at) => {
        if (!teamOpen(row) || row.state === 'stopping') return false
        row.state = 'stopping'
        for (const member of row.members) {
          delete member.held
          delete member.stopAfterTurn
          // Never started, and now never will be: it ends here, so the team can be kept.
          if (member.state === 'queued') {
            member.state = 'unstarted'
            member.refusal = STOPPED_QUEUED
            member.endedAt = at
            delete member.queuedBy
            delete member.start
          }
        }
        // Stopping a team also takes back what its lead's agent was let do, and what its members' notes may reach.
        delete row.dispatch
        delete row.notesShared
      })
      if (marked?.state === 'stopping' && current.dispatch) void rounds.dispatchEnded(id, 'stopped')
      if (marked?.state === 'stopping' && current.notesShared) void notes.ended(id, 'stopped')
      if (marked?.state === 'stopping') published(marked)
      return marked
    })
    // Outside the turn every team's changes take: a Harness slow to stop one member holds nothing else up. A member
    // the Host was starting has its session by now, and is stopped with the rest.
    if (team?.state === 'stopping') await Promise.all([queue.settled(id), automaticStarts.get(id)])
    const stopping = store.get(id)
    if (stopping?.state === 'stopping')
      await Promise.all(
        stopping.members.map(async member => {
          if (!member.sessionId || memberEnded(member)) return
          const runId = (await hub.summary(member.sessionId).catch(() => undefined))?.runId
          await deps
            .cancel(caller, member.sessionId, runId, res)
            .catch(error => context.log(`团队 ${id} 的一个成员没有停下：${errorText(error)}`))
        }),
      )
    // A member whose Harness has not settled yet leaves the team `stopping`; the watcher keeps it once it has.
    await exclusive(() => advance(id))
    answer(res, caller, id)
  }

  /** Removes a settled (`returned` or `kept`) team record while leaving its member sessions and files untouched. */
  async function remove(req: IncomingMessage, res: ServerResponse, caller: DeviceCaller, id: string): Promise<void> {
    context.requireScope(caller, 'run')
    context.limits.classC.take(caller.device.id)
    const body = deleteSchema.parse(await jsonBody(req, BODY_LIMIT))
    const deviceId = caller.device.id
    const prior = store.findDelete(deviceId, body.requestId)
    if (prior) {
      context.recheck(caller, 'run')
      if (prior.teamId !== id) throw conflict()
      if (prior.private && !fullData(caller)) throw notFound()
      json(res, { deleted: true, id } satisfies TeamDeleteAnswer)
      return
    }
    const current = visible(caller, id)
    if (teamOpen(current)) throw new AppError(409, 'team-still-open', '团队还在进行中，请先结束团队后再删除。')
    if (starting.has(current.leadSessionId)) throw new AppError(409, 'team-starting', '团队正在开始或派活，稍后再试。')
    const removed = await exclusive(async () => {
      context.recheck(caller, 'run')
      const replayed = store.findDelete(deviceId, body.requestId)
      if (replayed) {
        if (replayed.teamId !== id) throw conflict()
        if (replayed.private && !fullData(caller)) throw notFound()
        return undefined
      }
      const live = store.get(id)
      if (!live || (isPrivate(live) && !fullData(caller))) throw notFound()
      if (teamOpen(live)) throw new AppError(409, 'team-still-open', '团队还在进行中，请先结束团队后再删除。')
      if (starting.has(live.leadSessionId)) throw new AppError(409, 'team-starting', '团队正在开始或派活，稍后再试。')
      automaticVerification.delete(id)
      const result = await store.remove(
        id,
        {
          deviceId,
          requestId: body.requestId,
          ...(isPrivate(live) ? { private: true as const } : {}),
        },
        row => {
          if (teamOpen(row)) throw new AppError(409, 'team-still-open', '团队还在进行中，请先结束团队后再删除。')
        },
      )
      return result.removed
    })
    if (removed) {
      await context.audited({ action: 'team.deleted', actor: context.actorOf(caller), target: id, detail: { teamId: id } }, res)
      if (removed.dispatch) void rounds.dispatchEnded(id, 'stopped')
      if (removed.notesShared) void notes.ended(id, 'ended')
      const memberSessions = removed.members.map(member => member.sessionId).filter((session): session is string => session !== undefined)
      published(removed, [removed.leadSessionId, ...memberSessions])
    }
    json(res, { deleted: true, id } satisfies TeamDeleteAnswer)
  }

  /** The teams this device may read, for the snapshot: open ones, then the most recent ended ones. */
  function summaries(scope: DataScope | undefined): TeamSummary[] {
    const readable = store.list().filter(team => scope === 'all' || !isPrivate(team))
    const open = readable.filter(teamOpen)
    const ended = readable
      .filter(team => !teamOpen(team))
      .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, Math.max(0, SNAPSHOT_TEAMS - open.length))
    return [...open, ...ended].map(team =>
      teamSummary(team, memberReadable(scope === 'all'), rounds.refusalOf(team), readsProjectFiles(scope ?? 'work')),
    )
  }

  context.lifecycle.on('runSettled', ({ sessionId }) => {
    if (store.memberOf(sessionId) || store.openOf(sessionId).length) sweep()
  })
  context.lifecycle.on('hostStopping', () => {
    if (timer) clearInterval(timer)
    timer = undefined
  })
  const notes = createTeamNotes({ context, deps, exclusive, published, sweep })
  const merge = createTeamMerge({
    store,
    now: () => context.now(),
    log: noteOnce,
    files: async sessionId => (await parts.changes?.sessionFiles(sessionId)) ?? undefined,
    mergeCheck: deps.mergeCheck,
    uncommitted: deps.uncommitted,
  })
  const queue = createTeamQueue({
    context,
    deps,
    itemRoutes: parts.itemRoutes,
    ...(parts.changes ? { changes: parts.changes } : {}),
    published,
    sweep,
    notes,
  })
  const rounds = createTeamRounds({
    context,
    deps,
    exclusive,
    starting,
    published,
    visible,
    answer,
    sweep,
    fullData,
    notes,
    trackAutomatic,
    verificationOpen: team => (automaticVerification.get(team.id) ?? 0) > context.now(),
    verificationUsed: teamId => void automaticVerification.delete(teamId),
  })
  const ops = createTeamOps({
    context,
    deps,
    itemRoutes: parts.itemRoutes,
    exclusive,
    starting,
    published,
    visible,
    answer,
    advance,
    sweep,
    leadOf,
    fullData,
    queue,
    notes,
  })
  // Nothing queued starts by itself after a restart: held first, in the turn before any look at the teams.
  void exclusive(() => queue.restarted())
  // Teams left open by the last run of the Host are taken up again: their members' states, then the return.
  watch()

  const module: RouteModule = {
    features: () => ({ teams: true, autoTeam: true, autoTeamEdits: true }) satisfies HostFeatures,
    async route({ req, res, caller, path, method }) {
      const lead = START.exec(path)
      if (lead) {
        if (method !== 'POST') return false
        context.requireScope(caller, 'view')
        const leadId = safeDecode(lead[1]!)
        if (leadId.length > 256) throw new AppError(400, 'invalid-session', '会话标识过长')
        await start(req, res, caller, leadId)
        return true
      }
      if (!path.startsWith('/link/api/teams')) return false
      context.requireScope(caller, 'view')
      if (path === '/link/api/teams' && method === 'POST') {
        await create(req, res, caller)
        return true
      }
      const match = ONE.exec(path)
      if (!match) throw notFound()
      const id = match[1]!
      const sub = match[2]
      const extra = match[3] ? safeDecode(match[3]) : undefined
      if (!sub && method === 'GET') answer(res, caller, id)
      else if (!sub && method === 'PATCH') await rounds.change(req, res, caller, id)
      else if (!sub && method === 'DELETE') await remove(req, res, caller, id)
      else if (sub === 'stop' && !extra && method === 'POST') await stop(req, res, caller, id)
      else if (sub === 'rounds' && !extra && method === 'POST') await rounds.start(req, res, caller, id)
      else if (sub === 'hold' && !extra && method === 'POST') await ops.hold(req, res, caller, id)
      else if (sub === 'resume' && !extra && method === 'POST') await ops.resume(req, res, caller, id)
      else if (sub === 'members' && !extra && method === 'POST') await ops.addMembers(req, res, caller, id)
      else if (sub === 'members' && extra && method === 'POST') await ops.memberAction(req, res, caller, id, extra)
      else throw new AppError(404, 'not-found', '接口不存在。')
      return true
    },
  }
  return {
    module,
    summaries,
    startAutomatic,
    startForLead,
    isPrivate,
    sweep,
    roster: rounds.roster,
    dispatch: rounds.dispatch,
    memberView: notes.memberView,
    note: notes.note,
    revokeVerificationForLead(sessionId: string): void {
      for (const team of store.openOf(sessionId)) automaticVerification.delete(team.id)
    },
    async devicesChanged(): Promise<void> {
      for (const id of automaticVerification.keys()) {
        const team = store.get(id)
        const caller = team ? deps.callerOf(team.actor) : 'gone'
        if (caller === 'gone' || (caller !== 'wait' && team && isPrivate(team) && !fullData(caller))) automaticVerification.delete(id)
      }
      await rounds.devicesChanged()
      await notes.devicesChanged()
    },
    close: () => (timer ? clearInterval(timer) : undefined),
  }
}

export type TeamRoutes = ReturnType<typeof createTeamRoutes>

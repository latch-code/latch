import {
  TEAM_LIMITS,
  TEAM_RETURN_HEADING,
  canPropose,
  isBackingSession,
  type CustomAgentSummary,
  type DeviceScope,
  type FileMention,
  type HarnessInfo,
  type HostCatalog,
  type Message,
  type ModelRef,
  type PermissionTier,
  type TaskSummary,
  type TeamMemberState,
  type TeamRoleSpeed,
  type TeamRoleThinking,
  type TeamStartConfig,
  type TeamStartInput,
  type TeamSummary,
  type TeamTaskInput,
} from '@latch-code/protocol'
import type { StatusTone } from '@latch-code/ui'
import type { MemberPick } from './memberModel.ts'

/** A team whose results have neither gone back nor been kept: its session starts no other meanwhile. */
export const teamOpen = (team: Pick<TeamSummary, 'state'>): boolean =>
  team.state === 'running' || team.state === 'stopping' || team.state === 'returning'

/** The teams this session started, oldest first. */
export const teamsOf = (teams: readonly TeamSummary[] | undefined, sessionId: string): TeamSummary[] =>
  (teams ?? []).filter(team => team.leadSessionId === sessionId).toSorted((a, b) => a.createdAt.localeCompare(b.createdAt))

/**
 * Whether the page offers this session a team: a Code session that is not archived, is not a member itself, and has no
 * team still open. The Host checks again (`team-lead`, `team-open`).
 */
export function canStartTeam(
  summary: Pick<
    TaskSummary,
    'id' | 'agent' | 'generalChat' | 'personal' | 'archived' | 'teamOf' | 'reviewOf' | 'roomOf' | 'projectCoordinatorOf' | 'origin'
  >,
  teams: readonly TeamSummary[] | undefined,
): boolean {
  if (
    summary.agent
    || summary.generalChat
    || summary.personal
    || summary.archived
    || summary.teamOf
    || isBackingSession(summary)
    || summary.origin
  )
    return false
  return !(teams ?? []).some(team => team.leadSessionId === summary.id && teamOpen(team))
}

export function supportsAutoTeam(catalog: HostCatalog | undefined, harness: HarnessInfo | undefined): boolean {
  return Boolean(
    catalog?.features?.autoTeam === true && harness && harness.status === 'ready' && harness.modes.includes('agent') && canPropose(harness),
  )
}

export function supportsAutoTeamEdits(
  catalog: Pick<HostCatalog, 'features'>,
  scopes: ReadonlySet<DeviceScope>,
  harness?: Pick<HarnessInfo, 'id'> | undefined,
): boolean {
  return catalog.features?.autoTeamEdits === true && scopes.has('approve:standard') && (!harness || harness.id === 'standard')
}

/** The server verifies the actual project and worktree again when it starts members. */
export function canHostAutoTeam(catalog: HostCatalog, workspaceId: string | undefined): boolean {
  if (!workspaceId || workspaceId === 'default') return catalog.sessionFolders === true
  const workspace = catalog.workspaces.find(item => item.id === workspaceId)
  return !!workspace && !workspace.unavailable && workspace.branch !== undefined && (workspace.folders?.length ?? 1) === 1
}

export function teamSpecialists(agents: readonly CustomAgentSummary[] | undefined, owner?: string): CustomAgentSummary[] {
  return agents?.filter(agent => agent.available && !agent.workComputer && agent.id !== owner) ?? []
}

/**
 * One row of the list a person writes or edits from a split proposal: the whole text is what the member is asked, its
 * first line the title. `pick`: what the person changed of what a new session of that Harness starts on (including permission).
 */
export interface TeamRow {
  id: string
  text: string
  harnessId: string
  name?: string | undefined
  /** Preset role slot ID (`rol_…`), standing role duty, and optional linked Personal Agent ID. */
  roleId?: string | undefined
  roleDuty?: string | undefined
  customAgentId?: string | undefined
  thinking?: TeamRoleThinking | undefined
  speed?: TeamRoleSpeed | undefined
  permissionTier?: PermissionTier | undefined
  /** Temporarily skipped (`轮空`) for this run when starting from a preset roster. */
  skipped?: boolean | undefined
  /** The scope as typed: paths separated by spaces, commas, 「、」 or line ends (`ownsOf`). */
  owns?: string | undefined
  /** The rows (`id`) it waits for: it starts once they are done. */
  after?: string[] | undefined
  pick?: MemberPick | undefined
  refs?: FileMention[] | undefined
  /** Proposal entry metadata when this row originated from an agent's `propose_todos`. */
  proposalEntry?: { index: number; read: { title: string; prompt: string; owns?: string[] | undefined } } | undefined
}

/** How the person splits work: asking the lead agent to propose a split, or writing/editing the member list directly. */
export type TeamSplitWay = 'agent' | 'manual' | 'auto'

/**
 * The Harness a new row starts with: this session's for the first row, then one no row uses yet, then the least used.
 * Among equals this session's comes first, then the order they are listed in. None when no Harness is ready.
 */
export function nextHarness(
  rows: readonly Pick<TeamRow, 'harnessId'>[],
  ready: readonly Pick<HarnessInfo, 'id'>[],
  leadHarnessId: string | undefined,
): string | undefined {
  const order = [...ready.filter(harness => harness.id === leadHarnessId), ...ready.filter(harness => harness.id !== leadHarnessId)]
  const used = (id: string) => rows.filter(row => row.harnessId === id).length
  return order.toSorted((a, b) => used(a.id) - used(b.id))[0]?.id
}

const chars = (text: string) => Array.from(text)

/** The paths a scope field names, in order, each once; the Host checks and normalises them. */
export function ownsOf(text: string | undefined): string[] {
  return [...new Set((text ?? '').split(/[\s,，、]+/u).filter(Boolean))]
}

/** A row as the Host takes it; a row with no words or marked skipped is not a task. */
export function taskOf(
  row: Pick<TeamRow, 'text' | 'harnessId' | 'name' | 'owns' | 'roleId' | 'roleDuty' | 'skipped'>,
  fallbackPrompt?: string,
): TeamTaskInput | undefined {
  if (row.skipped) return undefined
  const prompt = (row.text.trim() || fallbackPrompt?.trim() || '').trim()
  const first = prompt.split('\n', 1)[0]?.trim()
  if (!prompt || !first) return undefined
  const name = row.name?.trim()
  const roleDuty = row.roleDuty?.trim()
  const owns = ownsOf(row.owns)
  return {
    title: chars(first).slice(0, TEAM_LIMITS.titleChars).join(''),
    prompt,
    harnessId: row.harnessId,
    ...(name ? { name: chars(name).slice(0, TEAM_LIMITS.nameChars).join('') } : {}),
    ...(row.roleId ? { roleId: row.roleId } : {}),
    ...(roleDuty ? { roleDuty } : {}),
    ...(owns.length ? { owns } : {}),
  }
}

export const rowTooLong = (row: Pick<TeamRow, 'text'>): boolean => row.text.trim().length > TEAM_LIMITS.promptChars
export const autoTeamTooLong = (text: string): boolean => text.trim().length > TEAM_LIMITS.promptChars
export const acceptanceTooLong = (text: string): boolean => chars(text.trim()).length > TEAM_LIMITS.acceptanceChars

/** Whom a row waits for, by position among `kept` (the rows that are tasks); rows no longer there are left out. */
export function afterOf(row: Pick<TeamRow, 'after'>, kept: readonly Pick<TeamRow, 'id'>[]): number[] | undefined {
  const positions = (row.after ?? []).map(id => kept.findIndex(one => one.id === id)).filter(at => at >= 0)
  return positions.length ? positions : undefined
}

/** `rowId` waiting for `candidateId` would close a circle: the candidate already waits for it, directly or not. */
export function wouldCircle(rows: readonly Pick<TeamRow, 'id' | 'after'>[], rowId: string, candidateId: string): boolean {
  const seen = new Set<string>()
  const reaches = (id: string): boolean => {
    if (id === rowId) return true
    if (seen.has(id)) return false
    seen.add(id)
    return (rows.find(row => row.id === id)?.after ?? []).some(reaches)
  }
  return reaches(candidateId)
}

/** Compare declared relative paths only. The Host checks the actual writes after the run. */
export function scopeOverlaps(rows: readonly Pick<TeamRow, 'id' | 'after' | 'owns' | 'skipped'>[]) {
  const active = rows.flatMap((row, index) => {
    if (row.skipped) return []
    const paths = ownsOf(row.owns).flatMap(raw => {
      const path = raw
        .replace(/^(?:\.\/+)*/u, '')
        .replace(/\/{2,}/gu, '/')
        .replace(/\/$/u, '')
      return !path || path.startsWith('/') || path.includes('\\') || path.split('/').some(part => part === '.' || part === '..')
        ? []
        : [path]
    })
    return [{ id: row.id, after: row.after, position: index + 1, paths }]
  })
  const overlaps: Array<{ first: number; second: number; paths: string[] }> = []
  for (const [index, a] of active.entries()) {
    for (const b of active.slice(index + 1)) {
      if (!a.paths.length || !b.paths.length || wouldCircle(active, a.id, b.id) || wouldCircle(active, b.id, a.id)) continue
      const shared = new Set<string>()
      for (const left of a.paths)
        for (const right of b.paths) {
          if (left === right || left.startsWith(right + '/')) shared.add(left)
          else if (right.startsWith(left + '/')) shared.add(right)
        }
      if (shared.size) overlaps.push({ first: a.position, second: b.position, paths: [...shared] })
    }
  }
  return overlaps
}

/**
 * What 开始 would send, or nothing while the list cannot start: no task written, one too long, or one without a Harness.
 * `startOf`: what each row's member starts on beside its Harness. `existing`: members the team already has (`itemId`),
 * which a row added to it may wait for; sent by their ID.
 */
export function tasksOf(
  rows: readonly TeamRow[],
  startOf: (row: TeamRow) => Pick<TeamTaskInput, 'model' | 'config' | 'ownModel'> = () => ({}),
  existing: readonly string[] = [],
): TeamTaskInput[] | undefined {
  const kept = rows.filter(row => taskOf(row))
  const tasks = kept.map(row => {
    const after = [...(afterOf(row, kept) ?? []), ...(row.after ?? []).filter(id => existing.includes(id))]
    return { ...taskOf(row)!, ...(after.length ? { after } : {}), ...startOf(row) }
  })
  if (!tasks.length || tasks.length > TEAM_LIMITS.members) return undefined
  if (rows.some(rowTooLong) || tasks.some(task => !task.harnessId)) return undefined
  return tasks
}

/** Where the results are, as the card's end says it. */
export type EndMark = 'members' | 'you' | 'held' | 'stopping' | 'pending' | 'returned' | 'kept'

export function endMark(team: Pick<TeamSummary, 'state' | 'members'>): { mark: EndMark; tone: StatusTone } {
  if (team.state === 'kept') return { mark: 'kept', tone: 'neutral' }
  if (team.state === 'returned') return { mark: 'returned', tone: 'done' }
  if (team.state === 'returning') return { mark: 'pending', tone: 'neutral' }
  if (team.state === 'stopping') return { mark: 'stopping', tone: 'neutral' }
  if (team.members.some(member => member.state === 'waiting')) return { mark: 'you', tone: 'waiting' }
  if (team.members.some(member => member.held) && !team.members.some(member => memberAtWork(member.state)))
    return { mark: 'held', tone: 'waiting' }
  return { mark: 'members', tone: 'running' }
}

/** A member's state in the tones every status on the page uses. */
export const MEMBER_TONE: Record<TeamMemberState, StatusTone> = {
  queued: 'neutral',
  starting: 'running',
  running: 'running',
  waiting: 'waiting',
  done: 'done',
  failed: 'failed',
  cancelled: 'neutral',
  unknown: 'neutral',
  unstarted: 'failed',
}

export const memberAtWork = (state: TeamMemberState): boolean => state === 'starting' || state === 'running' || state === 'waiting'
/** Nothing more is waited for from it: neither at work nor queued. */
export const memberEnded = (state: TeamMemberState): boolean => state !== 'queued' && !memberAtWork(state)

/** The turn owning `messageId`: the non-steered user turn holding it, or the lead turn before any prompt. */
export function turnKeyForMessage(messageId: string | undefined, messages: readonly Message[]): string | undefined {
  const at = messageId === undefined ? -1 : messages.findIndex(message => message.id === messageId)
  if (at < 0) return undefined
  for (let index = at; index >= 0; index--) {
    const message = messages[index]!
    if (message.role === 'user' && !message.steered) return message.id
  }
  return messages[0] ? `lead:${messages[0].id}` : undefined
}

/** The turn a team's card follows: the one that holds `messageId`; none when that message is not in the record. */
export function teamTurnKey(team: Pick<TeamSummary, 'messageId' | 'rounds'>, messages: readonly Message[]): string | undefined {
  const messageId = team.rounds?.at(-1)?.messageId ?? team.messageId
  return turnKeyForMessage(messageId, messages)
}

const latestReturnedMessageId = (team: Pick<TeamSummary, 'returnedMessageId' | 'rounds'>): string | undefined =>
  team.rounds?.at(-1)?.returnedMessageId ?? team.returnedMessageId

/**
 * Resolves the turn key a team card sits after. Settled historical teams never fall back onto the newest turn:
 * if their start message is absent, they resolve via `returnedMessageId` (preceding turn) or timestamp, and when
 * earlier messages are not loaded (`hasEarlier`), settled teams predating the window are omitted.
 */
export function placeTeamTurnKey(
  team: Pick<TeamSummary, 'state' | 'messageId' | 'returnedMessageId' | 'rounds' | 'createdAt'>,
  messages: readonly Message[],
  turns: ReadonlyArray<{ key: string; at?: number | undefined }>,
  options: { hasEarlier?: boolean } = {},
): string | undefined {
  const indexByKey = new Map(turns.map((turn, index) => [turn.key, index]))
  const direct = teamTurnKey(team, messages)
  if (direct !== undefined && indexByKey.has(direct)) return direct
  const returnedId = latestReturnedMessageId(team)
  const returnedTurn = turnKeyForMessage(returnedId, messages)
  if (returnedTurn !== undefined) {
    const at = indexByKey.get(returnedTurn)
    if (at !== undefined) return at > 0 ? turns[at - 1]!.key : ''
  }
  if (teamOpen(team)) return turns.at(-1)?.key ?? ''
  const anchorId = team.rounds?.at(-1)?.messageId ?? team.messageId ?? returnedId
  const rawAt = team.rounds?.at(-1)?.createdAt ?? team.createdAt
  const parsedAt = rawAt ? Date.parse(rawAt) : Number.NaN
  const teamAt = Number.isNaN(parsedAt) ? undefined : parsedAt
  const firstTimedAt = turns.find(turn => turn.at !== undefined)?.at
  if (options.hasEarlier) {
    if (anchorId !== undefined) return undefined
    if (teamAt === undefined) return undefined
    if (firstTimedAt !== undefined && teamAt < firstTimedAt) return undefined
    return turns.findLast(turn => turn.at !== undefined && turn.at <= teamAt)?.key
  }
  if (teamAt !== undefined && firstTimedAt !== undefined) {
    return turns.findLast(turn => turn.at !== undefined && turn.at <= teamAt)?.key ?? ''
  }
  return ''
}

/**
 * Whether a team card opens by default on mount: open while active or belonging to the latest exchange;
 * folded to its summary header on historical turns (matching `PlanRow`).
 */
export function teamDefaultOpen(
  team: Pick<TeamSummary, 'state' | 'returnedMessageId' | 'rounds'>,
  newest: boolean,
  placedKey: string,
  messages: readonly Message[],
  turns: ReadonlyArray<{ key: string }>,
): boolean {
  if (teamOpen(team)) return true
  if (!newest) return false
  const last = turns.at(-1)?.key
  if (last === undefined) return true
  if (team.state === 'kept') return placedKey === last
  const returnedTurn = turnKeyForMessage(latestReturnedMessageId(team), messages)
  return placedKey === last || (returnedTurn !== undefined && returnedTurn === last)
}

/**
 * Whether a message of the person's side is a team's results the Host sent: the team that names it, or, where the page
 * has no such team (it aged out of the snapshot, or the snapshot has not caught up), `true` for the Host's heading.
 */
export function returnOf(message: Pick<Message, 'id' | 'role' | 'text'>, teams: readonly TeamSummary[] | undefined): TeamSummary | boolean {
  if (message.role !== 'user') return false
  return (
    teams?.find(team => team.returnedMessageId === message.id || team.rounds?.some(round => round.returnedMessageId === message.id))
    ?? message.text.startsWith(TEAM_RETURN_HEADING)
  )
}

/** A member's place among its team's members, counted from one. */
export function memberPlace(team: Pick<TeamSummary, 'members'>, sessionId: string): { place: number; of: number } | undefined {
  const index = team.members.findIndex(member => member.sessionId === sessionId)
  return index < 0 ? undefined : { place: index + 1, of: team.members.length }
}

/** The entries of a proposal as 开始 sends them: only what the person changed, and the Harness, model and permission chosen for each. */
export function proposalStart(
  proposal: { id: string; revision: number },
  entries: ReadonlyArray<{
    index: number
    title: string
    prompt: string
    harnessId: string
    name?: string | undefined
    roleId?: string | undefined
    roleDuty?: string | undefined
    model?: ModelRef | undefined
    config?: TeamStartConfig | undefined
    ownModel?: true | undefined
    owns?: string[] | undefined
    /** Whom it waits for, by proposal index; always sent, so the Host never matches the agent's names. */
    after?: number[] | undefined
    read: { title: string; prompt: string; owns?: string[] | undefined }
  }>,
): NonNullable<TeamStartInput['proposal']> {
  return {
    id: proposal.id,
    baseRevision: proposal.revision,
    entries: entries.map(entry => ({
      index: entry.index,
      ...(entry.title.trim() !== entry.read.title ? { title: entry.title.trim() } : {}),
      ...(entry.prompt.trim() !== entry.read.prompt ? { prompt: entry.prompt.trim() } : {}),
      harnessId: entry.harnessId,
      ...(entry.name ? { name: entry.name } : {}),
      ...(entry.roleId ? { roleId: entry.roleId } : {}),
      ...(entry.roleDuty ? { roleDuty: entry.roleDuty } : {}),
      ...(entry.model ? { model: entry.model } : {}),
      ...(entry.config?.length ? { config: entry.config } : {}),
      ...(entry.ownModel ? { ownModel: true as const } : {}),
      ...(entry.owns !== undefined && entry.owns.join('\n') !== (entry.read.owns ?? []).join('\n') ? { owns: entry.owns } : {}),
      ...(entry.after !== undefined ? { after: entry.after } : {}),
    })),
  }
}

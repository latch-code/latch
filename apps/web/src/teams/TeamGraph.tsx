import { createContext, useContext, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { ensureTeamStyles } from './loadTeamStyles.ts'
import {
  TEAM_LIMITS,
  type Approval,
  type HarnessInfo,
  type HostCatalog,
  type TeamMember,
  type TeamMemberDiff,
  type TeamNote,
  type TeamState,
  type TeamSummary,
} from '@latch-code/protocol'
import {
  Button,
  ChevronRightGlyph,
  Collapse,
  ICON_STROKE,
  IconButton,
  Menu,
  MoreGlyph,
  PlusGlyph,
  StatusWord,
  Tooltip,
} from '@latch-code/ui'
import { HarnessTile, MarkTile } from '../components/BrandTile.tsx'
import { ConfirmDialog } from '../components/overlays.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import { ApprovalDrawer, type ApprovalDrawerProps, type ApprovalStatus } from '../composer/ApprovalDrawer.tsx'
import { runClock } from '../conversation.ts'
import type { UncertainChoice } from '../core/approvalDecision.ts'
import { harnessName } from '../core/harnessName.ts'
import { hostNow, parseTime, useTicker } from '../core/hostClock.ts'
import { formatNumber, useLocale } from '../core/i18n.ts'
import type { ApprovalGate, DeviceAccess } from '../core/permissions.ts'
import { TEAM_COPY, endWords, keptWords, memberWords } from './copy.ts'
import { MEMBER_TONE, endMark, memberAtWork, memberEnded, teamOpen } from './model.ts'
import { teamSummaryToPresetInput } from './presets.ts'
import { useTeamDelete } from './start.ts'
import { SaveTeamPresetDialog } from './TeamPresetBar.tsx'
import {
  AddMembersBox,
  AgainButton,
  AgainLine,
  DispatchSwitch,
  HoldResumeButton,
  MemberContinueLine,
  MemberSpeakLine,
  RoundMark,
  RoundPageContext,
  takesWork,
  TeamAcceptanceEditor,
  TeamHeadMenu,
  useAgain,
  useTeamMemberOp,
} from './RoundControls.tsx'

/** What the team's parts in a conversation need from the page around them. */
export interface TeamPage {
  harnesses: readonly HarnessInfo[]
  openSession: (sessionId: string) => void
  reveal: (messageId: string) => void
  refresh: () => Promise<void>
  canStop: boolean
  onError: (error: string) => void
  catalog?: HostCatalog | undefined
  deviceId?: string | undefined
  access?: Pick<DeviceAccess, 'legacy' | 'local' | 'admin' | 'scopes'> | undefined
  dataScope?: 'work' | 'files' | 'all' | undefined
  manageProviders?: ((providerId?: string) => void) | undefined
  computer?: string | undefined
  leadWorkspaceId?: string | undefined
  leadHarnessId?: string | undefined
  approvals?: readonly Approval[] | undefined
  gateFor?: ((approval: Approval) => ApprovalGate) | undefined
  approvalBusy?: ReadonlyMap<string, string> | undefined
  statuses?: ReadonlyMap<string, ApprovalStatus> | undefined
  onDecide?: ApprovalDrawerProps['onDecide'] | undefined
  canRetryApproval?: ((choice: UncertainChoice) => boolean) | undefined
  checkApproval?: (() => Promise<unknown>) | undefined
}

export const TeamPageContext = createContext<TeamPage | undefined>(undefined)

export function MemberTile({
  harnessId,
  harnesses,
  size = 16,
}: {
  harnessId: string
  harnesses: readonly HarnessInfo[]
  size?: 14 | 16 | 20
}) {
  const harness = harnesses.find(item => item.id === harnessId)
  return harness ? <HarnessTile harness={harness} size={size} /> : <MarkTile mark={undefined} size={size} />
}

const memberHarnessName = (harnessId: string, harnesses: readonly HarnessInfo[]): string => {
  const harness = harnesses.find(item => item.id === harnessId)
  return harness ? harnessName(harness) : harnessId
}

/** Host-verified Git diff summary badge (`+added −removed`). */
export function MemberDiffBadge({ diff }: { diff: TeamMemberDiff | undefined }): ReactNode {
  if (!diff || diff.files === 0) return null
  return (
    <span className="team-diff-stat" title={TEAM_COPY.diffFiles(diff.files)}>
      <span className="stat-add">+{formatNumber(diff.added)}</span>
      {diff.removed > 0 && <span className="stat-del"> −{formatNumber(diff.removed)}</span>}
    </span>
  )
}

function Elapsed({ since }: { since: string }) {
  useTicker('second')
  const started = parseTime(since)
  return started === undefined ? null : <span className="team-clock">{runClock(hostNow() - started)}</span>
}

/** Its changed files inside another member's scope: a small amber count, the paths on hover. */
function OutOfBoundsMark({ member, members }: { member: TeamMember; members: readonly TeamMember[] }): ReactNode {
  if (!member.outOfBounds?.length) return null
  const ownerName = (itemId: string) => {
    const owner = members.find(one => one.itemId === itemId)
    return owner ? owner.name || owner.title : itemId
  }
  return (
    <span
      className="team-out-of-bounds"
      title={member.outOfBounds.map(entry => TEAM_COPY.outOfBoundsPath(entry.path, ownerName(entry.owner))).join('\n')}>
      {TEAM_COPY.outOfBounds(member.outOfBounds.length)}
    </span>
  )
}

/**
 * Files it and other members meet on, from the check made before the last results went back: 「冲突」 in red for what
 * Git found conflicting, 「同改」 in amber for files both changed. Whom and which files open from the row's own button,
 * so keyboard, touch and screen readers reach them too; the hover title stays as a shortcut.
 */
export function memberMeets(member: TeamMember, members: readonly TeamMember[]): { git: string[]; record: string[] } {
  const lines = (source: 'record' | 'git') =>
    (member.conflicts ?? [])
      .filter(entry => entry.source === source)
      .map(entry => {
        const other = members.find(one => one.itemId === entry.with)
        return TEAM_COPY.conflictWith(other ? other.name || other.title : entry.with, entry.files.join('、'))
      })
  return { git: lines('git'), record: lines('record') }
}

function ConflictMarks({ member, members }: { member: TeamMember; members: readonly TeamMember[] }): ReactNode {
  if (!member.conflicts?.length) return null
  const { git, record } = memberMeets(member, members)
  return (
    <>
      {git.length > 0 && (
        <span className="team-conflict" title={git.join('\n')}>
          {TEAM_COPY.conflicts(git.length)}
        </span>
      )}
      {record.length > 0 && (
        <span className="team-overlap" title={record.join('\n')}>
          {TEAM_COPY.overlaps(record.length)}
        </span>
      )}
    </>
  )
}

/** Whom a member meets and on which files, each one named; Git's conflicts first. */
export function memberMeetings(
  member: TeamMember,
  members: readonly TeamMember[],
): Array<{ name: string; files: string[]; source: 'record' | 'git' }> {
  const named = (member.conflicts ?? []).map(entry => {
    const other = members.find(one => one.itemId === entry.with)
    return { name: other ? other.name || other.title : entry.with, files: entry.files, source: entry.source }
  })
  return [...named.filter(entry => entry.source === 'git'), ...named.filter(entry => entry.source === 'record')]
}

/** What 「交给 Agent 解决」 starts from: the member is asked to merge the others' changes on those files. */
export function resolvePrompt(member: TeamMember, members: readonly TeamMember[]): string {
  const meetings = memberMeetings(member, members)
  const names = [...new Set(meetings.map(entry => entry.name))].join('、')
  const files = [...new Set(meetings.flatMap(entry => entry.files))]
  const prompt = TEAM_COPY.resolvePrompt(names, files.join('、'))
  if (prompt.length <= TEAM_LIMITS.promptChars) return prompt
  return TEAM_COPY.resolvePrompt(names, `${files.slice(0, 10).join('、')} …`).slice(0, TEAM_LIMITS.promptChars)
}

const conflictsId = (team: TeamSummary, member: TeamMember) => `team-conflicts-${team.id}-${member.itemId}`

/** The row's own way into its conflict list: a real button beside the pill, so it never nests in the pill's button. */
function ConflictsToggle({
  team,
  member,
  open,
  onToggle,
}: {
  team: TeamSummary
  member: TeamMember
  open: boolean
  onToggle: () => void
}): ReactNode {
  return (
    <Button
      size="xs"
      variant="ghost"
      aria-expanded={open}
      aria-controls={open ? conflictsId(team, member) : undefined}
      aria-label={TEAM_COPY.showConflicts(member.name || member.title)}
      onClick={onToggle}>
      {TEAM_COPY.conflictsFiles}
    </Button>
  )
}

/** The files one member meets others on, listed in full, with a way to hand them back to it when another round fits. */
function ConflictsLine({
  team,
  member,
  members,
  onResolve,
  onClose,
}: {
  team: TeamSummary
  member: TeamMember
  members: readonly TeamMember[]
  onResolve?: (() => void) | undefined
  onClose: () => void
}): ReactNode {
  const meetings = memberMeetings(member, members)
  return (
    <section className="team-conflicts" id={conflictsId(team, member)} aria-label={TEAM_COPY.conflictsTitle(member.name || member.title)}>
      <ul className="team-conflicts-list">
        {meetings.map(entry => (
          <li key={`${entry.source}:${entry.name}`} data-source={entry.source}>
            <span className="team-conflicts-with">
              {entry.source === 'git' ? TEAM_COPY.conflictGit(entry.name) : TEAM_COPY.overlapRecord(entry.name)}
            </span>
            <ul className="team-conflicts-files">
              {entry.files.map(file => (
                <li key={file}>
                  <code>{file}</code>
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
      <div className="team-conflicts-actions">
        {onResolve && (
          <Button size="xs" variant="secondary" onClick={onResolve}>
            {TEAM_COPY.resolveWithAgent}
          </Button>
        )}
        <Button size="xs" variant="ghost" onClick={onClose}>
          {TEAM_COPY.closeConflicts}
        </Button>
      </div>
    </section>
  )
}

/**
 * The members Git left out of the check before the last results went back, each with why: without this a member with
 * uncommitted work shows no conflict mark, and its work reads as safe to merge. Not while it is at work again.
 */
export function uncheckedLines(members: readonly TeamMember[]): string[] {
  return members.flatMap(member => {
    const left = member.unchecked
    if (!left || memberAtWork(member.state)) return []
    const name = member.name || member.title
    if (left.reason === 'uncommitted' && left.count) return [TEAM_COPY.uncheckedUncommitted(name, left.count)]
    return [left.reason === 'no-branch' ? TEAM_COPY.uncheckedNoBranch(name) : TEAM_COPY.uncheckedNoCommits(name)]
  })
}

function UncheckedNote({ members }: { members: readonly TeamMember[] }): ReactNode {
  const lines = uncheckedLines(members)
  if (!lines.length) return null
  return (
    <ul className="team-unchecked" aria-label={TEAM_COPY.uncheckedTitle}>
      {lines.map(line => (
        <li key={line}>
          <VisibleText text={line} />
        </li>
      ))}
    </ul>
  )
}

/** 「可能卡住」 while it runs: amber, why on hover. For the person only; the lead and the members never see it. */
function StuckMark({ member }: { member: TeamMember }): ReactNode {
  if (member.state !== 'running' || !member.stuck) return null
  return (
    <span className="team-stuck" title={member.stuck === 'failing' ? TEAM_COPY.stuckFailing : TEAM_COPY.stuckQuiet}>
      {TEAM_COPY.stuck}
    </span>
  )
}

/**
 * What a queued member's row says: why it is held (the Host's reason, or the one it waits for that did not do its part),
 * else whom it waits for. `hold`: said in amber, for the person to decide.
 */
export function waitWords(member: TeamMember, members: readonly TeamMember[]): { text: string; hold: boolean } | undefined {
  if (member.state !== 'queued') return undefined
  if (member.refusal) return { text: member.refusal, hold: true }
  const before = (member.after ?? []).flatMap(itemId => members.filter(one => one.itemId === itemId))
  const failed = before.find(one => memberEnded(one.state) && one.state !== 'done' && !one.held)
  if (failed) return { text: TEAM_COPY.waitBlocked(failed.name || failed.title, memberWords(failed.state)), hold: true }
  if (!before.length) return undefined
  return { text: TEAM_COPY.waitsFor(before.map(one => `「${one.name || one.title}」`).join('')), hold: false }
}

/**
 * The blocker a member's agent wrote in its current turn (`team_note`, kind `blocker`): for the person to decide, so it
 * is shown on its row until the member's next turn starts.
 */
export function blockerOf(team: Pick<TeamSummary, 'notes' | 'round'>, member: TeamMember): TeamNote | undefined {
  const round = team.round ?? 1
  return team.notes?.findLast(
    note =>
      note.itemId === member.itemId
      && note.kind === 'blocker'
      && note.round === round
      && (member.startedAt === undefined || note.at >= member.startedAt),
  )
}

/** 「需要决定」: an amber mark, the member's own words on hover. */
function BlockerMark({ note }: { note: TeamNote | undefined }): ReactNode {
  if (!note) return null
  return (
    <span className="team-blocker" title={note.text}>
      {TEAM_COPY.needsDecision}
    </span>
  )
}

export function MemberState({ member }: { member: TeamMember }) {
  return (
    <StatusWord tone={member.held ? 'waiting' : MEMBER_TONE[member.state]} className="team-member-state">
      {memberWords(member.state, member.held, member.stopAfterTurn)}
      {member.state === 'running' && !member.held && member.startedAt && <Elapsed since={member.startedAt} />}
    </StatusWord>
  )
}

const WIDE = { row: 36, gap: 8, fan: 56 } as const
const NARROW = { row: 52, gap: 8, rail: 32, spine: 18, end: 32 } as const

function wireStates(member: TeamMember): { into: string; out: string | undefined } {
  const into =
    member.state === 'unstarted' || member.state === 'queued'
      ? 'none'
      : member.state === 'waiting' || member.held
        ? 'waiting'
        : memberAtWork(member.state)
          ? 'flow'
          : 'done'
  const out = member.held
    ? 'waiting'
    : member.state === 'done'
      ? 'done'
      : member.state === 'failed'
        ? 'failed'
        : member.state === 'cancelled' || member.state === 'unknown'
          ? 'quiet'
          : undefined
  return { into, out }
}

type Run = 'flow' | 'sent' | 'back' | 'stream'

function Wire({ d, wire, run, row }: { d: string; wire: string; run: Run | undefined; row: number }) {
  const style = { '--team-row': row } as CSSProperties
  return (
    <g className="team-wire-group" data-wire={wire} style={style}>
      <path className="team-wire" data-wire={wire} d={d} />
      {run && <path className="team-bead" data-run={run} d={d} pathLength={100} />}
      {(run === 'flow' || run === 'stream') && <path className="team-bead is-second" data-run={run} d={d} pathLength={100} />}
    </g>
  )
}

function runs(member: TeamMember, team: TeamState): { out: Run | undefined; back: Run | undefined } {
  const out =
    member.state === 'running' || member.state === 'starting'
      ? 'flow'
      : member.state === 'unstarted' || member.state === 'queued' || member.state === 'waiting' || member.held
        ? undefined
        : 'sent'
  const back = member.state !== 'done' || member.held ? undefined : team === 'returning' ? 'stream' : 'back'
  return { out, back }
}

function Fan({ members, side, team }: { members: readonly TeamMember[]; side: 'out' | 'in'; team: TeamState }) {
  const height = members.length * (WIDE.row + WIDE.gap) - WIDE.gap
  const middle = height / 2
  const w = WIDE.fan
  return (
    <svg className={`team-fan is-${side}`} width={w} height={height} viewBox={`0 0 ${w} ${height}`} aria-hidden="true">
      {members.map((member, index) => {
        const y = index * (WIDE.row + WIDE.gap) + WIDE.row / 2
        const [from, to] = side === 'out' ? [middle, y] : [y, middle]
        const { into, out } = wireStates(member)
        const light = runs(member, team)
        return (
          <Wire
            key={member.itemId}
            d={`M 0 ${from} C ${w * 0.55} ${from} ${w * 0.45} ${to} ${w} ${to}`}
            wire={side === 'out' ? into : (out ?? 'idle')}
            run={side === 'out' ? light.out : light.back}
            row={index}
          />
        )
      })}
    </svg>
  )
}

function Rail({ members, end, team }: { members: readonly TeamMember[]; end: string; team: TeamState }) {
  const pitch = NARROW.row + NARROW.gap
  const listed = members.length * pitch - NARROW.gap
  const height = listed + NARROW.gap + NARROW.end
  const x = NARROW.spine
  const w = NARROW.rail
  const elbow = (y: number) => `M ${x} 0 V ${y - 8} Q ${x} ${y} ${x + 8} ${y} H ${w}`
  return (
    <svg className="team-rail" width={w} height={height} viewBox={`0 0 ${w} ${height}`} aria-hidden="true">
      <Wire
        d={elbow(listed + NARROW.gap + NARROW.end / 2)}
        wire={end}
        run={team === 'returning' ? 'stream' : team === 'returned' ? 'back' : undefined}
        row={members.length}
      />
      {members.map((member, index) => (
        <Wire
          key={member.itemId}
          d={elbow(index * pitch + NARROW.row / 2)}
          wire={wireStates(member).into}
          run={runs(member, team).out}
          row={index}
        />
      ))}
    </svg>
  )
}

function MemberRow({
  member,
  members,
  page,
  index,
  action,
  blocker,
}: {
  member: TeamMember
  members: readonly TeamMember[]
  page: TeamPage
  index: number
  action?: ReactNode
  blocker?: TeamNote | undefined
}) {
  const wait = waitWords(member, members)
  const body = (
    <>
      <MemberTile harnessId={member.harnessId} harnesses={page.harnesses} />
      <span className="team-member-title" title={member.title}>
        <VisibleText text={member.name || member.title} />
      </span>
      <span
        className="team-member-said"
        data-refusal={member.state === 'unstarted' && member.refusal ? '' : undefined}
        data-hold={wait?.hold ? '' : undefined}>
        {/* The words give way; the marks after them keep their width. */}
        <span className="team-said-text">
          {member.state === 'unstarted' && member.refusal ? (
            <VisibleText text={member.refusal} />
          ) : wait ? (
            <VisibleText text={wait.text} />
          ) : (
            member.said && <VisibleText text={member.said} />
          )}
        </span>
        {!(member.state === 'unstarted' && member.refusal) && !wait && (
          <>
            {!memberAtWork(member.state) && <MemberDiffBadge diff={member.diff} />}
            <OutOfBoundsMark member={member} members={members} />
            {!memberAtWork(member.state) && <ConflictMarks member={member} members={members} />}
            <BlockerMark note={blocker} />
            <StuckMark member={member} />
          </>
        )}
      </span>
      <MemberState member={member} />
    </>
  )
  const name = `${member.name || member.title} · ${member.title} · ${memberHarnessName(member.harnessId, page.harnesses)} · ${memberWords(member.state, member.held, member.stopAfterTurn)}`
  const main = member.sessionId ? (
    <button type="button" className="team-member-main" aria-label={name} onClick={() => page.openSession(member.sessionId!)}>
      {body}
    </button>
  ) : (
    <div className="team-member-main" aria-label={wait ? `${name} · ${wait.text}` : name} tabIndex={member.refusal ? 0 : undefined}>
      {body}
    </div>
  )
  return (
    <li
      className="team-member"
      data-state={member.held ? 'held' : member.state}
      data-work={member.state === 'running' || member.state === 'starting' ? '' : undefined}
      data-ended={memberEnded(member.state) ? '' : undefined}
      style={{ '--team-row': index } as CSSProperties}>
      <Tooltip content={member.state === 'unstarted' || member.state === 'queued' ? member.refusal : undefined}>{main}</Tooltip>
      {action}
    </li>
  )
}

function End({ team, page }: { team: TeamSummary; page: TeamPage }) {
  const { mark, tone } = endMark(team)
  const ended = team.members.filter(member => memberEnded(member.state)).length
  const word = (
    <StatusWord tone={tone} className="team-end-word">
      {endWords(mark)}
    </StatusWord>
  )
  const count = (mark === 'members' || mark === 'you' || mark === 'held') && (
    <span className="team-end-count">{TEAM_COPY.ended(ended, team.members.length)}</span>
  )
  return (
    <div className="team-end" data-end={mark}>
      {mark === 'returned' && team.returnedMessageId ? (
        <button type="button" className="team-node team-end-link" onClick={() => page.reveal(team.returnedMessageId!)}>
          {word}
        </button>
      ) : mark === 'kept' ? (
        <Tooltip content={keptWords(team.kept)}>
          <span tabIndex={0} className="team-node team-end-kept">
            {word}
          </span>
        </Tooltip>
      ) : (
        <span className="team-node">
          {word}
          {count}
        </span>
      )}
    </div>
  )
}

/** Inline approval card for a waiting member (`§六`), reading `snapshot.approvals` directly without subscribing to streams. */
function InlineMemberApprovals({ team, page }: { team: TeamSummary; page: TeamPage }): ReactNode {
  const [indexes, setIndexes] = useState<Record<string, number>>({})
  if (!page.approvals?.length || !page.gateFor || !page.onDecide) return null
  const waiting = team.members.flatMap(member => {
    if (!member.sessionId) return []
    const items = page.approvals!.filter(approval => approval.sessionId === member.sessionId)
    return items.length ? [{ member, items }] : []
  })
  if (!waiting.length) return null
  return (
    <div className="team-member-approvals">
      {waiting.map(({ member, items }) => (
        <ApprovalDrawer
          key={member.itemId}
          presentation="workbench"
          emphasis={false}
          requester={member.name || member.title}
          builtin={member.harnessId === 'standard'}
          approvals={items}
          messages={[]}
          index={indexes[member.itemId] ?? 0}
          onIndex={next => setIndexes(prev => ({ ...prev, [member.itemId]: next }))}
          gateFor={page.gateFor!}
          busy={page.approvalBusy ?? new Map()}
          statuses={page.statuses ?? new Map()}
          onDecide={page.onDecide!}
          canRetry={page.canRetryApproval}
          onCheck={page.checkApproval}
          context={
            <Button size="xs" variant="ghost" onClick={() => page.openSession(member.sessionId!)}>
              {TEAM_COPY.openSession}
            </Button>
          }
        />
      ))}
    </div>
  )
}

const endWire = (team: TeamSummary): string =>
  team.state === 'returned' ? 'done' : team.state === 'returning' ? 'flow' : team.state === 'kept' ? 'quiet' : 'idle'

type DrawerState =
  | { kind: 'acceptance' }
  | { kind: 'add-member' }
  | { kind: 'continue'; itemId: string }
  | { kind: 'speak'; itemId: string }
  | { kind: 'again'; itemId: string; initial?: string }
  | { kind: 'conflicts'; itemId: string }

export function TeamGraph({
  team,
  lead,
  defaultOpen = true,
}: {
  team: TeamSummary
  lead: { name: string; harness?: HarnessInfo | undefined }
  defaultOpen?: boolean
}): ReactNode {
  useLocale()
  useEffect(() => {
    ensureTeamStyles()
  }, [])
  const page = useContext(TeamPageContext)
  const rounds = useContext(RoundPageContext)
  const again = useAgain(team, page)
  const { busyKey, act } = useTeamMemberOp(team.id, page?.refresh ?? (() => Promise.resolve()))
  const deleteTeam = useTeamDelete(team.id, page?.refresh ?? (() => Promise.resolve()))
  const [open, setOpen] = useState(defaultOpen)
  const [drawer, setDrawer] = useState<DrawerState>()
  const [continueDraft, setContinueDraft] = useState<{ itemId: string; prompt: string }>()
  const [savingPreset, setSavingPreset] = useState(false)
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const isOpen = teamOpen(team)
  const wasOpen = useRef(isOpen)
  useEffect(() => {
    // Auto-expand when a previously folded team opens a new round; keep mounted state on settle to prevent jumps.
    if (!wasOpen.current && isOpen) setOpen(true)
    wasOpen.current = isOpen
  }, [isOpen])
  if (!page) return null

  const activeTeam = takesWork(team, page, rounds)
  const canAddMember = activeTeam && Boolean(page.catalog) && team.state !== 'kept' && team.members.length < TEAM_LIMITS.members
  const drawerMember = drawer && 'itemId' in drawer ? team.members.find(member => member.itemId === drawer.itemId) : undefined
  const endSummary = endMark(team)
  const endedCount = team.members.filter(member => memberEnded(member.state)).length
  const collapsedEndCount =
    endSummary.mark === 'members' || endSummary.mark === 'you' || endSummary.mark === 'held'
      ? TEAM_COPY.ended(endedCount, team.members.length)
      : undefined

  const conflictsOpen = (member: TeamMember) => drawer?.kind === 'conflicts' && drawer.itemId === member.itemId
  /** The conflict list's toggle, for a member that meets others and is not at work; it shows on every team, active or not. */
  const conflictsToggle = (member: TeamMember): ReactNode =>
    (member.conflicts?.length ?? 0) > 0 && !memberAtWork(member.state) ? (
      <ConflictsToggle
        team={team}
        member={member}
        open={conflictsOpen(member)}
        onToggle={() => setDrawer(conflictsOpen(member) ? undefined : { kind: 'conflicts', itemId: member.itemId })}
      />
    ) : null

  const renderMemberAction = (member: TeamMember): ReactNode => {
    const toggle = conflictsToggle(member)
    if (!activeTeam) return toggle && <span className="team-row-actions">{toggle}</span>
    if (member.state === 'queued') {
      const run = (action: { op: 'start-now' } | { op: 'stop' } | { op: 'release' }) => {
        void act(member.itemId, action).then(reason => {
          if (reason) page.onError(reason)
        })
      }
      return (
        <span className="team-row-actions">
          {toggle}
          <Button size="xs" variant="ghost" loading={busyKey === `${member.itemId}:start-now`} onClick={() => run({ op: 'start-now' })}>
            {TEAM_COPY.startNow}
          </Button>
          {member.held ? (
            <Menu
              label={TEAM_COPY.moreActions}
              align="end"
              sections={[
                {
                  id: 'held',
                  items: [
                    { id: 'edit', label: TEAM_COPY.editAndStart, onSelect: () => setDrawer({ kind: 'continue', itemId: member.itemId }) },
                    { id: 'release', label: TEAM_COPY.skipHeld, onSelect: () => run({ op: 'release' }) },
                  ],
                },
              ]}
              trigger={props => <IconButton {...props} size="xs" icon={MoreGlyph} label={TEAM_COPY.moreActions} />}
            />
          ) : (
            <Button size="xs" variant="ghost" loading={busyKey === `${member.itemId}:stop`} onClick={() => run({ op: 'stop' })}>
              {TEAM_COPY.stopMember}
            </Button>
          )}
        </span>
      )
    }
    if (memberAtWork(member.state)) {
      const stopping = busyKey === `${member.itemId}:stop`
      const stop = (when: 'now' | 'after-turn') => {
        void act(member.itemId, { op: 'stop', when }).then(reason => {
          if (reason) page.onError(reason)
        })
      }
      return (
        <span className="team-row-actions">
          {member.state === 'running' && (
            <Button size="xs" variant="ghost" onClick={() => setDrawer({ kind: 'speak', itemId: member.itemId })}>
              {TEAM_COPY.speakToMember}
            </Button>
          )}
          <Menu
            label={TEAM_COPY.stopMember}
            align="end"
            sections={[
              {
                id: 'stop',
                items: [
                  { id: 'now', label: TEAM_COPY.stopNow, onSelect: () => stop('now') },
                  ...(member.stopAfterTurn
                    ? []
                    : [{ id: 'after-turn', label: TEAM_COPY.stopAfterTurn, onSelect: () => stop('after-turn') }]),
                ],
              },
            ]}
            trigger={props => (
              <Button {...props} size="xs" variant="ghost" disabled={stopping}>
                {stopping ? TEAM_COPY.stoppingMember : TEAM_COPY.stopMember}
              </Button>
            )}
          />
        </span>
      )
    }
    if (member.held) {
      const releasing = busyKey === `${member.itemId}:release`
      return (
        <span className="team-row-actions">
          {toggle}
          <Button size="xs" variant="ghost" onClick={() => setDrawer({ kind: 'continue', itemId: member.itemId })}>
            {TEAM_COPY.editAndContinue}
          </Button>
          <Button
            size="xs"
            variant="ghost"
            disabled={releasing}
            onClick={() => {
              void act(member.itemId, { op: 'release' }).then(reason => {
                if (reason) page.onError(reason)
              })
            }}>
            {TEAM_COPY.skipHeld}
          </Button>
        </span>
      )
    }
    if (team.state === 'running' && member.sessionId) {
      return (
        <span className="team-row-actions">
          {toggle}
          <Button size="xs" variant="ghost" onClick={() => setDrawer({ kind: 'continue', itemId: member.itemId })}>
            {TEAM_COPY.editAndContinue}
          </Button>
        </span>
      )
    }
    const offersAgain = again.offers(member) && drawer?.kind !== 'again'
    if (toggle) {
      return (
        <span className="team-row-actions">
          {toggle}
          {offersAgain && <AgainButton inline member={member} onOpen={() => setDrawer({ kind: 'again', itemId: member.itemId })} />}
        </span>
      )
    }
    if (offersAgain) {
      return <AgainButton member={member} onOpen={() => setDrawer({ kind: 'again', itemId: member.itemId })} />
    }
    return null
  }

  return (
    <section
      className="team-card"
      data-team={team.id}
      data-state={team.state}
      data-open={open ? '' : undefined}
      aria-label={TEAM_COPY.said(team.members.length)}
      style={{ '--team-rows': team.members.length } as CSSProperties}>
      <header className="team-head">
        <button
          type="button"
          className="team-head-toggle"
          aria-expanded={open}
          onClick={() => {
            setOpen(shown => !shown)
          }}>
          <ChevronRightGlyph className="process-chevron" size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} aria-hidden="true" />
          <span className="team-goal">{team.goal ? <VisibleText text={team.goal} /> : TEAM_COPY.team}</span>
          <span className="team-count">{TEAM_COPY.memberCount(team.members.length)}</span>
          {!open && (
            <StatusWord tone={endSummary.tone} className="team-head-status">
              {endWords(endSummary.mark)}
              {collapsedEndCount && <span className="team-end-count">{collapsedEndCount}</span>}
            </StatusWord>
          )}
        </button>
        {team.presetName && (
          <span className="team-preset-tag">
            <VisibleText text={TEAM_COPY.presetSavedBadge(team.presetName)} />
          </span>
        )}
        <RoundMark team={team} />
        <div className="team-head-controls">
          {(open || team.agentDispatch === true) && <DispatchSwitch team={team} page={page} />}
          {activeTeam && (
            <HoldResumeButton
              team={team}
              page={page}
              editedPrompt={continueDraft}
              onResumed={() => {
                setContinueDraft(undefined)
                if (drawer?.kind === 'continue') setDrawer(undefined)
              }}
            />
          )}
          <TeamHeadMenu
            team={team}
            page={page}
            activeTeam={activeTeam}
            deleting={deleteTeam.status.state === 'sending'}
            onEditAcceptance={() => {
              setOpen(true)
              setDrawer({ kind: 'acceptance' })
            }}
            onSavePreset={page.catalog?.features?.teamPresets && team.members.length > 0 ? () => setSavingPreset(true) : undefined}
            onDelete={!isOpen ? () => setConfirmingDelete(true) : undefined}
          />
        </div>
      </header>
      <Collapse
        open={open}
        onReveal={() => {
          setOpen(true)
        }}>
        <div className="team-body">
          <div className="team-graph">
            <span className="team-node team-lead">
              {lead.harness ? <HarnessTile harness={lead.harness} size={16} /> : <MarkTile mark={undefined} size={16} />}
              <span className="team-lead-name">
                <VisibleText text={lead.name} />
              </span>
            </span>
            <Fan members={team.members} side="out" team={team.state} />
            <Rail members={team.members} end={endWire(team)} team={team.state} />
            <ul className="team-members">
              {team.members.map((member, index) => (
                <MemberRow
                  key={member.itemId}
                  member={member}
                  members={team.members}
                  page={page}
                  index={index}
                  action={renderMemberAction(member)}
                  blocker={blockerOf(team, member)}
                />
              ))}
            </ul>
            <Fan members={team.members} side="in" team={team.state} />
            <End team={team} page={page} />
            {canAddMember && drawer?.kind !== 'add-member' && (
              <div className="team-add-member-slot">
                <Button
                  size="xs"
                  variant="ghost"
                  icon={PlusGlyph}
                  className="team-add-member-row"
                  onClick={() => setDrawer({ kind: 'add-member' })}>
                  {TEAM_COPY.addMember}
                </Button>
              </div>
            )}
          </div>
          <UncheckedNote members={team.members} />
          <InlineMemberApprovals team={team} page={page} />
          {drawer?.kind === 'acceptance' && <TeamAcceptanceEditor team={team} page={page} onClose={() => setDrawer(undefined)} />}
          {drawer?.kind === 'add-member' && page.catalog && (
            <AddMembersBox team={team} catalog={page.catalog} page={page} onClose={() => setDrawer(undefined)} />
          )}
          {drawer?.kind === 'continue' && drawerMember && (
            <MemberContinueLine
              key={drawerMember.itemId}
              member={drawerMember}
              busyKey={busyKey}
              onAct={action => act(drawerMember.itemId, action)}
              onDraftChange={prompt => setContinueDraft({ itemId: drawerMember.itemId, prompt })}
              onClose={() => {
                setContinueDraft(undefined)
                setDrawer(undefined)
              }}
            />
          )}
          {drawer?.kind === 'speak' && drawerMember && drawerMember.state === 'running' && (
            <MemberSpeakLine
              key={drawerMember.itemId}
              member={drawerMember}
              busyKey={busyKey}
              onAct={action => act(drawerMember.itemId, action)}
              onClose={() => setDrawer(undefined)}
            />
          )}
          {drawer?.kind === 'again' && drawerMember && (
            <AgainLine team={team} member={drawerMember} page={page} initial={drawer.initial} onClose={() => setDrawer(undefined)} />
          )}
          {drawer?.kind === 'conflicts' && drawerMember && (drawerMember.conflicts?.length ?? 0) > 0 && (
            <ConflictsLine
              key={drawerMember.itemId}
              team={team}
              member={drawerMember}
              members={team.members}
              onResolve={
                again.offers(drawerMember)
                  ? () => setDrawer({ kind: 'again', itemId: drawerMember.itemId, initial: resolvePrompt(drawerMember, team.members) })
                  : undefined
              }
              onClose={() => setDrawer(undefined)}
            />
          )}
        </div>
      </Collapse>
      {savingPreset && (
        <SaveTeamPresetDialog
          open={savingPreset}
          onClose={() => setSavingPreset(false)}
          initialName={team.presetName ?? ''}
          initialDescription={team.goal ?? ''}
          buildInput={(name, description) => teamSummaryToPresetInput(team, name, description, page.leadHarnessId)}
          refresh={page.refresh}
        />
      )}
      {confirmingDelete && (
        <ConfirmDialog
          title={TEAM_COPY.deleteConfirmTitle}
          message={TEAM_COPY.deleteConfirmBody}
          confirmLabel={deleteTeam.status.state === 'sending' ? TEAM_COPY.deletingTeam : TEAM_COPY.deleteConfirmAction}
          danger
          onConfirm={async () => {
            const reason = await deleteTeam.remove()
            if (reason) page.onError(reason)
            else setConfirmingDelete(false)
          }}
          onClose={() => {
            if (deleteTeam.status.state !== 'sending') setConfirmingDelete(false)
          }}
        />
      )}
    </section>
  )
}

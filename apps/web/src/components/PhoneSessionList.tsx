import { useApi } from '../core/hostScope.tsx'
import { sessionsAwaitingReturn } from '../handoffs/model.ts'
import { originTitle } from '../plugin-pages/model.ts'
import { ProjectShortcuts, ProjectPins, resolvePins, PIN_COPY } from './ProjectPins.tsx'
import { useDirectSessions } from './projectTree.ts'
import { ParkedProjectDraft, ProjectChildren, ProjectGroupHeading, type ProjectNavigationActions } from './ProjectNavigation.tsx'
import { memo, useContext, useEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode, type RefObject } from 'react'
import { FolderGit2, Flag, ChevronRight } from 'lucide-react'
import { MarketGlyph } from '../shell/railGlyphs.tsx'
import { escapeSecurityText, type AppSnapshot, type TaskSummary } from '@latch-code/protocol'
import { deviceAccess } from '../core/permissions.ts'
import { useLocale } from '../core/i18n.ts'
import { computerName } from '../core/securityCopy.ts'
import { currentShell } from '../core/shell.ts'
import type { ConnectionStatus } from '../core/useHarness.ts'
import { useListMotion, usePresence } from '../hooks/useListMotion.ts'
import { projectName } from '../projects.tsx'
import { TeamFold, useFoldedShelves } from './TeamFold.tsx'
import {
  filterSessions,
  pendingApprovals,
  type ApprovalHint,
  foldMembers,
  groupSessions,
  shelvesKey,
  teamFoldKey,
  inSpace,
  projectOf,
  rowMeta,
  rowStatus,
  sessionBranch,
  showsUnread,
  waitsOnYou,
  type SessionFilter,
  type SessionGroup,
  type Space,
} from '../sessions.ts'
import { MarkTile } from './BrandTile.tsx'
import { BranchName } from './MiddleEllipsis.tsx'
import { ActionSheet, type MenuSection } from './overlays.tsx'
import { SessionAge, SessionStatus, sessionReason, statusLabel, useLastConfirmed } from './SessionStatus.tsx'
import { taskHarness } from '../composerChoice.ts'
import { SESSION_LIST_COPY as COPY } from './sessionList.copy.ts'
import { WORK_NAV } from '../shell/SpaceNav.tsx'
import { SHELL_COPY } from '../shell/copy.ts'
import {
  Button,
  ICON_STROKE,
  IconButton,
  SearchField,
  ArchiveGlyph,
  ChevronLeftGlyph,
  DiffGlyph,
  LaptopGlyph,
  PinGlyph,
  PlusGlyph,
  NewSessionGlyph,
} from '@latch-code/ui'

/** How long a finger rests on a row before its menu opens, and how far it may wander meanwhile. */
const HOLD_MS = 500
const HOLD_SLOP = 8

/**
 * Pressing and holding a row (touch or pen) opens its menu; so does the context-menu gesture or key. The click that
 * ends a hold does not also open the session.
 */
function useHold(onHold: () => void) {
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const start = useRef<{ x: number; y: number } | null>(null)
  const held = useRef(false)
  const release = useRef<AbortController | null>(null)
  useEffect(
    () => () => {
      clearTimeout(timer.current)
      release.current?.abort()
    },
    [],
  )
  const cancel = () => {
    clearTimeout(timer.current)
    start.current = null
  }
  return {
    /** Whether the press that just ended was a hold; asking clears it, so the next press starts fresh. */
    consume: () => {
      const was = held.current
      held.current = false
      return was
    },
    handlers: {
      onPointerDown: (event: PointerEvent<HTMLButtonElement>) => {
        held.current = false
        if (event.pointerType === 'mouse') return
        start.current = { x: event.clientX, y: event.clientY }
        clearTimeout(timer.current)
        timer.current = setTimeout(() => {
          held.current = true
          start.current = null
          // A touch release can synthesize a click on the sheet that has just covered the row.
          const guard = new AbortController()
          release.current = guard
          const capture = { capture: true, signal: guard.signal }
          window.addEventListener('pointerdown', () => guard.abort(), capture)
          window.addEventListener(
            'click',
            click => {
              if (click.detail === 0) return
              click.preventDefault()
              click.stopImmediatePropagation()
              guard.abort()
            },
            capture,
          )
          onHold()
        }, HOLD_MS)
      },
      onPointerMove: (event: PointerEvent<HTMLButtonElement>) => {
        const from = start.current
        if (from && Math.hypot(event.clientX - from.x, event.clientY - from.y) > HOLD_SLOP) cancel()
      },
      onPointerUp: cancel,
      onPointerCancel: cancel,
      onPointerLeave: cancel,
    },
  }
}

const PhoneRow = memo(function PhoneRow({
  approval,
  task,
  harnessLabel,
  harnessMark,
  project,
  inWaitingShelf,
  selected,
  held,
  unread,
  stopping,
  frozen,
  leaving,
  now,
  onSelect,
  onHold,
  handoffWaits = false,
  from,
  review,
  onReview,
  member = false,
  members,
}: {
  /** A member of the team of the session above it: drawn one step in. */
  member?: boolean
  /** It has members under it: how many, whether they are folded away, and the way to fold them. */
  members?: { count: number; folded: boolean; onToggle: () => void } | undefined
  /** 「复核 N 处改动」: the session's changes wait for the person; pressing it pushes the review over the list. */
  review?: string | undefined
  onReview?: ((id: string) => void) | undefined
  /** A handoff here waits for its result to be handed back. */
  handoffWaits?: boolean
  /** The plugin page that started it: 「来自 <页面名>」. */
  from?: string | undefined
  approval: ApprovalHint | undefined
  task: TaskSummary
  harnessLabel: string
  harnessMark: string | undefined
  project: string | undefined
  inWaitingShelf: boolean
  selected: boolean
  /** Its menu is open: the row stays pressed, so it is clear what the menu acts on. */
  held: boolean
  unread: boolean
  stopping: boolean
  frozen: string | null
  leaving: boolean
  now?: number | undefined
  onSelect: (id: string) => void
  onHold: (task: TaskSummary) => void
}) {
  useLocale()
  const title = task.title || COPY.untitled
  const status = rowStatus(task, { unread, stopping, frozen: frozen !== null, approval: !!approval })
  const word = rowMeta(task, status, inWaitingShelf ? (project ?? COPY.noProject) : undefined)
  // A branch keeps the end that tells worktrees apart: its middle gives way first.
  const branch = word !== undefined && word === sessionBranch(task) ? word : undefined
  const reason = sessionReason(task, status, approval)
  const meta = [reason, branch === undefined && word, from && COPY.fromPage(from)].filter(Boolean).join(' · ')
  // While the connection is down the row says less, not that what it last knew stopped mattering.
  const strong =
    status.kind === 'waiting' || status.kind === 'failed' || showsUnread(status) || (status.kind === 'frozen' && waitsOnYou(task))
  const said = statusLabel(status, task.live)
  const details = [harnessLabel, said, reason, handoffWaits && COPY.returnPending]
    .filter(Boolean)
    .map(word => COPY.detailSeparator + word)
    .join('')
  const hold = useHold(() => {
    onHold(task)
  })
  return (
    <li
      className="phone-entry"
      data-team-member={member ? '' : undefined}
      data-flip-id={task.id}
      data-leaving={leaving ? '' : undefined}
      inert={leaving || undefined}>
      <button
        type="button"
        className={`phone-row ${selected ? 'is-selected' : ''} ${held ? 'is-held' : ''} ${strong ? 'is-strong' : ''} ${showsUnread(status) ? 'is-unread' : ''}`}
        data-task-id={leaving ? undefined : task.id}
        aria-current={selected ? 'page' : undefined}
        {...hold.handlers}
        onClick={() => {
          if (!hold.consume()) onSelect(task.id)
        }}
        onContextMenu={event => {
          event.preventDefault()
          onHold(task)
        }}>
        <span className="phone-row-line">
          {task.pinned && (
            <PinGlyph className="session-pin" size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} aria-label={COPY.pinned} />
          )}
          {task.worktree && (
            <FolderGit2
              className="session-worktree"
              size={12}
              nonScalingStroke
              strokeWidth={ICON_STROKE[12]}
              aria-label={`${task.worktree.removed ? COPY.worktreeRemoved : COPY.worktree} · ${escapeSecurityText(task.branch ?? task.worktree.branch)}`}
            />
          )}
          <span className="phone-row-title">{title}</span>
          <SessionStatus
            className="phone-row-status"
            status={status}
            live={task.live}
            inWaitingShelf={false}
            time={<SessionAge at={task.updatedAt} now={now} />}
            dateTime={task.updatedAt}
          />
        </span>
        <span className="phone-row-meta" aria-hidden="true">
          <span className="session-mark">
            <MarkTile mark={harnessMark} size={16} bare />
          </span>
          {branch === undefined ? (
            <span className="phone-row-meta-text">{[harnessLabel, meta].filter(Boolean).join(' · ')}</span>
          ) : (
            <span className="phone-row-meta-text phone-row-meta-branch">
              {harnessLabel && <span className="phone-row-meta-part">{`${harnessLabel} · `}</span>}
              <BranchName branch={branch} />
              {meta && <span className="phone-row-meta-part">{` · ${meta}`}</span>}
            </span>
          )}
          {handoffWaits && <span className="session-handoff">{COPY.returnPending}</span>}
          {status.kind === 'frozen' && <span className="session-frozen">{frozen}</span>}
        </span>
        <span className="sr-only">
          {details}
          <SessionAge at={task.updatedAt} now={now} prefix={COPY.detailSeparator} />
        </span>
      </button>
      {members && !leaving && (
        <TeamFold className="phone-team-fold" count={members.count} folded={members.folded} onToggle={members.onToggle} />
      )}
      {review && onReview && !leaving && (
        <div className="phone-row-review">
          <Button
            size="sm"
            variant="secondary"
            icon={DiffGlyph}
            data-review-task={task.id}
            aria-label={`${review} · ${title}`}
            onClick={() => {
              onReview(task.id)
            }}>
            {review}
          </Button>
        </div>
      )}
    </li>
  )
})

function PhoneGroup({
  group,
  approvalBySession,
  snapshot,
  context,
  awaiting,
  settled,
  selectedId,
  heldId,
  isUnread,
  cancelling,
  frozen,
  now,
  onSelect,
  onNewIn,
  onEditProject,
  onHold,
  reviews,
  onReview,
  foldedSet,
  onFoldMembers,
}: ProjectNavigationActions & {
  reviews?: ReadonlyMap<string, string> | undefined
  onReview?: ((id: string) => void) | undefined
  /** The sessions whose members this device has folded, and the way to fold a session's members. */
  foldedSet: ReadonlySet<string>
  onFoldMembers: (leadId: string) => void
  group: SessionGroup
  approvalBySession: ReturnType<typeof pendingApprovals>
  snapshot: AppSnapshot
  context: string
  awaiting: ReadonlySet<string>
  settled: () => void
  selectedId: string | null
  heldId: string | undefined
  isUnread: (task: TaskSummary) => boolean
  cancelling: ReadonlySet<string>
  frozen: string | null
  now?: number | undefined
  onSelect: (id: string) => void
  onNewIn?: (workspaceId: string) => void
  onHold: (task: TaskSummary) => void
}) {
  const shown = useMemo(() => foldMembers(group.tasks, group.members, foldedSet), [group.tasks, group.members, foldedSet])
  const rows = usePresence(shown.tasks, task => task.id, context, settled)
  const workspaceId = group.workspaceId
  const waiting = group.id === 'waiting'
  const workspaces = snapshot.catalog?.workspaces
  return (
    <section className="phone-group" aria-label={group.label} data-shelf={group.id} data-flip-id={`group:${group.id}`} data-flip-scope="">
      {group.project ? (
        <>
          <ProjectGroupHeading project={group.project} onNewIn={workspaceId ? onNewIn : undefined} onEditProject={onEditProject} />
          <ParkedProjectDraft id={group.project.id} />
        </>
      ) : (
        <div className="phone-group-head">
          <h2 className="phone-group-label">{group.label}</h2>
          {waiting && <span className="phone-group-count">{group.tasks.length}</span>}
          <span className="phone-group-rule" />
          {workspaceId !== undefined && onNewIn && (
            <IconButton
              className="phone-group-new"
              size="xs"
              label={COPY.newInProject(group.label)}
              icon={PlusGlyph}
              onClick={() => {
                onNewIn(workspaceId)
              }}
            />
          )}
        </div>
      )}

      <ul className="phone-card">
        {rows.map(({ item: task, leaving }) => {
          const project = waiting && workspaces ? projectOf(task, workspaces) : undefined
          const harness = taskHarness(snapshot, task)
          const review = reviews?.get(task.id)
          const members = shown.byLead.get(task.id)
          return (
            <PhoneRow
              member={group.members?.has(task.id) === true}
              members={
                members
                  ? {
                      count: members.length,
                      folded: foldedSet.has(teamFoldKey(task.id)),
                      onToggle: () => {
                        onFoldMembers(task.id)
                      },
                    }
                  : undefined
              }
              handoffWaits={awaiting.has(task.id)}
              from={originTitle(task, snapshot)}
              key={task.id}
              task={task}
              approval={approvalBySession.get(task.id)}
              harnessLabel={harness.label}
              harnessMark={harness.mark}
              project={project && projectName(project)}
              inWaitingShelf={waiting}
              selected={!leaving && task.id === selectedId}
              held={!leaving && task.id === heldId}
              unread={task.id !== selectedId && isUnread(task)}
              stopping={cancelling.has(task.id)}
              frozen={frozen}
              leaving={leaving}
              now={now}
              onSelect={onSelect}
              onHold={onHold}
              review={review}
              onReview={review ? onReview : undefined}
            />
          )
        })}
      </ul>
      {group.project && <ProjectChildren id={group.project.id} />}
    </section>
  )
}

/**
 * The phone's root page: 会话 with 新建会话, the search, then 需要你 while something waits and a section per project,
 * with 已归档 at the end. A row is 64 high: the title and its status slot, then the engine's mark, the Agent and one more
 * fact. Opening a row pushes the session over this page; holding it opens its menu as a sheet. Elsewhere than the Latch
 * app on that computer, the computer's name heads the page.
 */
export function PhoneSessionList({
  space,
  snapshot,
  searchResults,
  archiveBatch,
  archiveUndo,
  connection,
  selectedId,
  isUnread,
  cancelling,
  search,
  onSearch,
  searchRef,
  searching,
  onSearching,
  filter,
  onFilter,
  onSelect,
  onNew,
  onMarketplace,
  onNewIn,
  onEditProject,
  onBrowseProjects,
  sessionMenu,
  now,
  banners,
  host,
  notifications,
  inbox,
  reviews,
  onReview,
}: ProjectNavigationActions & {
  inbox?: { count: number; hasItems: boolean; label: string; open: () => void }
  onBrowseProjects?: () => void
  /** Rows whose changes wait on the person, with the words of their 「复核 N 处改动」. */
  reviews?: ReadonlyMap<string, string>
  onReview?: (id: string) => void
  snapshot: AppSnapshot
  searchResults?: import('react').ReactNode
  archiveBatch?: import('react').ReactNode
  archiveUndo?: import('react').ReactNode
  connection: ConnectionStatus
  selectedId: string | null
  isUnread: (task: TaskSummary) => boolean
  cancelling: ReadonlySet<string>
  search: string
  onSearch: (value: string) => void
  searchRef: RefObject<HTMLInputElement | null>
  /** The search is in use: its 取消 shows. */
  searching: boolean
  onSearching: (open: boolean) => void
  filter: SessionFilter
  onFilter: (filter: SessionFilter) => void
  onSelect: (id: string) => void
  onNew: () => void
  onMarketplace?: (() => void) | undefined
  onNewIn?: (workspaceId: string) => void
  /** No longer drawn here: the connection's own notices offer 重试. Kept until the shell stops passing it. */
  onRefresh?: () => Promise<void>
  sessionMenu: (task: TaskSummary) => MenuSection[]
  now?: number | undefined
  /** Notices about the connection and the Host, at the top of the list. */
  banners?: ReactNode
  /** The computer's name heading the page, as the computer popover's trigger (`PhoneComputer`). */
  host?: ReactNode
  /** Notification Center trigger rendered in the phone header. */
  notifications?: ReactNode
  /** Code's tab where the Host has 我的 Agent: its own sessions, though a search finds delegations too. */
  space?: Space | undefined
}) {
  const locale = useLocale()
  const list = useRef<HTMLElement>(null)
  const [held, setHeld] = useState<TaskSummary | null>(null)
  const api = useApi()
  const [foldedSet, toggleFold] = useFoldedShelves(shelvesKey(api, snapshot.device.id))
  const { tasks, handoffs, teams } = snapshot
  const workspaces = snapshot.catalog?.workspaces
  const approvalBySession = useMemo(() => pendingApprovals(snapshot.approvals), [snapshot.approvals])
  const sessions = useMemo(() => inSpace(tasks, space), [tasks, space])
  const empty = sessions.length === 0
  const closeSearch = () => {
    onSearch('')
    onSearching(false)
    searchRef.current?.blur()
  }
  const frozen = useLastConfirmed(connection, snapshot)
  const archived = filter === 'archived'
  const listed = search.trim() ? undefined : space
  const own = useMemo(() => (listed === space ? sessions : inSpace(tasks, listed)), [listed, space, sessions, tasks])
  const visible = useMemo(() => filterSessions(tasks, filter, search, listed, workspaces), [tasks, filter, search, listed, workspaces])
  const awaiting = useMemo(() => sessionsAwaitingReturn(handoffs ? { tasks, handoffs } : { tasks }), [tasks, handoffs])
  const browsing = !search && !archived
  const projectSections = snapshot.catalog?.projectFolders !== undefined && browsing
  const direct = useDirectSessions(visible, projectSections)
  const shortcuts = useContext(ProjectShortcuts)
  const savedPins = shortcuts?.pins
  const homeHost = shortcuts?.home
  const pinned = useMemo(
    () => (browsing && savedPins?.length ? resolvePins(savedPins, homeHost, snapshot.catalog?.workspaces, []) : []),
    [browsing, savedPins, homeHost, snapshot.catalog?.workspaces],
  )
  const separateWaiting = browsing && !inbox
  const groups = useMemo(
    () =>
      groupSessions(direct, workspaces, {
        includeEmpty: projectSections,
        teams,
        ...(separateWaiting ? { waitingFrom: own } : {}),
      }),
    [direct, workspaces, projectSections, teams, separateWaiting, own, locale],
  )
  const archivedCount = own.filter(task => task.archived).length
  const context = `${filter}\u0000${search}`
  const signature = groups.map(group => `${group.id}:${group.tasks.map(task => task.id).join(',')}`).join('|')
  const remeasure = useListMotion(list, context, signature)
  const heldTask = held ? snapshot.tasks.find(task => task.id === held.id) : undefined
  const heldMenu = useMemo(() => (heldTask ? sessionMenu(heldTask) : null), [heldTask, sessionMenu, locale])
  const remote = !deviceAccess(snapshot, currentShell(), api).local
  return (
    <div className="phone-list-page">
      {remote
        && (host ?? (
          <p className="phone-list-host" title={computerName(snapshot.hostName)}>
            <LaptopGlyph size={16} nonScalingStroke strokeWidth={ICON_STROKE[16]} aria-hidden="true" />
            <span className="phone-list-host-name">{computerName(snapshot.hostName)}</span>
          </p>
        ))}
      <header className="phone-list-head">
        <h1>{WORK_NAV.project}</h1>
        {onBrowseProjects && <IconButton size="lg" label={COPY.browseProjects} icon={FolderGit2} onClick={onBrowseProjects} />}
        {onMarketplace && (
          <IconButton size="lg" label={SHELL_COPY.marketplace} icon={MarketGlyph} data-marketplace-nav="" onClick={onMarketplace} />
        )}
        {notifications}
        <IconButton size="lg" label={COPY.create} icon={NewSessionGlyph} onClick={onNew} />
      </header>
      <div className="phone-search" data-searching={searching ? '' : undefined}>
        <SearchField
          ref={searchRef}
          className="phone-search-field"
          label={COPY.searchSessions}
          placeholder={COPY.search}
          value={search}
          onValueChange={onSearch}
          onFocus={() => {
            onSearching(true)
          }}
        />
        {searching && (
          <Button variant="ghost" onClick={closeSearch}>
            {COPY.cancel}
          </Button>
        )}
      </div>
      <div className="phone-list-scroll">
        {archived && (
          <button
            type="button"
            className="phone-archived-back"
            onClick={() => {
              onFilter('all')
            }}>
            <ChevronLeftGlyph size={16} nonScalingStroke strokeWidth={ICON_STROKE[16]} aria-hidden="true" />
            <span>{COPY.archived}</span>
            <span className="phone-archived-count">{archivedCount}</span>
          </button>
        )}
        {inbox && inbox.hasItems && !searching && !archived && (
          <button type="button" className="phone-inbox" onClick={inbox.open}>
            <Flag size={16} aria-hidden="true" />
            {inbox.label}
            {inbox.count > 0 && <span className="work-inbox-count">{inbox.count}</span>}
            <ChevronRight aria-hidden="true" size={16} />
          </button>
        )}
        {archiveBatch}
        {searchResults}
        {banners}
        {pinned.length > 0 && (
          <section className="phone-pins" aria-label={PIN_COPY.shelf}>
            <h2>{PIN_COPY.shelf}</h2>
            <ProjectPins rows={pinned} />
          </section>
        )}
        <nav ref={list} className="phone-sessions" aria-label={COPY.navigation} data-session-filter={filter}>
          {groups.length === 0 ? (
            <div className="phone-empty">
              <p>{search ? COPY.noMatches : empty ? COPY.empty : archived ? COPY.noArchived : COPY.noSessions}</p>
              {empty && !search && (
                <>
                  <span>{COPY.savedHere}</span>
                  <Button size="xs" onClick={onNew}>
                    {COPY.create}
                  </Button>
                </>
              )}
            </div>
          ) : (
            groups.map(group => (
              <PhoneGroup
                key={group.id}
                group={group}
                snapshot={snapshot}
                approvalBySession={approvalBySession}
                context={context}
                awaiting={awaiting}
                settled={remeasure}
                selectedId={selectedId}
                heldId={heldTask?.id}
                isUnread={isUnread}
                cancelling={cancelling}
                frozen={frozen}
                now={now}
                onSelect={onSelect}
                onNewIn={onNewIn}
                onHold={setHeld}
                reviews={reviews}
                onReview={onReview}
                foldedSet={foldedSet}
                onFoldMembers={leadId => {
                  toggleFold(teamFoldKey(leadId))
                }}
                onEditProject={onEditProject}
              />
            ))
          )}
        </nav>
        {archivedCount > 0 && !archived && !search && (
          <button
            type="button"
            className="phone-archived-row"
            aria-label={COPY.archivedCount(archivedCount)}
            onClick={() => {
              onFilter('archived')
            }}>
            <ArchiveGlyph size={16} nonScalingStroke strokeWidth={ICON_STROKE[16]} aria-hidden="true" />
            <span>{COPY.archived}</span>
            <span className="phone-archived-count">{archivedCount}</span>
          </button>
        )}
      </div>
      {archiveUndo}
      <ActionSheet
        label={heldTask ? heldTask.title || COPY.untitled : COPY.actions}
        sections={heldMenu}
        onClose={() => {
          setHeld(null)
        }}
      />
    </div>
  )
}

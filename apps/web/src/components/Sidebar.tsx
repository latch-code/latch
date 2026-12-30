import { sessionPinKey } from '../pinOrder.ts'
import { LocalProject, ProjectShortcuts, ProjectPins, resolvePins, PIN_COPY } from './ProjectPins.tsx'
import { DispatchShelf } from './DispatchShelf.tsx'
import { DispatchProvider, nextStop, useDispatchMembers } from './dispatched.ts'
import { NeedsYouContext, SidebarRail, ProjectTreeContext, useDirectSessions } from './projectTree.ts'
import { AfterFirstVisit } from './DeferredContent.tsx'
import { sessionsAwaitingReturn } from '../handoffs/model.ts'
import {
  foldSummary,
  foldWaits,
  ProjectGroupHeading,
  ProjectChildren,
  ProjectFacets,
  ShelfHead,
  type FoldSummary,
  type ProjectNavigationActions,
  type ShelfWaits,
} from './ProjectNavigation.tsx'
import { Fragment, memo, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { RunningWorkMenu } from '../shell/RunningWork.tsx'
import { Coffee, ListFilter } from 'lucide-react'
import type { AppSnapshot, TaskSummary } from '@latch-code/protocol'
import { taskHarness } from '../composerChoice.ts'
import { defineCopy, formatNumber, useLocale } from '../core/i18n.ts'
import { useHostRegistry } from '../core/hostRegistry.tsx'
import { useApi } from '../core/hostScope.tsx'
import { needsYouAmong, needsYouCount, needsYouUnder } from '../core/needsYou.ts'
import { hostView } from '../core/permissions.ts'
import { computerName } from '../core/securityCopy.ts'
import { setPreference, setRemoteProjectOrder, usePreferences, type SessionLayout, type SessionSort } from '../preferences.ts'
import { orderComputerLists, otherComputerLists, otherWaiting, sharedKey, useComputers, type OtherWaiting } from '../core/computers.ts'
import { LocalComputerBar, OtherComputersSessions, OtherComputersWaiting, OtherWaitingTitle, type StartOnComputer } from './Computers.tsx'
import { usePresence } from '../hooks/useListMotion.ts'
import { projectName } from '../projects.tsx'
import {
  pendingApprovals,
  filterSessions,
  groupSessions,
  inSpace,
  projectOf,
  orderProjectShelves,
  shelvesKey,
  rowStatus,
  foldMembers,
  teamFoldKey,
  cutShelf,
  cutsShelf,
  shelfMoreKey,
  LOCAL_COMPUTER_SHELF,
  type SessionFilter,
  type SessionGroup,
  type Space,
} from '../sessions.ts'
import type { ConnectionStatus } from '../core/useHarness.ts'
import type { ComputersView } from '../core/shell.ts'
import { listKey, remoteShelfSignature, useSessionFocus, useSidebarMotion, useSidebarSelection } from './sidebarNavigation.ts'
import { LocalSessionRow } from './LocalSessionRow.tsx'
import { useFoldedShelves } from './TeamFold.tsx'
import { Menu, type MenuSection } from './overlays.tsx'
import { StateMark, useLastConfirmed } from './SessionStatus.tsx'
import {
  ChevronRightGlyph,
  Collapse,
  ICON_STROKE,
  Icon,
  IconButton,
  Tooltip,
  ArchiveGlyph,
  ChevronLeftGlyph,
  LaptopGlyph,
  PlusGlyph,
  type MenuTriggerProps,
} from '@latch-code/ui'
import { originTitle } from '../plugin-pages/model.ts'
import {
  connectionTrouble,
  NavFoot,
  NavTop,
  SidebarTools,
  NewSessionRow,
  type WorkbenchLinks,
  type SidebarLinks,
  type SpacesProps,
} from '../shell/SpaceNav.tsx'
import { SESSION_LIST_COPY as COPY } from './sessionList.copy.ts'
import { useProjectReorder, type ProjectReorder } from './useProjectReorder.ts'

export const connectionLabels = defineCopy<Record<ConnectionStatus, string>>(
  { connected: '已连接', connecting: '同步中', reconnecting: '重新连接中', offline: '离线' },
  { connected: 'Connected', connecting: 'Syncing', reconnecting: 'Reconnecting', offline: 'Offline' },
)

/** Copy specific to the sidebar shell chrome (awake indicator & multi-computer device header). */
const SIDEBAR_COPY = defineCopy(
  {
    keepingAwake: '保持唤醒中',
    addComputer: '添加电脑',
  },
  {
    keepingAwake: 'Keeping awake',
    addComputer: 'Add computer',
  },
)

/** The connection is named only when it is not healthy. */
export const connectionProblem = (connection: ConnectionStatus) => connection === 'reconnecting' || connection === 'offline'

const NO_ROWS: readonly TaskSummary[] = []

// A new task listing rebuilds the shelves and read markers even when only the open session's timestamp moved.
// Share unchanged shelves by row identity and order, keeping just this list's current rows and marks.
type Shelf = SessionGroup & { unread?: ReadonlySet<string> | undefined; awaiting?: ReadonlySet<string> | undefined }

function shelfSelector() {
  let previous = new Map<string, Shelf>()
  let previousScope: string | undefined
  return (scope: string, groups: SessionGroup[], isUnread: (task: TaskSummary) => boolean, awaiting: ReadonlySet<string>) => {
    const current = new Map<string, Shelf>()
    for (const group of groups) {
      const last = scope === previousScope ? previous.get(group.id) : undefined
      let same =
        last !== undefined
        && last.project === group.project
        && last.workspaceId === group.workspaceId
        && last.label === group.label
        && last.tasks.length === group.tasks.length
      let unread: Set<string> | undefined
      let waiting: Set<string> | undefined
      group.tasks.forEach((task, index) => {
        const fresh = isUnread(task)
        const waits = awaiting.has(task.id)
        if (same && last) {
          same =
            last.tasks[index] === task
            && last.members?.has(task.id) === group.members?.has(task.id)
            && !!last.unread?.has(task.id) === fresh
            && !!last.awaiting?.has(task.id) === waits
        }
        if (fresh) (unread ??= new Set<string>()).add(task.id)
        if (waits) (waiting ??= new Set<string>()).add(task.id)
      })
      current.set(group.id, same && last ? last : { ...group, unread, awaiting: waiting })
    }
    previous = current
    previousScope = scope
    return [...current.values()]
  }
}

const SessionGroupView = memo(function SessionGroupView({
  group,
  snapshot,
  context,
  settled,
  selectedId,
  cancelling,
  frozen,
  folded,
  toggleShelf,
  foldedSet,
  onFoldMembers,
  now,
  onSelect,
  onNewIn,
  onNewWithoutProject,
  onEditProject,
  reorder,
  menu,
  onRename,
  clearing,
  others = [],
  pins,
  onOpenRemoteSession,
  onSwitchComputer,
  hideHead = false,
  limited = false,
  whole = false,
  linked,
  pinnedProject,
}: ProjectNavigationActions & {
  pinnedProject: boolean
  linked: boolean
  pins?: ReturnType<typeof resolvePins>
  /** 需要你 only: what waits on other computers, after this computer's own rows. */
  others?: readonly OtherWaiting[]
  onOpenRemoteSession?: ((hostId: string, taskId: string, separateWindow?: boolean) => void) | undefined
  onSwitchComputer?: ((hostId: string) => void) | undefined
  /** Omit the shelf header when the parent Level-1 device container already names this computer. */
  hideHead?: boolean | undefined
  /** The shelf lists its first sessions (`cutShelf`) and offers 展开显示 for the rest. */
  limited?: boolean
  /** The person opened the shelf up: every session shows, and 收起 cuts it again. */
  whole?: boolean
  group: Shelf
  reorder?: ProjectReorder
  snapshot: Pick<AppSnapshot, 'catalog' | 'agentChats' | 'apps'> & {
    approvalBySession: ReturnType<typeof pendingApprovals>
  }
  /** The filter the list shows; rows leave at once when it changes. */
  context: string
  /** Called once rows that left have folded away. */
  settled: () => void
  selectedId: string | null
  cancelling: ReadonlySet<string>
  frozen: string | null
  folded: boolean
  toggleShelf: (id: string) => void
  /** The shelves and the sessions whose members this device has folded, and the way to fold a session's members. */
  foldedSet: ReadonlySet<string>
  onFoldMembers: (leadId: string) => void
  now?: number | undefined
  onSelect: (id: string) => void
  onNewIn?: (workspaceId: string) => void
  onNewWithoutProject?: () => void
  menu: (task: TaskSummary, clearing?: boolean) => MenuSection[]
  onRename?: ((task: TaskSummary, title: string) => Promise<unknown>) | undefined
  clearing?: boolean | undefined
}) {
  const rail = useContext(SidebarRail)
  const shown = useMemo(() => foldMembers(group.tasks, group.members, foldedSet), [group.tasks, group.members, foldedSet])
  // Cut, the open session stays in view after the first rows; shown whole, every row is in its own place.
  const keep = limited && !whole ? selectedId : null
  const cut = useMemo(
    () => (limited ? cutShelf(shown.tasks, group.members, keep) : { head: shown.tasks, rest: NO_ROWS }),
    [limited, shown.tasks, group.members, keep],
  )
  // Opening the shelf up or cutting it moves rows between the two lists at once: the fold is the motion, not each row.
  const presence = `${context}:${whole ? 'whole' : 'cut'}`
  const rows = usePresence(cut.head, task => task.id, presence, settled)
  const restRows = usePresence(cut.rest, task => task.id, presence, settled)
  const more = cut.rest.length > 0
  const moreButton = useRef<HTMLButtonElement>(null)
  // 收起 pressed with the start of the rest scrolled out of view: the fold would carry the button away from the pointer,
  // so the shelf shuts at once and the list scrolls to keep the button where it was pressed.
  const [snap, setSnap] = useState(false)
  const pressedAt = useRef<number | null>(null)
  const toggleMore = () => {
    const button = moreButton.current
    const scroller = button?.closest<HTMLElement>('.session-list')
    const rest = button?.previousElementSibling
    const far = whole && button && scroller && rest ? rest.getBoundingClientRect().top < scroller.getBoundingClientRect().top : false
    pressedAt.current = far && button ? button.getBoundingClientRect().top : null
    setSnap(far)
    toggleShelf(shelfMoreKey(group.id))
  }
  useLayoutEffect(() => {
    const before = pressedAt.current
    pressedAt.current = null
    const button = moreButton.current
    const scroller = button?.closest<HTMLElement>('.session-list')
    if (before === null || !button || !scroller) return
    scroller.scrollTop += button.getBoundingClientRect().top - before
    settled()
  }, [whole, settled])
  const onFold = useCallback(() => toggleShelf(group.id), [toggleShelf, group.id])
  const workspaceId = group.workspaceId
  const waiting = group.id === 'waiting'
  const remoteOnly = waiting && !group.tasks.length && others.length > 0
  const pinned = group.id === 'pinned'
  const workspaces = snapshot.catalog?.workspaces
  const manageable = snapshot.catalog !== undefined
  const needsYou = useContext(NeedsYouContext)
  // The rows a header stands for, as 「需要你」 has them; while the connection is down nothing live is said of them.
  const needsOf = (tasks: readonly TaskSummary[]) =>
    frozen === null
      ? needsYouAmong(
          needsYou.here,
          tasks.map(task => task.id),
        )
      : undefined
  const count = waiting
    ? needsYouAmong(
        needsYou.here,
        group.tasks.map(task => task.id),
      ).count
      + others.reduce(
        (sum, other) => sum + (other.live ? needsYouCount(needsYou.all, { host: other.computer.hostId, space: 'code' }) : 0),
        0,
      )
    : 0
  const statusOf = useCallback(
    (task: TaskSummary) =>
      rowStatus(task, {
        unread: task.id !== selectedId && group.unread?.has(task.id) === true,
        stopping: cancelling.has(task.id),
        frozen: frozen !== null,
        approval: snapshot.approvalBySession.has(task.id),
      }),
    [selectedId, group.unread, cancelling, frozen, snapshot.approvalBySession],
  )
  const heading = pinned || waiting
  // Folded, the header says what its rows' marks would: what waits, failed, runs or is new in there.
  // Open, a heading's rows say it themselves; a shelf among the projects says what waits in it, as projects do.
  const counted = !group.project && !waiting && (folded || !heading)
  const statuses = folded || counted ? group.tasks.map(statusOf) : undefined
  const summary = statuses && !group.project ? foldSummary(statuses, needsOf(group.tasks)) : undefined
  const hidden = folded ? summary : undefined
  const listed = { sessions: group.tasks.map(task => task.id) }
  const needs = counted && foldWaits(summary) ? needsYouUnder(needsYou.here, listed) : []
  const next = nextStop(needs, listed, { sessionId: selectedId })
  const waits: ShelfWaits | undefined =
    next && 'sessionId' in next
      ? {
          count: needs.length,
          failed: needs.every(item => item.notification.kind === 'failed'),
          open: () => onSelect(next.sessionId),
        }
      : undefined
  // And 展开显示 says the same of the sessions past the cut, with the members under them.
  const past =
    more && !whole && !folded
      ? cut.rest.flatMap(task => (group.members?.has(task.id) ? [] : [task, ...(shown.byLead.get(task.id) ?? NO_ROWS)]))
      : undefined
  const moreHidden = past && foldSummary(past.map(statusOf), needsOf(past))
  // Keep the summary stable while an unrelated session streams.
  const membersHiddenByLead = useMemo(() => {
    const map = new Map<string, FoldSummary | undefined>()
    for (const [lead, members] of shown.byLead) {
      if (!foldedSet.has(teamFoldKey(lead))) continue
      const memberNeeds =
        frozen === null
          ? needsYouAmong(
              needsYou.here,
              members.map(task => task.id),
            )
          : undefined
      map.set(lead, foldSummary(members.map(statusOf), memberNeeds))
    }
    return map
  }, [shown.byLead, foldedSet, statusOf, frozen, needsYou.here])
  const row = ({ item: task, leaving }: { item: TaskSummary; leaving: boolean }, pinReorder?: ProjectReorder) => {
    const project = (waiting || pinned) && workspaces ? projectOf(task, workspaces) : undefined
    const harness = taskHarness(snapshot, task)
    const memberCount = shown.byLead.get(task.id)?.length
    const selected = !leaving && task.id === selectedId
    return (
      <LocalSessionRow
        member={group.members?.has(task.id) === true}
        memberCount={memberCount}
        membersFolded={memberCount !== undefined ? foldedSet.has(teamFoldKey(task.id)) : false}
        membersHidden={memberCount !== undefined ? membersHiddenByLead.get(task.id) : undefined}
        onFoldMembers={memberCount !== undefined ? onFoldMembers : undefined}
        handoffWaits={group.awaiting?.has(task.id) === true}
        from={originTitle(task, snapshot)}
        key={task.id}
        task={task}
        approval={snapshot.approvalBySession.get(task.id)}
        harnessLabel={harness.label}
        harnessMark={harness.mark}
        project={project && projectName(project)}
        inWaitingShelf={waiting}
        inPinnedShelf={pinned}
        pinReorder={pinReorder}
        selected={selected}
        unread={task.id !== selectedId && group.unread?.has(task.id) === true}
        stopping={cancelling.has(task.id)}
        frozen={frozen}
        leaving={leaving}
        now={now}
        onSelect={onSelect}
        menu={menu}
        onRename={manageable ? onRename : undefined}
        clearing={selected ? clearing : undefined}
      />
    )
  }
  return (
    <section
      className={hideHead ? 'session-group session-group-flat' : 'session-group'}
      aria-label={group.label}
      data-shelf={group.id}
      data-empty={rows.length === 0 && !pins?.length && !linked ? '' : undefined}
      data-flip-id={`group:${group.id}`}
      data-flip-scope="">
      {!hideHead
        && (group.project ? (
          <ProjectGroupHeading
            project={group.project}
            pinnedProject={pinnedProject}
            reorder={reorder}
            folded={folded}
            onFold={onFold}
            sessions={group.tasks}
            statuses={statuses}
            frozen={frozen !== null}
            selectedId={selectedId}
            onSelect={onSelect}
            onNewIn={workspaceId ? onNewIn : undefined}
            onEditProject={onEditProject}
          />
        ) : (
          <ShelfHead
            heading={heading}
            label={remoteOnly ? <OtherWaitingTitle /> : group.label}
            folded={folded}
            onFold={onFold}
            count={count || undefined}
            // 需要你 keeps its number folded: the size of the list is what its name asks for.
            mark={count ? undefined : hidden?.quiet}
            words={hidden?.words}
            waits={waits}
            name={group.label}
            actions={
              group.id === 'other' && onNewWithoutProject ? (
                <IconButton size="xs" label={COPY.newShort} tooltip={COPY.newShort} icon={PlusGlyph} onClick={onNewWithoutProject} />
              ) : undefined
            }
          />
        ))}
      {(!group.project || rows.length > 0 || linked) && (
        <Collapse open={hideHead || !folded}>
          {pins && (
            <ProjectPins
              rows={pins}
              sessions={rows.map(item => ({
                key: sessionPinKey(item.item.id),
                render: pinReorder => row(item, pinReorder),
              }))}
            />
          )}
          {rail && linked && group.project && (
            <DispatchShelf id={group.project.id} selectedId={selectedId} menu={menu} clearing={clearing} now={now} />
          )}
          {linked && group.project && <ProjectFacets id={group.project.id} onNewIn={onNewIn} />}
          {!pins && <ul>{rows.map(item => row(item))}</ul>}
          {more && (
            <>
              <Collapse className="session-rest" open={whole} lazy immediate={snap}>
                <ul>{restRows.map(item => row(item))}</ul>
              </Collapse>
              <Tooltip side="right" content={moreHidden?.words}>
                <button ref={moreButton} type="button" className="session-more" aria-expanded={whole} onClick={toggleMore}>
                  <span>{whole ? COPY.showLess : COPY.showMore}</span>
                  {moreHidden && <StateMark state={moreHidden.mark} />}
                </button>
              </Tooltip>
            </>
          )}
          {!rail && linked && group.project && <ProjectChildren id={group.project.id} withRooms={false} />}
          {waiting && (
            <OtherComputersWaiting
              sharedShelf={!remoteOnly}
              others={others}
              now={now}
              onOpenSession={onOpenRemoteSession}
              onSwitchComputer={onSwitchComputer}
            />
          )}
        </Collapse>
      )}
    </section>
  )
})

/**
 * The whole navigation of a wide window. At the top: the computer's name where the page is not the Latch app on that
 * computer, the switch between Code and 我的 Agent (where the Host has it), the place's primary and 搜索 (the palette
 * searches). Code lists its shelves: 需要你, each project, 无项目 and a quiet 已归档 row, without the sessions delegated to
 * an Agent; 我的 Agent lists your Agents and their recent delegations. 「项目」 heads the projects with a + that adds one (on
 * this Mac). Global controls stay on the rail or in the classic footer. A shelf folds with its chevron; what ended up there stays one click away.
 */
/**
 * Freezes an inactive keep-alive sidebar space pane so Code and 我的 Agent never re-render each other while hidden, but
 * for what a computer takes back (`sharedKey`).
 */
const FrozenSidebarPane = memo(
  function FrozenSidebarPane({ active, children }: { active: boolean; shared: string; children: ReactNode }) {
    return <AfterFirstVisit active={active}>{children}</AfterFirstVisit>
  },
  (prev, next) => !next.active && prev.shared === next.shared,
)

interface SidebarFootProps {
  /** 设置, where this device can open it. */
  onSettings?: (() => void) | undefined
  hostProblem: { text: string } | null
  /** The desktop app is keeping this Mac awake: why, for the hover of the glyph beside the computer's name. */
  keepAwake?: string
  /** 应用 at the foot, where plugin pages are applied. */
  apps?: { current: boolean; onOpen: () => void } | undefined
  /** 额度与用量 in the foot's row, where this window shows it there. */
  quota?: import('react').ReactNode
  /** 检查更新 at the right end of the foot's row. */
  update?: import('react').ReactNode
  connection: ConnectionStatus
}
/** Keep a single set of global controls reachable even when the list collapses. */
export function SidebarFoot({
  apps,
  quota,
  onSettings,
  connection,
  hostProblem,
  keepAwake,
  update,
  rail = false,
}: SidebarFootProps & { rail?: boolean }) {
  const awake = keepAwake !== undefined && keepAwake !== '' && connection === 'connected'
  return (
    <NavFoot
      rail={rail}
      apps={apps}
      quota={quota}
      settings={onSettings}
      trouble={connectionTrouble(connection, hostProblem)}
      update={update}
      // While the desktop app keeps this Mac awake, a small glyph in the row says so on hover.
      awake={
        awake && (
          <Tooltip side={rail ? 'right' : undefined} content={keepAwake}>
            <span className="sidebar-awake" tabIndex={0} role="img" aria-label={SIDEBAR_COPY.keepingAwake}>
              <Icon icon={Coffee} size={14} />
            </span>
          </Tooltip>
        )
      }
    />
  )
}

export const Sidebar = memo(function Sidebar({
  workbenchRail = false,
  snapshot,
  archiveBatch,
  archiveUndo,
  selectedId,
  isUnread,
  cancelling,
  filter,
  onFilter,
  onSelect,
  onNew,
  onNewHere,
  onNewIn,
  onNewWithoutProject,
  onSearch,
  onCreateProject,
  onBrowseProjects,
  onEditProject,
  drawer,
  onClose,
  connection,
  sessionMenu,
  onRenameSession,
  clearing,
  now,
  computerChip,
  sshTools,
  computerFeedback,
  spaces,
  work,
  agents,
  links,
  computerAtFoot = false,
  projectTree = false,
  projectOrder,
  onReorderProjects,
  computersView,
  activeHostId,
  activeRemoteSession,
  onSwitchComputer,
  onOpenRemoteSession,
  onStartOnComputer,
  onManageComputers,
  onAddComputer,
  ...foot
}: ProjectNavigationActions
  & SidebarFootProps & {
    workbenchRail?: boolean
    /** The computer popover in the sidebar's head (`NavTop`'s `computer`). */
    computerChip?: ((computers: ComputersView | undefined) => ReactNode) | undefined
    /** SSH tools put aside, each a way back to them. */
    sshTools?: ReactNode
    /** How going to another computer is going. It stands over the list's foot and takes no room from it. */
    computerFeedback?: ReactNode
    computersView?: ComputersView | undefined
    activeHostId?: string | undefined
    activeRemoteSession?: { hostId: string; taskId: string } | null | undefined
    onSwitchComputer?: ((hostId: string) => void) | undefined
    onOpenRemoteSession?: ((hostId: string, taskId: string, separateWindow?: boolean) => void) | undefined
    onStartOnComputer?: StartOnComputer | undefined
    onManageComputers?: ((hostId?: string) => void) | undefined
    onAddComputer?: (() => void) | undefined
    /** The two places, where the Host has 我的 Agent; without it there is only Code and no switch. */
    spaces?: SpacesProps | undefined
    work?: WorkbenchLinks | undefined
    /** 我的 Agent's primary (委托…) and list, drawn in its place. */
    agents?: { primary: import('react').ReactNode; list: import('react').ReactNode } | undefined
    links?: SidebarLinks
    /** The status bar names the computer, so the head does not. */
    computerAtFoot?: boolean
    projectTree?: boolean
    projectOrder?: readonly string[]
    onReorderProjects?: (ids: string[]) => void
    snapshot: AppSnapshot
    archiveBatch?: import('react').ReactNode
    /** The line that offers to take back an archive, while it can. */
    archiveUndo?: import('react').ReactNode
    selectedId: string | null
    isUnread: (task: TaskSummary) => boolean
    cancelling: ReadonlySet<string>
    filter: SessionFilter
    onFilter: (filter: SessionFilter) => void
    onSelect: (id: string) => void
    /** 新会话 at the top: on the computer in front. */
    onNew: () => void
    /** 新会话 on this Mac's own row; the same as `onNew` where the page is one computer's. */
    onNewHere?: (() => void) | undefined
    /** Starts a new session in a saved project; absent where this device cannot start one. */
    onNewIn?: (workspaceId: string) => void
    onNewWithoutProject?: () => void
    onSearch: () => void
    drawer: boolean
    onClose: () => void
    onRefresh: () => void
    sessionMenu: (task: TaskSummary, clearing?: boolean) => MenuSection[]
    /** Renames a session from its row, in place; without it 重命名 opens the menu's own dialog. */
    onRenameSession?: ((task: TaskSummary, title: string) => Promise<unknown>) | undefined
    clearing?: boolean | undefined
    now?: number | undefined
    onBrowseProjects?: () => void
    onCreateProject?: () => void
  }) {
  const inAgents = spaces?.space === 'agents' && agents !== undefined
  const shared = JSON.stringify([
    snapshot.instanceId,
    snapshot.device.id,
    snapshot.device.dataScope,
    snapshot.device.scopes,
    sharedKey(computersView?.computers),
  ])
  return (
    <div className="sidebar-body" data-space={spaces?.space ?? 'code'} data-compact-computers={work?.compactComputers || undefined}>
      <NavTop
        snapshot={snapshot}
        spaces={spaces}
        work={work}
        primary={inAgents ? agents.primary : <NewSessionRow onNew={onNew} drawer={drawer} />}
        onSearch={onSearch}
        drawer={drawer}
        onClose={onClose}
        computer={computerChip}
        computerTools={
          !inAgents
          && !work?.focus
          && (workbenchRail || filter !== 'archived') && (
            <span className="sidebar-group-actions">
              {projectTree && <OrganizeList />}
              {onAddComputer && <IconButton size="xs" label={SIDEBAR_COPY.addComputer} icon={PlusGlyph} onClick={onAddComputer} />}
            </span>
          )
        }
        links={links}
        computerAtFoot={computerAtFoot}
      />
      {work && workbenchRail && <SidebarTools railList links={links} hasSpaces={!!spaces} primary={inAgents ? agents.primary : null} />}
      {sshTools}
      <div className="sidebar-spaces">
        {agents && (
          <div
            className="sidebar-space-pane"
            hidden={!workbenchRail && !inAgents}
            inert={workbenchRail && !inAgents}
            aria-hidden={!inAgents || undefined}>
            <FrozenSidebarPane active={inAgents} shared={shared}>
              {agents.list}
            </FrozenSidebarPane>
          </div>
        )}
        <div
          className="sidebar-space-pane"
          hidden={!workbenchRail && inAgents}
          inert={workbenchRail && inAgents}
          aria-hidden={inAgents || undefined}>
          <FrozenSidebarPane active={!inAgents} shared={shared}>
            <SidebarRail.Provider value={workbenchRail}>
              {!workbenchRail && archiveBatch}
              <CodeList
                railBatch={workbenchRail ? archiveBatch : undefined}
                reviewingInbox={work?.inbox === true}
                projectTree={projectTree}
                projectOrder={projectOrder}
                onReorderProjects={onReorderProjects}
                snapshot={snapshot}
                selectedId={selectedId}
                isUnread={isUnread}
                cancelling={cancelling}
                filter={filter}
                onFilter={onFilter}
                onSelect={onSelect}
                onNew={onNew}
                onNewHere={onNewHere}
                onNewIn={onNewIn}
                onNewWithoutProject={onNewWithoutProject}
                onEditProject={onEditProject}
                onCreateProject={onCreateProject}
                onBrowseProjects={onBrowseProjects}
                connection={connection}
                sessionMenu={sessionMenu}
                onRenameSession={onRenameSession}
                clearing={clearing}
                now={now}
                space={spaces ? 'code' : undefined}
                computersView={computersView}
                activeHostId={activeHostId}
                activeRemoteSession={activeRemoteSession}
                onSwitchComputer={onSwitchComputer}
                onOpenRemoteSession={onOpenRemoteSession}
                onStartOnComputer={onStartOnComputer}
                onManageComputers={onManageComputers}
                onAddComputer={onAddComputer}
              />
              {archiveUndo}
            </SidebarRail.Provider>
          </FrozenSidebarPane>
        </div>
      </div>
      <RunningWorkMenu />
      {computerFeedback && <div className="computer-feedback-foot">{computerFeedback}</div>}
      {work && !workbenchRail && (
        <SidebarTools links={links} hasSpaces={!!spaces} drawer={drawer} primary={inAgents ? agents.primary : null} />
      )}
      {!workbenchRail && <SidebarFoot {...foot} connection={connection} />}
    </div>
  )
})

/**
 * The menu beside 「项目」: 整理侧边栏 and 会话排序方式, each a single choice kept on this device. Choosing one redraws the
 * list; nothing is sent to the Host.
 */
function organizeSections(layout: SessionLayout, sort: SessionSort): MenuSection[] {
  const layouts: ReadonlyArray<[SessionLayout, string]> = [
    ['project', COPY.byProject],
    ['computer', COPY.byComputer],
    ['merged', COPY.merged],
  ]
  const sorts: ReadonlyArray<[SessionSort, string]> = [
    ['updated', COPY.sortUpdated],
    ['created', COPY.sortCreated],
  ]
  return [
    {
      id: 'organize',
      items: [
        {
          id: 'layout',
          label: COPY.organizeSidebar,
          choices: layouts.map(([value, label]) => ({
            id: `layout-${value}`,
            label,
            checked: layout === value,
            onSelect: () => {
              setPreference('sessionLayout', value)
            },
          })),
        },
        {
          id: 'sort',
          label: COPY.sortSessions,
          choices: sorts.map(([value, label]) => ({
            id: `sort-${value}`,
            label,
            checked: sort === value,
            onSelect: () => {
              setPreference('sessionSort', value)
            },
          })),
        },
      ],
    },
  ]
}

const organizeTrigger = (props: MenuTriggerProps) => (
  <IconButton {...props} size="xs" label={COPY.organize} tooltip={COPY.organize} icon={ListFilter} />
)

function OrganizeList() {
  const { sessionLayout, sessionSort } = usePreferences()
  return (
    <Menu
      label={COPY.organize}
      placement="bottom-end"
      sections={() => organizeSections(sessionLayout, sessionSort)}
      frosted
      trigger={organizeTrigger}
    />
  )
}

/** Code's list: its shelves, without the sessions delegated to an Agent where the Host has 我的 Agent. */
const CodeList = memo(function CodeList({
  railBatch,
  reviewingInbox,
  snapshot,
  selectedId,
  isUnread,
  cancelling,
  filter,
  onFilter,
  onSelect,
  onNew,
  onNewHere,
  onNewIn,
  onNewWithoutProject,
  onEditProject,
  onCreateProject,
  onBrowseProjects,
  connection,
  sessionMenu,
  onRenameSession,
  clearing,
  now,
  space,
  projectTree,
  projectOrder,
  onReorderProjects,
  computersView,
  activeHostId,
  activeRemoteSession,
  onSwitchComputer,
  onOpenRemoteSession,
  onStartOnComputer,
  onManageComputers,
  onAddComputer,
}: ProjectNavigationActions & {
  railBatch?: ReactNode
  /** Adds a project: the + at the right of 「项目」, where this device can. */
  onBrowseProjects?: () => void
  onCreateProject?: (() => void) | undefined
  snapshot: AppSnapshot
  selectedId: string | null
  isUnread: (task: TaskSummary) => boolean
  cancelling: ReadonlySet<string>
  filter: SessionFilter
  onFilter: (filter: SessionFilter) => void
  onSelect: (id: string) => void
  /** 新会话 at the top: on the computer in front. */
  onNew: () => void
  /** 新会话 on this Mac's own row; the same as `onNew` where the page is one computer's. */
  onNewHere?: (() => void) | undefined
  onNewIn?: ((workspaceId: string) => void) | undefined
  onNewWithoutProject?: (() => void) | undefined
  connection: ConnectionStatus
  sessionMenu: (task: TaskSummary, clearing?: boolean) => MenuSection[]
  onRenameSession?: ((task: TaskSummary, title: string) => Promise<unknown>) | undefined
  clearing?: boolean | undefined
  now?: number | undefined
  space: Space | undefined
  reviewingInbox: boolean
  projectTree: boolean
  projectOrder: readonly string[] | undefined
  onReorderProjects: ((ids: string[]) => void) | undefined
  computersView?: ComputersView | undefined
  activeHostId?: string | undefined
  activeRemoteSession?: { hostId: string; taskId: string } | null | undefined
  onSwitchComputer?: ((hostId: string) => void) | undefined
  onOpenRemoteSession?: ((hostId: string, taskId: string, separateWindow?: boolean) => void) | undefined
  onStartOnComputer?: StartOnComputer | undefined
  onManageComputers?: ((hostId?: string) => void) | undefined
  onAddComputer?: (() => void) | undefined
}) {
  const list = useRef<HTMLElement>(null)
  const focusRows = useSessionFocus()
  const { pick, pickRemote } = useSidebarSelection(list, selectedId, activeRemoteSession, onSelect, onOpenRemoteSession)
  const scope = shelvesKey(useApi(), snapshot.device.id)
  const [folded, toggleShelf] = useFoldedShelves(scope)
  const preferences = usePreferences()
  // Only the wide window's project tree is arranged and cut; the keys step through the same rows (`listedSessions`).
  const layout: SessionLayout = projectTree ? preferences.sessionLayout : 'project'
  const sort: SessionSort = projectTree ? preferences.sessionSort : 'updated'
  const foldTeamMembers = useCallback(
    (leadId: string) => {
      toggleShelf(teamFoldKey(leadId))
    },
    [toggleShelf],
  )
  const frozen = useLastConfirmed(connection, snapshot)
  const locale = useLocale()
  const rail = useContext(SidebarRail)
  const approvalBySession = useMemo(() => pendingApprovals(snapshot.approvals), [snapshot.approvals])
  const dispatch = useDispatchMembers(snapshot, rail && projectTree && layout === 'project', frozen !== null, approvalBySession, cancelling)
  const archiveOpen = rail && filter === 'archived'
  const listingFilter = rail ? 'all' : filter
  const archived = listingFilter === 'archived'
  const byProject = projectTree && !archived && layout === 'project'
  const own = useMemo(() => inSpace(snapshot.tasks, space), [snapshot.tasks, space])
  const visible = useMemo(() => filterSessions(snapshot.tasks, listingFilter, '', space), [snapshot.tasks, listingFilter, space])
  const awaiting = useMemo(() => sessionsAwaitingReturn(snapshot), [snapshot.handoffs, snapshot.tasks])
  const projectSections = snapshot.catalog?.projectFolders !== undefined && !archived
  const fallbackComputers = useComputers()
  const computers = computersView ?? fallbackComputers
  const localHostId = hostView(snapshot)?.hostId
  const resolvedActiveHostId = activeHostId ?? localHostId
  const shortcuts = useContext(ProjectShortcuts)
  const focus = projectTree && !archived ? shortcuts?.focus : undefined
  const focusRemote = !!focus && focus !== localHostId
  // Only this Mac's page holds what waits on other computers (main gives it to no other page).
  const others = useMemo(
    () => (archived || focus || reviewingInbox ? [] : otherWaiting(computers, localHostId)),
    [archived, focus, reviewingInbox, computers, localHostId],
  )
  const needsYou = useContext(NeedsYouContext)
  const readKey = [...(useHostRegistry()?.entries ?? [])].flatMap(([id, entry]) => (entry.snapshot && !entry.isLocal ? [id] : [])).join(' ')
  const readHosts = useMemo(() => new Set(readKey ? readKey.split(' ') : []), [readKey])
  // The unified list's other computers (O2): memoized + locally ordered so local streaming never re-renders remote trees.
  const elsewhere = useMemo(() => {
    if (archived || space === 'agents') return []
    const base = otherComputerLists(computers, localHostId, needsYou.all, readHosts)
    return orderComputerLists(
      focus ? base.filter(row => row.hostId === focus) : base,
      preferences.computerOrder,
      preferences.remoteProjectOrder,
    )
  }, [archived, space, computers, localHostId, needsYou.all, readHosts, preferences.computerOrder, preferences.remoteProjectOrder, focus])
  const savedPins = shortcuts?.pins
  const pins = useMemo(
    () => (!archived && savedPins?.length ? resolvePins(savedPins, focus, snapshot.catalog?.workspaces, elsewhere) : []),
    [archived, savedPins, focus, snapshot.catalog?.workspaces, elsewhere],
  )
  const handleSelectLocal = useCallback(() => {
    if (localHostId) onSwitchComputer?.(localHostId)
  }, [localHostId, onSwitchComputer])
  const handleFoldLocal = useCallback(() => {
    toggleShelf(LOCAL_COMPUTER_SHELF)
  }, [toggleShelf])
  const handleReorderComputers = useCallback((ids: string[]) => {
    setPreference('computerOrder', ids)
  }, [])
  const handleReorderRemoteProjects = useCallback((hostId: string, ids: string[]) => {
    setRemoteProjectOrder(hostId, ids)
  }, [])
  const tree = useContext(ProjectTreeContext)
  const active = useContext(LocalProject)
  const hasLinks = (project: SessionGroup['project']) => {
    if (!tree || !byProject || !project || project.id === 'default') return false
    if (rail) return true
    const branch = tree.children.get(project.id)
    return (
      active === project.id
      || tree.drafting === project.id
      || tree.parked?.has(project.id)
      || !!(branch?.coordinator || branch?.rooms.length || branch?.work.length)
    )
  }
  const direct = useDirectSessions(visible, byProject)
  const shelves = useMemo(
    () =>
      groupSessions(direct, snapshot.catalog?.workspaces, {
        includeEmpty: projectSections,
        teams: snapshot.teams,
        ...(archived ? {} : { pinnedShelf: true }),
        ...(archived || projectTree ? {} : { waitingFrom: own }),
        layout,
        sort,
        computer: computerName(snapshot.hostName),
      }),
    [
      direct,
      snapshot.catalog?.workspaces,
      projectSections,
      snapshot.teams,
      archived,
      projectTree,
      own,
      locale,
      layout,
      sort,
      snapshot.hostName,
    ],
  )
  const ordered = useMemo(
    () => (byProject ? orderProjectShelves(shelves, snapshot.catalog?.workspaces, projectOrder ?? []) : shelves),
    [byProject, shelves, snapshot.catalog?.workspaces, projectOrder],
  )
  const [selectShelves] = useState(shelfSelector)
  const grouped = useMemo(() => selectShelves(scope, ordered, isUnread, awaiting), [selectShelves, scope, ordered, isUnread, awaiting])
  const { catalog, agentChats, apps } = snapshot
  const rowData = useMemo(
    () => ({ approvalBySession, ...(catalog && { catalog }), ...(agentChats && { agentChats }), ...(apps && { apps }) }),
    [catalog, agentChats, apps, approvalBySession],
  )
  const groups: Shelf[] = focusRemote ? [] : grouped.filter(group => group.id !== 'pinned')
  if (others.length && groups[0]?.id !== 'waiting') groups.unshift({ id: 'waiting', label: COPY.waiting, tasks: [] })
  const pinnedGroup =
    (!focusRemote && grouped.find(group => group.id === 'pinned'))
    || (pins.length ? { id: 'pinned', label: PIN_COPY.shelf, tasks: [] } : undefined)
  const projectIds = useMemo(
    () => (byProject ? grouped.flatMap(group => (group.project ? [group.project.id] : [])) : []),
    [byProject, grouped],
  )
  const reorder = useProjectReorder(projectIds, onReorderProjects)
  const archivedCount = useMemo(() => own.filter(task => task.archived).length, [own])
  const archivedShelf = useMemo((): Shelf | undefined => {
    if (!archiveOpen) return undefined
    const tasks = filterSessions(snapshot.tasks, 'archived', '', space).sort(
      (a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id),
    )
    return { id: 'archive', label: COPY.archived, tasks, unread: new Set(tasks.filter(isUnread).map(t => t.id)) }
  }, [archiveOpen, snapshot.tasks, space, isUnread, locale])
  const context = listingFilter
  const multiDevice = !archived && elsewhere.length > 0 && Boolean(localHostId) && !focus
  const localFolded = folded.has(LOCAL_COMPUTER_SHELF)
  const localActivity = useMemo(
    () =>
      multiDevice
        ? foldSummary(
            visible.map(task =>
              rowStatus(task, {
                unread: task.id !== selectedId && isUnread(task),
                stopping: cancelling.has(task.id),
                frozen: frozen !== null,
                approval: approvalBySession.has(task.id),
              }),
            ),
            frozen === null
              ? needsYouAmong(
                  needsYou.here,
                  visible.map(task => task.id),
                )
              : undefined,
          )
        : undefined,
    [multiDevice, visible, selectedId, isUnread, cancelling, frozen, needsYou.here, approvalBySession],
  )
  const signature =
    groups.map(group => `${group.id}:${folded.has(group.id) ? '' : group.tasks.map(task => task.id).join(',')}`).join('|')
    + (pinnedGroup ? '|pins:' + pins.length + ':' + pinnedGroup.tasks.length : '')
    + (multiDevice ? `|local:${localFolded ? '' : visible.length}` : '')
    + others
      .map(other => `|${other.computer.hostId}:${other.live ? other.items.map(item => item.taskId).join(',') : other.items.length}`)
      .join('')
    + remoteShelfSignature(elsewhere, folded)
  const { remeasure, onScroll, onTransitionEnd } = useSidebarMotion(list, context, signature)
  // 「项目」 heads the projects (and 无项目), after 需要你 and 置顶; its + adds one.
  const headAt = groups.findIndex(group => group.id !== 'waiting' && group.id !== 'pinned')
  const waitingGroup = multiDevice ? groups.find(group => group.id === 'waiting') : undefined
  const localGroups = multiDevice ? groups.filter(group => group.id !== 'waiting') : groups
  const projectsHead = !archived && (
    <div className="sidebar-group-label">
      {onBrowseProjects ? (
        <button
          type="button"
          className="project-browser-link"
          aria-label={COPY.browseProjects}
          title={COPY.browseProjects}
          onClick={onBrowseProjects}>
          {COPY.projects} <ChevronRightGlyph size={12} aria-hidden="true" />
        </button>
      ) : (
        <span>{COPY.projects}</span>
      )}
      <span className="sidebar-group-actions">
        {onAddComputer && !archived && (
          <IconButton
            size="xs"
            label={SIDEBAR_COPY.addComputer}
            tooltip={SIDEBAR_COPY.addComputer}
            icon={LaptopGlyph}
            onClick={onAddComputer}
          />
        )}
        {projectTree && <OrganizeList />}
        {onCreateProject && (
          <IconButton size="xs" label={COPY.addProject} tooltip={COPY.addProject} icon={PlusGlyph} onClick={onCreateProject} />
        )}
      </span>
    </div>
  )
  const selectedPin = !folded.has('pinned') && pinnedGroup?.tasks.some(task => task.id === selectedId)
  const activePin =
    shortcuts?.activeHostId === localHostId
    && !folded.has('pinned')
    && pins.some(({ pin }) => pin.kind === 'project' && pin.hostId === localHostId && pin.id === active)
  const renderGroup = (group: Shelf) => (
    <SessionGroupView
      group={group}
      linked={hasLinks(group.project)}
      pinnedProject={activePin && group.project?.id === active}
      reorder={reorder}
      snapshot={rowData}
      context={context}
      settled={remeasure}
      selectedId={selectedPin && group.id !== 'pinned' ? null : selectedId}
      cancelling={cancelling}
      frozen={frozen}
      folded={folded.has(group.id)}
      toggleShelf={toggleShelf}
      foldedSet={folded}
      onFoldMembers={foldTeamMembers}
      limited={group.id === 'archive' || (projectTree && !archived && cutsShelf(group.id))}
      whole={folded.has(shelfMoreKey(group.id))}
      now={now}
      onSelect={pick}
      onNewIn={onNewIn}
      onNewWithoutProject={onNewWithoutProject}
      menu={sessionMenu}
      onRename={onRenameSession}
      clearing={clearing}
      {...(group.id === 'pinned' ? { pins } : {})}
      hideHead={group.id === 'archive' || (multiDevice && group.id === 'here')}
      {...(group.id === 'waiting' ? { others, onOpenRemoteSession, onSwitchComputer } : {})}
      onEditProject={onEditProject}
    />
  )
  return (
    <DispatchProvider value={dispatch}>
      <nav
        ref={list}
        className="session-list"
        {...focusRows}
        aria-label={COPY.navigation}
        data-session-filter={listingFilter}
        data-multi-computer={multiDevice ? '' : undefined}
        onKeyDown={listKey}
        onScroll={onScroll}
        onTransitionEnd={onTransitionEnd}>
        {archived && (
          <button
            type="button"
            className="archived-back"
            onClick={() => {
              onFilter('all')
            }}>
            <ChevronLeftGlyph size={14} nonScalingStroke strokeWidth={ICON_STROKE[14]} aria-hidden="true" />
            <span>{COPY.archived}</span>
            <span className="archived-count">{archivedCount}</span>
          </button>
        )}
        {pinnedGroup && <Fragment key="pinned">{renderGroup(pinnedGroup)}</Fragment>}
        {(multiDevice || focusRemote) && localHostId ? (
          <>
            {waitingGroup && renderGroup(waitingGroup)}
            {!focusRemote && (
              <LocalComputerBar
                name={computerName(snapshot.hostName)}
                connection={connection}
                active={resolvedActiveHostId === localHostId}
                folded={localFolded}
                onFold={handleFoldLocal}
                count={visible.length}
                activity={localActivity}
                onSelect={handleSelectLocal}
                onNew={onNewHere ?? onNew}
                onCreateProject={onCreateProject}
                onBrowseProjects={onBrowseProjects}
                onManageComputers={onManageComputers}>
                {localGroups.length === 0 ? (
                  <div className="device-empty">
                    <p>{own.length === 0 ? COPY.savedHere : COPY.noSessions}</p>
                  </div>
                ) : (
                  localGroups.map(group => <Fragment key={group.id}>{renderGroup(group)}</Fragment>)
                )}
              </LocalComputerBar>
            )}
            <OtherComputersSessions
              lists={elsewhere}
              now={now}
              folded={folded}
              onFold={toggleShelf}
              layout={layout}
              limited={projectTree && !archived}
              activeHostId={resolvedActiveHostId}
              activeRemoteSession={activeRemoteSession}
              onSwitchComputer={onSwitchComputer}
              onOpenSession={pickRemote}
              onStartOnComputer={onStartOnComputer}
              onManageComputers={onManageComputers}
              onReorderComputers={projectTree && !archived && !focus ? handleReorderComputers : undefined}
              onReorderRemoteProjects={projectTree && !archived && layout === 'project' ? handleReorderRemoteProjects : undefined}
            />
          </>
        ) : (
          <>
            {headAt < 0 && projectsHead}
            {groups.length === 0 ? (
              <div className="list-empty">
                <p>{own.length === 0 ? COPY.savedHere : archived ? COPY.noArchived : COPY.noSessions}</p>
              </div>
            ) : (
              groups.map((group, index) => (
                <Fragment key={group.id}>
                  {index === headAt && projectsHead}
                  {renderGroup(group)}
                </Fragment>
              ))
            )}
          </>
        )}
        {!rail && archivedCount > 0 && !archived && !focusRemote && (
          <button
            type="button"
            className="archived-row"
            aria-label={COPY.archivedCount(archivedCount)}
            onClick={() => {
              onFilter('archived')
            }}>
            <span className="sidebar-row-icon">
              <ArchiveGlyph size={14} nonScalingStroke strokeWidth={ICON_STROKE[14]} aria-hidden="true" />
            </span>
            <span>{COPY.archived}</span>
            <span className="archived-count">{archivedCount}</span>
          </button>
        )}
      </nav>
      {rail && !focusRemote && (archiveOpen || !!archivedCount) && (
        <section className="archive-shelf" data-session-filter={archiveOpen ? 'archived' : undefined}>
          <button
            type="button"
            className={archiveOpen ? 'archived-back' : 'archived-row'}
            aria-expanded={archiveOpen}
            aria-label={COPY.archivedCount(archivedCount)}
            onClick={() => onFilter(archiveOpen ? 'all' : 'archived')}>
            <ChevronRightGlyph size={14} aria-hidden />
            <span>{COPY.archived}</span>
            <span className="archived-count">{formatNumber(archivedCount)}</span>
          </button>
          {archivedShelf && (
            <>
              {railBatch}
              {archivedShelf.tasks.length ? (
                <div className="session-list archive-entries" onKeyDown={listKey} {...focusRows}>
                  {renderGroup(archivedShelf)}
                </div>
              ) : (
                <p className="project-section-caption">{COPY.noArchived}</p>
              )}
            </>
          )}
        </section>
      )}
    </DispatchProvider>
  )
})

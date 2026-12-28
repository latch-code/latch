import { LocalProject, ProjectShortcuts, ProjectPins, resolvePins, PIN_COPY } from './ProjectPins.tsx'
import { DispatchProvider, DispatchShelf, useDispatchMembers } from './DispatchShelf.tsx'
import { NeedsYouContext, SidebarRail, ProjectTreeContext, useDirectSessions } from './projectTree.ts'
import { ReferenceDrag } from '../conversation/referenceDrag.ts'
import { AfterFirstVisit } from './DeferredContent.tsx'
import { sessionsAwaitingReturn } from '../handoffs/model.ts'
import { isPersonalChat } from '../agents/chat.ts'
import {
  FoldMark,
  foldSummary,
  NoProjectMark,
  ProjectGroupHeading,
  ProjectChildren,
  ProjectFacets,
  ShelfHead,
  type FoldSummary,
  type ProjectNavigationActions,
} from './ProjectNavigation.tsx'
import { Fragment, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useProjectTransfer } from '../shell/ProjectTransfer.tsx'
import { Coffee, CornerUpRight, FolderGit2, ListFilter, GitBranch, ArchiveRestore } from 'lucide-react'
import { escapeSecurityText, type AppSnapshot, type HarnessInfo, type TaskSummary } from '@latch-code/protocol'
import { HARNESS_MARKS, presetOf } from '../brands.ts'
import { harnessName, runningHarness } from '../composerChoice.ts'
import { defineCopy, formatNumber, useLocale } from '../core/i18n.ts'
import { useHostRegistry } from '../core/hostRegistry.tsx'
import { useApi } from '../core/hostScope.tsx'
import { needsYouAmong, needsYouCount } from '../core/needsYou.ts'
import { hostView } from '../core/permissions.ts'
import { computerName } from '../core/securityCopy.ts'
import { setPreference, setRemoteProjectOrder, usePreferences, type SessionLayout, type SessionSort } from '../preferences.ts'
import { orderComputerLists, otherComputerLists, otherWaiting, sharedKey, useComputers, type OtherWaiting } from '../core/computers.ts'
import { LocalComputerBar, OtherComputersSessions, OtherComputersWaiting, OtherWaitingTitle, type StartOnComputer } from './Computers.tsx'
import { middleEllipsis } from '../format.ts'
import { useListMotion, usePresence } from '../hooks/useListMotion.ts'
import { projectName } from '../projects.tsx'
import {
  filterSessions,
  groupSessions,
  inAttention,
  inSpace,
  projectOf,
  orderProjectShelves,
  shelvesKey,
  rowGateway,
  rowModel,
  rowStatus,
  showsUnread,
  unknownNote,
  waitWords,
  waitsOnYou,
  foldMembers,
  teamFoldKey,
  cutShelf,
  cutsShelf,
  shelfMoreKey,
  type SessionFilter,
  type SessionGroup,
  type Space,
} from '../sessions.ts'
import type { ConnectionStatus } from '../core/useHarness.ts'
import { shellComputers, type ComputersView } from '../core/shell.ts'
import { TeamFold, useFoldedShelves } from './TeamFold.tsx'
import { Menu, rowOf, type MenuSection } from './overlays.tsx'
import {
  SessionAge,
  SessionRowGlyph,
  SessionStatus,
  approvalSummary,
  sessionReason,
  statusLabel,
  useLastConfirmed,
} from './SessionStatus.tsx'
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
  MoreGlyph,
  PinGlyph,
  PlusGlyph,
  UnpinGlyph,
  useScrollHover,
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
import type { SidebarMoreHandle } from '../shell/SidebarMore.tsx'
import { SESSION_LIST_COPY as COPY } from './sessionList.copy.ts'
import { useStableCallback } from '../hooks/useStableCallback.ts'
import { useProjectReorder, type ProjectReorder } from './useProjectReorder.ts'

export const connectionLabels = defineCopy<Record<ConnectionStatus, string>>(
  { connected: '已连接', connecting: '同步中', reconnecting: '重新连接中', offline: '离线' },
  { connected: 'Connected', connecting: 'Syncing', reconnecting: 'Reconnecting', offline: 'Offline' },
)

/** Copy specific to the sidebar shell chrome (awake indicator & multi-computer device header). */
const SIDEBAR_COPY = defineCopy(
  {
    keepingAwake: '保持唤醒中',
    share: '分享摘要到项目',
    shareSession: (title: string) => '分享「' + title + '」摘要到项目',
    restore: (title: string) => '取消归档：' + title,
    computers: '电脑',
    onlineCount: (count: number) => `${formatNumber(count)} 台在线`,
    addComputer: '添加电脑',
  },
  {
    keepingAwake: 'Keeping awake',
    share: 'Share summary with project',
    shareSession: (title: string) => 'Share summary of “' + title + '” with project',
    restore: (title: string) => 'Unarchive ' + title,
    computers: 'Computers',
    onlineCount: (count: number) => `${formatNumber(count)} online`,
    addComputer: 'Add computer',
  },
)

/** The connection is named only when it is not healthy. */
export const connectionProblem = (connection: ConnectionStatus) => connection === 'reconnecting' || connection === 'offline'

/**
 * The harness a session runs on, for its row: the catalog's facts, or, for one no longer listed (a removed agent), its ID
 * and the icon of the preset that ID was made from. A row describes the session, not the agent's state now, so its tile
 * never draws whether the harness is currently usable.
 */
export interface TaskHarness {
  id: string
  label: string
  mark?: string | undefined
}
export function taskHarness(snapshot: Pick<AppSnapshot, 'catalog'>, task: TaskSummary): TaskHarness {
  const known = runningHarness(snapshot.catalog, task)
  return known
    ? { id: known.id, label: harnessName(known), mark: known.capabilities.display.mark }
    : { id: task.harnessId, label: task.harnessId, mark: task.harnessId ? presetOf(task.harnessId, HARNESS_MARKS) : undefined }
}

/**
 * A row's hover: the title, then what it is doing and when it last changed (the row itself shows only the mark on its
 * icon), then where it runs.
 */
const rowHint = (parts: ReadonlyArray<string | false | null | undefined>): string => parts.filter(Boolean).join(' · ')

/** The Host's longest session title (`taskPatchSchema`). */
const TITLE_LIMIT = 120
/** A worktree branch on the row's second line keeps this many characters, its start and end. */
const BRANCH_CHARS = 40

/** The 重命名 item of a row's menu, made to edit the title in place; the header, the board and the phone keep the dialog. */
export const renameInPlace = (sections: MenuSection[], edit: () => void): MenuSection[] =>
  sections.map(section => ({
    ...section,
    items: section.items.map(item => (item.id === 'rename' && !('choices' in item) ? { ...item, onSelect: edit } : item)),
  }))

/**
 * The title turned into a field, in its place on the row. Enter or leaving it saves, Esc puts it back; it settles once.
 * Its Esc is its own: the drawer around it stays open (`data-own-escape`).
 */
function RowTitleField({ title, onDone }: { title: string; onDone: (next: string | null, refocus: boolean) => void }) {
  const field = useRef<HTMLInputElement>(null)
  const settled = useRef(false)
  // The menu gives focus back to where it opened before it calls 重命名; the field takes it after that.
  useEffect(() => {
    field.current?.focus({ preventScroll: true })
    field.current?.select()
  }, [])
  const settle = (next: string | null, refocus: boolean) => {
    if (settled.current) return
    settled.current = true
    onDone(next, refocus)
  }
  return (
    <input
      ref={field}
      className="session-title-field"
      aria-label={COPY.titleField}
      defaultValue={title}
      placeholder={COPY.untitled}
      maxLength={TITLE_LIMIT}
      autoComplete="off"
      spellCheck={false}
      data-own-escape=""
      onKeyDown={event => {
        // The key that ends a composition (Safari reports it as 229) is the input method's, not a save.
        if (event.nativeEvent.isComposing || event.keyCode === 229) return
        if (event.key !== 'Enter' && event.key !== 'Escape') return
        event.preventDefault()
        event.stopPropagation()
        settle(event.key === 'Enter' ? event.currentTarget.value : null, true)
      }}
      onBlur={event => {
        settle(event.currentTarget.value, false)
      }}
    />
  )
}

/**
 * A session row: the Harness's icon with the row's state on its corner, then the title. The hover says the state and
 * the time, and names the Harness, the model the session runs on now where one was reported, and the gateway where the model goes through it. Where the
 * row has a second line (the other computers' rows), it carries what waits and the project in 需要你.
 */
const SessionItem = memo(function SessionItem({
  approvalHint,
  task,
  harnessLabel,
  harnessMark,
  project,
  inWaitingShelf,
  inPinnedShelf = false,
  selected,
  unread,
  stopping,
  frozen,
  leaving,
  now,
  onSelect,
  menu,
  onPin,
  onArchive,
  onRename,
  clearing,
  handoffWaits = false,
  from,
  member = false,
  memberCount,
  membersFolded = false,
  membersHidden,
  onFoldMembers,
}: {
  approvalHint?: string | undefined
  /** What the folded members' marks would say. */
  membersHidden?: FoldSummary | undefined
  /** A member of the team of the session above it: drawn one step in, on a thin line down from that session. */
  member?: boolean
  /** How many members sit under this session, whether they are folded away, and the way to fold them. */
  memberCount?: number | undefined
  membersFolded?: boolean | undefined
  onFoldMembers?: ((leadId: string) => void) | undefined
  /** A handoff here waits for its result to be handed back. */
  handoffWaits?: boolean
  /** The plugin page that started it: 「来自 <页面名>」. */
  from?: string | undefined
  task: TaskSummary
  harnessLabel: string
  harnessMark?: string | undefined
  /** Named on the second line in 需要你, where the shelf no longer says where the session belongs. */
  project: string | undefined
  inWaitingShelf: boolean
  /** Drawn inside the 置顶 shelf above 项目, where the shelf itself says it is pinned. */
  inPinnedShelf?: boolean
  selected: boolean
  unread: boolean
  stopping: boolean
  /** The connection is down: 上次确认 10:42. */
  frozen: string | null
  /** Removed from the list: it folds away and takes no input. */
  leaving: boolean
  now?: number | undefined
  onSelect: (id: string) => void
  menu: (task: TaskSummary, clearing?: boolean) => MenuSection[]
  onPin?: ((task: TaskSummary) => void) | undefined
  onArchive?: ((task: TaskSummary) => void) | undefined
  /** Renames the session; where it is given, 重命名 edits the title in place. */
  onRename?: ((task: TaskSummary, title: string) => Promise<unknown>) | undefined
  clearing?: boolean | undefined
}) {
  useLocale()
  const rail = useContext(SidebarRail)
  const referenceDrag = useContext(ReferenceDrag)
  const transfer = useProjectTransfer()
  const projectId = task.workspaceId
  const share =
    transfer && projectId && projectId !== 'default' && !task.archived && !task.agent && !task.generalChat && !task.agentPrivate
      ? () => transfer({ sessionId: task.id, projectId })
      : undefined
  const [editing, setEditing] = useState(false)
  // The title just saved, shown until the Host answers; then the Host's title stands, whatever it says.
  const [saving, setSaving] = useState<string | null>(null)
  const flight = useRef(0)
  const main = useRef<HTMLButtonElement>(null)
  const refocus = useRef(false)
  const renaming = editing && !leaving && onRename !== undefined
  useEffect(() => {
    if (renaming || !refocus.current) return
    refocus.current = false
    main.current?.focus({ preventScroll: true })
  }, [renaming])
  const rename = useStableCallback((next: string | null, back: boolean) => {
    refocus.current = back && !leaving
    setEditing(false)
    const value = next?.trim()
    if (leaving || !onRename || !value || value === task.title) return
    const mine = ++flight.current
    setSaving(value)
    void onRename(task, value).finally(() => {
      if (flight.current === mine) setSaving(null)
    })
  })
  // A double click or F2 on the row edits the title, where its menu offers 重命名 now.
  const startRename = () => {
    if (leaving || !onRename) return false
    const offered = menu(task, clearing).some(section =>
      section.items.some(item => item.id === 'rename' && !('choices' in item) && !item.disabled && !item.disabledReason),
    )
    if (offered) setEditing(true)
    return offered
  }
  const title = saving ?? (task.title || COPY.untitled)
  const status = rowStatus(task, { unread, stopping, frozen: frozen !== null })
  const engine = harnessLabel
  const model = rowModel(task)
  const gateway = model !== undefined && rowGateway(task)
  const wait = inWaitingShelf && status.kind === 'waiting' ? (approvalHint ?? waitWords(task)) : undefined
  const note = unknownNote(task, status)
  // While the connection is down the row says less, not that what it last knew stopped mattering.
  const strong =
    handoffWaits
    || status.kind === 'waiting'
    || status.kind === 'failed'
    || showsUnread(status)
    || (status.kind === 'frozen' && waitsOnYou(task))
  const said = statusLabel(status, task.live)
  const reason = (status.kind === 'waiting' && approvalHint) || sessionReason(task, status)
  const worktree = task.worktree
    ? `${task.worktree.removed ? COPY.worktreeRemoved : COPY.worktree} · ${escapeSecurityText(task.branch ?? task.worktree.branch)}`
    : undefined
  const branch = task.branch === undefined ? undefined : escapeSecurityText(task.branch)
  // A worktree session's branch is on the row itself, second line, both ends kept: five worktrees of one project differ there.
  const shownBranch = task.worktree
    ? escapeSecurityText(task.branch ?? task.worktree.branch)
    : rail && branch && branch !== 'main' && branch !== 'master'
      ? branch
      : undefined
  const worktreeBranch = shownBranch ? middleEllipsis(shownBranch, BRANCH_CHARS) : undefined
  const details = [
    engine,
    wait ?? model,
    wait && (project ?? COPY.noProject),
    said,
    !wait && reason,
    note,
    from && COPY.fromPage(from),
    handoffWaits && COPY.returnPending,
    status.kind === 'frozen' && frozen,
  ]
    .filter(Boolean)
    .map(word => COPY.detailSeparator + word)
    .join('')
  const lead = (
    <>
      <SessionRowGlyph status={status} mark={harnessMark} />
      {task.pinned && !inPinnedShelf && (
        <PinGlyph className="session-pin" size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} aria-label={COPY.pinned} />
      )}
      {worktree && (
        <FolderGit2 className="session-worktree" size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} aria-label={worktree} />
      )}
    </>
  )
  return (
    <li
      className="session-entry"
      data-team-member={member ? '' : undefined}
      data-flip-id={task.id}
      data-leaving={leaving ? '' : undefined}
      inert={leaving || undefined}>
      <div
        className={`session-item ${selected ? 'is-selected' : ''} ${strong ? 'is-strong' : ''} ${showsUnread(status) ? 'is-unread' : ''}`}
        data-renaming={renaming ? '' : undefined}>
        {renaming ? (
          <div className="session-item-main">
            <span className="session-line">
              {lead}
              <RowTitleField title={task.title} onDone={rename} />
            </span>
          </div>
        ) : (
          <Tooltip
            content={
              reason ? (
                <span className="session-peek">
                  <strong>{rowHint([said, reason, status.kind === 'failed' && note])}</strong>
                  <span>{escapeSecurityText(title)}</span>
                  <span className="session-peek-origin">
                    <SessionAge at={task.updatedAt} now={now}>
                      {time => rowHint([time, engine, model, gateway && COPY.gatewayRoute, project, worktree ?? branch])}
                    </SessionAge>
                  </span>
                </span>
              ) : (
                <SessionAge at={task.updatedAt} now={now}>
                  {time =>
                    rowHint([
                      title,
                      said,
                      status.kind === 'failed' && note,
                      status.kind === 'frozen' && frozen,
                      time,
                      engine,
                      model,
                      gateway && COPY.gatewayRoute,
                      inPinnedShelf && project,
                      worktree ?? branch,
                    ])
                  }
                </SessionAge>
              )
            }
            describe={false}>
            <button
              ref={main}
              type="button"
              className="session-item-main"
              draggable={!!referenceDrag && !leaving}
              onDragStart={event => referenceDrag?.start(event, task)}
              onDragEnd={referenceDrag?.end}
              data-task-id={leaving ? undefined : task.id}
              aria-current={selected ? 'page' : undefined}
              onClick={() => {
                onSelect(task.id)
              }}
              onDoubleClick={() => {
                startRename()
              }}
              onKeyDown={event => {
                if (event.key !== 'F2' || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
                if (startRename()) event.preventDefault()
              }}>
              <span className="session-line">
                {lead}
                <span className="session-title">{title}</span>
                {handoffWaits && (
                  <span className="session-handoff" aria-hidden="true">
                    {COPY.returnPending}
                  </span>
                )}
                {status.kind === 'running' || status.kind === 'stopping' || status.kind === 'ended' ? (
                  <SessionStatus
                    className="session-status"
                    status={status}
                    live={task.live}
                    inWaitingShelf={inWaitingShelf}
                    time={<SessionAge at={task.updatedAt} now={now} />}
                    dateTime={task.updatedAt}
                  />
                ) : (
                  <span className="session-status" aria-hidden="true">
                    {said}
                  </span>
                )}
              </span>
              {worktreeBranch && (
                <span className="session-branch-line" aria-hidden="true" data-removed={task.worktree?.removed ? '' : undefined}>
                  {rail ? (
                    <>
                      <GitBranch size={12} aria-hidden />
                      <span className="session-branch-label">{worktreeBranch}</span>
                    </>
                  ) : (
                    worktreeBranch
                  )}
                </span>
              )}
              {(note || from || status.kind === 'frozen') && (
                <span className="session-meta" aria-hidden="true">
                  {note && <span className="session-meta-rest">{`· ${note}`}</span>}
                  {from && <span className="session-meta-rest session-from">{`· ${COPY.fromPage(from)}`}</span>}
                  {status.kind === 'frozen' && <span className="session-frozen">{frozen}</span>}
                </span>
              )}
              <span className="sr-only">
                {details}
                <SessionAge at={task.updatedAt} now={now} prefix={COPY.detailSeparator} />
              </span>
            </button>
          </Tooltip>
        )}
        {/* The row's end: the members' fold in flow, and the actions laid over the title just before it. */}
        <span className="session-tail">
          {memberCount !== undefined && onFoldMembers && (
            <TeamFold
              count={memberCount}
              folded={membersFolded}
              hidden={membersHidden}
              onToggle={() => {
                onFoldMembers(task.id)
              }}
            />
          )}
          <span className="session-actions">
            {onPin && !task.archived && (
              <IconButton
                className="session-item-pin"
                size="xs"
                label={task.pinned ? COPY.unpinSession(title) : COPY.pinSession(title)}
                tooltip={task.pinned ? COPY.unpin : COPY.pin}
                icon={task.pinned ? UnpinGlyph : PinGlyph}
                onClick={() => onPin(task)}
              />
            )}
            {share && (
              <IconButton
                className="session-item-share"
                size="xs"
                label={SIDEBAR_COPY.shareSession(title)}
                tooltip={SIDEBAR_COPY.share}
                icon={CornerUpRight}
                onClick={share}
              />
            )}
            {rail && onArchive && task.archived && (
              <IconButton size="xs" icon={ArchiveRestore} label={SIDEBAR_COPY.restore(title)} onClick={() => onArchive(task)} />
            )}
            {onArchive && !task.archived && (
              <IconButton
                className="session-item-archive"
                size="xs"
                label={COPY.archiveSession(title)}
                tooltip={COPY.archive}
                icon={ArchiveGlyph}
                onClick={event => {
                  // From the keyboard, focus goes on to the next row before this one leaves and takes it away.
                  const next = event.detail === 0 ? neighbourRow(event.currentTarget) : null
                  onArchive(task)
                  next?.focus()
                }}
              />
            )}
            <Menu
              label={COPY.actionsFor(title)}
              placement="bottom-end"
              context={rowOf('.session-item')}
              sections={() => {
                const sections = menu(task, clearing)
                const rows = onRename ? renameInPlace(sections, () => setEditing(true)) : sections
                return share
                  ? [
                      ...rows,
                      {
                        id: 'project-transfer',
                        items: [{ id: 'project-transfer', label: SIDEBAR_COPY.share, icon: CornerUpRight, onSelect: share }],
                      },
                    ]
                  : rows
              }}
              frosted
              trigger={props => (
                <IconButton
                  {...props}
                  className="session-item-more"
                  size="xs"
                  label={COPY.moreFor(title)}
                  tooltip={COPY.more}
                  icon={MoreGlyph}
                />
              )}
            />
          </span>
        </span>
      </div>
    </li>
  )
})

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
  onPin,
  onArchive,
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
  snapshot: Pick<AppSnapshot, 'catalog' | 'agentChats' | 'apps' | 'approvals'>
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
  onPin?: ((task: TaskSummary) => void) | undefined
  onArchive?: ((task: TaskSummary) => void) | undefined
  onRename?: ((task: TaskSummary, title: string) => Promise<unknown>) | undefined
  clearing?: boolean | undefined
}) {
  const rail = useContext(SidebarRail)
  const shown = useMemo(() => foldMembers(group.tasks, group.members, foldedSet), [group.tasks, group.members, foldedSet])
  // Cut, the open session stays in view after the first rows; shown whole, every row is in its own place.
  const cut = useMemo(
    () => (limited ? cutShelf(shown.tasks, group.members, whole ? null : selectedId) : { head: shown.tasks, rest: NO_ROWS }),
    [limited, shown.tasks, group.members, whole, selectedId],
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
    : group.tasks.length + (pins?.length ?? 0)
  const statusOf = (task: TaskSummary) =>
    rowStatus(task, {
      unread: task.id !== selectedId && group.unread?.has(task.id) === true,
      stopping: cancelling.has(task.id),
      frozen: frozen !== null,
    })
  // Folded, the header says what its rows' marks would: what waits, failed, runs or is new in there.
  const hidden = folded ? foldSummary(group.tasks.map(statusOf), needsOf(group.tasks)) : undefined
  // Follow the Host's attention group, including unseen failures. Never decide anything from a shelf.
  const pending = folded && !others.length ? group.tasks.filter(inAttention) : []
  const next = pending[pending.findIndex(task => task.id === selectedId) + 1] ?? pending[0]
  const jump = next
    ? {
        count:
          needsYouAmong(
            needsYou.here,
            pending.map(task => task.id),
          ).count || pending.length,
        title: escapeSecurityText(next.title || COPY.untitled),
        open: () => onSelect(next.id),
      }
    : undefined
  // And 展开显示 says the same of the sessions past the cut, with the members under them.
  const past =
    more && !whole && !folded
      ? cut.rest.flatMap(task => (group.members?.has(task.id) ? [] : [task, ...membersOf(group.tasks, group.members, task.id)]))
      : undefined
  const moreHidden = past && foldSummary(past.map(statusOf), needsOf(past))
  // And a session whose members are folded away says the same of them (memoized so SessionItem keeps shallow equality).
  const membersHiddenByLead = useMemo(() => {
    const map = new Map<string, ReturnType<typeof foldSummary>>()
    if (!group.members) return map
    for (const leadId of shown.counts.keys()) {
      if (foldedSet.has(teamFoldKey(leadId))) {
        const members = membersOf(group.tasks, group.members, leadId)
        map.set(
          leadId,
          foldSummary(
            members.map(task =>
              rowStatus(task, {
                unread: task.id !== selectedId && group.unread?.has(task.id) === true,
                stopping: cancelling.has(task.id),
                frozen: frozen !== null,
              }),
            ),
            frozen === null
              ? needsYouAmong(
                  needsYou.here,
                  members.map(task => task.id),
                )
              : undefined,
          ),
        )
      }
    }
    return map
  }, [group.tasks, group.members, shown.counts, foldedSet, selectedId, group.unread, cancelling, frozen, needsYou.here])
  const row = ({ item: task, leaving }: { item: TaskSummary; leaving: boolean }) => {
    const project = (waiting || pinned) && workspaces ? projectOf(task, workspaces) : undefined
    const harness = taskHarness(snapshot, task)
    const memberCount = shown.counts.get(task.id)
    const selected = !leaving && task.id === selectedId
    return (
      <SessionItem
        member={group.members?.has(task.id) === true}
        memberCount={memberCount}
        membersFolded={memberCount !== undefined ? foldedSet.has(teamFoldKey(task.id)) : false}
        membersHidden={memberCount !== undefined ? membersHiddenByLead.get(task.id) : undefined}
        onFoldMembers={memberCount !== undefined ? onFoldMembers : undefined}
        handoffWaits={group.awaiting?.has(task.id) === true}
        from={originTitle(task, snapshot)}
        key={task.id}
        task={task}
        approvalHint={approvalSummary(snapshot, task)}
        harnessLabel={harness.label}
        harnessMark={harness.mark}
        project={project && projectName(project)}
        inWaitingShelf={waiting}
        inPinnedShelf={pinned}
        selected={selected}
        unread={task.id !== selectedId && group.unread?.has(task.id) === true}
        stopping={cancelling.has(task.id)}
        frozen={frozen}
        leaving={leaving}
        now={now}
        onSelect={onSelect}
        menu={menu}
        onPin={manageable ? onPin : undefined}
        onArchive={manageable && !isPersonalChat(snapshot, task) ? onArchive : undefined}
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
            count={count}
            hidden={hidden}
            jump={jump}
            onNewIn={workspaceId ? onNewIn : undefined}
            onEditProject={onEditProject}
          />
        ) : (
          <ShelfHead
            lead={
              group.id === 'here' ? (
                <LaptopGlyph className="other-computer-glyph" size={14} nonScalingStroke strokeWidth={ICON_STROKE[14]} aria-hidden="true" />
              ) : group.id === 'other' && workspaces ? (
                <NoProjectMark />
              ) : undefined
            }
            label={remoteOnly ? <OtherWaitingTitle /> : group.label}
            folded={folded}
            onFold={onFold}
            count={(waiting && count > 0) || folded ? count : undefined}
            hidden={hidden}
            jump={jump}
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
          {pins && <ProjectPins rows={pins} />}
          {rail && linked && group.project && <DispatchShelf id={group.project.id} />}
          {linked && group.project && <ProjectFacets id={group.project.id} hasSessions={rows.length > 0} onNewIn={onNewIn} />}
          <ul>{rows.map(row)}</ul>
          {more && (
            <>
              <Collapse className="session-rest" open={whole} lazy immediate={snap}>
                <ul>{restRows.map(row)}</ul>
              </Collapse>
              <Tooltip content={moreHidden?.words}>
                <button ref={moreButton} type="button" className="session-more" aria-expanded={whole} onClick={toggleMore}>
                  <span>{whole ? COPY.showLess : COPY.showMore}</span>
                  {moreHidden && <FoldMark mark={moreHidden.mark} />}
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
  railMoreRef,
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
  onPinSession,
  onArchiveSession,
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
    railMoreRef?: import('react').RefObject<SidebarMoreHandle | null> | undefined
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
    onPinSession?: ((task: TaskSummary) => void) | undefined
    onArchiveSession?: ((task: TaskSummary) => void) | undefined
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
    <div className="sidebar-body" data-space={spaces?.space ?? 'code'}>
      <NavTop
        snapshot={snapshot}
        spaces={spaces}
        work={work}
        primary={inAgents ? agents.primary : <NewSessionRow onNew={onNew} drawer={drawer} />}
        onSearch={onSearch}
        drawer={drawer}
        onClose={onClose}
        computer={computerChip}
        links={links}
        computerAtFoot={computerAtFoot}
      />
      {work && workbenchRail && (
        <SidebarTools
          railList
          links={links}
          hasSpaces={!!spaces}
          primary={inAgents ? agents.primary : null}
          externalMoreRef={railMoreRef}
        />
      )}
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
                onPinSession={onPinSession}
                onArchiveSession={onArchiveSession}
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
      {computerFeedback && <div className="computer-feedback-foot">{computerFeedback}</div>}
      {work && !workbenchRail && <SidebarTools links={links} hasSpaces={!!spaces} primary={inAgents ? agents.primary : null} />}
      {!workbenchRail && <SidebarFoot {...foot} connection={connection} />}
    </div>
  )
})

/** The members drawn under a session in a shelf: those after it, up to the next session that is not a member. */
function membersOf(tasks: readonly TaskSummary[], members: ReadonlySet<string> | undefined, leadId: string): TaskSummary[] {
  const at = tasks.findIndex(task => task.id === leadId)
  if (at < 0 || !members?.size) return []
  const after = tasks.slice(at + 1)
  const end = after.findIndex(task => !members.has(task.id))
  return end < 0 ? after : after.slice(0, end)
}

/** What a person can reach now: not leaving, not inside a folded shelf. */
const reachable = (element: Element) =>
  element.closest('[data-leaving]') === null && element.closest(".ui-collapse:not([data-state='open'])") === null
const reachableRows = (list: Element): HTMLElement[] =>
  [...list.querySelectorAll<HTMLElement>('.session-item-main[data-task-id]')].filter(reachable)

/** What the arrow keys move between: device headers, project/shelf toggles, session rows and 展开显示, in screen order. */
const STOP =
  'button.device-fold, button.device-select, button.shelf-toggle, button.session-item-main, button.session-more, button.project-child'
const VERTICAL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'Home', 'End'])
export const listStops = (list: Element): HTMLElement[] => [...list.querySelectorAll<HTMLElement>(STOP)].filter(reachable)

/** The nearest collapsible parent (Level-2 project/shelf or Level-1 device) a control sits inside. */
const shelfOf = (row: Element): HTMLElement | null => {
  const remoteProject = row
    .closest('.other-computer-project')
    ?.querySelector<HTMLElement>(':scope > .other-project-head button.shelf-toggle')
  if (remoteProject && remoteProject !== row) return remoteProject
  const localShelf = row.closest('.session-group')?.querySelector<HTMLElement>(':scope > .shelf-head button.shelf-toggle')
  if (localShelf && localShelf !== row) return localShelf
  const device = row.closest('.device-section')?.querySelector<HTMLElement>(':scope > .device-head button.device-fold')
  return device && device !== row ? device : null
}

/**
 * What an arrow key does in the 3-level tree (Device → Project → Session): ↑/↓ step through reachable stops, Home/End
 * go to the ends, → opens a folded node or steps into an open one, ← shuts an open node or climbs up to its parent
 * project or device. Null where the key has nothing to do there (Enter stays the button's).
 */
export function arrowMove(
  from: HTMLElement,
  key: string,
): { kind: 'focus'; to: HTMLElement } | { kind: 'fold'; toggle: HTMLElement } | null {
  const list = from.closest('.session-list')
  if (!list || !from.matches(STOP)) return null
  const stops = listStops(list)
  const at = stops.indexOf(from)
  if (at < 0) return null
  const focus = (to: HTMLElement | undefined) => (to && to !== from ? { kind: 'focus' as const, to } : null)
  const trigger = from.matches('.project-open') ? (from.parentElement?.querySelector<HTMLElement>('.project-fold') ?? from) : from
  const collapsible = from.matches('.shelf-toggle, .device-fold, .project-workers')
  const open = collapsible && trigger.getAttribute('aria-expanded') === 'true'
  switch (key) {
    case 'ArrowDown':
      return focus(stops[at + 1])
    case 'ArrowUp':
      return focus(stops[at - 1])
    case 'Home':
      return focus(stops[0])
    case 'End':
      return focus(stops.at(-1))
    case 'ArrowRight': {
      if (!collapsible) return null
      if (!open) return { kind: 'fold', toggle: trigger }
      const next = stops[at + 1]
      if (!next) return null
      if (from.matches('.device-fold')) {
        const section = from.closest('.device-section')
        return section && section.contains(next) ? focus(next) : null
      }
      if (from.matches('.project-workers')) return next.matches('.project-worker') ? focus(next) : null
      return next.matches('.session-item-main,.project-child') && shelfOf(next) === from ? focus(next) : null
    }
    case 'ArrowLeft':
      if (open) return { kind: 'fold', toggle: trigger }
      return focus(shelfOf(from) ?? undefined)
    default:
      return null
  }
}

/** The row after the one `from` is in, or the one before it where it is the last; never another copy of the same session. */
export function neighbourRow(from: Element): HTMLElement | null {
  const list = from.closest('.session-list')
  const own = from.closest('.session-item')?.querySelector<HTMLElement>('.session-item-main[data-task-id]')
  if (!list || !own) return null
  const id = own.dataset.taskId
  const rows = reachableRows(list)
  const at = rows.indexOf(own)
  if (at < 0) return null
  const others = (side: HTMLElement[]) => side.find(row => row.dataset.taskId !== id) ?? null
  return others(rows.slice(at + 1)) ?? others(rows.slice(0, at).reverse())
}

/**
 * Where to scroll a list so a row shows: null while one of the session's rows (a pinned one has two) is already in view,
 * else the scroll position that brings the first one just inside the nearer edge. The list's foot fades out, so a row
 * there counts as in view only above the fade; at the top, a row's `inset` is what its shelf's name, held at the top
 * while the shelf scrolls, covers.
 */
export function revealScroll(
  view: { top: number; bottom: number },
  rows: ReadonlyArray<{ top: number; bottom: number; inset?: number }>,
  scrollTop: number,
  fade = 20,
): number | null {
  const bottom = view.bottom - fade
  const top = (row: { inset?: number }) => view.top + (row.inset ?? 0)
  if (rows.length === 0 || rows.some(row => row.top >= top(row) && row.bottom <= bottom)) return null
  const row = rows[0]!
  return Math.max(0, row.top < top(row) ? scrollTop - (top(row) - row.top) : scrollTop + (row.bottom - bottom))
}

/** Where a row or shelf name sits for {@link revealScroll}; a row's top scroll margin is its shelf's name above it. */
const revealBox = (element: HTMLElement) => {
  const { top, bottom } = element.getBoundingClientRect()
  return { top, bottom, inset: Number.parseFloat(getComputedStyle(element).scrollMarginTop) || 0 }
}

/** What changes a shelf's or device's height as it folds: its body, and the sessions past its cut. */
const SHELF_BODY = ':is(.session-group > .ui-collapse, .device-section > .ui-collapse, .other-project-collapse, .session-rest)'
const shelfLayoutMoving = (list: HTMLElement) =>
  list.querySelector(`${SHELF_BODY}:is([data-state='closing'], [data-state='open']:not([data-settled]))`) !== null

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

function listKey(event: import('react').KeyboardEvent<HTMLElement>) {
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
  if (event.nativeEvent.isComposing || !(event.target instanceof HTMLElement)) return
  const move = arrowMove(event.target, event.key)
  if (move?.kind === 'fold') move.toggle.click()
  else if (move) {
    move.to.focus({ preventScroll: true })
    const scroller = event.currentTarget
    const top = revealScroll(scroller.getBoundingClientRect(), [revealBox(move.to)], scroller.scrollTop)
    if (top !== null) scroller.scrollTo({ top })
  } else if (!(VERTICAL_KEYS.has(event.key) && event.target.matches(STOP))) return
  // ↑/↓ at either end stay put rather than scroll the list away from the focus.
  event.preventDefault()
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
  onPinSession,
  onArchiveSession,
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
  onPinSession?: ((task: TaskSummary) => void) | undefined
  onArchiveSession?: ((task: TaskSummary) => void) | undefined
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
  const listPaddingTop = useRef<number | null>(null)
  useScrollHover(list)
  // The session last opened from this list: the list is already where that row is.
  const picked = useRef<string | null>(null)
  const pickedRemote = useRef<string | null>(null)
  const pick = useCallback(
    (id: string) => {
      picked.current = id
      onSelect(id)
    },
    [onSelect],
  )
  const pickRemote = useCallback(
    (hostId: string, taskId: string, separateWindow?: boolean) => {
      if (!separateWindow) pickedRemote.current = `${hostId}:${taskId}`
      if (onOpenRemoteSession) {
        onOpenRemoteSession(hostId, taskId, separateWindow)
        return
      }
      void shellComputers()?.open(hostId, taskId)
    },
    [onOpenRemoteSession],
  )
  // A session opened from elsewhere (the palette, a key, a notification) has its row in view from its first frame,
  // unless it is there already or its shelf is folded.
  useLayoutEffect(() => {
    const from = picked.current
    picked.current = null
    const element = list.current
    if (selectedId === null || from === selectedId || !element) return
    const view = element.getBoundingClientRect()
    if (view.height === 0) return
    const rows = reachableRows(element)
      .filter(row => row.dataset.taskId === selectedId)
      .map(revealBox)
    const top = revealScroll(view, rows, element.scrollTop)
    if (top !== null) element.scrollTop = top
  }, [selectedId])
  useLayoutEffect(() => {
    const key = activeRemoteSession ? `${activeRemoteSession.hostId}:${activeRemoteSession.taskId}` : null
    const from = pickedRemote.current
    pickedRemote.current = null
    const element = list.current
    if (!activeRemoteSession || key === from || !element) return
    const view = element.getBoundingClientRect()
    if (view.height === 0) return
    const rows = [
      ...element.querySelectorAll<HTMLElement>(
        `[data-other-computer="${CSS.escape(activeRemoteSession.hostId)}"] .session-item-main[data-other-task="${CSS.escape(activeRemoteSession.taskId)}"]`,
      ),
    ]
      .filter(reachable)
      .map(revealBox)
    const top = revealScroll(view, rows, element.scrollTop)
    if (top !== null) element.scrollTop = top
  }, [activeRemoteSession])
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
  const dispatch = useDispatchMembers(snapshot, rail && projectTree && layout === 'project', frozen !== null)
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
  const readHosts = useMemo(() => new Set(readKey.split(' ')), [readKey])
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
    toggleShelf('device:local')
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
  const { catalog, agentChats, apps, approvals } = snapshot
  const rowData = useMemo(
    () => ({ approvals, ...(catalog && { catalog }), ...(agentChats && { agentChats }), ...(apps && { apps }) }),
    [catalog, agentChats, apps, approvals],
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
  const localDeviceKey = 'device:local'
  const localFolded = folded.has(localDeviceKey)
  const localActivity = useMemo(
    () =>
      multiDevice
        ? foldSummary(
            visible.map(task =>
              rowStatus(task, {
                unread: task.id !== selectedId && isUnread(task),
                stopping: cancelling.has(task.id),
                frozen: frozen !== null,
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
    [multiDevice, visible, selectedId, isUnread, cancelling, frozen, needsYou.here],
  )
  const onlineCount = (connection === 'connected' ? 1 : 0) + elsewhere.filter(item => item.live).length
  const signature =
    groups.map(group => `${group.id}:${folded.has(group.id) ? '' : group.tasks.map(task => task.id).join(',')}`).join('|')
    + (pinnedGroup ? '|pins:' + pins.length + ':' + pinnedGroup.tasks.length : '')
    + (multiDevice ? `|local:${localFolded ? '' : visible.length}` : '')
    + others
      .map(other => `|${other.computer.hostId}:${other.live ? other.items.map(item => item.taskId).join(',') : other.items.length}`)
      .join('')
    + elsewhere
      .map(
        other =>
          `|${other.hostId}:${
            folded.has(`computer:${other.hostId}`)
              ? ''
              : other.projects
                  .map(
                    project =>
                      `${project.id ?? 'none'}:${
                        folded.has(`computer:${other.hostId}:project:${project.id ?? 'none'}`)
                          ? ''
                          : `${project.sessions.length}:${folded.has(`more:computer:${other.hostId}:project:${project.id ?? 'none'}`) ? '1' : '0'}`
                      }`,
                  )
                  .join(',')
          }`,
      )
      .join('')
  // Collapse already moves the shelves in layout. Refresh the list's positions once the height transition ends.
  const remeasure = useListMotion(list, context, signature, shelfLayoutMoving)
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
        {projectTree && (
          <Menu
            label={COPY.organize}
            placement="bottom-end"
            sections={() => organizeSections(layout, sort)}
            frosted
            trigger={props => <IconButton {...props} size="xs" label={COPY.organize} tooltip={COPY.organize} icon={ListFilter} />}
          />
        )}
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
      onPin={onPinSession}
      onArchive={onArchiveSession}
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
        aria-label={COPY.navigation}
        data-session-filter={listingFilter}
        data-multi-computer={multiDevice ? '' : undefined}
        onKeyDown={listKey}
        onScroll={event => {
          // Rows pass under a shelf's name only past the list's top padding; until then the names paint nothing.
          const scroller = event.currentTarget
          if (listPaddingTop.current === null) listPaddingTop.current = Number.parseFloat(getComputedStyle(scroller).paddingTop) || 0
          const held = scroller.scrollTop > listPaddingTop.current
          if (held !== scroller.hasAttribute('data-shelf-held')) scroller.toggleAttribute('data-shelf-held', held)
        }}
        onTransitionEnd={event => {
          if (
            event.propertyName === 'grid-template-rows'
            && event.elapsedTime > 0
            && event.target instanceof Element
            && event.target.matches(SHELF_BODY)
          )
            remeasure()
        }}>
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
              <>
                <div className="sidebar-devices-head">
                  <span className="sidebar-devices-title">
                    <span>{SIDEBAR_COPY.computers}</span>
                    <span className="sidebar-devices-online">{SIDEBAR_COPY.onlineCount(onlineCount)}</span>
                  </span>
                  <span className="sidebar-group-actions">
                    {projectTree && (
                      <Menu
                        label={COPY.organize}
                        placement="bottom-end"
                        sections={() => organizeSections(layout, sort)}
                        frosted
                        trigger={props => (
                          <IconButton {...props} size="xs" label={COPY.organize} tooltip={COPY.organize} icon={ListFilter} />
                        )}
                      />
                    )}
                    {onAddComputer && (
                      <IconButton
                        size="xs"
                        label={SIDEBAR_COPY.addComputer}
                        tooltip={SIDEBAR_COPY.addComputer}
                        icon={PlusGlyph}
                        onClick={onAddComputer}
                      />
                    )}
                  </span>
                </div>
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
              </>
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
                <div className="session-list archive-entries" onKeyDown={listKey}>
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

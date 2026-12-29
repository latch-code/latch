import { LocalProject, ProjectShortcuts } from './ProjectPins.tsx'
import { memo, useState, useContext, type ReactNode } from 'react'
import { MessagesSquare, ListChecks, UserRoundCog, FolderGit2, LayoutDashboard, SquarePen } from 'lucide-react'
import { projectAttention } from '../core/projectNavigation.ts'
import { needsYouAmong, needsYouUnder } from '../core/needsYou.ts'
import { nextStop, useDispatchMark, useListedWork, useStageItem } from './dispatched.ts'
import { SidebarRail, useProjectBranch, useProjectNeeds, type ProjectTree } from './projectTree.ts'
import type { TaskSummary, WorkspaceInfo } from '@latch-code/protocol'
import { IconButton, Menu, Tooltip, ChevronRightGlyph, MoreGlyph, EditGlyph, PlusGlyph } from '@latch-code/ui'
import { ProjectIcon, projectName } from '../projects.tsx'
import { escapeHiddenCharacters, VisibleText } from './VisibleText.tsx'
import { rowOf } from './overlays.tsx'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'
import { rowMark, type RowMark, type RowStatus } from '../sessions.ts'
import { useStableCallback } from '../hooks/useStableCallback.ts'
import { useCutText } from './MiddleEllipsis.tsx'
import { StateMark } from './SessionStatus.tsx'
import type { ProjectReorder } from './useProjectReorder.ts'

const COPY = defineCopy(
  {
    newIn: (name: string) => `在 ${name} 中新建会话`,
    newSession: '新会话',
    actions: (name: string) => `${name} 的项目操作`,
    editProject: '编辑项目…',
    open: (name: string) => '打开项目 ' + name,
    home: '打开项目',
    fold: (name: string) => '折叠或展开 ' + name,
    lead: '项目统筹与记忆…',
    workers: '后台任务',
    draft: '新会话草稿',
    resume: '继续编辑',
    governance: '环境与治理',
    governanceAlert: '环境与治理需要你确认',
    roomQuestion: '需要你确认',
    room: '聊天室',
    newRoom: '新建项目聊天室…',
    waiting: (count: number) => plural(count, { other: '{n} 项需要你' }),
    failed: (count: number) => plural(count, { other: '{n} 个失败' }),
    running: (count: number) => plural(count, { other: '{n} 个运行中' }),
    unread: (count: number) => plural(count, { other: '{n} 个有新内容' }),
    separator: ' · ',
  },
  {
    newIn: (name: string) => `New session in ${name}`,
    newSession: 'New session',
    actions: (name: string) => `Project actions for ${name}`,
    editProject: 'Edit project…',
    open: (name: string) => 'Open project ' + name,
    home: 'Open project',
    fold: (name: string) => 'Collapse or expand ' + name,
    lead: 'Coordinator and memory…',
    workers: 'Background tasks',
    draft: 'New session draft',
    resume: 'Resume',
    governance: 'Environment and policies',
    governanceAlert: 'Environment and policies need you',
    roomQuestion: 'Needs your decision',
    room: 'Room',
    newRoom: 'New project room…',
    waiting: (count: number) => plural(count, { one: '{n} needs you', other: '{n} need you' }),
    failed: (count: number) => plural(count, { other: '{n} failed' }),
    running: (count: number) => plural(count, { other: '{n} running' }),
    unread: (count: number) => plural(count, { other: '{n} with new content' }),
    separator: ' · ',
  },
)

/** What a folded shelf hides, by the mark its rows would carry. */
export interface FoldSummary {
  /** The one mark drawn: something waits on you or failed, else something runs, else something is new. */
  mark: RowMark
  /**
   * The mark where nothing in there is counted: results nobody can vouch for that were looked at stay amber, else what
   * runs, else what is new, else the red dot of a failure that was opened.
   */
  quiet?: RowMark | undefined
  /** Each kind that is there, in that order: 「1 项需要你 · 2 个运行中」. */
  words: string
}

/**
 * The rows' marks (`rowMark`) gathered for a folded shelf's header. Waiting comes before failed, as the Host orders
 * 需要你 (approvals and questions, unknown results, then failures); results nobody can vouch for count as waiting. With
 * `needsYou` the words say how many things of that list are in there, and only the failures it has let go beside them.
 * A session's row comes as its status, a task's as its mark.
 */
export function foldSummary(
  rows: ReadonlyArray<RowStatus | RowMark | undefined>,
  needsYou?: { rows: readonly boolean[]; count: number },
): FoldSummary | undefined {
  const drawn = { waiting: 0, failed: 0, running: 0, unread: 0 }
  const counts = { ...drawn }
  for (const [index, row] of rows.entries()) {
    const mark = typeof row === 'object' ? rowMark(row) : row
    if (mark === undefined) continue
    drawn[mark] += 1
    if (!needsYou?.rows[index]) counts[mark] += 1
  }
  const kinds = ['waiting', 'failed', 'running', 'unread'] as const
  const mark = kinds.find(kind => drawn[kind] > 0)
  if (mark === undefined) return undefined
  // Amber on a row the list does not hold: results nobody can vouch for, after the person looked at them.
  const unlisted = counts.waiting > 0
  if (needsYou?.rows.includes(true)) counts.waiting = needsYou.count
  return {
    mark,
    quiet: unlisted ? 'waiting' : drawn.running ? 'running' : drawn.unread ? 'unread' : mark,
    words: kinds
      .filter(kind => counts[kind] > 0)
      .map(kind => COPY[kind](counts[kind]))
      .join(COPY.separator),
  }
}

/** Whether a fold's marks call for the person; while the connection is down its rows leave that unsaid. */
export const foldWaits = (hidden: FoldSummary | undefined) => hidden?.mark === 'waiting' || hidden?.mark === 'failed'

/** What of a shelf needs the person: how many things of 「需要你」, and the way to the first of them. */
export interface ShelfWaits {
  count: number
  /** Every one of them is a failure. */
  failed: boolean
  open: () => void
}

/**
 * A shelf's end, on the cell its rows' marks stand in: the number of its rows that need you, a red dot when all of them
 * failed, else the mark of what a fold hides. The number opens what it counts, so the actions come in beside it; over
 * any other mark they take its place.
 */
export function ShelfEnd({
  name,
  waits,
  mark,
  count,
  actions,
}: {
  name: string
  waits?: ShelfWaits | undefined
  mark?: RowMark | undefined
  count?: number | undefined
  actions?: ReactNode
}) {
  const words = waits && (waits.failed ? COPY.failed(waits.count) : COPY.waiting(waits.count))
  return (
    <span className="shelf-tail" data-pending={waits ? '' : undefined}>
      <span className="row-end">
        {waits ? (
          <Tooltip side="right" content={words} describe={false}>
            <button type="button" className="shelf-jump" aria-label={name + COPY.separator + words} onClick={waits.open}>
              {waits.failed ? <StateMark state="failed" /> : <span className="shelf-number">{formatNumber(waits.count)}</span>}
            </button>
          </Tooltip>
        ) : mark ? (
          <StateMark state={mark} />
        ) : (
          count !== undefined && <span className="shelf-count">{formatNumber(count)}</span>
        )}
      </span>
      {actions && <span className="shelf-actions">{actions}</span>}
    </span>
  )
}

export interface ProjectNavigationActions {
  onEditProject?: (id: string) => void
}

/**
 * The head of a shelf that is no project. Among the projects (无项目, one computer's sessions) it is drawn as their heads
 * are, the chevron that folds it standing first; `heading` is the small one over a list (置顶, 需要你), its chevron after
 * the name. A name cut short is said whole on hover.
 */
export function ShelfHead({
  label,
  name,
  heading = false,
  folded,
  onFold,
  count,
  mark,
  words,
  waits,
  actions,
  className,
  reorder,
}: {
  label: ReactNode
  /** The label as words, for the hover when it is cut short. */
  name: string
  heading?: boolean
  folded: boolean
  onFold: () => void
  count?: number | undefined
  /** What the folded rows' marks come to, and the same in words for a screen reader. */
  mark?: RowMark | undefined
  words?: string | undefined
  waits?: ShelfWaits | undefined
  actions?: ReactNode
  className?: string
  reorder?: ProjectReorder
}) {
  const [labelRef, cut] = useCutText<HTMLSpanElement>(name)
  const chevron = <ChevronRightGlyph className="shelf-chevron" size={heading ? 12 : 14} aria-hidden="true" />
  return (
    <div
      className={['shelf-head', heading ? 'shelf-heading' : 'shelf-row', className].filter(Boolean).join(' ')}
      data-folded={folded ? '' : undefined}>
      <Tooltip side="right" content={cut ? name : undefined} describe={false}>
        <button type="button" className="shelf-toggle" aria-expanded={!folded} aria-description={words} onClick={onFold} {...reorder}>
          {!heading && (reorder ? <span className="project-grip">{chevron}</span> : chevron)}
          <span ref={labelRef} className="shelf-label">
            {label}
          </span>
          {heading && chevron}
        </button>
      </Tooltip>
      <ShelfEnd name={name} waits={waits} mark={mark} count={count} actions={actions} />
    </div>
  )
}

interface HeadingProps extends ProjectNavigationActions {
  project: WorkspaceInfo
  pinnedProject?: boolean
  folded?: boolean
  /** Absent on a phone, where shelves do not fold. */
  onFold?: () => void
  /** The sessions under it, for the number at its end. */
  sessions?: readonly TaskSummary[]
  /** What the rows of those sessions say while the project is folded. */
  statuses?: readonly RowStatus[] | undefined
  /** The connection is down: nothing live is said of what is in there. */
  frozen?: boolean
  /** The open session: the number then leads on to the next row that waits. */
  selectedId?: string | null
  onSelect?: (id: string) => void
  onNewIn?: ((id: string) => void) | undefined
  reorder?: ProjectReorder
}

type ProjectRows = Required<Pick<HeadingProps, 'folded' | 'sessions' | 'frozen'>>
  & Pick<HeadingProps, 'statuses' | 'selectedId'> & { id: string }

const NO_SESSIONS: readonly TaskSummary[] = []

/**
 * What a project's end says needs the person: its part of 「需要你」, all of it, as 需要你 and its own page count it. Where
 * every thing of it has a row under the project the number leads to those rows, one after the other; a room's question
 * or a step of the project has none, and is reached first.
 */
function useProjectWaits({ id, folded, sessions, statuses, frozen, selectedId }: ProjectRows) {
  const rail = useContext(SidebarRail)
  const { tree, row } = useProjectBranch(id)
  const needsYou = useProjectNeeds(id)
  const listed = useListedWork(rail ? id : undefined)
  const mark = useDispatchMark()
  const stageItem = useStageItem()
  const rows = { tasks: listed.map(item => item.id), sessions: sessions.map(task => task.id) }
  const under = needsYouUnder(needsYou, rows)
  const hidden = folded
    ? foldSummary(
        [...listed.map(item => (frozen ? undefined : mark(item))), ...(statuses ?? [])],
        frozen
          ? undefined
          : {
              rows: [...rows.tasks.map(task => under.some(item => item.itemId === task)), ...needsYouAmong(needsYou, rows.sessions).rows],
              count: under.length,
            },
      )
    : undefined
  const { total, governance, roomId, itemId } = projectAttention(row, needsYou)
  // A classic list or a drawer, open, has rows under the project for its rooms and its governance: they say who waits.
  const said = !rail && !folded && !!(row?.coordinator?.coordinator || governance || roomId || itemId)
  // The rows hold all of it, or there is no page that shows the rest.
  const toRow = !tree || id === 'default' || (under.length >= total && (!folded || foldWaits(hidden)))
  return {
    hidden,
    inside: listed.some(item => item.id === stageItem),
    count: said ? 0 : total,
    failed: needsYou.every(item => item.notification.kind === 'failed'),
    next: toRow ? nextStop(under, rows, { itemId: stageItem, sessionId: selectedId }) : undefined,
    governance,
    roomId,
    itemId,
  }
}

export function ProjectGroupHeading({
  sessions = NO_SESSIONS,
  statuses,
  frozen = false,
  selectedId,
  onSelect,
  pinnedProject = false,
  ...props
}: HeadingProps) {
  const id = props.project.id
  const folded = props.folded === true
  const rail = useContext(SidebarRail)
  const active = useContext(LocalProject)
  const { tree, row } = useProjectBranch(id)
  const waits = useProjectWaits({ id, folded, sessions, statuses, frozen, selectedId })
  const { hidden, count, failed, next } = waits
  const visit = useStableCallback(() => {
    // In the rail a task has a row of its own, and the number walks the rows; elsewhere its page is the way to it.
    const item = rail && next ? undefined : waits.itemId
    if (waits.governance) tree?.open(id, undefined, 'governance')
    else if (waits.roomId) tree?.room(waits.roomId)
    else if (item) tree?.open(id, item)
    else if (next && 'itemId' in next) tree?.open(id, next.itemId)
    else if (next) onSelect?.(next.sessionId)
    else tree?.open(id)
  })
  // Its open task or its governance page is the current row while it shows; a project's own row is not another one.
  const inside = tree?.governance === id || waits.inside
  const selected = !tree?.offStage && active === id && (folded ? inside || !pinnedProject : !inside && !pinnedProject)
  // A single project can change the whole tree. Only its own heading needs to redraw its menu and mark.
  return (
    <ProjectHeading
      {...props}
      selected={selected}
      openProject={tree?.open}
      createRoom={tree?.createRoom}
      settings={tree?.settings ?? false}
      coordinator={row?.coordinator?.coordinator?.name}
      count={count}
      failed={failed}
      visit={visit}
      quiet={!rail && folded && row?.running ? 'running' : hidden?.quiet}
      words={hidden?.words}
    />
  )
}

interface ProjectHeadingProps extends Omit<HeadingProps, 'sessions' | 'statuses' | 'frozen' | 'selectedId' | 'onSelect' | 'pinnedProject'> {
  selected: boolean
  openProject: ProjectTree['open'] | undefined
  createRoom: ProjectTree['createRoom']
  settings: ProjectTree['settings']
  coordinator: string | undefined
  count: number
  failed: boolean
  visit: () => void
  quiet: RowMark | undefined
  /** What the folded rows' marks say, for a screen reader. */
  words: string | undefined
}

const ProjectHeading = memo(function ProjectHeading({
  project,
  folded = false,
  onFold,
  onNewIn,
  onEditProject,
  reorder,
  selected,
  openProject,
  createRoom,
  settings,
  coordinator,
  count,
  failed,
  visit,
  quiet,
  words,
}: ProjectHeadingProps) {
  const rawName = projectName(project)
  const name = escapeHiddenCharacters(rawName)
  const lead = coordinator && escapeHiddenCharacters(coordinator)
  const open = openProject && project.id !== 'default' ? () => openProject(project.id) : undefined
  const waits = count ? { count, failed, open: visit } : undefined
  const [labelRef, cut] = useCutText<HTMLSpanElement>(onFold && open ? name : undefined)
  const hint = cut ? [name, lead].filter(Boolean).join(COPY.separator) : undefined
  const links = useContext(ProjectShortcuts)
  const toggle = open && links?.toggle(links.home, 'project', project.id)
  const icon = <ProjectIcon project={project} size={14} className="shelf-lead" />
  const start = project.unavailable || !onNewIn ? undefined : () => onNewIn(project.id)
  const actions = (
    <>
      {start && <IconButton size="xs" label={COPY.newIn(name)} tooltip={COPY.newSession} icon={PlusGlyph} onClick={start} />}
      {(onEditProject || (open && (start || toggle || createRoom || settings))) && (
        <Menu
          label={COPY.actions(name)}
          align={onFold ? 'start' : 'end'}
          context={rowOf('.shelf-head')}
          trigger={props => <IconButton {...props} size="xs" label={COPY.actions(name)} icon={MoreGlyph} />}
          sections={() => [
            {
              id: 'project',
              items: [
                ...(start ? [{ id: 'new', label: COPY.newSession, icon: PlusGlyph, onSelect: start }] : []),
                ...(toggle ? [toggle] : []),
                ...(open && createRoom
                  ? [{ id: 'room', label: COPY.newRoom, icon: MessagesSquare, onSelect: () => createRoom(project.id) }]
                  : []),
                ...(openProject && open && settings
                  ? [{ id: 'lead', label: COPY.lead, icon: UserRoundCog, onSelect: () => openProject(project.id, undefined, true) }]
                  : []),
                ...(onEditProject
                  ? [{ id: 'edit', label: COPY.editProject, icon: EditGlyph, onSelect: () => onEditProject(project.id) }]
                  : []),
              ],
            },
          ]}
        />
      )}
    </>
  )
  return (
    <>
      {onFold && open ? (
        <div
          className="shelf-head project-group-heading project-destination"
          data-folded={folded ? '' : undefined}
          data-active={selected ? '' : undefined}>
          {/* The chevron is also where a finger lifts the project; the name beside it stays free to scroll the list. */}
          <button
            type="button"
            className="project-fold project-grip"
            aria-expanded={!folded}
            aria-label={COPY.fold(name)}
            onClick={onFold}
            onPointerDown={reorder?.onPointerDown}
            onClickCapture={reorder?.onClickCapture}>
            <ChevronRightGlyph className="project-fold-icon" size={14} aria-hidden="true" />
          </button>
          <Tooltip side="right" content={hint} describe={false}>
            <button
              type="button"
              className="shelf-toggle project-open"
              aria-current={selected ? 'page' : undefined}
              aria-label={COPY.open(name)}
              aria-description={[lead, words].filter(Boolean).join(COPY.separator) || undefined}
              onClick={open}
              {...reorder}>
              <span ref={labelRef} className="shelf-label">
                <VisibleText text={rawName} />
              </span>
            </button>
          </Tooltip>
          <ShelfEnd name={name} waits={waits} mark={quiet} actions={actions} />
        </div>
      ) : onFold ? (
        <ShelfHead
          className="project-group-heading"
          reorder={reorder}
          folded={folded}
          onFold={onFold}
          waits={waits}
          mark={quiet}
          words={words}
          actions={actions}
          name={name}
          label={<VisibleText text={rawName} />}
        />
      ) : (
        <div className="project-group-heading phone-shelf-heading">
          {open ? (
            <button type="button" className="phone-project-open" aria-label={COPY.open(name)} onClick={open}>
              {icon}
              <span className="project-group-name">
                <VisibleText text={rawName} />
              </span>
              <ChevronRightGlyph size={14} aria-hidden="true" />
            </button>
          ) : (
            <>
              {icon}
              <span className="project-group-name">
                <VisibleText text={rawName} />
              </span>
            </>
          )}
          <span className="phone-group-rule" />
          {actions}
        </div>
      )}
      {project.unavailable && (
        <p className="project-group-caption">
          <VisibleText text={project.unavailable} />
        </p>
      )}
    </>
  )
})

function ProjectRooms({ id }: { id: string }) {
  const { tree, row } = useProjectBranch(id)
  if (!tree || !row?.rooms.length) return null
  return (
    <>
      {row.rooms.map(room => (
        <button
          type="button"
          key={room.id}
          className="project-child"
          aria-current={tree.roomId === room.id ? 'page' : undefined}
          aria-label={COPY.room + ' ' + escapeHiddenCharacters(room.title)}
          aria-description={room.decision ? COPY.roomQuestion : undefined}
          onClick={() => tree.room(room.id)}>
          <MessagesSquare size={14} aria-hidden="true" />
          <span>
            <VisibleText text={room.title} />
          </span>
          {room.decision ? (
            <small className="project-waiting">{COPY.roomQuestion}</small>
          ) : (
            room.attention && <StateMark state={room.attention.kind === 'failed' ? 'failed' : 'waiting'} />
          )}
        </button>
      ))}
    </>
  )
}

export function ParkedProjectDraft({ id }: { id: string }) {
  const { tree } = useProjectBranch(id)
  const resume = tree?.parked?.has(id) ? tree.resume : undefined
  return resume ? (
    <button className="project-child project-draft" type="button" aria-description={COPY.resume} onClick={() => resume(id)}>
      <SquarePen size={14} aria-hidden="true" />
      <span>{COPY.draft}</span>
    </button>
  ) : null
}

/** Keep a quiet project compact. Surface project actions above personal sessions while it is active or shared. */
export function ProjectFacets({ id, onNewIn }: { id: string; onNewIn: ((id: string) => void) | undefined }) {
  const { tree, row } = useProjectBranch(id)
  const active = useContext(LocalProject)
  const rail = useContext(SidebarRail)
  const needsYou = useProjectNeeds(id)
  if (!tree || id === 'default') return null
  const drafting = tree.drafting === id
  const resume = tree.parked?.has(id) ? tree.resume : undefined
  const { home, governance } = projectAttention(row, needsYou)
  const hasTeam = !!(
    row?.coordinator?.coordinator
    || row?.coordinator?.proposals?.length
    || governance
    || row?.work.length
    || row?.rooms.length
  )
  const showWorkspace = !rail && (hasTeam || active === id)
  if (!showWorkspace && !drafting && !resume) return null
  return (
    <div className="project-facets">
      {showWorkspace && (
        <>
          <button type="button" className="project-child project-home" onClick={() => tree.open(id)}>
            <LayoutDashboard size={14} aria-hidden="true" />
            <span>{COPY.home}</span>
            {home > 0 && <small className="project-waiting">{home}</small>}
          </button>
          <ProjectRooms id={id} />
          {tree.createRoom && !row?.rooms.length && (
            <button type="button" className="project-child" onClick={() => tree.createRoom?.(id)}>
              <MessagesSquare size={14} aria-hidden="true" />
              <span>{COPY.newRoom}</span>
            </button>
          )}
          {tree.settings && (
            <button
              type="button"
              className="project-child"
              aria-current={tree.governance === id ? 'page' : undefined}
              aria-description={governance ? COPY.governanceAlert : undefined}
              onClick={() => tree.open(id, undefined, 'governance')}>
              <FolderGit2 size={14} aria-hidden="true" />
              <span>{COPY.governance}</span>
              {governance && <small className="project-waiting">!</small>}
            </button>
          )}
        </>
      )}
      {resume && <ParkedProjectDraft id={id} />}
      {drafting && onNewIn && (
        <button
          className="project-child project-draft"
          type="button"
          aria-current={tree.offStage ? undefined : 'page'}
          onClick={() => onNewIn(id)}>
          <SquarePen size={14} aria-hidden="true" />
          <span>{COPY.draft}</span>
        </button>
      )}
    </div>
  )
}

export function ProjectChildren({ id, withRooms = true }: { id: string; withRooms?: boolean }) {
  const { tree, row } = useProjectBranch(id)
  const [expanded, setExpanded] = useState(false)
  if (!tree || !row || (!(withRooms && row.rooms.length) && !row.work.length)) return null
  const pending = row.work.find(item => item.board.group === 'attention')
  const running = row.work.some(item => item.board.group === 'running')
  return (
    <div className="project-children">
      {withRooms && <ProjectRooms id={id} />}
      {!!row.work.length && (
        <>
          <button
            className="project-child project-workers"
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded(value => !value)}>
            <ListChecks size={14} aria-hidden="true" />
            <span>
              {COPY.workers} · {row.work.length}
            </span>
            {pending ? (
              <StateMark state={pending.board.reason === 'failed' ? 'failed' : 'waiting'} />
            ) : running ? (
              <StateMark state="running" />
            ) : null}
            <ChevronRightGlyph className="project-fold-icon" size={12} aria-hidden="true" />
          </button>
          {expanded
            && row.work.map(item => (
              <button type="button" key={item.id} className="project-child project-worker" onClick={() => tree.open(id, item.id)}>
                <span>
                  <VisibleText text={item.title} />
                </span>
                {item.board.group === 'attention' ? (
                  <StateMark state={item.board.reason === 'failed' ? 'failed' : 'waiting'} />
                ) : item.board.group === 'running' ? (
                  <StateMark state="running" />
                ) : null}
              </button>
            ))}
        </>
      )}
    </div>
  )
}

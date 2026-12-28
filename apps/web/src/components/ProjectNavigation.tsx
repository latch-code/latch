import { LocalProject, ProjectShortcuts } from './ProjectPins.tsx'
import { memo, useState, useContext, type ReactNode } from 'react'
import { MessagesSquare, ListChecks, UserRoundCog, FolderGit2, LayoutDashboard, SquarePen } from 'lucide-react'
import { projectAttention } from '../core/projectNavigation.ts'
import { SidebarRail, useProjectBranch, useProjectNeeds, type ProjectTree } from './projectTree.ts'
import type { WorkspaceInfo } from '@latch-code/protocol'
import {
  ICON_STROKE,
  Icon,
  IconButton,
  Menu,
  StatusGlyph,
  Tooltip,
  AlertGlyph,
  CheckGlyph,
  ChevronRightGlyph,
  MoreGlyph,
  EditGlyph,
  PlusGlyph,
  WaitingGlyph,
} from '@latch-code/ui'
import { ProjectIcon, projectName } from '../projects.tsx'
import { escapeHiddenCharacters, VisibleText } from './VisibleText.tsx'
import { rowOf } from './overlays.tsx'
import { defineCopy, plural } from '../core/i18n.ts'
import { rowMark, type RowStatus } from '../sessions.ts'
import { useCutText } from './MiddleEllipsis.tsx'
import type { ProjectReorder } from './useProjectReorder.ts'

const COPY = defineCopy(
  {
    jump: (title: string) => `打开需要你的会话「${title}」`,
    newIn: (name: string) => `在 ${name} 中新建会话`,
    newSession: '新会话',
    actions: (name: string) => `${name} 的项目操作`,
    editProject: '编辑项目…',
    open: (name: string) => '打开项目 ' + name,
    fold: (name: string) => '折叠或展开 ' + name,
    lead: '项目统筹与记忆…',
    workers: '后台任务',
    overview: '项目总览',
    direct: '我的直连会话',
    personal: '我的会话',
    draft: '新会话草稿',
    resume: '继续编辑',
    governance: '环境与治理',
    governanceAlert: '环境与治理需要你确认',
    projectJump: (name: string, count: number) => name + ' · ' + count + ' 项需要你',
    pending: '需要你',
    roomQuestion: '需要你确认',
    room: '聊天室',
    newRoom: '新建项目聊天室…',
    reorder: '拖动调整项目顺序，或按 Alt + ↑ / ↓',
    waiting: (count: number) => plural(count, { other: '{n} 项需要你' }),
    failed: (count: number) => plural(count, { other: '{n} 个失败' }),
    running: (count: number) => plural(count, { other: '{n} 个运行中' }),
    unread: (count: number) => plural(count, { other: '{n} 个有新内容' }),
    separator: ' · ',
  },
  {
    jump: (title: string) => `Open session that needs you “${title}”`,
    newIn: (name: string) => `New session in ${name}`,
    newSession: 'New session',
    actions: (name: string) => `Project actions for ${name}`,
    editProject: 'Edit project…',
    open: (name: string) => 'Open project ' + name,
    fold: (name: string) => 'Collapse or expand ' + name,
    lead: 'Coordinator and memory…',
    workers: 'Background tasks',
    overview: 'Project overview',
    direct: 'My direct sessions',
    personal: 'My sessions',
    draft: 'New session draft',
    resume: 'Resume',
    governance: 'Environment and policies',
    governanceAlert: 'Environment and policies need you',
    projectJump: (name: string, count: number) => name + ' · ' + plural(count, { one: '{n} needs you', other: '{n} need you' }),
    pending: 'waiting on you',
    roomQuestion: 'Needs your decision',
    room: 'Room',
    newRoom: 'New project room…',
    reorder: 'Drag to reorder projects or press Alt + ↑ / ↓',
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
  mark: 'waiting' | 'failed' | 'running' | 'unread'
  /** Each kind that is there, in that order: 「1 项需要你 · 2 个运行中」. */
  words: string
}

/**
 * The rows' marks (`rowMark`) gathered for a folded shelf's header. Waiting comes before failed, as the Host orders
 * 需要你 (approvals and questions, unknown results, then failures); results nobody can vouch for count as waiting. With
 * `needsYou` the words say how many things of that list are in there, and only the failures it has let go beside them.
 */
export function foldSummary(
  statuses: readonly RowStatus[],
  needsYou?: { rows: readonly boolean[]; count: number },
): FoldSummary | undefined {
  const drawn = { waiting: 0, failed: 0, running: 0, unread: 0 }
  const counts = { ...drawn }
  for (const [index, status] of statuses.entries()) {
    const mark = rowMark(status)
    if (mark === undefined) continue
    const kind = mark === 'unknown' ? 'waiting' : mark
    drawn[kind] += 1
    if (!needsYou?.rows[index]) counts[kind] += 1
  }
  const kinds = ['waiting', 'failed', 'running', 'unread'] as const
  const mark = kinds.find(kind => drawn[kind] > 0)
  if (mark === undefined) return undefined
  if (needsYou?.rows.includes(true)) counts.waiting = needsYou.count
  return {
    mark,
    words: kinds
      .filter(kind => counts[kind] > 0)
      .map(kind => COPY[kind](counts[kind]))
      .join(COPY.separator),
  }
}

/** The 12px mark before a folded shelf's count, in the tone of the row mark it stands for. */
export function FoldMark({ mark }: { mark: FoldSummary['mark'] }) {
  return (
    <span className="shelf-mark" data-state={mark} aria-hidden="true">
      {mark === 'running' ? (
        <StatusGlyph running state={mark} />
      ) : (
        <Icon icon={mark === 'failed' ? AlertGlyph : mark === 'unread' ? CheckGlyph : WaitingGlyph} size={12} />
      )}
    </span>
  )
}

interface ShelfJump {
  count: number
  title: string
  open: () => void
}

function PendingJump({ target, shown }: { target: ShelfJump; shown: FoldSummary }) {
  return (
    <Tooltip content={COPY.jump(target.title)} describe={false}>
      <button type="button" className="shelf-jump" aria-label={COPY.jump(target.title)} onClick={target.open}>
        <FoldMark mark={shown.mark} />
        <span className="shelf-count">{target.count}</span>
        <ChevronRightGlyph size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} aria-hidden="true" />
      </button>
    </Tooltip>
  )
}

export interface ProjectNavigationActions {
  onEditProject?: (id: string) => void
}

/** Before the sessions of no project: a dot in the box a project's icon takes, so every heading's name starts in one line. */
export function NoProjectMark() {
  return <span className="shelf-lead shelf-lead-none" aria-hidden="true" />
}

/**
 * A shelf's header (20): its name, the chevron that folds it (on hover, or always while folded), and at the right a
 * count or the shelf's actions, which take the count's place on hover. Folded, the count has the mark of what it hides
 * before it, and the name's hover says what that is; a name cut short is said whole there too.
 */
export function ShelfHead({
  label,
  name,
  lead,
  folded,
  onFold,
  count,
  hidden,
  jump,
  actions,
  className,
  reorder,
}: {
  /** The project mark before its name. */
  lead?: ReactNode
  label: ReactNode
  /** The label as words, for the hover when it is cut short. */
  name?: string | undefined
  folded: boolean
  onFold: () => void
  count?: number | undefined
  /** What the folded rows carry (`foldSummary`); drawn only while folded. */
  hidden?: FoldSummary | undefined
  jump?: ShelfJump | undefined
  actions?: ReactNode
  className?: string
  reorder?: ProjectReorder
}) {
  const [labelRef, cut] = useCutText<HTMLSpanElement>(name)
  const shown = folded ? hidden : undefined
  const target = shown && jump && (shown.mark === 'waiting' || shown.mark === 'failed') ? jump : undefined
  const hint = [cut && name, shown?.words].filter(Boolean).join(COPY.separator)
  return (
    <div className={className ? `shelf-head ${className}` : 'shelf-head'} data-folded={folded ? '' : undefined}>
      <Tooltip content={hint || undefined}>
        <button type="button" className="shelf-toggle" aria-expanded={!folded} onClick={onFold} {...reorder}>
          {lead}
          <span ref={labelRef} className="shelf-label">
            {label}
          </span>
          <ChevronRightGlyph className="shelf-chevron" size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} aria-hidden="true" />
        </button>
      </Tooltip>
      <span className="shelf-tail" data-pending={target ? '' : undefined}>
        {target && shown ? (
          <PendingJump target={target} shown={shown} />
        ) : (
          <>
            {shown && count !== undefined && <FoldMark mark={shown.mark} />}
            {count !== undefined && <span className="shelf-count">{count}</span>}
          </>
        )}
        {actions && <span className="shelf-actions">{actions}</span>}
      </span>
    </div>
  )
}

interface HeadingProps extends ProjectNavigationActions {
  project: WorkspaceInfo
  pinnedProject?: boolean
  folded?: boolean
  /** Absent on a phone, where shelves do not fold. */
  onFold?: () => void
  count?: number
  hidden?: FoldSummary | undefined
  jump?: ShelfJump | undefined
  onNewIn?: ((id: string) => void) | undefined
  reorder?: ProjectReorder
}

export function ProjectGroupHeading(props: HeadingProps) {
  const active = useContext(LocalProject)
  const { tree, row } = useProjectBranch(props.project.id)
  const needsYou = useProjectNeeds(props.project.id)
  const attention = projectAttention(row, needsYou)
  // A single project can change the whole tree. Only its own heading needs to redraw its menu and badge.
  return (
    <ProjectHeading
      {...props}
      selected={!tree?.offStage && active === props.project.id && !props.pinnedProject && (!!props.folded || tree?.governance !== active)}
      openProject={tree?.open}
      createRoom={tree?.createRoom}
      settings={tree?.settings ?? false}
      coordinator={row?.coordinator?.coordinator?.name}
      attention={attention.total}
      pendingRoom={attention.roomId}
      pendingItem={attention.itemId}
      governance={attention.governance}
      openRoom={tree?.room}
      allFailed={needsYou.length > 0 && needsYou.every(item => item.notification.kind === 'failed')}
      running={!!row?.running}
    />
  )
}

interface ProjectHeadingProps extends HeadingProps {
  selected: boolean
  openProject: ProjectTree['open'] | undefined
  createRoom: ProjectTree['createRoom']
  settings: ProjectTree['settings']
  coordinator: string | undefined
  attention: number
  pendingRoom: string | undefined
  pendingItem: string | undefined
  governance: boolean
  openRoom: ProjectTree['room'] | undefined
  allFailed: boolean
  running: boolean
}

const ProjectHeading = memo(function ProjectHeading({
  project,
  folded = false,
  onFold,
  count,
  hidden,
  jump,
  onNewIn,
  onEditProject,
  reorder,
  selected,
  openProject,
  createRoom,
  settings,
  coordinator,
  attention,
  pendingRoom,
  pendingItem,
  governance,
  openRoom,
  allFailed,
  running,
}: ProjectHeadingProps) {
  const rail = useContext(SidebarRail)
  const rawName = projectName(project)
  const name = escapeHiddenCharacters(rawName)
  const lead = coordinator && escapeHiddenCharacters(coordinator)
  const pending = folded && hidden && (hidden.mark === 'waiting' || hidden.mark === 'failed') ? jump : undefined
  const open = openProject && project.id !== 'default' ? () => openProject(project.id) : undefined
  const checkpoint = !!(
    (rail || folded)
    && open
    && attention
    && (!pending || pendingRoom || pendingItem || governance || attention > pending.count)
  )
  const visitPending = () => {
    if (governance) openProject?.(project.id, undefined, 'governance')
    else if (pendingRoom) openRoom?.(pendingRoom)
    else if (pendingItem) openProject?.(project.id, pendingItem)
    else open?.()
  }
  const [labelRef, cut] = useCutText<HTMLSpanElement>(onFold && open ? name : undefined)
  const hint = cut || lead || hidden?.words ? [name, lead, hidden?.words].filter(Boolean).join(COPY.separator) : undefined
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
          align="end"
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
          <button type="button" className="project-fold" aria-expanded={!folded} aria-label={COPY.fold(name)} onClick={onFold}>
            <ChevronRightGlyph className="project-fold-icon" size={12} aria-hidden="true" />
          </button>
          <Tooltip content={hint}>
            <button
              type="button"
              className="shelf-toggle project-open"
              aria-current={selected ? 'page' : undefined}
              aria-label={COPY.open(name)}
              aria-description={lead}
              onClick={open}
              {...reorder}>
              <span className="project-grip">{icon}</span>
              <span ref={labelRef} className="shelf-label">
                <VisibleText text={rawName} />
              </span>
              {coordinator && (
                <span className="project-lead-hint">
                  <span>
                    <VisibleText text={coordinator} />
                  </span>
                </span>
              )}
            </button>
          </Tooltip>
          <span className="shelf-tail" data-pending={pending || checkpoint ? '' : undefined}>
            {checkpoint ? (
              <button
                type="button"
                className="shelf-jump project-jump"
                aria-label={COPY.projectJump(name, attention)}
                onClick={visitPending}>
                <span>{attention}</span>
                {(!rail || folded) && <span>{COPY.pending}</span>}
              </button>
            ) : pending && hidden ? (
              <PendingJump target={pending} shown={hidden} />
            ) : attention && (folded || !(coordinator || governance || pendingRoom || pendingItem)) ? (
              <span className="project-attention" aria-label={COPY.waiting(attention)}>
                <FoldMark mark={allFailed ? 'failed' : 'waiting'} />
                {attention}
              </span>
            ) : running ? (
              <FoldMark mark="running" />
            ) : folded && hidden ? (
              <FoldMark mark={hidden.mark} />
            ) : null}
            {folded && count !== undefined && !pending && !attention && <span className="shelf-count">{count}</span>}
            <span className="shelf-actions">{actions}</span>
          </span>
        </div>
      ) : onFold ? (
        <ShelfHead
          className="project-group-heading"
          reorder={reorder}
          lead={reorder ? <span className="project-grip">{icon}</span> : icon}
          folded={folded}
          onFold={onFold}
          count={folded ? count : undefined}
          hidden={hidden}
          jump={jump}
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
            room.attention && <FoldMark mark={room.attention.kind === 'failed' ? 'failed' : 'waiting'} />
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
    <button className="project-child project-draft" type="button" onClick={() => resume(id)}>
      <SquarePen size={14} aria-hidden="true" />
      <span>{COPY.draft}</span>
      <small>{COPY.resume}</small>
    </button>
  ) : null
}

/** Keep a quiet project compact. Surface project actions above personal sessions while it is active or shared. */
export function ProjectFacets({
  id,
  hasSessions,
  onNewIn,
}: {
  id: string
  hasSessions: boolean
  onNewIn: ((id: string) => void) | undefined
}) {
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
  // The dispatched shelf sits right above. Name the sessions only when there are two groups to tell apart.
  const caption = (hasSessions || drafting || resume) && (!rail || !!row?.work.length)
  const showWorkspace = !rail && (hasTeam || active === id)
  if (rail && !caption && !drafting && !resume) return null
  if (!showWorkspace && !drafting && !resume && !rail) return null
  return (
    <div className="project-facets">
      {showWorkspace && (
        <>
          <button type="button" className="project-child project-home" onClick={() => tree.open(id)}>
            <LayoutDashboard size={14} aria-hidden="true" />
            <span>{COPY.overview}</span>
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
      {caption && <div className="project-section-caption">{rail ? COPY.direct : COPY.personal}</div>}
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
              <FoldMark mark={pending.board.reason === 'failed' ? 'failed' : 'waiting'} />
            ) : running ? (
              <FoldMark mark="running" />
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
                  <FoldMark mark={item.board.reason === 'failed' ? 'failed' : 'waiting'} />
                ) : item.board.group === 'running' ? (
                  <FoldMark mark="running" />
                ) : null}
              </button>
            ))}
        </>
      )}
    </div>
  )
}

import type { ReactNode } from 'react'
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
import { VisibleText } from './VisibleText.tsx'
import { rowOf } from './overlays.tsx'
import { defineCopy, plural } from '../core/i18n.ts'
import { rowMark, type RowStatus } from '../sessions.ts'
import { useCutText } from './MiddleEllipsis.tsx'
import type { ProjectReorder } from './useProjectReorder.ts'

const COPY = defineCopy(
  {
    jump: (title: string) => `打开待处理会话「${title}」`,
    newIn: (name: string) => `在 ${name} 中新建会话`,
    newSession: '新会话',
    actions: (name: string) => `${name} 的项目操作`,
    editProject: '编辑项目…',
    reorder: '拖动调整项目顺序，或按 Alt + ↑ / ↓',
    waiting: (count: number) => plural(count, { other: '{n} 个等你处理' }),
    failed: (count: number) => plural(count, { other: '{n} 个失败' }),
    running: (count: number) => plural(count, { other: '{n} 个运行中' }),
    unread: (count: number) => plural(count, { other: '{n} 个有新内容' }),
    separator: ' · ',
  },
  {
    jump: (title: string) => `Open pending session “${title}”`,
    newIn: (name: string) => `New session in ${name}`,
    newSession: 'New session',
    actions: (name: string) => `Project actions for ${name}`,
    editProject: 'Edit project…',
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
  /** Each kind that is there, in that order: 「1 个等你处理 · 2 个运行中」. */
  words: string
}

/**
 * The rows' marks (`rowMark`) gathered for a folded shelf's header. Waiting comes before failed, as the Host orders
 * 等你处理 (approvals and questions, unknown results, then failures); results nobody can vouch for count as waiting.
 */
export function foldSummary(statuses: readonly RowStatus[]): FoldSummary | undefined {
  const counts = { waiting: 0, failed: 0, running: 0, unread: 0 }
  for (const status of statuses) {
    const mark = rowMark(status)
    if (mark === undefined) continue
    counts[mark === 'unknown' ? 'waiting' : mark] += 1
  }
  const kinds = (['waiting', 'failed', 'running', 'unread'] as const).filter(kind => counts[kind] > 0)
  const mark = kinds[0]
  if (mark === undefined) return undefined
  return { mark, words: kinds.map(kind => COPY[kind](counts[kind])).join(COPY.separator) }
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
          <Tooltip content={COPY.jump(target.title)} describe={false}>
            <button type="button" className="shelf-jump" aria-label={COPY.jump(target.title)} onClick={target.open}>
              <FoldMark mark={shown.mark} />
              <span className="shelf-count">{target.count}</span>
              <ChevronRightGlyph size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} aria-hidden="true" />
            </button>
          </Tooltip>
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

export function ProjectGroupHeading({
  project,
  folded = false,
  onFold,
  count,
  hidden,
  jump,
  onNew,
  onEditProject,
  reorder,
}: {
  project: WorkspaceInfo
  folded?: boolean
  /** Absent on a phone, where shelves do not fold. */
  onFold?: () => void
  count?: number
  hidden?: FoldSummary | undefined
  jump?: ShelfJump | undefined
  onNew?: () => void
  reorder?: ProjectReorder
} & ProjectNavigationActions) {
  const name = projectName(project)
  const icon = <ProjectIcon project={project} size={14} className="shelf-lead" />
  const start = project.unavailable ? undefined : onNew
  const actions = (
    <>
      {start && <IconButton size="xs" label={COPY.newIn(name)} tooltip={COPY.newSession} icon={PlusGlyph} onClick={start} />}
      {onEditProject && (
        <Menu
          label={COPY.actions(name)}
          align="end"
          context={rowOf('.shelf-head')}
          trigger={props => <IconButton {...props} size="xs" label={COPY.actions(name)} icon={MoreGlyph} />}
          sections={[
            {
              id: 'project',
              items: [
                ...(start ? [{ id: 'new', label: COPY.newSession, icon: PlusGlyph, onSelect: start }] : []),
                { id: 'edit', label: COPY.editProject, icon: EditGlyph, onSelect: () => onEditProject(project.id) },
              ],
            },
          ]}
        />
      )}
    </>
  )
  return (
    <>
      {onFold ? (
        <ShelfHead
          className="project-group-heading"
          reorder={reorder}
          lead={
            reorder ? (
              <span className="project-grip" title={COPY.reorder}>
                {icon}
              </span>
            ) : (
              icon
            )
          }
          folded={folded}
          onFold={onFold}
          count={folded ? count : undefined}
          hidden={hidden}
          jump={jump}
          actions={actions}
          name={name}
          label={<VisibleText text={name} />}
        />
      ) : (
        <div className="project-group-heading phone-shelf-heading">
          {icon}
          <span className="project-group-name">
            <VisibleText text={name} />
          </span>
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
}

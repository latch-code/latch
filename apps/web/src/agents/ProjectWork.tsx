import { useCallback, useId, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent } from 'react'
import { escapeSecurityText, PROJECT_SESSIONS_LIMIT, type TaskSummary, type WorkspaceInfo } from '@latch-code/protocol'
import { Button, ChevronRightGlyph, Dialog, FolderGlyph, Icon, MessageGlyph, SearchField, StatusWord } from '@latch-code/ui'
import { VisibleText } from '../components/VisibleText.tsx'
import { formatNumber, useLocale } from '../core/i18n.ts'
import { hostNow } from '../core/hostClock.ts'
import { storageDeviceKey } from '../core/deviceStorageScope.ts'
import { projectReadingKey, projectReadingTime, readProjectReadingMark, saveProjectReadingMark } from '../core/projectReadingMarks.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { askAgentLabel } from './chat.ts'
import { AGENT_SPACE_COPY } from './spaceCopy.ts'
import { whenWords } from './scheduleModel.ts'
import {
  PROJECT_DAY,
  PROJECT_FILTERS,
  PROJECT_WORK_COPY as COPY,
  projectBuckets,
  projectStatus,
  projectTimeStamp,
  type ProjectFilter,
} from './projectWork.ts'

const INITIAL_ROWS = 5
const LOCAL_MARK_CHANGED = 'latch-project-reading-mark-changed'

function ProjectOptions({ projects }: { projects: ReadonlyMap<string, WorkspaceInfo> }) {
  return Array.from(projects.values(), project => (
    <option key={project.id} value={project.id}>
      {escapeSecurityText(project.name)}
    </option>
  ))
}

export function ProjectSessionRow({
  task,
  project,
  live,
  now,
  hasApproval,
  stopping,
  onOpen,
}: {
  task: TaskSummary
  project?: string
  live: boolean
  now: number
  hasApproval: boolean
  stopping: boolean
  onOpen: (event: MouseEvent<HTMLButtonElement>) => void
}) {
  const status = projectStatus(task, hasApproval, stopping)
  return (
    <Button variant="ghost" className="project-session-row" onClick={onOpen} disabled={!live} data-project-session-link={task.id}>
      <span className="project-session-main">
        <span className="project-session-title">
          <VisibleText text={task.title || AGENT_SPACE_COPY.untitled} />
        </span>
        <span className="project-session-meta">
          {project && <VisibleText text={project} />}
          <time dateTime={task.updatedAt}>{whenWords(task.updatedAt, now)}</time>
        </span>
      </span>
      {status && <StatusWord tone={live ? status.tone : 'neutral'}>{status.words}</StatusWord>}
      <Icon icon={ChevronRightGlyph} size={14} />
    </Button>
  )
}

const emptyWords = (filter: ProjectFilter) => {
  if (filter === 'attention') return COPY.emptyAttention
  if (filter === 'running') return COPY.emptyRunning
  return COPY.emptyRecent
}

/** A short queue built only from the summaries already in this view's authorized snapshot. */
export function ProjectWork({ shell }: { shell: ShellState }) {
  useLocale()
  const projectId = useId()
  const rangeId = useId()
  const recipientId = useId()
  const [choosingRecipient, setChoosingRecipient] = useState(false)
  const searchRef = useRef<HTMLInputElement>(null)
  const { projectWorkIndex: index, projectWorkSelection: selection, projectWorkDecisions: decisions } = shell
  const { projectId: selectedProjectId, recentRange } = selection
  const { connection, snapshot, stopping } = shell
  const project = index?.projects.get(selectedProjectId)
  const origin = typeof location === 'undefined' ? '' : location.origin
  const deviceId = snapshot.device.id
  const markKey =
    project && snapshot.device.status === 'active' ? projectReadingKey(origin, deviceId, snapshot.host.hostId, project.id) : undefined
  const [markStatus, setMarkStatus] = useState<{ key: string; saved: boolean }>()
  const readMark = useCallback(() => (markKey ? readProjectReadingMark(origin, deviceId, markKey) : undefined), [markKey, origin, deviceId])
  const observeMark = useCallback(
    (changed: () => void) => {
      if (!markKey) return () => {}
      const fromAnotherTab = (event: StorageEvent) => {
        if (event.key === null || event.key === markKey || event.key === storageDeviceKey(origin)) changed()
      }
      window.addEventListener('storage', fromAnotherTab)
      window.addEventListener(LOCAL_MARK_CHANGED, changed)
      return () => {
        window.removeEventListener('storage', fromAnotherTab)
        window.removeEventListener(LOCAL_MARK_CHANGED, changed)
      }
    },
    [markKey, origin],
  )
  const markedAt = useSyncExternalStore(observeMark, readMark, () => undefined)
  const online = connection === 'connected'
  const markTime = markKey && online ? projectReadingTime(snapshot) : undefined
  const range = recentRange === 'marked' && markedAt === undefined ? 'day' : recentRange
  const rangeName = range === 'marked' ? COPY.sinceMark : range === 'all' ? COPY.allTime : COPY.pastDay
  const now = hostNow()
  // A minute is enough for this view's 24-hour window and avoids rebuilding on every clock tick.
  const since = Math.floor(now / 60_000) * 60_000 - PROJECT_DAY
  const timeFilter = range === 'marked' ? markedAt : range === 'day' ? since : undefined
  const buckets = useMemo(
    () => (index ? projectBuckets(selectedProjectId, index, decisions, stopping, timeFilter) : undefined),
    [index, decisions, selectedProjectId, stopping, timeFilter],
  )
  const query = selection.expanded ? (selection.titleQuery ?? '').trim().toLocaleLowerCase() : ''
  const matches = useMemo(
    () => (index && query ? projectBuckets(selectedProjectId, index, decisions, stopping, timeFilter, query) : undefined),
    [index, query, decisions, selectedProjectId, stopping, timeFilter],
  )
  if (!index || !buckets) return null
  const { count: selectedCount } = buckets[selection.filter]
  const { rows, count } = (matches ?? buckets)[selection.filter]
  const removed = selection.projectId !== '' && !project
  const showCount = selection.expanded ? PROJECT_SESSIONS_LIMIT : INITIAL_ROWS
  const canSearch = selectedCount > PROJECT_SESSIONS_LIMIT || Boolean(selection.titleQuery)
  const options = shell.projectWorkRecipients
  const addressee = options.find(agent => agent.id === selection.recipientId)
  const canAsk = project !== undefined && options.length > 0
  const askLabel = askAgentLabel(addressee?.name)
  const ask = () => {
    if (!project || !addressee) return
    setChoosingRecipient(false)
    shell.askAgentAboutProject(addressee.id, project.id, { ...selection, recentRange: range, markedAt })
  }
  const recipientPicker = (
    <label className={choosingRecipient ? 'project-work-recipient-field' : undefined} htmlFor={recipientId}>
      <span className={choosingRecipient ? undefined : 'sr-only'}>{COPY.recipient}</span>
      <select
        id={recipientId}
        className="project-work-select project-work-recipient"
        value={addressee?.id ?? ''}
        data-autofocus={choosingRecipient ? '' : undefined}
        onChange={event => shell.setProjectWorkSelection({ ...selection, recipientId: event.currentTarget.value })}>
        <option value="" disabled>
          {COPY.chooseRecipient}
        </option>
        {options.map(agent => (
          <option key={agent.id} value={agent.id}>
            {escapeSecurityText(agent.name)}
          </option>
        ))}
      </select>
    </label>
  )
  return (
    <section className="project-work" aria-label={COPY.title}>
      <header className="project-work-heading">
        <div className="project-work-title">
          <Icon icon={FolderGlyph} size={16} />
          <h2>{COPY.codeProjectTitle}</h2>
        </div>
        {index.projects.size > 0 && (
          <div className="project-work-picker">
            <label className="sr-only" htmlFor={projectId}>
              {COPY.project}
            </label>
            <select
              id={projectId}
              className="project-work-select"
              data-project-work-focus=""
              value={selection.projectId}
              onChange={event =>
                shell.setProjectWorkSelection({
                  ...selection,
                  projectId: event.currentTarget.value,
                  expanded: false,
                  recentRange: recentRange === 'marked' ? 'day' : recentRange,
                  titleQuery: undefined,
                })
              }>
              <option value="">{COPY.allProjects}</option>
              {removed && <option value={selection.projectId}>{COPY.projectUnavailable}</option>}
              <ProjectOptions projects={index.projects} />
            </select>
          </div>
        )}
      </header>
      {index.projects.size === 0 ? (
        <p className="project-work-note">{COPY.noProjects}</p>
      ) : (
        <>
          <div className="project-work-toolbar">
            <div className="project-work-filters" role="group" aria-label={COPY.title}>
              {PROJECT_FILTERS.map(filter => {
                const { count: filterCount } = buckets[filter]
                const complete = online && snapshot.tasksComplete
                const shown = !removed && (complete || filterCount > 0)
                const display = formatNumber(filterCount)
                const description = shown ? (complete ? COPY.count(display) : COPY.observedCount(display)) : undefined
                const recentCaption = filter === 'recent' ? rangeName : undefined
                return (
                  <Button
                    variant="ghost"
                    size="sm"
                    key={filter}
                    title={recentCaption}
                    aria-pressed={selection.filter === filter}
                    aria-description={[description, recentCaption].filter(Boolean).join(' · ') || undefined}
                    onClick={() => shell.setProjectWorkSelection({ ...selection, filter, expanded: false, titleQuery: undefined })}>
                    {COPY[filter]}
                    {shown && (
                      <span className="project-work-count" aria-hidden="true">
                        {display}
                        {complete ? '' : '+'}
                      </span>
                    )}
                  </Button>
                )
              })}
            </div>
            {selection.filter === 'recent' && (
              <div className="project-work-time">
                <label className="sr-only" htmlFor={rangeId}>
                  {COPY.timeRange}
                </label>
                <select
                  id={rangeId}
                  className="project-work-select project-work-range"
                  value={range}
                  onChange={event => {
                    const value = event.currentTarget.value
                    shell.setProjectWorkSelection({
                      ...selection,
                      recentRange: value === 'all' || (value === 'marked' && markedAt !== undefined) ? value : 'day',
                      expanded: false,
                      titleQuery: undefined,
                    })
                  }}>
                  <option value="day">{COPY.pastDay}</option>
                  <option value="all">{COPY.allTime}</option>
                  {markedAt !== undefined && <option value="marked">{COPY.sinceMark}</option>}
                </select>
                {markKey && (snapshot.tasksAsOf !== undefined || !snapshot.tasksComplete) && (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={markTime === undefined}
                    title={markTime === undefined ? COPY.markUnavailable : undefined}
                    onClick={() => {
                      if (markTime === undefined || !navigator.onLine) return
                      const saved = saveProjectReadingMark(origin, deviceId, markKey, markTime)
                      if (saved) window.dispatchEvent(new Event(LOCAL_MARK_CHANGED))
                      setMarkStatus({ key: markKey, saved })
                    }}>
                    {COPY.markViewed}
                  </Button>
                )}
              </div>
            )}
          </div>
          {selection.filter === 'recent' && markStatus?.key === markKey && markStatus?.saved === false && (
            <p className="project-work-note" role="status">
              {COPY.markFailed}
            </p>
          )}
          {selection.filter === 'recent'
            && markedAt !== undefined
            && (range === 'marked' || (markStatus?.key === markKey && markStatus?.saved)) && (
              <p className="project-work-note" role="status">
                <time dateTime={new Date(markedAt).toISOString()}>{COPY.markedThrough(projectTimeStamp(markedAt))}</time>
              </p>
            )}
          {selection.expanded && canSearch && (
            <SearchField
              ref={searchRef}
              className="project-work-search"
              label={COPY.filterTitle}
              value={selection.titleQuery ?? ''}
              onValueChange={titleQuery => shell.setProjectWorkSelection({ ...selection, titleQuery })}
            />
          )}
          {rows.length > 0 && (
            <ul className="project-session-list">
              {rows.slice(0, showCount).map(task => (
                <li key={task.id}>
                  <ProjectSessionRow
                    task={task}
                    project={selection.projectId ? undefined : index.projects.get(task.workspaceId ?? '')?.name}
                    live={online}
                    now={now}
                    hasApproval={decisions.has(task.id)}
                    stopping={stopping.has(task.id)}
                    onOpen={event => shell.openProjectSession({ projectId: task.workspaceId!, sessionId: task.id }, event.currentTarget)}
                  />
                </li>
              ))}
            </ul>
          )}
          {!online && <p className="project-work-note">{COPY.lastKnown}</p>}
          {online && !snapshot.tasksComplete && <p className="project-work-note">{rows.length ? COPY.partial : COPY.unconfirmed}</p>}
          {removed && <p className="project-work-note">{COPY.projectUnavailable}</p>}
          {!removed && online && snapshot.tasksComplete && rows.length === 0 && (
            <p className="project-work-note">
              {query
                ? COPY.noTitleMatches
                : selection.filter === 'recent' && range === 'marked'
                  ? COPY.emptySinceMark
                  : selection.filter === 'recent' && range === 'all'
                    ? COPY.emptyProject
                    : emptyWords(selection.filter)}
            </p>
          )}
          {(selectedCount > INITIAL_ROWS || selection.expanded || canAsk) && (
            <footer className="project-work-actions">
              {canAsk && addressee && options.length > 1 && !choosingRecipient && recipientPicker}
              {canAsk && (
                <Button
                  size="sm"
                  variant="secondary"
                  icon={MessageGlyph}
                  aria-haspopup={addressee ? undefined : 'dialog'}
                  onClick={addressee ? ask : () => setChoosingRecipient(true)}>
                  <VisibleText text={askLabel} />
                </Button>
              )}
              {(selectedCount > INITIAL_ROWS || selection.expanded) && (
                <Button
                  size="sm"
                  variant="ghost"
                  aria-expanded={selection.expanded}
                  onClick={() => {
                    shell.setProjectWorkSelection({ ...selection, expanded: !selection.expanded, titleQuery: undefined })
                    if (!selection.expanded && canSearch) requestAnimationFrame(() => searchRef.current?.focus({ preventScroll: true }))
                  }}>
                  {selection.expanded ? COPY.showLess : COPY.readMore}
                </Button>
              )}
              {rows.length > 0 && (count > showCount || Boolean(query)) && (
                <span className="project-work-period" role="status">
                  {COPY.shownRows(
                    formatNumber(Math.min(rows.length, showCount)),
                    `${formatNumber(count)}${online && snapshot.tasksComplete ? '' : '+'}`,
                  )}
                </span>
              )}
            </footer>
          )}
          {choosingRecipient && (
            <Dialog
              open
              className="project-work-ask-dialog"
              title={<VisibleText text={askLabel} />}
              onClose={() => setChoosingRecipient(false)}
              footer={
                <Button size="md" variant="primary" disabled={!canAsk || !addressee} onClick={ask}>
                  {COPY.askProject}
                </Button>
              }>
              {recipientPicker}
            </Dialog>
          )}
        </>
      )}
    </section>
  )
}

/** The current chat's composer stays in place. Asking adds a dated question to the existing draft. */
export function ProjectQuestion({
  projects,
  picked,
  recipientName,
  disabled,
  onAsk,
}: {
  projects: ReadonlyMap<string, WorkspaceInfo>
  picked?: string
  recipientName?: string
  disabled: boolean
  onAsk: (projectId: string) => void
}) {
  useLocale()
  const id = useId()
  const controlsId = useId()
  const [open, setOpen] = useState(false)
  const [selection, setSelection] = useState(picked ?? '')
  if (!projects.size) return null
  return (
    <div className="project-question">
      <Button
        variant="ghost"
        size="sm"
        icon={FolderGlyph}
        disabled={disabled}
        aria-expanded={open}
        aria-controls={open ? controlsId : undefined}
        tooltip={COPY.askInChat}
        onClick={() => setOpen(value => !value)}>
        <VisibleText text={askAgentLabel(recipientName)} />
      </Button>
      {open && (
        <div id={controlsId} className="project-question-controls">
          <label className="sr-only" htmlFor={id}>
            {COPY.questionProject}
          </label>
          <select
            id={id}
            className="project-work-select"
            value={projects.has(selection) ? selection : ''}
            onChange={event => setSelection(event.currentTarget.value)}>
            <option value="" disabled>
              {COPY.chooseProject}
            </option>
            <ProjectOptions projects={projects} />
          </select>
          <span className="project-work-period">{COPY.pastDay}</span>
          <Button
            variant="secondary"
            size="sm"
            disabled={disabled || !projects.has(selection)}
            onClick={() => {
              setOpen(false)
              onAsk(selection)
            }}>
            {COPY.askProject}
          </Button>
        </div>
      )}
    </div>
  )
}

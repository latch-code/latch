import { sessionPinKey } from '../pinOrder.ts'
import { PIN_COPY } from './ProjectPins.tsx'
import type { ProjectReorder } from './useProjectReorder.ts'
import { memo, useContext, useEffect, useRef, useState } from 'react'
import { escapeSecurityText, type TaskSummary } from '@latch-code/protocol'
import { Icon, Tooltip } from '@latch-code/ui'
import { ReferenceDrag } from '../conversation/referenceDrag.ts'
import { BackgroundGlyph, backgroundWords } from '../composer/BackgroundStrip.tsx'
import { useLocale } from '../core/i18n.ts'
import { useStableCallback } from '../hooks/useStableCallback.ts'
import { rowGateway, rowMark, rowModel, rowStatus, showsUnread, unknownNote, waitsOnYou, type ApprovalHint } from '../sessions.ts'
import { useSummaryShare } from '../shell/ProjectTransfer.tsx'
import { MarkTile } from './BrandTile.tsx'
import type { MenuSection } from './overlays.tsx'
import type { FoldSummary } from './ProjectNavigation.tsx'
import { SESSION_LIST_COPY as COPY } from './sessionList.copy.ts'
import { SessionRow, renameInPlace } from './SessionRow.tsx'
import { RowPeek, SessionLead, SessionAge, branchWords, sessionReason, statusLabel } from './SessionStatus.tsx'
import { TeamFold } from './TeamFold.tsx'

/** The Host's longest session title (`taskPatchSchema`). */
const TITLE_LIMIT = 120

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
 * The title starts beside its state and keeps the same inset at rest. The hover shows the Harness mark, the whole
 * title, the state and what it waits on, the time, the Harness, the model the session runs on now where one was
 * reported, the gateway where the model goes through it, and the branch. Only two things take a second line: results
 * nobody can vouch for, and when a running session was last heard of while the connection is down.
 */
export const LocalSessionRow = memo(function LocalSessionRow({
  approval,
  task,
  harnessLabel,
  harnessMark,
  project,
  inWaitingShelf,
  inPinnedShelf = false,
  pinReorder,
  selected,
  unread,
  stopping,
  frozen,
  leaving,
  now,
  onSelect,
  menu,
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
  approval: ApprovalHint | undefined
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
  /** Named in 需要你 and 置顶, where the shelf no longer says where the session belongs. */
  project: string | undefined
  inWaitingShelf: boolean
  /** Drawn inside the 置顶 shelf, which itself says it is pinned; in its own place its accessible words say so. */
  inPinnedShelf?: boolean
  pinReorder?: ProjectReorder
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
  /** Renames the session; where it is given, 重命名 edits the title in place. */
  onRename?: ((task: TaskSummary, title: string) => Promise<unknown>) | undefined
  clearing?: boolean | undefined
}) {
  useLocale()
  const referenceDrag = useContext(ReferenceDrag)
  const share = useSummaryShare()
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
  const actions = () => {
    const sections = menu(task, clearing)
    return [...(onRename ? renameInPlace(sections, () => setEditing(true)) : sections), ...share(task)]
  }
  const status = rowStatus(task, { unread, stopping, frozen: frozen !== null, approval: !!approval })
  const engine = harnessLabel
  const model = rowModel(task)
  const gateway = model !== undefined && rowGateway(task)
  const reason = sessionReason(task, status, approval)
  const wait = inWaitingShelf && status.kind === 'waiting' ? reason : undefined
  const note = unknownNote(task, status)
  // An ended session's state already names its unknown results.
  const extra = status.kind !== 'ended' && note
  // While the connection is down the row says less, not that what it last knew stopped mattering.
  const strong =
    handoffWaits
    || status.kind === 'waiting'
    || status.kind === 'failed'
    || showsUnread(status)
    || (status.kind === 'frozen' && waitsOnYou(task))
  const said = statusLabel(status, task.live)
  const branch = branchWords(task)
  // At rest the row looks finished while the Harness still goes on with something; a running one shows that it works.
  const atRest = status.kind !== 'running' && status.kind !== 'stopping' && status.kind !== 'waiting' && status.kind !== 'frozen'
  const going = atRest && task.background ? task.background.tasks + task.background.commands : 0
  const background = going > 0 && backgroundWords(going)
  const details = [
    engine,
    wait ?? model,
    wait && (project ?? COPY.noProject),
    said,
    !wait && reason,
    extra,
    background,
    from && COPY.fromPage(from),
    handoffWaits && COPY.returnPending,
    status.kind === 'frozen' && frozen,
    task.pinned && !inPinnedShelf && COPY.pinned,
    branch,
  ]
    .filter(Boolean)
    .map(word => COPY.detailSeparator + word)
    .join('')
  const fold = memberCount !== undefined && onFoldMembers
  const lead = <SessionLead mark={rowMark(status)}>{!fold && <MarkTile mark={harnessMark} size={14} bare />}</SessionLead>
  return (
    <li
      className="session-entry"
      data-pin-key={inPinnedShelf ? sessionPinKey(task.id) : undefined}
      data-team-member={member ? '' : undefined}
      data-flip-id={task.id}
      data-leaving={leaving ? '' : undefined}
      inert={leaving || undefined}>
      <SessionRow
        title={title}
        menu={actions}
        selected={selected}
        strong={strong}
        unread={showsUnread(status)}
        archived={task.archived}
        pinnedCopy={inPinnedShelf}
        data-renaming={renaming ? '' : undefined}>
        {fold && <TeamFold count={memberCount} folded={membersFolded} hidden={membersHidden} onToggle={() => fold(task.id)} />}
        {renaming ? (
          <div className="session-item-main">
            <span className="session-line">
              {lead}
              <RowTitleField title={task.title} onDone={rename} />
            </span>
          </div>
        ) : (
          <Tooltip
            side="right"
            describe={false}
            content={
              <RowPeek
                title={escapeSecurityText(title)}
                icon={<MarkTile mark={harnessMark} size={14} bare />}
                before={[said, status.kind === 'frozen' && frozen, reason, extra, background, handoffWaits && COPY.returnPending]}
                at={task.updatedAt}
                now={now}
                after={[
                  engine,
                  model,
                  gateway && COPY.gatewayRoute,
                  (inPinnedShelf || inWaitingShelf) && project,
                  from && COPY.fromPage(from),
                  branch,
                ]}
              />
            }>
            <button
              ref={main}
              type="button"
              className="session-item-main"
              draggable={!!referenceDrag && !leaving && !pinReorder}
              aria-keyshortcuts={pinReorder?.['aria-keyshortcuts']}
              aria-description={pinReorder ? PIN_COPY.drag : undefined}
              onClickCapture={pinReorder ? event => pinReorder.onClickCapture(event) : undefined}
              onPointerDown={event => {
                if (pinReorder && event.target instanceof Element && event.target.closest('.project-grip')) pinReorder.onPointerDown(event)
              }}
              onDragStart={event => referenceDrag?.start(event, task)}
              onDragEnd={() => referenceDrag?.end()}
              data-task-id={leaving ? undefined : task.id}
              aria-current={selected ? 'page' : undefined}
              onClick={() => {
                onSelect(task.id)
              }}
              onDoubleClick={() => {
                startRename()
              }}
              onKeyDown={event => {
                pinReorder?.onKeyDown(event)
                if (event.key !== 'F2' || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
                if (startRename()) event.preventDefault()
              }}>
              <span className="session-line">
                {pinReorder ? (
                  <span className="project-grip" title={PIN_COPY.drag}>
                    {lead}
                  </span>
                ) : (
                  lead
                )}
                <span className="session-title" draggable={!!pinReorder && !!referenceDrag && !leaving}>
                  {title}
                </span>
                {background && (
                  <span className="session-background" aria-hidden="true">
                    <Icon icon={BackgroundGlyph} size={12} />
                  </span>
                )}
                {handoffWaits && (
                  <span className="session-handoff" aria-hidden="true">
                    {COPY.returnPending}
                  </span>
                )}
              </span>
              {(note || status.kind === 'frozen') && (
                <span className="session-meta" aria-hidden="true">
                  {note && <span className="session-meta-rest">{note}</span>}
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
      </SessionRow>
    </li>
  )
})

import { useState } from 'react'
import { escapeSecurityText, type TaskSummary, type WorkItemSummary } from '@latch-code/protocol'
import { ChevronDownGlyph, ChevronRightGlyph, FilterPills, Icon, IconButton, MoreGlyph, StatusWord } from '@latch-code/ui'
import { Lightbulb, ListTodo } from 'lucide-react'
import { MarkTile } from '../components/BrandTile.tsx'
import { Menu, rowOf, type MenuSection } from '../components/overlays.tsx'
import { useHostNow, useTicker } from '../core/hostClock.ts'
import { harnessName } from '../core/harnessName.ts'
import { runningHarness } from '../composerChoice.ts'
import { defineCopy, formatNumber } from '../core/i18n.ts'
import { relativeTime } from '../format.ts'
import { projectOf } from '../sessions.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import type { ItemWriteState } from './itemWrites.ts'
import { cardUpdatedAt, GROUP_LABELS, whoOf, WHO_CODE, type BoardCard, type ListState } from './model.ts'
import { BOARD_CARD_COPY, cardState, PriorityMark, TagChips, WhoMark } from './WorkBoardCard.tsx'
import { itemState, type ItemCard } from './WorkBoardItemCard.tsx'
import { ItemWriteLine } from './WriteLine.tsx'
import { pendingEntries, type TodoProposal } from './proposals.ts'
import { ExternalMark, ProposedBy } from './WorkBoardProposalCard.tsx'

export const LIST_STATES: readonly ListState[] = ['all', 'todo', 'attention', 'running', 'deliver', 'done', 'archived']
const COPY = defineCopy(
  {
    all: '全部',
    archived: '已归档',
    expand: (title: string) => `展开 ${title} 的会话`,
    collapse: (title: string) => `收起 ${title} 的会话`,
    proposal: '提议',
    title: '标题',
    status: '状态',
    project: '项目',
    who: '谁在做',
    updated: '更新时间',
  },
  {
    all: 'All',
    archived: 'Archived',
    expand: (title: string) => `Expand sessions for ${title}`,
    collapse: (title: string) => `Collapse sessions for ${title}`,
    proposal: 'Proposal',
    title: 'Title',
    status: 'Status',
    project: 'Project',
    who: 'Who’s working',
    updated: 'Updated',
  },
)

const stateLabel = (state: ListState) => (state === 'all' || state === 'archived' ? COPY[state] : GROUP_LABELS[state])

function Row({
  task,
  shell,
  marked,
  menu,
  onOpen,
  nested = false,
}: {
  task: TaskSummary
  shell: ShellState
  marked: boolean
  menu: () => MenuSection[]
  onOpen: (id: string) => void
  /** A session of the 待办 above it. */
  nested?: boolean
}) {
  const connected = shell.connection === 'connected'
  const now = useHostNow()
  const stopping = shell.stopping.has(task.id) || task.live?.activity === 'cancelling'
  const state = task.archived
    ? { tone: 'neutral' as const, words: COPY.archived }
    : cardState(task, { connected, now, stopping, sharedFolder: false })
  const harness = runningHarness(shell.catalog, task)
  const project = projectOf(task, shell.catalog?.workspaces ?? [])
  const title = escapeSecurityText(task.title || BOARD_CARD_COPY.untitled)
  return (
    <li className="work-board-row" data-work-session={task.id} data-marked={marked ? '' : undefined} data-nested={nested ? '' : undefined}>
      <button
        type="button"
        className="work-board-row-main"
        aria-current={marked ? 'true' : undefined}
        onClick={() => {
          onOpen(task.id)
        }}>
        <span className="work-board-row-title">
          <PriorityMark task={task} reserve />
          <span className="work-board-card-title">{title}</span>
          <TagChips tags={task.tags} />
        </span>
        <StatusWord className="work-board-row-state" tone={state.tone}>
          {state.words}
        </StatusWord>
        <span className="work-board-row-project">{escapeSecurityText(project?.name ?? BOARD_CARD_COPY.noProject)}</span>
        <span className="work-board-row-harness">
          <MarkTile mark={harness?.capabilities.display.mark ?? task.harnessId} size={16} bare />
          <span>{escapeSecurityText(harness ? harnessName(harness) : (task.harnessId ?? ''))}</span>
        </span>
        <span className="work-board-row-who">{whoOf(task) === WHO_CODE ? 'Code' : <WhoMark task={task} shell={shell} />}</span>
        <time className="work-board-row-time" dateTime={task.updatedAt}>
          {relativeTime(task.updatedAt, new Date(now))}
        </time>
      </button>
      <span className="work-board-card-actions">
        <Menu
          label={BOARD_CARD_COPY.actions(title)}
          placement="bottom-end"
          context={rowOf('.work-board-row')}
          sections={menu}
          trigger={props => (
            <IconButton
              {...props}
              className="work-board-card-more"
              size="xs"
              label={BOARD_CARD_COPY.moreFor(title)}
              tooltip={BOARD_CARD_COPY.more}
              icon={MoreGlyph}
            />
          )}
        />
      </span>
    </li>
  )
}

/** A 待办's row: its own place, then (unless folded) each of its sessions indented under it. */
function ItemRow({
  card,
  shell,
  marked,
  menu,
  sessionMenu,
  write,
  folded,
  onFold,
  onOpenItem,
  onOpen,
  onRetry,
  onDismiss,
}: {
  card: ItemCard
  shell: ShellState
  marked: string | null
  menu: () => MenuSection[]
  sessionMenu: (task: TaskSummary) => MenuSection[]
  write: ItemWriteState | undefined
  folded: boolean
  onFold: () => void
  onOpenItem: (item: WorkItemSummary) => void
  onOpen: (id: string) => void
  onRetry: (id: string) => void
  onDismiss: (id: string) => void
}) {
  const { item, sessions } = card
  const connected = shell.connection === 'connected'
  const now = useHostNow()
  const state = itemState(card, connected, now) ?? { tone: 'neutral' as const, words: GROUP_LABELS.todo }
  const workspaces = shell.catalog?.workspaces ?? []
  const suggested = item.projectId && item.projectId !== 'default' ? workspaces.find(entry => entry.id === item.projectId) : undefined
  const project = suggested ?? (sessions[0] ? projectOf(sessions[0], workspaces) : undefined)
  const harnessIds = sessions.length ? [...new Set(sessions.map(task => task.harnessId ?? ''))] : item.harnessId ? [item.harnessId] : []
  const harness = shell.catalog?.harnesses.find(entry => entry.id === harnessIds[0])
  const title = escapeSecurityText(item.title)
  const updatedAt = cardUpdatedAt(card)
  const isMarked = marked === item.id
  return (
    <>
      <li className="work-board-row" data-kind="item" data-work-item={item.id} data-marked={isMarked ? '' : undefined}>
        {sessions.length > 0 && (
          <IconButton
            className="work-board-row-fold"
            size="xs"
            label={folded ? COPY.expand(title) : COPY.collapse(title)}
            icon={folded ? ChevronRightGlyph : ChevronDownGlyph}
            aria-expanded={!folded}
            onClick={onFold}
          />
        )}
        <button
          type="button"
          className="work-board-row-main"
          aria-current={isMarked ? 'true' : undefined}
          onClick={() => {
            onOpenItem(item)
          }}>
          <span className="work-board-row-title">
            <PriorityMark task={item} reserve />
            <Icon icon={ListTodo} size={14} className="work-board-item-glyph" />
            <span className="work-board-card-title">{title}</span>
            {sessions.length > 1 && <span className="work-board-row-count">{formatNumber(sessions.length)}</span>}
            <TagChips tags={item.tags} />
          </span>
          <StatusWord className="work-board-row-state" tone={state.tone}>
            {state.words}
          </StatusWord>
          <span className="work-board-row-project">{escapeSecurityText(project?.name ?? BOARD_CARD_COPY.noProject)}</span>
          <span className="work-board-row-harness">
            {harnessIds.length > 0 && <MarkTile mark={harness?.capabilities.display.mark ?? harnessIds[0]} size={16} bare />}
            <span>
              {escapeSecurityText(harness ? harnessName(harness) : (harnessIds[0] ?? ''))}
              {harnessIds.length > 1 ? ` +${formatNumber(harnessIds.length - 1)}` : ''}
            </span>
          </span>
          <span className="work-board-row-who">Code</span>
          <time className="work-board-row-time" dateTime={updatedAt}>
            {relativeTime(updatedAt, new Date(now))}
          </time>
        </button>
        {write && write.state !== 'sending' && (
          <span className="work-board-row-write">
            <ItemWriteLine
              state={write}
              onRetry={() => {
                onRetry(item.id)
              }}
              onDismiss={() => {
                onDismiss(item.id)
              }}
            />
          </span>
        )}
        <span className="work-board-card-actions">
          <Menu
            label={BOARD_CARD_COPY.actions(title)}
            placement="bottom-end"
            context={rowOf('.work-board-row')}
            sections={menu}
            trigger={props => (
              <IconButton
                {...props}
                className="work-board-card-more"
                size="xs"
                label={BOARD_CARD_COPY.moreFor(title)}
                tooltip={BOARD_CARD_COPY.more}
                icon={MoreGlyph}
              />
            )}
          />
        </span>
      </li>
      {!folded
        && sessions.map(task => (
          <Row key={task.id} task={task} shell={shell} marked={marked === task.id} menu={() => sessionMenu(task)} onOpen={onOpen} nested />
        ))}
    </>
  )
}

/** An agent's proposal in the list: dashed and marked 提议, by who proposed it; it opens 审阅. Never a 待办's row. */
function ProposalRow({
  card,
  shell,
  onReview,
}: {
  card: Extract<BoardCard, { kind: 'proposal' }>
  shell: ShellState
  onReview: ((proposal: TodoProposal) => void) | undefined
}) {
  const { proposal } = card
  const entries = pendingEntries(proposal)
  const title = escapeSecurityText(proposal.goal ?? entries[0]?.title ?? '')
  const updatedAt = cardUpdatedAt(card)
  const now = useHostNow()
  return (
    <li className="work-board-row" data-kind="proposal" data-work-proposal={proposal.id} data-external={proposal.external ? '' : undefined}>
      <button
        type="button"
        className="work-board-row-main"
        disabled={!onReview}
        onClick={() => {
          onReview?.(proposal)
        }}>
        <span className="work-board-row-title">
          <PriorityMark task={{}} reserve />
          <Icon icon={Lightbulb} size={14} className="work-board-proposal-glyph" />
          <span className="work-board-card-title">{title}</span>
          {entries.length > 1 && <span className="work-board-row-count">{entries.length}</span>}
        </span>
        <span className="work-board-row-state work-board-proposal-line">
          <StatusWord tone="neutral" className="work-board-proposal-word">
            {COPY.proposal}
          </StatusWord>
          {proposal.external && <ExternalMark />}
        </span>
        <span className="work-board-row-project" />
        <span className="work-board-row-harness" />
        <span className="work-board-row-who">
          <ProposedBy proposal={proposal} shell={shell} />
        </span>
        <time className="work-board-row-time" dateTime={updatedAt}>
          {relativeTime(updatedAt, new Date(now))}
        </time>
      </button>
    </li>
  )
}

/**
 * The list: one row per card, 已结束 in full and 已归档 under its own state; a 待办's sessions are indented under it and
 * fold away. By group, priority and time, or (the time heading pressed) by time alone. A row opens and has the same
 * menu as its card.
 */
export function WorkBoardTable({
  rows,
  shell,
  state,
  onState,
  counts,
  order,
  onOrder,
  marked,
  menuFor,
  itemMenu,
  writes,
  onOpenItem,
  onRetry,
  onDismiss,
  onOpen,
  onReview,
}: {
  rows: readonly BoardCard[]
  shell: ShellState
  state: ListState
  onState: (state: ListState) => void
  counts: Partial<Record<ListState, number>>
  order: 'group' | 'time'
  onOrder: (order: 'group' | 'time') => void
  marked: string | null
  menuFor: (task: TaskSummary) => MenuSection[]
  itemMenu: (card: ItemCard) => MenuSection[]
  writes: ReadonlyMap<string, ItemWriteState>
  onOpenItem: (item: WorkItemSummary) => void
  onRetry: (id: string) => void
  onDismiss: (id: string) => void
  onOpen: (id: string) => void
  /** 审阅 a proposal; absent where this device may not decide. */
  onReview?: ((proposal: TodoProposal) => void) | undefined
}) {
  useTicker(shell.board && !shell.settings && shell.connection === 'connected' ? 'minute' : false)
  const [folded, setFolded] = useState<ReadonlySet<string>>(() => new Set())
  return (
    <div className="work-board-table">
      <FilterPills
        className="work-board-states"
        label={COPY.status}
        value={state}
        options={LIST_STATES.map(value => {
          const count = counts[value]
          return { value, label: count === undefined ? stateLabel(value) : `${stateLabel(value)} ${formatNumber(count)}` }
        })}
        onValueChange={onState}
      />
      <div className="work-board-table-head">
        <span>{COPY.title}</span>
        <span>{COPY.status}</span>
        <span className="work-board-row-project">{COPY.project}</span>
        <span className="work-board-row-harness">Harness</span>
        <span className="work-board-row-who">{COPY.who}</span>
        <button
          type="button"
          className="work-board-order work-board-row-time"
          aria-pressed={order === 'time'}
          onClick={() => {
            onOrder(order === 'time' ? 'group' : 'time')
          }}>
          {COPY.updated}
          {order === 'time' && <Icon icon={ChevronDownGlyph} size={12} />}
        </button>
      </div>
      {rows.length ? (
        <ul className="work-board-rows" aria-label={stateLabel(state)}>
          {rows.map(card =>
            card.kind === 'proposal' ? (
              <ProposalRow key={card.id} card={card} shell={shell} onReview={onReview} />
            ) : card.kind === 'session' ? (
              <Row
                key={card.id}
                task={card.task}
                shell={shell}
                marked={marked === card.id}
                menu={() => menuFor(card.task)}
                onOpen={onOpen}
              />
            ) : (
              <ItemRow
                key={card.id}
                card={card}
                shell={shell}
                marked={marked}
                menu={() => itemMenu(card)}
                sessionMenu={menuFor}
                write={writes.get(card.id)}
                folded={folded.has(card.id)}
                onFold={() => {
                  setFolded(previous => {
                    const next = new Set(previous)
                    if (next.has(card.id)) next.delete(card.id)
                    else next.add(card.id)
                    return next
                  })
                }}
                onOpenItem={onOpenItem}
                onOpen={onOpen}
                onRetry={onRetry}
                onDismiss={onDismiss}
              />
            ),
          )}
        </ul>
      ) : (
        <div className="work-board-rows" data-empty="" />
      )}
    </div>
  )
}

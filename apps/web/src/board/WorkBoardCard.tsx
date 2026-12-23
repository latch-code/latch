import { memo, type ReactNode } from 'react'
import { escapeSecurityText, type TaskSummary, type WorkbenchDeliveryEntry } from '@latch-code/protocol'
import { IconButton, Icon, LaptopGlyph, MoreGlyph, RunningEdge, ScheduleGlyph, StatusWord, type StatusTone } from '@latch-code/ui'
import { StickyNote } from 'lucide-react'
import { AgentAvatar } from '../agents/AgentAvatar.tsx'
import { findAgent } from '../agents/model.ts'
import { BoardPlace } from './BoardPlace.tsx'
import { Menu, rowOf, type MenuSection } from '../components/overlays.tsx'
import { useHostNow, useTicker } from '../core/hostClock.ts'
import { harnessName } from '../core/harnessName.ts'
import { runningHarness } from '../composerChoice.ts'
import { defineCopy, plural, useLocale } from '../core/i18n.ts'
import { relativeTime } from '../format.ts'
import { projectOf, silentWords, workStatus } from '../sessions.ts'
import { sessionSource } from '../sessionSource.ts'
import { deliveryCheckSummary } from '../shell/useWorkbenchEvidence.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { GROUP_LABELS, PRIORITY_LABELS, priorityOf, reasonWords, whoOf, WHO_CODE } from './model.ts'
import { ItemWriteLine, type CardWriteLine } from './WriteLine.tsx'

export const BOARD_CARD_COPY = defineCopy(
  {
    untitled: '未命名会话',
    noProject: '无项目',
    actions: (title: string) => `看板操作：${title}`,
    moreFor: (title: string) => `更多操作：${title}`,
    more: '更多操作',
    source: { handoff: '交接自', fork: '分叉自', schedule: '定时' },
    previous: (reason: string) => `上次状态：${reason}`,
    files: (count: number, shared: boolean) => `${shared ? '这个目录有 ' : ''}${plural(count, { other: '{n} 个文件未提交' })}`,
    ahead: (count: number, shared: boolean) => `${shared ? '这个目录有 ' : ''}${plural(count, { other: '{n} 个提交未推送' })}`,
    priority: (value: string) => `优先级${value}`,
  },
  {
    untitled: 'Untitled session',
    noProject: 'No project',
    actions: (title: string) => `Board actions for ${title}`,
    moreFor: (title: string) => `More actions for ${title}`,
    more: 'More actions',
    source: { handoff: 'Handed off from', fork: 'Forked from', schedule: 'Schedule' },
    previous: (reason: string) => `Last status: ${reason}`,
    files: (count: number, shared: boolean) =>
      `${shared ? 'This folder has ' : ''}${plural(count, { one: '{n} uncommitted file', other: '{n} uncommitted files' })}`,
    ahead: (count: number, shared: boolean) =>
      `${shared ? 'This folder has ' : ''}${plural(count, { one: '{n} unpushed commit', other: '{n} unpushed commits' })}`,
    priority: (value: string) => `${value} priority`,
  },
)

/** What the card's third line says, and in which tone: the Host's reason in 等你处理, the delivery facts in 可交付. */
export function cardState(
  task: TaskSummary,
  {
    connected,
    now,
    stopping,
    delivery,
    sharedFolder,
  }: { connected: boolean; now: number; stopping: boolean; delivery?: WorkbenchDeliveryEntry | undefined; sharedFolder: boolean },
): { tone: StatusTone; words: string } {
  const group = task.board?.group
  if (group === 'attention') {
    const reason = task.board?.reason
    if (!connected) return { tone: 'neutral', words: BOARD_CARD_COPY.previous(reasonWords(task)) }
    // A failed run is said in red whichever of its facts brought it here first.
    if (reason === 'failed' || (reason === 'unknown' && workStatus(task, { connected, now, stopping }).tone === 'failed'))
      return { tone: 'failed', words: workStatus(task, { connected, now, stopping }).words }
    if (reason === 'unknown') return { tone: 'warn', words: reasonWords(task) }
    // An older Host may still put a silent run here.
    if (reason === 'silent')
      return {
        tone: 'waiting',
        words:
          stopping || task.live?.activity === 'cancelling'
            ? workStatus(task, { connected, now, stopping }).words
            : silentWords(task.live, now),
      }
    return { tone: 'waiting', words: reasonWords(task) }
  }
  const status = workStatus(task, { connected, now, stopping })
  // A failed run the person has opened stays red here; only 等你处理 lets it go.
  if (status.tone === 'failed' || status.tone === 'running' || !connected) return { tone: status.tone, words: status.words }
  if (group === 'deliver') {
    const pr = delivery?.pr?.pr
    const checks = delivery ? deliveryCheckSummary(delivery) : undefined
    if (pr) return { tone: 'neutral', words: `PR #${pr.number}${checks ? ` · ${checks.text}` : ''}` }
    const state = delivery?.state
    if (state?.files) return { tone: 'neutral', words: BOARD_CARD_COPY.files(state.files, sharedFolder) }
    if (state?.ahead) return { tone: 'neutral', words: BOARD_CARD_COPY.ahead(state.ahead, sharedFolder) }
    return { tone: 'neutral', words: GROUP_LABELS.deliver }
  }
  return { tone: status.tone === 'warn' ? 'warn' : 'neutral', words: status.words }
}

/** 高 a filled dot, 低 a hollow one; 中 draws nothing. */
/** `reserve`: 中 keeps the mark's slot empty, so titles in a list line up whatever their priority. */
export function PriorityMark({ task, reserve = false }: { task: Pick<TaskSummary, 'priority'>; reserve?: boolean }) {
  const priority = priorityOf(task)
  if (priority === 'mid') return reserve ? <span className="work-board-priority" aria-hidden="true" /> : null
  return (
    <span
      className="work-board-priority"
      data-priority={priority}
      role="img"
      aria-label={BOARD_CARD_COPY.priority(PRIORITY_LABELS[priority])}
    />
  )
}

/** A card's one-line note: shown as text only. */
export function CardNote({ note }: { note: string | undefined }) {
  if (!note) return null
  return (
    <span className="work-board-card-note">
      <Icon icon={StickyNote} size={12} />
      <span>{escapeSecurityText(note)}</span>
    </span>
  )
}

export function TagChips({ tags }: { tags: readonly string[] | undefined }) {
  if (!tags?.length) return null
  return (
    <span className="work-board-tags-row">
      {tags.map(tag => (
        <span key={tag} className="work-board-tag">
          {escapeSecurityText(tag)}
        </span>
      ))}
    </span>
  )
}

/** Who works on it: nothing for Code, the Agent's face for one of 我的 Agent. */
/** Whether `WhoMark` draws anything: a session of an Agent the snapshot still lists. */
function hasWho(task: TaskSummary, shell: ShellState): boolean {
  const who = whoOf(task)
  return who !== WHO_CODE && findAgent(shell.snapshot, who) !== undefined
}

export function WhoMark({ task, shell }: { task: TaskSummary; shell: ShellState }) {
  const agent = hasWho(task, shell) ? findAgent(shell.snapshot, whoOf(task)) : undefined
  if (!agent) return null
  return (
    <span className="work-board-who">
      <AgentAvatar avatar={agent.avatar} size={16} still />
      <span>{escapeSecurityText(agent.name)}</span>
    </span>
  )
}

export interface CardProps {
  task: TaskSummary
  shell: ShellState
  marked: boolean
  delivery?: WorkbenchDeliveryEntry | undefined
  sharedFolder: boolean
  /** Asked for when the card's menu opens: a board of a hundred cards keeps no closed menus in the page. */
  menu: () => MenuSection[]
  onOpen: (id: string) => void
  /** In place of the card's body: the request the first approval card answers on the board. */
  decision?: ReactNode
  /** A write the board sent for this session (an attend, a stop): unknown with 重试, or the Host's refusal. */
  write?: CardWriteLine | undefined
  onRetry?: ((id: string) => void) | undefined
  /** Absent for a stop: it has 重试 only. */
  onDismiss?: ((id: string) => void) | undefined
  /** An agent's suggestion for this card, waiting for the person. */
  suggestion?: ReactNode
  /** Optional paired remote computer label when this card originates from another computer. */
  computerName?: string
  /** Optional explicit project name override for remote cards whose workspace lives on another Host. */
  projectName?: string
}

/**
 * One session on the board: priority and title with its time; Harness, project and branch (and the Agent, for 我的
 * Agent); what it needs or how far it is; tags; where it came from. The card opens the session; its ⋯, a right click or
 * the menu key open the session's board menu.
 */
export const WorkBoardCard = memo(function WorkBoardCard({
  task,
  shell,
  marked,
  delivery,
  sharedFolder,
  menu,
  onOpen,
  decision,
  write,
  onRetry,
  onDismiss,
  suggestion,
  computerName,
  projectName,
}: CardProps) {
  useLocale()
  const connected = shell.connection === 'connected'
  const live = task.status === 'running' || task.status === 'waiting-approval'
  useTicker(shell.board && !shell.settings ? (connected && live ? 'second' : 'minute') : false)
  const now = useHostNow()
  const stopping = shell.stopping.has(task.id) || task.live?.activity === 'cancelling'
  const state = cardState(task, { connected, now, stopping, delivery, sharedFolder })
  const harness = runningHarness(shell.catalog, task)
  const project = projectOf(task, shell.catalog?.workspaces ?? [])
  const title = escapeSecurityText(task.title || BOARD_CARD_COPY.untitled)
  const branch = task.worktree ? escapeSecurityText(task.branch ?? task.worktree.branch) : task.branch && escapeSecurityText(task.branch)
  const found = sessionSource(shell.snapshot, task)
  // A source this device cannot list is not named on the card.
  const source = found && (found.kind === 'schedule' || found.listed) ? found : undefined
  const running = connected && state.tone === 'running' && !stopping
  return (
    <article
      className="work-board-card"
      data-work-session={task.id}
      data-marked={marked ? '' : undefined}
      data-tone={state.tone}
      data-decision={decision ? '' : undefined}
      data-write={write && write.state !== 'sending' ? '' : undefined}>
      {decision ?? (
        <button
          type="button"
          className="work-board-card-main"
          aria-current={marked ? 'true' : undefined}
          onClick={() => {
            onOpen(task.id)
          }}>
          <span className="work-board-card-head">
            <PriorityMark task={task} />
            <span className="work-board-card-title">{title}</span>
            <time className="work-board-card-time" dateTime={task.updatedAt}>
              {relativeTime(task.updatedAt, new Date(now))}
            </time>
          </span>
          <BoardPlace
            harness={{
              mark: harness?.capabilities.display.mark ?? task.harnessId,
              label: harness ? harnessName(harness) : task.harnessId,
            }}
            who={hasWho(task, shell) ? <WhoMark task={task} shell={shell} /> : undefined}
            project={whoOf(task) === WHO_CODE ? (projectName ?? project?.name ?? BOARD_CARD_COPY.noProject) : null}
            branch={branch || undefined}
            worktree={task.worktree !== undefined}
          />
          {computerName && (
            <span className="work-board-computer-chip">
              <Icon icon={LaptopGlyph} size={12} />
              <span>{escapeSecurityText(computerName)}</span>
            </span>
          )}
          <StatusWord className="work-board-card-state" tone={state.tone}>
            {state.words}
          </StatusWord>
          {task.tags?.length ? <TagChips tags={task.tags} /> : null}
          <CardNote note={task.note} />
          {source && (
            <span className="work-board-card-source">
              {source.kind === 'schedule' && <Icon icon={ScheduleGlyph} size={12} />}
              <span>{`${BOARD_CARD_COPY.source[source.kind]} ${escapeSecurityText(source.title ?? BOARD_CARD_COPY.untitled)}`}</span>
            </span>
          )}
          {running && <RunningEdge />}
        </button>
      )}
      {!decision && suggestion}
      {write && write.state !== 'sending' && (
        <div className="work-board-item-foot">
          <ItemWriteLine
            state={write}
            onRetry={() => {
              onRetry?.(task.id)
            }}
            onDismiss={
              onDismiss
                ? () => {
                    onDismiss(task.id)
                  }
                : undefined
            }
          />
        </div>
      )}
      <span className="work-board-card-actions">
        <Menu
          label={BOARD_CARD_COPY.actions(title)}
          placement="bottom-end"
          context={rowOf('.work-board-card')}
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
    </article>
  )
})

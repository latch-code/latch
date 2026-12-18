import { useId, useState, type ReactNode } from 'react'
import { Users } from 'lucide-react'

import type { AutomationSummary, CustomAgentSummary, TaskSummary } from '@latch-code/protocol'
import {
  Button,
  CodeGlyph,
  Count,
  ICON_STROKE,
  Icon,
  StatusGlyph,
  AlertGlyph,
  ArchiveGlyph,
  BlockedGlyph,
  IconButton,
  MoreGlyph,
  OverviewGlyph,
  SettingsGlyph,
  TrashGlyph,
  RunningGlyph,
  WaitingGlyph,
} from '@latch-code/ui'
import { useLastConfirmed } from '../components/SessionStatus.tsx'
import { Menu, rowOf } from '../components/overlays.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import { defineCopy, formatNumber } from '../core/i18n.ts'
import { relativeTime } from '../format.ts'
import { AgentDeleteDialog } from './AgentDeleteDialog.tsx'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { WriteNotice } from './AgentForm.tsx'
import { AgentAvatar } from './AgentAvatar.tsx'
import type { AvatarState } from './avatarFace.ts'
import { ownerName, personalChat, topicOwner } from './chat.ts'
import { AgentActiveTasks } from './AgentActiveTasks.tsx'
import { agentActiveCode } from './workbench.ts'
import { listedAgents, readsAgents } from './model.ts'
import { LockedAgents } from './parts.tsx'
import { rosterRows, waitingTopic, type RosterRow, type RosterState } from './roster.ts'
import { whenWords } from './scheduleModel.ts'
import { AGENT_SPACE_COPY } from './spaceCopy.ts'
import { reachesHost } from './connection.ts'
import { AgentRoomsSidebarSection } from './rooms/AgentRoomsSidebarSection.tsx'

const COPY = defineCopy(
  {
    state: { waiting: '等你点头', running: '在工作', failed: '失败' },
    unavailable: (message: string) => `不可用：${message}`,
    previous: (state: string) => `上次状态：${state}`,
    untitled: '未命名聊天',
    noChats: '还没聊过',
    act: '去处理',
    next: (time: string) => `下次 ${time}`,
    actions: (name: string) => `${name} 的操作`,
    home: '主页',
    settings: '设置',
    deleteAgent: '删除 Agent',
    moreActions: (name: string) => `更多操作：${name}`,
    archivedCount: (count: number) => `已归档的聊天（${formatNumber(count)}）`,
    archived: '已归档',
    delegatedActive: (count: number) => `派出的代码会话（${formatNumber(count)}）`,
  },
  {
    state: { waiting: 'Waiting for you', running: 'Working', failed: 'Failed' },
    unavailable: (message: string) => `Unavailable. ${message}`,
    previous: (state: string) => `Last status: ${state}`,
    untitled: 'Untitled chat',
    noChats: 'No chats yet',
    act: 'Review',
    next: (time: string) => `Next run ${time}`,
    actions: (name: string) => `Actions for ${name}`,
    home: 'Home',
    settings: 'Settings',
    deleteAgent: 'Delete Agent',
    moreActions: (name: string) => `More actions for ${name}`,
    archivedCount: (count: number) => `Archived chats (${formatNumber(count)})`,
    archived: 'Archived',
    delegatedActive: (count: number) => `Active delegated code tasks (${formatNumber(count)})`,
  },
)

/** The roster as the shell's snapshot gives it: the Host's Agents, and deleted ones with topics. */
export function shellRoster(shell: Pick<ShellState, 'snapshot'>): RosterRow[] {
  return rosterRows(shell.snapshot)
}

/** The Agent in view: the open topic's, or the one whose new topic is open. */
export function currentAgent(shell: Pick<ShellState, 'route' | 'snapshot' | 'selectedId'>): string | undefined {
  const { route, snapshot, selectedId } = shell
  if (route.entry === 'agents') return route.myAgent && route.myAgent.id !== 'new' ? route.myAgent.id : undefined
  if (route.entry !== 'sessions' || route.start) return undefined
  return topicOwner(snapshot.tasks.find(task => task.id === selectedId))
}

/** A face's state from a row's: an Agent that cannot start rests; with the connection down nothing live is drawn. */
export function faceState(row: Pick<RosterRow, 'state' | 'unavailable'>, frozen: boolean): AvatarState {
  if (frozen && (row.state === 'waiting' || row.state === 'running')) return 'idle'
  if (row.state === 'idle' && row.unavailable) return 'resting'
  return row.state
}

/**
 * The icon at a row's end: the amber flag while it waits for you, the running arc while it works, the alert when its
 * latest run failed, a quiet mark when it cannot start, nothing at rest. Frozen (the Mac is not reachable), the last
 * state stays, muted and still. The words are the row's accessible name and the header's, never drawn here.
 */
export function RosterMark({
  state,
  frozen,
  unavailable,
  words,
}: {
  state: RosterState
  frozen: boolean
  unavailable?: string | undefined
  /** What a screen reader and the tooltip say: the person's word where there is one. */
  words?: string | undefined
}) {
  if (state === 'idle') {
    if (!unavailable) return null
    return (
      <span
        className="agent-mark"
        data-tone="neutral"
        role="img"
        aria-label={COPY.unavailable(unavailable)}
        title={COPY.unavailable(unavailable)}>
        <Icon icon={BlockedGlyph} size={14} />
      </span>
    )
  }
  const word = words ?? COPY.state[state]
  const label = frozen ? COPY.previous(word) : word
  return (
    <span className="agent-mark" data-tone={frozen ? 'neutral' : state} role="img" aria-label={label} title={label}>
      <StatusGlyph running={state === 'running' && !frozen} state={frozen ? `frozen:${state}` : state} size={14}>
        <Icon icon={state === 'waiting' ? WaitingGlyph : state === 'failed' ? AlertGlyph : RunningGlyph} size={14} />
      </StatusGlyph>
    </span>
  )
}

function openRow(shell: ShellState, row: RosterRow) {
  if (row.gone || row.confirming) {
    const topic = row.topics[0]
    if (topic) shell.choose(topic.id, () => shell.setRoute({ entry: 'sessions' }))
    return
  }
  shell.openMyAgent({ id: row.id })
}

type AgentRowMenu = (row: RosterRow) => ReactNode

/**
 * The second line of a helper on a page of its own: what it is doing while it works or waits, else what it last worked
 * on, else its role. Only the Host's summaries; nothing is guessed.
 */
export function helperLine(row: Pick<RosterRow, 'state' | 'word' | 'unavailable' | 'topics' | 'duty'>, frozen: boolean): string {
  if (row.state !== 'idle') {
    const words = row.word?.words ?? COPY.state[row.state]
    return frozen ? COPY.previous(words) : words
  }
  if (row.unavailable) return AGENT_SPACE_COPY.cannotStart
  const topic = row.topics[0]
  if (topic) return topic.title || COPY.untitled
  return row.duty || COPY.noChats
}

/** The next time one of this helper's schedules that is on will run, when any will. */
function nextRun(automations: readonly AutomationSummary[] | undefined, owner: string): string | undefined {
  return (automations ?? [])
    .filter(item => item.enabled && item.nextRunAt && item.customAgentId === owner)
    .map(item => item.nextRunAt!)
    .toSorted()[0]
}

/** The row itself opens the Agent's chat. A waiting run has its own destination. */
function RowAction({ shell, row, frozen }: { shell: ShellState; row: RosterRow; frozen: boolean }) {
  if (row.gone || row.confirming || frozen || row.state !== 'waiting') return null
  const waiting = waitingTopic(row, shell.stopping)
  if (!waiting) return null
  return (
    <Button
      size="sm"
      variant="secondary"
      className="agent-row-action"
      onClick={() => {
        shell.choose(waiting.id, () => shell.setRoute({ entry: 'sessions' }))
      }}>
      {COPY.act}
    </Button>
  )
}

function Roster({
  shell,
  rows,
  frozen,
  menu,
  resume,
  page = false,
}: {
  shell: ShellState
  rows: RosterRow[]
  frozen: boolean
  menu: AgentRowMenu
  resume?: TaskSummary | undefined
  /** A phone's root: larger faces, recent activity and the next scheduled run. */
  page?: boolean
}) {
  const current = page ? undefined : currentAgent(shell)
  const currentName = useId()
  const { device, host } = shell.snapshot
  const storageKey = `latch.agent-tasks.${host?.hostId ?? ''}.${device.id}`
  const last = resume ? rows.find(row => row.id === topicOwner(resume)) : undefined
  const ordered = last ? [last, ...rows.filter(row => row !== last)] : rows
  return (
    <ul className="agent-roster" aria-label={AGENT_SPACE_COPY.myAgents} data-page={page ? '' : undefined}>
      {ordered.map(row => {
        const selected = current === row.id
        const shortcuts = selected && !row.gone && !row.confirming && !row.workComputer && !shell.phone
        const activeWork = shortcuts && shell.route.entry === 'agents' ? shell.route.myAgent?.work : undefined
        const continuing = row === last ? resume : undefined
        const next = page ? nextRun(shell.snapshot.automations, row.id) : undefined
        const active = agentActiveCode(shell.snapshot, row.id)
        const showTasks = shortcuts && active.length > 0
        const chat = personalChat(shell.snapshot, row.id)
        const prefetchTaskId =
          continuing?.id ?? (row.gone || row.confirming ? row.topics[0]?.id : chat?.state === 'ready' ? chat.sessionId : undefined)
        return (
          <li key={row.id} className="agent-row" data-current={selected ? '' : undefined}>
            <button
              type="button"
              className="space-agent"
              data-agent-id={row.id}
              data-prefetch-task-id={prefetchTaskId}
              data-gone={row.gone || row.confirming ? '' : undefined}
              data-unavailable={row.unavailable && row.state === 'idle' ? '' : undefined}
              data-state={page && !frozen ? row.state : undefined}
              aria-current={selected && !activeWork ? 'page' : undefined}
              onClick={() => {
                if (continuing && shell.delegation.pendingFor(row.id) === null) shell.choose(continuing.id)
                else openRow(shell, row)
              }}>
              <AgentAvatar avatar={row.avatar} size={page ? 36 : 22} state={faceState(row, frozen)} />
              {page ? (
                <span className="space-agent-text">
                  <span className="space-agent-name">
                    <VisibleText text={row.name} />
                  </span>
                  <span className="space-agent-meta">
                    <span className="space-agent-line">
                      <VisibleText text={continuing?.title || helperLine(row, frozen)} />
                    </span>
                    {next && (
                      <time className="space-agent-next" dateTime={next}>
                        {COPY.next(whenWords(next, shell.now))}
                      </time>
                    )}
                  </span>
                </span>
              ) : (
                <span className="space-agent-name" id={shortcuts ? currentName : undefined}>
                  <VisibleText text={row.name} />
                </span>
              )}
              {continuing && <span className="agents-home-link">{AGENT_SPACE_COPY.continueChat}</span>}
              {row.workComputer && <span className="agent-work-computer-label">{AGENT_SPACE_COPY.workComputer}</span>}
              {!showTasks && active.length > 0 && (
                <Count
                  value={active.length}
                  tone={!frozen && active[0]?.group === 'attention' ? 'warn' : 'neutral'}
                  label={COPY.delegatedActive(active.length)}
                />
              )}
              {page && row.updatedAt && (
                <time className="space-agent-time" dateTime={row.updatedAt}>
                  {relativeTime(row.updatedAt, new Date(shell.now))}
                </time>
              )}
              <RosterMark state={row.state} frozen={frozen} unavailable={row.unavailable} words={row.word?.words} />
            </button>
            {page && <RowAction shell={shell} row={row} frozen={frozen} />}
            {menu(row)}
            {shortcuts && (
              <div className="agent-work-links" role="group" aria-labelledby={currentName}>
                {(['code', 'collaboration'] as const).map(work => (
                  <button
                    type="button"
                    key={work}
                    aria-current={activeWork === work ? 'page' : undefined}
                    onClick={() => shell.openMyAgent({ id: row.id, tab: 'home', work })}>
                    <Icon icon={work === 'code' ? CodeGlyph : Users} size={14} />
                    {work === 'code' ? AGENT_SPACE_COPY.codeSessions : AGENT_SPACE_COPY.collaboration}
                  </button>
                ))}
              </div>
            )}
            {showTasks && (
              <AgentActiveTasks key={storageKey} shell={shell} owner={row.id} items={active} frozen={frozen} storageKey={storageKey} />
            )}
          </li>
        )
      })}
    </ul>
  )
}

/**
 * 我的 Agent's people, wherever the shell draws them (the sidebar, 我的 Agent's own pane, a phone's root page): the
 * roster. Drawn from the snapshot's summaries, so it is the same wherever it stands.
 */
export function AgentsSpaceList({ shell, page = false, resume }: { shell: ShellState; page?: boolean; resume?: TaskSummary | undefined }) {
  const { snapshot, connection } = shell
  const frozen = useLastConfirmed(connection, snapshot) !== null
  const locked = !readsAgents(snapshot)
  const rows = locked ? [] : shellRoster(shell)
  const canRun = shell.access.scopes.has('run') && !locked
  const offline = !reachesHost(connection)
  const archived = snapshot.tasks.filter(task => task.archived && topicOwner(task)).length
  const [removal, setRemoving] = useState<Pick<RosterRow, 'id' | 'name'> | null>(null)
  const writes = shell.agentRemovals
  const canDelete = canRun && shell.access.scopes.has('view')
  const removing = removal && listedAgents(snapshot)?.every(agent => agent.id !== removal.id) !== true ? removal : null
  // The sidebar draws no heading over nothing: 新建 Agent stands right above it.
  const empty = !page && !locked && !rows.length && snapshot.customAgents !== undefined
  const menu: AgentRowMenu = row => {
    if (row.gone || row.confirming) return null
    return (
      <Menu
        label={COPY.actions(row.name)}
        placement="bottom-end"
        context={rowOf('.agent-row')}
        sections={[
          {
            id: 'agent',
            items: [
              {
                id: 'home',
                label: COPY.home,
                leading: <Icon icon={OverviewGlyph} size={14} />,
                onSelect: () => shell.openMyAgent({ id: row.id, tab: 'home' }),
              },
              {
                id: 'settings',
                label: COPY.settings,
                leading: <Icon icon={SettingsGlyph} size={14} />,
                onSelect: () => shell.openMyAgent({ id: row.id, tab: 'settings' }),
              },
              ...(canDelete
                ? [
                    {
                      id: 'delete',
                      label: COPY.deleteAgent,
                      danger: true,
                      leading: <Icon icon={TrashGlyph} size={14} />,
                      disabled: offline || writes.held || writes.saving,
                      onSelect: () => {
                        writes.clear()
                        setRemoving(row)
                      },
                    },
                  ]
                : []),
            ],
          },
        ]}
        trigger={props => (
          <IconButton {...props} className="agent-row-more" icon={MoreGlyph} label={COPY.moreActions(row.name)} size="xs" />
        )}
      />
    )
  }
  return (
    <nav className="space-list" aria-label={AGENT_SPACE_COPY.myAgents} data-people="roster" data-page={page ? '' : undefined}>
      {!locked && <AgentRoomsSidebarSection shell={shell} page={page} />}
      {!empty && (
        <section className="space-group" aria-label="Agent">
          {!page && (
            <h2 className="space-head">
              <span>{AGENT_SPACE_COPY.myAgents}</span>
            </h2>
          )}
          {locked ? (
            <LockedAgents />
          ) : (
            <>
              <Roster shell={shell} rows={rows} frozen={frozen} menu={menu} page={page} resume={resume} />
              {snapshot.customAgents === undefined && (
                <p className="space-quiet" role="status">
                  {AGENT_SPACE_COPY.confirming}
                </p>
              )}
            </>
          )}
        </section>
      )}
      {!locked && archived > 0 && (
        <button
          type="button"
          className="archived-row"
          aria-label={COPY.archivedCount(archived)}
          onClick={() => {
            shell.openAgentTopics(true)
          }}>
          <span className="sidebar-row-icon">
            <ArchiveGlyph size={14} nonScalingStroke strokeWidth={ICON_STROKE[14]} aria-hidden="true" />
          </span>
          <span>{COPY.archived}</span>
          <span className="archived-count">{formatNumber(archived)}</span>
        </button>
      )}
      {canDelete && writes.held && !removing && (
        <WriteNotice state={writes.state} onRetry={() => void writes.retry()} onAbandon={writes.clear} />
      )}
      {canDelete && removing && (
        <AgentDeleteDialog
          agent={removing}
          writes={writes}
          onClose={() => setRemoving(null)}
          onDeleted={notice => {
            if (notice) shell.setToast({ text: notice, tone: 'error' })
          }}
        />
      )}
    </nav>
  )
}

/** A conversation's Agent by name; one deleted since keeps its sessions, under 「已删除的 Agent」. `agents`: `listedAgents`. */
export function delegationAgent(
  agents: readonly CustomAgentSummary[] | undefined,
  task: Pick<TaskSummary, 'agent' | 'generalChat'>,
): string {
  return ownerName(agents, topicOwner(task) ?? '')
}

import { useEffect, useMemo, useState } from 'react'
import type { TaskSummary } from '@latch-code/protocol'
import {
  ArchiveGlyph,
  Button,
  ChevronDownGlyph,
  ChevronLeftGlyph,
  ChevronRightGlyph,
  EmptyState,
  FilterPills,
  IconButton,
  MoreGlyph,
  StatusWord,
} from '@latch-code/ui'
import { useLastConfirmed } from '../components/SessionStatus.tsx'
import { Menu } from '../components/overlays.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import { useHostRegistry } from '../core/hostRegistry.tsx'
import { defineCopy, formatNumber } from '../core/i18n.ts'
import { useMinuteClock } from '../core/hostClock.ts'
import { relativeTime } from '../format.ts'
import { RemoteHostGateCard } from '../settings/SettingsHostBar.tsx'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { AgentAvatar } from './AgentAvatar.tsx'
import { RosterMark, shellRoster } from './AgentsSpaceList.tsx'
import { conversationRows, type ExternalGroup } from './externalNavigation.ts'
import { isLive, newestFirst } from './agentIndex.ts'
import { topicOwner, topicWords } from './chat.ts'
import { listedAgentMap, readsAgents } from './model.ts'
import { LockedAgents } from './parts.tsx'
import { topicState, type RosterRow } from './roster.ts'
import { AGENT_SPACE_COPY } from './spaceCopy.ts'

const TONE = { waiting: 'waiting', running: 'running', failed: 'failed', idle: 'neutral' } as const
/** A computer whose sessions this page has not read yet. */
const NOTHING_READ = { tasks: [] }
const COPY = defineCopy(
  {
    untitled: '未命名聊天',
    topicActions: (title: string) => `聊天操作：${title}`,
    more: (title: string) => `更多操作：${title}`,
    archived: '已归档',
    emptyArchive: '没有已归档的聊天',
    empty: '还没有聊天',
    larkGroup: '飞书群',
    larkPrivate: '飞书私聊',
    source: '外部消息',
    topics: (n: number) => formatNumber(n) + ' 个话题',
    toggle: (name: string) => '展开或收起话题 · ' + name,
    thisMac: '这台 Mac',
    computerFilter: '电脑筛选',
  },
  {
    untitled: 'Untitled chat',
    topicActions: (title: string) => `Chat actions for ${title}`,
    more: (title: string) => `More actions for ${title}`,
    archived: 'Archived',
    emptyArchive: 'No archived chats',
    empty: 'No chats yet',
    larkGroup: 'Lark group',
    larkPrivate: 'Lark direct message',
    source: 'External messages',
    topics: (n: number) => formatNumber(n) + ' topics',
    toggle: (name: string) => 'Toggle topics · ' + name,
    thisMac: 'This Mac',
    computerFilter: 'Computer',
  },
)

/** One topic: its state mark, the title, its state in the helper's words, when it last changed, and its own menu. */
function TopicRow({
  shell,
  task,
  frozen,
  asking,
  source,
  remoteHostId,
}: {
  shell: ShellState
  task: TaskSummary
  frozen: boolean
  asking: ReadonlySet<string>
  source?: ExternalGroup | undefined
  remoteHostId?: string | undefined
}) {
  const now = useMinuteClock()
  const [expanded, setExpanded] = useState(false)
  const grouped = source && source.topics.length > 1
  const service = source?.kind === 'group' ? COPY.larkGroup : source?.kind === 'private' ? COPY.larkPrivate : COPY.source
  const state = topicState(task, asking)
  const words = topicWords(task, frozen)
  const title = source ? service + ' · ' + source.title : task.title || COPY.untitled
  return (
    <>
      <div className="workbench-session-entry">
        <button
          type="button"
          className="workbench-session-row agent-topic-row"
          data-task-id={task.id}
          aria-current={!remoteHostId && shell.selectedId === task.id ? 'page' : undefined}
          onClick={() => {
            if (remoteHostId) {
              shell.openRemoteSession(remoteHostId, task.id)
              return
            }
            if (task.id !== shell.selectedId) shell.choose(task.id)
            shell.setRoute({ entry: 'sessions' })
          }}>
          <span className="agent-topic-mark">
            <RosterMark state={state} frozen={frozen} />
          </span>
          <span className="workbench-session-title">
            <VisibleText text={title} />
          </span>
          {grouped ? (
            <span>{COPY.topics(source.topics.length)}</span>
          ) : words ? (
            <StatusWord tone={frozen ? 'neutral' : TONE[state]}>{words}</StatusWord>
          ) : (
            <span />
          )}
          <time dateTime={task.updatedAt}>{relativeTime(task.updatedAt, new Date(now))}</time>
        </button>
        {grouped ? (
          <IconButton
            size="sm"
            icon={expanded ? ChevronDownGlyph : ChevronRightGlyph}
            label={COPY.toggle(title)}
            aria-expanded={expanded}
            onClick={() => setExpanded(value => !value)}
          />
        ) : !remoteHostId ? (
          <Menu
            label={COPY.topicActions(title)}
            placement="bottom-end"
            sections={shell.sessionMenu(task)}
            trigger={props => <IconButton {...props} size="sm" label={COPY.more(title)} icon={MoreGlyph} />}
          />
        ) : null}
      </div>
      {grouped && expanded && (
        <div className="agent-topic-children">
          {source.topics.map(item => (
            <TopicRow key={item.task.id} shell={shell} task={item.task} frozen={frozen} asking={asking} remoteHostId={remoteHostId} />
          ))}
        </div>
      )}
    </>
  )
}

/** The rows 全部聊天 lists: each Agent's topics (or archived ones), and archived topics of Agents since deleted. */
function topicGroups(shell: Pick<ShellState, 'snapshot' | 'catalog'>, archived: boolean) {
  const rows = shellRoster(shell)
  const orphans: TaskSummary[] = []
  if (!archived) return { groups: rows.filter(row => row.topics.length).map(row => ({ row, topics: row.topics })), orphans }
  const byOwner = new Map<string, { row: RosterRow; topics: TaskSummary[] }>(rows.map(row => [row.id, { row, topics: [] }]))
  for (const task of shell.snapshot.tasks) {
    if (!task.archived) continue
    const owner = topicOwner(task)
    if (!owner) continue
    const group = byOwner.get(owner)
    if (group) group.topics.push(task)
    else orphans.push(task)
  }
  const groups = [...byOwner.values()].filter(group => group.topics.length)
  for (const group of groups) group.topics.sort(newestFirst)
  return { groups, orphans }
}

/** Whether 全部聊天 has anything to list, open or archived. */
export function hasAgentTopics(shell: Pick<ShellState, 'snapshot' | 'catalog'>): boolean {
  if (!readsAgents(shell.snapshot)) return false
  const agents = listedAgentMap(shell.snapshot)
  return shell.snapshot.tasks.some(task => {
    const owner = topicOwner(task)
    return owner !== undefined && (task.archived || !agents || agents.has(owner) || isLive(task))
  })
}

/**
 * 全部聊天: every topic of 我的 Agent grouped under its Agent (the queue's rows hold only people), newest first, with the
 * archived ones behind 已归档. A deleted Agent's topics stay, under 「已删除的 Agent」.
 */
export function AgentTopics({ shell, onBack }: { shell: ShellState; onBack: () => void }) {
  const registry = useHostRegistry()
  const localHostId = shell.localHostId
  const onlineRemotes = useMemo(
    () =>
      (shell.desktopComputers?.computers ?? []).filter(
        computer => !computer.local && computer.hostId !== localHostId && computer.state === 'online',
      ),
    [shell.desktopComputers?.computers, localHostId],
  )
  const [selectedHostId, setSelectedHostId] = useState<string>(() => localHostId ?? '')
  const effectiveHostId =
    selectedHostId && (selectedHostId === localHostId || onlineRemotes.some(item => item.hostId === selectedHostId))
      ? selectedHostId
      : (localHostId ?? '')
  const isRemote = Boolean(localHostId && effectiveHostId && effectiveHostId !== localHostId)
  const hold = registry?.hold
  useEffect(() => (isRemote && effectiveHostId ? hold?.(effectiveHostId) : undefined), [isRemote, effectiveHostId, hold])
  const remoteEntry = isRemote ? registry?.entries.get(effectiveHostId) : undefined
  const remoteComputer = isRemote ? onlineRemotes.find(item => item.hostId === effectiveHostId) : undefined
  const snapshot = isRemote ? (remoteEntry?.snapshot ?? null) : shell.snapshot
  const connection = isRemote ? (remoteEntry?.harness.connection ?? 'connecting') : shell.connection
  const { phone, agentsFilter, setAgentsFilter } = shell
  const confirmed = useLastConfirmed(connection, snapshot ?? NOTHING_READ)
  const frozen = !snapshot || confirmed !== null
  const archived = agentsFilter === 'archived'
  const hostOptions = useMemo(() => {
    if (onlineRemotes.length === 0 || !localHostId) return null
    return [{ value: localHostId, label: COPY.thisMac }, ...onlineRemotes.map(item => ({ value: item.hostId, label: item.name }))]
  }, [onlineRemotes, localHostId])
  const header = (
    <header className="workbench-sessions-head">
      {phone && <IconButton label={AGENT_SPACE_COPY.back} icon={ChevronLeftGlyph} onClick={onBack} />}
      <h1>{AGENT_SPACE_COPY.allTopics}</h1>
      <div className="workbench-sessions-filters">
        {hostOptions && (
          <FilterPills label={COPY.computerFilter} value={effectiveHostId} options={hostOptions} onValueChange={setSelectedHostId} />
        )}
        <Button
          variant="ghost"
          icon={ArchiveGlyph}
          aria-pressed={archived}
          onClick={() => {
            setAgentsFilter(archived ? 'all' : 'archived')
          }}>
          {COPY.archived}
        </Button>
      </div>
    </header>
  )
  if (isRemote && (!snapshot || !remoteComputer)) {
    return (
      <section className="workbench-sessions agent-topics" aria-label={AGENT_SPACE_COPY.allTopics}>
        {header}
        {remoteComputer && (
          <RemoteHostGateCard
            computer={remoteComputer}
            loading={remoteEntry ? remoteEntry.harness.loading : true}
            error={remoteEntry?.harness.error || undefined}
            onRetry={remoteEntry ? () => void remoteEntry.harness.resync() : undefined}
            onBackToMac={() => {
              if (localHostId) setSelectedHostId(localHostId)
            }}
            onManageComputer={() => shell.openSettings('computers', { manageComputer: remoteComputer.hostId })}
          />
        )}
      </section>
    )
  }
  if (!snapshot || !readsAgents(snapshot))
    return (
      <section className="workbench-sessions agent-topics" aria-label={AGENT_SPACE_COPY.allTopics}>
        {header}
        <LockedAgents />
      </section>
    )
  const asking = new Set(snapshot.approvals.map(approval => approval.sessionId))
  const { groups, orphans } = topicGroups({ snapshot, catalog: snapshot.catalog }, archived)
  return (
    <section className="workbench-sessions agent-topics" aria-label={AGENT_SPACE_COPY.allTopics}>
      {header}
      {groups.length === 0 && orphans.length === 0 && <EmptyState title={archived ? COPY.emptyArchive : COPY.empty} />}
      {groups.map(({ row, topics: all }) => {
        const topics = archived || isRemote || !shell.external ? all : conversationRows(all, shell.external.bySession, null)
        return (
          <section key={row.id} className="workbench-session-group" aria-label={row.name}>
            <header className="workbench-session-group-head">
              <AgentAvatar avatar={row.avatar} size={22} />
              <h2>
                <VisibleText text={row.name} />
              </h2>
              <span className="workbench-session-count">{formatNumber(topics.length)}</span>
            </header>
            {topics.map(task => (
              <TopicRow
                key={task.id}
                shell={shell}
                task={task}
                frozen={frozen}
                asking={asking}
                source={isRemote ? undefined : shell.external?.bySession.get(task.id)}
                remoteHostId={isRemote ? effectiveHostId : undefined}
              />
            ))}
          </section>
        )
      })}
      {orphans.length > 0 && (
        <section className="workbench-session-group" aria-label={AGENT_SPACE_COPY.deleted}>
          <header className="workbench-session-group-head">
            <AgentAvatar avatar="unknown" size={22} />
            <h2>{AGENT_SPACE_COPY.deleted}</h2>
            <span className="workbench-session-count">{formatNumber(orphans.length)}</span>
          </header>
          {orphans.map(task => (
            <TopicRow
              key={task.id}
              shell={shell}
              task={task}
              frozen={frozen}
              asking={asking}
              remoteHostId={isRemote ? effectiveHostId : undefined}
            />
          ))}
        </section>
      )}
    </section>
  )
}

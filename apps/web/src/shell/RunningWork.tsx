import { createContext, useContext, useMemo, type ReactNode } from 'react'
import { escapeSecurityText, type AppSnapshot } from '@latch-code/protocol'
import { ChevronUpGlyph, Icon, Menu, Spinner, type MenuSection, type MenuTriggerProps } from '@latch-code/ui'
import { readsAgents } from '../agents/model.ts'
import { SESSION_LIST_COPY } from '../components/sessionList.copy.ts'
import { defineCopy, formatNumber, useLocale } from '../core/i18n.ts'
import { currentShell } from '../core/shell.ts'
import { useStableCallback } from '../hooks/useStableCallback.ts'
import { runningWork, type Activity, type RunningItem } from './sidebarActivity.ts'
import type { ShellState } from './useShellLayout.tsx'

const COPY = defineCopy(
  { code: 'Code', agents: 'Agent', running: '运行中', stopping: '正在停止', menu: '查看运行中的会话' },
  { code: 'Code', agents: 'Agents', running: 'Running', stopping: 'Stopping', menu: 'View running sessions' },
)

const spaces = ['code', 'agents'] as const
const ActivityContext = createContext<{ work: Activity; open: (item: RunningItem) => void } | null>(null)

export function RunningWorkProvider({ shell, listed, children }: { shell: ShellState; listed: AppSnapshot; children: ReactNode }) {
  const { computerFocus: focus, ownHostId, stopping } = shell
  const computers = currentShell()?.remote ? undefined : shell.desktopComputers?.computers
  const connected = shell.connection === 'connected'
  const agents = shell.entries.includes('agents') && readsAgents(listed)
  const { tasks, approvals, catalog, agentRooms, customAgents, generalAgent } = listed
  const open = useStableCallback(({ remote, kind, id }: RunningItem) => {
    shell.drawer.setOpen(false)
    if (remote) {
      if (kind === 'session') shell.openRemoteSession(remote.hostId, id)
      else shell.navigateComputer(remote.hostId, kind === 'room' ? { kind, roomId: id } : { kind, agentId: id })
    } else if (kind === 'room') shell.openAgentRoom(id)
    else shell.choose(id)
  })
  const value = useMemo(() => {
    if (shell.phone || shell.layer) return null
    const work = runningWork(
      { tasks, approvals, catalog, agentRooms, customAgents, generalAgent },
      { connected, ownHostId, agents, stopping, computers, focus },
    )
    return work.code.length || work.agents.length ? { work, open } : null
  }, [
    shell.phone,
    shell.layer,
    tasks,
    approvals,
    catalog,
    agentRooms,
    customAgents,
    generalAgent,
    connected,
    ownHostId,
    agents,
    stopping,
    computers,
    focus,
    open,
  ])
  return <ActivityContext.Provider value={value}>{children}</ActivityContext.Provider>
}

export function useRunningCounts() {
  const activity = useContext(ActivityContext)
  return { code: activity?.work.code.length ?? 0, agents: activity?.work.agents.length ?? 0 }
}

/** One row below either list. Opening it never changes the stage until a destination is chosen. */
export function RunningWorkMenu() {
  useLocale()
  const activity = useContext(ActivityContext)
  if (!activity) return null
  const { work, open } = activity
  const active = spaces.filter(space => work[space].length)
  const label = active.every(space => work[space].every(row => row.stopping)) ? COPY.stopping : COPY.running
  const counts = active.map(space => `${COPY[space]} ${formatNumber(work[space].length)}`)
  const sections = (): MenuSection[] =>
    active.map((space, index) => ({
      id: space,
      label: counts[index],
      items: work[space].map(row => ({
        id: `${row.remote?.hostId ?? ''}:${row.kind}:${row.id}`,
        label: escapeSecurityText(row.title || SESSION_LIST_COPY.untitled),
        description: row.remote ? escapeSecurityText(row.remote.name) : row.topic ? escapeSecurityText(row.topic) : undefined,
        meta: row.stopping ? COPY.stopping : undefined,
        onSelect: () => open(row),
      })),
    }))
  const trigger = (props: MenuTriggerProps) => (
    <button {...props} type="button" className="sidebar-running" aria-label={[label, ...counts].join(', ')}>
      <Spinner size={12} />
      <span>{label}</span>
      <span className="running-counts">
        {active.map(space => (
          <span key={space}>
            {COPY[space]} <b>{formatNumber(work[space].length)}</b>
          </span>
        ))}
      </span>
      <Icon icon={ChevronUpGlyph} size={12} />
    </button>
  )
  return <Menu label={COPY.menu} sections={sections} side="top" align="start" size="sm" trigger={trigger} />
}

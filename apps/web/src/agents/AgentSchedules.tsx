import { useCallback, useMemo, useState } from 'react'

import type { AutomationSummary, ComputerScheduleSummary, ComputerSummary, CustomAgentSummary } from '@latch-code/protocol'
import {
  Button,
  ChevronLeftGlyph,
  ChevronRightGlyph,
  FilterPills,
  Icon,
  IconButton,
  LaptopGlyph,
  Loading,
  StatusWord,
} from '@latch-code/ui'
import { VisibleText } from '../components/VisibleText.tsx'
import { defineCopy, formatNumber } from '../core/i18n.ts'
import type { DeviceAccess } from '../core/permissions.ts'
import { SHELL_COPY } from '../shell/copy.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { AgentAvatar } from './AgentAvatar.tsx'
import { shellRoster } from './AgentsSpaceList.tsx'
import { NoAgents } from './AgentsHome.tsx'
import { listedAgents, readsAgents, RUN_WORDS } from './model.ts'
import { LockedAgents } from './parts.tsx'
import { addressable, type RosterRow } from './roster.ts'
import { scheduleStatus, whenWords } from './scheduleModel.ts'
import { SchedulesTab } from './Schedules.tsx'
import { AGENT_SPACE_COPY } from './spaceCopy.ts'
import { useAgentWrites } from './useAgentWrites.ts'
import { reachesHost, unreachableWords } from './connection.ts'

const COPY = defineCopy(
  {
    allComputers: '全部电脑',
    thisMac: '这台 Mac',
    computerFilter: '电脑筛选',
    manage: '管理定时',
    next: (time: string) => `下次 ${time}`,
    noRemoteSchedules: '这台电脑上还没有定时任务。',
  },
  {
    allComputers: 'All computers',
    thisMac: 'This Mac',
    computerFilter: 'Filter by computer',
    manage: 'Manage',
    next: (time: string) => `Next ${time}`,
    noRemoteSchedules: 'No scheduled tasks on this computer yet.',
  },
)

export interface ScheduleGroup {
  id: string
  name: string
  avatar: RosterRow['avatar']
  /** The Agent's own row; absent for schedules whose Agent was deleted. */
  row: RosterRow | undefined
  agent: CustomAgentSummary | undefined
  automations: AutomationSummary[]
}

/**
 * 定时任务 of the whole space, grouped by Agent in the roster's order. Every Agent has a group, so each has a place to
 * add one; schedules of a deleted Agent stay listed, read-only. A Host with no Agents has no groups.
 */
export function scheduleGroups(
  rows: readonly RosterRow[],
  agents: readonly CustomAgentSummary[],
  automations: readonly AutomationSummary[],
): ScheduleGroup[] {
  const groups: ScheduleGroup[] = rows.filter(addressable).map(row => ({
    id: row.id,
    name: row.name,
    avatar: row.avatar,
    row,
    agent: agents.find(agent => agent.id === row.id),
    automations: automations.filter(automation => automation.customAgentId === row.id),
  }))
  const listed = new Set(groups.map(group => group.id))
  const orphans = automations.filter(automation => !automation.customAgentId || !listed.has(automation.customAgentId))
  if (orphans.length)
    groups.push({
      id: 'deleted',
      name: AGENT_SPACE_COPY.deleted,
      avatar: 'unknown',
      row: undefined,
      agent: undefined,
      automations: orphans,
    })
  return groups
}

const viewOnly = (access: DeviceAccess): DeviceAccess => ({
  ...access,
  scopes: new Set([...access.scopes].filter(scope => scope === 'view')),
})

/** One Agent's schedules, with its own writes so two groups never share a pending request. */
function Group({ shell, group }: { shell: ShellState; group: ScheduleGroup }) {
  const localSnapshot = shell.snapshot
  const localAccess = shell.access
  const localConnection = shell.connection
  const refreshShell = shell.refresh
  const writes = useAgentWrites(useCallback(() => void refreshShell(), [refreshShell]))
  return (
    <section className="workbench-session-group agent-schedule-group" aria-label={group.name} data-agent={group.id}>
      <header className="workbench-session-group-head">
        <AgentAvatar avatar={group.avatar} size={22} />
        <h2>
          <VisibleText text={group.name} />
        </h2>
        {group.automations.length > 0 && <span className="workbench-session-count">{formatNumber(group.automations.length)}</span>}
      </header>
      <SchedulesTab
        catalog={localSnapshot.catalog ?? undefined}
        access={group.row ? localAccess : viewOnly(localAccess)}
        agentId={group.id}
        agent={group.agent}
        automations={group.automations}
        writes={writes}
        offline={!reachesHost(localConnection)}
        unreachable={unreachableWords(localConnection, localSnapshot.hostName)}
        timezone={localSnapshot.timezone}
        onOpenSession={shell.choose}
        onReload={() => void refreshShell()}
      />
    </section>
  )
}

function RemoteComputerSchedules({
  computer,
  schedules,
  onOpenAgentSchedules,
}: {
  computer: ComputerSummary
  schedules: readonly ComputerScheduleSummary[]
  onOpenAgentSchedules: (hostId: string, agentId: string) => void
}) {
  return (
    <section className="workbench-session-group agent-schedule-group" aria-label={computer.name} data-remote-schedules={computer.hostId}>
      <header className="workbench-session-group-head">
        <Icon icon={LaptopGlyph} size={16} />
        <h2>
          <VisibleText text={computer.name} />
        </h2>
        {schedules.length > 0 && <span className="workbench-session-count">{formatNumber(schedules.length)}</span>}
      </header>
      {schedules.length === 0 ? (
        <p className="space-quiet">{COPY.noRemoteSchedules}</p>
      ) : (
        <ul className="work-overview-list">
          {schedules.map(item => {
            const tone =
              item.lastRunState === 'failed'
                ? 'failed'
                : item.lastRunState === 'unknown'
                  ? 'warn'
                  : item.lastRunState === 'completed'
                    ? 'done'
                    : 'neutral'
            return (
              <li key={`${computer.hostId}:${item.id}`}>
                <div className="agents-home-schedule-row">
                  <span className="agents-home-schedule-text">
                    <span className="work-overview-row-title">
                      <span className="agents-home-schedule-name" data-off={item.enabled || item.state === 'paused' ? undefined : ''}>
                        <VisibleText text={item.name} />
                      </span>
                    </span>
                    <span className="work-overview-row-context">
                      {item.agentName && (
                        <span>
                          <VisibleText text={item.agentName} />
                        </span>
                      )}
                      {item.enabled && item.nextRunAt ? (
                        <time dateTime={item.nextRunAt}>{COPY.next(whenWords(item.nextRunAt))}</time>
                      ) : item.state === 'paused' ? (
                        <span>{scheduleStatus(item).label}</span>
                      ) : (
                        !item.enabled && <span className="sr-only">{scheduleStatus(item).label}</span>
                      )}
                    </span>
                  </span>
                  {item.lastRunState && <StatusWord tone={tone}>{RUN_WORDS[item.lastRunState]}</StatusWord>}
                  {item.customAgentId && (
                    <Button size="xs" variant="ghost" onClick={() => onOpenAgentSchedules(computer.hostId, item.customAgentId)}>
                      {COPY.manage}
                      <Icon icon={ChevronRightGlyph} size={14} />
                    </Button>
                  )}
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}

/** 定时任务: every Agent's schedules across this Mac and online paired computers, in place of the 总览. */
export function AgentSchedules({ shell, onBack }: { shell: ShellState; onBack: () => void }) {
  const snapshot = shell.snapshot
  const { phone } = shell
  const localHostId = shell.localHostId
  const onlineRemotes = useMemo(
    () =>
      (shell.desktopComputers?.computers ?? []).filter(
        computer => !computer.local && computer.hostId !== localHostId && computer.state === 'online',
      ),
    [shell.desktopComputers?.computers, localHostId],
  )
  const [computerFilter, setComputerFilter] = useState<'all' | string>('all')
  const effectiveFilter =
    computerFilter === 'all' || computerFilter === localHostId || onlineRemotes.some(item => item.hostId === computerFilter)
      ? computerFilter
      : 'all'
  const filterOptions = useMemo(() => {
    if (onlineRemotes.length === 0 || !localHostId) return null
    return [
      { value: 'all', label: COPY.allComputers },
      { value: localHostId, label: COPY.thisMac },
      ...onlineRemotes.map(item => ({ value: item.hostId, label: item.name })),
    ]
  }, [onlineRemotes, localHostId])
  const title = SHELL_COPY.schedules
  const head = (
    <header className="workbench-sessions-head">
      {phone && <IconButton label={AGENT_SPACE_COPY.back} icon={ChevronLeftGlyph} onClick={onBack} />}
      <h1>{title}</h1>
      {filterOptions && (
        <div className="workbench-sessions-filters">
          <FilterPills label={COPY.computerFilter} value={effectiveFilter} options={filterOptions} onValueChange={setComputerFilter} />
        </div>
      )}
    </header>
  )
  if (!readsAgents(snapshot))
    return (
      <section className="workbench-sessions agent-all-schedules" aria-label={title}>
        {head}
        <LockedAgents />
      </section>
    )
  const showLocal = effectiveFilter === 'all' || effectiveFilter === localHostId
  const visibleRemotes = onlineRemotes.filter(
    comp =>
      (effectiveFilter === 'all' || effectiveFilter === comp.hostId)
      && (effectiveFilter === comp.hostId || (comp.schedules?.length ?? 0) > 0),
  )
  const groups = snapshot.automations
    ? scheduleGroups(shellRoster({ snapshot }), listedAgents(snapshot) ?? [], snapshot.automations)
    : undefined
  return (
    <section className="workbench-sessions agent-all-schedules" aria-label={title}>
      {head}
      {showLocal
        && (groups === undefined ? (
          // The Host leaves them out of the snapshot while it confirms a write.
          <Loading label={AGENT_SPACE_COPY.confirming} />
        ) : groups.length ? (
          groups.map(group => <Group key={group.id} shell={shell} group={group} />)
        ) : visibleRemotes.length === 0 ? (
          <NoAgents shell={shell} />
        ) : null)}
      {visibleRemotes.map(computer => (
        <RemoteComputerSchedules
          key={computer.hostId}
          computer={computer}
          schedules={computer.schedules ?? []}
          onOpenAgentSchedules={(hostId, agentId) => shell.navigateComputer(hostId, { kind: 'agent', agentId, tab: 'schedules' })}
        />
      ))}
    </section>
  )
}

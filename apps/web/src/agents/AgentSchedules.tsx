import { useCallback } from 'react'

import type { AutomationSummary, CustomAgentSummary } from '@latch-code/protocol'
import { ChevronLeftGlyph, IconButton, Loading } from '@latch-code/ui'
import { VisibleText } from '../components/VisibleText.tsx'
import { formatNumber } from '../core/i18n.ts'
import type { DeviceAccess } from '../core/permissions.ts'
import { SHELL_COPY } from '../shell/copy.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { AgentAvatar } from './AgentAvatar.tsx'
import { shellRoster } from './AgentsSpaceList.tsx'
import { NoAgents } from './AgentsHome.tsx'
import { listedAgents, readsAgents } from './model.ts'
import { LockedAgents } from './parts.tsx'
import { addressable, type RosterRow } from './roster.ts'
import { SchedulesTab } from './Schedules.tsx'
import { AGENT_SPACE_COPY } from './spaceCopy.ts'
import { useAgentWrites } from './useAgentWrites.ts'
import { reachesHost, unreachableWords } from './connection.ts'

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
        catalog={shell.catalog ?? undefined}
        access={group.row ? shell.access : viewOnly(shell.access)}
        agentId={group.id}
        agent={group.agent}
        automations={group.automations}
        writes={writes}
        offline={!reachesHost(shell.connection)}
        unreachable={unreachableWords(shell.connection, shell.snapshot.hostName)}
        onOpenSession={shell.choose}
        onReload={() => void refreshShell()}
      />
    </section>
  )
}

/** 定时任务: every Agent's schedules on one page, in place of the 总览. */
export function AgentSchedules({ shell, onBack }: { shell: ShellState; onBack: () => void }) {
  const { snapshot, phone } = shell
  const title = SHELL_COPY.schedules
  const head = (
    <header className="workbench-sessions-head">
      {phone && <IconButton label={AGENT_SPACE_COPY.back} icon={ChevronLeftGlyph} onClick={onBack} />}
      <h1>{title}</h1>
    </header>
  )
  if (!readsAgents(snapshot))
    return (
      <section className="workbench-sessions agent-all-schedules" aria-label={title}>
        {head}
        <LockedAgents />
      </section>
    )
  const groups = snapshot.automations ? scheduleGroups(shellRoster(shell), listedAgents(snapshot) ?? [], snapshot.automations) : undefined
  return (
    <section className="workbench-sessions agent-all-schedules" aria-label={title}>
      {head}
      {groups === undefined ? (
        // The Host leaves them out of the snapshot while it confirms a write.
        <Loading label={AGENT_SPACE_COPY.confirming} />
      ) : groups.length ? (
        groups.map(group => <Group key={group.id} shell={shell} group={group} />)
      ) : (
        <NoAgents shell={shell} />
      )}
    </section>
  )
}

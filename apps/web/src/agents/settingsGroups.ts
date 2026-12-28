import { newAgentPowers, type CustomAgentDetail, type HarnessInfo } from '@latch-code/protocol'
import type { ProfileSection } from './chat.ts'
import type { AgentDraft } from './model.ts'
import { wakeReadiness } from './wakes.ts'

/** The groups of the 「高级」 part of an Agent's 设置, in reading order. */
export const ADVANCED_GROUPS = ['style', 'autostart', 'abilities', 'skills', 'bounds', 'runtime'] as const
export type AdvancedGroup = (typeof ADVANCED_GROUPS)[number]

type Agent = Pick<CustomAgentDetail['agent'], 'workComputer' | 'keepAwakeForSchedules' | 'notifications'>

/** What the form knows beside the draft: things saved apart from the Agent's definition. */
export interface GroupFacts {
  harness: Pick<HarnessInfo, 'id' | 'skills'> | undefined
  /** Its scheduled tasks, on or off. */
  schedules: number
  /** Scheduled times that passed without a run. */
  missed: number
  /** An MCP server was put on this Agent. */
  mcp: boolean
  /** It has a monthly budget. */
  budget: boolean
}

/**
 * The groups holding something other than what a new Agent starts with, so a person sees what was changed without
 * looking for it. An Agent whose Harness cannot use an ability is not told that it is off.
 */
export function changedGroups(agent: Agent, draft: AgentDraft, facts: GroupFacts): ReadonlySet<AdvancedGroup> {
  const { persona } = draft
  const start = newAgentPowers(facts.harness ?? { id: draft.harnessId }, draft.mode)
  const changed: Record<AdvancedGroup, boolean> = {
    style: !!(persona?.voice || persona?.boundaries || persona?.response || (persona?.style && persona.style !== 'colleague')),
    autostart: facts.schedules > 0 || draft.wakeOn !== undefined,
    abilities:
      (draft.consultation ?? 'off') !== (start.canConsultLocalAgents ? 'local' : 'off')
      || !!draft.canSearchWeb !== !!start.canSearchWeb
      || !!draft.canUseGitHub !== !!start.canUseGitHub
      || !!draft.githubRepos?.length
      || !!draft.canReadProjectSessionsExternally,
    skills: draft.skills.length > 0 || !!draft.ownSkills?.length || facts.mcp,
    bounds:
      !!draft.defaultProjectId
      || !!draft.useOwnPermissionsForConsultations
      || draft.reach !== undefined
      || draft.tools !== undefined
      || facts.budget,
    runtime: !!agent.workComputer || !!agent.keepAwakeForSchedules || !!agent.notifications || facts.missed > 0,
  }
  return new Set(ADVANCED_GROUPS.filter(group => changed[group]))
}

/**
 * Where a link into 设置 lands: the group to open, when it is a folded one, the row to show and what in it takes the
 * focus, the first that is there. An event that cannot be switched on yet leads to the repositories it needs. Undefined
 * for the top of the form.
 */
export function settingsTarget(
  section: ProfileSection | undefined,
  draft: Pick<AgentDraft, 'canUseGitHub' | 'githubRepos'>,
): { group?: AdvancedGroup; row: string; controls: readonly string[] } | undefined {
  if (typeof section !== 'string') return undefined
  const controls = ['[role="switch"]']
  if (section === 'dispatch') return { row: '.agent-grant-dispatch', controls }
  if (section === 'consult') return { group: 'abilities', row: '.agent-grant-consult', controls }
  if (section === 'autostart') return { group: 'autostart', row: '[data-settings-group="autostart"]', controls: ['.ui-fold-header'] }
  if (!section.startsWith('wake-')) return undefined
  if (wakeReadiness(draft) === 'ready') return { group: 'autostart', row: `.agent-grant-${section}`, controls }
  return { group: 'abilities', row: '.agent-github', controls: ['.agent-github-add input:enabled', ...controls] }
}

import type { ReactNode } from 'react'
import type { HarnessInfo, TaskDetail, TeamSummary } from '@latch-code/protocol'
import { deferredComponent } from '../components/DeferredContent.tsx'
import { defineCopy } from '../core/i18n.ts'
import type { TeamGraph as TeamGraphView } from './TeamGraph.tsx'
import { placeTeamTurnKey, teamDefaultOpen } from './model.ts'

const COPY = defineCopy({ team: '团队协作' }, { team: 'Team' })

const LazyTeamGraph = deferredComponent<Parameters<typeof TeamGraphView>[0]>(
  () => import('./TeamGraph.tsx').then(module => ({ default: module.TeamGraph })),
  () => COPY.team,
)

/**
 * A session's teams in its conversation: each card after the turn its latest round came from. Settled historical
 * teams never fall back onto the newest turn and fold to a compact summary header on mount.
 */
export function placeTeams(
  teams: readonly TeamSummary[],
  detail: TaskDetail,
  lead: { name: string; harness?: HarnessInfo | undefined },
): ((turns: ReadonlyArray<{ key: string; at?: number | undefined }>) => ReadonlyMap<string, ReactNode>) | undefined {
  if (!teams.length) return undefined
  const newestId = teams.at(-1)?.id
  return turns => {
    const placed = new Map<string, Array<{ team: TeamSummary; defaultOpen: boolean }>>()
    for (const team of teams) {
      const key = placeTeamTurnKey(team, detail.messages, turns)
      if (key === undefined) continue
      const defaultOpen = teamDefaultOpen(team, team.id === newestId, key, detail.messages, turns)
      placed.set(key, [...(placed.get(key) ?? []), { team, defaultOpen }])
    }
    return new Map(
      [...placed].map(([key, rows]) => [
        key,
        <div key={`teams:${key}`} className="team-cards">
          {rows.map(({ team, defaultOpen }) => (
            <LazyTeamGraph key={team.id} team={team} lead={lead} defaultOpen={defaultOpen} />
          ))}
        </div>,
      ]),
    )
  }
}

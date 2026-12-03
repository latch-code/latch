import { TEAM_LIMITS, type CustomAgentSummary } from '@latch-code/protocol'
import { Checkbox } from '@latch-code/ui'
import { VisibleText } from '../components/VisibleText.tsx'
import { TEAM_COPY } from './copy.ts'

export function TeamSpecialists({
  agents,
  picked,
  locked,
  onChange,
}: {
  agents: readonly CustomAgentSummary[]
  picked: string[]
  locked: boolean
  onChange: (ids: string[]) => void
}) {
  if (agents.length === 0) return null
  return (
    <details className="team-specialists">
      <summary>{TEAM_COPY.autoTeamSpecialists}</summary>
      <p className="team-consent">{TEAM_COPY.autoTeamSpecialistsDetail}</p>
      <div className="team-specialist-options">
        {agents.map(agent => (
          <Checkbox
            key={agent.id}
            label={<VisibleText text={agent.name} />}
            checked={picked.includes(agent.id)}
            disabled={locked || (!picked.includes(agent.id) && picked.length >= TEAM_LIMITS.autoMembers)}
            onChange={event => onChange(event.target.checked ? [...picked, agent.id] : picked.filter(id => id !== agent.id))}
          />
        ))}
      </div>
    </details>
  )
}

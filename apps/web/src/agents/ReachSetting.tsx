import type { AgentReachPerson } from '@latch-code/protocol'
import { Button, Radio } from '@latch-code/ui'
import { VisibleText } from '../components/VisibleText.tsx'
import { chooseReach, REACH_COPY, reachCleared, reachPeopleKept, reachPersonFrom, reachPersonName, type ReachDraft } from './reach.ts'

/**
 * 「谁能找它」 in an Agent's settings: everyone a plugin lets through, or only the people on its list. The list is
 * filled from the Agent's home, one person at a time as the owner accepts them; here people can only be taken off,
 * and that is saved with the rest of the form.
 */
export function ReachSetting({
  agentId,
  saved,
  value,
  disabled,
  onChange,
}: {
  agentId: string
  /** The list as the Host holds it. */
  saved: readonly AgentReachPerson[] | undefined
  value: ReachDraft
  disabled: boolean
  onChange(value: ReachDraft): void
}) {
  const listed = value !== undefined
  const people = reachPeopleKept(saved, value)
  const cleared = reachCleared(saved, value)
  const group = `agent-reach-${agentId}`
  return (
    <div className="agent-reach" role="radiogroup" aria-label={REACH_COPY.title}>
      <div className="agent-reach-card">
        <div className="agent-reach-option">
          <Radio
            name={group}
            label={REACH_COPY.open}
            checked={!listed}
            disabled={disabled}
            onChange={() => onChange(chooseReach('open', value, saved))}
          />
          {cleared > 0 && <p className="agent-reach-note">{REACH_COPY.clears(cleared)}</p>}
        </div>
        <div className="agent-reach-option">
          <Radio
            name={group}
            label={REACH_COPY.listed}
            checked={listed}
            disabled={disabled}
            onChange={() => onChange(chooseReach('listed', value, saved))}
          />
          {listed
            && (people.length > 0 ? (
              <ul className="agent-reach-people" aria-label={REACH_COPY.people}>
                {people.map(person => {
                  const name = reachPersonName(person)
                  const from = reachPersonFrom(person)
                  return (
                    <li key={person.id} className="agent-reach-person">
                      <span className="agent-reach-person-text">
                        <VisibleText text={name} />
                        {from && (
                          <span className="agent-reach-person-from">
                            <VisibleText text={from} />
                          </span>
                        )}
                      </span>
                      <Button
                        size="xs"
                        variant="ghost"
                        aria-label={REACH_COPY.removePerson(name)}
                        disabled={disabled}
                        onClick={() => onChange((value ?? []).filter(id => id !== person.id))}>
                        {REACH_COPY.remove}
                      </Button>
                    </li>
                  )
                })}
              </ul>
            ) : (
              <p className="agent-reach-note">{REACH_COPY.empty}</p>
            ))}
        </div>
      </div>
    </div>
  )
}

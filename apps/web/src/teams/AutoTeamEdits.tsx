import { Checkbox } from '@latch-code/ui'
import { TEAM_COPY } from './copy.ts'

export function AutoTeamEdits({ checked, locked, onChange }: { checked: boolean; locked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <Checkbox
      label={TEAM_COPY.autoTeamEdits}
      description={TEAM_COPY.autoTeamEditsDetail}
      checked={checked}
      disabled={locked}
      onChange={event => onChange(event.target.checked)}
    />
  )
}

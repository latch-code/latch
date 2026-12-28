import { Tooltip } from '@latch-code/ui'
import { VisibleText } from '../components/VisibleText.tsx'
import { defineCopy } from '../core/i18n.ts'
import { useQuickChatWith } from './QuickChat.tsx'

const COPY = defineCopy({ chat: '同事快聊', lead: '统筹' }, { chat: 'Quick chat', lead: 'Lead' })

export interface LeadInput {
  /** The Agent whose chat is the page's main column. */
  lead?: string | undefined
  /** Focuses that chat's input; absent where this device has none to write in. */
  reachLead?: (() => void) | undefined
}

/** Who dispatched a task: a name that leads to that Agent, or only the name where this device has no way to talk to it. */
export function DispatcherName({ person, lead, reachLead }: LeadInput & { person: { id: string; name: string } }) {
  const leads = person.id === lead
  const chat = useQuickChatWith(person.id)
  const open = leads ? reachLead : chat
  const name = (
    <span className="pj-dispatcher-name">
      <VisibleText text={person.name} />
    </span>
  )
  if (!open) return name
  return (
    <Tooltip content={leads ? COPY.lead : COPY.chat}>
      <button type="button" className="pj-dispatcher-open" onClick={event => open(event.currentTarget)}>
        {name}
      </button>
    </Tooltip>
  )
}

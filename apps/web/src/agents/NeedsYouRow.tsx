import { Button, ChevronRightGlyph, Icon, WaitingGlyph } from '@latch-code/ui'
import { VisibleText } from '../components/VisibleText.tsx'
import type { NeedsYouItem } from '../core/needsYou.ts'
import { notificationActionLabel } from '../core/notificationCenter.ts'
import { needsYouTitle, needsYouWords } from '../shell/needsYouWords.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { AgentAvatar } from './AgentAvatar.tsx'
import type { RosterRow } from './roster.ts'
import { whenWords } from './scheduleModel.ts'

function openItem(shell: ShellState, item: NeedsYouItem) {
  const { follow, sessions, notification } = item
  if (follow && sessions[0]) return shell.openEvidence({ agentId: follow.agentId, sessionId: sessions[0], noticeId: follow.id })
  if (item.kind === 'room' && notification.roomId) return shell.openAgentRoom(notification.roomId)
  // Its page has everything that settles it: the way to the schedule or the proposal, and 标记已读.
  return shell.visitInbox(item.key)
}

/**
 * A thing of 「需要你」 the Agents' pages have no row of their own for (`needsYouBeside`), in the words of the 「需要你」
 * page. `agent` signs it on the overview; on an Agent's own page there is nobody to name.
 */
export function NeedsYouRow({
  shell,
  item,
  now,
  agent,
}: {
  shell: ShellState
  item: NeedsYouItem
  now: number
  agent?: Pick<RosterRow, 'avatar' | 'name'> | undefined
}) {
  const { at, category } = item.notification
  const title = needsYouTitle(item)
  const words = needsYouWords(item)
  return (
    <Button variant="ghost" className="agents-home-schedule-row" data-needs-you={item.kind} onClick={() => openItem(shell, item)}>
      {agent ? <AgentAvatar avatar={agent.avatar} size={22} /> : <Icon icon={WaitingGlyph} size={16} />}
      <span className="agents-home-schedule-text">
        <span className="work-overview-row-title">
          <VisibleText text={title} />
        </span>
        <span className="work-overview-row-context">
          {agent && (
            <span>
              <VisibleText text={agent.name} />
            </span>
          )}
          {words !== title && <span>{words}</span>}
          {at && <time dateTime={at}>{whenWords(at, now)}</time>}
        </span>
      </span>
      <span className="agents-home-link">
        {notificationActionLabel(category)}
        <Icon icon={ChevronRightGlyph} size={14} />
      </span>
    </Button>
  )
}

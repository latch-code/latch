import { useCallback, useRef, useState } from 'react'
import type { AppSnapshot, WorkItemSummary } from '@latch-code/protocol'
import { Button, ChevronRightGlyph, CloseGlyph, Icon, IconButton, PageGlyph } from '@latch-code/ui'
import { VisibleText } from '../components/VisibleText.tsx'
import { defineCopy } from '../core/i18n.ts'
import { agentIndex } from './agentIndex.ts'
import { isPersonalChat, topicOwner } from './chat.ts'
import { findAgent, readsAgents } from './model.ts'
import { whenWords } from './scheduleModel.ts'

const COPY = defineCopy(
  {
    label: '建议跟进',
    high: '高优先级待办',
    todo: '上次对话的待办',
    review: '会话已结束，待办仍未完成',
    open: '查看待办',
    skip: '暂时忽略这条建议',
    skipped: '已隐藏建议，待办仍在看板上',
    undo: '撤销',
  },
  {
    label: 'Suggested follow-up',
    high: 'High-priority to-do',
    todo: 'To-do from last chat',
    review: 'Sessions ended, to-do still open',
    open: 'View to-do',
    skip: 'Hide this suggestion for now',
    skipped: 'Suggestion hidden. The to-do is still on the board.',
    undo: 'Undo',
  },
)

/** Only use a verifiable link to a current personal chat. Neither its title nor its private notes are instructions. */
export function nextWorkItem(snapshot: AppSnapshot, recentId: string) {
  if (
    !snapshot.tasksComplete
    || !snapshot.catalog?.features?.workItems
    || !readsAgents(snapshot)
    || !snapshot.device.scopes.includes('view')
    || !snapshot.items?.length
  )
    return undefined
  let best: { item: WorkItemSummary; name: string; rank: number } | undefined
  const { tasks } = agentIndex(snapshot)
  for (const item of snapshot.items) {
    const source = item.from
    if (!source?.sessionId || source.external || item.closedAt || item.priority === 'low') continue
    const settled = item.board.group === 'deliver' && item.board.reason === 'settled'
    if (settled && (!item.sessionIds.length || item.sessionIds.some(id => !tasks.has(id)))) continue
    if (!settled && (item.board.group !== 'todo' || item.sessionIds.length)) continue
    const high = item.priority === 'high'
    if (!high && source.sessionId !== recentId) continue
    const chat = tasks.get(source.sessionId)
    if (!chat || chat.archived || chat.automationId || chat.status !== 'idle' || !isPersonalChat(snapshot, chat)) continue
    const owner = topicOwner(chat)
    if (!owner || (source.customAgentId && source.customAgentId !== owner)) continue
    const agent = findAgent(snapshot, owner)
    if (!agent || agent.workComputer) continue
    const rank = (high ? 4 : 0) + (source.sessionId === recentId ? 2 : 0) + (settled ? 1 : 0)
    if (!best || rank > best.rank || (rank === best.rank && item.updatedAt > best.item.updatedAt)) best = { item, name: agent.name, rank }
  }
  return best
}

export function FollowUp({ item, name, now, open }: { item: WorkItemSummary; name: string; now: number; open: (id: string) => void }) {
  const [hidden, setHidden] = useState(false)
  const restoreFocus = useRef(false)
  const focusAfterToggle = useCallback((button: HTMLButtonElement | null) => {
    if (!button || !restoreFocus.current) return
    restoreFocus.current = false
    button.focus({ preventScroll: true })
  }, [])
  function toggle() {
    restoreFocus.current = true
    setHidden(value => !value)
  }
  const reason = item.board.reason === 'settled' ? COPY.review : item.priority === 'high' ? COPY.high : COPY.todo
  return (
    <div className="agent-follow" role="group" aria-label={COPY.label}>
      {hidden ? (
        <>
          <span role="status">{COPY.skipped}</span>
          <Button ref={focusAfterToggle} size="sm" variant="ghost" onClick={toggle}>
            {COPY.undo}
          </Button>
        </>
      ) : (
        <>
          <button type="button" className="agent-follow-open" ref={focusAfterToggle} onClick={() => open(item.id)}>
            <Icon icon={PageGlyph} size={16} />
            <span className="agent-follow-detail">
              <span className="agent-follow-origin">
                <span>{reason}</span>
                <span>
                  <VisibleText text={name} />
                </span>
              </span>
              <strong>
                <VisibleText text={item.title} />
              </strong>
            </span>
            <span className="agent-follow-context">
              <time dateTime={item.updatedAt}>{whenWords(item.updatedAt, now)}</time>
              <span className="agents-home-link">
                {COPY.open}
                <Icon icon={ChevronRightGlyph} size={14} />
              </span>
            </span>
          </button>
          <IconButton size="sm" icon={CloseGlyph} label={COPY.skip} onClick={toggle} />
        </>
      )}
    </div>
  )
}

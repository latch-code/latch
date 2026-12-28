import { useId, useRef } from 'react'
import { waitKindOf } from '@latch-code/protocol'
import { ChevronDownGlyph, ChevronRightGlyph, Icon } from '@latch-code/ui'
import { SessionRowGlyph, statusLabel } from '../components/SessionStatus.tsx'
import { useFoldedShelves } from '../components/TeamFold.tsx'
import { VisibleText, escapeHiddenCharacters } from '../components/VisibleText.tsx'
import { runningHarness } from '../composerChoice.ts'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'
import { needsYouCount } from '../core/needsYou.ts'
import { projectName } from '../projects.tsx'
import { rowStatus, type RowStatus } from '../sessions.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { INITIAL_SESSION_VIEW } from './agentSessionList.ts'
import { agentIndex } from './agentIndex.ts'
import { LEVEL_COPY, unaskedState } from './dispatchLevels.ts'
import { AGENT_SPACE_COPY } from './spaceCopy.ts'
import type { AgentCodeSession } from './workbench.ts'

const LIMIT = 3
const COPY = defineCopy(
  {
    tasks: '活跃任务',
    allWaiting: '全部需要你的任务',
    needs: (n: number) => `${formatNumber(n)} 项需要你`,
    review: '待审批',
    answer: '待回答',
    team: '团队需要你',
    draft: '待交付',
    carry: '待交回',
    all: '查看全部任务',
    last: '上次状态',
  },
  {
    tasks: 'Active tasks',
    allWaiting: 'All that need you',
    needs: (n: number) => plural(n, { one: '{n} needs you', other: '{n} need you' }),
    review: 'Approval',
    answer: 'Question',
    team: 'Team needs you',
    draft: 'Ready to deliver',
    carry: 'Pending return',
    all: 'All tasks',
    last: 'Last known',
  },
)

function activity(item: AgentCodeSession, shell: ShellState, frozen: boolean): { status: RowStatus; word: string } {
  const { task, handoff, group, team } = item
  if (frozen) return { status: { kind: 'frozen' }, word: COPY.last }
  const status = rowStatus(task, { stopping: shell.stopping.has(task.id) })
  if (handoff.status === 'started' && status.kind === 'stopping') return { status, word: statusLabel(status, task.live) }
  if (group === 'running') return { status: { kind: 'running' }, word: AGENT_SPACE_COPY.running }
  const waiting: RowStatus = { kind: 'waiting' }
  if (handoff.status === 'started') {
    const kind = waitKindOf(task, { approval: agentIndex(shell.snapshot).asking.has(task.id) })
    if (kind === 'approval') return { status: waiting, word: COPY.review }
    if (kind === 'question') return { status: waiting, word: COPY.answer }
    if (team) return { status: waiting, word: COPY.team }
  }
  if (handoff.agentDelivery?.state === 'carry') return { status: waiting, word: COPY.carry }
  if (handoff.hasDeliveryDraft) return { status: waiting, word: COPY.draft }
  if (status.kind === 'failed') return { status, word: statusLabel(status, task.live) }
  return { status: waiting, word: AGENT_SPACE_COPY.needsYou }
}

type Props = { shell: ShellState; owner: string; items: readonly AgentCodeSession[]; frozen: boolean; storageKey: string }

export function AgentActiveTasks({ shell, owner, items, frozen, storageKey }: Props) {
  const panel = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const [folded, toggle] = useFoldedShelves(storageKey)
  const expanded = !folded.has(owner)
  const attention = items.filter(item => item.group === 'attention' && !shell.stopping.has(item.task.id)).length
  // Its dispatched tasks as 「需要你」 has them: a team's waiting member counts, not only the lead's row that stands for it.
  const needs =
    needsYouCount(shell.needsYouHere, { agent: owner, space: 'code' })
    + needsYouCount(shell.needsYouHere, { agent: owner, kind: 'dispatch' })
  return (
    <div
      className="agent-live"
      data-own-escape={expanded ? '' : undefined}
      onKeyDown={event => {
        if (event.key !== 'Escape' || !expanded) return
        event.preventDefault()
        event.stopPropagation()
        toggle(owner)
        trigger.current?.focus({ preventScroll: true })
      }}>
      <button
        type="button"
        ref={trigger}
        className="agent-live-toggle"
        aria-expanded={expanded}
        aria-controls={panel}
        onClick={() => toggle(owner)}>
        <Icon icon={expanded ? ChevronDownGlyph : ChevronRightGlyph} size={14} />
        <span>
          {COPY.tasks} {formatNumber(items.length)}
        </span>
        {frozen ? (
          <span>{COPY.last}</span>
        ) : (
          attention > 0 && (
            <span className="agent-live-wait">{attention === items.length || !needs ? COPY.allWaiting : COPY.needs(needs)}</span>
          )
        )}
      </button>
      <div id={panel} hidden={!expanded}>
        {expanded
          && items.slice(0, LIMIT).map(item => {
            const { task } = item
            const { status, word } = activity(item, shell, frozen)
            const workspace = shell.catalog?.workspaces.find(project => project.id === (task.workspaceId ?? 'default'))
            const title = task.title || AGENT_SPACE_COPY.untitled
            const project = workspace && projectName(workspace)
            // The row opens the session, where its stop is; here the word only says how it began.
            const unasked = unaskedState(item.handoff, task)
            return (
              <button
                type="button"
                className="agent-live-task"
                key={task.id}
                data-agent-active-session={task.id}
                data-prefetch-task-id={task.id}
                title={escapeHiddenCharacters([title, project, word, unasked && LEVEL_COPY.unasked].filter(Boolean).join(' · '))}
                onClick={event =>
                  shell.openAgentSession(task.id, event.currentTarget, item.handoff.status === 'started' ? 'request' : 'session')
                }>
                <SessionRowGlyph status={status} mark={runningHarness(shell.catalog ?? undefined, task)?.capabilities.display.mark} />
                <span className="agent-live-body">
                  <span className="agent-live-title">
                    <VisibleText text={title} />
                  </span>
                  <span className="agent-live-detail">
                    {project && workspace.id !== 'default' && (
                      <span>
                        <VisibleText text={project} />
                      </span>
                    )}
                    <span data-state={status.kind}>{word}</span>
                    {unasked && <span data-unasked={frozen ? 'past' : unasked}>{LEVEL_COPY.unasked}</span>}
                  </span>
                </span>
              </button>
            )
          })}
        {items.length > LIMIT && (
          <button
            type="button"
            className="agent-live-all"
            onClick={() => {
              shell.setAgentSessionView(owner, INITIAL_SESSION_VIEW)
              shell.openMyAgent({ id: owner, tab: 'home', work: 'code' })
            }}>
            {COPY.all}
            <Icon icon={ChevronRightGlyph} size={14} />
          </button>
        )}
      </div>
    </div>
  )
}

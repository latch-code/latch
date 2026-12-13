import { useMemo, useRef, useState, type ReactNode } from 'react'
import { escapeSecurityText, type TaskDetail, type WorkProposalSummary } from '@latch-code/protocol'
import { Button, Icon, StatusWord } from '@latch-code/ui'
import { Lightbulb, ListTodo } from 'lucide-react'
import { defineCopy, formatNumber } from '../core/i18n.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { CardSuggestion } from './CardSuggestion.tsx'
import { ProposalReview } from './ProposalReview.tsx'
import { pendingEntries, todoProposals, type ChangeProposal, type TodoProposal } from './proposals.ts'
import { ExternalMark } from './WorkBoardProposalCard.tsx'
import { ProposalRecovery } from './ProposalRecovery.tsx'
import { canStartTeam } from '../teams/model.ts'
import { TeamSplitCard } from '../teams/TeamSplitCard.tsx'

const COPY = defineCopy(
  { single: '提议待办', many: (count: number) => `提议 ${formatNumber(count)} 条待办`, review: '审阅' },
  { single: 'Proposed task', many: (count: number) => `${formatNumber(count)} proposed tasks`, review: 'Review' },
)

/** A proposal this session made, after the turn it came from: what it proposed, and 审阅 or the suggestion's own buttons. */
function TodoRow({ proposal, canDecide, onReview }: { proposal: TodoProposal; canDecide: boolean; onReview: (row: TodoProposal) => void }) {
  const entries = pendingEntries(proposal)
  return (
    <div className="work-board-session-proposal" data-work-proposal={proposal.id}>
      <Icon icon={Lightbulb} size={14} className="work-board-proposal-glyph" />
      <StatusWord tone="neutral" className="work-board-proposal-word">
        {entries.length > 1 ? COPY.many(entries.length) : COPY.single}
      </StatusWord>
      <span className="work-board-session-proposal-title">{escapeSecurityText(proposal.goal ?? entries[0]?.title ?? '')}</span>
      {proposal.external && <ExternalMark />}
      {canDecide && (
        <Button
          size="xs"
          variant="outline"
          onClick={() => {
            onReview(proposal)
          }}>
          {COPY.review}
        </Button>
      )}
    </div>
  )
}

/**
 * What this session proposed for the board and nobody has decided yet, each after the turn it came from: the same
 * proposals the board shows, decided the same way. Undefined while there are none.
 */
export function useSessionBoardProposals(
  shell: ShellState,
  detail: TaskDetail | null,
): ((turns: ReadonlyArray<{ key: string }>) => ReadonlyMap<string, ReactNode>) | undefined {
  const writes = shell.proposalWrites
  const [reviewing, setReviewing] = useState<TodoProposal | null>(null)
  const sessionId = detail?.summary.id
  const workProposals = shell.snapshot.workProposals
  const snapshotItems = shell.snapshot.items
  const own = useMemo(
    () => (sessionId ? (workProposals ?? []).filter(row => row.from.sessionId === sessionId) : []),
    [workProposals, sessionId],
  )
  const accepted = useMemo(
    () => (sessionId ? (snapshotItems ?? []).filter(item => item.from?.sessionId === sessionId) : []),
    [snapshotItems, sessionId],
  )
  const hasUnconfirmed = useMemo(
    () => (sessionId ? [...writes.states.values()].some(state => state.state !== 'refused' && state.sessionId === sessionId) : false),
    [writes.states, sessionId],
  )
  const canDecide = shell.catalog !== undefined && shell.access.scopes.has('run')
  const canTeamSplit =
    detail !== null
    && !shell.board
    && shell.catalog?.features?.teams === true
    && canDecide
    && canStartTeam(detail.summary, shell.snapshot.teams)
  const shellRef = useRef(shell)
  shellRef.current = shell
  return useMemo(() => {
    if (!detail || !sessionId || (!own.length && !accepted.length && !hasUnconfirmed && !reviewing)) return undefined
    const currentShell = shellRef.current
    const row = (proposal: WorkProposalSummary) =>
      proposal.kind === 'change' && proposal.change ? (
        <CardSuggestion
          key={proposal.id}
          proposal={proposal as ChangeProposal}
          shell={currentShell}
          write={writes.states.get(proposal.id)}
          canDecide={canDecide}
          onAccept={item => void writes.accept(item)}
          onDismiss={item => void writes.dismiss(item)}
          onRetry={id => void writes.retry(id)}
          onForget={writes.forget}
        />
      ) : null
    const todos = todoProposals(own)
    return (turns: ReadonlyArray<{ key: string }>) => {
      const keys = new Set(turns.map(turn => turn.key))
      const last = turns.at(-1)?.key ?? ''
      const placed = new Map<string, WorkProposalSummary[]>()
      for (const proposal of own) {
        const key = proposal.from.messageId && keys.has(proposal.from.messageId) ? proposal.from.messageId : last
        placed.set(key, [...(placed.get(key) ?? []), proposal])
      }
      const nodes = new Map<string, ReactNode>()
      for (const [key, rows] of placed)
        nodes.set(
          key,
          <div key={`board-proposals:${key}`} className="work-board-session-proposals">
            {rows.map(proposal => {
              const todo = todos.find(item => item.id === proposal.id)
              if (!todo) return row(proposal)
              if (canTeamSplit && todo.teamSplit === true) {
                return <TeamSplitCard key={todo.id} proposal={todo} detail={detail} writes={writes} shell={currentShell} />
              }
              return <TodoRow key={todo.id} proposal={todo} canDecide={canDecide} onReview={setReviewing} />
            })}
          </div>,
        )
      for (const item of accepted) {
        const key = item.from?.messageId && keys.has(item.from.messageId) ? item.from.messageId : last
        nodes.set(
          key,
          <>
            {nodes.get(key)}
            <div className="work-board-session-proposal" key={item.id}>
              <Button size="xs" variant="ghost" icon={ListTodo} onClick={() => currentShell.openWorkItem(item.id)}>
                {escapeSecurityText(item.title)}
              </Button>
            </div>
          </>,
        )
      }
      if (hasUnconfirmed)
        nodes.set(
          last,
          <>
            {nodes.get(last)}
            <ProposalRecovery
              snapshot={currentShell.snapshot}
              writes={writes}
              sessionId={sessionId}
              onAccepted={ids => {
                if (ids[0]) currentShell.openWorkItem(ids[0])
              }}
            />
          </>,
        )
      if (reviewing?.from.sessionId === sessionId && !currentShell.board)
        nodes.set(
          last,
          <>
            {nodes.get(last)}
            <ProposalReview
              proposal={reviewing}
              writes={writes}
              shell={currentShell}
              team={
                currentShell.catalog?.features?.teams && canDecide && canStartTeam(detail.summary, currentShell.snapshot.teams)
                  ? {
                      lead: detail.summary,
                      catalog: currentShell.catalog,
                      deviceId: currentShell.snapshot.device.id,
                      access: currentShell.access,
                      refresh: currentShell.refresh,
                    }
                  : undefined
              }
              onClose={() => {
                setReviewing(null)
              }}
            />
          </>,
        )
      return nodes
    }
  }, [detail, sessionId, own, accepted, hasUnconfirmed, reviewing, canDecide, canTeamSplit, writes])
}

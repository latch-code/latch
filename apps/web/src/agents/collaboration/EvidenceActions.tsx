import { Bell, BookOpen, MessagesSquare } from 'lucide-react'
import { reviewedReply } from '@latch-code/protocol'
import { Button, Icon } from '@latch-code/ui'
import type { ShellState } from '../../shell/useShellLayout.tsx'
import { VisibleText } from '../../components/VisibleText.tsx'
import { canReviewSessions, EVIDENCE_COPY as C } from './evidence.ts'
import { findAgent } from '../model.ts'
import { personalChat } from '../chat.ts'

/** One row by the composer so the title bar can still accommodate the three views on a small screen. */
export function EvidenceActions({ shell, owner, compact = false }: { shell: ShellState; owner: string; compact?: boolean }) {
  const { snapshot, current, openEvidence } = shell
  const agent = findAgent(snapshot, owner)
  if (!canReviewSessions(snapshot) || !agent || agent.workComputer) return null
  const follows = snapshot.sessionFollows?.filter(f => f.agentId === owner) ?? []
  const unread = follows.flatMap(f => f.notices).toSorted((a, b) => b.at.localeCompare(a.at))
  const recent = unread[0]
  const slot = personalChat(snapshot, owner)
  const last = !compact && current && slot?.state === 'ready' && slot.sessionId === current.summary.id ? reviewedReply(current) : undefined
  const disabled = shell.connection !== 'connected'
  return (
    <div className="collab-access">
      {!compact && recent && (
        <button
          type="button"
          className="collab-updated"
          disabled={disabled}
          onClick={() => openEvidence({ agentId: owner, sessionId: recent.sessionId, noticeId: recent.id })}>
          <Icon icon={Bell} size={14} />
          <strong>{C[recent.kind]}</strong>
          <span>
            <VisibleText text={snapshot.tasks.find(t => t.id === recent.sessionId)?.title ?? C.notice} />
          </span>
        </button>
      )}
      <div className="collab-actions">
        <Button
          variant={compact ? 'outline' : 'ghost'}
          size="sm"
          disabled={disabled}
          icon={BookOpen}
          onClick={() => openEvidence({ agentId: owner })}>
          {compact ? C.manage : C.open}
          {!!unread.length && <span className="collab-unread">{unread.length}</span>}
        </Button>
        {!compact && last && snapshot.catalog?.features?.roomCollaboration && (
          <Button
            variant="outline"
            size="sm"
            icon={MessagesSquare}
            disabled={disabled}
            onClick={() => openEvidence({ agentId: owner, messageId: last.id })}>
            {C.share}
          </Button>
        )}
      </div>
    </div>
  )
}

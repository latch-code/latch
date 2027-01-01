import { useEffect, useMemo, useRef, useState } from 'react'
import { holdsOlder } from '@latch-code/protocol'
import { Button } from '@latch-code/ui'
import { defineCopy } from '../core/i18n.ts'
import { loadHistoryUntil } from '../core/sessionHistory.ts'
import { overviewAgents } from './overviewAgents.ts'
import { SubagentInspector } from './SubagentInspector.tsx'
import type { ShellState } from './useShellLayout.tsx'

const COPY = defineCopy(
  { back: '返回', loading: '正在读取子 Agent 的记录…', unavailable: '找不到这条子 Agent 记录', retry: '重试' },
  { back: 'Back', loading: 'Loading the subagent conversation…', unavailable: 'Subagent conversation unavailable', retry: 'Retry' },
)

/** Reads only the selected member from its parent session, including a member opened from an older approval. */
export function SubagentConversationPanel({ shell, id }: { shell: ShellState; id: string }) {
  const detail = shell.current?.summary.id === shell.selectedId ? shell.current : null
  const sessionId = shell.selectedId
  const { children } = useMemo(
    () => overviewAgents(sessionId ?? '', undefined, detail?.messages ?? [], detail?.approvals ?? []),
    [sessionId, detail?.messages, detail?.approvals],
  )
  const row = children.find(member => member.id === id)
  const hasRow = !!row
  const older = holdsOlder(detail)
  const cursor = detail?.history?.cursor
  const [retry, setRetry] = useState(0)
  const [unavailable, setUnavailable] = useState(false)
  useEffect(() => {
    if (hasRow || !older || !sessionId) return
    let active = true
    setUnavailable(false)
    void loadHistoryUntil(sessionId, id).then(found => {
      if (active && !found) setUnavailable(true)
    })
    return () => {
      active = false
    }
  }, [hasRow, older, cursor, sessionId, id, retry])
  const panel = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (panel.current) {
      panel.current.scrollTop = 0
      const body = panel.current.querySelector<HTMLElement>('.subagent-inspector-body')
      if (body) body.scrollTop = 0
      panel.current.querySelector('button')?.focus({ preventScroll: true })
    }
  }, [id, hasRow])
  const close = () => shell.inspectSubagent(null)
  const back = () => shell.inspectSubagent(row?.parentId ?? null)
  const connected = shell.connection === 'connected'
  return (
    <div className="subagent-reader" ref={panel}>
      {row && detail ? (
        <SubagentInspector
          key={id}
          row={row}
          approvals={detail.approvals}
          connected={connected}
          returnsToPanel={shell.workspacePanelOpen}
          onBack={back}
          onClose={close}
          onInspect={shell.inspectSubagent}
          onReveal={() => {
            if (shell.revealContextRow(detail.summary.id, 'subagent', row.rootId)) shell.leaveSubagentForChat()
          }}
          onReview={approvalId => {
            shell.leaveSubagentForChat()
            shell.selectApproval(approvalId)
          }}
          {...(shell.gate.kind === 'open' && shell.sessionBlock === undefined && !shell.submission.pending
            ? {
                onFollowUp: () => {
                  shell.leaveSubagentForChat()
                  requestAnimationFrame(() => shell.composerRef.current?.focus())
                },
              }
            : {})}
          {...(connected && !detail.summary.personal && shell.access.scopes.has('view') ? { onStop: shell.stopSubagent } : {})}
        />
      ) : (
        <div className="session-overview">
          <section>
            <Button size="xs" variant="ghost" onClick={back}>
              {COPY.back}
            </Button>
            <p role="status">{!unavailable && (!detail || older) ? COPY.loading : COPY.unavailable}</p>
            {unavailable && older && (
              <Button size="xs" variant="outline" onClick={() => setRetry(value => value + 1)}>
                {COPY.retry}
              </Button>
            )}
          </section>
        </div>
      )}
    </div>
  )
}

import { useState } from 'react'
import { createPortal } from 'react-dom'
import { Button, CodeGlyph } from '@latch-code/ui'
import { defineCopy } from '../core/i18n.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { AgentDispatch } from './AgentDispatch.tsx'
import { draftTask } from './directDispatch.ts'

const COPY = defineCopy(
  { start: '派活', hint: '把输入的内容作为任务派给它。核对后直接开始，不用等它回复' },
  { start: 'Start task', hint: 'Give it what you typed as a task. Check the settings and it starts, with no reply to wait for' },
)

/**
 * 派活 beside send in an Agent's own chat: what is typed becomes a task on the person's press, where send keeps it a
 * message. The input keeps its words until the task has started.
 */
export function DispatchEntry({
  shell,
  owner,
  draft,
  attached,
  projectId,
  reason,
  onOpen,
  onStarted,
}: {
  shell: ShellState
  owner: string
  draft: string
  /** The input also holds files or references, which no task takes along. */
  attached: boolean
  /** The project in sight beside the chat. The words' own project goes first. */
  projectId?: string | undefined
  /** Why it cannot start one now. */
  reason?: string | undefined
  /** The form is up, or gone. While it is up its place has to stay: a first task makes the Agent's chat meanwhile. */
  onOpen?: (open: boolean) => void
  /** The task started from exactly these words, for the chat it comes back to. */
  onStarted: (draft: string, sessionId: string) => void
}) {
  const [opened, setOpened] = useState<{ draft: string; attached: boolean }>()
  const show = (next: typeof opened) => {
    setOpened(next)
    onOpen?.(next !== undefined)
  }
  return (
    <>
      <Button
        size="sm"
        variant="ghost"
        className="composer-dispatch"
        icon={CodeGlyph}
        aria-label={COPY.start}
        aria-haspopup="dialog"
        disabled={reason !== undefined}
        tooltip={reason ?? COPY.hint}
        onClick={() => show({ draft, attached })}>
        <span className="composer-dispatch-words">{COPY.start}</span>
      </Button>
      {opened
        && createPortal(
          <AgentDispatch
            shell={shell}
            owner={owner}
            blocked={false}
            task={{ ...draftTask(opened.draft), attached: opened.attached }}
            initialProjectId={projectId}
            onStarted={made => onStarted(opened.draft, made.sourceSessionId)}
            onClose={() => show(undefined)}
          />,
          document.body,
        )}
    </>
  )
}

import { createContext, useContext, useRef, useState } from 'react'
import { Button } from '@latch-code/ui'
import { VisibleText } from '../components/VisibleText.tsx'
import { defineCopy, useLocale } from '../core/i18n.ts'

/**
 * Conversation-level action bridge injected into Generative UI cards across Code sessions, personal Agent chats, and
 * Agent rooms. Read-only / detached surfaces (such as AgentReplyContent, ResultCard, SubagentRow) inherit the default
 * inert value so actions degrade cleanly to copy or disabled state.
 */
export interface GenerativeUiActions {
  /** Active session ID for authorized MCP App calls (`ui-resource` / `ui-call`). */
  sessionId?: string
  /** True when the user can submit or edit prompts in this conversation right now. */
  canWrite: boolean
  /** True when running on this Mac's local desktop shell with restricted widget frame execution. */
  canRunWidgetScripts: boolean
  /** True on local desktop shells built before `widget.html` was added, so the user knows a restart enables scripts. */
  widgetShellNeedsRestart?: boolean
  /** Populates the conversation composer draft for human review before sending. */
  fillPrompt?: (prompt: string) => void
  /** Submits a user-confirmed prompt directly as a normal user turn. */
  sendPrompt?: (prompt: string) => Promise<boolean>
}

const INERT_ACTIONS: GenerativeUiActions = {
  canWrite: false,
  canRunWidgetScripts: false,
}

export const GenerativeUiActionContext = createContext<GenerativeUiActions>(INERT_ACTIONS)

export function useGenerativeUiActions(): GenerativeUiActions {
  return useContext(GenerativeUiActionContext)
}

const COPY = defineCopy(
  {
    confirm: '确认发送以下内容',
    send: '发送',
    fill: '添加到输入框',
    cancel: '取消',
    sent: '已发送',
    added: '已添加到输入框',
    check: '请在输入框处查看发送状态。',
  },
  {
    confirm: 'Review message before sending',
    send: 'Send',
    fill: 'Add to composer',
    cancel: 'Cancel',
    sent: 'Sent',
    added: 'Added to composer',
    check: 'Check the delivery status in the composer.',
  },
)

/** Host receipts and retries stay with the composer, including when the originating card scrolls out of view. */
export function PromptConfirmation({
  prompt,
  dismiss,
  announce,
}: {
  prompt: string
  dismiss: () => void
  announce: (text: string) => void
}) {
  useLocale()
  const { sendPrompt, fillPrompt } = useGenerativeUiActions()
  const inFlight = useRef(false)
  const [sending, setSending] = useState(false)
  const confirm = async () => {
    if (!sendPrompt || inFlight.current) return
    inFlight.current = true
    setSending(true)
    try {
      announce((await sendPrompt(prompt)) ? COPY.sent : COPY.check)
    } catch {
      announce(COPY.check)
    } finally {
      dismiss()
    }
  }
  return (
    <div className="genui-confirm-strip" data-secure="" role="region" aria-label={COPY.confirm} aria-busy={sending}>
      <p className="genui-confirm-title">{COPY.confirm}</p>
      <pre className="genui-confirm-preview">
        <VisibleText text={prompt} />
      </pre>
      <div className="genui-confirm-actions">
        {(sendPrompt || sending) && (
          <Button size="xs" variant="primary" disabled={sending} onClick={() => void confirm()}>
            {COPY.send}
          </Button>
        )}
        {fillPrompt && (
          <Button
            size="xs"
            variant="secondary"
            disabled={sending}
            onClick={() => {
              fillPrompt(prompt)
              dismiss()
              announce(COPY.added)
            }}>
            {COPY.fill}
          </Button>
        )}
        <Button size="xs" variant="ghost" disabled={sending} onClick={dismiss}>
          {COPY.cancel}
        </Button>
      </div>
    </div>
  )
}

import { createContext, useContext } from 'react'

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
  /** True when running on this Mac's local desktop shell with restricted preview script execution. */
  canRunWidgetScripts: boolean
  /** Populates the conversation composer draft for human review before sending. */
  fillPrompt?: (prompt: string) => void
  /** Submits a user-confirmed prompt directly as a normal user turn. */
  sendPrompt?: (prompt: string) => void
}

const INERT_ACTIONS: GenerativeUiActions = {
  canWrite: false,
  canRunWidgetScripts: false,
}

export const GenerativeUiActionContext = createContext<GenerativeUiActions>(INERT_ACTIONS)

export function useGenerativeUiActions(): GenerativeUiActions {
  return useContext(GenerativeUiActionContext)
}

/** A question directed to one other local personal Agent, before or after either Agent has a chat. */
export interface AgentMentionCreate {
  requestId: string
  target: { kind: 'agent'; customAgentId: string }
  text: string
}

export type AgentConsultationMode = 'text-only' | 'own-permissions'

export interface AgentMention {
  id: string
  requestId: string
  /** Absent on a person's delivery from a device (`/agent-deliveries`), which no Agent's chat lists. */
  sourceAgentId?: string
  sourceSessionId?: string
  targetAgentId: string
  targetSessionId?: string
  /** The recipient's recorded input, including before a reply exists. */
  targetMessageId?: string
  /** A pending approval of this exact recipient turn. Recheck it before opening. */
  approval?: { id: string; runId: string }
  initiator: 'person' | 'agent'
  /** Pinned by the Host on agent-initiated exchanges. Older records omit it. */
  consultationMode?: AgentConsultationMode
  text: string
  createdAt: string
  status: 'sending' | 'running' | 'waiting-approval' | 'completed' | 'failed' | 'cancelled' | 'interrupted' | 'unknown'
  /** Read from the addressed turn only; never persisted in the source chat. */
  reply?: { messageId: string; text: string; more?: true }
  /** Ephemeral in-flight progress for active turns (`running` / `waiting-approval`), never persisted. */
  live?: { activity?: string; toolCount?: number; text?: string }
  /** An unconfirmed submission made by the device reading this view. */
  canRetry?: true
  failure?: string
}

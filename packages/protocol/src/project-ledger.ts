export const PROJECT_LEDGER_TEXT_LIMIT = 2400

/** Only the reviewed text crosses the boundary. Source references are restricted to full-access devices. */
export interface ProjectExcerptNote {
  id: string
  text: string
  author: string
  createdAt: string
  sourceAt?: string
  confirmedBy?: string
  workItemId?: string
  source?: { sessionId: string; messageId: string }
}
export type ProjectProposalState = 'open' | 'dismissed' | 'unassigned' | 'assigned' | 'running' | 'pending_verify' | 'completed'
export interface ProjectProposal {
  id: string
  title: string
  text: string
  no?: number
  state: ProjectProposalState
  external: boolean
  author: string
  createdAt: string
  updatedAt?: string
  owner?: string
  sessionId?: string
  result?: string
  failed?: true
  /** Could not check the existing session. This does not authorize a new execution. */
  unavailable?: true
  skillVersion?: number
  source?: { roomId: string; messageId: string }
}
export interface ProjectDecisionRecord {
  id: string
  milestone: number
  workItemId?: string
  choice: string
  decidedAt: number
  source?: { roomId: string; messageId: string }
}
export interface ProjectLedgerView {
  revision: number
  proposals: ProjectProposal[]
  excerpts: ProjectExcerptNote[]
  decisions: ProjectDecisionRecord[]
}
export type ProjectProposalAction = 'accept' | 'dismiss' | 'assign' | 'start-readonly' | 'complete' | 'retry'
export type ProjectLedgerInput = { requestId: string; baseRevision: number; milestone: number } & (
  | { kind: 'excerpt'; sessionId: string; messageId: string; workItemId?: string; text: string }
  | { kind: 'proposal'; roomId: string; messageId: string; title: string; text: string }
  | { kind: 'transition'; proposalId: string; action: ProjectProposalAction; owner?: string; skillVersion?: number }
  | { kind: 'decision'; roomId: string; messageId: string; workItemId?: string }
)
export interface ProjectLedgerReceipt {
  requestId: string
  id: string
  revision: number
}

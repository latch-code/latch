/** Decision-bound review. These snapshots contain identities, never raw private replies or file paths. */
export interface ProjectProofDecision {
  id: string
  milestone: number
  choice: string
  decidedAt: number
  goal: string
  private?: true
}
export interface ProjectProofSource {
  sessionId: string
  runId: string
  replyId: string
  replyHash: string
  turnMessageId: string
  maker: string
  /** A returned batch of this item whose decision is still in the visible opening request. */
  inheritedFrom?: number
  review?: {
    id: string
    sessionId: string
    reviewerId: string
    completedAt: string
    verdictHash: string
  }
}
export interface ProjectProofCriterion {
  id: string
  kind: 'decision' | 'delivery' | 'review'
  patchVersion: number
  decisionChoiceHash: string
  verified: boolean
  sessionId?: string
}
export interface ProjectProofBatch {
  version: number
  projectId: string
  decision: ProjectProofDecision
  decisionChoiceHash: string
  patchHash: string
  sources: ProjectProofSource[]
  criteria: ProjectProofCriterion[]
}
export interface ProjectProofRecord {
  batch: ProjectProofBatch
  /** Only full-access devices may identify the confirming device. */
  byDeviceId?: string
  at: string
  /** Absent on a successful, immutable receipt. */
  reason?: string
}
export interface ProjectProofCheck {
  sessionId: string
  turnMessageId: string
  focus: string
  status: 'needed' | 'running' | 'failed' | 'stale' | 'verified'
  verdict?: string
  reviewer?: string
}
export interface ProjectProof {
  version: number
  decision?: ProjectProofDecision
  batch?: ProjectProofBatch
  checks: ProjectProofCheck[]
  history: ProjectProofRecord[]
  /** Send this unmodified. The Host recomputes it from actual turns, decisions and completed reviews. */
  token?: string
  waitingFor?: 'decision' | 'delivery' | 'revision'
}
export interface ProjectProofAnswer {
  itemId: string
  revision: number
  proof?: ProjectProof
}
export interface ProjectProofConfirmation {
  version: number
  token: string
}

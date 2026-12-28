import type { HandoffReturnScope } from './handoffs.ts'

/** IDs are resolved against the issuing Host's live catalogue, never tool-supplied config entries. */
export interface DispatchProfile {
  harnessId: string
  modelId?: string
  effort?: string
  permission?: 'ask' | 'plan' | 'rule'
}

export interface DispatchPreferences {
  mode: 'smart' | 'always' | 'defaults'
  profile?: DispatchProfile
  worktree?: boolean
  returnScope?: HandoffReturnScope
}

export interface DispatchChoice {
  id: string
  label: string
}

export interface DispatchModel extends DispatchChoice {
  efforts?: DispatchChoice[]
}

export interface DispatchHarness extends DispatchChoice {
  defaultModelLabel?: string
  models: DispatchModel[]
  permissions: Array<{ id: NonNullable<DispatchProfile['permission']>; label: string }>
  efforts?: DispatchChoice[]
}

export interface DispatchCatalog {
  harnesses: DispatchHarness[]
  defaultHarnessId: string
}

export interface DispatchRole {
  id: string
  name: string
  profile: DispatchProfile
  goal?: string
  after?: string[]
}

export interface DispatchTask {
  after?: string[]
  id: string
  project: string
  goal: string
  worktree: boolean
  worktreeSupported: boolean
  returnScope: HandoffReturnScope
  continuation?: true
  /** Host description of an existing session mode that can perform actions without asking. */
  continuationWarning?: string
  team?: string
  roles: DispatchRole[]
}

/** Only the Host can attach a review to a pending question in a private conversation. */
export interface DispatchReview {
  catalog: DispatchCatalog
  tasks: DispatchTask[]
  consultations?: DispatchConsultation[]
  allowAdditions?: true
  canRemember: boolean
}

export interface DispatchSelection {
  tasks: Array<{
    id: string
    worktree: boolean
    returnScope: HandoffReturnScope
    roles: Array<Pick<DispatchRole, 'id' | 'profile' | 'goal'>>
  }>
  excluded?: string[]
  /** Explicit acknowledgement prevents older clients from confirming invisible recipients. */
  consulted?: string[]
  allowAdditions?: true
  remember?: boolean
}

/**
 * `GET /custom-agents/:id/dispatch?projectId=…`: the task card the Agent would show for one task in this project, for the
 * person to press themselves. The task's `goal` is empty: the page holds what they write.
 */
export interface PersonDispatchCard {
  review: DispatchReview
  /** What the card was drawn from. A press that names another one is refused, as a confirmation of a stale card is. */
  basis: string
}

/**
 * `POST /custom-agents/:id/dispatch`: the person's own press on that card. It stands in for the model's proposal and the
 * card's confirmation, never for a check. Answers with the `Handoff`; a retry of the same request answers with the same one.
 * An Agent nobody has talked with gets its chat by it (`PersonalAgentChat` goes from `empty` to `ready`), with no turn run:
 * that is where the result comes back to.
 */
export interface PersonDispatch {
  requestId: string
  projectId: string
  requirements: string
  acceptance?: string
  basis: string
  selection: DispatchSelection
}

export interface DispatchConsultation {
  id: string
  agentId: string
  name: string
  question: string
  mode: 'text-only' | 'own-permissions'
}

/** Private to the originating Agent. The Host projects the original handoff or consultation, never a whole target chat. */
export interface AgentBatchItem {
  id: string
  kind: 'code' | 'consult'
  name: string
  goal: string
  after?: string[]
  status:
    | 'queued'
    | 'waiting'
    | 'starting'
    | 'running'
    | 'waiting-approval'
    | 'returned'
    | 'completed'
    | 'failed'
    | 'cancelled'
    | 'unknown'
    | 'blocked'
    | 'stopping'
  handoffId?: string
  mentionId?: string
  targetSessionId?: string
  summary?: string
  /** Only the completion of this exact turn is redundant when reading its batch. */
  completionEventId?: string
  delivery?: 'pending' | 'sent' | 'carry'
  worktree?: boolean
  mode?: DispatchConsultation['mode']
}
export interface AgentBatch {
  id: string
  sourceAgentId: string
  sourceSessionId: string
  sourceMessageId: string
  createdAt: string
  revision: number
  paused: boolean
  stopping: boolean
  allowAdditions: boolean
  items: AgentBatchItem[]
}
export interface AgentBatchControl {
  requestId: string
  action: 'pause' | 'resume' | 'stop' | 'revoke'
  revision: number
}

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
  canRemember: boolean
}

export interface DispatchSelection {
  tasks: Array<{
    id: string
    worktree: boolean
    returnScope: HandoffReturnScope
    roles: Array<Pick<DispatchRole, 'id' | 'profile' | 'goal'>>
  }>
  remember?: boolean
}

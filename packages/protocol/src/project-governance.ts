/** Project-specific, human-reviewed additions. Personal instructions and memory never enter a project via this route. */
export type ProjectPractice = 'recovery' | 'verification'
export interface ProjectPracticeRecord {
  agentId: string
  version: number
  active?: ProjectPractice
  rehearsal?: {
    practice: ProjectPractice
    at: number
    passed: boolean[]
  }
}

export interface ProjectGovernanceDetail {
  projectId: string
  revision: number
  maxRunning: number
  month: string
  limitUsd?: number
  usedUsd: number
  unpriced: number
  exhausted: boolean
  rework?: { version: number; at: string }
  setup?: { sha256: string; commit: string } | { unavailable: true }
  setupState?: 'enabled' | 'changed'
  practices: ProjectPracticeRecord[]
  /** Settled non-quiet runs and the latest GitHub wake per topic eligible for explicit handover. */
  patrols: ({ id: string; at: string } & (
    | { automationId: string; failed: boolean; github?: never }
    | { github: true; automationId?: never; failed?: never }
  ))[]
}

export type ProjectGovernanceChange =
  | { operation: 'limits'; maxRunning: number; limitUsd?: number }
  | { operation: 'rehearse' | 'adopt'; agentId: string; practice: ProjectPractice }
  | { operation: 'approve-hook'; sha256: string; commit: string }
  | { operation: 'disable-hook' }
  | { operation: 'rollback'; agentId: string }
  | { operation: 'propose'; resultId: string }
export type ProjectGovernanceWrite = ProjectGovernanceChange & { requestId: string; baseRevision: number }

import type { AgentRoomPlan, AgentRoomQuestionControl } from './agent-rooms.ts'

/** Enough to identify the original write after a tab reload. Never carries a prompt, excerpt, or a replayable command. */
export type CollaborationTarget =
  | { kind: 'follow' }
  | { kind: 'post'; roomId: string; mode: AgentRoomPlan['mode']; replyToId?: string }
  | { kind: AgentRoomQuestionControl['action']; roomId: string; messageId: string }
  | { kind: 'task'; roomId: string; messageId: string }
  | { kind: 'review'; itemId: string }
  | { kind: 'rework'; itemId: string }
  | { kind: 'proofReview'; itemId: string }

export type CollaborationCheck = CollaborationTarget & { requestId: string }

export interface CollaborationReceipt {
  requestId: string
  kind: CollaborationTarget['kind']
  /** False also covers an expired receipt, a removed record, or a write still in progress. */
  recorded: boolean
}

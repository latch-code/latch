import type { FileMention } from './file-refs.ts'
import type { Message, TaskMode } from './sessions.ts'
import type { ModelRef } from './settings.ts'

/** What one handoff may carry. Text is counted in UTF-8 bytes by the Host. */
export const HANDOFF_LIMITS = {
  materials: 32,
  /** All `text` materials together, and the text of the `message` materials the Host copies in. */
  materialBytes: 64 * 1024,
  requirementsBytes: 8 * 1024,
  acceptanceChars: 600,
  decisions: 16,
  decisionChars: 1000,
  summaryChars: 16_000,
  evidence: 32,
} as const

/** A candidate still needs a Host delivery receipt for this source session. Referenced human input may also be marked other. */
export function candidateResultRequestId(message: Message | undefined): string | undefined {
  return message?.role === 'user' && message.personalChatInput === 'other' && !message.steered && !message.imported && !message.queuedAt
    ? message.requestId
    : undefined
}

/** SHA-256 of the UTF-8 text of a message, or of a file's bytes, in lowercase hex: the version the handoff names. */
export type HandoffHash = string

/** One thing chosen in the source session, carried into the target's first message as it is. */
export type HandoffMaterial =
  /** Paragraphs the person picked out of the source session, verbatim. */
  | { kind: 'text'; text: string }
  /** One whole message of the source session, fixed at this version. */
  | { kind: 'message'; messageId: string; hash: HandoffHash }
  /** A file in one of the source session's folders, fixed at this version; it reaches the target as a file reference. */
  | { kind: 'file'; file: FileMention; hash: HandoffHash }

/** What the target may hand back: nothing, a summary, or a summary with evidence from the target session. */
export type HandoffReturnScope = 'none' | 'summary' | 'summary-and-evidence'
/** The language of the target's first message, which the Host writes from a fixed template. */
export type HandoffLocale = 'zh-CN' | 'en'

export interface HandoffTarget {
  kind: 'new-session' | 'session'
  /** `session`: the existing session that receives the first message. */
  sessionId?: string
  /** `new-session`: the same choices as `POST /tasks`. */
  projectId?: string
  harnessId?: string
  mode?: TaskMode
  model?: ModelRef
  /** Start in a new Git worktree of the project's only folder. */
  worktree?: true
}

/**
 * `start-unknown`: a start without an answer; it may have made a session. `start-failed`: it definitely did not start.
 * `withdrawn`: given up before a target existed. `closed`: given up after the target started, which stays as it is.
 */
export type HandoffStatus = 'starting' | 'started' | 'start-unknown' | 'start-failed' | 'returned' | 'withdrawn' | 'closed'

export type HandoffEvidence =
  | { kind: 'file'; file: FileMention; hash: HandoffHash }
  | { kind: 'message'; messageId: string; hash: HandoffHash }
  /** Kept on record, but the reader of this view may not read it; nothing about it is said. */
  | { kind: 'withheld' }

export function handoffAcceptanceLine(locale: HandoffLocale, criteria: string) {
  return locale === 'en' ? `Agreed acceptance (Done means): ${criteria}` : `约定验收标准：${criteria}`
}

export interface HandoffResult {
  /** Only Host-written returns have the fixed status / optional criteria / facts header and a blank line before the reply. */
  byHost?: true
  /** Absent with `summaryWithheld`: the reader may not read the target session. */
  summary?: string
  summaryWithheld?: true
  evidence: HandoffEvidence[]
  at: string
  requestId: string
}

/** A handoff as one reader sees it: fields of a session this reader may not read are left out. */
export interface Handoff {
  workItemId?: string
  id: string
  requestId: string
  sourceSessionId: string
  target: HandoffTarget
  targetSessionId?: string
  /** Absent when the reader may not read the source session. */
  materials?: HandoffMaterial[]
  requirements?: string
  /** Optional explicit Done-means / verification contract agreed for the target session. */
  acceptance?: string
  decisions?: string[]
  returnScope: HandoffReturnScope
  /**
   * An Agent started the target with `start_code_session`: when the target settles, the Host returns the result itself
   * and the Agent gets it in the chat that dispatched it. A person may still return it first.
   */
  autoReturn?: true
  /**
   * An Agent's dispatch that started under its saved dispatch level, with no review card shown first. Only for a reader
   * of the source session.
   */
  unasked?: true
  /**
   * The person pressed 派活 for the Agent themselves: no model proposed it and no turn of the chat holds it. The task and
   * its result are the Agent's all the same. Only for a reader of the source session.
   */
  direct?: true
  locale: HandoffLocale
  status: HandoffStatus
  /** One of the two sessions was deleted: only IDs and state are kept. */
  contentRemoved?: true
  /** With `start-failed`, why; with `start-unknown`, why the last retry was refused. */
  failure?: { code: string; message: string }
  result?: HandoffResult
  /**
   * The commit message and pull request the dispatching Agent drafted (`draft_delivery`), for a reader of the target's
   * content only. Text: nothing was committed, pushed or opened; a person's press sends it through the Git routes.
   */
  deliveryDraft?: HandoffDeliveryDraft
  createdAt: string
  updatedAt: string
}

export interface HandoffDeliveryDraft {
  commitMessage: string
  /** One line. */
  prTitle: string
  prBody: string
  /** SHA-256 of the canonical text: a newer draft has another. */
  hash: string
  at: string
}

/** `POST /handoffs`. */
export interface HandoffCreate {
  requestId: string
  sourceSessionId: string
  target: HandoffTarget
  materials: HandoffMaterial[]
  requirements: string
  acceptance?: string
  decisions: string[]
  returnScope: HandoffReturnScope
  /** Default `zh-CN`. */
  locale?: HandoffLocale
}

/** `POST /handoffs/:id/return`. Evidence comes from the target session. */
export interface HandoffReturn {
  requestId: string
  summary: string
  evidence: Array<{ kind: 'file'; file: FileMention; hash: HandoffHash } | { kind: 'message'; messageId: string; hash: HandoffHash }>
}

/** `POST /handoffs/:id/withdraw`. */
export interface HandoffWithdraw {
  requestId: string
}

export interface HandoffList {
  handoffs: Handoff[]
}

/**
 * Where handing a returned result to the Agent that dispatched it stands. `waiting`: it goes to the Agent's chat as a turn
 * of its own once the chat is free; `carry`: no turn may run for it now, so it goes with the person's next message in
 * that chat; `sent` and `carried`: the Agent has it; `dropped`: it was not handed on and never will be.
 */
export type HandoffAgentDeliveryState = 'waiting' | 'carry' | 'sent' | 'carried' | 'dropped'
/**
 * Why a result is held for the person's next message or dropped. `stale`: the chat stayed busy for a day; `hourly-limit`:
 * the chat already took its results' share of turns this hour; `unattended`: the unattended ceiling, the device or the
 * mode does not let a turn nobody pressed run there; `refused`: the chat refused the turn; `gone`: the Agent or its chat
 * is no more, or it now works on another computer.
 */
export type HandoffAgentDeliveryReason = 'stale' | 'hourly-limit' | 'unattended' | 'refused' | 'gone'
export interface HandoffAgentDelivery {
  state: HandoffAgentDeliveryState
  /** Present for `carry` and `dropped` when the Host recorded why. */
  reason?: HandoffAgentDeliveryReason
  /** When it entered this state. */
  since: string
}

/** What the snapshot carries for handoffs of sessions the reader can see. */
export interface HandoffSummary {
  workItemId?: string
  id: string
  sourceSessionId: string
  targetSessionId?: string
  status: HandoffStatus
  returnScope: HandoffReturnScope
  /** The visible source's Agent dispatched this session, even when no result was requested. */
  readonly agentDispatched?: true
  /** As `Handoff.autoReturn`: nobody needs to return this one by hand. */
  autoReturn?: true
  /** As `Handoff.unasked`: the visible source's Agent started it without a review card. */
  unasked?: true
  /** As `Handoff.direct`: the person started it for the visible source's Agent. */
  direct?: true
  /** Present only when the reader may see the target session and the dispatching Agent drafted a delivery for it. */
  hasDeliveryDraft?: true
  /** For a Code session an Agent dispatched, once its result is back: whether the Agent has it yet. */
  agentDelivery?: HandoffAgentDelivery
  /** Only when both ends are visible and the Host delivered a separate automatic input, never with a person's own message. */
  resultTurnRequestId?: string
  updatedAt: string
}

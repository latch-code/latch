import type { CodeSessionInspectPart } from './project-sessions.ts'

/** A person must confirm the exact sessions. Project membership alone is never a subscription. */
export const SESSION_FOLLOW_LIMITS = { perDevice: 32, sources: 16 } as const
export const SESSION_FOLLOW_EVENTS = ['result', 'attention', 'both'] as const
export const SESSION_FOLLOW_DURATIONS = ['once', 'task', 'manual'] as const
export type SessionFollowEvent = (typeof SESSION_FOLLOW_EVENTS)[number]
export type SessionFollowDuration = (typeof SESSION_FOLLOW_DURATIONS)[number]

/** A read-only alert. No transcript, approval grant, prompt or execution request travels with it. */
export interface SessionFollowNotice {
  id: string
  at: string
  runId: string
  sessionId: string
  kind: 'result' | 'attention'
}

export interface SessionFollow {
  id: string
  agentId: string
  projectId: string
  itemId?: string
  sessionIds: string[]
  events: SessionFollowEvent
  duration: SessionFollowDuration
  createdAt: string
  /** A one-off notice waits for acknowledgement after the follow has ended. */
  finished?: true
  notices: SessionFollowNotice[]
}

export interface SessionSourceVersion {
  sessionId: string
  updatedAt: string
  runId?: string
}

export interface AgentInspectionInput extends SessionSourceVersion {
  agentId: string
  projectId: string
  part: CodeSessionInspectPart
}

export type SessionFollowChange = { requestId: string } & (
  | {
      op: 'start'
      agentId: string
      projectId: string
      itemId?: string
      sources: SessionSourceVersion[]
      events: SessionFollowEvent
      duration: SessionFollowDuration
    }
  | { op: 'stop'; id: string }
  | { op: 'ack'; id: string; noticeId: string }
)

export interface SessionFollowReceipt {
  requestId: string
  id: string
}

/** This chip is just an instruction to use the existing read-only tool. Its display name never grants access. */
const sourcePattern =
  /\[inspect_code_session sessionId=([A-Za-z0-9][\w.:+-]{0,255}) part=(summary|changes|recent_turns) project=([A-Za-z0-9][\w.-]{0,127}) at=([0-9T.Z:+-]{16,40})(?: run=([A-Za-z0-9][\w.:+-]{0,255}))? title="([^\p{Cc}\p{Cf}"[\]@`]{1,84})"\]/gu
export function sessionSourceTokens(text: string) {
  const sources: Array<{
    sessionId: string
    projectId: string
    updatedAt: string
    runId?: string
    part: CodeSessionInspectPart
    title: string
    start: number
    end: number
  }> = []
  if (!text.includes('[inspect_code_session ')) return sources
  for (const match of text.matchAll(sourcePattern)) {
    const part = match[2]
    if ((part !== 'summary' && part !== 'changes' && part !== 'recent_turns') || !Number.isFinite(Date.parse(match[4]))) continue
    sources.push({
      sessionId: match[1],
      part,
      projectId: match[3],
      updatedAt: match[4],
      ...(match[5] ? { runId: match[5] } : {}),
      title: match[6],
      start: match.index,
      end: match.index + match[0].length,
    })
  }
  return sources
}

export function sessionSourceMarker(
  input: Pick<AgentInspectionInput, 'sessionId' | 'projectId' | 'part' | 'updatedAt' | 'runId'>,
  title: string,
) {
  const label =
    Array.from(
      title
        .replace(/[\p{Cc}\p{Cf}"[\]@`]/gu, ' ')
        .replace(/\s+/gu, ' ')
        .trim(),
    )
      .slice(0, 80)
      .join('') || 'Code'
  const text =
    '[inspect_code_session sessionId='
    + input.sessionId
    + ' part='
    + input.part
    + ' project='
    + input.projectId
    + ' at='
    + input.updatedAt
    + (input.runId ? ' run=' + input.runId : '')
    + ' title="'
    + label
    + '"]'
  return sessionSourceTokens(text).length === 1 ? text : undefined
}

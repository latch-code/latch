import type { ChangeScope } from './changes.ts'
import type { Message } from './sessions.ts'

export const SIDE_QUESTION_EXCERPT_CHARS = 8_000
export const SIDE_QUESTION_CHARS = 4_000

/** The exact selected range in the source's canonical text, measured in UTF-16 code units. */
interface SideQuestionRange {
  start: number
  end: number
  text: string
}

export type SideQuestionAnchor =
  | { kind: 'session'; messageId?: string }
  | ({ kind: 'message'; messageId: string } & SideQuestionRange)
  | ({ kind: 'tool'; messageId: string; format?: 'terminal' } & SideQuestionRange)
  | ({ kind: 'tool-diff'; messageId: string; diffIndex: number; side: 'old' | 'new' } & SideQuestionRange)
  | ({ kind: 'diff'; scope: ChangeScope; turnId?: string; root: string; path: string; revision: string; hunk: number } & SideQuestionRange)

export interface SideQuestionTarget {
  id: string
  name: string
}

export interface SideQuestionCreate {
  requestId: string
  targetAgentId: string
  question: string
  anchor: SideQuestionAnchor
}

/** Visible only to the device that asked, while it can still read private Agent data and the Code session. */
export interface SideQuestion {
  id: string
  requestId: string
  anchor: SideQuestionAnchor
  target: SideQuestionTarget
  question: string
  createdAt: string
  status: 'running' | 'completed' | 'failed' | 'interrupted'
  answer?: string
  failure?: string
}

export interface SideQuestionList {
  questions: SideQuestion[]
  targets: SideQuestionTarget[]
  /** On paginated reads, the last returned question's ID. Targets are included on the first page. */
  next?: string
}

const LEGACY_REJECTED = 'APPROVAL_REJECTED:'

/** Terminal output preserves the last write of a line, matching what the person can select. */
export function terminalLastWrite(text: string): string {
  if (!text.includes('\r')) return text
  return text
    .split('\n')
    .map(line => {
      const body = line.endsWith('\r') ? line.slice(0, -1) : line
      return body.slice(body.lastIndexOf('\r') + 1)
    })
    .join('\n')
}

/** CSI, OSC and other escape sequences recognized by the terminal renderer. */
export function terminalEscapePattern(): RegExp {
  // eslint-disable-next-line no-control-regex
  return /\u001b\[([0-?]*)([ -/]*)([@-~])|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|\u001b[ -/]*[0-~]?|\u009b[0-?]*[ -/]*[@-~]/gu
}

export function stripTerminalEscapes(text: string): string {
  return terminalLastWrite(text).replace(terminalEscapePattern(), '')
}

/** The runtime's codes are part of the stored output but absent from the rendered text. */
export const withoutToolOutputCode = (text: string) => text.replace(/(^|\n\n)TOOL_[A-Z_]+:[^\S\n]*/gu, '$1')

export function legacyToolRejection(message: Pick<Message, 'state' | 'tool' | 'text'>): boolean {
  return (
    message.state === 'failed' && message.tool?.decision === undefined && (message.tool?.output ?? message.text).startsWith(LEGACY_REJECTED)
  )
}

function reportedToolOutput({ text, tool }: Pick<Message, 'text' | 'tool'>): string | undefined {
  if (tool?.output !== undefined) return tool.output
  if (
    text === tool?.input
    || text === tool?.title
    || (tool?.title !== undefined && tool.input !== undefined && text === `${tool.title} · ${tool.input}`)
  )
    return undefined
  return text
}

/** The text in settled tool rows before applying terminal presentation or highlighting. */
export function displayToolOutput(message: Pick<Message, 'state' | 'text' | 'tool'>): string {
  const output = reportedToolOutput(message) ?? ''
  return withoutToolOutputCode(legacyToolRejection(message) ? output.slice(LEGACY_REJECTED.length).trimStart() : output)
}

/** The output of an allowed tool anchor. Terminal mode follows visible text across color codes and carriage returns. */
export function sideQuestionToolOutput(message: Pick<Message, 'state' | 'text' | 'tool'>, format?: 'terminal'): string | undefined {
  if (message.state === 'queued' || message.state === 'awaiting-approval') return undefined
  const output = message.state === 'running' ? message.tool?.output : reportedToolOutput(message)
  return output !== undefined && format === 'terminal'
    ? stripTerminalEscapes(message.state === 'running' ? output : displayToolOutput(message))
    : output
}

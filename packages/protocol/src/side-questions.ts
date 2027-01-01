import type { ChangeScope } from './changes.ts'
import type { Message } from './sessions.ts'

export const SIDE_QUESTION_EXCERPT_CHARS = 8_000
export const SIDE_QUESTION_CHARS = 4_000
/** Rendered quote, including its heading and prefixes, leaves room for the person's question in an ordinary prompt. */
export const CODE_CONTEXT_CHARS = 11_000
export const CODE_CONTEXT_HEADINGS = { zh: '来自 Code 的引用（仅供参考）：', en: 'Quoted Code context (reference only):' } as const

/** Everything from the first standalone heading onward is outside material, even if the person edits the quotation. */
export function codeContextStart(prompt: string): number | undefined {
  for (const line of prompt.matchAll(/[^\r\n\u0085\u2028\u2029]+/gu)) {
    const heading = line[0].trim()
    if (heading === CODE_CONTEXT_HEADINGS.zh || heading === CODE_CONTEXT_HEADINGS.en) return line.index
  }
  return undefined
}

/** Quotes each line so the excerpt cannot introduce another heading or appear as the person's own words. */
export function codeContextQuote(text: string, language: keyof typeof CODE_CONTEXT_HEADINGS): string {
  const quote = [
    CODE_CONTEXT_HEADINGS[language],
    ...text
      .replace(/\r\n|[\r\u0085\u2028\u2029]/gu, '\n')
      .split('\n')
      .map(line => (line ? `> ${line}` : '>')),
  ].join('\n')
  if (quote.length <= CODE_CONTEXT_CHARS) return quote
  const omitted = language === 'zh' ? '\n> …（引用过长，其余已省略。）' : '\n> … (The rest of the quote was omitted.)'
  const end = CODE_CONTEXT_CHARS - omitted.length
  const last = quote.charCodeAt(end - 1)
  const safeEnd = last >= 0xd800 && last <= 0xdbff ? end - 1 : end
  return quote.slice(0, safeEnd) + omitted
}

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
export const withoutToolOutputCode = (text: string) => text.replace(/(^|\n\n)(?:TOOL_[A-Z_]+|QUESTION_CLOSED):[^\S\n]*/gu, '$1')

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

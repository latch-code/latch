/** Ranges use UTF-16 offsets in the original draft, as CodeMirror does. */
export interface TerminalExcerpt {
  from: number
  to: number
  label: string
  notes: string
  body: string
}

export type TerminalSpanKind = 'user' | 'cwd' | 'sigil' | 'addr' | 'redacted'

export interface TerminalLineSpan {
  from: number
  to: number
  kind: TerminalSpanKind
}

export type TerminalLineTone = 'normal' | 'stack' | 'error'

const heading =
  /^((?:(?:SSH · )?[\p{L}\p{N}][^\n`]{0,79}? · )?(?:终端 [\d,]+(?: · 最近报错)?|Terminal [\d,]+(?: · Latest error)?))(（较早的输出未包含）| \(earlier output omitted\))?$/u
const opening = /^ {0,3}(`{3,}|~{3,})(.*)$/u
const closing = /^ {0,3}(`{3,}|~{3,})[ \t]*$/u

const STACK_FRAME_RE = /^[ \t]+(?:at\s|File ")/u
const ERROR_HEADER_RE =
  /^(?:(?:[\w.]+(?:Error|Exception)|exception|error(?:\[[^\]]+\]| TS\d+)?|fatal(?: error)?|panic|错误|异常)[:：]|\[error\]|Traceback \(most recent call last\):|(?:npm (?:error|ERR!)|ERR_PNPM_[A-Z_]+|FAIL(?:ED)?)\s|(?:bash|zsh|sh): .*(?:not found|denied|such file))/iu
const SSH_PROMPT_RE = /^([\w.-]+@[\w.-]+)(:)([^\s$#%]+)([#$])(?=\s|$)/u
const LOCAL_PROMPT_RE = /^(~[^\s$#%]*|\.\/[^\s$#%]*)(\s+[$#%])(?=\s|$)/u
const INLINE_TOKEN_RE = /(https?:\/\/(?:\[[0-9a-fA-F:.%]+\]|[^\s"'<>()[\],;])+)|(\[已隐藏\]|\[redacted\])/gu

/** Classifies a terminal output line so only actual stack frames dim and error headers take diagnostic red. */
export function classifyTerminalLine(line: string): TerminalLineTone {
  if (STACK_FRAME_RE.test(line)) return 'stack'
  if (ERROR_HEADER_RE.test(line.trimStart())) return 'error'
  return 'normal'
}

/**
 * Extracts non-overlapping semantic token spans (shell prompt user@host, working path, URLs, and redaction markers)
 * within a normal terminal line for pure visual highlighting in both the CodeMirror composer and sent user bubbles.
 */
export function terminalLineSpans(line: string): TerminalLineSpan[] {
  if (!line || classifyTerminalLine(line) !== 'normal') return []
  const spans: TerminalLineSpan[] = []
  let scanFrom = 0
  const sshPrompt = SSH_PROMPT_RE.exec(line)
  if (sshPrompt) {
    const userEnd = sshPrompt[1]!.length
    const colonEnd = userEnd + sshPrompt[2]!.length
    const cwdEnd = colonEnd + sshPrompt[3]!.length
    const sigilEnd = cwdEnd + sshPrompt[4]!.length
    spans.push(
      { from: 0, to: userEnd, kind: 'user' },
      { from: userEnd, to: colonEnd, kind: 'sigil' },
      { from: colonEnd, to: cwdEnd, kind: 'cwd' },
      { from: cwdEnd, to: sigilEnd, kind: 'sigil' },
    )
    scanFrom = sigilEnd
  } else {
    const localPrompt = LOCAL_PROMPT_RE.exec(line)
    if (localPrompt) {
      const cwdEnd = localPrompt[1]!.length
      const sigilEnd = cwdEnd + localPrompt[2]!.length
      spans.push({ from: 0, to: cwdEnd, kind: 'cwd' }, { from: cwdEnd, to: sigilEnd, kind: 'sigil' })
      scanFrom = sigilEnd
    }
  }
  INLINE_TOKEN_RE.lastIndex = scanFrom
  for (let match = INLINE_TOKEN_RE.exec(line); match !== null; match = INLINE_TOKEN_RE.exec(line)) {
    const token = match[0]!
    const from = match.index
    if (match[2]) {
      spans.push({ from, to: from + token.length, kind: 'redacted' })
      continue
    }
    let to = from + token.length
    while (to > from && /[.,;:!?]/u.test(line.charAt(to - 1))) to--
    if (to > 'https://'.length + from) spans.push({ from, to, kind: 'addr' })
  }
  return spans
}

/** Recognize the terminal's complete excerpts, leaving ordinary code examples and incomplete edits as typed. */
export function terminalExcerpts(text: string): TerminalExcerpt[] {
  if (!text.includes('终端 ') && !text.includes('Terminal ')) return []
  const result: TerminalExcerpt[] = []
  const lines = text.split('\n')
  let fence = ''
  let candidate: { from: number; bodyFrom: number; label: string; notes: string } | undefined
  let offset = 0
  for (const [index, line] of lines.entries()) {
    if (fence) {
      if (closing.exec(line)?.[1]?.startsWith(fence)) {
        if (candidate && line === fence && offset > candidate.bodyFrom) {
          const { from, label, notes, bodyFrom } = candidate
          const body = text.slice(bodyFrom, offset - 1)
          // draftText chooses a fence longer than any run in the output. An unfinished edit may otherwise
          // borrow the closing fence of a later code example and turn the whole example into terminal output.
          if (body.trim() && !body.includes(fence)) result.push({ from, to: offset + line.length, label, notes, body })
        }
        candidate = undefined
        fence = ''
      }
    } else {
      const match = opening.exec(line)
      if (match && !(match[1]![0] === '`' && match[2]!.includes('`'))) {
        fence = match[1]!
        const previous = lines[index - 1] ?? ''
        const title = line === fence + 'text' && fence[0] === '`' && heading.exec(previous)
        if (title)
          candidate = { from: offset - previous.length - 1, bodyFrom: offset + line.length + 1, label: title[1]!, notes: title[2] ?? '' }
      }
    }
    offset += line.length + 1
  }
  return result
}

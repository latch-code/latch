interface TextPart {
  kind: 'text' | 'code'
  text: string
  /** UTF-16 offset in the original message. */
  from: number
}

/** A line of at least three backticks opens a fence. Only a line of at least as many backticks closes it. */
export function fencedParts(text: string): TextPart[] {
  if (!text.includes('```')) return [{ kind: 'text', text, from: 0 }]
  const lines = text.split('\n')
  let offset = 0
  const starts = lines.map(line => {
    const from = offset
    offset += line.length + 1
    return from
  })
  // Precompute the widest closing-only backtick run at or after each line so unclosed fences skip in O(1),
  // keeping total work strictly O(N) even on thousands of unclosed fence lines.
  const closingLen = lines.map(line => {
    const end = line.trimEnd()
    return end.length >= 3 && /^`+$/u.test(end) ? end.length : 0
  })
  const maxClosingFrom = new Array<number>(lines.length + 1).fill(0)
  for (let i = lines.length - 1; i >= 0; i--) maxClosingFrom[i] = Math.max(closingLen[i]!, maxClosingFrom[i + 1]!)
  const parts: TextPart[] = []
  let plainStart = 0
  for (let index = 0; index < lines.length; index++) {
    const fence = /^(`{3,})[^`]*$/u.exec(lines[index]!)?.[1]
    if (!fence || maxClosingFrom[index + 1]! < fence.length) continue
    let close = index + 1
    while (close < lines.length && closingLen[close]! < fence.length) close++
    if (close === lines.length) continue
    if (plainStart < index) parts.push({ kind: 'text', text: lines.slice(plainStart, index).join('\n'), from: starts[plainStart]! })
    parts.push({ kind: 'code', text: lines.slice(index + 1, close).join('\n'), from: starts[index + 1]! })
    plainStart = close + 1
    index = close
  }
  if (plainStart < lines.length) parts.push({ kind: 'text', text: lines.slice(plainStart).join('\n'), from: starts[plainStart]! })
  return parts
}

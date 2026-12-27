// Only unambiguous text can skip the Markdown parser. Exclude internal ASCII dots (GFM
// autolinks), entities, indentation, inline markers and trailing hard line breaks.
const PLAIN_LINE = /^(\p{L}[\p{L}\p{M}\p{N} ,!?;:'"()，。！？；：、…“”‘’（）—-]*\.?)\n*$/u
const HEADINGS = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'] as const

function plainLine(source: string) {
  const text = PLAIN_LINE.exec(source)?.[1]
  return text && !text.endsWith(' ') ? text : undefined
}

function nonTrailingLines(source: string) {
  const lines = source.split('\n')
  while (lines.at(-1) === '') lines.pop()
  return lines
}

// A complete rectangular table with outer pipes, no alignments and only literal cells.
// Ragged rows, partial rows, escaped pipes and formatted cells need GFM's own tokenizer.
function plainTable(source: string) {
  if (/[^\S \n]/u.test(source)) return undefined
  const lines = nonTrailingLines(source)
  if (lines.length < 3) return undefined
  const rows: string[][] = []
  for (const [index, line] of lines.entries()) {
    if (!line.startsWith('|') || !line.endsWith('|')) return undefined
    const cells = line
      .slice(1, -1)
      .split('|')
      .map(cell => cell.trim())
    if (index && cells.length !== rows[0].length) return undefined
    if (index === 1) {
      if (!cells.every(value => /^-{3,}$/u.test(value))) return undefined
    } else {
      if (!cells.every(value => plainLine(value) || /^-?\d+(?:\.\d+)?%?$/u.test(value))) return undefined
      rows.push(cells)
    }
  }
  return { type: 'table' as const, rows }
}

export function plainBlock(source: string) {
  if (source.startsWith('|')) return plainTable(source)
  const heading = /^(#{1,6}) /u.exec(source)
  if (heading) {
    const tag = HEADINGS[heading[1].length - 1]
    const text = plainLine(source.slice(heading[0].length))
    return text ? { type: 'heading' as const, tag, text } : undefined
  }
  if (/^[-+*] /u.test(source)) {
    const bullet = source.slice(0, 2)
    const items: string[] = []
    for (const line of nonTrailingLines(source)) {
      const text = line.startsWith(bullet) && plainLine(line.slice(2))
      if (!text) return undefined
      items.push(text)
    }
    return { type: 'list' as const, items }
  }
  const text = plainLine(source)
  return text ? { type: 'paragraph' as const, text } : undefined
}

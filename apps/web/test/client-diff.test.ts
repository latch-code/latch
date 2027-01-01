import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import { forAll, gen } from '@latch-code/testkit/property'
import { compactLines, diffCounts, diffLines, openedGap, previousState, splitLines, wordHighlights, wordRanges } from '../src/diff.ts'

const numbered = (count: number, change?: (index: number) => string | undefined) =>
  Array.from({ length: count }, (_, index) => change?.(index + 1) ?? `line ${index + 1}`).join('\n') + '\n'

describe('line diff', () => {
  it('splits on newlines without inventing a trailing empty line', () => {
    expect(splitLines('')).toEqual([])
    expect(splitLines('a\nb\n')).toEqual(['a', 'b'])
    expect(splitLines('a\r\nb')).toEqual(['a', 'b'])
  })

  it('reports no hunks for identical text', () => {
    expect(diffLines('same\n', 'same\n')).toEqual({ added: 0, removed: 0, hunks: [], gaps: [] })
  })

  it('shows a missing old text as unknown previous content, never as proof of a new file', () => {
    const diff = diffLines(undefined, 'one\ntwo\n')
    expect(diff).toMatchObject({ added: 2, removed: 0 })
    expect(diff).not.toHaveProperty('created')
    expect(diff.hunks).toEqual([
      {
        oldStart: 0,
        oldLines: 0,
        newStart: 1,
        newLines: 2,
        lines: [
          { kind: 'add', text: 'one', newLine: 1 },
          { kind: 'add', text: 'two', newLine: 2 },
        ],
      },
    ])
  })

  it.each([
    [undefined, 'new\r\nfile\r\n'],
    ['before\n', ''],
    ['keep\na\nb\na\nc\nend', 'keep\nb\na\nb\nend'],
    [numbered(1100), numbered(1100, n => (n === 1 || n === 1100 ? 'changed' : undefined))],
  ])('counts the same changed lines before and after opening the diff', (oldText, newText) => {
    const diff = { path: 'example.ts', oldText, newText: newText! }
    const { added, removed } = diffLines(diff.oldText, diff.newText)
    expect(diffCounts(diff)).toEqual({ added, removed })
  })

  it('calls a file new only when the producer reported it missing', () => {
    expect(previousState({ previous: 'none' })).toBe('none')
    expect(previousState({ previous: 'none', oldText: '' })).toBe('none')
    expect(previousState({ previous: 'unavailable' })).toBe('unavailable')
    expect(previousState({ previous: 'text', oldText: 'a' })).toBe('text')
    expect(previousState({ oldText: 'a' })).toBe('text')
    // Older data and agents that leave it out say nothing about the file.
    expect(previousState({})).toBe('unknown')
    // Contradictory reports never become a new file: shown text wins, and claimed text that is missing is unknown.
    expect(previousState({ previous: 'none', oldText: 'a' })).toBe('text')
    expect(previousState({ previous: 'unavailable', oldText: 'a' })).toBe('text')
    expect(previousState({ previous: 'text' })).toBe('unknown')
  })

  it('shows a middle edit with three lines of numbered context', () => {
    const diff = diffLines(
      numbered(20),
      numbered(20, index => (index === 10 ? 'changed 10' : undefined)),
    )
    expect(diff.added).toBe(1)
    expect(diff.removed).toBe(1)
    expect(diff.hunks).toHaveLength(1)
    const [hunk] = diff.hunks
    expect(hunk).toMatchObject({ oldStart: 7, oldLines: 7, newStart: 7, newLines: 7 })
    expect(hunk!.lines.map(line => `${line.kind}:${line.text}`)).toEqual([
      'context:line 7',
      'context:line 8',
      'context:line 9',
      'remove:line 10',
      'add:changed 10',
      'context:line 11',
      'context:line 12',
      'context:line 13',
    ])
    expect(hunk!.lines[3]).toEqual({ kind: 'remove', text: 'line 10', oldLine: 10 })
    expect(hunk!.lines[4]).toEqual({ kind: 'add', text: 'changed 10', newLine: 10 })
  })

  it('merges nearby changes into one hunk and separates distant ones', () => {
    const near = diffLines(
      numbered(30),
      numbered(30, index => (index === 10 || index === 15 ? `x${index}` : undefined)),
    )
    expect(near.hunks).toHaveLength(1)
    const far = diffLines(
      numbered(40),
      numbered(40, index => (index === 5 || index === 30 ? `x${index}` : undefined)),
    )
    expect(far.hunks.map(hunk => [hunk.oldStart, hunk.newStart])).toEqual([
      [2, 2],
      [27, 27],
    ])
  })

  it('keeps line numbers aligned after insertions', () => {
    const diff = diffLines('a\nb\nc\n', 'a\ninserted\nb\nc\n')
    expect(diff.hunks[0]!.lines).toEqual([
      { kind: 'context', text: 'a', oldLine: 1, newLine: 1 },
      { kind: 'add', text: 'inserted', newLine: 2 },
      { kind: 'context', text: 'b', oldLine: 2, newLine: 3 },
      { kind: 'context', text: 'c', oldLine: 3, newLine: 4 },
    ])
  })

  it('falls back to a full replacement for very large changed regions instead of an unbounded table', () => {
    const before = Array.from({ length: 1200 }, (_, index) => `a${index}`).join('\n')
    const after = Array.from({ length: 1200 }, (_, index) => `b${index}`).join('\n')
    const diff = diffLines(before, after)
    expect(diff).toMatchObject({ added: 1200, removed: 1200 })
    expect(diff.hunks).toHaveLength(1)
  })

  it('agrees with the shared cases, in the lines and in the counts of a folded row', async () => {
    type Run = [text: string, from?: number, to?: number]
    const { cases } = JSON.parse(await readFile('packages/testkit/vectors/line-diff-v1.json', 'utf8')) as {
      cases: Array<{
        name: string
        old: Run[]
        new: Run[]
        oldFinalNewline?: false
        newFinalNewline?: false
        added: number
        removed: number
        hunks: number[][]
      }>
    }
    const write = (runs: Run[], finalNewline = true) => {
      const text = runs
        .flatMap(([line, from = 0, to = from]) =>
          Array.from({ length: to - from + 1 }, (_, index) => line.replace('#', String(from + index))),
        )
        .map(line => line + '\n')
        .join('')
      return finalNewline ? text : text.slice(0, -1)
    }
    for (const item of cases) {
      const oldText = write(item.old, item.oldFinalNewline)
      const newText = write(item.new, item.newFinalNewline)
      const { added, removed, hunks } = diffLines(oldText, newText)
      const ranges = hunks.map(hunk => [hunk.oldStart, hunk.oldLines, hunk.newStart, hunk.newLines])
      expect({ name: item.name, added, removed, hunks: ranges }).toEqual({
        name: item.name,
        added: item.added,
        removed: item.removed,
        hunks: item.hunks,
      })
      expect({ name: item.name, ...diffCounts({ path: 'a.ts', oldText, newText }) }).toEqual({ name: item.name, added, removed })
    }
  })

  it('finds the shortest edit, removals first, and lines that read back as both texts', () => {
    const side = gen.array(gen.constantFrom('a', 'b', 'c', 'd'), { max: 12 })
    forAll(
      gen.tuple(side, side),
      ([before, after]) => {
        // The longest common subsequence, by the textbook table.
        const table = Array.from({ length: before.length + 1 }, () => new Array<number>(after.length + 1).fill(0))
        for (let i = before.length - 1; i >= 0; i--)
          for (let j = after.length - 1; j >= 0; j--)
            table[i]![j] = before[i] === after[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!)
        const common = table[0]![0]!
        const view = diffLines(before.join('\n'), after.join('\n'), 100)
        expect([view.removed, view.added]).toEqual([before.length - common, after.length - common])
        const lines = view.hunks.flatMap(hunk => hunk.lines)
        if (!lines.length) return
        expect(lines.filter(line => line.kind !== 'add').map(line => line.text)).toEqual(before)
        expect(lines.filter(line => line.kind !== 'remove').map(line => line.text)).toEqual(after)
        expect(lines.some((line, index) => line.kind === 'remove' && lines[index - 1]?.kind === 'add')).toBe(false)
      },
      { runs: 400 },
    )
  })
})

describe('word ranges', () => {
  const cut = (text: string, ranges: Array<[number, number]>) => ranges.map(([start, end]) => text.slice(start, end))

  it('marks only what changed between two versions of a line', () => {
    const before = 'const value = loadKey(name)'
    const after = 'const value = loadApiKey(name, options)'
    const ranges = wordRanges(before, after)!
    expect(cut(before, ranges.before)).toEqual(['loadKey'])
    expect(cut(after, ranges.after)).toEqual(['loadApiKey', ', options'])
  })

  it('compares Chinese a character at a time and keeps a mark with its base', () => {
    const ranges = wordRanges('用户输入密钥', '用户保存密钥')!
    expect(cut('用户保存密钥', ranges.after)).toEqual(['保存'])
    const decomposed = 'the cafe\u0301 is open today'
    expect(cut(decomposed, wordRanges(decomposed, 'the café is open today')!.before)).toEqual(['cafe\u0301'])
  })

  it('gives up on a rewrite and on lines too long to compare', () => {
    expect(wordRanges('alpha beta gamma', 'one two three four')).toBeUndefined()
    expect(wordRanges('a '.repeat(500), 'b '.repeat(500))).toBeUndefined()
  })

  it('pairs removed and added lines across a block', () => {
    const { hunks } = diffLines('one two\nkeep\n', 'one three\nkeep\nnew line\n')
    const lines = hunks.flatMap(hunk => hunk.lines)
    const found = wordHighlights(lines)
    expect(found.size).toBe(2)
    const added = lines.find(line => line.text === 'one three')!
    expect(cut(added.text, found.get(added)!)).toEqual(['three'])
    expect(found.has(lines.find(line => line.text === 'new line')!)).toBe(false)
  })
})

describe('hunk gaps', () => {
  const base = numbered(60)
  const view = diffLines(
    base,
    numbered(60, index => (index === 30 ? 'changed' : undefined)),
  )

  it('accounts for every unchanged line outside the hunks', () => {
    expect(view.gaps.map(gap => [gap.before, gap.lines.length])).toEqual([
      [0, 26],
      [1, 27],
    ])
    const shown = view.hunks[0]!.lines.filter(line => line.kind !== 'add').length
    expect(view.gaps.reduce((sum, gap) => sum + gap.lines.length, 0) + shown).toBe(60)
    expect(view.gaps[0]!.lines[0]).toMatchObject({ kind: 'context', oldLine: 1, newLine: 1 })
  })

  it('opens from the side next to the change', () => {
    const [lead, tail] = view.gaps
    expect(openedGap(lead!, 1, 0)).toMatchObject({ lines: [], hidden: 26 })
    const opened = openedGap(lead!, 1, 20)
    expect([opened.lines[0]!.oldLine, opened.lines.at(-1)!.oldLine, opened.hidden]).toEqual([7, 26, 6])
    const after = openedGap(tail!, 1, 20)
    expect([after.lines[0]!.oldLine, after.lines.at(-1)!.oldLine, after.hidden]).toEqual([34, 53, 7])
    expect(openedGap(tail!, 1, 40).hidden).toBe(0)
  })
})

describe('the compact preview', () => {
  it('stops after 12 changed lines and counts the rest', () => {
    const view = diffLines(
      numbered(40),
      numbered(40, index => `changed ${index}`),
    )
    const { lines, remaining } = compactLines(view, false)
    expect(lines.filter(line => line.kind !== 'context').length).toBe(12)
    expect(remaining).toBe(80 - 12)
  })

  it('shows the first 8 lines of a new file', () => {
    const view = diffLines('', numbered(20))
    const { lines, remaining } = compactLines(view, true)
    expect(lines.map(line => line.newLine)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    expect(remaining).toBe(12)
  })

  it('has nothing left when the change is small', () => {
    expect(compactLines(diffLines('a\n', 'b\n'), false)).toMatchObject({ remaining: 0 })
  })
})

import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { forgetReadFiles, readMonths } from '../src/usage-log.ts'

const directories: string[] = []
afterEach(async () => {
  forgetReadFiles()
  vi.restoreAllMocks()
  for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true })
})

const schema = z.strictObject({ at: z.string(), n: z.number() })
const at = (day: number) => new Date(2026, 10, day, 12).getTime()
const text = (day: number, n: number) => `${JSON.stringify({ at: new Date(at(day)).toISOString(), n })}\n`

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'latch-usage-log-'))
  directories.push(dir)
  const file = join(dir, 'usage-2026-11.jsonl')
  const read = () => readMonths(() => file, schema, at(1), at(30), at(30))
  return { file, read }
}

describe('reading the monthly usage files', () => {
  it('parses only the lines appended since the last read of the same file', async () => {
    const { file, read } = await setup()
    await writeFile(file, text(2, 1) + text(3, 2) + 'not json\n')
    const parse = vi.spyOn(JSON, 'parse')
    expect(await read()).toEqual({
      lines: [expect.objectContaining({ n: 1 }), expect.objectContaining({ n: 2 })],
      skipped: 1,
      truncated: false,
    })
    expect(parse).toHaveBeenCalledTimes(3)
    parse.mockClear()
    await appendFile(file, text(4, 3))
    const again = await read()
    expect(again.lines.map(line => line.n)).toEqual([1, 2, 3])
    expect(again.skipped).toBe(1)
    expect(parse).toHaveBeenCalledTimes(1)
    parse.mockClear()
    expect((await read()).lines).toHaveLength(3)
    expect(parse).not.toHaveBeenCalled()
    // Every reader shares the lines, so none can change them for another.
    expect(Object.isFrozen(again.lines[0])).toBe(true)
  })

  it('reads an unterminated last line each time and keeps it only once it is whole', async () => {
    const { file, read } = await setup()
    const whole = text(5, 7)
    await writeFile(file, text(2, 1) + whole.slice(0, 10))
    expect(await read()).toMatchObject({ lines: [{ n: 1 }], skipped: 1 })
    await appendFile(file, whole.slice(10))
    expect(await read()).toMatchObject({ lines: [{ n: 1 }, { n: 7 }], skipped: 0 })
    await writeFile(file, text(2, 1) + text(5, 7).trimEnd())
    forgetReadFiles()
    // A last line still without its newline is read, and read again with the next append.
    expect((await read()).lines.map(line => line.n)).toEqual([1, 7])
    await appendFile(file, `\n${text(6, 8)}`)
    expect((await read()).lines.map(line => line.n)).toEqual([1, 7, 8])
  })

  it('reads the file again from the start when it was replaced or shortened', async () => {
    const { file, read } = await setup()
    await writeFile(file, text(2, 1) + text(3, 2))
    expect((await read()).lines.map(line => line.n)).toEqual([1, 2])
    await writeFile(file, text(9, 9))
    expect((await read()).lines.map(line => line.n)).toEqual([9])
    await rm(file)
    expect(await read()).toEqual({ lines: [], skipped: 0, truncated: false })
    await writeFile(file, text(10, 4) + text(11, 5) + text(12, 6))
    expect((await read()).lines.map(line => line.n)).toEqual([4, 5, 6])
  })

  it('counts a run of bytes far past any line as one unreadable line without holding it', async () => {
    const { file, read } = await setup()
    await writeFile(file, `${text(2, 1)}${'x'.repeat(3 << 20)}\n${text(3, 2)}`)
    expect(await read()).toMatchObject({ lines: [{ n: 1 }, { n: 2 }], skipped: 1 })
    await appendFile(file, text(4, 3))
    expect(await read()).toMatchObject({ lines: [{ n: 1 }, { n: 2 }, { n: 3 }], skipped: 1 })
  })
})

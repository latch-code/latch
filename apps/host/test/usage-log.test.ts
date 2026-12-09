import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { forgetReadFiles, keptReadLines, readMonths, scanLines, setReadCacheLimits } from '../src/usage-log.ts'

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
  describe('a month too large to keep', () => {
    let previous: ReturnType<typeof setReadCacheLimits> | undefined
    afterEach(() => {
      if (previous) setReadCacheLimits(previous)
      previous = undefined
    })
    /** 30 days of 40 lines each, and the lines of one day as a plain stream filter reads them. */
    async function month() {
      const { file } = await setup()
      let body = ''
      for (let day = 1; day <= 30; day++) for (let n = 0; n < 40; n++) body += text(day, day * 100 + n)
      await writeFile(file, body)
      const oneDay = () => readMonths(() => file, schema, at(15) - 12 * 3_600_000, at(15) + 11 * 3_600_000, at(30))
      const expected: Array<z.infer<typeof schema>> = []
      await scanLines(file, schema, line => {
        const time = Date.parse(line.at)
        if (time >= at(15) - 12 * 3_600_000 && time <= at(15) + 11 * 3_600_000) expected.push(line)
      })
      return { file, oneDay, expected }
    }

    it('streams a month with more lines than are kept, holding only the day asked for, every time', async () => {
      previous = setReadCacheLimits({ lines: 100, fileBytes: 64 << 20 })
      const { file, oneDay, expected } = await month()
      expect(expected).toHaveLength(40)
      const parse = vi.spyOn(JSON, 'parse')
      expect(await oneDay()).toEqual({ lines: expected, skipped: 0, truncated: false })
      // The month is not kept: none of its 1200 lines stay behind the query.
      expect(keptReadLines()).toBe(0)
      parse.mockClear()
      expect(await oneDay()).toEqual({ lines: expected, skipped: 0, truncated: false })
      // Known as too large: read once as a stream, never parsed into a copy of the month first.
      expect(parse).toHaveBeenCalledTimes(1200)
      expect(keptReadLines()).toBe(0)
      // Replaced by a small file, it is kept again.
      await writeFile(file, text(15, 1))
      expect((await oneDay()).lines.map(line => line.n)).toEqual([1])
      expect(keptReadLines()).toBe(1)
    })

    it('streams a month larger in bytes than is kept without parsing it first', async () => {
      previous = setReadCacheLimits({ lines: 200_000, fileBytes: 1024 })
      const { oneDay, expected } = await month()
      const parse = vi.spyOn(JSON, 'parse')
      expect(await oneDay()).toEqual({ lines: expected, skipped: 0, truncated: false })
      expect(parse).toHaveBeenCalledTimes(1200)
      expect(keptReadLines()).toBe(0)
    })
  })
})

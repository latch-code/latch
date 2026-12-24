import { describe, expect, it } from 'vitest'
import { forAll, gen } from '@latch-code/testkit'
import { eventStreamReader } from '../src/wires/event-stream.ts'

type Reader = (maxLineBytes: number, log: string[]) => (chunk: string) => void

const reader: Reader = (maxLineBytes, log) =>
  eventStreamReader({ maxLineBytes, onEvent: data => log.push(`event:${data}`), onOverflow: () => log.push('overflow') })

/**
 * The reading this one replaced, kept as what it is measured against: the whole of what is waiting is searched and
 * measured again with every chunk.
 */
const whole: Reader = (maxLineBytes, log) => {
  let overflowed = false
  let buffer = ''
  let data: string[] = []
  let dataBytes = 0
  const overflow = (): void => {
    overflowed = true
    log.push('overflow')
  }
  return chunk => {
    if (overflowed) return
    buffer += chunk
    let start = 0
    let newline = buffer.indexOf('\n')
    while (newline >= 0) {
      const end = newline > start && buffer.charCodeAt(newline - 1) === 13 ? newline - 1 : newline
      const line = buffer.slice(start, end)
      if (Buffer.byteLength(line, 'utf8') > maxLineBytes) return overflow()
      if (end === start) {
        if (data.length) log.push(`event:${data.join('\n')}`)
        data = []
        dataBytes = 0
      } else if (line.startsWith('data:')) {
        const piece = line.slice(line.startsWith('data: ') ? 6 : 5)
        dataBytes += Buffer.byteLength(piece, 'utf8') + (data.length ? 1 : 0)
        if (dataBytes > maxLineBytes) return overflow()
        data.push(piece)
      }
      start = newline + 1
      newline = buffer.indexOf('\n', start)
    }
    if (start) buffer = buffer.slice(start)
    if (Buffer.byteLength(buffer, 'utf8') > maxLineBytes) return overflow()
  }
}

/** What a reader makes of the chunks: each event, and where it gave the stream up. */
function read(make: Reader, chunks: readonly string[], maxLineBytes = 1 << 20): string[] {
  const log: string[] = []
  const push = make(maxLineBytes, log)
  for (const chunk of chunks) push(chunk)
  return log
}

/** What the reader makes of the chunks, which is what the reading it replaced made of them. */
function both(chunks: readonly string[], maxLineBytes?: number): string[] {
  const log = read(reader, chunks, maxLineBytes)
  expect(log).toEqual(read(whole, chunks, maxLineBytes))
  return log
}

/** `text` cut after each of these many characters in turn; the last chunk is what is left. */
function cut(text: string, sizes: readonly number[]): string[] {
  const chunks: string[] = []
  let at = 0
  for (const size of sizes) {
    if (at >= text.length) break
    chunks.push(text.slice(at, at + size))
    at += size
  }
  if (at < text.length) chunks.push(text.slice(at))
  return chunks
}

describe('reading an event stream', () => {
  it('hands over the data of each event, whatever else the stream holds', () => {
    const stream = [
      ': a comment\n',
      'event: message\nid: 7\ndata: {"a":1}\n\n',
      'data:no space\r\ndata:  two spaces kept\r\n\r\n',
      'data: 第一行 😀\ndata:\ndata: third\n\n',
      '\n\n',
      'retry: 100\n\n',
      'data\n\n',
      'data: unfinished',
    ].join('')
    expect(both([stream])).toEqual(['event:{"a":1}', 'event:no space\n two spaces kept', 'event:第一行 😀\n\nthird'])
  })

  it('reads the same events when the stream is cut at any place, or at any two', () => {
    const stream = 'data: a😀\r\ndata:中\n\r\n: c\ndata: {"b":"\\n"}\n\ndata: z'
    const expected = both([stream])
    expect(expected).toEqual(['event:a😀\n中', 'event:{"b":"\\n"}'])
    for (let first = 0; first <= stream.length; first++)
      for (let second = first; second <= stream.length; second++) {
        const chunks = [stream.slice(0, first), stream.slice(first, second), stream.slice(second)]
        expect(both(chunks), `${first},${second}`).toEqual(expected)
      }
    expect(both(stream.split(''))).toEqual(expected)
  })

  it('reads one very large event that arrives in small chunks as it reads it whole', () => {
    const unit = 'the parser reads 解析器读取 each section 😀 '
    const payload = JSON.stringify({ type: 'message.part.updated', text: unit.repeat(Math.ceil((6 * 1024 * 1024) / unit.length)) })
    const stream = `data: ${payload}\n\ndata: after\n\n`
    const sizes = Array.from({ length: Math.ceil(stream.length / 997) }, (_, index) => 997 + (index % 7))
    const log = read(reader, cut(stream, sizes), 64 * 1024 * 1024)
    expect(log).toHaveLength(2)
    expect(log[0] === `event:${payload}`).toBe(true)
    expect(log[1]).toBe('event:after')
    expect(read(reader, [stream], 64 * 1024 * 1024)[0] === log[0]).toBe(true)
  })

  it('gives the stream up past the limit, counted in UTF-8 bytes, for a line still arriving, a whole line and the data of one event', () => {
    // 12 bytes: `data: ` and two characters of three bytes each.
    const line = 'data: 中文'
    expect(both([line], 12)).toEqual([])
    expect(both([line], 11)).toEqual(['overflow'])
    expect(both(line.split(''), 11)).toEqual(['overflow'])
    expect(both([`${line}\n\n`], 12)).toEqual(['event:中文'])
    expect(both([`${line}\r\n\r\n`], 12)).toEqual(['event:中文'])
    expect(both([`${line}\n\n`], 11)).toEqual(['overflow'])
    // The line end is not part of the line, but it is part of what waits while the line is not over.
    expect(both([`${line}\r`, '\n\n'], 12)).toEqual(['overflow'])
    // Two lines of 8 data bytes and the newline that joins them make 17.
    const event = 'data: 12345678\ndata: abcdefgh\n\n'
    expect(both([event], 17)).toEqual(['event:12345678\nabcdefgh'])
    expect(both([event], 16)).toEqual(['overflow'])
    expect(both(event.split(''), 16)).toEqual(['overflow'])
    // Events before the one that is too long were handed over; nothing is after it.
    expect(both(['data: ok\n\n', `${'x'.repeat(40)}\n`, 'data: late\n\n'], 16)).toEqual(['event:ok', 'overflow'])
    expect(both(['data: ok\n\ndata: ', 'x'.repeat(40), '\n\ndata: late\n\n'], 16)).toEqual(['event:ok', 'overflow'])
  })

  it('counts a character cut in two by the chunks as the bytes it has whole', () => {
    // Four bytes whole. Each half alone would be written as three.
    const line = `data: ${'😀'.repeat(3)}`
    const halves = [line.slice(0, 7), line.slice(7, 9), line.slice(9, 11), line.slice(11)]
    expect(Buffer.byteLength(line)).toBe(18)
    expect(both(halves, 18)).toEqual([])
    expect(both([...halves, '\n\n'], 18)).toEqual(['event:😀😀😀'])
    expect(both(halves, 17)).toEqual(['overflow'])
    // A half with no other half stays three bytes.
    expect(both(['data: \uD83D', 'x'], 10)).toEqual([])
    expect(both(['data: \uD83D', 'x'], 9)).toEqual(['overflow'])
    expect(both(['data: \uDE00', '\uDE00'], 11)).toEqual(['overflow'])
    // Nor do two halves make a pair across the end of a line.
    expect(both(['a\uD83D', '\n\uDE00yy'], 4)).toEqual(['overflow'])
  })

  it('reads any stream in any chunks, under any limit, as reading all that waits again for every chunk did', () => {
    const line = gen.freq(
      [
        5,
        gen.map(
          gen.adversarialString({ max: 12, units: ['a', 'é', '中', '😀', '\uD83D', '\uDE00', '\r', ' ', ':', '{', '"'] }),
          text => `data: ${text}`,
        ),
      ],
      [2, gen.map(gen.string({ max: 6, alphabet: 'ab:\r ' }), text => `data:${text}`)],
      [2, gen.constantFrom('', '', '\r', ': note', 'event: x', 'data', 'id: 1')],
      [1, gen.adversarialString({ max: 30, units: ['x', '中', '😀', '\uD83D', '\uDE00', '\r'] })],
    )
    const sample = gen.record({
      lines: gen.array(line, { max: 14 }),
      ends: gen.array(gen.constantFrom('\n', '\n', '\r\n', '\n\n'), { min: 14, max: 14 }),
      sizes: gen.array(gen.int(1, 9), { max: 60 }),
      limit: gen.int(1, 48),
    })
    forAll(
      sample,
      ({ lines, ends, sizes, limit }) => {
        const stream = lines.map((text, index) => `${text}${ends[index]}`).join('')
        const chunks = cut(stream, sizes)
        const expected = read(whole, chunks, limit)
        expect(read(reader, chunks, limit)).toEqual(expected)
        // The limit aside, the chunks do not matter.
        if (!expected.includes('overflow') && !read(whole, [stream], limit).includes('overflow'))
          expect(read(reader, chunks, limit)).toEqual(read(reader, [stream], limit))
      },
      { runs: 600 },
    )
  })
})

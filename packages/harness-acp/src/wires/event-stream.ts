/**
 * Reads a `text/event-stream` body as the opencode wire takes it: the `data:` lines of an event, joined by newlines, are
 * handed over at the blank line that ends it; every other line is passed over. A line ends at `\n`, with or without a
 * `\r` before it.
 *
 * `maxLineBytes` bounds, in UTF-8 bytes, each line and the data of one event. Past it the stream is given up: `onOverflow`
 * is called once and nothing is read after it.
 *
 * A line that arrives in many chunks is kept as those chunks, and each chunk is searched and measured once, so reading
 * a line costs its length and not its length for every chunk it came in.
 */
export function eventStreamReader(options: {
  maxLineBytes: number
  onEvent: (data: string) => void
  onOverflow: () => void
}): (chunk: string) => void {
  const { maxLineBytes, onEvent, onOverflow } = options
  /** The line being read, as the chunks that brought it so far, and their UTF-8 bytes once joined. */
  let parts: string[] = []
  let partBytes = 0
  /** The last of `parts` ends with the first half of a surrogate pair. */
  let halfPair = false
  let data: string[] = []
  let dataBytes = 0
  let overflowed = false
  const overflow = (): void => {
    overflowed = true
    parts = []
    partBytes = 0
    data = []
    dataBytes = 0
    onOverflow()
  }
  return chunk => {
    if (overflowed) return
    let start = 0
    for (let newline = chunk.indexOf('\n'); newline >= 0; newline = chunk.indexOf('\n', start)) {
      let line = chunk.slice(start, newline)
      start = newline + 1
      if (parts.length) {
        parts.push(line)
        line = parts.join('')
        parts = []
        partBytes = 0
        halfPair = false
      }
      if (line.endsWith('\r')) line = line.slice(0, -1)
      const lineBytes = Buffer.byteLength(line, 'utf8')
      if (lineBytes > maxLineBytes) return overflow()
      if (!line) {
        if (data.length) onEvent(data.join('\n'))
        data = []
        dataBytes = 0
      } else if (line.startsWith('data:')) {
        // The field name, and the one space that may follow it, are a byte each.
        const prefix = line.startsWith('data: ') ? 6 : 5
        dataBytes += lineBytes - prefix + (data.length ? 1 : 0)
        if (dataBytes > maxLineBytes) return overflow()
        data.push(line.slice(prefix))
      }
    }
    if (start < chunk.length) {
      const rest = start ? chunk.slice(start) : chunk
      // Each half of a pair cut by the chunks counts as three bytes alone, and the pair as four.
      const joinsPair = halfPair && (rest.charCodeAt(0) & 0xfc00) === 0xdc00
      partBytes += Buffer.byteLength(rest, 'utf8') - (joinsPair ? 2 : 0)
      halfPair = (rest.charCodeAt(rest.length - 1) & 0xfc00) === 0xd800
      parts.push(rest)
    }
    if (partBytes > maxLineBytes) return overflow()
  }
}

export const RELAY_TEXT_PING = 'latch-ping' as const
export const RELAY_TEXT_PONG = 'latch-pong' as const

function asciiBytes(text: string): Uint8Array {
  const out = new Uint8Array(text.length)
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0x7f
  return out
}

const TEXT_PING_BYTES = asciiBytes(RELAY_TEXT_PING)
const TEXT_PONG_BYTES = asciiBytes(RELAY_TEXT_PONG)

function bytesMatch(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

export type WebSocketFrame = { opcode: 1 | 2 | 8 | 9 | 10; payload: Uint8Array }

export function encodeTextKeepalive(text: typeof RELAY_TEXT_PING | typeof RELAY_TEXT_PONG, mask?: Uint8Array): Uint8Array {
  return encodeFrame({ opcode: 1, payload: text === RELAY_TEXT_PING ? TEXT_PING_BYTES : TEXT_PONG_BYTES }, mask)
}

export function decodeTextKeepalive(payload: Uint8Array): typeof RELAY_TEXT_PING | typeof RELAY_TEXT_PONG | undefined {
  if (bytesMatch(payload, TEXT_PING_BYTES)) return RELAY_TEXT_PING
  if (bytesMatch(payload, TEXT_PONG_BYTES)) return RELAY_TEXT_PONG
  return undefined
}

const EMPTY = new Uint8Array(0)
const MAX_FRAME_BYTES = 65_536 + 14

export function encodeFrame(frame: WebSocketFrame, mask?: Uint8Array): Uint8Array {
  const length = frame.payload.length
  if (length > 65_536 || (frame.opcode !== 2 && length > 125) || (mask && mask.length !== 4))
    throw new RangeError('Invalid WebSocket frame')
  const extra = length < 126 ? 0 : length < 65_536 ? 2 : 8
  const maskLen = mask ? 4 : 0
  const headerLen = 2 + extra + maskLen
  const out = new Uint8Array(headerLen + length)
  out[0] = 0x80 | frame.opcode
  out[1] = (mask ? 0x80 : 0) | (length < 126 ? length : length < 65_536 ? 126 : 127)
  if (extra === 2) {
    out[2] = (length >>> 8) & 0xff
    out[3] = length & 0xff
  } else if (extra === 8) {
    out[6] = (length >>> 24) & 0xff
    out[7] = (length >>> 16) & 0xff
    out[8] = (length >>> 8) & 0xff
    out[9] = length & 0xff
  }
  const src = frame.payload
  if (mask) {
    const m0 = mask[0]!,
      m1 = mask[1]!,
      m2 = mask[2]!,
      m3 = mask[3]!
    const maskOffset = 2 + extra
    out[maskOffset] = m0
    out[maskOffset + 1] = m1
    out[maskOffset + 2] = m2
    out[maskOffset + 3] = m3
    let i = 0
    const end4 = length & ~3
    for (; i < end4; i += 4) {
      out[headerLen + i] = src[i]! ^ m0
      out[headerLen + i + 1] = src[i + 1]! ^ m1
      out[headerLen + i + 2] = src[i + 2]! ^ m2
      out[headerLen + i + 3] = src[i + 3]! ^ m3
    }
    for (; i < length; i++) out[headerLen + i] = src[i]! ^ mask[i & 3]!
  } else if (length > 0) {
    out.set(src, headerLen)
  }
  return out
}

/** A bounded incremental parser: no fragments or extensions; text is rejected unless text keepalive is enabled. */
export class WebSocketParser {
  private pending: Uint8Array = EMPTY
  private held = 0
  private readonly masked: boolean
  private readonly allowTextPing: boolean
  constructor(masked: boolean, options?: { allowTextPing?: boolean }) {
    this.masked = masked
    this.allowTextPing = Boolean(options?.allowTextPing)
  }
  get bufferedBytes(): number {
    return this.pending.length
  }
  /** Own an incomplete frame even if the caller recycles its buffer. Grow only as bytes actually arrive. */
  private append(bytes: Uint8Array): void {
    const needed = this.held + bytes.length
    if (needed > this.pending.length) {
      const next = new Uint8Array(Math.min(MAX_FRAME_BYTES, Math.max(needed, 16, this.pending.length * 2)))
      if (this.held) next.set(this.pending.subarray(0, this.held))
      this.pending = next
    }
    this.pending.set(bytes, this.held)
    this.held = needed
  }
  feed(chunk: Uint8Array): WebSocketFrame[] {
    const output: WebSocketFrame[] = []
    this.feedWhile(chunk, frame => {
      output.push(frame)
      return true
    })
    return output
  }
  /** Stop at a frame boundary when the consumer pauses. Only the returned prefix of this chunk was consumed. */
  feedWhile(chunk: Uint8Array, accept: (frame: WebSocketFrame) => boolean): number {
    let offset = 0
    while (offset < chunk.length) {
      const room = MAX_FRAME_BYTES - this.held
      if (room <= 0) throw new RangeError('WebSocket receive buffer full')
      const size = Math.min(room, chunk.length - offset)
      const part = offset === 0 && size === chunk.length ? chunk : chunk.subarray(offset, offset + size)
      if (this.held) this.append(part)
      offset += size
      const buf = this.held ? this.pending : part
      const total = this.held || part.length
      let pos = 0
      for (;;) {
        const available = total - pos
        if (available < 2) break
        const head = buf[pos]!,
          second = buf[pos + 1]!,
          opcode = head & 0x0f
        if (
          (head & 0xf0) !== 0x80
          || (opcode !== 2 && opcode !== 8 && opcode !== 9 && opcode !== 10 && !(this.allowTextPing && opcode === 1))
          || Boolean(second & 0x80) !== this.masked
        )
          throw new RangeError('Invalid WebSocket header')
        const code = second & 0x7f,
          extra = code === 127 ? 8 : code === 126 ? 2 : 0
        if (available < 2 + extra) break
        let length: number
        if (extra === 0) {
          length = code
        } else if (extra === 2) {
          length = (buf[pos + 2]! << 8) | buf[pos + 3]!
        } else {
          const hi = buf[pos + 2]! * 16_777_216 + buf[pos + 3]! * 65_536 + buf[pos + 4]! * 256 + buf[pos + 5]!
          if (hi !== 0) throw new RangeError('Invalid WebSocket length')
          length = ((buf[pos + 6]! << 24) >>> 0) + (buf[pos + 7]! << 16) + (buf[pos + 8]! << 8) + buf[pos + 9]!
        }
        if (length > 65_536 || (code === 126 && length < 126) || (code === 127 && length < 65_536) || (opcode !== 2 && length > 125))
          throw new RangeError('Invalid WebSocket length')
        const header = 2 + extra + (this.masked ? 4 : 0)
        if (available < header + length) break
        const payloadStart = pos + header
        const payload = new Uint8Array(length)
        if (this.masked) {
          const maskPos = pos + 2 + extra
          const m0 = buf[maskPos]!,
            m1 = buf[maskPos + 1]!,
            m2 = buf[maskPos + 2]!,
            m3 = buf[maskPos + 3]!
          let i = 0
          const end4 = length & ~3
          for (; i < end4; i += 4) {
            payload[i] = buf[payloadStart + i]! ^ m0
            payload[i + 1] = buf[payloadStart + i + 1]! ^ m1
            payload[i + 2] = buf[payloadStart + i + 2]! ^ m2
            payload[i + 3] = buf[payloadStart + i + 3]! ^ m3
          }
          for (; i < length; i++) payload[i] = buf[payloadStart + i]! ^ buf[maskPos + (i & 3)]!
        } else if (length > 0) {
          payload.set(buf.subarray(payloadStart, payloadStart + length))
        }
        if (opcode === 8 && length === 1) throw new RangeError('Invalid close frame')
        if (opcode === 1 && !decodeTextKeepalive(payload)) throw new RangeError('Invalid WebSocket header')
        pos += header + length
        if (!accept({ opcode, payload })) {
          this.pending = EMPTY
          this.held = 0
          return offset - (total - pos)
        }
      }
      if (pos === total) {
        this.pending = EMPTY
        this.held = 0
      } else if (!this.held) {
        this.append(buf.subarray(pos))
      } else if (pos > 0) {
        this.pending.copyWithin(0, pos, total)
        this.held = total - pos
      }
    }
    return offset
  }
}

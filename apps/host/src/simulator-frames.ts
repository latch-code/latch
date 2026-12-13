// Both the capture helper and idb's gRPC messages use a one-byte tag and a big-endian payload length.
const HEADER_BYTES = 5

export function encodeSimulatorFrame(tag: number, payload: Buffer): Buffer {
  const frame = Buffer.allocUnsafe(HEADER_BYTES + payload.length)
  frame.writeUInt8(tag, 0)
  frame.writeUInt32BE(payload.length, 1)
  payload.copy(frame, HEADER_BYTES)
  return frame
}

/** Assemble a bounded frame once, even when a large picture or accessibility tree arrives in tiny pieces. */
export abstract class SimulatorMessageReader<T> {
  private readonly header = Buffer.alloc(HEADER_BYTES)
  private headerBytes = 0
  private payload: Buffer | undefined
  private payloadBytes = 0

  protected abstract checkHeader(tag: number, size: number): void
  protected abstract message(tag: number, payload: Buffer): T

  push(chunk: Buffer): T[] {
    const messages: T[] = []
    let offset = 0
    while (offset < chunk.length) {
      if (!this.payload) {
        const copied = chunk.copy(this.header, this.headerBytes, offset)
        this.headerBytes += copied
        offset += copied
        if (this.headerBytes < HEADER_BYTES) break
        const size = this.header.readUInt32BE(1)
        this.checkHeader(this.header.readUInt8(0), size)
        this.payload = Buffer.allocUnsafe(size)
      }
      const copied = chunk.copy(this.payload, this.payloadBytes, offset)
      this.payloadBytes += copied
      offset += copied
      if (this.payloadBytes < this.payload.length) break
      messages.push(this.message(this.header.readUInt8(0), this.payload))
      this.headerBytes = 0
      this.payload = undefined
      this.payloadBytes = 0
    }
    return messages
  }

  get buffered(): number {
    return this.headerBytes + this.payloadBytes
  }
}

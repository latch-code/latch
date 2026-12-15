export const TEXT_PAGE_BYTES = 1024 * 1024

/** Keep one page in memory. A character split at a page boundary belongs to the page where it ends. */
export function decodeTextPage(bytes: Uint8Array, previousEncoding?: string, last = true): { encoding: string; text: string } {
  let encoding = previousEncoding
  let offset = 0
  if (!encoding) {
    encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8'
  } else {
    offset = 4
    if (encoding === 'utf-8') {
      while (offset > 1 && (bytes[offset]! & 0xc0) === 0x80) offset--
    } else if (
      bytes.length >= 6
      && (new DataView(bytes.buffer, bytes.byteOffset).getUint16(offset, encoding === 'utf-16le') & 0xfc00) === 0xdc00
    ) {
      offset -= 2
    }
  }
  const text = new TextDecoder(encoding, { ignoreBOM: !!previousEncoding }).decode(bytes.subarray(offset), { stream: !last })
  return { encoding, text }
}

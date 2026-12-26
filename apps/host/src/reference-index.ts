// Grant metadata is immutable and content-addressed. No conversation text is stored here.
import { constants } from 'node:fs'
import { lstat, open, readdir, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { CONVERSATION_REFERENCE_ERRORS } from '@latch-code/protocol'
import { sha256Hex, syncDirectory, writeFileAtomic } from '@latch-code/core/node-kit'
import { AppError } from '@latch-code/sdk'

export const BLOCK_SIZE = 128
const hash = z.string().regex(/^[a-f0-9]{64}$/u)
export const manifest = z
  .strictObject({
    count: z.number().int().positive(),
    blocks: z.array(hash).min(1),
  })
  .refine(value => value.blocks.length === Math.ceil(value.count / BLOCK_SIZE))
const entries = z
  .array(
    z.strictObject({
      index: z.number().int().nonnegative(),
      id: z.string().min(1).max(256),
      hash,
    }),
  )
  .min(1)
  .max(BLOCK_SIZE)
export type IndexedMessage = z.infer<typeof entries>[number]
const invalid = () => new AppError(503, 'reference-index-unavailable', CONVERSATION_REFERENCE_ERRORS.index)
const filename = (digest: string) => 'conversation-ref-' + digest + '.json'

export class ReferenceIndex {
  private needsSync = false
  constructor(private readonly directory: string) {}

  async store(block: IndexedMessage[]): Promise<string> {
    if (!entries.safeParse(block).success) throw invalid()
    const data = JSON.stringify(block)
    const digest = sha256Hex(data)
    const path = join(this.directory, filename(digest))
    try {
      const stat = await lstat(path)
      if (stat.isFile() && stat.size === Buffer.byteLength(data)) {
        // A digest match means these are the same bytes we just validated and serialized.
        await this.verifiedBytes(digest)
        return digest
      }
    } catch (cause) {
      if (!(cause instanceof AppError) && !(cause instanceof Error && 'code' in cause && cause.code === 'ENOENT')) throw cause
    }
    this.needsSync = true
    await writeFileAtomic(path, data, { syncParent: false })
    return digest
  }

  // The journal serializes grants. A retry can reuse blocks from a failed attempt, so only clear the flag after success.
  async sync(): Promise<void> {
    if (!this.needsSync) return
    await syncDirectory(this.directory)
    this.needsSync = false
  }

  async load(digest: string): Promise<IndexedMessage[]> {
    const data = await this.verifiedBytes(digest)
    return entries.parse(JSON.parse(data.toString('utf8')))
  }

  private async verifiedBytes(digest: string): Promise<Buffer> {
    const handle = await open(join(this.directory, filename(digest)), constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => {
      throw invalid()
    })
    try {
      const stat = await handle.stat()
      const uid = process.getuid?.()
      if (!stat.isFile() || stat.nlink !== 1 || stat.mode & 0o077 || stat.size > 256 * 1024 || (uid !== undefined && stat.uid !== uid))
        throw invalid()
      const data = Buffer.alloc(stat.size)
      let read = 0
      while (read < data.length) {
        const part = await handle.read(data, read, data.length - read, read)
        if (!part.bytesRead) throw invalid()
        read += part.bytesRead
      }
      if (sha256Hex(data) !== digest) throw invalid()
      return data
    } finally {
      await handle.close()
    }
  }

  // Called under the same journal writer as grant creation, including after crash recovery at startup.
  async prune(keep: Set<string>): Promise<void> {
    for (const name of await readdir(this.directory)) {
      const digest = /^conversation-ref-([a-f0-9]{64})\.json$/u.exec(name)?.[1]
      const abandoned = /^\.conversation-ref-[a-f0-9]{64}\.json-[a-f0-9-]{36}\.tmp$/u.test(name)
      if (abandoned || (digest && !keep.has(digest))) await unlink(join(this.directory, name))
    }
  }
}

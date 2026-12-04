import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import type { FileChange } from '@latch-code/protocol'
import { hashHandle } from '../changes/objects.ts'
import { signature } from '../changes/walk.ts'
import type { ProtectedPaths } from './resolve.ts'

export const OUTPUT_HASH_BYTES = 128 * 1024 * 1024
const DOCUMENT_KINDS: ReadonlySet<string> = new Set(['pptx', 'pdf', 'docx', 'xlsx', 'csv', 'html', 'image', 'svg', 'audio', 'video'])

export function isOutputArtifact(file: Pick<FileChange, 'gitIgnored' | 'kind'>): boolean {
  return file.gitIgnored === true || (file.kind !== undefined && DOCUMENT_KINDS.has(file.kind))
}

/** The entire turn spends one budget, including incomplete reads of changing files. */
interface DigestBudget {
  remainingBytes: number
  stopped(): boolean
}

export async function hashObservedOutput(
  path: string,
  version: string,
  size: number,
  guard: ProtectedPaths,
  budget: DigestBudget,
): Promise<string | undefined> {
  if (size > budget.remainingBytes || budget.stopped()) return undefined
  const currentPath = async () =>
    (await realpath(path)) === path && !(await guard.contains(path)) && signature(await lstat(path, { bigint: true })) === version
  try {
    if (!(await currentPath())) return undefined
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK)
    try {
      const before = await handle.stat({ bigint: true })
      if (!before.isFile() || signature(before) !== version || before.size !== BigInt(size)) return undefined
      const digest = await hashHandle(handle, {
        size,
        stopped: budget.stopped,
        consumed: bytes => {
          budget.remainingBytes -= bytes
        },
      })
      if (digest && signature(await handle.stat({ bigint: true })) === version && (await currentPath()) && !budget.stopped()) return digest
    } finally {
      await handle.close()
    }
  } catch {
    // The recorded file remains visible even if its digest can no longer be verified.
  }
  return undefined
}

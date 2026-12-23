import { mkdir, open, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import type { Message, TaskDetail } from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { sha256Hex, writeFileAtomic } from '@latch-code/core/node-kit'
import { isDeepFrozen } from '../task-content.ts'
import { FOLDER_REFERENCE_LIMIT, OUTSIDE_REFERENCE_LIMIT, isOutsideKey, referenceInput, sessionReferences } from './references.ts'
import { parseReference, type FileRoot } from './resolve.ts'
import { namedOutsidePath, outsideKey } from './outside.ts'

const LIMIT = FOLDER_REFERENCE_LIMIT + OUTSIDE_REFERENCE_LIMIT
/**
 * Bump when the scan rules change so a record written by an older Host learns what its rules skipped.
 */
const SCAN = 'outside-2'
const WINDOW = 4 * 1024 * 1024
const seenSchema = z.strictObject({
  id: z.string().min(1).max(256),
  hash: z.string().regex(/^[a-f0-9]{64}$/u),
  offset: z.number().int().nonnegative(),
})
const schema = z.strictObject({
  version: z.literal(1),
  roots: z.string().regex(/^[a-f0-9]{64}$/u),
  references: z.array(z.string().max(8192)).max(LIMIT),
  seen: z.array(seenSchema).max(20_000),
})

const CACHE_LIMIT = 64
const FROZEN_SCAN_META = new WeakMap<Message, { hash: string; length: number }>()

function messageScanMeta(message: Message): { hash: string; length: number; source?: string } {
  const frozen = isDeepFrozen(message)
  if (frozen) {
    const cached = FROZEN_SCAN_META.get(message)
    if (cached) return cached
  }
  const source = [message.text, message.tool?.input, message.tool?.output].filter(Boolean).join('\n')
  const hash = sha256Hex(
    JSON.stringify([SCAN, source, message.fileRefs, message.outputs, message.tool?.locations, message.tool?.diffs?.map(diff => diff.path)]),
  )
  const meta = { hash, length: source.length }
  if (frozen) FROZEN_SCAN_META.set(message, meta)
  return { ...meta, source }
}

interface CachedReferencesState {
  roots: string
  references: Set<string>
  outsides: number
  seen: Map<string, z.infer<typeof seenSchema>>
}

/** A bounded, durable set of paths ever mentioned in a session; the original messages remain authoritative for additions. */
export class FileReferenceStore {
  private readonly pending = new Map<string, Promise<unknown>>()
  private readonly memory = new Map<string, CachedReferencesState>()
  private constructor(private readonly directory: string) {}

  static async open(dataDir: string): Promise<FileReferenceStore> {
    const directory = join(dataDir, 'file-references')
    await mkdir(directory, { recursive: true, mode: 0o700 })
    return new FileReferenceStore(directory)
  }

  references(
    sessionId: string,
    detail: TaskDetail,
    roots: readonly FileRoot[],
    home: string,
    requested: readonly string[] = [],
  ): Promise<Set<string>> {
    if (!this.pending.has(sessionId) && this.pending.size >= 512)
      return Promise.reject(new AppError(429, 'rate-limited', '文件引用检查繁忙，请稍后再试'))
    const operation = (this.pending.get(sessionId) ?? Promise.resolve())
      .catch(() => {})
      .then(() => this.update(sessionId, detail, roots, home, requested))
    this.pending.set(sessionId, operation)
    void operation
      .finally(() => {
        if (this.pending.get(sessionId) === operation) this.pending.delete(sessionId)
      })
      .catch(() => {})
    return operation
  }

  async remove(sessionId: string): Promise<void> {
    await this.pending.get(sessionId)?.catch(() => {})
    this.memory.delete(sessionId)
    await rm(join(this.directory, `${sha256Hex(sessionId)}.json`), { force: true })
  }

  private remember(sessionId: string, entry: CachedReferencesState): void {
    this.memory.delete(sessionId)
    this.memory.set(sessionId, entry)
    while (this.memory.size > CACHE_LIMIT) {
      const oldest = this.memory.keys().next().value
      if (oldest === undefined) break
      this.memory.delete(oldest)
    }
  }

  private async update(
    sessionId: string,
    detail: TaskDetail,
    roots: readonly FileRoot[],
    home: string,
    requested: readonly string[],
  ): Promise<Set<string>> {
    const path = join(this.directory, `${sha256Hex(sessionId)}.json`)
    const rootsHash = sha256Hex(JSON.stringify(roots))
    let cached = this.memory.get(sessionId)
    let dirty = false
    if (!cached || cached.roots !== rootsHash) {
      let state: z.infer<typeof schema> = { version: 1, roots: rootsHash, references: [], seen: [] }
      try {
        const fd = await open(path, 'r')
        try {
          if ((await fd.stat()).size > 50 * 1024 * 1024) throw new Error('oversized')
          const loaded = schema.parse(JSON.parse(await fd.readFile('utf8')))
          if (loaded.roots === rootsHash) state = loaded
          else dirty = true
        } finally {
          await fd.close()
        }
      } catch (cause) {
        if (!(cause instanceof Error && 'code' in cause && cause.code === 'ENOENT'))
          throw new AppError(500, 'file-references-invalid', '会话文件引用记录无法读取，请在执行端检查')
      }
      const references = new Set(state.references)
      const outsides = [...references].filter(isOutsideKey).length
      cached = {
        roots: rootsHash,
        references,
        outsides,
        seen: new Map(state.seen.map(entry => [entry.id, entry])),
      }
    }
    const { references, seen } = cached
    let { outsides } = cached
    let folders = references.size - outsides
    const keep = (reference: string) => {
      if (references.has(reference)) return
      if (isOutsideKey(reference) ? outsides >= OUTSIDE_REFERENCE_LIMIT : folders >= FOLDER_REFERENCE_LIMIT) return
      references.add(reference)
      dirty = true
      if (isOutsideKey(reference)) outsides++
      else folders++
    }
    const ids = new Set(detail.messages.map(message => message.id))
    for (const id of seen.keys()) {
      if (!ids.has(id)) {
        seen.delete(id)
        dirty = true
      }
    }
    let remaining = WINDOW
    for (let index = detail.messages.length - 1; index >= 0; index--) {
      if (remaining <= 0 || references.size >= LIMIT) break
      const message = detail.messages[index]!
      const meta = messageScanMeta(message)
      const previous = seen.get(message.id)
      if (previous?.hash === meta.hash && previous.offset >= meta.length) continue
      const source = meta.source ?? [message.text, message.tool?.input, message.tool?.output].filter(Boolean).join('\n')
      const offset = previous?.hash === meta.hash ? previous.offset : 0
      const end = Math.min(source.length, offset + remaining)
      const text = source.slice(Math.max(0, offset - 4096), end)
      const batch = sessionReferences(
        {
          ...detail,
          messages: [
            {
              ...message,
              text,
              tool: message.tool
                ? {
                    ...message.tool,
                    input: referenceInput(message.tool.input),
                    output: undefined,
                  }
                : undefined,
            },
          ],
        },
        roots,
        home,
        WINDOW + 4096,
      )
      for (const reference of batch) keep(reference)
      remaining -= end - offset
      seen.set(message.id, { id: message.id, hash: meta.hash, offset: end })
      dirty = true
    }
    if (detail.fileChanges?.runId === detail.summary.runId) {
      const batch = sessionReferences({ ...detail, messages: [] }, roots, home)
      for (const ref of batch) keep(ref)
    }
    if (seen.size > 20_000) {
      const excess = seen.size - 20_000
      let dropped = 0
      for (const key of seen.keys()) {
        if (dropped++ >= excess) break
        seen.delete(key)
      }
      dirty = true
    }
    cached.outsides = outsides
    this.remember(sessionId, cached)
    if (dirty) {
      const state: z.infer<typeof schema> = {
        version: 1,
        roots: rootsHash,
        references: [...references],
        seen: [...seen.values()],
      }
      await writeFileAtomic(path, `${JSON.stringify(state)}\n`, { prefix: 'file-references.' })
    }
    const result = new Set(references)
    // Tool output can fill the durable index before a reply arrives. Check only missing targets against the
    // current history for this request, without evicting previous mentions or recording a caller-supplied path.
    if (outsides >= OUTSIDE_REFERENCE_LIMIT && requested.length) {
      const missing = new Set<string>()
      for (const input of requested) {
        const parsed = parseReference(input, home)
        const absolute = parsed && namedOutsidePath(parsed.path)
        if (absolute && !result.has(outsideKey(absolute))) missing.add(outsideKey(absolute))
      }
      if (missing.size) {
        for (const key of sessionReferences(detail, roots, home, WINDOW, missing)) result.add(key)
      }
    }
    return result
  }
}

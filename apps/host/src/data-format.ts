import { constants } from 'node:fs'
import { open, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { canonicalJson, sha256Hex, writeFileAtomic } from '@latch-code/core/node-kit'
import { AppError } from '@latch-code/sdk'
import { AUDIT_DETAIL } from './audit.ts'

const FILE = 'host-format.json'
const schema = z.strictObject({
  v: z.literal(1),
  revision: z.number().int().positive(),
  actions: z.string().regex(/^[0-9a-f]{64}$/u),
})

/**
 * Independent of the package version, Host protocol and UI build. Bump revision for changes older readers cannot
 * handle (including new strict detail fields). A change to the audit action set is detected automatically.
 * This is a reminder of a writer format, never permission to trust a helper, skip a migration or accept a record.
 */
const current = {
  v: 1,
  // A handoff says when the person started an Agent's task themselves (13); rooms record who answers by default and
  // Agents name the role template they came from (12); project governance is 11, room reminders 10, chat history 9.
  // Room questions can have an answer plan with follow-up turns (14).
  // Personal chat memory sources, the per-Agent learning preference and inferred brief segments (15).
  // A session keeps up to 500 commands, with whose they are and their other names, the goal its Harness works towards,
  // and turns the Harness began by itself, which open with a `system` row (16).
  // The sessions of external Harnesses are append-only records, one `.jsonl` each, and a queued message can wait for a
  // time (17).
  // A session's commands say which of them the Harness carries out anywhere in a message (18).
  revision: 18,
  actions: sha256Hex(canonicalJson(Object.keys(AUDIT_DETAIL).toSorted())),
} as const

function missing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

/** A known newer format cannot be made readable by consenting to write. Offline commands also respect this. */
export async function readHostFormat(dataDir: string) {
  let handle
  let previous
  try {
    handle = await open(join(dataDir, FILE), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const info = await handle.stat()
    if (!info.isFile() || info.size > 1024) throw new Error('Invalid format record')
    previous = schema.parse(JSON.parse(await handle.readFile('utf8')))
  } catch (error) {
    if (missing(error)) return undefined
    throw new AppError(409, 'host-format-invalid', '无法核对 host-format.json。请使用上次运行的 Latch 检查数据目录，或从备份恢复。')
  } finally {
    await handle?.close()
  }
  if (previous.revision > current.revision)
    throw new AppError(409, 'host-format-newer', '此目录已由更新的数据格式写入。请更新 Latch，或恢复升级前的完整备份。')
  return previous
}

/** Before a source Host first writes a release directory, including those predating the format record. */
export async function planHostFormat(dataDir: string, release: boolean): Promise<'unchanged' | 'record' | 'ask'> {
  const previous = await readHostFormat(dataDir)
  if (previous?.revision === current.revision && previous.actions === current.actions) return 'unchanged'
  if (release) return 'record'
  if (!previous) {
    let raw: unknown
    try {
      raw = JSON.parse(await readFile(join(dataDir, 'policy.json'), 'utf8'))
    } catch (error) {
      // A new directory has no shared data. PolicyStore diagnoses malformed policy files on startup.
      if (error instanceof SyntaxError || missing(error)) return 'unchanged'
      throw error
    }
    if (!z.object({ presence: z.object({ mode: z.literal('identity') }) }).safeParse(raw).success) return 'unchanged'
  }
  return 'ask'
}

/** Only the running Host writes this, under its data-directory lock and after successfully opening the data. */
export async function recordHostFormat(dataDir: string): Promise<void> {
  await writeFileAtomic(join(dataDir, FILE), `${JSON.stringify(current)}\n`, { prefix: '.host-' })
}

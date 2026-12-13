import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { sessionFileName } from '@latch-code/core/node-kit'

interface StoredState {
  task: Record<string, unknown>
  receipts?: Record<string, unknown>
}

/** Changes `sessionId`'s stored task in whichever store under `dataDir` holds it; the Host must be closed. */
export async function editStoredTask(
  dataDir: string,
  sessionId: string,
  edit: (task: Record<string, unknown>, state: StoredState) => void,
): Promise<void> {
  const name = `${sep}sessions${sep}${sessionFileName(sessionId)}`
  const found = (await readdir(dataDir, { recursive: true })).find(
    path => path.endsWith(name) && (path.includes(`runtime-store${sep}`) || path.includes(`acp-store${sep}`)),
  )
  if (found === undefined) throw new Error(`no stored session ${sessionId}`)
  const file = join(dataDir, found)
  const saved = JSON.parse(await readFile(file, 'utf8')) as { state: StoredState }
  edit(saved.state.task, saved.state)
  await writeFile(file, JSON.stringify(saved), { mode: 0o600 })
}

/** The index of an ACP harness's store, whose `state` holds the harness-wide caches (catalogue, own commands, …). */
export function acpStoreIndex(dataDir: string, harnessId: string): string {
  return join(dataDir, 'harnesses', harnessId, 'acp-store', 'index.json')
}

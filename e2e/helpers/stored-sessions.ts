import { readdir } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { sessionFileName, sessionLogName } from '@latch-code/core/node-kit'
import { readStoredSession, writeStoredSession, type StoredSessionState } from '@latch-code/testkit'

/** Changes `sessionId`'s stored task in whichever store under `dataDir` holds it; the Host must be closed. */
export async function editStoredTask(
  dataDir: string,
  sessionId: string,
  edit: (task: Record<string, unknown>, state: StoredSessionState) => void,
): Promise<void> {
  const names = [
    join('runtime-store', 'sessions', sessionFileName(sessionId)),
    join('acp-store', 'sessions', sessionLogName(sessionId)),
    join('acp-store', 'sessions', sessionFileName(sessionId)),
  ]
  const found = (await readdir(dataDir, { recursive: true })).find(path => names.some(name => path.endsWith(`${sep}${name}`)))
  if (found === undefined) throw new Error(`no stored session ${sessionId}`)
  const state = await readStoredSession(join(dataDir, found))
  edit(state.task, state)
  await writeStoredSession(join(dataDir, found), sessionId, state)
}

/** The index of an ACP harness's store, whose `state` holds the harness-wide caches (catalogue, own commands, …). */
export function acpStoreIndex(dataDir: string, harnessId: string): string {
  return join(dataDir, 'harnesses', harnessId, 'acp-store', 'index.json')
}

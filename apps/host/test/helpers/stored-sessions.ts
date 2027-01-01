import { readdir } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { sessionFileName, sessionLogName } from '@latch-code/core/node-kit'
import { readStoredSession, writeStoredSession } from '@latch-code/testkit'

/** The path of `sessionId`'s own file in whichever store under `dataDir` holds it (Standard or an ACP harness). */
export async function storedSessionFile(dataDir: string, sessionId: string): Promise<string | undefined> {
  const names = [
    join('runtime-store', 'sessions', sessionFileName(sessionId)),
    join('acp-store', 'sessions', sessionLogName(sessionId)),
    join('acp-store', 'sessions', sessionFileName(sessionId)),
  ]
  const found = (await readdir(dataDir, { recursive: true })).find(path => names.some(name => path.endsWith(`${sep}${name}`)))
  return found === undefined ? undefined : join(dataDir, found)
}

/** `sessionId`'s stored task, or undefined when no store holds it. */
export async function storedTask<Task = Record<string, unknown>>(dataDir: string, sessionId: string): Promise<Task | undefined> {
  const file = await storedSessionFile(dataDir, sessionId)
  return file === undefined ? undefined : (await readStoredSession<Task>(file)).task
}

/** Changes `sessionId`'s stored task in place; the Host must be closed. */
export async function editStoredTask(dataDir: string, sessionId: string, edit: (task: Record<string, unknown>) => void): Promise<void> {
  const file = await storedSessionFile(dataDir, sessionId)
  if (file === undefined) throw new Error(`no stored session ${sessionId}`)
  const state = await readStoredSession(file)
  edit(state.task)
  await writeStoredSession(file, sessionId, state)
}

/** Every task an ACP harness's store has written, by session id. */
export async function storedAcpTasks<Task = Record<string, unknown>>(dataDir: string, harnessId: string): Promise<Record<string, Task>> {
  const sessions = join(dataDir, 'harnesses', harnessId, 'acp-store', 'sessions')
  const tasks: Record<string, Task> = {}
  for (const name of await readdir(sessions).catch(() => [] as string[])) {
    if (!name.endsWith('.jsonl')) continue
    const { task } = await readStoredSession<Task & { summary: { id: string } }>(join(sessions, name))
    tasks[task.summary.id] = task
  }
  return tasks
}

/** The index of an ACP harness's store, whose `state` holds the harness-wide caches (catalogue, own commands, …). */
export function acpStoreIndex(dataDir: string, harnessId: string): string {
  return join(dataDir, 'harnesses', harnessId, 'acp-store', 'index.json')
}

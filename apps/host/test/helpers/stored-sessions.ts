import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { sessionFileName } from '@latch-code/core/node-kit'

/** One session's file in a harness's store under the data directory: `{ id, state: { task, receipts? } }`. */
export interface StoredSession<Task = Record<string, unknown>> {
  id: string
  state: { task: Task; receipts?: Record<string, unknown> }
}

/** The path of `sessionId`'s own file in whichever store under `dataDir` holds it (Standard or an ACP harness). */
export async function storedSessionFile(dataDir: string, sessionId: string): Promise<string | undefined> {
  const name = `${sep}sessions${sep}${sessionFileName(sessionId)}`
  const found = (await readdir(dataDir, { recursive: true })).find(
    path => path.endsWith(name) && (path.includes(`runtime-store${sep}`) || path.includes(`acp-store${sep}`)),
  )
  return found === undefined ? undefined : join(dataDir, found)
}

/** `sessionId`'s stored task, or undefined when no store holds it. */
export async function storedTask<Task = Record<string, unknown>>(dataDir: string, sessionId: string): Promise<Task | undefined> {
  const file = await storedSessionFile(dataDir, sessionId)
  if (file === undefined) return undefined
  return (JSON.parse(await readFile(file, 'utf8')) as StoredSession<Task>).state.task
}

/** Changes `sessionId`'s stored task in place; the Host must be closed. */
export async function editStoredTask(dataDir: string, sessionId: string, edit: (task: Record<string, unknown>) => void): Promise<void> {
  const file = await storedSessionFile(dataDir, sessionId)
  if (file === undefined) throw new Error(`no stored session ${sessionId}`)
  const saved = JSON.parse(await readFile(file, 'utf8')) as StoredSession
  edit(saved.state.task)
  await writeFile(file, JSON.stringify(saved), { mode: 0o600 })
}

/** Every task an ACP harness's store has written, by session id. */
export async function storedAcpTasks<Task = Record<string, unknown>>(dataDir: string, harnessId: string): Promise<Record<string, Task>> {
  const sessions = join(dataDir, 'harnesses', harnessId, 'acp-store', 'sessions')
  const tasks: Record<string, Task> = {}
  for (const name of await readdir(sessions).catch(() => [] as string[])) {
    if (!name.endsWith('.json')) continue
    const saved = JSON.parse(await readFile(join(sessions, name), 'utf8')) as StoredSession<Task>
    tasks[saved.id] = saved.state.task
  }
  return tasks
}

/** The index of an ACP harness's store, whose `state` holds the harness-wide caches (catalogue, own commands, …). */
export function acpStoreIndex(dataDir: string, harnessId: string): string {
  return join(dataDir, 'harnesses', harnessId, 'acp-store', 'index.json')
}

import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { sessionLogName } from '@latch-code/core/node-kit'
import { readStoredSession } from '@latch-code/testkit'
import { ACP_STORE_DIRECTORY, createAcpStore, type AcpState, type AcpStore } from '../../src/store.ts'
import type { StoredRow } from '../../src/rows.ts'

/**
 * What the driver has on disk, joined back into the shape of the single `acp.json` it replaced: the index's state with
 * every session (`tasks`) and every receipt. Each file reads whole; while the driver runs, two files may be one write
 * apart.
 */
// oxlint-disable-next-line typescript/no-explicit-any -- tests read whichever fields they check
export async function storedState(dataDir: string): Promise<any> {
  const directory = join(dataDir, ACP_STORE_DIRECTORY)
  const index = JSON.parse(await readFile(join(directory, 'index.json'), 'utf8')) as {
    order: string[]
    state: { receipts: Record<string, unknown> } & Record<string, unknown>
  }
  const tasks: Record<string, unknown> = {}
  const receipts = { ...index.state.receipts }
  for (const id of index.order) {
    const session = await readStoredSession(join(directory, 'sessions', sessionLogName(id)))
    tasks[id] = session.task
    Object.assign(receipts, session.receipts)
  }
  return { version: 1, ...index.state, tasks, receipts }
}

/** Every file of the store, for a check that something was, or never was, written. */
export async function storedText(dataDir: string): Promise<string> {
  const directory = join(dataDir, ACP_STORE_DIRECTORY)
  const sessions = join(directory, 'sessions')
  const names = await readdir(sessions).catch(() => [])
  const texts = await Promise.all([
    readFile(join(directory, 'index.json'), 'utf8'),
    // A write in progress leaves a temporary file that may be renamed away before it is read; only session files count.
    ...names.filter(name => name.endsWith('.jsonl')).map(name => readFile(join(sessions, name), 'utf8').catch(() => '')),
  ])
  return texts.join('\n')
}

/** Commits these sessions, or all of them, with all their receipts, and then the index. */
export async function commitAll(store: AcpStore, state: AcpState<StoredRow>, ids = Object.keys(state.tasks)): Promise<void> {
  for (const id of ids) await store.commit(state, id, Object.keys(state.receipts))
  await store.commitIndex(state)
}

/** Replaces what is on disk with `state`, through the store itself: the driver must be closed. */
export async function writeStoredState(dataDir: string, state: unknown): Promise<void> {
  const store = createAcpStore(dataDir)
  try {
    for (const task of Object.values((await store.load()).tasks)) await store.loadRows(task)
    await commitAll(store, state as AcpState)
  } finally {
    await store.close()
  }
}

import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { createSnapshotStore, SNAPSHOT_STORE_DIRECTORY, type RuntimeState } from '@latch-code/core'
import { sessionFileName } from '@latch-code/core/node-kit'

/**
 * What the Standard store has on disk, joined back into the shape of the single `runtime.json` it replaced: every session
 * (`tasks`), every receipt and the tombstones. Each file reads whole; while a runtime writes, two files may be one write
 * apart.
 */
export async function storedRuntime(dataDir: string): Promise<RuntimeState> {
  const directory = join(dataDir, SNAPSHOT_STORE_DIRECTORY)
  const index = JSON.parse(await readFile(join(directory, 'index.json'), 'utf8')) as {
    order: string[]
    state: Pick<RuntimeState, 'receipts' | 'tombstones'>
  }
  const state: RuntimeState = { version: 1, ...index.state, tasks: {}, receipts: { ...index.state.receipts } }
  for (const id of index.order) {
    const file = JSON.parse(await readFile(join(directory, 'sessions', sessionFileName(id)), 'utf8')) as {
      state: { task: RuntimeState['tasks'][string]; receipts?: RuntimeState['receipts'] }
    }
    state.tasks[id] = file.state.task
    Object.assign(state.receipts, file.state.receipts)
  }
  return state
}

/** Every file of the store, for a check that something was, or never was, written. */
export async function storedRuntimeText(dataDir: string): Promise<string> {
  const directory = join(dataDir, SNAPSHOT_STORE_DIRECTORY)
  const sessions = join(directory, 'sessions')
  const names = await readdir(sessions).catch(() => [])
  const texts = await Promise.all([
    readFile(join(directory, 'index.json'), 'utf8'),
    // A write in progress leaves a temporary file that may be renamed away before it is read; only session files count.
    ...names.filter(name => name.endsWith('.json')).map(name => readFile(join(sessions, name), 'utf8').catch(() => '')),
  ])
  return texts.join('\n')
}

/** Replaces what is on disk with `state`, through the store itself: no runtime may have the directory open. */
export async function writeStoredRuntime(dataDir: string, state: unknown): Promise<void> {
  const store = createSnapshotStore(dataDir)
  try {
    await store.load()
    await store.commit(state as RuntimeState)
  } finally {
    await store.close()
  }
}

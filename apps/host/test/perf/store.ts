/**
 * The generated store and the child processes that the Host measurements share: `run.ts` (`pnpm perf:host`) reads it as a
 * client would, `open.ts` serves it to the browser of `pnpm perf:open`.
 */
import { fork, type ChildProcess } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FAKE_ACP_AGENT } from '@latch-code/testkit'
import type { HostCommand, HostDirectories } from './host-process.ts'

export const KB = 1024
export const MB = 1024 * KB
export const HARNESS_ID = 'acp-perf-fixture'

export const FULL = {
  small: { count: 180, bytes: 50 * KB },
  medium: { count: 15, bytes: 2 * MB },
  large: { count: 4, bytes: 10 * MB },
  huge: { bytes: 50 * MB, newestTurnBytes: 1.25 * MB, toolOutputs: 4, toolOutputBytes: 300 * KB, subagentSteps: 200 },
}
export const QUICK: typeof FULL = {
  small: { count: 32, bytes: 50 * KB },
  medium: { count: 5, bytes: 2 * MB },
  large: { count: 2, bytes: 4 * MB },
  huge: { ...FULL.huge, bytes: 10 * MB },
}

/** Object-dense sessions, whose newest turn alone is larger than a page of history (generate-store.ts). */
export const DENSE_FULL = {
  small: { count: 120, bytes: 250 * KB },
  medium: { count: 24, bytes: 4 * MB },
  large: { count: 6, bytes: 30 * MB, maxBytes: 80 * MB },
  huge: { bytes: 200 * MB, newestTurnBytes: 5 * MB },
}
export const DENSE_QUICK: typeof DENSE_FULL = {
  small: { count: 20, bytes: 250 * KB },
  medium: { count: 6, bytes: 3 * MB },
  large: { count: 4, bytes: 6 * MB, maxBytes: 15 * MB },
  huge: { bytes: 40 * MB, newestTurnBytes: 5 * MB },
}
interface StoreCounts {
  messages: number
  toolCalls: number
  subagentSteps: number
  diffs: number
  objects: number
  nodes: number
}

/** What generate-store.ts answers. */
export interface GeneratedStore {
  sessions: number
  small: string
  large: string
  huge: string
  hugeFile: string
  hugeFileBytes: number
  hugeMessages: number
  hugeNewestTurnBytes: number
  largest: Array<{ id: string; bytes: number } & StoreCounts>
  counts: StoreCounts
}

/** A child that answers one message at a time. Its output goes to this process's stderr: stdout holds only the JSON. */
export class Child {
  private readonly process: ChildProcess
  private readonly exited: Promise<void>

  constructor(script: string, home: string, env: Record<string, string> = {}) {
    this.process = fork(script, [], {
      execArgv: ['--disable-sigusr1', '--expose-gc', '--import', 'tsx'],
      // Neither this shell's Latch settings nor the person's home and programs reach a measured Host.
      env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, TMPDIR: tmpdir(), LANG: 'en_US.UTF-8', ...env },
      stdio: ['ignore', 2, 2, 'ipc'],
    })
    this.exited = new Promise(resolve => this.process.once('exit', () => resolve()))
  }

  ask<T>(message: unknown): Promise<T> {
    return new Promise((resolve, reject) => {
      const onExit = (code: number | null) => reject(new Error(`a child process ended early (${code})`))
      this.process.once('exit', onExit)
      this.process.once('message', (answer: { result?: T; error?: string }) => {
        this.process.off('exit', onExit)
        if (answer.error === undefined) resolve(answer.result as T)
        else reject(new Error(answer.error))
      })
      this.process.send(message as object, error => error && reject(error))
    })
  }

  /** Disconnecting makes the child close what it runs and exit. */
  async stop(): Promise<void> {
    if (this.process.connected) this.process.disconnect()
    const late = setTimeout(() => this.process.kill('SIGKILL'), 60_000)
    await this.exited
    clearTimeout(late)
  }
}

export const hostScript = fileURLToPath(new URL('./host-process.ts', import.meta.url))

export const harnessDirectory = ({ dataDir }: HostDirectories): string => join(dataDir, 'harnesses', HARNESS_ID)

/**
 * Fills new `directories` below `root`: a test Host creates one session and exits, then the store's own code writes the
 * rest around it. `childFor` starts each child, so that whoever runs this can end one that is still at work.
 */
export async function generateStore(
  root: string,
  directories: HostDirectories,
  { draft, store }: { draft: boolean; store: { shape: 'plain' | 'dense'; sizes: unknown } },
  childFor: (script: string) => Child,
): Promise<GeneratedStore> {
  const preparing = childFor(hostScript)
  await preparing.ask({
    type: 'prepare',
    directories,
    draft,
    agent: {
      id: HARNESS_ID,
      name: 'Perf fixture',
      command: process.execPath,
      args: [fileURLToPath(new URL('./stream-agent.mjs', import.meta.url)), FAKE_ACP_AGENT],
      env: { FAKE_ACP_CAPS: draft ? 'load,embedded' : 'load', FAKE_ACP_STATE: join(root, 'fake-agent.json') },
    },
  } satisfies HostCommand)
  await preparing.stop()
  const generating = childFor(fileURLToPath(new URL('../../../../packages/harness-acp/test/perf/generate-store.ts', import.meta.url)))
  const generated = await generating.ask<GeneratedStore>({ directory: harnessDirectory(directories), store })
  await generating.stop()
  return generated
}

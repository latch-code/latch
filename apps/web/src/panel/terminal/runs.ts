import { useSyncExternalStore } from 'react'
import type { HarnessUpdateTerminalResponse, TerminalListResponse, TerminalSummary } from '@latch-code/protocol'
import { api, MessageError, type ApiOptions } from '../../core/api.ts'
import { terminalPath } from './model.ts'

type Request = <T>(path: string, options?: ApiOptions) => Promise<T>
/** Starts calling `run` every `ms`; the result stops it. */
type Every = (run: () => void, ms: number) => () => void

const POLL_MS = 1000
/** The output dialog sizes the terminal to its own area once it shows it; until then, a terminal's usual size. */
const OPENING_SIZE = { cols: 80, rows: 24 }

/** The project whose terminals take a run: the Host's default one, which belongs to no session. */
export interface RunPlace {
  workspaceId: string
  /** Why that project's folder cannot open a terminal now. */
  unavailable?: string | undefined
}

/** Where a Host-started update runs: the terminal, by its workspace list's path. */
export interface RunAt {
  /** `terminalPath` of the project, where the Host lists this terminal. */
  path: string
  terminalId: string
}

/**
 * `opening` while the Host opens the update terminal, `running` until its command exits, `checking` while the Harnesses
 * are read again, `over` once that read still lists one of its keys: its output stays to be read.
 */
type Phase = 'opening' | 'running' | 'checking' | 'over'

interface Run {
  workspaceId: string
  title: string
  keys: readonly string[]
  phase: Phase
  at?: RunAt
  /** The terminal as the Host last listed it. */
  summary?: TerminalSummary
  /** Reads the Harnesses again; resolves with the keys that still need the update. */
  onFinished: (keys: readonly string[]) => Promise<readonly string[]>
}

/** What the output dialog shows: the run's terminal and whether it still runs. */
export interface RunOutput {
  workspaceId: string
  at: RunAt
  summary: TerminalSummary
  title: string
  running: boolean
  nonce: number
}

/** Over once the update terminal ended (exited or failed) or is gone. */
export function runFinished(terminal: Pick<TerminalSummary, 'status'> | undefined): boolean {
  return !terminal || terminal.status !== 'running'
}

/**
 * Harness updates started by 检查更新: each asks the Host to run its own derived update command(s) in a new terminal of
 * the default project without showing it, then follows the terminal list once a second until the command exits, so a
 * run outlives the popover. A run whose Harnesses then still need the update keeps its terminal, for 「查看输出」; one
 * that did what it was for closes it. Also the titles those terminals carry on this page.
 */
export class CommandRuns {
  private readonly titles = new Map<string, string>()
  /** Each key's (Harness ID's) latest run, from the press until it updated or its output was read. */
  private readonly runs = new Map<string, Run>()
  private readonly watches = new Set<Run>()
  private readonly listeners = new Set<() => void>()
  private stopPolling: (() => void) | undefined
  private polling = false
  private version = 0
  /** The run whose output a dialog shows; `nonce` changes each time it is asked for. */
  private asked: { run: Run; nonce: number } | undefined
  private nonce = 0

  constructor(
    private readonly request: Request = api,
    private readonly every: Every = (run, ms) => {
      const timer = setInterval(run, ms)
      return () => clearInterval(timer)
    },
  ) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** Changes whenever a title, a run or the output asked for does. */
  readonly snapshot = (): number => this.version

  title(terminalId: string): string | undefined {
    return this.titles.get(terminalId)
  }

  /** From the press until the Harnesses were read again after it. */
  running(key: string): boolean {
    const phase = this.runs.get(key)?.phase
    return phase !== undefined && phase !== 'over'
  }

  /** Whether any Harness update is opening, running, or being rechecked after it ended. */
  anyRunning(): boolean {
    for (const run of this.runs.values()) if (run.phase !== 'over') return true
    return false
  }

  /** The run ended and the Harness still needs the update: its output is there to read. */
  failed(key: string): boolean {
    return this.runs.get(key)?.phase === 'over'
  }

  /** A terminal holds this key's run: 「查看输出」 can show it. */
  viewable(key: string): boolean {
    return this.runs.get(key)?.at !== undefined
  }

  /**
   * Asks the Host to run the update command(s) for `keys` in a new terminal of `place`, and follows it. Rejects with
   * the Host's reason when it could not start; nothing is followed then. A key already running is not run twice.
   */
  async run(input: {
    place: RunPlace
    title: string
    keys: readonly string[]
    onFinished: (keys: readonly string[]) => Promise<readonly string[]>
  }): Promise<void> {
    if (input.keys.length === 0 || input.keys.some(key => this.running(key))) return
    if (input.place.unavailable) throw new MessageError(input.place.unavailable)
    // The output of an earlier try makes way, so retries do not pile up as terminals or hit the limit.
    const closings: Array<Promise<unknown>> = []
    for (const key of input.keys) {
      const before = this.runs.get(key)
      if (before) closings.push(this.drop(before, true))
    }
    const run: Run = {
      workspaceId: input.place.workspaceId,
      title: input.title,
      keys: [...input.keys],
      phase: 'opening',
      onFinished: input.onFinished,
    }
    for (const key of run.keys) this.runs.set(key, run)
    this.changed()
    try {
      if (closings.length > 0) await Promise.all(closings)
      const started = await this.request<HarnessUpdateTerminalResponse>('harnesses/update-terminal', {
        method: 'POST',
        body: {
          ids: [...run.keys],
          workspaceId: run.workspaceId,
          ...OPENING_SIZE,
        },
        timeoutMs: 20_000,
      })
      const accepted = new Set(started.keys)
      if (accepted.size > 0 && run.keys.some(key => !accepted.has(key))) {
        for (const key of run.keys) if (!accepted.has(key) && this.runs.get(key) === run) this.runs.delete(key)
        run.keys = run.keys.filter(key => accepted.has(key))
      }
      run.workspaceId = started.terminal.workspaceId
      run.summary = started.terminal
      run.at = { path: terminalPath({ workspaceId: started.terminal.workspaceId }), terminalId: started.terminal.id }
      this.titles.set(started.terminal.id, run.title)
    } catch (cause) {
      this.forget(run)
      throw cause
    }
    run.phase = 'running'
    this.watches.add(run)
    this.changed()
    if (runFinished(run.summary)) void this.finish(run, false)
  }

  /** Asks a dialog to show this key's terminal. */
  reveal(key: string): void {
    const run = this.runs.get(key)
    if (!run?.at) return
    this.asked = { run, nonce: ++this.nonce }
    this.changed()
  }

  /** The output asked for, while its run is still kept. */
  revealed(): RunOutput | undefined {
    const asked = this.asked
    const { at, summary } = asked?.run ?? {}
    if (!asked || !at || !summary || !asked.run.keys.some(key => this.runs.get(key) === asked.run)) return undefined
    const { run } = asked
    return { workspaceId: run.workspaceId, at, summary, title: run.title, running: run.phase !== 'over', nonce: asked.nonce }
  }

  /**
   * The Harnesses the catalog lists as still needing an update: an ended run none of whose keys is among them did what
   * it was for after all (the read after it did not come), and its terminal goes.
   */
  settle(listed: readonly string[]): void {
    const keep = new Set(listed)
    for (const run of new Set(this.runs.values())) {
      if (run.phase !== 'over') continue
      if (run.keys.some(key => keep.has(key))) {
        for (const key of run.keys) if (!keep.has(key) && this.runs.get(key) === run) this.runs.delete(key)
      } else void this.drop(run, true)
    }
  }

  /** The dialog closed: an ended run's output was read, and its terminal goes; a running one stays followed. */
  dismiss(): void {
    const run = this.asked?.run
    this.asked = undefined
    if (run?.phase === 'over') void this.drop(run, true)
    else this.changed()
  }

  /** The terminal went some other way (closed in the project's 终端). */
  gone(terminalId: string): void {
    for (const run of new Set(this.runs.values())) if (run.at?.terminalId === terminalId && run.phase === 'over') void this.drop(run, false)
  }

  /** Lets go of a run: its keys, its title and, with `close`, its terminal (unless a program still runs there). */
  private drop(run: Run, close: boolean): Promise<void> {
    this.watches.delete(run)
    let closing: Promise<void> = Promise.resolve()
    if (run.at) {
      this.titles.delete(run.at.terminalId)
      if (close)
        closing = this.request(`${run.at.path}/${encodeURIComponent(run.at.terminalId)}/close`, { method: 'POST', body: {} })
          .then(() => undefined)
          .catch(() => undefined)
    }
    this.forget(run)
    return closing
  }

  private forget(run: Run): void {
    for (const key of run.keys) if (this.runs.get(key) === run) this.runs.delete(key)
    if (this.asked?.run === run) this.asked = undefined
    this.changed()
  }

  private async finish(run: Run, gone: boolean): Promise<void> {
    if (!this.watches.delete(run)) return
    run.phase = 'checking'
    this.changed()
    // An answer that did not come keeps every key: the output is what is left to go by.
    const left = new Set(await run.onFinished(run.keys).catch(() => run.keys))
    if (gone || run.keys.every(key => !left.has(key))) {
      void this.drop(run, !gone)
      return
    }
    for (const key of run.keys) if (!left.has(key) && this.runs.get(key) === run) this.runs.delete(key)
    run.phase = 'over'
    this.changed()
  }

  private changed(): void {
    this.version++
    for (const listener of this.listeners) listener()
    this.watch()
  }

  /** Asks the Host while any run is followed, and stops asking once none is. */
  private watch(): void {
    if (this.watches.size > 0 && !this.stopPolling) this.stopPolling = this.every(() => void this.poll(), POLL_MS)
    else if (this.watches.size === 0 && this.stopPolling) {
      this.stopPolling()
      this.stopPolling = undefined
    }
  }

  /** One round: every followed terminal, by the list it is in. */
  async poll(): Promise<void> {
    if (this.polling) return
    this.polling = true
    try {
      const paths = new Set([...this.watches].flatMap(watch => (watch.at ? [watch.at.path] : [])))
      for (const path of paths) {
        // No answer says nothing: the next round asks again.
        const listed = await this.request<TerminalListResponse>(path).catch(() => undefined)
        if (!listed) continue
        for (const watch of [...this.watches].filter(item => item.at?.path === path)) {
          const terminal = listed.terminals.find(item => item.id === watch.at!.terminalId)
          if (terminal) watch.summary = terminal
          if (runFinished(terminal)) void this.finish(watch, terminal === undefined)
        }
      }
    } finally {
      this.polling = false
    }
  }
}

export const commandRuns = new CommandRuns()

/** Re-renders on any change to the runs' titles, keys or the output asked for. */
export function useCommandRuns(): CommandRuns {
  useSyncExternalStore(commandRuns.subscribe, commandRuns.snapshot, commandRuns.snapshot)
  return commandRuns
}

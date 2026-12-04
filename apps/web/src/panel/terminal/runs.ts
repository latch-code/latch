import { useSyncExternalStore } from 'react'
import type { TerminalListResponse, TerminalSummary } from '@latch-code/protocol'
import { api, type ApiOptions } from '../../core/api.ts'
import { terminalFills, type FillAt, type TerminalFills } from './fills.ts'

type Request = <T>(path: string, options?: ApiOptions) => Promise<T>
/** Starts calling `run` every `ms`; the result stops it. */
type Every = (run: () => void, ms: number) => () => void

const POLL_MS = 1000

interface Watch {
  at: FillAt
  keys: readonly string[]
  onFinished: () => void
}

/**
 * Over once the shell itself is back at a later prompt, or the terminal ended or is gone. A program with its own line
 * editor (an updater's question) turns bracketed paste on too, so a prompt counts only while no program has the terminal.
 */
export function runFinished(
  at: Pick<FillAt, 'prompt'>,
  terminal: Pick<TerminalSummary, 'status' | 'prompt' | 'busy'> | undefined,
): boolean {
  if (!terminal || terminal.status !== 'running') return true
  return !terminal.busy && terminal.prompt !== undefined && terminal.prompt > at.prompt
}

/**
 * Commands 检查更新 runs in a Latch terminal (a Harness's update command), followed until they finish: by asking the
 * Host for the terminal's list once a second, so a run outlives the popover and the terminal dialog that showed it. Also
 * the titles those terminals carry on this page (the Harness's name instead of 终端 N).
 */
export class CommandRuns {
  private readonly titles = new Map<string, string>()
  /** Keys (Harness IDs) asked for and not yet finished: from the click until the shell is back at its prompt. */
  private readonly busy = new Map<string, number>()
  private readonly watches = new Set<Watch>()
  private readonly listeners = new Set<() => void>()
  private stopPolling: (() => void) | undefined
  private polling = false
  private version = 0

  constructor(
    private readonly fills: Pick<TerminalFills, 'run'> = terminalFills,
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

  /** Changes whenever a title or a running key does. */
  readonly snapshot = (): number => this.version

  title(terminalId: string): string | undefined {
    return this.titles.get(terminalId)
  }

  /** A terminal opened for a run: its tab shows `title`. */
  name(terminalId: string, title: string): void {
    this.titles.set(terminalId, title)
    this.changed()
  }

  running(key: string): boolean {
    return (this.busy.get(key) ?? 0) > 0
  }

  /**
   * Runs `command` in a new terminal of `place` and calls `onFinished` once it is over. Rejects with the few words the
   * row shows when it could not be sent; nothing is followed then.
   */
  async run(input: { place: string; command: string; title: string; keys: readonly string[]; onFinished: () => void }): Promise<void> {
    this.hold(input.keys, 1)
    let at: FillAt | undefined
    try {
      at = await this.fills.run(input.place, input.command, input.title)
    } catch (cause) {
      this.hold(input.keys, -1)
      throw cause
    }
    if (!at) {
      this.hold(input.keys, -1)
      return
    }
    this.watches.add({ at, keys: input.keys, onFinished: input.onFinished })
    this.changed()
  }

  private hold(keys: readonly string[], by: 1 | -1): void {
    for (const key of keys) {
      const next = (this.busy.get(key) ?? 0) + by
      if (next > 0) this.busy.set(key, next)
      else this.busy.delete(key)
    }
    this.changed()
  }

  private finish(watch: Watch, gone: boolean): void {
    if (!this.watches.delete(watch)) return
    if (gone) this.titles.delete(watch.at.terminalId)
    this.hold(watch.keys, -1)
    watch.onFinished()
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
      const paths = new Set([...this.watches].map(watch => watch.at.path))
      for (const path of paths) {
        // No answer says nothing: the next round asks again.
        const listed = await this.request<TerminalListResponse>(path).catch(() => undefined)
        if (!listed) continue
        for (const watch of [...this.watches].filter(item => item.at.path === path)) {
          const terminal = listed.terminals.find(item => item.id === watch.at.terminalId)
          if (runFinished(watch.at, terminal)) this.finish(watch, terminal === undefined)
        }
      }
    } finally {
      this.polling = false
    }
  }
}

export const commandRuns = new CommandRuns()

/** Re-renders on any change to the runs' titles or running keys. */
export function useCommandRuns(): CommandRuns {
  useSyncExternalStore(commandRuns.subscribe, commandRuns.snapshot, commandRuns.snapshot)
  return commandRuns
}

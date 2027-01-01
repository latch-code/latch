import type { GoalRecord } from './claude-goal.ts'

/** Claude's last writes for a turn land within milliseconds of its last word (2.1.358). */
const QUIET_MS = 500

/**
 * Whether somebody went on with a Claude session elsewhere, which its own process never notices: by the size and time of
 * the session's record since that process last had a reason to write to it.
 */
export class RecordWatch {
  private noted?: string
  private timer?: NodeJS.Timeout

  constructor(private readonly record: () => GoalRecord | undefined) {}

  /** The process said or was asked something: what is written now is its own. */
  touched(): void {
    this.noted = undefined
    if (this.timer) return void this.timer.refresh()
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.stamp().then(stamp => {
        if (!this.timer) this.noted = stamp
      })
    }, QUIET_MS)
    this.timer.unref()
  }

  async moved(): Promise<boolean> {
    const { noted } = this
    const now = noted && (await this.stamp())
    return now !== undefined && now !== noted && this.noted === noted
  }

  close(): void {
    clearTimeout(this.timer)
  }

  private stamp(): Promise<string | undefined> {
    return Promise.resolve(this.record()?.stamp()).catch(() => undefined)
  }
}

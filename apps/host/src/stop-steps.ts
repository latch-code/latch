/** One step of the Host's stop. */
export interface StopStep {
  run: () => unknown
  /** How long the stop waits for this step before the next ones start; without it the stop waits for it. */
  timeoutMs?: number
  /**
   * Writes or removes what earlier steps leave (a ledger's lines, a temp folder): run once more after a step that went
   * past its time has finished, since that step may have left more of it.
   */
  again?: true
}

/**
 * Runs the Host's stop step by step. A step past its time does not hold up the steps after it, so the records written
 * last are still written before the process's own deadline, but it is never left running: the stop settles only once it
 * has finished. Then the steps after it run again where they failed meanwhile or are marked `again`, so nothing the Host
 * started writes after the stop settles. A step that was only slow is not a failure. Rejects with what still failed.
 */
export async function runStopSteps(steps: readonly StopStep[]): Promise<void> {
  const failures = new Map<number, unknown>()
  const late = new Map<number, Promise<unknown>>()
  for (const [index, step] of steps.entries()) {
    const work = Promise.resolve().then(step.run)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      if (step.timeoutMs === undefined) await work
      else {
        const overdue = new Promise<'late'>(resolve => {
          timer = setTimeout(() => resolve('late'), step.timeoutMs)
          timer.unref()
        })
        if ((await Promise.race([work, overdue])) === 'late') {
          // Settled below; until then a rejection is not unhandled.
          work.catch(() => {})
          late.set(index, work)
        }
      }
    } catch (error) {
      failures.set(index, error)
    } finally {
      clearTimeout(timer)
    }
  }
  if (late.size) {
    const first = Math.min(...late.keys())
    for (const [index, work] of late) {
      try {
        await work
      } catch (error) {
        failures.set(index, error)
      }
    }
    for (const [index, step] of steps.entries()) {
      if (index <= first || late.has(index) || !(failures.has(index) || step.again)) continue
      try {
        await step.run()
        failures.delete(index)
      } catch (error) {
        failures.set(index, error)
      }
    }
  }
  if (failures.size) throw new AggregateError([...failures.values()], 'Host shutdown cleanup failed')
}

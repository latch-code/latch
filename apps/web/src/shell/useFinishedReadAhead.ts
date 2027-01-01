import { useEffect, useRef } from 'react'
import type { TaskSummary } from '@latch-code/protocol'
import { useStableCallback } from '../hooks/useStableCallback.ts'

const live = (task: TaskSummary) => task.status === 'running' || task.status === 'waiting-approval'

/** A read yields to a hover and to the page's own sync, such as the one that said the session ended: it is tried again. */
const TRIES = 3
const TRY_AGAIN_MS = 1_000

/**
 * While other sessions still run, reads each session that ends ahead: once, and one at a time. With nothing running the
 * page reads the recent ones ahead anyway. `may`: whether this device may read it ahead. `read` says whether it is held
 * now, and leaves out a hidden page.
 */
export function useFinishedReadAhead(
  tasks: readonly TaskSummary[],
  may: (task: TaskSummary) => boolean,
  read: (id: string) => Promise<boolean>,
): void {
  const before = useRef<ReadonlySet<string>>(new Set())
  const reading = useRef<Promise<unknown>>(Promise.resolve())
  // Asked when its turn comes: it may have been opened, or the access withdrawn, while another was read.
  const settled = useStableCallback(async (task: TaskSummary) => !may(task) || (await read(task.id)))
  useEffect(() => {
    const wasLive = before.current
    before.current = new Set(tasks.filter(live).map(task => task.id))
    if (!tasks.some(task => task.status === 'running')) return
    for (const task of tasks) {
      if (!wasLive.has(task.id) || live(task)) continue
      reading.current = reading.current.then(async () => {
        for (let tries = 1; !(await settled(task)) && tries < TRIES; tries++) await new Promise(done => setTimeout(done, TRY_AGAIN_MS))
      })
    }
  }, [tasks, settled])
}

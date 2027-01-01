import { onTestFinished } from 'vitest'
import { briefBlocking, onBlocking } from '@latch-code/core/node-kit'

/** Counts from here on how often the rows of a session at rest were read by somebody who did not wait for them. */
export function readsAtOnce(): () => number {
  const brief = () => briefBlocking().get('store.load.now')?.count ?? 0
  const before = brief()
  let long = 0
  onTestFinished(onBlocking(({ label }) => void (label === 'store.load.now' && long++)))
  return () => brief() - before + long
}

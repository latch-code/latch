/** Starting a process again when the system had nothing left for it. */
import { setTimeout as sleep } from 'node:timers/promises'
import { ConnectionClosed } from '../wires/process.ts'
import { codeOf } from './errors.ts'

const WAITS_MS = [1_000, 3_000]
/** No process, no file handle, no memory: what passes as other programs end. */
const SCARCE = new Set(['EAGAIN', 'EMFILE', 'ENFILE', 'ENOMEM'])

/** `error` or what it was made of (`cause`) is a start the system refused for want of something. */
function scarce(error: unknown): boolean {
  const cause = error instanceof Error && error.cause !== undefined ? error.cause : error
  // Node ends the message of a failed spawn with its code.
  const code =
    cause instanceof ConnectionClosed ? (cause.info.reason === 'spawn' ? cause.info.error?.split(' ').at(-1) : undefined) : codeOf(cause)
  return code !== undefined && SCARCE.has(code)
}

/** Runs `start`, again after one and after three seconds while the system is short of something. `signal` ends the waiting. */
export async function retryStart<T>(start: () => Promise<T>, signal: AbortSignal): Promise<T> {
  for (const wait of WAITS_MS) {
    try {
      return await start()
    } catch (error) {
      if (!scarce(error) || signal.aborted) throw error
      const waited = await sleep(wait, true, { signal, ref: false }).catch(() => false)
      if (!waited) throw error
    }
  }
  return start()
}

/** A prompt an agent refused because a turn of its own still runs: nothing of it was taken, so it may be sent again. */
import { setTimeout as delay } from 'node:timers/promises'
import { RPC, RpcError } from '../protocol.ts'
import type { Run } from './types.ts'

const WAITS_MS = [1_000, 2_000, 3_000, 4_000] as const
const stopped = () => new RpcError(RPC.cancelled, 'Cancelled before the agent took the prompt')

/** `refused`: the agent says so by a code of its own. Once the turn showed anything, or was stopped, it is not sent again. */
export async function sendWhenFree(
  run: Run,
  refused: (error: RpcError) => boolean,
  send: () => Promise<unknown>,
  waits: readonly number[] = WAITS_MS,
): Promise<unknown> {
  for (const wait of waits) {
    try {
      return await send()
    } catch (error) {
      if (!(error instanceof RpcError && refused(error)) || run.firstOutputAt !== undefined) throw error
    }
    // The refusal crossed a stop: nothing was taken, so there is nothing to say about it.
    if (run.cancelRequested) throw stopped()
    // A stop aborts this, as it does a turn still preparing its attachments.
    const { signal } = (run.attachmentController ??= new AbortController())
    await delay(wait, undefined, { signal }).catch(() => {
      throw stopped()
    })
  }
  return send()
}

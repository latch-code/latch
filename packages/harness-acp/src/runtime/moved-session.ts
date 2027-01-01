import { isAbsolute } from 'node:path'
import { escapeSecurityText } from '@latch-code/protocol'
import { RPC, RpcError, sessionList } from '../protocol.ts'
import { sameDirectory } from '../wires/opencode.ts'
import type { Live } from './types.ts'

const LOOKUP_MS = 10_000
const LOOKUP_PAGES = 20

/**
 * Why a session could not be opened again in `cwd`: where the harness's own list has it in another folder, the same
 * failure with that folder as its reason, otherwise `error` as it came. OpenCode answers with invalid parameters for a
 * session of another folder (2.7.0). The list is read, and nothing in the other folder is opened.
 */
export async function movedSession(
  error: unknown,
  live: Live,
  sessionId: string,
  cwd: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<unknown> {
  if (!(error instanceof RpcError) || (error.code !== RPC.notFound && error.code !== RPC.invalidParams) || !live.capabilities.list)
    return error
  const until = AbortSignal.any([signal, AbortSignal.timeout(Math.min(LOOKUP_MS, timeoutMs))])
  try {
    let cursor: string | undefined
    for (let pages = 0; pages < LOOKUP_PAGES; pages++) {
      const page = sessionList.parse(await live.wire.request('session/list', cursor ? { cursor } : {}, timeoutMs, until))
      const folder = page.sessions.find(row => row.sessionId === sessionId)?.cwd
      if (folder !== undefined) {
        if (!isAbsolute(folder) || sameDirectory(folder, cwd)) return error
        return new RpcError(RPC.notFound, error.message, { lostReason: `它现在属于文件夹「${escapeSecurityText(folder)}」` })
      }
      if (!page.nextCursor || page.nextCursor === cursor) return error
      cursor = page.nextCursor
    }
  } catch {
    // The list is a courtesy: without it the failure stands as it was.
  }
  return error
}

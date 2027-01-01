/** What Cursor does over ACP by methods of its own. */
import type { AcpDialectFactory } from '../dialect.ts'

/** Cursor may send its todo list as a request, whose answer it does not read. Without one it writes the refusal into the session. */
export const cursorDialect: AcpDialectFactory = io => ({
  support: () => ({}),
  answer(method, params) {
    if (method !== 'cursor/update_todos') return undefined
    io.report(method, params)
    return Promise.resolve({})
  },
})

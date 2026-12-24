'use strict'

/**
 * One push for the changes of one turn. The list of computers changes two or three times in a row when a computer
 * comes online (its state, its name, what waits there) and many times a second while a file is uploaded to one; each
 * push builds the whole view, crosses to the page and is checked there. What the page needs is the view after the last
 * of them. `list` (every window hears it) stands over `attention` (this Mac's page alone) when both happened.
 * The flush runs in a microtask, so it still goes out before the reply to the request that caused the change. What it
 * throws is dropped, as the callers dropped it when each change was pushed at once.
 * @param {(kind: 'list' | 'attention') => void} flush
 * @param {(run: () => void) => void} [defer]
 * @returns {(kind?: 'list' | 'attention') => void}
 */
function coalesceChanges(flush, defer = queueMicrotask) {
  /** @type {'list' | 'attention' | undefined} */
  let pending
  return (kind = 'list') => {
    const first = pending === undefined
    if (pending !== 'list') pending = kind === 'attention' ? 'attention' : 'list'
    if (!first) return
    defer(() => {
      const due = pending
      pending = undefined
      if (!due) return
      try {
        flush(due)
      } catch {
        // A window that closed between the change and its push is nobody's error, and nothing here may reach the
        // process as an uncaught exception: the callers that reported the changes have long returned.
      }
    })
  }
}

module.exports = { coalesceChanges }

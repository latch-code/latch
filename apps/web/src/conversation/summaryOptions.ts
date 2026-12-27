import { createContext } from 'react'

/** What this device may do with a turn's changes. `read-only`: no way to run anything here. */
export interface TurnSummaryOptionsValue {
  undo: 'open' | 'read-only'
  /** Only the change cards need to recheck the session's write state and refreshed lists. */
  records?: { active: boolean; revision: string }
  /** No connection to the Host: nothing can be written, as the 改动 tab says too. */
  offline?: boolean
  /** The session's records are still being read: which turns changed what is not known yet. */
  unread?: boolean
  /** Reads the session's records and lists again: an undo changes what every turn can do. */
  refresh: () => void
}

export const TurnSummaryOptions = createContext<TurnSummaryOptionsValue>({ undo: 'open', refresh: () => {} })

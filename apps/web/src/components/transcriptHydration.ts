import { createContext } from 'react'

/**
 * What the transcript draws although it is folded away: everything while in-session find is open (`FindBar` searches
 * the page), and the row `reveal` aims at.
 */
export interface TranscriptHydration {
  forceMount: boolean
  revealMessageId?: string | undefined
}

export const TranscriptHydrationContext = createContext<TranscriptHydration>({ forceMount: false })

import { createContext } from 'react'
import type { Message } from '@latch-code/protocol'

/** Defer large closed disclosures until opened, searched or targeted by reveal. */
export const DEFER_WORK_STEPS = 24

export function messageContainsId(message: Pick<Message, 'id' | 'subagent'>, id: string): boolean {
  return message.id === id || message.subagent?.steps.some(step => messageContainsId(step, id)) === true
}

/**
 * What the transcript draws although it is folded away: everything while in-session find is open (`FindBar` searches
 * the page), and the row `reveal` aims at.
 */
export interface TranscriptHydration {
  forceMount: boolean
  revealMessageId?: string | undefined
}

export const TranscriptHydrationContext = createContext<TranscriptHydration>({ forceMount: false })

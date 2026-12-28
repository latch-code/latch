import type { Space } from '../sessions.ts'

/** The buttons of the rail's middle group. */
export type RailPlace = Space | 'inbox' | 'board' | 'schedules' | 'marketplace'

export interface RailState {
  board: boolean
  marketplace: boolean
  /** This Mac's own page. It stays set under another computer's stage, where it says nothing. */
  inbox: boolean
  schedules: boolean
  /** Another computer on stage, and whether 需要你 is what it shows. */
  remote?: { inbox: boolean } | undefined
  /** The pages this device has a button for. */
  offered: { schedules: boolean; marketplace: boolean }
  /** The list in the column, and the one a hover previews over it. */
  lens: Space
  peek?: Space | undefined
}

/** The one lit button: the page on stage where the rail has a button for it, else the list that is shown. */
export function railLit({ board, marketplace, inbox, schedules, remote, offered, lens, peek }: RailState): RailPlace {
  const list = peek ?? lens
  if (board) return 'board'
  if (marketplace) return offered.marketplace ? 'marketplace' : list
  if (remote) return remote.inbox ? 'inbox' : list
  if (inbox) return 'inbox'
  return schedules && offered.schedules ? 'schedules' : list
}

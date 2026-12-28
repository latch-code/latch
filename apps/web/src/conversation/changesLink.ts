import { createContext, useContext, useMemo } from 'react'
import type { FileDiff } from '@latch-code/protocol'
import { FileSession } from '../components/FileChip.tsx'
import { FileOpenContext } from '../preview/fileContext.ts'

/** Where a line of the conversation points in 改动: a turn, and within it a file. */
export interface ChangesTarget {
  turnId?: string
  root?: string
  path?: string
}

/** A specific recorded tool diff opened from a work row into the right panel. */
export interface ToolDiffTarget {
  messageId: string
  diffIndex: number
  diff: FileDiff
  rootId?: string
}

/** Where a conversation turn's generated-files card opens in the 生成文件 panel. */
export interface OutputsOpenTarget {
  turnId?: string
  messageId?: string
}

/** The conversation's way into the right panel's changes. */
export interface ChangesLink {
  open: (target: ChangesTarget) => void
  /** A turn alone can be opened: the 改动 tab is there, not only a file's history. */
  turns?: boolean
}

export const ChangesLinkContext = createContext<ChangesLink | null>(null)
export const ToolDiffOpenContext = createContext<((target: ToolDiffTarget) => void) | null>(null)
export const OutputsOpenContext = createContext<((target?: OutputsOpenTarget) => void) | null>(null)

/** In-workbench panel jump from a bound pull request or repository commit link inside a conversation. */
export interface DeliveryLink {
  openPullRequest?: () => void
  openCommit?: (commitSha: string) => void
}
export const DeliveryLinkContext = createContext<DeliveryLink | null>(null)

/** The shell's link, or, where no shell provides one (a transcript alone), the session's per-file history. */
export function useChangesLink(): ChangesLink | null {
  const shell = useContext(ChangesLinkContext)
  const session = useContext(FileSession)
  const openFile = useContext(FileOpenContext)
  return useMemo(() => {
    if (shell) return shell
    if (!session || !openFile) return null
    return {
      open: target => {
        if (target.path)
          openFile({ sessionId: session.id, reference: target.path, ...(target.root ? { rootId: target.root } : {}), view: 'changes' })
      },
    }
  }, [shell, session, openFile])
}

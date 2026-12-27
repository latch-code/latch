import type { TaskSummary } from '@latch-code/protocol'
import { currentShell, shellComputers } from '../core/shell.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'

export function canOfferCloudHandoff(shell: ShellState, source?: TaskSummary): boolean {
  const desktop = currentShell()
  if (!desktop || desktop.remote || shell.layer) return false
  const api = shellComputers()
  if (!api?.cloudHandoff || !api?.inspectCloudHandoff) return false
  const computers = shell.desktopComputers?.computers ?? []
  if (!computers.some(item => !item.local)) return false
  if (source) return !!shell.route.projectId && shell.route.projectId === source.workspaceId && !shell.route.inbox && !shell.board
  if (shell.route.projectId || shell.route.inbox) return false
  // A Code session and a personal Agent's chat are both open sessions. The pages of 我的 Agent (overview, rooms, an
  // Agent with no chat yet) keep the last selected session's id without showing it, so they have nothing to hand off.
  return shell.route.entry === 'sessions' && !shell.route.start && !shell.board && Boolean(shell.selectedId)
}

/** The other computers this Mac is paired with, by id; undefined until the desktop app has sent its list. */
export function pairedComputerIds(shell: ShellState): string[] | undefined {
  return shell.desktopComputers?.computers.filter(item => !item.local).map(item => item.hostId)
}

/** What a handoff from this window is keyed by: the open session. */
export function cloudHandoffSourceKey(shell: ShellState): string {
  return shell.selectedId ?? 'default'
}

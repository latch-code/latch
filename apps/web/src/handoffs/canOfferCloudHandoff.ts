import { currentShell, shellComputers } from '../core/shell.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'

export function canOfferCloudHandoff(shell: ShellState): boolean {
  const desktop = currentShell()
  if (!desktop || desktop.remote || shell.layer) return false
  const api = shellComputers()
  if (!api?.cloudHandoff || !api?.inspectCloudHandoff) return false
  const computers = shell.desktopComputers?.computers ?? []
  if (!computers.some(item => !item.local)) return false
  if (shell.route.entry === 'sessions' && !shell.route.start && !shell.board && shell.selectedId) return true
  if (shell.route.entry === 'agents' && shell.selectedId) return true
  return false
}

/** What a handoff from this window is keyed by: the open session, else the Agent whose chat is open. */
export function cloudHandoffSourceKey(shell: ShellState): string {
  return shell.selectedId ?? (shell.route.entry === 'agents' ? shell.route.myAgent?.id : undefined) ?? 'default'
}

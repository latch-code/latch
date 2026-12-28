import { currentShell } from '../core/shell.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { reachesHost } from './connection.ts'
import { readsAgents } from './model.ts'

/**
 * Whether the 「+」 over the Agent list is the menu that offers 新建 Agent, here and on the other computers: in this
 * computer's own desktop window, beside at least one other. The button beside 总览 then steps back, so one sidebar shows
 * one way to make an Agent.
 */
export function listOffersNewAgent(
  shell: Pick<ShellState, 'snapshot' | 'access' | 'connection' | 'layer' | 'desktopComputers' | 'computerFocus'>,
): boolean {
  return (
    !shell.layer
    && !currentShell()?.remote
    && !shell.computerFocus
    && !!shell.desktopComputers?.computers.some(computer => !computer.local)
    && shell.access.scopes.has('run')
    && readsAgents(shell.snapshot)
    && reachesHost(shell.connection)
  )
}

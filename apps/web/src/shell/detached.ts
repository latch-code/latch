import type { RunPlace } from '../panel/terminal/runs.ts'
import { SHELL_COPY } from './copy.ts'
import type { ShellState } from './useShellLayout.tsx'

type Catalog = NonNullable<ShellState['snapshot']['catalog']>

/** The project a command outside any session goes to, typed in or run: the Host's default one. */
export function detachedWorkspace(catalog: Pick<Catalog, 'defaults' | 'workspaces'>): RunPlace {
  const workspaceId = catalog.defaults.workspaceId ?? 'default'
  const workspace = catalog.workspaces.find(item => item.id === workspaceId)
  const unavailable = workspace ? workspace.unavailable : SHELL_COPY.defaultFolderMissing
  return { workspaceId, ...(unavailable ? { unavailable } : {}) }
}

import { useEffect, useState } from 'react'
import { readsProjectFiles, type ProjectLedgerView, type ProjectLedgerInput, type ProjectLedgerReceipt } from '@latch-code/protocol'
import { errorMessage } from '../core/api.ts'
import { snapshotAuthority } from '../core/useHarness.ts'
import type { ShellState } from './useShellLayout.tsx'

const EMPTY: ProjectLedgerView = { revision: 0, proposals: [], excerpts: [], decisions: [] }
export const projectPath = (project: string) => 'workspaces/' + encodeURIComponent(project) + '/'
export async function postLedger(shell: ShellState, project: string, input: ProjectLedgerInput) {
  const path = input.kind === 'transition' ? 'proposals/' + encodeURIComponent(input.proposalId) + '/transition' : input.kind + 's'
  const answer = await shell.api<ProjectLedgerReceipt>(projectPath(project) + path, { method: 'POST', body: input })
  return answer?.requestId === input.requestId && !!answer.id && Number.isSafeInteger(answer.revision) ? answer : undefined
}
/** `kept` is the last answer of the same authorized page: rows it placed stand there again while it is read anew. */
export function useProjectLedger(shell: ShellState, project: string, open = true, kept?: { key: string; value: ProjectLedgerView }) {
  const { api, snapshot, catalog } = shell
  const summary = snapshot.projectCoordinators?.find(row => row.projectId === project)
  const online = shell.connection === 'connected'
  const visible =
    !!project
    && project !== 'default'
    && !!catalog?.features?.projectLedger
    && readsProjectFiles(snapshot.device.dataScope)
    && shell.access.scopes.has('view')
  const milestone = summary?.milestone ?? 0
  const full = snapshot.device.dataScope === 'all'
  const key = JSON.stringify([snapshotAuthority(snapshot), project, milestone])
  const [result, set] = useState<{ key: string; value?: ProjectLedgerView; error?: string } | undefined>(kept)
  const [tick, bump] = useState(0)

  const index = summary?.proposals?.map(x => x.state).join()
  const revision = summary?.ledgerRevision
  const active = visible && open && online
  useEffect(() => {
    if (!active || (!revision && !tick)) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const load = async () => {
      try {
        const value = await api<ProjectLedgerView>(projectPath(project) + 'ledger', { signal: controller.signal })
        if (controller.signal.aborted) return
        set({ key, value })
        if (index && value.proposals.some(p => p.state === 'running' && !p.failed && (p.sessionId || !full)))
          timer = setTimeout(() => void load(), 3000)
      } catch (err) {
        if (!controller.signal.aborted) set({ key, error: errorMessage(err) })
      }
    }
    void load()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [api, key, project, active, revision, tick, index, full])
  const data = !active ? undefined : !revision && !tick ? { key, value: EMPTY } : result?.key === key ? result : undefined
  return {
    value: data?.value,
    kept: data?.value && { key, value: data.value },
    error: data?.error,
    reload: () => bump(n => n + 1),
    visible,
    online,
    summary,
    milestone,
    canWrite: active && !!data?.value && shell.access.scopes.has('run'),
  }
}
export type LedgerController = ReturnType<typeof useProjectLedger>

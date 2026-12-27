import { useMemo } from 'react'
import {
  projectSessionEligible,
  type AppSnapshot,
  type AgentRoomSummary,
  type SessionSourceVersion,
  type TaskSummary,
} from '@latch-code/protocol'
import { snapshotAuthority } from '../../core/useHarness.ts'
import { defineCopy } from '../../core/i18n.ts'
import type { ShellState } from '../../shell/useShellLayout.tsx'
import type { SessionSelectionIntent } from '../../shell/useSessionController.ts'
import { roomAddress, type RoomAddress } from './roomAddress.ts'
import { sourceCurrent } from './evidence.ts'
import { destinationChoices } from './sourcePresentation.ts'

const COPY = defineCopy(
  {
    draft: '已加入原会话草稿，请核对后发送。',
    unavailable: '未加入草稿。请在聊天室的决定下点「带回项目」，重新核对目标会话。',
  },
  {
    draft: 'Added to your draft. Review before sending.',
    unavailable: 'Draft unchanged. In the room, choose “Take to project” under the decision and check the destination again.',
  },
)

function eligible(task: TaskSummary, project: string) {
  return projectSessionEligible(task, project) && !task.archived && !task.permissionDrift && !task.worktree?.removed
}

export function useRoomDestinations(shell: ShellState, project: string | undefined) {
  const {
    snapshot: { tasks, items },
    catalog,
  } = shell
  return useMemo(() => {
    if (!project || project === 'default' || !catalog?.workspaces.some(item => item.id === project)) return { candidates: [], choices: [] }
    const candidates = tasks.filter(t => eligible(t, project)).toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    return { candidates, choices: destinationChoices(catalog, candidates, items ?? []) }
  }, [catalog, tasks, items, project])
}

/** Do not retain a task, transcript or room in a delayed leave callback. Recheck both ends
 * against the active snapshot after the room receipt and again after any editor guard. */
export function draftDestination(
  authority: string,
  room: RoomAddress,
  project: string,
  target: SessionSourceVersion,
): NonNullable<SessionSelectionIntent['destination']> {
  const { id, workspaceId } = room
  const address = roomAddress(room)
  return {
    unavailable: COPY.unavailable,
    matches(snapshot: AppSnapshot, selected: string | null) {
      if (
        target.sessionId !== selected
        || authority !== snapshotAuthority(snapshot)
        || snapshot.device.dataScope !== 'all'
        || !snapshot.device.scopes.includes('run')
        || !snapshot.device.scopes.includes('view')
      )
        return false
      const current = snapshot.agentRooms?.find(item => item.id === id)
      if (!current || current.archived || roomAddress(current) !== address || (workspaceId && workspaceId !== project)) return false
      if (project === 'default' || !snapshot.catalog?.workspaces.some(item => item.id === project)) return false
      const task = snapshot.tasks.find(item => item.id === selected)
      return !!task && eligible(task, project) && sourceCurrent(task, target)
    },
  }
}

export function continueInDraft(shell: ShellState, room: AgentRoomSummary, project: string, target: SessionSourceVersion, text: string) {
  const destination = draftDestination(snapshotAuthority(shell.snapshot), room, project, target)
  shell.choose(target.sessionId, () => shell.setToast({ text: COPY.draft, tone: 'ok' }), { appendDraft: text, destination })
}

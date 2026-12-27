import { useLayoutEffect, type RefObject } from 'react'
import type { ShellState } from './useShellLayout.tsx'

/** The body can arrive after the notification. Remove only its duplicate bubble when the actual
 * request appears in this computer's project. This neither marks it read nor settles it. */
export function useProjectDecisionToast(
  shell: Pick<ShellState, 'onStage' | 'approvalToast' | 'dismissApprovalToast'> & { route: Pick<ShellState['route'], 'projectId'> },
  panel: RefObject<HTMLElement | null>,
  sessionId: string | undefined,
  approvalId: string | undefined,
  questionId: string | undefined,
) {
  const { approvalToast: toast, dismissApprovalToast } = shell
  const eventId =
    shell.onStage
    && shell.route.projectId
    && sessionId
    && toast?.sessionId === sessionId
    && toast.category === 'decision'
    && (approvalId ? toast.approvalId === approvalId : questionId && toast.questionId === questionId)
      ? toast.eventId
      : undefined
  useLayoutEffect(() => {
    const element = panel.current
    if (!eventId || !element) return undefined
    let current = true
    const observer = new IntersectionObserver(([entry]) => {
      if (current && entry?.isIntersecting && element.isConnected && !element.closest('[hidden],[inert]')) dismissApprovalToast(eventId)
    })
    observer.observe(element)
    return () => {
      current = false
      observer.disconnect()
    }
  }, [eventId, panel, dismissApprovalToast])
}

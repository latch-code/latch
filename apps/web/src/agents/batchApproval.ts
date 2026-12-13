import type { Approval, TaskSummary } from '@latch-code/protocol'
import { hasHiddenCharacters } from '../components/VisibleText.tsx'
import { approvalCommand, toolHeading } from '../conversation.ts'
import type { ApprovalStatus } from '../composer/ApprovalDrawer.tsx'
import type { ApprovalGate } from '../core/permissions.ts'

export interface BatchApprovalItem {
  approval: Approval
  optionId: string | undefined
  taskId: string
  taskTitle: string
  agentName?: string | undefined
  action: string
  riskKind: 'R1' | 'R2' | 'advisory'
  pluginName?: string | undefined
}

function approvalHasHiddenText(approval: Approval, action: string): boolean {
  const diffs = approval.tool?.diffs ?? []
  return (
    [action, approval.toolName, approval.reason, approval.subagent, approval.tool?.input ?? approval.arguments].some(text =>
      hasHiddenCharacters(text),
    ) || diffs.some(diff => hasHiddenCharacters(diff.path) || hasHiddenCharacters(diff.newText) || hasHiddenCharacters(diff.oldText))
  )
}

/**
 * Collects pending approvals across `tasks` that this device is permitted to allow once in a single batch review.
 * Approvals that are uncertain, already in flight, missing an `allow_once` option on this device, or carrying hidden
 * Unicode characters stay out of batch approval so they are reviewed individually.
 */
export function collectBatchApprovals(input: {
  approvals: readonly Approval[]
  tasks: readonly TaskSummary[]
  gateFor: (approval: Approval) => ApprovalGate
  statuses: ReadonlyMap<string, ApprovalStatus>
  busy: ReadonlyMap<string, string>
  agentNameFor?: ((task: TaskSummary) => string | undefined) | undefined
}): BatchApprovalItem[] {
  const taskById = new Map(input.tasks.map(task => [task.id, task]))
  const items: BatchApprovalItem[] = []
  for (const approval of input.approvals) {
    const task = taskById.get(approval.sessionId)
    if (!task) continue
    if (input.busy.has(approval.id) || input.statuses.get(approval.id)?.uncertain) continue
    const gate = input.gateFor(approval)
    const allowOnce = gate.options.find(option => option.kind === 'allow_once')
    if (!allowOnce) continue
    const external = task.harnessId !== 'standard'
    const command = approval.tool?.kind === 'execute' ? approvalCommand(approval.tool, approval.arguments)?.command : undefined
    const action = command ?? toolHeading(approval.tool, approval.toolName, external)
    if (approvalHasHiddenText(approval, action)) continue
    items.push({
      approval,
      optionId: gate.explicit ? allowOnce.id : undefined,
      taskId: task.id,
      taskTitle: task.title || '',
      agentName: input.agentNameFor?.(task),
      action,
      riskKind: approval.advisory ? 'advisory' : approval.risk === 'R1' ? 'R1' : 'R2',
      pluginName: approval.plugin?.name,
    })
  }
  return items
}

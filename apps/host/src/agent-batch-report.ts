import { redactKnownSecrets } from '@latch-code/core/node-kit'
import type { AgentBatchItem, TaskDetail } from '@latch-code/protocol'
import type { AgentMentions } from './agent-mentions.ts'
import type { Handoffs } from './handoffs.ts'
import type { DeviceCaller } from './routes/registry.ts'
import { readyNotificationId } from './notifications.ts'
import type { BatchReport } from './agent-batches.ts'

/** Use the access-filtered views for all content. Start IDs never leave the Host. */
export async function batchReport(
  caller: DeviceCaller,
  owner: string,
  session: string,
  requests: ReadonlySet<string>,
  deps: {
    handoffs: Handoffs
    mentions: AgentMentions
    /** The session's user messages, which may come with other rows, and its summary of the same moment. */
    inputs: (id: string) => Promise<Pick<TaskDetail, 'summary' | 'messages'>>
    project: (id: string) => string
    peer: (id: string) => string
  },
) {
  const reports = new Map<string, BatchReport>()
  const { handoffs, mentions } = deps
  const runs = new Map<string, string>()
  const [peers, links] = await Promise.all([mentions.list(caller, owner, requests, runs), handoffs.list(caller, session, requests)])
  for (const item of peers) {
    if (item.initiator !== 'agent' || item.sourceSessionId !== session) continue
    const status =
      item.status === 'completed'
        ? 'returned'
        : item.status === 'sending'
          ? 'starting'
          : item.status === 'interrupted'
            ? 'failed'
            : item.status
    const runId = runs.get(item.id)
    reports.set(item.requestId, {
      view: {
        id: item.id,
        kind: 'consult',
        name: redactKnownSecrets(deps.peer(item.targetAgentId)),
        goal: item.text,
        status,
        mentionId: item.id,
        ...(status === 'returned' && runId && item.targetSessionId
          ? { completionEventId: readyNotificationId(item.targetSessionId, runId) }
          : {}),
        ...(item.consultationMode ? { mode: item.consultationMode } : {}),
        ...(item.targetSessionId ? { targetSessionId: item.targetSessionId } : {}),
        ...(item.reply && status === 'returned' ? { summary: item.reply.text.slice(0, 1024) } : {}),
      },
    })
  }
  const metadata = new Map(handoffs.batchInfo(owner, session, requests).map(info => [info.id, info]))
  for (const item of links) {
    const info = metadata.get(item.id)
    if (!info || item.contentRemoved || item.requirements === undefined) continue
    const target = item.targetSessionId
    const { outcome, delivery } = info
    let status: AgentBatchItem['status']
    let cancelRunId: string | undefined
    let runId = info.runId
    if (item.status === 'returned' && outcome === 'unknown') status = 'unknown'
    else if (item.status === 'returned' && outcome)
      status = outcome === 'cancelled' ? 'cancelled' : outcome === 'failed' || outcome === 'interrupted' ? 'failed' : 'returned'
    else if (item.status === 'start-failed') status = 'failed'
    else if (item.status === 'closed' || item.status === 'withdrawn') status = 'cancelled'
    else if (item.status === 'starting') status = 'starting'
    // A person can hand back a note before the worker actually finishes.
    else if ((item.status === 'started' || item.status === 'returned') && target) {
      const inputs = await deps.inputs(target).catch(() => undefined)
      const prompt = inputs?.messages.find(m => m.role === 'user' && m.requestId === info.startRequestId)
      const current = inputs?.summary
      runId = prompt?.turnId
      status = 'unknown'
      if (
        current
        && prompt
        && prompt.turnId
        && current.runId === prompt.turnId
        && (current.status === 'running' || current.status === 'waiting-approval')
      ) {
        status = current.status
        cancelRunId = prompt.turnId
      } else if (current && prompt && inputs?.messages.findLast(m => m.role === 'user' && !m.steered)?.id === prompt.id) {
        if (current.runOutcome === 'failed' || current.runOutcome === 'interrupted') status = 'failed'
        else if (current.runOutcome === 'cancelled') status = 'cancelled'
        else if (current.runOutcome === 'completed') status = item.status === 'returned' ? 'returned' : 'completed'
        else if (current.status === 'running' || current.status === 'waiting-approval') status = current.status
      }
    } else status = 'unknown'
    reports.set(item.requestId, {
      view: {
        id: item.id,
        kind: 'code',
        handoffId: item.id,
        ...(target && runId && (status === 'completed' || status === 'returned')
          ? { completionEventId: readyNotificationId(target, runId) }
          : {}),
        name: redactKnownSecrets(deps.project(item.target.projectId ?? 'default')),
        goal: redactKnownSecrets(item.requirements),
        status,
        worktree: !!item.target.worktree,
        ...(target ? { targetSessionId: target } : {}),
        ...(item.result?.summary ? { summary: redactKnownSecrets(item.result.summary).slice(0, 1024) } : {}),
        ...(delivery && delivery !== 'dropped'
          ? { delivery: delivery === 'carry' ? 'carry' : delivery === 'sent' || delivery === 'carried' ? 'sent' : 'pending' }
          : {}),
      },
      ...(cancelRunId ? { cancelRunId } : {}),
    })
  }
  return reports
}

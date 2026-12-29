import type { AgentRoomMessage, AgentRoomMessageStatus, AgentRoomRemoteStatus, AgentRoomWaiting } from '@latch-code/protocol'
import { ChevronRightGlyph, Icon } from '@latch-code/ui'
import { escapeHiddenCharacters, VisibleText } from '../../components/VisibleText.tsx'
import { defineCopy, useLocale } from '../../core/i18n.ts'

const COPY = defineCopy(
  {
    sending: '正在启动',
    running: '正在处理',
    'waiting-approval': '等待审批',
    completed: '已回复',
    failed: '回应失败',
    cancelled: '已停止',
    unknown: '结果未知',
    prepared: '待投递',
    offline: '已离线',
    interrupted: '已中断',
    queued: '排队中',
    missing: '暂无进度',
    locate: '定位发言',
  },
  {
    sending: 'Starting',
    running: 'Working',
    'waiting-approval': 'Awaiting approval',
    completed: 'Replied',
    failed: 'Reply failed',
    cancelled: 'Stopped',
    unknown: 'Outcome unknown',
    prepared: 'Ready to send',
    offline: 'Offline',
    interrupted: 'Interrupted',
    queued: 'Queued',
    missing: 'No update yet',
    locate: 'Locate message',
  },
)

interface AnswerStep {
  agentId: string
  name: string
  status: AgentRoomMessageStatus | AgentRoomRemoteStatus | 'queued' | 'missing'
  messageId?: string
}
export type AnswerProgress = readonly AnswerStep[]

/** Every handoff links to an earlier message. A retry supersedes that member's step under the same answer only. */
export function roomAnswerProgress(
  messages: readonly AgentRoomMessage[],
  waiting: readonly AgentRoomWaiting[] | undefined,
  agents: ReadonlyMap<string, { name: string }>,
): Map<string, AnswerProgress> {
  const answers = new Map<string, Map<string, AnswerStep>>()
  const byTrigger = new Map<string, Map<string, AnswerStep>>()
  for (const message of messages) {
    if (message.author.kind === 'person' && message.plan?.mode === 'answer') {
      if (message.status === 'sending' || message.status === 'unknown') continue
      const steps = new Map<string, AnswerStep>()
      for (const agentId of message.plan.responders) {
        // A missing in-memory queue after a Host restart is not evidence that the member started.
        steps.set(agentId, { agentId, name: agents.get(agentId)?.name ?? 'Agent', status: 'missing' })
      }
      answers.set(message.id, steps)
      byTrigger.set(message.id, steps)
    } else if (message.author.kind === 'agent' && message.triggerMessageId) {
      const steps = byTrigger.get(message.triggerMessageId)
      if (!steps) continue
      byTrigger.set(message.id, steps)
      const { agentId, agentName } = message.author
      steps.set(agentId, {
        agentId,
        name: agents.get(agentId)?.name ?? agentName ?? 'Agent',
        status: message.remote?.status ?? message.status ?? 'unknown',
        messageId: message.id,
      })
    }
  }
  for (const { agentId, messageId, fromAgentId } of waiting ?? []) {
    const steps = byTrigger.get(messageId)
    if (!steps) continue
    const prior = steps.get(agentId)
    // Someone already working on the answer may also have a follow-up queued behind that turn.
    if (prior?.messageId && (!fromAgentId || prior.status !== 'completed')) continue
    steps.set(agentId, { agentId, name: agents.get(agentId)?.name ?? prior?.name ?? 'Agent', status: 'queued' })
  }
  return new Map(Array.from(answers, ([id, steps]) => [id, Array.from(steps.values())]))
}

/** Streaming text and tool activity do not change a person's answer or its progress links. */
export function sameAnswerProgress(a: AnswerProgress | undefined, b: AnswerProgress | undefined): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  return a.every((left, i) => {
    const right = b[i]
    return left.agentId === right.agentId && left.name === right.name && left.status === right.status && left.messageId === right.messageId
  })
}

export function RoomAnswerProgress({
  progress,
  onJumpToMessage,
}: {
  progress: AnswerProgress
  onJumpToMessage: (messageId: string) => void
}) {
  useLocale()
  return (
    <div className="agent-room-answer-progress" aria-live="polite">
      {progress.map(({ agentId, name, status, messageId }) => {
        const label = COPY[status]
        const content = (
          <>
            <span className="agent-room-answer-name">
              <VisibleText text={name} />
            </span>{' '}
            <span>{label}</span>
          </>
        )
        return messageId ? (
          <button
            key={agentId}
            type="button"
            className="agent-room-answer-step"
            data-status={status}
            aria-label={escapeHiddenCharacters(name) + ' ' + label + ' · ' + COPY.locate}
            title={COPY.locate}
            onClick={() => onJumpToMessage(messageId)}>
            {content}
            <Icon icon={ChevronRightGlyph} size={12} />
          </button>
        ) : (
          <span key={agentId} className="agent-room-answer-step" data-status={status}>
            {content}
          </span>
        )
      })}
    </div>
  )
}

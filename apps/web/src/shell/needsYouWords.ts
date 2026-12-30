import { EVIDENCE_COPY } from '../agents/collaboration/evidence.ts'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'
import type { NeedsYouItem } from '../core/needsYou.ts'
import { notificationDescription } from '../core/notificationCenter.ts'

const COPY = defineCopy(
  {
    roomQuestion: '成员需要你确认',
    reply: '审核外部回复',
    proposal: '项目提议',
    governance: '检查项目环境与预算',
    verification: '核对只读检查结果',
    proof: '核对交付证据',
    resume: '核对统筹的启动结果',
    proposals: (n: number) => `有 ${formatNumber(n)} 条提议可查看`,
    reach: (n: number) => `有 ${formatNumber(n)} 条外面来的消息，确认接不接`,
    startFailed: '派出的任务启动失败',
    startUnknown: '派出的任务启动结果未知',
    withNextMessage: '结果会随你的下一条消息交回 Agent',
    result: '任务已交回，可查看结果',
  },
  {
    roomQuestion: 'A member needs your decision',
    reply: 'Review external reply',
    proposal: 'Project proposal',
    governance: 'Check project environment and budget',
    verification: 'Verify read-only findings',
    proof: 'Review delivery evidence',
    resume: 'Confirm coordinator startup',
    proposals: (n: number) => plural(n, { one: '{n} proposal to review', other: '{n} proposals to review' }),
    reach: (n: number) =>
      plural(n, { one: '{n} outside message to accept or decline', other: '{n} outside messages to accept or decline' }),
    startFailed: 'A dispatched task failed to start',
    startUnknown: 'Check whether a dispatched task started',
    withNextMessage: 'The Agent will receive the result with your next message',
    result: 'A task result is available',
  },
)

const more = (words: string, count: number) => (count > 1 ? words + ' · ' + formatNumber(count) : words)

/** What one thing of 「需要你」 asks for, in the same words on its page and in the lists that lead to it. */
export function needsYouWords(item: NeedsYouItem): string {
  if (item.projectAction) return COPY[item.projectAction.kind]
  if (item.follow) return EVIDENCE_COPY.notice + ' · ' + EVIDENCE_COPY[item.follow.kind]
  if (item.roomDecisionId) return more(COPY.roomQuestion, item.requests)
  if (item.kind === 'proposals') return COPY.proposals(item.requests)
  if (item.kind === 'reach') return COPY.reach(item.requests)
  if (item.kind === 'dispatch') {
    if (item.withNextMessage) return COPY.withNextMessage
    const { kind } = item.notification
    return kind === 'failed' ? COPY.startFailed : kind === 'unknown-outcome' ? COPY.startUnknown : COPY.result
  }
  return item.replyId ? COPY.reply : more(notificationDescription(item.notification), item.requests)
}

export const needsYouTitle = (item: NeedsYouItem): string =>
  item.notification.sessionTitle || item.notification.agentName || needsYouWords(item)

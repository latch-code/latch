/** A turn the agent ends as a normal one, though the last thing in its reply is its program's own error. */
import { editableRow } from '../rows.ts'
import type { TerminatedReply } from '../profiles/index.ts'
import type { AcpTask, Run } from './types.ts'

/** What the conversation says below that error, and the code with it. `login` has the words of any refused login. */
export const TERMINATED: Record<Exclude<TerminatedReply['kind'], 'login'>, { said: (name: string) => string; code?: string }> = {
  service: { said: name => `${name} 的模型服务出错，这一轮没有完成。`, code: 'service-busy' },
  quota: { said: name => `${name} 的额度已用完。`, code: 'usage-limited' },
  context: { said: () => '这个会话的上下文已满。', code: 'context-full' },
  history: { said: name => `${name} 的模型服务不再接受这个会话的历史记录。`, code: 'native-session-rejected' },
  'model-list': { said: name => `${name} 的进程出错，已停止它。` },
  other: { said: name => `${name} 中止了这一轮` },
}

/** No program's error is longer; a reply that ends in a long paragraph is not read past this. */
const PARAGRAPH_LIMIT = 8_000

/**
 * `read` is asked about the last paragraph of the turn's last piece of reply, with nothing but Latch's own lines after
 * it. A piece already settled keeps its ID and is marked failed, like the one still open is when it settles.
 */
export function terminatedReply(
  run: Run,
  task: AcpTask,
  read: ((paragraph: string) => TerminatedReply | undefined) | undefined,
): TerminatedReply | undefined {
  if (!read) return undefined
  const index = task.messages.findLastIndex(row => row.role !== 'system' || row.id === run.userMessageId)
  const row = task.messages[index]
  const text = run.segment ? run.segment.text : row?.role === 'assistant' ? row.text : ''
  const paragraph = text
    .trim()
    .split(/\n\s*\n/u)
    .at(-1)!
  const end = paragraph && paragraph.length <= PARAGRAPH_LIMIT ? read(paragraph) : undefined
  if (end && !run.segment) editableRow(task.messages, index).state = 'failed'
  // What this turn itself attached may be what was refused, and the conversation before it is fine.
  return end?.kind === 'history' && run.attachments?.length ? { kind: 'other' } : end
}

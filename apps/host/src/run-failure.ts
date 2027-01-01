import { redactKnownSecrets, redactSecrets } from '@latch-code/core/node-kit'
import type { Message, RunEnd } from '@latch-code/protocol'

/** What a failure told to another Agent or kept on a room message takes at most. */
export const FAILURE_REASON_CHARS = 400

/** One line of a failure: no known secret, no control character, at most `FAILURE_REASON_CHARS`, never half a character. */
export function failureReasonOf(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const line = redactSecrets(redactKnownSecrets(raw))
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ')
    .trim()
  if (line.length <= FAILURE_REASON_CHARS) return line || undefined
  return `${line.slice(0, FAILURE_REASON_CHARS - 1).replace(/[\uD800-\uDBFF]$/u, '')}…`
}

const END_REASONS: Partial<Record<RunEnd['reason'], string>> = {
  'login-required': '需要登录认证后才能继续运行。',
  'process-exited': 'Agent 进程异常退出。',
  'turn-ended': '回合结束时仍有未完成的工具调用。',
}

/** Why a run ended without an answer, by what its own session shows: the failure written last, else how the run ended. */
export function runFailureReason(
  messages: readonly Pick<Message, 'role' | 'state' | 'errorCode' | 'text'>[],
  runEnd?: Pick<RunEnd, 'reason'>,
): string | undefined {
  const said = messages.findLast(message => message.role === 'system' && (message.state === 'failed' || Boolean(message.errorCode)))?.text
  return failureReasonOf(said) ?? (runEnd ? END_REASONS[runEnd.reason] : undefined)
}

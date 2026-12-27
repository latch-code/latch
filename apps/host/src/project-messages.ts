import { redactKnownSecrets, sha256Hex } from '@latch-code/core/node-kit'
import type { ProjectCoordinatorDetail, ProjectCoordinatorMessage, ProjectCoordinatorProgress, TaskDetail } from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { NATIVE_JSON, nativeJsonFits, nativeJsonGrowth } from './native-json.ts'
import { coordinatorChanged } from './project-coordinators.ts'
import { resultRequestId, resultText } from './agent-code-returns.ts'
import type { Handoffs } from './handoffs.ts'

type Spoken = Pick<ProjectCoordinatorDetail, 'messages' | 'hasOlder' | 'olderEnd'>
type Source = Pick<TaskDetail, 'messages' | 'liveText' | 'liveMessageId'>

function tailStart(text: string, end: number, limit: number) {
  const start = Math.max(0, end - limit)
  // A pair split here would produce two invalid pages for a native decoder.
  return start && /[\uDC00-\uDFFF]/u.test(text[start]) ? start + 1 : start
}

/** Only spoken text. A window cursor addresses a projected message, never a tool record or a raw byte offset. */
export function projectMessages(
  source: Source,
  before: string | null,
  end: number | undefined,
  nativeUnits?: number,
  running?: string,
  returns?: { session: string; replies: Handoffs['projectReplies'] },
): Spoken {
  const messages: ProjectCoordinatorMessage[] = []
  const outside = new Map<string, ProjectCoordinatorMessage>()
  const index = before === null ? source.messages.length : source.messages.findIndex(item => item.id === before)
  if (index < 0 || (end !== undefined && (before === null || !Number.isSafeInteger(end) || end < 1))) throw coordinatorChanged()
  const budget = nativeUnits ?? 96_000
  let left = budget
  let hasOlder = false
  let olderEnd: number | undefined
  for (let i = index - (end === undefined ? 1 : 0); i >= 0; i--) {
    const item = source.messages[i]
    if ((item.role !== 'user' && item.role !== 'assistant') || !item.text) {
      if (i === index) throw coordinatorChanged()
      continue
    }
    if (messages.length === 100 || (messages.length && item.text.length > left)) {
      hasOlder = true
      break
    }
    // Redact first. Cutting the text before redaction could expose a suffix of a known secret.
    const text = redactKnownSecrets(item.text).replace(/\p{Surrogate}/gu, '�')
    const until = i === index ? end! : text.length
    if (i === index && (until >= text.length || /[\uDC00-\uDFFF]/u.test(text[until]))) throw coordinatorChanged()
    const start = tailStart(text, until, messages.length || nativeUnits !== undefined ? left : 512_000)
    messages.push({
      id: item.id,
      role: item.role,
      text: text.slice(start, until),
      ...(item.role === 'user' && (item.origin || item.personalChatInput === 'other') ? { outside: true } : {}),
    })
    const row = messages.at(-1)!
    if (row.outside && item.requestId && !start && until === text.length) outside.set(item.requestId, row)
    if (start) {
      hasOlder = true
      olderEnd = start
      break
    }
    left -= until
  }
  messages.reverse()
  if (returns && outside.size) {
    // Keep the external-material label. Only elide the exact machine envelope, never a user's or an Agent's words.
    for (const item of returns.replies(returns.session, id => outside.has(resultRequestId(id)))) {
      const row = outside.get(resultRequestId(item.id))
      if (!row || row.text !== resultText(item)) continue
      row.text = item.summary
      row.returnedSessionId = item.targetSessionId
    }
  }
  if (before === null && running && source.liveText) {
    const text = redactKnownSecrets(source.liveText).replace(/\p{Surrogate}/gu, '�')
    const start = tailStart(text, text.length, Math.min(32_000, budget))
    messages.push({
      id: source.liveMessageId ?? running,
      role: 'assistant',
      text: (start ? '…' : '') + text.slice(start),
      streaming: true,
    })
  }
  return { messages, ...(hasOlder ? { hasOlder: true } : {}), ...(olderEnd ? { olderEnd } : {}) }
}

/** Keep decisions, memory and history intact. Only the independently pageable messages may give way. */
export function nativeProjectPage(
  fields: Omit<ProjectCoordinatorDetail, 'messages'>,
  window: (units: number) => Spoken,
): ProjectCoordinatorDetail {
  // Reserve room for the validator and the native transport envelope.
  const limit = NATIVE_JSON.body - 16_384
  for (const units of [64_000, 24_000, 4_000]) {
    const page = { ...fields, ...window(units) }
    if (nativeJsonFits(page) && Buffer.byteLength(JSON.stringify(page)) + nativeJsonGrowth(page) <= limit) return page
  }
  throw new AppError(413, 'project-page-limit', '当前项目内容超过手机读取上限，请在电脑上核对。')
}

/**
 * The validator covers the authorized projection, never raw task material. Only a change to provisional
 * text or its timestamp may reuse the settled rows, after the route has rechecked access and membership.
 */
export function projectRead(
  detail: ProjectCoordinatorDetail,
  identity: readonly string[],
  requested?: string,
): { etag?: string; value?: ProjectCoordinatorDetail | ProjectCoordinatorProgress } {
  const { coordinator, messages, ...rest } = detail
  if (!coordinator?.sessionId || (coordinator.status !== 'running' && coordinator.status !== 'waiting-approval')) return { value: detail }
  const { updatedAt, ...fixed } = coordinator
  const streaming = messages.at(-1)?.streaming ? messages.slice(-1) : []
  const settled = streaming.length ? messages.slice(0, -1) : messages
  const head = sha256Hex(JSON.stringify([identity, rest, fixed, settled])).slice(0, 32)
  const tail = sha256Hex(JSON.stringify([updatedAt, streaming])).slice(0, 32)
  const etag = '"pj-' + head + '-' + tail + '"'
  if (requested === etag) return { etag }
  if (requested && /^"pj-[a-f0-9]{32}-[a-f0-9]{32}"$/u.test(requested) && requested.slice(4, 36) === head)
    return {
      etag,
      value: {
        progress: true,
        readTag: etag,
        projectId: detail.projectId,
        revision: detail.revision,
        milestone: detail.milestone,
        memoryCount: detail.memoryCount,
        ...(detail.hasGoal ? { hasGoal: true } : {}),
        coordinator,
        messages: streaming,
      },
    }
  return { etag, value: { ...detail, readTag: etag } }
}

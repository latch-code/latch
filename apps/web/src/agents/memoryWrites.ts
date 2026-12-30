import { defineCopy } from '../core/i18n.ts'
import { isWriteId, type RetainedWritePolicy } from './useRetainedAgentWrites.ts'

function copy(kind: 'switch' | 'suggestion') {
  return defineCopy(
    {
      pending:
        kind === 'switch' ? '上次自动记忆设置的结果尚未确认。重试会发送同一请求。' : '上次处理记忆建议的结果尚未确认。重试会发送同一请求。',
      unread: '暂时无法核对上次操作。请先刷新记忆页，核对后再决定是否放弃等待。',
      storage: '浏览器无法保留待确认记录。请允许浏览器存储后重试。',
      invalid: '记忆操作无效，请刷新后重试。',
    },
    {
      pending:
        kind === 'switch'
          ? 'The last automatic memory setting is unconfirmed. Retrying sends the same request.'
          : 'The last memory suggestion decision is unconfirmed. Retrying sends the same request.',
      unread: 'Couldn’t verify the last change. Refresh and check your memories before you stop waiting.',
      storage: 'The browser couldn’t keep the pending request. Allow browser storage and try again.',
      invalid: 'Invalid memory change. Refresh and try again.',
    },
  )
}

function fields(body: unknown, size: number): body is Record<string, unknown> {
  return !!body && typeof body === 'object' && !Array.isArray(body) && Object.keys(body).length === size
}

/** A pending suggestion must not prevent the person from pausing automatic learning. */
export const autoMemoryPolicy: RetainedWritePolicy = {
  bucket: 'auto-memory',
  emptyKey: 'memory:auto',
  memoryOnly: false,
  copy: copy('switch'),
  build(owner, key, body) {
    if (key !== 'memory:auto' || !fields(body, 3)) return null
    const { requestId, baseRevision, autoMemory } = body
    if (
      !isWriteId(requestId)
      || typeof autoMemory !== 'boolean'
      || typeof baseRevision !== 'number'
      || !Number.isSafeInteger(baseRevision)
      || baseRevision < 1
    )
      return null
    return { key, method: 'PATCH', path: `custom-agents/${encodeURIComponent(owner)}`, body: { requestId, baseRevision, autoMemory } }
  },
}

/** The Host verifies the kind before a new decision. An old receipt survives removal of the suggestion. */
export const suggestionPolicy: RetainedWritePolicy = {
  bucket: 'memory-suggestion',
  emptyKey: 'memory:suggestion',
  memoryOnly: false,
  copy: copy('suggestion'),
  build(owner, key, body) {
    if (typeof key !== 'string' || !fields(body, 2)) return null
    const { requestId, expectedKind } = body
    const match = /^proposal:(prp_[a-f0-9-]{36}):(save|dismiss)$/u.exec(key)
    if (!isWriteId(requestId) || expectedKind !== 'memory' || !match?.[1] || !isWriteId(match[1].slice(4))) return null
    return {
      key,
      method: 'POST',
      path: `custom-agents/${encodeURIComponent(owner)}/proposals/${match[1]}/${match[2]}`,
      body: { requestId, expectedKind },
    }
  },
}

import { SKILL_HISTORY_LIMITS, looksSecret } from '@latch-code/protocol'
import { useMemo } from 'react'
import { defineCopy } from '../core/i18n.ts'
import type { AgentWrite } from './useAgentWrites.ts'
import { useRetainedAgentWrites, isWriteId, type RetainedWritePolicy } from './useRetainedAgentWrites.ts'

const COPY = defineCopy(
  {
    pending: '上一次技能更改的结果尚未确认。',
    lost: '原来的修改建议只保留在发送页面。请回原页面重试，或核对技能记录后放弃等待。',
    unread: '无法读取待确认的技能更改。请核对技能记录后再决定是否放弃等待。',
    storage: '浏览器无法保留待确认记录。请允许浏览器存储后重试。',
    invalid: '技能更改无效，请刷新后重试。',
  },
  {
    pending: 'The last skill change is still unconfirmed.',
    lost: 'The correction was kept only in the original page. Retry there, or review the skill history before you stop waiting.',
    unread: 'The pending skill change is unreadable. Check the skill history before deciding whether to stop waiting.',
    storage: 'The browser couldn’t keep the pending request. Allow browser storage and try again.',
    invalid: 'Invalid skill change. Refresh and try again.',
  },
)

const revision = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0

/** Only two fixed operations can cross this boundary. Never persist a URL, skill content or arbitrary request fields. */
function learningWrite(owner: string, key: unknown, body: unknown): AgentWrite | null {
  if (!body || typeof body !== 'object') return null
  const corrected = Object.hasOwn(body, 'correction')
  if (Object.keys(body).length !== (corrected ? 5 : 4)) return null
  const { requestId, baseRevision, useId, assessment, skillId, version, correction } = body as Record<string, unknown>
  if (!isWriteId(requestId) || !revision(baseRevision)) return null
  if (
    corrected
    && (key !== 'learning:assess'
      || (assessment !== 'reworked' && assessment !== 'failed')
      || typeof correction !== 'string'
      || !correction.trim()
      || correction.length > SKILL_HISTORY_LIMITS.correction
      || /[\r\n]/u.test(correction)
      || looksSecret(correction))
  )
    return null
  const path = `custom-agents/${encodeURIComponent(owner)}/learning/`
  if (
    key === 'learning:assess'
    && isWriteId(useId)
    && (assessment === 'passed'
      || assessment === 'reworked'
      || assessment === 'failed'
      || assessment === 'unrelated'
      || assessment === null)
  )
    return {
      key,
      method: 'POST',
      path: path + 'assess',
      body: { requestId, baseRevision, useId, assessment, ...(corrected ? { correction } : {}) },
    }
  if (key === 'learning:restore' && isWriteId(skillId) && revision(version))
    return { key, method: 'POST', path: path + 'restore', body: { requestId, baseRevision, skillId, version } }
  return null
}

const learning: RetainedWritePolicy = {
  bucket: 'learning',
  emptyKey: 'learning',
  build: learningWrite,
  memoryOnly: false,
  copy: COPY,
}

export function useLearningWrites(owner: string, deviceId: string, allowed: boolean, onSettled: () => void) {
  const writes = useRetainedAgentWrites(learning, owner, deviceId, allowed, onSettled)
  return useMemo(
    () => ({
      ...writes,
      abandonLearning: () => {
        void writes.abandonPending()
      },
    }),
    [writes],
  )
}

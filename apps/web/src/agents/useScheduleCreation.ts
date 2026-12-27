import { defineCopy } from '../core/i18n.ts'
import { useRetainedAgentWrites, isWriteId, type RetainedWritePolicy } from './useRetainedAgentWrites.ts'

const creation: RetainedWritePolicy = {
  bucket: 'schedule',
  emptyKey: 'automation:new',
  // A recurring prompt can contain project details. Persist just the pending request identity.
  memoryOnly: true,
  build(owner, key, body) {
    if (key !== 'automation:new' || !body || typeof body !== 'object' || Array.isArray(body)) return null
    if (
      !('customAgentId' in body)
      || body.customAgentId !== owner
      || !('requestId' in body)
      || !isWriteId(body.requestId)
      || !('prompt' in body)
      || typeof body.prompt !== 'string'
      || !('name' in body)
      || typeof body.name !== 'string'
    )
      return null
    return { key, method: 'POST', path: 'automations', body: { ...body, requestId: body.requestId } }
  },
  copy: defineCopy(
    {
      pending: '上次新建定时任务的结果尚未确认。重试会沿用当时的设置，任务可能启用。',
      lost: '原设置只保留在发起创建的页面。请回原页面重试，或核对定时列表后再放弃等待。',
      unread: '无法读取上次新建定时任务的记录。请先核对定时列表再决定是否放弃等待。',
      storage: '浏览器无法保留创建记录。请允许浏览器存储后重试。',
      invalid: '定时任务内容无效，请刷新后重试。',
    },
    {
      pending: 'The last schedule is still unconfirmed. Retrying uses the original settings and may enable the schedule.',
      lost: 'The original settings are only available on the page that sent them. Retry there or check the schedule list before you stop waiting.',
      unread: 'The last schedule request could not be read. Check the schedule list before you stop waiting.',
      storage: 'The browser couldn’t keep the pending schedule. Allow browser storage and try again.',
      invalid: 'The schedule is invalid. Refresh and try again.',
    },
  ),
}

export function useScheduleCreation(owner: string, deviceId: string, allowed: boolean, onSettled: () => void) {
  return useRetainedAgentWrites(creation, owner, deviceId, allowed, onSettled)
}

import type { CustomAgent, CustomAgentPatch } from '@latch-code/protocol'
import { defineCopy } from '../core/i18n.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { isWriteId, useRetainedAgentWrites, type RetainedWritePolicy } from './useRetainedAgentWrites.ts'

const execution: RetainedWritePolicy = {
  bucket: 'execution',
  emptyKey: 'execution',
  // A selection can include custom model IDs. Keep only the request marker outside this page.
  memoryOnly: true,
  build(owner, key, body) {
    if (!body || typeof body !== 'object' || !('requestId' in body) || !isWriteId(body.requestId)) return null
    if (!('baseRevision' in body) || !Number.isSafeInteger(body.baseRevision)) return null
    if (key === 'switchHarness') {
      if (!('switchHarness' in body) || body.switchHarness !== true || !('harnessId' in body) || typeof body.harnessId !== 'string')
        return null
    } else if (key !== 'clearCarryContext' || !('clearCarryContext' in body) || body.clearCarryContext !== true) return null
    return { key, method: 'PATCH', path: pathOf(owner), body: { ...body, requestId: body.requestId } }
  },
  copy: defineCopy(
    {
      pending: '上次对运行方式或上下文的修改还没有确认。重试会提交原来的设置。',
      lost: '原设置只保留在发起修改的页面。请回原页面重试，或核对运行方式和上下文后放弃等待。',
      unread: '无法读取上次修改的记录。请核对运行方式和上下文后再决定是否放弃等待。',
      storage: '浏览器无法保留待确认记录。请允许浏览器存储后重试。',
      invalid: '运行设置无效，请刷新后重试。',
    },
    {
      pending: 'The last Harness or context change is unconfirmed. Retrying sends the original choices.',
      lost: 'Retry on the page that sent the change, or check the Harness and context before you stop waiting.',
      unread: 'Couldn’t read the last change. Check the Harness and context before you stop waiting.',
      storage: 'The browser couldn’t keep the pending change. Allow browser storage and try again.',
      invalid: 'The settings are invalid. Refresh and try again.',
    },
  ),
}
const pathOf = (owner: string) => `custom-agents/${encodeURIComponent(owner)}`

export function useExecutionWrites(shell: ShellState, owner: string) {
  const { snapshot, access, catalog } = shell
  const allowed =
    !!catalog?.features?.agentHarnessSwitch && snapshot.device.dataScope === 'all' && access.scopes.has('run') && access.scopes.has('view')
  const writes = useRetainedAgentWrites(execution, owner, snapshot.device.id, allowed, () => void shell.refresh(), access.local)
  return {
    ...writes,
    submit: (patch: Omit<CustomAgentPatch, 'requestId'>) =>
      writes.run<CustomAgent>(patch.switchHarness ? 'switchHarness' : 'clearCarryContext', pathOf(owner), 'PATCH', patch),
  }
}

export type ExecutionWrites = ReturnType<typeof useExecutionWrites>

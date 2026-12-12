import { useState } from 'react'

import type { HostCatalog, TaskSummary } from '@latch-code/protocol'
import { Button, Icon, Modal, ModalHeader, HistoryGlyph } from '@latch-code/ui'
import { PendingImport, useImportWrite } from './useImport.tsx'
import { VisibleText } from '../components/VisibleText.tsx'
import { TargetChoice } from './HistoryImport.tsx'
import { rebuildTargets } from './model.ts'
import { defineCopy } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    rebuild: '按文字重建',
    fromPrefix: '从「',
    untitled: '未命名会话',
    fromSuffix: '」的对话文字开始一个新会话；这个会话留着，只能查看。',
    unavailableHarness: '没有能按文字重建的 Harness',
    unavailableSession: '这个会话现在不能重建',
  },
  {
    rebuild: 'Rebuild from text',
    fromPrefix: 'Start a new session from the transcript of “',
    untitled: 'Untitled session',
    fromSuffix: '”. The original session remains available to read.',
    unavailableHarness: 'No Harness can rebuild this session from text',
    unavailableSession: 'This session cannot be rebuilt right now',
  },
)

/**
 * 按文字重建 for a session brought in as it was whose Harness no longer has it (`harness-session-lost`): the Harness to
 * continue in, said as a text rebuild, and one request (`fromTaskId`) whose retry reuses its `requestId`. The new session
 * waits for the first message, as an import does.
 */
export function RebuildLostDialog({
  phone,
  catalog,
  summary,
  sourceLabel,
  onClose,
  onOpen,
}: {
  phone: boolean
  catalog: HostCatalog
  summary: Pick<TaskSummary, 'id' | 'title' | 'harnessId' | 'workspaceId'>
  sourceLabel: string
  onClose: () => void
  onOpen: (taskId: string) => void
}) {
  const targets = rebuildTargets(catalog, summary.harnessId)
  const write = useImportWrite(onOpen, 'task', summary.id)
  const [targetId, setTargetId] = useState(write.canResume && write.pending ? write.pending.request.harnessId : targets[0]?.harnessId)
  const target = targets.find(item => item.harnessId === targetId)
  const state = write.failure
  const busy = write.pending?.sending === true

  return (
    <Modal label={COPY.rebuild} variant={phone ? 'sheet' : 'dialog'} className="history-rebuild" dismissible={!busy} onClose={onClose}>
      <ModalHeader title={COPY.rebuild} onClose={onClose} />
      <div className="history-rebuild-body">
        <p className="history-rebuild-from">
          <Icon icon={HistoryGlyph} size={14} />
          <span>
            {COPY.fromPrefix}
            <VisibleText text={summary.title || COPY.untitled} />
            {COPY.fromSuffix}
          </span>
        </p>
        {targets.length > 0 ? (
          <TargetChoice
            targets={targets}
            target={target}
            sourceLabel={sourceLabel}
            disabled={!!write.pending}
            onChange={value => {
              setTargetId(value)
              write.clearFailure()
            }}
          />
        ) : (
          <p className="history-result" data-tint="err" role="alert">
            {COPY.unavailableHarness}
          </p>
        )}
      </div>
      {write.pending ? (
        <PendingImport write={write} catalog={catalog} />
      ) : (
        <footer className="history-footer">
          <div className="history-actions">
            {state && (
              <span className="history-result" data-tint="err" role="alert">
                {state.kind === 'failed' ? state.message : COPY.unavailableSession}
              </span>
            )}
            <Button
              variant="primary"
              disabled={!target}
              onClick={() =>
                target
                && write.start(
                  { kind: 'task', from: summary.harnessId, projectId: summary.workspaceId ?? 'default' },
                  summary.id,
                  target.harnessId,
                )
              }>
              {COPY.rebuild}
            </Button>
          </div>
        </footer>
      )}
    </Modal>
  )
}

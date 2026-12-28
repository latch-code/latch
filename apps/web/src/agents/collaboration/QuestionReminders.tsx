import { useLayoutEffect, useRef, useState } from 'react'
import type { AgentRoomDetail, AgentRoomQuestionControl, AgentRoomQuestionResult } from '@latch-code/protocol'
import { Button, Icon, Menu, MoreGlyph, Toast, UndoGlyph, type MenuTriggerProps } from '@latch-code/ui'
import { errorMessage, isUncertain, newRequestId } from '../../core/api.ts'
import { useApi } from '../../core/hostScope.tsx'
import { defineCopy } from '../../core/i18n.ts'
import { useLasting } from '../../hooks/useMounted.ts'
import { useStableCallback } from '../../hooks/useStableCallback.ts'
import type { ShellState } from '../../shell/useShellLayout.tsx'
import { lastSettledMessageId } from '../rooms/roomsModel.ts'
import type { QuestionReminders } from './RoomRound.tsx'

const COPY = defineCopy(
  {
    ignored: '已忽略此问题',
    undo: '撤销',
    more: '已忽略的问题，更多操作',
    marker: '已忽略',
    restore: '恢复提醒',
    blocked: '请先核对上次操作，再修改提醒。',
  },
  {
    ignored: 'Question ignored',
    undo: 'Undo',
    more: 'Ignored question, more actions',
    marker: 'Ignored',
    restore: 'Restore reminder',
    blocked: 'Check the previous action before changing a reminder.',
  },
)

function ignoredTrigger(props: MenuTriggerProps) {
  return (
    <button {...props} type="button" className="agent-room-subtle-link" aria-label={COPY.more}>
      {COPY.marker}
      <Icon icon={MoreGlyph} size={14} />
    </button>
  )
}

export function IgnoredQuestionMenu({ restore }: { restore: () => void }) {
  return (
    <Menu
      label={COPY.more}
      side="top"
      align="start"
      sections={() => [{ id: 'question', items: [{ id: 'restore', label: COPY.restore, icon: UndoGlyph, onSelect: restore }] }]}
      trigger={ignoredTrigger}
    />
  )
}

type Selection = { latest: string; id: string }

export function useQuestionReminders(
  shell: ShellState,
  detail: AgentRoomDetail | undefined,
  enabled: boolean,
  setDetail: (next: AgentRoomDetail) => void,
) {
  const api = useApi()
  const ledger = shell.collaborationPending
  const room = detail?.room
  const latest = room?.decision?.id
  const writable =
    enabled && !room?.archived && shell.catalog?.features?.roomQuestionDismissal && shell.catalog.features.collaborationReceipts
  const [selection, select] = useState<Selection>()
  const [undo, offer] = useState<{ id: string; focus: boolean }>()
  const [busy, setBusy] = useState(false)
  const request = useRef<string | undefined>(undefined)
  const undoButton = useRef<HTMLButtonElement>(null)
  if (selection && (selection.latest !== latest || detail?.ignoredQuestionIds?.includes(selection.id))) select(undefined)
  if (undo && (!writable || !detail?.ignoredQuestionIds?.includes(undo.id))) offer(undefined)

  // AgentRoomView is keyed by authority and room. A temporarily hidden room still owns the write.
  useLasting(
    () => () => {
      if (request.current) ledger.release(request.current)
      request.current = undefined
    },
    [ledger],
  )
  useLayoutEffect(() => {
    if (undo?.focus && document.activeElement === document.body) undoButton.current?.focus({ preventScroll: true })
  }, [undo])

  const change = useStableCallback(async (action: AgentRoomQuestionControl['action'], messageId: string) => {
    if (!writable || !detail || !room || request.current) return
    const requestId = newRequestId()
    const roomId = room.id
    if (!ledger.begin({ kind: action, requestId, roomId, messageId })) {
      shell.setToast({ tone: 'error', text: COPY.blocked })
      return
    }
    const origin = document.activeElement
    const keyboard = origin?.matches(':focus-visible') === true
    const container = origin?.closest('.collab-round, .agent-room-body')
    request.current = requestId
    setBusy(true)
    try {
      const response = await api<AgentRoomQuestionResult>(`agent-rooms/${encodeURIComponent(roomId)}/control`, {
        method: 'POST',
        body: {
          action,
          messageId,
          requestId,
          baseRevision: room.revision,
          after: lastSettledMessageId(detail.messages),
        } satisfies AgentRoomQuestionControl,
      })
      if (request.current !== requestId) return
      if (response?.requestId !== requestId || response.room?.id !== roomId) {
        ledger.release(requestId)
        return
      }
      ledger.finish(requestId)
      setDetail(response)
      const current = response.room.decision?.id
      if (action === 'ignore-question') {
        offer({ id: messageId, focus: keyboard })
        select(undefined)
      } else {
        offer(undefined)
        select(current ? { latest: current, id: messageId } : undefined)
        if (keyboard && container)
          requestAnimationFrame(() => {
            if (document.activeElement === document.body && container.isConnected)
              container.querySelector<HTMLElement>('.collab-question, .collab-decision .collab-select')?.focus()
          })
      }
      void shell.refresh()
    } catch (cause) {
      if (request.current !== requestId) return
      if (isUncertain(cause)) ledger.release(requestId)
      else {
        ledger.finish(requestId)
        shell.setToast({ tone: 'error', text: errorMessage(cause) })
        void shell.refresh()
      }
    } finally {
      if (request.current === requestId) {
        request.current = undefined
        setBusy(false)
      }
    }
  })
  const chooseQuestion = useStableCallback((id: string | undefined) => select(id && latest ? { id, latest } : undefined))
  const restore = useStableCallback((id: string) => void change('restore-question', id))
  const reminders: QuestionReminders | undefined = writable
    ? { busy, restore, ignore: id => void change('ignore-question', id) }
    : undefined
  const feedback = reminders && undo && (
    <Toast className="agent-room-question-feedback" key={undo.id} duration={6000} onDismiss={() => offer(undefined)}>
      <span>{COPY.ignored}</span>
      <Button ref={undoButton} size="sm" variant="ghost" disabled={busy} onClick={() => restore(undo.id)}>
        {COPY.undo}
      </Button>
    </Toast>
  )
  return {
    reminders,
    feedback,
    selectedQuestion: selection?.id,
    chooseQuestion,
    compact: room?.decision?.compact && !selection,
  }
}

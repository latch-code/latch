import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { CollaborationTarget } from '@latch-code/protocol'
import { Button, Dialog, InlineNotice } from '@latch-code/ui'
import { errorMessage, isUncertain, newRequestId } from '../../core/api.ts'
import { defineCopy } from '../../core/i18n.ts'
import { snapshotAuthority } from '../../core/useHarness.ts'
import { DropCheck } from './DropCheck.tsx'
import { useMounted } from '../../hooks/useMounted.ts'
import type { ShellState } from '../../shell/useShellLayout.tsx'

const COPY = defineCopy(
  {
    cancel: '取消',
    sending: '正在提交',
    retry: '核对原请求',
    unknown: '结果未知。操作可能已完成，核对时会复用原请求。放弃核对不会撤回已送达的操作。',
    blocked: '请先核对上次操作，再提交新的请求。',
    offline: '重新连接后可以继续。',
  },
  {
    cancel: 'Cancel',
    sending: 'Sending',
    retry: 'Check original',
    unknown: 'The outcome is unknown. Checking reuses the original request. Stopping the check cannot undo a delivered action.',
    blocked: 'Review the previous action before submitting a new request.',
    offline: 'Reconnect to continue.',
  },
)

/** Keep the exact request closure while its receipt is missing. A later error cannot settle that original write. */
export function ReviewedAction<T>({
  shell,
  title,
  size = 'lg',
  children,
  heldSummary,
  receipt,
  action,
  note,
  submit,
  done,
  close,
  valid = true,
}: {
  shell: ShellState
  title: ReactNode
  size?: 'lg' | 'xl'
  children: ReactNode
  heldSummary: ReactNode
  receipt: CollaborationTarget | undefined
  action: string
  /** Short, visible even when the reviewed form scrolls. */
  note?: ReactNode
  submit: (requestId: string) => Promise<T | undefined>
  done: (response: T) => void
  close: () => void
  valid?: boolean
}) {
  const noteId = useId()
  const [saving, save] = useState(false)
  const [failure, fail] = useState('')
  const [pendingSummary, hold] = useState<ReactNode>()
  const held = pendingSummary !== undefined
  const attempt = useRef<(() => Promise<T | undefined>) | undefined>(undefined)
  const running = useRef(false)
  const summary = useRef<ReactNode>(null)
  const mounted = useMounted()
  const key = snapshotAuthority(shell.snapshot)
  const current = useRef(key)
  const request = useRef<string | undefined>(undefined)
  const ledger = shell.collaborationPending
  useLayoutEffect(() => {
    if (current.current !== key) {
      current.current = key
      close()
    }
  }, [key, close])
  useLayoutEffect(
    () => () => {
      if (request.current) ledger.release(request.current)
    },
    [ledger],
  )
  const finish = () => {
    if (request.current) ledger.finish(request.current)
    request.current = undefined
    attempt.current = undefined
  }
  const online = shell.connection === 'connected'
  const same = () => mounted.current && current.current === key
  const send = async () => {
    if (running.current || !online || (!held && !valid)) return
    if (!attempt.current) {
      const id = newRequestId()
      if (receipt && shell.catalog?.features?.collaborationReceipts) {
        if (!ledger.begin({ ...receipt, requestId: id })) {
          fail(COPY.blocked)
          return
        }
        request.current = id
      }
      summary.current = heldSummary
      attempt.current = () => submit(id)
    }
    running.current = true
    save(true)
    fail('')
    let result: T | undefined
    try {
      result = await attempt.current()
      if (!same()) return
      if (result === undefined) {
        hold(summary.current)
        return
      }
    } catch (error) {
      if (!same()) return
      if (held || isUncertain(error)) hold(summary.current)
      else {
        finish()
        fail(errorMessage(error))
      }
      return
    } finally {
      running.current = false
      if (same()) save(false)
    }
    finish()
    hold(undefined)
    done(result)
    void shell.refresh()
  }
  return (
    <Dialog
      open
      bare={held}
      size={held ? 'md' : size}
      title={title}
      onClose={close}
      dismissible={!held && !saving}
      className="collab-dialog"
      note={
        !held && note ? (
          <span aria-live="polite" aria-atomic="true" id={noteId}>
            {note}
          </span>
        ) : undefined
      }
      footer={
        <>
          {held ? (
            <DropCheck
              busy={saving}
              forget={() => {
                finish()
                close()
              }}
            />
          ) : (
            <Button variant="ghost" disabled={saving} onClick={close}>
              {COPY.cancel}
            </Button>
          )}
          <Button
            autoFocus={held}
            aria-describedby={!held && note ? noteId : undefined}
            variant="primary"
            disabled={!online || saving || (!held && !valid)}
            onClick={() => void send()}>
            {saving ? COPY.sending : held ? COPY.retry : action}
          </Button>
        </>
      }>
      <div className="collab-stack" inert={saving && !held}>
        {held ? pendingSummary : children}
      </div>
      {(held || failure || !online) && (
        <div role="alert">
          <InlineNotice tone={held || !online ? 'warn' : 'error'}>{held ? COPY.unknown : !online ? COPY.offline : failure}</InlineNotice>
        </div>
      )}
    </Dialog>
  )
}

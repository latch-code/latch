import { useState } from 'react'
import { Button, ConfirmDialog } from '@latch-code/ui'
import { defineCopy } from '../../core/i18n.ts'

const COPY = defineCopy(
  {
    stop: '放弃核对',
    title: '清除本机核对记录？',
    effect: '操作可能已经完成。清除后无法再通过这条记录核对结果，也不会撤销已送达的操作。',
    confirm: '清除记录',
  },
  {
    stop: 'Stop checking',
    title: 'Clear the local record?',
    effect: 'This action may have finished. Clearing the record prevents checking it again here. Delivered actions remain in effect.',
    confirm: 'Clear record',
  },
)

/** Losing the original request removes the safe retry path. Dismissing this dialog always keeps it. */
export function DropCheck({ busy, forget }: { busy: boolean; forget: () => void }) {
  const [open, show] = useState(false)
  return (
    <>
      <Button variant="ghost" disabled={busy} onClick={() => show(true)}>
        {COPY.stop}
      </Button>
      {open && !busy && (
        <ConfirmDialog
          title={COPY.title}
          message={COPY.effect}
          confirmLabel={COPY.confirm}
          danger
          onClose={() => show(false)}
          onConfirm={() => {
            forget()
            return Promise.resolve()
          }}
        />
      )}
    </>
  )
}

import { useRef, useState } from 'react'
import { Button, Icon } from '@latch-code/ui'
import { MessageSquare } from 'lucide-react'
import { defineCopy } from '../../core/i18n.ts'
import type { ShellBrowser, BrowserTabState } from '../../core/shell.ts'
import { VisibleText } from '../../components/VisibleText.tsx'

const COPY = defineCopy(
  {
    label: '来自网页的提示',
    input: '回复网页',
    hint: '不要在这里输入密码或验证码',
    ok: '确定',
    cancel: '取消',
    failed: '未能回复，请重试。',
  },
  {
    label: 'Message from website',
    input: 'Reply to website',
    hint: 'Do not enter passwords or verification codes here',
    ok: 'OK',
    cancel: 'Cancel',
    failed: 'Couldn’t reply. Try again.',
  },
)

/** Inline and never auto-focused. The page cannot choose any part of the origin, field hint, or controls. */
export function PageDialog({
  tabId,
  dialog,
  shell,
}: {
  tabId: string
  dialog: NonNullable<BrowserTabState['dialog']>
  shell: ShellBrowser
}) {
  const field = useRef<HTMLInputElement>(null)
  const [failed, setFailed] = useState(false)
  const answer = async (accept: boolean) => {
    const text = accept && field.current ? field.current.value : undefined
    if (field.current) field.current.value = ''
    const result = await shell.dialog?.(tabId, dialog.id, accept, text).catch(() => undefined)
    if (!result?.ok) setFailed(true)
  }
  return (
    <div className="browser-page-dialog" role="group" aria-label={COPY.label} data-secure="">
      <strong>
        <Icon icon={MessageSquare} size={14} />
        <bdi dir="ltr">{dialog.origin}</bdi>
      </strong>
      <p>
        <VisibleText text={dialog.message} />
      </p>
      {dialog.kind === 'prompt' && (
        <input
          className="ui-input"
          type="text"
          aria-label={COPY.input}
          ref={field}
          placeholder={COPY.hint}
          maxLength={512}
          autoComplete="off"
          spellCheck={false}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) return
            if (event.key === 'Escape' || event.key === 'Enter') {
              event.preventDefault()
              event.stopPropagation()
              void answer(event.key === 'Enter')
            }
          }}
        />
      )}
      <div>
        {failed && <span role="alert">{COPY.failed}</span>}
        {dialog.kind !== 'alert' && (
          <Button size="sm" variant="outline" onClick={() => void answer(false)}>
            {COPY.cancel}
          </Button>
        )}
        <Button size="sm" variant="primary" onClick={() => void answer(true)}>
          {COPY.ok}
        </Button>
      </div>
    </div>
  )
}

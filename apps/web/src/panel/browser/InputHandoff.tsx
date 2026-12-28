import { useEffect, useRef, useState } from 'react'
import type { BrowserInputEnvelope, BrowserInputOffer, BrowserInputResult } from '@latch-code/protocol'
import { Button, ConfirmDialog, Icon, IconButton, CloseGlyph } from '@latch-code/ui'
import { LockKeyhole, Smartphone } from 'lucide-react'
import { isUncertain, MessageError } from '../../core/api.ts'
import { useApi } from '../../core/hostScope.tsx'
import { defineCopy } from '../../core/i18n.ts'
import type { ShellBrowser, BrowserTabState } from '../../core/shell.ts'

const COPY = defineCopy(
  {
    menu: '用其他设备填写…',
    title: '允许其他设备填写一次？',
    allow: '允许一次',
    field: { password: '密码', code: '验证码', username: '账号' },
    detail: (origin: string, field: string) =>
      `已配对且有运行和全部数据权限的设备，可在 90 秒内给 ${origin} 的${field}框填写一次。网页会收到输入内容，可能自动提交。切换标签即取消。`,
    select: '请先点选安全网页中空白的账号、密码或验证码输入框，再试一次。',
    failed: '输入框已变化或无法连接，请重新选择输入框。',
    waiting: '请在已配对设备上通过 HTTPS 打开这个会话的浏览器面板。',
    expired: '填写已结束。需要时，请重新发起。',
    filled: '已填入网页，请检查页面。',
    stale: '没有填写。请在电脑上重新选择输入框。',
    unknown: '填写结果未知，请先在电脑上检查网页。',
    cancel: '取消填写',
    dismiss: '关闭提示',
    retry: '按原请求重试',
    abandon: '不再重试',
    submit: '填入网页',
    sending: '正在填写…',
    heading: (field: string) => `在电脑上填写${field}`,
    explain: '仅这一次。网页会收到内容，可能自动提交。输入内容不会加入对话。',
    invalid: '无法填写，请检查连接和输入长度后重试。',
    unsafe: '此设备不能安全填写，请在电脑上直接输入。',
  },
  {
    menu: 'Fill from another device…',
    title: 'Allow one entry from another device?',
    allow: 'Allow once',
    field: { password: 'Password', code: 'Verification code', username: 'Account' },
    detail: (origin: string, field: string) =>
      `A paired device with run and full data access can fill the ${field.toLowerCase()} field at ${origin} once in the next 90 seconds. The site receives your input and may submit automatically. Switching tabs cancels the request.`,
    select: 'Select an empty account, password or verification code field on a secure page, then try again.',
    failed: 'The field changed or the connection failed. Select the field again.',
    waiting: 'Open this session’s Browser panel over HTTPS on a paired device.',
    expired: 'This request ended. Start another if needed.',
    filled: 'Filled. Check the page on your computer.',
    stale: 'Nothing was entered. Select the field again on your computer.',
    unknown: 'Result unknown. Check the page on your computer first.',
    cancel: 'Cancel entry',
    dismiss: 'Dismiss',
    retry: 'Retry original request',
    abandon: 'Stop retrying',
    submit: 'Fill on computer',
    sending: 'Filling…',
    heading: (field: string) => `Fill ${field.toLowerCase()} on computer`,
    explain: 'For one entry only. The site may submit automatically. Your input stays out of chat.',
    invalid: 'Couldn’t fill the field. Check your connection and input length, then try again.',
    unsafe: 'Secure entry is unavailable here. Type directly on your computer.',
  },
)

type Prompt = { tabId: string; field: BrowserInputOffer['field']; origin: string; challenge: string }
export function useDesktopInput(
  shell: ShellBrowser,
  tabId: string | undefined,
  state: BrowserTabState['inputState'],
  say: (message: () => string) => void,
) {
  const [prompt, setPrompt] = useState<Prompt>()
  const confirmed = useRef(false)
  const bind = async () => {
    if (!shell.input || !tabId) return
    const result = await shell.input(tabId, 'bind')
    if (!result.ok || !result.field || !result.origin || !result.challenge) {
      say(() => COPY.select)
      return
    }
    confirmed.current = false
    setPrompt({ tabId, field: result.field, origin: result.origin, challenge: result.challenge })
  }
  const waiting = state === 'waiting'
  return {
    item: { id: 'input', label: COPY.menu, icon: Smartphone, onSelect: () => void bind() },
    notice: state && tabId && (
      <div data-secure="" className="browser-input-status" role="status">
        <Icon icon={waiting ? Smartphone : LockKeyhole} size={14} />
        <span>{COPY[state]}</span>
        {waiting ? (
          <Button size="xs" variant="outline" onClick={() => void shell.input?.(tabId, 'cancel')}>
            {COPY.cancel}
          </Button>
        ) : (
          <IconButton size="xs" icon={CloseGlyph} label={COPY.dismiss} onClick={() => void shell.input?.(tabId, 'cancel')} />
        )}
      </div>
    ),
    confirm: prompt && (
      <ConfirmDialog
        title={COPY.title}
        confirmLabel={COPY.allow}
        message={COPY.detail(prompt.origin, COPY.field[prompt.field])}
        onConfirm={async () => {
          if (prompt.tabId !== tabId || !(await shell.input?.(prompt.tabId, 'open', prompt.challenge))?.ok)
            throw new MessageError(COPY.failed)
          confirmed.current = true
        }}
        onClose={() => {
          if (!confirmed.current) void shell.input?.(prompt.tabId, 'cancel')
          setPrompt(undefined)
        }}
      />
    ),
  }
}

async function seal(element: HTMLInputElement, offer: BrowserInputOffer) {
  const bytes = new TextEncoder().encode(element.value)
  element.value = ''
  try {
    if (bytes.length < 1 || bytes.length > 256) throw new Error('length')
    const key = await crypto.subtle.importKey(
      'spki',
      Uint8Array.from(atob(offer.publicKey), c => c.charCodeAt(0)),
      { name: 'RSA-OAEP', hash: 'SHA-256' },
      false,
      ['encrypt'],
    )
    const label = new TextEncoder().encode(JSON.stringify([offer.handoffId, offer.origin, offer.field]))
    const data = await crypto.subtle.encrypt({ name: 'RSA-OAEP', label }, key, bytes)
    return btoa(String.fromCharCode(...new Uint8Array(data)))
  } finally {
    bytes.fill(0)
  }
}

type Attempt = {
  body: BrowserInputEnvelope
  expiresAt: number
}
type Receipt = {
  id: string
  phase: 'sending' | BrowserInputResult
  attempt?: Attempt
}

/** The next tab poll removes the offer as soon as the Host receives it. Keep the result above that short-lived form.
 * An uncertain reply is retried only by the person, using exactly the same sealed payload while the offer is alive.
 */
export function useInputReceipt(sessionId: string) {
  const api = useApi()
  const [receipt, setReceipt] = useState<Receipt>()
  const generation = useRef(0)
  useEffect(() => {
    setReceipt(undefined)
    return () => {
      generation.current++
    }
  }, [api, sessionId])
  const expires = receipt?.attempt?.expiresAt
  useEffect(() => {
    if (!expires) return
    const timer = setTimeout(
      () => {
        setReceipt(last => (last?.attempt?.expiresAt === expires ? { id: last.id, phase: 'unknown' } : last))
      },
      Math.max(0, expires - Date.now()),
    )
    return () => clearTimeout(timer)
  }, [expires])
  const send = async (attempt: Attempt, retry = false) => {
    const { body, expiresAt } = attempt
    const id = body.handoffId
    const token = ++generation.current
    if (expiresAt <= Date.now()) {
      setReceipt({ id, phase: retry ? 'unknown' : 'stale' })
      return
    }
    setReceipt({ id, phase: 'sending' })
    try {
      const { result } = await api<{ result: BrowserInputResult }>(`tasks/${encodeURIComponent(sessionId)}/browser-input`, {
        method: 'POST',
        body,
        noRenew: true,
        rateRetried: true,
        timeoutMs: Math.max(1, Math.min(10_000, expiresAt - Date.now())),
      })
      if (generation.current !== token) return
      const phase = result === 'filled' || result === 'stale' ? result : 'unknown'
      setReceipt({ id, phase, ...(phase === 'unknown' && Date.now() < expiresAt ? { attempt } : {}) })
    } catch (error) {
      if (generation.current !== token) return
      const uncertain = isUncertain(error)
      setReceipt({
        id,
        phase: uncertain || retry ? 'unknown' : 'stale',
        ...(uncertain && Date.now() < expiresAt ? { attempt } : {}),
      })
    }
  }
  const attempt = receipt?.attempt
  return {
    send,
    busy: receipt?.phase === 'sending' || !!attempt,
    id: receipt?.id,
    notice: receipt && (
      <div className="browser-input-status" data-secure="" role="status">
        <span>{COPY[receipt.phase]}</span>
        {attempt && (
          <Button size="xs" variant="outline" onClick={() => void send(attempt, true)}>
            {COPY.retry}
          </Button>
        )}
        {receipt.phase !== 'sending' && (
          <IconButton size="xs" icon={CloseGlyph} label={attempt ? COPY.abandon : COPY.dismiss} onClick={() => setReceipt(undefined)} />
        )}
      </div>
    ),
  }
}

/** Uncontrolled and deliberately separate from draft/history, tool calls and clipboard helpers. */
export function RemoteInput({ tabId, offer, onSubmit }: { tabId: string; offer: BrowserInputOffer; onSubmit: (attempt: Attempt) => void }) {
  const input = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string>()
  const [expired, setExpired] = useState(false)
  useEffect(() => {
    const element = input.current
    const timer = setTimeout(
      () => {
        if (element) element.value = ''
        setExpired(true)
      },
      Math.max(0, offer.expiresAt - Date.now()),
    )
    return () => {
      clearTimeout(timer)
      if (element) element.value = ''
    }
  }, [offer.expiresAt])
  if (expired) return null
  const supported = window.isSecureContext && !!crypto.subtle
  const label = COPY.field[offer.field]
  async function send() {
    const field = input.current
    if (!field || busy || !field.value || expired) return
    setBusy(true)
    setFailure(undefined)
    try {
      const ciphertext = await seal(field, offer)
      if (!field.isConnected || input.current !== field || Date.now() >= offer.expiresAt) return
      const body: BrowserInputEnvelope = { requestId: crypto.randomUUID(), tabId, handoffId: offer.handoffId, ciphertext }
      onSubmit({ body, expiresAt: offer.expiresAt })
    } catch {
      setFailure(COPY.invalid)
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="browser-input-card" data-secure="" aria-label={COPY.heading(label)}>
      <strong>
        <Icon icon={LockKeyhole} size={14} />
        {COPY.heading(label)}
      </strong>
      <bdi dir="ltr">{offer.origin}</bdi>
      <p>{supported ? COPY.explain : COPY.unsafe}</p>
      {supported && (
        <>
          <input
            ref={input}
            className="ui-input"
            type="password"
            aria-label={label}
            placeholder={label}
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            maxLength={256}
            inputMode={offer.field === 'code' ? 'numeric' : 'text'}
            disabled={busy}
          />
          <Button variant="primary" size="md" disabled={busy} onClick={() => void send()}>
            {busy ? COPY.sending : COPY.submit}
          </Button>
        </>
      )}
      {failure && <p role="alert">{failure}</p>}
    </section>
  )
}

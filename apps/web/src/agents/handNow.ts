import { useRef, useState } from 'react'
import { errorMessage, isUncertain, newRequestId } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { personalChat } from './chat.ts'
import { AGENT_DELIVERY_COPY } from './model.ts'

/**
 * Hands a held result to its Agent now: one press sends the person's own message to the Agent's chat, and the Host
 * passes on with it whatever was waiting for their next message. The chat's input is left as it is. A send whose
 * outcome is unknown keeps its request ID, so pressing again cannot send the message twice.
 */
export function useHandNow(shell: ShellState, owner: string): { sending: boolean; hand: () => Promise<void> } {
  const api = useApi()
  const [sending, setSending] = useState(false)
  const inFlight = useRef(false)
  const requestId = useRef<string | undefined>(undefined)
  const hand = async () => {
    const chat = personalChat(shell.snapshot, owner)
    if (inFlight.current || chat?.state !== 'ready') return
    inFlight.current = true
    setSending(true)
    requestId.current ??= newRequestId()
    try {
      await api(`tasks/${encodeURIComponent(chat.sessionId)}/prompt`, {
        method: 'POST',
        body: { prompt: AGENT_DELIVERY_COPY.handNowDraft, requestId: requestId.current },
      })
      requestId.current = undefined
      shell.setToast({ text: AGENT_DELIVERY_COPY.handNowSent, tone: 'ok' })
    } catch (cause) {
      if (isUncertain(cause)) {
        shell.setToast({ text: AGENT_DELIVERY_COPY.handNowUnknown, tone: 'error' })
      } else {
        requestId.current = undefined
        shell.setToast({ text: errorMessage(cause), tone: 'error' })
      }
    } finally {
      inFlight.current = false
      setSending(false)
      void shell.refresh()
    }
  }
  return { sending, hand }
}

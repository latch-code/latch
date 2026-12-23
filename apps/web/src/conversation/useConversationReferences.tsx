import { useContext, useLayoutEffect, useMemo, useReducer, useState, type RefObject } from 'react'
import { codeContextStart, type HostCatalog, type TaskSummary } from '@latch-code/protocol'
import { Button, InlineNotice } from '@latch-code/ui'
import type { PromptInput } from '../composer/PromptEditor.tsx'
import { reserveReference } from '../composer/referenceCompletion.ts'
import { errorMessage, newRequestId } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { defineCopy } from '../core/i18n.ts'
import { canReferenceSource, type ConversationTarget } from '../hooks/conversationMentions.ts'
import { useStableCallback } from '../hooks/useStableCallback.ts'
import { promptChips } from '../composer/prompt-tokens.ts'
import { ConversationReferencePicker, REFERENCE_COPY } from './ConversationReferencePicker.tsx'
import { authorizeConversation, conversationId, conversationToken, referenceMarker } from './conversationDraft.ts'
import { ReferenceDrag } from './referenceDrag.ts'

const COPY = defineCopy(
  { wait: '正在授权引用会话', dismiss: '取消插入', duplicate: '已引用这条会话', failed: '未插入会话引用' },
  {
    wait: 'Authorizing conversation reference',
    dismiss: 'Cancel insertion',
    duplicate: 'Already referenced',
    failed: 'Could not insert the conversation reference',
  },
)

interface Pending {
  source: string
  requestId: string
  finish(reference?: string, beforeInsert?: (id: string) => void): void
  error?: string
}

export function useConversationReferences(
  identity: string,
  target: ConversationTarget | undefined,
  tasks: readonly TaskSummary[],
  field: RefObject<PromptInput | null>,
  toast: (message: { text: string; tone: 'ok' | 'error' }) => void,
  catalog: HostCatalog | undefined,
  phone: boolean,
) {
  const api = useApi()
  const channel = useContext(ReferenceDrag)
  const [, refresh] = useReducer((n: number) => n + 1, 0)
  const destination = target?.id
  const draft = target?.id === null ? target : undefined
  const state = useMemo(
    () => ({
      pending: new Map<string, Pending>(),
      grants: new Map<string, string>(),
      active: false,
    }),
    [identity, destination, draft],
  )
  useLayoutEffect(() => {
    state.active = true
    return () => {
      state.active = false
      for (const entry of state.pending.values()) entry.finish()
      state.pending.clear()
    }
  }, [state])
  const visibleSource = useStableCallback((id: string) => {
    const task = tasks.find(item => item.id === id)
    return task && target && canReferenceSource(task, target) ? task : undefined
  })
  const allowed = useStableCallback((source: TaskSummary) => {
    const input = field.current
    return !!(input && !input.disabled && !input.composing && visibleSource(source.id))
  })
  const complete = (entry: Pending, reference?: string) => {
    state.pending.delete(entry.source)
    entry.finish(reference, id => {
      state.grants.set(id, entry.source)
      draft?.selected.add(id)
    })
    refresh()
  }
  const request = async (entry: Pending) => {
    if (destination === undefined) return
    delete entry.error
    refresh()
    try {
      const { reference } = await authorizeConversation(api, destination, entry.source, entry.requestId)
      if (!state.active || state.pending.get(entry.source) !== entry) return
      if (!visibleSource(entry.source)) {
        complete(entry)
        toast({ tone: 'error', text: COPY.failed })
        return
      }
      complete(entry, reference)
    } catch (cause) {
      if (!state.active) return
      entry.error = errorMessage(cause)
      refresh()
    }
  }
  const add = useStableCallback((source: TaskSummary, start?: number, end?: number) => {
    const input = field.current
    if (!input || !allowed(source)) return
    const duplicate =
      state.pending.has(source.id) || [...state.grants].some(([key, id]) => id === source.id && input.value.includes(referenceMarker(key)))
    if (duplicate) {
      if (start !== undefined && end !== undefined) input.edit(input.value.slice(0, start) + input.value.slice(end), { start, end: start })
      input.focus({ preventScroll: true })
      toast({ text: COPY.duplicate, tone: 'ok' })
      return
    }
    const finish = reserveReference(input, source.title || REFERENCE_COPY.untitled, start, end)
    if (!finish) return
    const entry = { source: source.id, requestId: newRequestId(), finish }
    state.pending.set(source.id, entry)
    void request(entry)
  })
  useLayoutEffect(() => {
    if (!channel || destination === undefined) return
    const receiver = { accepts: allowed, add }
    channel.receiver.current = receiver
    return () => {
      if (channel.receiver.current === receiver) {
        channel.receiver.current = null
        channel.end()
      }
    }
  }, [channel, destination, state, allowed, add])
  const [picker, setPicker] = useState<{ owner: typeof state; token?: string }>()
  const open = useStableCallback((token?: string) => setPicker({ owner: state, ...(token ? { token } : {}) }))
  const token = picker?.owner === state ? picker.token : undefined
  const reference = token && conversationId(token)
  const close = () => setPicker(undefined)
  const replace = (value: string) => {
    const input = field.current
    if (input && !input.disabled && token) {
      const at = input.value.indexOf(token)
      if (at >= 0) {
        const caret = at + value.length
        input.edit(input.value.slice(0, at) + value + input.value.slice(at + token.length), { start: caret, end: caret })
      }
    }
    close()
    requestAnimationFrame(() => input?.focus({ preventScroll: true }))
  }
  const revoked = (id: string) => {
    state.grants.delete(id)
    draft?.selected.delete(id)
    const input = field.current
    if (!input || input.disabled) return
    const text = input.value
    let next = text
    for (const chip of promptChips(text, {}).reverse()) {
      if (chip.kind === 'conversation' && text.startsWith(referenceMarker(id), chip.start))
        next = next.slice(0, chip.start) + next.slice(chip.end)
    }
    if (next !== text) input.edit(next)
  }
  const select = (id: string, title: string, source: string) => {
    const input = field.current
    if (!state.active || !input || input.disabled || !visibleSource(source) || (token && !input.value.includes(token))) return close()
    draft?.selected.add(id)
    state.grants.set(id, source)
    const marker = conversationToken(id, title)
    if (token) return replace(marker)
    // The Host accepts explicit reference markers only outside a Code quotation.
    const previous = input.value
    const quote = codeContextStart(previous)
    const text = quote === undefined ? previous : previous.slice(0, quote)
    const typed = [text.trimEnd(), marker].filter(Boolean).join('\n') + '\n'
    input.edit(quote === undefined ? typed : typed + '\n' + previous.slice(quote), { start: typed.length, end: typed.length })
    requestAnimationFrame(() => input.focus({ preventScroll: true }))
    close()
  }
  const failed = [...state.pending.values()].find(entry => entry.error)
  return {
    add,
    openReference: target ? open : undefined,
    attachmentMenu: target
      ? [{ id: 'context', items: [{ id: 'reference', label: REFERENCE_COPY.title, onSelect: () => open() }] }]
      : undefined,
    picker:
      target && picker?.owner === state ? (
        <ConversationReferencePicker
          target={target}
          tasks={tasks}
          catalog={catalog}
          phone={phone}
          close={close}
          onRevoke={revoked}
          editing={reference ? { reference, remove: () => replace('') } : undefined}
          select={select}
        />
      ) : null,
    waiting: state.pending.size ? COPY.wait : undefined,
    notice: failed ? (
      <InlineNotice
        tone="error"
        action={
          <>
            <Button size="xs" onClick={() => void request(failed)}>
              {REFERENCE_COPY.retry}
            </Button>
            <Button size="xs" onClick={() => complete(failed)}>
              {COPY.dismiss}
            </Button>
          </>
        }>
        {COPY.failed} · {failed.error}
      </InlineNotice>
    ) : null,
  }
}

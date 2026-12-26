import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { Button, Kbd, TextAreaField, ValuePicker } from '@latch-code/ui'
import { escapeHiddenCharacters, VisibleText } from '../components/VisibleText.tsx'
import { useViewport } from '../breakpoints.ts'
import { defineCopy, formatNumber } from '../core/i18n.ts'
import { useShortcutBindings } from '../core/shortcutBindings.ts'
import { currentShell } from '../core/shell.ts'
import { shortcutButtonKeys } from '../workbenchShortcuts.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { AgentAvatar } from './AgentAvatar.tsx'
import { personalChat } from './chat.ts'
import { addressee, defaultAddressee, type RosterRow } from './roster.ts'
import { workbenchDraftState } from './workbench.ts'

const COPY = defineCopy(
  {
    title: '任务草稿',
    follow: '梳理上次对话',
    outline: '接着我们上次的对话，简要列出已经完成的事、还没解决的问题，以及最值得先做的一步。标明哪些需要我确认，先不要执行。',
    recipient: '交给谁',
    placeholder: (name: string) => `想交给${name}什么事？`,
    review: '去对话确认',
    busy: '请先查看当前对话，草稿会留在这里。',
    offline: '重新连接后可继续。',
    open: '查看对话',
    draft: '有草稿',
    resume: '其他任务草稿',
    resumeLabel: (name: string) => `继续写给${name}的草稿`,
    remaining: (available: number) => `还可输入 ${formatNumber(available)} 字`,
  },
  {
    title: 'Task draft',
    follow: 'Recap last chat',
    outline:
      'From our last conversation, summarize what is done, what is unresolved and the most useful next step. Flag anything that needs my confirmation. Do not act yet.',
    recipient: 'Assign to',
    placeholder: (name: string) => `What should ${name} help with?`,
    review: 'Review in chat',
    busy: 'Check the current chat first. Your draft stays here.',
    offline: 'Reconnect to continue.',
    open: 'View chat',
    draft: 'Draft',
    resume: 'Other task drafts',
    resumeLabel: (name: string) => `Resume draft for ${name}`,
    remaining: (available: number) => `Characters left: ${formatNumber(available)}`,
  },
)

const LIMIT = 8000
const draftId = (owner: string) => 'overview:' + owner

export function hasOverviewDraft(shell: ShellState, row: RosterRow) {
  return !row.workComputer && !!personalChat(shell.snapshot, row.id) && !!shell.firstChatDrafts.peek(draftId(row.id), true).trim()
}

export function OverviewDraft({
  shell,
  rows,
  preferred,
  followUp,
}: {
  shell: ShellState
  rows: readonly RosterRow[]
  preferred?: string | undefined
  followUp?: string | undefined
}) {
  const local = rows.filter(row => !row.workComputer && personalChat(shell.snapshot, row.id))
  const [picked, pick] = useState(() =>
    defaultAddressee(
      local.filter(row => !row.unavailable),
      preferred,
    ),
  )
  const input = useRef<HTMLTextAreaElement>(null)
  const target = addressee(local, picked ?? '')
  const focus = useRef<string | undefined>(undefined)
  useLayoutEffect(() => {
    const requested = focus.current
    focus.current = undefined
    const field = input.current
    if (!field || requested !== target?.id) return
    field.focus()
    field.setSelectionRange(field.value.length, field.value.length)
  }, [target?.id])
  if (!target) return null
  // Only the addressee, never the draft body, can appear in the picker or shortcuts.
  const saved = local.filter(row => row !== target && hasOverviewDraft(shell, row))
  const resume = (owner: string) => {
    focus.current = owner
    pick(owner)
  }
  return (
    <div className="agent-overview-draft" role="group" aria-label={COPY.title}>
      <DraftInput
        key={target.id}
        shell={shell}
        row={target}
        input={input}
        single={local.length === 1}
        suggest={target.id === followUp && !saved.length}>
        {local.length > 1 ? (
          <ValuePicker<string>
            variant="inline"
            label={COPY.recipient}
            leading={<AgentAvatar avatar={target.avatar} size={20} />}
            searchable={local.length > 6}
            value={target.id}
            options={local.map(row => ({
              value: row.id,
              label: escapeHiddenCharacters(row.name),
              description: escapeHiddenCharacters(row.duty),
              meta: saved.includes(row) ? COPY.draft : undefined,
            }))}
            onValueChange={resume}
          />
        ) : (
          <span className="agent-draft-owner">
            <AgentAvatar avatar={target.avatar} size={20} />
            <span>
              <VisibleText text={target.name} />
            </span>
          </span>
        )}
      </DraftInput>
      {saved.length > 0 && (
        <div className="agent-draft-resume">
          <span>{COPY.resume}</span>
          {saved.slice(0, 3).map(row => (
            <Button
              key={row.id}
              size="sm"
              variant="secondary"
              aria-label={COPY.resumeLabel(escapeHiddenCharacters(row.name))}
              onClick={() => resume(row.id)}>
              <AgentAvatar avatar={row.avatar} size={16} />
              <span>
                <VisibleText text={row.name} />
              </span>
            </Button>
          ))}
        </div>
      )}
    </div>
  )
}

function FocusHint() {
  useShortcutBindings()
  const keys = shortcutButtonKeys('compose', currentShell() !== null)
  return (
    keys && (
      <span aria-hidden="true">
        <Kbd keys={keys.join('+')} />
      </span>
    )
  )
}

/** The editor owns keystrokes. Rebuilding the roster and its picker is only necessary when the recipient changes. */
function DraftInput({
  shell,
  row,
  input,
  single,
  suggest,
  children,
}: {
  shell: ShellState
  row: RosterRow
  input: RefObject<HTMLTextAreaElement | null>
  single: boolean
  suggest: boolean
  children: ReactNode
}) {
  const phone = useViewport() === 'phone'
  const drafts = shell.firstChatDrafts
  const id = draftId(row.id)
  const [text, setText] = useState(() => drafts.peek(id, true))
  const state = workbenchDraftState(shell, row.id)
  const busy = !state.available || state.busy
  const reason = shell.connection !== 'connected' ? COPY.offline : row.unavailable || (busy ? COPY.busy : '')
  const started = !!text.trim()
  const ready = !reason && started
  const save = (value: string) => {
    drafts.save(id, value, true)
    setText(value)
  }
  const offer = suggest && !text && !reason
  const review = () => {
    if (!ready) return
    shell.fillAgentDraft(row.id, text, () => {
      if (drafts.peek(id, true) === text) drafts.remove(id)
    })
  }
  return (
    <>
      <TextAreaField
        ref={input}
        data-agent-overview-draft=""
        rows={1}
        label={
          <>
            <span className="sr-only">{COPY.title}</span>
            {!phone && !text && <FocusHint />}
          </>
        }
        placeholder={COPY.placeholder(escapeHiddenCharacters(row.name))}
        value={text}
        maxLength={LIMIT}
        onChange={event => save(event.currentTarget.value)}
        onKeyDown={event => {
          if (
            event.key !== 'Enter'
            || !(event.metaKey || event.ctrlKey)
            || event.shiftKey
            || event.altKey
            || event.nativeEvent.isComposing
            || event.keyCode === 229
            || event.defaultPrevented
          )
            return
          event.preventDefault()
          event.stopPropagation()
          if (!event.repeat) review()
        }}
      />
      {(!single || started || offer) && children}
      {offer && (
        <Button
          className="agent-draft-confirm"
          size="sm"
          variant="ghost"
          onClick={() => {
            save(COPY.outline)
            input.current?.focus()
          }}>
          {COPY.follow}
        </Button>
      )}
      {started
        && (busy && shell.connection === 'connected' && personalChat(shell.snapshot, row.id)?.state === 'ready' ? (
          <Button className="agent-draft-confirm" variant="outline" onClick={() => shell.openMyAgent({ id: row.id, tab: 'delegate' })}>
            {COPY.open}
          </Button>
        ) : (
          <Button
            className="agent-draft-confirm"
            variant="primary"
            showKeys={!phone}
            disabled={!ready}
            onClick={review}
            {...(ready ? { keys: ['mod', 'enter'] } : {})}>
            {COPY.review}
          </Button>
        ))}
      {reason && started && <span role="status">{reason}</span>}
      {text.length > LIMIT - 200 && <span className="agent-draft-count">{COPY.remaining(LIMIT - text.length)}</span>}
    </>
  )
}

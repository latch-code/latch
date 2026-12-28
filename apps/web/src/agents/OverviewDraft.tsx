import { useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { Button, EditGlyph, Kbd, TextAreaField, Tooltip, ValuePicker } from '@latch-code/ui'
import { escapeHiddenCharacters, VisibleText } from '../components/VisibleText.tsx'
import { useViewport } from '../breakpoints.ts'
import { defineCopy, formatNumber, plural } from '../core/i18n.ts'
import { useShortcutBindings } from '../core/shortcutBindings.ts'
import { currentShell } from '../core/shell.ts'
import { shortcutButtonKeys } from '../workbenchShortcuts.ts'
import type { ShellState } from '../shell/useShellLayout.tsx'
import { AgentAvatar } from './AgentAvatar.tsx'
import { personalChat } from './chat.ts'
import { addressee, defaultAddressee, type RosterRow } from './roster.ts'
import { agentIndex } from './agentIndex.ts'
import { findAgent } from './model.ts'
import { PROJECT_WORK_COPY, projectAttention } from './projectWork.ts'
import { canSuggestDraft, workbenchDraftState } from './workbench.ts'

const COPY = defineCopy(
  {
    title: '任务草稿',
    newTask: '下一步想做什么？',
    shortTask: '写下任务',
    follow: '梳理上次对话',
    project: (n: number) => `梳理 ${formatNumber(n)} 项待办`,
    projectWhy: (name: string) => `默认项目「${name}」有代码会话需要你处理。只填入草稿，确认后再发送。`,
    reviewOnly: '请标出来源，先不要审批或执行其他操作。',
    interrupted: '检查上次中断的任务',
    explain: '只填入草稿，确认后再发送',
    resumeCheck: '上次任务中断了。请先核对已完成的步骤、可能留下的改动和仍缺的验证，给我一个安全的续做方案。先不要修改或重复执行任何操作。',
    outline: '接着我们上次的对话，简要列出已经完成的事、还没解决的问题，以及最值得先做的一步。标明哪些需要我确认，先不要执行。',
    recipient: '交给谁',
    forAgent: (name: string) => `写给${name}`,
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
    newTask: 'What would you like to do next?',
    shortTask: 'New task',
    follow: 'Recap last chat',
    project: (n: number) => plural(n, { one: 'Review {n} session', other: 'Review {n} sessions' }),
    projectWhy: (name: string) => `Code sessions in the default project “${name}” need you. Fills a draft for review before sending.`,
    reviewOnly: ' Cite your sources. Do not approve anything or take any other action.',
    interrupted: 'Check interrupted task',
    explain: 'Fills a draft for you to review before sending',
    resumeCheck:
      'Our last task was interrupted. Review what finished, any changes left behind and outstanding checks. Suggest a safe way to resume. Do not make changes or repeat actions yet.',
    outline:
      'From our last conversation, summarize what is done, what is unresolved and the most useful next step. Flag anything that needs my confirmation. Do not act yet.',
    recipient: 'Assign to',
    forAgent: (name: string) => `For ${name}`,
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
  interrupted,
}: {
  shell: ShellState
  rows: readonly RosterRow[]
  preferred?: string | undefined
  followUp?: string | undefined
  interrupted: boolean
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
        suggest={target.id === followUp && !saved.length ? (interrupted ? 'interrupted' : 'recap') : undefined}>
        {local.length > 1 ? (
          <ValuePicker<string>
            variant="inline"
            lazy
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
  suggest: 'interrupted' | 'recap' | undefined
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
  const offer = !!suggest && !text && !reason
  const { snapshot, stopping } = shell
  const agent = offer && suggest === 'recap' ? findAgent(snapshot, row.id) : undefined
  const chat = agent?.defaultProjectId && personalChat(snapshot, row.id)
  const session = chat && chat.state === 'ready' && canSuggestDraft(shell, row.id, chat.sessionId) ? chat.sessionId : undefined
  const pending = useMemo(() => {
    const task = session && agentIndex(snapshot).tasks.get(session)
    return task && agent ? projectAttention(snapshot, agent, task, stopping) : undefined
  }, [snapshot, agent, session, stopping])
  const showRecipient = !single || started || offer
  const name = escapeHiddenCharacters(row.name)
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
        aria-description={COPY.forAgent(name)}
        placeholder={!showRecipient ? COPY.placeholder(name) : phone && !offer ? COPY.shortTask : COPY.newTask}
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
      {showRecipient && children}
      {offer && (
        <Tooltip content={pending ? COPY.projectWhy(pending.name) : COPY.explain}>
          <Button
            className="agent-draft-confirm"
            data-project={pending ? '' : undefined}
            size="sm"
            icon={EditGlyph}
            variant="ghost"
            onClick={() => {
              if (pending) save(PROJECT_WORK_COPY.askAttention(PROJECT_WORK_COPY.projectLabel(pending.name)) + COPY.reviewOnly)
              else save(suggest === 'interrupted' ? COPY.resumeCheck : COPY.outline)
              input.current?.focus()
            }}>
            {pending ? (
              <>
                <span className="agent-draft-project">{pending.name}</span>
                <span>{COPY.project(pending.count)}</span>
              </>
            ) : suggest === 'interrupted' ? (
              COPY.interrupted
            ) : (
              COPY.follow
            )}
          </Button>
        </Tooltip>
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

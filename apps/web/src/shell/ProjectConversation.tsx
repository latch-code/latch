import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { ArrowUp, ArrowDown, Square, BookOpen, ClipboardCheck, ArrowUpRight, History, ShieldCheck } from 'lucide-react'
import { Button, IconButton, StatusWord } from '@latch-code/ui'
import {
  SESSION_PROMPT_CHARS,
  type AgentAvatar as Avatar,
  type ProjectCoordinatorDetail,
  type ProjectCoordinatorMessage,
  type ProjectDecisionRecord,
} from '@latch-code/protocol'
import { AgentAvatar } from '../agents/AgentAvatar.tsx'
import { findAgent } from '../agents/model.ts'
import { VisibleText } from '../components/VisibleText.tsx'
import { MessageContent } from '../MessageContent.tsx'
import { primarySendKeys } from '../workbenchShortcuts.ts'
import { stopProjectRun } from './projectOperations.ts'
import { CoordinatorDecision } from './CoordinatorDecision.tsx'
import { defineCopy } from '../core/i18n.ts'
import { projectReadKey } from '../core/notificationCenter.ts'
import { errorMessage } from '../core/api.ts'
import { useStableCallback } from '../hooks/useStableCallback.ts'
import type { ShellState } from './useShellLayout.tsx'
import { projectReferences, type ProjectCards, type ProjectFocus } from './projectCards.ts'
import { ProjectError, ProjectStartCheck, type ProjectSettingPage } from './ProjectSettings.tsx'
import type { ProjectController } from './useProjectController.ts'

const COPY = defineCopy(
  {
    input: '发给项目统筹',
    prompt: '说说要达成的目标，或询问项目进展…',
    send: '发送给统筹',
    stop: '停止统筹',
    stopping: '正在停止统筹…',
    noRun: '还无法核对此轮，刷新项目后再试。',
    retryStop: '核对停止结果',
    new: '查看最新消息',
    returned: '任务交回 · 外部资料',
    details: '查看任务',
    you: '你',
    reply: '统筹',
    private: '含个人记忆 · 仅全部数据设备可见',
    shared: '项目记忆 · 有文件权限的设备可见',
    published: '项目记忆和角色指令 · 有文件权限的设备可见',
    changed: '角色已更新，暂用项目约定。请在统筹设置中重新核对指令与技能。',
    readOnly: '这台设备没有发送消息的权限。',
    offline: '连接中断，草稿已保留',
    missing: '统筹 Agent 不可用，请更换角色。',
    failed: '这一轮执行失败。请检查模型或运行状态后重试。',
    cancelled: '这一轮已停止。',
    interrupted: '这一轮意外中断。请核对已有结果，再决定是否继续。',
    running: '正在处理',
    waiting: '等待你处理',
    old: '只读 · 第',
    period: ' 期',
    back: '回到当前对话',
    history: '更早的消息',
    track: '回顾进展',
    arrange: '安排待办',
    open: '处理',
    review: (n: number) => '汇总 ' + n + ' 项交回结果',
    todo: (n: number) => '评估 ' + n + ' 项待办',
    reviewText: '请核对刚交回的任务，分别列出实际结果、缺少的证据和下一步建议。',
    todoText: '请评估未开始的待办，给出优先级、依赖和派发建议。先等我确认。',
    recap: '请基于本项目的当前账本和实际记录，梳理进展、阻塞项与下一步。',
    plan: '请把当前目标拆成能独立验收的任务，说明依赖和执行顺序，先让我确认。',
    split: '拆解项目目标',
    instructions: '本期对话从这里开始',
    opening: '先对齐项目目标，再安排下一步。',
    pendingStart: '首条消息还没确认',
    checkOriginal: '请在原设备重试。无法使用原设备时，可在有全部数据和运行权限的设备上核对。',
    intro: '我会结合项目约定和当前任务，帮你梳理进度、拆分工作、核对交回。',
    latestDecision: '最新决议',
    checkDecision: '查看决议',
    introTalk: '可以一起分析项目、梳理目标和进展。当前 Agent 尚未开启代码派发。',
    start: '新一期对话',
    goal: '当前目标',
    needHistory: '该期已结束，无法再发送消息。',
    more: '查看更早的消息',
    newer: '查看较新的消息',
    question: '需要回答',
    fetch: '正在读取对话…',
    retry: '重试',
    unconfirmed: '等待发送确认，原文已保留',
    inspect: '查看记忆范围',
  },
  {
    input: 'Message project coordinator',
    prompt: 'Describe the goal or ask about this project…',
    send: 'Send to coordinator',
    stop: 'Stop coordinator',
    stopping: 'Stopping…',
    noRun: 'Unable to confirm this run. Refresh the project to try again.',
    retryStop: 'Check stop',
    new: 'Latest messages',
    returned: 'Task returned · External material',
    details: 'Open task',
    you: 'You',
    reply: 'Lead',
    private: 'Personal memory · Full access only',
    shared: 'Project memory · Devices with file access',
    published: 'Project memory and role · Devices with file access',
    changed: 'The role changed. Review it again in coordinator settings. Only project guidance applies for now.',
    readOnly: 'This device cannot send messages.',
    offline: 'Offline. Your draft is kept.',
    missing: 'Choose another coordinator. This one is unavailable.',
    failed: 'This run failed. Check the model or runtime before retrying.',
    cancelled: 'This run stopped.',
    interrupted: 'This run was interrupted. Review its results before continuing.',
    running: 'Working',
    waiting: 'Needs you',
    old: 'Read only · Milestone ',
    period: '',
    back: 'Back to current chat',
    history: 'Earlier messages',
    track: 'Review progress',
    arrange: 'Plan to-dos',
    open: 'Review',
    review: (n: number) => 'Summarize ' + n + ' results',
    todo: (n: number) => 'Review ' + n + ' tasks',
    reviewText: 'Review the returned tasks. List observed outcomes, missing evidence and suggested next steps.',
    todoText: 'Review pending tasks, dependencies, priorities and delegation. Wait for my confirmation.',
    recap: 'Review the current project ledger and actual records. Summarize progress, blockers and next steps.',
    plan: 'Break down the current goal into independently verifiable steps. Show dependencies and order, then wait for my confirmation.',
    split: 'Break down the goal',
    instructions: 'This milestone starts here',
    opening: 'Set a goal, then plan the next step.',
    pendingStart: 'First message unconfirmed',
    checkOriginal: 'Retry from the original device. If you cannot, review this on a device with full data and run access.',
    intro: 'I can review progress, split the work and check results against this project’s guidance and tasks.',
    latestDecision: 'Latest decision',
    checkDecision: 'Review decision',
    introTalk: 'Discuss your project and review progress. Code dispatch is off for this agent.',
    start: 'New milestone',
    goal: 'Current goal',
    needHistory: 'This milestone is closed.',
    more: 'View earlier messages',
    newer: 'View newer messages',
    question: 'Answer needed',
    fetch: 'Loading conversation…',
    retry: 'Retry',
    unconfirmed: 'Waiting for confirmation. Your text is saved.',
    inspect: 'Review memory access',
  },
)

type Select = (focus: ProjectFocus) => void
const Spoken = memo(function Spoken({
  message,
  name,
  avatar,
  labels,
  open,
}: {
  message: ProjectCoordinatorMessage
  name?: string
  avatar?: Avatar | 'unknown'
  labels: ReadonlyMap<string, string>
  open: Select
}) {
  const { refs, text } = useMemo(() => projectReferences(message, labels), [message, labels])
  const byPerson = message.role === 'user' && !message.outside
  return (
    <article
      className="pj-message"
      data-person={byPerson ? '' : undefined}
      data-return={message.outside ? '' : undefined}
      data-message-id={message.id}
      aria-label={byPerson ? COPY.you : message.outside ? COPY.returned : COPY.reply}>
      {!byPerson && !message.outside && name && (
        <header className="pj-speaker">
          <AgentAvatar avatar={avatar ?? 'unknown'} size={22} still />
          <strong>
            <VisibleText text={name} />
          </strong>
        </header>
      )}
      {message.outside && (
        <div className="pj-return">
          <ClipboardCheck size={15} />
          {COPY.returned}
        </div>
      )}
      {byPerson || message.outside ? (
        <div className="pj-plain">
          <VisibleText text={message.text} />
        </div>
      ) : (
        <div className="message-text">
          <MessageContent text={text} streaming={!!message.streaming} messageId={message.id} />
        </div>
      )}
      {!!refs.length && (
        <div className="pj-refs">
          {refs.map((id, i) => (
            <button type="button" key={id} onClick={() => open({ id })}>
              <span>
                {message.returnedSessionId === id ? '' : '#' + (i + 1) + ' '}
                <VisibleText text={labels.get(id) || COPY.details} />
              </span>
              <ArrowUpRight size={12} />
            </button>
          ))}
        </div>
      )}
    </article>
  )
})

export type ProjectPage = { milestone: number; sessionId: string; before?: string; end?: number | undefined }

function cursorOf(detail: ProjectCoordinatorDetail): ProjectPage | undefined {
  const before = detail.messages[0]?.id
  const sessionId = detail.coordinator?.sessionId
  if (!detail.hasOlder || !before || !sessionId) return undefined
  return { milestone: detail.milestone, sessionId, before, end: detail.olderEnd }
}

/** Keep just one read-only page. Only cursors survive a page turn; a new Host scope unmounts the whole reader. */
function Earlier({
  shell,
  control,
  source,
  labels,
  open,
  back,
}: {
  shell: ShellState
  control: ProjectController
  source: ProjectPage
  labels: ReadonlyMap<string, string>
  open: Select
  back: () => void
}) {
  const { id, detail } = control
  const { api } = shell
  const [stack, navigate] = useState([source])
  const [response, setResponse] = useState<{
    page: ProjectPage
    revision: number
    round: number
    detail?: ProjectCoordinatorDetail
    error?: string
  }>()
  const [round, retry] = useState(0)
  const active = stack.at(-1)!
  const { sessionId, milestone } = active
  const allowed =
    !!detail
    && (detail.milestone === milestone
      ? detail.coordinator?.sessionId === sessionId
      : detail.history.some(item => item.milestone === milestone && item.sessionId === sessionId))
  const revision = allowed ? detail.revision : undefined
  useEffect(() => {
    if (revision === undefined) return undefined
    const { before, end } = active
    const page = { page: active, revision, round }
    const abort = new AbortController()
    const query = new URLSearchParams({ milestone: String(milestone) })
    if (before) query.set('before', before)
    if (end !== undefined) query.set('end', String(end))
    void api<ProjectCoordinatorDetail>('workspaces/' + encodeURIComponent(id) + '/coordinator?' + query, { signal: abort.signal })
      .then(data => {
        if (abort.signal.aborted) return
        if (
          data.projectId !== id
          || data.revision !== revision
          || data.milestone !== milestone
          || data.coordinator?.sessionId !== sessionId
        )
          return setResponse({ ...page, error: COPY.needHistory })
        setResponse({ ...page, detail: data })
      })
      .catch(reason => {
        if (!abort.signal.aborted) setResponse({ ...page, error: errorMessage(reason) })
      })
    return () => abort.abort()
  }, [api, id, revision, sessionId, milestone, active, round])
  const match = allowed && response?.page === active && response.revision === revision && response.round === round
  const busy = allowed && !match
  const verified = match ? response.detail : undefined
  const error = match ? response.error : undefined
  const next = verified && cursorOf(verified)
  return (
    <div className="pj-chat">
      <div className="pj-history">
        <History size={15} />
        {COPY.old}
        {milestone}
        {COPY.period}
        <Button size="xs" onClick={back}>
          {COPY.back}
        </Button>
      </div>
      <div className="pj-feed" key={stack.length} role="region" aria-label={COPY.old + milestone + COPY.period}>
        <div className="pj-feed-inner">
          {(error || !allowed) && (
            <div role="alert" className="pj-notice">
              {error || COPY.needHistory}
              <Button
                size="xs"
                onClick={() => {
                  retry(n => n + 1)
                  void control.refresh()
                }}>
                {COPY.retry}
              </Button>
            </div>
          )}
          {allowed && busy && <p className="pj-muted">{COPY.fetch}</p>}
          {next && (
            <Button size="xs" variant="ghost" disabled={busy} onClick={() => navigate([...stack, next])}>
              {COPY.more}
            </Button>
          )}
          {verified?.messages.map(message => (
            <Spoken key={message.id} message={message} labels={labels} open={open} />
          ))}
          {stack.length > 1 && (
            <Button size="xs" variant="ghost" onClick={() => navigate(stack.slice(0, -1))}>
              {COPY.newer}
            </Button>
          )}
        </div>
      </div>
    </div>
  )
}

function fitPrompt(field: HTMLTextAreaElement | null, draft: string) {
  if (!field) return
  if (!draft) {
    field.style.removeProperty('height')
    return
  }
  field.style.height = 'auto'
  field.style.height = Math.min(142, Math.max(52, field.scrollHeight)) + 'px'
}

export function ProjectConversation({
  decision,
  showDecision,
  input,
  shell,
  visible,
  control,
  cards,
  focus,
  settings,
  history,
  browse,
}: {
  shell: ShellState
  visible: boolean
  decision: ProjectDecisionRecord | undefined
  showDecision: (key: string) => void
  input: RefObject<HTMLTextAreaElement | null>
  control: ProjectController
  cards: ProjectCards
  focus: Select
  settings: (page: ProjectSettingPage) => void
  history: ProjectPage | undefined
  browse: (target?: ProjectPage) => void
}) {
  const { coordinator: lead, detail, draft, setDraft } = control
  const feed = useRef<HTMLDivElement>(null)
  const pinned = useRef(true)
  const [follow, showFollow] = useState(false)
  const { setReadingProject } = shell
  const sessionId = detail?.coordinator?.sessionId
  const reading = visible && !history && !follow ? projectReadKey(detail?.coordinator) : undefined
  useLayoutEffect(() => {
    if (!reading || !sessionId) return undefined
    setReadingProject({ sessionId, key: reading })
    return () => setReadingProject(undefined)
  }, [reading, sessionId, setReadingProject])
  const previous = detail && cursorOf(detail)
  const messages = detail?.messages ?? []
  const last = visible && !history ? messages.at(-1) : undefined
  const scroll = useStableCallback(() => {
    const box = feed.current
    if (box) box.scrollTop = box.scrollHeight
    pinned.current = true
    showFollow(false)
  })
  const watching = !!last
  useLayoutEffect(() => {
    // A hidden feed has no geometry. Follow a growing answer when it reappears, only for readers at the end.
    if (last && pinned.current) scroll()
  }, [last, scroll])
  useLayoutEffect(() => {
    const box = feed.current
    if (!watching || !box) return undefined
    const observer = new ResizeObserver(() => {
      if (pinned.current) scroll()
    })
    observer.observe(box)
    if (box.firstElementChild) observer.observe(box.firstElementChild)
    return () => observer.disconnect()
  }, [watching, scroll])
  useLayoutEffect(() => {
    if (!history && visible) fitPrompt(input.current, draft)
  }, [draft, history, input, visible])
  const open = useStableCallback(focus)
  const showInput = visible && !history && !!lead && !lead.unavailable && shell.access.scopes.has('run')
  useLayoutEffect(() => {
    const field = input.current
    if (!showInput || !field) return undefined
    // A keyboard resize can move the end of a long draft below the caret's old viewport.
    const resize = new ResizeObserver(() => {
      if (document.activeElement === field && field.value && field.selectionStart === field.value.length)
        field.scrollTop = field.scrollHeight
    })
    resize.observe(field)
    return () => resize.disconnect()
  }, [input, showInput])
  const decisionTask = decision?.workItemId && cards.labels.get(decision.workItemId)
  const blocked = control.disabled || lead?.startPending || lead?.unavailable || !lead
  const plainEnter = !shell.coarse && shell.preferences.sendKey === 'enter'
  const running = lead?.status === 'running' || lead?.status === 'waiting-approval'
  const ask = (text: string) => {
    setDraft(draft ? draft + '\n' + text : text)
    input.current?.focus()
  }
  const send = () => {
    if (!draft.trim() || running || blocked) return
    scroll()
    void control.send().then(ok => {
      if (ok) requestAnimationFrame(() => input.current?.focus())
    })
  }
  const { attention, todo } = cards.groups
  const returns =
    shell.snapshot.handoffs?.filter(
      item =>
        item.sourceSessionId === lead?.sessionId
        && item.status === 'returned'
        && (item.agentDelivery?.state === 'carry' || item.agentDelivery?.state === 'waiting'),
    ).length ?? 0
  const agent = lead && findAgent(shell.snapshot, lead.agentId)
  if (history)
    return (
      <Earlier
        key={history.sessionId}
        shell={shell}
        control={control}
        source={history}
        labels={cards.labels}
        open={open}
        back={() => browse()}
      />
    )
  if (!lead) return null
  const stopping = !!sessionId && shell.stopping.has(sessionId)
  const retry = !!sessionId && shell.cancelUncertain.has(sessionId)
  const canSend = !lead.unavailable && shell.access.scopes.has('run')
  const stop =
    running
    && sessionId
    && (!lead.runId ? (
      <span className="pj-muted">{COPY.noRun}</span>
    ) : retry || !canSend ? (
      <Button
        size="xs"
        variant="outline"
        disabled={shell.connection !== 'connected' || stopping}
        onClick={() => stopProjectRun(shell, sessionId, lead.runId)}>
        {retry ? COPY.retryStop : stopping ? COPY.stopping : COPY.stop}
      </Button>
    ) : (
      <IconButton
        icon={Square}
        label={stopping ? COPY.stopping : COPY.stop}
        disabled={shell.connection !== 'connected' || stopping}
        onClick={() => stopProjectRun(shell, sessionId, lead.runId)}
      />
    ))
  return (
    <div className="pj-chat">
      <div
        className="pj-feed"
        ref={feed}
        role="log"
        aria-live="off"
        aria-label={lead.name}
        onScroll={event => {
          if (!visible) return
          const box = event.currentTarget
          pinned.current = box.scrollHeight - box.scrollTop - box.clientHeight < 64
          showFollow(!pinned.current)
        }}>
        <div className="pj-feed-inner">
          {!detail ? (
            <p className="pj-muted">{COPY.fetch}</p>
          ) : messages.length ? (
            <>
              {previous && (
                <Button variant="ghost" size="xs" onClick={() => browse(previous)}>
                  {COPY.more}
                </Button>
              )}
              {messages.map(message => (
                <Spoken
                  key={message.id}
                  message={message}
                  name={lead.name}
                  avatar={agent?.avatar ?? 'unknown'}
                  labels={cards.labels}
                  open={open}
                />
              ))}
            </>
          ) : (
            <div className="pj-welcome" data-pending={lead.startPending || undefined}>
              <AgentAvatar avatar={agent?.avatar ?? 'unknown'} size={42} still />
              {decision && !lead.startPending ? (
                <>
                  <h2 className="pj-decision-title">
                    <VisibleText text={decisionTask || COPY.latestDecision} />
                  </h2>
                  <p className="pj-decision-choice">
                    {decision.id} · <VisibleText text={decision.choice} />
                  </p>
                </>
              ) : (
                <>
                  <h2>{lead.startPending ? COPY.pendingStart : detail.goal || COPY.opening}</h2>
                  <p>{lead.startPending ? COPY.checkOriginal : lead.canDispatch ? COPY.intro : COPY.introTalk}</p>
                </>
              )}
              {lead.startPending && <ProjectStartCheck shell={shell} control={control} />}
              {(!blocked || (decision && !lead.startPending)) && (
                <div className="pj-actions">
                  {decision && (
                    <Button size="sm" variant="primary" onClick={() => showDecision('decision:' + decision.id)}>
                      {COPY.checkDecision}
                    </Button>
                  )}
                  {!blocked && (
                    <>
                      <Button variant="outline" size="sm" onClick={() => ask(COPY.recap)}>
                        {COPY.track}
                      </Button>
                      <Button variant="outline" size="sm" onClick={() => ask(COPY.plan)}>
                        {COPY.split}
                      </Button>
                    </>
                  )}
                </div>
              )}
            </div>
          )}
          {(lead.status === 'failed' || lead.status === 'interrupted') && (
            <p className="pj-notice" role="alert">
              {COPY[lead.status]}
            </p>
          )}
          {lead.status === 'cancelled' && (
            <p className="pj-muted" role="status">
              {COPY.cancelled}
            </p>
          )}
        </div>
      </div>
      <div className="pj-compose">
        {follow && (
          <div className="pj-follow">
            <IconButton label={COPY.new} size="sm" icon={ArrowDown} onClick={scroll} />
          </div>
        )}
        <CoordinatorDecision shell={shell} control={control} visible={visible} />
        <ProjectError control={control} />
        <div className="pj-shortcuts">
          {running && (
            <StatusWord tone={lead.status === 'waiting-approval' ? 'warn' : 'running'}>
              {lead.status === 'waiting-approval' ? COPY.waiting : COPY.running}
            </StatusWord>
          )}
          {!blocked && returns > 0 && (
            <button type="button" onClick={() => ask(COPY.reviewText)}>
              {COPY.review(returns)}
            </button>
          )}
          {!blocked && !attention.length && !returns && !!todo.length && (
            <button type="button" onClick={() => ask(COPY.todoText)}>
              {COPY.todo(todo.length)}
            </button>
          )}
        </div>
        {lead.sharedRole === 'changed' && (
          <p className="pj-warning" role="status">
            {COPY.changed}
          </p>
        )}
        {!canSend ? (
          <div className="pj-input-foot">
            {lead.unavailable ? <p className="pj-notice">{COPY.missing}</p> : <p>{COPY.readOnly}</p>}
            {stop}
          </div>
        ) : (
          <div className="pj-input">
            <textarea
              className="pj-prompt"
              aria-label={COPY.input}
              placeholder={COPY.prompt}
              ref={input}
              value={draft}
              rows={2}
              maxLength={SESSION_PROMPT_CHARS}
              readOnly={!!control.uncertain || !!lead.startPending || control.busy}
              onChange={event => setDraft(event.target.value)}
              onKeyDown={event => {
                const key = event.nativeEvent
                if (event.defaultPrevented || key.isComposing || key.keyCode === 229 || key.getModifierState('AltGraph')) return
                if (key.key !== 'Enter' || key.shiftKey || key.altKey || (key.metaKey && key.ctrlKey)) return
                if (!plainEnter && !key.ctrlKey && !key.metaKey) return
                event.preventDefault()
                if (!key.repeat) send()
              }}
            />
            <div className="pj-input-foot">
              <button
                type="button"
                className="pj-scope"
                data-private={lead.sharePersonalMemory ? '' : undefined}
                aria-label={COPY.inspect}
                onClick={() => settings('context')}>
                {lead.sharePersonalMemory ? <ShieldCheck size={14} /> : <BookOpen size={14} />}
                <span>
                  {shell.connection !== 'connected'
                    ? COPY.offline
                    : lead.sharePersonalMemory
                      ? COPY.private
                      : lead.sharedRole === 'current'
                        ? COPY.published
                        : COPY.shared}
                </span>
              </button>
              {running ? (
                stop
              ) : (
                <button
                  type="button"
                  className="pj-send"
                  aria-label={COPY.send}
                  aria-keyshortcuts={plainEnter ? 'Enter Control+Enter Meta+Enter' : 'Control+Enter Meta+Enter'}
                  title={primarySendKeys(shell.preferences.sendKey, shell.coarse)}
                  disabled={blocked || !draft.trim()}
                  onClick={send}>
                  <ArrowUp size={18} strokeWidth={2.2} />
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

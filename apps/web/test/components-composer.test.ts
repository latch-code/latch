import { createElement } from 'react'
import { testHarness } from '@latch-code/testkit'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentQuestion, Approval, AppSnapshot, DispatchReview, HostCatalog, Message, TaskSummary } from '@latch-code/protocol'
import { useViewport } from '../src/breakpoints.ts'
import { workspaceSections } from '../src/components/Pickers.tsx'
import { Composer } from '../src/composer/Composer.tsx'
import {
  dispatchRefusal,
  meaningfulQuestionPrompt,
  parseOptionLabel,
  QuestionDrawer,
  storedQuestionDraft,
  type QuestionDrawerState,
} from '../src/composer/QuestionDrawer.tsx'
import { changeDispatchModel, isDispatchProfileValid } from '../src/composer/DispatchProfileFields.tsx'
import {
  canConfirmDispatch,
  dispatchAnswer,
  initialDispatchSelection,
  matchesDispatch,
  selectDispatchItems,
} from '../src/composer/DispatchReviewFields.tsx'
import { ApiError } from '../src/core/api.ts'
import { SessionFolders } from '../src/shell/SessionEnvironment.tsx'
import { DiffView, PREVIOUS_NOTES } from '../src/components/DiffView.tsx'
import { allowsByKey, approvalKeyCaps, ApprovalDrawer, isApprovalAllowKey, type ApprovalStatus } from '../src/composer/ApprovalDrawer.tsx'
import { ToolCard } from '../src/components/ToolCard.tsx'
import { setLocale } from '../src/core/i18n.ts'
import { approvalActions, type ApprovalGate } from '../src/core/permissions.ts'
import { APPROVAL_COPY, CODE_ROOT_COPY, CONFIRMATION_COPY, CONFIRMATION_RESULT_TEXT } from '../src/core/securityCopy.ts'
import { ConfirmationContent } from '../src/components/InlineConfirm.tsx'
import type { ConfirmationActions, ConfirmationView } from '../src/core/confirmations.ts'
import { ProjectRow, WorkspacesSettings } from '../src/settings/WorkspacesSettings.tsx'

vi.mock('../src/breakpoints.ts', { spy: true })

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

/** The approval drawer of one request, as the composer draws it. */
const Drawer = ({
  message,
  approval,
  gateFor,
  busy,
  status,
  presentation,
  builtin = false,
}: {
  message: Message | null
  approval: Approval
  gateFor?: (approval: Approval) => ApprovalGate
  busy?: string
  status?: ApprovalStatus
  presentation?: 'conversation'
  builtin?: boolean
  onDecide?: unknown
}) =>
  createElement(ApprovalDrawer, {
    ...(presentation ? { presentation } : {}),
    builtin,
    approvals: [approval],
    messages: message ? [message] : [],
    index: 0,
    onIndex: () => {},
    gateFor: gateFor ?? (item => approvalActions(item, null)),
    busy: new Map(busy ? [[approval.id, busy]] : []),
    statuses: new Map(status ? [[approval.id, status]] : []),
    onDecide: () => {},
  })

/** An approval card as the page renders it, with what this device's last choice left on it. */
const approvalCard = (extra: Partial<Approval>, status?: ApprovalStatus, gate?: ApprovalGate) =>
  renderToStaticMarkup(
    createElement(Drawer, {
      message: tool(),
      approval: approval(extra),
      ...(status ? { status } : {}),
      ...(gate ? { gateFor: () => gate } : {}),
    }),
  )
/** Whether 更多 offers the broader choice; folding an open preview is in the same menu and widens nothing. */
const offersMore = (html: string) =>
  /<button[^>]*class="ui-button approval-more"[^>]*>更多<svg/u.test(html) && html.includes(`data-label="${APPROVAL_COPY.allowSession}"`)
/** The words on a card's buttons, in order. */
/** A card's title as read: its action and path are spanned apart, the words are one string. */
function titleOf(html: string): string | undefined {
  const start = html.indexOf('<span class="approval-object"')
  if (start < 0) return undefined
  let depth = 0
  for (const tag of html.slice(start).matchAll(/<(\/?)span\b[^>]*>/gu)) {
    depth += tag[1] ? -1 : 1
    if (depth === 0) return html.slice(start, start + tag.index + tag[0].length).replace(/<[^>]+>/gu, '')
  }
  return undefined
}

const buttonLabels = (html: string) =>
  [...html.matchAll(/<button[^>]*class="ui-button"[^>]*>(?:<svg.*?<\/svg>)?([^<]+)<\/button>/g)].map(match => match[1])

const session = (extra: Partial<TaskSummary> = {}): TaskSummary => ({
  harnessId: 'standard',
  id: 's',
  title: 't',
  status: 'idle',
  updatedAt: '',
  ...extra,
})
const hostCatalog = (extra: Partial<HostCatalog> = {}): HostCatalog => ({
  harnesses: [testHarness('standard', { kind: 'builtin', label: 'Standard' })],
  providers: [{ id: 'fake', name: 'Fake', kind: 'openai-compatible', models: ['fake-chat', 'fake-coder-32k'], defaultModel: 'fake-chat' }],
  workspaces: [{ id: 'default', name: 'app', path: '/work/app' }],
  defaults: { harnessId: 'standard', mode: 'agent', workspaceId: 'default', model: { providerId: 'fake', model: 'fake-chat' } },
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

describe('decided approvals', () => {
  const diffs = [{ path: 'notes/plan.md', newText: 'x', previous: 'none' as const }]
  const decided = (decision: NonNullable<Message['tool']>['decision'], state: Message['state'] = 'failed', extra: Partial<Message> = {}) =>
    renderToStaticMarkup(
      createElement(ToolCard, {
        message: tool({
          state,
          text: '用户拒绝了本次工具调用，未执行该操作。',
          tool: {
            kind: 'edit',
            toolTitle: '写入文件',
            title: 'write_file',
            input: '{"path":"notes/plan.md","content":"x"}',
            diffs,
            output: '用户拒绝了本次工具调用，未执行该操作。',
            ...(decision ? { decision } : {}),
          },
          ...extra,
        }),
      }),
    )
  const at = new Date().toISOString()
  /** The words in the row's state slot. */
  const stateSlot = (html: string) =>
    /tool-card-state[^"]*">(?:<span class="ui-[^>]*>)?(.*?)<\/span>(?:<\/span>)?(?:<span class="process-time"|<\/span><\/button>)/u.exec(
      html,
    )?.[1] ?? ''

  it('folds a rejection into its row: 已拒绝 with the time in the state slot, never a failure, and no diff', () => {
    const html = decided({ outcome: 'rejected', at, via: 'other-device' })
    expect(html).toContain('写入文件')
    expect(html).toContain('notes/plan.md')
    expect(stateSlot(html)).toMatch(
      /^<span class="tool-decision-words" title="[^"]*在其他设备上决定" data-outcome="rejected">已拒绝 · \d{2}:\d{2}$/u,
    )
    expect(html).toContain('state-rejected')
    expect(html).toContain('latch-glyph-blocked')
    expect(html).not.toMatch(/state-failed|process-failed|tool-failure|失败/u)
    // One place says it: no second record line under the row.
    expect(html).not.toContain(' tool-decision"')
    expect(html.match(/已拒绝/gu)).toHaveLength(1)
    // Folded, not opened by itself like a failure with output, and the proposed diff is no evidence of a change.
    expect(html).not.toContain('data-open=""')
    expect(html).not.toContain('diff-view')
    expect(html).not.toMatch(/APPROVAL_REJECTED|。。/u)
  })

  it('records an allowance on its row, and says nobody’s answer without claiming the call did not run', () => {
    const allowed = decided({ outcome: 'allowed', at, via: 'this-mac' }, 'completed', { startedAt: at, completedAt: at })
    expect(allowed).toMatch(/<button type="button" class="tool-card-header"[^>]*title="[^"]*已允许 · [^"]*在这台 Mac 上决定"/u)
    expect(allowed).not.toContain(' tool-decision"')
    // The row's end keeps only how long it ran: the allowance and its time are in the tooltip.
    expect(stateSlot(allowed)).toBe('')
    expect(allowed.match(/已允许/gu)).toHaveLength(1)
    const cancelled = decided({ outcome: 'cancelled', at }, 'cancelled')
    // The words say nobody answered; the tooltip adds only when.
    expect(stateSlot(cancelled)).toMatch(/data-outcome="cancelled">已取消（会话停止）$/u)
    expect(cancelled).not.toContain('还没有人回答')
    const expired = decided({ outcome: 'expired', at }, 'cancelled')
    expect(stateSlot(expired)).toMatch(/data-outcome="expired">已过期$/u)
    for (const html of [cancelled, expired]) expect(html).not.toMatch(/已拒绝|决定"|失败|没有执行/u)
  })

  it('keeps the state an agent reports for a call that ran after a rejection, with one line that says so', () => {
    const html = decided({ outcome: 'rejected', at, via: 'other-device' }, 'completed', {
      text: '',
      toolName: 'edit',
      tool: { kind: 'edit', title: 'Edit src/app.ts', diffs, decision: { outcome: 'rejected', at, via: 'other-device' } },
    })
    expect(html).not.toContain('state-rejected')
    expect(stateSlot(html)).toBe('')
    // A Hint: the record and that the Harness reports it ran in view, where it was decided on the glyph, why behind ⓘ.
    expect(html).toMatch(
      /<div class="ui-hint tool-decision">.*title="[^"]*在其他设备上决定".*<span class="ui-hint-label">已拒绝 · \d{2}:\d{2} · Harness 报告仍执行了<\/span><span class="ui-hint-more"[^>]*aria-label="说明"/u,
    )
  })

  it('shows no record while the approval waits, and a failed call that was allowed still reads as a failure', () => {
    expect(approvalCard({ risk: 'R1' })).not.toContain('tool-decision')
    const failed = decided({ outcome: 'allowed', at }, 'failed', { startedAt: at })
    expect(failed).toContain('tool-failure')
    expect(failed).toContain('已允许 · ')
  })

  it('reads a rejection from before decision records as 已拒绝 without its internal code or a duration', () => {
    const html = renderToStaticMarkup(
      createElement(ToolCard, {
        message: tool({
          state: 'failed',
          createdAt: at,
          completedAt: new Date(Date.parse(at) + 300_000).toISOString(),
          text: 'APPROVAL_REJECTED: 用户拒绝了本次工具调用，未执行该操作。',
          tool: { title: 'write_file', output: 'APPROVAL_REJECTED: 用户拒绝了本次工具调用，未执行该操作。' },
        }),
      }),
    )
    expect(stateSlot(html)).toBe('已拒绝')
    expect(html).not.toMatch(/tool-failure|data-open=""|APPROVAL_REJECTED|process-time/u)
  })

  it('names a titled tool’s row by its title alone, with its ID in the tooltip, and keeps the ID on its approval card', () => {
    const row = decided({ outcome: 'allowed', at }, 'completed', { startedAt: at })
    expect(row).not.toContain('tool-card-name')
    expect(row).toMatch(/title="写入文件 notes\/plan.md\nwrite_file\n已允许 · /u)
    const card = renderToStaticMarkup(
      createElement(Drawer, {
        message: tool({ tool: { kind: 'edit', toolTitle: '写入文件', title: 'write_file', input: '{"path":"notes/plan.md"}' } }),
        approval: approval(),
        onDecide: noop,
      }),
    )
    expect(card).toContain('<code class="tool-card-name">write_file</code>')
  })
})

describe('approval cards', () => {
  it('shows each argument once: no repeated reason, and file content only as the diff', () => {
    const html = renderToStaticMarkup(
      createElement(Drawer, {
        message: tool({ tool: { kind: 'edit', title: 'Run ls' } }),
        onDecide: noop,
        presentation: 'conversation',
        approval: approval({
          reason: 'Run ls',
          arguments: JSON.stringify({ path: 'a.ts', content: 'SECRET_BODY\n' }),
          tool: { title: 'Run ls', diffs: [{ path: 'a.ts', newText: 'SECRET_BODY\n' }] },
        }),
      }),
    )
    expect(html.match(/Run ls/g)).toHaveLength(1)
    // The diff names the file and shows its content, so neither is repeated as an argument.
    expect(html).not.toContain('<dt>path</dt>')
    expect(html).not.toContain('<dt>content</dt>')
    expect(html).not.toContain('内容见改动')
    expect(html.match(/SECRET_BODY/g)).toHaveLength(1)
  })

  it('never lets a tool’s own title stand alone: its ID shows, and only a routine diff starts folded', () => {
    const asked = (extra: Partial<Approval>, gate?: ApprovalGate) =>
      renderToStaticMarkup(
        createElement(ApprovalDrawer, {
          approvals: [
            approval({
              toolName: 'shell',
              arguments: JSON.stringify({ command: 'rm -rf build' }),
              tool: { title: '读取配置', input: JSON.stringify({ command: 'rm -rf build' }) },
              ...extra,
            }),
          ],
          messages: [],
          index: 0,
          onIndex: noop,
          gateFor: gate ? () => gate : item => approvalActions(item, null),
          busy: new Map(),
          statuses: new Map(),
          onDecide: noop,
        }),
      )
    const open = /class="approval-preview"[^>]*data-open=""/u
    for (const html of [asked({ risk: 'R1' }), asked({ risk: 'R2' }), asked({ advisory: true })]) {
      expect(html).toContain('读取配置')
      expect(html).toContain('<code class="tool-card-name">shell</code>')
      expect(html).toMatch(open)
    }
    const routine = asked({
      risk: 'R1',
      toolName: 'write_file',
      tool: { title: '写入文件', diffs: [{ path: 'a.ts', newText: 'x\n' }] },
      arguments: JSON.stringify({ path: 'a.ts', content: 'x\n' }),
    })
    expect(routine).toContain('<code class="tool-card-name">write_file</code>')
    expect(routine).not.toMatch(open)
    const riskyDiff = asked({
      risk: 'R2',
      toolName: 'write_file',
      tool: { title: '写入文件', diffs: [{ path: 'a.ts', newText: 'x\n' }] },
      arguments: JSON.stringify({ path: 'a.ts', content: 'x\n' }),
    })
    expect(riskyDiff).toMatch(open)
  })

  it('marks bidirectional and invisible characters so the reviewed text is the written text', () => {
    const content = 'if (accessLevel != "user\u202E \u2066// Check if admin\u2069 \u2066") { grant() }\n'
    const html = renderToStaticMarkup(
      createElement(Drawer, {
        message: tool({ tool: { kind: 'edit', title: '写入 a\u200B.ts' } }),
        onDecide: noop,
        approval: approval({
          reason: '可能修改\u202Dworkspace',
          arguments: JSON.stringify({ path: 'a\u200B.ts', mode: 'x\u2067y', content }),
          options: [
            { id: 'allow_once', label: '允许一次', kind: 'allow_once' },
            { id: 'reject_once', label: '拒绝', kind: 'reject_once' },
          ],
          tool: { title: '写入 a\u200B.ts', diffs: [{ path: 'a\u200B.ts', oldText: '', newText: content }] },
        }),
      }),
    )
    expect(html).not.toMatch(/[\u202A-\u202E\u2066-\u2069\u200B]/)
    for (const code of ['202E', '2066', '2069', '200B', '202D', '2067']) expect(html).toContain(`\\u{${code}}</span>`)
    expect(html).toContain(APPROVAL_COPY.hiddenCharacters)
    expect(html).toContain('title="a\\u{200B}.ts"')
    // No allow option looks like the default choice.
    expect(html).not.toContain('data-variant="primary"')
  })

  const ALWAYS = [
    { id: 'reject_once', label: '拒绝', kind: 'reject_once' },
    { id: 'allow_once', label: '允许一次', kind: 'allow_once' },
    { id: 'allow_always', label: '本会话始终允许', kind: 'allow_always' },
  ] as const
  it('keeps 本会话始终允许 out of reach when the content hides characters', () => {
    const html = approvalCard({ risk: 'R1', reason: '写入 a\u200B.ts', options: [...ALWAYS] })
    expect(html).toContain(APPROVAL_COPY.hiddenCharacters)
    expect(offersMore(html)).toBe(false)
    expect(buttonLabels(html)).toEqual(['拒绝', '允许'])
    expect(html).not.toContain('data-variant="primary"')
    // A clean request still offers it.
    expect(offersMore(approvalCard({ risk: 'R1', options: [...ALWAYS] }))).toBe(true)
  })

  it('names the choice whose outcome is unknown and leaves 重试 as the one clear action', () => {
    const html = approvalCard({ risk: 'R1', options: [...ALWAYS] }, { uncertain: { decision: 'reject', optionId: 'reject_once' } })
    expect(html).toContain(APPROVAL_COPY.uncertainTitle('拒绝'))
    expect(html).toContain('「拒绝」的结果未知')
    expect(buttonLabels(html)).toEqual(['重试'])
    expect(html).not.toContain('data-variant="primary"')
    expect(offersMore(html)).toBe(false)
  })

  it('localizes a restored built-in choice and write action without translating the reported path', () => {
    const request = approval({
      risk: 'R1',
      options: [...ALWAYS],
      tool: { kind: 'edit', toolTitle: '写入文件', locations: ['docs/发布.md'] },
    })
    const card = (builtin: boolean) =>
      renderToStaticMarkup(
        createElement(Drawer, {
          message: null,
          approval: request,
          status: { uncertain: { decision: 'reject', optionId: 'reject_once' } },
          builtin,
        }),
      )
    try {
      setLocale('en')
      expect(card(true)).toContain('Result of “Deny” unknown')
      expect(titleOf(card(true))).toBe('Write file docs/发布.md')
      expect(titleOf(card(false))).toBe('写入文件 docs/发布.md')
      expect(card(false)).toContain('Result of “拒绝” unknown')
      setLocale('zh-CN')
      expect(card(true)).toContain('「拒绝」的结果未知')
      expect(titleOf(card(true))).toBe('写入文件 docs/发布.md')
    } finally {
      setLocale('zh-CN')
    }
  })

  it('keeps the unknown outcome visible after losing the original approval option', () => {
    const html = approvalCard(
      { risk: 'R1', options: [...ALWAYS] },
      { uncertain: { decision: 'allow', optionId: 'allow_always' } },
      { kind: 'R1', badge: { label: APPROVAL_COPY.waiting, tone: 'warn' }, explicit: true, options: [ALWAYS[0]] },
    )
    expect(html).toContain(APPROVAL_COPY.uncertainApproval)
    expect(buttonLabels(html)).toEqual([])
  })

  it('offers 核对 with the Host when an unknown choice cannot be sent again here', () => {
    const request = approval({ risk: 'R1', options: [...ALWAYS] })
    const card = (canRetry: boolean) =>
      renderToStaticMarkup(
        createElement(ApprovalDrawer, {
          approvals: [request],
          messages: [tool()],
          index: 0,
          onIndex: () => {},
          gateFor: item => approvalActions(item, null),
          busy: new Map(),
          statuses: new Map<string, ApprovalStatus>([[request.id, { uncertain: { decision: 'allow', optionId: 'allow_once' } }]]),
          onDecide: () => {},
          canRetry: () => canRetry,
          onCheck: () => Promise.resolve(),
        }),
      )
    expect(buttonLabels(card(true))).toEqual([APPROVAL_COPY.retry])
    const stuck = card(false)
    expect(stuck).toMatch(/「.+」的结果未知/u)
    expect(buttonLabels(stuck)).toEqual([APPROVAL_COPY.recheck])
    expect(stuck).not.toContain('data-variant="primary"')
  })

  it("shows an agent's options in the product's words", () => {
    const html = approvalCard({ advisory: true, options: [{ id: 'r', label: 'Reject', kind: 'reject_once' }] }, undefined, {
      kind: 'advisory',
      badge: { label: APPROVAL_COPY.advisory, tone: 'warn' },
      note: APPROVAL_COPY.advisoryNote,
      explicit: true,
      options: [
        { id: 'r', label: 'Reject', kind: 'reject_once' },
        { id: 'a', label: 'Allow', kind: 'allow_once' },
      ],
    })
    expect(buttonLabels(html)).toEqual(['拒绝', '允许'])
    // The agent's own words are only in the tooltip.
    expect(html).toContain('class="ui-tooltip"><span>Reject</span>')
    expect(html).not.toContain('>Reject</button>')
  })

  it('says where to confirm, with 取消, while the sheet is open, and the warnings it leaves out, never its sentence or details', () => {
    const actions: ConfirmationActions = { cancel: () => {}, dismiss: () => {} }
    const render = (view: ConfirmationView) => renderToStaticMarkup(createElement(ConfirmationContent, { view, actions }))
    const ticket = {
      id: 'cfm_1',
      action: 'plugin.package.apply' as const,
      title: '应用自定义插件',
      status: 'pending' as const,
      hashDisplay: 'a1b2-c3d4-e5f6-0718',
      expiresAt: new Date().toISOString(),
      reason: '应用插件「发布检查」',
      form: 'plugin.package.apply' as const,
      lines: [{ label: '工作目录', value: '/Users/u/proj' }],
      warnings: ['这个地址不使用 HTTPS，发给它的内容会以明文经过网络。'],
    }
    const waiting = render({ phase: 'waiting', ticket })
    for (const warning of ticket.warnings) expect(waiting).toContain(warning)
    expect(waiting).toContain('在系统窗口中确认')
    expect(waiting.match(/<button[^>]*>[^<]*<\/button>/gu)).toEqual([expect.stringMatching(/>取消<\/button>$/u)])
    for (const hidden of [ticket.reason, ticket.title, ticket.lines[0]!.value, ticket.hashDisplay, '确认详情', '系统表单'])
      expect(waiting).not.toContain(hidden)
    const bare = render({ phase: 'waiting', ticket: { ...ticket, warnings: [] } })
    expect(bare).toContain('在系统窗口中确认')
    expect(bare).not.toContain('confirm-warnings')
    // A place that says where to confirm itself gets only 取消.
    const quiet = renderToStaticMarkup(
      createElement(ConfirmationContent, { view: { phase: 'waiting', ticket }, actions, waitingWords: false }),
    )
    expect(quiet).not.toContain('在系统窗口中确认')
    expect(quiet.match(/<button[^>]*>[^<]*<\/button>/gu)).toEqual([expect.stringMatching(/>取消<\/button>$/u)])
    expect(render({ phase: 'sending', ticket })).toBe('')
    const failed = render({ phase: 'failed', ticket, message: CONFIRMATION_RESULT_TEXT.denied, reason: 'denied' })
    expect(failed).toContain(CONFIRMATION_RESULT_TEXT.denied)
    expect(failed).not.toContain(ticket.reason)
    expect(failed).not.toContain(ticket.title)
  })

  it('shows what a system form leaves out for a cut sentence, without hashes', () => {
    const actions: ConfirmationActions = { cancel: () => {}, dismiss: () => {} }
    const render = (view: ConfirmationView) => renderToStaticMarkup(createElement(ConfirmationContent, { view, actions }))
    const ticket = {
      id: 'cfm_2',
      action: 'provider.confirm-origin' as const,
      title: '确认模型服务地址',
      status: 'pending' as const,
      hashDisplay: 'a1b2-c3d4-e5f6-0718',
      expiresAt: new Date().toISOString(),
      reason: '允许 Latch 连接 service.example.com',
      form: 'origin.confirm' as const,
      lines: [{ label: '地址', value: 'https://service.example.com' }],
    }
    // A slot the Host cut ends or begins with 「…」, the only mark a sentence carries.
    const cut = {
      ...ticket,
      action: 'provider.confirm-origin' as const,
      form: 'origin.confirm' as const,
      reason: '允许 Latch 连接 …a-very-long-subdomain-of-the-service.example.com',
      lines: [{ label: '地址', value: 'https://not-the-service.a-very-long-subdomain-of-the-service.example.com' }],
    }
    expect(render({ phase: 'waiting', ticket: cut })).toContain(cut.lines[0]!.value)
    expect(render({ phase: 'waiting', ticket: { ...cut, reason: '允许 Latch 连接 service.example.com' } })).not.toContain('确认详情')
    expect(render({ phase: 'waiting', ticket: { ...ticket, lines: [] } })).not.toContain('确认详情')
    expect(render({ phase: 'sending', ticket })).toBe('')
  })

  it('names the session a refused confirmation waits for, in one line', () => {
    const actions: ConfirmationActions = { cancel: () => {}, dismiss: () => {} }
    const render = (view: ConfirmationView) => renderToStaticMarkup(createElement(ConfirmationContent, { view, actions }))
    const named = render({
      phase: 'paused',
      reason: 'blocked',
      message: 'x',
      blocked: { action: 'device.enroll', tasks: [{ id: 'acp-1', title: '修复设置页密钥丢失', harnessId: 'codex' }] },
    })
    expect(named).toContain('正在运行「修复设置页密钥丢失」，结束后才能配对新设备。')
    const several = render({
      phase: 'paused',
      reason: 'blocked',
      message: 'x',
      blocked: {
        action: 'policy.change',
        tasks: [
          { id: 'a', title: '\u202E改名', harnessId: 'codex' },
          { id: 'b', title: '', harnessId: 'codex' },
        ],
      },
    })
    expect(several).toContain('等 2 个会话，结束后才能放宽设置。')
    // A title that hides characters shows them as markers.
    expect(several).toContain('\\u{202E}')
    const unnamed = render({ phase: 'paused', reason: 'blocked', message: 'x', blocked: { tasks: [] } })
    expect(unnamed).toContain(CONFIRMATION_COPY.blocked)
  })

  it('keeps the preview short: a long diff shows its first rows and a fold bar for the rest', () => {
    const newText = Array.from({ length: 18 }, (_, index) => `line ${index + 1}`).join('\n') + '\n'
    const html = renderToStaticMarkup(
      createElement(Drawer, {
        message: tool(),
        presentation: 'conversation',
        approval: approval({
          risk: 'R1',
          arguments: JSON.stringify({ path: 'docs/notes.md', content: newText }),
          tool: { diffs: [{ path: 'docs/notes.md', oldText: '', newText }] },
        }),
      }),
    )
    expect(html).toContain('展开其余 12 行')
    expect(html).toContain('line 6')
    expect(html).not.toContain('line 7<')
  })

  it('titles a request by what it asks to do, after the glyph of its kind, puts 更多 first, and pages through several requests', () => {
    const html = approvalCard({
      risk: 'R1',
      options: [...ALWAYS],
      tool: {
        toolTitle: '写入文件',
        input: JSON.stringify({ path: 'docs/notes.md', content: 'a\nb\n' }),
        diffs: [{ path: 'docs/notes.md', oldText: '', newText: 'a\nb\n' }],
      },
    })
    expect(html).toMatch(
      /<div class="approval-title"><span class="approval-kind" aria-hidden="true"><svg[^>]*latch-glyph-edit[^>]*>.*?<\/svg><\/span><span class="approval-object" data-split="">.*?<\/span><span class="approval-stat"><span class="stat-add">\+2<\/span>/u,
    )
    // The action reads as words and the path as code, its folder apart from its name; the title is the same string.
    expect(html).toContain(
      '<span class="approval-action">写入文件</span> <span class="approval-path"><span class="approval-path-folder">docs/</span><wbr/><span class="approval-path-name">notes.md</span></span>',
    )
    expect(titleOf(html)).toBe('写入文件 docs/notes.md')
    // A deep folder may wrap only after a separator.
    const deep = approvalCard({
      risk: 'R1',
      tool: {
        toolTitle: '写入文件',
        input: JSON.stringify({ path: 'apps/web/notes.md', content: 'a\n' }),
        diffs: [{ path: 'apps/web/notes.md', oldText: '', newText: 'a\n' }],
      },
    })
    expect(deep).toContain('<span class="approval-path-folder">apps/<wbr/>web/</span><wbr/>')
    expect(titleOf(deep)).toBe('写入文件 apps/web/notes.md')
    // No word of waiting stands in for the title, and the tool's ID and 查看改动 sit on the line under it.
    expect(html).not.toMatch(/需要你/u)
    expect(html).toMatch(
      /<div class="approval-meta"><code class="tool-card-name">write_file<\/code><button[^>]*class="ui-button approval-see"[^>]*>查看改动<\/button>/u,
    )
    // 更多 · 拒绝 · 允许.
    const order = [...html.matchAll(/<button[^>]*class="ui-button(?: approval-more)?"[^>]*>([^<]+)/gu)].map(match => match[1])
    expect(order).toEqual(['更多', '拒绝', '允许'])
    const two = renderToStaticMarkup(
      createElement(ApprovalDrawer, {
        approvals: [approval({ risk: 'R1' }), approval({ id: 'ap2', risk: 'R1' })],
        messages: [],
        index: 1,
        onIndex: noop,
        gateFor: item => approvalActions(item, null),
        busy: new Map(),
        statuses: new Map(),
        onDecide: noop,
      }),
    )
    expect(two).toContain('<span>2/2</span>')
  })

  it('shows the command from the approval with its extra arguments and keeps the tool title in the tooltip', () => {
    const html = renderToStaticMarkup(
      createElement(ApprovalDrawer, {
        presentation: 'workbench',
        approvals: [
          approval({
            risk: 'R1',
            toolName: 'shell',
            arguments: JSON.stringify({ command: 'pnpm test', cwd: 'projects' }),
          }),
        ],
        messages: [
          tool({ toolName: 'shell', tool: { kind: 'execute', title: '运行测试', input: JSON.stringify({ command: 'pnpm lint' }) } }),
        ],
        index: 0,
        onIndex: noop,
        gateFor: item => approvalActions(item, null),
        busy: new Map(),
        statuses: new Map(),
        onDecide: noop,
      }),
    )
    expect(html).toMatch(/<span class="approval-kind" aria-hidden="true"><svg[^>]*latch-glyph-terminal/u)
    expect(html).toMatch(/class="approval-object is-command"[^>]*>pnpm test<\/span>/u)
    expect(html).toContain('projects')
    expect(html).not.toContain('pnpm lint')
    expect(html).toMatch(/role="tooltip" class="ui-tooltip"><span>运行测试\nshell<\/span>/u)
    expect(html).not.toContain('tool-card-name')
    // An open preview has no link under the title: 收起 is one of 更多.
    expect(html).toMatch(/class="approval-preview"[^>]*data-open=""/u)
    expect(html).not.toContain('approval-see')
    expect(html).toContain(`data-label="${APPROVAL_COPY.hidePreview}"`)
  })

  it('moves a known phone write ID to 更多 when the workbench shows its complete action and path', () => {
    const viewport = vi.mocked(useViewport).mockReturnValue('phone')
    const write = {
      kind: 'edit',
      toolTitle: '写入文件',
      input: JSON.stringify({ path: 'release.md', content: '验收说明' }),
      diffs: [{ path: 'release.md', newText: '验收说明' }],
    } satisfies NonNullable<Approval['tool']>
    const draw = (
      extra: Partial<Approval> = {},
      {
        presentation = 'workbench',
        busy,
        status,
      }: { presentation?: 'workbench' | 'conversation'; busy?: string; status?: ApprovalStatus } = {},
    ) =>
      renderToStaticMarkup(
        createElement(ApprovalDrawer, {
          presentation,
          approvals: [
            approval({
              reason: '该工具可能修改项目文件或产生外部副作用，需要你确认本次操作。',
              risk: 'R1',
              arguments: write.input,
              tool: write,
              ...extra,
            }),
          ],
          messages: [],
          index: 0,
          onIndex: noop,
          gateFor: item => approvalActions(item, null),
          busy: new Map(busy ? [['ap1', busy]] : []),
          statuses: new Map(status ? [['ap1', status]] : []),
          onDecide: noop,
        }),
      )
    try {
      const known = draw()
      expect(titleOf(known)).toBe('写入文件 release.md')
      expect(known).toContain('验收说明')
      expect(known).toContain('<div class="ui-menu-header" aria-hidden="true"><span>write_file</span>')
      expect(known).not.toContain('class="workbench-tool-name"')
      expect(known).toContain('data-single-file=""')
      const legacy = draw({ tool: { kind: 'edit', title: '写入 release.md', diffs: write.diffs } })
      expect(legacy).toContain('data-single-file=""')

      const workInput = JSON.stringify({ path: 'release.md' })
      const workTool = {
        kind: 'edit',
        toolTitle: '写入文件',
        title: '写入 release.md',
        input: workInput,
        locations: ['release.md'],
      } satisfies NonNullable<Approval['tool']>
      const work = draw({ arguments: workInput, tool: workTool })
      expect(titleOf(work)).toBe('写入文件 release.md')
      expect(work).toContain('<div class="ui-menu-header" aria-hidden="true"><span>write_file</span>')
      expect(work).not.toMatch(/workbench-tool-name|data-single-file|diff-file-header/u)
      const severalPaths = draw({ arguments: workInput, tool: { ...workTool, locations: ['release.md', 'other.md'] } })
      expect(severalPaths).toContain('<code class="workbench-tool-name">write_file</code>')
      const severalDiffs = draw({ tool: { ...workTool, diffs: [...write.diffs, { path: 'other.md', newText: '另一个文件' }] } })
      expect(severalDiffs).toContain('<code class="workbench-tool-name">write_file</code>')

      const risky = draw({ risk: 'R2', reason: '这项请求需要你核对风险。' })
      expect(risky).toContain('这项请求需要你核对风险。')
      expect(risky).toContain('<code class="workbench-tool-name">write_file</code>')
      expect(draw({ toolName: 'other_write' })).toContain('<code class="workbench-tool-name">other_write</code>')
      const differentPath = draw({ tool: { ...write, locations: ['archive/release.md'] } })
      expect(differentPath).toContain('<code class="workbench-tool-name">write_file</code>')
      expect(differentPath).toContain('class="diff-path" title="release.md"')
      expect(differentPath).not.toContain('data-single-file')
      const queryOnly = draw({ tool: { ...write, toolTitle: '查找', input: JSON.stringify({ query: 'release.md' }) } })
      expect(queryOnly).toContain('class="diff-path" title="release.md"')
      expect(queryOnly).not.toContain('data-single-file')
      expect(draw({}, { presentation: 'conversation' })).toContain('<code class="workbench-tool-name">write_file</code>')
      expect(draw({}, { busy: 'allow_once' })).toContain('<code class="workbench-tool-name">write_file</code>')
      const uncertain = draw({}, { status: { uncertain: { decision: 'allow', optionId: 'allow_once' } } })
      expect(uncertain).toContain('<code class="workbench-tool-name">write_file</code>')
      expect(uncertain).not.toMatch(/approval-buttons|approval-preview/u)
      expect(uncertain).toContain(APPROVAL_COPY.uncertainApproval)
    } finally {
      viewport.mockReset()
    }
  })

  it('takes no press until it has armed, so a click meant for what was there cannot land on it', () => {
    const html = renderToStaticMarkup(createElement(Drawer, { message: tool(), approval: approval({ risk: 'R1' }), onDecide: noop }))
    expect(html).toContain('data-arming=""')
    expect(buttonLabels(html)).toEqual(['拒绝', '允许'])
    expect(html.match(/<button[^>]*aria-disabled="true"/gu)).toHaveLength(2)
  })

  it('gives a high-risk request its reason on a line of its own, and allowing a lock', () => {
    const html = renderToStaticMarkup(
      createElement(Drawer, {
        message: tool(),
        approval: approval({ risk: 'R2' }),
        onDecide: noop,
        gateFor: (): ApprovalGate => ({
          kind: 'R2',
          badge: { label: '高风险', tone: 'err' },
          explicit: false,
          options: [
            { id: 'reject_once', label: '拒绝', kind: 'reject_once' },
            { id: 'allow_once', label: '允许一次', kind: 'allow_once' },
          ],
        }),
      }),
    )
    expect(html).toContain('data-risky=""')
    // The red reason, then the short fact; the Host's sentence is word for word behind ⓘ, not repeated in the details.
    expect(html).toContain('<div class="approval-clause"><span class="approval-clause-reason">高风险</span>')
    expect(html).toMatch(/class="ui-hint approval-clause-sentence"[^>]*>.*?每次都要确认/u)
    // The sentence is nowhere else on the card: only its ⓘ shows it, on hover or focus.
    expect(html).toMatch(/class="ui-hint approval-clause-sentence"(?:(?!<\/div>).)*class="ui-hint-more"/u)
    expect(html.match(/写入需要确认/gu) ?? []).toHaveLength(1)
    expect(html).toMatch(/data-variant="primary"[^>]*>(?:(?!<\/button>).)*?允许<\/button>/u)
  })

  it('approves only with exact Mod+Enter and never during composition or key repeat', () => {
    const chord = {
      key: 'Enter',
      metaKey: true,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      isComposing: false,
      keyCode: 13,
      repeat: false,
    }
    expect(isApprovalAllowKey(chord)).toBe(true)
    expect(isApprovalAllowKey({ ...chord, metaKey: false, ctrlKey: true })).toBe(true)
    for (const changed of [
      { shiftKey: true },
      { altKey: true },
      { ctrlKey: true },
      { metaKey: false },
      { isComposing: true },
      { keyCode: 229 },
      { repeat: true },
      { key: ' ' },
    ])
      expect(isApprovalAllowKey({ ...chord, ...changed }), JSON.stringify(changed)).toBe(false)
  })

  it('draws a key cap only on a button its key presses now', () => {
    const allowOnce = { kind: 'allow_once' } as const
    // ⌘⏎ allows an ordinary request of Latch 内置 or an older Host, never a high-risk request or an agent's ask.
    expect(allowsByKey({ kind: 'R1' }, allowOnce)).toBe(true)
    expect(allowsByKey({ kind: 'legacy' }, allowOnce)).toBe(true)
    expect(allowsByKey({ kind: 'R2' }, allowOnce)).toBe(false)
    expect(allowsByKey({ kind: 'advisory' }, allowOnce)).toBe(false)
    expect(allowsByKey({ kind: 'R1' }, { kind: 'allow_always' })).toBe(false)
    const now = { phone: false, shortcut: true, escapes: true, inCard: true, escapeRefuses: true }
    expect(approvalKeyCaps(now)).toEqual({ allow: ['mod', 'enter'], reject: ['esc'] })
    // A high-risk request or an agent's ask: Esc still refuses, 允许 has no key.
    expect(approvalKeyCaps({ ...now, shortcut: false })).toEqual({ reject: ['esc'] })
    // Focus outside the card (in the input, say): ⌘⏎ sends there, so 允许 shows none.
    expect(approvalKeyCaps({ ...now, inCard: false })).toEqual({ reject: ['esc'] })
    // Writing a note to send with the rejection, or focus in another field: Esc does not refuse.
    expect(approvalKeyCaps({ ...now, rejectWithNote: true })).toEqual({ allow: ['mod', 'enter'] })
    expect(approvalKeyCaps({ ...now, inCard: false, escapeRefuses: false })).toEqual({})
    // Not armed yet, or a choice on its way: no key does anything.
    expect(approvalKeyCaps({ ...now, shortcut: false, escapes: false })).toEqual({})
    // A phone draws none.
    expect(approvalKeyCaps({ ...now, phone: true })).toEqual({})
    // Rendered before focus is known, a card claims no key.
    expect(approvalCard({ risk: 'R1' })).not.toContain('ui-button-keys')
  })

  it('never labels a write without previous text as a new file', () => {
    const html = renderToStaticMarkup(
      createElement(Drawer, {
        message: tool(),
        onDecide: noop,
        presentation: 'conversation',
        approval: approval({
          arguments: JSON.stringify({ path: 'data.sqlite', content: 'x' }),
          tool: { diffs: [{ path: 'data.sqlite', newText: 'x' }] },
        }),
      }),
    )
    expect(html).not.toContain('>新文件<')
    expect(html).toContain(`<span class="ui-status-word" data-tone="warn" data-lock="" title="${PREVIOUS_NOTES.unknown}">原内容未知</span>`)
    expect(html).toContain(`<p class="approval-warning" role="note">${PREVIOUS_NOTES.unknown}</p>`)
    expect(html).toContain('@@ +1,1 @@')
    expect(html).not.toContain('−0')
    expect(html).not.toContain('-0,0')
  })

  it('labels a diff by what the producer reported about the previous file', () => {
    const render = (diff: { previous?: 'none' | 'text' | 'unavailable'; oldText?: string }) =>
      renderToStaticMarkup(createElement(DiffView, { diffs: [{ path: 'a.txt', newText: 'x\n', ...diff }] }))
    const created = render({ previous: 'none' })
    expect(created).not.toContain('>新文件<')
    expect(created).toContain('@@ -0,0 +1,1 @@')
    expect(created).not.toContain('data-tone="warn"')
    const hidden = render({ previous: 'unavailable' })
    expect(hidden).toContain(
      `<span class="ui-status-word" data-tone="warn" data-lock="" title="${PREVIOUS_NOTES.unavailable}">原内容未显示</span>`,
    )
    expect(hidden).toContain(`<p class="diff-note">${PREVIOUS_NOTES.unavailable}</p>`)
    expect(hidden).toContain('@@ +1,1 @@')
    for (const html of [hidden, render({})]) expect(html).not.toContain('>新文件<')
    expect(render({})).toContain('>原内容未知</span>')
    const edited = render({ previous: 'text', oldText: 'y\n' })
    expect(edited).not.toMatch(/新文件|原内容/)
    expect(edited).toContain('−1')
    const card = renderToStaticMarkup(
      createElement(Drawer, {
        message: tool(),
        onDecide: noop,
        approval: approval({
          tool: {
            diffs: [
              { path: 'big.bin', newText: 'x', previous: 'unavailable' },
              { path: 'new.txt', newText: 'y', previous: 'none' },
            ],
          },
        }),
      }),
    )
    expect(card).toContain(`<p class="approval-warning" role="note">${PREVIOUS_NOTES.unavailable}</p>`)
    expect(card).not.toContain(PREVIOUS_NOTES.unknown)
  })
})

describe('a folder inside Latch’s program directory', () => {
  const start = { id: 'default', name: 'app', path: '/repo/latch', codeRoot: true as const }
  const folders = () =>
    renderToStaticMarkup(
      createElement(SessionFolders, {
        snapshot: appSnapshot({ catalog: hostCatalog({ workspaces: [start] }) }),
        summary: session({ cwd: start.path }),
        local: true,
        admin: false,
      }),
    )

  it('warns about the running copy by the Host’s flag without asking the person to change projects', () => {
    const html = folders()
    expect(html).toContain('data-tone="warn"')
    expect(html).toContain(CODE_ROOT_COPY.notice)
    expect(html).toContain(CODE_ROOT_COPY.startDir)
    expect(html).not.toContain('添加项目')
    expect(html).not.toContain('每次写入')
    // Nothing for a folder the Host does not flag.
    const plain = renderToStaticMarkup(
      createElement(SessionFolders, {
        snapshot: appSnapshot({ catalog: hostCatalog({ workspaces: [{ ...start, codeRoot: undefined }] }) }),
        summary: session({ cwd: start.path }),
        local: true,
        admin: false,
      }),
    )
    expect(plain).not.toContain(CODE_ROOT_COPY.notice)
  })

  it('marks the folder in the new session’s project picker and in 设置 › 项目', () => {
    const sections = workspaceSections(
      hostCatalog({ workspaces: [start, { id: 'w2', name: 'site', path: '/work/site' }] }),
      'default',
      noop,
    )
    const items = sections.flatMap(section => section.items)
    const flagged = items.find(item => item.id === 'default')
    expect(renderToStaticMarkup(createElement('div', null, flagged?.tag))).toContain(`data-tone="warn">${CODE_ROOT_COPY.badge}</span>`)
    expect(items.find(item => item.id === 'w2')?.tag).toBeUndefined()
    const card = renderToStaticMarkup(
      createElement(ProjectRow, { workspace: { ...start, id: 'p1' }, owner: true, isDefault: false, folders: null, onRemove: noop }),
    )
    expect(card).toContain(CODE_ROOT_COPY.notice)
    // A saved project has the same warning without the start-directory sentence.
    expect(card).not.toContain(CODE_ROOT_COPY.startDir)
  })

  it('identifies the start directory in 设置 › 项目 without requiring another project', () => {
    const settings = (workspace: typeof start | Omit<typeof start, 'codeRoot'>) =>
      renderToStaticMarkup(
        createElement(WorkspacesSettings, {
          snapshot: appSnapshot({ catalog: hostCatalog({ workspaces: [workspace] }) }),
          access: { admin: true },
          onChanged: noop,
        }),
      )
    const flagged = settings(start)
    expect(flagged).toContain(CODE_ROOT_COPY.startDir)
    expect(flagged).not.toContain('要在其他文件夹中工作，请添加项目。')
    const { codeRoot: _codeRoot, ...ordinary } = start
    const plain = settings(ordinary)
    expect(plain).not.toContain(CODE_ROOT_COPY.startDir)
  })
})

describe('composer', () => {
  const base = {
    textareaRef: { current: null },
    variant: 'new' as const,
    label: '新会话消息',
    placeholder: '描述任务…',
    draft: '列出项目根目录',
    onDraft: noop,
    pending: null,
    sending: false,
    error: '',
    onRetry: noop,
    canSend: true,
    onSubmit: noop,
    sendKey: 'enter' as const,
    coarse: false,
    controls: null,
  }

  it('keeps an empty send focusable with its reason', () => {
    const empty = renderToStaticMarkup(createElement(Composer, { ...base, draft: '' }))
    expect(empty).toContain('aria-label="发送"')
    expect(empty).toContain('aria-disabled="true"')
    expect(empty).not.toMatch(/<button[^>]*aria-label="发送"[^>]*disabled=""/u)
  })

  it('puts what else the text can become right before send, and Enter stays with send', () => {
    const html = renderToStaticMarkup(createElement(Composer, { ...base, secondary: createElement('button', { type: 'button' }, '派活') }))
    const send = html.indexOf('aria-label="发送"')
    expect(html.indexOf('派活')).toBeGreaterThan(0)
    expect(html.slice(html.indexOf('派活'), send).match(/<button/gu)).toHaveLength(1)
    expect(html.match(/type="submit"/gu)?.length ?? 0).toBe(
      renderToStaticMarkup(createElement(Composer, base)).match(/type="submit"/gu)?.length ?? 0,
    )
  })

  it('keeps an oversized prompt editable and counts the source of a folded reference before sending', () => {
    const boundary = '😀'.repeat(8000)
    const render = (draft: string) => renderToStaticMarkup(createElement(Composer, { ...base, draft }))
    const allowed = render(' ' + boundary + ' ')
    expect(allowed).not.toMatch(/aria-label="发送"[^>]*aria-disabled/u)
    const oversized = render('[引用回复 session/message@0]\n> 原话\n' + boundary)
    expect(oversized).toContain('请缩短正文或引用')
    expect(oversized).toMatch(/aria-label="发送"[^>]*aria-disabled="true"/u)
  })

  it('puts stop in the send slot, and steps it back while an approval waits', () => {
    const html = renderToStaticMarkup(
      createElement(Composer, { ...base, draft: '', variant: 'session', run: { cancel: 'idle', onCancel: noop } }),
    )
    // Stop takes the send slot and is never red.
    expect(html).toContain('aria-label="停止"')
    expect(html).not.toContain('data-step-back')
    const waiting = renderToStaticMarkup(
      createElement(Composer, { ...base, draft: '', variant: 'session', stepBack: true, run: { cancel: 'idle', onCancel: noop } }),
    )
    expect(waiting).toContain('data-step-back')
  })

  it('replaces stop with send when an answer is written on desktop or touch', () => {
    const asking = {
      ...base,
      variant: 'session' as const,
      stepBack: true,
      answer: { kind: 'question' as const, onSubmit: noop },
      run: { cancel: 'idle' as const, onCancel: noop },
    }
    const empty = renderToStaticMarkup(createElement(Composer, { ...asking, draft: '' }))
    expect(empty.match(/aria-label="停止"/gu)).toHaveLength(1)
    expect(empty).toContain('data-step-back')
    expect(empty).not.toContain('aria-label="发送"')
    const written = renderToStaticMarkup(createElement(Composer, asking))
    expect(written).toContain('aria-label="发送"')
    expect(written).not.toContain('aria-label="停止"')
    const touch = renderToStaticMarkup(createElement(Composer, { ...asking, coarse: true }))
    expect(touch).toContain('aria-label="发送"')
    expect(touch).not.toContain('aria-label="停止"')
  })

  it('says a stop whose outcome is unknown once, in the bar with 重试, and leaves the stop button a square', () => {
    const html = renderToStaticMarkup(
      createElement(Composer, {
        ...base,
        draft: '',
        variant: 'session',
        run: { cancel: 'uncertain', onCancel: noop },
      }),
    )
    expect(html.match(/尚未确认/gu)).toHaveLength(1)
    expect(html.match(/重试/gu)).toHaveLength(1)
    expect(html).toContain('stop-glyph')
    expect(html).not.toContain('取消')
  })

  it('draws the text, then one line: 「+」, slash, the Harness, its permission and the one entry, then 「⋯」 and send in an end of their own, on a phone too', () => {
    const controls = createElement(
      'span',
      null,
      createElement('span', { 'data-composer-control': 'harness' }, 'Codex'),
      createElement('span', { 'data-composer-control': 'permission' }, '权限'),
      createElement('span', { 'data-composer-control': 'model' }, 'gpt-5.5 · 高'),
    )
    const order = (markup: string) =>
      [
        ...markup.matchAll(
          /class="prompt-editor"|class="composer-(controls|end)"|data-composer-control="(\w+)"|aria-label="(发送|插入命令)"/gu,
        ),
      ].map(match => (match[0] === 'class="prompt-editor"' ? 'text' : (match[1] ?? match[2] ?? (match[3] === '发送' ? 'send' : 'slash'))))
    expect(order(renderToStaticMarkup(createElement(Composer, { ...base, controls })))).toEqual([
      'text',
      'controls',
      'slash',
      'harness',
      'permission',
      'model',
      'end',
      'send',
    ])
    // What comes and goes by itself, as a Harness's limits mark, is no control of the input: at either width it stands
    // at the end of the line under the input, so when it appears or leaves nothing in the input moves.
    const usage = createElement('span', { 'data-composer-control': 'late' }, '68%')
    const wide = renderToStaticMarkup(createElement(Composer, { ...base, controls, usage }))
    expect(order(wide).slice(-4)).toEqual(['model', 'end', 'send', 'late'])
    expect(wide).toContain('class="composer-foot" data-usage=""')
    // No row of chips: a phone draws the same line, without the slash button; its limit stands at the end of the line
    // under the input, where its coming moves no control of the input.
    const phone = renderToStaticMarkup(createElement(Composer, { ...base, variant: 'session', inline: true, controls, usage }))
    expect(order(phone)).toEqual(['text', 'controls', 'harness', 'permission', 'model', 'end', 'send', 'late'])
    expect(phone).toContain('class="composer-foot" data-usage=""')
    expect(phone).not.toContain('composer-chips')
  })

  it('clears the editor copy and holds the send slot steady while an input submission is in flight, restoring on refusal', () => {
    const outgoing = { requestId: 'r1', prompt: 'x'.repeat(33_000), sessionId: 's' }
    const inFlight = renderToStaticMarkup(
      createElement(Composer, {
        ...base,
        draft: outgoing.prompt,
        variant: 'session',
        sending: true,
        pending: outgoing,
        outgoingInTranscript: true,
        queueable: true,
        steerable: true,
        run: { id: 'run-1', cancel: 'idle', onCancel: noop },
      }),
    )
    // While in flight, shownDraft is cleared (so even an oversized length warning is suppressed) and the slot stays on send.
    expect(inFlight).not.toContain('请缩短')
    expect(inFlight).toContain('aria-label="发送"')
    expect(inFlight).toContain('aria-busy="true"')
    expect(inFlight).not.toContain('aria-label="停止"')
    expect(inFlight).not.toContain('立即发送')
    expect(inFlight).not.toContain('排队')
    // Once a definite refusal settles sending and clears pending, the draft is restored and ready to send again.
    const refused = renderToStaticMarkup(
      createElement(Composer, {
        ...base,
        variant: 'session',
        sending: false,
        pending: null,
        error: 'Harness 未能启动，消息没有发出。',
      }),
    )
    expect(refused).not.toMatch(/aria-label="发送"[^>]*aria-disabled="true"/u)
    expect(refused).not.toContain('先写要发的内容')
  })

  it('shows a device that may only watch a dashed frame with the reason instead of the input', () => {
    const html = renderToStaticMarkup(createElement(Composer, { ...base, variant: 'session', readOnly: '这台设备不能发送消息' }))
    expect(html).toContain('data-variant="read-only"')
    expect(html).toContain('这台设备不能发送消息')
    expect(html).not.toContain('<textarea')
    expect(html).not.toContain('aria-label="发送"')
  })
})

describe('QuestionDrawer', () => {
  const questionState = (question: AgentQuestion, overrides: Partial<QuestionDrawerState['draft']> = {}): QuestionDrawerState => ({
    question,
    draft: {
      step: 0,
      answers: question.questions.map(item => ({ questionId: item.id, optionIds: [] })),
      other: [],
      ...overrides,
    },
    busy: false,
    error: '',
    locked: false,
    problem: undefined,
    complete: false,
    choose: noop,
    answerOther: () => true,
    otherProblem: () => undefined,
    editAnswer: noop,
    decline: noop,
    changeDispatch: noop,
    decideDispatch: noop,
    back: noop,
    next: noop,
    send: noop,
  })

  const dispatchReview = (): DispatchReview => ({
    catalog: {
      defaultHarnessId: 'one',
      harnesses: [
        {
          id: 'one',
          label: 'Alpha',
          models: [
            { id: 'opaque-1', label: 'Model A', efforts: [{ id: 'low', label: 'Low' }] },
            { id: 'opaque-2', label: 'Model B' },
          ],
          permissions: [{ id: 'ask', label: 'Ask' }],
          efforts: [{ id: 'high', label: 'High' }],
        },
      ],
    },
    tasks: [
      {
        id: 'task1',
        project: 'Payments',
        goal: '核对退款流程',
        worktree: true,
        worktreeSupported: true,
        returnScope: 'summary',
        roles: [{ id: 'lead', name: '开发', profile: { harnessId: 'one' } }],
      },
    ],
    canRemember: true,
  })

  function dispatchMarkup(review: DispatchReview, draft: Partial<QuestionDrawerState['draft']> = {}, canAnswer = true) {
    setLocale('zh-CN')
    const question: AgentQuestion = {
      id: 'review',
      toolCallId: 'start',
      state: 'pending',
      prompt: '确认派活',
      dispatch: review,
      questions: [
        {
          id: 'dispatch',
          label: '确认派活',
          multiple: false,
          options: [
            { id: 'confirm', label: '确认' },
            { id: 'cancel', label: '取消' },
          ],
        },
      ],
    }
    const state = questionState(question, { dispatch: initialDispatchSelection(review), ...draft })
    state.locked = !canAnswer || !!draft.pending
    return renderToStaticMarkup(createElement(QuestionDrawer, { state, asker: '发布统筹', canAnswer, onOther: noop }))
  }

  it('uses the chosen model’s own effort levels and drops incompatible choices', () => {
    const review = dispatchReview()
    const { catalog } = review
    catalog.harnesses[0]!.defaultModelLabel = 'Model A'
    expect(dispatchMarkup(review)).toContain('title="默认 · Model A"')
    expect(dispatchMarkup(review)).toContain('思考强度')
    review.tasks[0]!.roles[0]!.profile = { harnessId: 'one', modelId: 'opaque-2' }
    expect(dispatchMarkup(review)).not.toContain('思考强度')
    review.tasks[0]!.roles[0]!.profile.effort = 'high'
    expect(dispatchMarkup(review)).toContain('已不可用，请重选')
    const profile = { harnessId: 'one', permission: 'ask', effort: 'high' } as const
    expect(isDispatchProfileValid(catalog, profile)).toBe(true)
    expect(isDispatchProfileValid(catalog, { ...profile, modelId: 'opaque-2' })).toBe(false)
    expect(isDispatchProfileValid(catalog, { ...profile, permission: 'rule' })).toBe(false)
    const model = changeDispatchModel(profile, 'opaque-1')
    expect(model).toEqual({ harnessId: 'one', modelId: 'opaque-1', permission: 'ask' })
    expect(isDispatchProfileValid(catalog, { ...model, effort: 'low' })).toBe(true)
    expect(changeDispatchModel(model, '')).toEqual({ harnessId: 'one', permission: 'ask' })
    expect(isDispatchProfileValid(catalog, { ...model, harnessId: 'gone' })).toBe(false)
  })

  it('offers explicit dispatch controls and no numbered or free-text answers, including on retry', () => {
    setLocale('zh-CN')
    const review = dispatchReview()
    const html = dispatchMarkup(review)
    expect(html).toContain('Payments')
    expect(html).toContain('核对退款流程')
    expect(html).toContain('自动交回摘要')
    expect(html).not.toContain('摘要和证据')
    expect(html).toContain('记住这套执行配置')
    expect(html).toContain('取消派活')
    expect(html).not.toContain('question-option')
    expect(html).not.toContain('aria-keyshortcuts')
    const selection = initialDispatchSelection(review)
    selection.remember = true
    const answer = dispatchAnswer(selection, 'confirm')
    expect(answer).toEqual({ answers: [{ questionId: 'dispatch', optionIds: ['confirm'] }], dispatch: selection })
    expect(dispatchAnswer(selection, 'cancel')).toEqual({ answers: [{ questionId: 'dispatch', optionIds: ['cancel'] }] })
    const retry = dispatchMarkup(review, { dispatch: selection, pending: { requestId: 'first', ...answer } })
    expect(retry).toContain('重试确认派活')
    expect(retry).not.toContain('取消派活')
    expect(dispatchMarkup(review, {}, false)).toContain('此设备没有回答权限')
    expect(dispatchMarkup(review, {}, false)).not.toContain('取消派活')
  })

  function collaborationReview(): DispatchReview {
    const review = dispatchReview()
    const task = review.tasks[0]!
    return {
      ...review,
      canRemember: false,
      allowAdditions: true,
      consultations: [
        { id: 'ask1', agentId: 'a', name: '流程顾问', question: '流程是否完整？', mode: 'text-only' },
        { id: 'ask2', agentId: 'b', name: '产品顾问', question: '退款条件是什么？', mode: 'own-permissions' },
      ],
      tasks: [
        task,
        { ...task, id: 'task2', goal: '修复退款', after: [task.id] },
        { ...task, id: 'task3', goal: '检查通知' },
        { ...task, id: 'task4', goal: '验证', after: ['task2', 'task3'] },
      ],
    }
  }

  it('reviews all consultations and code tasks, cascading exclusions without silently adding dependents back', () => {
    const review = collaborationReview()
    const initial = initialDispatchSelection(review)
    expect(initial.consulted).toEqual(['ask1', 'ask2'])
    expect(initial.allowAdditions).toBeUndefined()
    expect(canConfirmDispatch(review, initial)).toBe(true)
    const html = dispatchMarkup(review)
    expect(html).toContain('确认本次分工')
    expect(html).toContain('确认 6 项')
    expect(html).toContain('仅文字，不使用工具')
    expect(html).toContain('可按自己的权限使用工具')
    expect(html).toContain('退款条件是什么？')
    expect(html).toContain('等任务 1 完成后执行')
    expect(html).not.toContain('<select')
    expect(html).not.toContain('记住这套执行配置')
    const reduced = selectDispatchItems(review, { ...initial, allowAdditions: true }, false, 'task1')
    expect(reduced.excluded).toEqual(['task1', 'task2', 'task4'])
    expect(reduced.tasks).toEqual(initial.tasks)
    expect(reduced.allowAdditions).toBeUndefined()
    expect(canConfirmDispatch(review, reduced)).toBe(true)
    expect(dispatchMarkup(review, { dispatch: reduced })).toContain('请先选择任务 1')
    expect(selectDispatchItems(review, reduced, true, 'task1').excluded).toEqual(['task2', 'task4'])
    expect(canConfirmDispatch(review, { ...initial, excluded: ['task1'] })).toBe(false)
    const firstRemoved = selectDispatchItems(review, reduced, false, 'ask1')
    expect(firstRemoved.consulted).toEqual(['ask2'])
    const codeOnly = selectDispatchItems(review, firstRemoved, false, 'ask2')
    expect(codeOnly.consulted).toEqual([])
    expect(canConfirmDispatch(review, codeOnly)).toBe(true)
    expect(dispatchAnswer(codeOnly, 'confirm').dispatch?.excluded).toEqual(['ask1', 'ask2', 'task1', 'task2', 'task4'])
    expect(dispatchMarkup(review, { dispatch: codeOnly })).toContain('确认 1 项')
    expect(matchesDispatch(review, { ...codeOnly, consulted: ['ask2'] })).toBe(false)
    expect(matchesDispatch(review, { ...initial, excluded: ['task3', 'task3'] })).toBe(false)
    expect(matchesDispatch(review, { ...initial, excluded: ['unrelated'] })).toBe(false)
    expect(matchesDispatch(review, { tasks: initial.tasks })).toBe(false)
  })

  it('confirms consultation-only plans, requires explicit recipients and permits an empty draft but no empty confirmation', () => {
    const review = collaborationReview()
    review.tasks = []
    delete review.allowAdditions
    const initial = initialDispatchSelection(review)
    expect(canConfirmDispatch(review, initial)).toBe(true)
    expect(canConfirmDispatch(review, { ...initial, consulted: ['ask2', 'ask1'] })).toBe(false)
    expect(canConfirmDispatch(review, { ...initial, allowAdditions: true })).toBe(false)
    const html = dispatchMarkup(review)
    expect(html).toContain('确认 2 项')
    expect(html).not.toContain('继续原任务')
    expect(html).not.toContain('仅本轮允许追加任务')
    const empty = selectDispatchItems(review, initial, false)
    expect(matchesDispatch(review, empty)).toBe(true)
    expect(canConfirmDispatch(review, empty)).toBe(false)
    expect(dispatchMarkup(review, { dispatch: empty })).toContain('请至少选择一项')
    expect(selectDispatchItems(review, empty, true)).toEqual(initial)
  })

  it('limits additional code sessions to the unchanged settings and selected worktrees, including on retry', () => {
    const review = collaborationReview()
    const selected = initialDispatchSelection(review)
    selected.allowAdditions = true
    expect(canConfirmDispatch(review, selected)).toBe(true)
    expect(dispatchMarkup(review, { dispatch: selected })).toContain('确认 6 项并允许追加')
    const pending = { requestId: 'first', ...dispatchAnswer(selected, 'confirm') }
    const retry = dispatchMarkup(review, { dispatch: selected, pending })
    expect(retry).toContain('重试确认派活')
    expect(retry).toContain('可能持续产生模型用量')
    expect(JSON.parse(storedQuestionDraft({ step: 0, answers: [], other: [], dispatch: selected, pending }))).toMatchObject({ pending })
    const first = selected.tasks[0]!
    first.worktree = false
    expect(canConfirmDispatch(review, selected)).toBe(false)
    first.worktree = true
    first.returnScope = 'none'
    expect(canConfirmDispatch(review, selected)).toBe(false)
    first.returnScope = 'summary'
    first.roles[0]!.profile = { harnessId: 'one', modelId: 'opaque-1' }
    expect(canConfirmDispatch(review, selected)).toBe(false)
    delete selected.allowAdditions
    expect(canConfirmDispatch(review, selected)).toBe(true)
    first.roles[0]!.profile = { harnessId: 'removed' }
    expect(canConfirmDispatch(review, selected)).toBe(false)
    expect(canConfirmDispatch(review, selectDispatchItems(review, selected, false, 'task1'))).toBe(true)
  })

  it('keeps permission to add sessions separate from saving single-task settings', () => {
    const review = dispatchReview()
    review.allowAdditions = true
    const selection = initialDispatchSelection(review)
    expect(canConfirmDispatch(review, { ...selection, remember: true, allowAdditions: true })).toBe(false)
    expect(canConfirmDispatch(review, { ...selection, remember: true })).toBe(true)
    expect(canConfirmDispatch(review, { ...selection, allowAdditions: true })).toBe(true)
    expect(dispatchMarkup(review, { dispatch: { ...selection, remember: true } })).toContain('仅本轮追加与记住配置只能选一项')
  })

  it('keeps potentially sensitive typed answers out of browser storage without erasing the other choices', () => {
    const other = 'sk-proj-' + 'k'.repeat(26)
    const draft = { step: 0, answers: [{ questionId: 'q', optionIds: ['selected'], other }], other: ['q'] }
    expect(JSON.parse(storedQuestionDraft(draft))).toMatchObject({ answers: [{ optionIds: ['selected'], other: '' }] })
    expect(draft.answers[0]?.other === other).toBe(true)
  })

  it('keeps each member’s task with its role and prevents clearing a required assignment or changing a fixed worktree', () => {
    const review = dispatchReview()
    review.canRemember = false
    review.tasks[0]!.team = '发布团队'
    review.tasks[0]!.roles.push({ id: 'test', name: '测试', after: ['lead'], profile: { harnessId: 'one' }, goal: '验证重复退款' })
    const selection = initialDispatchSelection(review)
    const html = dispatchMarkup(review)
    expect(html).toContain('等待「开发」完成')
    expect(html).toContain('验证重复退款')
    expect(html).not.toContain('记住这套执行配置')
    expect(canConfirmDispatch(review, selection)).toBe(true)
    const task = selection.tasks[0]!
    task.roles[1]!.goal = ' '
    expect(canConfirmDispatch(review, selection)).toBe(false)
    const sensitive = 'sk-' + 'proj-' + 'a'.repeat(28)
    task.roles[1]!.goal = sensitive
    expect(canConfirmDispatch(review, selection)).toBe(false)
    expect(storedQuestionDraft({ step: 0, dispatch: selection, answers: [], other: [] })).not.toContain(sensitive)
    expect(task.roles[1]!.goal === sensitive).toBe(true)
    task.roles[1]!.goal = '核对重试次数'
    expect(canConfirmDispatch(review, selection)).toBe(true)
    task.worktree = false
    expect(canConfirmDispatch(review, selection)).toBe(false)
    task.worktree = true
    task.roles.reverse()
    expect(canConfirmDispatch(review, selection)).toBe(false)
  })

  it('preserves a restored selection for retry and requires an explicit fix if the worktree or model became unavailable', () => {
    const review = dispatchReview()
    const selection = initialDispatchSelection(review)
    review.tasks[0]!.worktree = false
    review.tasks[0]!.worktreeSupported = false
    const chosen = selection.tasks[0]!
    chosen.roles[0]!.profile = { harnessId: 'one', modelId: 'removed' }
    expect(matchesDispatch(review, selection)).toBe(true)
    const html = dispatchMarkup(review, { dispatch: selection })
    expect(html).toContain('已不可用，请重选')
    expect(html).toContain('取消勾选会直接在项目目录执行')
    expect(canConfirmDispatch(review, selection)).toBe(false)
    chosen.roles[0]!.profile = { harnessId: 'one' }
    expect(canConfirmDispatch(review, selection)).toBe(false)
    chosen.worktree = false
    expect(canConfirmDispatch(review, selection)).toBe(true)
  })

  it('keeps the original session on follow-up even when its Harness is no longer offered for new sessions', () => {
    const review = dispatchReview()
    review.canRemember = false
    review.tasks[0]!.continuation = true
    review.tasks[0]!.continuationWarning = '项目里的改动直接做'
    review.catalog.harnesses = []
    const selection = initialDispatchSelection(review)
    selection.tasks[0]!.returnScope = 'none'
    expect(canConfirmDispatch(review, selection)).toBe(true)
    const html = dispatchMarkup(review)
    expect(html).toContain('继续原任务')
    expect(html).toContain('项目里的改动直接做')
    expect(html).toContain('自动交回摘要')
    expect(html).not.toContain('<select')
    expect(html).not.toContain('独立工作树')
    selection.tasks[0]!.roles[0]!.profile = { harnessId: 'another' }
    expect(canConfirmDispatch(review, selection)).toBe(false)
  })

  it('allows edits after a definite dispatch refusal, never on an uncertain write or receipt conflict', () => {
    setLocale('zh-CN')
    expect(dispatchRefusal(new ApiError(409, 'dispatch-stale', ''))?.()).toContain('取消派活')
    expect(dispatchRefusal(new ApiError(400, 'dispatch-selection-invalid', ''))?.()).toContain('调整')
    expect(dispatchRefusal(new ApiError(409, 'dispatch-profile-unavailable', ''))?.()).toContain('调整')
    expect(dispatchRefusal(new ApiError(403, 'scope-required', ''))?.()).toContain('权限')
    expect(dispatchRefusal(new ApiError(403, 'scope-required', ''), true)).toBeUndefined()
    expect(dispatchRefusal(new ApiError(409, 'request-conflict', ''))).toBeUndefined()
    expect(dispatchRefusal(new ApiError(503, 'dispatch-unavailable', ''))).toBeUndefined()
  })

  it('drops generic protocol boilerplate prompts while keeping real question context', () => {
    const questions = [{ id: 'q0', label: '文档类附件你希望采用哪种交互？', multiple: false, options: [] }]
    expect(meaningfulQuestionPrompt({ prompt: 'The agent has a question.', questions })).toBeUndefined()
    expect(meaningfulQuestionPrompt({ prompt: 'The agent has a question for you:', questions })).toBeUndefined()
    expect(meaningfulQuestionPrompt({ prompt: 'Please answer the following questions.', questions })).toBeUndefined()
    expect(meaningfulQuestionPrompt({ prompt: 'Codex 有几个问题', questions })).toBeUndefined()
    expect(meaningfulQuestionPrompt({ prompt: 'Claude Agent 的提问', questions })).toBeUndefined()
    expect(meaningfulQuestionPrompt({ prompt: '文档类附件你希望采用哪种交互？', questions })).toBeUndefined()
    expect(meaningfulQuestionPrompt({ prompt: '开始实现之前，确认一下你的偏好。', questions })).toBe('开始实现之前，确认一下你的偏好。')
  })

  it('extracts leading or trailing Recommended markers into a badge without losing plain labels', () => {
    expect(parseOptionLabel('(Recommended) 全屏压暗舞台：媒体直接无框居中')).toEqual({
      label: '全屏压暗舞台：媒体直接无框居中',
      recommended: true,
    })
    expect(parseOptionLabel('PostgreSQL（推荐）')).toEqual({
      label: 'PostgreSQL',
      recommended: true,
    })
    expect(parseOptionLabel('(Recommended)')).toEqual({
      label: '(Recommended)',
      recommended: false,
    })
    expect(parseOptionLabel('直接在右侧面板打开')).toEqual({
      label: '直接在右侧面板打开',
      recommended: false,
    })
  })

  it('renders single and multi-select questions once with inline option descriptions, recommended badges, and saved custom answers', () => {
    setLocale('zh-CN')
    const question: AgentQuestion = {
      id: 'q-design',
      toolCallId: 'call-1',
      state: 'pending',
      prompt: 'The agent has a question.',
      questions: [
        {
          id: 'preview',
          label: '文档类附件希望采用哪种交互？',
          multiple: false,
          options: [
            { id: 'stage', label: '(Recommended) 全屏压暗舞台', description: '与大图和视频保持一致' },
            { id: 'panel', label: '右侧文件预览面板' },
          ],
        },
        {
          id: 'checks',
          label: '运行哪些检查？',
          multiple: true,
          options: [
            { id: 'unit', label: '单元测试' },
            { id: 'e2e', label: '浏览器回归' },
          ],
        },
      ],
    }

    const step1 = renderToStaticMarkup(
      createElement(QuestionDrawer, {
        presentation: 'conversation',
        state: questionState(question, {
          answers: [
            { questionId: 'preview', optionIds: [], other: '手机用底部表单' },
            { questionId: 'checks', optionIds: ['unit'] },
          ],
          other: ['preview'],
        }),
        asker: 'Antigravity',
        canAnswer: true,
        onOther: noop,
      }),
    )
    expect(step1).not.toContain('The agent has a question.')
    expect(step1).not.toContain('(Recommended)')
    expect(step1).toContain('推荐')
    expect(step1).toContain('全屏压暗舞台')
    expect(step1).toContain('与大图和视频保持一致')
    expect(step1).toContain('手机用底部表单')
    expect(step1).toContain('question-radio')
    expect(step1.match(/文档类附件希望采用哪种交互？/gu)).toHaveLength(1)

    const step2 = renderToStaticMarkup(
      createElement(QuestionDrawer, {
        presentation: 'conversation',
        state: questionState(question, {
          step: 1,
          answers: [
            { questionId: 'preview', optionIds: ['stage'] },
            { questionId: 'checks', optionIds: ['unit'] },
          ],
        }),
        asker: 'Antigravity',
        canAnswer: true,
        onOther: noop,
      }),
    )
    expect(step2.match(/运行哪些检查？/gu)).toHaveLength(1)
    expect(step2).toContain('可多选')
    expect(step2).toContain('question-check')
    expect(step2).toContain('2/2')
  })
})

import { createElement } from 'react'
import { testHarness } from '@latch-code/testkit'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AppSnapshot, FileDirectoryListing, HostCatalog, RequestContextStep, TaskDetail, TaskSummary } from '@latch-code/protocol'
import {
  closePanelTab,
  freshPanelMemory,
  openPanelTab,
  panelChoices,
  parsePanelMemory,
  setPanelOpen,
  shownPanelTabs,
  type PanelMemory,
} from '../src/panel/panelTabs.ts'
import { SessionPanels } from '../src/components/SessionPanels.tsx'
import { FileBreadcrumb, breadcrumbFolders } from '../src/preview/FileBreadcrumb.tsx'
import { soleFolder } from '../src/preview/treeFiles.ts'
import { SessionFacts, SessionFolders, liveFolder } from '../src/shell/SessionEnvironment.tsx'
import * as changeReads from '../src/panel/changes/useChanges.ts'
import { SessionOverview } from '../src/shell/SessionOverview.tsx'
import type { ShellState } from '../src/shell/useShellLayout.tsx'
import { closedFile, closedFileName, closeTab, offerTab, type FileTab } from '../src/preview/useFileTabs.ts'
import { sessionMenuSections } from '../src/sessionMenu.ts'

const noop = () => {}
afterEach(() => {
  vi.unstubAllGlobals()
})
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

const render = (element: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(element)

describe('what the panel can open', () => {
  it('offers only what exists and is allowed here, in one order, each fixed panel with its letter', () => {
    expect(
      panelChoices({ browser: true, terminal: true, files: true, changes: true, outputs: true, delivery: true, overview: true }).map(
        row => [row.label, row.letter],
      ),
    ).toEqual([
      ['浏览器', 'B'],
      ['终端', 'T'],
      ['文件', 'F'],
      ['改动', 'D'],
      ['生成文件', 'G'],
      ['交付', 'P'],
      ['概要', 'O'],
    ])
    // A phone or another computer: no terminal; a read-only device: no 改动 or 交付.
    expect(panelChoices({ files: true, plugins: [{ id: 'p', title: '发布' }] }).map(row => [row.key, row.letter])).toEqual([
      ['files', 'F'],
      ['plugin:p', undefined],
    ])
    expect(panelChoices({})).toEqual([])
  })
})

describe('the open tabs', () => {
  const memory = (tabs: PanelMemory['tabs'], active?: PanelMemory['active']): PanelMemory => (active ? { tabs, active } : { tabs })

  it('start shut with nothing open until arranged on this device, and preserve open state and references across no-op edits', () => {
    expect(freshPanelMemory()).toEqual(memory([]))
    expect(freshPanelMemory()).toBe(freshPanelMemory())
    expect(shownPanelTabs(freshPanelMemory(), () => true)).toBe(freshPanelMemory())
    const opened = setPanelOpen(freshPanelMemory(), true)
    expect(opened).toEqual({ open: true, tabs: [] })
    expect(setPanelOpen(opened, true)).toBe(opened)
    const withTabs = openPanelTab(openPanelTab(opened, 'overview'), 'changes')
    expect(withTabs).toEqual({ open: true, tabs: ['overview', 'changes'], active: 'changes' })
    expect(openPanelTab(withTabs, 'changes')).toBe(withTabs)
    expect(shownPanelTabs(withTabs, () => true)).toBe(withTabs)
    expect(closePanelTab(withTabs, 'changes')).toEqual({ open: true, tabs: ['overview'], active: 'overview' })
    expect(closePanelTab(closePanelTab(withTabs, 'changes'), 'overview')).toEqual({ open: true, tabs: [] })
    expect(shownPanelTabs(withTabs, key => key === 'overview')).toEqual({ open: true, tabs: ['overview'], active: 'overview' })
    expect(setPanelOpen(withTabs, false)).toEqual({ open: false, tabs: ['overview', 'changes'], active: 'changes' })
  })

  it('focus a single-instance tab that is open instead of adding another, and add a new one at the end', () => {
    const open = memory(['overview', 'changes'], 'overview')
    expect(openPanelTab(open, 'changes')).toEqual(memory(['overview', 'changes'], 'changes'))
    expect(openPanelTab(open, 'terminal')).toEqual(memory(['overview', 'changes', 'terminal'], 'terminal'))
  })

  it('hand the selection to the next tab when the selected one closes, or the one before at the end, or to nothing', () => {
    const open = memory(['overview', 'changes', 'browser'], 'changes')
    expect(closePanelTab(open, 'changes')).toEqual(memory(['overview', 'browser'], 'browser'))
    expect(closePanelTab(memory(['overview', 'browser'], 'browser'), 'browser')).toEqual(memory(['overview'], 'overview'))
    expect(closePanelTab(memory(['overview'], 'overview'), 'overview')).toEqual(memory([]))
    expect(closePanelTab(open, 'overview')).toEqual(memory(['changes', 'browser'], 'changes'))
  })

  it('show only what this device may open of what was remembered', () => {
    const remembered = memory(['terminal', 'changes', 'plugin:gone'], 'terminal')
    // On a phone the terminal stays remembered but is not shown; the selection falls to the first shown.
    expect(shownPanelTabs(remembered, key => key === 'changes')).toEqual(memory(['changes'], 'changes'))
    expect(shownPanelTabs(remembered, () => false)).toEqual(memory([]))
  })

  it('read back only valid tabs and boolean open state from storage', () => {
    expect(parsePanelMemory({ open: true, tabs: ['changes', 'nope', 'plugin:x', 'changes', 3], active: 'plugin:x' })).toEqual({
      open: true,
      tabs: ['changes', 'plugin:x'],
      active: 'plugin:x',
    })
    expect(parsePanelMemory({ open: false, tabs: [] })).toEqual({ open: false, tabs: [] })
    expect(parsePanelMemory({ open: 'yes', tabs: ['changes'], active: 'browser' })).toEqual(memory(['changes']))
    expect(parsePanelMemory({ tabs: ['plugin:\u0007'] })).toEqual(memory([]))
    expect(parsePanelMemory('changes')).toBeUndefined()
  })
})

describe('the panel strip', () => {
  const summary = session({ cwd: '/work/app' })
  const choices = panelChoices({ files: true, changes: true, overview: true })

  it('shows the open tabs with a 「+」 and every one closable', () => {
    const html = render(
      createElement(SessionPanels, {
        summary,
        open: ['overview', 'changes'],
        active: 'overview',
        overview: 'overview',
        changes: 'changes',
        choices,
        onChoose: noop,
        onCloseTab: noop,
      }),
    )
    expect(html).toContain('aria-label="会话面板"')
    expect(html).toContain('aria-label="打开面板"')
    expect(html).toContain('aria-label="关闭概要"')
    expect(html).toContain('aria-label="关闭改动"')
    // A tab not yet shown is not read at all.
    expect(html).not.toContain('session-panel-changes')
    // 文件 was never opened: it waits in 「+」, not in the strip.
    expect(html).not.toMatch(/role="tab"[^>]*>[^<]*<[^>]*>[^<]*文件/u)
  })

  it('with nothing open shows the choices as icons and names with their keys, and no sentence', () => {
    const html = render(createElement(SessionPanels, { summary, open: [], choices, onChoose: noop, onCloseTab: noop, onExpand: noop }))
    expect(html).toContain('panel-empty-choice')
    for (const label of ['文件', '改动', '概要']) expect(html).toContain(label)
    expect(html).toContain('aria-keyshortcuts="F"')
    expect(html).not.toContain('aria-selected="true"')
    // Nothing to maximise and no close button: the panel's toggle shuts it.
    expect(html).not.toContain('aria-label="铺满"')
    expect(html).not.toMatch(/<p[ >]/u)
  })

  it('hides a remembered tab whose content this session lacks', () => {
    const html = render(createElement(SessionPanels, { summary, open: ['terminal', 'changes'], active: 'terminal', changes: 'changes' }))
    expect(html).not.toContain('终端')
    expect(html).toContain('session-panel-changes')
  })

  it('shows the two independent context reports with real zeros and never shows message contents', () => {
    expect(panelChoices({ context: true }).map(row => [row.key, row.letter])).toEqual([['context', 'C']])
    expect(parsePanelMemory({ tabs: ['context'], active: 'context' })?.active).toBe('context')
    const at = '2026-11-24T00:12:00Z'
    const detail: TaskDetail = {
      summary,
      approvals: [],
      liveText: '',
      cursor: 1,
      messages: [{ id: 'm', role: 'user', text: 'do not show this', freshContext: true, createdAt: at }],
      usageReport: { at, contextUsed: 0 },
      requestContext: {
        at,
        userMessages: 2,
        assistantMessages: 1,
        toolResults: 0,
        tools: 4,
        skills: 1,
        images: 0,
        inputTokens: 32,
        creator: true,
      },
    }
    const show = (source: TaskDetail) =>
      render(createElement(SessionPanels, { summary, detail: source, open: ['context'], active: 'context' }))
    const html = show(detail)
    expect(html).toContain('<dt>已用</dt><dd>0 tokens</dd>')
    expect(html).toContain('<dt>窗口容量</dt><dd>未报告</dd>')
    expect(show({ ...detail, usageReport: { at, contextUsed: 10, contextSize: 100, configuredContextSize: true } })).toContain(
      '容量来自模型设置',
    )
    expect(html).toContain('<strong>32 tokens</strong>')
    expect(html).toContain('3 条对话消息 · 4 个可用工具 · 1 项技能')
    expect(html).toContain('<summary>请求明细</summary>')
    expect(html).toContain('<dt>工具结果</dt><dd>0</dd>')
    expect(html).toContain('创作指引')
    expect(html).not.toContain('do not show this')
    const external = { ...detail }
    delete external.requestContext
    delete external.usageReport
    const empty = show(external)
    expect(empty).toContain('Harness 尚未报告窗口占用。')
    expect(empty).not.toContain('请求明细')
    expect(empty).toContain('最近一次重新开始上下文')
    expect(empty).not.toContain('do not show this')
    const stale = show({ ...detail, summary: session({ id: 'another-session' }) })
    expect(stale).toContain('正在读取会话上下文')
    expect(stale).not.toContain('32 tokens')
    const hidden = render(createElement(SessionPanels, { summary, detail, open: ['context'], active: 'context', panelsVisible: false }))
    expect(hidden).not.toContain('32 tokens')
  })

  it('shows text growth and its source at the selected request, keeping bytes, token reports and duration separate', () => {
    const before: RequestContextStep = {
      sequence: 7,
      at: '2026-11-24T01:20:00Z',
      turnId: 'turn',
      toolCalls: 1,
      status: 'completed',
      userMessages: 1,
      assistantMessages: 0,
      toolResults: 0,
      tools: 1,
      skills: 1,
      images: 0,
      bytes: { instructions: 50, skills: 25, toolSchemas: 125, user: 100, assistant: 0, toolResults: 0 },
      inputTokens: 91,
      outputTokens: 15,
      durationMs: 1150,
    }
    const after: RequestContextStep = {
      ...before,
      sequence: 8,
      inputTokens: 0,
      toolResults: 1,
      toolCalls: 0,
      durationMs: 32,
      bytes: { ...before.bytes, assistant: 20, toolResults: 180 },
    }
    delete after.outputTokens
    const show = (...contextSteps: RequestContextStep[]) => {
      const detail: TaskDetail = {
        summary,
        liveText: '',
        approvals: [],
        cursor: 0,
        contextSteps,
        messages: [
          { id: 'first-turn', role: 'user', text: 'private text', createdAt: before.at },
          { id: 'steer', role: 'user', text: 'private directive', createdAt: before.at, steered: true },
          { id: 'turn', role: 'user', text: 'private next turn', createdAt: after.at },
        ],
      }
      return render(createElement(SessionPanels, { summary, detail, open: ['context'], active: 'context', onRevealTurn: noop }))
    }
    const html = show(before, after)
    expect(html).toContain('第 8 次请求')
    expect(html).toContain('查看第 2 轮对话')
    expect(html).not.toContain('private')
    expect(html).toContain('最近 2 次请求')
    expect(html).toContain('<strong>500 B</strong>')
    expect(html).toContain('+200 B')
    expect(html).toContain('工具结果增加 180 B')
    expect(html).toContain('<dt>输入 token</dt><dd>0</dd>')
    expect(html).toContain('<dt>输出 token</dt><dd>未报告</dd>')
    expect(html).toContain('<dt>请求耗时</dt><dd>32 ms</dd>')
    expect(html).toContain('<th scope="row">技能</th><td>1</td><td>25</td>')
    expect(html).toContain('<th scope="row">用户消息</th><td>1</td><td>100</td>')
    const reset = { ...before, sequence: after.sequence + 1, freshContext: true as const }
    expect(show(after, reset)).toContain('重新开始上下文')
    expect(show(after, reset)).not.toContain('净减少')
    expect(show(reset)).not.toContain('净减少')
    expect(show({ ...after, unmeasuredTools: 1 }, reset)).not.toContain('净减少')
    const sameSize = { ...before, sequence: after.sequence }
    expect(show(before, sameSize)).toContain('各来源文本大小与上次相同')
    const shifted = show(before, { ...sameSize, bytes: { ...sameSize.bytes, user: 50, toolResults: 50 } })
    expect(shifted).toContain('工具结果增加 50 B')
    expect(shifted).toContain('净变化 0 B')
    const partial = show(before, { ...after, unmeasuredTools: 1 })
    expect(partial).toContain('1 个工具定义未计入文本大小')
    expect(partial).not.toContain('工具结果增加')
    expect(show({ ...before, turnId: 'missing' })).not.toContain('查看第')
  })
})

describe('the file breadcrumb', () => {
  it('walks every folder of the path, from the root', () => {
    expect(breadcrumbFolders('latch', 'guide.md')).toEqual([{ name: 'latch', dir: '' }])
    expect(breadcrumbFolders('latch', 'apps/web/main.tsx')).toEqual([
      { name: 'latch', dir: '' },
      { name: 'apps', dir: 'apps' },
      { name: 'web', dir: 'apps/web' },
    ])
  })

  it('names an attachment as an attachment, with no folders to open', () => {
    const html = render(
      createElement(FileBreadcrumb, {
        context: { kind: 'session', sessionId: 's' },
        rootName: 'latch',
        path: 'note.txt',
        name: 'note.txt',
        attachment: true,
        browsable: true,
        onOpen: noop,
      }),
    )
    expect(html).toContain('消息附件')
    expect(html).not.toContain('file-crumb"')
  })
})

describe('a device that cannot list folders', () => {
  it('sees where the file lives, with no menu to open', () => {
    const html = render(
      createElement(FileBreadcrumb, {
        context: { kind: 'session', sessionId: 's' },
        root: 'r',
        rootName: 'latch',
        path: 'apps/note.txt',
        name: 'note.txt',
        attachment: false,
        browsable: false,
        onOpen: noop,
      }),
    )
    expect(html).toContain('latch')
    expect(html).toContain('apps')
    expect(html).not.toContain('aria-haspopup')
  })
})

describe('a folder with a single folder in it', () => {
  const listing = (entries: Array<{ name: string; kind: 'file' | 'directory' }>, truncated = false) =>
    ({ entries, truncated }) as unknown as FileDirectoryListing

  it('reads as one row only when the listing is whole and holds nothing else', () => {
    expect(soleFolder(listing([{ name: 'src', kind: 'directory' }]))).toBe('src')
    expect(soleFolder(listing([{ name: 'src', kind: 'directory' }], true))).toBeUndefined()
    expect(soleFolder(listing([{ name: 'a.ts', kind: 'file' }]))).toBeUndefined()
    expect(
      soleFolder(
        listing([
          { name: 'src', kind: 'directory' },
          { name: 'a.ts', kind: 'file' },
        ]),
      ),
    ).toBeUndefined()
    expect(soleFolder(undefined)).toBeUndefined()
  })
})

describe('the session in the breadcrumb', () => {
  it('lists what became of each folder and which ones the agent can reach', () => {
    const catalog = hostCatalog({
      harnesses: [testHarness('codex', { label: 'Codex', projectFolders: { access: 'primary' } })],
      workspaces: [
        {
          id: 'w',
          name: 'app',
          path: '/work/app',
          folders: [
            { id: 'a', path: '/work/app', primary: true },
            { id: 'b', path: '/work/lib', unavailable: true },
          ],
        },
      ],
    } as unknown as Partial<HostCatalog>)
    const html = render(
      createElement(SessionFolders, {
        summary: session({
          harnessId: 'codex',
          workspaceId: 'w',
          cwd: '/work/app',
          folders: [
            { id: 'a', path: '/work/app' },
            { id: 'b', path: '/work/lib' },
            { id: 'c', path: '/work/old' },
          ],
        }),
        snapshot: appSnapshot({ catalog }),
        local: false,
        admin: false,
      }),
    )
    expect(html).toContain('文件夹 · 3')
    expect(html).toContain('找不到')
    expect(html).toContain('已移出项目')
    expect(html).toContain('data-unused=""')
    expect(html).toContain('crumb-note')
  })

  it('has nothing to say of a chat session’s folders', () => {
    const html = render(
      createElement(SessionFolders, {
        summary: session({ mode: 'chat', cwd: '/work/app' }),
        snapshot: appSnapshot(),
        local: false,
        admin: false,
      }),
    )
    expect(html).toBe('')
  })
})

describe('a session the menu can save as a project', () => {
  it('offers 存为项目 only when the caller can do it', () => {
    const actions = { rename: noop, pin: noop, archive: noop, export: noop, remove: noop }
    const labels = (extra: object) =>
      sessionMenuSections(session(), { ...actions, ...extra }, 'run')
        .flatMap(section => section.items)
        .map(item => item.label)
    expect(labels({})).not.toContain('存为项目…')
    expect(labels({ saveProject: noop })).toContain('存为项目…')
  })
})

describe('a document offered behind the open file', () => {
  const tab = (id: string, fresh = false): FileTab => ({
    id,
    target: { sessionId: 's', reference: `${id}.md`, rootId: 'default' },
    ...(fresh ? { fresh } : {}),
  })
  const full = ['a', 'b', 'c', 'd', 'e', 'f'].map(id => tab(id))

  it('waits in a tab while there is room, once', () => {
    expect(offerTab([tab('a')], tab('b', true)).map(item => item.id)).toEqual(['a', 'b'])
    expect(offerTab([tab('a')], { ...tab('x', true), target: tab('a').target }).map(item => item.id)).toEqual(['a'])
  })

  it('never pushes out a tab already in the strip', () => {
    expect(offerTab(full, tab('g', true))).toBe(full)
  })

  it('keeps only a resolved project location and revision for a closed tab', () => {
    const file = { path: 'a.ts', root: 'default', etag: 'v1', handle: 'never-retain', secret: false } as NonNullable<FileTab['file']>
    const opened = { ...tab('a'), file, readingLine: { current: 12 } }
    expect(closedFile(opened)).toEqual({ target: { sessionId: 's', rootId: 'default', reference: 'a.ts', line: 12 }, version: 'v1' })
    const roots = [
      { id: 'default', path: '/projects/client' },
      { id: 'other', path: '/projects/server' },
    ]
    expect(closedFileName(closedFile(opened)!, roots)).toBe('client/a.ts')
    expect(closedFileName(closedFile(opened)!, [roots[0]!, { id: 'other', path: '/different/client' }])).toBe('default/a.ts')
    expect(closedFile(tab('a'))).toBeUndefined()
    const diffFocus = { entryId: 'msg:1', messageId: 'msg', diffIndex: 1, nonce: 1 }
    const tool = { id: 't', target: { sessionId: 's', reference: 'a.ts', rootId: 'default', view: 'changes' as const }, diffFocus }
    expect(closedFile(tool)).toEqual({ target: tool.target, diffFocus })
    expect(closedFile({ ...tool, recordedOnly: true })).toBeUndefined()
    expect(closedFile({ ...opened, recordedOnly: true })).toBeUndefined()
    for (const hidden of [{ secret: true }, { folder: '/outside' }, { attachmentId: 'a' }]) {
      expect(closedFile({ ...opened, file: { ...file, ...hidden } })).toBeUndefined()
    }
  })

  it('loses its dot when closing another tab puts it on show', () => {
    const closed = closeTab([tab('a'), tab('b', true)], 'a', 'a')
    expect(closed.selected).toBe('b')
    expect(closed.tabs[0]!.fresh).toBeUndefined()
    expect(closeTab([tab('a'), tab('b', true), tab('c')], 'a', 'c').tabs[1]!.fresh).toBe(true)
  })
})

describe('a project folder the session froze', () => {
  const project = { id: 'p', name: 'app', path: '/work/app', folders: [{ id: 'default', path: '/work/moved' }] }

  it('opens only while it is still the folder the session names', () => {
    expect(liveFolder(project, [{ id: 'default', path: '/work/moved' }], 'default')).toBeDefined()
    expect(liveFolder(project, [{ id: 'default', path: '/work/app' }], 'default')).toBeUndefined()
    expect(liveFolder(project, undefined, 'default')).toBeDefined()
    expect(liveFolder(undefined, undefined, 'default')).toBeUndefined()
  })
})

describe('the facts below the folders', () => {
  const detail = (config: NonNullable<TaskDetail['config']>) =>
    ({ summary: session(), messages: [], approvals: [], config }) as unknown as TaskDetail
  const option = { id: 'speed', name: 'Speed', currentValue: 'fast', options: [{ value: 'fast', name: 'Fast' }] }

  it('state the options of a session that takes no input, with the reason', () => {
    const text = render(
      createElement(SessionFacts, {
        summary: session(),
        detail: detail([option]),
        harness: undefined,
        gate: { kind: 'read-only', text: '只能查看' },
      }),
    )
    expect(text).toContain('Speed')
    expect(text).toContain('Fast')
    expect(text).toContain('只能查看')
  })

  it('leave them to the composer while it is open', () => {
    const text = render(
      createElement(SessionFacts, { summary: session(), detail: detail([option]), harness: undefined, gate: { kind: 'open' } }),
    )
    expect(text).not.toContain('Speed')
  })
})

describe('the session overview', () => {
  const baseShell = (current: TaskDetail, extra: Partial<ShellState> = {}): ShellState => {
    const catalog = hostCatalog({ workspaces: [{ id: 'proj-app', name: '设置项目', path: '/work/app' }] })
    const snapshot = appSnapshot({
      catalog,
      device: { ...appSnapshot().device, dataScope: 'all' },
    })
    return {
      connection: 'connected',
      canViewChanges: true,
      canDeliver: true,
      canBrowseFiles: true,
      snapshot,
      current,
      catalog,
      topHarness: catalog.harnesses[0],
      access: { local: false, admin: true, legacy: false, scopes: new Set(['view', 'run', 'admin']) },
      gate: { kind: 'open' },
      route: { entry: 'sessions', start: false },
      board: false,
      pageMode: false,
      infoPage: false,
      columnOpen: false,
      panelAvailable: () => true,
      choose: noop,
      revealContextRow: () => false,
      selectApproval: noop,
      openChangesTab: noop,
      showSurface: noop,
      closePanel: noop,
      closeInfoPage: noop,
      ...extra,
    } as unknown as ShellState
  }

  it('omits raw execute commands while showing pending items, plan steps, project folders and session facts', () => {
    const summary = session({
      cwd: '/work/app',
      workspaceId: 'proj-app',
      model: 'fake-coder-32k',
      usage: { inputTokens: 12_000, outputTokens: 3_000 },
    })
    const current: TaskDetail = {
      summary,
      messages: [
        { id: 'u1', role: 'user', text: 'check', turnId: 'turn-1', turn: { activeMs: 8_000, endedAt: '2026-11-26T00:00:10.000Z' } },
        {
          id: 't1',
          role: 'tool',
          text: 'rg -n foo apps/',
          toolName: 'bash',
          state: 'completed',
          tool: { kind: 'execute', title: 'rg -n foo apps/' },
        },
        {
          id: 'a1',
          role: 'assistant',
          text: 'done',
          outputs: [{ root: 'default', path: 'apps/web/src/shell/SessionOverview.tsx', change: 'modified' }],
        },
      ],
      approvals: [
        {
          id: 'ap-1',
          sessionId: summary.id,
          toolName: 'write_file',
          reason: '写入 src/index.ts',
          requestedAt: '2026-11-26T00:00:05.000Z',
        },
      ],
      questions: [
        {
          id: 'q-1',
          toolCallId: 'tc-1',
          prompt: '使用哪种方案？',
          state: 'pending',
          questions: [{ id: 'q1', label: '选择目录结构', multiple: false, options: [] }],
        },
      ],
      plan: [
        { content: '梳理概要结构', status: 'completed' },
        { content: '补充项目与会话信息', status: 'in_progress' },
      ],
      usageReport: {
        at: '2026-11-26T00:00:09.000Z',
        contextUsed: 16_000,
        contextSize: 32_000,
        cost: { amount: 0.12, currency: 'USD' },
      },
      liveText: '',
      cursor: 0,
    }
    const html = render(createElement(SessionOverview, { shell: baseShell(current), summary }))
    expect(html).toContain('aria-label="需要你"')
    expect(html).toContain('写入 src/index.ts')
    expect(html).toContain('选择目录结构')
    expect(html).toContain('aria-label="计划"')
    expect(html).toContain('已完成 1/2')
    expect(html).toContain('补充项目与会话信息')
    expect(html).toContain('这次改动')
    expect(html).toContain('apps/web/src/shell/SessionOverview.tsx')
    expect(html).toContain('aria-label="项目"')
    expect(html).toContain('设置项目')
    expect(html).toContain('aria-label="会话"')
    // The input says the Harness, the model and the context; a session that takes no input says them here.
    for (const said of ['Standard · fake-coder-32k', '16k / 32k tokens（50%）']) expect(html).not.toContain(said)
    const locked = render(
      createElement(SessionOverview, { shell: baseShell(current, { gate: { kind: 'read-only', text: '这台设备不能发送' } }), summary }),
    )
    for (const said of ['Standard · fake-coder-32k', '16k / 32k tokens（50%）']) expect(locked).toContain(said)
    expect(html).not.toContain('aria-label="检查"')
    expect(html).not.toContain('rg -n foo apps/')
  })

  it('counts distinct recorded project files across roots and separates the six-file preview from an incomplete observation', () => {
    const summary = session({ runId: 'run' })
    const outputs = Array.from({ length: 103 }, (_, index) => ({ root: 'main', path: `src/${index}.ts`, change: 'modified' as const }))
    outputs.push(outputs[0]!, { ...outputs[0]!, root: 'second' })
    const current: TaskDetail = {
      summary,
      messages: [
        {
          id: 'u',
          role: 'user',
          text: 'edit',
          turnId: 'run',
          outputs: [{ root: 'main', path: 'test-results/screen.png', change: 'created', gitIgnored: true }, ...outputs],
        },
      ],
      approvals: [],
      liveText: '',
      cursor: 0,
    }
    const draw = (detail: TaskDetail) => render(createElement(SessionOverview, { shell: baseShell(detail), summary }))
    const html = draw(current)
    expect(html).toContain('104 个文件')
    expect(html).toContain('显示前 6 个文件')
    expect(html).not.toContain('99+')
    expect(html).not.toContain('test-results/')
    const live = { runId: 'run', state: 'watching' as const, files: outputs.slice(0, 2), truncated: true as const }
    const incomplete = draw({ ...current, fileChanges: live })
    expect(incomplete).toContain('已观察到 2 个文件')
    expect(incomplete).toContain('文件记录不完整')
    expect(incomplete).not.toContain('显示前')
    expect(draw({ ...current, fileChanges: { ...live, files: [] } })).toContain('文件记录不完整')
    expect(draw({ ...current, fileChanges: { ...live, runId: 'old' } })).toContain('104 个文件')
    const denied = render(createElement(SessionOverview, { shell: baseShell(current, { canViewChanges: false }), summary }))
    expect(denied).toContain('这台设备不能读取项目改动')
    expect(denied).not.toContain('104 个文件')
    expect(denied).not.toContain('src/0.ts')
  })

  it('uses the latest Host run for older prompts without turn IDs and labels the offline watcher count', () => {
    const summary = session({ runId: 'latest-run' })
    const current: TaskDetail = {
      summary,
      messages: [{ id: 'old-prompt', role: 'user', text: 'edit', outputs: [{ root: 'main', path: 'src/a.ts', change: 'created' }] }],
      approvals: [],
      liveText: '',
      cursor: 0,
    }
    const read = vi.spyOn(changeReads, 'useChanges')
    try {
      render(createElement(SessionOverview, { shell: baseShell(current, { columnOpen: true }), summary }))
      expect(read).toHaveBeenCalledWith(summary, { kind: 'turn', turnId: 'latest-run' })
      read.mockClear()
      const html = render(
        createElement(SessionOverview, { shell: baseShell(current, { connection: 'offline', columnOpen: true }), summary }),
      )
      expect(read).not.toHaveBeenCalled()
      expect(html).toContain('已观察到 1 个文件')
    } finally {
      read.mockRestore()
    }
  })

  it('falls back to session-level changes when a follow-up turn produces no new file edits', () => {
    const summary = session({ cwd: '/work/app', workspaceId: 'default', permissionDrift: true })
    const current: TaskDetail = {
      summary,
      messages: [
        { id: 'u1', role: 'user', text: 'edit', turnId: 'turn-1' },
        {
          id: 'a1',
          role: 'assistant',
          text: 'edited',
          outputs: [
            { root: 'default', path: 'src/a.ts', change: 'created' },
            { root: 'default', path: 'src/b.ts', change: 'modified' },
          ],
        },
        { id: 'u2', role: 'user', text: 'why did you change b?', turnId: 'turn-2' },
        { id: 'a2', role: 'assistant', text: 'because of types', outputs: [] },
      ],
      approvals: [],
      liveText: '',
      cursor: 0,
    }
    const html = render(createElement(SessionOverview, { shell: baseShell(current), summary }))
    expect(html).toContain('aria-label="本会话改动"')
    expect(html).toContain('src/b.ts')
    expect(html).toContain('src/a.ts')
    expect(html).toContain('权限已变化')
    expect(html).toContain('data-lock=""')
  })
})

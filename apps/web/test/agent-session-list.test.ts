import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { TaskSummary } from '@latch-code/protocol'
import { AgentSessions } from '../src/agents/AgentSessions.tsx'
import { AgentProjectName } from '../src/agents/AgentProject.tsx'
import { agentSessionGroups, INITIAL_SESSION_VIEW, sessionActions, type AgentSessionView } from '../src/agents/agentSessionList.ts'
import type { AgentCodeSession } from '../src/agents/workbench.ts'
import type { ShellState } from '../src/shell/useShellLayout.tsx'

const updatedAt = '2026-12-10T10:00:00Z'
const projects = new Map([['p', 'Checkout']])
const row = (id: string, group: AgentCodeSession['group'] = 'settled', task: Partial<TaskSummary> = {}): AgentCodeSession => ({
  task: { id, title: id, status: 'idle', harnessId: 'standard', updatedAt, ...task },
  handoff: {
    id: 'dispatch-' + id,
    sourceSessionId: 'chat',
    targetSessionId: id,
    status: group === 'settled' ? 'returned' : 'started',
    returnScope: 'summary',
    updatedAt,
  },
  group,
  dispatches: 1,
})

const page = (code: AgentCodeSession[], view = INITIAL_SESSION_VIEW, restoreId?: string) =>
  agentSessionGroups(code, projects, '无项目', view, restoreId)
const ids = ({ groups }: ReturnType<typeof page>) => groups.map(group => [group.id, ...group.rows.map(item => item.task.id)])

const harnesses = ['standard', 'codex'].map(id => ({ id, capabilities: { display: { label: `Harness ${id}` } } }))

function render(code: AgentCodeSession[], view?: AgentSessionView, restoringAgentSession?: string, workspaces: object[] = []) {
  const shell = {
    catalog: { workspaces, harnesses },
    snapshot: {
      tasks: code.map(item => item.task),
      device: { scopes: ['view', 'run'], dataScope: 'all' },
      customAgents: [{ id: 'agent', harnessId: 'standard', mode: 'agent', canDispatchCode: true, available: true }],
      catalog: { features: { singleAgentChat: true } },
      agentChats: { agent: { state: 'empty' } },
    },
    access: { scopes: new Set(['view', 'run']) },
    agentSessionView: () => view,
    restoringAgentSession,
    connection: 'connected',
    agentMentions: {},
    delegation: { isBusy: () => false },
    stopping: new Set(),
    cancelUncertain: new Set(),
    now: Date.parse(updatedAt),
  } as unknown as ShellState
  return renderToStaticMarkup(
    createElement(AgentSessions, {
      owner: 'agent',
      shell,
      work: { code, teams: [], leads: new Map() },
      frozen: false,
    }),
  )
}

describe('dispatched code sessions on an Agent’s home', () => {
  it('searches all visible history by title, displayed project and branch before paging, preserving priority order', () => {
    const attention = row('review', 'attention', { title: 'Checkout rules' })
    const running = row('build', 'running', { workspaceId: 'p' })
    const past = row('old', 'settled', { archived: true, worktree: { branch: 'fix/checkout' } })
    const current = row('latest', 'settled', { branch: 'fix/retry', worktree: { branch: 'original' } })
    const code = [attention, running, ...Array.from({ length: 30 }, (_, index) => row(String(index))), current, past]
    const find = (query: string, filter: AgentSessionView['filter'] = 'all') =>
      page(code, { ...INITIAL_SESSION_VIEW, query, filter }).groups.flatMap(group => group.rows)
    expect(find('  CHECKOUT ')).toEqual([running, attention, past])
    expect(find('无项目', 'attention')).toEqual([attention])
    expect(find('checkout', 'attention')).toEqual([attention])
    expect(find('checkout', 'running')).toEqual([running])
    expect(find('checkout', 'settled')).toEqual([past])
    expect(find('retry')).toEqual([current])
    expect(find('original')).toEqual([])
  })

  it('keeps a small list quiet unless an active filter still needs clearing', () => {
    const code = Array.from({ length: 5 }, (_, index) => row(String(index)))
    expect(render(code)).not.toContain('type="search"')
    const filtered = render(code, { ...INITIAL_SESSION_VIEW, filter: 'attention' })
    expect(filtered).toContain('type="search"')
    expect(filtered).toContain('没有符合条件的任务')
  })

  it('names a session’s Harness only where it is not the Agent’s own', () => {
    expect(render([row('own')])).not.toContain('Harness standard')
    expect(render([row('other', 'settled', { harnessId: 'codex' })])).toContain('Harness codex')
  })

  it('says 派出时未询问 in amber with 停止 while a row runs, and in the neutral colour with nothing to stop once it finished', () => {
    const unasked = (item: AgentCodeSession): AgentCodeSession => ({ ...item, handoff: { ...item.handoff, unasked: true } })
    const running = render([unasked(row('build', 'running', { status: 'running' }))])
    expect(running).toMatch(/data-tone="warn"[^>]*>(?:<[^>]*>)*派出时未询问/u)
    expect(running).toMatch(/<button[^>]*>(?:<[^>]*>)*停止</u)
    const finished = render([unasked(row('done'))])
    expect(finished).toMatch(/data-tone="neutral"[^>]*>(?:<[^>]*>)*派出时未询问/u)
    expect(finished).not.toMatch(/>停止</u)
  })

  it('bounds mounted rows and restores only a matching session if it moved below the current page', () => {
    const code = Array.from({ length: 300 }, (_, index) => row('task-' + index))
    const first = render(code)
    expect(first.match(/data-agent-session=/gu)).toHaveLength(20)
    expect(first).toContain('查看更多')
    const view = { ...INITIAL_SESSION_VIEW, query: 'task', limits: { '': 40 } }
    const back = render(code, view, 'task-299')
    expect(back.match(/data-agent-session=/gu)).toHaveLength(41)
    expect(back).toContain('data-agent-session="task-299"')
    expect(back).not.toContain('data-agent-session="task-298"')
    expect(page(code, view, 'task-20').groups[0]!.rows).toHaveLength(40)
    expect(page(code, { ...view, filter: 'running' }, 'task-299').groups).toEqual([])
  })

  it('orders projects by what waits, then what runs, then the latest activity, and keeps sessions of no project last', () => {
    const names = new Map(['a', 'b', 'c', 'd'].map(id => [id, `Project ${id}`]))
    const at = (minute: number) => `2026-12-10T10:0${minute}:00Z`
    const code = [
      row('waits', 'attention', { workspaceId: 'c', updatedAt: at(1) }),
      row('loose', 'attention', { workspaceId: 'default', updatedAt: at(9) }),
      row('runs', 'running', { workspaceId: 'b', updatedAt: at(2) }),
      row('newest', 'settled', { workspaceId: 'd' }),
      row('later', 'settled', { workspaceId: 'c' }),
      row('older', 'settled', { workspaceId: 'a' }),
      row('removed', 'settled', { workspaceId: 'ws_removed' }),
      row('undated', 'settled', {}),
    ]
    code[3]!.handoff.updatedAt = at(8)
    code[5]!.handoff.updatedAt = at(7)
    const { groups, count } = agentSessionGroups(code, names, '无项目', INITIAL_SESSION_VIEW)
    expect(ids({ groups, count, showFilters: true })).toEqual([
      ['c', 'waits', 'later'],
      ['b', 'runs'],
      ['d', 'newest'],
      ['a', 'older'],
      ['', 'loose', 'removed', 'undated'],
    ])
    expect(groups.map(group => group.name)).toEqual(['Project c', 'Project b', 'Project d', 'Project a', '无项目'])
    expect(count).toBe(8)
  })

  it('adds rows only to the project that was asked for more, and never hides another project’s waiting session', () => {
    const code = [
      row('first', 'attention', { workspaceId: 'p' }),
      row('second', 'attention'),
      ...Array.from({ length: 30 }, (_, index) => row('p' + index, 'settled', { workspaceId: 'p' })),
      ...Array.from({ length: 30 }, (_, index) => row('n' + index)),
    ]
    const before = page(code)
    expect(before.groups.map(group => [group.rows.length, group.count, group.next])).toEqual([
      [20, 31, 'p19'],
      [20, 31, 'n19'],
    ])
    expect(before.groups[1]!.rows[0]!.task.id).toBe('second')
    const after = page(code, { ...INITIAL_SESSION_VIEW, limits: { p: 40 } })
    expect(after.groups.map(group => [group.rows.length, group.next])).toEqual([
      [31, undefined],
      [20, 'n19'],
    ])
  })

  it('links a project this device can open and never shows another one by its id', () => {
    const workspaces = [
      { id: 'default', name: 'home', path: '/home/me' },
      { id: 'p', name: 'Checkout', path: '/work/checkout' },
    ]
    const code = [row('one', 'settled', { workspaceId: 'p' }), row('two', 'settled', { workspaceId: 'ws_removed' })]
    const html = render(code, undefined, undefined, workspaces)
    const headings = html.match(/<h4.*?<\/h4>/gu)!
    expect(headings).toHaveLength(2)
    expect(headings[0]).toMatch(/<button.*Checkout.*<\/button>/u)
    expect(headings[1]).toContain('无项目')
    expect(headings[1]).not.toContain('<button')
    expect(html).not.toContain('home')
    expect(html.replaceAll(/ data-[a-z-]+="[^"]*"/gu, '')).not.toContain('ws_removed')
    const name = (id: string | undefined) => renderToStaticMarkup(createElement(AgentProjectName, { workspaces: workspaces as never, id }))
    expect(name('p')).toBe('<span>Checkout</span>')
    for (const id of ['default', 'ws_removed', undefined]) expect(name(id)).toBe('')
  })

  it('keeps the returned result separate from an unrelated approval or question in the same target', () => {
    const target = row('target', 'settled', { status: 'waiting-approval' })
    const html = render([target])
    expect(html).toContain('已交回')
    expect(html).toContain('查看结果')
    expect(html).not.toContain('追问')
    expect(sessionActions(target, true, false)).toEqual({ decision: false, follow: false })
    expect(sessionActions(row('target'), false, false)).toEqual({ decision: false, follow: true })
    const next = row('target', 'attention', { status: 'waiting-approval', pendingQuestions: 1 })
    expect(sessionActions(next, false, false)).toEqual({ decision: true, follow: false })
    expect(sessionActions(next, true, false)).toEqual({ decision: true, follow: false })
    expect(sessionActions(next, true, true)).toEqual({ decision: false, follow: false })
  })

  it('only reopens the same result when returning from the matching session', () => {
    const target = row('target')
    const view = { ...INITIAL_SESSION_VIEW, expanded: target.handoff.id }
    expect(render([target], view, 'target')).toContain('aria-expanded="true"')
    expect(render([target], view)).toContain('aria-expanded="false"')
    expect(render([target], view, 'other')).toContain('aria-expanded="false"')
    const newer = { ...target, handoff: { ...target.handoff, id: 'next-dispatch' } }
    expect(render([newer], view, 'target')).toContain('aria-expanded="false"')
  })
})

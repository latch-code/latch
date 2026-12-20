import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { TaskSummary } from '@latch-code/protocol'
import { AgentSessions } from '../src/agents/AgentSessions.tsx'
import { agentSessionPage, INITIAL_SESSION_VIEW, sessionActions, type AgentSessionView } from '../src/agents/agentSessionList.ts'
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

function render(code: AgentCodeSession[], view?: AgentSessionView, restoringAgentSession?: string) {
  const shell = {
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
    now: Date.parse(updatedAt),
  } as unknown as ShellState
  return renderToStaticMarkup(
    createElement(AgentSessions, {
      owner: 'agent',
      shell,
      work: { code, teams: [], leads: new Map() },
      frozen: false,
      onDispatch: () => {},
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
      agentSessionPage(code, projects, { ...INITIAL_SESSION_VIEW, query, filter }).rows
    expect(find('  CHECKOUT ')).toEqual([attention, running, past])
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
    expect(filtered).toContain('没有符合条件的代码会话')
  })

  it('bounds mounted rows and restores only a matching session if it moved below the current page', () => {
    const code = Array.from({ length: 300 }, (_, index) => row('task-' + index))
    const first = render(code)
    expect(first.match(/data-agent-session=/gu)).toHaveLength(20)
    expect(first).toContain('查看更多')
    const view = { ...INITIAL_SESSION_VIEW, query: 'task', limit: 40 }
    const back = render(code, view, 'task-299')
    expect(back.match(/data-agent-session=/gu)).toHaveLength(41)
    expect(back).toContain('data-agent-session="task-299"')
    expect(back).not.toContain('data-agent-session="task-298"')
    expect(agentSessionPage(code, projects, view, 'task-20').rows).toHaveLength(40)
    expect(agentSessionPage(code, projects, { ...view, filter: 'running' }, 'task-299').rows).toEqual([])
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

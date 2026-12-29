import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { CustomAgentSummary, TaskSummary } from '@latch-code/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentCollaboration } from '../src/agents/AgentCollaboration.tsx'
import { AgentsHome } from '../src/agents/AgentsHome.tsx'
import { AgentsSpaceList } from '../src/agents/AgentsSpaceList.tsx'
import { listOffersNewAgent } from '../src/agents/createEntry.ts'
import { ShellNewAgent } from '../src/shell/SpaceNav.tsx'
import type { ShellState } from '../src/shell/useShellLayout.tsx'

/*
 * One visible way to make an Agent per screen. Every entry below leads to the same creation page; the ones that repeated
 * another already in view are gone, and none is gone where it was the only one.
 */

const at = (minutes: number) => new Date(Date.UTC(2026, 10, 14, 10, 0) - minutes * 60_000).toISOString()
const agent = (id: string, name: string): CustomAgentSummary =>
  ({
    id,
    name,
    description: `${name}的职责`,
    harnessId: 'standard',
    mode: 'agent',
    skillCount: 0,
    revision: 1,
    memoryCount: 0,
    sessionCount: 1,
    available: true,
    canAutomate: false,
    avatar: { kind: 'face', bracket: 'round', eyes: 'dot', hue: 'ink' },
  }) as CustomAgentSummary
const chat = (id: string, owner: string): TaskSummary =>
  ({ id, title: `对话 ${id}`, status: 'idle', updatedAt: at(5), harnessId: 'standard', agent: { customAgentId: owner } }) as TaskSummary

const mac = { hostId: 'h1', name: 'Studio Mac', local: true, state: 'online', canRun: true, agents: [], rooms: [] }
const other = { hostId: 'h2', name: 'Mini', local: false, state: 'online', canRun: true, agents: [], rooms: [] }
const computers = (...list: unknown[]) => ({ computers: list }) as unknown as ShellState['desktopComputers']

const shell = (extra: Record<string, unknown> = {}): ShellState =>
  ({
    needsYouHere: [],
    snapshot: {
      tasks: [chat('m1', 'man'), chat('r1', 'rev')],
      approvals: [],
      automations: [],
      customAgents: [agent('man', '小满'), agent('rev', '审阅')],
      agentChats: { man: { state: 'ready', sessionId: 'm1' }, rev: { state: 'ready', sessionId: 'r1' } },
      tasksComplete: true,
      device: { id: 'd1', dataScope: 'all', scopes: ['view', 'run'] },
    },
    catalog: { features: { singleAgentChat: true }, harnesses: [], providers: [], workspaces: [], defaults: {} },
    connection: 'connected',
    route: { entry: 'agents' },
    selectedId: null,
    stopping: new Set<string>(),
    statuses: new Map(),
    now: Date.UTC(2026, 10, 14, 10, 0),
    access: { scopes: new Set(['view', 'run']) },
    preferences: { computerOrder: [] },
    chatUnread: { count: 0, readingKey: undefined, seen: { baseline: at(60), seen: {}, advance: () => {} } },
    agentRemovals: { state: null, held: false, saving: false },
    submission: { pending: null, sending: false, isTargetBusy: () => false },
    delegation: { sending: false, pending: null, pendingFor: () => null, sendingFor: () => false, isBusy: () => false },
    lifecycle: {},
    audit: {},
    openMyAgent: () => {},
    ...extra,
  }) as unknown as ShellState

const button = (state: ShellState, aboveList = true) =>
  renderToStaticMarkup(createElement(ShellNewAgent, { shell: state, compact: true, aboveList }))
const list = (state: ShellState) => renderToStaticMarkup(createElement(AgentsSpaceList, { shell: state }))

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('新建 Agent in the sidebar', () => {
  it('is the button beside 总览 while the list under it has no menu of its own', () => {
    for (const desktopComputers of [undefined, computers(mac)]) {
      const state = shell({ desktopComputers })
      expect(listOffersNewAgent(state)).toBe(false)
      expect(button(state)).toContain('aria-label="新建 Agent"')
      expect(list(state)).not.toContain('aria-label="新建聊天或 Agent"')
    }
  })

  it('is the list’s 「+」 menu alone beside other computers, which also names them', () => {
    const state = shell({ desktopComputers: computers(mac, other) })
    expect(listOffersNewAgent(state)).toBe(true)
    expect(button(state)).toBe('')
    expect(list(state)).toContain('aria-haspopup="menu"')
    // Where no list stands under it (the title row with the sidebar shut, the apps page), the button is always drawn.
    expect(button(state, false)).toContain('aria-label="新建 Agent"')
  })

  it('stays wherever that menu is not there, or could not make one here', () => {
    const desktopComputers = computers(mac, other)
    for (const [why, extra] of [
      ['one computer’s own list, which has no such menu', { computerFocus: 'h2' }],
      ['another computer on stage lists its own', { layer: { hostId: 'h2' } }],
      ['a link that is down', { connection: 'reconnecting' }],
      ['a device that cannot run sessions', { access: { scopes: new Set(['view']) } }],
      [
        'a device that does not read Agents',
        { snapshot: { ...shell().snapshot, device: { id: 'd1', dataScope: 'work', scopes: ['run'] } } },
      ],
    ] as const)
      expect(listOffersNewAgent(shell({ desktopComputers, ...extra })), why).toBe(false)
    vi.stubGlobal('window', { latchShell: { kind: 'electron', remote: true } })
    expect(listOffersNewAgent(shell({ desktopComputers })), 'another computer’s window').toBe(false)
  })
})

describe('新建 Agent beside a list that already offers it', () => {
  it('is not in the overview’s own header menu, which goes when nothing is left in it', () => {
    const overview = (features: object) =>
      renderToStaticMarkup(createElement(AgentsHome, { shell: shell({ catalog: { ...shell().catalog, features } }) }))
    const plain = overview({ singleAgentChat: true })
    expect(plain).toContain('class="agent-today"')
    expect(plain).not.toContain('aria-label="总览操作"')
    expect(plain).not.toContain('新建 Agent')
    // Its other actions stay reachable.
    expect(overview({ singleAgentChat: true, teamPresets: true })).toContain('aria-label="总览操作"')
  })

  it('is in an Agent’s 协作 card only on a phone, where that page covers the header’s 「+」', () => {
    const card = (phone: boolean) => {
      const state = shell({
        phone,
        agentMentions: { source: 'man', targets: [], rows: [], online: true, canRun: true, loaded: true, expanded: new Set() },
      })
      return renderToStaticMarkup(
        createElement(AgentCollaboration, { shell: { ...state, agentBatches: { rows: [] } } as unknown as ShellState, owner: 'man' }),
      )
    }
    expect(card(true)).toContain('新建 Agent')
    expect(card(false)).not.toContain('新建 Agent')
  })
})

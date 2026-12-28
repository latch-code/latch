import { afterEach, describe, expect, it } from 'vitest'
import type { AppSnapshot, CustomAgentSummary, HandoffSummary, ProjectProposal, TaskSummary } from '@latch-code/protocol'
import { setLocale } from '../src/core/i18n.ts'
import { projectAgents, tieWords } from '../src/shell/projectAgents.ts'
import { cardsInProject } from '../src/shell/projectCards.ts'
import { projectStages } from '../src/shell/projectTaskFilter.ts'
import { snapshot } from './collaboration-snapshot.ts'

const at = '2026-12-24T12:00:00Z'
const now = Date.parse(at)
const agent = (id: string, extra: Partial<CustomAgentSummary> = {}) => ({ id, name: id, available: true, ...extra }) as CustomAgentSummary
const code = (id: string, group: 'attention' | 'running' | 'deliver' | 'done', extra: Partial<TaskSummary> = {}) =>
  ({
    id,
    workspaceId: 'web',
    title: id,
    status: 'idle',
    updatedAt: at,
    harnessId: 'standard',
    board: { card: true, group },
    ...extra,
  }) as TaskSummary
/** An Agent's own chat, which the hand-offs start from. */
const chat = (owner: string) =>
  ({
    id: owner + '-chat',
    title: owner,
    status: 'idle',
    updatedAt: at,
    harnessId: 'standard',
    agent: { customAgentId: owner },
  }) as TaskSummary
const handoff = (owner: string, target: string, extra: Partial<HandoffSummary> = {}) =>
  ({
    id: owner + target,
    sourceSessionId: owner + '-chat',
    targetSessionId: target,
    status: 'started',
    returnScope: 'summary',
    agentDispatched: true,
    updatedAt: at,
    ...extra,
  }) as HandoffSummary

function roster(source: AppSnapshot, lead?: string, proposals: ProjectProposal[] = []) {
  const cards = cardsInProject(source, 'web', now)
  const rows = projectAgents(source, 'web', { lead, cards, stages: projectStages(cards.groups, proposals, now) })
  return rows?.map(row => [row.agent.id, ...row.ties.map(tieWords)])
}

afterEach(() => setLocale('zh-CN'))

describe('the Agents of a project', () => {
  it('names each once, by every tie it has there, the closest first', () => {
    setLocale('zh-CN')
    const source = snapshot(
      [chat('lead'), chat('worker'), code('one', 'running'), code('two', 'running'), code('three', 'attention'), code('four', 'done')],
      {
        customAgents: [
          agent('schedules'),
          agent('member'),
          agent('home', { defaultProjectId: 'web' }),
          agent('worker', { defaultProjectId: 'web' }),
          agent('past'),
          agent('lead', { defaultProjectId: 'web' }),
          agent('elsewhere', { defaultProjectId: 'docs' }),
        ],
        generalAgent: agent('general') as AppSnapshot['generalAgent'],
        handoffs: [handoff('worker', 'one'), handoff('worker', 'two'), handoff('worker', 'three'), handoff('lead', 'two')],
        agentRooms: [
          { id: 'r1', title: 'r1', workspaceId: 'web', memberIds: ['member', 'worker', 'lead'] },
          { id: 'r2', title: 'r2', workspaceId: 'web', memberIds: ['elsewhere'], archived: true },
          { id: 'r3', title: 'r3', workspaceId: 'docs', memberIds: ['elsewhere'] },
          { id: 'r4', title: 'r4', memberIds: ['elsewhere'] },
        ] as unknown as AppSnapshot['agentRooms'],
        automations: [
          { id: 'a1', projectId: 'web', customAgentId: 'schedules' },
          { id: 'a2', projectId: 'web' },
          { id: 'a3', projectId: 'docs', customAgentId: 'elsewhere' },
        ] as unknown as AppSnapshot['automations'],
      },
    )
    // The later hand-off of a task names who dispatched it, as the board does.
    expect(roster(source, 'lead')).toEqual([
      ['lead', '统筹', '进行中 1 个任务', '默认项目', '聊天室成员'],
      ['worker', '1 项需要你', '进行中 1 个任务', '默认项目', '聊天室成员'],
      ['home', '默认项目'],
      ['member', '聊天室成员'],
      ['schedules', '定时'],
      ['general', '定时'],
    ])
    setLocale('en')
    expect(roster(source, 'lead')?.slice(0, 2)).toEqual([
      ['lead', 'Coordinator', '1 task running', 'Default project', 'Room member'],
      ['worker', '1 needs you', '1 task running', 'Default project', 'Room member'],
    ])
  })

  it('counts a task once for an Agent that both dispatched and runs it, and keeps finished work as a tie', () => {
    const own = code('own', 'running', { agent: { customAgentId: 'worker' } as NonNullable<TaskSummary['agent']> })
    const source = snapshot([chat('worker'), chat('past'), own, code('back', 'deliver')], {
      customAgents: [agent('past'), agent('worker')],
      handoffs: [handoff('worker', 'own'), handoff('past', 'back', { status: 'returned' })],
    })
    expect(roster(source)).toEqual([
      ['worker', '进行中 1 个任务'],
      ['past', '近期有任务'],
    ])
    // A task in another project, a withdrawn hand-off and one by hand bring nobody here.
    const none = snapshot([chat('worker'), code('docs', 'running', { workspaceId: 'docs' }), code('one', 'running')], {
      customAgents: [agent('worker')],
      handoffs: [handoff('worker', 'docs'), handoff('worker', 'one', { status: 'withdrawn' })],
    })
    expect(roster(none)).toEqual([])
  })

  it('takes the owner of an accepted check, and never the default project of an Agent on another computer', () => {
    const check = {
      id: 'p1',
      no: 1,
      title: 'check',
      text: '',
      state: 'running',
      owner: 'owner',
      createdAt: at,
    } as unknown as ProjectProposal
    const source = snapshot([], {
      customAgents: [agent('owner'), agent('away', { defaultProjectId: 'web', workComputer: { hostId: 'b', agentId: 'x' } })],
    })
    expect(roster(source, undefined, [check])).toEqual([['owner', '进行中 1 个任务']])
  })

  it('says nothing where this device may not read Agents or the Host holds the list back', () => {
    const here = { customAgents: [agent('home', { defaultProjectId: 'web' })] }
    const full = snapshot([], here)
    expect(roster(full)).toHaveLength(1)
    expect(roster({ ...full, device: { ...full.device, dataScope: 'files' } })).toBeUndefined()
    expect(roster({ ...full, device: { ...full.device, dataScope: 'work' } })).toBeUndefined()
    expect(roster({ ...full, device: { ...full.device, scopes: [] } })).toBeUndefined()
    expect(roster(snapshot([]))).toBeUndefined()
    expect(roster(snapshot([], { customAgents: [] }))).toEqual([])
    // An ID nobody here answers to is not a row.
    expect(roster(snapshot([], { customAgents: [] }), 'gone')).toEqual([])
  })
})

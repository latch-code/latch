import { describe, expect, it } from 'vitest'
import type { AppSnapshot, AutomationSummary, CustomAgentSummary, DeviceScope, TaskSummary } from '@latch-code/protocol'
import { computerDirectory } from '../src/computer-directory.ts'

const agent = { id: 'agent-1', name: '巡检员', available: true } as CustomAgentSummary

const schedule = (id: string, extra: Partial<AutomationSummary> = {}): AutomationSummary => ({
  id,
  revision: 3,
  name: '每日巡检',
  customAgentId: agent.id,
  model: { providerId: 'private-service', model: 'private-model' },
  projectId: 'private-project',
  schedule: { kind: 'daily', time: '09:00' },
  notify: true,
  enabled: true,
  state: 'paused',
  pause: { reason: 'level-over', message: 'private pause message' },
  nextRunAt: '2026-12-24T01:00:00.000Z',
  lastRun: { at: '2026-12-23T01:00:00.000Z', state: 'failed', trigger: 'schedule', sessionId: 'private-session' },
  ...extra,
})

const session = (id: string, extra: Partial<TaskSummary> = {}) =>
  ({ id, title: id, status: 'idle', updatedAt: '2026-12-23T00:00:00.000Z', harnessId: 'fake', ...extra }) as TaskSummary

/** The snapshot as already projected for one device; here it still holds everything, so only this projection decides. */
const snapshotFor = (dataScope: AppSnapshot['device']['dataScope'], scopes: DeviceScope[], automations = [schedule('schedule-1')]) =>
  ({
    device: { id: 'device-1', dataScope, scopes },
    tasks: [session('code-1', { board: { group: 'attention', reason: 'failed' } as TaskSummary['board'] })],
    approvals: [],
    customAgents: [agent],
    automations,
    timezone: 'Asia/Shanghai',
  }) as unknown as AppSnapshot

describe('what a computer says of itself to another computer’s list', () => {
  it('counts work once before paging and shares no coordinator identity, work descriptions or private indicators', () => {
    const snapshot = snapshotFor('files', ['view'])
    const board = { group: 'running', card: true } as const
    snapshot.tasks = Array.from({ length: 65 }, (_, i) => session('s-' + String(i).padStart(3, '0'), { workspaceId: 'web', board }))
    snapshot.items = [
      {
        id: 'secret-item',
        title: 'private-title',
        revision: 1,
        createdAt: '2026-12-23T00:00:00.000Z',
        updatedAt: '2026-12-23T00:00:00.000Z',
        sessionIds: ['s-000', 's-064'],
        dispatchedSessionIds: ['s-000', 's-064'],
        board: { group: 'attention', reason: 'question' },
      },
    ]
    snapshot.projectCoordinators = [
      {
        projectId: 'web',
        revision: 1,
        milestone: 2,
        memoryCount: 0,
        coordinator: {
          agentId: 'private-agent',
          name: 'private-name',
          sharePersonalMemory: false,
          dispatchMode: 'always',
          canDispatch: false,
        },
      },
    ]
    const first = computerDirectory(snapshot)
    const second = computerDirectory(snapshot, { after: 's-059' })
    expect(first.directory.sessionIds).toHaveLength(60)
    expect(second.directory.sessionIds).toHaveLength(5)
    expect(first.directory.projectActivity).toEqual([{ id: 'web', running: 63, waiting: 1, hasCoordinator: true }])
    expect(second.directory.projectActivity).toEqual(first.directory.projectActivity)
    expect(first.tasks.find(t => t.id === 's-000')?.background).toBe(true)
    expect(second.tasks.find(t => t.id === 's-064')?.background).toBe(true)
    expect(JSON.stringify([first, second])).not.toMatch(/private-|secret-item/u)
    const lead = snapshot.projectCoordinators[0].coordinator!
    lead.sharePersonalMemory = true
    lead.status = 'waiting-approval'
    expect(computerDirectory(snapshot).directory.projectActivity).toEqual([{ id: 'web', running: 63, waiting: 1 }])
    lead.sharePersonalMemory = false
    snapshot.device.dataScope = 'work'
    expect(computerDirectory(snapshot).directory.projectActivity).toEqual([{ id: 'web', running: 63, waiting: 1 }])
  })
  it('names schedules only to a device that sees everything, and then only what a list shows', () => {
    const { directory } = computerDirectory(snapshotFor('all', ['view']))
    expect(directory.schedules).toEqual([
      {
        id: 'schedule-1',
        name: '每日巡检',
        customAgentId: agent.id,
        agentName: agent.name,
        enabled: true,
        state: 'paused',
        nextRunAt: '2026-12-24T01:00:00.000Z',
        lastRunAt: '2026-12-23T01:00:00.000Z',
        lastRunState: 'failed',
      },
    ])
    // No prompt, project, model, pause message or session of a run crosses.
    expect(JSON.stringify(directory)).not.toMatch(/private-/u)

    for (const [dataScope, scopes] of [
      ['work', ['view', 'run']],
      ['files', ['view', 'run']],
      ['all', ['run']],
    ] as const) {
      const narrowed = computerDirectory(snapshotFor(dataScope, [...scopes]))
      expect(narrowed.directory).not.toHaveProperty('schedules')
      expect(narrowed.directory).not.toHaveProperty('agents')
      expect(narrowed.directory).not.toHaveProperty('rooms')
      expect(narrowed).not.toHaveProperty('customAgents')
      expect(JSON.stringify(narrowed)).not.toContain(agent.name)
    }
  })

  it('bounds the schedules and their names, and leaves out one without a name', () => {
    const many = [
      schedule('long', { name: `${'长'.repeat(200)}` }),
      schedule('blank', { name: '   ' }),
      ...Array.from({ length: 80 }, (_, index) => schedule(`schedule-${index}`)),
    ]
    const { directory } = computerDirectory(snapshotFor('all', ['view'], many))
    expect(directory.schedules).toHaveLength(63)
    expect(directory.schedules![0]!.name).toBe('长'.repeat(80))
    expect(directory.schedules!.some(item => item.id === 'blank')).toBe(false)
  })

  it('gives a listed session its Harness’s icon and board column, never the Harness itself', () => {
    const asked: string[] = []
    const { tasks } = computerDirectory(snapshotFor('work', ['view']), { mark: id => (asked.push(id), 'codex') })
    expect(tasks).toEqual([expect.objectContaining({ id: 'code-1', mark: 'codex', board: { group: 'attention' } })])
    expect(tasks[0]).not.toHaveProperty('harnessId')
    expect(asked).toEqual(['fake'])
  })
})

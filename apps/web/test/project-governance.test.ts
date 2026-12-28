import { expect, test } from 'vitest'
import { skillProjects } from '../src/agents/AgentProjectSkills.tsx'
import { readGovernanceRequest } from '../src/shell/projectGovernanceWrites.ts'
const requestId = 'f4838aba-eda4-4248-8952-89b2e7b39f54'
test('restores only a bounded project governance operation and never arbitrary command fields', () => {
  const input = { operation: 'adopt', requestId, agentId: 'agt_' + requestId, baseRevision: 2, practice: 'recovery' }
  const read = (patch: Record<string, unknown>) => readGovernanceRequest(JSON.stringify({ ...input, ...patch }))
  expect(read({})).toEqual(input)
  expect(read({ command: 'bad' })).toEqual(input)
  expect(read({ operation: 'remove' })).toBeUndefined()
  expect(read({ operation: 'limits', maxRunning: 0 })).toBeUndefined()
  expect(read({ operation: 'limits', maxRunning: 3, limitUsd: -1 })).toBeUndefined()
  expect(read({ operation: 'propose', resultId: 'res_fake' })).toBeUndefined()
  expect(read({ requestId: 'bad' })).toBeUndefined()
  expect(read({ agentId: 'wrong' })).toBeUndefined()
  expect(read({ practice: 'prompt' })).toBeUndefined()
  expect(readGovernanceRequest('broken')).toBeUndefined()
})

test('opens project skills only from this Agent’s visible, available and recorded projects', () => {
  const projects = ['default', 'lead', 'room', 'worked', 'other', 'offline'].map(id => ({
    id,
    name: id,
    path: '/same',
    ...(id === 'offline' ? { unavailable: 'moved' } : {}),
  }))
  const snapshot = {
    projectCoordinators: [{ projectId: 'lead', coordinator: { agentId: 'member' } }],
    agentRooms: [{ workspaceId: 'room', memberIds: ['member'] }],
    tasks: [
      { workspaceId: 'worked', agent: { customAgentId: 'member' } },
      { workspaceId: 'offline', agent: { customAgentId: 'member' } },
      { workspaceId: 'default', agent: { customAgentId: 'member' } },
      { workspaceId: 'other', agent: { customAgentId: 'coworker' } },
      { cwd: '/same', agent: { customAgentId: 'member' } },
    ],
  } as unknown as Parameters<typeof skillProjects>[0]
  expect(skillProjects(snapshot, projects, 'member').map(p => p.id)).toEqual(['lead', 'room', 'worked'])
  expect(skillProjects(snapshot, projects, 'unknown')).toEqual([])
})

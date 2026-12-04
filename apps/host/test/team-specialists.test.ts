import { describe, expect, it } from 'vitest'
import { prepareTeamSpecialists, teamSpecialistGuide, teamSpecialistInstructions } from '../src/team-specialists.ts'

const qa = { id: 'agt_00000000-0000-4000-8000-000000000001', name: '验收助手', instructions: '先写下复现步骤，再核对实际输出。' }
const worker = { ...qa, id: 'agt_00000000-0000-4000-8000-000000000002', name: '代码助手' }
const profiles = [qa, worker]
const get = (id: string) => profiles.find(agent => agent.id === id)

describe('offering a specialist for one team', () => {
  it('shows the lead aliases and names, and gives only the chosen instructions to its worker', () => {
    const options = prepareTeamSpecialists([qa.id, worker.id], undefined, get)
    expect(options.map(option => [option.alias, option.name])).toEqual([
      ['s1', qa.name],
      ['s2', worker.name],
    ])
    const guide = teamSpecialistGuide(options)
    expect(guide).toContain('s1')
    expect(guide).not.toContain(qa.id)
    expect(guide).not.toContain(qa.instructions)
    const response = teamSpecialistInstructions(options[0]!.ref, () => ({ ...qa, home: '/private-home', engineOptions: { mode: 'full' } }))
    expect(response).toContain(qa.instructions)
    expect(response).not.toContain('/private-home')
    expect(response).not.toContain('full')
    expect(teamSpecialistGuide([])).toBe('')
  })

  it('rejects an absent, replaced, changed or remote profile without disclosing its instructions', () => {
    const [offered] = prepareTeamSpecialists([qa.id], undefined, get)
    for (const changed of [
      undefined,
      worker,
      { ...qa, instructions: 'Updated' },
      { ...qa, workComputer: { agentId: worker.id, hostId: 'paired' } },
    ])
      expect(() => teamSpecialistInstructions(offered!.ref, () => changed)).toThrow()
    expect(() => prepareTeamSpecialists([qa.id], qa.id, get)).toThrow()
    expect(() => prepareTeamSpecialists([qa.id, qa.id], undefined, get)).toThrow()
    expect(() => prepareTeamSpecialists(['general'], undefined, get)).toThrow()
  })
})

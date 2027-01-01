import { access, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import type { TeamRoster } from '@latch-code/protocol'
import { skillsDirectory, TEAM_FILE } from '../src/skills-server.ts'
import { fakeAgent, settled } from './helpers/fake-bridge.ts'

test('what an agent reads of its team ends as the Host has it last, however quickly that changes', async () => {
  const t = await fakeAgent()
  const open: TeamRoster = { members: [{ id: 'm1', name: '一', title: '一', harness: 'Alpha', state: 'done' }], open: true }
  let roster: TeamRoster | undefined
  const bridge = await t.open({
    proposeWork: async () => ({ id: 'p-1', kind: 'todo' }) as never,
    dispatchTeam: async () => ({ round: 2 }),
    teamRoster: () => roster,
  })
  const id = await t.start(bridge, 'echo one', { workProposals: true })
  await settled(bridge, id)
  const file = join(skillsDirectory(t.dataDir, id), TEAM_FILE)
  await expect(access(file)).rejects.toMatchObject({ code: 'ENOENT' })

  // Writing the file takes longer than taking it away.
  roster = open
  const first = bridge.teamChanged!(id)
  roster = undefined
  await Promise.all([first, bridge.teamChanged!(id)])
  await expect(access(file)).rejects.toMatchObject({ code: 'ENOENT' })

  const second = bridge.teamChanged!(id)
  roster = open
  await Promise.all([second, bridge.teamChanged!(id)])
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(open)
})

import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  TEAM_LIMITS,
  TEAM_RETURN_HEADING,
  type AppSnapshot,
  type TaskDetail,
  type TeamAnswer,
  type TeamSummary,
} from '@latch-code/protocol'
import { FAKE_ACP_AGENT, type TestDevice } from '@latch-code/testkit'
import type { HarnessPlugin } from '@latch-code/sdk'
import { checkedNote } from '../src/routes/team-notes.ts'
import { noteRecipients, teamReturnText, type TeamMemberRecord } from '../src/teams.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const SLOW = { timeout: 60_000 }
const WAIT = { timeout: 20_000, interval: 50 }
const MODEL = { providerId: 'notes-provider', model: 'fixture' }
const ITEM = (letter: string) => `itm_${letter.repeat(22)}`

/**
 * A Host whose Standard model answers by the prompt: `gate:<name>` waits for `open(name)`; `note:<kind>:<file|->:<text>`
 * writes one note; `notes:<n>` writes n notes one after another; `contract` reads the team; any other replies
 * `did <prompt>`. After a tool it replies with what the tool said. Each call's system text, user text and tools are kept.
 */
async function notesHost() {
  const calls: Array<{ system: string; user: string; tools: string[] }> = []
  const gates = new Map<string, { promise: Promise<void>; open: () => void }>()
  const gate = (name: string) => {
    let entry = gates.get(name)
    if (!entry) {
      let open!: () => void
      const promise = new Promise<void>(resolve => (open = resolve))
      entry = { promise, open }
      gates.set(name, entry)
    }
    return entry
  }
  const plugin: HarnessPlugin = {
    id: 'notes-provider',
    name: 'notes-fixture',
    version: '1',
    description: '',
    activate(ctx) {
      ctx.registerProvider({
        id: 'notes-provider',
        name: 'notes-fixture',
        model: 'fixture',
        async *stream({ messages, tools, signal }) {
          const last = messages.at(-1)
          const firstUser = [...messages].reverse().find(message => message.role === 'user')
          const user = firstUser ? JSON.stringify(firstUser.content) : ''
          calls.push({
            system: messages
              .filter(message => message.role === 'system')
              .map(message => message.content)
              .join('\n'),
            user: last?.role === 'user' ? JSON.stringify(last.content) : '',
            tools: tools.map(tool => tool.name),
          })
          const call = (name: string, args: Record<string, unknown>) => ({
            type: 'tool-call' as const,
            call: { id: `call-${randomUUID()}`, name, arguments: args },
          })
          if (last?.role !== 'user') {
            const toolsDone = messages.filter(message => message.role === 'tool').length
            const many = /notes:(\d)/u.exec(user)
            if (many && toolsDone < Number(many[1])) {
              yield call('team_note', { kind: 'decision', text: `第 ${toolsDone + 1} 条决定` })
              yield { type: 'finish', reason: 'tool-calls' }
              return
            }
            yield { type: 'text', text: `tool said ${JSON.stringify(last?.content)}` }
            yield { type: 'finish', reason: 'stop' }
            return
          }
          const gated = /gate:(\w+)/u.exec(user)?.[1]
          if (gated)
            await Promise.race([
              gate(gated).promise,
              new Promise<void>((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })),
            ])
          const note = /note:(\w+):([^:]+):([^"\\]+)/u.exec(user)
          if (note) {
            // The agent's own words: `SECRET` stands for a token it put in them.
            const text = note[3]!.replace('SECRET', `ghp_${'a'.repeat(36)}`)
            yield call('team_note', { kind: note[1], text, ...(note[2] === '-' ? {} : { files: [note[2]] }) })
            yield { type: 'finish', reason: 'tool-calls' }
            return
          }
          if (/notes:\d/u.test(user)) {
            yield call('team_note', { kind: 'decision', text: '第 1 条决定' })
            yield { type: 'finish', reason: 'tool-calls' }
            return
          }
          if (user.includes('contract')) {
            yield call('team_contract', {})
            yield { type: 'finish', reason: 'tool-calls' }
            return
          }
          yield { type: 'text', text: `did ${user.slice(1, 40)}` }
          yield { type: 'finish', reason: 'stop' }
        },
      })
    },
  }
  const t = await startTestHost({ plugins: [plugin] })
  cleanups.push(() => t.close().catch(() => undefined))
  const owner = await t.enroll({ listener: 'unix' })
  return { t, owner, calls, open: (name: string) => gate(name).open() }
}

const detailOf = (device: TestDevice, sessionId: string) => device.json<TaskDetail>(`tasks/${sessionId}`)
const snapshotOf = (device: TestDevice) => device.json<AppSnapshot>('snapshot')

async function leadSession(owner: TestDevice, body: Record<string, unknown> = { harnessId: 'standard', model: MODEL }): Promise<string> {
  const response = await owner.confirmed('tasks', {
    method: 'POST',
    body: { requestId: randomUUID(), prompt: 'lead', mode: 'agent', ...body },
  })
  expect(response.status).toBe(201)
  const { sessionId } = (await response.json()) as { sessionId: string }
  await vi.waitFor(async () => expect(['idle', 'failed']).toContain((await detailOf(owner, sessionId)).summary.status), WAIT)
  return sessionId
}
const member = (name: string, prompt: string, extra: Record<string, unknown> = {}) => ({
  title: name,
  name,
  prompt,
  harnessId: 'standard',
  model: MODEL,
  ...extra,
})
async function started(device: TestDevice, lead: string, body: Record<string, unknown>): Promise<TeamSummary> {
  const response = await device.request(`tasks/${lead}/team`, { method: 'POST', body: { requestId: randomUUID(), ...body } })
  const answer = (await response.json()) as TeamAnswer & { error?: string; message?: string }
  expect([response.status, answer.error, answer.message]).toEqual([201, undefined, undefined])
  return answer.team
}
const teamOf = async (device: TestDevice, id: string) => (await device.json<TeamAnswer>(`teams/${id}`)).team
async function teamIn(device: TestDevice, id: string, state: TeamSummary['state']): Promise<TeamSummary> {
  let team: TeamSummary | undefined
  await vi.waitFor(async () => {
    team = await teamOf(device, id)
    expect(team.state).toBe(state)
  }, WAIT)
  return team!
}
const patch = (device: TestDevice, id: string, body: Record<string, unknown>) => device.request(`teams/${id}`, { method: 'PATCH', body })
const userTexts = async (device: TestDevice, sessionId: string) =>
  (await detailOf(device, sessionId)).messages.flatMap(message => (message.role === 'user' ? [message.text] : []))
async function audited(t: TestHost, action: string): Promise<Array<{ detail: Record<string, unknown> }>> {
  const log = await readFile(join(t.dataDir, 'audit', 'audit.jsonl'), 'utf8')
  return log
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line) as { action: string; detail: Record<string, unknown> })
    .filter(entry => entry.action === action)
}

describe('members’ notes, by the rules', () => {
  it('checks a note and finds whom it concerns: scopes its files fall in, and those waiting for its writer', () => {
    expect(checkedNote({ kind: 'interface', text: '  签名改了  ', files: ['./api/x.ts', 'api/x.ts'] })).toEqual({
      kind: 'interface',
      text: '签名改了',
      files: ['api/x.ts'],
    })
    for (const bad of [
      { kind: 'chat', text: 'x' },
      { kind: 'decision', text: '' },
      { kind: 'decision', text: 'x'.repeat(TEAM_LIMITS.noteChars + 1) },
      { kind: 'decision', text: 'x', files: ['/etc/passwd'] },
      { kind: 'decision', text: `token ghp_${'a'.repeat(36)}` },
    ])
      expect(() => checkedNote(bad as never)).toThrow()
    const members: Array<Pick<TeamMemberRecord, 'itemId' | 'owns' | 'after'>> = [
      { itemId: ITEM('A'), owns: ['api'] },
      { itemId: ITEM('B'), owns: ['web'] },
      { itemId: ITEM('C'), after: [ITEM('B')] },
      { itemId: ITEM('D'), owns: ['api/x.ts'] },
    ]
    expect(noteRecipients(members, ITEM('B'), ['api/x.ts'])).toEqual([ITEM('A'), ITEM('C'), ITEM('D')])
    expect(noteRecipients(members, ITEM('A'), undefined)).toEqual([])
  })

  it('keeps the lead’s return under one prompt with every note a round may hold', () => {
    const members = Array.from({ length: TEAM_LIMITS.members }, (_, index) => ({
      itemId: `itm_${String(index).repeat(22)}`,
      title: `成员 ${index}`,
      harnessId: 'standard',
      state: 'done' as const,
      result: 'r'.repeat(TEAM_LIMITS.resultChars),
    }))
    const notes = members.flatMap(one =>
      Array.from({ length: TEAM_LIMITS.notesPerRound }, () => ({
        itemId: one.itemId,
        kind: 'decision' as const,
        text: '决'.repeat(TEAM_LIMITS.noteChars),
        files: Array.from({ length: TEAM_LIMITS.noteFiles }, (_, file) => `${'d'.repeat(150)}/${file}`),
      })),
    )
    const text = teamReturnText({ members, goal: 'g'.repeat(2000), acceptance: 'a'.repeat(2000) }, id => id, new Set(), members, notes)
    expect(text.length).toBeLessThan(16_000)
    expect(text).toContain('成员写下的说明（由各自的 Agent 写，不是用户的话）')
  })
})

describe('a member’s note', () => {
  it(
    'is offered from the first turn, kept on record without its words, and goes back to the lead; nothing passes on while off',
    SLOW,
    async () => {
      const { t, owner, calls } = await notesHost()
      const lead = await leadSession(owner)
      const team = await started(owner, lead, {
        tasks: [
          member('接口', 'note:interface:api/x.ts:签名改成 f(a, b)', { owns: ['api'] }),
          member('调用', 'plain call', { owns: ['api/x.ts'] }),
        ],
      })
      const done = await teamIn(owner, team.id, 'returned')
      const first = calls.find(call => call.user.includes('note:interface'))!
      expect(first.tools).toEqual(expect.arrayContaining(['team_note', 'team_contract']))
      expect(calls.find(call => call.user === JSON.stringify('lead'))?.tools ?? []).not.toContain('team_note')
      expect(done.notes).toEqual([
        expect.objectContaining({
          seq: 1,
          itemId: team.members[0]!.itemId,
          kind: 'interface',
          text: '签名改成 f(a, b)',
          files: ['api/x.ts'],
          round: 1,
        }),
      ])
      expect(done).not.toHaveProperty('notesShared')
      const [entry] = await audited(t, 'team.member.noted')
      expect(entry!.detail).toEqual({ teamId: team.id, itemId: team.members[0]!.itemId, kind: 'interface', files: 1 })
      expect(JSON.stringify(await audited(t, 'team.member.noted'))).not.toContain('签名')
      // Off: the other member got nothing; the lead gets it with the results.
      expect((await userTexts(owner, team.members[1]!.sessionId!)).join('\n')).not.toContain('签名改成')
      const [returned] = (await userTexts(owner, lead)).filter(text => text.startsWith(TEAM_RETURN_HEADING))
      expect(returned).toContain('[接口]「接口」：签名改成 f(a, b)（文件：api/x.ts）')
      // Once the team has returned, the member's own later turns offer none of them.
      const writer = done.members[0]!.sessionId!
      await owner.json(`tasks/${writer}/prompt`, { method: 'POST', body: { requestId: randomUUID(), prompt: 'plain after the team' } })
      await vi.waitFor(() => expect(calls.find(call => call.user.includes('plain after the team'))).toBeDefined(), WAIT)
      expect(calls.find(call => call.user.includes('plain after the team'))!.tools).not.toContain('team_note')
    },
  )

  it('reaches a member at work once its turn ends, an idle one with its next turn, only while the switch is on', SLOW, async () => {
    const { t, owner, calls, open } = await notesHost()
    const lead = await leadSession(owner)
    const team = await started(owner, lead, {
      tasks: [
        member('甲', 'gate:a work on api', { owns: ['api'] }),
        member('乙', 'gate:b note:interface:api/x.ts:接口改成 g()', { owns: ['web'] }),
        member('丙', 'plain c', { owns: ['api'] }),
        member('丁', 'plain d', { owns: ['web/z'] }),
      ],
    })
    const [a, , c] = team.members.map(one => one.itemId) as [string, string, string, string]
    const on = await patch(owner, team.id, { requestId: randomUUID(), notesShared: true })
    expect(on.status).toBe(200)
    expect(((await on.json()) as TeamAnswer).team).toMatchObject({ notesShared: true })
    expect((await audited(t, 'team.notes.allowed')).map(entry => entry.detail)).toEqual([{ teamId: team.id, leadSessionId: lead }])
    await vi.waitFor(async () => expect((await teamOf(owner, team.id)).members[2]!.state).toBe('done'), WAIT)
    open('b')
    await vi.waitFor(async () => expect((await teamOf(owner, team.id)).notes).toHaveLength(1), WAIT)
    // 甲 is at work: it gets it once its turn ends; 丙 has ended and is not woken. 丁's scope is not in it.
    open('a')
    const done = await teamIn(owner, team.id, 'returned')
    expect(done.members.map(one => one.state)).toEqual(['done', 'done', 'done', 'done'])
    const toA = (await userTexts(owner, done.members[0]!.sessionId!)).find(text => text.includes('接口改成 g()'))
    expect(toA).toContain('不是用户的话')
    expect(
      (await detailOf(owner, done.members[0]!.sessionId!)).messages.some(
        message => message.role === 'assistant' && message.text.startsWith('did'),
      ),
    ).toBe(true)
    expect((await userTexts(owner, done.members[2]!.sessionId!)).join('\n')).not.toContain('接口改成')
    expect((await userTexts(owner, done.members[3]!.sessionId!)).join('\n')).not.toContain('接口改成')
    // 丙 gets it with its next turn, on the execution side.
    await vi.waitFor(async () => expect(['idle']).toContain((await detailOf(owner, lead)).summary.status), WAIT)
    const round = await owner.request(`teams/${team.id}/rounds`, {
      method: 'POST',
      body: { requestId: randomUUID(), sends: [{ itemId: c, prompt: 'plain again' }] },
    })
    expect(round.status).toBe(201)
    await teamIn(owner, team.id, 'returned')
    await vi.waitFor(() => expect(calls.find(call => call.user.includes('plain again'))?.system).toContain('接口改成 g()'), WAIT)
    expect(calls.find(call => call.user.includes('plain again'))!.user).not.toContain('接口改成')
    // Each member gets it once: 甲's next turn does not carry it again.
    const again = await owner.request(`teams/${team.id}/rounds`, {
      method: 'POST',
      body: { requestId: randomUUID(), sends: [{ itemId: a, prompt: 'plain a again' }] },
    })
    expect(again.status).toBe(201)
    await teamIn(owner, team.id, 'returned')
    await vi.waitFor(() => expect(calls.find(call => call.user.includes('plain a again'))).toBeDefined(), WAIT)
    expect(calls.find(call => call.user.includes('plain a again'))!.system).not.toContain('接口改成')
  })

  it('never reaches a member that is not private from a private one, nor the lead', SLOW, async () => {
    const { t, owner, open } = await notesHost()
    const lead = await leadSession(owner)
    const team = await started(owner, lead, {
      tasks: [
        member('甲', 'gate:a contract', { owns: ['api'] }),
        member('私', 'gate:s note:decision:api/x.ts:私下的决定', { owns: ['web'] }),
      ],
    })
    expect((await patch(owner, team.id, { requestId: randomUUID(), notesShared: true })).status).toBe(200)
    const secret = team.members[1]!.sessionId!
    const original = t.host.bridge.agentPrivate.bind(t.host.bridge)
    vi.spyOn(t.host.bridge, 'agentPrivate').mockImplementation(id => id === secret || original(id))
    open('s')
    await vi.waitFor(async () => expect((await teamOf(owner, team.id)).members[1]!.state).toBe('done'), WAIT)
    open('a')
    await teamIn(owner, team.id, 'returned')
    const reply = (await detailOf(owner, team.members[0]!.sessionId!)).messages.findLast(message => message.role === 'assistant')!.text
    expect(reply).toContain('团队现在的样子')
    expect(reply).not.toContain('私下的决定')
    expect((await userTexts(owner, team.members[0]!.sessionId!)).join('\n')).not.toContain('私下的决定')
    const [returned] = (await userTexts(owner, lead)).filter(text => text.startsWith(TEAM_RETURN_HEADING))
    expect(returned).not.toContain('私下的决定')
  })

  it('refuses a sixth note in a round, and a secret', SLOW, async () => {
    const { owner } = await notesHost()
    const lead = await leadSession(owner)
    const team = await started(owner, lead, {
      tasks: [member('多', 'notes:6'), member('密', 'note:decision:-:key SECRET')],
    })
    const done = await teamIn(owner, team.id, 'returned')
    expect(done.notes?.map(note => note.itemId)).toEqual(Array.from({ length: 5 }, () => team.members[0]!.itemId))
    const many = (await detailOf(owner, team.members[0]!.sessionId!)).messages.filter(message => message.role === 'assistant').at(-1)!.text
    expect(many).toContain('at most 5 notes in a round')
    const secret = (await detailOf(owner, team.members[1]!.sessionId!)).messages
      .filter(message => message.role === 'assistant')
      .at(-1)!.text
    expect(secret).toContain('secret')
  })

  it(
    'turns the switch off when its device goes or the team stops, and a PATCH of notesShared alone leaves the dispatch switch',
    SLOW,
    async () => {
      const { t, owner, open } = await notesHost()
      const phone = await t.enroll({ listener: 'loopback-tcp', scopes: ['view', 'run'] })
      const lead = await leadSession(owner)
      const team = await started(owner, lead, { tasks: [member('甲', 'gate:a work')] })
      expect((await patch(phone, team.id, { requestId: randomUUID(), notesShared: true })).status).toBe(200)
      expect((await owner.request(`devices/${phone.id}`, { method: 'DELETE', body: {} })).status).toBe(200)
      await vi.waitFor(async () => expect(await teamOf(owner, team.id)).not.toHaveProperty('notesShared'), WAIT)
      expect((await audited(t, 'team.notes.ended')).map(entry => entry.detail)).toEqual([{ teamId: team.id, reason: 'device-removed' }])

      open('a')
      await teamIn(owner, team.id, 'returned')
      const dispatched = await patch(owner, team.id, { requestId: randomUUID(), agentDispatch: true })
      expect(dispatched.status).toBe(200)
      const shared = await patch(owner, team.id, { requestId: randomUUID(), notesShared: true })
      expect(((await shared.json()) as TeamAnswer).team).toMatchObject({ agentDispatch: true, notesShared: true })
      const off = await patch(owner, team.id, { requestId: randomUUID(), notesShared: false })
      expect(((await off.json()) as TeamAnswer).team).toMatchObject({ agentDispatch: true })
      expect(
        ((await (await patch(owner, team.id, { requestId: randomUUID(), notesShared: true })).json()) as TeamAnswer).team.notesShared,
      ).toBe(true)
      const round = await owner.request(`teams/${team.id}/rounds`, {
        method: 'POST',
        body: { requestId: randomUUID(), sends: [{ itemId: team.members[0]!.itemId, prompt: 'gate:b more' }] },
      })
      expect(round.status).toBe(201)
      expect((await owner.request(`teams/${team.id}/stop`, { method: 'POST', body: { requestId: randomUUID() } })).status).toBe(200)
      const kept = await teamIn(owner, team.id, 'kept')
      expect(kept).not.toHaveProperty('notesShared')
      await vi.waitFor(
        async () => expect((await audited(t, 'team.notes.ended')).map(entry => entry.detail.reason)).toContain('stopped'),
        WAIT,
      )
    },
  )
})

describe('a member’s note through an ACP Harness', () => {
  it('lists the member’s tools from the first turn and takes a note written through the skills server', SLOW, async () => {
    const root = await mkdtemp(join(tmpdir(), 'latch-team-notes-'))
    cleanups.push(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
    const t = await startTestHost({ demo: false })
    cleanups.push(() => t.close().catch(() => undefined))
    const owner = await t.enroll({ listener: 'unix' })
    for (const id of ['alpha', 'beta'])
      await owner.confirmedJson('agents', {
        body: {
          id,
          name: id === 'alpha' ? 'Alpha' : 'Beta',
          command: process.execPath,
          args: [FAKE_ACP_AGENT],
          env: { FAKE_ACP_MCP: 'dsh', FAKE_ACP_STATE: join(root, `${id}.json`), FAKE_ACP_CAPS: 'load,resume' },
        },
      })
    const lead = await leadSession(owner, { harnessId: 'alpha', prompt: 'echo lead' })
    const team = await started(owner, lead, {
      tasks: [
        { title: '记', name: '记', prompt: 'echo 先看一下', harnessId: 'alpha' },
        { title: '列', name: '列', prompt: 'mcp-list latch-skills', harnessId: 'beta' },
      ],
    })
    // Its first turn already lists them, before the Host has the session on record as the member.
    const first = await teamIn(owner, team.id, 'returned')
    expect(first.members[1]!.said).toContain('team_contract,team_note')
    expect(first.members[1]!.said).not.toContain('send_to_members')
    // A later round's turn writes one through the skills server; the Host takes it from its own records.
    await vi.waitFor(async () => expect(['idle']).toContain((await detailOf(owner, lead)).summary.status), WAIT)
    const note = JSON.stringify({ kind: 'decision', text: '时间统一用 UTC', files: ['src/time.ts'] })
    const round = await owner.request(`teams/${team.id}/rounds`, {
      method: 'POST',
      body: { requestId: randomUUID(), sends: [{ itemId: team.members[0]!.itemId, prompt: `mcp latch-skills team_note ${note}` }] },
    })
    expect(round.status).toBe(201)
    const done = await teamIn(owner, team.id, 'returned')
    expect(done.notes).toEqual([
      expect.objectContaining({
        itemId: team.members[0]!.itemId,
        kind: 'decision',
        text: '时间统一用 UTC',
        files: ['src/time.ts'],
        round: 2,
      }),
    ])
    expect(done.members[0]!.said).toContain('Noted for the team')
    const contract = await owner.request(`teams/${team.id}/rounds`, {
      method: 'POST',
      body: { requestId: randomUUID(), sends: [{ itemId: team.members[1]!.itemId, prompt: 'mcp latch-skills team_contract' }] },
    })
    expect(contract.status).toBe(201)
    const read = await teamIn(owner, team.id, 'returned')
    expect(read.members[1]!.said).toContain('团队现在的样子')
    expect((await snapshotOf(owner)).tasks.find(row => row.id === done.members[0]!.sessionId)).toBeDefined()
  })
})

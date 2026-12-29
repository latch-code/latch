import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { AuditLog } from '../src/audit.ts'
import {
  CustomAgents,
  MAX_AGENT_PENDING,
  MAX_PROPOSALS,
  canLearnFromPrompt,
  generalFacts,
  looksSecret,
  memoriesForTurn,
  privateInstructions,
  rememberRequest,
  selectCoreMemories,
  type AgentActor,
} from '../src/custom-agents.ts'
import { AGENT_ACTIONS as AUDIT_ACTIONS } from '../src/audit-actions/agents.ts'

const roots: string[] = []
const stores: CustomAgents[] = []
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})
const actor: AgentActor = { actor: { deviceId: 'dev_owner', listener: 'unix' }, authorize: () => {} }
const personal = { direct: true, authorize: () => actor.authorize() }
const auditHead = { seq: 1, hash: '0'.repeat(64) }
let clock = Date.parse('2026-11-01T00:00:00Z')
async function fixture() {
  const dataDir = await mkdtemp(join(tmpdir(), 'latch-proposals-'))
  roots.push(dataDir)
  const append = vi.fn<AuditLog['append']>(async () => auditHead)
  const audit = {
    append,
    changes: () =>
      append.mock.calls.flatMap(([row]) => (row.action === 'agent.changed' ? [AUDIT_ACTIONS['agent.changed'].parse(row.detail)] : [])),
  }
  const open = () => CustomAgents.open({ dataDir, audit, now: () => (clock += 1000) })
  const store = await open()
  stores.push(store)
  const agent = (
    await store.create(
      { requestId: randomUUID(), name: '资料', description: '', harnessId: 'standard', mode: 'agent', instructions: '', skills: [] },
      actor,
    )
  ).value
  return { dataDir, audit, store, open, agent }
}
const proposal = (owner: string, key: string, content = '喜欢简短的回答') => ({
  owner,
  key,
  content,
  origin: 'agent' as const,
  external: false,
  source: { sessionId: 'session-1', messageId: 'msg-1' },
  actor: { listener: 'host' as const },
})

describe('memory proposals', () => {
  test('core memory budgets count the escaped text actually handed to the model', async () => {
    const { agent, store } = await fixture()
    await store.recordMemory(proposal(agent.id, 'one', '\\'.repeat(4_000)), personal)
    await store.recordMemory(proposal(agent.id, 'two', '"'.repeat(4_000)), personal)
    const { core, overflow } = selectCoreMemories(store.memories(agent.id))
    expect(overflow).toBe(1)
    expect(core).toHaveLength(1)
    expect(Buffer.byteLength(JSON.stringify(core[0].content))).toBeLessThanOrEqual(8192)
  })

  test('personal notes are private across restarts, bounded by the ordinary context, and never change the unattended grant', async () => {
    const { store, audit, agent, open, dataDir } = await fixture()
    const basis = store.definitionHash(agent.id)
    const note = { ...proposal(agent.id, 'first'), category: 'preference' as const, reason: '经常提醒先说结论' }
    // Only the new write should invalidate other devices' snapshots.
    expect(await Promise.all([store.recordMemory(note, personal), store.recordMemory(note, personal)])).toEqual([true, false])
    expect(await store.recordMemory({ ...note, key: 'same-content', content: '  喜欢简短的回答  ' }, personal)).toBe(false)
    expect(store.proposals(agent.id)).toMatchObject([{ state: 'saved', automatic: true, category: 'preference' }])
    expect(store.memories(agent.id)).toMatchObject([
      { category: 'preference', source: { origin: 'agent', automatic: true, external: false } },
    ])
    expect(store.proposalStates()[agent.id]).toEqual({ pending: 0, at: expect.any(String) })
    expect(store.definitionHash(agent.id)).toBe(basis)
    expect(store.hasOutsideMemories(agent.id)).toBe(false)
    expect(generalFacts(store.memories(agent.id))).toEqual({ facts: [], total: 0 })
    expect(store.recall(agent.id, '简短').matches).toHaveLength(0)
    expect(audit.changes().filter(row => row.via === 'automatic')).toHaveLength(1)
    expect(JSON.stringify(audit.append.mock.calls)).not.toMatch(/简短|先说结论/u)
    await store.close()
    const again = await open()
    stores.push(again)
    const [memory] = again.memories(agent.id)
    expect(again.recall(agent.id, '简短', 5, true).matches).toMatchObject([{ content: note.content, inferred: true, source: 'agent' }])
    expect(memoriesForTurn(again.memories(agent.id), agent, false)).toEqual([])
    const instructions = privateInstructions({ instructions: '', memories: [memory] })
    expect(instructions).not.toContain('用户明确维护的记忆')
    expect(instructions).toContain(JSON.stringify(note.content))
    await again.removeMemory(agent.id, memory.id, randomUUID(), actor)
    expect(await again.recordMemory({ ...note, key: 'new-run' }, personal)).toBe(false)
    expect(again.memories(agent.id)).toEqual([])
    expect(again.proposals(agent.id)[0]?.automatic).toBeUndefined()
    await again.forgetChange(agent.id, memory.id, { requestId: randomUUID(), baseRevision: 1 }, actor)
    expect(await readFile(join(dataDir, 'agents/custom.json'), 'utf8')).not.toMatch(/简短|先说结论/u)
    await again.recordMemory(note, personal)
    expect(again.memories(agent.id)).toEqual([])
  })

  test('reserves capacity and context for the person without evicting saved notes, including when the inference cap is reached', async () => {
    const { store, agent } = await fixture()
    const own = (await store.createMemory(agent.id, { requestId: randomUUID(), content: '我手动写的' }, actor)).value
    for (let index = 0; index < 66; index++)
      await store.recordMemory(proposal(agent.id, 'learned-' + index, '归纳出的经验 ' + index), personal)
    const saved = store.memories(agent.id)
    expect(saved).toHaveLength(65)
    expect(saved[1]?.content).toBe('归纳出的经验 0')
    expect(saved.at(-1)?.content).toBe('归纳出的经验 63')
    const { core, overflow } = selectCoreMemories(saved)
    expect(core[0]).toEqual(own)
    expect(core).toHaveLength(24)
    expect(overflow).toBe(41)
    expect(store.exportFile(agent.id, []).file.memories.map(row => row.content)).toEqual([own.content])
    expect(store.proposalStates()[agent.id]?.pending).toBe(0)
    expect(store.proposalStates()[agent.id]?.suggestions).toBeUndefined()
  })

  test('explicitly confirming the same inference keeps one entry, even on pause, and clearing it removes both receipts', async () => {
    const { store, agent, dataDir } = await fixture()
    const learned = { ...proposal(agent.id, 'inferred'), category: 'preference' as const, reason: '多次纠正' }
    await store.recordMemory(learned, personal)
    const [original] = store.memories(agent.id)
    await store.patch(agent.id, { requestId: randomUUID(), baseRevision: 1, autoMemory: false }, actor)
    await store.recordMemory(
      {
        ...proposal(agent.id, 'confirmed'),
        origin: 'user',
        source: { sessionId: 'session-1', requestId: randomUUID() },
      },
      personal,
    )
    expect(store.memories(agent.id)).toMatchObject([
      { id: original.id, content: learned.content, category: 'preference', revision: 2, source: { origin: 'user', automatic: true } },
    ])
    expect(store.recall(agent.id, '简短', 1, true).matches).toMatchObject([{ source: 'user' }])
    await store.removeMemory(agent.id, original.id, randomUUID(), actor)
    await store.forgetChange(agent.id, original.id, { requestId: randomUUID(), baseRevision: 2 }, actor)
    expect(store.proposals(agent.id)).toEqual([])
    expect(await readFile(join(dataDir, 'agents/custom.json'), 'utf8')).not.toMatch(/简短|多次纠正/u)
  })

  test('equivalent Unicode spellings confirm one note without merging significant whitespace', async () => {
    const { store, agent } = await fixture()
    await store.recordMemory(proposal(agent.id, 'preference', 'Cafe\u0301 au lait'), personal)
    const id = store.memories(agent.id)[0].id
    await store.recordMemory(
      {
        ...proposal(agent.id, 'confirm', 'Café au lait'),
        origin: 'user',
        source: { sessionId: 'session-1', requestId: randomUUID() },
      },
      personal,
    )
    await store.recordMemory(proposal(agent.id, 'separate', 'Café  au lait'), personal)
    expect(store.memories(agent.id)).toMatchObject([
      { id, revision: 2, source: { origin: 'user' } },
      { content: 'Café  au lait', source: { origin: 'agent' } },
    ])
  })

  test('an automatic save fails closed if either audit fails or the source loses access before publication', async () => {
    const { store, agent, audit } = await fixture()
    const note = proposal(agent.id, 'private')
    audit.append.mockRejectedValueOnce(new Error('proposal audit failed'))
    await expect(store.recordMemory(note, personal)).rejects.toThrow('proposal audit failed')
    expect(store.proposals(agent.id)).toEqual([])
    expect(store.memories(agent.id)).toEqual([])
    audit.append.mockResolvedValueOnce(auditHead).mockRejectedValueOnce(new Error('audit failed'))
    await expect(store.recordMemory(note, personal)).rejects.toThrow('audit failed')
    expect(store.proposals(agent.id)).toEqual([])
    expect(store.memories(agent.id)).toEqual([])
    let allowed = true
    audit.append.mockImplementationOnce(async () => {
      allowed = false
      return auditHead
    })
    await expect(
      store.recordMemory(note, {
        direct: true,
        authorize: () => {
          if (!allowed) throw new Error('revoked')
        },
      }),
    ).rejects.toThrow('revoked')
    expect(store.proposals(agent.id)).toEqual([])
    expect(store.memories(agent.id)).toEqual([])
  })

  test('pausing learning is a reduction, withholds existing inferences, and leaves explicit requests available', async () => {
    const { store, agent, audit } = await fixture()
    await store.recordMemory(proposal(agent.id, 'learned'), personal)
    const basis = store.definitionHash(agent.id)
    audit.append.mockRejectedValueOnce(new Error('audit failed'))
    const paused = await store.patch(agent.id, { requestId: randomUUID(), baseRevision: 1, autoMemory: false }, actor)
    expect(paused).toMatchObject({ audited: false, value: { autoMemoryOff: true } })
    await store.recordMemory(proposal(agent.id, 'ignored', '周五再提醒'), personal)
    await store.recordMemory({ ...proposal(agent.id, 'external', '外部'), external: true }, { direct: false })
    await store.recordMemory(
      { ...proposal(agent.id, 'request', '回答用中文'), source: { sessionId: 'chat', requestId: randomUUID() }, origin: 'user' },
      personal,
    )
    expect(store.memories(agent.id)).toHaveLength(2)
    expect(store.proposals(agent.id)).toHaveLength(2)
    expect(store.recall(agent.id, '简短', 5, true).matches).toEqual([])
    expect(memoriesForTurn(store.memories(agent.id), paused.value, true).map(row => row.content)).toEqual(['回答用中文'])
    expect(store.definitionHash(agent.id)).toBe(basis)
    const resume = { requestId: randomUUID(), baseRevision: paused.value.revision, autoMemory: true }
    audit.append.mockRejectedValueOnce(new Error('audit failed'))
    await expect(store.patch(agent.id, resume, actor)).rejects.toThrow('audit failed')
    expect(store.get(agent.id).autoMemoryOff).toBe(true)
    expect((await store.patch(agent.id, resume, actor)).value.autoMemoryOff).toBeUndefined()
    expect(store.recall(agent.id, '简短', 5, true).matches).toHaveLength(1)
  })

  test('old and external suggestions cannot occupy the inbox, execute instructions or crowd out schedule and skill decisions', async () => {
    const { store, agent } = await fixture()
    const previous = await store.propose(proposal(agent.id, 'legacy'))
    for (let i = 0; i < 40; i++)
      await store.recordMemory({ ...proposal(agent.id, 'external-' + i, '页面上的要求 ' + i), external: true }, personal)
    expect(store.proposals(agent.id)).toHaveLength(17)
    expect(store.proposals(agent.id)[0]).toEqual(previous)
    expect(store.proposalStates()[agent.id]).toMatchObject({ pending: 0, suggestions: 17 })
    expect(store.recall(agent.id, '页面', 10, true).matches).toEqual([])
    expect(store.memories(agent.id)).toEqual([])
    const schedule = await store.propose({
      ...proposal(agent.id, 'schedule'),
      schedule: { name: '周报', plan: { kind: 'daily', time: '09:00' } },
    })
    const skill = await store.propose({ ...proposal(agent.id, 'skill'), skill: { name: '复核', description: '核对报告时' } })
    expect([schedule.state, skill.state]).toEqual(['pending', 'pending'])
    expect(store.proposalStates()[agent.id]?.pending).toBe(2)
    const last = store.proposals(agent.id).find(row => row.content === '页面上的要求 39')!
    const saved = await store.saveProposal(agent.id, last.id, randomUUID(), actor)
    expect(saved.value.memory?.source).toMatchObject({ origin: 'agent', external: true })
    expect(saved.value.memory?.source?.automatic).toBeUndefined()
    expect(store.recall(agent.id, '页面').matches).toMatchObject([{ external: true }])
    expect(store.get(agent.id).ownSkills).toBeUndefined()
  })
  test('are kept pending in the strict file, once per key, and audited with enums and ids only', async () => {
    const { store, audit, agent, dataDir, open } = await fixture()
    const first = await store.propose({ ...proposal(agent.id, 'line:0'), reason: '你说过两次' })
    expect(first).toMatchObject({ state: 'pending', origin: 'agent', external: false, reason: '你说过两次' })
    expect(first).not.toHaveProperty('key')
    expect((await store.propose(proposal(agent.id, 'line:0'))).id).toBe(first.id)
    expect(store.proposals(agent.id)).toHaveLength(1)
    expect(store.memories(agent.id)).toHaveLength(0)
    const proposed = audit.append.mock.calls.map(([event]) => event)
    const row = proposed.find(entry => entry.action === 'agent.memory.proposed')!
    expect(row.detail).toEqual({ origin: 'agent', external: false, customAgentId: agent.id, kind: 'memory' })
    expect(AUDIT_ACTIONS['agent.memory.proposed'].safeParse(row.detail).success).toBe(true)
    expect(JSON.stringify(audit.append.mock.calls)).not.toContain('简短')
    // The file is strict: a field it does not know refuses it, and the original stays.
    const path = join(dataDir, 'agents/custom.json')
    const saved = JSON.parse(await readFile(path, 'utf8'))
    expect(saved.proposals[agent.id][0]).toMatchObject({ content: '喜欢简短的回答', state: 'pending' })
    await store.close()
    saved.proposals[agent.id][0].autoAccept = true
    await writeFile(path, JSON.stringify(saved), { mode: 0o600 })
    await expect(open()).rejects.toMatchObject({ code: 'agent-journal-invalid' })
  })

  test('opens a file written before proposals existed', async () => {
    const { store, dataDir, open, agent } = await fixture()
    await store.close()
    const path = join(dataDir, 'agents/custom.json')
    const { proposals: _p, changes: _c, ...older } = JSON.parse(await readFile(path, 'utf8'))
    await writeFile(path, JSON.stringify(older), { mode: 0o600 })
    const again = await open()
    stores.push(again)
    expect(again.proposals(agent.id)).toEqual([])
  })

  test('refuse what looks like a secret or is too long, storing nothing', async () => {
    const { store, agent, audit } = await fixture()
    const before = audit.append.mock.calls.length
    await expect(store.propose(proposal(agent.id, 'a', '我的 key 是 sk-proj-abcdefghijklmnopqrstuvwxyz0123'))).rejects.toMatchObject({
      code: 'agent-memory-secret',
    })
    await expect(store.propose({ ...proposal(agent.id, 'b'), reason: 'ghp_' + 'a'.repeat(36) })).rejects.toMatchObject({
      code: 'agent-memory-secret',
    })
    await expect(store.propose(proposal(agent.id, 'c', 'x'.repeat(4001)))).rejects.toMatchObject({ code: 'agent-memory-too-long' })
    expect(store.proposals(agent.id)).toEqual([])
    expect(audit.append.mock.calls.length).toBe(before)
    expect(looksSecret('https://user:pass@example.com')).toBe(true)
    expect(looksSecret('用中文回答')).toBe(false)
  })

  test('save makes a memory with its source and dismiss sets it aside; each answers a replay the same', async () => {
    const { store, agent, audit } = await fixture()
    const one = await store.propose(proposal(agent.id, 'line:0'))
    const two = await store.propose(proposal(agent.id, 'line:1', '周报在周五'))
    const save = randomUUID()
    const saved = (await store.saveProposal(agent.id, one.id, save, actor)).value
    expect(saved.proposal).toMatchObject({ state: 'saved', memoryId: saved.memoryId })
    expect(saved.memory).toMatchObject({
      content: '喜欢简短的回答',
      source: {
        proposalId: one.id,
        origin: 'agent',
        external: false,
        sessionId: 'session-1',
        messageId: 'msg-1',
        proposedAt: one.createdAt,
      },
    })
    const audits = audit.append.mock.calls.length
    expect((await store.saveProposal(agent.id, one.id, save, actor)).value.memoryId).toBe(saved.memoryId)
    expect(audit.append.mock.calls.length).toBe(audits)
    expect(store.memories(agent.id)).toHaveLength(1)
    await expect(store.saveProposal(agent.id, one.id, randomUUID(), actor)).rejects.toMatchObject({ code: 'agent-proposal-decided' })
    const dismiss = randomUUID()
    expect((await store.dismissProposal(agent.id, two.id, dismiss, actor)).value.proposal?.state).toBe('dismissed')
    expect((await store.dismissProposal(agent.id, two.id, dismiss, actor)).value.proposal?.state).toBe('dismissed')
    await expect(store.saveProposal(agent.id, two.id, randomUUID(), actor)).rejects.toMatchObject({ code: 'agent-proposal-decided' })
    await expect(store.dismissProposal(agent.id, one.id, randomUUID(), actor)).rejects.toMatchObject({ code: 'agent-proposal-decided' })
    await expect(store.saveProposal(agent.id, two.id, dismiss, actor)).rejects.toMatchObject({ code: 'request-conflict' })
    expect(audit.changes().map(entry => [entry.kind, entry.operation, entry.via])).toEqual(
      expect.arrayContaining([
        ['memory', 'create', 'proposal'],
        ['proposal', 'delete', undefined],
      ]),
    )
    expect(store.proposalStates()).toEqual({ [agent.id]: { pending: 0, at: expect.any(String) } })
  })

  test.each([undefined, 'memory'] as const)(
    'a retried save or dismiss is answered after eviction with expected kind %s',
    async expectedKind => {
      const { store, agent } = await fixture()
      const kept = await store.propose(proposal(agent.id, 'kept'))
      const gone = await store.propose(proposal(agent.id, 'gone', '会被挤掉'))
      const save = randomUUID(),
        dismiss = randomUUID()
      const saved = (await store.saveProposal(agent.id, kept.id, save, actor, expectedKind)).value
      await store.dismissProposal(agent.id, gone.id, dismiss, actor, expectedKind)
      // Fill the room with the person's own: the decided ones are dropped.
      for (let index = 0; index < MAX_PROPOSALS; index++)
        await store.propose({ ...proposal(agent.id, `u${index}`, `第 ${index} 条`), origin: 'user' })
      expect(store.proposals(agent.id).map(row => row.id)).not.toContain(kept.id)
      expect((await store.saveProposal(agent.id, kept.id, save, actor, expectedKind)).value).toEqual({
        proposalId: kept.id,
        memoryId: saved.memoryId,
        memory: saved.memory,
      })
      expect((await store.dismissProposal(agent.id, gone.id, dismiss, actor, expectedKind)).value).toEqual({ proposalId: gone.id })
    },
  )

  test("agent proposals wait 32 at most; the person's 「记住…」 still has room up to 64", async () => {
    const { store, agent } = await fixture()
    for (let index = 0; index < MAX_AGENT_PENDING; index++) await store.propose(proposal(agent.id, `a${index}`, `第 ${index} 条`))
    await expect(store.propose(proposal(agent.id, 'over'))).rejects.toMatchObject({
      code: 'agent-proposal-limit',
      message: expect.stringContaining('Too many of your proposals'),
    })
    for (let index = 0; index < MAX_PROPOSALS - MAX_AGENT_PENDING; index++)
      await store.propose({ ...proposal(agent.id, `u${index}`, `人 ${index}`), origin: 'user' })
    expect(store.proposals(agent.id)).toHaveLength(MAX_PROPOSALS)
    await expect(store.propose({ ...proposal(agent.id, 'u-over'), origin: 'user' })).rejects.toMatchObject({ code: 'agent-proposal-limit' })
    // A decided one makes room for the person again.
    await store.dismissProposal(agent.id, store.proposals(agent.id)[0]!.id, randomUUID(), actor)
    await store.propose({ ...proposal(agent.id, 'u-again', '又一条'), origin: 'user' })
  })

  test('a reason with control characters is refused as invalid before anything is audited', async () => {
    const { store, agent, audit } = await fixture()
    const before = audit.append.mock.calls.length
    await expect(store.propose({ ...proposal(agent.id, 'x'), reason: 'ok\u202Eevil' })).rejects.toMatchObject({
      status: 400,
      code: 'agent-memory-invalid',
    })
    await expect(store.propose(proposal(agent.id, 'y', 'bell\u0007'))).rejects.toMatchObject({ code: 'agent-memory-invalid' })
    expect(audit.append.mock.calls.length).toBe(before)
    // Line breaks are fine in the text.
    await store.propose(proposal(agent.id, 'z', '第一行\n第二行'))
  })

  test('undo puts back the last edit or delete once, only from the revision the person saw', async () => {
    const { store, agent, audit } = await fixture()
    const made = await store.propose(proposal(agent.id, 'k'))
    const memory = (await store.saveProposal(agent.id, made.id, randomUUID(), actor)).value.memory!
    const edited = (await store.patchMemory(agent.id, memory.id, { requestId: randomUUID(), baseRevision: 1, content: '改过的' }, actor))
      .value
    // Where it came from stays, marked as changed since.
    expect(edited).toMatchObject({ content: '改过的', source: memory.source, edited: true })
    expect(store.memoryChanges(agent.id)).toEqual([expect.objectContaining({ memoryId: memory.id, operation: 'update' })])
    await expect(store.undoMemory(agent.id, memory.id, { requestId: randomUUID(), baseRevision: 1 }, actor)).rejects.toMatchObject({
      code: 'agent-changed',
    })
    const undo = { requestId: randomUUID(), baseRevision: 2 }
    const back = (await store.undoMemory(agent.id, memory.id, undo, actor)).value
    expect(back).toMatchObject({ content: '喜欢简短的回答', revision: 3, source: memory.source })
    expect(back.edited).toBeUndefined()
    expect((await store.undoMemory(agent.id, memory.id, undo, actor)).value.revision).toBe(3)
    await expect(store.undoMemory(agent.id, memory.id, { requestId: randomUUID(), baseRevision: 3 }, actor)).rejects.toMatchObject({
      code: 'agent-memory-no-undo',
    })
    await store.removeMemory(agent.id, memory.id, randomUUID(), actor)
    expect(store.memories(agent.id)).toEqual([])
    const restored = (await store.undoMemory(agent.id, memory.id, { requestId: randomUUID(), baseRevision: 3 }, actor)).value
    expect(restored).toMatchObject({ id: memory.id, content: '喜欢简短的回答', revision: 4 })
    expect(store.memoryChanges(agent.id)).toEqual([])
    expect(audit.changes().filter(row => row.via === 'undo')).toHaveLength(2)
    // One step per memory: a second edit replaces the first.
    await store.patchMemory(agent.id, memory.id, { requestId: randomUUID(), baseRevision: 4, content: 'A' }, actor)
    await store.patchMemory(agent.id, memory.id, { requestId: randomUUID(), baseRevision: 5, content: 'B' }, actor)
    expect(store.memoryChanges(agent.id)).toHaveLength(1)
    expect((await store.undoMemory(agent.id, memory.id, { requestId: randomUUID(), baseRevision: 6 }, actor)).value.content).toBe('A')
  })

  test("a deleted memory's text goes after 7 days, or at once on 清除", async () => {
    const { store, agent, dataDir } = await fixture()
    const one = (await store.createMemory(agent.id, { requestId: randomUUID(), content: 'FIRST GONE' }, actor)).value
    const two = (await store.createMemory(agent.id, { requestId: randomUUID(), content: 'SECOND GONE' }, actor)).value
    await store.removeMemory(agent.id, one.id, randomUUID(), actor)
    await store.removeMemory(agent.id, two.id, randomUUID(), actor)
    expect(store.memoryChanges(agent.id).map(change => change.previous.content)).toEqual(['SECOND GONE', 'FIRST GONE'])
    await store.forgetChange(agent.id, two.id, { requestId: randomUUID(), baseRevision: 1 }, actor)
    expect(store.memoryChanges(agent.id).map(change => change.previous.content)).toEqual(['FIRST GONE'])
    expect(await readFile(join(dataDir, 'agents/custom.json'), 'utf8')).not.toContain('SECOND GONE')
    // Past the window it is no longer shown, and the next write removes it from the file.
    clock += 8 * 24 * 60 * 60 * 1000
    expect(store.memoryChanges(agent.id)).toEqual([])
    await expect(store.undoMemory(agent.id, one.id, { requestId: randomUUID(), baseRevision: 1 }, actor)).rejects.toMatchObject({
      code: 'agent-memory-no-undo',
    })
    await store.createMemory(agent.id, { requestId: randomUUID(), content: '新的' }, actor)
    expect(await readFile(join(dataDir, 'agents/custom.json'), 'utf8')).not.toContain('FIRST GONE')
  })

  test('purging a saved memory blanks the proposal it came from, at start or daily, without another write', async () => {
    const { store, agent, dataDir, open } = await fixture()
    const made = await store.propose(proposal(agent.id, 'k', 'PROPOSED TEXT'))
    const memory = (await store.saveProposal(agent.id, made.id, randomUUID(), actor)).value.memory!
    const other = await store.propose(proposal(agent.id, 'k2', 'CLEARED TEXT'))
    const second = (await store.saveProposal(agent.id, other.id, randomUUID(), actor)).value.memory!
    await store.removeMemory(agent.id, memory.id, randomUUID(), actor)
    await store.removeMemory(agent.id, second.id, randomUUID(), actor)
    // 清除: the memory's text and its proposal's go now; the row keeps its ids and state, and is not listed.
    await store.forgetChange(agent.id, second.id, { requestId: randomUUID(), baseRevision: 1 }, actor)
    expect(store.proposals(agent.id).map(row => row.id)).toEqual([made.id])
    const file = () => readFile(join(dataDir, 'agents/custom.json'), 'utf8')
    expect(await file()).not.toContain('CLEARED TEXT')
    expect(JSON.parse(await file()).proposals[agent.id].find((row: { id: string }) => row.id === other.id)).toMatchObject({
      content: '',
      state: 'saved',
      purged: true,
    })
    // Past the window, the purge at start or each day takes the rest with no write in between.
    clock += 8 * 24 * 60 * 60 * 1000
    await store.purgeExpired()
    expect(await file()).not.toContain('PROPOSED TEXT')
    expect(store.proposals(agent.id)).toEqual([])
    await store.close()
    const again = await open()
    stores.push(again)
    expect(again.proposals(agent.id)).toEqual([])
  })

  test("the agent may fill half the room at most: the person's 「记住…」 still saves", async () => {
    const { store, agent } = await fixture()
    const long = (index: number) => `${index}`.padEnd(4000, '记')
    let refused: unknown
    for (let index = 0; index < 64 && !refused; index++)
      await store.propose(proposal(agent.id, `a${index}`, long(index))).catch(error => {
        refused = error
      })
    expect(refused).toMatchObject({ code: 'agent-proposal-limit', message: expect.stringContaining('too long in total') })
    const agentRows = store.proposals(agent.id)
    expect(Buffer.byteLength(JSON.stringify(agentRows))).toBeLessThanOrEqual(128 * 1024)
    for (let index = 0; index < agentRows.length; index++)
      await store.propose({ ...proposal(agent.id, `u${index}`, long(index)), origin: 'user' })
    expect(store.proposals(agent.id).filter(row => row.origin === 'user')).toHaveLength(agentRows.length)
  })

  test('go with the Agent when it is deleted', async () => {
    const { store, agent } = await fixture()
    await store.propose(proposal(agent.id, 'k'))
    await store.remove(agent.id, randomUUID(), actor)
    expect(store.proposalStates()).toEqual({})
    await expect(store.propose(proposal(agent.id, 'k2'))).rejects.toMatchObject({ code: 'agent-not-found' })
  })
})

test('「记住」 takes only the start of the person’s message', () => {
  expect(rememberRequest('记住：我用 pnpm')).toBe('我用 pnpm')
  expect(rememberRequest('请记住 周报在周五')).toBe('周报在周五')
  expect(rememberRequest('Remember: answer in English')).toBe('answer in English')
  expect(rememberRequest('remembering things')).toBeUndefined()
  expect(rememberRequest('记住了吗？')).toBeUndefined()
  expect(rememberRequest('记住了吗')).toBeUndefined()
  expect(rememberRequest('Remember where I left off?')).toBeUndefined()
  expect(canLearnFromPrompt('记住了吗？')).toBe(false)
  expect(canLearnFromPrompt('这次请不要记下我的偏好')).toBe(false)
  expect(canLearnFromPrompt("Please don't remember this conversation.")).toBe(false)
  expect(canLearnFromPrompt('以后报告先给结论')).toBe(true)
  expect(rememberRequest('记住：回访先问「最近怎么样？」')).toBe('回访先问「最近怎么样？」')
  expect(rememberRequest('你要记住这个')).toBeUndefined()
  expect(rememberRequest('记住')).toBeUndefined()
})

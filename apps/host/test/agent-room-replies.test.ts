import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  roomDefaultResponders,
  roomRepliesOf,
  type AgentRoomDetail,
  type AgentRoomFiles,
  type AgentRoomMessage,
  type AgentRoomReplies,
  type AppSnapshot,
  type AttachmentRef,
  type TaskDetail,
} from '@latch-code/protocol'
import { FAKE_ACP_AGENT } from '@latch-code/testkit'
import { AgentRoomStore, newRoomId, projectRoomSummary } from '../src/agent-rooms.ts'
import { HarnessHub } from '../src/hub.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'

const SLOW = { timeout: 40_000 }
const hosts: TestHost[] = []
const dirs: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const host of hosts.splice(0)) await host.close()
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

type Reply = string | { text?: string; error?: string; until?: string }
type Posted = { room: AgentRoomDetail; message: AgentRoomMessage }

async function waitFor<T>(read: () => Promise<T | undefined>, timeoutMs = 12_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await read()
    if (value !== undefined) return value
    await new Promise(resolve => setTimeout(resolve, 60))
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`)
}

/** A Host whose Agents each run their own fake engine, so a reply can be queued, failed or held on a gate file. */
async function setup(replies: Record<string, readonly Reply[]>, options: Parameters<typeof startTestHost>[0] = {}) {
  const host = await startTestHost({ demo: false, ...options })
  hosts.push(host)
  const owner = await host.enroll({ listener: 'unix' })
  const gate = (name: string) => join(host.root, `gate-${name}`)
  const ids: Record<string, string> = {}
  for (const [index, [name, queued]] of Object.entries(replies).entries()) {
    const harnessId = `replies-acp-${index}`
    const queue = join(host.root, `${harnessId}.json`)
    // An empty queue makes the fake engine echo its prompt, whose `@` examples would relay.
    const held = queued.map(r => (typeof r === 'object' && r.until ? { ...r, until: gate(r.until) } : r))
    await writeFile(queue, JSON.stringify([...held, ...Array<string>(20).fill('好的。')]))
    const harness = await owner.confirmed('agents', {
      method: 'POST',
      body: { id: harnessId, name: harnessId, command: process.execPath, args: [FAKE_ACP_AGENT], env: { FAKE_ACP_REPLY_QUEUE: queue } },
    })
    expect(harness.status).toBe(201)
    const agent = await owner.json<{ id?: string; agent?: { id: string } }>('custom-agents', {
      method: 'POST',
      body: { requestId: randomUUID(), name, description: name, harnessId, mode: 'agent', instructions: name, skills: [] },
    })
    ids[name] = agent.id ?? agent.agent!.id
  }
  const nameOf = (id: string) => Object.keys(ids).find(name => ids[name] === id) ?? id
  const createRoom = async (memberIds: string[], extra: Record<string, unknown> = {}) => {
    const { room } = await owner.json<{ room: AgentRoomDetail }>('agent-rooms', {
      method: 'POST',
      body: { requestId: randomUUID(), title: '回应规则', memberIds, ...extra },
    })
    return bindRoom(room.room.id)
  }
  const bindRoom = (roomId: string) => {
    const path = `agent-rooms/${roomId}`
    const read = () => owner.json<AgentRoomDetail>(path)
    const send = (body: Record<string, unknown>) =>
      owner.request(`${path}/messages`, { method: 'POST', body: { requestId: randomUUID(), ...body } })
    const post = async (body: Record<string, unknown>) => {
      const response = await send(body)
      expect(response.status).toBe(201)
      return (await response.json()) as Posted
    }
    const patch = async (body: Record<string, unknown>) =>
      owner.request(path, { method: 'PATCH', body: { requestId: randomUUID(), baseRevision: (await read()).room.revision, ...body } })
    const control = (body: Record<string, unknown>) =>
      owner.json<AgentRoomDetail>(`${path}/control`, { method: 'POST', body: { requestId: randomUUID(), ...body } })
    /** Names of the members a message started, in room order. */
    const startedBy = (detail: AgentRoomDetail, messageId: string) =>
      detail.messages.flatMap(m => (m.author.kind === 'agent' && m.triggerMessageId === messageId ? [nameOf(m.author.agentId)] : []))
    const until = (done: (detail: AgentRoomDetail) => boolean) =>
      waitFor(async () => {
        const detail = await read()
        return done(detail) ? detail : undefined
      })
    const settled = (detail: AgentRoomDetail) =>
      !detail.room.activeSpeakers?.length && !detail.messages.some(m => ['sending', 'running', 'waiting-approval'].includes(m.status ?? ''))
    const idle = () => until(d => settled(d) && !d.room.waiting?.length)
    const running = (name: string) =>
      until(d => d.messages.some(m => m.author.kind === 'agent' && m.author.agentId === ids[name] && m.status === 'running'))
    const prompts = async (name: string) => {
      const sessionId = (await read()).members.find(m => m.agentId === ids[name])!.sessionId!
      return (await owner.json<TaskDetail>(`tasks/${sessionId}`)).messages.filter(m => m.role === 'user')
    }
    return { roomId, path, read, send, post, patch, control, startedBy, until, settled, idle, running, prompts }
  }
  const upload = async (name: string, harnessId = 'replies-acp-0') => {
    const bytes = Buffer.from(`${name}\n`, 'utf8')
    const { attachment } = await owner.json<{ attachment: AttachmentRef }>('attachments', {
      method: 'POST',
      headers: {
        'content-type': 'application/octet-stream',
        'x-latch-attachment': Buffer.from(
          JSON.stringify({ requestId: randomUUID(), name, size: bytes.length, selection: { harnessId } }),
        ).toString('base64url'),
      },
      rawBody: bytes,
    })
    return attachment
  }
  const open = (name: string) => writeFile(gate(name), '')
  return { host, owner, ids, nameOf, createRoom, bindRoom, upload, open }
}

const system = (detail: AgentRoomDetail) => detail.messages.filter(m => m.author.kind === 'system').map(m => m.text)

describe('who answers a room message that @s nobody', () => {
  it('resolves the rule the same way for the Host and its clients', () => {
    const members = ['a', 'b', 'remote']
    const local = (id: string) => id !== 'remote'
    const cases: [AgentRoomReplies | undefined, AgentRoomReplies, string[]][] = [
      [undefined, { mode: 'one', agentId: 'a' }, ['a']],
      [{ mode: 'one' }, { mode: 'one', agentId: 'a' }, ['a']],
      [{ mode: 'one', agentId: 'b' }, { mode: 'one', agentId: 'b' }, ['b']],
      [{ mode: 'one', agentId: 'left' }, { mode: 'one', agentId: 'a' }, ['a']],
      [{ mode: 'one', agentId: 'remote' }, { mode: 'one', agentId: 'remote' }, ['remote']],
      [{ mode: 'all' }, { mode: 'all' }, ['a', 'b']],
      [{ mode: 'mentions' }, { mode: 'mentions' }, []],
    ]
    for (const [stored, rule, responders] of cases) {
      expect(roomRepliesOf(stored, members)).toEqual(rule)
      expect(roomDefaultResponders(stored, members, local)).toEqual(responders)
    }
    expect(roomRepliesOf(undefined, [])).toEqual({ mode: 'one' })
    expect(roomDefaultResponders(undefined, [], local)).toEqual([])
    expect(roomDefaultResponders({ mode: 'all' }, ['remote'], local)).toEqual([])
  })

  it('keeps the setting across a restart and reads a room stored before it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'latch-room-replies-'))
    dirs.push(dir)
    const store = await AgentRoomStore.open(dir)
    const members = ['general', `agt_${randomUUID()}`]
    const receipt = { deviceId: 'dev_test', requestId: 'req-replies-1', payloadHash: 'a'.repeat(64) }
    const { id } = await store.create({ title: '默认', memberIds: members, receipt })
    expect(store.get(id)?.replies).toEqual({ mode: 'one', agentId: 'general' })
    await store.update(id, room => ({ ...room, replies: { mode: 'one', agentId: members[1]! } }))
    expect(projectRoomSummary((await AgentRoomStore.open(dir)).get(id)!).replies).toEqual({ mode: 'one', agentId: members[1] })

    const file = join(dir, 'agents', 'rooms', `${id}.json`)
    const { replies: _replies, ...legacy } = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>
    await writeFile(file, JSON.stringify(legacy))
    const reopened = (await AgentRoomStore.open(dir)).get(id)!
    expect(reopened.replies).toBeUndefined()
    expect(projectRoomSummary(reopened).replies).toEqual({ mode: 'one', agentId: 'general' })
    // Only `one` names a member. Anything else is not a room this Host wrote.
    await writeFile(file, JSON.stringify({ ...legacy, replies: { mode: 'all', agentId: 'general' } }))
    expect((await AgentRoomStore.open(dir)).get(id)).toBeUndefined()
  })

  // What every client sends: text, and at most a quote, a session or files. The iPhone sends exactly this.
  it.each<[AgentRoomReplies['mode'], string[]]>([
    ['one', ['阿乙']],
    ['all', ['阿甲', '阿乙', '阿丙']],
    ['mentions', []],
  ])('answers with the rule %s whatever is attached, and an @ always decides itself', SLOW, async (mode, byRule) => {
    const { ids, owner, createRoom, upload } = await setup({ 阿甲: [], 阿乙: [], 阿丙: [] })
    const room = await createRoom([ids.阿甲!, ids.阿乙!, ids.阿丙!])
    // 阿丙 speaks last, so the former “last speaker” rule would pick it every time.
    const quoted = await room.post({ text: '@阿丙 先说一句' })
    const initialSettled = await room.idle()
    const memberReply = initialSettled.messages.find(m => m.author.kind === 'agent' && m.author.agentId === ids.阿丙)!
    const changed = await room.patch({ replies: { mode, ...(mode === 'one' ? { agentId: ids.阿乙 } : {}) } })
    expect(changed.status).toBe(200)
    expect(((await changed.json()) as AgentRoomDetail).room.replies).toEqual({ mode, ...(mode === 'one' ? { agentId: ids.阿乙 } : {}) })
    const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { requestId: randomUUID(), prompt: '代码会话', harnessId: 'replies-acp-0' },
    })
    const carried: [string, () => Promise<Record<string, unknown>>, string[]][] = [
      ['plain text', async () => ({}), byRule],
      ['an attachment', async () => ({ attachmentIds: [(await upload('说明.txt')).id] }), byRule],
      ['a quote', async () => ({ replyToId: quoted.message.id }), byRule],
      ['a member quote', async () => ({ replyToId: memberReply.id }), ['阿丙']],
      ['a # session', async () => ({ sessionRefs: [sessionId] }), byRule],
    ]
    for (const [what, extra, unaddressedExpected] of carried) {
      for (const [text, expected] of [
        ['看一下这个', unaddressedExpected],
        ['@阿丙 看一下这个', ['阿丙']],
        ['@阿丙 @阿甲 看一下这个', ['阿丙', '阿甲']],
      ] as const) {
        const { room: after, message } = await room.post({ text, ...(await extra()) })
        expect([what, text, room.startedBy(after, message.id)]).toEqual([what, text, expected])
        const stored = (await room.idle()).messages.find(m => m.id === message.id)!
        if (what === 'an attachment') expect(stored.attachments?.map(a => a.name)).toEqual(['说明.txt'])
        if (what === 'a quote') expect(stored.replyToId).toBe(quoted.message.id)
        if (what === 'a member quote') expect(stored.replyToId).toBe(memberReply.id)
        if (what === 'a # session') expect(stored.sessionRefs).toEqual([sessionId])
      }
    }
    // An unrefreshed page that expected the room's default rule while quoting 阿丙's reply gets 409 `room-default-changed`.
    const staleExpected = await room.send({
      text: '引用回复但预期仍是旧默认',
      replyToId: memberReply.id,
      expectedResponders: [ids.阿乙!],
    })
    expect(staleExpected.status).toBe(409)
    expect(((await staleExpected.json()) as { error: string }).error).toBe('room-default-changed')
    const files = await owner.json<AgentRoomFiles>(`${room.path}/files`)
    expect(files.attachments).toHaveLength(3)
    expect((await room.read()).messages.every(m => m.status !== 'cancelled' && m.status !== 'failed')).toBe(true)
  })

  it('starts with the first selected member, follows the setting, and falls back when that member leaves', SLOW, async () => {
    const { host, ids, createRoom } = await setup({ 阿甲: [], 阿乙: [], 阿丙: [] })
    const room = await createRoom([ids.阿乙!, ids.阿甲!])
    expect((await room.read()).room.replies).toEqual({ mode: 'one', agentId: ids.阿乙 })

    expect((await room.patch({ replies: { mode: 'one', agentId: ids.阿丙 } })).status).toBe(404)
    expect((await room.patch({ replies: { mode: 'all', agentId: ids.阿甲 } })).status).toBe(400)
    expect((await room.patch({ replies: { mode: 'one', agentId: ids.阿丙 }, addMemberId: ids.阿丙 })).status).toBe(200)
    expect((await room.read()).room.replies).toEqual({ mode: 'one', agentId: ids.阿丙 })
    const first = await room.post({ text: '谁在' })
    expect(room.startedBy(first.room, first.message.id)).toEqual(['阿丙'])
    await room.idle()

    expect((await room.patch({ removeMemberId: ids.阿丙 })).status).toBe(200)
    expect((await room.read()).room.replies).toEqual({ mode: 'one', agentId: ids.阿乙 })
    const second = await room.post({ text: '谁在' })
    expect(room.startedBy(second.room, second.message.id)).toEqual(['阿乙'])
    await room.idle()
    const audit = await readFile(join(host.dataDir, 'audit', 'audit.jsonl'), 'utf8')
    const changes = audit
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as { action: string; detail: Record<string, unknown> })
      .filter(entry => entry.action === 'agent.room.changed')
    expect(changes.map(entry => entry.detail.operation)).toEqual(['create', 'member-add', 'member-remove'])
  })

  it('answers with the first member in a room stored before the setting, not with whoever spoke last', SLOW, async () => {
    const roomId = newRoomId()
    const at = '2026-12-20T00:00:00.000Z'
    const { ids, bindRoom } = await setup(
      { 阿甲: [], 阿乙: [] },
      {
        seed: async ({ dataDir }) => {
          await mkdir(join(dataDir, 'agents', 'rooms'), { recursive: true, mode: 0o700 })
          await writeFile(
            join(dataDir, 'agents', 'rooms', `${roomId}.json`),
            JSON.stringify({
              version: 1,
              id: roomId,
              title: '旧聊天室',
              members: [{ agentId: 'general', addedAt: at }],
              autoRelay: true,
              relayLimit: 6,
              consecutiveBotTurns: 0,
              messages: [],
              receipts: [],
              revision: 1,
              createdAt: at,
              updatedAt: at,
            }),
          )
        },
      },
    )
    const room = bindRoom(roomId)
    // Put a member with a working engine first without ever writing the setting.
    expect((await room.patch({ addMemberId: ids.阿甲 })).status).toBe(200)
    expect((await room.patch({ removeMemberId: 'general' })).status).toBe(200)
    expect((await room.read()).room.replies).toEqual({ mode: 'one', agentId: ids.阿甲 })
    await room.post({ text: '@阿乙 先说一句' })
    await room.idle()
    const next = await room.post({ text: '接着看' })
    expect(room.startedBy(next.room, next.message.id)).toEqual(['阿甲'])
    await room.idle()
  })

  it('refuses a post that would not do what its sender was shown, and stores nothing', SLOW, async () => {
    const { ids, createRoom } = await setup({ 阿甲: [], 阿乙: [], 阿丙: [] })
    const room = await createRoom([ids.阿甲!, ids.阿乙!])
    const conflict = { text: '看一下', expectedResponders: [ids.阿甲], targetAgentId: ids.阿甲 }
    expect((await room.send(conflict)).status).toBe(400)
    for (const [text, expectedResponders, error] of [
      ['看一下', [], 'room-default-changed'],
      ['看一下', [ids.阿乙], 'room-default-changed'],
      ['看一下', [ids.阿甲, ids.阿乙], 'room-default-changed'],
      // The page did not know whom the message `@`s, so the room's rule is not what differs.
      ['@阿甲 看一下', [ids.阿甲], 'room-address-unknown'],
      ['@阿丙 看一下', [ids.阿甲], 'room-address-unknown'],
      ['@没有这位 看一下', [ids.阿甲], 'room-address-unknown'],
    ] as const) {
      const refused = await room.send({ text, expectedResponders })
      expect([text, refused.status, ((await refused.json()) as { error: string }).error]).toEqual([text, 409, error])
    }
    expect((await room.read()).messages).toEqual([])

    const requestId = randomUUID()
    const sent = await room.post({ requestId, text: '看一下', expectedResponders: [ids.阿甲] })
    expect(room.startedBy(sent.room, sent.message.id)).toEqual(['阿甲'])
    // A retry of the accepted request returns it, also after the rule changed.
    await room.idle()
    expect((await room.patch({ replies: { mode: 'mentions' } })).status).toBe(200)
    const again = await room.send({ requestId, text: '看一下', expectedResponders: [ids.阿甲] })
    expect(again.status).toBe(200)
    expect(((await again.json()) as Posted).message.id).toBe(sent.message.id)
    const noted = await room.post({ text: '记一笔', expectedResponders: [] })
    expect(room.startedBy(noted.room, noted.message.id)).toEqual([])
  })
})

describe('direct room mentions', () => {
  it('starts every named member once, even when the first fails and auto-relay is paused', SLOW, async () => {
    const { ids, createRoom, open } = await setup({
      管理员: [],
      '专业 Reviewer': [{ error: 'workspace routing discovery failed' }],
      专业架构师: [{ text: '请 @管理员 核对。', until: 'release' }],
      专业评分王: ['评分完成。'],
    })
    const audience = Object.values(ids)
    const room = await createRoom(audience, { autoRelay: false })
    const text = '@专业 Reviewer 先看，然后交给 @专业架构师 @专业评分王 评审，最后由 @专业 Reviewer 汇总'
    const body = { requestId: randomUUID(), text, expectedMentions: { workspaceId: null, audience, responders: audience.slice(1) } }
    const { message } = await room.post(body)
    expect(message.plan).toBeUndefined()
    try {
      const current = await room.until(
        d =>
          d.messages.some(m => m.status === 'failed')
          && d.messages.some(m => m.text === '评分完成。' && m.status === 'completed')
          && d.messages.some(m => m.author.kind === 'agent' && m.author.agentId === ids.专业架构师 && m.status === 'running'),
      )
      expect(room.startedBy(current, message.id)).toEqual(['专业 Reviewer', '专业架构师', '专业评分王'])
      expect(current.messages.filter(m => m.triggerMessageId === message.id).map(m => m.status)).toEqual(['failed', 'running', 'completed'])
      expect((await room.send(body)).status).toBe(200)
      expect((await room.send({ ...body, expectedMentions: { ...body.expectedMentions, responders: audience } })).status).toBe(409)
    } finally {
      await open('release')
    }
    const done = await room.idle()
    expect(done.messages.filter(m => m.author.kind === 'agent')).toHaveLength(3)
    expect(done.room.autoRelay).toBe(false)
  })

  it('starts free addressees and keeps each direct post for the busy member, even on resubmission', SLOW, async () => {
    const { ids, createRoom, open } = await setup({
      阿甲: [{ text: '先前的事完成。', until: 'first' }, '甲看了第一条。', '甲收到补充。', '甲看了第二条。'],
      阿乙: ['乙看了第一条。', '乙看了第二条。'],
    })
    const audience = Object.values(ids)
    const room = await createRoom(audience, { autoRelay: false })
    const expectedMentions = { audience, workspaceId: null, responders: audience }
    const original = await room.post({ text: '@阿甲 做一件久的事。' })
    await room.running('阿甲')
    const text = '@阿甲 @阿乙 看第一条。'
    // Single-recipient previews and explicit plans still require the original busy-member flow.
    expect((await room.send({ text: '@阿甲 等一下。', expectedMentions: { ...expectedMentions, responders: [ids.阿甲] } })).status).toBe(
      409,
    )
    expect((await room.send({ text, plan: { mode: 'parallel', ...expectedMentions } })).status).toBe(409)
    const request = { requestId: randomUUID(), text, expectedMentions }
    const first = await room.post(request)
    expect(first.message.plan).toBeUndefined()
    expect(room.startedBy(first.room, first.message.id)).toEqual(['阿乙'])
    expect((await room.send(request)).status).toBe(200)
    await room.until(d => d.messages.some(m => m.text === '乙看了第一条。'))
    const aside = await room.post({ text: '补充一件事。' })
    const second = await room.post({ text: '@阿甲 @阿乙 看第二条。', expectedMentions })
    try {
      const waiting = await room.until(d => d.messages.some(m => m.text === '乙看了第二条。'))
      expect(waiting.messages.find(m => m.triggerMessageId === original.message.id)?.status).toBe('running')
      expect(waiting.room.waiting).toEqual([first, aside, second].map(p => ({ agentId: ids.阿甲, messageId: p.message.id })))
    } finally {
      await open('first')
    }
    const done = await room.until(d => d.messages.some(m => m.text === '甲看了第二条。') && room.settled(d))
    expect(done.room.waiting).toBeUndefined()
    expect(done.messages.some(m => m.status === 'cancelled')).toBe(false)
    expect(room.startedBy(done, first.message.id)).toEqual(['阿乙', '阿甲'])
    expect(room.startedBy(done, aside.message.id)).toEqual(['阿甲'])
    expect(room.startedBy(done, second.message.id)).toEqual(['阿乙', '阿甲'])
    expect((await room.send(request)).status).toBe(200)
    expect((await room.read()).messages).toHaveLength(done.messages.length)
  })

  it.each(['waiting', 'dispatching'])('rejects a changed audience while a direct recipient is %s', SLOW, async phase => {
    const { ids, createRoom, open } = await setup({
      阿甲: [{ text: '上轮完成。', until: 'busy' }, '不能发。'],
      阿乙: ['已完成。'],
      阿丙: [],
    })
    const audience = [ids.阿甲!, ids.阿乙!]
    const room = await createRoom(audience)
    await room.post({ text: '@阿甲 做一件久的事。' })
    const busy = await room.running('阿甲')
    const sessionId = busy.members.find(m => m.agentId === ids.阿甲)!.sessionId!
    const expectedMentions = { audience, workspaceId: null, responders: audience }
    const { message } = await room.post({ text: '@阿甲 @阿乙 核对材料。', expectedMentions })
    await room.until(d => d.messages.some(m => m.text === '已完成。'))
    let changed: number | undefined
    const changeAudience = async () => {
      changed = (await room.patch({ addMemberId: ids.阿丙 })).status
    }
    if (phase === 'waiting') await changeAudience()
    const prompt = HarnessHub.prototype.prompt
    const gate = vi.spyOn(HarnessHub.prototype, 'prompt').mockImplementation(async function (
      this: HarnessHub,
      ...args: Parameters<typeof prompt>
    ) {
      if (!changed && args[0] === sessionId) await changeAudience()
      return prompt.apply(this, args)
    })
    try {
      await open('busy')
      const done = await room.until(d => d.messages.some(m => m.text.includes('聊天室的项目或成员已变化')))
      expect(changed).toBe(200)
      expect(done.room.waiting).toBeUndefined()
      expect(done.messages.some(m => m.text === '不能发。')).toBe(false)
      const delayed = done.messages.find(
        m => m.triggerMessageId === message.id && m.author.kind === 'agent' && m.author.agentId === ids.阿甲,
      )
      if (phase === 'waiting') expect(delayed).toBeUndefined()
      else expect(delayed?.status).toBe('failed')
    } finally {
      gate.mockRestore()
    }
  })

  it('rejects stale or conflicting mention previews before any member starts', SLOW, async () => {
    const { ids, createRoom } = await setup({ 阿甲: [], 阿乙: [] })
    const audience = [ids.阿甲!, ids.阿乙!]
    const room = await createRoom(audience)
    const text = '@阿甲 @阿乙 看看'
    const expectedMentions = { audience, workspaceId: null, responders: audience }
    for (const stale of [{ audience: audience.slice(1) }, { workspaceId: 'other' }, { responders: audience.slice(1) }]) {
      expect((await room.send({ text, expectedMentions: { ...expectedMentions, ...stale } })).status).toBe(409)
    }
    expect((await room.send({ text, expectedMentions, targetAgentId: ids.阿甲 })).status).toBe(400)
    expect((await room.send({ text, expectedMentions, plan: { ...expectedMentions, mode: 'parallel' } })).status).toBe(400)
    expect((await room.read()).messages.some(m => m.author.kind !== 'system')).toBe(false)
  })
})

describe('answering a room question', () => {
  it('closes just the quoted question once and lets its author ask a room member for help', SLOW, async () => {
    const { ids, createRoom, owner } = await setup({
      阿甲: ['已核对。'],
      阿乙: ['@你 采用哪一版？', '按照第二版处理，@阿甲 请复核。'],
    })
    const audience = [ids.阿甲!, ids.阿乙!]
    const room = await createRoom(audience)
    expect((await owner.json<AppSnapshot>('snapshot')).catalog?.features?.roomQuestionReplies).toBe(true)
    await room.post({ text: '@阿乙 请提问。' })
    const original = await room.idle()
    const replyToId = original.messages.find(m => m.author.kind === 'agent' && m.author.agentId === ids.阿乙)!.id
    const plan = { mode: 'answer', audience, workspaceId: null, responders: [ids.阿乙!] }
    const request = { requestId: randomUUID(), text: '按第二版继续。', replyToId, plan }
    for (const invalid of [
      { replyToId: undefined },
      { replyToId: original.messages[0]!.id },
      { plan: { ...plan, responders: [ids.阿甲] } },
      { plan: { ...plan, workspaceId: 'wrong' } },
      { text: '@没有这位 继续。' },
      { text: '@阿甲 继续。' },
    ]) {
      expect((await room.send({ ...request, ...invalid })).status).toBe(409)
    }
    expect((await room.send({ ...request, plan: { ...plan, responders: [] } })).status).toBe(400)
    expect((await room.send({ ...request, interruptMessageIds: [] })).status).toBe(400)
    expect((await room.read()).messages).toEqual(original.messages)
    const results = await Promise.all([room.send(request), room.send(request)])
    expect(results.every(r => r.ok)).toBe(true)
    const { message, room: posted } = (await results[0]!.json()) as Posted
    expect(message).toMatchObject({ replyToId, plan })
    expect(posted.room.decision).toBeUndefined()
    expect(room.startedBy(posted, message.id)).toEqual(['阿乙'])
    const end = await room.until(d => d.messages.some(m => m.text === '已核对。') && room.settled(d))
    expect(end.messages.filter(m => m.plan?.mode === 'answer')).toHaveLength(1)
    const follow = end.messages.find(m => m.triggerMessageId === message.id)!
    expect(room.startedBy(end, follow.id)).toEqual(['阿甲'])
    const bPrompts = await room.prompts('阿乙')
    expect(bPrompts.some(p => p.text.includes(request.text))).toBe(true)
    expect(bPrompts.at(-1)?.text).toContain('已核对。')
    expect((await room.send(request)).status).toBe(200)
    expect((await room.send({ ...request, requestId: randomUUID() })).status).toBe(409)
    expect((await room.send({ ...request, text: '修改已发出的答案' })).status).toBe(409)
    const receipt = { kind: 'post', requestId: request.requestId, roomId: room.roomId, mode: 'answer', replyToId }
    expect(await owner.json('agent-context/receipt', { method: 'POST', body: receipt })).toMatchObject({ recorded: true })
    expect(await owner.json('agent-context/receipt', { method: 'POST', body: { ...receipt, mode: 'decision' } })).toMatchObject({
      recorded: false,
    })
    expect((await room.read()).messages).toHaveLength(end.messages.length)
  })

  it('uses the explicit mentions for an answer, preserves a parallel reply and rejects retired ignore-question', SLOW, async () => {
    const { ids, owner, createRoom } = await setup({ 阿甲: ['@你 用哪版？'], 阿乙: ['@你 先上线吗？', '已处理。'], 阿丙: ['已核对。'] })
    const audience = [ids.阿甲!, ids.阿乙!, ids.阿丙!]
    const room = await createRoom(audience, { autoRelay: false })
    await room.post({ text: '@阿甲 @阿乙 请提问。' })
    const questions = await room.idle()
    expect(questions.room.decision).toBeUndefined()
    const first = questions.messages.find(m => m.text.includes('用哪版'))!
    const plan = { mode: 'answer', audience, workspaceId: null, responders: [ids.阿乙!, ids.阿丙!] }
    const answer = { replyToId: first.id, text: '选第二版，@阿乙 写完后交给 @阿丙，@阿乙 最后汇总。', plan }
    const { message, room: posted } = await room.post(answer)
    expect(room.startedBy(posted, message.id)).toEqual(['阿乙', '阿丙'])
    const remaining = await room.idle()
    const second = remaining.messages.find(m => m.text.includes('先上线吗'))!
    const ignoreRes = await owner.request(`${room.path}/control`, {
      method: 'POST',
      body: { requestId: randomUUID(), action: 'ignore-question', messageId: second.id, baseRevision: remaining.room.revision },
    })
    expect(ignoreRes.status).toBe(409)
    // Already-answered `first` cannot be answered a second time with a distinct request.
    expect((await room.send({ ...answer, replyToId: first.id })).status).toBe(409)
    expect((await room.read()).messages).toEqual(remaining.messages)
  })

  it('allows exactly one selected namesake, checks every distinct address and retries only the failed recipient', SLOW, async () => {
    const { ids, createRoom, owner } = await setup({
      阿甲: ['@你 用哪版？', '收到。'],
      Reviewer: [],
      reviewer: [{ error: 'retry me' }, '已复核。'],
      'Reviewer 前端': [],
    })
    const audience = [ids.阿甲!, ids.Reviewer!, ids.reviewer!]
    const room = await createRoom(audience, { autoRelay: false })
    await room.post({ text: '@阿甲 请提问。' })
    const replyToId = (await room.idle()).messages.find(m => m.author.kind === 'agent' && m.author.agentId === ids.阿甲)!.id
    const plan = { mode: 'answer', audience, workspaceId: null, responders: [ids.reviewer!, ids.阿甲!] }
    const answer = { text: '按第二版，@Reviewer 请确认。@阿甲 继续。@Reviewer 核对。', replyToId, plan }
    for (const responders of [[ids.阿甲], [ids.reviewer], [...plan.responders].reverse(), [...plan.responders, ids.Reviewer]]) {
      expect((await room.send({ ...answer, plan: { ...plan, responders } })).status).toBe(409)
    }
    expect((await room.send({ ...answer, text: '@Reviewer 前端 与 @阿甲 确认。' })).status).toBe(409)
    expect((await room.read()).room.decision).toBeUndefined()
    const { message } = await room.post(answer)
    const failed = await room.idle()
    expect(message.mentions).toEqual(plan.responders)
    expect(room.startedBy(failed, message.id)).toEqual(['reviewer', '阿甲'])
    const first = failed.messages.find(m => m.triggerMessageId === message.id && m.status === 'failed')!
    const retry = { action: 'retry', messageId: first.id }
    const other = await owner.request(room.path + '/control', {
      method: 'POST',
      body: { ...retry, requestId: randomUUID(), agentId: ids.Reviewer },
    })
    expect(other.status).toBe(409)
    await room.control(retry)
    const done = await room.idle()
    expect(room.startedBy(done, message.id)).toEqual(['reviewer', '阿甲', 'reviewer'])
    expect(done.room.memberIds).toEqual(audience)
    expect((await room.prompts('reviewer')).at(-1)?.text).toContain('引用自 [阿甲]')
  })

  it('checks the reviewed audience again before a queued answer runs', SLOW, async () => {
    const { ids, createRoom, open } = await setup({
      阿甲: ['@你 开始吗？', { text: '完成。', until: 'busy' }],
      阿乙: [],
    })
    const audience = [ids.阿甲!]
    const room = await createRoom(audience)
    await room.post({ text: '请提问。' })
    const replyToId = (await room.idle()).messages.find(m => m.author.kind === 'agent' && m.author.agentId === ids.阿甲)!.id
    await room.post({ text: '@阿甲 处理其他事。' })
    await room.running('阿甲')
    const plan = { mode: 'answer', audience, workspaceId: null, responders: audience }
    const { message } = await room.post({ text: '开始。', replyToId, plan })
    try {
      expect((await room.patch({ addMemberId: ids.阿乙 })).ok).toBe(true)
    } finally {
      await open('busy')
    }
    const end = await room.until(d => system(d).some(line => line.includes('聊天室的项目或成员已变化')))
    expect(room.startedBy(end, message.id)).toEqual([])
    expect(end.room.waiting).toBeUndefined()
  })

  it('continues parallel handoffs under one limit without changing their triggers', SLOW, async () => {
    const { ids, createRoom, open } = await setup({
      阿甲: ['@你 开始吗？', '@阿乙 复核第一条。', '[[LATCH_NO_REPLY]]'],
      阿乙: [{ text: '我先做完手头的事。', until: 'busy' }, '已顺便核对第二条。', '已复核第一条。'],
      阿丙: [{ text: '@阿丁 @阿戊 复核第二条。', until: 'second' }, '@阿乙 顺便核对第二条。', '[[LATCH_NO_REPLY]]'],
      阿丁: ['已核对第二条。'],
      阿戊: ['第二条无误。'],
    })
    const audience = Object.values(ids)
    const room = await createRoom(audience, { relayLimit: 1 })
    await room.post({ text: '请提问。' })
    const replyToId = (await room.idle()).messages.find(m => m.author.kind === 'agent' && m.author.agentId === ids.阿甲)!.id
    await room.post({ text: '@阿乙 先做手头的事。' })
    await room.running('阿乙')
    await room.post({ text: '@阿丙 处理第二条。' })
    await room.running('阿丙')
    const plan = { mode: 'answer', audience, workspaceId: null, responders: [ids.阿甲!] }
    await room.post({ text: '@阿甲 可以开始。', replyToId, plan })
    await room.until(d => d.room.waiting?.some(m => m.fromAgentId === ids.阿甲) ?? false)
    await open('second')
    const held = await room.until(
      d =>
        d.room.pausedReason === 'relay-limit'
        && d.messages.some(m => m.text === '已核对第二条。')
        && d.messages.some(m => m.text === '第二条无误。'),
    )
    const first = held.messages.find(m => m.text.includes('复核第一条。'))!
    const second = held.messages.find(m => m.text.includes('复核第二条。'))!
    expect(room.startedBy(held, second.id)).toEqual(['阿丁', '阿戊'])
    await open('busy')
    await room.idle()
    await room.control({ action: 'continue-limit' })
    const partial = await room.idle()
    expect(partial.room.pausedReason).toBe('relay-limit')
    expect(room.startedBy(partial, first.id)).toEqual([])
    await room.control({ action: 'continue-limit' })
    const done = await room.idle()
    expect(room.startedBy(done, first.id)).toEqual(['阿乙'])
    expect(done.room.consecutiveBotTurns).toBe(1)
    expect(done.room.pausedReason).toBeUndefined()
  })

  it('keeps a busy answer and its excerpt limit separate from ordinary waiting messages', SLOW, async () => {
    const { ids, createRoom, open } = await setup({
      阿甲: ['@你 用哪版？', { text: '前一轮完成。', until: 'busy' }, '第二版已选定，@阿乙 请复核。', '补充已收到。'],
      阿乙: ['复核完成。'],
    })
    const audience = [ids.阿甲!, ids.阿乙!]
    const room = await createRoom(audience)
    const scope = { audience, workspaceId: null, responders: [ids.阿甲!] }
    await room.post({ text: '只看这段摘录。', plan: { ...scope, mode: 'single', excerptOnly: true } })
    const replyToId = (await room.idle()).messages.find(m => m.author.kind === 'agent' && m.author.agentId === ids.阿甲)!.id
    const busy = await room.post({ text: '@阿甲 正在做别的事。' })
    await room.running('阿甲')
    const first = await room.post({ text: '选第二版。', replyToId, plan: { ...scope, mode: 'answer' } })
    const next = await room.post({ text: '补充其他内容。' })
    try {
      expect(next.room.room.decision).toBeUndefined()
      expect(next.room.room.waiting).toEqual([
        { agentId: ids.阿甲, messageId: first.message.id },
        { agentId: ids.阿甲, messageId: next.message.id },
      ])
      expect(next.room.messages.find(m => m.triggerMessageId === busy.message.id)?.status).toBe('running')
    } finally {
      await open('busy')
    }
    const done = await room.until(d => d.messages.some(m => m.text === '补充已收到。') && room.settled(d))
    expect(room.startedBy(done, first.message.id)).toEqual(['阿甲'])
    expect(room.startedBy(done, next.message.id)).toEqual(['阿甲'])
    expect(done.room.waiting).toBeUndefined()
    const prompts = await room.prompts('阿甲')
    expect(prompts.at(-2)?.text).toContain('这是一次摘录评审')
    expect(prompts.at(-2)?.text).toContain('引用自 [阿甲]')
    expect(prompts.at(-1)?.text).not.toContain('这是一次摘录评审')
    // A newer message supersedes the answer's handoff.
    expect(done.messages.some(m => m.author.kind === 'agent' && m.author.agentId === ids.阿乙)).toBe(false)
  })
})

describe('a default responder that is still answering', () => {
  it('is never interrupted: it takes the waiting messages and their files up when it is done', SLOW, async () => {
    const { ids, owner, createRoom, upload, open } = await setup({
      阿甲: [{ text: '第一轮看完了。', until: 'first' }, '合在一起回应。'],
      阿乙: [],
    })
    const room = await createRoom([ids.阿甲!, ids.阿乙!])
    const long = await room.post({ text: '先做一件久的' })
    await room.running('阿甲')

    // The iPhone sends a picture and its question as two messages, with neither a plan nor `postOnly`.
    const file = await room.post({ text: '', attachmentIds: [(await upload('截图.txt')).id] })
    const question = await room.post({ text: '这张图哪里不对？' })
    const both = await room.read()
    expect(room.startedBy(both, file.message.id)).toEqual([])
    expect(room.startedBy(both, question.message.id)).toEqual([])
    expect(both.messages.find(m => m.triggerMessageId === long.message.id)?.status).toBe('running')
    expect(both.room.waiting).toEqual([{ agentId: ids.阿甲, messageId: question.message.id }])
    const summary = (await owner.json<AppSnapshot>('snapshot')).agentRooms?.find(r => r.id === room.roomId)
    expect(summary?.waiting).toEqual(both.room.waiting)

    // Someone else can be asked meanwhile, and the promised answer still comes.
    const aside = await room.post({ text: '@阿乙 你先看日志' })
    expect(room.startedBy(aside.room, aside.message.id)).toEqual(['阿乙'])
    expect((await room.read()).room.waiting).toEqual(both.room.waiting)

    await open('first')
    const done = await room.until(d => room.startedBy(d, question.message.id).length > 0 && room.settled(d))
    expect(done.room.waiting).toBeUndefined()
    expect(done.messages.find(m => m.triggerMessageId === long.message.id)).toMatchObject({ status: 'completed', text: '第一轮看完了。' })
    expect(room.startedBy(done, question.message.id)).toEqual(['阿甲'])
    expect(room.startedBy(done, file.message.id)).toEqual([])
    expect(done.messages.find(m => m.triggerMessageId === question.message.id)?.relayDepth).toBeUndefined()
    const last = (await room.prompts('阿甲')).at(-1)!
    expect(last.text).toContain('用户的最新消息（全文）')
    expect(last.text).toContain('这张图哪里不对？')
    expect(last.attachments?.map(a => a.name)).toEqual(['截图.txt'])
  })

  it('answers after a turn that failed, and while relays are held', SLOW, async () => {
    const { ids, createRoom, open } = await setup({ 阿甲: [{ error: 'upstream temporary failure', until: 'first' }, '现在回应。'] })
    const room = await createRoom([ids.阿甲!])
    await room.post({ text: '先做一件久的' })
    await room.running('阿甲')
    const next = await room.post({ text: '再看这个' })
    expect((await room.control({ action: 'pause' })).room.autoRelay).toBe(false)
    await open('first')
    const done = await room.until(d => d.messages.some(m => m.triggerMessageId === next.message.id && m.status === 'completed'))
    expect(done.room).toMatchObject({ autoRelay: false })
    expect(done.room.waiting).toBeUndefined()
  })

  it('lets the free members start at once when everyone answers', SLOW, async () => {
    const { ids, createRoom, open } = await setup({ 阿甲: [{ text: '久的做完了。', until: 'first' }], 阿乙: [], 阿丙: [] })
    const room = await createRoom([ids.阿甲!, ids.阿乙!, ids.阿丙!], { replies: { mode: 'all' } })
    await room.post({ text: '@阿甲 先做一件久的' })
    await room.running('阿甲')
    const { room: after, message } = await room.post({ text: '大家看看' })
    expect(room.startedBy(after, message.id)).toEqual(['阿乙', '阿丙'])
    expect(after.room.waiting).toEqual([{ agentId: ids.阿甲, messageId: message.id }])
    await open('first')
    const done = await room.until(d => room.startedBy(d, message.id).length === 3 && room.settled(d))
    expect(done.messages.some(m => m.status === 'cancelled')).toBe(false)
  })

  it('also waits for a note the person sent straight to that member', SLOW, async () => {
    const { owner, ids, createRoom, open } = await setup({ 阿甲: ['在。', { text: '补充处理完了。', until: 'note' }, '轮到这条了。'] })
    const room = await createRoom([ids.阿甲!])
    await room.post({ text: '在吗' })
    const { sessionId } = (await room.idle()).members[0]!
    await owner.json(`${room.path}/steer`, { method: 'POST', body: { requestId: randomUUID(), sessionId, text: '单独处理一下' } })
    await waitFor(async () => ((await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status === 'running' ? true : undefined))
    const { room: after, message } = await room.post({ text: '看这条' })
    expect(room.startedBy(after, message.id)).toEqual([])
    expect(after.room.waiting).toHaveLength(1)
    await open('note')
    const done = await room.until(d => d.messages.some(m => m.triggerMessageId === message.id && m.status === 'completed'))
    expect(done.messages.at(-1)?.text).toBe('轮到这条了。')
    expect((await room.prompts('阿甲')).map(m => m.text)).toContain('单独处理一下')
  })

  it('looks at a busy session once for events that come close together, and answers as soon as it is free', SLOW, async () => {
    const subscribed = vi.spyOn(HarnessHub.prototype, 'subscribe')
    const { owner, ids, createRoom, open } = await setup({ 阿甲: ['在。', { text: '补充处理完了。', until: 'note' }, '轮到这条了。'] })
    const hub = subscribed.mock.contexts[0] as HarnessHub
    const room = await createRoom([ids.阿甲!])
    await room.post({ text: '在吗' })
    const sessionId = (await room.idle()).members[0]!.sessionId!
    await owner.json(`${room.path}/steer`, { method: 'POST', body: { requestId: randomUUID(), sessionId, text: '单独处理一下' } })
    await waitFor(async () => ((await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status === 'running' ? true : undefined))
    const { message } = await room.post({ text: '看这条' })
    // A real session update can start the coalescing window just before we observe the burst.
    const emit = Reflect.get(hub, 'emit') as (id: string) => void
    emit.call(hub, sessionId)
    const looks = [vi.spyOn(hub, 'fastListedTask'), vi.spyOn(hub, 'detailSummary')]
    const looked = () => looks.flatMap(spy => spy.mock.calls).filter(([id]) => id === sessionId).length
    // What a streaming turn does: one event a chunk.
    for (let chunk = 0; chunk < 200; chunk++) {
      emit.call(hub, sessionId)
      if (chunk % 20 === 0) await new Promise(resolve => setTimeout(resolve, 5))
    }
    // The trailing look can run after the last chunk has arrived.
    await expect.poll(looked).toBeGreaterThan(0)
    expect(looked()).toBeLessThan(10)
    expect((await room.read()).room.waiting).toHaveLength(1)
    await open('note')
    const done = await room.until(d => d.messages.some(m => m.triggerMessageId === message.id && m.status === 'completed'))
    expect(done.messages.at(-1)?.text).toBe('轮到这条了。')
    expect(done.messages.filter(m => m.triggerMessageId === message.id)).toHaveLength(1)
  })

  it('is answered by one turn when its member is asked to try again', SLOW, async () => {
    for (const named of [false, true]) {
      const { ids, createRoom, upload, open } = await setup({ 阿甲: [{ error: '服务出错。' }, { text: '说到一半。', until: 'stopped' }] })
      const room = await createRoom([ids.阿甲!])
      const first = await room.post({ text: '先看第一件' })
      const failed = (await room.until(d => d.messages.some(m => m.status === 'failed'))).messages.find(m => m.status === 'failed')!
      await room.post({ text: '再做一件久的' })
      await room.running('阿甲')
      const file = await room.post({ text: '', attachmentIds: [(await upload('截图.txt')).id] })
      const question = await room.post({ text: '这张图哪里不对？' })
      const waiting = [{ agentId: ids.阿甲, messageId: question.message.id }]
      expect(question.room.room.waiting).toEqual(waiting)
      const asked = room.control({ action: 'retry', agentId: ids.阿甲, ...(named ? { messageId: failed.id } : {}) })
      // The fake engine turns to the next prompt only once the turn it was told to stop has run out. A retry may also
      // wait for that turn before it answers, so the gate opens once the stop has had time to reach the engine.
      const settledFirst = await Promise.race([asked.then(() => true), new Promise<false>(r => setTimeout(() => r(false), 1_000))])
      if (!settledFirst) await open('stopped')
      const retried = await asked
      // Naming no message asks for the newest one: the turn that starts now answers what waited. Naming an earlier one
      // repeats that alone, so what waits keeps its own turn; dropping it would leave it unanswered.
      expect(retried.room.waiting).toEqual(named ? waiting : undefined)
      await open('stopped')
      const done = await room.idle()
      expect(room.startedBy(done, first.message.id)).toHaveLength(named ? 2 : 1)
      expect(room.startedBy(done, file.message.id)).toEqual([])
      expect(room.startedBy(done, question.message.id)).toEqual(['阿甲'])
      const withFile = (await room.prompts('阿甲')).filter(m => m.attachments?.length)
      expect(withFile.map(m => m.attachments!.map(a => a.name))).toEqual([['截图.txt']])
      expect(withFile[0]!.text).toContain('这张图哪里不对？')
    }
  })

  it('says so when a stop leaves the waiting message unanswered', SLOW, async () => {
    const { ids, createRoom } = await setup({ 阿甲: [{ text: '不会说完。', until: 'never' }] })
    const room = await createRoom([ids.阿甲!])
    await room.post({ text: '先做一件久的' })
    await room.running('阿甲')
    const next = await room.post({ text: '再看这个' })
    const stopped = await room.control({ action: 'stop', agentId: ids.阿甲 })
    expect(stopped.room.waiting).toBeUndefined()
    expect(system(stopped)).toEqual(['阿甲 已停止，没有回应你刚才的消息。需要的话直接 @ 阿甲。'])
    await new Promise(resolve => setTimeout(resolve, 400))
    expect(room.startedBy(await room.read(), next.message.id)).toEqual([])
  })
})

describe('a message whose device lost access while it waited', () => {
  it('starts nobody and says so', SLOW, async () => {
    const { host, owner, ids, createRoom, open } = await setup({ 阿甲: [{ text: '第一轮看完了。', until: 'first' }] })
    const room = await createRoom([ids.阿甲!])
    const other = await host.enroll({ listener: 'loopback-tcp', scopes: ['view', 'run'], dataScope: 'all', name: 'Leaving device' })
    await room.post({ text: '先做一件久的' })
    await room.running('阿甲')
    const sent = await other.json<Posted>(`${room.path}/messages`, { method: 'POST', body: { requestId: randomUUID(), text: '再看这个' } })
    const leaving = host.host.security.devices.list().find(device => device.name === 'Leaving device')!
    expect((await owner.request(`devices/${leaving.id}`, { method: 'DELETE' })).ok).toBe(true)
    await open('first')
    const done = await room.until(d => system(d).length > 0)
    expect(system(done)[0]).toMatch(/^阿甲 没能回应你的消息：/u)
    expect(done.room.waiting).toBeUndefined()
    expect(room.startedBy(await room.idle(), sent.message.id)).toEqual([])
  })
})

describe('a relay that waits for a busy member', () => {
  const gated = {
    阿甲: ['方案写好了，@阿乙 请复核。', '[[LATCH_NO_REPLY]]'],
    阿乙: [{ text: '日志看完了。', until: 'log' }, '复核通过。'],
  }

  it('is shown while it waits and delivered once', SLOW, async () => {
    // A self-mention must not wake the member with the shorter name.
    const { ids, createRoom, open } = await setup({
      ...gated,
      阿甲: ['我是 @阿甲，方案写好了，@阿乙 请复核。', '[[LATCH_NO_REPLY]]'],
      阿: [],
    })
    const audience = [ids.阿甲!, ids.阿乙!, ids.阿!]
    const room = await createRoom(audience)
    await room.post({ text: '@阿乙 先看日志' })
    await room.running('阿乙')
    await room.post({ text: '@阿甲 写方案', expectedMentions: { audience, workspaceId: null, responders: [ids.阿甲!] } })
    const waiting = await room.until(d => Boolean(d.room.waiting))
    const from = waiting.messages.find(m => m.text.includes('方案写好了'))!
    expect(from.mentions).toEqual([ids.阿乙])
    expect(waiting.room.waiting).toEqual([{ agentId: ids.阿乙, messageId: from.id, fromAgentId: ids.阿甲 }])
    await open('log')
    const done = await room.until(d => room.startedBy(d, from.id).length > 0 && room.settled(d))
    expect(done.room.waiting).toBeUndefined()
    expect(room.startedBy(done, from.id)).toEqual(['阿乙'])
    expect(system(done)).toEqual([])
  })

  it('ends with one line in the room when the person writes something else', SLOW, async () => {
    const { ids, createRoom, open } = await setup({ ...gated, 阿甲: ['方案写好了，@阿乙 请复核。', '好的。'] })
    const room = await createRoom([ids.阿甲!, ids.阿乙!])
    await room.post({ text: '@阿乙 先看日志' })
    await room.running('阿乙')
    await room.post({ text: '@阿甲 写方案' })
    const waiting = await room.until(d => Boolean(d.room.waiting))
    const from = waiting.messages.find(m => m.text.includes('方案写好了'))!
    const { room: after } = await room.post({ text: '先停一停，换个方向' })
    expect(after.room.waiting).toBeUndefined()
    expect(system(after)).toEqual(['你发了新消息，阿乙 不再接 阿甲 的接力。需要的话直接 @ 阿乙。'])
    await open('log')
    const done = await room.idle()
    expect(room.startedBy(done, from.id)).toEqual([])
    expect(system(done)).toHaveLength(1)
  })

  it('also ends when the message is only posted', SLOW, async () => {
    const { ids, createRoom, open } = await setup(gated)
    const room = await createRoom([ids.阿甲!, ids.阿乙!], { replies: { mode: 'mentions' } })
    await room.post({ text: '@阿乙 先看日志' })
    await room.running('阿乙')
    await room.post({ text: '@阿甲 写方案' })
    await room.until(d => Boolean(d.room.waiting))
    const { room: after } = await room.post({ text: '记一笔：换个方向' })
    expect(after.room.waiting).toBeUndefined()
    expect(after.messages.at(-1)?.text).toBe('记一笔：换个方向')
    expect(system(after)).toEqual(['你发了新消息，阿乙 不再接 阿甲 的接力。需要的话直接 @ 阿乙。'])
    await open('log')
    await room.idle()
  })
})

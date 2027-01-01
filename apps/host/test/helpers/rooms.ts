import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { expect } from 'vitest'
import type { AgentRoomDetail, AgentRoomMessage, AppSnapshot, AttachmentRef, TaskDetail } from '@latch-code/protocol'
import { FAKE_ACP_AGENT } from '@latch-code/testkit'
import { startTestHost, type TestHost, type TestHostOptions } from './host.ts'

export type RoomReply = string | { text?: string; error?: string; code?: number; until?: string; run?: string }
export type RoomPosted = { room: AgentRoomDetail; message: AgentRoomMessage }
export type Rooms = Awaited<ReturnType<typeof startRooms>>
export type Room = Awaited<ReturnType<Rooms['createRoom']>>

const hosts: TestHost[] = []
const roots: string[] = []

/** Ends what `startRooms` started. For `afterEach`. */
export async function closeRooms(): Promise<void> {
  for (const host of hosts.splice(0)) await host.close()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
}

export async function waitFor<T>(read: () => Promise<T | undefined>, timeoutMs = 12_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await read()
    if (value !== undefined) return value
    await delay(60)
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`)
}

/** What the room itself says, in order. */
export const roomLines = (detail: AgentRoomDetail) => detail.messages.filter(m => m.author.kind === 'system').map(m => m.text)

/** The room as one line per message. A reply that did not finish shows how it stands instead. */
export const told = ({ nameOf }: Pick<Rooms, 'nameOf'>, detail: AgentRoomDetail) =>
  detail.messages.map(m =>
    m.author.kind === 'person'
      ? `你：${m.text}`
      : m.author.kind === 'system'
        ? m.text
        : `${nameOf(m.author.agentId)}：${m.status === 'completed' ? m.text : m.status}`,
  )
export const lineOf = (detail: AgentRoomDetail, text: string) =>
  detail.messages.find(m => m.author.kind === 'system' && m.text === text)!.id
export const replyOf = (detail: AgentRoomDetail, text: string) => detail.messages.find(m => m.author.kind === 'agent' && m.text === text)
/** Whether these answers are there. */
export const has =
  (...texts: string[]) =>
  (detail: AgentRoomDetail) =>
    texts.every(text => replyOf(detail, text)?.status === 'completed')
export const hasFailed = (detail: AgentRoomDetail) => detail.messages.some(m => m.status === 'failed')

/** What the person was told about this room, oldest first, once the Host had the time to say more. */
export async function expectNotices({ owner }: Pick<Rooms, 'owner'>, room: Room, kinds: string[]): Promise<void> {
  const notices = async () =>
    ((await owner.json<AppSnapshot>('snapshot')).notifications?.items ?? [])
      .filter(n => n.roomId === room.roomId)
      .toSorted((a, b) => a.at.localeCompare(b.at))
      .map(n => n.kind)
  await delay(200)
  await expect.poll(notices).toEqual(kinds)
}

export const LONG_JOB = '久的事做完了。'
/** Keeps a member at work on something else, until its gate opens. */
export async function busy(room: Room, name: string): Promise<void> {
  await room.post({ text: `@${name} 做一件久的事` })
  await room.running(name)
}

/**
 * A Host whose Agents each run their own fake engine, so a reply can be queued, failed, held on a gate file, or ask a
 * question first (`run: 'elicit'`). Sessions survive `restart`.
 */
export async function startRooms(replies: Record<string, readonly RoomReply[]>, options: TestHostOptions = {}) {
  const root = await mkdtemp(join(tmpdir(), 'latch-rooms-'))
  roots.push(root)
  const start = async () => {
    const host = await startTestHost({ demo: false, ...options, dataDir: join(root, 'data'), workspaceRoot: join(root, 'workspace') })
    hosts.push(host)
    return { host, owner: await host.enroll({ listener: 'unix' }) }
  }
  let at = await start()
  const gate = (name: string) => join(root, `gate-${name}`)
  const ids: Record<string, string> = {}
  const createAgent = async (name: string, body: Record<string, unknown>) => {
    const agent = await at.owner.json<{ id?: string; agent?: { id: string } }>('custom-agents', {
      method: 'POST',
      body: { requestId: randomUUID(), name, description: name, mode: 'agent', instructions: name, skills: [], ...body },
    })
    return (ids[name] = agent.id ?? agent.agent!.id)
  }
  for (const [index, [name, queued]] of Object.entries(replies).entries()) {
    const harnessId = `replies-acp-${index}`
    const queue = join(root, `${harnessId}.json`)
    // An empty queue makes the fake engine echo its prompt, whose `@` examples would relay.
    const held = queued.map(r => (typeof r === 'object' && r.until ? { ...r, until: gate(r.until) } : r))
    await writeFile(queue, JSON.stringify([...held, ...Array<string>(20).fill('好的。')]))
    const env = {
      FAKE_ACP_REPLY_QUEUE: queue,
      FAKE_ACP_STATE: join(root, `${harnessId}-state.json`),
      FAKE_ACP_CAPS: 'resume',
    }
    const harness = await at.owner.confirmed('agents', {
      method: 'POST',
      body: { id: harnessId, name: harnessId, command: process.execPath, args: [FAKE_ACP_AGENT], env },
    })
    expect(harness.status).toBe(201)
    await createAgent(name, { harnessId })
  }
  /** An Agent on another computer, which this Host only hears from through receipts. */
  const remoteAgent = (name: string) =>
    createAgent(name, { harnessId: 'standard', workComputer: { hostId: 'd'.repeat(52), agentId: `agt_${randomUUID()}` } })
  const nameOf = (id: string) => Object.keys(ids).find(name => ids[name] === id) ?? id
  const createRoom = async (memberIds: string[], extra: Record<string, unknown> = {}) => {
    const { room } = await at.owner.json<{ room: AgentRoomDetail }>('agent-rooms', {
      method: 'POST',
      body: { requestId: randomUUID(), title: '回应规则', memberIds, ...extra },
    })
    return bindRoom(room.room.id)
  }
  const bindRoom = (roomId: string) => {
    const path = `agent-rooms/${roomId}`
    const read = () => at.owner.json<AgentRoomDetail>(path)
    const send = (body: Record<string, unknown>) =>
      at.owner.request(`${path}/messages`, { method: 'POST', body: { requestId: randomUUID(), ...body } })
    const post = async (body: Record<string, unknown>) => {
      const response = await send(body)
      expect(response.status).toBe(201)
      return (await response.json()) as RoomPosted
    }
    const patch = async (body: Record<string, unknown>) =>
      at.owner.request(path, { method: 'PATCH', body: { requestId: randomUUID(), baseRevision: (await read()).room.revision, ...body } })
    const control = (body: Record<string, unknown>) =>
      at.owner.json<AgentRoomDetail>(`${path}/control`, { method: 'POST', body: { requestId: randomUUID(), ...body } })
    /** Names of the members a message started, in room order. */
    const startedBy = (detail: AgentRoomDetail, messageId: string) =>
      detail.messages.flatMap(m => (m.author.kind === 'agent' && m.triggerMessageId === messageId ? [nameOf(m.author.agentId)] : []))
    const until = async (done: (detail: AgentRoomDetail) => boolean) => {
      let last: AgentRoomDetail | undefined
      try {
        return await waitFor(async () => (done((last = await read())) ? last : undefined))
      } catch (error) {
        const said = last?.messages.map(
          m => `${m.author.kind === 'agent' ? nameOf(m.author.agentId) : m.author.kind} ${m.status ?? ''} ${m.text}`,
        )
        throw new Error(['The room never got there:', JSON.stringify(last?.room), ...(said ?? [])].join('\n'), { cause: error })
      }
    }
    const settled = (detail: AgentRoomDetail) =>
      !detail.room.activeSpeakers?.length && !detail.messages.some(m => ['sending', 'running', 'waiting-approval'].includes(m.status ?? ''))
    const idle = () => until(d => settled(d) && !d.room.waiting?.length)
    const running = (name: string) =>
      until(d => d.messages.some(m => m.author.kind === 'agent' && m.author.agentId === ids[name] && m.status === 'running'))
    const prompts = async (name: string) => {
      const sessionId = (await read()).members.find(m => m.agentId === ids[name])!.sessionId!
      return (await at.owner.json<TaskDetail>(`tasks/${sessionId}`)).messages.filter(m => m.role === 'user')
    }
    const report = async (messageId: string, body: Record<string, unknown>) => {
      const { revision } = (await read()).messages.find(m => m.id === messageId)!.remote!
      await at.owner.json(`${path}/messages/${messageId}/remote`, { method: 'PATCH', body: { baseRevision: revision, ...body } })
    }
    /** What the other computer's member said, as the desktop that sent it reports it. */
    const reportReply = async (messageId: string, replyText: string) => {
      const deviceId = `dev_${'R'.repeat(22)}`
      await report(messageId, { status: 'prepared', deviceId })
      const turn = { deviceId, mentionId: randomUUID(), sessionId: `ses-${messageId}`, messageId: `msg-${messageId}` }
      await report(messageId, { status: 'completed', ...turn, replyText })
    }
    return { roomId, path, read, send, post, patch, control, startedBy, until, settled, idle, running, prompts, report, reportReply }
  }
  const upload = async (name: string, harnessId = 'replies-acp-0') => {
    const bytes = Buffer.from(`${name}\n`, 'utf8')
    const { attachment } = await at.owner.json<{ attachment: AttachmentRef }>('attachments', {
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
  const stop = async () => {
    const running = hosts.indexOf(at.host)
    if (running < 0) return
    hosts.splice(running, 1)
    await at.host.close()
  }
  /** Starts the Host again on the same data. Rooms bound before read the new one. */
  const restart = async () => {
    await stop()
    at = await start()
    return at
  }
  return { ...at, ids, nameOf, createRoom, bindRoom, upload, open, remoteAgent, stop, restart }
}

import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentRoomDetail, WorkspaceInfo } from '@latch-code/protocol'
import { AgentRoomStore, type AgentRoomRecord } from '../src/agent-rooms.ts'
import { AttachmentStore } from '../src/attachments.ts'
import { REMOTE_WAIT_MS } from '../src/room-collaboration.ts'
import {
  busy,
  closeRooms,
  has,
  hasFailed,
  lineOf,
  LONG_JOB,
  replyOf,
  roomLines,
  startRooms,
  told,
  waitFor,
  type Room,
  type Rooms,
} from './helpers/rooms.ts'

const SLOW = { timeout: 40_000 }

afterEach(async () => {
  vi.restoreAllMocks()
  await closeRooms()
})

const mentions = { replies: { mode: 'mentions' } }
const remoteOf = (detail: AgentRoomDetail) => detail.messages.findLast(m => m.remote)
/** Members named alike in every room below: 阿甲 is asked first and hands over to 阿乙, who may still be busy. */
const handOver = async (rooms: Rooms, extra: Record<string, unknown> = {}) => {
  const room = await rooms.createRoom(Object.values(rooms.ids), { ...mentions, ...extra })
  await busy(room, '阿乙')
  await room.post({ text: '@阿甲 做首页' })
  await room.until(d => Boolean(d.room.waiting))
  return room
}
const HAND_OVER = { 阿甲: ['@阿乙 请改文案。', '甲收到。'], 阿乙: [{ text: LONG_JOB, until: 'free' }, '文案改好了。'] }

describe('a next step the person gets in the way of', () => {
  it('is named, and not offered, when they stop everybody', SLOW, async () => {
    const rooms = await startRooms({ 阿甲: ['甲的看法。'], 阿乙: [{ text: '没写完。', until: 'never' }], 阿丙: ['丙的看法。'] })
    const room = await rooms.createRoom(Object.values(rooms.ids))
    await room.post({ text: '@阿甲 @阿乙 @阿丙 一起看首页' })
    await room.until(has('甲的看法。', '丙的看法。'))
    const stopped = await room.control({ action: 'stop' })
    expect(roomLines(stopped)).toEqual(['同批成员已答完，但你停止了全部回应，没有由 阿甲 收拢结论。需要的话直接 @ 阿甲。'])
    expect(stopped.room.held).toBeUndefined()
    await room.control({ action: 'resume' })
    await delay(300)
    expect(told(rooms, await room.read())).toEqual(told(rooms, stopped))
  })

  it('ends with everything when it had stopped before, and what waited beside it is named', SLOW, async () => {
    const rooms = await startRooms({
      阿甲: ['@阿乙 @阿丙 各改一块。'],
      阿乙: [{ text: LONG_JOB, until: 'never' }],
      阿丙: ['丙改好了。'],
    })
    const room = await handOver(rooms)
    await room.until(has('丙改好了。'))
    for (const archived of [true, false]) await room.patch({ archived })
    const line = '阿甲 想交给 阿乙，聊天室已归档，还没有开始。'
    expect((await room.read()).room.held).toHaveLength(1)
    const stopped = await room.control({ action: 'stop' })
    expect(roomLines(stopped)).toEqual([line, '阿丙 已完成，但你停止了全部回应，没有交回 阿甲。需要的话直接 @ 阿甲。'])
    expect(stopped.room.held).toBeUndefined()
  })

  it('is named with what waited beside it when they switch automatic replies off', SLOW, async () => {
    const rooms = await startRooms({
      阿甲: ['@阿乙 @阿丙 各改一块。'],
      阿乙: [{ text: LONG_JOB, until: 'free' }],
      阿丙: ['丙改好了。'],
    })
    const room = await handOver(rooms)
    await room.until(has('丙改好了。'))
    expect((await room.patch({ autoRelay: false })).status).toBe(200)
    await rooms.open('free')
    const paused = await room.until(d => roomLines(d).length === 2)
    expect(roomLines(paused)).toEqual([
      '阿甲 @ 了 阿乙，但自动回应已暂停，对方没有回应。需要的话直接 @ 阿乙。',
      '阿丙 已完成，但自动回应已暂停，没有交回 阿甲。需要的话直接 @ 阿甲。',
    ])
    expect(paused.room.held).toBeUndefined()
  })

  it('goes on without a member that failed once they remove it', SLOW, async () => {
    const rooms = await startRooms({
      阿甲: ['甲的看法。', '甲收结论。'],
      阿乙: [{ error: 'boom', code: -32603 }],
      阿丙: [{ text: '丙的看法。', until: 'late' }],
    })
    const room = await rooms.createRoom(Object.values(rooms.ids))
    await room.post({ text: '@阿甲 @阿乙 @阿丙 一起看首页' })
    const failed = await room.until(d => has('甲的看法。')(d) && hasFailed(d))
    expect(failed.room.pausedReason).toBe('error')
    expect((await room.patch({ removeMemberId: rooms.ids.阿乙 })).status).toBe(200)
    await rooms.open('late')
    const done = await room.until(has('甲收结论。'))
    expect(done.room.pausedReason).toBeUndefined()
    expect(roomLines(done)).toEqual(['已将 @阿乙 移出聊天室'])
  })

  it('still has a waiting message answered once somebody else leaves', SLOW, async () => {
    const rooms = await startRooms({
      阿甲: [{ text: '甲忙完了。', until: 'first' }, '甲的看法。', '甲收结论。'],
      阿乙: ['乙的看法。'],
      阿丙: [],
    })
    const audience = Object.values(rooms.ids)
    const room = await rooms.createRoom(audience)
    await busy(room, '阿甲')
    const responders = [rooms.ids.阿甲!, rooms.ids.阿乙!]
    await room.post({ text: '@阿甲 @阿乙 一起看首页', expectedMentions: { audience, workspaceId: null, responders } })
    await room.until(has('乙的看法。'))
    expect((await room.patch({ removeMemberId: rooms.ids.阿丙 })).status).toBe(200)
    await rooms.open('first')
    const done = await room.until(has('甲收结论。'))
    expect(has('甲忙完了。', '甲的看法。')(done)).toBe(true)
    expect(roomLines(done)).toEqual(['已将 @阿丙 移出聊天室'])
  })

  it('has one line for everybody it was for, and begins with all of them', SLOW, async () => {
    const rooms = await startRooms({
      阿甲: [{ text: '甲忙完了。', until: 'first' }, '甲改好了。'],
      阿乙: [{ text: '乙忙完了。', until: 'second' }, '乙改好了。'],
      阿丙: ['@阿甲 @阿乙 各改一块。', '丙收到两份。'],
      阿丁: [{ error: 'boom', until: 'fail' }],
    })
    const room = await rooms.createRoom(Object.values(rooms.ids), mentions)
    for (const name of ['阿甲', '阿乙']) await busy(room, name)
    await room.post({ text: '@阿丙 做首页' })
    await room.until(d => d.room.waiting?.length === 2)
    await busy(room, '阿丁')
    await rooms.open('fail')
    await room.until(hasFailed)
    await rooms.open('first')
    const text = '阿丙 想交给 阿甲、阿乙，有成员没有完成，还没有开始。'
    await room.until(d => has('甲忙完了。')(d) && roomLines(d).includes(text))
    await rooms.open('second')
    await room.until(has('乙忙完了。'))
    const stopped = await room.idle()
    expect(roomLines(stopped)).toEqual([text])
    await room.control({ action: 'resume', messageId: lineOf(stopped, text) })
    await room.until(has('甲改好了。', '乙改好了。', '丙收到两份。'))
  })

  it.each([
    [
      'the room is archived',
      '聊天室已归档',
      async (_rooms: Rooms, room: Room) => {
        for (const archived of [true, false]) expect((await room.patch({ archived })).status).toBe(200)
      },
    ],
    [
      'members get worktrees of their own',
      '聊天室更换了工作树设置',
      async (_rooms: Rooms, room: Room) => void expect((await room.patch({ worktree: true })).status).toBe(200),
    ],
    ['the Host closes', '刚才重启了', (rooms: Rooms) => rooms.restart()],
  ])('waits for them when %s before a busy member could begin', SLOW, async (_what, why, meanwhile) => {
    const rooms = await startRooms(HAND_OVER)
    const room = await handOver(rooms)
    await meanwhile(rooms, room)
    await rooms.open('free')
    const left = await room.idle()
    const text = `阿甲 想交给 阿乙，${why}，还没有开始。`
    expect(roomLines(left)).toEqual([text])
    expect(left.room.held).toEqual([lineOf(left, text)])
    await room.control({ action: 'resume', messageId: lineOf(left, text) })
    await room.until(has('文案改好了。', '甲收到。'))
  })

  it('is not brought up by a restart when they had stopped whoever was asked', SLOW, async () => {
    const rooms = await startRooms({
      阿甲: ['@阿乙 请改文案。', { text: LONG_JOB, until: 'never' }],
      阿乙: [{ text: '没写完。', until: 'never' }],
    })
    const room = await rooms.createRoom(Object.values(rooms.ids), mentions)
    await room.post({ text: '@阿甲 做首页' })
    await room.running('阿乙')
    await busy(room, '阿甲')
    const stopped = await room.control({ action: 'stop', agentId: rooms.ids.阿乙 })
    await rooms.restart()
    const reopened = await room.read()
    expect(roomLines(reopened)).toEqual(roomLines(stopped))
    expect(reopened.room.held).toBeUndefined()
  })
})

describe('a write that fails', () => {
  type Persist = (this: AgentRoomStore, record: AgentRoomRecord) => Promise<void>
  const failOnce = (when: (record: AgentRoomRecord) => boolean) => {
    const store = AgentRoomStore.prototype as unknown as { persist: Persist }
    const persist = store.persist
    let failures = 0
    vi.spyOn(store, 'persist').mockImplementation(async function (this: AgentRoomStore, record) {
      if (!failures && when(record)) {
        failures += 1
        throw new Error('ENOSPC')
      }
      await persist.call(this, record)
    })
    return () => failures
  }

  it('is tried again by itself when it was to begin a step', SLOW, async () => {
    const rooms = await startRooms(HAND_OVER)
    const room = await handOver(rooms)
    const failures = failOnce(({ messages }) => messages.at(-1)!.status === 'sending' && messages.at(-1)!.relayDepth === 1)
    await rooms.open('free')
    const done = await room.until(has('文案改好了。', '甲收到。'))
    expect(failures()).toBe(1)
    expect(roomLines(done)).toEqual([])
  })

  it('leaves a message with files to be tried again, and the same request saves them', SLOW, async () => {
    const rooms = await startRooms({ 阿甲: ['附件看过了。'] })
    const room = await rooms.createRoom(Object.values(rooms.ids))
    const file = await rooms.upload('notes.txt')
    vi.spyOn(AttachmentStore.prototype, 'bind').mockRejectedValueOnce(new Error('ENOSPC'))
    const body = { requestId: randomUUID(), text: '看附件', attachmentIds: [file.id] }
    await room.send(body)
    const failed = await room.until(hasFailed)
    expect(failed.messages.at(-1)!.text).toBe('（未能启动回应：附件没有保存成功）')
    expect((await room.send(body)).ok).toBe(true)
    await room.control({ action: 'retry', agentId: rooms.ids.阿甲, messageId: failed.messages.at(-1)!.id })
    const done = await room.until(has('附件看过了。'))
    expect(done.messages.filter(m => m.author.kind === 'person')).toHaveLength(1)
    expect((await room.prompts('阿甲')).at(-1)!.attachments).toMatchObject([{ name: 'notes.txt' }])
  })
})

it('stores and answers a message that arrives twice at the same moment once', SLOW, async () => {
  const rooms = await startRooms({ 阿甲: ['做好了。', '不该有的回应。'] })
  const room = await rooms.createRoom(Object.values(rooms.ids))
  const body = { requestId: randomUUID(), text: '做这件事' }
  const answers = await Promise.all([room.send(body), room.send(body)])
  const [one, other] = await Promise.all(answers.map(async a => ((await a.json()) as { message: { id: string } }).message.id))
  expect(answers.every(a => a.ok)).toBe(true)
  expect(other).toBe(one)
  await room.until(has('做好了。'))
  await delay(300)
  expect(told(rooms, await room.idle())).toEqual(['你：做这件事', '阿甲：做好了。'])
})

describe('what may leave for another computer', () => {
  const dispatched = async (rooms: Rooms, room: Room) => {
    const file = await readFile(join(rooms.host.dataDir, 'agents', 'rooms', `${room.roomId}.json`), 'utf8')
    return (JSON.parse(file) as AgentRoomRecord).messages.findLast(m => m.remote)?.remoteDispatch?.promptText
  }

  it('is no excerpt a member was shown by itself, and one the person sends there says it is an excerpt', SLOW, async () => {
    const rooms = await startRooms({ 阿甲: ['@云一 去改代码。', '@云一 继续改。'] })
    await rooms.remoteAgent('云一')
    const audience = Object.values(rooms.ids)
    const room = await rooms.createRoom(audience, { ...mentions, syncRemoteReplies: true })
    const plan = { mode: 'single', audience, workspaceId: null, responders: [rooms.ids.阿甲], excerptOnly: true }
    await room.post({ text: '只看这段摘录。', plan })
    const first = await room.idle()
    await room.post({ text: '@阿甲 再说说', replyToId: replyOf(first, '@云一 去改代码。')!.id })
    const kept = '阿甲 @ 了 云一，但摘录评审不转交其他电脑，对方没有回应。需要的话直接 @ 云一。'
    const second = await room.until(d => has('@云一 继续改。')(d) && roomLines(d).includes(kept))
    expect(remoteOf(second)).toBeUndefined()

    const quote = { replyToId: replyOf(second, '@云一 继续改。')!.id }
    const tooLong = await room.send({ text: `@云一 ${'长'.repeat(3_950)}`, ...quote })
    expect(tooLong.status).toBe(400)
    await room.post({ text: '@云一 你也看看', ...quote })
    await room.until(d => Boolean(remoteOf(d)))
    expect(await dispatched(rooms, room)).toContain('这是一次摘录评审。只依据本轮明确分享的材料作答')
  })

  it('waits for the desktop when the round began in a browser', SLOW, async () => {
    const rooms = await startRooms({ 阿甲: ['@云一 请跑测试。'] })
    await rooms.remoteAgent('云一')
    const browser = await rooms.host.enroll({ listener: 'loopback-tcp', name: 'browser', dataScope: 'all' })
    const room = await rooms.createRoom(Object.values(rooms.ids), { syncRemoteReplies: true })
    await browser.json(`${room.path}/messages`, { method: 'POST', body: { requestId: randomUUID(), text: '@阿甲 做首页' } })
    const text = '阿甲 想交给 云一，需要在桌面端继续，还没有开始。'
    const stopped = await room.until(d => roomLines(d).includes(text))
    const fromBrowser = await browser.request(`${room.path}/control`, {
      method: 'POST',
      body: { requestId: randomUUID(), action: 'resume', messageId: lineOf(stopped, text) },
    })
    expect(fromBrowser.status).toBe(403)
    await room.control({ action: 'resume', messageId: lineOf(stopped, text) })
    await room.until(d => remoteOf(d)?.remote?.status === 'prepared')
  })
})

describe('whose rights and changes a step carries', () => {
  it('runs as the device that asked, whoever stopped a member meanwhile', SLOW, async () => {
    const rooms = await startRooms({
      阿甲: ['甲的看法。', '甲收结论。'],
      阿乙: [{ text: '没写完。', until: 'never' }],
      阿丙: ['丙的看法。'],
    })
    const phone = await rooms.host.enroll({ listener: 'unix', name: 'phone' })
    const room = await rooms.createRoom(Object.values(rooms.ids))
    await room.post({ text: '@阿甲 @阿乙 @阿丙 一起看首页' })
    await room.until(has('甲的看法。', '丙的看法。'))
    const stop = { requestId: randomUUID(), action: 'stop', agentId: rooms.ids.阿乙 }
    await phone.json(`${room.path}/control`, { method: 'POST', body: stop })
    const done = await room.until(has('甲收结论。'))
    const { id } = replyOf(done, '甲收结论。')!
    const entries = await rooms.host.host.security.audit.readBefore(Number.MAX_SAFE_INTEGER, 200)
    const begun = entries.find(e => e.action === 'agent.room.posted' && (e.detail as { messageId?: string }).messageId === id)
    expect(begun?.actor).toMatchObject({ deviceId: rooms.owner.id })
  })

  it('shows nobody what else changed in a folder everybody shares', SLOW, async () => {
    const rooms = await startRooms({ 阿甲: [{ text: '@阿乙 请看。', until: 'edited' }, '甲收到。'], 阿乙: ['看过了。'] })
    const folder = join(rooms.host.dataDir, '..', 'shared')
    await mkdir(folder)
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: folder })
    git('init', '-q')
    await writeFile(join(folder, 'a.txt'), 'one\n')
    git('add', '.')
    git('commit', '-qm', 'start')
    const added = (await (await rooms.owner.addFolders({ paths: [folder], name: '共用' })).json()) as { workspace: WorkspaceInfo }
    const room = await rooms.createRoom(Object.values(rooms.ids), { workspaceId: added.workspace.id, worktree: false })
    await room.post({ text: '@阿甲 做首页' })
    await room.running('阿甲')
    await writeFile(join(folder, 'mine.txt'), '我自己写的\n')
    await rooms.open('edited')
    await room.until(has('看过了。'))
    const [prompt] = await room.prompts('阿乙')
    expect(prompt!.text).not.toContain('我自己写的')
    expect(prompt!.text).not.toContain('上游成员工作树中的实际文件改动')
  })
})

it('counts a computer as out of reach although it reports so only after the ten minutes, as after a sleep', SLOW, async () => {
  let ahead = 0
  const rooms = await startRooms({ 阿甲: ['@云一 请跑测试。', '甲自己跑完了。'] }, { now: () => Date.now() + ahead })
  await rooms.remoteAgent('云一')
  const room = await rooms.createRoom(Object.values(rooms.ids), { syncRemoteReplies: true })
  await room.post({ text: '@阿甲 做首页' })
  const sent = remoteOf(await room.until(d => Boolean(remoteOf(d))))!
  ahead = REMOTE_WAIT_MS + 60_000
  await room.report(sent.id, { status: 'offline' })
  await waitFor(async () => (has('甲自己跑完了。')(await room.read()) ? true : undefined))
})

import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentRoomDetail, TaskDetail } from '@latch-code/protocol'
import { REMOTE_WAIT_MS } from '../src/room-collaboration.ts'
import {
  busy,
  closeRooms,
  expectNotices,
  has,
  hasFailed,
  lineOf,
  LONG_JOB,
  replyOf,
  roomLines,
  startRooms,
  told,
  type Room,
  type Rooms,
} from './helpers/rooms.ts'

const SLOW = { timeout: 40_000 }

afterEach(closeRooms)

/** Records a decision on what a member said. It asks nobody anything. */
const decide = async (rooms: Rooms, room: Room, said: string) => {
  const audience = Object.values(rooms.ids)
  const replyToId = replyOf(await room.read(), said)!.id
  await room.post({ text: '定了：用蓝色。', replyToId, plan: { mode: 'decision', audience, workspaceId: null, responders: [] } })
}
/** Asks several members at once, those still at work included. */
const askAll = (rooms: Rooms, room: Room, names: string[], text: string) => {
  const responders = names.map(name => rooms.ids[name]!)
  return room.post({ text, expectedMentions: { audience: Object.values(rooms.ids), workspaceId: null, responders } })
}

describe('one conclusion for the members a person names', () => {
  it('is drawn by the first one named, also when that member was busy and began last', SLOW, async () => {
    const rooms = await startRooms({ 阿甲: ['甲的看法。'], 阿乙: [{ text: LONG_JOB, until: 'free' }, '乙的看法。', '乙收结论。'] })
    const room = await rooms.createRoom(Object.values(rooms.ids), { replies: { mode: 'mentions' } })
    await busy(room, '阿乙')
    await askAll(rooms, room, ['阿乙', '阿甲'], '@阿乙 @阿甲 一起看首页')
    await room.until(has('甲的看法。'))
    expect((await room.prompts('阿甲'))[0]!.text).toContain('本轮与你同时作答的还有：阿乙；全部答完后将由 阿乙 收拢结论')
    await rooms.open('free')
    const done = await room.until(has('乙收结论。'))
    expect(told(rooms, done).slice(2)).toEqual(['你：@阿乙 @阿甲 一起看首页', '阿甲：甲的看法。', '阿乙：乙的看法。', '阿乙：乙收结论。'])
    const [, , gather] = await room.prompts('阿乙')
    expect(gather!.text).toContain('同批成员都已答完，现在由你收拢结论')
    expect(gather!.text).toContain('[阿甲] 甲的看法。')
    await expectNotices(rooms, room, ['room-ready'])
  })

  it('waits for that member while it asks the person something in another task', SLOW, async () => {
    const rooms = await startRooms({
      阿甲: ['甲的看法。', { run: 'elicit', text: '另外那件事做好了。' }, '甲收结论。'],
      阿乙: [{ text: '乙的看法。', until: 'second' }],
    })
    const room = await rooms.createRoom(Object.values(rooms.ids), { replies: { mode: 'mentions' } })
    await room.post({ text: '@阿甲 @阿乙 一起看首页' })
    await room.until(has('甲的看法。'))
    await room.post({ text: '@阿甲 另外一件事' })
    await room.until(d => d.room.attention?.kind === 'question')
    await rooms.open('second')
    const waiting = await room.until(has('乙的看法。'))
    expect(waiting.room.waiting).toEqual([
      { agentId: rooms.ids.阿甲, messageId: replyOf(waiting, '乙的看法。')!.id, fromAgentId: rooms.ids.阿乙 },
    ])
    expect(waiting.room.attention?.kind).toBe('question')

    const sessionId = waiting.room.attention!.sessionId!
    const question = (await rooms.owner.json<TaskDetail>(`tasks/${sessionId}`)).questions![0]!
    await rooms.owner.json(`tasks/${sessionId}/questions/${question.id}/answer`, {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        answers: question.questions.map(({ id, options }) => ({ questionId: id, optionIds: options.slice(0, 1).map(o => o.id) })),
      },
    })
    const done = await room.until(has('甲收结论。'))
    expect(done.messages.at(-1)).toMatchObject({ triggerMessageId: replyOf(waiting, '乙的看法。')!.id })
    expect((await room.idle()).room.waiting).toBeUndefined()
  })

  it.each(['stop', 'remove'] as const)('goes on without a waiting member after a %s, also behind something newer', SLOW, async how => {
    const rooms = await startRooms({
      阿甲: ['甲的看法。', '甲收结论。'],
      阿乙: [{ text: LONG_JOB, until: 'never' }],
      阿丙: ['丙的看法。', '丙查好了。'],
    })
    const room = await rooms.createRoom(Object.values(rooms.ids), { replies: { mode: 'mentions' } })
    await busy(room, '阿乙')
    await askAll(rooms, room, ['阿甲', '阿乙', '阿丙'], '@阿甲 @阿乙 @阿丙 一起看首页')
    await room.until(has('甲的看法。', '丙的看法。'))
    await room.post({ text: '@阿丙 顺便查个东西' })
    await room.until(has('丙查好了。'))
    // 阿乙 has not answered yet, so nothing is finished.
    await expectNotices(rooms, room, [])
    if (how === 'stop') await room.control({ action: 'stop', agentId: rooms.ids.阿乙 })
    else expect((await room.patch({ removeMemberId: rooms.ids.阿乙 })).status).toBe(200)
    const done = await room.until(has('甲收结论。'))
    expect(told(rooms, done).slice(-2)).toEqual([
      how === 'stop' ? '阿乙 已停止，没有回应你刚才的消息。需要的话直接 @ 阿乙。' : '已将 @阿乙 移出聊天室',
      '阿甲：甲收结论。',
    ])
    await room.idle()
    await expectNotices(rooms, room, ['room-ready'])
  })
})

it('says of each member whether it waits for an answer or an approval', SLOW, async () => {
  const rooms = await startRooms({ 阿甲: [{ run: 'elicit', text: '颜色定了。' }], 阿乙: [{ run: 'permission', text: '做好了。' }] })
  const room = await rooms.createRoom(Object.values(rooms.ids), { replies: { mode: 'mentions' } })
  await room.post({ text: '@阿甲 @阿乙 一起看首页' })
  const words = (detail: AgentRoomDetail) =>
    Object.fromEntries((detail.room.activeSpeakers ?? []).map(({ agentId, activity }) => [rooms.nameOf(agentId), activity]))
  const waiting = await room.until(d => Object.values(words(d)).filter(activity => activity?.startsWith('需要你')).length === 2)
  expect(words(waiting)).toEqual({ 阿甲: '需要你回答', 阿乙: '需要你审批' })
})

describe('work a member hands over', () => {
  it('comes back with the reason when it failed, and the room goes on', SLOW, async () => {
    const rooms = await startRooms({
      阿甲: ['@阿乙 请改文案。', '甲换个办法做完了。'],
      阿乙: [{ error: 'model overloaded', code: -32603 }],
    })
    const room = await rooms.createRoom(Object.values(rooms.ids))
    await room.post({ text: '@阿甲 做首页' })
    const done = await room.until(has('甲换个办法做完了。'))
    expect(done.room.pausedReason).toBeUndefined()
    const prompts = await room.prompts('阿甲')
    expect(prompts).toHaveLength(2)
    expect(prompts[1]!.text).toContain('你派出的工作已回到你这里')
    expect(prompts[1]!.text).toMatch(/\[阿乙\] （没有完成：[^（）]*model overloaded[^（）]*）\n/u)
  })

  it('is not stopped by the late failure of an earlier post', SLOW, async () => {
    const rooms = await startRooms({
      阿甲: [{ error: 'boom', until: 'first' }],
      阿乙: [{ text: '@阿丙 请复核。', until: 'second' }, '乙收到复核。'],
      阿丙: ['复核通过。'],
    })
    const room = await rooms.createRoom(Object.values(rooms.ids), { replies: { mode: 'mentions' } })
    await room.post({ text: '@阿甲 做第一件事' })
    await room.running('阿甲')
    await room.post({ text: '@阿乙 做第二件事' })
    await room.running('阿乙')
    await rooms.open('first')
    const failed = await room.until(hasFailed)
    // It is still told, but only what the person asked last can hold up the room.
    expect(failed.room).toMatchObject({ autoRelay: true, attention: { kind: 'failed', count: 1 } })
    expect(failed.room.pausedReason).toBeUndefined()
    await rooms.open('second')
    const done = await room.until(has('乙收到复核。'))
    expect(told(rooms, done).slice(2)).toEqual(['你：@阿乙 做第二件事', '阿乙：@阿丙 请复核。', '阿丙：复核通过。', '阿乙：乙收到复核。'])
  })

  it.each([
    [
      'another member is asked again',
      async (rooms: Rooms, room: Room) => {
        const failed = (await room.read()).messages.find(m => m.status === 'failed')!
        await room.control({ action: 'retry', agentId: rooms.ids.阿丙, messageId: failed.id })
      },
    ],
    ['a decision is only recorded', (rooms: Rooms, room: Room) => decide(rooms, room, '@阿乙 请改文案。')],
    [
      'another member changes its Harness',
      async (rooms: Rooms, room: Room) => {
        const changed = await rooms.owner.request(`${room.path}/members/${rooms.ids.阿丙}/handoff`, {
          method: 'POST',
          body: { requestId: randomUUID(), harnessId: 'replies-acp-0' },
        })
        expect(changed.status).toBe(200)
      },
    ],
  ])('still reaches a busy member after %s', SLOW, async (_what, meanwhile) => {
    const rooms = await startRooms({
      阿甲: ['@阿乙 请改文案。', '甲收到。'],
      阿乙: [{ text: LONG_JOB, until: 'free' }, '文案改好了。'],
      阿丙: [{ error: 'boom' }],
    })
    const room = await rooms.createRoom(Object.values(rooms.ids), { replies: { mode: 'mentions' } })
    await room.post({ text: '@阿丙 先查一下' })
    await room.until(hasFailed)
    await busy(room, '阿乙')
    await room.post({ text: '@阿甲 做首页' })
    await room.until(d => Boolean(d.room.waiting?.some(w => w.agentId === rooms.ids.阿乙)))
    await meanwhile(rooms, room)
    await rooms.open('free')
    const done = await room.until(has('甲收到。'))
    expect(told(rooms, done).slice(-2)).toEqual(['阿乙：文案改好了。', '阿甲：甲收到。'])
  })

  it('still reaches a busy member when somebody asked beside the one that handed it over fails', SLOW, async () => {
    const rooms = await startRooms({
      阿甲: ['@阿乙 @阿丙 各改一块。', '甲收到两块。'],
      阿乙: [{ text: LONG_JOB, until: 'free' }, '乙改好了。'],
      阿丙: ['丙改好了。'],
      阿丁: Array.from({ length: 3 }, () => ({ error: 'boom', until: 'stopped' })),
    })
    const room = await rooms.createRoom(Object.values(rooms.ids), { replies: { mode: 'mentions' } })
    await busy(room, '阿乙')
    await room.post({ text: '@阿甲 @阿丁 做首页' })
    await room.running('阿丁')
    await room.control({ action: 'stop', agentId: rooms.ids.阿丁 })
    await rooms.open('stopped')
    await room.until(has('丙改好了。'))
    const failAgain = async (times: number) => {
      const last = (await room.read()).messages.findLast(m => m.author.kind === 'agent' && m.author.agentId === rooms.ids.阿丁)!
      await room.control({ action: 'retry', agentId: rooms.ids.阿丁, messageId: last.id })
      await room.until(d => d.messages.filter(m => m.status === 'failed').length === times)
    }
    await failAgain(1)
    await rooms.open('free')
    await room.until(has('甲收到两块。'))
    const back = (await room.prompts('阿甲')).at(-1)!.text
    expect(back).toContain('[阿乙] 乙改好了。')
    expect(back).toContain('[阿丙] 丙改好了。')
    // Both have answered 阿甲, so a later failure says of neither that it did not.
    await failAgain(2)
    await delay(200)
    expect(roomLines(await room.read())).toEqual([])
  })

  it('is told as done also when a decision was recorded meanwhile', SLOW, async () => {
    const rooms = await startRooms({ 阿甲: ['我选蓝色。'], 阿乙: [{ text: '首页做好了。', until: 'free' }] })
    const room = await rooms.createRoom(Object.values(rooms.ids))
    await room.post({ text: '@阿甲 选个颜色' })
    await room.until(has('我选蓝色。'))
    await expectNotices(rooms, room, ['room-ready'])
    await room.post({ text: '@阿乙 做首页' })
    await room.running('阿乙')
    await decide(rooms, room, '我选蓝色。')
    await rooms.open('free')
    await room.until(has('首页做好了。'))
    await expectNotices(rooms, room, ['room-ready', 'room-ready'])
  })

  it('stops with a line when the member that asked has left', SLOW, async () => {
    const rooms = await startRooms({ 阿甲: ['@阿乙 请改文案。'], 阿乙: [{ text: '文案改好了。', until: 'free' }] })
    const room = await rooms.createRoom(Object.values(rooms.ids))
    await room.post({ text: '@阿甲 做首页' })
    await room.running('阿乙')
    expect((await room.patch({ removeMemberId: rooms.ids.阿甲 })).status).toBe(200)
    await rooms.open('free')
    const done = await room.until(d => d.messages.at(-1)?.author.kind === 'system' && has('文案改好了。')(d))
    expect(done.messages.at(-1)!.text).toBe('阿甲 已不在聊天室，结果停在这里。')
    expect(done.room.held).toBeUndefined()
  })
})

describe('a step that waits for the person', () => {
  const chain = (names: string[], extra: Record<string, string[]> = {}): Record<string, string[]> =>
    Object.fromEntries(
      names.map((name, i) => [
        name,
        [i + 1 < names.length ? `@${names[i + 1]} 接着做。` : `${name}做完了。`, `${name}复核完。`, ...(extra[name] ?? [])],
      ]),
    )

  it('goes on one batch at a time under a limit of one, and tells each stop once', SLOW, async () => {
    const rooms = await startRooms(chain(['阿甲', '阿乙', '阿丙', '阿丁']))
    const room = await rooms.createRoom(Object.values(rooms.ids), { relayLimit: 1 })
    await room.post({ text: '@阿甲 开始' })
    const steps = [
      ['阿乙', '阿丙'],
      ['阿丙', '阿丁'],
    ]
    for (const [i, [from, to]] of steps.entries()) {
      const text = `${from} 想交给 ${to}，已连续回应 1 轮，还没有开始。`
      const stopped = await room.until(d => d.messages.at(-1)?.text === text)
      const id = lineOf(stopped, text)
      expect(stopped.room).toMatchObject({
        autoRelay: true,
        pausedReason: 'relay-limit',
        held: [id],
        attention: { kind: 'limit', count: 1, messageId: id },
      })
      await expectNotices(
        rooms,
        room,
        steps.slice(0, i + 1).map(() => 'room-limit'),
      )
      await room.control({ action: 'resume', messageId: id })
    }
    const done = await room.until(has('阿甲复核完。'))
    expect(told(rooms, done).slice(-4)).toEqual(['阿丁：阿丁做完了。', '阿丙：阿丙复核完。', '阿乙：阿乙复核完。', '阿甲：阿甲复核完。'])
    expect((await room.idle()).room.held).toBeUndefined()
    await expectNotices(rooms, room, ['room-limit', 'room-limit', 'room-ready'])
  })

  it('waits across a restart and then has the whole limit again', SLOW, async () => {
    const names = ['阿甲', '阿乙', '阿丙', '阿丁', '阿戊', '阿己']
    const rooms = await startRooms(chain(names))
    const room = await rooms.createRoom(Object.values(rooms.ids), { relayLimit: 2 })
    await room.post({ text: '@阿甲 开始' })
    const stopped = await room.until(d => d.room.pausedReason === 'relay-limit')
    expect(stopped.messages.at(-1)!.text).toBe('阿丙 想交给 阿丁，已连续回应 2 轮，还没有开始。')
    await expectNotices(rooms, room, ['room-limit'])
    const { owner } = await rooms.restart()
    const reopened = await room.read()
    expect(reopened.room).toMatchObject({ pausedReason: 'relay-limit', held: stopped.room.held })
    expect(reopened.messages).toHaveLength(stopped.messages.length)
    await expectNotices({ owner }, room, [])
    await room.control({ action: 'continue-limit' })
    const again = await room.until(d => d.room.pausedReason === 'relay-limit' && d.messages.at(-1)?.author.kind === 'system')
    expect(told(rooms, again).slice(-3)).toEqual([
      '阿丁：@阿戊 接着做。',
      '阿戊：@阿己 接着做。',
      '阿戊 想交给 阿己，已连续回应 2 轮，还没有开始。',
    ])
    await expectNotices({ owner }, room, ['room-limit'])
  })

  it('is over once the person asks the room something else', SLOW, async () => {
    const rooms = await startRooms({
      阿甲: [{ text: '@阿乙 请改文案。', until: 'late' }],
      阿乙: ['文案改好了。'],
      阿丙: ['记下了。', '查好了。'],
    })
    const room = await rooms.createRoom(Object.values(rooms.ids), { replies: { mode: 'one', agentId: rooms.ids.阿丙 } })
    await room.post({ text: '@阿甲 做首页' })
    await room.running('阿甲')
    await room.post({ text: '注意一下手机端' })
    await rooms.open('late')
    const text = '阿甲 想交给 阿乙，你刚发了新消息，还没有开始。'
    const stopped = await room.until(d => d.messages.at(-1)?.text === text && has('记下了。')(d))
    expect(stopped.room.held).toEqual([lineOf(stopped, text)])
    await expectNotices(rooms, room, ['room-limit'])

    await room.post({ text: '再查一件事' })
    const after = await room.until(has('查好了。'))
    expect(after.room.held).toBeUndefined()
    expect(after.room.attention).toBeUndefined()
    await room.idle()
    await expectNotices(rooms, room, ['room-limit', 'room-ready'])
    // Neither a page that still shows the button nor a pause and resume brings it back.
    await room.control({ action: 'resume', messageId: lineOf(stopped, text) })
    await room.control({ action: 'pause' })
    await room.control({ action: 'resume' })
    await room.control({ action: 'continue-limit' })
    await delay(400)
    expect(told(rooms, await room.read())).toEqual(told(rooms, after))
  })

  it('stays while the person asks one member something else, and two tasks at the limit go on together', SLOW, async () => {
    const rooms = await startRooms({
      阿甲: ['@阿乙 先改文案。'],
      阿乙: ['@阿丙 改配色。'],
      阿丙: ['配色改好了。'],
      阿丁: ['@阿戊 看发布日。'],
      阿戊: ['@阿己 请确认。'],
      阿己: ['确认了。'],
    })
    const room = await rooms.createRoom(Object.values(rooms.ids), { relayLimit: 1, replies: { mode: 'mentions' } })
    await room.post({ text: '@阿甲 做首页' })
    const first = await room.until(d => d.room.held?.length === 1)
    await room.post({ text: '@阿丁 哪天发布' })
    const both = await room.until(d => d.room.held?.length === 2)
    expect(both.room.held![0]).toBe(first.room.held![0])
    // Only what the person asked last asks for them.
    expect(both.room.attention).toEqual({ kind: 'limit', count: 1, messageId: both.room.held![1] })
    await room.control({ action: 'continue-limit' })
    const done = await room.until(has('配色改好了。', '确认了。'))
    expect(done.room.held).toBeUndefined()
    await room.idle()
  })

  it('reaches a member that is busy when the person lets it go on', SLOW, async () => {
    const rooms = await startRooms({
      阿甲: [{ text: '@阿乙 请改文案。', until: 'late' }, '甲收到。'],
      阿乙: [{ text: '手机端记下了。', until: 'free' }, '文案改好了。'],
    })
    const room = await rooms.createRoom(Object.values(rooms.ids), { replies: { mode: 'one', agentId: rooms.ids.阿乙 } })
    await room.post({ text: '@阿甲 做首页' })
    await room.running('阿甲')
    await room.post({ text: '注意一下手机端' })
    await room.running('阿乙')
    await rooms.open('late')
    const stopped = await room.until(d => Boolean(d.room.held))
    const waiting = await room.control({ action: 'resume', messageId: stopped.room.held![0]! })
    expect(waiting.room.held).toBeUndefined()
    expect(waiting.room.waiting).toMatchObject([{ agentId: rooms.ids.阿乙, fromAgentId: rooms.ids.阿甲 }])
    await rooms.open('free')
    const done = await room.until(has('甲收到。'))
    expect(told(rooms, done).slice(-2)).toEqual(['阿乙：文案改好了。', '阿甲：甲收到。'])
  })

  it('brings everything back to the member that asked once a sibling was held up', SLOW, async () => {
    const rooms = await startRooms({
      阿甲: ['@阿乙 @阿丙 各改一块。', '甲收到，可以交付。'],
      阿乙: [{ text: LONG_JOB, until: 'free' }, '乙改好了。'],
      阿丙: ['丙改好了。'],
    })
    const room = await rooms.createRoom(Object.values(rooms.ids), { replies: { mode: 'mentions' } })
    await busy(room, '阿乙')
    await room.post({ text: '@阿甲 做首页' })
    await room.until(has('丙改好了。'))
    await room.post({ text: '注意一下手机端' })
    await rooms.open('free')
    const text = '阿甲 想交给 阿乙，你刚发了新消息，还没有开始。'
    const stopped = await room.until(d => d.room.held?.length === 1 && has(LONG_JOB)(d))
    expect(stopped.room.held).toEqual([lineOf(stopped, text)])
    // 阿丙 is done, but 阿甲 still waits for 阿乙.
    expect(replyOf(stopped, '甲收到，可以交付。')).toBeUndefined()
    await room.control({ action: 'resume', messageId: stopped.room.held![0]! })
    await room.until(has('甲收到，可以交付。'))
    const back = (await room.prompts('阿甲')).at(-1)!.text
    expect(back).toContain('[阿乙] 乙改好了。')
    expect(back).toContain('[阿丙] 丙改好了。')
  })
})

describe('members on another computer', () => {
  const sentTo = ({ ids }: Rooms, detail: AgentRoomDetail, name: string) =>
    detail.messages.findLast(m => m.remote?.customAgentId === ids[name])

  it('bring their answers back as one batch, also when both arrive at once', SLOW, async () => {
    const rooms = await startRooms({ 阿甲: ['@云一 @云二 各查一处。', '甲收到两份。'] })
    await rooms.remoteAgent('云一')
    await rooms.remoteAgent('云二')
    const room = await rooms.createRoom(Object.values(rooms.ids), { syncRemoteReplies: true, relayLimit: 1 })
    await room.post({ text: '@阿甲 检查首页' })
    const sent = await room.until(d => Boolean(sentTo(rooms, d, '云一') && sentTo(rooms, d, '云二')))
    await Promise.all([
      room.reportReply(sentTo(rooms, sent, '云一')!.id, '页头没问题。'),
      room.reportReply(sentTo(rooms, sent, '云二')!.id, '页脚没问题。'),
    ])
    await room.until(has('甲收到两份。'))
    const done = await room.idle()
    expect(done.messages.filter(m => m.author.kind === 'agent' && m.author.agentId === rooms.ids.阿甲)).toHaveLength(2)
    const back = (await room.prompts('阿甲')).at(-1)!.text
    expect(back).toContain('[云一（其他电脑）] 页头没问题。')
    expect(back).toContain('[云二（其他电脑）] 页脚没问题。')
    await expectNotices(rooms, room, ['room-ready'])
  })

  it('count as failed after ten minutes out of reach, and the work comes back', SLOW, async () => {
    let ahead = 0
    const rooms = await startRooms({ 阿甲: ['@云一 请跑测试。', '甲自己跑完了。'] }, { now: () => Date.now() + ahead })
    await rooms.remoteAgent('云一')
    const room = await rooms.createRoom(Object.values(rooms.ids), { syncRemoteReplies: true })
    await room.post({ text: '@阿甲 做首页' })
    const post = sentTo(rooms, await room.until(d => Boolean(sentTo(rooms, d, '云一'))), '云一')!
    ahead = REMOTE_WAIT_MS - 1_500
    await room.report(post.id, { status: 'offline' })
    // Until then the room still waits, so it does not tell the person that everything is done.
    await expectNotices(rooms, room, [])
    await room.until(has('甲自己跑完了。'))
    expect((await room.prompts('阿甲')).at(-1)!.text).toMatch(/\[云一（其他电脑）\] （没有完成/u)
  })

  it('leave a step to continue when those ten minutes ended while the Host was closed', SLOW, async () => {
    let ahead = 0
    const rooms = await startRooms({ 阿甲: ['@云一 请跑测试。', '甲自己跑完了。'] }, { now: () => Date.now() + ahead })
    await rooms.remoteAgent('云一')
    const room = await rooms.createRoom(Object.values(rooms.ids), { syncRemoteReplies: true })
    await room.post({ text: '@阿甲 做首页' })
    const post = sentTo(rooms, await room.until(d => Boolean(sentTo(rooms, d, '云一'))), '云一')!
    await room.report(post.id, { status: 'offline' })
    await rooms.stop()
    ahead = REMOTE_WAIT_MS + 1_000
    await rooms.restart()
    const reopened = await room.read()
    expect(reopened.room.held).toEqual([lineOf(reopened, '云一 没有完成，刚才重启了，还没有交回 阿甲。')])
    await room.control({ action: 'resume', messageId: reopened.room.held![0]! })
    await room.until(has('甲自己跑完了。'))
  })
})

describe('a restart in the middle of a task', () => {
  it('begins nothing by itself, says what stopped, and goes on when asked', SLOW, async () => {
    const rooms = await startRooms({ 阿甲: ['@阿乙 请改文案。', '甲收尾。'], 阿乙: [{ text: '没写完。', until: 'never' }] })
    const room = await rooms.createRoom(Object.values(rooms.ids), { replies: { mode: 'one', agentId: rooms.ids.阿乙 } })
    await room.post({ text: '@阿甲 做首页' })
    await room.running('阿乙')
    // Noted for a member that is still answering, so only the Host's memory held it.
    await room.post({ text: '顺便看手机端' })
    await rooms.restart()
    const reopened = await room.idle()
    const text = '阿乙 没有完成，刚才重启了，还没有交回 阿甲。'
    expect(told(rooms, reopened).slice(-2).toSorted()).toEqual(
      ['刚才重启了，阿乙 没有回应你刚才的消息。需要的话直接 @ 阿乙。', text].toSorted(),
    )
    expect(reopened.room.held).toEqual([lineOf(reopened, text)])
    expect(reopened.room.pausedReason).toBeUndefined()
    await room.control({ action: 'resume', messageId: reopened.room.held![0]! })
    await room.until(has('甲收尾。'))
    expect((await room.prompts('阿甲')).at(-1)!.text).toMatch(/\[阿乙\].*（没有完成/u)
    // Another start finds nothing new to say.
    const before = await room.idle()
    await rooms.restart()
    expect(told(rooms, await room.read())).toEqual(told(rooms, before))
  })

  it('reads a room an earlier version paused at the limit as one step to continue', SLOW, async () => {
    const rooms = await startRooms({ 阿甲: ['@阿乙 接着做。', '甲复核完。'], 阿乙: ['@阿丙 接着做。', '乙复核完。'], 阿丙: ['丙做完了。'] })
    const room = await rooms.createRoom(Object.values(rooms.ids), { relayLimit: 1 })
    await room.post({ text: '@阿甲 开始' })
    await room.until(d => Boolean(d.room.held))
    const dataDir = rooms.host.dataDir
    await rooms.stop()
    const file = join(dataDir, 'agents', 'rooms', `${room.roomId}.json`)
    const stored = JSON.parse(await readFile(file, 'utf8')) as { messages: AgentRoomDetail['messages'] }
    const messages = stored.messages.filter(m => m.author.kind !== 'system')
    await writeFile(file, JSON.stringify({ ...stored, messages, autoRelay: false, pausedReason: 'relay-limit' }))
    await rooms.restart()
    const reopened = await room.read()
    expect(reopened.room).toMatchObject({ autoRelay: true, pausedReason: 'relay-limit' })
    expect(reopened.room.held).toEqual([lineOf(reopened, '阿乙 想交给 阿丙，已连续回应 1 轮，还没有开始。')])
    await room.control({ action: 'continue-limit' })
    await room.until(has('甲复核完。'))
  })
})

import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AGENT_ROOM_LIMITS,
  roomQuestions,
  unknownRoomAddress,
  ROOM_ENTER_WORKTREE_MARKER,
  ROOM_ENTER_WORKTREE_TOOL_NAME,
  type AgentRoomDetail,
  type AgentRoomFiles,
  type AgentRoomMessage,
  type AgentRoomQuestionControl,
  type AgentRoomQuestionResult,
  type AgentRoomSummary,
  type AppSnapshot,
  type AttachmentRef,
  type TaskDetail,
  type TaskSummary,
} from '@latch-code/protocol'
import { AppError, type HarnessPlugin, type ModelProvider } from '@latch-code/sdk'
import { FAKE_ACP_AGENT } from '@latch-code/testkit'
import { findGit } from '../src/changes/git.ts'
import { roomQuestionPayloadHash, roomTurnScope, checkReviewedRetry, reviewedRoomTargets } from '../src/room-collaboration.ts'
import {
  AgentRoomStore,
  buildRoomTurnPrompt,
  classifyRoomLetter,
  cleanRoomReply,
  hasRoomEnterWorktreeMarker,
  holdsPendingRoomMarkerPrefix,
  holdsPendingWorktreeMarkerPrefix,
  isRoomNoReply,
  newRoomId,
  newRoomMessageId,
  parseRoomMentions,
  prepareQuestionReminder,
  projectRoomDetail,
  projectRoomSummary,
  resolveMentionDispatchTargets,
  sanitizeRoomFileRefs,
  sanitizeRoomText,
  sanitizeRoomTitle,
  stripRoomEnterWorktreeMarker,
  summarizeImPreview,
  unseenRoomFailures,
  type AgentRoomRecord,
} from '../src/agent-rooms.ts'
import { HarnessHub } from '../src/hub.ts'
import { SessionObservations } from '../src/session-observations.ts'
import { startTestHost, type TestHost, type TestHostOptions } from './helpers/host.ts'

const SLOW = { timeout: 25_000 }
const hosts: TestHost[] = []
const tempDirs: string[] = []

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close()
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => {
    resolve = done
  })
  return { promise, resolve }
}

async function setupStopRoom(withPeer = false, options: TestHostOptions = {}) {
  const host = await startTestHost({ demo: true, ...options })
  hosts.push(host)
  const owner = await host.enroll({ listener: 'unix' })
  const create = async (name: string) => {
    const agent = await owner.json<{ id?: string; agent?: { id: string } }>('custom-agents', {
      method: 'POST',
      body: { requestId: randomUUID(), name, description: name, harnessId: 'standard', mode: 'agent', instructions: name, skills: [] },
    })
    return agent.id ?? agent.agent!.id
  }
  const agentId = await create('检查员')
  const memberIds = withPeer ? [agentId, await create('记录员')] : [agentId]
  const { room } = await owner.json<{ room: AgentRoomDetail }>('agent-rooms', {
    method: 'POST',
    body: { requestId: randomUUID(), title: '中止派发', memberIds },
  })
  const path = `agent-rooms/${room.room.id}`
  const read = () => owner.json<AgentRoomDetail>(path)
  const post = (text: string) =>
    owner.json<{ room: AgentRoomDetail }>(`${path}/messages`, {
      method: 'POST',
      body: { requestId: randomUUID(), text },
    })
  const stopRequest = () => ({ method: 'POST', body: { requestId: randomUUID(), action: 'stop', agentId } })
  const stop = () => owner.request(`${path}/control`, stopRequest())
  const stopMember = () => owner.json<AgentRoomDetail>(`${path}/control`, stopRequest())
  const untilDetached = () => expect.poll(async () => (await read()).room.activeSpeakers ?? []).toEqual([])
  return { host, bridge: host.host.bridge, owner, agentId, roomId: room.room.id, read, post, stop, stopMember, untilDetached }
}

/** A member has answered and the Host is about to write the reply: held where it reads what the finished turn changed. */
async function setupUnrecordedReply(options: TestHostOptions = {}) {
  const room = await setupStopRoom(false, options)
  const held = deferred()
  const release = deferred()
  const read = room.bridge.detailSummary.bind(room.bridge)
  vi.spyOn(room.bridge, 'detailSummary').mockImplementation(async id => {
    const summary = await read(id)
    if (summary.status === 'idle') {
      held.resolve()
      await release.promise
    }
    return summary
  })
  await room.post('请检查')
  await held.promise
  return { ...room, release: release.resolve, folder: join(room.host.dataDir, 'agents', 'rooms') }
}

async function waitFor<T>(fn: () => Promise<T | undefined>, timeoutMs = 12_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = await fn()
    if (val !== undefined) return val
    await new Promise(resolve => setTimeout(resolve, 120))
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`)
}

describe('agent-rooms helpers and persistence', () => {
  it('does not quietly redirect a mistyped address or interpret references as people', () => {
    const audience = [
      { id: 'a', name: 'Alex' },
      { id: 'b', name: '小乔' },
    ]
    expect(unknownRoomAddress('@alex @小乔 请检查', audience)).toBeUndefined()
    expect(unknownRoomAddress('先问 @Alexx 复核', audience)).toBe('Alexx')
    expect(unknownRoomAddress('@Alex，请 @小桥 核对', audience)).toBe('小桥')
    expect(unknownRoomAddress('hi@there.test @#会话 @root:file `@unk` @org/module @你 确认', audience)).toBeUndefined()
  })
  it('resolves only actual recipients, not code examples, package paths or ambiguous names', () => {
    const agents = [
      { id: 'one', name: 'Alex' },
      { id: 'two', name: 'alex' },
      { id: 'qa', name: '检查' },
      { id: 'org', name: 'org' },
    ]
    expect(resolveMentionDispatchTargets('@Alex 请检查', agents)).toMatchObject({ ambiguous: 'Alex', targets: [] })
    expect(parseRoomMentions('@Alex 继续，@检查 接手', agents)).toEqual([])
    expect(parseRoomMentions('`@Alex` @org/package @org:file.ts @检查 开始', agents)).toEqual(['qa'])
    expect(resolveMentionDispatchTargets('示例 `@检查 完成后 @org`，@org 和 @检查 一起做', agents)).toEqual({
      mentions: ['org', 'qa'],
      targets: ['org', 'qa'],
      parallel: true,
    })
    expect(parseRoomMentions('@检查 ```\n@org\n```', agents)).toEqual(['qa'])
  })
  it('parses Chinese and ASCII @mentions longest-first, skips emails, and preserves mention order', () => {
    const candidates = [
      { id: 'agt_1', name: '小满' },
      { id: 'agt_2', name: '小满Pro' },
      { id: 'agt_3', name: 'Reviewer' },
    ]
    const found = parseRoomMentions('请 @小满Pro 先看接口，然后让 @Reviewer 复查，发到 dev@小满.com 不算，最后 @小满 汇总。', candidates)
    expect(found).toEqual(['agt_2', 'agt_3', 'agt_1'])
  })

  it('keeps excerpt limits on nested clarification, retry and pending relays', () => {
    const plan = { mode: 'relay' as const, responders: ['a', 'b'], audience: ['a', 'b'], workspaceId: null }
    const person: AgentRoomMessage = {
      id: 'start',
      at: '',
      text: 'excerpt',
      author: { kind: 'person', deviceId: 'd' },
      plan: { ...plan, excerptOnly: true },
    }
    const reply: AgentRoomMessage = {
      id: 'first',
      at: '',
      text: 'first',
      author: { kind: 'agent', agentId: 'a', harnessId: 'h', sessionId: 's' },
      triggerMessageId: 'start',
      status: 'completed',
    }
    const room = { autoRelay: true, members: plan.audience.map(agentId => ({ agentId })), messages: [person, reply] }
    const local = () => true
    expect(reviewedRoomTargets(room, 'first', ['unselected'], local)).toEqual(['b'])
    expect(reviewedRoomTargets({ ...room, messages: [person, { ...reply, asksPerson: true }] }, 'first', ['b'], local)).toEqual(['b'])
    expect(
      reviewedRoomTargets(
        { ...room, messages: [person, reply, { id: 'note', at: '', text: 'Pause', author: { kind: 'person', deviceId: 'd' } }] },
        'first',
        ['b'],
        local,
      ),
    ).toEqual([])
    expect(
      reviewedRoomTargets({ ...room, messages: [person, reply, { ...reply, id: 'question', asksPerson: true }] }, 'first', ['b'], local),
    ).toEqual(['b'])
    expect(reviewedRoomTargets({ ...room, members: [...room.members, { agentId: 'c' }] }, 'first', ['b'], local)).toEqual([])
    const follow: AgentRoomMessage = { ...person, id: 'follow', plan: { ...plan, mode: 'clarify', responders: ['a'] }, replyToId: 'first' }
    room.messages.push(follow, { ...reply, id: 'second', triggerMessageId: 'follow' }, { ...follow, id: 'again', replyToId: 'second' })
    expect(roomTurnScope(room.messages, 'again')).toEqual({ reviewed: true, excerptOnly: true })
    expect(reviewedRoomTargets(room, 'first', ['b'], local)).toEqual([])
    expect(() => checkReviewedRetry(room, reply.id, 'a', local)).toThrow()
    room.messages.push({ ...reply, id: 'failed', triggerMessageId: 'again', status: 'failed' })
    expect(() => checkReviewedRetry(room, 'failed', 'a', local)).not.toThrow()
    room.messages.push({ ...person, id: 'decided', plan: { ...plan, mode: 'decision', responders: [] }, replyToId: 'second' })
    expect(() => checkReviewedRetry(room, 'failed', 'a', local)).not.toThrow()
    expect(() => checkReviewedRetry(room, 'failed', 'b', local)).toThrow()
    expect(() => checkReviewedRetry(room, 'failed', 'a', () => false)).toThrow()
    expect(() => checkReviewedRetry({ ...room, workspaceId: 'other' }, 'failed', 'a', local)).toThrow()
  })

  it('binds answer handoffs and failed retries to the reviewed audience and the original excerpt', () => {
    const scope = { audience: ['a', 'b', 'remote'], workspaceId: null, responders: ['a'] }
    const prompt: AgentRoomMessage = {
      id: 'excerpt',
      at: '',
      text: '摘录',
      author: { kind: 'person', deviceId: 'd' },
      plan: { ...scope, mode: 'single', excerptOnly: true },
    }
    const question: AgentRoomMessage = {
      id: 'question',
      at: '',
      text: '@你 继续吗？',
      author: { kind: 'agent', agentId: 'a', harnessId: 'h', sessionId: 's' },
      triggerMessageId: prompt.id,
      status: 'completed',
      asksPerson: true,
    }
    const answer: AgentRoomMessage = { ...prompt, id: 'answer', text: '继续。', plan: { ...scope, mode: 'answer' }, replyToId: question.id }
    const { asksPerson: _ask, ...statement } = question
    const first: AgentRoomMessage = { ...statement, id: 'first', text: '转给同伴', triggerMessageId: answer.id }
    const room = { autoRelay: true, members: scope.audience.map(agentId => ({ agentId })), messages: [prompt, question, answer, first] }
    const local = (id: string) => id !== 'remote'
    expect(reviewedRoomTargets(room, 'first', ['a', 'b', 'remote', 'other'], local)).toEqual(['b'])
    expect(reviewedRoomTargets({ ...room, workspaceId: 'new' }, 'first', ['b'], local)).toEqual([])
    expect(roomTurnScope(room.messages, first.id)).toMatchObject({ excerptOnly: true })
    room.messages.push({
      ...first,
      id: 'failed',
      author: { kind: 'agent', agentId: 'b', harnessId: 'h', sessionId: 'other' },
      triggerMessageId: first.id,
      status: 'failed',
    })
    expect(() => checkReviewedRetry(room, 'failed', 'b', local)).not.toThrow()
    expect(() => checkReviewedRetry(room, 'failed', 'a', local)).toThrow()
    expect(roomTurnScope(room.messages, 'failed')).toMatchObject({ excerptOnly: true })
    const ordinary: AgentRoomMessage = { id: 'plain', at: '', text: '先讨论', author: prompt.author }
    const prior = { ...first, id: 'previous', triggerMessageId: ordinary.id, status: 'failed' as const }
    const earlier = { ...room, messages: [ordinary, prior] }
    expect(() => checkReviewedRetry(earlier, prior.id, 'a', local)).not.toThrow()
    expect(() => checkReviewedRetry(earlier, undefined, 'b', local)).not.toThrow()
    const current = { ...room, messages: [...earlier.messages, ...room.messages] }
    expect(() => checkReviewedRetry(current, ordinary.id, 'b', local)).toThrow()
    expect(() => checkReviewedRetry(current, prior.id, 'b', local)).toThrow()
    expect(() => checkReviewedRetry(current, undefined, 'b', local)).toThrow()
  })

  it('classifies structured room letters accurately', () => {
    expect(classifyRoomLetter('请问这里要不要保留旧接口？', [])).toBe('question')
    expect(classifyRoomLetter('审查发现两处边界问题需要修改。', [])).toBe('review')
    expect(classifyRoomLetter('实现完毕，@审查员 请复核。', ['agt_2'])).toBe('handoff')
    expect(classifyRoomLetter('已完成全部单元测试并验证通过。', [])).toBe('status')
  })

  it('rejects secret-shaped strings in titles and room messages', () => {
    expect(() => sanitizeRoomTitle('  产品协作房  ')).not.toThrow()
    expect(() => sanitizeRoomText('正常协作内容')).not.toThrow()
    expect(() => sanitizeRoomText('token is sk-ant-api03-1234567890abcdefghijklmnopqrstuvwxyz1234567890')).toThrow()
  })

  it('detects standalone worktree upgrade markers while ignoring code-quoted mentions and holding streaming prefixes', () => {
    expect(hasRoomEnterWorktreeMarker(ROOM_ENTER_WORKTREE_MARKER)).toBe(true)
    expect(hasRoomEnterWorktreeMarker('  [[ latch_enter_worktree ]]  ')).toBe(true)
    expect(hasRoomEnterWorktreeMarker('标记写法是 `[[LATCH_ENTER_WORKTREE]]`，普通聊天不会触发。')).toBe(false)
    expect(hasRoomEnterWorktreeMarker('```text\n[[LATCH_ENTER_WORKTREE]]\n```')).toBe(false)

    expect(holdsPendingWorktreeMarkerPrefix('[')).toBe(true)
    expect(holdsPendingWorktreeMarkerPrefix('  [[latch_enter_')).toBe(true)
    expect(holdsPendingWorktreeMarkerPrefix('很熟悉！')).toBe(false)
    expect(holdsPendingWorktreeMarkerPrefix(ROOM_ENTER_WORKTREE_MARKER)).toBe(false)

    expect(stripRoomEnterWorktreeMarker(`${ROOM_ENTER_WORKTREE_MARKER}\n已完成修改`).trim()).toBe('已完成修改')
    expect(cleanRoomReply('说明：`[[LATCH_ENTER_WORKTREE]]` 是按需建树标记')).toBe('说明：`[[LATCH_ENTER_WORKTREE]]` 是按需建树标记')

    const deferredPrompt = buildRoomTurnPrompt({
      room: { title: '架构室', workspaceId: 'ws_1', worktree: true, relayLimit: 6, consecutiveBotTurns: 0 },
      projectName: 'Latch',
      worktreeState: 'deferred',
      recipient: { agentId: 'agt_1', name: '推荐官', harnessLabel: 'Latch', isSelf: true },
      roster: [{ agentId: 'agt_1', name: '推荐官', harnessLabel: 'Latch', isSelf: true }],
      recentMessages: [],
      agentNames: new Map([['agt_1', '推荐官']]),
      isRelay: false,
      mode: 'full',
    })
    expect(deferredPrompt).toContain(ROOM_ENTER_WORKTREE_MARKER)
    expect(deferredPrompt).toContain(ROOM_ENTER_WORKTREE_TOOL_NAME)
    expect(deferredPrompt).toContain('尚未创建工作树')
  })

  it('persists rooms atomically and recovers interrupted running turns to unknown on reopen', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'latch-rooms-'))
    tempDirs.push(dir)
    const store = await AgentRoomStore.open(dir)
    const roomId = newRoomId()
    await store.create({
      id: roomId,
      title: '持久性测试房',
      memberIds: ['general'],
      receipt: { deviceId: 'dev_test', requestId: 'req-create-1', payloadHash: 'a'.repeat(64) },
    })
    await store.update(roomId, (record, at) => ({
      ...record,
      messages: [
        ...record.messages,
        {
          id: newRoomMessageId(),
          at,
          author: { kind: 'agent', agentId: 'general', agentName: '通用', harnessId: 'standard', sessionId: 'sess-1' },
          text: '',
          status: 'running',
        },
      ],
    }))
    await store.update(roomId, (record, at) => ({
      ...record,
      receipts: [
        ...record.receipts,
        ...Array.from({ length: 70 }, (_, i) => ({
          deviceId: 'dev_test',
          requestId: `req-update-${i}`,
          payloadHash: 'b'.repeat(64),
          at,
        })),
      ],
    }))
    await store.flush()

    const reopened = await AgentRoomStore.open(dir)
    expect(reopened.findByCreateReceipt('dev_test', 'req-create-1')?.room.id).toBe(roomId)
    expect(reopened.get(roomId)?.receipts).toHaveLength(64)
    expect(reopened.get(roomId)?.receipts.at(-1)?.requestId).toBe('req-update-69')
    const recovered = reopened.get(roomId)
    expect(recovered?.title).toBe('持久性测试房')
    expect(recovered?.messages[0]?.status).toBe('unknown')
  })

  it('strips legacy asksPerson and questionState on read and projection while keeping stored receipts idempotent', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'latch-questions-'))
    tempDirs.push(dir)
    const store = await AgentRoomStore.open(dir)
    const { id, createdAt } = await store.create({
      title: '待决定',
      memberIds: ['general'],
      receipt: { deviceId: 'dev_test', requestId: 'req-create-1', payloadHash: 'a'.repeat(64) },
    })
    const legacyQuestion = () => ({
      id: newRoomMessageId(),
      at: createdAt,
      author: { kind: 'agent' as const, agentId: 'general', harnessId: 'standard', sessionId: 's' },
      text: '@你 继续吗？',
      status: 'completed' as const,
      asksPerson: true as const,
      questionState: { revision: 1, ignored: true as const },
    })
    const first = legacyQuestion()
    const last = legacyQuestion()
    const replayId = randomUUID()
    const ignoreBody: AgentRoomQuestionControl = {
      action: 'ignore-question',
      messageId: first.id,
      requestId: replayId,
      baseRevision: 1,
    }
    await store.update(id, (record, at) => ({
      ...record,
      compactThroughRevision: 1,
      messages: [first, last],
      receipts: [
        ...record.receipts,
        {
          deviceId: 'dev_test',
          requestId: replayId,
          payloadHash: roomQuestionPayloadHash(ignoreBody.action, first.id),
          at,
          resultId: first.id,
        },
      ],
    }))

    const reopened = await AgentRoomStore.open(dir)
    const row = reopened.get(id)!
    const detail = projectRoomDetail(row)
    expect(detail.room.decision).toBeUndefined()
    expect(detail.ignoredQuestionIds).toBeUndefined()
    expect(projectRoomSummary(row).decision).toBeUndefined()
    for (const msg of detail.messages) {
      expect('asksPerson' in msg).toBe(false)
      expect('questionState' in msg).toBe(false)
    }
    expect(projectRoomDetail(row, undefined, { after: last.id })).toMatchObject({
      delta: true,
      messages: [],
    })
    // Historical receipt still replays cleanly, while new ignore/restore calls are rejected with 409.
    expect(prepareQuestionReminder(row, 'dev_test', ignoreBody)).toBeUndefined()
    expect(() => prepareQuestionReminder(row, 'dev_test', { ...ignoreBody, requestId: randomUUID() })).toThrowError(
      expect.objectContaining({ code: 'room-question-changed' }),
    )

    const fresh = Array.from({ length: AGENT_ROOM_LIMITS.messages }, () => legacyQuestion())
    const trimmed = await reopened.update(id, record => ({
      ...record,
      messages: [...record.messages, ...fresh],
    }))
    expect(projectRoomSummary(trimmed).decision).toBeUndefined()
    for (const after of [undefined, last.id]) {
      const fallback = projectRoomDetail(trimmed, undefined, { limit: AGENT_ROOM_LIMITS.initialMessages, after })
      expect(fallback.delta).toBeUndefined()
      expect(fallback.hasOlder).toBe(true)
      expect(fallback.messages).toHaveLength(40)
    }
  })

  it('keeps room UI after reopening without a backing session, and removes it with the message or room', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'latch-room-ui-'))
    tempDirs.push(dir)
    const store = await AgentRoomStore.open(dir)
    const { id } = await store.create({
      title: '交互视图',
      memberIds: ['general'],
      receipt: { deviceId: 'dev_test', requestId: 'req-create-ui', payloadHash: 'a'.repeat(64) },
    })
    const ids = [newRoomMessageId(), newRoomMessageId()]
    for (const messageId of ids) {
      await store.update(
        id,
        (record, at) => ({
          ...record,
          messages: [
            ...record.messages,
            {
              id: messageId,
              at,
              author: { kind: 'agent', agentId: 'general', harnessId: 'standard', sessionId: 'retired' },
              text: '摘要',
              status: 'completed',
              hasUi: true,
            },
          ],
        }),
        {
          ui: {
            messageId,
            cards: [{ messageId: 'tool:1', document: { version: 1, kind: 'declarative', blocks: [{ type: 'text', text: messageId }] } }],
          },
        },
      )
    }
    const restored = await AgentRoomStore.open(dir)
    const [first, second] = ids as [string, string]
    expect(await restored.readUi(id, first)).toMatchObject({ cards: [{ document: { blocks: [{ text: first }] } }] })
    await restored.update(id, record => ({ ...record, messages: record.messages.slice(1) }))
    await expect(restored.readUi(id, first)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await restored.readUi(id, second)).toMatchObject({ cards: [{ document: { blocks: [{ text: second }] } }] })
    await restored.delete(id)
    await expect(restored.readUi(id, second)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.each([
    '@小满 @老周 各自给一份实现建议',
    '@小满 负责前端，@老周 负责后端单测',
    '@小满 请给出改造方案并交给 @老周 复核',
    '@小满 先修复边界，完成后 @老周 验收',
    '@小满 看 3 月之后的数据，@老周 看之前的',
    '@小满 strengthen the tests, @老周 write docs',
    '@小满 写完之后 @老周 来审',
    '@小满 fix it, then @老周 review',
    '@小满 @老周 评审，最后 @小满 汇总',
  ])('addresses every named member once regardless of the requested work order: %s', text => {
    const candidates = [
      { id: 'agt_1', name: '小满' },
      { id: 'agt_2', name: '老周' },
    ]
    expect(resolveMentionDispatchTargets(text, candidates)).toEqual({
      mentions: ['agt_1', 'agt_2'],
      targets: ['agt_1', 'agt_2'],
      parallel: true,
    })
  })

  it('resolves all three reviewers in mention order and ignores repeated or code-quoted addresses', () => {
    const candidates = [
      { id: 'architect', name: '专业架构师' },
      { id: 'review', name: '专业 Reviewer' },
      { id: 'score', name: '专业评分王' },
    ]
    const text =
      '@专业 Reviewer @专业架构师 @专业评分王 可以整体帮我 review 下我们现在的改动对于线上 agent 服务是否存在影响，然后让 reviewer 汇总一下结论'
    expect(resolveMentionDispatchTargets(text, candidates)).toEqual({
      mentions: ['review', 'architect', 'score'],
      targets: ['review', 'architect', 'score'],
      parallel: true,
    })
    expect(resolveMentionDispatchTargets('@专业 Reviewer 看看 `@专业架构师` 的例子，@专业 reviewer 汇总', candidates)).toEqual({
      mentions: ['review'],
      targets: ['review'],
      parallel: false,
    })
  })

  it('sends the newest person message whole and keeps a floor of earlier context', () => {
    const names = new Map([['agt_1', '小满']])
    const roster = [{ agentId: 'agt_1', name: '小满', harnessLabel: 'Coder', isSelf: true }]
    const long = `${'需求细节'.repeat(700)}最后一条要求`
    const latest = {
      id: newRoomMessageId(),
      at: '2026-12-18T00:02:00.000Z',
      author: { kind: 'person' as const, deviceId: 'd1' },
      text: long,
    }
    const earlier = {
      id: newRoomMessageId(),
      at: '2026-12-18T00:01:00.000Z',
      author: { kind: 'person' as const, deviceId: 'd1' },
      text: '更早的背景',
    }
    for (const mode of ['full', 'delta'] as const) {
      const prompt = buildRoomTurnPrompt({
        room: { title: '联调房', relayLimit: 6, consecutiveBotTurns: 0 },
        recipient: roster[0]!,
        roster,
        recentMessages: [earlier, latest],
        trigger: latest,
        triggerKind: 'latest',
        agentNames: names,
        isRelay: false,
        mode,
      })
      expect(prompt).toContain('用户的最新消息（全文）：')
      expect(prompt).toContain('最后一条要求')
      expect(prompt).toContain('更早的背景')
      expect(prompt).toContain('请直接回应用户的最新消息。')
      expect(prompt).not.toContain('本次重试的原消息')
      expect(prompt).toContain('[[LATCH_NO_REPLY]]')
    }
  })

  it('recognises a reply that is only the no-reply marker', () => {
    expect(isRoomNoReply('[[LATCH_NO_REPLY]]')).toBe(true)
    expect(isRoomNoReply('  **[[latch_no_reply]]**。\n')).toBe(true)
    expect(isRoomNoReply('没有补充 [[LATCH_NO_REPLY]]')).toBe(false)
    expect(isRoomNoReply('写 `[[LATCH_NO_REPLY]]` 表示没有补充，这里我有补充。')).toBe(false)
    expect(isRoomNoReply('')).toBe(false)
    expect(holdsPendingRoomMarkerPrefix('[[LATCH_NO', ['[[LATCH_NO_REPLY]]'])).toBe(true)
    expect(holdsPendingRoomMarkerPrefix('[[LATCH_NO_REPLY]]', ['[[LATCH_NO_REPLY]]'])).toBe(true)
    expect(holdsPendingRoomMarkerPrefix('好的，我来看', ['[[LATCH_NO_REPLY]]'])).toBe(false)
  })

  it('builds compact delta prompts for reused sessions and validates file references', () => {
    const names = new Map([['agt_1', '小满']])
    const roster = [{ agentId: 'agt_1', name: '小满', harnessLabel: 'Coder', isSelf: true }]
    const full = buildRoomTurnPrompt({
      room: { title: '联调房', relayLimit: 6, consecutiveBotTurns: 0 },
      recipient: roster[0]!,
      roster,
      recentMessages: [
        { id: newRoomMessageId(), at: '2026-12-18T00:00:00.000Z', author: { kind: 'person', deviceId: 'd1' }, text: '第一条' },
      ],
      agentNames: names,
      isRelay: false,
      mode: 'full',
    })
    const delta = buildRoomTurnPrompt({
      room: { title: '联调房', relayLimit: 6, consecutiveBotTurns: 0 },
      recipient: roster[0]!,
      roster,
      recentMessages: [
        { id: newRoomMessageId(), at: '2026-12-18T00:01:00.000Z', author: { kind: 'person', deviceId: 'd1' }, text: '第二条增量' },
      ],
      agentNames: names,
      fileRefs: [{ root: 'w1', path: 'src/app.ts' }],
      replyTo: { speaker: '老周', text: '请看边界' },
      isRelay: false,
      mode: 'delta',
    })
    expect(full).toContain('聊天室成员：')
    expect(full).toContain('协作约定：')
    expect(delta).not.toContain('聊天室成员：')
    expect(delta).not.toContain('协作约定：')
    expect(delta).toContain('第二条增量')
    expect(delta).toContain('@w1:src/app.ts')
    expect(delta).toContain('引用自 [老周]')

    expect(sanitizeRoomFileRefs([{ root: 'w1', path: 'src/index.ts' }])).toEqual([{ root: 'w1', path: 'src/index.ts' }])
    expect(() => sanitizeRoomFileRefs([{ root: 'w1', path: '../etc/passwd' }])).toThrow()
  })
})

describe('Host Agent Chat Rooms integration', () => {
  it('pins a reviewed audience, relays in order and distinguishes ignoring a question from explicitly answering it', SLOW, async () => {
    const host = await startTestHost({ demo: false })
    hosts.push(host)
    const owner = await host.enroll({ listener: 'unix' })
    const create = async (id: string, name: string, answers: (string | { text: string; until: string })[]) => {
      const file = join(host.root, id + '-answers.json')
      await writeFile(file, JSON.stringify(answers))
      const harness = await owner.confirmed('agents', {
        method: 'POST',
        body: {
          id,
          name,
          command: process.execPath,
          args: [FAKE_ACP_AGENT],
          env: { FAKE_ACP_REPLY_QUEUE: file },
        },
      })
      expect(harness.status).toBe(201)
      const response = await owner.request('custom-agents', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          name,
          description: '评审',
          harnessId: id,
          mode: 'agent',
          instructions: '检查边界条件。',
          skills: [],
        },
      })
      expect(response.status).toBeLessThan(300)
      const result = (await response.json()) as { id?: string; agent?: { id: string } }
      return result.id ?? result.agent!.id
    }
    const gate = join(host.root, 'late-question')
    const a = await create('ux-acp', '阿岚', ['我建议保留语境。@旁观 请检查。', { text: '@你 需要记住上次的位置吗？', until: gate }])
    const b = await create('qa-acp', '阿白', [
      '@你 回退到前一条还是下一条？ @阿岚 请继续。',
      '前后都没有时显示空状态。',
      '@你 要保留筛选吗？',
    ])
    const other = await create('observer-acp', '旁观', ['不应出现在讨论里。'])
    // A duplicate outside this room must not be silently selected or invited by an unqualified mention.
    await create('also-qa-acp', '阿白', ['同名的另一位不应被邀请。'])
    const audience = [a, b]
    const created = await owner.json<{ room: AgentRoomDetail }>('agent-rooms', {
      method: 'POST',
      body: { requestId: randomUUID(), title: '验收讨论', memberIds: audience },
    })
    const path = 'agent-rooms/' + created.room.room.id
    const room = () => owner.json<AgentRoomDetail>(path)
    const send = (body: unknown) => owner.request(path + '/messages', { method: 'POST', body })
    const plan = { mode: 'relay', audience, responders: [a, b], workspaceId: null }
    expect((await send({ requestId: randomUUID(), text: '@找不到 请回复' })).status).toBe(409)
    const ambiguous = await send({ requestId: randomUUID(), text: '@阿白 请核对。' })
    expect(ambiguous.status).toBe(409)
    expect(await ambiguous.json()).toMatchObject({ error: 'room-address-ambiguous' })
    const post = { requestId: randomUUID(), plan, text: '引文里提到 @旁观 和 @阿白，不要邀请其他人。请按指定顺序回应。' }
    expect((await send({ ...post, plan: { ...plan, audience: [a, b, other] } })).status).toBe(409)
    expect((await send({ ...post, plan: { ...plan, responders: [a, a] } })).status).toBe(400)
    expect((await send({ ...post, sessionRefs: ['foreign'] })).status).toBe(400)
    expect((await room()).messages).toHaveLength(0)
    const note = { requestId: randomUUID(), text: '先记录一条线索。', postOnly: { workspaceId: null, audience } }
    expect((await send({ ...note, targetAgentId: a })).status).toBe(400)
    expect((await send({ ...note, plan })).status).toBe(400)
    expect((await send({ ...note, postOnly: { workspaceId: null, audience: [a] } })).status).toBe(409)
    expect((await send(note)).status).toBe(201)
    expect((await send(note)).status).toBe(200)
    expect((await send({ requestId: note.requestId, text: note.text })).status).toBe(409)
    const noted = await room()
    expect(noted.messages).toHaveLength(1)
    expect(noted.messages[0]).toMatchObject({ author: { kind: 'person' }, text: note.text, letter: 'chat' })
    expect(noted.members.some(m => m.sessionId)).toBe(false)
    expect((await send(post)).status).toBe(201)
    const settledRelay = await waitFor(async () => {
      const row = await room()
      const done = row.messages.filter(m => m.author.kind === 'agent' && m.status === 'completed')
      return done.length >= 2 ? row : undefined
    })
    expect(settledRelay.room.memberIds).toEqual(audience)
    expect(settledRelay.room.decision).toBeUndefined()
    const messages = settledRelay.messages.filter(m => m.author.kind === 'agent')
    expect(messages.map(m => m.author.kind === 'agent' && m.author.agentId)).toEqual([a, b])
    expect(messages[1]).toMatchObject({ triggerMessageId: messages[0]!.id })
    expect(messages[1]!.asksPerson).toBeUndefined()
    const id = messages[1]!.id
    expect((await send(post)).status).toBe(200)
    expect((await owner.request(path + '/attend', { method: 'POST', body: { opened: true, messageIds: [id] } })).ok).toBe(true)
    const follow = {
      requestId: randomUUID(),
      text: '如果两边都不存在呢？',
      replyToId: id,
      plan: { ...plan, mode: 'clarify', responders: [b] },
    }
    const control = (body: unknown) => owner.request(path + '/control', { method: 'POST', body })
    const lookup = (body: unknown) => owner.json('agent-context/receipt', { method: 'POST', body })
    const ignore = {
      requestId: randomUUID(),
      action: 'ignore-question',
      messageId: id,
      baseRevision: settledRelay.room.revision,
      after: id,
    }
    const receipt = { requestId: ignore.requestId, kind: ignore.action, messageId: id, roomId: settledRelay.room.id }
    const viewer = await host.enroll({ listener: 'unix', scopes: ['view'], dataScope: 'all' })
    const work = await host.enroll({ listener: 'loopback-tcp', scopes: ['view', 'run'], dataScope: 'work' })
    expect((await work.json<AppSnapshot>('snapshot')).catalog?.features?.roomQuestionDismissal).toBeUndefined()
    expect((await owner.json<AppSnapshot>('snapshot')).catalog?.features?.roomQuestionDismissal).toBeUndefined()
    for (const device of [viewer, work]) {
      expect((await device.request(path + '/control', { method: 'POST', body: ignore })).status).toBe(403)
      expect((await device.request('agent-context/receipt', { method: 'POST', body: receipt })).status).toBe(403)
    }
    expect((await control({ ...ignore, messageId: undefined })).status).toBe(400)
    expect((await control({ ...ignore, baseRevision: undefined })).status).toBe(400)
    expect((await control({ ...ignore, after: 'bad' })).status).toBe(400)
    expect((await control({ ...ignore, agentId: b })).status).toBe(400)
    // Retired question dismissal and `clarify` return 409 `room-question-changed`.
    expect(await (await control(ignore)).json()).toMatchObject({ error: 'room-question-changed' })
    expect(await (await send(follow)).json()).toMatchObject({ error: 'room-question-changed' })

    // `decision` works on ANY completed member reply without requiring `asksPerson`.
    const save = {
      requestId: randomUUID(),
      text: '回到前一条。@旁观 只是引用。',
      replyToId: id,
      plan: { ...plan, mode: 'decision', responders: [] },
    }
    const both = await Promise.all([send(save), send(save)])
    expect(both.every(x => x.ok)).toBe(true)
    const rows = await room()
    expect(rows.room.decision).toBeUndefined()
    expect(rows.messages.filter(m => m.plan?.mode === 'decision')).toHaveLength(1)
    expect(rows.messages.at(-1)?.text).toBe(save.text)
    const identify = { kind: 'post', requestId: save.requestId, roomId: rows.room.id, mode: 'decision', replyToId: id }
    expect(await lookup(identify)).toEqual({ kind: 'post', requestId: save.requestId, recorded: true })
    expect(await lookup({ ...identify, mode: 'clarify' })).toMatchObject({ recorded: false })
    expect(await lookup({ ...identify, replyToId: messages[0]!.id })).toMatchObject({ recorded: false })
    const task = { requestId: randomUUID(), roomId: rows.room.id, messageId: rows.messages.at(-1)!.id }
    await owner.json('work/items', {
      method: 'POST',
      body: {
        requestId: task.requestId,
        title: '回退规则',
        projectId: 'default',
        roomSource: { roomId: task.roomId, messageId: task.messageId },
      },
    })
    expect(await lookup({ ...task, kind: 'task' })).toEqual({ kind: 'task', requestId: task.requestId, recorded: true })
    expect(await lookup({ ...task, kind: 'task', messageId: id })).toMatchObject({ recorded: false })
    expect(rows.messages.filter(m => m.author.kind === 'agent')).toHaveLength(2)
    expect(rows.room.memberIds).toEqual(audience)
    // Recording a second distinct decision against the same reply is rejected, while `messages[0]` is still undecided and eligible!
    expect((await send({ ...save, requestId: randomUUID() })).status).toBe(409)
    expect((await send({ ...save, text: '其他决定' })).status).toBe(409)
    expect((await send({ ...save, requestId: randomUUID(), replyToId: messages[0]!.id, text: '记录第一条回复的决定' })).status).toBe(201)
    expect(
      (await owner.request(path + '/control', { method: 'POST', body: { action: 'retry', agentId: b, requestId: randomUUID() } })).status,
    ).toBe(409)
    await writeFile(gate, 'ready')
  })

  it(
    'does not treat question marks in titles or reports as asksPerson, dispatches @mentions normally, and writes a system line when an @mention cannot run',
    SLOW,
    async () => {
      const host = await startTestHost({ demo: false })
      hosts.push(host)
      const owner = await host.enroll({ listener: 'unix' })
      const makeMember = async (id: string, name: string, replies: unknown[]) => {
        const file = join(host.root, `${id}.json`)
        await writeFile(file, JSON.stringify(replies))
        expect(
          (
            await owner.confirmed('agents', {
              method: 'POST',
              body: {
                id,
                name,
                command: process.execPath,
                args: [FAKE_ACP_AGENT],
                env: { FAKE_ACP_REPLY_QUEUE: file },
              },
            })
          ).status,
        ).toBe(201)
        const res = await owner.json<{ id?: string; agent?: { id: string } }>('custom-agents', {
          method: 'POST',
          body: { requestId: randomUUID(), name, description: name, harnessId: id, mode: 'agent', instructions: name, skills: [] },
        })
        return res.id ?? res.agent!.id
      }

      const reviewerId = await makeMember('qmark-rev-acp', '专业 Reviewer', [
        '宣传片《登录修好了吗？》分镜与 @你 的反馈已对齐，@Latch 推荐官 请按最终方案开工。',
        '[[LATCH_NO_REPLY]]',
        '单人选定轮里顺带 @Latch 推荐官 看一眼。',
      ])
      const recommenderId = await makeMember('qmark-rec-acp', 'Latch 推荐官', ['推荐官已收到并开工完成。'])

      const created = await owner.json<{ room: AgentRoomDetail }>('agent-rooms', {
        method: 'POST',
        body: { requestId: randomUUID(), title: '片名问号不拦截交接房', memberIds: [reviewerId, recommenderId] },
      })
      const roomId = created.room.room.id

      // 1. Report quoting movie title with `?` and `@你` does NOT set `asksPerson` or `room.decision`, and wakes `@Latch 推荐官` (then returns to Reviewer)!
      await owner.request(`agent-rooms/${roomId}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: '@专业 Reviewer 请同步最新分镜结论并转交' },
      })
      const afterHandoff = await waitFor(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
        const done = d.messages.filter(m => m.author.kind === 'agent' && m.status === 'completed')
        return (d.room.activeSpeakers?.length ?? 0) === 0 && done.length >= 3 ? d : undefined
      })
      expect(afterHandoff.room.decision).toBeUndefined()
      const agentMsgs = afterHandoff.messages.filter(m => m.author.kind === 'agent')
      expect(agentMsgs[0]!.asksPerson).toBeUndefined()
      expect(agentMsgs[1]!.author.kind === 'agent' && agentMsgs[1]!.author.agentId).toBe(recommenderId)
      expect(agentMsgs[1]!.text).toBe('推荐官已收到并开工完成。')

      // 2. When a manual `single` plan constrains responders so `@Latch 推荐官` is NOT woken, a system line is always written!
      await owner.request(`agent-rooms/${roomId}/messages`, {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          text: '本次只让 Reviewer 回答',
          plan: { mode: 'single', audience: [reviewerId, recommenderId], responders: [reviewerId], workspaceId: null },
        },
      })
      const afterHeldPlan = await waitFor(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
        return d.messages.filter(m => m.author.kind === 'agent' && m.status === 'completed').length >= 4
          && d.messages.some(m => m.author.kind === 'system' && m.text.includes('Latch 推荐官'))
          ? d
          : undefined
      })
      expect(afterHeldPlan.messages.filter(m => m.author.kind === 'agent')).toHaveLength(4)
      expect(afterHeldPlan.messages.filter(m => m.author.kind === 'system').at(-1)?.text).toContain('专业 Reviewer @ 了 Latch 推荐官')
    },
  )

  it(
    'supports group chat rooms, auto-invite, detached private sessions, @mention auto-relay, anti-loop limit, mid-task handoff, live steer, dataScope gating, and secret-free audit',
    SLOW,
    async () => {
      const host = await startTestHost({ demo: false })
      hosts.push(host)

      const owner = await host.enroll({ listener: 'unix' })
      const workDevice = await host.enroll({
        listener: 'loopback-tcp',
        scopes: ['view', 'run'],
        dataScope: 'work',
      })

      // Register two deterministic ACP Harnesses.
      const coderReplies = join(host.root, 'coder-replies.json')
      await writeFile(
        coderReplies,
        JSON.stringify([
          {
            text: '我已拆解重构方案并完成第一版，@老周 请帮我审查边界条件。',
            ui: { title: '工作量', blocks: [{ type: 'text', text: 'room-card-detail' }] },
          },
          '收到补充说明，已调整边界逻辑，@老周 请做最终复核。',
          '[[LATCH_NO_REPLY]]',
          '小满并行方案：先抽离存储层接口。',
          '[[LATCH_NO_REPLY]]',
          '小满重试结果：已重新核验通过。',
          '小满跟进：已复核无遗漏。',
        ]),
      )
      const reviewerReplies = join(host.root, 'reviewer-replies.json')
      await writeFile(
        reviewerReplies,
        JSON.stringify([
          '审查完成，发现一处空值处理需要补充，@小满 请再补一条用例。',
          '老周跟进：已确认无新增风险。',
          '收到直插纠偏指令，已补充验证说明。',
          '老周并行方案：建议补齐并发冲突用例。',
          '老周确认：引用回复已核对无遗漏。',
        ]),
      )

      expect(
        (
          await owner.confirmed('agents', {
            method: 'POST',
            body: {
              id: 'coder-acp',
              name: 'Coder ACP',
              command: process.execPath,
              args: [FAKE_ACP_AGENT],
              env: { FAKE_ACP_REPLY_QUEUE: coderReplies },
            },
          })
        ).status,
      ).toBe(201)

      expect(
        (
          await owner.confirmed('agents', {
            method: 'POST',
            body: {
              id: 'reviewer-acp',
              name: 'Reviewer ACP',
              command: process.execPath,
              args: [FAKE_ACP_AGENT],
              env: { FAKE_ACP_REPLY_QUEUE: reviewerReplies },
            },
          })
        ).status,
      ).toBe(201)

      // Create two Personal Agents: 小满 (coder-acp) and 老周 (reviewer-acp).
      const createAgent = async (name: string, harnessId: string, description: string) => {
        const res = await owner.request('custom-agents', {
          method: 'POST',
          body: {
            requestId: randomUUID(),
            name,
            description,
            harnessId,
            mode: 'agent',
            instructions: `你是${name}，负责${description}。`,
            skills: [],
          },
        })
        expect(res.status).toBeLessThan(300)
        const body = (await res.json()) as { id?: string; agent?: { id: string } }
        return body.id ?? body.agent!.id
      }
      const xiaomanId = await createAgent('小满', 'coder-acp', '架构与代码实现')
      const laozhouId = await createAgent('老周', 'reviewer-acp', '代码审查与边界核验')

      // Narrower `work` device cannot see feature flag or call room endpoints.
      const workSnap = await workDevice.json<AppSnapshot>('snapshot')
      expect(workSnap.catalog?.features?.agentRooms).toBeUndefined()
      expect(workSnap.agentRooms).toBeUndefined()
      expect((await workDevice.request('agent-rooms')).status).toBe(403)

      // Full-scope owner sees `agentRooms` feature flag.
      const ownerSnap0 = await owner.json<AppSnapshot>('snapshot')
      expect(ownerSnap0.catalog?.features?.agentRooms).toBe(true)

      // Create a room with ONLY 小满 first (relayLimit: 1 to test anti-loop cap deterministically!).
      const createReqId = randomUUID()
      const createRes = await owner.request('agent-rooms', {
        method: 'POST',
        body: {
          requestId: createReqId,
          title: '核心模块重构房',
          memberIds: [xiaomanId],
          autoRelay: true,
          relayLimit: 1,
        },
      })
      expect(createRes.status).toBe(201)
      const created = (await createRes.json()) as { room: AgentRoomDetail }
      const roomId = created.room.room.id
      expect(created.room.members.map(m => m.agentId)).toEqual([xiaomanId])

      // Idempotent retry succeeds; conflicting payload returns 409.
      const replayRes = await owner.request('agent-rooms', {
        method: 'POST',
        body: {
          requestId: createReqId,
          title: '核心模块重构房',
          memberIds: [xiaomanId],
          autoRelay: true,
          relayLimit: 1,
        },
      })
      expect(replayRes.status).toBe(200)
      const conflictRes = await owner.request('agent-rooms', {
        method: 'POST',
        body: {
          requestId: createReqId,
          title: '完全不同的标题',
          memberIds: [xiaomanId],
        },
      })
      expect(conflictRes.status).toBe(409)

      // Patch room with stale baseRevision returns 409.
      const stalePatch = await owner.request(`agent-rooms/${roomId}`, {
        method: 'PATCH',
        body: { requestId: randomUUID(), baseRevision: 999, title: '不会生效' },
      })
      expect(stalePatch.status).toBe(409)

      // An explicit target starts only 小满 while the mention invites 老周,
      // then @小满 replies mentioning @老周 -> auto-relay wakes @老周 (call batch 1),
      // @老周 returns to @小满 (return, free), and @小满 calls @老周 again -> hits relayLimit=1 (`pausedReason='relay-limit'`)!
      const secretFreeText = '@小满 请先输出方案并交给 @老周 复核。'
      const postRes = await owner.request(`agent-rooms/${roomId}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: secretFreeText, targetAgentId: xiaomanId },
      })
      expect(postRes.status).toBe(201)

      const afterRelay = await waitFor<AgentRoomDetail>(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
        const agentMsgs = d.messages.filter(m => m.author.kind === 'agent' && m.status === 'completed')
        if (agentMsgs.length >= 3 && d.room.pausedReason === 'relay-limit') return d
        return undefined
      })

      // Auto-invite added 老周 automatically!
      expect(afterRelay.members.map(m => m.agentId)).toContain(laozhouId)
      const completedAgents = afterRelay.messages.filter(m => m.author.kind === 'agent' && m.status === 'completed')
      expect(completedAgents[0]?.author.kind === 'agent' && completedAgents[0].author.agentId).toBe(xiaomanId)
      expect(completedAgents[0]?.letter).toBe('handoff')
      expect(completedAgents[0]?.hasUi).toBe(true)
      expect(JSON.stringify(afterRelay)).not.toContain('room-card-detail')
      const viewPath = `agent-rooms/${roomId}/messages/${completedAgents[0]!.id}/ui`
      expect(await owner.json(viewPath)).toMatchObject({
        cards: [{ document: { title: '工作量', blocks: [{ type: 'text', text: 'room-card-detail' }] } }],
      })
      expect((await workDevice.request(viewPath)).status).toBe(403)
      expect((await owner.request(`agent-rooms/${roomId}/messages/${completedAgents[1]!.id}/ui`)).status).toBe(404)
      expect(completedAgents[1]?.author.kind === 'agent' && completedAgents[1].author.agentId).toBe(laozhouId)
      expect(completedAgents[1]?.relayDepth).toBe(1)
      // Only the step that reached the limit waits. The room's own switch stays as the person left it.
      expect(afterRelay.room.autoRelay).toBe(true)
      expect(afterRelay.room.pausedReason).toBe('relay-limit')
      expect(afterRelay.room.held).toHaveLength(1)

      // Verify room sessions are tagged with `roomOf`, use persistent helper home (no throwaway `sessionFolder`),
      // stay off the board, never trigger completion notifications, and NEVER hijack customAgents.chats() slots!
      const snapMid = await owner.json<AppSnapshot>('snapshot')
      expect(snapMid.agentChats?.[xiaomanId]).toEqual({ state: 'empty' })
      expect(snapMid.agentChats?.[laozhouId]).toEqual({ state: 'empty' })
      expect(snapMid.agentRooms?.some((r: AgentRoomSummary) => r.id === roomId && r.pausedReason === 'relay-limit')).toBe(true)

      const xiaomanTaskMid = snapMid.tasks.find(t => t.id === afterRelay.members.find(m => m.agentId === xiaomanId)?.sessionId)
      const laozhouTaskMid = snapMid.tasks.find(t => t.id === afterRelay.members.find(m => m.agentId === laozhouId)?.sessionId)
      expect(xiaomanTaskMid?.roomOf).toEqual({ roomId, agentId: xiaomanId })
      expect(laozhouTaskMid?.roomOf).toEqual({ roomId, agentId: laozhouId })
      expect(xiaomanTaskMid?.board?.card).toBeUndefined()
      expect(laozhouTaskMid?.board?.card).toBeUndefined()
      expect(xiaomanTaskMid?.sessionFolder).toBeUndefined()
      expect(laozhouTaskMid?.sessionFolder).toBeUndefined()

      // Room backing sessions MUST NOT emit ready/problem completion notifications into HostNotificationHub!
      const roomSessionSet = new Set([xiaomanTaskMid!.id, laozhouTaskMid!.id])
      const leakedNotifs = (snapMid.notifications?.items ?? []).filter(
        item => item.sessionId && roomSessionSet.has(item.sessionId) && item.category !== 'decision',
      )
      expect(leakedNotifs).toEqual([])

      // Global search excludes room backing sessions.
      const searchRes = await owner.request('search', { method: 'POST', body: { q: '核心模块' } })
      expect(searchRes.status).toBe(200)
      const searchHits = (await searchRes.json()) as { hits: Array<{ sessionId: string }> }
      expect(searchHits.hits.some(hit => roomSessionSet.has(hit.sessionId))).toBe(false)

      // Work device still sees neither the room nor the private detached backing sessions!
      const workSnapMid = await workDevice.json<AppSnapshot>('snapshot')
      expect(workSnapMid.agentRooms).toBeUndefined()
      const memberSessionIds = afterRelay.members.map(m => m.sessionId).filter(Boolean)
      expect(memberSessionIds.length).toBe(2)
      for (const sid of memberSessionIds) {
        expect(workSnapMid.tasks.some(t => t.id === sid)).toBe(false)
      }

      // 1-click `continue-limit` resumes the pending relay to @老周 (and returns cleanly to @小满)!
      const contRes = await owner.request(`agent-rooms/${roomId}/control`, {
        method: 'POST',
        body: { requestId: randomUUID(), action: 'continue-limit' },
      })
      expect(contRes.status).toBe(200)
      const afterContinue = await waitFor<AgentRoomDetail>(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
        const done = d.messages.filter(m => m.author.kind === 'agent' && m.status === 'completed')
        return (d.room.activeSpeakers?.length ?? 0) === 0 && done.length >= 5 ? d : undefined
      })
      expect(afterContinue.room.pausedReason).toBeUndefined()
      expect(afterContinue.messages.filter(m => m.author.kind === 'agent' && m.status === 'completed')).toHaveLength(5)

      // Direct side-thread live steering sends prompt straight to 老周's detached session!
      const laozhouSessionId = afterContinue.members.find(m => m.agentId === laozhouId)!.sessionId!
      const steerRes = await owner.request(`agent-rooms/${roomId}/steer`, {
        method: 'POST',
        body: { requestId: randomUUID(), sessionId: laozhouSessionId, text: '补充核验一下空字符串分支' },
      })
      expect(steerRes.status).toBe(200)
      const steeredDetail = await waitFor<TaskDetail>(async () => {
        const td = await owner.json<TaskDetail>(`tasks/${laozhouSessionId}`)
        return td.summary.status === 'idle'
          && td.messages.some(m => m.text.includes('补充核验一下空字符串分支'))
          && td.messages.some(m => m.text.includes('收到直插纠偏指令'))
          ? td
          : undefined
      })
      expect(steeredDetail.messages.some(m => m.text.includes('补充核验一下空字符串分支'))).toBe(true)

      // Verify incremental `?after=<id>` delta sync returns only newer messages.
      const anchorId = afterContinue.messages[0]!.id
      const deltaRes = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}?after=${anchorId}`)
      expect(deltaRes.delta).toBe(true)
      expect(deltaRes.messages.some(m => m.id === anchorId)).toBe(false)
      expect(deltaRes.messages.length).toBe(afterContinue.messages.length - 1)

      // The same text without an explicit target starts both members directly, before either can hand off.
      const parallelPost = await owner.request(`agent-rooms/${roomId}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: secretFreeText },
      })
      expect(parallelPost.status).toBe(201)
      const posted = (await parallelPost.json()) as { room: AgentRoomDetail; message: AgentRoomMessage }
      expect(posted.room.messages.filter(m => m.triggerMessageId === posted.message.id)).toMatchObject([
        { author: { agentId: xiaomanId } },
        { author: { agentId: laozhouId } },
      ])
      const afterParallel = await waitFor<AgentRoomDetail>(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
        const doneTexts = d.messages.filter(m => m.author.kind === 'agent' && m.status === 'completed').map(m => m.text)
        if (
          (d.room.activeSpeakers?.length ?? 0) === 0
          && doneTexts.some(t => t.includes('小满并行方案'))
          && doneTexts.some(t => t.includes('老周并行方案'))
        )
          return d
        return undefined
      })
      // Confirm delta prompt was sent on 小满's reused session (did NOT re-include the full roster preamble).
      const xiaomanSessionId = afterParallel.members.find(m => m.agentId === xiaomanId)!.sessionId!
      const xiaomanSession = await owner.json<TaskDetail>(`tasks/${xiaomanSessionId}`)
      const deltaPrompts = xiaomanSession.messages.filter(m => m.role === 'user' && m.text.startsWith('聊天室「'))
      expect(deltaPrompts.length).toBeGreaterThanOrEqual(1)

      // A follow-up that quotes a local room member without `@` routes directly to that quoted member.
      const quoted = afterParallel.messages.findLast(m => m.author.kind === 'agent' && m.author.agentId === laozhouId)!
      expect(afterParallel.room.replies).toEqual({ mode: 'one', agentId: xiaomanId })
      const doneBefore = afterParallel.messages.filter(m => m.author.kind === 'agent' && m.status === 'completed').length
      const followUp = await owner.request(`agent-rooms/${roomId}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: '好的，确认一下没有遗漏？', replyToId: quoted.id },
      })
      expect(followUp.status).toBe(201)
      const afterFollowUp = await waitFor<AgentRoomDetail>(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
        const done = d.messages.filter(m => m.author.kind === 'agent' && m.status === 'completed')
        return (d.room.activeSpeakers?.length ?? 0) === 0 && done.length > doneBefore ? d : undefined
      })
      const answered = afterFollowUp.messages.find(m => m.replyToId === quoted.id)!
      const starters = afterFollowUp.messages.filter(m => m.author.kind === 'agent' && m.triggerMessageId === answered.id)
      expect(starters.map(m => m.author.kind === 'agent' && m.author.agentId)).toEqual([laozhouId])

      // One-click retry control re-dispatches a member cleanly.
      const completedBeforeRetry = afterFollowUp.messages.filter(m => m.author.kind === 'agent' && m.status === 'completed').length
      const retryRes = await owner.request(`agent-rooms/${roomId}/control`, {
        method: 'POST',
        body: { requestId: randomUUID(), action: 'retry', agentId: xiaomanId },
      })
      expect(retryRes.status).toBe(200)
      await waitFor<AgentRoomDetail>(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
        const done = d.messages.filter(m => m.author.kind === 'agent' && m.status === 'completed')
        return (d.room.activeSpeakers?.length ?? 0) === 0 && done.length > completedBeforeRetry ? d : undefined
      })

      // Mid-task Harness Handoff switches 小满 in this room to `reviewer-acp` and retires 小满's old backing session!
      const handoffRes = await owner.request(`agent-rooms/${roomId}/members/${xiaomanId}/handoff`, {
        method: 'POST',
        body: { requestId: randomUUID(), harnessId: 'reviewer-acp' },
      })
      expect(handoffRes.status).toBe(200)
      const handedOff = (await handoffRes.json()) as AgentRoomDetail
      const updatedXiaoman = handedOff.members.find(m => m.agentId === xiaomanId)
      expect(updatedXiaoman?.harnessOverride).toBe('reviewer-acp')
      expect(updatedXiaoman?.sessionId).toBeUndefined()
      expect(handedOff.messages.at(-1)?.letter).toBe('handoff')

      const snapAfterHandoff = await owner.json<AppSnapshot>('snapshot')
      expect(snapAfterHandoff.tasks.some(t => t.id === xiaomanSessionId)).toBe(false)
      expect(snapAfterHandoff.tasks.some(t => t.id === laozhouSessionId)).toBe(true)

      // Delete room cleanly and verify ALL remaining backing sessions are retired!
      const delRes = await owner.request(`agent-rooms/${roomId}`, { method: 'DELETE' })
      expect(delRes.status).toBe(200)
      expect((await owner.request(`agent-rooms/${roomId}`)).status).toBe(404)

      const snapAfterDelete = await owner.json<AppSnapshot>('snapshot')
      expect(snapAfterDelete.tasks.some(t => t.id === xiaomanSessionId || t.id === laozhouSessionId)).toBe(false)

      // Audit log on disk contains all 4 room actions and ZERO plaintext message content!
      const rawAudit = await readFile(join(host.dataDir, 'audit', 'audit.jsonl'), 'utf8')
      const auditEvents = rawAudit
        .trim()
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line) as { action: string; detail: Record<string, unknown> })
      const roomAudits = auditEvents.filter(e => e.action.startsWith('agent.room.'))
      const actionSet = new Set(roomAudits.map(e => e.action))
      expect(actionSet.has('agent.room.changed')).toBe(true)
      expect(actionSet.has('agent.room.posted')).toBe(true)
      expect(actionSet.has('agent.room.handoff')).toBe(true)
      expect(actionSet.has('agent.room.control')).toBe(true)
      expect(rawAudit).not.toContain(secretFreeText)
      expect(rawAudit).not.toContain('补充核验一下空字符串分支')
    },
  )

  it(
    'preserves a Personal Agent configured permission mode in room sessions (gated by device scopes) and updates mode in-place',
    SLOW,
    async () => {
      const host = await startTestHost({ demo: true })
      hosts.push(host)

      const owner = await host.enroll({ listener: 'unix' })
      const runOnlyOwner = await host.enroll({
        listener: 'loopback-tcp',
        scopes: ['view', 'run'],
        dataScope: 'all',
      })

      const createRes = await owner.request('custom-agents', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          name: '自动执行助手',
          description: '按规则自动放行工作区读写',
          harnessId: 'standard',
          mode: 'agent',
          engineOptions: { mode: 'rule' },
          instructions: '你是自动执行助手。',
          skills: [],
        },
      })
      expect(createRes.status).toBeLessThan(300)
      const createdAgent = (await createRes.json()) as { id?: string; agent?: { id: string } }
      const agentId = createdAgent.id ?? createdAgent.agent!.id

      // 1. Full-scope owner starts room turn -> backing session inherits the Agent's explicit `rule` permission mode!
      const roomRes = await owner.request('agent-rooms', {
        method: 'POST',
        body: { requestId: randomUUID(), title: '权限继承房', memberIds: [agentId] },
      })
      expect(roomRes.status).toBe(201)
      const room = ((await roomRes.json()) as { room: AgentRoomDetail }).room
      const roomId = room.room.id

      expect(
        (
          await owner.request(`agent-rooms/${roomId}/messages`, {
            method: 'POST',
            body: { requestId: randomUUID(), text: '帮我确认一下当前权限档位' },
          })
        ).status,
      ).toBe(201)

      const settled = await waitFor<AgentRoomDetail>(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
        return d.messages.some(m => m.author.kind === 'agent' && m.status === 'completed') ? d : undefined
      })
      const sid = settled.members.find(m => m.agentId === agentId)!.sessionId!
      const detail1 = await owner.json<TaskDetail>(`tasks/${sid}`)
      expect(detail1.summary.roomOf).toEqual({ roomId, agentId })
      expect(detail1.config?.find(opt => opt.id === 'mode')?.currentValue).toBe('rule')

      // 2. Switching permission mode on the same Harness while idle updates the existing session IN PLACE (no extra session spawned)!
      const modeRes = await owner.request(`agent-rooms/${roomId}/members/${agentId}/handoff`, {
        method: 'POST',
        body: { requestId: randomUUID(), harnessId: 'standard', mode: 'plan' },
      })
      expect(modeRes.status).toBe(200)
      const afterMode = (await modeRes.json()) as AgentRoomDetail
      expect(afterMode.members.find(m => m.agentId === agentId)?.sessionId).toBe(sid)
      expect(afterMode.members.find(m => m.agentId === agentId)?.modeOverride).toBe('plan')
      const detail2 = await owner.json<TaskDetail>(`tasks/${sid}`)
      expect(detail2.config?.find(opt => opt.id === 'mode')?.currentValue).toBe('plan')

      // 3. A device lacking `approve:standard` cannot set `rule` mode explicitly (403) and safely falls back to `ask` on start!
      const deniedMode = await runOnlyOwner.request(`agent-rooms/${roomId}/members/${agentId}/handoff`, {
        method: 'POST',
        body: { requestId: randomUUID(), harnessId: 'standard', mode: 'rule' },
      })
      expect(deniedMode.status).toBe(403)

      const narrowRoomRes = await runOnlyOwner.request('agent-rooms', {
        method: 'POST',
        body: { requestId: randomUUID(), title: '窄权限房', memberIds: [agentId] },
      })
      expect(narrowRoomRes.status).toBe(201)
      const narrowRoomId = ((await narrowRoomRes.json()) as { room: AgentRoomDetail }).room.room.id
      expect(
        (
          await runOnlyOwner.request(`agent-rooms/${narrowRoomId}/messages`, {
            method: 'POST',
            body: { requestId: randomUUID(), text: '窄权限设备发言' },
          })
        ).status,
      ).toBe(201)
      const narrowSettled = await waitFor<AgentRoomDetail>(async () => {
        const d = await runOnlyOwner.json<AgentRoomDetail>(`agent-rooms/${narrowRoomId}`)
        return d.messages.some(m => m.author.kind === 'agent' && m.status === 'completed') ? d : undefined
      })
      const narrowSid = narrowSettled.members.find(m => m.agentId === agentId)!.sessionId!
      const narrowDetail = await owner.json<TaskDetail>(`tasks/${narrowSid}`)
      expect(narrowDetail.config?.find(opt => opt.id === 'mode')?.currentValue).toBe('ask')
    },
  )

  it(
    'applies ACP full-access permission mode from both ~mode and mode engineOptions on Turn 1 and auto-upgrades stale read-only room sessions when Agent settings change',
    SLOW,
    async () => {
      const host = await startTestHost({ demo: false })
      hosts.push(host)

      const owner = await host.enroll({ listener: 'unix' })
      const repliesFile = join(host.root, 'acp-mode-replies.json')
      await writeFile(
        repliesFile,
        JSON.stringify([
          '第一轮已按完整权限执行。',
          '第二轮用 mode 键也按完整权限执行。',
          '旧会话初始在只读模式运行。',
          '权限升级后已自动同步到完整权限运行。',
        ]),
      )

      expect(
        (
          await owner.confirmed('agents', {
            method: 'POST',
            body: {
              id: 'codex-like-acp',
              name: 'Codex-like ACP',
              command: process.execPath,
              args: [FAKE_ACP_AGENT],
              env: {
                FAKE_ACP_CONFIG: 'options',
                FAKE_ACP_MODES: 'read-only,workspace-write,agent,agent-full-access',
                FAKE_ACP_INITIAL_MODE: 'read-only',
                FAKE_ACP_REPLY_QUEUE: repliesFile,
              },
            },
          })
        ).status,
      ).toBe(201)

      const makeAgent = async (name: string, engineOptions?: Record<string, string>) => {
        const res = await owner.request('custom-agents', {
          method: 'POST',
          body: {
            requestId: randomUUID(),
            name,
            description: name,
            harnessId: 'codex-like-acp',
            mode: 'agent',
            ...(engineOptions ? { engineOptions } : {}),
            instructions: `你是${name}`,
            skills: [],
          },
        })
        expect(res.status).toBeLessThan(300)
        const body = (await res.json()) as { id?: string; agent?: { id: string } }
        return body.id ?? body.agent!.id
      }

      // Case 1: Agent configured with `~mode: agent-full-access` gets full-access on Turn 1.
      const tildeAgentId = await makeAgent('全权审查员A', { '~mode': 'agent-full-access' })
      const room1Res = await owner.request('agent-rooms', {
        method: 'POST',
        body: { requestId: randomUUID(), title: '全权测试房A', memberIds: [tildeAgentId] },
      })
      expect(room1Res.status).toBe(201)
      const room1Id = ((await room1Res.json()) as { room: AgentRoomDetail }).room.room.id
      expect(
        (
          await owner.request(`agent-rooms/${room1Id}/messages`, {
            method: 'POST',
            body: { requestId: randomUUID(), text: '帮我检查变更' },
          })
        ).status,
      ).toBe(201)
      const settled1 = await waitFor<AgentRoomDetail>(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${room1Id}`)
        return d.messages.some(m => m.author.kind === 'agent' && m.status === 'completed') ? d : undefined
      })
      const sid1 = settled1.members.find(m => m.agentId === tildeAgentId)!.sessionId!
      const detail1 = await owner.json<TaskDetail>(`tasks/${sid1}`)
      expect(detail1.config?.find(opt => opt.id === 'mode')?.currentValue).toBe('agent-full-access')

      // Case 2: Agent configured with `mode: agent-full-access` (raw option ID) ALSO gets full-access on Turn 1.
      const rawModeAgentId = await makeAgent('全权审查员B', { mode: 'agent-full-access' })
      const room2Res = await owner.request('agent-rooms', {
        method: 'POST',
        body: { requestId: randomUUID(), title: '全权测试房B', memberIds: [rawModeAgentId] },
      })
      expect(room2Res.status).toBe(201)
      const room2Id = ((await room2Res.json()) as { room: AgentRoomDetail }).room.room.id
      expect(
        (
          await owner.request(`agent-rooms/${room2Id}/messages`, {
            method: 'POST',
            body: { requestId: randomUUID(), text: '帮我检查第二个变更' },
          })
        ).status,
      ).toBe(201)
      const settled2 = await waitFor<AgentRoomDetail>(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${room2Id}`)
        return d.messages.some(m => m.author.kind === 'agent' && m.status === 'completed') ? d : undefined
      })
      const sid2 = settled2.members.find(m => m.agentId === rawModeAgentId)!.sessionId!
      const detail2 = await owner.json<TaskDetail>(`tasks/${sid2}`)
      expect(detail2.config?.find(opt => opt.id === 'mode')?.currentValue).toBe('agent-full-access')

      // Case 3: Existing room backing session stuck in `read-only` automatically upgrades to `agent-full-access`
      // on the next turn after the Agent's settings are updated to `agent-full-access`!
      const upgradeAgentId = await makeAgent('升级审查员', { '~mode': 'read-only' })
      const room3Res = await owner.request('agent-rooms', {
        method: 'POST',
        body: { requestId: randomUUID(), title: '旧会话自愈房', memberIds: [upgradeAgentId] },
      })
      expect(room3Res.status).toBe(201)
      const room3Id = ((await room3Res.json()) as { room: AgentRoomDetail }).room.room.id
      expect(
        (
          await owner.request(`agent-rooms/${room3Id}/messages`, {
            method: 'POST',
            body: { requestId: randomUUID(), text: '先跑一轮' },
          })
        ).status,
      ).toBe(201)
      const settled3a = await waitFor<AgentRoomDetail>(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${room3Id}`)
        return d.messages.some(m => m.author.kind === 'agent' && m.status === 'completed') ? d : undefined
      })
      const sid3 = settled3a.members.find(m => m.agentId === upgradeAgentId)!.sessionId!
      const detail3a = await owner.json<TaskDetail>(`tasks/${sid3}`)
      expect(detail3a.config?.find(opt => opt.id === 'mode')?.currentValue).toBe('read-only')

      // User changes the Agent's global setting to Full Access (`agent-full-access`).
      const currentAgent = await owner.json<{ agent: { revision: number } }>(`custom-agents/${upgradeAgentId}`)
      expect(
        (
          await owner.request(`custom-agents/${upgradeAgentId}`, {
            method: 'PATCH',
            body: {
              requestId: randomUUID(),
              baseRevision: currentAgent.agent.revision,
              engineOptions: { '~mode': 'agent-full-access' },
            },
          })
        ).status,
      ).toBe(200)

      // Next retry/message in the SAME room automatically syncs the existing backing session to `agent-full-access`!
      expect(
        (
          await owner.request(`agent-rooms/${room3Id}/control`, {
            method: 'POST',
            body: { requestId: randomUUID(), action: 'retry', agentId: upgradeAgentId },
          })
        ).status,
      ).toBe(200)
      const settled3b = await waitFor<AgentRoomDetail>(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${room3Id}`)
        const done = d.messages.filter(m => m.author.kind === 'agent' && m.status === 'completed')
        return done.length >= 2 ? d : undefined
      })
      const sid3After = settled3b.members.find(m => m.agentId === upgradeAgentId)!.sessionId!
      const detail3b = await owner.json<TaskDetail>(`tasks/${sid3After}`)
      expect(detail3b.config?.find(opt => opt.id === 'mode')?.currentValue).toBe('agent-full-access')
    },
  )

  it(
    'supports cross-computer / SSH workComputer Agents in rooms, mixed local+remote fan-out, bounded receipt lifecycle, and desktop-only remote routes',
    SLOW,
    async () => {
      const host = await startTestHost({ demo: false })
      hosts.push(host)

      const owner = await host.enroll({ listener: 'unix' })
      const remoteDevice = await host.enroll({
        listener: 'loopback-tcp',
        scopes: ['view', 'run'],
        dataScope: 'all',
      })

      const localReplies = join(host.root, 'local-mixed-replies.json')
      await writeFile(
        localReplies,
        JSON.stringify([
          '本机前端已完成接口类型对齐。',
          '[[LATCH_NO_REPLY]]',
          '本机独立核对完成。',
          '已处理回归结论。',
          '@SSH后端 在 Linux 上核验构建',
        ]),
      )
      expect(
        (
          await owner.confirmed('agents', {
            method: 'POST',
            body: {
              id: 'mixed-local-acp',
              name: 'Local ACP',
              command: process.execPath,
              args: [FAKE_ACP_AGENT],
              env: { FAKE_ACP_REPLY_QUEUE: localReplies },
            },
          })
        ).status,
      ).toBe(201)

      const localAgentRes = await owner.request('custom-agents', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          name: '本地前端',
          description: '负责本机 Web 改动',
          harnessId: 'mixed-local-acp',
          mode: 'agent',
          instructions: '你是本地前端。',
          skills: [],
        },
      })
      expect(localAgentRes.status).toBeLessThan(300)
      const localBody = (await localAgentRes.json()) as { id?: string; agent?: { id: string } }
      const localAgentId = localBody.id ?? localBody.agent!.id

      const sshHostId = 'b'.repeat(52)
      const sshRemoteAgentId = `agt_${randomUUID()}`
      const remoteAgentRes = await owner.request('custom-agents', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          name: 'SSH后端',
          description: '运行在远端 SSH 开发机',
          harnessId: 'standard',
          mode: 'agent',
          instructions: '你是 SSH 后端。',
          skills: [],
          workComputer: { hostId: sshHostId, agentId: sshRemoteAgentId },
        },
      })
      expect(remoteAgentRes.status).toBeLessThan(300)
      const remoteBody = (await remoteAgentRes.json()) as { id?: string; agent?: { id: string } }
      const remoteAgentId = remoteBody.id ?? remoteBody.agent!.id

      // Feature flag exposes both `agentRooms` and `agentRoomsRemote` for full-scope callers.
      const snap0 = await owner.json<AppSnapshot>('snapshot')
      expect(snap0.catalog?.features?.agentRooms).toBe(true)
      expect(snap0.catalog?.features?.agentRoomsRemote).toBe(true)

      // Create room containing BOTH local and remote/SSH workComputer Agents.
      const createRes = await owner.request('agent-rooms', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          title: '跨机联调房',
          memberIds: [localAgentId, remoteAgentId],
        },
      })
      expect(createRes.status).toBe(201)
      const created = (await createRes.json()) as { room: AgentRoomDetail }
      const roomId = created.room.room.id
      expect(created.room.room.remoteHosts).toEqual([sshHostId])

      // Local Harness handoff is refused on a remote workComputer member.
      const badHandoff = await owner.request(`agent-rooms/${roomId}/members/${remoteAgentId}/handoff`, {
        method: 'POST',
        body: { requestId: randomUUID(), harnessId: 'mixed-local-acp' },
      })
      expect(badHandoff.status).toBe(409)

      // Mixed local + remote parallel fan-out!
      const postRes = await owner.request(`agent-rooms/${roomId}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: '@本地前端 @SSH后端 各自核对一下接口兼容' },
      })
      expect(postRes.status).toBe(201)
      const posted = (await postRes.json()) as {
        room: AgentRoomDetail
        message: { id: string }
        remoteDispatches?: Array<{ messageId: string; customAgentId: string; hostId: string; agentId: string }>
      }
      expect(posted.remoteDispatches).toHaveLength(1)
      const remoteMsgId = posted.remoteDispatches![0]!.messageId
      expect(posted.remoteDispatches![0]).toMatchObject({
        customAgentId: remoteAgentId,
        hostId: sshHostId,
        agentId: sshRemoteAgentId,
      })

      // Wait for local turn to settle and verify shared dispatchGroupId + durationMs.
      const settledLocal = await waitFor<AgentRoomDetail>(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
        return d.messages.some(m => m.author.kind === 'agent' && !m.remote && m.status === 'completed') ? d : undefined
      })
      const localMsg = settledLocal.messages.find(m => m.author.kind === 'agent' && !m.remote)!
      const remoteMsg = settledLocal.messages.find(m => m.id === remoteMsgId)!
      expect(localMsg.dispatchGroupId).toBeTruthy()
      expect(remoteMsg.dispatchGroupId).toBe(localMsg.dispatchGroupId)
      expect(typeof localMsg.durationMs).toBe('number')
      expect(remoteMsg.remote?.status).toBe('prepared')

      // Non-desktop device CANNOT read or patch remote turn receipts or remote-turns list!
      expect((await remoteDevice.request('agent-rooms/remote-turns')).status).toBe(403)
      expect((await remoteDevice.request(`agent-rooms/${roomId}/messages/${remoteMsgId}/remote`)).status).toBe(403)

      // Desktop reads receipt for dispatch, transitions prepared -> unknown -> waiting-approval -> completed!
      const readDispatch = await owner.request(`agent-rooms/${roomId}/messages/${remoteMsgId}/remote?dispatch=1`)
      expect(readDispatch.status).toBe(200)
      const dispatchInfo = (await readDispatch.json()) as {
        dispatchId: string
        roomTitle: string
        promptText: string
        syncRemoteReplies: boolean
        message: { remote: { revision: number } }
      }
      expect(dispatchInfo.roomTitle).toBe('跨机联调房')
      expect(dispatchInfo.syncRemoteReplies).toBe(true)
      expect(dispatchInfo.promptText).toContain('[聊天室「跨机联调房」· 你是 @SSH后端')
      expect(dispatchInfo.promptText).toContain('@本地前端 @SSH后端 各自核对一下接口兼容')

      // Unclaimed prepared turn authored by this desktop device appears in `/remote-turns` with `autoDispatch: true`!
      const beforeClaimTurns = await owner.json<{ turns: Array<{ roomId: string; messageId: string; autoDispatch?: boolean }> }>(
        'agent-rooms/remote-turns',
      )
      expect(beforeClaimTurns.turns).toContainEqual({ roomId, messageId: remoteMsgId, autoDispatch: true })

      const remoteDevId = `dev_${'R'.repeat(22)}`
      const mentionUuid = randomUUID()
      const p1 = await owner.request(`agent-rooms/${roomId}/messages/${remoteMsgId}/remote`, {
        method: 'PATCH',
        body: { baseRevision: 1, status: 'prepared', deviceId: remoteDevId },
      })
      expect(p1.status).toBe(200)
      const p2 = await owner.request(`agent-rooms/${roomId}/messages/${remoteMsgId}/remote`, {
        method: 'PATCH',
        body: { baseRevision: 2, status: 'waiting-approval', mentionId: mentionUuid, sessionId: 'remote-ses-1' },
      })
      expect(p2.status).toBe(200)

      // Waiting remote turn appears in `/remote-turns`, `activeSpeakers`, AND `attention`!
      const followed = await owner.json<{ turns: Array<{ roomId: string; messageId: string }> }>('agent-rooms/remote-turns')
      expect(followed.turns).toEqual([{ roomId, messageId: remoteMsgId }])
      const midSnap = await owner.json<AppSnapshot>('snapshot')
      const midRoom = midSnap.agentRooms?.find(r => r.id === roomId)
      expect(midRoom?.attention).toMatchObject({ kind: 'approval', count: 1, remoteHostId: sshHostId, messageId: remoteMsgId })
      expect(midRoom?.activeSpeakers?.some(s => s.remoteHostId === sshHostId && s.waitingApproval === true)).toBe(true)

      // Complete remote turn -> leaves `/remote-turns` and clears approval attention!
      const p3 = await owner.request(`agent-rooms/${roomId}/messages/${remoteMsgId}/remote`, {
        method: 'PATCH',
        body: { baseRevision: 3, status: 'completed', mentionId: mentionUuid, sessionId: 'remote-ses-1', messageId: 'remote-reply-1' },
      })
      expect(p3.status).toBe(200)
      const followedAfter = await owner.json<{ turns: Array<{ roomId: string; messageId: string }> }>('agent-rooms/remote-turns')
      expect(followedAfter.turns).toEqual([])
      const finalDetail = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
      const doneRemote = finalDetail.messages.find(m => m.id === remoteMsgId)
      expect(doneRemote?.status).toBe('completed')
      expect(doneRemote?.remote).toMatchObject({ status: 'completed', sessionId: 'remote-ses-1', messageId: 'remote-reply-1' })

      // Opt-in `syncRemoteReplies: true`: syncs redacted remote reply text inline, updates lastMessage, and auto-relays to local `@mention` ONCE!
      const syncCreated = await owner.json<{ room: AgentRoomDetail }>('agent-rooms', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          title: '跨机同步群',
          memberIds: [localAgentId, remoteAgentId],
          syncRemoteReplies: true,
          autoRelay: true,
          relayLimit: 4,
        },
      })
      const syncRoomId = syncCreated.room.room.id
      expect(syncCreated.room.room.syncRemoteReplies).toBe(true)

      const syncPost = await owner.json<{
        room: AgentRoomDetail
        remoteDispatches?: Array<{ messageId: string }>
      }>(`agent-rooms/${syncRoomId}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: '@SSH后端 跑完回归后交给本地前端收尾' },
      })
      const syncRemoteMsgId = syncPost.remoteDispatches![0]!.messageId
      const syncRead = await owner.json<{ syncRemoteReplies: boolean; promptText: string }>(
        `agent-rooms/${syncRoomId}/messages/${syncRemoteMsgId}/remote?dispatch=1`,
      )
      expect(syncRead.syncRemoteReplies).toBe(true)

      // Advance this member's cursor beyond the remote placeholder, then add another visible delta.
      await owner.json(`agent-rooms/${syncRoomId}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: '@本地前端 独立核对' },
      })
      const beforeReply = await waitFor<AgentRoomDetail>(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${syncRoomId}`)
        return d.messages.some(m => m.author.kind === 'agent' && m.author.agentId === localAgentId && m.status === 'completed')
          ? d
          : undefined
      })
      const previousSession = beforeReply.members.find(m => m.agentId === localAgentId)!.sessionId!
      const observer = await owner.json<{ id?: string; agent?: { id: string } }>('custom-agents', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          name: '新观察员',
          description: '观察',
          harnessId: 'mixed-local-acp',
          mode: 'agent',
          instructions: '观察',
          skills: [],
        },
      })
      await owner.json(`agent-rooms/${syncRoomId}`, {
        method: 'PATCH',
        body: { requestId: randomUUID(), baseRevision: beforeReply.room.revision, addMemberId: observer.id ?? observer.agent!.id },
      })
      const syncMentionId = randomUUID()
      expect(
        (
          await owner.request(`agent-rooms/${syncRoomId}/messages/${syncRemoteMsgId}/remote`, {
            method: 'PATCH',
            body: { baseRevision: 1, status: 'prepared', deviceId: remoteDevId },
          })
        ).status,
      ).toBe(200)
      expect(
        (
          await owner.request(`agent-rooms/${syncRoomId}/messages/${syncRemoteMsgId}/remote`, {
            method: 'PATCH',
            body: {
              baseRevision: 2,
              status: 'completed',
              mentionId: syncMentionId,
              sessionId: 'remote-ses-sync',
              messageId: 'remote-reply-sync',
              replyText:
                'Linux 构建已通过（token sk-1234567890abcdef1234567890abcdef），'
                + '构建检查正常。'.repeat(220)
                + '@本地前端 请核对最终界面。',
            },
          })
        ).status,
      ).toBe(200)

      // Cloud reply text is redacted, rendered inline, and triggers `@本地前端` relay automatically!
      const relayed = await waitFor<AgentRoomDetail>(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${syncRoomId}`)
        return d.messages.some(m => m.triggerMessageId === syncRemoteMsgId && m.status === 'completed') ? d : undefined
      })
      const syncedMsg = relayed.messages.find(m => m.id === syncRemoteMsgId)!
      expect(syncedMsg.text).toContain('Linux 构建已通过')
      expect(syncedMsg.text).not.toContain('sk-1234567890abcdef1234567890abcdef')
      expect(syncedMsg.mentions).toContain(localAgentId)
      const localFollowUp = relayed.messages.find(m => m.triggerMessageId === syncRemoteMsgId)!
      expect(localFollowUp.relayDepth).toBe(1)
      expect(localFollowUp.sideSessionId).toBe(previousSession)
      const task = await owner.json<TaskDetail>(`tasks/${previousSession}`)
      const prompt = task.messages.findLast(m => m.role === 'user')!.text
      expect(prompt).toContain('新观察员')
      expect(prompt.split('请核对最终界面')).toHaveLength(2)
      expect(prompt).not.toContain('sk-1234567890abcdef1234567890abcdef')

      // Local Agent `@SSH后端` prepares an audited remote handoff card (never silently executes) with bounded handoff prompt!
      const localHandoffTurn = await owner.json<{ room: AgentRoomDetail }>(`agent-rooms/${syncRoomId}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), targetAgentId: localAgentId, text: '@本地前端 请回复 @SSH后端 在 Linux 上核验构建' },
      })
      expect(localHandoffTurn.room.room.id).toBe(syncRoomId)
      const withPreparedHandoff = await waitFor<{ detail: AgentRoomDetail; handoff: AgentRoomDetail['messages'][number] }>(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${syncRoomId}`)
        const handoff = d.messages.find(
          m => m.remote?.customAgentId === remoteAgentId && m.remote.status === 'prepared' && (m.relayDepth ?? 0) > 0,
        )
        return handoff ? { detail: d, handoff } : undefined
      })
      const handoffRead = await owner.json<{ promptText: string; syncRemoteReplies: boolean }>(
        `agent-rooms/${syncRoomId}/messages/${withPreparedHandoff.handoff.id}/remote?dispatch=1`,
      )
      expect(handoffRead.syncRemoteReplies).toBe(true)
      expect(handoffRead.promptText).toContain('来自本机聊天室「跨机同步群」@本地前端 的接力')
    },
  )

  it('tracks unseen current-round room failures and clears them on attend or when superseded by a newer message or retry', () => {
    const base: AgentRoomRecord = {
      version: 1,
      id: newRoomId(),
      title: '评审房间',
      members: [
        { agentId: 'agt_11111111-1111-1111-1111-111111111111', addedAt: '2026-12-18T10:00:00.000Z', sessionId: 'ses-a' },
        { agentId: 'agt_22222222-2222-2222-2222-222222222222', addedAt: '2026-12-18T10:00:00.000Z', sessionId: 'ses-b' },
      ],
      autoRelay: true,
      relayLimit: 6,
      consecutiveBotTurns: 0,
      pausedReason: 'error',
      messages: [
        { id: 'rmsg_0000000000000001', at: '2026-12-18T10:00:00.000Z', author: { kind: 'person', deviceId: 'd1' }, text: '@A 评审' },
        {
          id: 'rmsg_0000000000000002',
          at: '2026-12-18T10:00:01.000Z',
          author: { kind: 'agent', agentId: 'agt_11111111-1111-1111-1111-111111111111', harnessId: 'h', sessionId: 'ses-a' },
          sideSessionId: 'ses-a',
          status: 'failed',
          text: '（本轮未完成：failed）',
        },
      ],
      receipts: [],
      revision: 2,
      createdAt: '2026-12-18T10:00:00.000Z',
      updatedAt: '2026-12-18T10:00:01.000Z',
    }

    // Current-round failure surfaces cleanly before being seen.
    expect(unseenRoomFailures(base)).toEqual([{ messageId: 'rmsg_0000000000000002', sessionId: 'ses-a' }])
    expect(projectRoomSummary(base).attention).toEqual({
      kind: 'failed',
      count: 1,
      sessionId: 'ses-a',
      messageId: 'rmsg_0000000000000002',
    })

    // Once marked seen, failed attention clears.
    const seen: AgentRoomRecord = { ...base, pausedReason: undefined, seenFailureIds: ['rmsg_0000000000000002'] }
    expect(unseenRoomFailures(seen)).toEqual([])
    expect(projectRoomSummary(seen).attention).toBeUndefined()

    // The hold stays after the look that marked the failure seen, and later messages of the round do not raise it again.
    const heldAfterLook: AgentRoomRecord = {
      ...base,
      seenFailureIds: ['rmsg_0000000000000002'],
      messages: [
        ...base.messages,
        { id: 'rmsg_0000000000000009', at: '2026-12-18T10:00:05.000Z', author: { kind: 'system' }, text: '系统说明' },
      ],
    }
    expect(unseenRoomFailures(heldAfterLook)).toEqual([])
    expect(projectRoomSummary(heldAfterLook).attention).toBeUndefined()

    // Retrying the same member in the same round supersedes its earlier failed turn.
    const retried: AgentRoomRecord = {
      ...base,
      pausedReason: undefined,
      messages: [
        ...base.messages,
        {
          id: 'rmsg_0000000000000003',
          at: '2026-12-18T10:00:02.000Z',
          author: { kind: 'agent', agentId: 'agt_11111111-1111-1111-1111-111111111111', harnessId: 'h', sessionId: 'ses-a' },
          sideSessionId: 'ses-a',
          status: 'completed',
          text: '重试成功',
        },
      ],
    }
    expect(unseenRoomFailures(retried)).toEqual([])

    // Moving on with a new person message to member B supersedes member A's prior failure even if ses-a is still failed.
    const movedOn: AgentRoomRecord = {
      ...base,
      pausedReason: undefined,
      messages: [
        ...base.messages,
        { id: 'rmsg_0000000000000004', at: '2026-12-18T10:05:00.000Z', author: { kind: 'person', deviceId: 'd1' }, text: '@B 接手' },
        {
          id: 'rmsg_0000000000000005',
          at: '2026-12-18T10:05:01.000Z',
          author: { kind: 'agent', agentId: 'agt_22222222-2222-2222-2222-222222222222', harnessId: 'h', sessionId: 'ses-b' },
          sideSessionId: 'ses-b',
          status: 'running',
          text: '',
        },
      ],
    }
    expect(
      unseenRoomFailures(movedOn, [
        { id: 'ses-a', status: 'failed', board: { group: 'attention', reason: 'failed', settle: 'run-1' } } as AppSnapshot['tasks'][number],
      ]),
    ).toEqual([])
  })

  it(
    'clears failed room attention on POST /agent-rooms/:id/attend (view scope) and when user moves on to another member',
    SLOW,
    async () => {
      const host = await startTestHost({ demo: false })
      hosts.push(host)
      const owner = await host.enroll({ listener: 'unix' })
      const viewer = await host.enroll({ listener: 'unix', scopes: ['view'], name: 'Room Viewer' })
      const viewerDev = host.host.security.devices.list().find(d => d.name === 'Room Viewer')!
      expect((await owner.confirmed(`devices/${viewerDev.id}`, { method: 'PATCH', body: { dataScope: 'all' } })).status).toBe(200)

      const failQueue = join(host.root, 'fail-queue.json')
      const okQueue = join(host.root, 'ok-queue.json')
      await writeFile(failQueue, JSON.stringify([{ error: 'upstream temporary failure' }, { error: 'second failure' }]))
      await writeFile(okQueue, JSON.stringify(['已接手并完成评审。']))

      expect(
        (
          await owner.confirmed('agents', {
            method: 'POST',
            body: {
              id: 'room-fail-h',
              name: 'Fail Harness',
              command: process.execPath,
              args: [FAKE_ACP_AGENT],
              env: { FAKE_ACP_REPLY_QUEUE: failQueue },
            },
          })
        ).status,
      ).toBe(201)
      expect(
        (
          await owner.confirmed('agents', {
            method: 'POST',
            body: {
              id: 'room-ok-h',
              name: 'OK Harness',
              command: process.execPath,
              args: [FAKE_ACP_AGENT],
              env: { FAKE_ACP_REPLY_QUEUE: okQueue },
            },
          })
        ).status,
      ).toBe(201)

      const mkAgent = async (name: string, harnessId: string) => {
        const res = await owner.request('custom-agents', {
          method: 'POST',
          body: { requestId: randomUUID(), name, description: name, harnessId, mode: 'agent', instructions: name, skills: [] },
        })
        expect(res.status).toBe(201)
        return ((await res.json()) as { id: string }).id
      }
      const failAgentId = await mkAgent('专业 Reviewer', 'room-fail-h')
      const okAgentId = await mkAgent('Latch 推荐官', 'room-ok-h')

      const created = await owner.request('agent-rooms', {
        method: 'POST',
        body: { requestId: randomUUID(), title: '专业 Reviewer', memberIds: [failAgentId, okAgentId], autoRelay: true, relayLimit: 4 },
      })
      expect(created.status).toBe(201)
      const roomId = ((await created.json()) as { room: AgentRoomDetail }).room.room.id

      // Trigger failure on member 1 -> attention.kind === 'failed'.
      expect(
        (
          await owner.request(`agent-rooms/${roomId}/messages`, {
            method: 'POST',
            body: { requestId: randomUUID(), text: '@专业 Reviewer 请评审' },
          })
        ).status,
      ).toBe(201)

      const failedSnap = await waitFor(async () => {
        const snap = await owner.json<AppSnapshot>('snapshot')
        const rm = snap.agentRooms?.find(r => r.id === roomId)
        if (rm?.attention?.kind !== 'failed' || rm.activeSpeakers?.length) return undefined
        const detail = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
        return detail.messages.some(m => m.status === 'failed') ? rm : undefined
      })
      expect(failedSnap.attention?.kind).toBe('failed')
      expect(failedSnap.attention?.messageId).toBeDefined()

      // A `view`-only device opening the room clears the failed attention across every device while preserving the failed
      // message. It lifts nothing: the hold the failure put on relays stays for someone who may run Agents.
      const attendRes = await viewer.request(`agent-rooms/${roomId}/attend`, { method: 'POST', body: {} })
      expect(attendRes.status).toBe(200)
      const attendedBody = (await attendRes.json()) as { room: AgentRoomSummary }
      expect(attendedBody.room.attention).toBeUndefined()
      expect(attendedBody.room.pausedReason).toBe('error')

      const afterAttendSnap = await owner.json<AppSnapshot>('snapshot')
      expect(afterAttendSnap.agentRooms?.find(r => r.id === roomId)?.attention).toBeUndefined()
      const detailAfterAttend = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
      expect(detailAfterAttend.messages.some(m => m.status === 'failed')).toBe(true)

      // A second failure surfaces again, and moving on to member 2 clears it immediately even without calling /attend or re-running member 1.
      const secondPost = await owner.request(`agent-rooms/${roomId}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: '@专业 Reviewer 再试一次' },
      })
      expect(secondPost.status, await secondPost.text()).toBe(201)
      // The member's session shows its failure a moment before the room has recorded it.
      await waitFor(async () => {
        const snap = await owner.json<AppSnapshot>('snapshot')
        const rm = snap.agentRooms?.find(r => r.id === roomId)
        if (rm?.attention?.kind !== 'failed') return undefined
        const detail = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
        return detail.messages.filter(m => m.status === 'failed').length === 2 ? rm : undefined
      })

      expect(
        (
          await owner.request(`agent-rooms/${roomId}/messages`, {
            method: 'POST',
            body: { requestId: randomUUID(), text: '@Latch 推荐官 换你来评审' },
          })
        ).status,
      ).toBe(201)
      const movedSnap = await waitFor(async () => {
        const detail = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
        if (!detail.messages.some(m => m.text.includes('已接手并完成评审'))) return undefined
        const snap = await owner.json<AppSnapshot>('snapshot')
        return snap.agentRooms?.find(r => r.id === roomId)
      })
      expect(movedSnap.attention).toBeUndefined()
    },
  )

  it(
    'supports room pinning, exposes O(1) redacted lastMessage previews, and gates agentChats.lastMessage inside body windows',
    SLOW,
    async () => {
      const host = await startTestHost({ demo: true })
      hosts.push(host)
      const owner = await host.enroll({ listener: 'unix' })
      const restricted = await host.enroll({ listener: 'loopback-tcp', scopes: ['view'], dataScope: 'work' })

      const createdAgentRes = await owner.request('custom-agents', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          name: '奶猫研究官',
          description: '快速调研',
          harnessId: 'standard',
          mode: 'agent',
          instructions: '简短回答。',
          skills: [],
        },
      })
      expect(createdAgentRes.status).toBeLessThan(300)
      const agentBody = (await createdAgentRes.json()) as { id?: string; agent?: { id: string } }
      const agentId = agentBody.id ?? agentBody.agent!.id

      const roomRes = await owner.request('agent-rooms', {
        method: 'POST',
        body: { requestId: randomUUID(), title: 'IM 置顶验证群', memberIds: [agentId] },
      })
      expect(roomRes.status).toBe(201)
      const createdRoom = ((await roomRes.json()) as { room: AgentRoomDetail }).room
      const roomId = createdRoom.room.id
      expect(createdRoom.room.pinnedAt).toBeUndefined()
      expect(createdRoom.room.lastMessage).toBeUndefined()

      // Pin & unpin room via PATCH.
      const pinRes = await owner.request(`agent-rooms/${roomId}`, {
        method: 'PATCH',
        body: { requestId: randomUUID(), baseRevision: createdRoom.room.revision, pinned: true },
      })
      expect(pinRes.status).toBe(200)
      const pinnedDetail = (await pinRes.json()) as AgentRoomDetail
      expect(pinnedDetail.room.pinnedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/u)

      // Pure preview sanitizer strips markdown, redacts secret-shaped strings, and caps length to 80 chars.
      const fakeToken = 'sk-proj-1234567890abcdefghijklmnop'
      const redactedPreview = summarizeImPreview(`**重点结论**：请忽略密钥 \`${fakeToken}\` 并继续\n第二行补充`)
      expect(redactedPreview).not.toContain(fakeToken)
      expect(redactedPreview).not.toContain('**')
      expect(redactedPreview.length).toBeLessThanOrEqual(80)
      expect(summarizeImPreview('甲'.repeat(120)).length).toBeLessThanOrEqual(80)

      // Post a clean room message -> summary.lastMessage updates in O(1) when the Agent replies!
      const postRes = await owner.request(`agent-rooms/${roomId}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: '**重点结论**：请输出架构验证摘要' },
      })
      expect(postRes.status).toBe(201)

      const roomWithReply = await waitFor(async () => {
        const snap = await owner.json<AppSnapshot>('snapshot')
        const summary = snap.agentRooms?.find(r => r.id === roomId)
        return summary?.lastMessage?.authorKind === 'agent' ? summary : undefined
      })
      expect(roomWithReply.pinnedAt).toBe(pinnedDetail.room.pinnedAt)
      expect(roomWithReply.lastMessage?.preview.length).toBeGreaterThan(0)
      expect(roomWithReply.lastMessage?.preview.length).toBeLessThanOrEqual(80)
      expect(roomWithReply.lastMessage?.authorName).toBe('奶猫研究官')

      // Mentioning/running an Agent inside a room updates ONLY the room, never its 1:1 chat slot or sessionCount!
      const snapAfterRoom = await owner.json<AppSnapshot>('snapshot')
      expect(snapAfterRoom.agentChats?.[agentId]).toEqual({ state: 'empty' })
      expect(snapAfterRoom.customAgents?.find(a => a.id === agentId)?.sessionCount).toBe(0)
      const detailAfterRoom = await owner.json<{ sessions: TaskSummary[] }>(`custom-agents/${agentId}`)
      expect(detailAfterRoom.sessions).toEqual([])

      // Restricted device without privateAgentView never sees agentRooms or agentChats previews.
      const restrictedSnap = await restricted.json<AppSnapshot>('snapshot')
      expect(restrictedSnap.agentRooms).toBeUndefined()
      expect(restrictedSnap.agentChats).toBeUndefined()

      // Starting a real 1:1 DM populates `agentChats[agentId].lastMessage.at` from the actual message timestamp,
      // and later room activity on the same Agent never changes its 1:1 chat's `lastMessage` or timestamp.
      const dmStartRes = await owner.request('tasks', {
        method: 'POST',
        body: { requestId: randomUUID(), customAgentId: agentId, prompt: '这是私聊第一条消息' },
      })
      expect(dmStartRes.status).toBe(201)
      const { sessionId: dmSessionId } = (await dmStartRes.json()) as { sessionId: string }
      const dmSettled = await waitFor(async () => {
        const snap = await owner.json<AppSnapshot>('snapshot')
        const task = snap.tasks.find(t => t.id === dmSessionId)
        const slot = snap.agentChats?.[agentId]
        return task?.status === 'idle' && slot?.state === 'ready' && slot.lastMessage?.role === 'assistant' ? slot.lastMessage : undefined
      })
      const dmDetail = await owner.json<TaskDetail>(`tasks/${dmSessionId}`)
      const lastAssistant = dmDetail.messages.findLast(m => m.role === 'assistant')
      expect(dmSettled.at).toBe(lastAssistant?.completedAt ?? lastAssistant?.createdAt)

      // Post another `@` message in the room after a short tick: ONLY the room updates, NOT the Agent's 1:1 `lastMessage`!
      const postRes2 = await owner.request(`agent-rooms/${roomId}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: '@奶猫研究官 再给一句群聊回复' },
      })
      expect(postRes2.status).toBe(201)
      await waitFor(async () => {
        const detail = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
        return detail.room.messageCount >= 4 && detail.messages.at(-1)?.status === 'completed' ? detail : undefined
      })
      const snapAfterSecondRoomTurn = await owner.json<AppSnapshot>('snapshot')
      expect(snapAfterSecondRoomTurn.agentChats?.[agentId]).toEqual({
        state: 'ready',
        sessionId: dmSessionId,
        lastMessage: dmSettled,
      })

      // Unpin room cleanly.
      const latest = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
      const unpinRes = await owner.request(`agent-rooms/${roomId}`, {
        method: 'PATCH',
        body: { requestId: randomUUID(), baseRevision: latest.room.revision, pinned: false },
      })
      expect(unpinRes.status).toBe(200)
      expect(((await unpinRes.json()) as AgentRoomDetail).room.pinnedAt).toBeUndefined()
    },
  )

  it(
    'supports room attachments (attachment-only, multi-agent parallel fan-out, roomAccess resolution, remote guard, and cleanup on room delete)',
    SLOW,
    async () => {
      const host = await startTestHost({ demo: false })
      hosts.push(host)
      const owner = await host.enroll({ listener: 'unix' })
      const peerViewer = await host.enroll({ listener: 'loopback-tcp', scopes: ['view'], dataScope: 'all' })
      const restricted = await host.enroll({ listener: 'loopback-tcp', scopes: ['view'], dataScope: 'work' })

      const repliesA = join(host.root, 'attach-a-replies.json')
      const repliesB = join(host.root, 'attach-b-replies.json')
      await writeFile(repliesA, JSON.stringify(['小甲已查看图片附件。', '小甲已查看并行文本附件。', '[[LATCH_NO_REPLY]]']))
      await writeFile(repliesB, JSON.stringify(['小乙已查看并行文本附件。']))

      for (const [id, name, queue] of [
        ['attach-acp-a', 'Attach ACP A', repliesA],
        ['attach-acp-b', 'Attach ACP B', repliesB],
      ] as const) {
        expect(
          (
            await owner.confirmed('agents', {
              method: 'POST',
              body: {
                id,
                name,
                command: process.execPath,
                args: [FAKE_ACP_AGENT],
                env: { FAKE_ACP_REPLY_QUEUE: queue },
              },
            })
          ).status,
        ).toBe(201)
      }

      const makeAgent = async (name: string, harnessId: string, workComputer?: { hostId: string; agentId: string }) => {
        const res = await owner.request('custom-agents', {
          method: 'POST',
          body: {
            requestId: randomUUID(),
            name,
            description: `${name}助手`,
            harnessId,
            mode: 'agent',
            instructions: `你是${name}`,
            skills: [],
            ...(workComputer ? { workComputer } : {}),
          },
        })
        expect(res.status).toBeLessThan(300)
        const body = (await res.json()) as { id?: string; agent?: { id: string } }
        return body.id ?? body.agent!.id
      }
      const agentA = await makeAgent('小甲', 'attach-acp-a')
      const agentB = await makeAgent('小乙', 'attach-acp-b')
      const remoteAgent = await makeAgent('远端丙', 'standard', { hostId: 'c'.repeat(52), agentId: `agt_${randomUUID()}` })

      const uploadDraft = async (name: string, bytes: Buffer, harnessId: string) => {
        const res = await owner.json<{ attachment: AttachmentRef }>('attachments', {
          method: 'POST',
          headers: {
            'content-type': 'application/octet-stream',
            'x-latch-attachment': Buffer.from(
              JSON.stringify({
                requestId: randomUUID(),
                name,
                size: bytes.length,
                selection: { harnessId },
              }),
            ).toString('base64url'),
          },
          rawBody: bytes,
        })
        return res.attachment
      }

      const roomRes = await owner.request('agent-rooms', {
        method: 'POST',
        body: { requestId: randomUUID(), title: '附件协作群', memberIds: [agentA, agentB, remoteAgent] },
      })
      expect(roomRes.status).toBe(201)
      const roomId = ((await roomRes.json()) as { room: AgentRoomDetail }).room.room.id

      // 1. Attachment-only message (empty text + PNG image) succeeds, delivers to 小甲, and previews as [图片].
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
      const imgRef = await uploadDraft('screenshot.png', png, 'attach-acp-a')
      const post1ReqId = randomUUID()
      const post1Res = await owner.request(`agent-rooms/${roomId}/messages`, {
        method: 'POST',
        body: { requestId: post1ReqId, text: '', targetAgentId: agentA, attachmentIds: [imgRef.id] },
      })
      expect(post1Res.status).toBe(201)
      const post1 = (await post1Res.json()) as { room: AgentRoomDetail; message: AgentRoomMessage }
      expect(post1.message.attachments).toHaveLength(1)
      expect(post1.message.attachments![0]!.id).toBe(imgRef.id)
      expect(post1.message.text).toBe('')

      // Idempotent replay with the same requestId and attachmentIds returns the exact same message.
      const replayRes = await owner.request(`agent-rooms/${roomId}/messages`, {
        method: 'POST',
        body: { requestId: post1ReqId, text: '', targetAgentId: agentA, attachmentIds: [imgRef.id] },
      })
      expect(replayRes.status).toBe(200)
      expect(((await replayRes.json()) as { message: AgentRoomMessage }).message.id).toBe(post1.message.id)

      const settled1 = await waitFor<AgentRoomDetail>(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
        return d.messages.some(m => m.author.kind === 'agent' && m.status === 'completed') ? d : undefined
      })
      const sidA = settled1.members.find(m => m.agentId === agentA)!.sessionId!
      const taskA1 = await owner.json<TaskDetail>(`tasks/${sidA}`)
      expect(taskA1.messages.some(m => m.role === 'user' && (m.attachments?.length ?? 0) === 1)).toBe(true)

      // Room attachment resolves for BOTH owner AND another dataScope='all' viewer, but NOT restricted dataScope='work'.
      const ownerResolve = await owner.json<{ files: Array<{ id: string; status: string }> }>('attachments/resolve', {
        method: 'POST',
        body: { ids: [imgRef.id] },
      })
      expect(ownerResolve.files[0]?.status).toBe('ok')
      const peerResolve = await peerViewer.json<{ files: Array<{ id: string; status: string }> }>('attachments/resolve', {
        method: 'POST',
        body: { ids: [imgRef.id] },
      })
      expect(peerResolve.files[0]?.status).toBe('ok')
      const restrictedResolve = await restricted.json<{ files: Array<{ id: string; status: string }> }>('attachments/resolve', {
        method: 'POST',
        body: { ids: [imgRef.id] },
      })
      expect(restrictedResolve.files[0]?.status).toBe('missing')

      // 2. Remote work-computer member refuses attachments cleanly (400).
      const noteBytes = Buffer.from('hello room attachment\n', 'utf8')
      const noteRef = await uploadDraft('spec.txt', noteBytes, 'attach-acp-a')
      const remoteRefused = await owner.request(`agent-rooms/${roomId}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: '@远端丙 请看附件', attachmentIds: [noteRef.id] },
      })
      expect(remoteRefused.status).toBe(400)

      // 3. Multi-agent parallel fan-out delivers independent attachment copies to BOTH 小甲 and 小乙!
      const post2Res = await owner.request(`agent-rooms/${roomId}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: '@小甲 @小乙 请核对这份说明文档', attachmentIds: [noteRef.id] },
      })
      expect(post2Res.status).toBe(201)
      const post2Body = (await post2Res.json()) as { message: AgentRoomMessage }
      const settled2 = await waitFor<AgentRoomDetail>(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
        const done = d.messages.filter(m => m.author.kind === 'agent' && m.status === 'completed')
        return (d.room.activeSpeakers?.length ?? 0) === 0 && done.length >= 4 ? d : undefined
      })
      const sidA2 = settled2.members.find(m => m.agentId === agentA)!.sessionId!
      const sidB2 = settled2.members.find(m => m.agentId === agentB)!.sessionId!
      const [taskA2, taskB2] = await Promise.all([owner.json<TaskDetail>(`tasks/${sidA2}`), owner.json<TaskDetail>(`tasks/${sidB2}`)])
      expect(taskA2.messages.some(m => m.role === 'user' && m.attachments?.some(a => a.name === 'spec.txt'))).toBe(true)
      expect(taskB2.messages.some(m => m.role === 'user' && m.attachments?.some(a => a.name === 'spec.txt'))).toBe(true)

      const indexPath = `agent-rooms/${roomId}/files`
      expect((await restricted.request(indexPath)).status).toBe(403)
      const index = await peerViewer.json<AgentRoomFiles>(indexPath)
      expect(index.attachments.map(row => row.attachment.id)).toEqual([noteRef.id, imgRef.id])
      expect(index.attachments.at(-1)?.messageId).toBe(post1.message.id)
      expect(index.sources.map(item => item.sessionId).sort()).toEqual([sidA2, sidB2].sort())
      for (const [task, sid] of [
        [taskA2, sidA2],
        [taskB2, sidB2],
      ] as const) {
        const turnId = task.messages.find(m => m.role === 'user' && m.attachments?.some(a => a.name === 'spec.txt'))?.turnId
        expect(turnId).toBeTruthy()
        const message = settled2.messages.find(m => m.sideSessionId === sid && m.triggerMessageId === post2Body.message.id)!
        expect(index.sources.find(item => item.sessionId === sid)?.turns).toContainEqual({
          turnId,
          messageId: message.id,
          at: message.at,
        })
      }
      expect(JSON.stringify(index)).not.toContain('请核对这份说明文档')

      // 4. A scope downgrade during the read must also hide generated files. 'files' still grants ordinary file access.
      const readDetail = HarnessHub.prototype.detail
      let downgraded = false
      const lookup = vi.spyOn(HarnessHub.prototype, 'detail').mockImplementation(async function (this: HarnessHub, id: string) {
        const detail = await readDetail.call(this, id)
        if (id === sidA2 && !downgraded) {
          downgraded = true
          const response = await owner.confirmed(`devices/${peerViewer.id}`, { method: 'PATCH', body: { dataScope: 'files' } })
          expect(response.status).toBe(200)
        }
        return detail
      })
      try {
        expect((await peerViewer.request(`tasks/${sidA2}/outputs`)).status).toBe(403)
        expect(downgraded).toBe(true)
        expect((await peerViewer.request(indexPath)).status).toBe(403)
      } finally {
        lookup.mockRestore()
      }

      // 5. Deleting the room cleans up room-bound attachments cleanly.
      expect((await owner.request(`agent-rooms/${roomId}`, { method: 'DELETE' })).status).toBe(200)
      expect((await owner.request(indexPath)).status).toBe(404)
      const afterDeleteResolve = await owner.json<{ files: Array<{ id: string; status: string }> }>('attachments/resolve', {
        method: 'POST',
        body: { ids: [imgRef.id, noteRef.id] },
      })
      expect(afterDeleteResolve.files.every(f => f.status === 'missing')).toBe(true)
    },
  )

  it('pages old room attachments by message without opening any Harness session', async () => {
    const id = newRoomId()
    const rows = Array.from({ length: 68 }, (_, i) => ({
      id: newRoomMessageId(),
      author: { kind: 'person' as const, deviceId: 'dev_test' },
      text: 'private room message',
      attachments: [
        {
          id: String(i).padStart(22, '0'),
          name: `file-${i}.txt`,
          kind: 'text' as const,
          mime: 'text/plain' as const,
          size: 4,
          sha256: 'b'.repeat(64),
        },
      ],
    }))
    const host = await startTestHost({
      seed: async ({ dataDir }) => {
        const store = await AgentRoomStore.open(dataDir)
        await store.create({
          id,
          title: '附件历史',
          memberIds: ['general'],
          receipt: { deviceId: 'dev_test', requestId: 'req-create-1', payloadHash: 'a'.repeat(64) },
        })
        await store.update(id, (record, at) => ({ ...record, messages: rows.map(m => ({ ...m, at })) }))
        await store.flush()
      },
    })
    hosts.push(host)
    const viewer = await host.enroll({ listener: 'unix' })
    const base = `agent-rooms/${id}/files`
    const reads = (['detail', 'detailHead', 'detailRows', 'detailSummary'] as const).map(name => vi.spyOn(HarnessHub.prototype, name))
    try {
      const first = await viewer.json<AgentRoomFiles>(base)
      expect(first.attachments).toHaveLength(64)
      expect(first.nextBefore).toBe(rows[4]!.id)
      expect(first.attachmentMessageIds).toEqual(rows.map(message => message.id).reverse())
      const older = await viewer.json<AgentRoomFiles>(`${base}?before=${first.nextBefore}`)
      expect(older.nextBefore).toBeUndefined()
      expect(older.attachmentMessageIds).toEqual(first.attachmentMessageIds)
      expect(older.attachments.map(item => item.messageId)).toEqual(
        rows
          .slice(0, 4)
          .reverse()
          .map(m => m.id),
      )
      expect((await viewer.request(`${base}?before=${newRoomMessageId()}`)).status).toBe(409)
      for (const read of reads) expect(read).not.toHaveBeenCalled()
    } finally {
      for (const read of reads) read.mockRestore()
    }
  })

  it('returns an ETag on room detail GET and honors If-None-Match with 304 until room revision changes', SLOW, async () => {
    const host = await startTestHost({ demo: false })
    hosts.push(host)
    const owner = await host.enroll({ listener: 'unix' })
    const agentRes = await owner.json<{ id?: string; agent?: { id: string } }>('custom-agents', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: '校验助手',
        description: 'ETag 测试',
        harnessId: 'standard',
        mode: 'agent',
        instructions: '你是校验助手',
        skills: [],
      },
    })
    const agentId = agentRes.id ?? agentRes.agent!.id
    const created = await owner.json<{ room: AgentRoomDetail }>('agent-rooms', {
      method: 'POST',
      body: { requestId: randomUUID(), title: 'ETag 校验房', memberIds: [agentId] },
    })
    const roomId = created.room.room.id

    const first = await owner.request(`agent-rooms/${roomId}?limit=30`)
    expect(first.status).toBe(200)
    const etag = first.headers.get('etag')
    expect(etag).toMatch(/^"rm-[0-9a-f]{24}"$/u)

    const cached = await owner.request(`agent-rooms/${roomId}?limit=30`, {
      headers: { 'if-none-match': etag! },
    })
    expect(cached.status).toBe(304)
    expect(await cached.text()).toBe('')

    // Mutating the room (rename) rotates the ETag and serves 200 again.
    const renamed = await owner.request(`agent-rooms/${roomId}`, {
      method: 'PATCH',
      body: { requestId: randomUUID(), baseRevision: created.room.room.revision, title: 'ETag 校验房 2' },
    })
    expect(renamed.status).toBe(200)

    const fresh = await owner.request(`agent-rooms/${roomId}?limit=30`, {
      headers: { 'if-none-match': etag! },
    })
    expect(fresh.status).toBe(200)
    const nextEtag = fresh.headers.get('etag')
    expect(nextEtag).toMatch(/^"rm-[0-9a-f]{24}"$/u)
    expect(nextEtag).not.toBe(etag)
  })

  it(
    'prunes deleted Agents from rooms immediately, settles unsettled remote turns, allows 0-member rooms, and heals pre-existing rooms on startup',
    SLOW,
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'latch-room-prune-'))
      tempDirs.push(root)
      const dataDir = join(root, 'data')
      const workspaceRoot = join(root, 'workspace')
      const host1 = await startTestHost({ demo: false, dataDir, workspaceRoot })
      hosts.push(host1)
      const owner = await host1.enroll({ listener: 'unix' })

      const repliesFile = join(root, 'prune-replies.json')
      await writeFile(repliesFile, JSON.stringify(['已收到并完成核对。']))
      expect(
        (
          await owner.confirmed('agents', {
            method: 'POST',
            body: {
              id: 'prune-acp',
              name: 'Prune ACP',
              command: process.execPath,
              args: [FAKE_ACP_AGENT],
              env: { FAKE_ACP_REPLY_QUEUE: repliesFile },
            },
          })
        ).status,
      ).toBe(201)

      const makeAgent = async (body: Record<string, unknown>) => {
        const res = await owner.json<{ id?: string; agent?: { id: string } }>('custom-agents', {
          method: 'POST',
          body: { requestId: randomUUID(), harnessId: 'prune-acp', mode: 'agent', instructions: '助手', skills: [], ...body },
        })
        return res.id ?? res.agent!.id
      }
      const agentA = await makeAgent({ name: '甲助手', description: '本地甲' })
      const agentB = await makeAgent({ name: '乙助手', description: '本地乙' })
      const remoteHostId = 'c'.repeat(52)
      const agentRemote = await makeAgent({
        name: '远端丙',
        description: '远端',
        harnessId: 'standard',
        workComputer: { hostId: remoteHostId, agentId: `agt_${randomUUID()}` },
      })

      const room1 = (
        await owner.json<{ room: AgentRoomDetail }>('agent-rooms', {
          method: 'POST',
          body: { requestId: randomUUID(), title: '三人协作房', memberIds: [agentA, agentB, agentRemote] },
        })
      ).room.room
      const soloRoom = (
        await owner.json<{ room: AgentRoomDetail }>('agent-rooms', {
          method: 'POST',
          body: { requestId: randomUUID(), title: '单人房', memberIds: [agentA] },
        })
      ).room.room

      // Post in room1 targeting local A and remote C so A gets a backing session and C gets a prepared remote turn.
      const post = await owner.json<{
        room: AgentRoomDetail
        remoteDispatches?: Array<{ messageId: string }>
      }>(`agent-rooms/${room1.id}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: '@甲助手 @远端丙 一起看下' },
      })
      const remoteMsgId = post.remoteDispatches![0]!.messageId
      const settled = await waitFor<AgentRoomDetail>(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${room1.id}`)
        return d.messages.some(m => m.author.kind === 'agent' && !m.remote && m.status === 'completed') ? d : undefined
      })
      const sessionA = settled.members.find(m => m.agentId === agentA)!.sessionId!

      const remoteDevId = `dev_${'R'.repeat(22)}`
      const mentionUuid = randomUUID()
      const p1 = await owner.request(`agent-rooms/${room1.id}/messages/${remoteMsgId}/remote`, {
        method: 'PATCH',
        body: { baseRevision: 1, status: 'prepared', deviceId: remoteDevId },
      })
      expect(p1.status).toBe(200)
      const p2 = await owner.request(`agent-rooms/${room1.id}/messages/${remoteMsgId}/remote`, {
        method: 'PATCH',
        body: { baseRevision: 2, status: 'waiting-approval', mentionId: mentionUuid, sessionId: 'remote-ses-prune-1' },
      })
      expect(p2.status).toBe(200)
      const beforeDeleteDetail = await owner.json<AgentRoomDetail>(`agent-rooms/${room1.id}`)
      const beforeUpdatedAt = beforeDeleteDetail.room.updatedAt
      const beforeRevision = beforeDeleteDetail.room.revision

      // Pending remote turns include C before deletion.
      const pendingBefore = await owner.json<{ turns: Array<{ messageId: string }> }>('agent-rooms/remote-turns')
      expect(pendingBefore.turns.some(t => t.messageId === remoteMsgId)).toBe(true)

      // 1. Deleting remote Agent C prunes C from room1, settles its remote turn to cancelled, bumps revision without jumping updatedAt.
      expect((await owner.request(`custom-agents/${agentRemote}`, { method: 'DELETE', body: { requestId: randomUUID() } })).status).toBe(
        200,
      )
      const afterDeleteRemote = await owner.json<AgentRoomDetail>(`agent-rooms/${room1.id}`)
      expect(afterDeleteRemote.members.map(m => m.agentId)).toEqual([agentA, agentB])
      expect(afterDeleteRemote.room.memberIds).toEqual([agentA, agentB])
      expect(afterDeleteRemote.room.remoteHosts).toBeUndefined()
      expect(afterDeleteRemote.room.revision).toBeGreaterThan(beforeRevision)
      expect(afterDeleteRemote.room.updatedAt).toBe(beforeUpdatedAt)
      const settledRemoteMsg = afterDeleteRemote.messages.find(m => m.id === remoteMsgId)
      expect(settledRemoteMsg?.status).toBe('cancelled')
      expect(settledRemoteMsg?.remote?.status).toBe('cancelled')
      const pendingAfter = await owner.json<{ turns: Array<{ messageId: string }> }>('agent-rooms/remote-turns')
      expect(pendingAfter.turns.some(t => t.messageId === remoteMsgId)).toBe(false)

      // 2. Deleting local Agent A prunes A from both rooms, retires A's backing session, and allows soloRoom to hold 0 members.
      expect((await owner.request(`custom-agents/${agentA}`, { method: 'DELETE', body: { requestId: randomUUID() } })).status).toBe(200)
      const snapAfterA = await owner.json<AppSnapshot>('snapshot')
      expect(snapAfterA.agentRooms?.find(r => r.id === room1.id)?.memberIds).toEqual([agentB])
      expect(snapAfterA.agentRooms?.find(r => r.id === soloRoom.id)?.memberIds).toEqual([])
      expect(snapAfterA.tasks.some(t => t.id === sessionA)).toBe(false)

      // 0-member room still supports rename, refuses untargeted messages with 409 room-no-members, and allows adding a live member.
      const soloDetail0 = await owner.json<AgentRoomDetail>(`agent-rooms/${soloRoom.id}`)
      expect(soloDetail0.members).toEqual([])
      const renamedSolo = await owner.request(`agent-rooms/${soloRoom.id}`, {
        method: 'PATCH',
        body: { requestId: randomUUID(), baseRevision: soloDetail0.room.revision, title: '空房改名' },
      })
      expect(renamedSolo.status).toBe(200)
      const sendEmpty = await owner.request(`agent-rooms/${soloRoom.id}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: '有人吗' },
      })
      expect(sendEmpty.status).toBe(409)
      expect(await sendEmpty.json()).toMatchObject({ error: 'room-no-members' })
      const soloDetail1 = await owner.json<AgentRoomDetail>(`agent-rooms/${soloRoom.id}`)
      const readded = await owner.request(`agent-rooms/${soloRoom.id}`, {
        method: 'PATCH',
        body: { requestId: randomUUID(), baseRevision: soloDetail1.room.revision, addMemberId: agentB },
      })
      expect(readded.status).toBe(200)
      expect(((await readded.json()) as AgentRoomDetail).members.map(m => m.agentId)).toEqual([agentB])

      // 3. Startup healing: inject a stale deleted agent ID into persisted room JSON on disk and restart the Host.
      await host1.close()
      hosts.pop()
      const roomFile = join(dataDir, 'agents', 'rooms', `${room1.id}.json`)
      const raw = JSON.parse(await readFile(roomFile, 'utf8')) as AgentRoomRecord
      raw.members.push({ agentId: `agt_${randomUUID()}`, addedAt: '2026-12-01T00:00:00.000Z' })
      await writeFile(roomFile, JSON.stringify(raw))

      const host2 = await startTestHost({ demo: false, dataDir, workspaceRoot })
      hosts.push(host2)
      const owner2 = await host2.enroll({ listener: 'unix' })
      const healed = await owner2.json<AgentRoomDetail>(`agent-rooms/${room1.id}`)
      expect(healed.members.map(m => m.agentId)).toEqual([agentB])
      expect(healed.room.memberIds).toEqual([agentB])
    },
  )

  it(
    'runs multi-folder project chat rooms with isolated per-repo worktrees for each member and supports user-controlled room deletion cleanup',
    SLOW,
    async () => {
      const host = await startTestHost({ demo: false })
      hosts.push(host)
      const owner = await host.enroll({ listener: 'unix' })

      const repoA = join(host.root, 'room-repo-a')
      const repoB = join(host.root, 'room-repo-b')
      await mkdir(repoA, { recursive: true })
      await mkdir(repoB, { recursive: true })
      const git = findGit()!
      for (const [dir, file] of [
        [repoA, 'a.ts'],
        [repoB, 'b.ts'],
      ] as const) {
        const run = (...args: string[]) =>
          execFileSync(git, ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'init.defaultBranch=main', ...args], {
            cwd: dir,
            env: { PATH: process.env.PATH, HOME: host.root, GIT_CONFIG_NOSYSTEM: '1' },
            stdio: 'pipe',
          })
        run('init', '-q')
        await writeFile(join(dir, file), `export const x = 1\n`)
        run('add', '-A')
        run('commit', '-qm', 'init')
      }

      const wsRes = await owner.addFolders({ paths: [repoA, repoB], name: 'multi-room-proj' })
      expect(wsRes.status).toBe(201)
      const { workspace } = (await wsRes.json()) as { workspace: { id: string } }

      const replyQueueA = join(host.root, 'multi-wt-a.json')
      const replyQueueB = join(host.root, 'multi-wt-b.json')
      await writeFile(
        replyQueueA,
        JSON.stringify([
          '很熟悉！平时正常聊天不会触发 `[[LATCH_ENTER_WORKTREE]]` 创建工作树。',
          '[[LATCH_NO_REPLY]]',
          ROOM_ENTER_WORKTREE_MARKER,
          'Reviewer 已在双仓独立工作树中完成评审与补丁验证。',
          '[[LATCH_NO_REPLY]]',
          'Reviewer 已在同一独立工作树中完成追问检查。',
        ]),
      )
      await writeFile(
        replyQueueB,
        JSON.stringify(['我们经常配合，架构讨论阶段零开销秒回。', ROOM_ENTER_WORKTREE_MARKER, '架构师 已在双仓独立工作树中完成代码改造。']),
      )

      expect(
        (
          await owner.confirmed('agents', {
            method: 'POST',
            body: {
              id: 'multi-wt-acp-a',
              name: 'ACP A',
              command: process.execPath,
              args: [FAKE_ACP_AGENT],
              env: { FAKE_ACP_REPLY_QUEUE: replyQueueA },
            },
          })
        ).status,
      ).toBe(201)
      expect(
        (
          await owner.confirmed('agents', {
            method: 'POST',
            body: {
              id: 'multi-wt-acp-b',
              name: 'ACP B',
              command: process.execPath,
              args: [FAKE_ACP_AGENT],
              env: { FAKE_ACP_REPLY_QUEUE: replyQueueB },
            },
          })
        ).status,
      ).toBe(201)

      const mkAgent = async (name: string, harnessId: string) => {
        const res = await owner.json<{ id?: string; agent?: { id: string } }>('custom-agents', {
          method: 'POST',
          body: {
            requestId: randomUUID(),
            name,
            description: name,
            harnessId,
            mode: 'agent',
            instructions: `你是 ${name}`,
            skills: [],
          },
        })
        return res.id ?? res.agent!.id
      }
      const reviewerId = await mkAgent('专业 Reviewer', 'multi-wt-acp-a')
      const architectId = await mkAgent('专业架构师', 'multi-wt-acp-b')

      // Create multi-folder room with worktree: true — previously failed with "新工作树只用于只有一个文件夹的项目".
      const createRes = await owner.request('agent-rooms', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          title: '多仓并行评审',
          workspaceId: workspace.id,
          worktree: true,
          memberIds: [reviewerId, architectId],
        },
      })
      expect(createRes.status).toBe(201)
      const { room: created } = (await createRes.json()) as { room: AgentRoomDetail }
      const roomId = created.room.id

      // 1. Normal chat turn on a `worktree: true` room MUST start instantly with ZERO git worktrees created!
      const chatRes = await owner.request(`agent-rooms/${roomId}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: '@专业 Reviewer @专业架构师 你俩互相熟悉吗？' },
      })
      expect(chatRes.status).toBe(201)
      const chatInitial = (await chatRes.json()) as { room: AgentRoomDetail }
      for (const speaker of chatInitial.room.room.activeSpeakers ?? []) {
        expect(speaker.activity).not.toBe('正在准备工作树…')
      }

      const chatSettled = await waitFor<AgentRoomDetail>(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
        const done = d.messages.filter(m => m.author.kind === 'agent' && m.status === 'completed')
        return (d.room.activeSpeakers?.length ?? 0) === 0 && done.length >= 3 ? d : undefined
      })
      expect(chatSettled.messages.filter(m => m.author.kind === 'agent' && m.status === 'failed')).toHaveLength(0)
      const chatWtPreview = await owner.json<{
        summary: { total: number }
      }>(`agent-rooms/${roomId}/worktrees`)
      expect(chatWtPreview.summary.total).toBe(0)
      const lightSidA = chatSettled.members.find(m => m.agentId === reviewerId)!.sessionId!
      const lightTaskA = await owner.json<TaskDetail>(`tasks/${lightSidA}`)
      expect(lightTaskA.summary.worktree).toBeUndefined()
      expect(lightTaskA.summary.worktrees).toBeUndefined()

      // 2. Entering a coding scenario: Agents emit `[[LATCH_ENTER_WORKTREE]]`, seamlessly provisioning isolated 2-repo worktrees!
      // The request is longer than the clip earlier history gets: the session that restarts in the worktree is the one
      // that writes the code, so it has to read all of it too.
      const longSpec = `${'评测算法的改动细则：逐项对齐新的评分口径。'.repeat(80)}最后一条：结果写回 summary.json。`
      expect(longSpec.length).toBeGreaterThan(1_200)
      const postRes = await owner.request(`agent-rooms/${roomId}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: `@专业 Reviewer @专业架构师 请在各自独立工作树里修改评测算法。${longSpec}` },
      })
      expect(postRes.status).toBe(201)

      const settled = await waitFor<AgentRoomDetail>(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
        const done = d.messages.filter(m => m.author.kind === 'agent' && m.status === 'completed')
        return (d.room.activeSpeakers?.length ?? 0) === 0 && done.length >= 6 ? d : undefined
      })
      expect(settled.messages.filter(m => m.author.kind === 'agent' && m.status === 'failed')).toHaveLength(0)
      const codingReplies = settled.messages.slice(-3, -1)
      expect(codingReplies.map(m => m.text)).toEqual(
        expect.arrayContaining(['Reviewer 已在双仓独立工作树中完成评审与补丁验证。', '架构师 已在双仓独立工作树中完成代码改造。']),
      )
      for (const msg of codingReplies) {
        expect(msg.text).not.toContain(ROOM_ENTER_WORKTREE_MARKER)
      }

      // Both members now own 2 worktrees (total 4 slots across the room), and the old lightweight session was retired!
      const wtPreview = await owner.json<{
        roomId: string
        slots: Array<{ sessionId: string; folderId: string; tier: string }>
        summary: { total: number; pristine: number; dirty: number }
      }>(`agent-rooms/${roomId}/worktrees`)
      expect(wtPreview.summary.total).toBe(4)
      expect(wtPreview.summary.pristine).toBe(4)

      // 3. Subsequent follow-up turn reuses the member's active isolated worktree session without creating extra worktrees.
      const sidA = settled.members.find(m => m.agentId === reviewerId)!.sessionId!
      expect(sidA).not.toBe(lightSidA)
      const worktreePrompt = (await owner.json<TaskDetail>(`tasks/${sidA}`)).messages.find(m => m.role === 'user')!.text
      expect(worktreePrompt).toContain('最后一条：结果写回 summary.json。')
      const followRes = await owner.request(`agent-rooms/${roomId}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: '@专业 Reviewer 再确认一下边界条件' },
      })
      expect(followRes.status).toBe(201)
      const afterFollow = await waitFor<AgentRoomDetail>(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
        const done = d.messages.filter(m => m.author.kind === 'agent' && m.status === 'completed')
        return (d.room.activeSpeakers?.length ?? 0) === 0 && done.length >= 7 ? d : undefined
      })
      expect(afterFollow.members.find(m => m.agentId === reviewerId)!.sessionId).toBe(sidA)
      const wtAfterFollow = await owner.json<{ summary: { total: number } }>(`agent-rooms/${roomId}/worktrees`)
      expect(wtAfterFollow.summary.total).toBe(4)

      // Dirty one member's repoA worktree, then delete the room with `worktreeRelease: 'clean'`.
      const taskA = await owner.json<TaskDetail>(`tasks/${sidA}`)
      expect(taskA.summary.worktrees).toHaveLength(2)
      const dirtyDir = taskA.summary.cwd!
      await writeFile(join(dirtyDir, 'notes.md'), 'keep my review notes\n')

      const wtPreview2 = await owner.json<{
        summary: { total: number; pristine: number; dirty: number }
      }>(`agent-rooms/${roomId}/worktrees`)
      expect(wtPreview2.summary).toMatchObject({ total: 4, pristine: 3, dirty: 1 })

      const delRes = await owner.request(`agent-rooms/${roomId}`, {
        method: 'DELETE',
        body: { requestId: randomUUID(), worktreeRelease: 'clean' },
      })
      expect(delRes.status).toBe(200)
      const delBody = (await delRes.json()) as { deleted: boolean; worktrees?: { removedCount: number } }
      expect(delBody.deleted).toBe(true)
      expect(delBody.worktrees?.removedCount).toBe(3)
      // Dirty worktree is preserved intact!
      expect(existsSync(join(dirtyDir, 'notes.md'))).toBe(true)
    },
  )

  it(
    'supports Builtin standard on-demand worktree creation via enter_worktree tool while keeping pre-worktree chat read-only and zero-cost',
    SLOW,
    async () => {
      const seenToolsPerCall: Array<string[]> = []
      const provider: ModelProvider = {
        id: 'room-lazy-wt-model',
        name: 'Room lazy worktree',
        model: 'fixture',
        async *stream({ messages, tools }) {
          const toolNames = (tools ?? []).map(t => t.name)
          seenToolsPerCall.push(toolNames)
          const last = messages.at(-1)!
          if (last.role === 'user' && last.content.includes('实现 healthcheck')) {
            if (toolNames.includes(ROOM_ENTER_WORKTREE_TOOL_NAME)) {
              yield {
                type: 'tool-call',
                call: {
                  id: randomUUID(),
                  name: ROOM_ENTER_WORKTREE_TOOL_NAME,
                  arguments: { reason: '写入 healthcheck.ts' },
                },
              }
              yield { type: 'finish', reason: 'tool-calls' }
              return
            }
            if (toolNames.includes('write_file')) {
              yield {
                type: 'tool-call',
                call: {
                  id: randomUUID(),
                  name: 'write_file',
                  arguments: { path: 'healthcheck.ts', content: 'export const ok = true\n' },
                },
              }
              yield { type: 'finish', reason: 'tool-calls' }
              return
            }
          }
          if (last.role === 'tool' && last.content.includes('已请求创建独立 Git 工作树')) {
            yield { type: 'text', text: '' }
            yield { type: 'finish', reason: 'stop' }
            return
          }
          if (last.role === 'tool') {
            yield { type: 'text', text: '已在独立工作树中新增 healthcheck.ts。' }
            yield { type: 'finish', reason: 'stop' }
            return
          }
          yield { type: 'text', text: '熟悉！日常聊天无需创建工作树。' }
          yield { type: 'finish', reason: 'stop' }
        },
      }

      const host = await startTestHost({
        demo: false,
        providerId: provider.id,
        plugins: [
          {
            id: 'room-lazy-wt-plugin',
            name: 'Room lazy worktree fixture',
            version: '1',
            description: '',
            activate(ctx) {
              ctx.registerProvider(provider)
            },
          },
        ],
      })
      hosts.push(host)
      const owner = await host.enroll({ listener: 'unix' })

      const repo = join(host.root, 'lazy-wt-repo')
      await mkdir(repo, { recursive: true })
      const git = findGit()!
      const runGit = (...args: string[]) =>
        execFileSync(git, ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'init.defaultBranch=main', ...args], {
          cwd: repo,
          env: { PATH: process.env.PATH, HOME: host.root, GIT_CONFIG_NOSYSTEM: '1' },
          stdio: 'pipe',
        })
      runGit('init', '-q')
      await writeFile(join(repo, 'index.ts'), 'export const v = 1\n')
      runGit('add', '-A')
      runGit('commit', '-qm', 'init')

      const wsRes = await owner.addFolders({ paths: [repo], name: 'lazy-wt-proj' })
      expect(wsRes.status).toBe(201)
      const { workspace } = (await wsRes.json()) as { workspace: { id: string } }

      const agentRes = await owner.json<{ id?: string; agent?: { id: string } }>('custom-agents', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          name: 'Latch 推荐官',
          description: '协调与开发',
          harnessId: 'standard',
          mode: 'agent',
          model: { providerId: provider.id, model: 'fixture' },
          engineOptions: { mode: 'rule' },
          instructions: '你是 Latch 推荐官',
          skills: [],
        },
      })
      const agentId = agentRes.id ?? agentRes.agent!.id

      const createRes = await owner.json<{ room: AgentRoomDetail }>('agent-rooms', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          title: '按需工作树房间',
          workspaceId: workspace.id,
          worktree: true,
          memberIds: [agentId],
        },
      })
      const roomId = createRes.room.room.id

      // 1. Normal chat turn: zero worktrees created, pre-worktree session clamped to read-only `plan` mode.
      await owner.json(`agent-rooms/${roomId}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: '@Latch 推荐官 你和 devbox 小助手熟悉嘛' },
      })
      const afterChat = await waitFor<AgentRoomDetail>(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
        return d.messages.some(m => m.author.kind === 'agent' && m.status === 'completed') ? d : undefined
      })
      const chatReply = afterChat.messages.find(m => m.author.kind === 'agent')!
      expect(chatReply.text).toBe('熟悉！日常聊天无需创建工作树。')
      const chatSid = afterChat.members[0]!.sessionId!
      const chatTask = await owner.json<TaskDetail>(`tasks/${chatSid}`)
      expect(chatTask.summary.worktree).toBeUndefined()
      expect(chatTask.permission?.expectedMode).toBe('plan')
      expect((await owner.json<{ summary: { total: number } }>(`agent-rooms/${roomId}/worktrees`)).summary.total).toBe(0)

      // 2. Coding turn: Agent calls `enter_worktree`, Host creates isolated worktree with full `rule` mode, writes only in worktree!
      await owner.json(`agent-rooms/${roomId}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: '@Latch 推荐官 请帮我实现 healthcheck 接口' },
      })
      const afterCode = await waitFor<AgentRoomDetail>(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
        const done = d.messages.filter(m => m.author.kind === 'agent' && m.status === 'completed')
        return done.length >= 2 ? d : undefined
      })
      const codeReply = afterCode.messages.at(-1)!
      expect(codeReply.text).toBe('已在独立工作树中新增 healthcheck.ts。')
      expect(codeReply.delivery).toMatchObject({ files: 1, paths: ['healthcheck.ts'] })
      expect(codeReply.delivery?.branch).toMatch(/^latch\//u)

      const codeSid = afterCode.members[0]!.sessionId!
      expect(codeSid).not.toBe(chatSid)
      const codeTask = await owner.json<TaskDetail>(`tasks/${codeSid}`)
      expect(codeTask.summary.worktree?.branch).toMatch(/^latch\//u)
      expect(codeTask.permission?.expectedMode).toBe('rule')
      // Upgraded worktree session no longer offers `enter_worktree`, and main repo directory stayed completely untouched!
      expect(seenToolsPerCall.at(-1)).not.toContain(ROOM_ENTER_WORKTREE_TOOL_NAME)
      expect(existsSync(join(repo, 'healthcheck.ts'))).toBe(false)
      expect(existsSync(join(codeTask.summary.cwd!, 'healthcheck.ts'))).toBe(true)
    },
  )

  it('serves GET /agent-rooms and GET /agent-rooms/:id without scanning HarnessHub.listTasks, and suppresses roomOf phase-only snapshot invalidations', async () => {
    const host = await startTestHost({ demo: true })
    hosts.push(host)
    const owner = await host.enroll({ listener: 'unix' })
    const createdAgent = await owner.json<{ id?: string; agent?: { id: string } }>('custom-agents', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: '极速助手',
        description: '验证零全盘扫描',
        harnessId: 'standard',
        mode: 'agent',
        instructions: '你是极速助手',
        skills: [],
      },
    })
    const agentId = createdAgent.id ?? createdAgent.agent!.id
    const created = await owner.json<{ room: AgentRoomDetail }>('agent-rooms', {
      method: 'POST',
      body: { requestId: randomUUID(), title: '极速读取验证房', memberIds: [agentId] },
    })
    const roomId = created.room.room.id

    const listSpy = vi.spyOn(HarnessHub.prototype, 'listTasks')
    try {
      const listRes = await owner.request('agent-rooms')
      expect(listRes.status).toBe(200)
      const detailRes = await owner.request(`agent-rooms/${roomId}?limit=20`)
      expect(detailRes.status).toBe(200)
      const etag = detailRes.headers.get('etag')
      expect(etag).toMatch(/^"rm-[a-f0-9]{24}"$/u)

      const notModified = await owner.request(`agent-rooms/${roomId}?limit=20`, {
        headers: { 'if-none-match': etag! },
      })
      expect(notModified.status).toBe(304)
      expect(listSpy).not.toHaveBeenCalled()
    } finally {
      listSpy.mockRestore()
    }

    // Room backing sessions flipping between model/tool/command must not emit full-snapshot invalidations.
    const observations = new SessionObservations()
    const baseTask: TaskSummary = {
      id: 'ses_room_backing',
      title: '极速读取验证房 · 通用',
      status: 'running',
      harnessId: 'standard',
      updatedAt: '2026-12-21T12:00:00.000Z',
      runId: 'run_1',
      roomOf: { roomId, agentId: 'general' },
      live: { runId: 'run_1', activity: 'model', since: '2026-12-21T12:00:00.000Z', lastEventAt: '2026-12-21T12:00:00.000Z' },
    }
    const facts = {
      isPrivate: true,
      queuedNext: false,
      prNotice: undefined,
      settledApprovalIds: undefined,
      pendingQuestionIds: undefined,
    }
    const first = observations.observe(baseTask, [], facts, 1)
    expect(first.summaryChanged).toBe(true)
    const toolFlip = observations.observe(
      { ...baseTask, live: { ...baseTask.live!, activity: 'tool', lastEventAt: '2026-12-21T12:00:02.000Z' } },
      [],
      facts,
      2,
    )
    expect(toolFlip.summaryChanged).toBe(false)
    const settledFlip = observations.observe({ ...baseTask, status: 'idle', live: undefined }, [], facts, 3)
    expect(settledFlip.summaryChanged).toBe(true)
  })

  it('names the member whose turn has ended only until its reply has been recorded', SLOW, async () => {
    const { read, agentId, release } = await setupUnrecordedReply()
    try {
      const saving = await read()
      expect(saving.room.savingAgentIds).toEqual([agentId])
      expect(saving.room.activeSpeakers ?? []).toEqual([])
    } finally {
      release()
    }
    await expect.poll(async () => (await read()).messages.at(-1)?.status).toBe('completed')
    expect((await read()).room.savingAgentIds).toBeUndefined()
  })

  it('closes only after a finished reply is written to its room', SLOW, async () => {
    const { host, roomId, release, folder } = await setupUnrecordedReply()
    const closing = host.host.close().then(() => 'closed')
    try {
      expect(await Promise.race([closing, delay(500, 'waiting')])).toBe('waiting')
    } finally {
      release()
      await closing
    }
    const saved = JSON.parse(await readFile(join(folder, `${roomId}.json`), 'utf8')) as AgentRoomRecord
    expect(saved.messages.at(-1)).toMatchObject({ author: { kind: 'agent' }, status: 'completed' })
  })

  it('closes only after a member start under way has ended', SLOW, async () => {
    const { host, bridge, post } = await setupStopRoom()
    const held = deferred()
    const release = deferred()
    const create = bridge.createTask.bind(bridge)
    let started: string | undefined
    vi.spyOn(bridge, 'createTask').mockImplementationOnce(async input => {
      held.resolve()
      await release.promise
      return create(input).finally(() => {
        started = 'ended'
      })
    })
    await post('请检查')
    await held.promise
    const closing = host.host.close().then(() => 'closed')
    try {
      expect(await Promise.race([closing, delay(500, 'waiting')])).toBe('waiting')
    } finally {
      release.resolve()
      await closing
    }
    expect(started).toBe('ended')
  })

  it.each(['deleted room', 'failed write'] as const)('settles a reply that cannot be recorded: %s', SLOW, async cause => {
    const lines: string[] = []
    const { host, owner, roomId, read, release, folder } = await setupUnrecordedReply({ log: line => lines.push(line) })
    const reports = () => lines.filter(line => line.includes('聊天室的回应没有记录'))
    if (cause === 'deleted room') {
      expect((await owner.request(`agent-rooms/${roomId}`, { method: 'DELETE' })).ok).toBe(true)
      release()
      await host.host.close()
      expect(reports()).toEqual([])
      expect(existsSync(join(folder, `${roomId}.json`))).toBe(false)
      return
    }
    await rm(folder, { recursive: true })
    await writeFile(folder, '')
    release()
    await expect.poll(reports).toHaveLength(1)
    // The Host goes on: once the folder can be written again, the room says that this reply's outcome is unknown.
    await rm(folder)
    expect((await read()).messages.at(-1)?.status).toBe('unknown')
  })

  it.each(['before', 'after'] as const)(
    'acknowledges a room stop only after cleanup when stopped %s driver acceptance',
    SLOW,
    async timing => {
      const { bridge, owner, agentId, roomId, post, stopMember, untilDetached } = await setupStopRoom()

      // Hold the handoff on either side of the real driver. A stop must withdraw an unaccepted turn
      // or wait for the newly accepted session to be retired, even though it has no room binding yet.
      const held = deferred()
      const release = deferred()
      const create = bridge.createTask.bind(bridge)
      const creation = vi.spyOn(bridge, 'createTask').mockImplementationOnce(async input => {
        if (timing === 'before') {
          held.resolve()
          await release.promise
        }
        const result = await create(input)
        if (timing === 'after') {
          held.resolve()
          await release.promise
        }
        return result
      })
      try {
        const posted = await post('@检查员 请检查')
        expect(posted.room.room.activeSpeakers?.some(s => s.agentId === agentId)).toBe(true)
        await held.promise
        const stopping = stopMember()
        await untilDetached()
        release.resolve()
        const stopped = await stopping
        expect(stopped.messages.find(m => m.author.kind === 'agent')?.status).toBe('cancelled')
        const snapshot = await owner.json<AppSnapshot>('snapshot')
        expect(snapshot.tasks.some(t => t.roomOf?.roomId === roomId)).toBe(false)
        if (timing === 'before') {
          await expect(creation.mock.results[0].value).rejects.toMatchObject({ code: 'cancelled-before-send' })
        } else {
          await expect(creation.mock.results[0].value).resolves.toHaveProperty('sessionId')
        }
      } finally {
        release.resolve()
        creation.mockRestore()
      }
    },
  )

  it(
    'removes a member, archives a room and stops automatic replies and reply sync while the audit is down, and refuses anything mixed with them',
    SLOW,
    async () => {
      const host = await startTestHost({ demo: true })
      hosts.push(host)
      const owner = await host.enroll({ listener: 'unix' })
      const create = async (name: string) =>
        (
          await owner.json<{ id: string }>('custom-agents', {
            method: 'POST',
            body: {
              requestId: randomUUID(),
              name,
              description: name,
              harnessId: 'standard',
              mode: 'agent',
              instructions: name,
              skills: [],
            },
          })
        ).id
      const [first, second, outsider] = [await create('检查员'), await create('记录员'), await create('旁观者')]
      const { room } = await owner.json<{ room: AgentRoomDetail }>('agent-rooms', {
        method: 'POST',
        body: { requestId: randomUUID(), title: '收紧', memberIds: [first, second], syncRemoteReplies: true },
      })
      const path = `agent-rooms/${room.room.id}`
      const read = async () => (await owner.json<AgentRoomDetail>(path)).room
      const patch = async (change: object) =>
        owner.request(path, { method: 'PATCH', body: { requestId: randomUUID(), baseRevision: (await read()).revision, ...change } })
      const audit = host.host.security.audit
      const append = audit.append.bind(audit)
      const spy = vi
        .spyOn(audit, 'append')
        .mockImplementation(event =>
          event.action === 'agent.room.changed' ? Promise.reject(new AppError(503, 'audit-unavailable', '审计暂不可用')) : append(event),
        )
      const refused = async (change: object) => {
        const before = await read()
        const response = await patch(change)
        expect(response.status, JSON.stringify(change)).toBe(503)
        expect(await read()).toEqual(before)
      }
      const applied = async (change: object) => {
        const response = await patch(change)
        expect(response.status, JSON.stringify(change)).toBe(200)
        expect(response.headers.get('x-latch-audit')).toBe('failed')
        return read()
      }
      try {
        for (const reduction of [{ removeMemberId: second }, { archived: true }, { syncRemoteReplies: false }])
          for (const other of [{ addMemberId: outsider }, { workspaceId: null, worktree: true }, { title: '改名' }, { autoRelay: true }])
            await refused({ ...reduction, ...other })
        await refused({ addMemberId: outsider })
        await refused({ removeMemberId: second, syncRemoteReplies: true })

        expect((await applied({ syncRemoteReplies: false })).syncRemoteReplies).toBe(false)
        await refused({ syncRemoteReplies: true })
        await refused({ removeMemberId: second, syncRemoteReplies: true })
        expect((await applied({ autoRelay: false })).autoRelay).toBe(false)
        await refused({ autoRelay: true })
        expect((await applied({ removeMemberId: second })).memberIds).toEqual([first])
        expect((await applied({ archived: true })).archived).toBe(true)
        await refused({ archived: false })
      } finally {
        spy.mockRestore()
      }
      const restored = await patch({ archived: false })
      expect(restored.status).toBe(200)
      expect(restored.headers.get('x-latch-audit')).toBeNull()
    },
  )

  it('waits for a repeated stop without blocking another room member', SLOW, async () => {
    const { bridge, post, agentId, read, stopMember, untilDetached } = await setupStopRoom(true)
    const held = deferred()
    const release = deferred()
    const create = bridge.createTask.bind(bridge)
    const creation = vi.spyOn(bridge, 'createTask').mockImplementationOnce(async input => {
      const result = await create(input)
      held.resolve()
      await release.promise
      return result
    })
    let returned = false
    const stop = async () => {
      const result = await stopMember()
      returned = true
      return result
    }
    try {
      await post('@检查员 请检查')
      await held.promise
      const first = stop()
      await untilDetached()
      const again = stop()
      await post('@记录员 请记录')
      await waitFor(async () => {
        const { messages } = await read()
        return messages.find(m => m.author.kind === 'agent' && m.author.agentId !== agentId && m.status === 'completed')
      })
      expect(returned).toBe(false)
      release.resolve()
      for (const result of await Promise.all([first, again])) {
        expect(result.messages.find(m => m.author.kind === 'agent' && m.author.agentId === agentId)?.status).toBe('cancelled')
      }
    } finally {
      release.resolve()
      creation.mockRestore()
    }
  })

  it.each(['interrupted', 'newer', 'unconfirmed'] as const)(
    'checks the exact room turn after an early stop when the reused session is %s',
    SLOW,
    async currentRun => {
      const { bridge, post, read, stop, stopMember } = await setupStopRoom()
      await post('请检查')
      const sessionId = await waitFor(async () => {
        const current = await read()
        return current.messages.some(m => m.status === 'completed' && m.author.kind === 'agent') ? current.members[0]?.sessionId : undefined
      })

      // Hold the second submission at the driver boundary. The first stop sees no reserved run yet.
      const accepted = deferred()
      const firstStop = deferred()
      const release = deferred()
      const send = bridge.prompt.bind(bridge)
      const cancelRun = bridge.cancel.bind(bridge)
      const prompt = vi.spyOn(bridge, 'prompt').mockImplementationOnce(async (...args) => {
        await send(...args)
        accepted.resolve()
        await release.promise
      })
      const cancel = vi.spyOn(bridge, 'cancel').mockImplementationOnce(async () => {
        firstStop.resolve()
        return false
      })
      try {
        await post('请运行长任务')
        await accepted.promise
        const { runId } = await bridge.summary(sessionId)
        expect(runId).toBeTruthy()
        if (currentRun === 'unconfirmed') cancel.mockResolvedValueOnce(false)
        const stopping = stop()
        await firstStop.promise
        if (currentRun === 'newer') {
          await cancelRun(sessionId, { runId })
          await send(sessionId, '运行另一个长任务', randomUUID())
        }
        release.resolve()
        const response = await stopping
        if (currentRun === 'unconfirmed') {
          expect(response.status).toBe(409)
          expect((await bridge.summary(sessionId)).status).toBe('running')
          await stopMember()
          expect((await bridge.summary(sessionId)).status).toBe('cancelled')
          return
        }
        expect(response.status).toBe(200)
        const stopped = await read()
        expect(stopped.members[0]?.sessionId).toBe(sessionId)
        expect(stopped.messages.at(-1)?.status).toBe('cancelled')
        const summary = await bridge.summary(sessionId)
        if (currentRun === 'newer') {
          expect(summary.runId).not.toBe(runId)
          expect(summary.status).toBe('running')
          expect(cancel).toHaveBeenCalledTimes(1)
          await cancelRun(sessionId)
        } else {
          expect(summary.status).toBe('cancelled')
          expect(cancel).toHaveBeenLastCalledWith(sessionId, { runId })
        }
      } finally {
        release.resolve()
        prompt.mockRestore()
        cancel.mockRestore()
      }
    },
  )

  it.each(['finish', 'stop', 'different turn', 'different request'])(
    'previews only the current Standard reply before settlement and keeps its room row stable on %s',
    SLOW,
    async outcome => {
      const release = deferred()
      const preview = outcome === 'stop' ? '@记录员 请核对第一段可见正文' : '第一段可见正文'
      const provider: ModelProvider = {
        id: 'room-preview',
        name: 'Room preview',
        model: 'fixture',
        async *stream() {
          yield { type: 'reasoning', text: '仅限内部过程' }
          yield { type: 'text', text: preview }
          await release.promise
          yield { type: 'text', text: '，第二段完成。' }
          yield { type: 'finish', reason: 'stop' }
        },
      }
      const { host, roomId, read, post, stopMember, untilDetached } = await setupStopRoom(true, {
        demo: false,
        providerId: provider.id,
        plugins: [
          {
            id: provider.id,
            version: '1',
            name: 'Local stream',
            description: '',
            activate(ctx) {
              ctx.registerProvider(provider)
            },
          },
        ],
      })
      const restricted = await host.enroll({ listener: 'loopback-tcp', scopes: ['view', 'run'], dataScope: 'work' })
      const reply = async () => (await read()).messages.findLast(row => row.author.kind === 'agent')
      // A different turn in the same backing session can have its own live message ID.
      // A new ID alone is insufficient evidence that its text belongs in this room.
      const readDetail = HarnessHub.prototype.detail
      let sawUnrelated = false
      const unrelatedId = randomUUID()
      const lookup =
        outcome === 'different turn' || outcome === 'different request'
          ? vi.spyOn(HarnessHub.prototype, 'detail').mockImplementation(async function (this: HarnessHub, id: string) {
              const detail = await readDetail.call(this, id)
              if (detail.liveText !== preview) return detail
              sawUnrelated = true
              if (outcome === 'different turn') return { ...detail, summary: { ...detail.summary, runId: unrelatedId } }
              return { ...detail, messages: detail.messages.map(row => (row.role === 'user' ? { ...row, requestId: unrelatedId } : row)) }
            })
          : undefined
      try {
        await post('@检查员 在完成前显示第一段')
        const row = await waitFor(async () => {
          const latest = await reply()
          return latest?.sideSessionId ? latest : undefined
        })
        if (lookup) {
          await expect.poll(() => sawUnrelated, { timeout: 3000 }).toBe(true)
          expect((await reply())?.text).not.toContain(preview)
        } else {
          await expect.poll(async () => (await host.host.bridge.detail(row.sideSessionId!)).liveText).toBe(preview)
          await expect.poll(async () => (await reply())?.text, { timeout: 3000 }).toBe(preview)
        }
        expect(await reply()).toMatchObject({ id: row.id, status: 'running' })
        expect(JSON.stringify(await read())).not.toContain('仅限内部过程')
        const blocked = await restricted.request('agent-rooms/' + roomId)
        expect(blocked.ok).toBe(false)
        expect(await blocked.text()).not.toContain('第一段可见正文')
        if (outcome === 'stop') {
          const stopping = stopMember()
          await untilDetached()
          release.resolve()
          await stopping
          const final = await read()
          expect(final.messages.filter(message => message.author.kind === 'agent')).toMatchObject([
            { id: row.id, status: 'cancelled', text: preview + '\n\n（已手动停止）' },
          ])
          expect(final.room.activeSpeakers ?? []).toEqual([])
          return
        }
        release.resolve()
        await expect.poll(async () => (await reply())?.status).toBe('completed')
        const answers = (await read()).messages.filter(message => message.author.kind === 'agent')
        expect(answers).toHaveLength(1)
        expect(answers[0]).toMatchObject({ id: row.id, text: '第一段可见正文，第二段完成。' })
      } finally {
        lookup?.mockRestore()
        release.resolve()
      }
    },
  )

  it(
    'returns HTTP 201 immediately with starting placeholders, streams scoped agent-room.live frames without leaking to narrow devices, and retires orphan sessions on mid-startup stop',
    SLOW,
    async () => {
      const host = await startTestHost({ demo: false })
      hosts.push(host)
      const owner = await host.enroll({ listener: 'unix' })
      const narrow = await host.enroll({ listener: 'loopback-tcp', scopes: ['view', 'run'], dataScope: 'work' })

      const replyQueue = join(host.root, 'live-sse-replies.json')
      await writeFile(replyQueue, JSON.stringify(['第一段实时流式结论：已完成核查。', '慢启动取消测试不会被采用。']))
      expect(
        (
          await owner.confirmed('agents', {
            method: 'POST',
            body: {
              id: 'room-live-acp',
              name: 'Room Live ACP',
              command: process.execPath,
              args: [FAKE_ACP_AGENT],
              env: { FAKE_ACP_REPLY_QUEUE: replyQueue },
            },
          })
        ).status,
      ).toBe(201)

      const slowState = join(host.root, 'slow-stop-state.json')
      await writeFile(slowState, JSON.stringify({ sessions: [{ id: 'seed-session', cwd: host.root }] }))
      expect(
        (
          await owner.confirmed('agents', {
            method: 'POST',
            body: {
              id: 'room-slow-acp',
              name: 'Room Slow ACP',
              command: process.execPath,
              args: [FAKE_ACP_AGENT],
              env: { FAKE_ACP_STATE: slowState, FAKE_ACP_SLOW_SETUP: '600' },
            },
          })
        ).status,
      ).toBe(201)

      const mkAgent = async (name: string, harnessId: string) => {
        const res = await owner.json<{ id?: string; agent?: { id: string } }>('custom-agents', {
          method: 'POST',
          body: { requestId: randomUUID(), name, description: name, harnessId, mode: 'agent', instructions: name, skills: [] },
        })
        return res.id ?? res.agent!.id
      }
      const fastAgentId = await mkAgent('实时流助手', 'room-live-acp')
      const slowAgentId = await mkAgent('慢启动助手', 'room-slow-acp')

      const roomRes = await owner.json<{ room: AgentRoomDetail }>('agent-rooms', {
        method: 'POST',
        body: { requestId: randomUUID(), title: '实时流与安全隔离房', memberIds: [fastAgentId, slowAgentId] },
      })
      const roomId = roomRes.room.room.id

      const controllers: AbortController[] = []
      const openSse = async (device: typeof owner) => {
        const controller = new AbortController()
        controllers.push(controller)
        const response = await device.request('events?activity=1', { signal: controller.signal })
        expect(response.status).toBe(200)
        const reader = response.body!.getReader()
        const state = { text: '' }
        const decoder = new TextDecoder()
        void (async () => {
          try {
            for (;;) {
              const { value, done } = await reader.read()
              if (done) return
              state.text += decoder.decode(value, { stream: true })
            }
          } catch {
            // Aborted when test closes streams.
          }
        })()
        return state
      }

      const ownerStream = await openSse(owner)
      const narrowStream = await openSse(narrow)
      try {
        // 1. Non-blocking POST returns HTTP 201 immediately with `'sending'` placeholder & `activeSpeakers` already present.
        const postStart = Date.now()
        const postRes = await owner.request(`agent-rooms/${roomId}/messages`, {
          method: 'POST',
          body: { requestId: randomUUID(), text: '@实时流助手 请实时回复' },
        })
        const postMs = Date.now() - postStart
        expect(postRes.status).toBe(201)
        expect(postMs).toBeLessThan(2_000)
        const posted = (await postRes.json()) as { room: AgentRoomDetail }
        const agentPlaceholder = posted.room.messages.find(m => m.author.kind === 'agent' && m.author.agentId === fastAgentId)
        expect(agentPlaceholder).toBeDefined()
        expect(['sending', 'running']).toContain(agentPlaceholder!.status)
        expect(posted.room.room.activeSpeakers?.some(s => s.agentId === fastAgentId)).toBe(true)

        // Wait for the turn to settle and verify owner received `agent-room.live` frames while narrow device received NONE.
        const settled = await waitFor<AgentRoomDetail>(async () => {
          const d = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
          return d.messages.some(m => m.author.kind === 'agent' && m.status === 'completed' && m.text.includes('第一段实时流式结论'))
            ? d
            : undefined
        })
        expect(settled.messages.some(m => m.text.includes('第一段实时流式结论'))).toBe(true)
        await expect.poll(() => ownerStream.text, { timeout: 5_000 }).toContain('event: agent-room.live')
        expect(ownerStream.text).toContain(`"roomId":"${roomId}"`)
        expect(narrowStream.text).not.toContain('agent-room.live')
        expect(narrowStream.text).not.toContain(roomId)
        expect(narrowStream.text).not.toContain('第一段实时流式结论')

        // 2. Slow-setup target: POST still returns well under 600ms, and immediate Stop cancels startup & retires orphan session.
        const slowStart = Date.now()
        const slowPost = await owner.request(`agent-rooms/${roomId}/messages`, {
          method: 'POST',
          body: { requestId: randomUUID(), text: '@慢启动助手 启动测试' },
        })
        const slowPostMs = Date.now() - slowStart
        expect(slowPost.status).toBe(201)
        expect(slowPostMs).toBeLessThan(450)
        const slowPosted = (await slowPost.json()) as { room: AgentRoomDetail }
        const slowMsg = slowPosted.room.messages.find(m => m.author.kind === 'agent' && m.author.agentId === slowAgentId)
        expect(slowMsg?.status).toBe('sending')

        const stopRes = await owner.request(`agent-rooms/${roomId}/control`, {
          method: 'POST',
          body: { requestId: randomUUID(), action: 'stop', agentId: slowAgentId },
        })
        expect(stopRes.status).toBe(200)
        const afterStop = (await stopRes.json()) as AgentRoomDetail
        expect(afterStop.messages.find(m => m.id === slowMsg!.id)?.status).toBe('cancelled')

        // Wait past the 600ms slow setup and verify no orphan running session lingered for the cancelled member.
        await new Promise(resolve => setTimeout(resolve, 900))
        const snapAfterSlow = await owner.json<AppSnapshot>('snapshot')
        expect(snapAfterSlow.tasks.some(t => t.roomOf?.roomId === roomId && t.roomOf?.agentId === slowAgentId)).toBe(false)
      } finally {
        for (const c of controllers) c.abort()
      }
    },
  )

  it(
    'freezes outbound dispatch prompts & sync scopes, ignores running reply text, clears stale mentions, and enforces atomic relayLimit=1 under concurrent receipts (B1–B4)',
    SLOW,
    async () => {
      const host = await startTestHost({ demo: true })
      hosts.push(host)
      const owner = await host.enroll({ listener: 'unix' })
      const remoteHostA = 'a'.repeat(52)
      const remoteHostB = 'b'.repeat(52)
      const remoteAgentIdA = `agt_${randomUUID()}`
      const remoteAgentIdB = `agt_${randomUUID()}`
      const remoteDevA = 'dev_aaaaaaaaaaaaaaaaaaaaaa'
      const remoteDevB = 'dev_bbbbbbbbbbbbbbbbbbbbbb'

      const mkAgent = async (name: string, workComputer?: { hostId: string; agentId: string }) => {
        const res = await owner.json<{ id?: string; agent?: { id: string } }>('custom-agents', {
          method: 'POST',
          body: {
            requestId: randomUUID(),
            name,
            description: name,
            harnessId: 'standard',
            mode: 'agent',
            instructions: `你是 ${name}`,
            skills: [],
            ...(workComputer ? { workComputer } : {}),
          },
        })
        return res.id ?? res.agent!.id
      }

      const localA = await mkAgent('本地甲')
      const localB = await mkAgent('本地乙')
      const proxyA = await mkAgent('云端甲', { hostId: remoteHostA, agentId: remoteAgentIdA })
      const proxyB = await mkAgent('云端乙', { hostId: remoteHostB, agentId: remoteAgentIdB })

      // 1. B1 + B2: Room created with explicit `syncRemoteReplies: false` freezes promptText + syncReply=false on prepare.
      const room1Created = await owner.json<{ room: AgentRoomDetail }>('agent-rooms', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          title: '原房间名称',
          memberIds: [localA, proxyA],
          autoRelay: true,
          syncRemoteReplies: false,
          relayLimit: 2,
        },
      })
      const room1Id = room1Created.room.room.id
      const post1 = await owner.json<{ room: AgentRoomDetail }>(`agent-rooms/${room1Id}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: '@云端甲 请执行初始检查' },
      })
      const remoteMsg1 = post1.room.messages.find(m => m.remote?.customAgentId === proxyA)!
      const beforeRename = await owner.json<{ promptText: string; promptHash: string; syncRemoteReplies: boolean }>(
        `agent-rooms/${room1Id}/messages/${remoteMsg1.id}/remote?dispatch=1`,
      )
      expect(beforeRename.syncRemoteReplies).toBe(false)

      // Rename the room AND turn syncRemoteReplies ON: older prepared dispatch keeps its frozen promptText/hash AND syncRemoteReplies=false!
      await owner.json(`agent-rooms/${room1Id}`, {
        method: 'PATCH',
        body: { requestId: randomUUID(), baseRevision: post1.room.room.revision, title: '改名后的房间', syncRemoteReplies: true },
      })
      const afterRename = await owner.json<{ promptText: string; promptHash: string; syncRemoteReplies: boolean }>(
        `agent-rooms/${room1Id}/messages/${remoteMsg1.id}/remote?dispatch=1`,
      )
      expect(afterRename.promptText).toBe(beforeRename.promptText)
      expect(afterRename.promptHash).toBe(beforeRename.promptHash)
      expect(afterRename.syncRemoteReplies).toBe(false)

      // Completing that older dispatch with replyText MUST NOT import replyText into the room because syncReply was frozen false.
      const m1 = randomUUID()
      const p1 = await owner.json<{ message: { remote: { revision: number } } }>(
        `agent-rooms/${room1Id}/messages/${remoteMsg1.id}/remote`,
        { method: 'PATCH', body: { baseRevision: 1, status: 'prepared', deviceId: remoteDevA } },
      )
      await owner.json(`agent-rooms/${room1Id}/messages/${remoteMsg1.id}/remote`, {
        method: 'PATCH',
        body: {
          baseRevision: p1.message.remote.revision,
          status: 'completed',
          deviceId: remoteDevA,
          mentionId: m1,
          sessionId: 'ses-old',
          messageId: 'msg-old',
          replyText: '不应该被追溯同步的正文',
        },
      })
      const room1AfterOld = await owner.json<AgentRoomDetail>(`agent-rooms/${room1Id}`)
      expect(room1AfterOld.messages.find(m => m.id === remoteMsg1.id)?.text).toBe('')

      // 2. B2 narrowing + B3 running-text rejection + B3 mention replacement + B4 concurrent completion + outward-batch relayLimit=1.
      const localAFile = join(host.root, 'b4-local-a.json')
      await writeFile(localAFile, JSON.stringify(['本地甲已接手，请 @本地乙 继续复核。']))
      expect(
        (
          await owner.confirmed('agents', {
            method: 'POST',
            body: {
              id: 'b4-local-acp',
              name: 'B4 Local ACP',
              command: process.execPath,
              args: [FAKE_ACP_AGENT],
              env: { FAKE_ACP_REPLY_QUEUE: localAFile },
            },
          })
        ).status,
      ).toBe(201)
      const localAViaAcp = await mkAgent('本地甲接力', undefined)
      await owner.json(`custom-agents/${localAViaAcp}`, {
        method: 'PATCH',
        body: { requestId: randomUUID(), baseRevision: 1, harnessId: 'b4-local-acp', switchHarness: true },
      })
      const room2Created = await owner.json<{ room: AgentRoomDetail }>('agent-rooms', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          title: '并发接力房',
          memberIds: [localAViaAcp, localB, proxyA, proxyB],
          autoRelay: true,
          syncRemoteReplies: true,
          relayLimit: 1,
        },
      })
      const room2Id = room2Created.room.room.id
      const post2a = await owner.json<{ room: AgentRoomDetail }>(`agent-rooms/${room2Id}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: '@云端甲 调研分支一' },
      })
      const post2b = await owner.json<{ room: AgentRoomDetail }>(`agent-rooms/${room2Id}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: '@云端乙 调研分支二' },
      })
      const rMsgA = post2a.room.messages.find(m => m.remote?.customAgentId === proxyA)!
      const rMsgB = post2b.room.messages.find(m => m.remote?.customAgentId === proxyB)!
      const mentionIdA = randomUUID()
      const mentionIdB = randomUUID()

      const claimA = await owner.json<{ message: { remote: { revision: number } } }>(`agent-rooms/${room2Id}/messages/${rMsgA.id}/remote`, {
        method: 'PATCH',
        body: { baseRevision: 1, status: 'prepared', deviceId: remoteDevA },
      })
      const claimB = await owner.json<{ message: { remote: { revision: number } } }>(`agent-rooms/${room2Id}/messages/${rMsgB.id}/remote`, {
        method: 'PATCH',
        body: { baseRevision: 1, status: 'prepared', deviceId: remoteDevB },
      })

      // B3: Sending `replyText` while status is `running` MUST be ignored (no intermediate text or mentions stored!).
      const runA = await owner.json<{ message: { text: string; mentions?: string[]; remote: { revision: number } } }>(
        `agent-rooms/${room2Id}/messages/${rMsgA.id}/remote`,
        {
          method: 'PATCH',
          body: {
            baseRevision: claimA.message.remote.revision,
            status: 'running',
            deviceId: remoteDevA,
            mentionId: mentionIdA,
            sessionId: 'ses-a',
            replyText: '中间未完成草稿 @本地乙',
          },
        },
      )
      expect(runA.message.text).toBe('')
      expect(runA.message.mentions).toBeUndefined()

      // B4: Fire TWO concurrent completion receipts; rMsgA triggers localAViaAcp (call batch 1), which then mentions `@本地乙` and hits relayLimit=1!
      const [doneA, doneB] = await Promise.all([
        owner.request(`agent-rooms/${room2Id}/messages/${rMsgA.id}/remote`, {
          method: 'PATCH',
          body: {
            baseRevision: runA.message.remote.revision,
            status: 'completed',
            deviceId: remoteDevA,
            mentionId: mentionIdA,
            sessionId: 'ses-a',
            messageId: 'msg-a',
            replyText: '云端甲已完成，请 @本地甲接力 接手。',
          },
        }),
        owner.request(`agent-rooms/${room2Id}/messages/${rMsgB.id}/remote`, {
          method: 'PATCH',
          body: {
            baseRevision: claimB.message.remote.revision,
            status: 'completed',
            deviceId: remoteDevB,
            mentionId: mentionIdB,
            sessionId: 'ses-b',
            messageId: 'msg-b',
            replyText: '云端乙已完成调研。',
          },
        }),
      ])
      expect(doneA.status).toBe(200)
      expect(doneB.status).toBe(200)

      const room2After = await waitFor(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${room2Id}`)
        return d.room.pausedReason === 'relay-limit' ? d : undefined
      })
      // Both remote replies MUST be preserved in the room.
      expect(room2After.messages.find(m => m.id === rMsgA.id)?.text).toBe('云端甲已完成，请 @本地甲接力 接手。')
      expect(room2After.messages.find(m => m.id === rMsgB.id)?.text).toBe('云端乙已完成调研。')
      expect(room2After.room.consecutiveBotTurns).toBe(1)
      const localRelays = room2After.messages.filter(
        m => m.author.kind === 'agent' && (m.author.agentId === localAViaAcp || m.author.agentId === localB),
      )
      expect(localRelays).toHaveLength(1)
      expect(room2After.room.autoRelay).toBe(true)
      expect(room2After.room.pausedReason).toBe('relay-limit')

      // B3 mention replacement: updating a completed reply to text without `@` MUST completely clear old `mentions`.
      const latestA = room2After.messages.find(m => m.id === rMsgA.id)!
      expect(latestA.mentions).toEqual([localAViaAcp])
      const updatedNoMention = await owner.json<{ message: { text: string; mentions?: string[] } }>(
        `agent-rooms/${room2Id}/messages/${rMsgA.id}/remote`,
        {
          method: 'PATCH',
          body: {
            baseRevision: latestA.remote!.revision,
            status: 'completed',
            deviceId: remoteDevA,
            mentionId: mentionIdA,
            sessionId: 'ses-a',
            messageId: 'msg-a',
            replyText: '云端甲最终修订：无需再提及任何成员。',
          },
        },
      )
      expect(updatedNoMention.message.text).toBe('云端甲最终修订：无需再提及任何成员。')
      expect(updatedNoMention.message.mentions).toBeUndefined()
    },
  )

  it(
    'permanently revokes reply sync on older dispatches when toggled off then on, persists completed remote replies even when local relay Harness is unavailable, and requires messageId before importing replyText (B2-v4/B3-v4/B4-v4)',
    SLOW,
    async () => {
      const host = await startTestHost({ demo: false })
      hosts.push(host)
      const owner = await host.enroll({ listener: 'unix' })
      const remoteHostId = 'd'.repeat(52)
      const remoteDevId = 'dev_dddddddddddddddddddddd'

      // Register a temporary ACP harness for a local agent, then remove it later to test B3-v4.
      expect(
        (
          await owner.confirmed('agents', {
            method: 'POST',
            body: {
              id: 'b3-temp-acp',
              name: 'Temp ACP',
              command: process.execPath,
              args: [FAKE_ACP_AGENT],
            },
          })
        ).status,
      ).toBe(201)

      const mkAgent = async (body: Record<string, unknown>) => {
        const res = await owner.json<{ id?: string; agent?: { id: string } }>('custom-agents', {
          method: 'POST',
          body: { requestId: randomUUID(), mode: 'agent', instructions: '助手', skills: [], ...body },
        })
        return res.id ?? res.agent!.id
      }
      const localBroken = await mkAgent({ name: '本地故障成员', description: '本地', harnessId: 'b3-temp-acp' })
      const proxyRemote = await mkAgent({
        name: '云端回执成员',
        description: '远端',
        harnessId: 'standard',
        workComputer: { hostId: remoteHostId, agentId: `agt_${randomUUID()}` },
      })

      const created = await owner.json<{ room: AgentRoomDetail }>('agent-rooms', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          title: '回执完整性验证房',
          memberIds: [localBroken, proxyRemote],
          autoRelay: true,
          syncRemoteReplies: true,
          relayLimit: 2,
        },
      })
      const roomId = created.room.room.id

      // 1. B2-v4: Prepare turn M1 while syncRemoteReplies=true, then toggle OFF -> ON: M1 MUST stay revoked!
      const post1 = await owner.json<{ room: AgentRoomDetail }>(`agent-rooms/${roomId}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: '@云端回执成员 第一条任务' },
      })
      const m1 = post1.room.messages.find(m => m.remote?.customAgentId === proxyRemote)!
      const revOff = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`, {
        method: 'PATCH',
        body: { requestId: randomUUID(), baseRevision: post1.room.room.revision, syncRemoteReplies: false },
      })
      await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`, {
        method: 'PATCH',
        body: { requestId: randomUUID(), baseRevision: revOff.room.revision, syncRemoteReplies: true },
      })
      const m1Dispatch = await owner.json<{ syncRemoteReplies: boolean }>(`agent-rooms/${roomId}/messages/${m1.id}/remote?dispatch=1`)
      expect(m1Dispatch.syncRemoteReplies).toBe(false)

      const claim1 = await owner.json<{ message: { remote: { revision: number } } }>(`agent-rooms/${roomId}/messages/${m1.id}/remote`, {
        method: 'PATCH',
        body: { baseRevision: 1, status: 'prepared', deviceId: remoteDevId },
      })
      await owner.json(`agent-rooms/${roomId}/messages/${m1.id}/remote`, {
        method: 'PATCH',
        body: {
          baseRevision: claim1.message.remote.revision,
          status: 'completed',
          deviceId: remoteDevId,
          mentionId: randomUUID(),
          sessionId: 'ses-revoked',
          messageId: 'msg-revoked',
          replyText: '已关闭过的旧投递不应恢复同步',
        },
      })
      const afterM1 = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
      expect(afterM1.messages.find(m => m.id === m1.id)?.text).toBe('')

      // 2. B4-v4 + B3-v4: Prepare turn M2 now that syncRemoteReplies=true again, delete localBroken's Harness!
      const post2 = await owner.json<{ room: AgentRoomDetail }>(`agent-rooms/${roomId}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: '@云端回执成员 第二条任务' },
      })
      const m2 = post2.room.messages.findLast(m => m.remote?.customAgentId === proxyRemote)!
      const claim2 = await owner.json<{ message: { remote: { revision: number } } }>(`agent-rooms/${roomId}/messages/${m2.id}/remote`, {
        method: 'PATCH',
        body: { baseRevision: 1, status: 'prepared', deviceId: remoteDevId },
      })

      // B4-v4: Completing WITHOUT `messageId` MUST NOT import `replyText` into the room!
      const mention2 = randomUUID()
      const noMsgId = await owner.request(`agent-rooms/${roomId}/messages/${m2.id}/remote`, {
        method: 'PATCH',
        body: {
          baseRevision: claim2.message.remote.revision,
          status: 'completed',
          deviceId: remoteDevId,
          mentionId: mention2,
          sessionId: 'ses-m2',
          replyText: '缺少消息ID不应入室',
        },
      })
      expect(noMsgId.status).toBe(200)
      const afterNoMsgId = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
      const m2NoId = afterNoMsgId.messages.find(m => m.id === m2.id)!
      expect(m2NoId.status).toBe('completed')
      expect(m2NoId.text).toBe('')

      // Now remove `b3-temp-acp` so localBroken's Harness is unavailable when remote M2 completes with `@本地故障成员`.
      expect((await owner.confirmed('agents/b3-temp-acp', { method: 'DELETE' })).status).toBe(200)

      // B3-v4: Delivering verified `messageId` + `replyText` mentioning `@本地故障成员` MUST return 200 and save the remote reply!
      const withMsgId = await owner.request(`agent-rooms/${roomId}/messages/${m2.id}/remote`, {
        method: 'PATCH',
        body: {
          baseRevision: m2NoId.remote!.revision,
          status: 'completed',
          deviceId: remoteDevId,
          mentionId: mention2,
          sessionId: 'ses-m2',
          messageId: 'msg-m2-final',
          replyText: '远端结论已全部完成，请 @本地故障成员 接手！',
        },
      })
      expect(withMsgId.status).toBe(200)
      const afterB3 = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
      expect(afterB3.messages.find(m => m.id === m2.id)?.text).toBe('远端结论已全部完成，请 @本地故障成员 接手！')
      // The step that could not begin says why and can be continued once that is solved. Nothing else in the room stops.
      expect(afterB3.room.autoRelay).toBe(true)
      expect(afterB3.room.pausedReason).toBeUndefined()
      const refused = afterB3.messages.find(m => m.text.includes('其他电脑上的回复已保存，但未能自动接力本机成员'))
      expect(refused).toMatchObject({ author: { kind: 'system' }, triggerMessageId: m2.id })
      expect(afterB3.room.held).toEqual([refused!.id])
      expect(afterB3.room.attention).toEqual({ kind: 'limit', count: 1, messageId: refused!.id })
    },
  )

  it(
    'blocks local auto-relay for late replies from removed remote members or after switching room project, tracks replySyncPending in remote-turns, and keeps a stopped step when continue-limit fails (R5 P1 #2 + P2s)',
    SLOW,
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'latch-room-r5-'))
      tempDirs.push(root)
      const dataDir = join(root, 'data')
      const workspaceRoot = join(root, 'workspace')
      const proj1Dir = join(root, 'proj-1')
      const proj2Dir = join(root, 'proj-2')
      await mkdir(proj1Dir, { recursive: true })
      await mkdir(proj2Dir, { recursive: true })
      const host = await startTestHost({ demo: true, dataDir, workspaceRoot })
      hosts.push(host)
      const owner = await host.enroll({ listener: 'unix' })
      const ws1 = ((await (await owner.addFolders({ paths: [proj1Dir], name: '项目一' })).json()) as { workspace: { id: string } })
        .workspace
      const ws2 = ((await (await owner.addFolders({ paths: [proj2Dir], name: '项目二' })).json()) as { workspace: { id: string } })
        .workspace

      const repliesFile = join(root, 'r5-acp-replies.json')
      await writeFile(repliesFile, JSON.stringify(['本地成员已响应第一轮', '本地成员已响应第二轮，请 @本地二号员 继续核对']))
      expect(
        (
          await owner.confirmed('agents', {
            method: 'POST',
            body: {
              id: 'r5-local-acp',
              name: 'R5 Local ACP',
              command: process.execPath,
              args: [FAKE_ACP_AGENT],
              env: { FAKE_ACP_REPLY_QUEUE: repliesFile },
            },
          })
        ).status,
      ).toBe(201)

      const mkAgent = async (body: Record<string, unknown>) => {
        const res = await owner.json<{ id?: string; agent?: { id: string } }>('custom-agents', {
          method: 'POST',
          body: { requestId: randomUUID(), mode: 'agent', instructions: '助手', skills: [], ...body },
        })
        return res.id ?? res.agent!.id
      }
      const localMember = await mkAgent({ name: '本地接力员', description: '本地', harnessId: 'r5-local-acp' })
      const remoteHostId = 'e'.repeat(52)
      const remoteDevId = 'dev_eeeeeeeeeeeeeeeeeeeeee'
      const remoteMember = await mkAgent({
        name: '远端成员',
        description: '远端',
        harnessId: 'standard',
        workComputer: { hostId: remoteHostId, agentId: `agt_${randomUUID()}` },
      })

      // 1. Removed remote member's late reply saves as history (200) WITHOUT triggering local auto-relay!
      const room1Created = await owner.json<{ room: AgentRoomDetail }>('agent-rooms', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          title: '退群防接力房',
          memberIds: [localMember, remoteMember],
          autoRelay: true,
          syncRemoteReplies: true,
          relayLimit: 2,
        },
      })
      const room1Id = room1Created.room.room.id
      const post1 = await owner.json<{ room: AgentRoomDetail }>(`agent-rooms/${room1Id}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: '@远端成员 先看下线上状态' },
      })
      const r1Msg = post1.room.messages.find(m => m.remote?.customAgentId === remoteMember)!
      const claim1 = await owner.json<{ message: { remote: { revision: number } } }>(`agent-rooms/${room1Id}/messages/${r1Msg.id}/remote`, {
        method: 'PATCH',
        body: { baseRevision: 1, status: 'prepared', deviceId: remoteDevId },
      })
      // Remove remoteMember from the room BEFORE its late completed reply arrives!
      const room1BeforeRemove = await owner.json<AgentRoomDetail>(`agent-rooms/${room1Id}`)
      const afterRemove = await owner.json<AgentRoomDetail>(`agent-rooms/${room1Id}`, {
        method: 'PATCH',
        body: { requestId: randomUUID(), baseRevision: room1BeforeRemove.room.revision, removeMemberId: remoteMember },
      })
      expect(afterRemove.members.map(m => m.agentId)).toEqual([localMember])
      const restored = await owner.json<AgentRoomDetail>(`agent-rooms/${room1Id}`, {
        method: 'PATCH',
        body: { requestId: randomUUID(), baseRevision: afterRemove.room.revision, addMemberId: remoteMember },
      })
      expect(restored.members.map(m => m.agentId)).toContain(remoteMember)

      const lateRemovedRes = await owner.request(`agent-rooms/${room1Id}/messages/${r1Msg.id}/remote`, {
        method: 'PATCH',
        body: {
          baseRevision: claim1.message.remote.revision,
          status: 'completed',
          deviceId: remoteDevId,
          mentionId: randomUUID(),
          sessionId: 'ses-r5-removed',
          messageId: 'msg-r5-removed',
          replyText: '已查完，请 @本地接力员 立即修改代码！',
        },
      })
      expect(lateRemovedRes.status).toBe(200)
      const room1Final = await owner.json<AgentRoomDetail>(`agent-rooms/${room1Id}`)
      expect(room1Final.messages.find(m => m.id === r1Msg.id)?.text).toBe('已查完，请 @本地接力员 立即修改代码！')
      // ZERO local relay message created!
      expect(room1Final.messages.filter(m => m.author.kind === 'agent' && m.author.agentId === localMember)).toHaveLength(0)

      // 2. Switched project's late reply saves as history (200) WITHOUT triggering local auto-relay + replySyncPending tracking!
      const room2Created = await owner.json<{ room: AgentRoomDetail }>('agent-rooms', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          title: '切项目防接力房',
          workspaceId: ws1.id,
          memberIds: [localMember, remoteMember],
          autoRelay: true,
          syncRemoteReplies: true,
          relayLimit: 2,
        },
      })
      const room2Id = room2Created.room.room.id
      const post2 = await owner.json<{ room: AgentRoomDetail }>(`agent-rooms/${room2Id}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: '@远端成员 检查项目一' },
      })
      const r2Msg = post2.room.messages.find(m => m.remote?.customAgentId === remoteMember)!
      const claim2 = await owner.json<{ message: { remote: { revision: number } } }>(`agent-rooms/${room2Id}/messages/${r2Msg.id}/remote`, {
        method: 'PATCH',
        body: { baseRevision: 1, status: 'prepared', deviceId: remoteDevId },
      })
      // Mark terminal completed with `replySyncPending: true` (simulating failed `?includeReply=1`).
      const mention2 = randomUUID()
      const pendingSyncRes = await owner.request(`agent-rooms/${room2Id}/messages/${r2Msg.id}/remote`, {
        method: 'PATCH',
        body: {
          baseRevision: claim2.message.remote.revision,
          status: 'completed',
          deviceId: remoteDevId,
          mentionId: mention2,
          sessionId: 'ses-r5-proj',
          messageId: 'msg-r5-proj',
          replySyncPending: true,
        },
      })
      expect(pendingSyncRes.status).toBe(200)
      // `GET /agent-rooms/remote-turns` MUST keep including this completed turn while `replySyncPending` is set!
      const tracked = await owner.json<{ turns: Array<{ roomId: string; messageId: string }> }>('agent-rooms/remote-turns')
      expect(tracked.turns).toContainEqual({ roomId: room2Id, messageId: r2Msg.id })
      // Internal `replySyncPending` MUST NOT leak in public room detail.
      const detailWhilePending = await owner.json<AgentRoomDetail>(`agent-rooms/${room2Id}`)
      expect('replySyncPending' in detailWhilePending.messages.find(m => m.id === r2Msg.id)!).toBe(false)

      // Switch room2 from project 1 to project 2 before the reply body arrives!
      const afterSwitch = await owner.json<AgentRoomDetail>(`agent-rooms/${room2Id}`, {
        method: 'PATCH',
        body: { requestId: randomUUID(), baseRevision: detailWhilePending.room.revision, workspaceId: ws2.id },
      })
      expect(afterSwitch.room.workspaceId).toBe(ws2.id)
      const switchedBack = await owner.json<AgentRoomDetail>(`agent-rooms/${room2Id}`, {
        method: 'PATCH',
        body: { requestId: randomUUID(), baseRevision: afterSwitch.room.revision, workspaceId: ws1.id },
      })
      expect(switchedBack.room.workspaceId).toBe(ws1.id)

      // Now deliver the recovered reply body mentioning `@本地接力员`!
      const recoveredRes = await owner.request(`agent-rooms/${room2Id}/messages/${r2Msg.id}/remote`, {
        method: 'PATCH',
        body: {
          baseRevision: detailWhilePending.messages.find(m => m.id === r2Msg.id)!.remote!.revision,
          status: 'completed',
          deviceId: remoteDevId,
          mentionId: mention2,
          sessionId: 'ses-r5-proj',
          messageId: 'msg-r5-proj',
          replyText: '项目一结论已出，请 @本地接力员 改动代码',
        },
      })
      expect(recoveredRes.status).toBe(200)
      const room2Final = await owner.json<AgentRoomDetail>(`agent-rooms/${room2Id}`)
      expect(room2Final.messages.find(m => m.id === r2Msg.id)?.text).toBe('项目一结论已出，请 @本地接力员 改动代码')
      // ZERO local auto-relay after switching projects, AND `replySyncPending` cleared from `remote-turns`!
      expect(room2Final.messages.filter(m => m.author.kind === 'agent' && m.author.agentId === localMember)).toHaveLength(0)
      const trackedAfter = await owner.json<{ turns: Array<{ roomId: string; messageId: string }> }>('agent-rooms/remote-turns')
      expect(trackedAfter.turns).not.toContainEqual({ roomId: room2Id, messageId: r2Msg.id })

      // 3. A step stopped at the limit stays stopped when it cannot begin on `continue-limit`, and begins once it can.
      const room3Created = await owner.json<{ room: AgentRoomDetail }>('agent-rooms', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          title: '接力上限恢复房',
          memberIds: [localMember, remoteMember],
          autoRelay: true,
          syncRemoteReplies: true,
          relayLimit: 1,
        },
      })
      const room3Id = room3Created.room.room.id
      // Consume 1 relay slot first, then complete a remote message mentioning `@本地接力员` to queue overflow & hit `relay-limit`.
      const post3a = await owner.json<{ room: AgentRoomDetail }>(`agent-rooms/${room3Id}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: '@远端成员 触发第一轮' },
      })
      const m3a = post3a.room.messages.find(m => m.remote?.customAgentId === remoteMember)!
      const c3a = await owner.json<{ message: { remote: { revision: number } } }>(`agent-rooms/${room3Id}/messages/${m3a.id}/remote`, {
        method: 'PATCH',
        body: { baseRevision: 1, status: 'prepared', deviceId: remoteDevId },
      })
      // Complete m3a mentioning `@本地接力员`: consumes the 1 relay slot (consecutiveBotTurns -> 1).
      await owner.json(`agent-rooms/${room3Id}/messages/${m3a.id}/remote`, {
        method: 'PATCH',
        body: {
          baseRevision: c3a.message.remote.revision,
          status: 'completed',
          deviceId: remoteDevId,
          mentionId: randomUUID(),
          sessionId: 'ses-r3-1',
          messageId: 'msg-r3-1',
          replyText: '第一轮完成，请 @本地接力员 跟进',
        },
      })
      await vi.waitFor(
        async () => {
          const d = await owner.json<AgentRoomDetail>(`agent-rooms/${room3Id}`)
          expect(d.messages.some(m => m.author.kind === 'agent' && m.author.agentId === localMember && m.status === 'completed')).toBe(true)
        },
        { timeout: 8_000 },
      )
      // Now prepare & complete a second remote turn in the same consecutive chain -> hits `relay-limit` and queues `localMember`!
      const post3b = await owner.json<{ room: AgentRoomDetail }>(`agent-rooms/${room3Id}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: '@远端成员 触发溢出' },
      })
      // Note: posting a person message resets consecutiveBotTurns to 0, so send 2 mentions in one remote reply:
      // first wait — easier: set room3 relayLimit=1 via another message? Even cleaner: create a second local member!
      const localMember2 = await mkAgent({ name: '本地二号员', description: '本地2', harnessId: 'r5-local-acp' })
      const room3WithTwo = await owner.json<AgentRoomDetail>(`agent-rooms/${room3Id}`, {
        method: 'PATCH',
        body: {
          requestId: randomUUID(),
          baseRevision: post3b.room.room.revision,
          addMemberId: localMember2,
        },
      })
      const m3b = room3WithTwo.messages.findLast(m => m.remote?.customAgentId === remoteMember)!
      const c3b = await owner.json<{ message: { remote: { revision: number } } }>(`agent-rooms/${room3Id}/messages/${m3b.id}/remote`, {
        method: 'PATCH',
        body: { baseRevision: 1, status: 'prepared', deviceId: remoteDevId },
      })
      // Remote reply calls `@本地接力员` (1st outward call batch = 1 slot), and `@本地接力员` calls `@本地二号员` -> 2nd outward call batch hits `relayLimit=1` and queues into `pendingRelays`!
      await owner.json(`agent-rooms/${room3Id}/messages/${m3b.id}/remote`, {
        method: 'PATCH',
        body: {
          baseRevision: c3b.message.remote.revision,
          status: 'completed',
          deviceId: remoteDevId,
          mentionId: randomUUID(),
          sessionId: 'ses-r3-2',
          messageId: 'msg-r3-2',
          replyText: '请 @本地接力员 先核对再转交',
        },
      })
      await vi.waitFor(
        async () => {
          const d = await owner.json<AgentRoomDetail>(`agent-rooms/${room3Id}`)
          expect(d.room.pausedReason).toBe('relay-limit')
          expect(
            d.messages.filter(m => m.author.kind === 'agent' && m.author.agentId === localMember && m.status === 'completed'),
          ).toHaveLength(2)
        },
        { timeout: 8_000 },
      )
      // Remove `r5-local-acp` so `continue-limit` fails during dispatch!
      expect((await owner.confirmed('agents/r5-local-acp', { method: 'DELETE' })).status).toBe(200)
      const failedContinue = await owner.request(`agent-rooms/${room3Id}/control`, {
        method: 'POST',
        body: { requestId: randomUUID(), action: 'continue-limit' },
      })
      expect(failedContinue.status).toBe(409)
      // The step stays where it was, still to be continued.
      const afterFailedContinue = await owner.json<AgentRoomDetail>(`agent-rooms/${room3Id}`)
      expect(afterFailedContinue.room.pausedReason).toBe('relay-limit')
      expect(afterFailedContinue.room.held).toHaveLength(1)

      // Re-add `r5-local-acp` and retry `continue-limit` -> queued `@本地二号员` MUST now dispatch cleanly (and return to `@本地接力员`)!
      await writeFile(repliesFile, JSON.stringify(['二号员补跑完成', '[[LATCH_NO_REPLY]]']))
      expect(
        (
          await owner.confirmed('agents', {
            method: 'POST',
            body: {
              id: 'r5-local-acp',
              name: 'R5 Local ACP',
              command: process.execPath,
              args: [FAKE_ACP_AGENT],
              env: { FAKE_ACP_REPLY_QUEUE: repliesFile },
            },
          })
        ).status,
      ).toBe(201)
      const okContinue = await owner.request(`agent-rooms/${room3Id}/control`, {
        method: 'POST',
        body: { requestId: randomUUID(), action: 'continue-limit' },
      })
      expect(okContinue.status).toBe(200)
      await vi.waitFor(
        async () => {
          const d = await owner.json<AgentRoomDetail>(`agent-rooms/${room3Id}`)
          expect(d.messages.some(m => m.author.kind === 'agent' && m.author.agentId === localMember2 && m.status === 'completed')).toBe(
            true,
          )
        },
        { timeout: 8_000 },
      )
      // The original member's driver did not support resume after its removal. Only an explicit retry starts a new session.
      await writeFile(repliesFile, JSON.stringify(['新会话核对完成']))
      const prior = (await owner.json<AgentRoomDetail>(`agent-rooms/${room3Id}`)).members.find(m => m.agentId === localMember)!.sessionId
      const postedLost = await owner.json<{ room: AgentRoomDetail }>(`agent-rooms/${room3Id}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: '@本地接力员 核对恢复后的进度' },
      })
      const userMessage = postedLost.room.messages.findLast(m => m.author.kind === 'person')!
      const failed = await waitFor(async () => {
        const room = await owner.json<AgentRoomDetail>(`agent-rooms/${room3Id}`)
        return room.messages.find(m => m.triggerMessageId === userMessage.id && m.status === 'failed')
      })
      expect(failed.error).toContain('历史记录已保留')
      await owner.json(`agent-rooms/${room3Id}/control`, {
        method: 'POST',
        body: { requestId: randomUUID(), action: 'retry', messageId: failed.id },
      })
      const retried = await waitFor(async () => {
        const room = await owner.json<AgentRoomDetail>(`agent-rooms/${room3Id}`)
        return room.messages.find(m => m.triggerMessageId === userMessage.id && m.status === 'completed')
      })
      expect(retried.sideSessionId).toBeTruthy()
      expect(retried.sideSessionId).not.toBe(prior)
      expect((await owner.json<TaskDetail>(`tasks/${retried.sideSessionId}`)).messages.find(m => m.role === 'user')?.text).toContain(
        '核对恢复后的进度',
      )

      // Removing either end of a queued relay permanently withdraws that hop, even if the member rejoins.
      const queued = await owner.json<{ room: AgentRoomDetail }>('agent-rooms', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          title: '接力撤销',
          memberIds: [localMember, localMember2, remoteMember],
          syncRemoteReplies: true,
          autoRelay: true,
          relayLimit: 1,
        },
      })
      const path = `agent-rooms/${queued.room.room.id}`
      await writeFile(repliesFile, JSON.stringify(['已核对第一棒，请 @本地二号员 复核', '已核对第一棒，请 @本地二号员 复核']))
      for (const removed of [localMember, localMember2]) {
        const post = await owner.json<{ room: AgentRoomDetail }>(path + '/messages', {
          method: 'POST',
          body: { requestId: randomUUID(), text: '@远端成员 请求复核' },
        })
        const turn = post.room.messages.findLast(m => m.remote?.customAgentId === remoteMember)!
        const receiptPath = path + '/messages/' + turn.id + '/remote'
        await owner.json(receiptPath, { method: 'PATCH', body: { baseRevision: 1, status: 'prepared', deviceId: remoteDevId } })
        await owner.json(receiptPath, {
          method: 'PATCH',
          body: {
            baseRevision: 2,
            status: 'completed',
            deviceId: remoteDevId,
            mentionId: randomUUID(),
            sessionId: 'ses-queued',
            messageId: 'msg-queued',
            replyText: '请 @本地接力员 先核对',
          },
        })
        const paused = await waitFor(async () => {
          const result = await owner.json<AgentRoomDetail>(path)
          return result.room.pausedReason === 'relay-limit'
            && result.messages.some(m => m.triggerMessageId === turn.id && m.status === 'completed')
            ? result
            : undefined
        })
        const localTurn = paused.messages.find(m => m.triggerMessageId === turn.id && m.status === 'completed')!
        const removedState = await owner.json<AgentRoomDetail>(path, {
          method: 'PATCH',
          body: { requestId: randomUUID(), baseRevision: paused.room.revision, removeMemberId: removed },
        })
        await owner.json(path, {
          method: 'PATCH',
          body: { requestId: randomUUID(), baseRevision: removedState.room.revision, addMemberId: removed },
        })
        const resumed = await owner.json<AgentRoomDetail>(path + '/control', {
          method: 'POST',
          body: { requestId: randomUUID(), action: 'continue-limit' },
        })
        expect(resumed.messages.filter(m => m.triggerMessageId === localTurn.id && m.author.kind === 'agent')).toHaveLength(0)
      }
    },
  )

  it(
    'enables reply sync by default when a remote member is pulled into an existing local room, includes unseen room context, and enforces relayLimit on remote auto-relays',
    SLOW,
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'latch-room-remote-ctx-'))
      tempDirs.push(root)
      const repliesFile = join(root, 'replies.json')
      await writeFile(repliesFile, JSON.stringify(['先总结一下本机发现：API 响应码正常。', '请 @devbox小助手 核验远端服务日志。']))
      const host = await startTestHost({ demo: false })
      hosts.push(host)
      const owner = await host.enroll({ listener: 'unix' })
      expect(
        (
          await owner.confirmed('agents', {
            method: 'POST',
            body: {
              id: 'ctx-local-acp',
              name: 'Ctx Local ACP',
              command: process.execPath,
              args: [FAKE_ACP_AGENT],
              env: { FAKE_ACP_REPLY_QUEUE: repliesFile },
            },
          })
        ).status,
      ).toBe(201)

      const mkAgent = async (body: Record<string, unknown>) => {
        const res = await owner.json<{ id?: string; agent?: { id: string } }>('custom-agents', {
          method: 'POST',
          body: { requestId: randomUUID(), mode: 'agent', instructions: '助手', skills: [], ...body },
        })
        return res.id ?? res.agent!.id
      }
      const localA = await mkAgent({ name: '本地分析员', description: '本地', harnessId: 'ctx-local-acp' })
      const devboxA = await mkAgent({
        name: 'devbox小助手',
        description: '远端',
        harnessId: 'standard',
        workComputer: { hostId: 'f'.repeat(52), agentId: `agt_${randomUUID()}` },
      })

      // 1. Create a local-only room (syncRemoteReplies omitted -> undefined), have localA speak first.
      const created = await owner.json<{ room: AgentRoomDetail }>('agent-rooms', {
        method: 'POST',
        body: { requestId: randomUUID(), title: '本机转跨机群', memberIds: [localA], autoRelay: true, relayLimit: 1 },
      })
      const roomId = created.room.room.id
      await owner.json(`agent-rooms/${roomId}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: '先看下接口状态' },
      })
      await waitFor(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
        return d.messages.some(m => m.author.kind === 'agent' && m.status === 'completed') ? d : undefined
      })

      // 2. `@devbox小助手` auto-invites devboxA into the existing room -> syncRemoteReplies defaults ON, prompt carries prior local reply!
      const invitePost = await owner.json<{
        room: AgentRoomDetail
        remoteDispatches?: Array<{ messageId: string }>
      }>(`agent-rooms/${roomId}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: '@devbox小助手 接着上面的结论核查一下' },
      })
      expect(invitePost.room.members.map(m => m.agentId)).toContain(devboxA)
      const remoteMsgId = invitePost.remoteDispatches![0]!.messageId
      const dispatch = await owner.json<{ syncRemoteReplies: boolean; promptText: string; roomTitle: string }>(
        `agent-rooms/${roomId}/messages/${remoteMsgId}/remote?dispatch=1`,
      )
      expect(dispatch.syncRemoteReplies).toBe(true)
      expect(dispatch.roomTitle).toBe('本机转跨机群')
      expect(dispatch.promptText).toContain('API 响应码正常')
      expect(dispatch.promptText).toContain('@devbox小助手 接着上面的结论核查一下')

      // 3. Local agent `@devbox小助手` prepares an auto-dispatchable remote relay consuming relayLimit=1!
      await owner.json(`agent-rooms/${roomId}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: '@本地分析员 再查一下并转给远端' },
      })
      const withRelay = await waitFor(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
        const relay = d.messages.find(m => m.remote?.customAgentId === devboxA && (m.relayDepth ?? 0) > 0)
        return relay ? { d, relay } : undefined
      })
      expect(withRelay.d.room.consecutiveBotTurns).toBe(1)
      const autoTurns = await owner.json<{ turns: Array<{ roomId: string; messageId: string; autoDispatch?: boolean }> }>(
        'agent-rooms/remote-turns',
      )
      expect(autoTurns.turns).toContainEqual({ roomId, messageId: withRelay.relay.id, autoDispatch: true })

      // Pausing the room immediately hides the relay turn from auto-dispatch!
      await owner.json(`agent-rooms/${roomId}/control`, { method: 'POST', body: { requestId: randomUUID(), action: 'pause' } })
      const pausedTurns = await owner.json<{ turns: Array<{ roomId: string; messageId: string; autoDispatch?: boolean }> }>(
        'agent-rooms/remote-turns',
      )
      expect(pausedTurns.turns.some(t => t.messageId === withRelay.relay.id)).toBe(false)

      // 4. Ephemeral remote live progress projects into activeSpeakers + detail without bumping persisted revision,
      // and terminal PATCH records durationMs + toolCount and clears the live overlay.
      const beforeLiveDetail = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
      const revBeforeClaim = beforeLiveDetail.room.revision
      const remoteDev = `dev_${'Q'.repeat(22)}`
      const mentionId = randomUUID()
      expect(
        (
          await owner.request(`agent-rooms/${roomId}/messages/${remoteMsgId}/remote`, {
            method: 'PATCH',
            body: { baseRevision: 1, status: 'unknown', deviceId: remoteDev },
          })
        ).status,
      ).toBe(200)
      expect(
        (
          await owner.request(`agent-rooms/${roomId}/messages/${remoteMsgId}/remote`, {
            method: 'PATCH',
            body: { baseRevision: 2, status: 'running', mentionId, sessionId: 'ses-devbox-1' },
          })
        ).status,
      ).toBe(200)
      const runningDetail = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
      const revRunning = runningDetail.room.revision
      expect(revRunning).toBeGreaterThan(revBeforeClaim)

      const liveRes = await owner.json<{ ok: boolean; changed: boolean }>(`agent-rooms/${roomId}/messages/${remoteMsgId}/remote/live`, {
        method: 'POST',
        body: { text: '正在查看日志流…', liveActivity: '正在执行 bash', toolCount: 2 },
      })
      expect(liveRes).toEqual({ ok: true, changed: true })
      const liveDetail = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
      // Persisted revision MUST NOT bump for ephemeral live updates!
      expect(liveDetail.room.revision).toBe(revRunning)
      expect(liveDetail.room.activeSpeakers?.find(s => s.messageId === remoteMsgId)).toMatchObject({
        activity: '正在执行 bash',
        toolCount: 2,
      })
      expect(liveDetail.messages.find(m => m.id === remoteMsgId)).toMatchObject({
        text: '正在查看日志流…',
        liveActivity: '正在执行 bash',
        toolCount: 2,
      })

      // Settling completed persists toolCount + durationMs and clears ephemeral liveActivity!
      expect(
        (
          await owner.request(`agent-rooms/${roomId}/messages/${remoteMsgId}/remote`, {
            method: 'PATCH',
            body: {
              baseRevision: 3,
              status: 'completed',
              mentionId,
              sessionId: 'ses-devbox-1',
              messageId: 'rep-devbox-1',
              replyText: '远端日志正常。',
            },
          })
        ).status,
      ).toBe(200)
      const settledDetail = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
      const settledMsg = settledDetail.messages.find(m => m.id === remoteMsgId)!
      expect(settledMsg.text).toBe('远端日志正常。')
      expect(settledMsg.toolCount).toBe(2)
      expect(typeof settledMsg.durationMs).toBe('number')
      expect(settledMsg.liveActivity).toBeUndefined()

      // 5. `remote-turns?meta=1` exposes recent unclaimed `offline` turns with `retryOffline: true`, and `control: stop` cancels unclaimed prepared/offline remote turns!
      const stopPost = await owner.json<{ remoteDispatches?: Array<{ messageId: string }> }>(`agent-rooms/${roomId}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: '@devbox小助手 测试离线恢复与取消' },
      })
      const offMsgId = stopPost.remoteDispatches![0]!.messageId
      expect(
        (
          await owner.request(`agent-rooms/${roomId}/messages/${offMsgId}/remote`, {
            method: 'PATCH',
            body: { baseRevision: 1, status: 'offline' },
          })
        ).status,
      ).toBe(200)
      const metaTurns = await owner.json<{
        turns: Array<{ roomId: string; messageId: string; hostId?: string; retryOffline?: boolean; autoDispatch?: boolean }>
      }>('agent-rooms/remote-turns?meta=1')
      expect(metaTurns.turns).toContainEqual(
        expect.objectContaining({ roomId, messageId: offMsgId, hostId: 'f'.repeat(52), autoDispatch: true, retryOffline: true }),
      )
      // Device PATCH must still refuse cancelling without remote deviceId + mentionId evidence.
      expect(
        (
          await owner.request(`agent-rooms/${roomId}/messages/${offMsgId}/remote`, {
            method: 'PATCH',
            body: { baseRevision: 2, status: 'cancelled' },
          })
        ).status,
      ).toBe(400)
      await owner.json(`agent-rooms/${roomId}/control`, {
        method: 'POST',
        body: { requestId: randomUUID(), action: 'stop', agentId: devboxA },
      })
      const afterStop = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
      expect(afterStop.messages.find(m => m.id === offMsgId)?.remote?.status).toBe('cancelled')

      // 6. `control: retry` re-prepares a settled cancelled/failed remote turn with its frozen prompt and refuses non-unix callers.
      const remoteViewer = await host.enroll({ listener: 'loopback-tcp', scopes: ['view', 'run'], dataScope: 'all' })
      expect(
        (
          await remoteViewer.request(`agent-rooms/${roomId}/control`, {
            method: 'POST',
            body: { requestId: randomUUID(), action: 'retry', agentId: devboxA, messageId: offMsgId },
          })
        ).status,
      ).toBe(403)
      const retriedDetail = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}/control`, {
        method: 'POST',
        body: { requestId: randomUUID(), action: 'retry', agentId: devboxA, messageId: offMsgId },
      })
      const retriedMsg = retriedDetail.messages.at(-1)!
      expect(retriedMsg.id).not.toBe(offMsgId)
      expect(retriedMsg.remote).toMatchObject({
        customAgentId: devboxA,
        hostId: 'f'.repeat(52),
        status: 'prepared',
        revision: 1,
      })
      const retriedTurns = await owner.json<{
        turns: Array<{ messageId: string; autoDispatch?: boolean }>
      }>('agent-rooms/remote-turns?meta=1')
      const retriedTurn = retriedTurns.turns.find(t => t.messageId === retriedMsg.id)
      expect(retriedTurn).toBeDefined()
      expect(retriedTurn?.autoDispatch).toBe(true)
      const retriedPayload = await owner.json<{ promptText: string; syncRemoteReplies: boolean }>(
        `agent-rooms/${roomId}/messages/${retriedMsg.id}/remote`,
      )
      expect(retriedPayload.promptText).toContain('测试离线恢复与取消')
      expect(retriedPayload.syncRemoteReplies).toBe(true)
    },
  )

  it(
    'keeps a hand-off for a member that is still answering, drops it once the person speaks, and keeps a chosen pause across their messages',
    SLOW,
    async () => {
      const host = await startTestHost({ demo: false })
      hosts.push(host)
      const owner = await host.enroll({ listener: 'unix' })

      const gateOne = join(host.root, 'reviewer-gate-1')
      const gateTwo = join(host.root, 'reviewer-gate-2')
      const coderReplies = join(host.root, 'coder-replies.json')
      await writeFile(
        coderReplies,
        JSON.stringify([
          '小满的方案写好了，@老周 请复核这一版。',
          '[[LATCH_NO_REPLY]]',
          '小满二号房的方案写好了，@老周 请看一下。',
          '小满收到新的方向，已经改好。',
          '小满确认：暂停期间只回答你。',
          '小满最后一步做完了，@老周 还有要补充的吗？',
        ]),
      )
      const reviewerReplies = join(host.root, 'reviewer-replies.json')
      await writeFile(
        reviewerReplies,
        JSON.stringify([
          { text: '老周第一轮：整体结构看完了。', until: gateOne },
          '老周第二轮：复核了小满的方案，没有问题。',
          { text: '老周二号房第一轮：看完了。', until: gateTwo },
          '[[LATCH_NO_REPLY]]',
        ]),
      )
      for (const [id, name, queue] of [
        ['coder-acp', 'Coder ACP', coderReplies],
        ['reviewer-acp', 'Reviewer ACP', reviewerReplies],
      ] as const) {
        expect(
          (
            await owner.confirmed('agents', {
              method: 'POST',
              body: { id, name, command: process.execPath, args: [FAKE_ACP_AGENT], env: { FAKE_ACP_REPLY_QUEUE: queue } },
            })
          ).status,
        ).toBe(201)
      }
      const createAgent = async (name: string, harnessId: string) => {
        const res = await owner.request('custom-agents', {
          method: 'POST',
          body: {
            requestId: randomUUID(),
            name,
            description: `${name}的职责`,
            harnessId,
            mode: 'agent',
            instructions: `你是${name}。`,
            skills: [],
          },
        })
        expect(res.status).toBeLessThan(300)
        const body = (await res.json()) as { id?: string; agent?: { id: string } }
        return body.id ?? body.agent!.id
      }
      const xiaomanId = await createAgent('小满', 'coder-acp')
      const laozhouId = await createAgent('老周', 'reviewer-acp')
      const createRoom = async (title: string) => {
        const res = await owner.request('agent-rooms', {
          method: 'POST',
          body: { requestId: randomUUID(), title, memberIds: [xiaomanId, laozhouId], autoRelay: true, relayLimit: 4 },
        })
        expect(res.status).toBe(201)
        return ((await res.json()) as { room: AgentRoomDetail }).room.room.id
      }
      const post = async (roomId: string, text: string) => {
        const res = await owner.request(`agent-rooms/${roomId}/messages`, { method: 'POST', body: { requestId: randomUUID(), text } })
        expect(res.status).toBe(201)
      }
      const by = (detail: AgentRoomDetail, agentId: string) =>
        detail.messages.filter(m => m.author.kind === 'agent' && m.author.agentId === agentId)

      // 1. 小满 hands off to 老周 while 老周 is still answering an earlier message: the hand-off waits, then reaches 老周.
      const roomOne = await createRoom('交接排队房')
      await post(roomOne, '@老周 先看一下整体结构')
      await waitFor<AgentRoomDetail>(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${roomOne}`)
        return by(d, laozhouId).some(m => m.status === 'running') ? d : undefined
      })
      await post(roomOne, '@小满 先写第一版方案')
      const waiting = await waitFor<AgentRoomDetail>(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${roomOne}`)
        return by(d, xiaomanId).some(m => m.status === 'completed') && by(d, laozhouId).some(m => m.status === 'running') ? d : undefined
      })
      const handoff = by(waiting, xiaomanId)[0]!
      expect(handoff.mentions).toEqual([laozhouId])
      expect(by(waiting, laozhouId)).toHaveLength(1)
      await writeFile(gateOne, '')
      const delivered = await waitFor<AgentRoomDetail>(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${roomOne}`)
        return (d.room.activeSpeakers?.length ?? 0) === 0 && by(d, laozhouId).filter(m => m.status === 'completed').length === 2
          ? d
          : undefined
      })
      const [first, second] = by(delivered, laozhouId)
      expect(first!.text).toContain('老周第一轮')
      expect(second).toMatchObject({ triggerMessageId: handoff.id, relayDepth: 1 })
      expect(second!.text).toContain('老周第二轮')
      expect(delivered.room.pausedReason).toBeUndefined()

      // 2. An unaddressed human post before 老周 settles ends the waiting hand-off.
      const roomTwo = await createRoom('新消息优先房')
      await post(roomTwo, '@老周 先看一下整体结构')
      await waitFor<AgentRoomDetail>(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${roomTwo}`)
        return by(d, laozhouId).some(m => m.status === 'running') ? d : undefined
      })
      await post(roomTwo, '@小满 先写第一版方案')
      await waitFor<AgentRoomDetail>(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${roomTwo}`)
        return by(d, xiaomanId).some(m => m.status === 'completed') && by(d, laozhouId).some(m => m.status === 'running') ? d : undefined
      })
      await post(roomTwo, '换个方向，先不用交接')
      await waitFor<AgentRoomDetail>(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${roomTwo}`)
        return by(d, xiaomanId).filter(m => m.status === 'completed').length === 2 ? d : undefined
      })
      await writeFile(gateTwo, '')
      await waitFor<AgentRoomDetail>(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${roomTwo}`)
        return by(d, laozhouId).some(m => m.status === 'completed') ? d : undefined
      })
      await new Promise(resolve => setTimeout(resolve, 800))
      const settled = await owner.json<AgentRoomDetail>(`agent-rooms/${roomTwo}`)
      expect(by(settled, laozhouId)).toHaveLength(1)
      expect(settled.room.activeSpeakers ?? []).toHaveLength(0)

      // 3. A pause the person chose holds across their next message; resume turns relays back on.
      const paused = await owner.json<AgentRoomDetail>(`agent-rooms/${roomTwo}/control`, {
        method: 'POST',
        body: { requestId: randomUUID(), action: 'pause' },
      })
      expect(paused.room.autoRelay).toBe(false)
      expect(paused.room.pausedReason).toBeUndefined()
      await post(roomTwo, '@小满 暂停期间再确认一下')
      const afterPost = await waitFor<AgentRoomDetail>(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${roomTwo}`)
        return by(d, xiaomanId).filter(m => m.status === 'completed').length === 3 ? d : undefined
      })
      expect(afterPost.room.autoRelay).toBe(false)
      expect(afterPost.room.pausedReason).toBeUndefined()
      const resumed = await owner.json<AgentRoomDetail>(`agent-rooms/${roomTwo}/control`, {
        method: 'POST',
        body: { requestId: randomUUID(), action: 'resume' },
      })
      expect(resumed.room.autoRelay).toBe(true)

      // 4. A member with nothing to add answers with the marker alone: the room shows a short line, and no relay follows.
      await post(roomTwo, '@小满 最后确认一遍')
      const quiet = await waitFor<AgentRoomDetail>(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${roomTwo}`)
        return by(d, laozhouId).filter(m => m.status === 'completed').length === 2 ? d : undefined
      })
      const silent = by(quiet, laozhouId).at(-1)!
      expect(silent.text).toBe('（没有要补充的）')
      expect(silent.text).not.toContain('LATCH_NO_REPLY')
      expect(silent.mentions ?? []).toEqual([])
      expect(quiet.room.autoRelay).toBe(true)
      expect(quiet.room.pausedReason).toBeUndefined()
      // Staying silent gives the relay slot back.
      expect(quiet.room.consecutiveBotTurns).toBe(0)
    },
  )

  it('switches a room member to its Agent’s new Harness with the unread messages and room instructions', SLOW, async () => {
    const { owner, agentId, post, read } = await setupStopRoom()
    const harnessId = 'room-acp'
    await owner.confirmedJson('agents', {
      body: { id: harnessId, name: 'Fake ACP', command: process.execPath, args: [FAKE_ACP_AGENT], env: {} },
    })
    const send = async (text: string) => {
      await post(text)
      return waitFor(async () => {
        const room = await read()
        const reply = room.messages.findLast(m => m.author.kind === 'agent')
        if (reply?.status === 'failed') throw new Error(reply.error ?? 'Room response failed')
        return reply?.status === 'completed' && !room.room.activeSpeakers?.length ? room : undefined
      })
    }
    const first = await send('请检查编号QZ001')
    await owner.json(`custom-agents/${agentId}`, {
      method: 'PATCH',
      body: { requestId: randomUUID(), baseRevision: 1, harnessId, switchHarness: true },
    })
    const second = await send('请看第二份报告')
    expect(second.members[0]!.sessionId).not.toBe(first.members[0]!.sessionId)
    expect(second.messages.some(m => m.text.includes('QZ001'))).toBe(true)
    const session = await owner.json<TaskDetail>(`tasks/${second.members[0]!.sessionId}`)
    expect(session.summary.harnessId).toBe(harnessId)
    const prompt = session.messages.find(m => m.role === 'user')!.text
    expect(prompt).toContain('聊天室成员')
    expect(prompt).toContain('第二份报告')
    expect(prompt).not.toContain('QZ001')
  })

  it('shows a member what its peers said beside it, and keeps a chosen pause when a turn fails', SLOW, async () => {
    const host = await startTestHost({ demo: false })
    hosts.push(host)
    const owner = await host.enroll({ listener: 'unix' })

    const coderGate = join(host.root, 'coder-gate')
    const coderReplies = join(host.root, 'coder-replies.json')
    await writeFile(
      coderReplies,
      JSON.stringify([
        // Settles after 老周, whose message sits later in the room.
        { text: '小满的排查结论：问题出在缓存失效的顺序。', until: coderGate },
        '[[LATCH_NO_REPLY]]',
        { error: 'upstream temporary failure' },
        '小满重试成功，@老周 请接着复核。',
      ]),
    )
    const reviewerReplies = join(host.root, 'reviewer-replies.json')
    await writeFile(reviewerReplies, JSON.stringify(['老周第一轮：先看了接口层。', '老周第二轮：结合小满的结论看完了。']))
    for (const [id, name, queue] of [
      ['coder-acp', 'Coder ACP', coderReplies],
      ['reviewer-acp', 'Reviewer ACP', reviewerReplies],
    ] as const) {
      expect(
        (
          await owner.confirmed('agents', {
            method: 'POST',
            body: { id, name, command: process.execPath, args: [FAKE_ACP_AGENT], env: { FAKE_ACP_REPLY_QUEUE: queue } },
          })
        ).status,
      ).toBe(201)
    }
    const createAgent = async (name: string, harnessId: string) => {
      const res = await owner.request('custom-agents', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          name,
          description: `${name}的职责`,
          harnessId,
          mode: 'agent',
          instructions: `你是${name}。`,
          skills: [],
        },
      })
      expect(res.status).toBeLessThan(300)
      const body = (await res.json()) as { id?: string; agent?: { id: string } }
      return body.id ?? body.agent!.id
    }
    const xiaomanId = await createAgent('小满', 'coder-acp')
    const laozhouId = await createAgent('老周', 'reviewer-acp')
    const created = await owner.request('agent-rooms', {
      method: 'POST',
      body: { requestId: randomUUID(), title: '并行阅读房', memberIds: [xiaomanId, laozhouId], autoRelay: true, relayLimit: 4 },
    })
    expect(created.status).toBe(201)
    const roomId = ((await created.json()) as { room: AgentRoomDetail }).room.room.id
    const post = async (text: string) => {
      const res = await owner.request(`agent-rooms/${roomId}/messages`, { method: 'POST', body: { requestId: randomUUID(), text } })
      expect(res.status).toBe(201)
    }
    const room = () => owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
    const by = (detail: AgentRoomDetail, agentId: string) =>
      detail.messages.filter(m => m.author.kind === 'agent' && m.author.agentId === agentId)
    const idle = (detail: AgentRoomDetail) => (detail.room.activeSpeakers?.length ?? 0) === 0

    // 1. Both start on the person's message. 老周 settles first; 小满, whose message sits before 老周's, settles after.
    await post('@小满 @老周 各自先看一下')
    await waitFor<AgentRoomDetail>(async () => {
      const d = await room()
      return by(d, laozhouId).some(m => m.status === 'completed') && by(d, xiaomanId).some(m => m.status === 'running') ? d : undefined
    })
    await writeFile(coderGate, '')
    const firstRound = await waitFor<AgentRoomDetail>(async () => {
      const d = await room()
      return idle(d) && by(d, xiaomanId).filter(m => m.status === 'completed').length === 2 ? d : undefined
    })
    const order = firstRound.messages.filter(m => m.author.kind === 'agent').map(m => (m.author.kind === 'agent' ? m.author.agentId : ''))
    expect(order).toEqual([xiaomanId, laozhouId, xiaomanId])

    // 老周's next turn is sent what it has not read: 小满's conclusion and the new message, not its own reply again.
    await post('@老周 结合小满的结论继续')
    const secondRound = await waitFor<AgentRoomDetail>(async () => {
      const d = await room()
      return idle(d) && by(d, laozhouId).filter(m => m.status === 'completed').length === 2 ? d : undefined
    })
    const laozhouSession = secondRound.members.find(m => m.agentId === laozhouId)!.sessionId!
    const prompts = (await owner.json<TaskDetail>(`tasks/${laozhouSession}`)).messages.filter(m => m.role === 'user').map(m => m.text)
    expect(prompts).toHaveLength(2)
    expect(prompts[1]).toContain('新消息')
    expect(prompts[1]).toContain('小满的排查结论：问题出在缓存失效的顺序。')
    expect(prompts[1]).toContain('结合小满的结论继续')
    expect(prompts[1]).not.toContain('老周第一轮：先看了接口层。')

    // 2. The person pauses auto-reply, then a turn fails: the failure is raised, and the pause is still theirs.
    const paused = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}/control`, {
      method: 'POST',
      body: { requestId: randomUUID(), action: 'pause' },
    })
    expect(paused.room).toMatchObject({ autoRelay: false })
    expect(paused.room.pausedReason).toBeUndefined()
    await post('@小满 暂停期间再跑一次')
    const failed = await waitFor<AgentRoomDetail>(async () => {
      const d = await room()
      return idle(d) && by(d, xiaomanId).some(m => m.status === 'failed') ? d : undefined
    })
    expect(failed.room.autoRelay).toBe(false)
    expect(failed.room.pausedReason).toBeUndefined()
    const snapshot = await owner.json<AppSnapshot>('snapshot')
    expect(snapshot.agentRooms?.find(r => r.id === roomId)?.attention?.kind).toBe('failed')

    // Their next message, sent before the failure is opened anywhere, does not switch relays back on.
    await post('@小满 再试一次')
    const retried = await waitFor<AgentRoomDetail>(async () => {
      const d = await room()
      return idle(d) && by(d, xiaomanId).filter(m => m.status === 'completed').length === 3 ? d : undefined
    })
    expect(by(retried, xiaomanId).at(-1)!.mentions).toEqual([laozhouId])
    await new Promise(resolve => setTimeout(resolve, 800))
    const settled = await room()
    expect(settled.room.autoRelay).toBe(false)
    expect(settled.room.pausedReason).toBeUndefined()
    expect(by(settled, laozhouId)).toHaveLength(2)
    // The `@` that woke nobody is said in the room, with how to hand over by hand.
    const heldLine = settled.messages.filter(m => m.author.kind === 'system').at(-1)!
    expect(heldLine.text).toBe('小满 @ 了 老周，但自动回应已暂停，对方没有回应。需要的话直接 @ 老周。')
  })

  it('refuses a message addressed to an Agent a full room cannot take, and says when a mentioned one stayed out', SLOW, async () => {
    const host = await startTestHost({ demo: false })
    hosts.push(host)
    const owner = await host.enroll({ listener: 'unix' })
    const replies = join(host.root, 'full-room-replies.json')
    await writeFile(replies, JSON.stringify(['成员一收到。']))
    expect(
      (
        await owner.confirmed('agents', {
          method: 'POST',
          body: {
            id: 'full-room-acp',
            name: 'Full Room ACP',
            command: process.execPath,
            args: [FAKE_ACP_AGENT],
            env: { FAKE_ACP_REPLY_QUEUE: replies },
          },
        })
      ).status,
    ).toBe(201)
    const createAgent = async (name: string) => {
      const res = await owner.request('custom-agents', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          name,
          description: `${name}的职责`,
          harnessId: 'full-room-acp',
          mode: 'agent',
          instructions: `你是${name}。`,
          skills: [],
        },
      })
      expect(res.status).toBeLessThan(300)
      const body = (await res.json()) as { id?: string; agent?: { id: string } }
      return body.id ?? body.agent!.id
    }
    const names = ['成员一', '成员二', '成员三', '成员四', '成员五', '成员六', '成员七', '成员八']
    const memberIds: string[] = []
    for (const name of names) memberIds.push(await createAgent(name))
    await createAgent('候补')
    await createAgent('替补')
    const created = await owner.request('agent-rooms', {
      method: 'POST',
      body: { requestId: randomUUID(), title: '满员房', memberIds, autoRelay: true, relayLimit: 4 },
    })
    expect(created.status).toBe(201)
    const roomId = ((await created.json()) as { room: AgentRoomDetail }).room.room.id

    // Addressed to the ninth Agent: nothing is stored and the reason names it.
    const refused = await owner.request(`agent-rooms/${roomId}/messages`, {
      method: 'POST',
      body: { requestId: randomUUID(), text: '@候补 看一下这个问题' },
    })
    expect(refused.status).toBe(409)
    expect(await refused.json()).toMatchObject({
      error: 'room-members-full',
      message: '聊天室最多 8 位成员，@候补 进不来。先移出 1 位成员，再 @ 它。',
    })
    const refusedTwo = await owner.request(`agent-rooms/${roomId}/messages`, {
      method: 'POST',
      body: { requestId: randomUUID(), text: '@候补 @替补 各自看一下' },
    })
    expect(refusedTwo.status).toBe(409)
    expect(await refusedTwo.json()).toMatchObject({
      error: 'room-members-full',
      message: '聊天室最多 8 位成员，@候补、@替补 进不来。先移出 2 位成员，再 @ 它们。',
    })
    const text = '@成员一 先看一下，然后交给 @候补 复核'
    const refusedHandoff = await owner.request(`agent-rooms/${roomId}/messages`, {
      method: 'POST',
      body: { requestId: randomUUID(), text },
    })
    expect(refusedHandoff.status).toBe(409)
    expect(await refusedHandoff.json()).toMatchObject({ error: 'room-members-full' })
    const untouched = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
    expect(untouched.messages.filter(m => m.author.kind === 'person')).toHaveLength(0)
    expect(untouched.members).toHaveLength(8)

    // An explicit target can still start alone. The room says which other mentioned member stayed out.
    const sent = await owner.request(`agent-rooms/${roomId}/messages`, {
      method: 'POST',
      body: { requestId: randomUUID(), text, targetAgentId: memberIds[0] },
    })
    expect(sent.status).toBe(201)
    const after = await waitFor<AgentRoomDetail>(async () => {
      const d = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
      return (d.room.activeSpeakers?.length ?? 0) === 0 && d.messages.some(m => m.author.kind === 'agent' && m.status === 'completed')
        ? d
        : undefined
    })
    expect(after.members).toHaveLength(8)
    expect(after.messages.filter(m => m.author.kind === 'system').map(m => m.text)).toContain('聊天室已满 8 位成员，@候补 没有加入')
    expect(after.messages.filter(m => m.author.kind === 'agent').map(m => m.text)).toEqual(['成员一收到。'])
  })

  it('keeps relays held after a look from a view-only device, and says so for a hand-off that was waiting', SLOW, async () => {
    const host = await startTestHost({ demo: false })
    hosts.push(host)
    const owner = await host.enroll({ listener: 'unix' })
    const viewer = await host.enroll({ listener: 'unix', scopes: ['view'], name: 'Held Room Viewer' })
    const viewerDev = host.host.security.devices.list().find(d => d.name === 'Held Room Viewer')!
    expect((await owner.confirmed(`devices/${viewerDev.id}`, { method: 'PATCH', body: { dataScope: 'all' } })).status).toBe(200)

    const gateOne = join(host.root, 'held-gate-1')
    const gateTwo = join(host.root, 'held-gate-2')
    const coderReplies = join(host.root, 'held-coder.json')
    await writeFile(coderReplies, JSON.stringify([{ error: 'upstream temporary failure' }, '小满的方案写好了，@老周 请复核这一版。']))
    const reviewerReplies = join(host.root, 'held-reviewer.json')
    await writeFile(
      reviewerReplies,
      JSON.stringify([
        { text: '老周看完了，@小满 你再确认一下结论。', until: gateOne },
        { text: '老周第二轮：先看了接口层。', until: gateTwo },
      ]),
    )
    for (const [id, name, queue] of [
      ['held-coder-acp', 'Held Coder ACP', coderReplies],
      ['held-reviewer-acp', 'Held Reviewer ACP', reviewerReplies],
    ] as const) {
      expect(
        (
          await owner.confirmed('agents', {
            method: 'POST',
            body: { id, name, command: process.execPath, args: [FAKE_ACP_AGENT], env: { FAKE_ACP_REPLY_QUEUE: queue } },
          })
        ).status,
      ).toBe(201)
    }
    const createAgent = async (name: string, harnessId: string) => {
      const res = await owner.request('custom-agents', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          name,
          description: `${name}的职责`,
          harnessId,
          mode: 'agent',
          instructions: `你是${name}。`,
          skills: [],
        },
      })
      expect(res.status).toBeLessThan(300)
      const body = (await res.json()) as { id?: string; agent?: { id: string } }
      return body.id ?? body.agent!.id
    }
    const xiaomanId = await createAgent('小满', 'held-coder-acp')
    const laozhouId = await createAgent('老周', 'held-reviewer-acp')
    const created = await owner.request('agent-rooms', {
      method: 'POST',
      body: { requestId: randomUUID(), title: '失败后停住的房间', memberIds: [xiaomanId, laozhouId], autoRelay: true, relayLimit: 4 },
    })
    expect(created.status).toBe(201)
    const roomId = ((await created.json()) as { room: AgentRoomDetail }).room.room.id
    const post = async (text: string) => {
      const res = await owner.request(`agent-rooms/${roomId}/messages`, { method: 'POST', body: { requestId: randomUUID(), text } })
      expect(res.status).toBe(201)
    }
    const room = () => owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
    const by = (detail: AgentRoomDetail, agentId: string) =>
      detail.messages.filter(m => m.author.kind === 'agent' && m.author.agentId === agentId)
    const systemLines = (detail: AgentRoomDetail) => detail.messages.filter(m => m.author.kind === 'system').map(m => m.text)

    // 1. 小满 fails while 老周 is still answering. A device that may only view opens the room: the failure is marked
    // seen, and the hold on relays stays.
    await post('@小满 @老周 各自先看一下')
    await waitFor<AgentRoomDetail>(async () => {
      const d = await room()
      return by(d, xiaomanId).some(m => m.status === 'failed') && by(d, laozhouId).some(m => m.status === 'running') ? d : undefined
    })
    const attended = await viewer.request(`agent-rooms/${roomId}/attend`, { method: 'POST', body: {} })
    expect(attended.status).toBe(200)
    expect(((await attended.json()) as { room: AgentRoomSummary }).room).toMatchObject({ autoRelay: true, pausedReason: 'error' })

    // 老周 settles with an `@`: nobody is woken, and the room says why.
    await writeFile(gateOne, '')
    const held = await waitFor<AgentRoomDetail>(async () => {
      const d = await room()
      return (d.room.activeSpeakers?.length ?? 0) === 0 && by(d, laozhouId).some(m => m.status === 'completed') ? d : undefined
    })
    await new Promise(resolve => setTimeout(resolve, 600))
    const afterHeld = await room()
    expect(by(afterHeld, xiaomanId)).toHaveLength(1)
    expect(systemLines(afterHeld)).toContain('老周 @ 了 小满，但本轮有成员没有完成，对方没有回应。需要的话直接 @ 小满。')
    expect(held.room.pausedReason).toBe('error')

    // 2. The person speaks: the hold is lifted. 小满 hands over while 老周 is answering, so the hand-off waits; the person
    // pauses auto-reply before 老周 settles, and the waiting hand-off is said in the room when it is not delivered.
    await post('@小满 @老周 再来一轮')
    await waitFor<AgentRoomDetail>(async () => {
      const d = await room()
      return by(d, xiaomanId).some(m => m.status === 'completed') && by(d, laozhouId).filter(m => m.status === 'running').length === 1
        ? d
        : undefined
    })
    const paused = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}/control`, {
      method: 'POST',
      body: { requestId: randomUUID(), action: 'pause' },
    })
    expect(paused.room.autoRelay).toBe(false)
    await writeFile(gateTwo, '')
    await waitFor<AgentRoomDetail>(async () => {
      const d = await room()
      return (d.room.activeSpeakers?.length ?? 0) === 0 && by(d, laozhouId).filter(m => m.status === 'completed').length === 2
        ? d
        : undefined
    })
    const settled = await waitFor<AgentRoomDetail>(async () => {
      const d = await room()
      return systemLines(d).some(text => text.startsWith('小满 @ 了 老周')) ? d : undefined
    })
    expect(systemLines(settled)).toContain('小满 @ 了 老周，但自动回应已暂停，对方没有回应。需要的话直接 @ 老周。')
    expect(by(settled, laozhouId)).toHaveLength(2)
  })

  it(
    'settles superseded local turns on mid-flight retry and heals orphaned unsettled local turns across read, stop, and restart',
    SLOW,
    async () => {
      // 1. Store open bumps revision and persists recovery once when a crash left a local turn unsettled.
      const crashDir = await mkdtemp(join(tmpdir(), 'latch-room-crash-'))
      tempDirs.push(crashDir)
      const crashStore = await AgentRoomStore.open(crashDir)
      const { id: crashRoomId } = await crashStore.create({
        title: '重启恢复房间',
        memberIds: ['general'],
        receipt: { deviceId: 'dev_test', requestId: 'req-crash-1', payloadHash: 'a'.repeat(64) },
      })
      const beforeCrash = await crashStore.update(crashRoomId, (record, at) => ({
        ...record,
        messages: [
          ...record.messages,
          {
            id: newRoomMessageId(),
            at,
            author: { kind: 'agent', agentId: 'general', agentName: '通用', harnessId: 'standard', sessionId: 'ses-crash' },
            sideSessionId: 'ses-crash',
            text: '',
            status: 'running',
          },
        ],
      }))
      await crashStore.flush()

      const reopenedFirst = await AgentRoomStore.open(crashDir)
      const recoveredRecord = reopenedFirst.get(crashRoomId)!
      expect(recoveredRecord.messages[0]?.status).toBe('unknown')
      expect(recoveredRecord.revision).toBe(beforeCrash.revision + 1)

      // Second open does not bump revision again because recovery was persisted cleanly.
      const reopenedSecond = await AgentRoomStore.open(crashDir)
      expect(reopenedSecond.get(crashRoomId)?.revision).toBe(recoveredRecord.revision)

      // 2. End-to-end route regression with deterministic gate files (zero fixed sleeps):
      // retrying while a turn is actively running settles the superseded turn instead of leaving a zombie bubble,
      // and GET authoritatively heals any orphaned unsettled local record in storage.
      const host = await startTestHost({ demo: false })
      hosts.push(host)
      const owner = await host.enroll({ listener: 'unix' })
      const gate1 = join(host.root, 'retry-gate-1')
      const gate2 = join(host.root, 'retry-gate-2')
      const acpLog = join(host.root, 'retry-gated-acp.jsonl')
      const replyQueue = join(host.root, 'retry-gated-replies.json')
      await writeFile(
        replyQueue,
        JSON.stringify([
          { error: 'upstream temporary failure' },
          { text: '第一次重试回应不会完成', until: gate1 },
          { text: '第二次重试回应不会完成', until: gate2 },
        ]),
      )
      expect(
        (
          await owner.confirmed('agents', {
            method: 'POST',
            body: {
              id: 'retry-gated-acp',
              name: 'Retry Gated ACP',
              command: process.execPath,
              args: [FAKE_ACP_AGENT],
              env: { FAKE_ACP_REPLY_QUEUE: replyQueue, FAKE_ACP_LOG: acpLog },
            },
          })
        ).status,
      ).toBe(201)

      const countRpc = async (method: string) => {
        try {
          const raw = await readFile(acpLog, 'utf8')
          return raw
            .trim()
            .split('\n')
            .filter(Boolean)
            .filter(line => {
              const row = JSON.parse(line) as { event?: string; method?: string }
              return row.event === 'recv' && row.method === method
            }).length
        } catch {
          return 0
        }
      }

      const agentCreated = await owner.json<{ id?: string; agent?: { id: string } }>('custom-agents', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          name: '专业架构师',
          description: '架构梳理',
          harnessId: 'retry-gated-acp',
          mode: 'agent',
          instructions: '你是专业架构师。',
          skills: [],
        },
      })
      const architectId = agentCreated.id ?? agentCreated.agent!.id
      const roomCreated = await owner.json<{ room: AgentRoomDetail }>('agent-rooms', {
        method: 'POST',
        body: { requestId: randomUUID(), title: '重试与停止收敛房间', memberIds: [architectId] },
      })
      const roomId = roomCreated.room.room.id

      const initialPost = await owner.request(`agent-rooms/${roomId}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: '请梳理整体架构' },
      })
      expect(initialPost.status).toBe(201)
      const afterFailed = await waitFor<AgentRoomDetail>(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
        return d.messages.some(m => m.author.kind === 'agent' && m.status === 'failed') ? d : undefined
      })
      const msg0 = afterFailed.messages.findLast(m => m.author.kind === 'agent')!
      expect(msg0.status).toBe('failed')

      // Retry 1 reaches `running` and enters ACP `session/prompt` (held on gate1), then Retry 2 supersedes it mid-flight.
      const promptsBeforeRetry1 = await countRpc('session/prompt')
      const retry1 = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}/control`, {
        method: 'POST',
        body: { requestId: randomUUID(), action: 'retry', agentId: architectId, messageId: msg0.id },
      })
      const turn1Id = retry1.messages.at(-1)!.id
      await waitFor<AgentRoomDetail>(async () => {
        if ((await countRpc('session/prompt')) <= promptsBeforeRetry1) return undefined
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
        return d.messages.find(m => m.id === turn1Id)?.status === 'running' ? d : undefined
      })

      const cancelsBeforeRetry2 = await countRpc('session/cancel')
      const promptsBeforeRetry2 = await countRpc('session/prompt')
      const retry2Promise = owner.json<AgentRoomDetail>(`agent-rooms/${roomId}/control`, {
        method: 'POST',
        body: { requestId: randomUUID(), action: 'retry', agentId: architectId, messageId: msg0.id },
      })
      await waitFor(async () => ((await countRpc('session/cancel')) > cancelsBeforeRetry2 ? true : undefined))
      await writeFile(gate1, '')
      const retry2 = await retry2Promise
      const turn2Id = retry2.messages.at(-1)!.id
      expect(turn2Id).not.toBe(turn1Id)
      expect(retry2.messages.find(m => m.id === turn1Id)?.status).toBe('cancelled')
      await waitFor<AgentRoomDetail>(async () => {
        if ((await countRpc('session/prompt')) <= promptsBeforeRetry2) return undefined
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
        return d.messages.find(m => m.id === turn2Id)?.status === 'running' ? d : undefined
      })

      const cancelsBeforeStop = await countRpc('session/cancel')
      const stopPromise = owner.json<AgentRoomDetail>(`agent-rooms/${roomId}/control`, {
        method: 'POST',
        body: { requestId: randomUUID(), action: 'stop', agentId: architectId },
      })
      await waitFor(async () => ((await countRpc('session/cancel')) > cancelsBeforeStop ? true : undefined))
      await writeFile(gate2, '')
      await stopPromise
      const afterPause = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}/control`, {
        method: 'POST',
        body: { requestId: randomUUID(), action: 'pause' },
      })

      expect(afterPause.room.activeSpeakers ?? []).toEqual([])
      expect(afterPause.messages.find(m => m.id === turn1Id)).toMatchObject({ status: 'cancelled', text: '（已停止）' })
      expect(afterPause.messages.find(m => m.id === turn2Id)).toMatchObject({ status: 'cancelled', text: '（已手动停止）' })
      expect(afterPause.messages.some(m => m.status === 'sending' || m.status === 'running' || m.status === 'waiting-approval')).toBe(false)
    },
  )

  it(
    'syncs model and thinking depth updates in-place on existing ACP and Standard room sessions, and recovers after an unavailable start thinking level',
    SLOW,
    async () => {
      const seenStandardEfforts: Array<string | undefined> = []
      const provider: ModelProvider = {
        id: 'room-thinking-provider',
        name: 'Room thinking fixture',
        model: 'fixture',
        models: ['fixture'],
        modelCapabilities: { fixture: { thinking: ['low', 'high'] } },
        async *stream({ effort }) {
          seenStandardEfforts.push(effort)
          yield { type: 'text', text: `内置思考档位=${effort ?? 'default'}` }
          yield { type: 'finish', reason: 'stop' }
        },
      }
      const host = await startTestHost({
        demo: false,
        providerId: provider.id,
        plugins: [
          {
            id: 'room-thinking-plugin',
            name: 'Room thinking fixture plugin',
            version: '1',
            description: '',
            activate(ctx) {
              ctx.registerProvider(provider)
            },
          },
        ],
      })
      hosts.push(host)
      const owner = await host.enroll({ listener: 'unix' })
      const repliesFile = join(host.root, 'acp-thinking-replies.json')
      await writeFile(
        repliesFile,
        JSON.stringify(['第一轮低思考完成。', '第二轮切换大模型高思考完成。', '第三轮恢复默认完成。', '第四轮降级思考恢复完成。']),
      )

      expect(
        (
          await owner.confirmed('agents', {
            method: 'POST',
            body: {
              id: 'agy-thinking-acp',
              name: 'Antigravity',
              command: process.execPath,
              args: [FAKE_ACP_AGENT],
              env: {
                FAKE_ACP_CONFIG: 'options',
                FAKE_ACP_EFFORT_ID: 'thought_level',
                FAKE_ACP_EFFORT_BY_MODEL: '1',
                FAKE_ACP_REPLY_QUEUE: repliesFile,
              },
            },
          })
        ).status,
      ).toBe(201)

      // 1. ACP room member updates model + thinking depth (`small` + `low` -> `large` + `max`) and resets (`null` -> `small` + `low`).
      const acpAgentRes = await owner.request('custom-agents', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          name: 'Latch 推荐官',
          description: '推荐官',
          harnessId: 'agy-thinking-acp',
          mode: 'agent',
          engineOptions: { model: 'small', thought_level: 'low' },
          instructions: '你是推荐官',
          skills: [],
        },
      })
      expect(acpAgentRes.status).toBeLessThan(300)
      const acpAgentId = ((await acpAgentRes.json()) as { id?: string; agent?: { id: string } }).id!

      const room1Id = (
        (await (
          await owner.request('agent-rooms', {
            method: 'POST',
            body: { requestId: randomUUID(), title: 'ACP 思考同步房', memberIds: [acpAgentId] },
          })
        ).json()) as { room: AgentRoomDetail }
      ).room.room.id

      await owner.request(`agent-rooms/${room1Id}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: '@Latch 推荐官 第一轮' },
      })
      const acpTurn1 = await waitFor(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${room1Id}`)
        return d.messages.some(m => m.author.kind === 'agent' && m.status === 'completed') ? d : undefined
      })
      const acpSid = acpTurn1.members.find(m => m.agentId === acpAgentId)!.sessionId!
      const acpDetail1 = await owner.json<TaskDetail>(`tasks/${acpSid}`)
      expect(acpDetail1.config?.find(o => o.id === 'model')?.currentValue).toBe('small')
      expect(acpDetail1.config?.find(o => o.id === 'thought_level')?.currentValue).toBe('low')

      const rev1 = (await owner.json<{ agent: { revision: number } }>(`custom-agents/${acpAgentId}`)).agent.revision
      expect(
        (
          await owner.request(`custom-agents/${acpAgentId}`, {
            method: 'PATCH',
            body: { requestId: randomUUID(), baseRevision: rev1, engineOptions: { model: 'large', thought_level: 'max' } },
          })
        ).status,
      ).toBe(200)

      await owner.request(`agent-rooms/${room1Id}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: '@Latch 推荐官 第二轮' },
      })
      const acpTurn2 = await waitFor(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${room1Id}`)
        return d.messages.filter(m => m.author.kind === 'agent' && m.status === 'completed').length >= 2 ? d : undefined
      })
      expect(acpTurn2.members.find(m => m.agentId === acpAgentId)!.sessionId).toBe(acpSid)
      const acpDetail2 = await owner.json<TaskDetail>(`tasks/${acpSid}`)
      expect(acpDetail2.config?.find(o => o.id === 'model')?.currentValue).toBe('large')
      expect(acpDetail2.config?.find(o => o.id === 'thought_level')?.currentValue).toBe('max')

      const rev2 = (await owner.json<{ agent: { revision: number } }>(`custom-agents/${acpAgentId}`)).agent.revision
      expect(
        (
          await owner.request(`custom-agents/${acpAgentId}`, {
            method: 'PATCH',
            body: { requestId: randomUUID(), baseRevision: rev2, engineOptions: null },
          })
        ).status,
      ).toBe(200)

      await owner.request(`agent-rooms/${room1Id}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: '@Latch 推荐官 第三轮' },
      })
      await waitFor(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${room1Id}`)
        return d.messages.filter(m => m.author.kind === 'agent' && m.status === 'completed').length >= 3 ? d : undefined
      })
      const acpDetail3 = await owner.json<TaskDetail>(`tasks/${acpSid}`)
      expect(acpDetail3.config?.find(o => o.id === 'model')?.currentValue).toBe('small')
      expect(acpDetail3.config?.find(o => o.id === 'thought_level')?.currentValue).toBe('low')

      // 2. ACP room member with stale unavailable `thought_level: Extra` fails once and succeeds on resend using the fallback level.
      const staleAgentRes = await owner.request('custom-agents', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          name: '旧档位助手',
          description: '旧档位助手',
          harnessId: 'agy-thinking-acp',
          mode: 'agent',
          engineOptions: { model: 'small', thought_level: 'Extra' },
          instructions: '你是旧档位助手',
          skills: [],
        },
      })
      const staleAgentId = ((await staleAgentRes.json()) as { id?: string; agent?: { id: string } }).id!
      const room2Id = (
        (await (
          await owner.request('agent-rooms', {
            method: 'POST',
            body: { requestId: randomUUID(), title: '旧档位恢复房', memberIds: [staleAgentId] },
          })
        ).json()) as { room: AgentRoomDetail }
      ).room.room.id

      await owner.request(`agent-rooms/${room2Id}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: '@旧档位助手 先发一条' },
      })
      const failedRoom = await waitFor(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${room2Id}`)
        return d.messages.some(m => m.author.kind === 'agent' && m.status === 'failed') ? d : undefined
      })
      const failedMsg = failedRoom.messages.find(m => m.author.kind === 'agent' && m.status === 'failed')!
      const failedSide = await owner.json<TaskDetail>(`tasks/${failedMsg.sideSessionId!}`)
      expect(failedSide.messages.find(m => m.role === 'system')?.text).toContain(
        'Antigravity 现在没有思考档位「Extra」，这条消息没有发出。再发送会用',
      )

      await owner.request(`agent-rooms/${room2Id}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: '@旧档位助手 继续' },
      })
      const recoveredRoom = await waitFor(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${room2Id}`)
        const replies = d.messages.filter(m => m.author.kind === 'agent')
        return replies.length >= 2 && replies[1]?.status === 'completed' ? d : undefined
      })
      expect(recoveredRoom.members.find(m => m.agentId === staleAgentId)!.sessionId).toBe(failedMsg.sideSessionId)

      // 3. Built-in Standard room member updates `model.effort` (`low` -> `high` -> default) across existing backing session turns.
      const stdAgentRes = await owner.request('custom-agents', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          name: '内置思考官',
          description: '内置思考官',
          harnessId: 'standard',
          mode: 'agent',
          model: { providerId: provider.id, model: 'fixture', effort: 'low' },
          instructions: '你是内置思考官',
          skills: [],
        },
      })
      const stdAgentId = ((await stdAgentRes.json()) as { id?: string; agent?: { id: string } }).id!
      const room3Id = (
        (await (
          await owner.request('agent-rooms', {
            method: 'POST',
            body: { requestId: randomUUID(), title: '内置思考房', memberIds: [stdAgentId] },
          })
        ).json()) as { room: AgentRoomDetail }
      ).room.room.id

      await owner.request(`agent-rooms/${room3Id}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: '@内置思考官 第一轮' },
      })
      await waitFor(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${room3Id}`)
        return d.messages.some(m => m.author.kind === 'agent' && m.status === 'completed') ? d : undefined
      })

      const stdRev1 = (await owner.json<{ agent: { revision: number } }>(`custom-agents/${stdAgentId}`)).agent.revision
      await owner.request(`custom-agents/${stdAgentId}`, {
        method: 'PATCH',
        body: { requestId: randomUUID(), baseRevision: stdRev1, model: { providerId: provider.id, model: 'fixture', effort: 'high' } },
      })
      await owner.request(`agent-rooms/${room3Id}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: '@内置思考官 第二轮' },
      })
      await waitFor(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${room3Id}`)
        return d.messages.filter(m => m.author.kind === 'agent' && m.status === 'completed').length >= 2 ? d : undefined
      })

      const stdRev2 = (await owner.json<{ agent: { revision: number } }>(`custom-agents/${stdAgentId}`)).agent.revision
      await owner.request(`custom-agents/${stdAgentId}`, {
        method: 'PATCH',
        body: { requestId: randomUUID(), baseRevision: stdRev2, model: { providerId: provider.id, model: 'fixture' } },
      })
      await owner.request(`agent-rooms/${room3Id}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: '@内置思考官 第三轮' },
      })
      await waitFor(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${room3Id}`)
        return d.messages.filter(m => m.author.kind === 'agent' && m.status === 'completed').length >= 3 ? d : undefined
      })
      expect(seenStandardEfforts).toEqual(['low', 'high', undefined])
    },
  )

  it(
    'preserves role instructions and tool allowlists on turn 2+ for Standard room members and delivers live instruction updates to Standard and ACP room members',
    SLOW,
    async () => {
      const seenSystemPrompts: string[] = []
      const seenCatalogs: Array<string[]> = []
      const toolResults: string[] = []
      let attemptedUnauthorized = false
      const provider: ModelProvider = {
        id: 'room-turn2-guard-model',
        name: 'Room Turn 2 Guard',
        model: 'fixture',
        async *stream({ messages, tools }) {
          const system = messages
            .filter(m => m.role === 'system')
            .map(m => m.content)
            .join('\n')
          seenSystemPrompts.push(system)
          seenCatalogs.push(tools.map(t => t.name))
          const last = messages.at(-1)!
          if (last.role === 'tool') {
            toolResults.push(last.content)
            yield { type: 'text', text: `工具返回：${last.content}` }
            yield { type: 'finish', reason: 'stop' }
            return
          }
          const userPrompt = messages.filter(m => m.role === 'user').at(-1)?.content ?? ''
          if (userPrompt.includes('第二轮越权测试') && !attemptedUnauthorized) {
            attemptedUnauthorized = true
            yield {
              type: 'tool-call',
              call: {
                id: `call-${randomUUID()}`,
                name: 'forbidden_r0_tool',
                arguments: {},
              },
            }
            yield { type: 'finish', reason: 'tool-calls' }
            return
          }
          yield { type: 'text', text: '收到指令。' }
          yield { type: 'finish', reason: 'stop' }
        },
      }
      const makeToolPlugin = (id: string, toolName: string): HarnessPlugin => ({
        id,
        name: id,
        version: '1',
        description: '',
        activate(ctx) {
          ctx.registerTool({
            name: toolName,
            description: toolName,
            parameters: { type: 'object', properties: {} },
            requiresApproval: false,
            kind: 'other',
            async execute() {
              return { text: `executed:${toolName}` }
            },
          })
        },
      })

      const host = await startTestHost({
        demo: false,
        providerId: provider.id,
        plugins: [
          {
            id: 'room-turn2-guard-plugin',
            name: 'Room Turn 2 Guard Plugin',
            version: '1',
            description: '',
            activate(ctx) {
              ctx.registerProvider(provider)
            },
          },
          makeToolPlugin('probe-allowed', 'allowed_r0_tool'),
          makeToolPlugin('probe-forbidden', 'forbidden_r0_tool'),
        ],
      })
      hosts.push(host)
      const owner = await host.enroll({ listener: 'unix' })

      const folder = join(host.root, 'room-turn2-project')
      await mkdir(folder, { recursive: true })
      await writeFile(join(folder, 'README.md'), 'hello\n')
      const ws = (await (await owner.addFolders({ paths: [folder], name: 'room-turn2-project' })).json()) as {
        workspace: { id: string }
      }

      // 1. Standard restricted room member keeps `instructions` & `tools: ['probe-allowed']` on Turn 2+ and rejects unauthorized R0 tools.
      const stdRes = await owner.json<{ id?: string; agent?: { id: string } }>('custom-agents', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          name: '受限审查员',
          description: '仅限指定工具',
          harnessId: 'standard',
          mode: 'agent',
          model: { providerId: provider.id, model: 'fixture' },
          instructions: 'ROLE_INSTRUCTIONS_V1',
          skills: [],
          tools: ['probe-allowed'],
        },
      })
      const stdId = stdRes.id ?? stdRes.agent!.id

      // 2. External `first-turn` ACP room member receives live delta notes when `instructions` are updated between turns.
      const acpLog = join(host.root, 'room-turn2-acp.jsonl')
      const acpReplies = join(host.root, 'room-turn2-acp-replies.json')
      await writeFile(acpReplies, JSON.stringify(['ACP 第一轮完成。', 'ACP 第二轮完成。']))
      expect(
        (
          await owner.confirmed('agents', {
            method: 'POST',
            body: {
              id: 'room-turn2-acp',
              name: 'Room Turn 2 ACP',
              command: process.execPath,
              args: [FAKE_ACP_AGENT],
              env: { FAKE_ACP_REPLY_QUEUE: acpReplies, FAKE_ACP_LOG: acpLog },
            },
          })
        ).status,
      ).toBe(201)
      const acpRes = await owner.json<{ id?: string; agent?: { id: string } }>('custom-agents', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          name: '外部架构师',
          description: 'ACP 成员',
          harnessId: 'room-turn2-acp',
          mode: 'agent',
          instructions: 'ACP_INSTRUCTIONS_V1',
          skills: [],
        },
      })
      const acpId = acpRes.id ?? acpRes.agent!.id

      const roomCreated = await owner.json<{ room: AgentRoomDetail }>('agent-rooms', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          title: '二轮权限与指令同步房',
          workspaceId: ws.workspace.id,
          memberIds: [stdId, acpId],
        },
      })
      const roomId = roomCreated.room.room.id

      // Turn 1 for both members
      await owner.request(`agent-rooms/${roomId}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: '@受限审查员 第一轮基线测试' },
      })
      await waitFor(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
        return d.messages.filter(m => m.author.kind === 'agent' && m.status === 'completed').length >= 1 ? d : undefined
      })
      expect(seenSystemPrompts[0]).toContain('ROLE_INSTRUCTIONS_V1')
      expect(seenCatalogs[0]).toContain('allowed_r0_tool')
      expect(seenCatalogs[0]).not.toContain('forbidden_r0_tool')
      expect(seenCatalogs[0]).not.toContain('read_file')

      await owner.request(`agent-rooms/${roomId}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: '@外部架构师 第一轮基线测试' },
      })
      const afterTurn1 = await waitFor(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
        return d.messages.filter(m => m.author.kind === 'agent' && m.status === 'completed').length >= 2 ? d : undefined
      })
      const stdSession1 = afterTurn1.members.find(m => m.agentId === stdId)!.sessionId!
      const acpSession1 = afterTurn1.members.find(m => m.agentId === acpId)!.sessionId!

      // Update instructions on both members before Turn 2
      const stdRev = (await owner.json<{ agent: { revision: number } }>(`custom-agents/${stdId}`)).agent.revision
      expect(
        (
          await owner.request(`custom-agents/${stdId}`, {
            method: 'PATCH',
            body: { requestId: randomUUID(), baseRevision: stdRev, instructions: 'ROLE_INSTRUCTIONS_V2' },
          })
        ).status,
      ).toBe(200)
      const acpRev = (await owner.json<{ agent: { revision: number } }>(`custom-agents/${acpId}`)).agent.revision
      expect(
        (
          await owner.request(`custom-agents/${acpId}`, {
            method: 'PATCH',
            body: { requestId: randomUUID(), baseRevision: acpRev, instructions: 'ACP_INSTRUCTIONS_V2' },
          })
        ).status,
      ).toBe(200)

      // Turn 2 on Standard restricted member: same backing session, updated instructions, still restricted catalog, unauthorized R0 call rejected!
      await owner.request(`agent-rooms/${roomId}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: '@受限审查员 第二轮越权测试' },
      })
      const afterStdTurn2 = await waitFor(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
        return d.messages.filter(m => m.author.kind === 'agent' && m.status === 'completed').length >= 3 ? d : undefined
      })
      expect(afterStdTurn2.members.find(m => m.agentId === stdId)!.sessionId).toBe(stdSession1)
      expect(seenSystemPrompts[1]).toContain('ROLE_INSTRUCTIONS_V2')
      expect(seenCatalogs[1]).toContain('allowed_r0_tool')
      expect(seenCatalogs[1]).not.toContain('forbidden_r0_tool')
      expect(seenCatalogs[1]).not.toContain('read_file')
      expect(toolResults).toHaveLength(1)
      expect(toolResults[0]).not.toContain('executed:forbidden_r0_tool')

      // Turn 2 on ACP member: same backing session, receives live sync note with `ACP_INSTRUCTIONS_V2` without carrying agent ownership!
      await owner.request(`agent-rooms/${roomId}/messages`, {
        method: 'POST',
        body: { requestId: randomUUID(), text: '@外部架构师 第二轮指令更新测试' },
      })
      const afterAcpTurn2 = await waitFor(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
        return d.messages.filter(m => m.author.kind === 'agent' && m.status === 'completed').length >= 4 ? d : undefined
      })
      expect(afterAcpTurn2.members.find(m => m.agentId === acpId)!.sessionId).toBe(acpSession1)
      const acpTask = await owner.json<TaskDetail>(`tasks/${acpSession1}`)
      expect(acpTask.summary.agent).toBeUndefined()
      const acpPrompts = (await readFile(acpLog, 'utf8'))
        .trim()
        .split('\n')
        .map(line => JSON.parse(line) as { event?: string; method?: string; params?: unknown })
        .filter(row => row.event === 'recv' && row.method === 'session/prompt')
      expect(acpPrompts.length).toBeGreaterThanOrEqual(2)
      expect(JSON.stringify(acpPrompts[0]!.params)).toContain('ACP_INSTRUCTIONS_V1')
      expect(JSON.stringify(acpPrompts[1]!.params)).toContain('ACP_INSTRUCTIONS_V2')
    },
  )

  it(
    'executes gather -> call -> return with unclipped peer replies, attaches sanitized worktree diffs while skipping secret files, and resumes person-spoke holds',
    SLOW,
    async () => {
      const repoDir = await mkdtemp(join(tmpdir(), 'latch-room-step34-repo-'))
      tempDirs.push(repoDir)
      const gitBin = findGit()
      if (!gitBin) return
      execFileSync(gitBin, ['init', '-b', 'main'], { cwd: repoDir })
      execFileSync(gitBin, ['config', 'user.email', 'test@example.com'], { cwd: repoDir })
      execFileSync(gitBin, ['config', 'user.name', 'Latch Test'], { cwd: repoDir })
      await mkdir(join(repoDir, 'site'), { recursive: true })
      await writeFile(join(repoDir, 'site', 'index.html'), '<h1>Old Latch Hero</h1>\n', 'utf8')
      execFileSync(gitBin, ['add', '.'], { cwd: repoDir })
      execFileSync(gitBin, ['commit', '-m', 'init'], { cwd: repoDir })

      const seenPrompts: Array<{ speaker: string; text: string }> = []
      const longArchitectTail = 'ARCH_TAIL_MARKER_UNCLIPPED_BEYOND_1200_CHARS'
      const longArchitectBody = `架构结论（开头）：采用两次追问动线。${'架构细节补充说明。'.repeat(220)}${longArchitectTail}`
      const secretValue = 'sk-proj-1234567890abcdefghijklmnopqrstuvwxyzABCDEF'

      let recommenderToolDone = false
      let reviewerTurnCount = 0
      let holdReviewerGate: (() => void) | undefined
      const provider: ModelProvider = {
        id: 'step34-provider',
        name: 'Step34 Provider',
        model: 'm1',
        async *stream({ messages, tools }) {
          const toolNames = (tools ?? []).map(t => t.name)
          const sys = messages
            .filter(m => m.role === 'system')
            .map(m => m.content)
            .join('\n')
          const lastUser = [...messages].reverse().find(m => m.role === 'user')?.content ?? ''
          const lastMsg = messages.at(-1)!
          const speaker = sys.includes('ROLE:REVIEWER') ? 'reviewer' : sys.includes('ROLE:ARCHITECT') ? 'architect' : 'recommender'
          if (lastMsg.role === 'user') {
            seenPrompts.push({ speaker, text: lastUser })
          }

          if (speaker === 'architect') {
            if (lastUser.includes('中途未点名插话测试')) {
              yield { type: 'text', text: '收到插话，顺便补充一点背景。' }
              yield { type: 'finish', reason: 'stop' }
              return
            }
            yield { type: 'text', text: longArchitectBody }
            yield { type: 'finish', reason: 'stop' }
            return
          }

          if (speaker === 'recommender') {
            if (lastUser.includes('中途未点名插话测试')) {
              yield { type: 'text', text: '收到插话，暂不修改文件。' }
              yield { type: 'finish', reason: 'stop' }
              return
            }
            if (toolNames.includes(ROOM_ENTER_WORKTREE_TOOL_NAME)) {
              yield {
                type: 'tool-call',
                call: {
                  id: `call-${randomUUID()}`,
                  name: ROOM_ENTER_WORKTREE_TOOL_NAME,
                  arguments: { reason: '修改官网首屏 HTML' },
                },
              }
              yield { type: 'finish', reason: 'tool-calls' }
              return
            }
            if (lastMsg.role === 'tool' && lastMsg.content.includes('已请求创建独立 Git 工作树')) {
              yield { type: 'text', text: '' }
              yield { type: 'finish', reason: 'stop' }
              return
            }
            if (toolNames.includes('write_file') && lastMsg.role !== 'tool' && !recommenderToolDone) {
              recommenderToolDone = true
              yield {
                type: 'tool-call',
                call: {
                  id: `call-${randomUUID()}`,
                  name: 'write_file',
                  arguments: {
                    path: 'site/index.html',
                    content: '<h1>Latch — 登录修好了吗？</h1>\n<p>两次追问立体互动线</p>\n',
                  },
                },
              }
              yield {
                type: 'tool-call',
                call: {
                  id: `call-${randomUUID()}`,
                  name: 'write_file',
                  arguments: {
                    path: 'site/secret-config.txt',
                    content: `OPENAI_API_KEY=${secretValue}\n`,
                  },
                },
              }
              yield { type: 'finish', reason: 'tool-calls' }
              return
            }
            // Note: Recommender finishes WITHOUT mentioning Reviewer, AND its title contains a question mark `？`!
            yield { type: 'text', text: '宣传片《登录修好了吗？》与官网首屏文案已在工作树中完成修改。' }
            yield { type: 'finish', reason: 'stop' }
            return
          }

          // Reviewer turns:
          if (lastUser.includes('第二轮插话暂停验证')) {
            await new Promise<void>(resolve => {
              holdReviewerGate = resolve
            })
            yield { type: 'text', text: '方案已准备好，@Latch 推荐官 请继续跟进第二轮微调。' }
            yield { type: 'finish', reason: 'stop' }
            return
          }
          if (lastUser.includes('中途未点名插话测试')) {
            yield { type: 'text', text: '好的，先回应你的插话。' }
            yield { type: 'finish', reason: 'stop' }
            return
          }

          reviewerTurnCount += 1
          if (reviewerTurnCount === 1) {
            // Prematurely mentions `@Latch 推荐官` during direct turn -> Rule 1 MUST wait for Architect and gather first!
            yield { type: 'text', text: '我倾向保留黑色工业美学，@Latch 推荐官 等我们对齐后再开工。' }
            yield { type: 'finish', reason: 'stop' }
            return
          }
          if (reviewerTurnCount === 2) {
            yield {
              type: 'text',
              text: '评审与架构结论已收敛：采用两次追问方案。@Latch 推荐官 请开始修改官网首屏文案，不要改后端配置，完成后以首屏 HTML 更新为准。',
            }
            yield { type: 'finish', reason: 'stop' }
            return
          }
          if (reviewerTurnCount === 3) {
            yield { type: 'text', text: '已复核推荐官的工作树改动补丁，首屏标题与动线完全符合结论，可以交付！' }
            yield { type: 'finish', reason: 'stop' }
            return
          }
          yield { type: 'text', text: '第二轮微调复核完毕！' }
          yield { type: 'finish', reason: 'stop' }
        },
      }

      const host = await startTestHost({
        demo: false,
        providerId: provider.id,
        plugins: [
          {
            id: 'step34-plugin',
            name: 'Step34 Plugin',
            version: '1',
            description: '',
            activate(ctx) {
              ctx.registerProvider(provider)
            },
          },
        ],
      })
      hosts.push(host)
      const owner = await host.enroll({ listener: 'unix' })
      const wsRes = await owner.addFolders({ paths: [repoDir], name: '官网宣传项目' })
      expect(wsRes.status).toBe(201)
      const { workspace } = (await wsRes.json()) as { workspace: { id: string } }
      const workspaceId = workspace.id

      const mkStdAgent = async (name: string, roleTag: string) => {
        const res = await owner.json<{ id?: string; agent?: { id: string } }>('custom-agents', {
          method: 'POST',
          body: {
            requestId: randomUUID(),
            name,
            description: name,
            harnessId: 'standard',
            model: { providerId: 'step34-provider', model: 'm1' },
            mode: 'agent',
            engineOptions: { mode: 'rule' },
            instructions: roleTag,
            skills: [],
          },
        })
        return res.id ?? res.agent!.id
      }
      const reviewerId = await mkStdAgent('专业 Reviewer', 'ROLE:REVIEWER')
      const architectId = await mkStdAgent('专业架构师', 'ROLE:ARCHITECT')
      const recommenderId = await mkStdAgent('Latch 推荐官', 'ROLE:RECOMMENDER')

      const created = await owner.json<{ room: AgentRoomDetail }>('agent-rooms', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          title: '官网与视频协同室',
          workspaceId,
          worktree: true,
          memberIds: [reviewerId, architectId, recommenderId],
          autoRelay: true,
          notifications: 'all',
          relayLimit: 6,
        },
      })
      const roomId = created.room.room.id

      await owner.json(`agent-rooms/${roomId}/messages`, {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          text: '@专业 Reviewer @专业架构师 你俩讨论出一个合适的结论，然后发给 Latch 推荐官让他开始优化官网',
        },
      })

      const finished = await waitFor(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
        const agentTurns = d.messages.filter(m => m.author.kind === 'agent' && m.status === 'completed')
        return (d.room.activeSpeakers?.length ?? 0) === 0 && agentTurns.length >= 5 ? d : undefined
      }, 25_000)

      const speakers = finished.messages
        .filter(m => m.author.kind === 'agent' && m.status === 'completed')
        .map(m => (m.author.kind === 'agent' ? m.author.agentId : ''))
      // Exact Case 2 collaboration order: Reviewer(direct) + Architect(direct) -> Reviewer(gather) -> Recommender(call) -> Reviewer(return)!
      expect(speakers).toHaveLength(5)
      expect(new Set(speakers.slice(0, 2))).toEqual(new Set([reviewerId, architectId]))
      expect(speakers.slice(2)).toEqual([reviewerId, recommenderId, reviewerId])

      // Step 4A: On `gather`, Reviewer received Architect's FULL > 1,200-char reply without truncation!
      const gatherPrompt = seenPrompts.filter(p => p.speaker === 'reviewer')[1]!.text
      expect(gatherPrompt).toContain('同批成员的完整回复：')
      expect(gatherPrompt).toContain(longArchitectTail)

      // Step 4B: On `return`, Reviewer received Recommender's uncommitted worktree diff + branch, while secret file was skipped!
      const returnPrompt = seenPrompts.filter(p => p.speaker === 'reviewer')[2]!.text
      expect(returnPrompt).toContain('上游成员工作树中的实际文件改动')
      expect(returnPrompt).toContain('两次追问立体互动线')
      expect(returnPrompt).toContain('分支 ')
      expect(returnPrompt).not.toContain(secretValue)

      // Step 3 Notifications: Only ONE `room-ready` notification emitted for the entire 5-turn collaboration chain!
      const snap = await owner.json<AppSnapshot>('snapshot')
      const roomNotifs = (snap.notifications?.items ?? []).filter(n => n.roomId === roomId)
      expect(roomNotifs).toHaveLength(1)
      expect(roomNotifs[0]?.kind).toBe('room-ready')

      // Step 3C: Mid-flight unaddressed human post holds the next automatic handoff with a system line (`triggerMessageId`) and resumes cleanly via `POST /control`!
      await owner.json(`agent-rooms/${roomId}/messages`, {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          text: '@专业 Reviewer 第二轮插话暂停验证',
        },
      })
      await waitFor(async () => (holdReviewerGate ? true : undefined))
      await owner.json(`agent-rooms/${roomId}/messages`, {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          text: '中途未点名插话测试',
        },
      })
      holdReviewerGate!()
      const heldRoom = await waitFor(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
        const sys = d.messages.find(m => m.author.kind === 'system' && m.text.includes('你刚发了新消息，还没有开始'))
        return (d.room.activeSpeakers?.length ?? 0) === 0 && sys ? { detail: d, sys } : undefined
      })
      expect(heldRoom.sys.triggerMessageId).toBeTruthy()

      const resumeRes = await owner.request(`agent-rooms/${roomId}/control`, {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          action: 'resume',
          messageId: heldRoom.sys.id,
        },
      })
      expect(resumeRes.status).toBe(200)
      const afterResume = await waitFor(async () => {
        const d = await owner.json<AgentRoomDetail>(`agent-rooms/${roomId}`)
        return (d.room.activeSpeakers?.length ?? 0) === 0
          && d.messages.some(m => m.author.kind === 'agent' && m.text.includes('第二轮微调复核完毕'))
          ? d
          : undefined
      })
      expect(afterResume.messages.at(-1)?.text).toContain('第二轮微调复核完毕')
    },
  )
})

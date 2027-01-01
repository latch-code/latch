import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type {
  AgentRoomDetail,
  AgentRoomFiles,
  AgentRoomLiveEvent,
  AgentRoomMessage,
  AgentRoomSummary,
  AppSnapshot,
  Approval,
  CustomAgentSummary,
  HarnessInfo,
  TaskSummary,
} from '@latch-code/protocol'
import {
  AGENT_ROOM_LIMITS,
  activeRoomMemberMode,
  latestRoomRound,
  matchesRoomPost,
  applyRoomLiveEvent,
  clampRoomPreviewSize,
  computerBadgeOf,
  defaultRoomResponder,
  detectMentionTrigger,
  directRemoteRoomAgentsOf,
  evictCachedRoom,
  extractReferencedSessionIds,
  filterMentionAgents,
  filterMentionDirectRemotes,
  filterMentionSessions,
  filterMentionUnavailableRemotes,
  roomRecipients,
  formatRoomTimeDivider,
  groupRoomTimeline,
  indexRoomBatchAgents,
  insertMentionToken,
  isGroupedRoomContinuation,
  isRoomGatherReply,
  lastSettledMessageId,
  mergeOptimisticRoomMessages,
  mergeRoomDelta,
  mergeRoomFiles,
  parseRoomPreviewSize,
  plainRoomQuoteExcerpt,
  prefetchAgentRoom,
  queueRoomSessionRef,
  readCachedRoom,
  reconcileRoomDetailWithSnapshot,
  ROOM_PREVIEW_DEFAULT_HEIGHT,
  ROOM_PREVIEW_DEFAULT_WIDTH,
  roomAgentsOf,
  roomHeldByHost,
  roomAgentSurfaceKind,
  roomInboxItems,
  roomMemberPermissionOptions,
  roomMessageKey,
  roomPreviewBounds,
  roomSyncKeyOf,
  sameRoomFileRead,
  shouldShowRoomTimeDivider,
  splitRoomMentions,
  subscribeRoomSessionRef,
  takeRoomSessionRef,
} from '../src/agents/rooms/roomsModel.ts'
import { planRoomFolds } from '../src/agents/rooms/roomFold.ts'
import { bindAgentDataAuthority } from '../src/agents/useAgentData.ts'
import { agentIndex } from '../src/agents/agentIndex.ts'
import { pageApi } from '../src/core/api.ts'
import { onAgentRoomLive, publishAgentRoomLive } from '../src/core/roomEvents.ts'
import { RoomAgentText, RoomPersonText } from '../src/agents/rooms/RoomMessageText.tsx'
import { buildNotificationCenter } from '../src/core/notificationCenter.ts'
import { projectGitFolderCount, worktreeProject } from '../src/composerChoice.ts'
import { batchRemovalWords, IgnoredWorktreeFiles, worktreeTierBadge } from '../src/components/RemoveWorktreeDialog.tsx'
import { filterSessions, inSpace, spaceOf } from '../src/sessions.ts'
import { needsYouIn } from '../src/core/needsYou.ts'
import { needsYouOf } from '../src/needsYouList.ts'
import { snapshot } from './collaboration-snapshot.ts'
import { fakeHostApi } from './host-api.ts'

const makeRoom = (overrides: Partial<AgentRoomSummary>): AgentRoomSummary => ({
  id: 'rm_AAAAAAAAAAAAAAAAAAAAAA',
  title: '默认房间',
  memberIds: ['general'],
  autoRelay: true,
  relayLimit: 6,
  consecutiveBotTurns: 0,
  messageCount: 1,
  revision: 1,
  createdAt: '2026-12-18T00:00:00.000Z',
  updatedAt: '2026-12-18T00:00:00.000Z',
  ...overrides,
})

describe('agent rooms web model', () => {
  it('reuses a room file index only for the same read, a single acknowledgement or a reminder change', () => {
    const prior = {
      roomId: 'one',
      revision: 4,
      updatedAt: 'same',
      messageCount: 2,
      lastId: 'reply',
      opened: false,
      ignoredCount: 0,
      refresh: 0,
    }
    const marked = { ...prior, revision: 5, opened: true }
    expect(sameRoomFileRead(prior, prior)).toBe(true)
    expect(sameRoomFileRead(prior, marked)).toBe(true)
    const ignored = { ...marked, revision: 6, ignoredCount: 1 }
    expect(sameRoomFileRead(marked, ignored)).toBe(true)
    expect(sameRoomFileRead(ignored, { ...marked, revision: 7 })).toBe(true)
    expect(sameRoomFileRead(prior, ignored)).toBe(false)
    expect(sameRoomFileRead(marked, { ...ignored, lastId: 'changed' })).toBe(false)
    for (const next of [
      { ...marked, lastId: 'different' },
      { ...marked, roomId: 'two' },
      { ...marked, refresh: 1 },
      { ...marked, revision: 6 },
      { ...marked, updatedAt: 'newer' },
      { ...marked, messageCount: 3 },
      { ...marked, opened: false },
    ])
      expect(sameRoomFileRead(prior, next)).toBe(false)
    // A later turn can change files even within the same clock tick.
    expect(sameRoomFileRead(marked, { ...marked, revision: 6 })).toBe(false)
  })

  it('keeps expanded file pages through member updates, dropping trimmed messages and stopping at gaps', () => {
    const page = (ids: string, included: string): AgentRoomFiles => ({
      sources: [],
      attachmentMessageIds: [...ids],
      attachments: [...included].map((messageId, i) => ({
        messageId,
        at: '2026-12-18T00:00:00.000Z',
        attachment: { id: messageId + i, name: 'note.txt', kind: 'text', mime: 'text/plain', size: 1, sha256: 'a'.repeat(64) },
      })),
    })
    const ids = (index: AgentRoomFiles) => index.attachments.map(row => row.messageId).join('')
    const head = page('dcba', 'ddc')
    const expanded = mergeRoomFiles(head, page('edcba', 'ba'), true)
    expect(ids(expanded)).toBe('ddcba')
    const refreshed = mergeRoomFiles(expanded, page('edcb', 'edd'), false)
    expect(ids(refreshed)).toBe('eddcb')
    expect(refreshed.nextBefore).toBeUndefined()
    const gap = mergeRoomFiles(refreshed, page('hgfedcb', 'hg'), false)
    expect(ids(gap)).toBe('hg')
    expect(gap.nextBefore).toBe('g')
    expect(ids(mergeRoomFiles(gap, page('hgfedcb', 'fe'), true))).toBe('hgfe')
  })

  it('orders unified room inbox by urgency (approval > question > limit > failed) and skips archived rooms', () => {
    const items = roomInboxItems({
      agentRooms: [
        makeRoom({
          id: 'rm_1111111111111111111111',
          title: '失败房',
          attention: { kind: 'failed', count: 1, sessionId: 's1' },
          updatedAt: '2026-12-18T10:05:00.000Z',
        }),
        makeRoom({
          id: 'rm_2222222222222222222222',
          title: '上限暂停房',
          autoRelay: false,
          pausedReason: 'relay-limit',
          updatedAt: '2026-12-18T10:04:00.000Z',
        }),
        makeRoom({
          id: 'rm_3333333333333333333333',
          title: '审批房',
          attention: { kind: 'approval', count: 2, sessionId: 's3' },
          updatedAt: '2026-12-18T10:01:00.000Z',
        }),
        makeRoom({
          id: 'rm_4444444444444444444444',
          title: '问题房',
          attention: { kind: 'question', count: 1, sessionId: 's4' },
          updatedAt: '2026-12-18T10:02:00.000Z',
        }),
        makeRoom({
          id: 'rm_5555555555555555555555',
          title: '已归档审批房',
          archived: true,
          attention: { kind: 'approval', count: 1, sessionId: 's5' },
        }),
      ],
    })
    expect(items.map(i => [i.roomTitle, i.kind])).toEqual([
      ['审批房', 'approval'],
      ['问题房', 'question'],
      ['上限暂停房', 'limit'],
      ['失败房', 'failed'],
    ])
  })

  it('names a pause in the room header only when the Host made it', () => {
    expect(roomHeldByHost({ autoRelay: true })).toBe(false)
    expect(roomHeldByHost({ autoRelay: false })).toBe(false)
    expect(roomHeldByHost({ autoRelay: false, pausedReason: 'manual' })).toBe(true)
    expect(roomHeldByHost({ autoRelay: true, pausedReason: 'error' })).toBe(true)
    expect(roomHeldByHost({ autoRelay: false, pausedReason: 'relay-limit' })).toBe(false)
  })

  it('detects @ and @# mention triggers at the caret while ignoring emails and completed words', () => {
    expect(detectMentionTrigger('请 @小满', 5)).toEqual({ kind: 'agent', query: '小满', start: 2, end: 5 })
    expect(detectMentionTrigger('参考 @#重构', 7)).toEqual({ kind: 'session', query: '重构', start: 3, end: 7 })
    expect(detectMentionTrigger('发到 user@example.com', 19)).toBeNull()
    expect(detectMentionTrigger('@小满 已经空格结束', 10)).toBeNull()
  })

  it('replaces trigger spans cleanly with trailing space and pads leading space after non-whitespace', () => {
    expect(insertMentionToken('请 @小 继续', 2, 4, '@小满')).toEqual({ text: '请 @小满  继续', caret: 6 })
    expect(insertMentionToken('请@小', 1, 3, '@小满')).toEqual({ text: '请 @小满 ', caret: 6 })
  })

  it('splits message text into inline @Agent and @#session highlight segments while skipping emails', () => {
    const makeAgent = (id: string, name: string): CustomAgentSummary => ({
      id,
      name,
      description: name,
      avatar: { kind: 'face', bracket: 'square', eyes: 'dot', hue: 'ink' },
      harnessId: 'standard',
      mode: 'agent',
      revision: 1,
      skillCount: 0,
      memoryCount: 0,
      sessionCount: 0,
      available: true,
      canAutomate: false,
    })
    const agents = [makeAgent('agt_1', '小满'), makeAgent('agt_2', '小满Pro'), makeAgent('agt_3', '老周')]
    const segs = splitRoomMentions('已审查，@小满Pro 看下 @#登录重构 顺便抄送 dev@小满.com，最后交给 @老周。', agents)
    expect(
      segs.map(s =>
        s.kind === 'text'
          ? ['text', s.text]
          : s.kind === 'agent'
            ? ['agent', s.agent.name]
            : s.kind === 'file'
              ? ['file', s.name]
              : ['session', s.label],
      ),
    ).toEqual([
      ['text', '已审查，'],
      ['agent', '小满Pro'],
      ['text', ' 看下 '],
      ['session', '登录重构'],
      ['text', ' 顺便抄送 dev@小满.com，最后交给 '],
      ['agent', '老周'],
      ['text', '。'],
    ])
  })

  it('highlights @用户 and @User as user chips while respecting agent names and word/email boundaries', () => {
    const makeAgent = (id: string, name: string): CustomAgentSummary => ({
      id,
      name,
      description: '',
      harnessId: 'standard',
      mode: 'agent',
      avatar: { kind: 'face', bracket: 'round', eyes: 'dot', hue: 'pine' },
      revision: 1,
      skillCount: 0,
      memoryCount: 0,
      sessionCount: 0,
      available: true,
      canAutomate: false,
    })
    const agents = [makeAgent('agt_u', '用户助手')]
    const segs = splitRoomMentions(
      '@用户 你好呀！抄送 @用户助手，英文 @User. 跳过 @username @user_1 @user-api @user.name 和 a@用户.com',
      agents,
    )
    expect(
      segs.map(s =>
        s.kind === 'text'
          ? ['text', s.text]
          : s.kind === 'agent'
            ? ['agent', s.agent.name]
            : s.kind === 'user'
              ? ['user', s.label, s.raw]
              : [s.kind, s.raw],
      ),
    ).toEqual([
      ['user', '用户', '@用户'],
      ['text', ' 你好呀！抄送 '],
      ['agent', '用户助手'],
      ['text', '，英文 '],
      ['user', 'User', '@User'],
      ['text', '. 跳过 @username @user_1 @user-api @user.name 和 a@用户.com'],
    ])
  })

  it('filters local agents with in-room members prioritized and remote work computers excluded', () => {
    const makeAgent = (
      overrides: Partial<CustomAgentSummary> & Pick<CustomAgentSummary, 'id' | 'name' | 'description'>,
    ): CustomAgentSummary => ({
      avatar: { kind: 'face', bracket: 'square', eyes: 'dot', hue: 'ink' },
      harnessId: 'standard',
      mode: 'agent',
      revision: 1,
      skillCount: 0,
      memoryCount: 0,
      sessionCount: 0,
      available: true,
      canAutomate: false,
      ...overrides,
    })
    const agents: CustomAgentSummary[] = [
      makeAgent({
        id: 'agt_remote',
        name: '远端助手',
        description: '远程电脑',
        workComputer: { hostId: 'h1', agentId: 'x' },
      }),
      makeAgent({
        id: 'agt_outside',
        name: '前端专家',
        description: 'React 样式',
      }),
      makeAgent({
        id: 'agt_member',
        name: '后端架构',
        description: 'React 后端联调',
      }),
    ]
    const out = filterMentionAgents('react', agents, new Set(['agt_member']))
    expect(out.map(item => [item.agent.id, item.inRoom])).toEqual([
      ['agt_member', true],
      ['agt_outside', false],
    ])
  })

  it('filters active non-archived sessions by title or worktree branch', () => {
    const tasks: TaskSummary[] = [
      {
        id: 'task_1',
        title: '登录页重构',
        status: 'idle',
        harnessId: 'standard',
        updatedAt: '2026-12-18T09:00:00.000Z',
        worktree: { branch: 'feat/login-ui' },
      } as TaskSummary,
      {
        id: 'task_2',
        title: '已归档登录',
        status: 'idle',
        archived: true,
        harnessId: 'standard',
        updatedAt: '2026-12-18T10:00:00.000Z',
      } as TaskSummary,
    ]
    expect(filterMentionSessions('login', tasks).map(t => t.id)).toEqual(['task_1'])
  })

  it('merges incremental delta updates while preserving identity of untouched messages', () => {
    const msg1 = {
      id: 'rmsg_1111111111111111',
      at: '2026-12-18T10:00:00.000Z',
      author: { kind: 'person' as const, deviceId: 'dev_1' },
      text: '第一条',
    }
    const msg2Running = {
      id: 'rmsg_2222222222222222',
      at: '2026-12-18T10:00:01.000Z',
      author: { kind: 'agent' as const, agentId: 'agt_1', harnessId: 'standard', sessionId: 's1' },
      text: '部分内容',
      status: 'running' as const,
      liveActivity: '正在执行 read_file',
    }
    const prev: AgentRoomDetail = {
      room: makeRoom({ revision: 2 }),
      members: [{ agentId: 'agt_1', addedAt: '2026-12-18T00:00:00.000Z', sessionId: 's1' }],
      messages: [msg1, msg2Running],
    }
    const delta: AgentRoomDetail = {
      room: makeRoom({ revision: 3 }),
      members: prev.members,
      delta: true,
      messages: [
        { ...msg2Running, text: '完整回复内容', status: 'completed', toolCount: 2, liveActivity: undefined },
        {
          id: 'rmsg_3333333333333333',
          at: '2026-12-18T10:00:02.000Z',
          author: { kind: 'agent', agentId: 'agt_2', harnessId: 'standard', sessionId: 's2' },
          text: '',
          status: 'running',
        },
      ],
    }
    const merged = mergeRoomDelta(prev, delta)
    expect(merged.messages).toHaveLength(3)
    expect(merged.messages[0]).toBe(msg1)
    expect(merged.messages[1]?.text).toBe('完整回复内容')
    expect(merged.messages[1]?.toolCount).toBe(2)
    expect(merged.messages[2]?.id).toBe('rmsg_3333333333333333')
  })

  it('replaces ignored question IDs on another device’s delta even when the transcript did not change', () => {
    const prior: AgentRoomDetail = { room: makeRoom({}), members: [], messages: [] }
    const ignored: AgentRoomDetail = {
      ...prior,
      room: makeRoom({ revision: 2 }),
      ignoredQuestionIds: ['older'],
      delta: true,
    }
    const hidden = mergeRoomDelta(prior, ignored)
    expect(hidden.ignoredQuestionIds).toEqual(['older'])
    expect(hidden.messages).toBe(prior.messages)
    const restored = mergeRoomDelta(hidden, { ...prior, room: makeRoom({ revision: 3 }), delta: true })
    expect(restored.ignoredQuestionIds).toBeUndefined()
    expect(mergeRoomDelta(restored, ignored)).toBe(restored)
    const changed = mergeRoomDelta(restored, {
      ...ignored,
      room: makeRoom({ revision: 4 }),
      messages: [{ id: 'new', author: { kind: 'system' }, at: prior.room.updatedAt, text: 'ready' }],
    })
    expect(changed.ignoredQuestionIds).toEqual(['older'])
    expect(changed.messages.at(-1)?.id).toBe('new')
  })

  it('retires an ignored question along with its ID at the history limit', () => {
    const question: AgentRoomMessage = {
      id: 'old',
      author: { kind: 'agent', agentId: 'a', harnessId: 'standard', sessionId: 's' },
      at: makeRoom({}).updatedAt,
      status: 'completed',
      text: 'Next?',
      asksPerson: true,
    }
    const messages = Array.from({ length: AGENT_ROOM_LIMITS.messages }, (_, i) => ({ ...question, id: String(i) }))
    const prior: AgentRoomDetail = {
      room: makeRoom({ messageCount: messages.length }),
      members: [],
      messages: [question, ...messages.slice(0, -1)],
      ignoredQuestionIds: ['old'],
    }
    for (const delta of [true, undefined] as const) {
      const merged = mergeRoomDelta(prior, {
        room: makeRoom({ revision: 2, messageCount: messages.length }),
        members: [],
        messages: messages.slice(delta ? -1 : -2),
        delta,
      })
      expect(merged.ignoredQuestionIds).toBeUndefined()
      expect(merged.messages).toEqual(messages)
    }
  })

  it('resolves sticky default responder and splits inline @root:path file tokens', () => {
    const makeAgent = (id: string, name: string): CustomAgentSummary => ({
      id,
      name,
      description: name,
      avatar: { kind: 'face', bracket: 'round', eyes: 'dot', hue: 'pine' },
      harnessId: 'standard',
      mode: 'agent',
      revision: 1,
      skillCount: 0,
      memoryCount: 0,
      sessionCount: 0,
      available: true,
      canAutomate: false,
    })
    const agents = [makeAgent('agt_1', '小满'), makeAgent('agt_2', '老周')]
    const detail: Pick<AgentRoomDetail, 'members' | 'messages'> & { room: Pick<AgentRoomSummary, 'replies'> } = {
      room: {},
      members: [
        { agentId: 'agt_1', addedAt: '2026-12-18T00:00:00.000Z' },
        { agentId: 'agt_2', addedAt: '2026-12-18T00:00:00.000Z' },
      ],
      messages: [
        {
          id: 'rmsg_aaaaaaaaaaaaaaaa',
          at: '2026-12-18T00:01:00.000Z',
          author: { kind: 'agent', agentId: 'agt_2', harnessId: 'standard', sessionId: 's2' },
          text: '已审完',
        },
      ],
    }
    // Who spoke last does not matter: the room's rule decides, and its first member when it names no one.
    expect(defaultRoomResponder(detail, agents)?.id).toBe('agt_1')
    expect(defaultRoomResponder({ ...detail, room: { replies: { mode: 'one', agentId: 'agt_2' } } }, agents)?.id).toBe('agt_2')
    expect(defaultRoomResponder({ ...detail, room: { replies: { mode: 'mentions' } } }, agents)?.id).toBe('agt_1')

    const segs = splitRoomMentions('@小满 请看 @w1:src/auth.ts 文件', agents, [{ root: 'w1', path: 'src/auth.ts' }])
    expect(segs.map(s => s.kind)).toEqual(['agent', 'text', 'file', 'text'])
    expect(segs[2]?.kind === 'file' ? segs[2].name : '').toBe('auth.ts')
  })

  it('isolates roomOf backing sessions from sidebars, filters, mention search, and completion notifications while routing live approvals to the room', () => {
    const roomId = 'rm_AAAAAAAAAAAAAAAAAAAAAA'
    const codeTask = {
      id: 'code_1',
      title: 'Tailscale 调研',
      status: 'idle',
      runOutcome: 'completed',
      harnessId: 'standard',
      updatedAt: '2026-12-18T10:00:00.000Z',
    } as TaskSummary
    const roomCompleted = {
      id: 'room_s1',
      title: '专业 Reviewer · 文档助手',
      status: 'idle',
      runOutcome: 'completed',
      harnessId: 'standard',
      roomOf: { roomId, agentId: 'agt_doc' },
      updatedAt: '2026-12-18T10:01:00.000Z',
    } as TaskSummary
    const roomFailed = {
      id: 'room_s2',
      title: '专业 Reviewer · 专业 Reviewer',
      status: 'failed',
      runOutcome: 'failed',
      harnessId: 'codex',
      roomOf: { roomId, agentId: 'agt_rev' },
      board: { group: 'attention', reason: 'failed' },
      updatedAt: '2026-12-18T10:02:00.000Z',
    } as TaskSummary
    const roomApproval = {
      id: 'room_s3',
      title: '专业 Reviewer · 专业 Reviewer',
      status: 'waiting-approval',
      harnessId: 'codex',
      roomOf: { roomId, agentId: 'agt_rev' },
      board: { group: 'attention', reason: 'approval' },
      updatedAt: '2026-12-18T10:03:00.000Z',
    } as TaskSummary
    const approval: Approval = {
      id: 'apr_1',
      sessionId: 'room_s3',
      toolName: 'exec',
      risk: 'R2',
      advisory: true,
      requestedAt: '2026-12-18T10:03:00.000Z',
    } as Approval

    const tasks = [codeTask, roomCompleted, roomFailed, roomApproval]
    expect(spaceOf(roomCompleted)).toBe('agents')
    expect(inSpace(tasks, 'code').map(t => t.id)).toEqual(['code_1'])
    expect(inSpace(tasks, 'agents')).toEqual([])
    expect(filterSessions(tasks, 'all', '', 'code').map(t => t.id)).toEqual(['code_1'])
    expect(filterMentionSessions('', tasks).map(t => t.id)).toEqual(['code_1'])

    // Nothing of a room is a matter of Code, and only the live approval (not roomFailed) is one of its room.
    const rooms = [{ id: roomId, title: '专业 Reviewer', memberIds: ['agt_rev'], updatedAt: '2026-12-18T10:03:00.000Z' }]
    const waits = needsYouOf([], snapshot(tasks, { approvals: [approval], agentRooms: rooms as AgentRoomSummary[] }))
    expect(needsYouIn(waits, { space: 'code' })).toEqual([])
    expect(needsYouIn(waits, { space: 'agents' }).map(item => [item.kind, item.sessions])).toEqual([['room', ['room_s3']]])

    // Notification Center ignores room completions & failures and routes live approvals directly to the room title/roomId!
    const center = buildNotificationCenter(
      {
        tasks,
        approvals: [approval],
        notifications: {
          sequence: 2,
          activeIds: ['rdy:room_s1:1', 'err:room_s2:1'],
          items: [
            {
              seq: 1,
              eventId: 'rdy:room_s1:1',
              category: 'ready',
              kind: 'completed',
              at: '2026-12-18T10:01:00.000Z',
              active: true,
              sessionId: 'room_s1',
              sessionTitle: '专业 Reviewer · 文档助手',
            },
            {
              seq: 2,
              eventId: 'err:room_s2:1',
              category: 'problem',
              kind: 'failed',
              at: '2026-12-18T10:02:00.000Z',
              active: true,
              sessionId: 'room_s2',
              sessionTitle: '专业 Reviewer · 专业 Reviewer',
            },
          ],
        },
        customAgents: [{ id: 'agt_rev', name: '专业 Reviewer' } as CustomAgentSummary],
        agentRooms: [makeRoom({ id: roomId, title: '专业 Reviewer' })],
      },
      { ledger: { readIds: [], dismissedIds: [] }, isSessionUnread: task => task.id !== 'code_1' },
    )
    expect(center.readyUnreadCount).toBe(0)
    expect(center.problemCount).toBe(0)
    expect(center.decisionCount).toBe(1)
    expect(center.entries).toHaveLength(1)
    expect(center.entries[0]?.roomId).toBe(roomId)
    expect(center.entries[0]?.sessionTitle).toBe('专业 Reviewer')
    expect(center.entries[0]?.agentName).toBe('专业 Reviewer')
  })

  it('resolves member permission options gated by device scopes and active mode precedence', () => {
    const codexHarness = {
      id: 'codex',
      capabilities: { models: { owner: 'harness' }, display: { label: 'Codex' } },
      permission: {
        startMode: 'read-only',
        modes: ['read-only', 'workspace-write', 'agent', 'agent-full-access'],
        modeTiers: {
          'read-only': { tier: 'ask', name: 'Read Only', line: '先问你' },
          'workspace-write': { tier: 'rule', name: 'Workspace Write', line: '工作区内直接做' },
          agent: { tier: 'model', name: 'Auto Review', line: '模型判断' },
          'agent-full-access': { tier: 'never', name: 'Full Access', line: '不再询问' },
        },
      },
    } as unknown as HarnessInfo

    const narrow = roomMemberPermissionOptions(codexHarness, new Set(['view', 'run']))
    expect(narrow.map(o => [o.value, o.allowed])).toEqual([
      ['read-only', true],
      ['workspace-write', false],
      ['agent', false],
      ['agent-full-access', false],
    ])
    const full = roomMemberPermissionOptions(codexHarness, new Set(['view', 'run', 'approve:standard', 'approve:elevated']))
    expect(full.every(o => o.allowed)).toBe(true)

    const agent = { harnessId: 'codex', engineOptions: { '~mode': 'agent' } }
    expect(activeRoomMemberMode({}, agent, codexHarness)).toEqual({ value: 'agent', label: 'Auto Review' })
    expect(activeRoomMemberMode({ modeOverride: 'agent-full-access' }, agent, codexHarness)).toEqual({
      value: 'agent-full-access',
      label: 'Full Access',
    })
  })

  it('supports SSH/remote agents in room listings, badges, parallel timeline grouping, and out-of-order delta cursors', () => {
    const hostSsh = 's'.repeat(52)
    const hostHttps = 'h'.repeat(52)
    const localA = { id: 'agt_local', name: '本地前端', description: 'Web UI', harnessId: 'standard' } as CustomAgentSummary
    const sshB = {
      id: 'agt_ssh',
      name: 'SSH后端',
      description: 'Linux SSH',
      harnessId: 'standard',
      workComputer: { hostId: hostSsh, agentId: 'agt_remote_1' },
    } as CustomAgentSummary

    const listed = roomAgentsOf({ customAgents: [sshB, localA] })
    expect(listed.map(a => a.id)).toEqual(['agt_local', 'agt_ssh'])
    expect(filterMentionAgents('ssh', listed, new Set()).map(c => c.agent.id)).toEqual(['agt_ssh'])

    const computers = [
      { hostId: hostSsh, local: false, name: 'gpu-dev-01', sshTarget: 'dev@gpu-dev-01', state: 'online' as const },
      { hostId: hostHttps, local: false, name: 'mac-studio', state: 'offline' as const },
    ]
    expect(computerBadgeOf(hostSsh, computers)).toMatchObject({ label: 'SSH · gpu-dev-01', ssh: true, online: true, paired: true })
    expect(computerBadgeOf(hostHttps, computers)).toMatchObject({ label: 'mac-studio', ssh: false, online: false, paired: true })
    expect(computerBadgeOf('u'.repeat(52), computers)).toMatchObject({ paired: false, online: false })

    const mPerson: AgentRoomMessage = {
      id: 'rmsg_0000000000000001',
      at: '2026-12-18T10:00:00.000Z',
      author: { kind: 'person', deviceId: 'd1' },
      text: '@本地前端 @SSH后端 联调',
    }
    const mRemoteRunning: AgentRoomMessage = {
      id: 'rmsg_0000000000000002',
      at: '2026-12-18T10:00:01.000Z',
      author: { kind: 'agent', agentId: 'agt_ssh', agentName: 'SSH后端', harnessId: 'remote', sessionId: '' },
      text: '',
      status: 'running',
      dispatchGroupId: 'rdg_group_123456',
      remote: { customAgentId: 'agt_ssh', hostId: hostSsh, agentId: 'agt_remote_1', status: 'running', revision: 2 },
    }
    const mLocalDone: AgentRoomMessage = {
      id: 'rmsg_0000000000000003',
      at: '2026-12-18T10:00:02.000Z',
      author: { kind: 'agent', agentId: 'agt_local', agentName: '本地前端', harnessId: 'standard', sessionId: 's1' },
      text: '已完成前端适配',
      status: 'completed',
      dispatchGroupId: 'rdg_group_123456',
      delivery: { branch: 'feat/sync', files: 2, add: 30, del: 4, paths: ['src/a.ts', 'src/b.ts'] },
    }
    expect(lastSettledMessageId([mPerson, mRemoteRunning, mLocalDone])).toBe('rmsg_0000000000000001')

    const blocks = groupRoomTimeline([mPerson, mRemoteRunning, mLocalDone])
    expect(blocks.map(b => b.kind)).toEqual(['message', 'dispatch', 'message'])
    expect(blocks[1]?.kind === 'dispatch' ? blocks[1].messages.map(x => x.message.id) : []).toEqual([
      'rmsg_0000000000000002',
      'rmsg_0000000000000003',
    ])

    const room = makeRoom({ id: 'rm_1' })
    const prev = { room, members: [], messages: [mPerson, mRemoteRunning, mLocalDone] }
    const updatedRemote: AgentRoomMessage = {
      ...mRemoteRunning,
      status: 'completed',
      remote: { ...mRemoteRunning.remote!, status: 'completed', revision: 3, sessionId: 'rs_1', messageId: 'rm_rep_1' },
    }
    const merged = mergeRoomDelta(prev, { room, members: [], messages: [updatedRemote], delta: true })
    expect(merged.messages[0]).toBe(mPerson)
    expect(merged.messages[2]).toBe(mLocalDone)
    expect(merged.messages[1]?.remote?.status).toBe('completed')

    // Synced remote reply renders inline beneath a multi-agent dispatch card, and replaces a 1-row card cleanly when solo.
    const syncedRemote: AgentRoomMessage = {
      ...updatedRemote,
      text: 'Linux 端回归已通过，未发现回归项。',
    }
    const multiWithSync = groupRoomTimeline([mPerson, syncedRemote, mLocalDone])
    expect(multiWithSync.map(b => b.kind)).toEqual(['message', 'dispatch', 'message', 'message'])
    expect(multiWithSync[2]?.kind === 'message' ? multiWithSync[2].message.id : '').toBe(syncedRemote.id)

    const soloSynced = groupRoomTimeline([mPerson, syncedRemote])
    expect(soloSynced.map(b => b.kind)).toEqual(['message', 'message'])
    expect(soloSynced[1]?.kind === 'message' ? soloSynced[1].message.id : '').toBe(syncedRemote.id)

    // Solo running/prepared remote turn also renders inline directly in the chat stream (never a "Parallel run · 1 task" box).
    const soloRunning = groupRoomTimeline([mPerson, mRemoteRunning])
    expect(soloRunning.map(b => b.kind)).toEqual(['message', 'message'])
    expect(soloRunning[1]?.kind === 'message' ? soloRunning[1].message.id : '').toBe(mRemoteRunning.id)
  })

  it('finds unbound deliverable devbox/SSH agents in @ autocomplete by name or computer name and resolves mentions for auto-invite', () => {
    const devboxHost = 'd'.repeat(52)
    const computers = [{ hostId: devboxHost, local: false, name: 'devbox', sshTarget: 'user@devbox', state: 'online' as const }]
    const mk = (id: string, name: string, extra?: Partial<CustomAgentSummary>): CustomAgentSummary => ({
      id,
      name,
      description: 'local',
      avatar: { kind: 'face', bracket: 'round', eyes: 'dot', hue: 'pine' },
      harnessId: 'standard',
      mode: 'agent',
      revision: 1,
      skillCount: 0,
      memoryCount: 0,
      sessionCount: 0,
      available: true,
      canAutomate: false,
      ...extra,
    })
    const locals = Array.from({ length: 9 }, (_, i) => mk(`agt_local_${i}`, `本地${i}`))
    const boundRemote = mk('agt_bound_remote', '已绑助手', {
      description: '',
      workComputer: { hostId: devboxHost, agentId: 'agt_00000000-0000-4000-8000-000000000001' },
    })
    // Typing `@` with 9 local agents must NOT clip bound remote agents, and `@devbox` matches by computer name.
    const allOpen = filterMentionAgents('', [...locals, boundRemote], new Set(), computers)
    expect(allOpen.some(item => item.agent.id === boundRemote.id)).toBe(true)
    expect(filterMentionAgents('devbox', [...locals, boundRemote], new Set(), computers).map(item => item.agent.id)).toEqual([
      boundRemote.id,
    ])

    const directRemotes = [
      {
        key: `remote:${devboxHost}:agt_00000000-0000-4000-8000-000000000002`,
        hostId: devboxHost,
        computerName: 'devbox',
        ssh: true,
        agent: { id: 'agt_00000000-0000-4000-8000-000000000002', name: 'devbox 小助手', status: 'idle' as const, available: true },
        deliverable: true,
      },
      {
        key: `remote:${devboxHost}:general`,
        hostId: devboxHost,
        computerName: 'devbox',
        ssh: true,
        agent: { id: 'general', name: '通用', status: 'idle' as const, available: true },
        deliverable: false,
        reason: '只能向远端的自建 Agent 投递',
      },
    ]
    expect(filterMentionDirectRemotes('devbox', directRemotes).map(item => item.agent.name)).toEqual(['devbox 小助手'])
    expect(filterMentionDirectRemotes('小助手', directRemotes).map(item => item.agent.name)).toEqual(['devbox 小助手'])
    expect(filterMentionDirectRemotes('', directRemotes)).toHaveLength(1)

    // Resolves direct remotes mentioned directly by text or picked from popover.
    const foundByText = roomRecipients('@devbox 小助手 你好呀', directRemotes, new Map(), locals).directs
    expect(foundByText.map(item => item.agent.id)).toEqual(['agt_00000000-0000-4000-8000-000000000002'])
    expect(roomRecipients('普通消息没有提及', directRemotes, new Map(), locals).directs).toEqual([])
    expect(roomRecipients('示例 `@devbox 小助手`', directRemotes, new Map(), locals).directs).toEqual([])
    const key = directRemotes[0]!.key
    const name = 'devbox 小助手'
    const twins = [
      { id: 'localOne', name },
      { id: 'localTwo', name },
    ]
    const choose = (id: string) => roomRecipients('@' + name + ' 你好', directRemotes, new Map([[name, id]]), twins)
    expect(roomRecipients('@' + name + ' 确认', directRemotes, new Map(), twins)).toMatchObject({
      ambiguous: name,
      targets: [],
      directs: [],
    })
    expect(choose('localTwo')).toMatchObject({ targets: ['localTwo'], pinned: true, directs: [] })
    expect(choose(key)).toMatchObject({ targets: [key], pinned: true, directs: [{ key }] })
    expect(choose('gone')).toMatchObject({ unknown: 'devbox', targets: [], directs: [] })

    // Keeps `@` trigger open across spaces when typing multi-word devbox agent names (`@devbox 小`), while closing on unrelated prose.
    expect(detectMentionTrigger('@devbox 小', 9, ['devbox 小助手', '本地0'])).toEqual({
      kind: 'agent',
      query: 'devbox 小',
      start: 0,
      end: 9,
    })
    expect(detectMentionTrigger('@devbox 你好', 10, ['devbox 小助手', '本地0'])).toBeNull()

    // Temporarily connecting/offline devbox computers still surface their cached custom agents as unavailable rows (excluding `general`).
    const connectingRemotes = directRemoteRoomAgentsOf({ customAgents: [] }, [
      {
        hostId: devboxHost,
        local: false,
        name: 'devbox',
        sshTarget: 'user@devbox',
        state: 'connecting',
        canRun: true,
        canDeliverAgent: true,
        agents: [
          { id: 'agt_00000000-0000-4000-8000-000000000002', name: 'devbox 小助手', status: 'idle', available: true },
          { id: 'general', name: '通用', status: 'idle', available: true },
        ],
      },
    ])
    expect(filterMentionDirectRemotes('', connectingRemotes)).toHaveLength(0)
    expect(filterMentionUnavailableRemotes('devbox', connectingRemotes)).toMatchObject([
      { agent: { name: 'devbox 小助手' }, deliverable: false, reason: '正在连接其他电脑…' },
    ])
  })

  it('renders room person links, fenced code, inline span mention chips, and message-content markdown aligned with Code sessions', () => {
    const reviewer: CustomAgentSummary = {
      id: 'agt_rev',
      name: '专业 Reviewer',
      description: 'Review',
      avatar: { kind: 'face', bracket: 'round', eyes: 'dot', hue: 'pine' },
      harnessId: 'standard',
      mode: 'agent',
      revision: 1,
      skillCount: 0,
      memoryCount: 0,
      sessionCount: 0,
      available: true,
      canAutomate: false,
    }
    const personHtml = renderToStaticMarkup(
      createElement(RoomPersonText, {
        text: '@专业 Reviewer 看下 https://example.com/change/4784666、色值 `#6b9bfa`、编号 `#3597` 和 @w1:src/app.ts\n```ts\nconst ok = true\n```',
        agents: [reviewer],
        fileRefs: [{ root: 'w1', path: 'src/app.ts' }],
        onMentionClick: () => {},
      }),
    )
    expect(personHtml).toContain('<a href="https://example.com/change/4784666" target="_blank" rel="noopener noreferrer">')
    expect(personHtml.match(/class="message-color-swatch"/gu)).toHaveLength(1)
    expect(personHtml).toContain('<code class="user-inline-code">#3597</code>')
    expect(personHtml).toContain('<pre class="user-code"><code>const ok = true</code></pre>')
    // Interactive mention chips stay inline <span> elements so browser drag-copy never inserts \n\n breaks.
    expect(personHtml).toContain('<span role="button" tabindex="0" class="agent-room-mention-chip" data-interactive=""')
    expect(personHtml).not.toContain('<button')
    expect(personHtml).toContain('<span class="prompt-chip-token" aria-hidden="true">@专业 Reviewer</span>')
    expect(personHtml).toContain('<span class="prompt-chip-token">@w1:src/app.ts</span>')

    const agentHtml = renderToStaticMarkup(
      createElement(RoomAgentText, {
        roomId: 'r1',
        messageId: 'm1',
        messageAt: '2026-12-01T00:00:00.000Z',
        text: '请 @专业 Reviewer 查看 [文档](https://example.com/doc) 与 [忽略](javascript:alert(1))',
        agents: [reviewer],
        onMentionClick: () => {},
      }),
    )
    expect(agentHtml).toContain('<div class="message-content">')
    expect(agentHtml).not.toContain('class="md"')
    expect(agentHtml).toContain('<a href="https://example.com/doc" target="_blank" rel="noopener noreferrer">文档</a>')
    expect(agentHtml).not.toContain('javascript:')
    expect(agentHtml).toContain('<span class="prompt-chip-token" aria-hidden="true">@专业 Reviewer</span>')
  })

  it('supports bare # and @# Code session triggers, prioritized ranking, session ref extraction, and 1-shot room handoff', () => {
    expect(detectMentionTrigger('帮我看下 #auth', '帮我看下 #auth'.length)).toEqual({
      kind: 'session',
      query: 'auth',
      start: 5,
      end: 10,
    })
    expect(detectMentionTrigger('@#fix', 5)).toEqual({ kind: 'session', query: 'fix', start: 0, end: 5 })
    expect(detectMentionTrigger('color#fff', 9)).toBeNull()
    expect(detectMentionTrigger('https://example.com#top', 23)).toBeNull()

    const makeTask = (id: string, overrides: Partial<TaskSummary>): TaskSummary =>
      ({
        id,
        title: id,
        status: 'idle',
        harnessId: 'standard',
        updatedAt: '2026-12-18T10:00:00.000Z',
        ...overrides,
      }) as TaskSummary
    const tasks = [
      makeTask('other_idle', { workspaceId: 'ws_other', updatedAt: '2026-12-18T12:00:00.000Z' }),
      makeTask('same_running', { workspaceId: 'ws_latch', status: 'running', updatedAt: '2026-12-18T11:00:00.000Z' }),
      makeTask('same_waiting', { workspaceId: 'ws_latch', status: 'waiting-approval', updatedAt: '2026-12-18T09:00:00.000Z' }),
      makeTask('personal_hidden', { workspaceId: 'ws_latch', personal: { assistantId: 'a1' }, updatedAt: '2026-12-18T13:00:00.000Z' }),
      makeTask('room_hidden', { workspaceId: 'ws_latch', roomOf: { roomId: 'rm_1', agentId: 'a1' } }),
    ]
    const ranked = filterMentionSessions('', tasks, 'ws_latch')
    expect(ranked.map(t => t.id)).toEqual(['same_waiting', 'same_running', 'other_idle'])
    const byBranch = filterMentionSessions(
      'feat/cache',
      [...tasks, makeTask('direct_branch', { branch: 'feat/cache-layer', workspaceId: 'ws_latch' })],
      'ws_latch',
    )
    expect(byBranch.map(t => t.id)).toEqual(['direct_branch'])

    const map = new Map(tasks.map(t => [t.id, t]))
    expect(extractReferencedSessionIds('参考 [code-session:same_running] 与 @#missing_id', map, ['same_waiting'])).toEqual([
      'same_waiting',
      'same_running',
    ])

    expect(extractReferencedSessionIds('[code-session:room_hidden] @#personal_hidden', map, ['room_hidden'])).toEqual([])
    const labels = new Map([['same_running', 'Auth Fix']])
    const resolvedSegs = splitRoomMentions('已核查 [code-session:same_running] 的改动', [], [], labels)
    expect(resolvedSegs).toEqual([
      { kind: 'text', text: '已核查 ' },
      { kind: 'session', label: 'Auth Fix', raw: '[code-session:same_running]', sessionId: 'same_running' },
      { kind: 'text', text: ' 的改动' },
    ])

    let notified = 0
    const unsub = subscribeRoomSessionRef('rm_test', () => {
      notified += 1
    })
    queueRoomSessionRef('rm_test', { id: 'same_running', title: 'Auth Fix' })
    expect(notified).toBe(1)
    expect(takeRoomSessionRef('rm_test')).toEqual({ id: 'same_running', title: 'Auth Fix' })
    expect(takeRoomSessionRef('rm_test')).toBeUndefined()
    unsub()
  })

  it('deduplicates optimistic person messages inline, keeps stable React keys across confirmation, and reuses untouched rows on full POST replies', () => {
    const reqId = 'req_send_smooth_1'
    const optimistic: AgentRoomMessage = {
      id: `pending_${reqId}`,
      at: '2026-12-19T04:30:00.000Z',
      author: { kind: 'person', deviceId: 'dev_1' },
      letter: 'chat',
      text: '@文档助手 你好呀',
      status: 'sending',
      requestId: reqId,
    }
    const confirmed: AgentRoomMessage = {
      id: 'rmsg_confirmed_1',
      at: '2026-12-19T04:30:00.050Z',
      author: { kind: 'person', deviceId: 'dev_1' },
      letter: 'chat',
      text: '@文档助手 你好呀',
      requestId: reqId,
    }
    const earlier: AgentRoomMessage = {
      id: 'rmsg_old_1',
      at: '2026-12-19T04:00:00.000Z',
      author: { kind: 'person', deviceId: 'dev_1' },
      letter: 'chat',
      text: '更早的一条消息',
    }

    // Same React key before and after Host confirmation so the DOM bubble never unmounts/remounts.
    expect(roomMessageKey(optimistic)).toBe(`req:dev_1:${reqId}`)
    expect(roomMessageKey(confirmed)).toBe(`req:dev_1:${reqId}`)

    const another = { ...confirmed, author: { kind: 'person' as const, deviceId: 'dev_2' } }
    expect(roomMessageKey(another)).not.toBe(roomMessageKey(confirmed))
    expect(mergeOptimisticRoomMessages([another], optimistic)).toEqual([another, optimistic])

    // Before server message arrives -> optimistic bubble appends cleanly.
    expect(mergeOptimisticRoomMessages([earlier], optimistic)).toEqual([earlier, optimistic])
    // The instant SSE delivers the confirmed message -> optimistic duplicate is suppressed in the exact same render.
    const deduped = mergeOptimisticRoomMessages([earlier, confirmed], optimistic)
    expect(deduped).toHaveLength(2)
    expect(deduped[1]).toBe(confirmed)

    // Full (non-delta) room payload returned by POST /messages preserves object identity for untouched earlier messages.
    const prevDetail: AgentRoomDetail = {
      room: makeRoom({ revision: 1 }),
      members: [],
      messages: [earlier],
    }
    const fullReply: AgentRoomDetail = {
      room: makeRoom({ revision: 2 }),
      members: [],
      messages: [{ ...earlier }, confirmed],
    }
    const merged = mergeRoomDelta(prevDetail, fullReply)
    expect(merged.messages).toHaveLength(2)
    expect(merged.messages[0]).toBe(earlier)
    expect(merged.messages[1]).toBe(confirmed)
  })

  it('caches prefetched room details per device, skips duplicate fetches at matching syncKey, and isolates across devices', async () => {
    evictCachedRoom(pageApi)
    const room = makeRoom({ id: 'rm_cache_test', revision: 4, liveRevision: 2 })
    const detail: AgentRoomDetail = {
      room,
      members: [],
      messages: [
        {
          id: 'rmsg_cached_1',
          at: '2026-12-21T03:00:00.000Z',
          author: { kind: 'person', deviceId: 'dev_a' },
          letter: 'chat',
          text: '最新一条消息',
        },
      ],
    }
    const fetchMock = vi.fn().mockImplementation(() =>
      Promise.resolve(
        new Response(JSON.stringify(detail), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    )
    const origFetch = globalThis.fetch
    globalThis.fetch = fetchMock as typeof fetch
    try {
      prefetchAgentRoom(pageApi, 'dev_a', room.id, room)
      await vi.waitFor(() => {
        expect(readCachedRoom(pageApi, 'dev_a', room.id)?.detail.messages[0]?.id).toBe('rmsg_cached_1')
      })
      expect(readCachedRoom(pageApi, 'dev_a', room.id)?.syncKey).toBe(roomSyncKeyOf(room.id, room))
      expect(fetchMock).toHaveBeenCalledTimes(1)

      // Calling prefetch again with the exact same revision/liveRevision performs 0 network requests.
      prefetchAgentRoom(pageApi, 'dev_a', room.id, room)
      await Promise.resolve()
      expect(fetchMock).toHaveBeenCalledTimes(1)

      // Another computer's room under the same ID is not this one.
      expect(readCachedRoom(fakeHostApi('b'.repeat(52)), 'dev_a', room.id)).toBeUndefined()
      expect(readCachedRoom(pageApi, 'dev_a', room.id)).toBeDefined()

      // Switching device scope immediately clears the previous device's cached room messages.
      expect(readCachedRoom(pageApi, 'dev_b', room.id)).toBeUndefined()

      // Switching Host authority/dataScope also evicts room cache via the registered agent-data cache cleaner.
      prefetchAgentRoom(pageApi, 'dev_a', room.id, room)
      await vi.waitFor(() => {
        expect(readCachedRoom(pageApi, 'dev_a', room.id)).toBeDefined()
      })
      bindAgentDataAuthority('inst_new|dev_a|work|view')
      expect(readCachedRoom(pageApi, 'dev_a', room.id)).toBeUndefined()
    } finally {
      globalThis.fetch = origFetch
      evictCachedRoom(pageApi)
    }
  })

  it('rejects stale out-of-order room deltas, preserves loaded older messages across capped replies, reconciles deleted members, and matches remote mentions', () => {
    const oldMsg: AgentRoomMessage = {
      id: 'rmsg_old_page_1',
      at: '2026-12-20T09:00:00.000Z',
      author: { kind: 'person', deviceId: 'dev_1' },
      text: '更早一页的消息',
    }
    const midMsg: AgentRoomMessage = {
      id: 'rmsg_mid_page_2',
      at: '2026-12-20T10:00:00.000Z',
      author: { kind: 'person', deviceId: 'dev_1' },
      text: '第二页消息',
    }
    const newMsg: AgentRoomMessage = {
      id: 'rmsg_new_page_3',
      at: '2026-12-20T11:00:00.000Z',
      author: { kind: 'person', deviceId: 'dev_1' },
      text: '最新消息',
    }

    const prev: AgentRoomDetail = {
      room: makeRoom({ id: 'rm_mono', revision: 5, liveRevision: 3 }),
      members: [{ agentId: 'agt_live', addedAt: '2026-12-20T08:00:00.000Z' }],
      messages: [oldMsg, midMsg],
    }

    // Older revision or same revision with older liveRevision is ignored (never jumps backwards).
    const staleRev: AgentRoomDetail = {
      room: makeRoom({ id: 'rm_mono', revision: 4, liveRevision: 9 }),
      members: [],
      messages: [oldMsg],
    }
    expect(mergeRoomDelta(prev, staleRev)).toBe(prev)
    const staleLive: AgentRoomDetail = {
      room: makeRoom({ id: 'rm_mono', revision: 5, liveRevision: 2 }),
      members: [],
      messages: [oldMsg],
    }
    expect(mergeRoomDelta(prev, staleLive)).toBe(prev)

    // Capped full mutation reply (`hasOlder: true`, window starting at midMsg) preserves earlier `oldMsg` loaded via loadOlder().
    const cappedReply: AgentRoomDetail = {
      room: makeRoom({ id: 'rm_mono', revision: 6, liveRevision: 4 }),
      members: [{ agentId: 'agt_live', addedAt: '2026-12-20T08:00:00.000Z' }],
      messages: [midMsg, newMsg],
      hasOlder: true,
    }
    const preserved = mergeRoomDelta(prev, cappedReply)
    expect(preserved.messages.map(m => m.id)).toEqual(['rmsg_old_page_1', 'rmsg_mid_page_2', 'rmsg_new_page_3'])
    expect(preserved.messages[0]).toBe(oldMsg)
    expect(preserved.hasOlder).toBeUndefined()

    // Reconciling cached room detail against live snapshot strips deleted members immediately without waiting for HTTP GET.
    const liveA = {
      id: 'agt_live',
      name: '存活助手',
      harnessId: 'standard',
      avatar: { kind: 'face', bracket: 'round', eyes: 'dot', hue: 'pine' },
    } as unknown as CustomAgentSummary
    const remoteB = {
      id: 'agt_remote',
      name: '远端开发',
      harnessId: 'standard',
      avatar: { kind: 'face', bracket: 'round', eyes: 'dot', hue: 'indigo' },
      workComputer: { hostId: 'h'.repeat(52), agentId: 'agt_r1' },
    } as unknown as CustomAgentSummary
    const dirtyDetail: AgentRoomDetail = {
      room: makeRoom({
        id: 'rm_mono',
        title: '旧名字',
        memberIds: ['agt_deleted', 'agt_live'],
        activeSpeakers: [
          { agentId: 'agt_deleted', sessionId: 's_dead', messageId: 'm_dead', startedAt: '2026-12-20T11:00:00.000Z' },
          { agentId: 'agt_live', sessionId: 's_live', messageId: 'm_live', startedAt: '2026-12-20T11:00:00.000Z' },
        ],
      }),
      members: [
        { agentId: 'agt_deleted', addedAt: '2026-12-20T08:00:00.000Z' },
        { agentId: 'agt_live', addedAt: '2026-12-20T08:00:00.000Z' },
      ],
      messages: [midMsg],
    }
    expect(defaultRoomResponder(dirtyDetail, [liveA])?.id).toBe('agt_live')
    expect(defaultRoomResponder(dirtyDetail, [])).toBeUndefined()

    const reconciled = reconcileRoomDetailWithSnapshot(
      dirtyDetail,
      makeRoom({
        id: 'rm_mono',
        title: '新名字',
        memberIds: ['agt_live'],
        revision: 7,
        activeSpeakers: dirtyDetail.room.activeSpeakers,
      }),
      [liveA],
    )!
    expect(reconciled.members.map(m => m.agentId)).toEqual(['agt_live'])
    expect(reconciled.room.memberIds).toEqual(['agt_live'])
    expect(reconciled.room.title).toBe('新名字')
    expect(reconciled.room.activeSpeakers?.map(s => s.agentId)).toEqual(['agt_live'])

    // splitRoomMentions recognizes remote workComputer agents as interactive mention chips.
    const segs = splitRoomMentions('请 @远端开发 跑下测试', [liveA, remoteB])
    expect(segs.some(s => s.kind === 'agent' && s.agent.id === 'agt_remote')).toBe(true)

    // plainRoomQuoteExcerpt strips inline Markdown noise for clean single-line quote previews.
    expect(plainRoomQuoteExcerpt('### 评审\n> 大家好，我是 **专业 Reviewer**，详见 [报告](https://example.com) 和 `foo()`')).toBe(
      '评审 大家好，我是 专业 Reviewer，详见 报告 和 foo()',
    )
  })

  it('counts Git folders across multi-folder projects and allows multi-repo worktree sessions', () => {
    expect(
      projectGitFolderCount({
        id: 'ws_multi',
        name: 'multi',
        path: '/a',
        folders: [
          { id: 'f1', path: '/a', branch: 'main' },
          { id: 'f2', path: '/b', branch: 'dev' },
          { id: 'f3', path: '/c' },
        ],
      }),
    ).toBe(2)
    expect(
      projectGitFolderCount({
        id: 'ws_single',
        name: 'single',
        path: '/a',
        branch: 'main',
      }),
    ).toBe(1)
    expect(
      projectGitFolderCount({
        id: 'ws_plain',
        name: 'plain',
        path: '/c',
        folders: [{ id: 'f3', path: '/c' }],
      }),
    ).toBe(0)
    const multiProject = {
      id: 'ws_multi',
      name: 'multi',
      path: '/a',
      folders: [
        { id: 'f1', path: '/a', branch: 'main' },
        { id: 'f2', path: '/b', branch: 'dev' },
      ],
    }
    expect(
      worktreeProject(
        { workspaces: [multiProject], harnesses: [], providers: [], models: [] } as never,
        { mode: 'agent', workspaceId: 'ws_multi' },
        false,
      )?.id,
    ).toBe('ws_multi')
    expect(worktreeTierBadge({ tier: 'pristine' }).tone).toBe('neutral')
    expect(worktreeTierBadge({ tier: 'merged-clean' }).tone).toBe('ok')
    expect(worktreeTierBadge({ tier: 'blocked' }).tone).toBe('err')
    expect(batchRemovalWords({ removedCount: 2, keptCount: 0, branchesDeleted: 2, results: [] })).toContain('2')
  })

  it('distinguishes ignored files from uncommitted work without guessing when counts are missing', () => {
    const ignored = { tier: 'dirty', files: 0, ignored: 2, includeIgnored: 1 } as const
    expect(worktreeTierBadge(ignored)).toEqual({ label: '有 Git 忽略的文件', tone: 'warn' })
    expect(worktreeTierBadge({ ...ignored, files: 1 }).label).toBe('有未提交改动')
    expect(worktreeTierBadge({ ...ignored, ignored: 1 }).tone).toBe('neutral')
    expect(worktreeTierBadge({ tier: 'dirty' }).tone).toBe('neutral')
  })

  it('shows folder-name totals separately from sample paths and never assigns exemptions to a specific folder', () => {
    const sample = { ignored: 12, ignoredFolders: [{ path: 'apps/web/node_modules/', files: 8 }] }
    const totals = renderToStaticMarkup(
      createElement(IgnoredWorktreeFiles, { facts: { ...sample, generatedFolders: { dependencies: 11, builds: 0, tests: 1 } } }),
    )
    expect(totals).toContain('按目录名合计')
    expect(totals).toContain('node_modules')
    expect(totals).toContain('11 个')
    expect(totals).not.toContain('apps/web')
    expect(totals).not.toContain('dist')
    expect(renderToStaticMarkup(createElement(IgnoredWorktreeFiles, { facts: sample }))).toContain('另有 4 个文件未列出')
    const paths = renderToStaticMarkup(createElement(IgnoredWorktreeFiles, { facts: { ...sample, includeIgnored: 5 } }))
    expect(paths).toContain('apps/web/node_modules/')
    expect(paths).not.toContain('8 个')
    const example = renderToStaticMarkup(createElement(IgnoredWorktreeFiles, { facts: { ignored: 1, ignoredExample: 'a\u202eb' } }))
    expect(example).toContain('\\u{202E}')
  })

  it('classifies Variant D adaptive soft bubbles monotonically and computes IM grouping & time dividers', () => {
    expect(roomAgentSurfaceKind('')).toBe('compact')
    expect(roomAgentSurfaceKind('好的，马上开始处理！')).toBe('compact')
    expect(roomAgentSurfaceKind('第一行\n第二行\n第三行')).toBe('compact')
    expect(roomAgentSurfaceKind('第一行\n第二行\n第三行\n第四行')).toBe('rich')
    expect(roomAgentSurfaceKind('### 评审结论\n简短摘要')).toBe('rich')
    expect(roomAgentSurfaceKind('代码示例：\n```ts\nconst ok = true\n```')).toBe('rich')
    expect(roomAgentSurfaceKind('| A | B |\n| --- | --- |\n| 1 | 2 |')).toBe('rich')
    expect(roomAgentSurfaceKind('a'.repeat(180))).toBe('rich')

    // Monotonicity across streaming prefixes: once a reply promotes to rich, it never flips back to compact.
    const full = '好的，先看核心改动：\n\n```ts\nexport const ratio = 0.84\n```\n\n全部验证已通过。'
    let seenRich = false
    for (let i = 1; i <= full.length; i += 1) {
      const kind = roomAgentSurfaceKind(full.slice(0, i))
      if (seenRich) expect(kind).toBe('rich')
      if (kind === 'rich') seenRich = true
    }
    expect(seenRich).toBe(true)

    const mkMsg = (overrides: Partial<AgentRoomMessage>): AgentRoomMessage => ({
      id: 'rmsg_a',
      at: '2026-12-21T10:00:00.000Z',
      author: { kind: 'agent', agentId: 'agt_1', harnessId: 'standard', sessionId: 'ses_1' },
      text: '收到',
      status: 'completed',
      ...overrides,
    })
    const m1 = mkMsg({ id: 'rmsg_1', at: '2026-12-21T10:00:00.000Z' })
    const m2 = mkMsg({ id: 'rmsg_2', at: '2026-12-21T10:03:00.000Z' })
    const mQuote = mkMsg({ id: 'rmsg_3', at: '2026-12-21T10:03:30.000Z', replyToId: 'rmsg_1' })
    const mOtherEngine = mkMsg({
      id: 'rmsg_4',
      at: '2026-12-21T10:03:30.000Z',
      author: { kind: 'agent', agentId: 'agt_1', harnessId: 'other', sessionId: 'ses_2' },
    })
    const mLate = mkMsg({ id: 'rmsg_5', at: '2026-12-21T10:06:00.000Z' })
    const mFailed = mkMsg({ id: 'rmsg_6', at: '2026-12-21T10:00:00.000Z', status: 'failed' })
    const mDelivered = mkMsg({ id: 'rmsg_7', at: '2026-12-21T10:00:00.000Z', delivery: { files: 1, add: 2, del: 0 } })

    expect(isGroupedRoomContinuation(m1, m2)).toBe(true)
    expect(isGroupedRoomContinuation(m1, mQuote)).toBe(false)
    expect(isGroupedRoomContinuation(m1, mOtherEngine)).toBe(false)
    expect(isGroupedRoomContinuation(m1, mLate)).toBe(false)
    expect(isGroupedRoomContinuation(mFailed, m2)).toBe(false)
    expect(isGroupedRoomContinuation(mDelivered, m2)).toBe(false)

    // Quiet IM time dividers support both ISO strings (Agent Room) and numeric ms (1:1 Agent DM).
    const t0 = new Date(2026, 11, 21, 10, 0, 0).getTime()
    expect(shouldShowRoomTimeDivider(t0, t0 + 10 * 60_000)).toBe(false)
    expect(shouldShowRoomTimeDivider(t0, t0 + 15 * 60_000)).toBe(true)
    const nextDay = new Date(2026, 11, 22, 0, 2, 0).getTime()
    expect(shouldShowRoomTimeDivider(new Date(2026, 11, 21, 23, 58, 0).getTime(), nextDay)).toBe(true)
    expect(formatRoomTimeDivider(t0, t0)).toMatch(/10:00/u)
    expect(formatRoomTimeDivider(new Date(2026, 11, 20, 9, 15, 0).getTime(), t0)).toMatch(/09:15/u)
  })

  it('applies scoped agent-room.live SSE frames monotonically with structural sharing and guards against stale snapshot rollbacks', () => {
    const settledMsg: AgentRoomMessage = {
      id: 'rmsg_settled_1',
      at: '2026-12-21T10:00:00.000Z',
      author: { kind: 'person', deviceId: 'dev_1' },
      text: '@小满 帮我评审',
    }
    const startingMsg: AgentRoomMessage = {
      id: 'rmsg_live_1',
      at: '2026-12-21T10:00:01.000Z',
      author: { kind: 'agent', agentId: 'agt_1', agentName: '小满', harnessId: 'standard', sessionId: '' },
      text: '',
      status: 'sending',
      liveActivity: '正在准备工作树…',
    }
    const base: AgentRoomDetail = {
      room: makeRoom({ id: 'rm_live', revision: 4, liveRevision: 1 }),
      members: [{ agentId: 'agt_1', addedAt: '2026-12-21T09:00:00.000Z' }],
      messages: [settledMsg, startingMsg],
    }

    const liveEvent: AgentRoomLiveEvent = {
      type: 'agent-room.live',
      instanceId: 'inst_1',
      roomId: 'rm_live',
      revision: 4,
      liveRevision: 2,
      activeSpeakers: [
        {
          agentId: 'agt_1',
          sessionId: 'ses_live_1',
          messageId: 'rmsg_live_1',
          startedAt: '2026-12-21T10:00:01.000Z',
          activity: '正在执行 read_file',
          toolCount: 2,
        },
      ],
      messages: [
        {
          id: 'rmsg_live_1',
          status: 'running',
          text: '正在核对评测流程…',
          liveActivity: '正在执行 read_file',
          toolCount: 2,
          sideSessionId: 'ses_live_1',
        },
      ],
    }

    const updated = applyRoomLiveEvent(base, liveEvent)!
    expect(updated.room.liveRevision).toBe(2)
    expect(updated.messages[0]).toBe(settledMsg)
    expect(updated.messages[1]).toMatchObject({
      status: 'running',
      text: '正在核对评测流程…',
      liveActivity: '正在执行 read_file',
      toolCount: 2,
      sideSessionId: 'ses_live_1',
    })
    expect(updated.members[0]?.sessionId).toBe('ses_live_1')

    // Subsequent text-only tick preserves `members` array reference identity and untouched messages.
    const tick2 = applyRoomLiveEvent(updated, {
      ...liveEvent,
      liveRevision: 3,
      messages: [{ ...liveEvent.messages[0]!, text: '正在核对评测流程与边界…' }],
    })!
    expect(tick2.messages[0]).toBe(settledMsg)
    expect(tick2.members).toBe(updated.members)

    // Out-of-order stale frame is rejected without rolling back liveRevision or text.
    expect(applyRoomLiveEvent(tick2, liveEvent)).toBe(tick2)

    // Reconciling against an older snapshot summary (same revision, smaller liveRevision) must not roll back SSE live state.
    const staleSummary = makeRoom({ id: 'rm_live', revision: 4, liveRevision: 1, memberIds: ['agt_1'] })
    const reconciled = reconcileRoomDetailWithSnapshot(tick2, staleSummary, undefined)!
    expect(reconciled.room.liveRevision).toBe(3)
    expect(reconciled.room.activeSpeakers).toHaveLength(1)

    const saving = applyRoomLiveEvent(tick2, {
      ...liveEvent,
      liveRevision: 4,
      activeSpeakers: [],
      savingAgentIds: ['agt_1'],
      messages: [],
    })!
    expect(saving.room.savingAgentIds).toEqual(['agt_1'])
    expect(saving.messages[1]).toBe(tick2.messages[1])
    expect(applyRoomLiveEvent(saving, liveEvent)).toBe(saving)
    expect(
      applyRoomLiveEvent(saving, { ...liveEvent, liveRevision: 5, activeSpeakers: [], messages: [] })?.room.savingAgentIds,
    ).toBeUndefined()

    // On-demand worktree upgrade frame (`toolCount: 0`, `text: ''`, `liveActivity: '正在准备工作树…'`) clears prior tool steps.
    const upgrading = applyRoomLiveEvent(tick2, {
      ...liveEvent,
      liveRevision: 4,
      activeSpeakers: [
        {
          agentId: 'agt_1',
          sessionId: '',
          messageId: 'rmsg_live_1',
          startedAt: '2026-12-21T10:00:01.000Z',
          activity: '正在准备工作树…',
        },
      ],
      messages: [
        {
          id: 'rmsg_live_1',
          status: 'sending',
          text: '',
          liveActivity: '正在准备工作树…',
          toolCount: 0,
        },
      ],
    })!
    expect(upgrading.messages[1]?.status).toBe('sending')
    expect(upgrading.messages[1]?.text).toBe('')
    expect(upgrading.messages[1]?.liveActivity).toBe('正在准备工作树…')
    expect(upgrading.messages[1]?.toolCount).toBeUndefined()

    // Full mergeRoomDelta preserves `members` array reference when member fields are unchanged.
    const mergedSameMembers = mergeRoomDelta(tick2, {
      room: makeRoom({ id: 'rm_live', revision: 5, liveRevision: 4 }),
      members: [{ agentId: 'agt_1', addedAt: '2026-12-21T09:00:00.000Z', sessionId: 'ses_live_1' }],
      delta: true,
      messages: [],
    })
    expect(mergedSameMembers.members).toBe(tick2.members)

    // Room SSE event bus fans out strictly to matching roomId + instanceId and ignores malformed or foreign payloads.
    const received: AgentRoomLiveEvent[] = []
    const here = { scope: '' }
    const unsub = onAgentRoomLive(here, 'rm_live', e => received.push(e))
    publishAgentRoomLive(here, JSON.stringify(liveEvent), 'inst_1')
    publishAgentRoomLive(here, JSON.stringify(liveEvent), 'inst_other')
    publishAgentRoomLive(here, JSON.stringify({ ...liveEvent, roomId: 'rm_other' }), 'inst_1')
    publishAgentRoomLive(here, JSON.stringify({ ...liveEvent, savingAgentIds: [null] }), 'inst_1')
    publishAgentRoomLive(here, 'not-json', 'inst_1')
    // Another computer’s stream naming this room.
    publishAgentRoomLive({ scope: 'other:' }, JSON.stringify(liveEvent), 'inst_1')
    unsub()
    expect(received).toHaveLength(1)
    expect(received[0]?.liveRevision).toBe(2)
  })

  it('caches agentIndex across shareSnapshot wrappers with identical slices while isolating distinct permission scopes', () => {
    const tasks: TaskSummary[] = [
      {
        id: 'task_idx_1',
        title: 'Index Test',
        status: 'idle',
        harnessId: 'standard',
        updatedAt: '2026-12-21T10:00:00.000Z',
      } as TaskSummary,
    ]
    const baseSnap = {
      tasks,
      approvals: [] as Approval[],
      device: { id: 'dev_1', dataScope: 'all', scopes: ['view', 'run'] } as AppSnapshot['device'],
    }
    const idx1 = agentIndex(baseSnap)
    const idx2 = agentIndex({ ...baseSnap })
    expect(idx2).toBe(idx1)

    // Changing dataScope or scopes must never reuse a cached index from another scope.
    const narrowIdx = agentIndex({
      ...baseSnap,
      device: { id: 'dev_1', dataScope: 'work', scopes: ['view'] } as AppSnapshot['device'],
    })
    expect(narrowIdx).not.toBe(idx1)
  })

  it('revalidates prefetched rooms with If-None-Match 304 and deduplicates in-flight initial prefetch across liveRevision ticks', async () => {
    const room = makeRoom({ id: 'rm_etag_prefetch', revision: 1, liveRevision: 1 })
    const detail: AgentRoomDetail = {
      room,
      members: [{ agentId: 'general', addedAt: '2026-12-18T00:00:00.000Z' }],
      messages: [
        {
          id: 'rmsg_etag_1',
          at: '2026-12-18T00:01:00.000Z',
          author: { kind: 'person', deviceId: 'dev_etag' },
          text: '首条消息',
        },
      ],
    }
    let releaseFirst!: () => void
    let call = 0
    const seenHeaders: Array<string | null> = []
    const fetchMock = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      call += 1
      const headers = new Headers(init?.headers)
      seenHeaders.push(headers.get('if-none-match'))
      if (call === 1) {
        await new Promise<void>(resolve => {
          releaseFirst = resolve
        })
        return new Response(JSON.stringify(detail), {
          status: 200,
          headers: { 'content-type': 'application/json', etag: '"room-v1"' },
        })
      }
      if (call === 2) {
        return new Response(JSON.stringify({ ...detail, delta: true, messages: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json', etag: '"room-after-1"' },
        })
      }
      return new Response(null, { status: 304, headers: { etag: '"room-after-1"' } })
    })
    const origFetch = globalThis.fetch
    globalThis.fetch = fetchMock as typeof fetch
    try {
      // Hover prefetch starts initial ?limit=40 read; liveRevision ticks while in flight must reuse it (no duplicate GET).
      prefetchAgentRoom(pageApi, 'dev_etag', room.id, room)
      prefetchAgentRoom(pageApi, 'dev_etag', room.id, { ...room, liveRevision: 2 })
      expect(fetchMock).toHaveBeenCalledTimes(1)
      releaseFirst()
      await vi.waitFor(() => {
        expect(readCachedRoom(pageApi, 'dev_etag', room.id)?.etag).toBe('"room-v1"')
      })

      // First incremental ?after= prefetch records its ETag for that queryTag.
      const rev2 = { ...room, revision: 2, liveRevision: 2 }
      prefetchAgentRoom(pageApi, 'dev_etag', room.id, rev2)
      await vi.waitFor(() => {
        expect(readCachedRoom(pageApi, 'dev_etag', room.id)?.etag).toBe('"room-after-1"')
      })

      // Subsequent prefetch with same lastSettledMessageId sends If-None-Match and keeps cached messages on 304.
      const rev3 = { ...room, revision: 3, liveRevision: 3 }
      prefetchAgentRoom(pageApi, 'dev_etag', room.id, rev3)
      await vi.waitFor(() => {
        expect(readCachedRoom(pageApi, 'dev_etag', room.id)?.syncKey).toBe(roomSyncKeyOf(room.id, rev3))
      })
      expect(seenHeaders[2]).toBe('"room-after-1"')
      expect(readCachedRoom(pageApi, 'dev_etag', room.id)?.detail.messages[0]?.id).toBe('rmsg_etag_1')
    } finally {
      globalThis.fetch = origFetch
      evictCachedRoom(pageApi)
    }
  })

  it('parses and clamps room file preview modal dimensions to the active viewport', () => {
    expect(parseRoomPreviewSize(null)).toBeUndefined()
    expect(parseRoomPreviewSize('not-json')).toBeUndefined()
    expect(parseRoomPreviewSize(JSON.stringify({ width: 860.5, height: 740 }))).toBeUndefined()
    expect(parseRoomPreviewSize(JSON.stringify({ width: 120, height: 740 }))).toBeUndefined()
    expect(parseRoomPreviewSize(JSON.stringify({ width: 1180, height: 820 }))).toEqual({ width: 1180, height: 820 })

    expect(clampRoomPreviewSize(undefined, 1440, 900)).toEqual({
      width: ROOM_PREVIEW_DEFAULT_WIDTH,
      height: ROOM_PREVIEW_DEFAULT_HEIGHT,
    })
    expect(roomPreviewBounds(1440, 900)).toEqual({
      minWidth: 480,
      maxWidth: 1408,
      minHeight: 360,
      maxHeight: 868,
    })
    // Oversized dimensions saved on an external monitor clamp cleanly when opened on a smaller laptop screen.
    expect(clampRoomPreviewSize({ width: 1920, height: 1200 }, 1280, 800)).toEqual({ width: 1248, height: 768 })
    // Undersized drag values clamp to the minimum readable dimensions.
    expect(clampRoomPreviewSize({ width: 200, height: 180 }, 1440, 900)).toEqual({ width: 480, height: 360 })
  })

  it('advances lastSettledMessageId past recovered local unknown turns and reconciles post-restart idle resets cleanly', () => {
    const mUserDone: AgentRoomMessage = {
      id: 'rmsg_s1',
      at: '2026-12-25T00:10:00.000Z',
      author: { kind: 'person', deviceId: 'dev_1' },
      text: '开始分析',
    }
    const mRecoveredLocal: AgentRoomMessage = {
      id: 'rmsg_s2',
      at: '2026-12-25T00:11:00.000Z',
      author: { kind: 'agent', agentId: 'agt_arch', agentName: '专业架构师', harnessId: 'standard', sessionId: 'ses_1' },
      text: '',
      status: 'unknown',
    }
    const mLaterDone: AgentRoomMessage = {
      id: 'rmsg_s3',
      at: '2026-12-25T00:12:00.000Z',
      author: { kind: 'agent', agentId: 'agt_arch', agentName: '专业架构师', harnessId: 'standard', sessionId: 'ses_1' },
      text: '已完成分析。',
      status: 'completed',
    }
    // Recovered local agent `unknown` turns are terminal and must NOT pin `?after=` back in history.
    expect(lastSettledMessageId([mUserDone, mRecoveredLocal, mLaterDone])).toBe('rmsg_s3')

    // Unconfirmed person submissions (`unknown`) and unsettled remote `unknown` turns still anchor strictly before them.
    const mUserUnknown: AgentRoomMessage = { ...mUserDone, id: 'rmsg_s4', status: 'unknown' }
    expect(lastSettledMessageId([mUserDone, mRecoveredLocal, mLaterDone, mUserUnknown])).toBe('rmsg_s3')
    const mRemoteUnknown: AgentRoomMessage = {
      id: 'rmsg_s5',
      at: '2026-12-25T00:13:00.000Z',
      author: { kind: 'agent', agentId: 'agt_rem', agentName: '远端助手', harnessId: 'remote', sessionId: '' },
      text: '',
      status: 'unknown',
      remote: { customAgentId: 'agt_rem', hostId: 'h'.repeat(52), agentId: 'agt_1', status: 'unknown', revision: 2 },
    }
    expect(lastSettledMessageId([mUserDone, mLaterDone, mRemoteUnknown])).toBe('rmsg_s3')

    // Authoritative idle reset (`liveRevision: undefined`, `activeSpeakers: []`) replaces pre-restart ephemeral live state.
    const baseRoom: AgentRoomSummary = {
      id: 'rm_reset_12345678901234',
      title: '架构室',
      memberIds: ['agt_arch'],
      autoRelay: true,
      relayLimit: 6,
      consecutiveBotTurns: 0,
      messageCount: 2,
      revision: 8,
      liveRevision: 5,
      activeSpeaker: { agentId: 'agt_arch', sessionId: 'ses_1', messageId: 'rmsg_s2', startedAt: '2026-12-25T00:11:00.000Z' },
      activeSpeakers: [{ agentId: 'agt_arch', sessionId: 'ses_1', messageId: 'rmsg_s2', startedAt: '2026-12-25T00:11:00.000Z' }],
      createdAt: '2026-12-25T00:00:00.000Z',
      updatedAt: '2026-12-25T00:11:00.000Z',
    }
    const preRestartDetail: AgentRoomDetail = {
      room: baseRoom,
      members: [{ agentId: 'agt_arch', addedAt: '2026-12-25T00:00:00.000Z', sessionId: 'ses_1' }],
      messages: [mUserDone, { ...mRecoveredLocal, status: 'running' }],
    }
    const idleSummary: AgentRoomSummary = {
      id: baseRoom.id,
      title: baseRoom.title,
      memberIds: baseRoom.memberIds,
      autoRelay: false,
      pausedReason: 'manual',
      relayLimit: 6,
      consecutiveBotTurns: 0,
      messageCount: 2,
      revision: 8,
      createdAt: baseRoom.createdAt,
      updatedAt: baseRoom.updatedAt,
    }
    expect(roomSyncKeyOf(baseRoom.id, baseRoom)).not.toBe(roomSyncKeyOf(baseRoom.id, idleSummary))
    // The stop lines alone are a change: the page draws 「继续」 from them.
    const heldDetail: AgentRoomDetail = { room: { ...idleSummary, held: ['rmsg_stop'] }, members: [], messages: [] }
    expect(roomSyncKeyOf(baseRoom.id, heldDetail.room)).not.toBe(roomSyncKeyOf(baseRoom.id, idleSummary))
    expect(reconcileRoomDetailWithSnapshot(heldDetail, idleSummary, undefined)?.room.held).toBeUndefined()
    expect(reconcileRoomDetailWithSnapshot({ ...heldDetail, room: idleSummary }, heldDetail.room, undefined)?.room.held).toEqual([
      'rmsg_stop',
    ])
    const live: AgentRoomLiveEvent = {
      type: 'agent-room.live',
      instanceId: 'i',
      roomId: baseRoom.id,
      revision: 8,
      liveRevision: 1,
      activeSpeakers: [],
      messages: [],
    }
    expect(applyRoomLiveEvent(heldDetail, live)?.room.held).toEqual(['rmsg_stop'])

    const reconciled = reconcileRoomDetailWithSnapshot(preRestartDetail, idleSummary, undefined)
    expect(reconciled?.room.activeSpeakers).toBeUndefined()
    expect(reconciled?.room.autoRelay).toBe(false)

    const mergedIdle = mergeRoomDelta(preRestartDetail, {
      room: idleSummary,
      members: preRestartDetail.members,
      messages: [mUserDone, mRecoveredLocal],
    })
    expect(mergedIdle.room.activeSpeakers).toBeUndefined()
    expect(mergedIdle.messages[1]?.status).toBe('unknown')

    // While `agent-room.live` streaming has advanced `detail.room.liveRevision` ahead of an unrefreshed `/snapshot` summary,
    // `reconcileRoomDetailWithSnapshot` preserves the newer live speaker progress without rolling back to the older snapshot.
    const olderSnapshotSummary: AgentRoomSummary = {
      ...baseRoom,
      liveRevision: 1,
      activeSpeakers: [{ agentId: 'agt_arch', sessionId: 'ses_1', messageId: 'rmsg_s2', startedAt: '2026-12-25T00:11:00.000Z' }],
    }
    const streamedDetail: AgentRoomDetail = {
      ...preRestartDetail,
      room: {
        ...baseRoom,
        liveRevision: 6,
        activeSpeakers: [
          {
            agentId: 'agt_arch',
            sessionId: 'ses_1',
            messageId: 'rmsg_s2',
            startedAt: '2026-12-25T00:11:00.000Z',
            activity: '正在执行 rg',
            toolCount: 4,
          },
        ],
      },
    }
    expect(reconcileRoomDetailWithSnapshot(streamedDetail, olderSnapshotSummary, undefined)).toBe(streamedDetail)

    // Even if an empty `agent-room.live` frame already cleared `activeSpeakers` at `liveRevision: 6` while leaving an
    // unsettled local row in `messages`, `mergeRoomDelta` still accepts the authoritative idle response and settles it.
    const speakerClearedDetail: AgentRoomDetail = {
      ...preRestartDetail,
      room: {
        ...idleSummary,
        liveRevision: 6,
      },
    }
    const healedAfterSpeakerDrop = mergeRoomDelta(speakerClearedDetail, {
      room: idleSummary,
      members: preRestartDetail.members,
      messages: [mUserDone, mRecoveredLocal],
    })
    expect(healedAfterSpeakerDrop.messages[1]?.status).toBe('unknown')
  })

  it('highlights @用户 / @你 / @所有人 / @all mention chips and surfaces unreadMention & mute state in unified IM feed', async () => {
    const { activeChatReplyAt, buildUnifiedChats } = await import('../src/agents/unifiedFeed.ts')
    const agent = {
      id: 'agt_1',
      name: 'UserHelper',
      harnessId: 'standard',
      avatar: { kind: 'face', bracket: 'round', eyes: 'dot', hue: 'pine' },
    } as unknown as CustomAgentSummary

    const chips = splitRoomMentions('请 @UserHelper 先跑，再请 @用户、@你、@所有人 和 @all 确认（忽略 @你们 @你好 dev@user.com）', [agent])
    const userLabels = chips.filter(c => c.kind === 'user').map(c => c.label)
    expect(userLabels).toEqual(['用户', '你', '所有人', 'all'])
    expect(chips.some(c => c.kind === 'agent' && c.agent.id === 'agt_1')).toBe(true)

    const mentionedRoom = makeRoom({
      id: 'rm_at_feed',
      title: '告警评审室',
      notifications: 'mute',
      pinnedAt: '2026-12-25T08:00:00.000Z',
      lastMessage: {
        id: 'rmsg_later',
        at: '2026-12-25T10:05:00.000Z',
        authorKind: 'agent',
        authorAgentId: 'agt_1',
        authorName: 'UserHelper',
        preview: '后续补充说明',
      },
      lastMention: {
        id: 'rmsg_at_1',
        at: '2026-12-25T10:02:00.000Z',
        authorAgentId: 'agt_1',
        authorName: 'UserHelper',
      },
    })

    const unseen = buildUnifiedChats({
      snapshot: { customAgents: [agent], agentChats: {}, agentRooms: [mentionedRoom] },
      rows: [],
      rooms: [mentionedRoom],
      frozen: false,
      optimisticPins: {},
      seenMap: {},
      seenBaseline: '2026-12-25T09:00:00.000Z',
    })
    expect(unseen.feed[0]).toMatchObject({
      key: 'room:rm_at_feed',
      unread: true,
      unreadMention: true,
      muted: true,
    })

    const replyStamp = activeChatReplyAt({ agentChats: {}, customAgents: [agent] }, [mentionedRoom], 'room:rm_at_feed')
    expect(replyStamp).toBe('2026-12-25T10:05:00.000Z')
    const afterSeen = buildUnifiedChats({
      snapshot: { customAgents: [agent], agentChats: {}, agentRooms: [mentionedRoom] },
      rows: [],
      rooms: [mentionedRoom],
      frozen: false,
      optimisticPins: {},
      seenMap: { 'room:rm_at_feed': replyStamp! },
      seenBaseline: '2026-12-25T09:00:00.000Z',
    })
    expect(afterSeen.feed[0]).toMatchObject({
      key: 'room:rm_at_feed',
      unread: false,
    })
    expect(afterSeen.feed[0]?.unreadMention).toBeUndefined()
  })
})

describe('reviewed room messages', () => {
  const post: AgentRoomMessage = {
    id: 'p1',
    author: { kind: 'person', deviceId: 'phone' },
    at: '2026-03-01T01:30:00Z',
    text: 'Check the draft',
    requestId: 'req1',
    plan: { mode: 'relay', workspaceId: 'project', audience: ['alex', 'jen', 'joe'], responders: ['jen', 'joe'] },
  }
  function result(id: string, agentId: string, triggerMessageId: string): AgentRoomMessage {
    return {
      id,
      author: { kind: 'agent', agentId, harnessId: 'test', sessionId: id },
      at: post.at,
      triggerMessageId,
      text: id,
      status: 'completed',
    }
  }
  it('keeps only the current trigger chain and files or excerpts that were actually shared', () => {
    const first = { ...post, plan: { ...post.plan!, excerptOnly: true as const } }
    const next = { ...post, id: 'p2' }
    const start = result('a', 'jen', next.id)
    const done = result('b', 'joe', 'a')
    const late = result('c', 'alex', 'p1')
    const messages = [first, next, start, done, late]
    const round = latestRoomRound(messages)
    expect(round.prompt).toBe(next)
    expect(round.replies).toEqual([start, done])
    expect(round.sources).toEqual([first])
    expect(round.taskSource).toBe(done)
    const decide = { ...post, id: 'p3', replyToId: 'b', plan: { ...post.plan!, mode: 'decision' as const, responders: [] } }
    const settled = latestRoomRound([...messages, decide])
    expect(settled.taskSource).toBe(decide)
    expect(settled.decision).toBe(decide)
    expect(latestRoomRound([...messages, decide, { ...next, id: 'p4' }]).decision).toBeUndefined()
    const answer = { ...post, id: 'p5', replyToId: 'b', plan: { ...post.plan!, mode: 'answer' as const } }
    const resumed = latestRoomRound([...messages, answer])
    expect(resumed.prompt).toBe(answer)
    expect(resumed.sources).toEqual([first, answer])
    expect(resumed.replies).toEqual([])
  })
  it('rejects mismatched echoes even when they reuse the same request id', () => {
    const input = { requestId: post.requestId!, text: post.text, plan: post.plan! }
    expect(matchesRoomPost(post, input)).toBe(true)
    expect(matchesRoomPost({ ...post, text: 'other' }, input)).toBe(false)
    expect(matchesRoomPost({ ...post, replyToId: 'other' }, input)).toBe(false)
    expect(matchesRoomPost({ ...post, plan: { ...input.plan, responders: ['joe', 'jen'] } }, input)).toBe(false)
    expect(matchesRoomPost({ ...post, plan: { ...input.plan, audience: ['joe', 'jen'] } }, input)).toBe(false)
    expect(matchesRoomPost({ ...post, plan: { ...input.plan, excerptOnly: true } }, input)).toBe(false)
    expect(matchesRoomPost({ ...post, plan: undefined }, input)).toBe(false)
  })

  it('folds intermediate multi-agent round turns while keeping the last substantive reply prominent and auto-expanding on attention', () => {
    const p1: AgentRoomMessage = {
      id: 'p1',
      at: '2026-12-30T10:00:00.000Z',
      author: { kind: 'person', deviceId: 'd1' },
      text: '@Reviewer @Architect 讨论并交给推荐官',
    }
    const m1: AgentRoomMessage = {
      id: 'm1',
      at: '2026-12-30T10:00:01.000Z',
      author: { kind: 'agent', agentId: 'rev', harnessId: 'std', sessionId: 's-rev' },
      sideSessionId: 's-rev',
      triggerMessageId: 'p1',
      dispatchGroupId: 'g1',
      text: '保留工业美学',
      status: 'completed',
    }
    const m2: AgentRoomMessage = {
      id: 'm2',
      at: '2026-12-30T10:00:02.000Z',
      author: { kind: 'agent', agentId: 'arch', harnessId: 'std', sessionId: 's-arch' },
      sideSessionId: 's-arch',
      triggerMessageId: 'p1',
      dispatchGroupId: 'g1',
      text: '采用两次追问',
      status: 'completed',
    }
    const m3: AgentRoomMessage = {
      id: 'm3',
      at: '2026-12-30T10:00:03.000Z',
      author: { kind: 'agent', agentId: 'rev', harnessId: 'std', sessionId: 's-rev' },
      sideSessionId: 's-rev',
      triggerMessageId: 'm2',
      text: '结论收敛，@Recommender 请改首屏',
      status: 'completed',
    }
    const m4: AgentRoomMessage = {
      id: 'm4',
      at: '2026-12-30T10:00:04.000Z',
      author: { kind: 'agent', agentId: 'rec', harnessId: 'std', sessionId: 's-rec' },
      sideSessionId: 's-rec',
      triggerMessageId: 'm3',
      relayDepth: 1,
      text: '已完成首屏与《登录修好了吗？》分镜更新',
      delivery: { branch: 'latch/rec', files: 2, add: 20, del: 5, paths: ['index.html'] },
      status: 'completed',
    }
    const m5Silent: AgentRoomMessage = {
      id: 'm5',
      at: '2026-12-30T10:00:05.000Z',
      author: { kind: 'agent', agentId: 'rev', harnessId: 'std', sessionId: 's-rev' },
      sideSessionId: 's-rev',
      triggerMessageId: 'm4',
      text: '（没有要补充的）',
      status: 'completed',
    }

    // The delivery stays; what led to it and the silent reply behind it fold.
    expect(planRoomFolds([p1, m1, m2, m3, m4, m5Silent]).folds).toEqual([
      { round: 'p1', messages: ['m1', 'm2', 'm3', 'm5'], steps: 4, agents: ['rev', 'arch'], files: 0 },
    ])

    // Detects Rule-1 `gather` replies even when the 2nd responder (`m2`) finished last.
    const smallMessages = [p1, m1, m2, m3, m4, m5Silent]
    const smallById = new Map(smallMessages.map(m => [m.id, m]))
    const smallBatches = indexRoomBatchAgents(smallMessages)
    expect(isRoomGatherReply(smallMessages, m3, smallById, smallBatches)).toBe(true)
    expect(isRoomGatherReply(smallMessages, m4, smallById, smallBatches)).toBe(false)
    expect(isRoomGatherReply(smallMessages, m5Silent, smallById, smallBatches)).toBe(false)

    const largeTimeline: AgentRoomMessage[] = []
    for (let r = 0; r < 100; r += 1) {
      const rp = `p_${r}`
      const rm1 = `m_${r}_1`
      const rm2 = `m_${r}_2`
      const rg = `g_${r}`
      const rc = `c_${r}`
      largeTimeline.push({ ...p1, id: rp })
      largeTimeline.push({ ...m1, id: rm1, triggerMessageId: rp })
      largeTimeline.push({ ...m2, id: rm2, triggerMessageId: rp })
      largeTimeline.push({ ...m3, id: rg, triggerMessageId: rm2 })
      largeTimeline.push({ ...m4, id: rc, triggerMessageId: rg })
    }
    expect(largeTimeline).toHaveLength(500)
    const largeById = new Map(largeTimeline.map(m => [m.id, m]))
    const largeBatches = indexRoomBatchAgents(largeTimeline)
    const gatherChecks = largeTimeline.filter(m => isRoomGatherReply(largeTimeline, m, largeById, largeBatches)).length
    const { folds } = planRoomFolds(largeTimeline)
    expect(folds).toHaveLength(100)
    expect(folds.every(fold => fold.messages.length === 3)).toBe(true)
    expect(gatherChecks).toBe(100)
  })
})

import { describe, expect, it } from 'vitest'
import type { AgentRoomDetail, AgentRoomSummary, CustomAgentSummary, TaskSummary } from '@latch-code/protocol'
import {
  defaultRoomResponder,
  detectMentionTrigger,
  filterMentionAgents,
  filterMentionSessions,
  insertMentionToken,
  mergeRoomDelta,
  roomInboxItems,
  splitRoomMentions,
} from '../src/agents/rooms/roomsModel.ts'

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
    const detail: Pick<AgentRoomDetail, 'members' | 'messages'> = {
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
    expect(defaultRoomResponder(detail, agents)?.id).toBe('agt_2')

    const segs = splitRoomMentions('@小满 请看 @w1:src/auth.ts 文件', agents, [{ root: 'w1', path: 'src/auth.ts' }])
    expect(segs.map(s => s.kind)).toEqual(['agent', 'text', 'file', 'text'])
    expect(segs[2]?.kind === 'file' ? segs[2].name : '').toBe('auth.ts')
  })
})

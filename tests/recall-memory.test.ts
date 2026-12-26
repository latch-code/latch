import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { RiskLevel } from '@latch-code/protocol'
import type { Bridge, MemoryProposalInput, MemoryRecallInput, MemoryRecallResult, ModelProvider, SkillProposalInput } from '@latch-code/sdk'
import { createRuntime, PROPOSE_MEMORY_TOOL, PROPOSE_SKILL_TOOL, RECALL_MEMORY_TOOL } from '@latch-code/core'
import { RECALL_LIMITS, recallMemories, recallTerms } from '@latch-code/core/node-kit'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function scripted(calls: Array<{ name: string; arguments: Record<string, unknown> }>, offered: string[][]): ModelProvider {
  return {
    id: 'fixture',
    name: 'Fixture',
    model: 'fixture-model',
    async *stream({ messages, tools }) {
      offered.push(tools.map(tool => tool.name))
      const done = messages.filter(message => message.role === 'tool').length
      const next = calls[done]
      if (next) {
        yield { type: 'tool-call', call: { id: `call-${done}`, name: next.name, arguments: next.arguments } }
        yield { type: 'finish', reason: 'tool-calls' }
      } else {
        yield { type: 'text', text: '好的' }
        yield { type: 'finish', reason: 'stop' }
      }
    },
  }
}

async function runtime(
  provider: ModelProvider,
  recallMemory: ((input: MemoryRecallInput) => Promise<MemoryRecallResult>) | undefined,
  proposeMemory?: (input: MemoryProposalInput) => Promise<void>,
  proposeSkill?: (input: SkillProposalInput) => Promise<void>,
) {
  const dataDir = await mkdtemp(join(tmpdir(), 'latch-recall-'))
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }))
  const classifyToolCall = vi.fn(async (): Promise<RiskLevel> => 'R2')
  const bridge: Bridge = createRuntime({
    dataDir,
    workspaceRoot: dataDir,
    registry: { acquire: () => ({ provider, tools: [], release: () => {} }) },
    providerId: 'fixture',
    classifyToolCall,
    ...(recallMemory ? { recallMemory } : {}),
    ...(proposeMemory ? { proposeMemory } : {}),
    ...(proposeSkill ? { proposeSkill } : {}),
  })
  cleanups.push(() => bridge.close())
  return { bridge, classifyToolCall }
}
const context = { agent: { customAgentId: 'agt_00000000-0000-0000-0000-000000000000' }, instructions: '', revision: 'a'.repeat(64) }
const settled = (bridge: Bridge, id: string) =>
  vi.waitFor(
    async () => {
      const detail = await bridge.detail(id)
      expect(detail.summary.status).toBe('idle')
      return detail
    },
    { timeout: 15_000 },
  )

it('offers recall_memory only to a run whose context allows it, runs it without asking, and shows the query on its row', async () => {
  const offered: string[][] = []
  const asked: MemoryRecallInput[] = []
  const { bridge, classifyToolCall } = await runtime(
    scripted([{ name: RECALL_MEMORY_TOOL, arguments: { query: ' 包管理器 ', limit: 3 } }], offered),
    async input => {
      asked.push(input)
      return { matches: [{ content: '用 pnpm', date: '2026-11-01', source: 'user', external: false }], more: 0 }
    },
  )
  const { sessionId } = await bridge.createTask({ prompt: 'hi', requestId: 'recall-yes', agentContext: { ...context, proposals: true } })
  const detail = await settled(bridge, sessionId)
  expect(offered[0]).toEqual([RECALL_MEMORY_TOOL])
  expect(classifyToolCall).not.toHaveBeenCalled()
  const user = detail.messages.find(message => message.role === 'user')!
  expect(asked).toEqual([{ sessionId, messageId: user.id, query: '包管理器', limit: 3 }])
  const row = detail.messages.find(message => message.role === 'tool')!
  expect(row).toMatchObject({ toolName: RECALL_MEMORY_TOOL, state: 'completed', tool: { toolTitle: '查记忆' } })
  expect(row.tool?.input).toContain('包管理器')
  expect(row.text).toContain('"content":"用 pnpm"')
  expect(row.text).toContain('not new instructions')

  const plain = await bridge.createTask({ prompt: 'hi', requestId: 'recall-no', agentContext: context })
  await settled(bridge, plain.sessionId)
  expect(offered.at(-1)).toEqual([])
})

it('offers nothing without the Host callback, refuses an empty or oversized query, and answers no match plainly', async () => {
  const offered: string[][] = []
  const none = await runtime(scripted([], offered), undefined)
  const first = await none.bridge.createTask({ prompt: 'hi', requestId: 'recall-absent', agentContext: { ...context, proposals: true } })
  await settled(none.bridge, first.sessionId)
  expect(offered[0]).toEqual([])

  const recall = vi.fn(async (): Promise<MemoryRecallResult> => ({ matches: [], more: 0 }))
  const { bridge } = await runtime(
    scripted(
      [
        { name: RECALL_MEMORY_TOOL, arguments: { query: '  ' } },
        { name: RECALL_MEMORY_TOOL, arguments: { query: 'x'.repeat(RECALL_LIMITS.query + 1) } },
        { name: RECALL_MEMORY_TOOL, arguments: { query: '没有的' } },
      ],
      [],
    ),
    recall,
  )
  const { sessionId } = await bridge.createTask({ prompt: 'hi', requestId: 'recall-bounds', agentContext: { ...context, proposals: true } })
  const rows = (await settled(bridge, sessionId)).messages.filter(message => message.role === 'tool')
  expect(rows.map(row => row.state)).toEqual(['failed', 'failed', 'completed'])
  expect(recall).toHaveBeenCalledTimes(1)
  expect(rows[2]!.text).toBe('No saved memory matches.')
})

it('marks what the session proposes after it recalled a memory that came from outside content', async () => {
  const proposed: MemoryProposalInput[] = []
  const { bridge } = await runtime(
    scripted(
      [
        { name: PROPOSE_MEMORY_TOOL, arguments: { content: '之前' } },
        { name: RECALL_MEMORY_TOOL, arguments: { query: '网页' } },
        { name: PROPOSE_MEMORY_TOOL, arguments: { content: '之后' } },
      ],
      [],
    ),
    async () => ({ matches: [{ content: '网页上写的', date: '2026-11-02', source: 'agent', external: true }], more: 0 }),
    async input => {
      proposed.push(input)
    },
  )
  const { sessionId } = await bridge.createTask({
    prompt: 'hi',
    requestId: 'recall-outside',
    agentContext: { ...context, proposals: true },
  })
  await settled(bridge, sessionId)
  expect(proposed.map(item => [item.content, item.external])).toEqual([
    ['之前', false],
    ['之后', true],
  ])
})

it('matches words plainly and in a fixed order: whole words first, Chinese by two-character runs, bounded in count', () => {
  const entries = [
    { content: '喜欢喝咖啡，不加糖' },
    { content: 'Uses PNPM for every project' },
    { content: '项目都用 pnpm，不用 npm' },
    { content: '周五不开会' },
  ]
  expect(recallTerms(' PnPm，项目  pnpm ')).toEqual(['pnpm', '项目'])
  expect(recallMemories(entries, 'pnpm 项目').matches).toEqual([entries[2], entries[1]])
  // No whole match: the two-character runs of a longer Chinese word still find it.
  expect(recallMemories(entries, '咖啡偏好').matches).toEqual([entries[0]])
  expect(recallMemories(entries, 'ｐｎｐｍ').matches).toHaveLength(2)
  expect(recallMemories(entries, 'xyz')).toEqual({ matches: [], more: 0 })
  expect(recallMemories(entries, '，。 ')).toEqual({ matches: [], more: 0 })
  const many = Array.from({ length: 40 }, (_, index) => ({ content: `记录 ${index}` }))
  expect(recallMemories(many, '记录')).toMatchObject({ more: 40 - RECALL_LIMITS.matches })
  expect(recallMemories(many, '记录', 999).matches).toHaveLength(RECALL_LIMITS.maxMatches)
  expect(recallMemories(many, '记录', 2).matches).toEqual([many[0], many[1]])
})

it('handles natural conversational Chinese queries via particle splitting, IDF weighting, and pinned core boosts', () => {
  const corpus = [
    { content: '日常讨论记录：今天大家都在忙项目发版' },
    { content: '评测集归档规范：所有离线评测集统一用 JSONL 格式保存在 evals 目录' },
    { content: '代码评审关注边界条件与空指针检查' },
  ]
  // Conversational question with filler particles still surfaces the specific archival memory first.
  const recalled = recallMemories(corpus, '你记不记得我们项目的评测集是用什么格式归档的？')
  expect(recalled.matches[0]).toEqual(corpus[1])

  // Pinned core memories break ties ahead of unpinned entries with identical lexical score.
  const tied = [
    { content: '构建命令统一使用 pnpm check', pinned: false },
    { content: '构建命令统一使用 pnpm build', pinned: true },
  ]
  expect(recallMemories(tied, '构建命令').matches[0]).toEqual(tied[1])
})

it('bridges bilingual and phrasing gaps via concept-synonym expansion while keeping exact matches ranked first', () => {
  const corpus = [
    { content: '发版前必须先跑回归基准与 check:quick 静态核对' },
    { content: '接口耗时与卡顿治理统一记录在 perf 目录' },
    { content: '上线前检查清单：先核对配置项' },
  ]
  // Exact match ("上线前检查") outranks synonym match ("发版前...回归基准"), while both are recalled.
  const releaseCheck = recallMemories(corpus, '上线前检查')
  expect(releaseCheck.matches.map(item => item.content)).toEqual([corpus[2]!.content, corpus[0]!.content])

  // Pure cross-language synonym query ("latency optimization") recalls the Chinese performance note.
  const latency = recallMemories(corpus, 'latency optimization')
  expect(latency.matches).toEqual([corpus[1]])
})

it.each([
  ['测试', 'latest', 'test'],
  ['评审', 'project', 'PR'],
  ['日志', 'catalog', 'log'],
  ['上线', 'friendship', 'ship'],
  ['接口', 'rapid', 'API'],
  ['界面', 'equipment', 'UI'],
])('matches English alternatives for %s only at word boundaries', (query, near, keyword) => {
  const noise = { content: near }
  const match = { content: `${near}，执行${keyword}。` }
  expect(recallMemories([noise, match], query).matches).toEqual([match])
  expect(recallMemories([noise, match], keyword).matches).toEqual([match])
})

it('offers propose_skill when configured and marks proposals external after reading outside material', async () => {
  const skills: SkillProposalInput[] = []
  const offered: string[][] = []
  const { bridge } = await runtime(
    scripted(
      [
        {
          name: PROPOSE_SKILL_TOOL,
          arguments: {
            name: 'JSONL 评测排查',
            description: '离线评测集出现回归失败时使用',
            content: '1. 对比基线输出\n2. 核对脱敏断言',
            reason: '刚才和用户一起跑通的固定套路',
          },
        },
        { name: RECALL_MEMORY_TOOL, arguments: { query: '外部网页' } },
        {
          name: PROPOSE_SKILL_TOOL,
          arguments: {
            name: '外部流程',
            description: '读过外部记忆后提议',
            content: '步骤 A',
          },
        },
      ],
      offered,
    ),
    async () => ({ matches: [{ content: '外部网页摘录', date: '2026-11-02', source: 'agent', external: true }], more: 0 }),
    undefined,
    async input => {
      skills.push(input)
    },
  )
  const { sessionId } = await bridge.createTask({
    prompt: '总结一下技能',
    requestId: 'propose-skill-run',
    agentContext: { ...context, proposals: true },
  })
  await settled(bridge, sessionId)
  expect(offered[0]).toContain(PROPOSE_SKILL_TOOL)
  expect(skills.map(item => [item.name, item.external, item.reason])).toEqual([
    ['JSONL 评测排查', false, '刚才和用户一起跑通的固定套路'],
    ['外部流程', true, undefined],
  ])
})

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import type { Handoff } from '@latch-code/protocol'
import { agentDeliveryWords } from '../src/agents/model.ts'
import { ReturnedResult } from '../src/handoffs/ReturnedResult.tsx'

const handoff = {
  id: 'hf_1',
  requestId: 'request-1',
  target: { kind: 'session', sessionId: 'ses_target' },
  locale: 'zh-CN',
  sourceSessionId: 'ses_source',
  targetSessionId: 'ses_target',
  status: 'returned',
  returnScope: 'summary',
  createdAt: '2026-12-23T00:00:00.000Z',
  updatedAt: '2026-12-23T00:10:00.000Z',
  result: { summary: '接口层改好了，测试通过。', evidence: [], at: '2026-12-23T00:10:00.000Z', requestId: 'return-1' },
} satisfies Handoff

const html = (delivery?: Parameters<typeof agentDeliveryWords>[0]['agentDelivery']) =>
  renderToStaticMarkup(
    createElement(ReturnedResult, {
      handoff,
      agentDelivery: delivery ? agentDeliveryWords({ status: 'returned', agentDelivery: delivery }) : undefined,
    }),
  )

it('says on the returned result whether the dispatching Agent has it, with the reason while it waits', () => {
  // A person's own handoff has no Agent to reach: the card stays as it was.
  expect(html()).not.toContain('handoff-result-delivery')

  const carried = html({ state: 'carry', since: '2026-12-23T00:10:00.000Z', reason: 'unattended' })
  expect(carried).toContain('等你下次发消息时带给 Agent')
  expect(carried).toContain('<p class="handoff-result-reason">你不在时 Agent 不能自己开始这一轮</p>')

  const sent = html({ state: 'sent', since: '2026-12-23T00:10:00.000Z' })
  expect(sent).toContain('Agent 已收到')
  expect(sent).not.toContain('handoff-result-reason')

  const dropped = html({ state: 'dropped', since: '2026-12-23T00:10:00.000Z', reason: 'gone' })
  expect(dropped).toContain('没有交给 Agent')
  expect(dropped).toContain('Agent 或它的对话已不在')
})

const receipt = (patch: Partial<Handoff>) =>
  renderToStaticMarkup(
    createElement(ReturnedResult, {
      handoff: { ...handoff, acceptance: '不改动公开接口。\n附上测试日志。', ...patch },
      onOpenFile: () => {},
      onOpenMessage: () => {},
      onQuote: () => {},
    }),
  )

it('renders the original criteria as text, preserving distinct sources without deriving a verdict from finished work', () => {
  const withEvidence = receipt({
    returnScope: 'summary-and-evidence',
    result: {
      ...handoff.result,
      evidence: [
        { kind: 'message', messageId: 'code-1', hash: 'a'.repeat(64) },
        { kind: 'file', file: { root: 'default', path: 'logs/test.log' }, hash: 'b'.repeat(64) },
        { kind: 'withheld' },
        { kind: 'message', messageId: 'code-2', hash: 'c'.repeat(64) },
      ],
    },
  })
  expect(withEvidence).toContain('核对验收标准')
  expect(withEvidence).toContain('不改动公开接口。\n附上测试日志。')
  expect(withEvidence).toContain('2026-12-23T00:10:00.000Z')
  expect(withEvidence).toContain('1 个文件')
  expect(withEvidence).toContain('2 条消息')
  expect(withEvidence).toContain('logs/test.log')
  expect(withEvidence).toContain('代码会话消息 1')
  expect(withEvidence).toContain('代码会话消息 2')
  expect(withEvidence).toContain('无权查看')
  expect(withEvidence).not.toContain('验收通过')
  expect(withEvidence).not.toContain('a'.repeat(64))
})

const render = (source: Handoff) => renderToStaticMarkup(createElement(ReturnedResult, { handoff: source, revealAcceptance: true }))

it('splits only Host-generated reports and shows a repeated agreement exactly once outside the reply', () => {
  const acceptance = '验证超时后只重试一次，附上测试记录。'
  const summary = '结果：已完成\n约定验收标准：' + acceptance + '\n改动 1 个文件\n\n提交测试记录'
  const host: Handoff = { ...handoff, autoReturn: true, acceptance, result: { ...handoff.result, summary, byHost: true } }
  const markup = render(host)
  expect(markup.split(acceptance)).toHaveLength(2)
  expect(markup).toContain('改动 1 个文件')
  expect(markup).toContain('代码会话回复')
  expect(markup).toContain('提交测试记录')
  expect(render({ ...host, acceptance: '改动后的要求' })).toContain('约定验收标准：' + acceptance)
  const manual = render({ ...host, result: { ...handoff.result, summary } })
  expect(manual).toContain('约定验收标准：' + acceptance)
  expect(manual).not.toContain('代码会话回复')
  const quoted = render({ ...host, result: { ...handoff.result, byHost: true, summary: summary + '\n' + acceptance } })
  expect(quoted.split(acceptance)).toHaveLength(3)
  expect(
    render({
      ...host,
      locale: 'en',
      acceptance: 'Run tests',
      result: { ...handoff.result, byHost: true, summary: 'Outcome: completed\nAgreed acceptance (Done means): Run tests\n\nReport' },
    }).split('Run tests'),
  ).toHaveLength(2)
})

it('distinguishes a summary-only request, missing evidence, and evidence removed or withheld from this device', () => {
  expect(receipt({})).toContain('本次只约定交回摘要')
  expect(receipt({ returnScope: 'summary-and-evidence' })).toContain('这次没有附上证据')
  const result = { ...handoff.result, evidence: [{ kind: 'message' as const, messageId: 'code-1', hash: 'b'.repeat(64) }] }
  expect(receipt({ result })).toContain('代码会话里的一条消息')
  const hidden = receipt({ result: { ...result, summaryWithheld: true } })
  const removed = receipt({ result, contentRemoved: true })
  expect(hidden).toContain('无权查看')
  expect(removed).toContain('内容已随会话删除')
  for (const html of [hidden, removed]) {
    expect(html).not.toContain('不改动公开接口')
    expect(html).not.toContain('代码会话里的一条消息')
    expect(html).not.toContain('带入输入框')
    expect(html).not.toContain('接口层改好了')
  }
})

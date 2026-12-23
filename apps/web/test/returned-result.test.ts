import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import type { Handoff } from '@latch-code/protocol'
import { agentDeliveryWords } from '../src/agents/model.ts'
import { ReturnedResult } from '../src/handoffs/ReturnedResult.tsx'

const handoff = {
  id: 'hf_1',
  sourceSessionId: 'ses_source',
  targetSessionId: 'ses_target',
  status: 'returned',
  returnScope: 'summary',
  createdAt: '2026-12-23T00:00:00.000Z',
  updatedAt: '2026-12-23T00:10:00.000Z',
  result: { summary: '接口层改好了，测试通过。', evidence: [] },
} as unknown as Handoff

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

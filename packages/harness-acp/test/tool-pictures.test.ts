import { expect, it } from 'vitest'
import type { Message } from '@latch-code/protocol'
import type { HarnessHostOptions } from '@latch-code/sdk'
import { fakeAgent, settled } from './helpers/fake-bridge.ts'
import { storedState } from './helpers/stored.ts'

type Save = NonNullable<HarnessHostOptions['saveAttachment']>
type Step = Record<string, unknown>

const data = (name: string) => Buffer.from(`picture ${name}`).toString('base64')
const image = (name: string, mimeType = 'image/png') => ({ type: 'content', content: { type: 'image', mimeType, data: data(name) } })
const text = (value: string) => ({ type: 'content', content: { type: 'text', text: value } })
const report = (fields: Step): Step => ({ update: { sessionUpdate: 'tool_call_update', toolCallId: 'shot', ...fields } })
const begin: Step = {
  update: { sessionUpdate: 'tool_call', toolCallId: 'shot', title: 'Screenshot', kind: 'other', status: 'in_progress' },
}

/** One turn of `steps`; `refuse` names pictures the Host does not take. */
async function turn(steps: Step[], refuse: string[] = []) {
  const saved: string[] = []
  const saveAttachment: Save = async input => {
    const name = Buffer.from(input.data, 'base64').toString().replace('picture ', '')
    saved.push(name)
    if (refuse.includes(name)) throw new Error('private storage failure')
    return { id: name.padStart(22, '0'), name: `${name}.png`, kind: 'image', mime: 'image/png', size: 9, sha256: 'a'.repeat(64) }
  }
  const fixture = await fakeAgent()
  const bridge = await fixture.open({ saveAttachment })
  const sessionId = await fixture.start(bridge, `steps ${JSON.stringify(steps)}`)
  const detail = await settled(bridge, sessionId)
  return { fixture, bridge, sessionId, saved, rows: detail.messages.filter(message => message.role === 'tool') }
}
const names = (row: Message | undefined) => row?.attachments?.map(ref => ref.name.replace('.png', ''))

it('keeps the pictures of a tool’s result with its row, once, however often it is reported', async () => {
  const file = { type: 'content', content: { type: 'resource', resource: { uri: 'file:///b', mimeType: 'image/png', blob: data('b') } } }
  const { fixture, bridge, sessionId, saved, rows } = await turn([
    begin,
    report({ content: [text('Two screens'), image('a')] }),
    report({ content: [text('Two screens'), image('a'), file], rawOutput: { content: [{ data: data('a') }] } }),
    report({ status: 'completed' }),
  ])
  expect(saved).toEqual(['a', 'b'])
  expect(rows).toHaveLength(1)
  expect(names(rows[0])).toEqual(['a', 'b'])
  expect(rows[0]).toMatchObject({ state: 'completed', tool: { output: 'Two screens' } })
  await bridge.close()
  const again = await (await fixture.open()).detail(sessionId)
  expect(names(again.messages.find(message => message.role === 'tool'))).toEqual(['a', 'b'])
  // The prompt of this test holds the data, the row does not.
  const { messages } = (await storedState(fixture.dataDir)).tasks[sessionId] as { messages: Message[] }
  expect(JSON.stringify(messages.filter(message => message.role === 'tool'))).not.toContain(data('a'))
})

it('shows no raw output, which holds the same data, for a result that is only a picture', async () => {
  const { rows } = await turn([begin, report({ status: 'completed', content: [image('a')], rawOutput: { data: data('a') } })])
  expect(names(rows[0])).toEqual(['a'])
  expect(rows[0]!.tool).not.toHaveProperty('output')
})

it('says a picture was there where it could not be kept', async () => {
  const { saved, rows } = await turn(
    [
      begin,
      report({
        status: 'completed',
        content: [
          image('refused'),
          image('drawing', 'image/svg+xml'),
          { type: 'content', content: { type: 'image', mimeType: 'image/png' } },
          ...['a', 'b', 'c', 'd'].map(name => image(name)),
        ],
      }),
    ],
    ['refused'],
  )
  // Four tries a call: the Host is asked for no more.
  expect(saved).toEqual(['refused', 'a', 'b', 'c'])
  expect(names(rows[0])).toEqual(['a', 'b', 'c'])
  expect(rows[0]!.tool!.output).toBe(Array(4).fill('[图片]').join('\n'))
  expect(JSON.stringify(rows)).not.toContain('private storage failure')
})

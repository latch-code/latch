import { expect, it } from 'vitest'
import { fakeAgent, settled, until } from './helpers/fake-bridge.ts'

const text = (words: string) => [{ type: 'content', content: { type: 'text', text: words } }]
const PLAN = '# The plan\n\n- one step'

it.each([
  ['kimi', 'plan', 'default,plan,yolo,auto', 'ExitPlanMode', 'plan_approve'],
  ['droid', 'spec', 'spec,normal,auto-low,auto-medium,auto-high', 'ExitSpecMode', 'go'],
])(
  '%s’s plan, empty until it asks for approval, is in the request and stays after the answer',
  async (presetId, mode, modes, title, go) => {
    const call = { toolCallId: 'plan', title, kind: 'other' }
    const options = [
      { optionId: go, name: 'Approve', kind: 'allow_once' },
      { optionId: 'revise', name: 'Revise', kind: 'reject_once' },
    ]
    const turn = `steps ${JSON.stringify([
      { update: { ...call, sessionUpdate: 'tool_call', status: 'pending', rawInput: {} } },
      {
        request: {
          method: 'session/request_permission',
          params: { sessionId: '$SESSION', toolCall: { ...call, content: text(PLAN) }, options },
        },
      },
      { update: { sessionUpdate: 'tool_call_update', toolCallId: 'plan', status: 'completed', content: text('Answered.') } },
    ])}`
    const fixture = await fakeAgent({ FAKE_ACP_CONFIG: 'options', FAKE_ACP_MODES: modes, FAKE_ACP_INITIAL_MODE: mode }, {}, { presetId })
    const bridge = await fixture.open()
    for (const decision of ['allow', 'reject'] as const) {
      const id = await fixture.start(bridge, turn)
      const [approval] = (await until(bridge, id, detail => detail.approvals.length === 1)).approvals
      expect(JSON.parse(approval!.arguments!)).toEqual({ plan: PLAN })
      expect(approval!.options?.map(option => option.label)).toEqual(['Approve', 'Revise'])
      await bridge.decide(approval!.id, decision)
      const row = (await settled(bridge, id)).messages.find(message => message.role === 'tool')
      expect(JSON.parse(row!.tool!.input!)).toEqual({ plan: PLAN })
      expect(row!.tool!.output).toBe('Answered.')
    }
  },
)

import { randomUUID } from 'node:crypto'
import { rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { DriverTaskDetail } from '@latch-code/protocol'
import type { ToolState } from '../src/mapping.ts'
import { claudeProfile } from '../src/profiles/claude-agent.ts'
import { RETRY_META, RPC, RpcError } from '../src/protocol.ts'
import { sendWhenFree } from '../src/runtime/busy-retry.ts'
import { approvalRefused, didSomething } from '../src/runtime/endings.ts'
import type { AcpTask, Run } from '../src/runtime/types.ts'
import { retryText } from '../src/runtime/update-appliers.ts'
import { fakeAgent, settled, systemText, until } from './helpers/fake-bridge.ts'

const steps = (...list: unknown[]) => `steps ${JSON.stringify(list)}`
const update = (sessionUpdate: string, rest: object = {}) => ({ update: { sessionUpdate, ...rest } })
const MODES = { FAKE_ACP_CONFIG: 'options', FAKE_ACP_MODES: 'default,plan', FAKE_ACP_INITIAL_MODE: 'default' }
const rows = (detail: DriverTaskDetail) => detail.messages.slice(1).map(row => [row.role, row.text])

/** One turn of a fake agent, to its end. */
async function turn(prompt: string, presetId?: string, env: Record<string, string> = {}) {
  const fixture = await fakeAgent(env, {}, presetId ? { presetId } : {})
  const bridge = await fixture.open()
  return settled(bridge, await fixture.start(bridge, prompt))
}

describe('a turn that ends as cancelled', () => {
  it('though nobody stopped it, says the agent did so itself', async () => {
    for (const end of [{ stop: 'cancelled' }, { error: { code: -32800, message: 'Request cancelled' } }]) {
      const detail = await turn(steps({ say: 'half' }, end))
      expect(detail.summary.runOutcome).toBe('cancelled')
      expect(systemText(detail)).toBe('Fake 自己取消了这一轮')
    }
  })

  it('by a hook of Grok’s, says the hook’s reason', async () => {
    const _meta = {
      cancellationCategory: 'HookDenied',
      cancellationContext: { reason: 'no prompts on Fridays', hook_name: 'freeze' },
    }
    expect(systemText(await turn(steps({ stop: 'cancelled', _meta }), 'grok'))).toBe('Fake 自己取消了这一轮：no prompts on Fridays')
  })

  it('after the person refused a call or stopped it, says nothing', async () => {
    const fixture = await fakeAgent()
    const bridge = await fixture.open()
    const toolCall = { toolCallId: 'c', title: 'Run ls', kind: 'execute', status: 'pending' }
    const options = ['allow_once', 'reject_once'].map(kind => ({ optionId: kind, name: kind, kind }))
    const params = { sessionId: '$SESSION', toolCall, options }
    const ask = { request: { method: 'session/request_permission', params }, quiet: true }
    const id = await fixture.start(bridge, steps(ask, { stop: 'cancelled' }))
    const [approval] = (await until(bridge, id, detail => detail.approvals.length === 1)).approvals
    await bridge.decide(approval!.id, 'reject')
    expect((await settled(bridge, id)).summary.runOutcome).toBe('cancelled')
    await fixture.prompt(bridge, id, steps({ say: 'working' }, { wait: 5_000 }))
    await until(bridge, id, detail => detail.liveText === 'working')
    await bridge.cancel(id)
    const detail = await settled(bridge, id)
    expect(detail.summary.runOutcome).toBe('cancelled')
    expect(systemText(detail)).not.toContain('自己取消了')
  })
})

describe('a refused approval', () => {
  it('of a subagent, which outlives turns, counts in the turn it was refused in only', () => {
    const refused = (at: number) => ({ decision: { outcome: 'rejected', at: new Date(at).toISOString() } }) as ToolState
    const run = { clock: { startedAt: 2_000 }, live: { children: new Map([['c', { tools: new Map([['t', refused(1_000)]]) }]]) } }
    expect(approvalRefused(run as unknown as Run, [])).toBe(false)
    run.live.children.get('c')!.tools.set('u', refused(2_000))
    expect(approvalRefused(run as unknown as Run, [])).toBe(true)
  })
})

describe('a turn with nothing in it', () => {
  it('is told from the turns before it, whatever those held or how they went', async () => {
    const fixture = await fakeAgent()
    const bridge = await fixture.open()
    const plan = update('plan', { entries: [{ content: 'Look', status: 'pending', priority: 'medium' }] })
    const toolCall = { toolCallId: 'c', title: 'Run ls', kind: 'execute', status: 'pending' }
    const options = ['allow_once', 'reject_once'].map(kind => ({ optionId: kind, name: kind, kind }))
    const ask = { request: { method: 'session/request_permission', params: { sessionId: '$SESSION', toolCall, options } }, quiet: true }
    const id = await fixture.start(bridge, steps(plan, ask, { say: 'Fine.' }))
    const [approval] = (await until(bridge, id, detail => detail.approvals.length === 1)).approvals
    await bridge.decide(approval!.id, 'reject')
    await settled(bridge, id)
    await fixture.prompt(bridge, id, steps())
    expect((await settled(bridge, id)).messages.at(-1)).toMatchObject({ role: 'system', text: '没有返回内容' })
    await fixture.prompt(bridge, id, steps({ stop: 'cancelled' }))
    expect((await settled(bridge, id)).messages.at(-1)).toMatchObject({ role: 'system', text: 'Fake 自己取消了这一轮' })
  })

  it('says so, and stays completed', async () => {
    const detail = await turn(
      steps(update('session_info_update', { title: 'A name' }), update('agent_message_chunk', { content: { type: 'text', text: '' } })),
    )
    expect(detail.summary.runOutcome).toBe('completed')
    expect(rows(detail)).toEqual([['system', '没有返回内容']])
    expect(detail.messages.at(-1)!.state).toBeUndefined()
  })

  it.each([
    ['a thought', update('agent_thought_chunk', { content: { type: 'text', text: 'Hm.' } })],
    ['a call', update('tool_call', { toolCallId: 't', title: 'ls', status: 'completed' })],
    ['a plan', update('plan', { entries: [{ content: 'Look', status: 'pending', priority: 'medium' }] })],
    ['another mode', update('current_mode_update', { currentModeId: 'plan' })],
    ['a compaction', update('compaction_update', { compactionId: 'c', status: 'completed' })],
  ])('is not one that left %s', async (_name, step) => {
    expect(systemText(await turn(steps(step), undefined, MODES))).not.toContain('没有返回内容')
  })

  it('is not one that changed the goal', () => {
    const task = { goal: { objective: 'Ship', status: 'active' } } as AcpTask
    expect(didSomething({ before: { goal: undefined, mode: undefined } } as Run, task)).toBe(true)
    expect(didSomething({ before: { goal: task.goal, mode: undefined } } as Run, task)).toBe(false)
  })
})

describe('a notice in the middle of a reply', () => {
  const notice = (severity: string) => update('notice', { severity, title: 'Low on space' })

  it('waits for the end of that piece of it', async () => {
    const call = update('tool_call', { toolCallId: 't', title: 'ls', status: 'completed' })
    const detail = await turn(steps({ say: '```ts\na' }, notice('warning'), { say: '\nb\n```' }, call, { say: 'Done.' }, notice('info')))
    expect(rows(detail)).toEqual([
      ['assistant', '```ts\na\nb\n```'],
      ['system', 'Fake 警告：Low on space'],
      ['tool', 'ls'],
      ['assistant', 'Done.'],
      ['system', 'Fake 提示：Low on space'],
    ])
  })

  it('is shown at once where it is an error, after those that waited', async () => {
    const detail = await turn(steps({ say: 'one' }, notice('info'), notice('error'), { say: 'two' }))
    expect(rows(detail)).toEqual([
      ['assistant', 'one'],
      ['system', 'Fake 提示：Low on space'],
      ['system', 'Fake 报告错误：Low on space'],
      ['assistant', 'two'],
    ])
  })
})

describe('a prompt refused because the agent is busy', () => {
  const KIMI = { code: -32600, message: 'Another turn is running', data: { code: 'turn.agent_busy' } }
  const OMP = { code: -32003, message: 'Session is busy', data: { reason: 'session_busy' } }

  async function answering(presetId: string, ...replies: unknown[]) {
    const queue = join(tmpdir(), `latch-replies-${randomUUID()}.json`)
    onTestFinished(() => rm(queue, { force: true }))
    await writeFile(queue, JSON.stringify(replies))
    const agent = await fakeAgent({ FAKE_ACP_REPLY_QUEUE: queue }, {}, { presetId })
    const bridge = await agent.open()
    const id = await agent.start(bridge, 'hello')
    const prompts = async () => (await agent.log()).filter(entry => entry.event === 'recv' && entry.method === 'session/prompt').length
    return { bridge, id, prompts }
  }

  it.each([
    ['kimi', KIMI],
    ['omp', OMP],
  ])('is sent again once %s is free, as the one message it is', async (presetId, refuse) => {
    const { bridge, id, prompts } = await answering(presetId, { refuse }, 'Here.')
    const detail = await settled(bridge, id)
    expect(rows(detail)).toEqual([['assistant', 'Here.']])
    expect(await prompts()).toBe(2)
  })

  it('is not sent again after a stop, which is answered at once, nor for another refusal', async () => {
    const stopped = await answering('kimi', { refuse: KIMI }, 'never')
    await vi.waitFor(async () => expect(await stopped.prompts()).toBe(1))
    await stopped.bridge.cancel(stopped.id)
    const detail = await settled(stopped.bridge, stopped.id, 500)
    expect(detail.summary.runOutcome).toBe('cancelled')
    expect(rows(detail)).toEqual([])
    expect(await stopped.prompts()).toBe(1)
    const other = await answering('kimi', { refuse: { ...KIMI, data: { code: 'turn.invalid' } } }, 'never')
    expect((await settled(other.bridge, other.id)).summary.runOutcome).toBe('failed')
    expect(await other.prompts()).toBe(1)
  })

  it('is given up after four more tries, and at the first sign of the turn', async () => {
    const busy = new RpcError(-32600, 'busy')
    const send = vi.fn(() => Promise.reject(busy))
    const refused = (error: RpcError) => error === busy
    await expect(sendWhenFree({} as Run, refused, send, [0, 0, 0, 0])).rejects.toBe(busy)
    expect(send).toHaveBeenCalledTimes(5)
    await expect(sendWhenFree({ firstOutputAt: 1 } as Run, refused, send, [0])).rejects.toBe(busy)
    expect(send).toHaveBeenCalledTimes(6)
    await expect(sendWhenFree({ cancelRequested: true } as Run, refused, send, [0])).rejects.toMatchObject({ code: RPC.cancelled })
    expect(send).toHaveBeenCalledTimes(7)
  })
})

describe('a model call that is tried again', () => {
  const OPENCODE = { FAKE_ACP_CONFIG: 'legacy' }
  const retry = (attempt: number, message = 'Rate limited') => {
    const nextRetryAt = new Date(Date.now() + 30_000).toISOString()
    const body = 'never shown'
    return update('session_info_update', { _meta: { 'opencode/retry': { attempt, nextRetryAt, error: { message, response: { body } } } } })
  }
  const tryAgain = update('session_info_update', { _meta: { 'opencode/retry': null } })

  it('is one line, patched in place, that a stop takes away', async () => {
    const fixture = await fakeAgent(OPENCODE, {}, { presetId: 'opencode' })
    const bridge = await fixture.open()
    const token = `lmg1.${'a'.repeat(43)}`
    const id = await fixture.start(bridge, steps({ say: 'half' }, retry(2), tryAgain, retry(3, `Bad key\n${token}`), { wait: 60_000 }))
    const shown = await until(bridge, id, detail => systemText(detail).includes('Bad key'))
    expect(rows(shown)).toEqual([
      ['assistant', 'half'],
      ['system', expect.stringMatching(/^Fake 重试（第 2 次，等待 \d+ 秒）：Bad key \S*$/u)],
    ])
    expect(systemText(shown)).not.toContain(token)
    await bridge.cancel(id)
    expect(rows(await settled(bridge, id))).toEqual([['assistant', 'half']])
  })

  it('goes with the next output, and stays where another row came after it', async () => {
    expect(rows(await turn(steps(retry(2), tryAgain, { say: 'Done.' }), 'opencode', OPENCODE))).toEqual([['assistant', 'Done.']])
    const notice = update('notice', { severity: 'info', title: 'Low on space' })
    const kept = rows(await turn(steps(retry(2), notice, retry(3), { say: 'Done.' }), 'opencode', OPENCODE))
    expect(kept.map(([role, text]) => [role, text!.split('（')[0]])).toEqual([
      ['system', 'Fake 重试'],
      ['system', 'Fake 提示：Low on space'],
      ['assistant', 'Done.'],
    ])
  })

  it('for too long ends a run nobody started by hand, with the reason, and never a person’s', async () => {
    const fixture = await fakeAgent(OPENCODE, { unattendedRetryMs: 50 }, { presetId: 'opencode' })
    const bridge = await fixture.open()
    const forever = steps({ say: 'half' }, retry(1), { wait: 60_000 })
    const agentContext = { instructions: '', revision: 'r', unattended: true as const }
    const scheduled = await settled(bridge, await fixture.start(bridge, forever, { agentContext }))
    expect(scheduled.summary.runOutcome).toBe('cancelled')
    expect(rows(scheduled)).toEqual([
      ['assistant', 'half'],
      ['system', 'Fake 重试了 0 分钟仍没有回复，这一轮无人值守，已停止。'],
    ])
    await fixture.prompt(bridge, scheduled.summary.id, steps(retry(1), { wait: 300 }, { say: 'Back.' }))
    const mine = await settled(bridge, scheduled.summary.id)
    expect(mine.summary.runOutcome).toBe('completed')
    await fixture.prompt(bridge, mine.summary.id, steps(retry(1), { wait: 60_000 }), { unattended: true })
    expect((await settled(bridge, mine.summary.id)).summary.runOutcome).toBe('cancelled')
  })

  it('of Claude’s names how many there are at most', async () => {
    const report = { attempt: 2, of: 5, waitMs: 2_500, reason: 'overloaded' }
    expect(claudeProfile.readRetry!({ sessionUpdate: 'session_info_update', _meta: { [RETRY_META]: report } })).toEqual(report)
    expect(claudeProfile.readRetry!({ sessionUpdate: 'session_info_update', title: 'A name' })).toBeUndefined()
    expect(retryText(report, 'Claude')).toBe('Claude 重试（第 2/5 次，等待 3 秒）：overloaded')
    expect(retryText({ waitMs: 5 * 3_600_000 }, 'Claude')).toBe('Claude 重试（等待 300 分钟）')
  })
})

describe('an error about the login', () => {
  const failing = async (presetId: string, error: object) => {
    const { summary } = await turn(steps({ error }), presetId)
    return [summary.runOutcome, summary.runEnd?.reason]
  }

  it('of Kiro’s is none where it names another kind', async () => {
    const error = (data?: object) => ({ code: RPC.authRequired, message: 'Kiro could not answer', data })
    expect(await failing('kiro', error({ errorType: 'ModelStreamError', retryErrorType: 'connection_reset' }))).toEqual([
      'failed',
      undefined,
    ])
    expect(await failing('kiro', error({ errorType: 'ModelRegistryUnauthenticatedError' }))).toEqual(['failed', 'login-required'])
    expect(await failing('kiro', error())).toEqual(['failed', 'login-required'])
  })

  it('of Grok’s is one where it says so as an internal error, whole', async () => {
    const error = (said: string) => ({ code: RPC.internal, message: 'Internal error', data: { message: said } })
    const sentence = 'Your session has expired. Run `grok login` to sign in again.'
    expect(await failing('grok', error(sentence))).toEqual(['failed', 'login-required'])
    expect(await failing('grok', error(`The page says: ${sentence}`))).toEqual(['failed', undefined])
  })
})

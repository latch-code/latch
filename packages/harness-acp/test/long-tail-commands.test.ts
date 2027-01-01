import { describe, expect, it } from 'vitest'
import type { Bridge } from '@latch-code/sdk'
import { HARNESS_PROFILES } from '../src/profiles/index.ts'
import { commandCall, refusedCommand, type ListedCommand } from '../src/runtime/command-policy.ts'
import { fakeAgent, settled, systemText, until } from './helpers/fake-bridge.ts'

type Fixture = Awaited<ReturnType<typeof fakeAgent>>

/** Why this prompt would be refused, and the control named instead; undefined: it is sent. */
function refusal(presetId: string, prompt: string, listed: ListedCommand = {}) {
  const policy = HARNESS_PROFILES.get(presetId)!.commands
  const call = commandCall(policy, prompt)!
  const rule = refusedCommand(policy, call.name, call.args, listed)
  return rule && [rule.why, ...(rule.instead ? [rule.instead] : [])].join(' ')
}

const listed = (...names: string[]) => ({
  FAKE_ACP_COMMANDS: JSON.stringify(names.map(name => ({ name, description: name }))),
  FAKE_ACP_SETUP_COMMANDS: '1',
})
const fake = (presetId: string, env: Record<string, string> = {}) => fakeAgent({ FAKE_ACP_CONFIG: 'options', ...env }, {}, { presetId })

/** What the agent was sent, and the session it went to. */
const prompted = async (fixture: Fixture) =>
  (await fixture.log())
    .filter(entry => entry.event === 'recv' && entry.method === 'session/prompt')
    .map(entry => entry.params as { sessionId: string; prompt: Array<{ text: string }> })
const texts = async (fixture: Fixture) => (await prompted(fixture)).map(({ prompt }) => prompt.map(block => block.text).join('|'))

async function send(fixture: Fixture, bridge: Bridge, id: string, prompt: string) {
  await fixture.prompt(bridge, id, prompt)
  return settled(bridge, id)
}

describe('a command with parts Latch does not send', () => {
  it('OMP: by its first word, after a space or a colon', () => {
    expect(refusal('omp', '/session')).toBeUndefined()
    expect(refusal('omp', '/session info')).toBeUndefined()
    expect(refusal('omp', '/session delete')).toBe('session delete')
    expect(refusal('omp', '/session:delete')).toBe('session delete')
    expect(refusal('omp', '/session:pin 2')).toBe('login account')
    expect(refusal('omp', '/text-tools status')).toBeUndefined()
    expect(refusal('omp', '/text-tools:on')).toBe('mode')
    expect(refusal('omp', '/modelpreset list')).toBeUndefined()
    expect(refusal('omp', '/modelpreset save fast')).toBe('settings model')
    expect(refusal('omp', '/share')).toBe('publish')
    expect(refusal('omp', '/stats --port 4000')).toBeUndefined()
    expect(refusal('omp', '/stats --port 4000 --host 0.0.0.0')).toBe('publish')
    expect(refusal('omp', '/plan the parser')).toBeUndefined()
  })

  it('Mistral Vibe: in any case, its MCP status excepted', () => {
    expect(refusal('mistral-vibe', '/mcp status')).toBeUndefined()
    expect(refusal('mistral-vibe', '/MCP Login github')).toBe('login account')
    expect(refusal('mistral-vibe', '/Proxy-Setup HTTP_PROXY x')).toBe('settings')
  })

  it('Hermes: in any case, what it only shows excepted', () => {
    expect(refusal('hermes', '/YOLO')).toBe('mode permission')
    expect(refusal('hermes', '/busy status')).toBeUndefined()
    expect(refusal('hermes', '/busy queue')).toBe('settings')
    expect(refusal('hermes', '/memory pending')).toBeUndefined()
    expect(refusal('hermes', '/memory approval off')).toBe('settings')
    expect(refusal('hermes', '/model opus')).toBeUndefined()
    expect(refusal('hermes', '/model opus --global')).toBe('settings model')
  })

  it('Kiro: by what it does, and otherwise as a command of its terminal', () => {
    expect(refusal('kiro', '/tools trust-all', 'absent')).toBe('mode')
    expect(refusal('kiro', '/tools', 'absent')).toBe('terminal')
    expect(refusal('kiro', '/mcp logout x', 'absent')).toBe('login')
    expect(refusal('kiro', '/mcp', 'absent')).toBe('terminal mcp')
  })

  it('CodeBuddy: a review that posts what it finds, whoever wrote the command', () => {
    expect(refusal('codebuddy', '/code-review high')).toBeUndefined()
    expect(refusal('codebuddy', '/code-review high --comment', { scope: 'project' })).toBe('publish')
  })

  it('Devin: its modes, the one it takes for a single question included', () => {
    expect(refusal('devin', '/compact')).toBeUndefined()
    expect(refusal('devin', '/ask what is this')).toBe('mode permission')
    expect(refusal('devin', '/bypass fix it')).toBe('mode permission')
    expect(refusal('devin', '/add-dir /srv')).toBe('folders folders')
  })
})

describe('a command the list lacks', () => {
  it.each(['kimi', 'kilo', 'mimo', 'omp', 'mistral-vibe', 'droid', 'devin', 'qoder'])(
    '%s: names the control that does it, and nothing reaches the model',
    async presetId => {
      const fixture = await fake(presetId, listed('init'))
      const bridge = await fixture.open()
      const id = await fixture.start(bridge, '/new')
      const detail = await settled(bridge, id)
      expect(detail.summary.status).toBe('failed')
      expect(systemText(detail)).toBe('/new 只能在终端里使用，没有发送。请新建会话。')
      await send(fixture, bridge, id, '/init')
      expect(await texts(fixture)).toEqual(['/init'])
    },
  )

  it('is sent when the harness runs it unlisted, and offered where Latch knows that it does', async () => {
    const fixture = await fake('kilo', listed('init'))
    const bridge = await fixture.open()
    const id = await fixture.start(bridge, '/compact')
    expect((await settled(bridge, id)).commands?.map(command => command.name)).toEqual(['compact', 'init'])
    expect(await texts(fixture)).toEqual(['/compact'])
    // One of that name in its list is the one it runs.
    const own = await fake('kilo', {
      ...listed(),
      FAKE_ACP_COMMANDS: JSON.stringify([{ name: 'init' }, { name: 'compact', description: 'mine' }]),
    })
    const other = await own.open()
    const session = await settled(other, await own.start(other, 'hello'))
    expect(session.commands?.map(({ name, description }) => [name, description])).toEqual([
      ['init', undefined],
      ['compact', 'mine'],
    ])
  })

  it('Cline: is refused though it never sends a list, while a path is a message', async () => {
    const fixture = await fake('cline')
    const bridge = await fixture.open()
    await expect(fixture.start(bridge, '/fork')).rejects.toMatchObject({
      code: 'command-refused',
      details: { why: 'terminal', instead: 'fork' },
    })
    await settled(bridge, await fixture.start(bridge, '/etc/hosts is odd'))
    expect((await texts(fixture))[0]).toContain('/etc/hosts is odd')
  })
})

describe('the menu', () => {
  it('leaves out what does nothing there and what is refused; what does nothing is still sent when typed', async () => {
    const fixture = await fake('mistral-vibe', listed('compact', 'teleport', 'mcp', 'proxy-setup'))
    const bridge = await fixture.open()
    const id = await fixture.start(bridge, 'hello')
    expect((await settled(bridge, id)).commands?.map(command => command.name)).toEqual(['compact', 'mcp'])
    await send(fixture, bridge, id, '/teleport')
    expect((await texts(fixture)).at(-1)).toBe('/teleport')
    await expect(fixture.prompt(bridge, id, '/proxy-setup')).rejects.toMatchObject({
      code: 'command-refused',
      details: { why: 'settings' },
    })
  })
})

describe('a command that empties the conversation', () => {
  it.each([
    ['hermes', '/RESET'],
    ['codebuddy', '/clear'],
  ])('%s: the next message begins a session of its own', async (presetId, command) => {
    const name = command.slice(1).toLowerCase()
    const fixture = await fake(presetId, {
      ...listed('reset', 'clear'),
      FAKE_ACP_COMMAND_STEPS: JSON.stringify({ [name]: [], [command.slice(1)]: [] }),
    })
    const bridge = await fixture.open()
    const id = await fixture.start(bridge, 'one')
    await settled(bridge, id)
    await send(fixture, bridge, id, command)
    await send(fixture, bridge, id, 'two')
    const sessions = (await prompted(fixture)).map(({ sessionId }) => sessionId)
    expect(sessions).toHaveLength(3)
    expect(sessions[1]).toBe(sessions[0])
    expect(sessions[2]).not.toBe(sessions[0])
  })
})

describe('Hermes’s modes', () => {
  const HERMES = { FAKE_ACP_MODES: 'ask,workspace_session,session', FAKE_ACP_INITIAL_MODE: 'ask', FAKE_ACP_CAPS: 'resume' }
  const report = (currentModeId: string) => `steps ${JSON.stringify([{ update: { sessionUpdate: 'current_mode_update', currentModeId } }])}`
  const reported = async (currentModeId: string) => {
    const fixture = await fake('hermes', HERMES)
    const bridge = await fixture.open()
    const id = await fixture.start(bridge, report(currentModeId))
    return { detail: await settled(bridge, id), again: () => fixture.prompt(bridge, id, 'more') }
  }

  it('reads a report of the mode it is in as that mode', async () => {
    const { detail, again } = await reported('default')
    expect(detail.config?.find(option => option.id === 'mode')?.currentValue).toBe('ask')
    await again()
  })

  it.each([
    ['dont_ask', 'session'],
    ['something_new', 'something_new'],
  ])('ends the session’s input at %s, which nobody chose', async (id, shown) => {
    const { detail, again } = await reported(id)
    expect(detail.config?.find(option => option.id === 'mode')?.currentValue).toBe(shown)
    await expect(again()).rejects.toMatchObject({ status: 409 })
  })
})

describe('Cline', () => {
  it('shows neither of the options that reach past the session, and is not taken for one with MCP servers', async () => {
    const fixture = await fake('cline')
    const bridge = await fixture.open()
    const select = (id: string, values: string[]) => ({
      id,
      name: id,
      type: 'select',
      currentValue: values[0],
      options: values.map(value => ({ value, name: value })),
    })
    const configOptions = [select('model', ['small', 'large']), select('auto_approve', ['off', 'on']), select('organization', ['a', 'b'])]
    const update = { sessionUpdate: 'config_option_update', configOptions }
    const id = await fixture.start(bridge, `steps ${JSON.stringify([{ update }])}`)
    expect((await settled(bridge, id)).config?.map(option => option.id)).toEqual(['model'])
    await expect(bridge.setConfig!(id, 'auto_approve', 'on')).rejects.toMatchObject({ code: 'config-not-found' })
    expect(fixture.driver.skills).toBeUndefined()
    expect((await fake('kilo')).driver.skills).toBe('server')
  })
})

describe('Devin', () => {
  it('never offers the plan answer that approves everything after it', async () => {
    const fixture = await fake('devin')
    const bridge = await fixture.open()
    const id = await fixture.start(
      bridge,
      `steps ${JSON.stringify([
        {
          request: {
            method: 'session/request_permission',
            params: {
              sessionId: '$SESSION',
              toolCall: { toolCallId: 'plan', title: 'Go on with the plan', kind: 'other', status: 'pending' },
              options: [
                { optionId: 'plan_accept', name: 'Yes', kind: 'allow_once' },
                { optionId: 'plan_bypass', name: 'Yes, and bypass permissions', kind: 'allow_once' },
                { optionId: 'plan_reject', name: 'No', kind: 'reject_once' },
              ],
            },
          },
        },
      ])}`,
    )
    const waiting = await until(bridge, id, detail => detail.approvals.length === 1)
    expect(JSON.stringify(waiting.approvals)).toContain('plan_accept')
    expect(JSON.stringify(waiting.approvals)).not.toContain('plan_bypass')
    await bridge.decide(waiting.approvals[0]!.id, 'reject')
    await settled(bridge, id)
  })
})

it('Cline: is not sent pictures, which it says it takes and then drops', async () => {
  for (const [presetId, images] of [
    ['cline', false],
    ['kilo', true],
  ] as const) {
    const fixture = await fake(presetId, { FAKE_ACP_CAPS: 'images,embedded' })
    const bridge = await fixture.open()
    await settled(bridge, await fixture.start(bridge, 'hello'))
    expect(bridge.promptCapabilities!(), presetId).toEqual({ images, text: true })
  }
})

describe('the tokens a turn reports', () => {
  it.each([
    ['omp', 60],
    // Its count is the turn's last model call alone, so none is shown for the turn.
    ['kilo', undefined],
    ['mimo', undefined],
    // Its count is the whole session's each time.
    ['hermes', 30],
    // Not known to leave the cached part out.
    ['mistral-vibe', 20],
  ])('%s: two turns make %s of input, the cached part counted', async (presetId, inputTokens) => {
    const usage = { totalTokens: 50, inputTokens: 10, cachedReadTokens: 20, outputTokens: 20 }
    const fixture = await fake(presetId, { FAKE_ACP_USAGE: JSON.stringify(usage) })
    const bridge = await fixture.open()
    const id = await fixture.start(bridge, 'plan')
    await settled(bridge, id)
    expect((await send(fixture, bridge, id, 'plan')).summary.usage?.inputTokens).toBe(inputTokens)
  })
})

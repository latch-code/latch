import { describe, expect, it, vi } from 'vitest'
import { BACKGROUND_UPDATE, FORK_METHOD, MESSAGE_REPLACED_UPDATE, PROTOCOL_VERSION, RpcError } from '../src/protocol.ts'
import { AcpV2Adapter } from '../src/wires/acp-v2.ts'
import { AcpWire } from '../src/wires/acp.ts'
import { OwnWork } from '../src/wires/own-work.ts'
import type { WireHandlers } from '../src/wires/types.ts'
import { assistantText, fakeAgent, settled, systemText, until } from './helpers/fake-bridge.ts'

/** The handlers the runtime gave each process, newest last. */
const opened = vi.hoisted(() => [] as WireHandlers[])

vi.mock('../src/wires/index.ts', async original => {
  const module = await original<typeof import('../src/wires/index.ts')>()
  return {
    ...module,
    openWire: (...args: Parameters<typeof module.openWire>) => {
      opened.push(args[2])
      return module.openWire(...args)
    },
  }
})

type Step = Record<string, unknown>
const V2 = { FAKE_ACP_V2: '1' }
const base64 = (text: string | Buffer) => Buffer.from(text).toString('base64')
const text = (value: string) => ({ type: 'text', text: value })
const say = (messageId: string, value: string | null): Step => ({
  update: { sessionUpdate: 'agent_message', messageId, content: value === null ? null : [text(value)] },
})
const chunk = (messageId: string, value: string): Step => ({
  update: { sessionUpdate: 'agent_message_chunk', messageId, content: text(value) },
})
const call = (fields: Step): Step => ({ update: { sessionUpdate: 'tool_call_update', toolCallId: 'c1', ...fields } })
const terminal = (fields: Step): Step => ({ update: { sessionUpdate: 'terminal_update', terminalId: 't1', ...fields } })
const prints = (data: string | Buffer): Step => ({
  update: { sessionUpdate: 'terminal_output_chunk', terminalId: 't1', data: base64(data) },
})

/** One turn of `steps` over ACP v2. */
async function turn(steps: Step[], env: Record<string, string> = {}) {
  const fixture = await fakeAgent({ ...V2, ...env })
  const bridge = await fixture.open()
  const id = await fixture.start(bridge, `steps ${JSON.stringify(steps)}`)
  const detail = await settled(bridge, id)
  return { fixture, bridge, id, detail, tools: detail.messages.filter(message => message.role === 'tool') }
}
const replies = (detail: Awaited<ReturnType<typeof settled>>) =>
  detail.messages.filter(message => message.role === 'assistant').map(message => message.text)

const adapter = () =>
  new AcpV2Adapter(
    new OwnWork(
      async () => false,
      () => {},
      () => {},
    ),
    () => {},
  )
/** What the runtime is told of one update. */
const told = (wire: AcpV2Adapter, update: Step, sessionId = 's1') =>
  wire
    .translateInboundNotification('session/update', { sessionId, update })
    .map(item => (item.params as { update: Record<string, unknown> }).update)

describe('what an ACP v2 agent offers', () => {
  it('reads logins, forks and titles as it announces them', () => {
    const terminalLogin = { type: 'terminal', methodId: 'login', name: 'Log in', args: ['login'] }
    const result = adapter().translateResponse('initialize', {
      protocolVersion: 2,
      capabilities: { session: { fork: {}, title: {} } },
      authMethods: [
        {
          ...terminalLogin,
          env: [
            { name: 'VIA', value: 'a' },
            { name: 'VIA', value: 'b' },
          ],
        },
      ],
    })
    expect(result).toMatchObject({
      agentCapabilities: { sessionCapabilities: { fork: {}, title: {} } },
      authMethods: [{ id: 'login', type: 'terminal', args: ['login'], env: { VIA: 'b' } }],
    })
  })

  it('reads options under their headings, and only commands a person runs with a slash', () => {
    const configOptions = [
      {
        configId: 'model',
        name: 'Model',
        type: 'select',
        currentValue: 'a',
        options: [{ groupId: 'large', name: 'Large', options: [{ value: 'a', name: 'A' }] }],
      },
    ]
    const availableCommands = [
      { type: 'command', name: 'init', description: 'Init' },
      { type: 'skill', name: 'review', description: 'Review' },
      { type: '_custom', name: 'other', description: 'Other' },
    ]
    const options = [expect.objectContaining({ id: 'model', options: [expect.objectContaining({ group: 'large', name: 'Large' })] })]
    const commands = [{ name: 'init', description: 'Init' }]
    const wire = adapter()
    for (const method of ['session/new', 'session/resume', 'session/fork'])
      expect(wire.translateResponse(method, { sessionId: 's1', configOptions, availableCommands })).toEqual({
        sessionId: 's1',
        configOptions: options,
        availableCommands: commands,
      })
    expect(told(wire, { sessionUpdate: 'config_option_update', configOptions })).toEqual([
      { sessionUpdate: 'config_option_update', configOptions: options },
    ])
    expect(told(wire, { sessionUpdate: 'available_commands_update', availableCommands })).toEqual([
      { sessionUpdate: 'available_commands_update', availableCommands: commands },
    ])
  })

  it('asks for a replay from the start, and names the kind of each MCP server', () => {
    const stdio = { name: 'tools', command: '/bin/tools', args: [], env: [] }
    const http = { type: 'http', name: 'web', url: 'http://127.0.0.1:1', headers: [] }
    expect(adapter().translateOutbound('session/load', { sessionId: 's1', cwd: '/w', mcpServers: [stdio, http] })).toEqual({
      method: 'session/resume',
      params: { sessionId: 's1', cwd: '/w', mcpServers: [{ type: 'stdio', ...stdio }, http], replayFrom: { type: 'start' } },
    })
  })

  it.each([
    ['refusing v1', "message.params.protocolVersion !== 2 ? { error: { code: -32022, message: 'no', data: { supported: [2] } } } : "],
    ['answering v1 with v2', ''],
  ])('forks and renames a session, %s', async (_name, refusal) => {
    const code = `require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const message = JSON.parse(line)
      const reply = message.method === 'initialize'
        ? ${refusal}{ result: { protocolVersion: 2, capabilities: { session: { fork: {}, title: {} } } } }
        : { result: { sessionId: 'copy', asked: message.method } }
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, ...reply }) + '\\n')
    })`
    const wire = AcpWire.spawn(
      { command: process.execPath, args: ['-e', code], cwd: process.cwd(), env: {}, maxLineBytes: 1 << 20, redact: value => value },
      { request: async () => ({}), notification: () => {}, exit: () => {} },
    )
    try {
      await wire.request('initialize', { protocolVersion: PROTOCOL_VERSION }, 5_000)
      expect(wire).toMatchObject({ forks: true, renames: true })
      expect(await wire.request(FORK_METHOD, { sessionId: 's1', cwd: process.cwd(), mcpServers: [], whole: true })).toMatchObject({
        sessionId: 'copy',
        asked: 'session/fork',
      })
      expect(await wire.request('session/set_title', { sessionId: 's1', title: 'New' })).toMatchObject({ asked: 'session/set_title' })
    } finally {
      await wire.stop('kill', 0)
    }
  })

  it('takes the commands of a new session from its answer, and an option the agent changes itself', async () => {
    const commands = [
      { type: 'command', name: 'init', description: 'Init' },
      { type: 'skill', name: 'review', description: 'Review' },
    ]
    const option = { configId: 'model', name: 'Model', category: 'model', type: 'select', options: [{ value: 'large', name: 'Large' }] }
    const { detail } = await turn(
      [{ update: { sessionUpdate: 'config_option_update', configOptions: [{ ...option, currentValue: 'large' }] } }],
      { FAKE_ACP_SETUP_COMMANDS: 'response', FAKE_ACP_COMMANDS: JSON.stringify(commands), FAKE_ACP_CONFIG: 'options' },
    )
    expect(detail.commands?.map(command => command.name)).toEqual(['init'])
    expect(detail.config).toEqual([expect.objectContaining({ id: 'model', currentValue: 'large' })])
  })
})

describe('an ACP v2 turn that ends with an error', () => {
  it('leads to the login when that is what it lacks', async () => {
    const { detail } = await turn([], { FAKE_ACP_AUTH: 'prompt' })
    expect(detail.summary).toMatchObject({ status: 'failed', runEnd: { reason: 'login-required' } })
  })

  it('keeps the agent’s code, words and data', async () => {
    const wire = adapter()
    const error = { code: -32002, message: 'Gone', data: { why: 'cleaned' } }
    const ends = async (reported: unknown) => {
      const done = wire.prompt('session/prompt', { sessionId: 's1', prompt: [] }, async () => ({ messageId: 'm' }))
      await vi.waitFor(() => expect(Reflect.get(wire, 'prompts').size).toBe(1))
      told(wire, { sessionUpdate: 'state_update', state: 'idle', stopReason: 'error', error: reported })
      return done.catch(failure => failure as RpcError)
    }
    expect(await ends(error)).toMatchObject(error)
    expect(await ends(null)).toMatchObject({ code: -32603 })
  })
})

describe('what an ACP v2 agent goes on with in the background', () => {
  it('is listed by what it said of each, and stopped alone while it says that can be', async () => {
    const wire = adapter()
    const work = (update: Step) =>
      wire.translateInboundNotification('session/update', { sessionId: 's1', update }).find(({ method }) => method === BACKGROUND_UPDATE)
        ?.params
    const state = (background?: unknown) => work({ sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn', background })
    const cancel = { capabilities: { cancel: {} } }
    expect(work({ sessionUpdate: 'terminal_update', terminalId: 't1', command: 'npm run dev', ...cancel })).toBeUndefined()
    told(wire, { sessionUpdate: 'tool_call_update', toolCallId: 'c1', title: 'Serve', content: [{ type: 'terminal', terminalId: 't1' }] })
    told(wire, { sessionUpdate: 'tool_call_update', toolCallId: 'c2', title: 'Look again tomorrow', status: 'paused' })
    const listed = [
      { type: 'terminal', terminalId: 't1' },
      { type: 'tool_call', toolCallId: 'c2' },
      { type: 'subagent', sessionId: 'child' },
      { type: 'later' },
    ]
    const terminal = { id: 'terminal:t1', kind: 'command', label: 'npm run dev', toolCallId: 'c1' }
    const others = [
      { id: 'tool_call:c2', kind: 'timer', label: 'Look again tomorrow', toolCallId: 'c2' },
      { id: 'unknown:3', kind: 'task', label: '' },
    ]
    expect(state(listed)).toEqual({ sessionId: 's1', work: [{ ...terminal, stoppable: true }, ...others] })
    expect(wire.cancelWork('s1', 'terminal:t1')).toEqual({ method: 'terminal/cancel', params: { sessionId: 's1', terminalId: 't1' } })
    expect(wire.cancelWork('s2', 'terminal:t1')).toBeUndefined()
    expect(wire.cancelWork('s1', 'tool_call:c2')).toBeUndefined()
    expect(work({ sessionUpdate: 'tool_call_update', toolCallId: 'c2', ...cancel })).toMatchObject({ work: [{}, { stoppable: true }, {}] })
    expect(wire.cancelWork('s1', 'tool_call:c2')).toEqual({ method: 'tool_call/cancel', params: { sessionId: 's1', toolCallId: 'c2' } })
    expect(work({ sessionUpdate: 'terminal_update', terminalId: 't1', capabilities: null })).toMatchObject({ work: [terminal, {}, {}] })
    expect(wire.cancelWork('s1', 'terminal:t1')).toBeUndefined()
    expect(state()).toEqual({ sessionId: 's1', work: [] })
    expect(state()).toBeUndefined()
  })

  it('shows in the session with the call that began it, and is stopped there', async () => {
    const { fixture, bridge, id, detail, tools } = await turn(
      [
        terminal({ command: 'npm run dev', capabilities: { cancel: {} } }),
        call({ title: 'Serve', status: 'completed', content: [{ type: 'terminal', terminalId: 't1' }] }),
      ],
      {
        FAKE_ACP_ANSWERS: JSON.stringify({ 'terminal/cancel': { result: {} } }),
        FAKE_ACP_V2_BACKGROUND: JSON.stringify([{ type: 'terminal', terminalId: 't1' }]),
      },
    )
    const work = { id: 'terminal:t1', kind: 'command', label: 'npm run dev', messageId: tools[0]!.id, stoppable: true }
    expect(detail.background).toMatchObject([work])
    expect(await bridge.stopBackground!(id, 'terminal:t1')).toBe(true)
    expect((await bridge.detail(id)).background).toMatchObject([{ ...work, stopping: true }])
    expect((await fixture.log()).map(entry => entry.method)).toContain('terminal/cancel')
  })
})

describe('a message ACP v2 sends whole', () => {
  it('is not said twice after it was streamed, and goes on where it only grew', async () => {
    const { detail } = await turn([
      chunk('m1', 'Hel'),
      chunk('m1', 'lo'),
      say('m1', 'Hello'),
      say('m1', 'Hello world'),
      { update: { sessionUpdate: 'agent_message', messageId: 'm1' } },
    ])
    expect(replies(detail)).toEqual(['Hello world'])
  })

  it('replaces what was said, in the open reply and in a row that stands', async () => {
    const { detail } = await turn([
      say('m1', 'first draft'),
      { update: { sessionUpdate: 'agent_thought', messageId: 'm1', content: [text('a thought')] } },
      say('m2', 'second'),
      say('m1', 'final'),
      say('m2', 'other'),
      { update: { sessionUpdate: 'agent_thought', messageId: 'm1', content: [text('better')] } },
    ])
    expect(detail.messages.filter(message => message.role === 'assistant')).toEqual([
      expect.objectContaining({ id: 'msg:m1', text: 'final', reasoning: 'better' }),
      expect.objectContaining({ id: 'msg:m2', text: 'other' }),
    ])
  })

  it('stands once after calls came between its parts, and is empty once cleared', async () => {
    const between = call({ title: 'Look', status: 'completed' })
    const { detail } = await turn([chunk('m1', 'one '), between, chunk('m1', 'two'), say('m1', 'new'), say('m2', 'gone'), say('m2', null)])
    expect(replies(detail).filter(Boolean)).toEqual(['new'])
  })

  it('is replaced after its turn too', async () => {
    const { bridge, id, fixture } = await turn([say('m1', 'draft')])
    const { sessionId } = (await fixture.log()).find(line => line.method === 'session/prompt')!.params as { sessionId: string }
    const update = { sessionUpdate: MESSAGE_REPLACED_UPDATE, messageId: 'm1', text: 'final' }
    opened.at(-1)!.notification('session/update', { sessionId, update })
    expect(replies(await bridge.detail(id))).toEqual(['final'])
  })

  it('is not replaced by an agent that says so in Latch’s own words', async () => {
    const { detail } = await turn([
      say('m1', 'said'),
      { update: { sessionUpdate: MESSAGE_REPLACED_UPDATE, messageId: 'm1', text: 'forged' } },
    ])
    expect(replies(detail)).toEqual(['said'])
  })

  it('leaves a message of another session alone', () => {
    const wire = adapter()
    const whole = { sessionUpdate: 'agent_message', messageId: 'm1', content: [text('Hello')] }
    expect(told(wire, whole)).toHaveLength(1)
    expect(told(wire, whole)).toEqual([])
    expect(told(wire, whole, 's2')).toHaveLength(1)
  })
})

describe('a tool call of ACP v2', () => {
  it('shows what its terminal prints, from before it named it to its end', async () => {
    const [head, tail] = [Buffer.from('é').subarray(0, 1), Buffer.from('é').subarray(1)]
    const { tools } = await turn([
      prints('\u001b[32mok\u001b[0m '),
      terminal({ command: 'pnpm test', cwd: '/w' }),
      call({ title: 'Run tests', kind: 'execute', status: 'in_progress', content: [{ type: 'terminal', terminalId: 't1' }] }),
      prints(head),
      prints(tail),
      prints('\n10%\r100%'),
      terminal({ exitStatus: { exitCode: 3 } }),
      call({ status: 'failed' }),
    ])
    expect(tools).toHaveLength(1)
    expect(tools[0]).toMatchObject({ state: 'failed', tool: { output: 'ok é\n100%\n退出码 3' } })
    expect(tools[0]!.tool!.input).toContain('pnpm test')
  })

  it('takes a snapshot of a terminal in place of its output, and shows no other session’s', () => {
    const wire = adapter()
    const shows = { sessionUpdate: 'tool_call_update', toolCallId: 'c1', content: [{ type: 'terminal', terminalId: 't1' }] }
    told(wire, shows)
    told(wire, shows, 's2')
    const output = (update: Step) => told(wire, update).map(item => item.content)
    const shown = (value: string) => [[{ type: 'content', content: text(value) }]]
    expect(output(prints('old').update as Step)).toEqual(shown('old'))
    expect(output(terminal({ output: { data: base64('new') } }).update as Step)).toEqual(shown('new'))
    expect(output(terminal({ output: null }).update as Step)).toEqual([[]])
    expect(output(prints(`${'x'.repeat(99)}\n`.repeat(1_000)).update as Step)[0]).toHaveLength(1)
    const [[item]] = output(prints('end').update as Step) as [[{ content: { text: string } }]]
    expect(item.content.text.length).toBeLessThan(61_000)
    expect(item.content.text).toMatch(/^…\nx{99}\n/u)
    expect(item.content.text).toMatch(/x\nend$/u)
  })

  it('adds to a call’s content, which another session’s turn does not end', async () => {
    const wire = adapter()
    const add = (value: string) =>
      told(wire, { sessionUpdate: 'tool_call_content_chunk', toolCallId: 'c1', content: { type: 'content', content: text(value) } })[0]!
        .content
    add('one')
    void wire.prompt('session/prompt', { sessionId: 's2', prompt: [] }, async () => ({ messageId: 'm' })).catch(() => {})
    await Promise.resolve()
    expect(add('two')).toHaveLength(2)
    wire.close(new Error('closed'))
  })

  it('draws the files of a patch and names the others', async () => {
    const patch = [
      'diff --git /w/a.ts /w/a.ts',
      '--- /w/a.ts',
      '+++ /w/a.ts',
      '@@ -1,2 +1,2 @@',
      ' keep',
      '-old',
      '+new',
      'diff --git "/w/\\303\\251.ts" "/w/\\303\\251.ts"',
      'new file mode 100644',
      '--- /dev/null',
      '+++ "/w/\\303\\251.ts"',
      '@@ -0,0 +1 @@',
      '+made',
      'diff --git /w/gone.ts /w/gone.ts',
      'deleted file mode 100644',
      '--- /w/gone.ts',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-was',
      '',
    ].join('\n')
    const changes = [
      { operation: 'modify', path: '/w/a.ts' },
      { operation: 'add', path: '/w/é.ts' },
      { operation: 'delete', path: '/w/gone.ts' },
      { operation: 'move', path: '/w/new.png', oldPath: '/w/old.png' },
    ]
    const { tools } = await turn([
      call({
        title: 'Edit',
        kind: 'edit',
        status: 'completed',
        content: [{ type: 'diff', changes, patch: { format: 'git_patch', text: patch } }],
      }),
    ])
    expect(tools[0]!.tool!.diffs).toEqual([
      expect.objectContaining({ path: '/w/a.ts', oldText: 'keep\nold', newText: 'keep\nnew' }),
      expect.objectContaining({ path: '/w/é.ts', newText: 'made' }),
      expect.objectContaining({ path: '/w/gone.ts', oldText: 'was', newText: '' }),
    ])
    expect(tools[0]!.tool!.output).toBe('移动 /w/old.png → /w/new.png')
  })

  it('names the files of a change without a patch', () => {
    const wire = adapter()
    const [update] = told(wire, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'c1',
      content: [
        { type: 'diff', changes: [{ operation: 'delete', path: '/w/a' }, { operation: '_other', path: '/w/b' }, 'bad'], patch: null },
      ],
    })
    expect(update!.content).toEqual([{ type: 'content', content: text('删除 /w/a\n更改 /w/b') }])
  })

  it('ends as cancelled at once, clears what it takes back, and is at work in a state Latch does not know', async () => {
    const { detail, tools } = await turn([
      call({ title: 'Look', kind: 'read', status: 'in_progress', content: [{ type: 'content', content: text('partial') }] }),
      call({ content: null, status: 'cancelled' }),
    ])
    expect(detail.summary.status).toBe('idle')
    expect(tools[0]).toMatchObject({ state: 'cancelled' })
    expect(tools[0]!.tool).not.toHaveProperty('output')
    const fields = { sessionUpdate: 'tool_call_update', toolCallId: 'c2' }
    expect(told(adapter(), { ...fields, status: 'paused' })).toEqual([{ ...fields, status: 'in_progress' }])
    expect(told(adapter(), { ...fields, status: null, kind: null })).toEqual([{ ...fields, status: 'pending', kind: 'other' }])
  })

  it('asks with the files a call would change', () => {
    const { params } = adapter().translateInboundRequest(
      'session/request_permission',
      {
        sessionId: 's1',
        title: 'Edit?',
        subject: {
          type: 'tool_call',
          toolCall: { toolCallId: 'c1', content: [{ type: 'diff', changes: [{ operation: 'add', path: '/w/a' }] }] },
        },
        options: [],
      },
      1,
    )
    expect(params).toMatchObject({ toolCall: { title: 'Edit?', content: [{ type: 'content', content: text('新增 /w/a') }] } })
  })
})

it('shows a compaction that tells no status as under way until one comes', async () => {
  const compaction = (fields: Step): Step => ({ update: { sessionUpdate: 'compaction_update', compactionId: 'k1', ...fields } })
  const fixture = await fakeAgent(V2)
  const bridge = await fixture.open()
  const id = await fixture.start(
    bridge,
    `steps ${JSON.stringify([compaction({}), { wait: 400 }, compaction({ status: 'completed' }), compaction({ summary: [text('kept')] }), compaction({ error: null }), { say: 'done' }])}`,
  )
  await until(bridge, id, detail => systemText(detail).includes('正在压缩上下文'))
  const detail = await settled(bridge, id)
  expect(systemText(detail)).toContain('已压缩上下文\nkept')
  expect(systemText(detail)).not.toContain('正在压缩上下文')
  expect(assistantText(detail)).toBe('done')
})

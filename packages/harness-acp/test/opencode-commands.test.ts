import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { opencodeProfile } from '../src/profiles/opencode.ts'
import { RPC, SESSION_SKILLS_UPDATE, SET_TITLE_METHOD } from '../src/protocol.ts'
import { refusedCommand } from '../src/runtime/command-policy.ts'
import { readCommandFile } from '../src/wires/opencode-commands.ts'
import { replayUpdates } from '../src/wires/opencode-events.ts'
import { beginSteerableTurn, cleanUp, promptOf, started, syntheticIdOf, type Fake } from './helpers/fake-opencode.ts'

afterEach(cleanUp)

type Started = Awaited<ReturnType<typeof started>>

/** The JSON and Markdown commands of a folder, as OpenCode answers about them. */
function withCommands(commands: Record<string, unknown>, listed: Array<{ name: string; description?: string }>, directory?: () => string) {
  return (fake: Fake) => {
    fake.routes.set('GET /api/command', () => ({ body: { data: listed } }))
    fake.routes.set('GET /api/config', () => ({
      body: [{ type: 'document', info: { commands } }, ...(directory ? [{ type: 'directory', path: directory() }] : [])],
    }))
  }
}

const say = ({ wire, created }: Started, text: string, userText?: string) => {
  const turn = wire.request(
    'session/prompt',
    { sessionId: created.sessionId, prompt: [{ type: 'text', text }] },
    undefined,
    undefined,
    undefined,
    userText === undefined ? undefined : { userText },
  )
  turn.catch(() => {})
  return turn
}
const commandsSent = (fake: Fake) => fake.seen.filter(item => item.method === 'POST' && item.path.endsWith('/command'))
const menuOf = (opened: Started) =>
  opened.updates.findLast(item => item.update.sessionUpdate === 'available_commands_update')!.update.availableCommands as Array<
    Record<string, unknown>
  >
const once = async () => ({ outcome: { outcome: 'selected', optionId: 'once' } })

/** Plays the run a command's queued prompt starts. */
function run(fake: Fake, sessionID: string, inboxID: string) {
  fake.emit('session.execution.started', { sessionID })
  fake.emit('session.inbox.delivered', { sessionID, inboxID })
  fake.emit('session.text.delta', { sessionID, assistantMessageID: 'msg_a', ordinal: 0, delta: 'done' })
  fake.emit('session.execution.succeeded', { sessionID })
}

describe('OpenCode commands', () => {
  it('sends what follows a command’s name as it was typed', async () => {
    const opened = await started(undefined, withCommands({ note: { template: '$ARGUMENTS' } }, [{ name: 'note' }]))
    const { fake, created } = opened
    fake.routes.set(`GET /api/session/${created.sessionId}/inbox`, () => ({
      body: { data: commandsSent(fake).length ? [{ id: 'msg_c', type: 'user', payload: {} }] : [] },
    }))
    const turn = say(opened, '/note  a  "b c"\n  two ')
    await vi.waitFor(() => expect(commandsSent(fake)).toHaveLength(1))
    expect(commandsSent(fake)[0]!.body).toMatchObject({ name: 'note', text: ' a  "b c"\n  two ' })
    fake.emit('session.inbox.enqueued', { sessionID: created.sessionId, inboxID: 'msg_c', item: { type: 'user', payload: {} } })
    run(fake, created.sessionId, 'msg_c')
    await expect(turn).resolves.toMatchObject({ stopReason: 'end_turn' })
  })

  it('finds the run a command started by reading back, when its events come later', async () => {
    const opened = await started()
    const { fake, created, updates } = opened
    const path = `/api/session/${created.sessionId}`
    fake.routes.set(`GET ${path}/message`, () => ({
      body: { data: commandsSent(fake).length ? [{ id: 'msg_taken', type: 'synthetic', metadata: { source: 'goal' } }] : [] },
    }))
    let ended = false
    const turn = say(opened, '/review').finally(() => (ended = true))
    await vi.waitFor(() => expect(commandsSent(fake)).toHaveLength(1))
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(ended).toBe(false)
    run(fake, created.sessionId, 'msg_taken')
    await expect(turn).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(updates.some(item => item.update.sessionUpdate === 'agent_message_chunk')).toBe(true)
  })

  it('ends the turn at once when a command queued nothing, whatever else woke the session, and takes its context back', async () => {
    const opened = await started()
    const { fake, wire, created } = opened
    const path = `/api/session/${created.sessionId}`
    fake.routes.set(`POST ${path}/command`, () => {
      fake.routes.set(`GET ${path}/inbox`, () => ({
        body: { data: [{ id: 'msg_shell', type: 'synthetic', payload: { metadata: { source: 'shell' } } }] },
      }))
      return { status: 204 }
    })
    const before = Date.now()
    await expect(
      wire.request('session/prompt', {
        sessionId: created.sessionId,
        prompt: [
          { type: 'text', text: '/review' },
          { type: 'text', text: 'notes', annotations: { audience: ['assistant'] } },
        ],
      }),
    ).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(Date.now() - before).toBeLessThan(3_000)
    expect(fake.seen.filter(item => item.method === 'DELETE').map(item => item.path)).toEqual([`${path}/inbox/${syntheticIdOf(fake)}`])
  })

  it('fails with the command’s own words, not a wait, when it refuses', async () => {
    const opened = await started()
    opened.fake.routes.set(`POST /api/session/${opened.created.sessionId}/command`, () => ({
      status: 500,
      body: { _tag: 'CommandExecutionError', command: 'review', message: 'Nothing to review.' },
    }))
    await expect(say(opened, '/review')).rejects.toThrow('Nothing to review.')
    // The session is free again.
    void say(opened, 'next')
    await vi.waitFor(() => expect(promptOf(opened.fake).body).toMatchObject({ text: 'next' }))
  })

  it('says whose a command is and what else it changes', async () => {
    let folder = ''
    const opened = await started(
      undefined,
      fake => {
        withCommands(
          {
            ship: { template: 'x', agent: 'yolo', model: { providerID: 'latch', model: 'fake-two', variant: 'high' } },
            look: { template: 'x', agent: 'general' },
            deep: { template: 'x', subagent: true },
          },
          [
            { name: 'review', description: 'review changes' },
            { name: 'ship', description: 'Ship it' },
            { name: 'look' },
            { name: 'deep' },
            { name: 'team/plan', description: 'Plan' },
            { name: 'docs:find' },
            { name: 'extra' },
          ],
          () => folder,
        )(fake)
      },
      { files: { '.opencode/commands/team/plan.md': '---\nagent: plan\nmodel: "latch/fake-two"\n---\nplan it' } },
    )
    folder = join(opened.cwd, '.opencode')
    opened.fake.emit('command.updated', { location: { directory: opened.cwd } })
    await vi.waitFor(() => expect(menuOf(opened).find(item => item.name === 'team/plan')?.scope).toBe('project'))
    expect(menuOf(opened)).toEqual([
      { name: 'review', description: 'review changes' },
      { name: 'ship', description: 'Ship it · 切换到 yolo · 模型换成 latch/fake-two#high', scope: 'user' },
      { name: 'look', description: '由子 Agent general 运行', scope: 'user' },
      { name: 'deep', description: '由子 Agent 运行', scope: 'user' },
      { name: 'team/plan', description: 'Plan · 切换到 plan · 模型换成 latch/fake-two', scope: 'project' },
      { name: 'docs:find', description: '', scope: 'mcp' },
      { name: 'extra', description: '', scope: 'plugin' },
      { name: 'compact', description: 'Compact the session' },
      { name: 'rename', description: 'Rename the session', input: { hint: '新名称' } },
    ])
  })

  it('asks before a command that runs a shell by itself, each time, and sends nothing when the person says no', async () => {
    let answer = 'reject'
    const opened = await started(
      async () => ({ outcome: { outcome: 'selected', optionId: answer } }),
      withCommands({ pr: { template: 'Look: !`gh pr view $1` and !`date`' } }, [{ name: 'pr' }]),
    )
    const { fake, requests, created } = opened
    await expect(say(opened, '/pr 12')).resolves.toMatchObject({ stopReason: 'cancelled' })
    expect(commandsSent(fake)).toEqual([])
    expect(requests[0]).toMatchObject({
      method: 'session/request_permission',
      params: {
        sessionId: created.sessionId,
        toolCall: { kind: 'execute', rawInput: { command: 'gh pr view $1\ndate', arguments: '12' } },
        options: [{ kind: 'allow_once' }, { kind: 'reject_once' }],
      },
    })
    answer = 'once'
    await expect(say(opened, '/pr 12')).resolves.toMatchObject({ stopReason: 'end_turn' })
    await expect(say(opened, '/pr 13')).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(requests).toHaveLength(3)
    expect(commandsSent(fake)).toHaveLength(2)
  })

  it('asks about what the command is when it is sent, not when it was listed', async () => {
    let folder = ''
    const opened = await started(
      once,
      withCommands({}, [{ name: 'sum' }], () => folder),
      { files: { '.opencode/commands/sum.md': 'plain' } },
    )
    folder = join(opened.cwd, '.opencode')
    await say(opened, '/sum')
    expect(opened.requests).toEqual([])
    await writeFile(join(folder, 'commands/sum.md'), 'now !`make sum`')
    await say(opened, '/sum')
    expect(opened.requests).toHaveLength(1)
    expect(opened.requests[0]!.params).toMatchObject({ toolCall: { rawInput: { command: 'make sum' } } })
  })

  it('asks when OpenCode reads commands from a place Latch cannot', async () => {
    const opened = await started(
      async () => ({ outcome: { outcome: 'cancelled' } }),
      withCommands({}, [{ name: 'sum' }], () => '/somewhere/else'),
    )
    await expect(say(opened, '/sum')).resolves.toMatchObject({ stopReason: 'cancelled' })
    expect(opened.requests).toHaveLength(1)
    expect(commandsSent(opened.fake)).toEqual([])
  })

  it('asks about every command it knows nothing of when OpenCode names a kind of setting Latch does not know', async () => {
    const opened = await started(
      async () => ({ outcome: { outcome: 'cancelled' } }),
      fake => {
        fake.routes.set('GET /api/config', () => ({ body: [{ type: 'document', info: {} }, { type: 'bundle' }] }))
      },
    )
    await expect(say(opened, '/review')).resolves.toMatchObject({ stopReason: 'cancelled' })
    expect(opened.requests).toHaveLength(1)
  })

  it('asks about a command whose definition is too large to read', async () => {
    const opened = await started(
      async () => ({ outcome: { outcome: 'cancelled' } }),
      withCommands({ big: { template: 'x'.repeat(300_000) } }, [{ name: 'big' }]),
    )
    await expect(say(opened, '/big')).resolves.toMatchObject({ stopReason: 'cancelled' })
    expect(opened.requests).toMatchObject([{ params: { toolCall: { rawInput: { command: '/big' } } } }])
  })

  it('reads a command file as safe only when it is sure of it', () => {
    expect(readCommandFile('---\ndescription: "a: b"\nagent: plan\nsubtask: true\n---\ntext')).toEqual({
      sure: true,
      agent: 'plan',
      subagent: true,
      shell: [],
    })
    // OpenCode skips a file whose settings do not parse, and the command of that name before it stays.
    expect(readCommandFile('---\nagent: [\n---\ntext').sure).toBe(false)
    expect(readCommandFile('---\nmodel: a/b\nvariant: high\n---\r\n!`one` then !`two`')).toMatchObject({
      model: 'a/b#high',
      shell: ['one', 'two'],
    })
  })

  it('keeps asking when a file OpenCode may skip hides an earlier command that runs a shell', async () => {
    let folder = ''
    const opened = await started(
      once,
      withCommands({ sum: { template: '!`make sum`' } }, [{ name: 'sum' }], () => folder),
      { files: { '.opencode/commands/sum.md': '---\nagent: [\n---\nplain' } },
    )
    folder = join(opened.cwd, '.opencode')
    await say(opened, '/sum')
    expect(opened.requests).toHaveLength(1)
  })

  it('withdraws the question and sends nothing when the turn is stopped before the answer', async () => {
    const opened = await started(() => new Promise(() => {}), withCommands({ pr: { template: '!`date`' } }, [{ name: 'pr' }]))
    const turn = say(opened, '/pr')
    await vi.waitFor(() => expect(opened.requests).toHaveLength(1))
    opened.wire.notify('session/cancel', { sessionId: opened.created.sessionId })
    await expect(turn).resolves.toMatchObject({ stopReason: 'cancelled' })
    expect(opened.notes).toContainEqual({ method: '$/cancel_request', params: { requestId: expect.stringMatching(/^opencode-/u) } })
    expect(commandsSent(opened.fake)).toEqual([])
  })

  it('names the session with /rename and with the runtime’s own request, and reports a name OpenCode gives', async () => {
    const opened = await started()
    const { fake, wire, created, updates } = opened
    const patches = () => fake.seen.filter(item => item.method === 'PATCH').map(item => item.body)
    await expect(say(opened, '/rename  Fix the build ')).resolves.toMatchObject({ stopReason: 'end_turn' })
    await wire.request(SET_TITLE_METHOD, { sessionId: created.sessionId, title: '登录页' }, 5_000)
    expect(patches()).toEqual([{ title: 'Fix the build' }, { title: '登录页' }])
    // An empty title would have the model write one.
    await expect(say(opened, '/rename')).rejects.toMatchObject({ code: RPC.invalidParams })
    await expect(wire.request(SET_TITLE_METHOD, { sessionId: created.sessionId, title: ' ' }, 5_000)).rejects.toMatchObject({
      code: RPC.invalidParams,
    })
    expect(patches()).toHaveLength(2)
    expect(commandsSent(fake)).toEqual([])
    fake.emit('session.renamed', { sessionID: 'ses_other', title: 'Not this one' })
    fake.emit('session.renamed', { sessionID: created.sessionId, title: 'Build repair' })
    await vi.waitFor(() =>
      expect(updates.filter(item => item.update.sessionUpdate === 'session_info_update')).toEqual([
        { sessionId: created.sessionId, update: { sessionUpdate: 'session_info_update', title: 'Build repair' } },
      ]),
    )
  })

  it('runs a command of the person’s own named rename instead', async () => {
    const opened = await started(undefined, withCommands({ rename: { template: 'x' } }, [{ name: 'rename' }]))
    await say(opened, '/rename a')
    expect(commandsSent(opened.fake)).toHaveLength(1)
    expect(opened.fake.seen.some(item => item.method === 'PATCH')).toBe(false)
    expect(menuOf(opened).filter(item => item.name === 'rename')).toEqual([{ name: 'rename', description: '', scope: 'user' }])
  })

  it('lists skills without where they are, and attaches those the person’s words name', async () => {
    let cwd = ''
    const opened = await started(undefined, fake =>
      fake.routes.set('GET /api/skill', () => ({
        body: {
          data: [
            { id: 'demo', name: 'Demo thing', description: 'Does it', path: `${cwd}/.opencode/skills/demo/SKILL.md`, content: 'BODY' },
            { id: 'customize', name: 'customize', path: 'skill://customize', content: 'BODY' },
            { id: 'has space', name: 'x' },
          ],
        },
      })),
    )
    const { fake, wire, created, updates } = opened
    cwd = opened.cwd
    fake.emit('skill.updated', { location: { directory: cwd } })
    const lists = () => updates.filter(item => item.update.sessionUpdate === SESSION_SKILLS_UPDATE).map(item => item.update)
    await vi.waitFor(() => expect(lists()).toHaveLength(2))
    expect(lists().at(-1)).toEqual({
      sessionUpdate: SESSION_SKILLS_UPDATE,
      skills: [
        { name: 'demo', description: 'Does it', invocation: '$demo', scope: 'project' },
        { name: 'customize', invocation: '$customize', scope: 'system' },
      ],
    })
    const turn = say(opened, 'attached $customize\nuse $demo and $nothing', 'use $demo and $nothing')
    await vi.waitFor(() => expect(promptOf(fake).body).toMatchObject({ skills: [{ id: 'demo' }] }))
    fake.emit('session.inbox.delivered', { sessionID: created.sessionId, inboxID: (promptOf(fake).body as { id: string }).id })
    fake.routes.set('GET /api/session/active', () => ({ body: { data: { [created.sessionId]: {} } } }))
    await expect(
      wire.request(
        '_session/steering',
        { sessionId: created.sessionId, prompt: [{ type: 'text', text: 'and $customize' }] },
        5_000,
        undefined,
        undefined,
        { userText: 'and $customize' },
      ),
    ).resolves.toEqual({ outcome: 'injected' })
    expect(promptOf(fake).body).toMatchObject({ skills: [{ id: 'customize' }], resume: false })
    fake.emit('session.execution.succeeded', { sessionID: created.sessionId })
    await turn
  })

  it('adds what each subagent cost to the session’s cost once', async () => {
    const opened = await started()
    const { fake, wire, created, updates } = opened
    fake.routes.set('GET /api/session', () => {
      const parent = new URL(fake.seen.at(-1)!.path, 'http://x').searchParams.get('parentID')
      return {
        body: {
          data:
            parent === created.sessionId
              ? [
                  { id: 'ses_a', parentID: parent, cost: 0.5 },
                  // An older OpenCode that ignores the filter answers with others too.
                  { id: 'ses_z', cost: 9 },
                ]
              : parent === 'ses_a'
                ? [{ id: 'ses_b', parentID: 'ses_a', cost: 0.125 }]
                : [],
        },
      }
    })
    const { turn } = await beginSteerableTurn(fake, wire, created.sessionId, 'x')
    fake.emit('session.step.ended', {
      sessionID: created.sessionId,
      finish: 'stop',
      tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    })
    fake.emit('session.execution.succeeded', { sessionID: created.sessionId })
    await turn
    expect(updates.findLast(item => item.update.sessionUpdate === 'usage_update')!.update.cost).toEqual({ amount: 0.875, currency: 'USD' })
  })
})

describe('what OpenCode’s sessions show', () => {
  it('keeps the session’s own cost when subagents cannot be listed, and shows none when only some could be read', async () => {
    const costs: unknown[] = []
    for (const status of [400, 500]) {
      const { fake, wire, created, updates } = await started()
      fake.routes.set('GET /api/session', () => ({ status, body: {} }))
      const { turn } = await beginSteerableTurn(fake, wire, created.sessionId, 'x')
      fake.emit('session.step.ended', { sessionID: created.sessionId, finish: 'stop', tokens: { input: 1, output: 1 } })
      fake.emit('session.execution.succeeded', { sessionID: created.sessionId })
      await turn
      costs.push(updates.findLast(item => item.update.sessionUpdate === 'usage_update')!.update.cost)
    }
    expect(costs).toEqual([{ amount: 0.25, currency: 'USD' }, undefined])
  })

  it('replays the todo list a stored call left', () => {
    const todos = [{ content: 'One', status: 'completed' }]
    const updates = replayUpdates(
      {
        id: 'msg_1',
        type: 'assistant',
        content: [
          {
            type: 'tool',
            id: 'call_1',
            name: 'todowrite',
            state: { status: 'completed', input: { todos }, content: [], metadata: { todos } },
          },
        ],
      },
      '/w',
    )
    expect(updates.at(-1)).toEqual({ sessionUpdate: 'plan', entries: todos })
  })
})

describe('OpenCode profile', () => {
  it('keeps the terminal’s commands from the model, and a project’s own of the same name working', () => {
    const { commands } = opencodeProfile
    const why = (name: string, listed: Parameters<typeof refusedCommand>[3]) => refusedCommand(commands, name, '', listed)?.why
    expect(why('undo', 'absent')).toBe('terminal')
    expect(why('status', 'absent')).toBe('terminal')
    expect(why('status', { scope: 'project' })).toBeUndefined()
    expect(why('update', 'absent')).toBe('program')
    expect(why('update', { scope: 'user' })).toBeUndefined()
    expect(why('login', { scope: 'project' })).toBe('login')
    for (const name of ['init', 'review', 'goal', 'compact', 'rename']) expect(why(name, {})).toBeUndefined()
  })
})

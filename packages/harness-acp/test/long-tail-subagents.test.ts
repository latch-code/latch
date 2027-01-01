import { describe, expect, it } from 'vitest'
import type { Message } from '@latch-code/protocol'
import { HARNESS_PROFILES } from '../src/profiles/index.ts'
import type { ToolFields } from '../src/protocol.ts'
import { fakeAgent, settled, until } from './helpers/fake-bridge.ts'

/** What the harnesses Latch has not run send when their agent starts a subagent, and the rows it makes. */

const steps = (...list: unknown[]) => `steps ${JSON.stringify(list)}`
const text = (value: string) => ({ content: [{ type: 'content', content: { type: 'text', text: value } }] })
/** One update of a call: the first is its `tool_call`. */
const seen = new Set<string>()
const call = (toolCallId: string, status: string | undefined, fields: Record<string, unknown> = {}) => {
  const sessionUpdate = seen.has(toolCallId) ? 'tool_call_update' : 'tool_call'
  seen.add(toolCallId)
  return { update: { sessionUpdate, toolCallId, ...(status ? { status } : {}), ...fields } }
}

const row = ({ role, text: said, subagent, state, toolName }: Message): unknown =>
  subagent
    ? {
        title: subagent.title,
        ...(subagent.role ? { role: subagent.role } : {}),
        status: subagent.status,
        ...(subagent.async ? { async: true } : {}),
        ...(subagent.prompt ? { prompt: subagent.prompt } : {}),
        ...(subagent.workspaceMode ? { workspaceMode: subagent.workspaceMode } : {}),
        ...(subagent.continuationOf ? { continuationOf: subagent.continuationOf } : {}),
        ...(subagent.result ? { result: subagent.result } : {}),
        ...(subagent.error ? { error: subagent.error } : {}),
        ...(subagent.steps.length ? { steps: subagent.steps.map(row) } : {}),
      }
    : role === 'tool'
      ? `${state} ${toolName}: ${said}`
      : said

const open = async (presetId: string) => {
  seen.clear()
  const fixture = await fakeAgent({ FAKE_ACP_CONFIG: 'options', FAKE_ACP_CAPS: 'load' }, {}, { presetId })
  return { ...fixture, bridge: await fixture.open() }
}
/** The rows a turn leaves that sends these steps. */
const rows = async (presetId: string, ...list: unknown[]) => {
  const { bridge, start } = await open(presetId)
  const id = await start(bridge, steps(...list))
  return (await settled(bridge, id)).messages.slice(1).map(row)
}

describe('a subagent of', () => {
  it("Kilo: the call's own words, what it answered without its tags, and each call that goes on with it", async () => {
    const input = { description: 'Read the docs', prompt: 'Read every page.', subagent_type: 'explore' }
    const more = { description: 'Read on', prompt: 'And the rest.', subagent_type: 'explore', task_id: 'ses_child' }
    const metadata = { parentSessionId: 'ses_parent', sessionId: 'ses_child' }
    const answer = (said: string) => `<task id="ses_child" state="completed">\n<task_result>\n${said}\n</task_result>\n</task>`
    const done = (said: string) => ({ ...text(answer(said)), rawOutput: { output: answer(said), metadata } })
    const error = 'Unknown agent type: nobody is not a valid agent type'
    expect(
      await rows(
        'kilo',
        call('k1', 'pending', { title: 'task', kind: 'think', rawInput: {} }),
        call('k1', 'in_progress', { title: 'task', kind: 'think', rawInput: input }),
        call('k1', 'in_progress', { title: 'Read the docs', kind: 'think', rawInput: input }),
        call('k1', 'completed', { title: 'Read the docs', ...done('Two <task_result> pages.') }),
        call('k2', 'pending', { title: 'task', kind: 'think', rawInput: {} }),
        call('k2', 'in_progress', { title: 'Read on', kind: 'think', rawInput: more }),
        call('k2', 'completed', { title: 'Read on', ...done('Nothing more.') }),
        call('k3', 'in_progress', { title: 'task', kind: 'think', rawInput: { ...input, subagent_type: 'nobody' } }),
        call('k3', 'failed', { title: 'task', ...text(error), rawOutput: { error } }),
        call('k4', 'completed', { title: 'todowrite', kind: 'other', rawInput: { description: 'x', prompt: 'y' } }),
        { say: 'ok' },
      ),
    ).toEqual([
      { title: 'Read the docs', role: 'explore', status: 'done', prompt: 'Read every page.', result: 'Two <task_result> pages.' },
      {
        title: 'Read on',
        role: 'explore',
        status: 'done',
        prompt: 'And the rest.',
        continuationOf: 'ses_child',
        result: 'Nothing more.',
      },
      { title: 'Read the docs', role: 'nobody', status: 'failed', prompt: 'Read every page.', error },
      expect.stringContaining('todowrite'),
      'ok',
    ])
  })

  it('MiMo Code: one it waits for, one in the background, and what it hears of that one later', async () => {
    const operation = (value: Record<string, unknown>) => ({ rawInput: { operation: value } })
    const input = { description: 'Find the tests', prompt: 'Which files test it?', subagent_type: 'explore' }
    const result = (output: string, metadata: Record<string, unknown>) => ({ ...text(output), rawOutput: { output, metadata } })
    const actor = (toolCallId: string, given: Record<string, unknown>, title: string, ...ends: Array<Record<string, unknown>>) => [
      call(toolCallId, 'pending', { title: 'actor', kind: 'other', rawInput: {} }),
      call(toolCallId, 'in_progress', { title: 'actor', kind: 'other', ...operation(given) }),
      ...ends.map(end => call(toolCallId, 'completed', { title, kind: 'other', ...operation(given), ...end })),
    ]
    const named = (actorId: string) => ({ sessionId: 'ses_parent', actorId, model: { modelID: 'm', providerID: 'p' } })
    const spawn = (toolCallId: string, actorId: string) =>
      actor(
        toolCallId,
        { action: 'spawn', ...input },
        'Find the tests',
        result(`Background sub-session started. actor_id: ${actorId}\nThe result will be delivered as a notification.`, named(actorId)),
      )
    const heard = (said: Record<string, unknown>) => result(JSON.stringify(said), { actor_id: said.actor_id, status: said.status })
    const ran = (actorId: string, tag: string) => result(`actor_id: ${actorId} (explore)\n\n${tag}`, named(actorId))
    expect(
      await rows(
        'mimo',
        ...actor(
          'm1',
          { action: 'run', ...input },
          'Find the tests',
          ran('explore-1', '<actor_result status="success" summary="a > b">\nFour files.\n</actor_result>'),
        ),
        ...actor(
          'm2',
          { action: 'run', ...input },
          'Find the tests',
          ran('explore-2', '<actor_result status="cancelled">\n<cancelled>task was cancelled</cancelled>\n</actor_result>'),
        ),
        ...spawn('m3', 'explore-3'),
        ...spawn('m4', 'explore-4'),
        ...spawn('m5', 'explore-5'),
        ...actor(
          'm6',
          { action: 'send', to_actor_id: 'explore-3', content: 'Only the new ones.' },
          'Sent to explore-3',
          result('{"inboxID":"i1"}', { inboxID: 'i1', receiver_actor_id: 'explore-3' }),
        ),
        ...actor(
          'm7',
          { action: 'wait', actor_id: 'explore-3' },
          'Actor wait: idle/success',
          heard({ status: 'idle', executionState: 'completed', actor_id: 'explore-3', result: 'One file.' }),
        ),
        ...actor(
          'm8',
          { action: 'cancel', actor_id: 'explore-4' },
          'Actor cancel: cancelled',
          heard({ status: 'cancelled', actor_id: 'explore-4' }),
        ),
        ...actor(
          'm9',
          { action: 'status', actor_id: 'explore-5' },
          'Actor status: failed',
          heard({ status: 'idle', executionState: 'failed', actor_id: 'explore-5', error: 'out of tokens' }),
        ),
      ),
    ).toEqual([
      { title: 'Find the tests', role: 'explore', status: 'done', prompt: input.prompt, result: 'Four files.' },
      { title: 'Find the tests', role: 'explore', status: 'cancelled', prompt: input.prompt },
      {
        title: 'Find the tests',
        role: 'explore',
        status: 'done',
        async: true,
        prompt: input.prompt,
        result: 'One file.',
        steps: ['Only the new ones.'],
      },
      { title: 'Find the tests', role: 'explore', status: 'cancelled', async: true, prompt: input.prompt },
      { title: 'Find the tests', role: 'explore', status: 'failed', async: true, prompt: input.prompt, error: 'out of tokens' },
      expect.stringContaining('Actor wait'),
      expect.stringContaining('Actor status'),
    ])
  })

  it('Kimi Code: what its answer says before and after the words of the subagent stays out', async () => {
    const begins = (toolCallId: string, title: string, rawInput: Record<string, unknown>) => [
      call(toolCallId, 'pending', { title: 'Agent', kind: 'other', ...text('{"prompt":"Fin') }),
      call(toolCallId, 'in_progress', { title, kind: 'other', rawInput }),
    ]
    const facts = (agent: string, status: string, reason: string) =>
      `agent_id: ${agent}\nactual_subagent_type: explore\nstatus: ${status}\nstop_reason: ${reason}`
    const input = { prompt: 'Find it.', description: 'Find the bug', subagent_type: 'explore' }
    const running = 'task_id: bash-1\nstatus: running\nagent_id: a4\nactual_subagent_type: explore\n\ndescription: Find the bug'
    expect(
      await rows(
        'kimi',
        ...begins('i1', 'Launching explore agent: Find the bug', input),
        call('i1', 'completed', {
          ...text(`${facts('a1', 'completed', 'completed')}\n\n[summary]\nLine 3.\n\nstatus: open\n\nresume_hint: Continue with Agent(…).`),
        }),
        ...begins('i2', 'Launching resumed agent: Fix it', { prompt: 'Fix it now.', description: 'Fix it', resume: 'a1' }),
        call('i2', 'failed', {
          ...text(`${facts('a1', 'failed', 'max_steps')}\n\nsubagent error: Too many steps.\n\nI was at line 3.\n\nnext`),
        }),
        ...begins('i3', 'Launching explore agent: Find the bug', input),
        call('i3', 'failed', { ...text(`${facts('a3', 'failed', 'cancelled')}\n\nsubagent error: The user stopped it.\n\nnone\n`) }),
        ...begins('i4', 'Launching explore agent: Find the bug', input),
        call('i4', 'completed', { ...text(running) }),
        ...begins('i5', 'Launching agent swarm: Find the bugs', { description: 'Find the bugs', prompt_template: '{{item}}' }),
        call('i5', 'completed'),
      ),
    ).toEqual([
      { title: 'Find the bug', role: 'explore', status: 'done', prompt: 'Find it.', result: 'Line 3.\n\nstatus: open' },
      { title: 'Fix it', status: 'failed', prompt: 'Fix it now.', continuationOf: 'a1', error: 'Too many steps.' },
      { title: 'Find the bug', role: 'explore', status: 'cancelled', prompt: 'Find it.' },
      { title: 'Find the bug', role: 'explore', status: 'unknown', async: true, prompt: 'Find it.' },
      expect.stringContaining('agent swarm'),
    ])
  })

  it('OMP: one of a call has a row, one in the background ends with a later update, several keep the row of the call', async () => {
    const item = { agent: 'explore', task: 'Find the config.\nThen read it.' }
    const result = (value: Record<string, unknown>) => ({
      rawOutput: { content: [{ type: 'text', text: '<task-result>…</task-result>' }], details: { results: [value] } },
    })
    const behind = (state: string, status: string, said: string) => ({
      ...text(said),
      rawOutput: {
        content: [{ type: 'text', text: said }],
        details: { results: [], progress: [{ id: 'Behind', agent: 'explore', status }], async: { state, jobId: 'Behind', type: 'task' } },
      },
    })
    const begins = (toolCallId: string, rawInput: Record<string, unknown>) =>
      call(toolCallId, 'pending', { name: 'task', title: 'task', kind: 'other', rawInput })
    expect(
      await rows(
        'omp',
        begins('o1', { ...item, isolated: true }),
        call('o1', 'completed', result({ id: 'Config', agent: 'explore', output: 'Here it is.', exitCode: 0 })),
        begins('o2', { context: 'All of it', tasks: [{ steps: ['Read it.', 'Say it.'] }] }),
        call('o2', 'completed', result({ id: 'Reads', output: 'Half of i', exitCode: 1, error: 'no such model' })),
        begins('o3', item),
        call('o3', 'completed', result({ id: 'Stops', output: '', exitCode: 1, aborted: true })),
        begins('o4', item),
        call('o4', 'completed', behind('running', 'running', 'Spawned agent `Behind`')),
        call('o4', 'in_progress', behind('running', 'running', 'Running background task Behind...')),
        call('o4', 'completed', behind('completed', 'completed', 'Background task Behind complete.')),
        begins('o5', { context: 'Both', tasks: [item, item] }),
        call('o5', 'completed'),
        begins('o6', item),
        call('o6', 'completed', behind('running', 'running', 'Spawned agent `Behind`')),
        call('o6', 'failed', behind('failed', 'failed', 'Background task Behind failed.')),
      ),
    ).toEqual([
      {
        title: 'Find the config.',
        role: 'explore',
        status: 'done',
        prompt: item.task,
        workspaceMode: 'worktree',
        result: 'Here it is.',
      },
      { title: 'Read it.', status: 'failed', prompt: 'Read it.\nSay it.', error: 'no such model' },
      { title: 'Find the config.', role: 'explore', status: 'cancelled', prompt: item.task },
      { title: 'Find the config.', role: 'explore', status: 'done', async: true, prompt: item.task },
      expect.stringContaining('task'),
      {
        title: 'Find the config.',
        role: 'explore',
        status: 'failed',
        async: true,
        prompt: item.task,
        error: 'Background task Behind failed.',
      },
    ])
  })

  it('Mistral Vibe and Cline: from the mark on its updates, and from the title of the call', async () => {
    const marked = (more: Record<string, unknown> = {}) => ({ _meta: { tool_name: 'task', effect_kind: 'subagent', ...more } })
    const given = { agent: 'explore', task: 'Read the README.' }
    expect(
      await rows(
        'mistral-vibe',
        call('v1', 'pending', { title: 'task', kind: 'other', ...marked() }),
        call('v1', 'in_progress', { title: 'Running explore: Read', rawInput: given, ...marked({ ...given, child_session_id: 'child' }) }),
        call('v1', 'completed', {
          rawOutput: { response: 'It is short.', turns_used: 2, completed: true },
          ...marked({ ...given, child_session_id: 'child', response: 'It is short.', turn_count: 2 }),
        }),
        call('v2', 'completed', { title: 'ls', kind: 'execute', _meta: { tool_name: 'bash', effect_kind: 'shell' } }),
      ),
    ).toEqual([
      { title: 'Read the README.', role: 'explore', status: 'done', prompt: 'Read the README.', result: 'It is short.' },
      expect.stringContaining('ls'),
    ])

    const input = { systemPrompt: 'You read.', task: 'Read the README.\nSay how long it is.' }
    const spawns = (toolCallId: string) =>
      call(toolCallId, 'pending', { title: 'spawn_agent: Read the README.', kind: 'think', rawInput: input })
    expect(
      await rows(
        'cline',
        spawns('c1'),
        call('c1', 'completed', { rawOutput: { text: 'Ten lines.', iterations: 1, finishReason: 'completed', usage: {} } }),
        spawns('c2'),
        call('c2', 'completed', { rawOutput: { text: 'no credits', iterations: 1, finishReason: 'error', usage: {} } }),
        spawns('c3'),
        call('c3', 'failed', { rawOutput: 'timed out after 300000ms' }),
      ),
    ).toEqual([
      { title: 'Read the README.', status: 'done', prompt: input.task, result: 'Ten lines.' },
      { title: 'Read the README.', status: 'failed', prompt: input.task, error: 'no credits' },
      { title: 'Read the README.', status: 'failed', prompt: input.task, error: 'timed out after 300000ms' },
    ])
  })

  it('Droid: one it left in the background answers with a later update, after the turn too', async () => {
    const input = { description: 'Check the links', subagent_type: 'worker', prompt: 'Follow each.' }
    const base = { title: 'Check the links', role: 'worker', prompt: 'Follow each.' }
    const { bridge, start } = await open('droid')
    const id = await start(
      bridge,
      steps(
        call('d1', 'pending', { title: 'Task', kind: 'other' }),
        call('d1', 'in_progress', { title: 'Task', rawInput: input }),
        call('d1', 'failed', { rawOutput: { text: 'Tool execution cancelled by user' } }),
        call('d2', 'pending', { title: 'Task', rawInput: input, _meta: { subagent_session_info: {} } }),
        call('d2', 'completed'),
        { later: [call('d2', 'completed', { rawOutput: { text: 'All of them work.' } })], after: 100 },
      ),
    )
    expect((await settled(bridge, id)).messages.slice(1).map(row)).toEqual([
      { ...base, status: 'cancelled' },
      { ...base, status: 'unknown', async: true },
    ])
    const last = await until(bridge, id, detail => detail.messages.at(-1)?.subagent?.status === 'done')
    expect(row(last.messages.at(-1)!)).toEqual({ ...base, status: 'done', async: true, result: 'All of them work.' })
  })

  it("CodeBuddy and Qoder: by what the call is given; who joins CodeBuddy's team has a row as its member", async () => {
    const input = { description: 'Check the links', subagent_type: 'Explore', prompt: 'Follow each.' }
    const base = { title: 'Check the links', role: 'Explore', prompt: 'Follow each.' }
    const named = { _meta: { 'codebuddy.ai/toolName': 'Agent' } }
    expect(
      await rows(
        'codebuddy',
        call('b1', 'pending', { title: '', kind: 'other', ...named }),
        call('b1', undefined, { ...text('{"description":"Che'), ...named }),
        call('b1', 'in_progress', { title: 'Check the links', rawInput: input, ...named }),
        call('b1', 'completed', { ...text('All of them work.'), ...named }),
        call('b2', 'pending', { title: 'Check the links', rawInput: { ...input, name: 'one', team_name: 'links' }, ...named }),
        call('b2', 'completed', named),
        call('b3', undefined, { title: 'a.txt', kind: 'edit', ...text('{"file_path":"a.t'), _meta: { 'codebuddy.ai/toolName': 'Write' } }),
        call('b3', 'completed', { _meta: { 'codebuddy.ai/toolName': 'Write' } }),
      ),
    ).toEqual([
      { ...base, status: 'done', result: 'All of them work.' },
      expect.stringMatching(/^completed Agent: .*"team_name": "links"/su),
      expect.not.stringContaining('file_path'),
    ])

    expect(
      await rows(
        'qoder',
        call('q1', 'pending', { title: 'Agent', kind: 'other' }),
        call('q1', 'in_progress', { title: 'Check the links', rawInput: { ...input, run_in_background: true } }),
        call('q1', 'completed', { ...text('Agent started in the background.') }),
        call('q2', 'completed', { title: 'Bash', rawInput: { description: 'List', command: 'ls' } }),
      ),
    ).toEqual([{ ...base, status: 'unknown', async: true }, expect.stringContaining('Bash')])
  })

  it('Devin: what it says and does is on its row, and it ends when Devin says so', async () => {
    const mark = (name: string, value: Record<string, unknown>) => ({ [`cognition.ai/subagent_${name}`]: value })
    const of = (parentAgentId: string) => ({ _meta: mark('context', { parentAgentId }) })
    const says = (value: string, agent: string) => ({
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value }, ...of(agent) },
    })
    const tool = { 'cognition.ai/inferenceToolName': 'run_subagent' }
    expect(
      await rows(
        'devin',
        call('e1', 'pending', { title: 'Tool', kind: 'other', _meta: tool }),
        call('e1', 'in_progress', {
          title: 'Run subagent',
          _meta: { ...tool, ...mark('started', { agentId: 'sub-1', task: 'Read the README.', title: 'Reader', model: 'swe' }) },
        }),
        says('Reading. ', 'sub-1'),
        call('e2', 'pending', { title: 'Read README.md', kind: 'read', ...of('sub-1') }),
        call('e2', 'completed', of('sub-1')),
        says('Meanwhile. ', 'root'),
        call('e1', 'completed', { _meta: mark('completed', { agentId: 'sub-1', success: true, summary: 'It is short.' }) }),
        call('e3', 'in_progress', { title: 'Tool', _meta: { ...tool, ...mark('started', { agentId: 'sub-2', task: 'Break it.' }) } }),
        // Told of by the call that looked at it.
        call('e4', 'completed', {
          title: 'Read subagent',
          _meta: mark('completed', { agentId: 'sub-2', success: false, summary: 'It held.' }),
        }),
        call('e5', 'pending', { title: 'Tool', _meta: tool }),
        call('e5', 'failed', { ...text('subagents are off') }),
      ),
    ).toEqual([
      {
        title: 'Reader',
        status: 'done',
        prompt: 'Read the README.',
        result: 'It is short.',
        steps: ['Reading. ', expect.stringContaining('Read README.md')],
      },
      'Meanwhile. ',
      { title: 'Break it.', status: 'failed', prompt: 'Break it.', error: 'It held.' },
      expect.stringContaining('Read subagent'),
      expect.stringMatching(/^failed /u),
    ])
  })
})

describe('a call that may start a subagent', () => {
  const reads = (presetId: string, fields: Omit<ToolFields, 'toolCallId'>, meta?: Record<string, unknown>) =>
    HARNESS_PROFILES.get(presetId)!.readSubagentCall!(
      { toolCallId: 'x', ...fields },
      { sessionUpdate: 'tool_call_update', ...(meta ? { _meta: meta } : {}) },
    )
  const heard = (update: Record<string, unknown>) =>
    HARNESS_PROFILES.get('mimo')!.readChildEnd!({ sessionUpdate: 'tool_call_update', status: 'completed', ...update })

  it.each([
    ['kilo', { title: 'task', rawInput: {} }],
    ['mimo', { title: 'actor', rawInput: {} }],
    ['kimi', { title: 'Agent' }],
    ['omp', { name: 'task', rawInput: {} }],
    ['cline', { title: 'spawn_agent' }],
    ['droid', { title: 'Task' }],
    ['codebuddy', { name: 'Agent' }],
    ['qoder', { name: 'Agent', title: 'Look' }],
    ['devin', { name: 'run_subagent', title: 'Tool' }],
  ])('of %s has no row before it says what it starts, and its own when it never does', (presetId, fields) => {
    expect(reads(presetId, { ...fields, status: 'pending' })).toEqual({ kind: 'undecided' })
    expect(reads(presetId, { ...fields, status: 'failed' })).toBeUndefined()
    expect(reads(presetId, { title: 'Read a file', status: 'pending', rawInput: { path: 'a' } })).toBeUndefined()
  })

  it('of MiMo Code leaves a message to its main agent, one that did not arrive and a stop that found nothing as calls', () => {
    const operation = (value: Record<string, unknown>, status: string, metadata: Record<string, unknown> = {}) =>
      reads('mimo', { title: 'actor', status, rawInput: { operation: value }, rawOutput: { output: '', metadata } })
    const send = { action: 'send', to_actor_id: 'explore-1', content: 'Go on.' }
    expect(operation(send, 'in_progress')).toEqual({ kind: 'undecided' })
    expect(operation(send, 'completed', { inboxID: 'i' })).toMatchObject({ kind: 'message', targetId: 'explore-1' })
    expect(operation(send, 'completed', { error: 'receiver not found' })).toBeUndefined()
    expect(operation({ ...send, to_session_id: 'ses_other' }, 'completed', { inboxID: 'i' })).toBeUndefined()
    expect(operation(send, 'failed')).toBeUndefined()
    expect(operation({ action: 'cancel', actor_id: 'explore-1' }, 'completed', { status: 'idle' })).toBeUndefined()
    expect(operation({ action: 'models' }, 'completed')).toBeUndefined()
    // It waits no longer, and the subagent goes on.
    const run = { action: 'run', description: 'Look', prompt: 'Look.', subagent_type: 'explore' }
    expect(operation(run, 'completed', { actorId: 'explore-1', status: 'timeout' })).toMatchObject({ status: 'running', async: true })
  })

  it('of MiMo Code says how one ended only when it is over', () => {
    const rawInput = { operation: { action: 'wait', actor_id: 'explore-1' } }
    const told = { actor_id: 'explore-1', executionState: 'completed', result: 'Done.' }
    expect(heard({ rawInput, rawOutput: { output: JSON.stringify(told) } })).toEqual({
      sessionId: 'explore-1',
      outcome: 'done',
      text: 'Done.',
    })
    expect(heard({ rawInput, rawOutput: { output: JSON.stringify({ ...told, executionState: 'cancelled' }) } })).toEqual({
      sessionId: 'explore-1',
      outcome: 'cancelled',
    })
    expect(heard({ rawInput, rawOutput: { output: JSON.stringify({ ...told, executionState: 'running' }) } })).toBeUndefined()
    expect(heard({ rawInput, rawOutput: { output: `${JSON.stringify(told)}\nA user message arrived.` } })).toBeUndefined()
    expect(heard({ rawInput: { operation: { action: 'models' } }, rawOutput: { output: '{}' } })).toBeUndefined()
    expect(heard({ rawInput, rawOutput: { error: 'x' }, status: 'failed' })).toBeUndefined()
  })
})

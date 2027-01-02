// Claude's own slash commands on the SDK wire: the list, how one is sent, and what Latch follows of what it changed.
import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { claudeProfile } from '../src/profiles/claude-agent.ts'
import { SESSION_MOVED_UPDATE, SET_TITLE_METHOD } from '../src/protocol.ts'
import { refusedByWords, refusedCommand } from '../src/runtime/command-policy.ts'
import { FakeQuery, harness, optionValue, tick, TOKEN, updates, type Harness } from './helpers/claude-query.ts'

const NEXT = '5a1f0c9e-7b2d-4e63-8a94-3c5d6e7f8091'

/** Rows as Claude Code 2.1.358 lists them. */
const ROWS = [
  { name: 'clear', aliases: ['reset', 'new'], description: 'Start over', argumentHint: '[name]', builtin: true },
  { name: 'code-review', aliases: ['review'], description: 'For the model', menuDescription: 'Review a diff', builtin: true },
  { name: 'compact', description: 'Compact', builtin: true },
  { name: 'context', description: 'Context', builtin: true },
  { name: 'effort', description: 'Effort', builtin: true },
  { name: 'model', description: 'Model', builtin: true },
  { name: 'rename', aliases: ['name'], description: 'Rename', builtin: true },
  { name: 'doctor', description: 'Doctor', builtin: true },
  { name: '__internal', description: 'Internal', builtin: true },
]

async function open(commands: unknown[] = ROWS) {
  const init = await FakeQuery.prototype.initializationResult.call({} as FakeQuery)
  vi.spyOn(FakeQuery.prototype, 'initializationResult').mockResolvedValueOnce({ ...init, commands } as never)
  const h = harness()
  const { sessionId } = (await h.wire.request('session/new', { cwd: '/work', mcpServers: [] })) as { sessionId: string }
  return { h, sessionId, q: h.queries[0]! }
}

function send(h: Harness, sessionId: string, text: string) {
  return h.wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] })
}

/** What Claude sends for a command it ran itself. */
function answered(q: FakeQuery, sessionId: string, command: string, over: Record<string, unknown> = {}) {
  q.out.push({
    type: 'result',
    subtype: 'success',
    is_error: false,
    num_turns: 0,
    local_command: command,
    session_id: sessionId,
    user_message_uuids: [q.prompts.at(-1)!.uuid],
    ...over,
  })
}

const listed = (h: Harness) => updates(h, 'available_commands_update').at(-1)!.availableCommands as Array<Record<string, unknown>>

describe('the list of Claude’s commands', () => {
  it('says whose each command is, by which names it answers and how an MCP prompt is typed', async () => {
    const { h, sessionId, q } = await open([
      ...ROWS,
      { name: 'ship-it', description: 'Ship (project)', descriptionEnding: ' (project)', source: 'project' },
      { name: 'mine', description: 'My skill (user)', descriptionEnding: ' (user)', source: 'user' },
      { name: 'research', description: 'Research', builtin: true, source: 'workflow' },
      { name: 'tools:tidy', description: '(tools) Tidy up' },
      { name: 'demo.tools:greet (MCP)', description: 'Say hi' },
      { name: 'demo.tools:gone (MCP)', description: 'Listed by no init' },
      { name: 'odd', description: 'Unknown origin', source: 'later' },
      { name: 42 },
    ])
    expect(listed(h)).toEqual([
      { name: 'clear', description: 'Start over', input: { hint: '[name]' }, aliases: ['reset', 'new'] },
      { name: 'code-review', description: 'Review a diff', aliases: ['review'] },
      { name: 'compact', description: 'Compact' },
      { name: 'context', description: 'Context' },
      { name: 'effort', description: 'Effort' },
      { name: 'model', description: 'Model' },
      { name: 'rename', description: 'Rename', aliases: ['name'] },
      { name: 'doctor', description: 'Doctor' },
      { name: 'ship-it', description: 'Ship', scope: 'project' },
      { name: 'mine', description: 'My skill', scope: 'user' },
      { name: 'research', description: 'Research' },
      { name: 'tools:tidy', description: '(tools) Tidy up', scope: 'plugin' },
      { name: 'mcp__demo_tools__greet', description: 'Say hi', scope: 'mcp' },
      { name: 'mcp__demo_tools__gone', description: 'Listed by no init', scope: 'mcp' },
      { name: 'odd', description: 'Unknown origin' },
    ])

    // `init` names everything again and what only it knows; the detailed rows stay, and a terminal command goes.
    q.out.push({
      type: 'system',
      subtype: 'init',
      session_id: sessionId,
      slash_commands: ['clear', 'compact', 'reset', 'odd', '__internal', 'mcp__demo_tools__greet', 'mcp__late__ask'],
      terminal_slash_commands: ['doctor', 'odd'],
    })
    await tick()
    const names = listed(h).map(item => item.name)
    expect(names).not.toContain('odd')
    expect(names).not.toContain('__internal')
    expect(names).not.toContain('reset')
    expect(names).toContain('mcp__demo_tools__greet')
    expect(names).not.toContain('mcp__demo_tools__gone')
    // One that still answers when typed stays in the report, so that it goes out as a command; the menu leaves it out.
    expect(names).toContain('doctor')
    expect(claudeProfile.commands!.hidden).toContain('doctor')
    expect(listed(h)[0]).toMatchObject({ name: 'clear', aliases: ['reset', 'new'] })
    expect(listed(h).at(-1)).toEqual({ name: 'mcp__late__ask', scope: 'mcp' })
  })

  it('says which commands Claude carries out anywhere in a message: the skills its `init` names', async () => {
    const { h, sessionId, q } = await open([
      ...ROWS,
      { name: 'ship-it', description: 'Ship (project)', descriptionEnding: ' (project)', source: 'project' },
      { name: 'mine', description: 'My skill (user)', descriptionEnding: ' (user)', source: 'user' },
    ])
    // Before an `init` says which are skills, none is: chosen after other words each goes to the start.
    expect(listed(h).some(item => 'inline' in item)).toBe(false)
    const init = { type: 'system', subtype: 'init', session_id: sessionId }
    q.out.push({ ...init, skills: ['ship-it', '/code-review', 'not-listed', 7] })
    await tick()
    expect(
      listed(h)
        .filter(item => item.inline)
        .map(item => item.name),
    ).toEqual(['code-review', 'ship-it'])
    // That is what the wire says. The runtime keeps one a rule refuses for some of its words (`/code-review --comment`)
    // as the first word only, where it is asked about.
    expect(refusedByWords(claudeProfile.commands, 'code-review', {})).toBe(true)
    expect(refusedByWords(claudeProfile.commands, 'ship-it', { scope: 'project' })).toBe(false)
    expect(listed(h).find(item => item.name === 'ship-it')).toEqual({
      name: 'ship-it',
      description: 'Ship',
      scope: 'project',
      inline: true,
    })
    // An `init` that names none takes the mark back, and one without the field says nothing about it.
    const reports = updates(h, 'available_commands_update').length
    q.out.push({ ...init, slash_commands: ['clear'], terminal_slash_commands: [] })
    await tick()
    expect(updates(h, 'available_commands_update')).toHaveLength(reports)
    q.out.push({ ...init, skills: [] })
    await tick()
    expect(listed(h).some(item => 'inline' in item)).toBe(false)
  })
})

describe('sending one of Claude’s commands', () => {
  it('puts the command after what is attached to it, and leaves other text where it was', async () => {
    const { h, sessionId, q } = await open()
    const image = { type: 'image', data: 'AAAA', mimeType: 'image/png' }
    const attached = async (text: string) => {
      const count = q.prompts.length
      void h.wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }, image] })
      await vi.waitFor(() => expect(q.prompts).toHaveLength(count + 1))
      answered(q, sessionId, 'context')
      await tick()
      return (q.prompts.at(-1)!.message as { content: Array<{ type: string }> }).content.map(block => block.type)
    }
    expect(await attached('/context')).toEqual(['image', 'text'])
    expect(await attached('/Users/someone/a.png looks wrong')).toEqual(['text', 'image'])
    expect(await attached('see this')).toEqual(['text', 'image'])
  })

  it('refuses a review that runs in the cloud wherever that stands, and sends any other', async () => {
    const { h, sessionId, q } = await open()
    await expect(send(h, sessionId, '/review --fix Ultra')).rejects.toThrow('云端')
    expect(q.prompts).toHaveLength(0)
    const sent = send(h, sessionId, '/code-review high ultra-branch')
    await tick()
    answered(q, sessionId, 'code-review')
    await sent
    expect(q.prompts).toHaveLength(1)
  })

  it('takes a project’s own review for what it is', async () => {
    const { h, sessionId, q } = await open([{ name: 'review', description: 'Ours', source: 'project' }])
    void send(h, sessionId, '/review ultra')
    await tick()
    expect(q.prompts).toHaveLength(1)
  })

  it('refuses what widens permission, changes logins or settings, or leaves this computer', () => {
    const why = (name: string, args = '', scope?: 'project') =>
      refusedCommand(claudeProfile.commands, name, args, scope ? { scope } : {})?.why
    const absent = (name: string) => refusedCommand(claudeProfile.commands, name, '', 'absent')
    expect(why('auto-mode-setup')).toBe('mode')
    expect(why('add-dir', '/tmp')).toBe('folders')
    expect(why('logout')).toBe('login')
    // A review that posts what it finds, whoever wrote the command.
    expect(why('code-review', 'high main --comment')).toBe('publish')
    expect(why('review', '--fix --comment=all', 'project')).toBe('publish')
    expect(why('review', 'high main')).toBeUndefined()
    expect(why('plugin', 'install x')).toBe('extensions')
    expect(why('heapdump')).toBe('secrets')
    expect(why('routines')).toBe('cloud')
    expect([why('config'), why('settings', 'theme=dark')]).toEqual([undefined, 'settings'])
    expect([why('import', '--dry-run'), why('import'), why('import', 'codex')]).toEqual([undefined, 'settings', 'settings'])
    // A project may name a command as it likes, unless the name is one that posts, signs in or opens folders.
    expect([why('schedule', '', 'project'), why('design-sync', '', 'project')]).toEqual([undefined, 'publish'])
    // Claude does not list these here, and some would reach the model as words.
    expect(absent('plan')).toMatchObject({ why: 'terminal', instead: 'permission' })
    expect(absent('steward')).toMatchObject({ why: 'terminal' })
    for (const name of [
      'autocompact',
      'batch',
      'claude-approvals',
      'fewer-permission-prompts',
      'update-config',
      'doctor',
      'reload-plugins',
    ])
      expect([name, why(name, 'x')]).toEqual([name, undefined])
  })
})

describe('what Latch follows of a command', () => {
  it('goes on in the session /clear leads to: prompts, names and stops use its ID', async () => {
    const { h, sessionId, q } = await open()
    const cleared = send(h, sessionId, '/reset')
    await tick()
    q.out.push({ type: 'command_lifecycle', state: 'started', command_uuid: q.prompts[0]!.uuid, session_id: sessionId })
    q.out.push({ type: 'conversation_reset', new_conversation_id: randomUUID(), session_id: sessionId })
    q.out.push({ type: 'system', subtype: 'background_tasks_changed', tasks: [], session_id: sessionId })
    await tick()
    expect(updates(h, SESSION_MOVED_UPDATE)).toEqual([])
    q.out.push({ type: 'system', subtype: 'session_title_changed', title: 'Kept name', session_id: NEXT })
    q.out.push({ type: 'system', subtype: 'init', session_id: NEXT, user_message_uuids: [q.prompts[0]!.uuid], slash_commands: ['clear'] })
    answered(q, NEXT, 'reset')
    await expect(cleared).resolves.toMatchObject({ stopReason: 'end_turn' })
    const moves = h.sent.filter(item => item.update?.sessionUpdate === SESSION_MOVED_UPDATE)
    expect(moves).toEqual([
      expect.objectContaining({ sessionId, update: { sessionUpdate: SESSION_MOVED_UPDATE, next: NEXT, cleared: true } }),
    ])
    expect(h.sent.find(item => item.update?.title === 'Kept name')?.sessionId).toBe(NEXT)

    await expect(send(h, sessionId, 'old')).rejects.toThrow('Session not found')
    await h.wire.request(SET_TITLE_METHOD, { sessionId: NEXT, title: 'New name' })
    expect(q.calls).toContainEqual(['renameSession', 'New name', NEXT])
    const next = send(h, NEXT, 'and now')
    await tick()
    expect(q.prompts[1]).toMatchObject({ session_id: NEXT })
    h.wire.notify('session/cancel', { sessionId: NEXT })
    q.interruptAck!()
    answered(q, NEXT, 'x', { subtype: 'error_during_execution', is_error: true })
    await expect(next).resolves.toMatchObject({ stopReason: 'cancelled' })
  })

  it('takes no other session’s message for a move', async () => {
    const { h, sessionId, q } = await open()
    q.out.push({ type: 'system', subtype: 'status', session_id: NEXT })
    q.out.push({ type: 'conversation_reset', session_id: sessionId })
    q.out.push({ type: 'system', subtype: 'status', session_id: '../../elsewhere' })
    q.out.push({ type: 'assistant', parent_tool_use_id: 'toolu_1', session_id: NEXT, message: { content: [] } })
    await tick()
    expect(updates(h, SESSION_MOVED_UPDATE)).toEqual([])
  })

  it('reads the model and the effort back once their command ran', async () => {
    const { h, sessionId, q } = await open()
    const run = async (text: string, applied: { model: string; effort: string | null }) => {
      const before = updates(h, 'config_option_update').length
      const done = send(h, sessionId, text)
      await tick()
      q.applied = applied
      answered(q, sessionId, text.slice(1).split(' ')[0]!)
      await done
      const said = updates(h, 'config_option_update').slice(before)
      return said.map(update => [optionValue(update.configOptions, 'model'), optionValue(update.configOptions, 'effort')])
    }
    expect(await run('/model sonnet', { model: 'claude-sonnet-5', effort: 'medium' })).toEqual([['sonnet', 'default']])
    expect(await run('/effort high', { model: 'claude-sonnet-5', effort: 'high' })).toEqual([['sonnet', 'high']])
    // A word Claude does not know changes nothing, and neither does asking what is set.
    expect(await run('/effort loud', { model: 'claude-sonnet-5', effort: 'high' })).toEqual([])
    const reads = q.calls.filter(call => call[0] === 'getSettings').length
    expect(await run('/effort', { model: 'claude-sonnet-5', effort: 'high' })).toEqual([])
    expect(q.calls.filter(call => call[0] === 'getSettings')).toHaveLength(reads)
    expect(await run('/effort auto', { model: 'claude-sonnet-5', effort: 'medium' })).toEqual([['sonnet', 'default']])
    expect(await run('/model default', { model: 'claude-opus-5', effort: 'medium' })).toEqual([['default', 'default']])
    expect(await run('/model later-model', { model: 'later-model', effort: null })).toEqual([['later-model', undefined]])
  })

  it('says a name Claude reports once, and not the one Latch just gave it', async () => {
    const { h, sessionId, q } = await open()
    const titled = (title: string) => q.out.push({ type: 'system', subtype: 'session_title_changed', title, session_id: sessionId })
    vi.spyOn(q, 'renameSession').mockImplementation(async title => {
      titled(title)
      await tick()
    })
    await h.wire.request(SET_TITLE_METHOD, { sessionId, title: 'From Latch' })
    await tick()
    expect(updates(h, 'session_info_update')).toEqual([])
    titled(`Typed ${TOKEN}`)
    titled(`Typed ${TOKEN}`)
    await tick()
    expect(updates(h, 'session_info_update')).toEqual([{ sessionUpdate: 'session_info_update', title: 'Typed [redacted]' }])
    vi.spyOn(q, 'renameSession').mockRejectedValueOnce(new Error('not now'))
    await expect(h.wire.request(SET_TITLE_METHOD, { sessionId, title: 'Refused' })).rejects.toThrow('not now')
    titled('Refused')
    await tick()
    expect(updates(h, 'session_info_update').at(-1)).toMatchObject({ title: 'Refused' })
  })
})

describe('what Claude says beside its answer', () => {
  it('shows a prompt its hook blocked once, and leaves its passing remarks out', async () => {
    const { h, sessionId, q } = await open()
    const sent = send(h, sessionId, 'blocked')
    await tick()
    const text = `UserPromptSubmit operation blocked by hook:\nno ${TOKEN}`
    q.out.push({ type: 'system', subtype: 'informational', level: 'info', content: 'in passing', session_id: sessionId })
    q.out.push({ type: 'system', subtype: 'informational', level: 'warning', content: text, session_id: sessionId })
    answered(q, sessionId, '', { result: text })
    await sent
    expect(updates(h, 'notice')).toEqual([
      { sessionUpdate: 'notice', severity: 'warning', title: 'UserPromptSubmit operation blocked by hook:', description: 'no [redacted]' },
    ])
    expect(updates(h, 'agent_message_chunk')).toEqual([])
  })

  it('opens one record as a compaction begins and closes the same one as it ends, or with the turn', async () => {
    const { h, sessionId, q } = await open()
    const at = (subtype: string, more: Record<string, unknown>) => q.out.push({ type: 'system', subtype, session_id: sessionId, ...more })
    const turn = async (text: string, during: () => void) => {
      const sent = send(h, sessionId, text)
      await tick()
      at('status', { status: 'compacting' })
      at('status', { status: 'compacting' })
      during()
      answered(q, sessionId, '')
      await sent
      const rows = updates(h, 'compaction_update').splice(-2)
      expect(new Set(rows.map(row => row.compactionId)).size).toBe(1)
      return rows.map(row => row.status)
    }
    expect(
      await turn('one', () => {
        at('status', { status: null, compact_result: 'success' })
        at('compact_boundary', { uuid: NEXT, compact_metadata: { trigger: 'auto' } })
      }),
    ).toEqual(['in_progress', 'completed'])
    expect(await turn('two', () => at('status', { status: null, compact_result: 'failed' }))).toEqual(['in_progress', 'failed'])
    expect(await turn('three', () => {})).toEqual(['in_progress', 'unknown'])
    expect(updates(h, 'compaction_update')).toHaveLength(6)
  })

  it('says what its terminal shows as pressing, once, and nothing else of it', async () => {
    const { h, sessionId, q } = await open()
    const said = (key: string, priority: string, text: string) =>
      q.out.push({ type: 'system', subtype: 'notification', session_id: sessionId, key, priority, text })
    said('a', 'high', `No sandbox ${TOKEN}`)
    said('a', 'high', 'No sandbox again')
    said('b', 'low', 'A tip')
    said('c', 'immediate', 'Key refused')
    await tick()
    expect(updates(h, 'notice').map(notice => notice.title)).toEqual(['No sandbox [redacted]', 'Key refused'])
  })

  it('reads the model back that an organisation put in the place of the chosen one, not of another', async () => {
    const { h, sessionId, q } = await open()
    const restricted = (requested_model: string, effective_model: string) =>
      q.out.push({
        type: 'system',
        subtype: 'informational',
        level: 'warning',
        content: 'Restricted',
        session_id: sessionId,
        model_restriction: { requested_model, effective_model, at: 'start' },
      })
    restricted('claude-haiku-5', 'claude-sonnet-5')
    await tick()
    expect(updates(h, 'config_option_update')).toEqual([])
    restricted('claude-opus-5', 'claude-sonnet-5')
    await tick()
    expect(optionValue(updates(h, 'config_option_update').at(-1)!.configOptions, 'model')).toBe('sonnet')
  })

  it('shows a failed compaction, except where the person typed /compact and Claude answers it', async () => {
    const { h, sessionId, q } = await open()
    const failed = {
      type: 'system',
      subtype: 'status',
      status: null,
      compact_result: 'failed',
      compact_error: 'no room',
      session_id: sessionId,
    }
    const typed = send(h, sessionId, '/compact')
    await tick()
    q.out.push(failed)
    answered(q, sessionId, 'compact')
    await typed
    expect(updates(h, 'compaction_update')).toEqual([])
    const plain = send(h, sessionId, 'go on')
    await tick()
    q.out.push({ ...failed, compact_result: 'success', compact_error: undefined })
    q.out.push(failed)
    answered(q, sessionId, '')
    await plain
    expect(updates(h, 'compaction_update')).toMatchObject([{ status: 'failed', error: 'no room' }])
  })

  it('shows a plugin that did not load once, though every turn repeats it', async () => {
    const { h, sessionId, q } = await open()
    const init = {
      type: 'system',
      subtype: 'init',
      session_id: sessionId,
      plugin_errors: [{ plugin: 'tidy', type: 'generic-error', message: `Bad manifest ${TOKEN}`, path: '/somewhere' }, { type: 'x' }],
    }
    q.out.push(init)
    q.out.push(init)
    await tick()
    expect(updates(h, 'notice')).toEqual([
      { sessionUpdate: 'notice', severity: 'warning', title: '插件 tidy 加载失败', description: 'Bad manifest [redacted]' },
    ])
  })
})

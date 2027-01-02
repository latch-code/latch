// Fast mode on the SDK wire, and the messages Claude sends beside its answer about its login and its tools.
import { describe, expect, it, vi } from 'vitest'
import { AUTH_STATUS_METHOD } from '../src/protocol.ts'
import { FakeQuery, harness, MODELS, optionValue, tick, updates, type Harness } from './helpers/claude-query.ts'

/** `default` has no fast mode; the other two do. */
const LISTED = [
  ...MODELS.map(model => (model.value === 'sonnet' ? { ...model, supportsFastMode: true } : model)),
  { value: 'quick', displayName: 'Quick', resolvedModel: 'claude-quick-1', supportsFastMode: true },
]
const OFF = { fast_mode_state: 'off', fast_mode_disabled_reason: 'sdk_opt_in_required' }
const ON = { fast_mode_state: 'on' }

interface Fake {
  /** What Claude answers once asked to turn it on. */
  takes?: Record<string, unknown>
  start?: Record<string, unknown>
  account?: Record<string, unknown>
  model?: string
  route?: { model: string; models: string[] }
}

async function open({ takes = ON, start = OFF, account, model = 'claude-sonnet-5', route }: Fake = {}) {
  const init = await FakeQuery.prototype.initializationResult.call({} as FakeQuery)
  const answer = { ...init, models: LISTED, ...(account ? { account } : {}) }
  vi.spyOn(FakeQuery.prototype, 'initializationResult').mockResolvedValueOnce({ ...answer, ...start } as never)
  vi.spyOn(FakeQuery.prototype, 'getContextUsage').mockResolvedValueOnce({ totalTokens: 1, maxTokens: 2, model })
  const h = harness(route)
  const { sessionId, configOptions, _meta } = (await h.wire.request('session/new', { cwd: '/work', mcpServers: [] })) as {
    sessionId: string
    configOptions: unknown[]
    _meta: { latch: { perModel: Array<{ model: string; options: unknown[] }> } }
  }
  const q = h.queries[0]!
  const claude = { flag: false as unknown, takes }
  vi.spyOn(q, 'applyFlagSettings').mockImplementation(async settings => {
    q.calls.push(['applyFlagSettings', settings])
    if ('fastMode' in settings) claude.flag = settings.fastMode
  })
  vi.spyOn(q, 'getSettings').mockImplementation(
    async () => ({ applied: q.applied, effective: { fastMode: claude.flag, env: { SECRET: 'x' } } }) as never,
  )
  const reinitialize = vi.fn(async () => ({ ...answer, ...(claude.flag === true ? claude.takes : OFF) }))
  Object.assign(q, { reinitialize })
  const set = async (configId: string, value: string) =>
    ((await h.wire.request('session/set_config_option', { sessionId, configId, value })) as { configOptions: unknown[] }).configOptions
  const flags = () => q.calls.filter(([name]) => name === 'applyFlagSettings').map(([, settings]) => settings)
  return { h, sessionId, q, configOptions, perModel: _meta.latch.perModel, claude, reinitialize, set, flags }
}

const fastOf = (options: unknown) =>
  (options as Array<{ id: string; options: Array<{ value: string; name: string; description?: string }> }>).find(
    option => option.id === 'fast',
  )
const lastOptions = (h: Harness) => updates(h, 'config_option_update').at(-1)?.configOptions
const send = (h: Harness, sessionId: string, text = 'hi') =>
  h.wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] })
const result = (q: FakeQuery, over: Record<string, unknown> = {}) =>
  q.out.push({ type: 'result', subtype: 'success', is_error: false, user_message_uuid: q.prompts.at(-1)!.uuid, ...over })

describe('Claude’s fast mode as the speed option', () => {
  it('is offered only on models that have it, with what it costs', async () => {
    const { configOptions, perModel } = await open()
    expect(fastOf(configOptions)).toEqual({
      type: 'select',
      id: 'fast',
      category: 'model_config',
      name: '速度',
      currentValue: 'off',
      options: [
        { value: 'off', name: '标准' },
        { value: 'on', name: '快速（额外计费）', description: '按额外用量计费' },
      ],
    })
    expect(perModel.map(entry => [entry.model, fastOf(entry.options) !== undefined])).toEqual([
      ['default', false],
      ['sonnet', true],
      ['quick', true],
    ])
    expect(fastOf((await open({ model: 'claude-opus-5' })).configOptions)).toBeUndefined()
    const keyed = await open({ account: { apiKeySource: 'ANTHROPIC_API_KEY', apiProvider: 'firstParty' } })
    expect(fastOf(keyed.configOptions)?.options[1]).toMatchObject({ name: '快速（更高单价）', description: '按更高单价计费' })
  })

  it.each([
    'free',
    'extra_usage_disabled',
    'preference',
    'not_first_party',
    'disabled_by_env',
    'model_not_allowed',
    'pending',
    'new_reason',
  ])('is not offered while Claude names %s against it', async reason => {
    const { configOptions, set, flags } = await open({ start: { fast_mode_state: 'off', fast_mode_disabled_reason: reason } })
    expect(fastOf(configOptions)).toBeUndefined()
    await expect(set('fast', 'on')).rejects.toThrow('Claude 现在不能使用快速模式。')
    expect(flags()).toEqual([])
  })

  it('is not offered when Claude reports no state or a reason that cannot be read, nor on a model service', async () => {
    expect(fastOf((await open({ start: {} })).configOptions)).toBeUndefined()
    for (const reason of [7, 'x'.repeat(65)]) {
      const { configOptions } = await open({ start: { fast_mode_state: 'off', fast_mode_disabled_reason: reason } })
      expect(fastOf(configOptions)).toBeUndefined()
    }
    expect(fastOf((await open({ route: { model: 'sonnet', models: ['sonnet'] } })).configOptions)).toBeUndefined()
  })

  it('never starts a session with it, and turns it on and off through the flag layer, read back from Claude', async () => {
    const { q, set, flags, reinitialize } = await open()
    expect(q.options.settings).toBeUndefined()
    expect(optionValue(await set('fast', 'on'), 'fast')).toBe('on')
    expect(flags()).toEqual([{ fastMode: true }])
    expect(reinitialize).toHaveBeenCalledTimes(1)
    expect(optionValue(await set('fast', 'off'), 'fast')).toBe('off')
    expect(flags()).toEqual([{ fastMode: true }, { fastMode: false }])
    await expect(set('fast', 'maybe')).rejects.toMatchObject({ code: -32602 })
  })

  it('takes it back when Claude did not turn it on, says why, and no longer offers what the account cannot use', async () => {
    const refused = await open({ takes: { fast_mode_state: 'off', fast_mode_disabled_reason: 'extra_usage_disabled' } })
    await expect(refused.set('fast', 'on')).rejects.toThrow('账号没有开启额外用量')
    expect(refused.flags()).toEqual([{ fastMode: true }, { fastMode: false }])
    expect(fastOf(await refused.set('mode', 'plan'))).toBeUndefined()

    const later = await open({ takes: { fast_mode_state: 'off', fast_mode_disabled_reason: 'pending' } })
    await expect(later.set('fast', 'on')).rejects.toThrow('请稍后再试')
    expect(optionValue(await later.set('mode', 'plan'), 'fast')).toBe('off')

    const broken = await open()
    broken.reinitialize.mockRejectedValueOnce(new Error('gone'))
    await expect(broken.set('fast', 'on')).rejects.toThrow('gone')
    expect(broken.flags()).toEqual([{ fastMode: true }, { fastMode: false }])
  })

  it('does not say it is off while Claude’s settings still have it on', async () => {
    const { q, set } = await open({ start: ON })
    vi.spyOn(q, 'getSettings').mockResolvedValue({ effective: { fastMode: true } } as never)
    await expect(set('fast', 'off')).rejects.toThrow('没有读到 Claude 已关闭快速模式')
    expect(optionValue(await set('mode', 'plan'), 'fast')).toBe('on')
  })

  it('goes off during a turn, but is turned on only when Claude is idle', async () => {
    const { h, sessionId, q, set, flags, reinitialize } = await open()
    await set('fast', 'on')
    const turn = send(h, sessionId)
    await tick()
    expect(optionValue(await set('fast', 'off'), 'fast')).toBe('off')
    await expect(set('fast', 'on')).rejects.toThrow('空闲后才能打开')
    expect(flags()).toEqual([{ fastMode: true }, { fastMode: false }])
    expect(reinitialize).toHaveBeenCalledTimes(1)
    result(q, OFF)
    await turn
  })

  it('follows what an init and a result say, and keeps it through a cooldown', async () => {
    const { h, sessionId, q, set, flags } = await open()
    await set('fast', 'on')
    const turn = send(h, sessionId)
    await tick()
    q.out.push({ type: 'system', subtype: 'init', session_id: sessionId, fast_mode_state: 'cooldown' })
    await tick()
    expect(optionValue(lastOptions(h), 'fast')).toBe('on')
    expect(fastOf(lastOptions(h))!.options[1]).toEqual({
      value: 'on',
      name: '快速（暂停中）',
      description: '按额外用量计费',
    })
    result(q, ON)
    await turn
    expect(fastOf(lastOptions(h))!.options[1]!.name).toBe('快速（额外计费）')
    expect(flags()).toEqual([{ fastMode: true }])
    // The same word again is no news.
    const said = updates(h, 'config_option_update').length
    q.out.push({ type: 'system', subtype: 'init', session_id: sessionId, ...ON })
    await tick()
    expect(updates(h, 'config_option_update')).toHaveLength(said)
  })

  it('sends Claude’s own /fast as typed and follows it, its model too, and leaves nothing of Latch’s behind', async () => {
    const { h, sessionId, q, set, flags } = await open()
    q.applied = { model: 'claude-sonnet-5', effort: null }
    q.out.push({ type: 'system', subtype: 'commands_changed', session_id: sessionId, commands: [{ name: 'fast', builtin: true }] })
    await set('fast', 'on')
    let turn = send(h, sessionId, '/fast off')
    await tick()
    expect(q.prompts.at(-1)).toMatchObject({ message: { content: [{ type: 'text', text: '/fast off' }] } })
    result(q, { local_command: 'fast', num_turns: 0, ...OFF })
    await turn
    expect(optionValue(lastOptions(h), 'fast')).toBe('off')
    expect(flags()).toEqual([{ fastMode: true }, { fastMode: false }])

    q.applied = { model: 'claude-quick-1', effort: null }
    turn = send(h, sessionId, '/fast')
    await tick()
    result(q, { local_command: 'fast', num_turns: 0, ...ON })
    await turn
    expect(optionValue(lastOptions(h), 'fast')).toBe('on')
    expect(optionValue(lastOptions(h), 'model')).toBe('quick')
  })

  it('asks Claude again after another model, and leaves it off for good on one without it', async () => {
    const { set, flags, claude } = await open()
    await set('fast', 'on')
    expect(optionValue(await set('model', 'quick'), 'fast')).toBe('on')
    expect(flags()).toEqual([{ fastMode: true }])
    claude.takes = { fast_mode_state: 'off' }
    expect(optionValue(await set('model', 'sonnet'), 'fast')).toBe('off')
    expect(flags()).toEqual([{ fastMode: true }, { fastMode: false }])

    claude.takes = ON
    await set('fast', 'on')
    expect(fastOf(await set('model', 'default'))).toBeUndefined()
    expect(claude.flag).toBe(false)
    expect(optionValue(await set('model', 'sonnet'), 'fast')).toBe('off')
  })
})

describe('what Claude says beside its answer', () => {
  const logins = (h: Harness) => h.sent.filter(item => item.method === AUTH_STATUS_METHOD).map(item => item.params)

  it('pushes a login that ends or comes back during the session once, and nothing Claude printed about it', async () => {
    const { h, q } = await open()
    const say = (over: Record<string, unknown>) => q.out.push({ type: 'auth_status', isAuthenticating: false, output: [], ...over })
    const signedIn = { authStatus: { kind: 'account', label: 'Claude Max' } }
    say({})
    say({ isAuthenticating: true, output: ['open https://example.com/?code=abc123'] })
    await tick()
    expect(logins(h)).toEqual([signedIn])
    say({ output: ['code=abc123'], error: 'expired for someone@example.com' })
    say({ error: 'expired again' })
    await tick()
    expect(logins(h)).toEqual([signedIn, { authStatus: { kind: 'none' } }])
    say({})
    say({})
    await tick()
    expect(logins(h)).toEqual([signedIn, { authStatus: { kind: 'none' } }, signedIn])
    expect(JSON.stringify(h.sent)).not.toMatch(/abc123|someone@example|expired/u)
  })

  it('shows a login that completes in a session that started signed out', async () => {
    const { h, q } = await open({ account: { apiProvider: 'firstParty' } })
    expect(logins(h)).toEqual([])
    q.out.push({ type: 'auth_status', isAuthenticating: false, output: [] })
    await tick()
    expect(logins(h)).toEqual([{ authStatus: { kind: 'account' } }])
  })

  it('leaves the gateway’s login alone', async () => {
    const { h, q } = await open({ route: { model: 'sonnet', models: ['sonnet'] } })
    q.out.push({ type: 'auth_status', isAuthenticating: false, output: [], error: 'x' })
    await tick()
    expect(logins(h)).toEqual([{ authStatus: { kind: 'gateway', label: 'Custom model gateway' } }])
  })

  it('draws nothing for a tool’s progress or a summary of tools, and the turn goes on', async () => {
    const { h, sessionId, q } = await open()
    const turn = send(h, sessionId)
    await tick()
    const call = { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'sleep 9' } }
    q.out.push({ type: 'assistant', parent_tool_use_id: null, message: { id: 'msg_1', content: [call] } })
    q.out.push({
      type: 'system',
      subtype: 'task_started',
      task_id: 't1',
      tool_use_id: 'toolu_1',
      task_type: 'local_bash',
      is_backgrounded: false,
    })
    await tick()
    const before = h.sent.length
    const beat = { type: 'tool_progress', tool_name: 'Bash', parent_tool_use_id: null, elapsed_time_seconds: 3 }
    q.out.push({ ...beat, tool_use_id: 'toolu_1' })
    q.out.push({ ...beat, tool_use_id: 'unknown' })
    q.out.push({ type: 'tool_use_summary', summary: 'Ran a command', preceding_tool_use_ids: ['toolu_1'] })
    await tick()
    expect(h.sent).toHaveLength(before)
    result(q)
    await expect(turn).resolves.toMatchObject({ stopReason: 'end_turn' })
  })

  it('takes a command’s progress as a sign of life after an early idle, and no other tool’s', async () => {
    vi.useFakeTimers()
    try {
      const { h, sessionId, q } = await open()
      const flush = () => vi.advanceTimersByTimeAsync(0)
      let over = false
      const turn = send(h, sessionId)
      turn.then(
        () => (over = true),
        () => (over = true),
      )
      await flush()
      const call = { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'sleep 9' } }
      q.out.push({ type: 'assistant', parent_tool_use_id: null, message: { id: 'msg_1', content: [call] } })
      q.out.push({
        type: 'system',
        subtype: 'task_started',
        task_id: 't1',
        tool_use_id: 'toolu_1',
        task_type: 'local_bash',
        is_backgrounded: false,
      })
      const idle = { type: 'system', subtype: 'session_state_changed', state: 'idle' }
      q.out.push(idle)
      await flush()
      q.out.push({ type: 'tool_progress', tool_use_id: 'toolu_1', tool_name: 'Bash', parent_tool_use_id: null, elapsed_time_seconds: 3 })
      await flush()
      await vi.advanceTimersByTimeAsync(10_000)
      expect(over).toBe(false)
      q.out.push(idle)
      await flush()
      q.out.push({ type: 'tool_progress', tool_use_id: 'other', tool_name: 'Bash', parent_tool_use_id: null, elapsed_time_seconds: 3 })
      await flush()
      await vi.advanceTimersByTimeAsync(10_000)
      expect(over).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })
})

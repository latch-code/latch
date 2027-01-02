import { afterEach, describe, expect, it } from 'vitest'
import { SET_TITLE_METHOD } from '../src/protocol.ts'
import { setCodexStopLimits } from '../src/wires/codex.ts'
import { codexHome, waitFor, type Update } from './helpers/codex-wire.ts'

afterEach(() => setCodexStopLimits(undefined))

const running = async (home: Awaited<ReturnType<typeof codexHome>>, method = 'turn/start') =>
  waitFor(async () => expect((await home.sent(method)).length).toBeGreaterThan(0))

describe('/review', () => {
  it('runs on the permission chosen now, and says its result once', async () => {
    const home = await codexHome()
    const codex = await home.start()
    await codex.open()
    await codex.choose('mode', 'workspace-write')
    await codex.prompt('echo hello')
    await codex.choose('mode', 'read-only')
    const before = codex.text()
    await expect(codex.prompt('/review the names')).resolves.toMatchObject({ stopReason: 'end_turn' })
    expect(codex.text().slice(before.length)).toBe('Reviewed the names: no findings.')
    expect(await home.order('thread/settings/update', 'thread/resume', 'review/start')).toEqual([
      'thread/settings/update',
      'thread/resume',
      'review/start',
    ])
    expect((await home.sent('thread/settings/update'))[0]?.params?.sandboxPolicy).toEqual({ type: 'readOnly', networkAccess: false })
    await codex.prompt('/review')
    expect((await home.sent('review/start')).map(entry => entry.params?.target)).toEqual([
      { type: 'custom', instructions: 'the names' },
      { type: 'uncommittedChanges' },
    ])
    await expect(codex.prompt('echo after')).resolves.toMatchObject({ stopReason: 'end_turn' })
  })

  it('runs in a permission other than read-only neither when chosen nor when Codex still has it', async () => {
    const home = await codexHome({ FAKE_CODEX_SETTINGS: 'ignored' })
    const codex = await home.start()
    await codex.open()
    await codex.choose('mode', 'workspace-write')
    await expect(codex.prompt('/review')).rejects.toThrow('只能在「Read Only」权限下运行')
    await codex.prompt('echo hello')
    await codex.choose('mode', 'read-only')
    await expect(codex.prompt('/review')).rejects.toThrow('没有运行 /review')
    expect(await home.sent('review/start')).toHaveLength(0)
  })

  it('is stopped by the turn it started, takes no message meanwhile and leaves no words of its own', async () => {
    const home = await codexHome()
    const codex = await home.start()
    await codex.open()
    const review = codex.prompt('/review slow parts')
    await running(home, 'review/start')
    await expect(codex.steer('and this')).resolves.toEqual({ outcome: 'promptRequired' })
    codex.cancel()
    await expect(review).resolves.toEqual({ stopReason: 'cancelled' })
    expect(codex.text()).toBe('')
    expect(await home.sent('turn/interrupt')).toHaveLength(1)
  })

  it('says so when this Codex has none', async () => {
    const codex = await (await codexHome({ FAKE_CODEX_REVIEW: 'none' })).start()
    await codex.open()
    await expect(codex.prompt('/review')).rejects.toThrow('这个 Codex 不支持 /review')
  })
})

describe('/init, /plan and /rename', () => {
  it('asks for an AGENTS.md in one ordinary turn', async () => {
    const home = await codexHome()
    const codex = await home.start()
    await codex.open()
    await expect(codex.prompt('/init now')).rejects.toThrow('不接受参数或附件')
    await codex.prompt('/init')
    const [turn, ...more] = await home.sent('turn/start')
    expect(more).toEqual([])
    expect((turn!.params!.input as Array<{ text: string }>)[0]!.text).toMatch(/^Write an AGENTS\.md/u)
  })

  it('switches to plan mode, and sends the words that follow in it', async () => {
    const home = await codexHome({ FAKE_CODEX_COLLABORATION: '1' })
    const codex = await home.start()
    await codex.open()
    await expect(codex.prompt('/plan')).resolves.toEqual({ stopReason: 'end_turn' })
    expect(await home.sent('turn/start')).toHaveLength(0)
    const options = codex.of('config_option_update').at(-1)!.configOptions as Array<{ id: string; currentValue: string }>
    expect(options.find(option => option.currentValue === 'plan')).toBeDefined()
    await codex.prompt('/plan echo the steps')
    const [turn] = await home.sent('turn/start')
    expect(turn!.params).toMatchObject({ input: [{ type: 'text', text: 'echo the steps' }], collaborationMode: { mode: 'plan' } })
  })

  it('refuses /plan on a Codex without the mode, and sends nothing', async () => {
    const home = await codexHome()
    const codex = await home.start()
    await codex.open()
    await expect(codex.prompt('/plan echo the steps')).rejects.toThrow('没有规划模式')
    expect(await home.sent('turn/start')).toHaveLength(0)
  })

  it('renames the thread, by itself and during a turn, and for Latch', async () => {
    const home = await codexHome()
    const codex = await home.start()
    await codex.open()
    await expect(codex.prompt('/rename')).rejects.toThrow('写上新名称')
    await codex.prompt('/rename  the   first name')
    const turn = codex.prompt('sleep')
    await running(home)
    await expect(codex.steer('/rename second')).resolves.toEqual({ outcome: 'injected' })
    codex.cancel()
    await turn
    await codex.wire.request(SET_TITLE_METHOD, { sessionId: codex.sessionId, title: 'third' }, 5_000)
    expect((await home.sent('thread/name/set')).map(entry => entry.params?.name)).toEqual(['the first name', 'second', 'third'])
    await waitFor(() => expect(codex.of('session_info_update').at(-1)?.title).toBe('third'))
    expect(new Set(codex.of('session_info_update').map(update => update.title))).toEqual(new Set(['the first name', 'second', 'third']))
    expect(await home.sent('turn/start')).toHaveLength(1)
  })
})

describe('/ps and /stop', () => {
  it('list and end the background commands of the thread, in a running turn too', async () => {
    const home = await codexHome()
    const codex = await home.start({}, { request: async () => ({ outcome: { outcome: 'selected', optionId: 'accept' } }) })
    await codex.open()
    const none = '没有后台命令'
    await codex.prompt('/ps')
    await codex.prompt('/stop')
    expect(codex.lines()).toEqual([none, none])
    expect(await home.sent('thread/backgroundTerminals/clean')).toHaveLength(0)
    const turn = codex.prompt('hold')
    await waitFor(async () => expect((await home.log()).some(entry => entry.event === 'command-started')).toBe(true))
    await expect(codex.steer('/ps')).resolves.toEqual({ outcome: 'injected' })
    expect(codex.lines().at(-1)).toBe('1 个后台命令在运行\n- sleep 40')
    await expect(codex.steer('/clean')).resolves.toEqual({ outcome: 'injected' })
    expect(codex.lines().at(-1)).toBe('已结束 1 个后台命令')
    await waitFor(async () => expect((await home.log()).some(entry => entry.event === 'command-ended')).toBe(true))
    codex.cancel()
    await turn
  })
})

describe('the MCP servers a thread is given', () => {
  const given = ['latch-skills', 'docs', 'tickets'].map(name => ({ name, command: 'node', args: [], env: [] }))

  it('leaves out one Codex already has under that name in another way, and says whose is used', async () => {
    const own = { docs: { url: 'https://example.com/mcp' }, tickets: { command: 'npx' }, other: { url: 'https://example.com/o' } }
    const home = await codexHome({ FAKE_CODEX_CONFIG: JSON.stringify({ mcp_servers: own }) })
    const codex = await home.start()
    const { sessionId } = await codex.open('session/new', { mcpServers: given })
    const passed = ['mcp_servers.latch-skills', 'mcp_servers.tickets']
    expect(Object.keys((await home.sent('thread/start'))[0]!.params!.config as object)).toEqual(passed)
    await codex.prompt('echo hi')
    expect(codex.lines()).toEqual(['MCP 服务器「docs」用的是 Codex 自己配置里的那个'])
    // Said as the session starts, not each time its process does.
    const again = await home.start()
    await again.open('session/resume', { sessionId, mcpServers: given })
    expect(Object.keys((await home.sent('thread/resume'))[0]!.params!.config as object)).toEqual(passed)
    await again.prompt('echo hi')
    expect(again.lines()).toEqual([])
  })

  it('reads the configuration only for servers of the person’s', async () => {
    const home = await codexHome()
    await (await home.start()).open('session/new', { mcpServers: given.slice(0, 1) })
    expect(await home.sent('config/read')).toEqual([])
  })
})

describe('a wait Codex chose', () => {
  const wait = (id: string, durationMs: number) => ({ item: { type: 'sleep', id, durationMs } })
  const rows = (codex: { of(kind: string): Update[] }) =>
    [...codex.of('tool_call'), ...codex.of('tool_call_update')].map(row => [row.toolCallId, row.title, row.status])

  it('is a row with its length, over when Codex says so and called off with the turn that is stopped', async () => {
    const codex = await (await codexHome()).start()
    await codex.open()
    const turn = codex.prompt('sleep')
    await waitFor(() => expect((codex.wire as unknown as { turn?: { id?: string } }).turn?.id).toBeTruthy())
    codex.report('item/started', wait('s1', 90_000))
    codex.report('item/completed', wait('s1', 90_000))
    codex.report('item/started', wait('s2', 300_000))
    codex.cancel()
    await expect(turn).resolves.toMatchObject({ stopReason: 'cancelled' })
    expect(rows(codex)).toEqual([
      ['s1', '等待 90 秒', 'in_progress'],
      ['s2', '等待 5 分钟', 'in_progress'],
      ['s1', undefined, 'completed'],
      ['s2', undefined, 'cancelled'],
    ])
  })
})

/** Shaped like a device credential, and built here so the file holds none. */
const TOKEN = ['lmg1', 'x'.repeat(43)].join('.')

describe('what Codex says beside its answer', () => {
  const said = (events: unknown[]) => `notices ${JSON.stringify(events)}`
  const hook = (run: Record<string, unknown>) => [
    'hook/completed',
    { run: { eventName: 'preToolUse', entries: [], statusMessage: null, ...run } },
  ]

  it('is said once in a turn, and again in the next', async () => {
    const codex = await (await codexHome()).start()
    await codex.open()
    const warning = ['warning', { message: 'Low disk\nFree some space' }]
    await codex.prompt(said([warning, warning, ['model/rerouted', { fromModel: 'gpt-a', toModel: 'gpt-b', reason: 'highRisk' }]]))
    expect(codex.lines()).toEqual(['Low disk\nFree some space', '模型从 gpt-a 换成了 gpt-b'])
    await codex.prompt(said([warning, ['guardianWarning', { message: 'Too many refusals' }]]))
    expect(codex.lines().slice(2)).toEqual(['Low disk\nFree some space', 'Too many refusals'])
  })

  it('says once in a turn that its answer waits for a safety check, and that its review became strict', async () => {
    const other: string[] = []
    const updates: Update[] = []
    const codex = await (
      await codexHome()
    ).start(
      {},
      {
        notification: (method, params) =>
          void (method === 'session/update' ? updates.push((params as { update: Update }).update) : other.push(method)),
      },
    )
    await codex.open()
    const lines = () =>
      updates.filter(update => update.sessionUpdate === 'notice').map(({ severity, title, description }) => [severity, title, description])
    const buffering = (showBufferingUi: unknown, fasterModel: unknown, more = {}) => [
      'model/safetyBuffering/updated',
      { model: 'gpt-a', useCases: ['cyber'], reasons: [], showBufferingUi, fasterModel, ...more },
    ]
    const strict = ['autoApprovalReview/strictReviewRequired', { startedAtMs: 1 }]
    await codex.prompt(said([buffering(false, 'gpt-b'), buffering(true, null), buffering(true, 'gpt-b'), strict, strict]))
    const waits = '安全检查中，正文稍后显示'
    expect(lines()).toEqual([
      ['info', waits, undefined],
      ['info', '自动审阅改为严格审阅', undefined],
    ])
    await codex.prompt(said([buffering(true, `gpt-b ${TOKEN}`)]))
    expect(lines().slice(2)).toEqual([['info', waits, '可换用更快的模型：gpt-b [redacted]']])
    // Of another turn, of none, or unreadable: nothing, and nothing kept for the turn that follows.
    await codex.prompt(said([buffering(true, null, { turnId: 'earlier' }), buffering('yes', 7), buffering(true, null, { turnId: null })]))
    codex.report('model/safetyBuffering/updated', { turnId: 'late', showBufferingUi: true, fasterModel: null })
    codex.report('autoApprovalReview/strictReviewRequired', {})
    await codex.prompt('echo one')
    expect(lines()).toHaveLength(3)
    // Slowed down for what it flagged: said once a turn, in Codex's own terms; a kind Latch does not know says nothing.
    const flagged = (verifications: unknown) => ['model/verification', { verifications }]
    await codex.prompt(
      said([
        flagged(['somethingNew']),
        flagged('trustedAccessForCyber'),
        flagged(['trustedAccessForCyber']),
        flagged(['trustedAccessForCyber']),
      ]),
    )
    expect(lines().slice(3)).toEqual([
      ['warning', '对话被标记为可能涉及网络安全风险，回复可能变慢', '可在 Codex 里申请 Trusted Access for Cyber'],
    ])
    expect(other).toEqual([])
  })

  it('names a hook that failed or stopped something, and no other', async () => {
    const codex = await (await codexHome()).start()
    await codex.open()
    await codex.prompt(
      said([
        hook({ status: 'completed', entries: [{ kind: 'context', text: 'added words' }] }),
        hook({ status: 'blocked', entries: [{ kind: 'feedback', text: 'Not on this branch' }] }),
        hook({ status: 'failed', eventName: 'stop\nnow', statusMessage: 'exit 1' }),
        ['somethingNew/happened', { message: 'unknown' }],
        ['deprecationNotice', { summary: 'Reading it whole is deprecated; page with `thread/turns/list`.' }],
      ]),
    )
    expect(codex.lines()).toEqual(['钩子 preToolUse 拦下了这一步\nNot on this branch', '钩子 失败\nexit 1'])
  })

  it('is one line too for what a hook made it go on with', async () => {
    const codex = await (await codexHome()).start()
    await codex.open()
    const item = { type: 'hookPrompt', id: 'h1', fragments: [{ text: 'Run the tests first', hookRunId: 'stop:3:/private/hooks.json' }] }
    await codex.prompt(
      said([
        ['item/started', { item }],
        ['item/completed', { item }],
      ]),
    )
    expect(codex.lines()).toEqual(['钩子让它继续\nRun the tests first'])
  })

  it('hands on what nobody knows, for its name to be logged, and nothing it leaves out on purpose', async () => {
    const other: string[] = []
    const codex = await (await codexHome()).start({}, { notification: method => void (method !== 'session/update' && other.push(method)) })
    await codex.open()
    for (const method of ['hook/started', 'thread/readState/changed', 'warning', 'somethingNew/happened']) codex.report(method, {})
    expect(other).toEqual(['somethingNew/happened'])
  })

  it('keeps what it says at the start for the first turn, and says it once however it repeats', async () => {
    const config = { summary: 'Unknown key', details: 'colour', path: '/private/config.toml' }
    const start = [
      ['configWarning', config],
      ['warning', { message: 'Unknown key\ncolour' }],
    ]
    const codex = await (await codexHome({ FAKE_CODEX_START_NOTICES: JSON.stringify(start) })).start()
    await codex.open()
    expect(codex.lines()).toEqual([])
    await codex.prompt('echo one')
    await codex.prompt(said([['configWarning', config]]))
    expect(codex.lines()).toEqual(['Unknown key\ncolour'])
  })

  it('shows what an MCP server says of its progress on the call’s row until the call ends', async () => {
    const codex = await (await codexHome()).start()
    await codex.open()
    await codex.prompt('progress')
    const [call] = codex.of('tool_call')
    const rows = codex.of('tool_call_update').filter(update => update.toolCallId === call!.toolCallId)
    expect(rows[0]).toMatchObject({ status: 'in_progress', content: [{ type: 'content', content: { type: 'text', text: 'page 3 of 9' } }] })
    expect(rows.at(-1)).toMatchObject({ status: 'completed', content: [] })
  })
})

import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PromptTemplate } from '@latch-code/protocol'
import { SLASH_MATCH_VECTORS_FILE, testHarness } from '@latch-code/testkit'
import { emptyCommandList, harnessCommandSource, needsInput, slashMatches, slashOptions } from '../src/composer/SlashCommands.tsx'
import { hasLatchSlash, latchActionOf } from '../src/composer/latchActions.ts'
import { matchSlash, pinyinInitials, slashToken, withoutSlashWord } from '../src/composer/slash-match.ts'
import { forgetStoredDrafts } from '../src/core/sessionDrafts.ts'
import { suggestionFilterKey } from '../src/composer/SuggestionFilters.tsx'
import { SlashHistory } from '../src/core/slashHistory.ts'
import { scopedTemplates } from '../src/hooks/usePromptTemplates.ts'
describe('advertised slash commands', () => {
  it('groups only declared skills, preserves native invocations and removes duplicate legacy skill commands', () => {
    const skills = [
      { name: 'audit', invocation: '$audit', description: '检查改动', scope: 'project' as const },
      { name: 'notes', invocation: '/skill:notes', scope: 'user' as const },
    ]
    const result = slashOptions('/', [{ name: 'audit' }, { name: 'skill:notes' }, { name: 'skill:legacy' }], [], [], { skills })
    expect(result.map(option => [option.kind, option.label])).toEqual([
      ['command', '/audit'],
      ['command', '/skill:legacy'],
      ['skill', '$audit'],
      ['skill', '/skill:notes'],
    ])
    expect(result[2]).toMatchObject({ text: '$audit ', source: '项目' })
    expect(result[3]).toMatchObject({ text: '/skill:notes ', source: '个人' })
    // After other words the skill is still taken where it stands; the command is listed too, and goes to the start.
    const afterWords = slashOptions('请 /audit', [{ name: 'audit' }], [], [], { skills, firstTurn: true })
    expect(afterWords).toMatchObject([
      { kind: 'skill', label: '$audit', text: '$audit ' },
      { kind: 'command', label: '/audit', unavailable: true, head: true },
    ])
    expect(afterWords[0]?.head).toBeUndefined()
    expect(slashOptions('/tmp/audit', [], [], [], { skills })).toEqual([])
    expect(slashOptions('/检', [], [], [], { skills })[0]?.label).toBe('$audit')
    // pi reads `/skill:name` only as the first word: after other words it is listed, and chosen it goes there.
    expect(slashOptions('请 /notes', [], [], [], { skills })).toMatchObject([{ label: '/skill:notes', head: true }])
    expect(slashOptions('/公开', [{ name: 'skill:notes', description: '读取公开说明' }], [], [], { skills })).toMatchObject([
      { kind: 'skill', label: '/skill:notes', description: '读取公开说明' },
    ])
  })
  it('never labels a declared /compact skill or alias as unsupported, including a duplicate command', () => {
    const session = { session: true }
    const skills = [{ name: 'compact', invocation: '/compact' }]
    const command = { name: 'compact', aliases: ['shrink'], inputHint: 'Keep', description: 'Shorten' }
    expect(slashOptions('/compact', [], [], [], { ...session, skills }).map(row => row.kind)).toEqual(['skill'])
    expect(slashOptions('/compact', [{ name: 'shorten', aliases: ['compact'] }], [], [], session).map(row => row.label)).toEqual([
      '/shorten',
    ])
    expect(slashOptions('/shrink', [command], [], [], { ...session, skills })).toMatchObject([
      { kind: 'skill', label: '/compact', alias: 'shrink', inputHint: 'Keep', text: '/compact ' },
    ])
    expect(slashOptions('/compact', [], [], [], { ...session, skills }, 'command')).toEqual([])
  })
  it('narrows a catalogue before ranking, keeping skills and offered actions out of native commands', () => {
    const commands = [
      { name: 'audit', description: 'Audit' },
      { name: 'model' },
      { name: 'skill:notes', description: 'Read notes' },
      { name: 'idle', idleOnly: true as const, scope: 'project' as const },
    ]
    const skills = [{ name: 'notes', invocation: '/skill:notes' }]
    const templates = [{ id: 'audit', name: '代码审查', content: '审查改动。', scope: { kind: 'all' as const } }]
    const actions = [{ name: 'model', description: '选择模型' }]
    const context = { skills, session: true }
    expect(slashOptions('/', commands, templates, actions, context, 'command')).toMatchObject([
      { label: '/audit' },
      { label: '/idle', source: '项目' },
    ])
    expect(slashOptions('/read', commands, templates, actions, context, 'skill')).toMatchObject([
      { label: '/skill:notes', description: 'Read notes' },
    ])
    expect(slashOptions('/audit', commands, templates, actions, context, 'template')).toMatchObject([{ text: '审查改动。' }])
    expect(slashOptions('/compact', commands, templates, actions, context, 'template')).toEqual([])
    expect(slashOptions('/mo', commands, templates, actions, context, 'action')).toMatchObject([{ id: 'action:model' }])
    expect(slashOptions('请 /', commands, templates, actions, context, 'skill')).toMatchObject([{ label: '/skill:notes', head: true }])
    expect(slashOptions('请 /', commands, templates, actions, context, 'action')).toMatchObject([{ id: 'action:model', head: true }])
  })
  it('switches filters by digit position without swallowing editor, input method or unrelated shortcuts', () => {
    const options = [
      { value: 'all', label: 'All' },
      { value: 'skill', label: 'Skills' },
    ]
    const change = vi.fn()
    const preventDefault = vi.fn()
    const press = (properties: Partial<KeyboardEvent>) =>
      suggestionFilterKey(
        { code: 'Digit2', ctrlKey: true, shiftKey: true, preventDefault, stopPropagation: vi.fn(), ...properties } as KeyboardEvent,
        options,
        change,
      )
    expect(press({ isComposing: true })).toBe(false)
    expect(press({ keyCode: 229 })).toBe(false)
    expect(press({ code: 'Digit3' })).toBe(false)
    expect(press({ code: 'Tab' })).toBe(false)
    expect(press({ ctrlKey: false, shiftKey: false, altKey: true, key: '™' })).toBe(false)
    expect(press({ shiftKey: false })).toBe(false)
    expect(press({ altKey: true })).toBe(false)
    expect(preventDefault).not.toHaveBeenCalled()
    expect(press({ key: '@' })).toBe(true)
    expect(change.mock.calls).toEqual([['skill']])
    expect(preventDefault).toHaveBeenCalledOnce()
  })
  it('keeps every advertised skill reachable and never supplies an execution handler', () => {
    const skills = Array.from({ length: 200 }, (_, index) => ({ name: `proof-${index}`, invocation: `$proof-${index}` }))
    const result = slashOptions('/', [], [], [], { skills })
    expect(result).toHaveLength(200)
    expect(result.at(-1)).toMatchObject({ kind: 'skill', label: '$proof-199', text: '$proof-199 ' })
    expect(result.every(option => option.run === undefined && option.unavailable === undefined)).toBe(true)
    expect(slashOptions('/proof-199', [], [], [], { skills })[0]?.label).toBe('$proof-199')
  })
  it('leaves `/` to every other Harness and keeps Latch actions for the built-in one', () => {
    // Every reported command is listed whatever its name: Latch reserves, lists and intercepts nothing there.
    const own = ['clear', 'MODEL', 'team', 'review', 'init', 'btw'].map(name => ({ name }))
    expect(slashOptions('/', own, []).map(option => [option.kind, option.label])).toEqual(own.map(({ name }) => ['command', '/' + name]))
    const external = testHarness('external')
    const builtin = testHarness('standard', { kind: 'builtin' })
    expect([hasLatchSlash(external), hasLatchSlash(undefined), hasLatchSlash(builtin)]).toEqual([false, false, true])
    expect(harnessCommandSource(external, 'session')?.latch).toBe(false)
    expect(harnessCommandSource(builtin, 'session')?.latch).toBe(true)
  })
  it('names a Latch action only by an initial whole token, never in paths or inline text', () => {
    expect(latchActionOf('／MODEL deepseek')).toEqual({ name: 'model', argument: 'deepseek' })
    expect(latchActionOf('/new 第一条\n第二行')).toEqual({ name: 'new', argument: '第一条\n第二行' })
    expect(latchActionOf('/review @claude 重点检查')).toEqual({ name: 'review', argument: '@claude 重点检查' })
    expect(latchActionOf('看看 /model')).toBeUndefined()
    expect(latchActionOf('/model/file')).toBeUndefined()
    expect(latchActionOf('/models')).toBeUndefined()
    expect(slashOptions('/qksxw', [], [], [{ name: 'clear', description: '清空上下文' }])[0]?.label).toBe('/clear')
  })
  const commands = [{ name: 'init', description: 'Prepare' }, { name: 'audit' }]
  it('suggests at a slash word anywhere, filters case-insensitively, and never treats arguments as commands', () => {
    expect(slashMatches('/', commands)).toEqual(commands)
    expect(slashMatches('/INIT', commands)).toEqual([commands[0]])
    expect(slashMatches('/init arguments', commands)).toEqual([])
    expect(slashMatches('explain /audit', commands)).toEqual([commands[1]])
    expect(slashMatches('explain /audit now', commands)).toEqual([])
    expect(
      slashMatches(
        '/',
        Array.from({ length: 200 }, (_, i) => ({ name: String(i) })),
      ),
    ).toHaveLength(200)
  })
  it('ranks exact, prefix, word-start and substring commands, preserving discovery order for ties', () => {
    const offered = ['preinit', 'project-init', 'init-more', 'init', 'initial'].map(name => ({ name }))
    expect(slashMatches('/init', offered).map(item => item.name)).toEqual(['init', 'init-more', 'initial', 'project-init', 'preinit'])
  })
  it('names a template made in 设置 by its name, never its random ID', () => {
    const id = '65aad3f9-54a6-43a4-a9df-ccd0bb1cb6cc'
    const templates = [{ id, name: '代码审查', content: '审查这次改动。', scope: { kind: 'all' as const } }]
    const [option] = slashOptions('/', [], templates)
    expect(option).toMatchObject({ id: `template:${id}`, label: '/代码审查', text: '审查这次改动。' })
    expect(slashOptions('/代码', [], templates)[0]?.label).toBe('/代码审查')
    expect(slashOptions('/65aad3f9', [], templates)).toEqual([])
  })

  it('finds a translated template by slash ID or display name and keeps it editable', () => {
    const templates = [{ id: 'audit', name: '检查改动', content: '先检查改动，再给出建议。', scope: { kind: 'all' as const } }]
    const result = slashOptions('/audit', commands, templates)
    expect(result.map(option => option.kind)).toEqual(['command', 'template'])
    expect(result[1]?.text).toBe(templates[0]?.content)
    expect(slashOptions('/检查', commands, templates)[0]?.id).toBe('template:audit')
    expect(slashOptions('/audit arguments', commands, templates)).toEqual([])
    expect(slashOptions('/missing', commands, templates)).toEqual([])
  })
  it('lists an offered Latch action instead of a same-named command, after the Harness commands', () => {
    const clear = { name: 'clear', description: '清空上下文', run: () => {} }
    const result = slashOptions('/cl', [{ name: 'clear', description: 'Harness clear' }, { name: 'close' }], [], [clear])
    expect(result.map(option => [option.kind, option.label])).toEqual([
      ['command', '/close'],
      ['action', '/clear'],
    ])
    expect(result[1]).toMatchObject({ text: '/clear ', run: clear.run })
    expect(slashOptions('/clear now', [], [], [clear])).toEqual([])
  })
  it('finds a command by another name the Harness takes for it and completes it under its own', () => {
    const offered = [{ name: 'clear', description: 'Start over', aliases: ['reset', 'new'] }, { name: 'renew' }]
    expect(slashOptions('/new', offered, []).map(option => option.text)).toEqual(['/clear ', '/renew '])
    expect(slashMatches('/reset', offered).map(command => command.name)).toEqual(['clear'])
    expect(slashOptions('/clear', offered, [])[0]?.label).toBe('/clear')
    // The row says which other name was found, and nothing where its own name fits as well.
    expect(slashOptions('/reset', offered, [])[0]?.alias).toBe('reset')
    expect(slashOptions('/clear', offered, [])[0]?.alias).toBeUndefined()
  })
  it('lists several hundred commands whole, each with its scope, even those named like an action of Latch', () => {
    const scopes = ['project', 'user', 'plugin', 'mcp'] as const
    const many = Array.from({ length: 300 }, (_, index) => ({
      name: index === 299 ? 'model' : `team-${index}`,
      aliases: [`t${index}x`],
      scope: scopes[index % 4]!,
    }))
    const listed = slashOptions('/', many, [], [], { session: true })
    expect(listed).toHaveLength(300)
    expect(listed.slice(0, 4).map(option => option.source)).toEqual(['项目', '个人', '插件', 'MCP'])
    expect(listed.at(-1)).toMatchObject({ kind: 'command', label: '/model' })
    expect(slashOptions('/t287x', many, [], []).map(option => option.label)).toEqual(['/team-287'])
  })
  it('explains a missing /compact only when asked for and lists commands after other words too', () => {
    expect(slashOptions('/compact', [], [], [], { session: true })[0]?.unavailable).toBe(true)
    const template = { id: 'audit', name: '检查', content: '检查 $ARGUMENTS', scope: { kind: 'all' as const } }
    expect(slashOptions('请 /aud', commands, [template]).map(option => option.kind)).toEqual(['command', 'template'])
    expect(slashOptions('/audit', commands, [], [], { firstTurn: true })[0]?.description).toBe('第一条消息之后可用')
  })

  it('says which rows are read only as the first word, so that chosen after other words they go there', () => {
    const offered = [{ name: 'compact' }, { name: 'frontend-design', scope: 'user' as const, inline: true as const }]
    const skills = [
      { name: 'audit', invocation: '$audit' },
      { name: 'notes', invocation: '/skill:notes' },
      { name: 'frontend-design', invocation: '/frontend-design' },
    ]
    const template = { id: 'check', name: '检查', content: '检查 $ARGUMENTS', scope: { kind: 'all' as const } }
    const actions = [{ name: 'model', description: '选择模型', run: () => {} }]
    const listed = slashOptions('先看 /', offered, [template], actions, { skills })
    expect(listed.map(option => [option.label, option.head ?? false])).toEqual([
      ['/compact', true],
      ['$audit', false],
      ['/skill:notes', true],
      // A skill its Harness carries out anywhere stays where it is written, as its command says.
      ['/frontend-design', false],
      ['/check · 检查', false],
      ['/model', true],
    ])
    expect(slashOptions('先看 /fro', offered, [], [])).toMatchObject([{ label: '/frontend-design', score: 1 }])
  })
  it('takes the slash word out of a draft, leaving one space where it stood', () => {
    expect(withoutSlashWord('帮我总结 /comp', { start: 5, end: 10 })).toEqual({ text: '帮我总结 ', caret: 5 })
    expect(withoutSlashWord('a /x b', { start: 2, end: 4 })).toEqual({ text: 'a b', caret: 2 })
    expect(withoutSlashWord('  /x b', { start: 2, end: 4 })).toEqual({ text: 'b', caret: 0 })
    expect(withoutSlashWord('第一行\n/x\n第三行', { start: 4, end: 6 })).toEqual({ text: '第一行\n\n第三行', caret: 4 })
  })

  it('tells an absent report from an empty one and a report with only grouped names', () => {
    expect(harnessCommandSource(testHarness('antigravity', { label: 'Antigravity' }), 'before-session')).toMatchObject({
      name: 'Antigravity',
      source: 'before-session',
    })
    expect(harnessCommandSource(testHarness('standard', { kind: 'builtin' }), 'before-session')?.source).toBe('unsupported')
    expect(emptyCommandList('before-session', undefined)).toBeUndefined()
    expect(emptyCommandList('before-session', undefined, { reading: true, harnessName: 'Antigravity' })).toBe(
      '正在读取 Antigravity 的命令列表…',
    )
    expect(emptyCommandList('harness', [])).toBeUndefined()
    expect(emptyCommandList('unsupported', undefined)).toBe('当前接入方式不提供 Harness 命令')
    expect(emptyCommandList('unsupported', undefined, { latch: true })).toBeUndefined()
    expect(emptyCommandList('session', undefined)).toBe('当前连接尚未提供命令列表')
    expect(emptyCommandList('session', [])).toBeUndefined()
    expect(emptyCommandList('previous-session', [])).toBeUndefined()
    const reported = [{ name: 'skill:notes' }]
    expect(emptyCommandList('session', reported)).toBe('没有可单独列出的 Harness 命令')
    const skills = [{ name: 'notes', invocation: '/skill:notes' }]
    expect(slashOptions('/', reported, [], [], { session: true, skills }).map(option => option.kind)).toEqual(['skill'])
    expect(slashOptions('/', [], [], [], { session: true })).toEqual([])
    expect(slashOptions('/', commands, [], [], { session: true }).map(option => option.label)).toEqual(['/init', '/audit'])
  })

  it('holds Enter back only for a command whose argument is required', () => {
    for (const hint of [undefined, '', '筛选（可选）', 'filter (optional)', '[filter]', 'Optional: model name'])
      expect(needsInput(hint)).toBe(false)
    for (const hint of ['文件路径', '<path>', 'issue number', '[a] and b']) expect(needsInput(hint)).toBe(true)
  })
})

describe('slash matching', () => {
  it('matches the shared native and web vectors', () => {
    const vectors = JSON.parse(readFileSync(SLASH_MATCH_VECTORS_FILE, 'utf8')) as {
      cases: Array<{ name: string; query: string; description?: string; score: number | null; positions: number[] | null }>
      tokens: Array<{ draft: string; caret?: number; expect: ReturnType<typeof slashToken> | null }>
      actions: Array<{ draft: string; expect: ReturnType<typeof latchActionOf> | null }>
      initials: Array<{ name: string; expect: string }>
    }
    for (const item of vectors.cases) {
      const result = matchSlash(item.name, item.query, item.description)
      expect(result?.score ?? null, item.name + ':' + item.query).toBe(item.score)
      expect(result?.positions ?? null, item.name + ':' + item.query).toEqual(item.positions)
    }
    for (const item of vectors.tokens) expect(slashToken(item.draft, item.caret) ?? null, item.draft).toEqual(item.expect)
    for (const item of vectors.actions) expect(latchActionOf(item.draft) ?? null, item.draft).toEqual(item.expect)
    for (const item of vectors.initials) expect(pinyinInitials(item.name), item.name).toBe(item.expect)
  })
  it('ranks names before descriptions and matches noncontiguous letters', () => {
    expect(matchSlash('compact', 'compact')?.score).toBe(0)
    expect(matchSlash('compact', 'com')?.score).toBe(1)
    expect(matchSlash('project-review', 'rev')?.score).toBe(2)
    expect(matchSlash('compact', 'mpa')?.score).toBe(4)
    expect(matchSlash('compact', 'cmpt')).toEqual({ score: 5, positions: [0, 2, 3, 6] })
    expect(matchSlash('compact', '压缩', '压缩上下文')?.score).toBe(6)
    expect(matchSlash('compact', 'missing')).toBeUndefined()
  })
  it('finds Chinese templates by platform pinyin initials', () => {
    expect(pinyinInitials('代码审查')).toBe('dmsc')
    expect(matchSlash('代码审查', 'dmsc')?.score).toBe(3)
    expect(pinyinInitials('检查改动')).toBe('jcgd')
  })
  it('recognizes fullwidth slashes and inline template queries, leaving paths and parameters alone', () => {
    expect(slashToken('／Rev')).toMatchObject({ query: 'rev', start: 0, initial: true })
    expect(slashToken('看看 /rev 后面', 7)).toMatchObject({ query: 'rev', start: 3, initial: false })
    expect(slashToken('/tmp/x')).toBeUndefined()
    expect(slashToken('/review argument')).toBeUndefined()
    expect(slashToken('abc/review')).toBeUndefined()
    expect(slashToken('/review', 3)).toBeUndefined()
  })
})

describe('recent slash choices', () => {
  const storage = () => {
    const values = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      get length() {
        return values.size
      },
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
      key: (index: number) => [...values.keys()][index] ?? null,
    })
    return values
  }
  afterEach(() => vi.unstubAllGlobals())

  it('keeps native skill choices under their Harness and never revives them after sign-out', () => {
    storage()
    const history = new SlashHistory('https://skills-host', 'device-a')
    history.record('skill:$review', 'codex')
    history.record('skill:/skill:notes', 'pi')
    history.record('skill:$without-owner', undefined)
    expect(history.ids('codex')).toEqual(['skill:$review'])
    expect(history.ids('pi')).toEqual(['skill:/skill:notes'])
    expect(history.ids(undefined)).toEqual([])
    forgetStoredDrafts('https://skills-host')
    history.record('skill:$review', 'codex')
    expect(new SlashHistory('https://skills-host', 'device-a').ids('codex')).toEqual([])
  })
  it('keeps eight unique IDs per device and scopes Harness commands without storing prompts', () => {
    const values = storage()
    const first = new SlashHistory('https://host', 'device-a')
    for (let index = 0; index < 10; index++) first.record(`command:c${index}`, 'codex')
    expect(first.ids('codex')).toEqual(['c9', 'c8', 'c7', 'c6', 'c5', 'c4', 'c3', 'c2'].map(name => 'command:' + name))
    first.record('command:c4', 'codex')
    expect(first.ids('codex')[0]).toBe('command:c4')
    first.record('template:review', undefined)
    expect(first.ids('pi')).toEqual(['template:review'])
    expect(new SlashHistory('https://host', 'device-b').ids('codex')).toEqual([])
    expect([...values.values()].every(value => !value.includes('prompt'))).toBe(true)
    first.record('command:run with arguments', 'codex')
    expect(first.ids('codex')).not.toContain('command:run with arguments')
  })
  it('clears on device replacement and sign-out and prevents a late write from restoring old IDs', () => {
    storage()
    const old = new SlashHistory('https://host', 'old')
    const next = new SlashHistory('https://host', 'next')
    old.record('action:clear', undefined)
    next.record('template:review', undefined)
    forgetStoredDrafts('https://host', 'next')
    old.record('action:new', undefined)
    expect(old.ids(undefined)).toEqual([])
    expect(next.ids(undefined)).toEqual(['template:review'])
    forgetStoredDrafts('https://host')
    next.record('action:new', undefined)
    expect(next.ids(undefined)).toEqual([])
    expect(new SlashHistory('https://host', 'next').ids(undefined)).toEqual([])
  })
  it('removes readable IDs even when storage cannot write a revocation marker', () => {
    const values = storage()
    const old = new SlashHistory('https://full-host', 'old')
    old.record('action:clear', undefined)
    const write = localStorage.setItem
    localStorage.setItem = () => {
      throw new DOMException('Full', 'QuotaExceededError')
    }
    forgetStoredDrafts('https://full-host')
    expect([...values.keys()].filter(key => key.startsWith('latch.slash-recent.'))).toEqual([])
    localStorage.setItem = write
    old.record('action:new', undefined)
    expect(old.ids(undefined)).toEqual([])
  })
  it('revokes another window when quota blocks a new epoch but still permits shrinking the device key', async () => {
    const values = storage()
    const origin = 'https://shared-quota-host'
    forgetStoredDrafts(origin, 'old')
    const old = new SlashHistory(origin, 'old')
    old.record('action:clear', undefined)
    const write = localStorage.setItem
    localStorage.setItem = (key, value) => {
      if (key.startsWith('latch.slash-forgotten.')) throw new DOMException('Full', 'QuotaExceededError')
      write(key, value)
    }
    vi.resetModules()
    const anotherWindow = await import('../src/core/slashHistory.ts')
    anotherWindow.forgetSlashHistory(origin)
    localStorage.setItem = write
    old.record('action:new', undefined)
    expect(old.ids(undefined)).toEqual([])
    expect([...values.keys()].filter(key => key.startsWith('latch.slash-recent.'))).toEqual([])
  })
})

describe('prompt template scopes', () => {
  it('offers global templates and only the current project and agent templates', () => {
    const templates: PromptTemplate[] = [
      { id: 'all', name: 'All', content: 'a', scope: { kind: 'all' } },
      { id: 'project', name: 'Project', content: 'b', scope: { kind: 'project', id: 'p' } },
      { id: 'agent', name: 'Agent', content: 'c', scope: { kind: 'agent', id: 'h' } },
    ]
    expect(scopedTemplates(templates, 'p', 'h')).toHaveLength(3)
    expect(scopedTemplates(templates, undefined, 'other').map(template => template.id)).toEqual(['all'])
  })
})

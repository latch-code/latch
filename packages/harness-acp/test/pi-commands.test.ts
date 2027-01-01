import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { redactKnownSecrets } from '@latch-code/core/node-kit'
import { exportTarget, nativeCommand, piCommandScope } from '../src/wires/pi-commands.ts'
import { customContent, piNotices } from '../src/wires/pi-said.ts'
import { fakePi, rows } from './helpers/fake-pi.ts'

/** The forms an MCP server's sign-in link takes: long, with values that look random. */
const LINK = `https://auth.example.com/authorize?response_type=code&client_id=8f2c1e40-77aa-4c0e-9d51-000000000000&code_challenge=${'aB3-_x9Z'.repeat(5)}&code_challenge_method=S256&redirect_uri=http%3A%2F%2F127.0.0.1%3A41237%2Fcallback&state=${'q7-Wk_2p'.repeat(20)}&scope=read%20write`

describe('what an extension writes', () => {
  it('is shown as a message of the session, unless it is only for the model', async () => {
    const pi = await fakePi()
    const bridge = await pi.open()
    const id = await pi.start(bridge)
    expect(rows(await pi.turn(bridge, id, '/x-say The **plan** is ready'), 'assistant').at(-1)).toBe('The **plan** is ready')
    const both = await pi.turn(bridge, id, '/x-blocks')
    expect(rows(both, 'assistant').at(-1)).toBe('one\n\ntwo')
    const long = rows(await pi.turn(bridge, id, `/x-say ${'x'.repeat(100 * 1024)} the end`), 'assistant').at(-1)
    expect(long).toMatch(/^x+\n…（中间省略 \d+ 个字符）…\nx+ the end$/u)
    const hidden = await pi.turn(bridge, id, '/x-hidden')
    expect(JSON.stringify(hidden.messages)).not.toContain('hidden words')
    expect(rows(hidden, 'assistant')).toHaveLength(rows(both, 'assistant').length + 1)
  })

  it('is shown between turns too, without a turn', async () => {
    const pi = await fakePi()
    const bridge = await pi.open()
    const id = await pi.start(bridge)
    await pi.turn(bridge, id, '/x-note The build is done')
    await expect.poll(async () => rows(await bridge.detail(id), 'assistant').at(-1), { timeout: 5_000 }).toBe('The build is done')
    expect((await bridge.detail(id)).summary.status).toBe('idle')
  })

  it('keeps a sign-in link whole in a notice', async () => {
    expect(LINK.length).toBeGreaterThan(300)
    const pi = await fakePi()
    const bridge = await pi.open()
    const id = await pi.start(bridge)
    const detail = await pi.turn(bridge, id, `/x-notify Sign in to docs:\\n${LINK}`)
    expect(rows(detail, 'system').at(-1)).toBe(`pi 提示：Sign in to docs:\n${LINK}`)
    // One line of its own, which no title holds.
    expect(rows(await pi.turn(bridge, id, `/x-notify ${LINK}`), 'system').at(-1)).toBe(`pi 提示：扩展的消息\n${LINK}`)
  })

  it('hides a key in a notice, also where a notice ends', async () => {
    const pi = await fakePi()
    const bridge = await pi.open()
    const id = await pi.start(bridge)
    const key = `sk-ant-${'fake0key1'.repeat(8)}`
    const detail = await pi.turn(bridge, id, `/x-notify Failed\\n${'x'.repeat(1960)} ${key}`)
    expect(JSON.stringify(detail.messages.at(-1))).toContain('[redacted]')
    expect(JSON.stringify(detail.messages.filter(item => item.role === 'system'))).not.toContain('fake0key1')
  })

  it('splits a long notice between lines and words, and ends one without end', () => {
    expect(redactKnownSecrets(LINK)).toBe(LINK)
    expect(piNotices('  Done  ')).toEqual([{ title: 'Done' }])
    expect(piNotices(' \n ')).toEqual([])
    const list = Array.from({ length: 60 }, (_, at) => `${at} ${LINK}`)
    const text = ['Servers', ...list.slice(0, 12)].join('\n')
    const notices = piNotices(text)
    expect(notices.length).toBeGreaterThan(1)
    expect([notices[0]!.title, ...notices.map(item => item.description)].join('\n')).toBe(text)
    for (const { title, description } of notices) {
      expect(title.length).toBeLessThanOrEqual(300)
      expect(description!.length).toBeLessThanOrEqual(2000)
      // Every link that begins in one ends in it.
      expect(description!.split('https://')).toHaveLength(description!.split('scope=read%20write').length)
    }
    const words = piNotices(`Say\n${'word '.repeat(1000)}`)
    expect(words.map(item => item.description).join(' ')).toBe('word '.repeat(1000).trim())
    const endless = piNotices('🙂'.repeat(40_000))
    expect(endless).toHaveLength(8)
    expect(endless.at(-1)!.description).toMatch(/…$/u)
    expect(endless.every(item => !/[\ud800-\udfff]/u.test(item.description!) && item.description!.length <= 2000)).toBe(true)
  })

  it('takes only what a message of an extension holds', () => {
    const image = { type: 'image', data: 'AAAA', mimeType: 'image/png' }
    expect(
      customContent({ role: 'custom', display: true, content: [{ type: 'text', text: 'See' }, image, { type: 'other' }, null] }),
    ).toEqual([{ type: 'text', text: 'See' }, image])
    expect(customContent({ role: 'custom', display: true, content: Array.from({ length: 30 }, () => image) })).toHaveLength(8)
    expect((customContent({ role: 'custom', display: true, content: 'x'.repeat(200_000) })[0]!.text as string).length).toBeLessThan(70_000)
    for (const message of [
      { role: 'custom', content: 'x' },
      { role: 'custom', display: 'yes', content: 'x' },
      { role: 'user', display: true, content: 'x' },
      { role: 'custom', display: true, content: 7 },
    ])
      expect(customContent(message)).toEqual([])
  })
})

describe('commands of pi that its RPC does not list', () => {
  it('names the session by pi’s own request, and tells Latch the name pi keeps', async () => {
    const named: string[] = []
    const pi = await fakePi()
    const bridge = await pi.open({ titledInHarness: id => void named.push(id) })
    const id = await pi.start(bridge)
    expect(rows(await pi.turn(bridge, id, '/name'), 'system').at(-1)).toBe('pi 提示：会话还没有名称')
    const detail = await pi.turn(bridge, id, '/name  Release\nnotes ')
    expect(detail.summary.title).toBe('Release notes')
    expect(named).toEqual([id])
    expect(rows(detail, 'system').at(-1)).toBe('pi 提示：会话名称：Release notes')
    // A name an extension gives is pi's too, though not the person's.
    expect((await pi.turn(bridge, id, '/x-rename Later')).summary.title).toBe('Later')
    expect(named).toEqual([id])
    expect((await pi.sent('prompt')).map(line => line.message)).not.toContain('/name')
  })

  it('passes on the name a person gives in Latch', async () => {
    let title: string | undefined
    const pi = await fakePi()
    const bridge = await pi.open({ personTitle: () => title })
    const id = await pi.start(bridge)
    title = 'Mine'
    await bridge.titleChanged!(id)
    expect((await pi.sent('set_session_name')).map(line => line.name)).toEqual(['Mine'])
  })

  it('exports into the session’s folder only', async () => {
    const pi = await fakePi()
    const bridge = await pi.open()
    const id = await pi.start(bridge)
    const first = await pi.turn(bridge, id, '/export')
    const [written] = await readdir(pi.workspace)
    expect(written).toMatch(/^pi-session-.+\.html$/u)
    expect(rows(first, 'system').at(-1)).toBe(`pi 提示：已导出到 ${written}`)
    await pi.turn(bridge, id, '/export "a talk.html"')
    expect(await readdir(pi.workspace)).toContain('a talk.html')
    const outside = await pi.turn(bridge, id, '/export ../talk.html')
    expect(outside.summary.status).toBe('failed')
    // Latch's own refusal, which is no error of pi's.
    expect(rows(outside, 'system').at(-1)).toBe('只能导出到会话所在的文件夹里。')
    expect(await pi.sent('export_html')).toHaveLength(2)
    expect(await readdir(pi.root)).not.toContain('talk.html')
  })

  it('decides where an export goes by real paths', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-pi-export-')))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const cwd = join(root, 'work')
    await mkdir(join(cwd, 'docs'), { recursive: true })
    await mkdir(join(cwd, 'folder.html'))
    await writeFile(join(cwd, 'old.html'), 'old')
    await symlink(root, join(cwd, 'out'))
    await symlink(join(root, 'secret.html'), join(cwd, 'link.html'))
    const at = (path?: string) => exportTarget(cwd, join(root, 'a_1.jsonl'), path)
    expect(at()).toEqual({ path: join(cwd, 'pi-session-a_1.html'), shown: 'pi-session-a_1.html' })
    expect(at('docs/x.HTM').shown).toBe(join('docs', 'x.HTM'))
    expect(at(join(cwd, 'old.html')).shown).toBe('old.html')
    for (const path of ['../x.html', 'out/x.html', join(root, 'x.html'), '/x.html'])
      expect(() => at(path)).toThrow('只能导出到会话所在的文件夹里')
    for (const path of ['x.jsonl', 'package.json', 'docs', '.html', 'a\nb.html']) expect(() => at(path)).toThrow('只能导出成 .html 文件')
    for (const path of ['link.html', 'folder.html']) expect(() => at(path)).toThrow('请换一个文件名')
    for (const path of ['none/x.html', '~/x.html']) expect(() => at(path)).toThrow('文件夹不存在')
  })

  it('reads only those names, with their words', () => {
    expect(nativeCommand('/name')).toEqual({ name: 'name' })
    expect(nativeCommand(' /name a b ')).toEqual({ name: 'name', title: 'a b' })
    expect(nativeCommand("/export 'a b.html'")).toEqual({ name: 'export', path: 'a b.html' })
    expect(nativeCommand('/compact keep it')).toEqual({ name: 'compact', customInstructions: 'keep it' })
    for (const text of ['/names', '/export.html', 'see /name', '/exports a']) expect(nativeCommand(text)).toBeUndefined()
  })

  it('refuses the rest of its terminal’s', async () => {
    const pi = await fakePi()
    const bridge = await pi.open()
    const id = await pi.start(bridge)
    const before = (await pi.log()).length
    for (const [command, why, instead] of [
      ['/share', 'publish', undefined],
      ['/bug it broke', 'publish', undefined],
      ['/import a.jsonl', 'session', 'history'],
      ['/trust', 'extensions', undefined],
      ['/login', 'login', 'account'],
      ['/logout', 'login', 'account'],
      ['/settings', 'settings', undefined],
      ['/scoped-models', 'settings', undefined],
      ['/model gpt', 'terminal', 'model'],
      ['/thinking high', 'terminal', 'model'],
      ['/new', 'terminal', 'new-session'],
      ['/resume', 'terminal', 'history'],
      ['/tree', 'terminal', 'fork'],
      ['/fork', 'terminal', 'fork'],
      ['/clone', 'terminal', 'fork'],
      ['/session', 'terminal', 'usage'],
      ['/copy', 'terminal', 'copy'],
      ['/reload', 'terminal', undefined],
      ['/hotkeys', 'terminal', undefined],
      ['/changelog', 'terminal', undefined],
      ['/quit', 'terminal', undefined],
    ] as const)
      await expect(bridge.prompt(id, command, `refused-${command}`), command).rejects.toMatchObject({
        code: 'command-refused',
        details: { why, ...(instead ? { instead } : {}) },
      })
    expect((await pi.log()).slice(before)).toEqual([])
  })

  it('sends a person’s own command of such a name, but none that would publish', async () => {
    const root = await mkdtemp(join(tmpdir(), 'latch-pi-own-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const file = join(root, 'commands.json')
    const sourceInfo = { path: 'x', source: 'auto', scope: 'user', origin: 'top-level' }
    await writeFile(file, JSON.stringify(['settings', 'tree', 'share'].map(name => ({ name, source: 'extension', sourceInfo }))))
    const pi = await fakePi({ FAKE_PI_COMMANDS_FILE: file })
    const bridge = await pi.open()
    const id = await pi.start(bridge)
    for (const command of ['/settings', '/tree now']) {
      await pi.turn(bridge, id, command)
      expect((await pi.sent('prompt')).at(-1)!.message).toBe(command)
    }
    await expect(bridge.prompt(id, '/share', 'own-share')).rejects.toMatchObject({ code: 'command-refused', details: { why: 'publish' } })
  })

  it('says whose a command is, and leaves out pi’s own that only needs its terminal', async () => {
    const file = join(await mkdtemp(join(tmpdir(), 'latch-pi-list-')), 'commands.json')
    onTestFinished(() => rm(join(file, '..'), { recursive: true, force: true }))
    const from = (source: string, scope: string, origin = 'top-level') => ({ path: 'x', source, scope, origin })
    const extension = (name: string, sourceInfo: unknown) => ({ name, source: 'extension', sourceInfo })
    const listed = async (commands: unknown[]) => {
      await writeFile(file, JSON.stringify(commands))
      const pi = await fakePi({ FAKE_PI_COMMANDS_FILE: file, FAKE_PI_EXTENSION: '0' })
      const bridge = await pi.open()
      const detail = await bridge.detail(await pi.start(bridge))
      return Object.fromEntries(detail.commands!.map(command => [command.name, command.scope]))
    }
    expect(
      await listed([
        extension('llama', from('builtin', 'temporary')),
        extension('mcp', from('builtin', 'temporary')),
        extension('mine', from('auto', 'user')),
        extension('tree', from('auto', 'project')),
        extension('share', from('auto', 'user')),
        extension('packed', from('npm:x', 'user', 'package')),
      ]),
    ).toEqual({ compact: undefined, name: undefined, export: undefined, mcp: undefined, mine: 'user', tree: 'project', packed: 'plugin' })
    expect(await listed([extension('llama', from('auto', 'user'))])).toMatchObject({ llama: 'user' })
    expect(piCommandScope(undefined)).toBeUndefined()
    expect(piCommandScope(from('cli', 'temporary'))).toBe('user')
    expect(piCommandScope(from('auto', 'unknown'))).toBeUndefined()
  })
})

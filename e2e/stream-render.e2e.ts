import { chromium, type Browser, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { access, chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { TaskDetail } from '@latch-code/protocol'
import { FAKE_CODEX_APP_SERVER, type TestDevice } from '@latch-code/testkit'
import { browserLaunchOptions, connected, enrollBrowser } from './helpers/browser.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { closeSettings, noHorizontalOverflow, openSection, openSession, openSettings, reachable, settleShell } from './helpers/layout.ts'

const OUTPUT = 'test-results/stream-render'
const SIZES = [
  [390, 844],
  [768, 1024],
  [1440, 900],
] as const
const THEMES = ['light', 'dark'] as const

/**
 * A local ACP agent for this file only. The first word of the prompt picks the turn; a turn that waits reads the number
 * the test wrote into its control file and goes on when it grows. It speaks the few ACP methods a turn needs and sends
 * nothing anywhere else.
 */
const agentSource = (control: string, railExit: string) => `
import { readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const control = ${JSON.stringify(control)}
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n')
const update = (sessionId, value) => send({ method: 'session/update', params: { sessionId, update: value } })
const text = value => ({ type: 'content', content: { type: 'text', text: value } })
const wait = ms => new Promise(done => setTimeout(done, ms))
const step = () => { try { return Number(readFileSync(control, 'utf8').trim()) || 0 } catch { return 0 } }
const reached = async value => { while (step() < value) await wait(25) }
const cwds = new Map()
const pending = new Map()
let nextId = 1
const request = (method, params) => new Promise(done => { const id = 'agent-' + nextId++; pending.set(id, done); send({ id, method, params }) })
const zsh = inner => "/bin/zsh -lc '" + inner.replaceAll("'", "'\\"'\\"'") + "'"
const turns = {
  async commands({ sessionId, cwd, say, tool }) {
    say('先看一下项目里有什么。')
    const list = zsh("pwd; rg --files -g 'AGENTS.md' -g '!node_modules' " + cwd)
    tool({ toolCallId: 'run_1', title: list, kind: 'execute', status: 'in_progress', rawInput: { command: list, cwd } })
    tool({ toolCallId: 'run_1', status: 'completed', content: [text(cwd + '\\n' + cwd + '/AGENTS.md')] }, 'tool_call_update')
    const cat = zsh('cat ' + cwd + '/notes/SKILL.md')
    tool({ toolCallId: 'run_2', title: cat, kind: 'execute', status: 'in_progress', rawInput: { command: cat, cwd } })
    tool({ toolCallId: 'run_2', status: 'completed', content: [text(('这是一段很长的说明，' + 'frontend-design '.repeat(8)).repeat(14) + '\\n第二行\\n第三行')] }, 'tool_call_update')
    const failing = 'bash -lc "pnpm exec vitest run tests/settings.test.ts"'
    tool({ toolCallId: 'run_3', title: failing, kind: 'execute', status: 'in_progress', rawInput: { command: failing, cwd } })
    tool({ toolCallId: 'run_3', status: 'failed', content: [text(' × clears the key when the field is an empty string ' + 'AssertionError: expected kept to equal empty '.repeat(40) + '\\n\\n Test Files  1 failed (1)\\n      Tests  1 failed | 11 passed (12)')] }, 'tool_call_update')
    say('\\n\\n再看桌面和工作目录。')
    const odd = 'bash -lc "echo $HOME"'
    tool({ toolCallId: 'run_4', title: odd, kind: 'execute', status: 'in_progress', rawInput: { command: odd, cwd } })
    tool({ toolCallId: 'run_4', status: 'completed', content: [text(cwd)] }, 'tool_call_update')
    const live = zsh('ls -ld ' + cwd + '; sleep 3; echo ok')
    tool({ toolCallId: 'run_5', title: live, kind: 'execute', status: 'in_progress', rawInput: { command: live, cwd } })
    const lines = []
    for (let index = 1; index <= 8; index++) lines.push('drwx------@ 2 dev staff 64 Nov 13 16:04 entry-' + index + ' ' + 'x'.repeat(index === 8 ? 900 : 4))
    tool({ toolCallId: 'run_5', status: 'in_progress', content: [text(lines.join('\\n'))] }, 'tool_call_update')
    await reached(1)
    tool({ toolCallId: 'run_5', status: 'completed', content: [text(lines.join('\\n') + '\\nok')] }, 'tool_call_update')
    say('\\n\\n都看过了。')
  },
  async approval({ sessionId, cwd, say, tool }) {
    say('需要你允许一条命令。')
    const inner = 'set -e\\n' + Array.from({ length: 30 }, (_, index) => 'echo step-' + index + ' ' + cwd).join('; ')
    const command = zsh(inner)
    const toolCall = { toolCallId: 'ask_1', title: command, kind: 'execute', status: 'pending', rawInput: { command, cwd } }
    tool(toolCall)
    const answer = await request('session/request_permission', {
      sessionId,
      toolCall,
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
      ],
    })
    const allowed = answer.result?.outcome?.optionId === 'allow'
    tool({ toolCallId: 'ask_1', status: allowed ? 'completed' : 'failed', content: [text(allowed ? 'done' : 'not run')] }, 'tool_call_update')
    say('\\n\\n' + (allowed ? '已运行。' : '没有运行。'))
  },
}
turns.tail = async ({ sessionId, cwd, say, tool }) => {
  say('需要你允许一条命令。')
  const command = zsh('echo start' + '\\n'.repeat(41) + 'rm -rf ~')
  const toolCall = { toolCallId: 'tail_1', title: command, kind: 'execute', status: 'pending', rawInput: { command, cwd } }
  tool(toolCall)
  await request('session/request_permission', {
    sessionId,
    toolCall,
    options: [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
    ],
  })
  tool({ toolCallId: 'tail_1', status: 'failed', content: [text('not run')] }, 'tool_call_update')
  say('\\n\\n没有运行。')
}
turns.reads = async ({ cwd, say, tool }) => {
  // The agent's own read and search tools, and one shell command between them.
  const run = (id, inner, quiet, output, status = 'completed') => {
    const call = quiet
      ? quiet.kind === 'read'
        ? { title: 'Read ' + quiet.path, kind: 'read', locations: [{ path: quiet.path }] }
        : { title: 'Search ' + quiet.query, kind: 'search', rawInput: { query: quiet.query } }
      : { title: zsh(inner), kind: 'execute', rawInput: { command: zsh(inner), cwd } }
    tool({ toolCallId: id, status: 'in_progress', ...call })
    if (status !== 'in_progress') tool({ toolCallId: id, status, content: [text(output)] }, 'tool_call_update')
  }
  say('先读几份说明。')
  run('act_1', 'cat ' + cwd + '/notes/SKILL.md', { kind: 'read', path: cwd + '/notes/SKILL.md' }, '# SKILL\\n\\n说明')
  run('act_2', '', { kind: 'search', query: 'docs' }, 'guide.md')
  run('act_3', '', { kind: 'search', query: 'AGENTS' }, './AGENTS.md:1:# AGENTS')
  run('act_4', 'sed -n 1,40p AGENTS.md', { kind: 'read', path: cwd + '/AGENTS.md' }, '# AGENTS')
  run('act_5', 'echo ok', undefined, 'ok')
  run('act_6', 'cat a.txt', { kind: 'read', path: cwd + '/a.txt' }, 'a')
  run('act_7', 'cat b.txt', { kind: 'read', path: cwd + '/b.txt' }, 'b')
  run('act_8', 'cat missing.txt', { kind: 'read', path: cwd + '/missing.txt' }, 'cat: missing.txt: No such file or directory', 'failed')
  run('act_9', 'cat c.txt', { kind: 'read', path: cwd + '/c.txt' }, 'c')
  run('act_10', 'cat d.txt', { kind: 'read', path: cwd + '/d.txt' }, 'd')
  run('act_11', 'cat e.txt', { kind: 'read', path: cwd + '/e.txt' }, 'e')
  run('act_12', 'cat slow.txt', { kind: 'read', path: cwd + '/slow.txt' }, '', 'in_progress')
  await reached(1)
  tool({ toolCallId: 'act_12', status: 'completed', content: [text('slow')] }, 'tool_call_update')
  await reached(2)
  say('\\n\\n读完了。')
}
turns.attention = async ({ sessionId, cwd, say, think, tool }) => {
  think('**Looking around**\\n\\nRead the notes first.', 'look')
  const quiet = (id, call, output) => {
    tool({ toolCallId: id, status: 'in_progress', ...call })
    tool({ toolCallId: id, status: 'completed', content: [text(output)] }, 'tool_call_update')
  }
  const run = (id, inner, output, status) => {
    const command = zsh(inner)
    tool({ toolCallId: id, title: command, kind: 'execute', status: 'in_progress', rawInput: { command, cwd } })
    tool({ toolCallId: id, status, content: [text(output)] }, 'tool_call_update')
  }
  quiet('lv_1', { title: 'Read a.txt', kind: 'read', locations: [{ path: cwd + '/a.txt' }] }, 'a')
  quiet('lv_2', { title: 'Search docs', kind: 'search', rawInput: { query: 'docs' } }, 'guide.md')
  quiet('lv_3', { title: 'Search x', kind: 'search', rawInput: { query: 'x' } }, './a.txt:1:x')
  run('lv_4', 'pnpm test', ' × one test failed', 'failed')
  run('lv_5', 'echo ok', 'ok', 'completed')
  say('需要你允许一条命令。', 'ask')
  const command = zsh('rm -rf build')
  const toolCall = { toolCallId: 'lv_6', title: command, kind: 'execute', status: 'pending', rawInput: { command, cwd } }
  tool(toolCall)
  await request('session/request_permission', {
    sessionId,
    toolCall,
    options: [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
    ],
  })
  tool({ toolCallId: 'lv_6', status: 'failed', content: [text('not run')] }, 'tool_call_update')
  say('\\n\\n没有运行。', 'ask')
}
turns.thinking = async ({ say, think }) => {
  say(Array.from({ length: 14 }, (_, index) => '第 ' + (index + 1) + ' 段：先把要做的事说清楚，再开始动手。').join('\\n\\n'), 'intro')
  think('**Checking browser and environment**\\n\\nI look at \\x60AGENTS.md\\x60 first, then the **design** notes.\\n\\n', 'answer')
  think(Array.from({ length: 12 }, (_, index) => 'Step ' + (index + 1) + ': compare the layout with the reference and note what differs.').join('\\n') + '\\n\\n**Plann', 'answer')
  await reached(1)
  think('ing the page**\\n\\n- core concepts\\n- data types\\n- [docs](https://example.com/docs) and <b>bold</b>\\n\\nThen write it.', 'answer')
  await reached(2)
  say(Array.from({ length: 10 }, (_, index) => '结论 ' + (index + 1) + '：页面包含核心概念、数据类型和常用命令。').join('\\n\\n'), 'answer')
  await reached(3)
}
let locatedHistory = false
turns['定位'] = async ({ say }) => {
  locatedHistory = true
  say(Array.from({ length: 9 }, (_, index) => '第 ' + (index + 1) + ' 段：说明本地检查完成，输出已记录到会话。').join('\\n\\n'))
}
const rl = createInterface({ input: process.stdin })
rl.on('line', async line => {
  const message = JSON.parse(line)
  if (message.method === undefined && pending.has(message.id)) return void pending.get(message.id)(message)
  if (message.id === undefined || message.method === undefined) return
  const reply = result => send({ id: message.id, result })
  if (message.method === 'initialize')
    return reply({ protocolVersion: 1, agentCapabilities: { loadSession: false, promptCapabilities: {} }, authMethods: [], agentInfo: { name: 'Render agent', version: '1.0.0' } })
  if (message.method === 'session/new') {
    const sessionId = 'render-' + Math.random().toString(36).slice(2)
    cwds.set(sessionId, message.params.cwd)
    return reply({ sessionId })
  }
  if (message.method === 'session/prompt') {
    const sessionId = message.params.sessionId
    const input = message.params.prompt.map(part => part.text ?? '').join('')
    const chunk = (sessionUpdate, value, messageId) => update(sessionId, { sessionUpdate, content: { type: 'text', text: value }, ...(messageId ? { messageId } : {}) })
    const say = (value, messageId) => chunk('agent_message_chunk', value, messageId)
    const think = (value, messageId) => chunk('agent_thought_chunk', value, messageId)
    const tool = (value, kind = 'tool_call') => update(sessionId, { sessionUpdate: kind, ...value })
    await turns[input.trim().split(/\\s+/u)[0]]?.({ sessionId, cwd: cwds.get(sessionId), say, think, tool })
    return reply({ stopReason: 'end_turn' })
  }
  send({ id: message.id, error: { code: -32601, message: 'Method not found' } })
})
rl.on('close', () => process.exit(0))
process.on('exit', code => {
  if (code === 0 && locatedHistory) writeFileSync(${JSON.stringify(railExit)}, '')
})
`

/**
 * How one turn's work is drawn (docs/STREAMING.md「工作过程的行」), at phone, tablet and desktop width in light and dark,
 * with a scripted local agent: commands without their shell wrapper, settled commands as rows, the folded tail, and the
 * whole command on an approval card.
 */
describe('how a turn of work is drawn', () => {
  let host: TestHost
  let owner: TestDevice
  let browser: Browser
  let scratch = ''
  let control = ''
  let railExit = ''
  let phone: Page
  let wide: Page

  const detail = (id: string) => owner.json<TaskDetail>(`tasks/${id}`)
  const advance = (value: number) => writeFile(control, String(value))
  async function poll(check: () => Promise<boolean>, what: string): Promise<void> {
    for (let tries = 0; !(await check()); tries++) {
      if (tries > 400) throw new Error(`timed out waiting for ${what}`)
      await new Promise(done => setTimeout(done, 50))
    }
  }
  async function start(prompt: string, title: string): Promise<string> {
    await advance(0)
    const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { harnessId: 'render-agent', prompt, requestId: randomUUID() },
    })
    await owner.json(`tasks/${sessionId}`, { method: 'PATCH', body: { title } })
    return sessionId
  }
  const settled = (id: string) => poll(async () => (await detail(id)).summary.status === 'idle', 'the turn to settle')

  beforeAll(async () => {
    scratch = await mkdtemp(join(tmpdir(), 'latch-render-'))
    control = join(scratch, 'step')
    railExit = join(scratch, 'rail-exit')
    await advance(0)
    const agent = join(scratch, 'render-agent.mjs')
    await writeFile(agent, agentSource(control, railExit))
    // A stand-in for the `codex` program: the test kit's app-server, which reports commands with Codex's own actions.
    const bin = join(scratch, 'bin')
    await mkdir(bin)
    const codex = join(bin, 'codex')
    await writeFile(
      codex,
      `#!/bin/sh\nexport FAKE_CODEX_STATE='${join(scratch, 'threads.json')}'\nexec '${process.execPath}' '${FAKE_CODEX_APP_SERVER}' "$@"\n`,
    )
    await chmod(codex, 0o755)
    host = await startTestHost({
      hostName: '验收电脑',
      commandDirectories: () => [bin],
      loginPrograms: name => (name === 'codex' ? codex : undefined),
      detectPreset: preset => (preset.id === 'codex' ? { found: true, path: codex } : { found: false }),
    })
    owner = await host.enroll({ listener: 'unix' })
    await owner.confirmedJson('agents', {
      method: 'POST',
      body: { id: 'render-agent', name: 'Render Agent', command: process.execPath, args: [agent] },
    })
    await owner.confirmedJson('agents', {
      method: 'POST',
      body: { id: 'codex', name: 'Codex', presetId: 'codex', command: 'codex', args: [], env: {} },
    })
    // Browsers connect before any external Harness runs: while one runs or waits, the Host confirms no new device.
    browser = await chromium.launch(browserLaunchOptions())
    await mkdir(OUTPUT, { recursive: true })
    phone = await enrolled(true)
    wide = await enrolled(false)
  })
  afterAll(async () => {
    await advance(99).catch(() => {})
    await phone?.context().close()
    await wide?.context().close()
    await browser?.close()
    await host?.close()
    if (scratch) await rm(scratch, { recursive: true, force: true })
  })

  async function enrolled(touch: boolean): Promise<Page> {
    const context = await browser.newContext({
      viewport: touch ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      isMobile: touch,
      hasTouch: touch,
      reducedMotion: 'reduce',
      locale: 'zh-CN',
    })
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    await enrollBrowser(page, host, { name: touch ? '工作过程 手机' : '工作过程 电脑' })
    await connected(page)
    return page
  }
  async function open(width: number, height: number, theme: 'light' | 'dark', sessionId: string): Promise<Page> {
    const page = width < 768 ? phone : wide
    await page.setViewportSize({ width, height })
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
    await page.reload()
    await connected(page)
    await openSession(page, sessionId)
    await page.locator('.transcript .turn').first().waitFor()
    return page
  }
  const shot = (page: Page, name: string, width: number, theme: string) =>
    page.screenshot({ path: `${OUTPUT}/${name}--${width}--${theme}.png`, animations: 'disabled' })
  const command = (page: Page, words: string) => page.locator('.tool-card.is-command').filter({ hasText: words })
  const workSections = (page: Page) => page.locator('.steps-row > .process-row')
  async function openWorkSections(page: Page) {
    const sections = workSections(page)
    await sections.first().waitFor()
    for (const section of await sections.all()) {
      if ((await section.getAttribute('aria-expanded')) === 'false') await section.click()
    }
  }

  it('locates history in the workbench and with the side panel and find open', async ({ onTestFinished }) => {
    await rm(railExit, { force: true })
    const id = await start('定位 第 1 轮\n核对上次本地检查结果。\n确认内容后继续往下读。', '长会话回看')
    onTestFinished(async () => {
      await poll(async () => {
        const { status } = (await detail(id)).summary
        return status !== 'running' && status !== 'waiting-approval'
      }, 'the navigation turn to finish')
      await owner.json(`tasks/${id}`, { method: 'DELETE' })
      // ACP process cleanup continues after the Host replies to DELETE.
      await poll(
        () =>
          access(railExit).then(
            () => true,
            () => false,
          ),
        'the navigation agent to exit',
      )
    })
    await settled(id)
    for (let turn = 2; turn <= 8; turn++) {
      await owner.json(`tasks/${id}/prompt`, {
        method: 'POST',
        body: { prompt: `定位 第 ${turn} 轮\n复核输出里的文件记录。\n完成后查看下一条。`, requestId: randomUUID() },
      })
      await settled(id)
    }
    const userMessages = (await detail(id)).messages
      .filter(message => message.role === 'user' && !message.steered)
      .map(message => message.id)
    expect(userMessages).toHaveLength(8)
    const page = await open(1440, 900, 'dark', id)
    const rail = page.getByRole('navigation', { name: '会话定位', exact: true })
    const target = rail.getByRole('button').nth(1)
    const preview = page.locator('.conversation-rail-preview')
    await expect.poll(() => page.locator('.conversation-rail').count()).toBe(1)
    await expect.poll(() => rail.getByRole('button').count()).toBe(8)
    expect(await rail.getByRole('button').evaluateAll(buttons => buttons.map(button => button.getAttribute('value')))).toEqual(userMessages)
    const composer = page.getByRole('textbox', { name: '继续对话', exact: true })
    await composer.focus()
    await target.hover()
    await preview.waitFor()
    await mkdir('test-results/conversation-rail', { recursive: true })
    await page.screenshot({ path: 'test-results/conversation-rail/app-before-palette-1440-dark.png', animations: 'disabled' })
    await page.keyboard.press('Meta+k')
    const palette = page.getByRole('dialog', { name: '命令面板', exact: true })
    await palette.waitFor()
    // A top layer may open before the browser tells the rail that the pointer left.
    await target.dispatchEvent('pointerover', { pointerType: 'mouse' })
    await preview.waitFor()
    const previousPreview = await preview.evaluateHandle(element => element)
    await page.keyboard.press('Escape')
    await palette.waitFor({ state: 'hidden' })
    await settleShell(page)
    expect(await previousPreview.evaluate(element => element.isConnected)).toBe(false)
    await preview.waitFor({ state: 'detached' })
    const anchor = (await target.boundingBox())!
    await page.mouse.move(anchor.x + anchor.width / 2 + 2, anchor.y + anchor.height / 2)
    await preview.waitFor()

    const content = page.locator('.transcript')
    await target.hover()
    await expect.poll(() => preview.textContent()).toContain('复核输出里的文件记录。')
    await page.screenshot({ path: `test-results/conversation-rail/app-1440-dark.png`, animations: 'disabled' })
    await target.click()
    await expect.poll(() => target.getAttribute('aria-current')).toBe('true')
    const row = content.locator('.message-user').filter({ hasText: '定位 第 2 轮' })
    await expect
      .poll(() =>
        row.evaluate(element => element.getBoundingClientRect().top - element.closest('.transcript')!.getBoundingClientRect().top),
      )
      .toBeCloseTo(24, 0)
    await preview.waitFor({ state: 'detached' })

    await page.setViewportSize({ width: 1280, height: 900 })
    const panel = page.getByRole('button', { name: '侧边面板', exact: true })
    if ((await panel.getAttribute('aria-pressed')) !== 'true') await panel.click()
    await page.locator('.session-panels').filter({ visible: true }).waitFor()
    await settleShell(page)
    await page.keyboard.press('Meta+f')
    const find = page.getByRole('search', { name: '会话内查找', exact: true })
    const query = find.getByRole('searchbox')
    const status = find.getByRole('status')
    const previous = find.getByRole('button', { name: '上一个匹配', exact: true })
    const next = find.getByRole('button', { name: '下一个匹配', exact: true })
    const closeFind = find.getByRole('button', { name: '关闭查找', exact: true })
    await query.fill('复核')
    await expect.poll(() => status.textContent()).toBe('1/7')
    await reachable(query)
    await reachable(previous)
    await reachable(next)
    await reachable(closeFind)
    await next.click()
    await expect.poll(() => status.textContent()).toBe('2/7')
    await previous.click()
    await expect.poll(() => status.textContent()).toBe('1/7')
    await query.fill('')
    await expect.poll(() => status.textContent()).toBe('')
    await query.fill('复核')
    await expect.poll(() => status.textContent()).toBe('1/7')
    await target.hover()
    await preview.waitFor()
    const previewBox = (await preview.boundingBox())!
    const paneBox = (await page.locator('.transcript-shell').boundingBox())!
    expect(previewBox.x + previewBox.width).toBeLessThanOrEqual(paneBox.x + paneBox.width)
    await noHorizontalOverflow(page, find)
    await page.screenshot({ path: 'test-results/conversation-rail/app-panel-find-1280-dark.png', animations: 'disabled' })
    await page.keyboard.press('Escape')
    await preview.waitFor({ state: 'detached' })
    expect(await find.isVisible()).toBe(true)
    await closeFind.click()
    await panel.click()
  })

  it('folds settled commands into a row and previews the last five lines while a command runs', async () => {
    const id = await start('commands', '命令行的会话')
    await poll(
      async () => (await detail(id)).messages.some(message => message.id.endsWith('run_5') && !!message.tool?.output),
      'the running command',
    )
    for (const [width, height] of SIZES)
      for (const theme of THEMES) {
        const page = await open(width, height, theme, id)
        try {
          await openWorkSections(page)
          const listed = command(page, 'rg --files')
          const object = await listed.locator('.process-object').innerText()
          // The wrapper and its quoting are gone; paths are written as reported.
          expect(object.startsWith("pwd; rg --files -g 'AGENTS.md' -g '!node_modules' /")).toBe(true)
          expect(object).not.toContain('zsh')
          // The reported line is one step away: in the tooltip, and in the opened row's arguments.
          expect(await listed.locator('.tool-card-header').getAttribute('title')).toContain('/bin/zsh -lc ')
          // Settled commands are rows with no output under them.
          const failed = command(page, 'vitest run')
          const coarse = await page.evaluate(() => matchMedia('(pointer: coarse)').matches)
          for (const row of [listed, command(page, 'SKILL.md'), failed]) {
            expect(await row.getAttribute('class')).not.toContain('is-block')
            expect(await row.locator('.command-tail').count()).toBe(0)
            expect((await row.boundingBox())!.height).toBeLessThanOrEqual(coarse ? 44 : 30)
          }
          // A shape Latch does not recognise stays as reported.
          expect(await command(page, 'echo $HOME').locator('.process-object').innerText()).toBe('bash -lc "echo $HOME"')
          // A long error stays in the details. Only the running command shows its live tail.
          const running = command(page, 'sleep 3')
          expect(await failed.locator('.process-object').innerText()).toBe('pnpm exec vitest run tests/settings.test.ts')
          const failureHeader = failed.locator('.tool-card-header')
          expect(await failureHeader.getAttribute('aria-expanded')).toBe('false')
          expect(await failed.innerText()).not.toContain('AssertionError')
          // A row for its first second, so a command that ends at once never becomes a well and a row again.
          await expect.poll(async () => (await running.getAttribute('class')) ?? '').toContain('is-block')
          const tail = await running.locator('.command-tail').evaluate(element => {
            const style = getComputedStyle(element)
            return {
              lines: (element.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)) / parseFloat(style.lineHeight),
              wraps: style.whiteSpace,
              clipped: element.scrollWidth > element.clientWidth,
            }
          })
          expect(tail.lines).toBeLessThanOrEqual(5.01)
          expect(tail.wraps).toBe('pre')
          expect(tail.clipped).toBe(true)
          expect(await running.locator('.command-caret').count()).toBe(1)
          await noHorizontalOverflow(page)
          await shot(page, 'commands-running', width, theme)
          await failureHeader.click()
          expect(await failureHeader.getAttribute('aria-expanded')).toBe('true')
          const output = failed.locator('.tool-output')
          await output.waitFor()
          const reported = await output.innerText()
          expect(reported).toContain('AssertionError')
          expect(reported).toContain('11 passed (12)')
          await noHorizontalOverflow(page)
          await failureHeader.click()
          await output.waitFor({ state: 'hidden' })
        } catch (error) {
          await page.screenshot({ path: `${OUTPUT}/failed-commands-${width}-${theme}.png` })
          throw error
        }
      }
    // Opening a settled row shows its evidence: the wrapper by name with the reported line behind it, and its output;
    // the reader stays where they were.
    const page = await open(1440, 900, 'light', id)
    await openWorkSections(page)
    const listed = command(page, 'rg --files')
    await listed.locator('.tool-card-header').click()
    await listed.locator('.command-evidence').waitFor()
    expect(await listed.locator('.command-shell').getAttribute('title')).toContain('/bin/zsh -lc')
    await listed.locator('.tool-output').getByText('AGENTS.md', { exact: false }).waitFor()
    await shot(page, 'command-opened', 1440, 'light')
    await listed.locator('.tool-card-header').click()
    await listed.locator('.tool-tray > .ui-collapse[data-state="closed"]').waitFor({ state: 'attached' })
    // Following the latest output, the running block turning into a row keeps the page at its end.
    const running = command(page, 'sleep 3')
    const latest = page.locator('.jump-latest')
    if (await latest.isVisible()) await latest.click()
    await advance(1)
    await settled(id)
    await page.getByText('都看过了。', { exact: true }).waitFor()
    await expect
      .poll(() =>
        page.locator('.transcript').evaluate(element => Math.abs(element.scrollHeight - element.scrollTop - element.clientHeight)),
      )
      .toBeLessThanOrEqual(2)
    expect(await running.isVisible()).toBe(true)
    expect(await running.getAttribute('class')).not.toContain('is-block')
    expect(await running.locator('.command-tail').count()).toBe(0)
    for (const theme of THEMES) {
      const again = await open(1440, 900, theme, id)
      await openWorkSections(again)
      await command(again, 'sleep 3').waitFor()
      await shot(again, 'commands-settled', 1440, theme)
    }
  })

  it('starts each section at its group summary and keeps its open rows as the last read finishes', async () => {
    const id = await start('reads', '读取的会话')
    await poll(async () => (await detail(id)).messages.some(message => message.id.endsWith('act_12')), 'the running read')
    const live = await open(1440, 420, 'light', id)
    const liveRead = (words: string) => live.locator('.tool-card[data-kind="read"]').filter({ hasText: words })
    await expect.poll(() => workSections(live).last().innerText()).toContain('slow.txt')
    expect(await liveRead('a.txt').isVisible()).toBe(false)
    await openWorkSections(live)
    await liveRead('slow.txt').waitFor()
    expect(await live.locator('.steps-row').count()).toBe(2)
    expect(await liveRead('a.txt').isVisible()).toBe(true)
    // The reader looks at the first rows; the running read finishing below must not move them.
    const scroller = live.locator('.transcript')
    await scroller.hover()
    await live.mouse.wheel(0, -(await scroller.evaluate(element => element.scrollHeight)))
    await expect.poll(() => scroller.evaluate(element => element.scrollTop)).toBe(0)
    await expect.poll(() => live.locator('.jump-latest').count()).toBeGreaterThan(0)
    const anchor = liveRead('a.txt')
    const before = await anchor.evaluate(element => element.getBoundingClientRect().top)
    const slowTop = await liveRead('slow.txt').evaluate(element => element.getBoundingClientRect().top)
    // On the other device the reader follows the latest output and stays at its end.
    const follower = await open(390, 844, 'light', id)
    const end = () =>
      follower
        .locator('main.workspace:not([inert]) .transcript')
        .evaluate(element => element.scrollHeight - element.scrollTop - element.clientHeight)
    await advance(1)
    await expect.poll(async () => (await liveRead('slow.txt').getAttribute('class')) ?? '').toContain('tool-completed')
    expect(await live.locator('.steps-row').count()).toBe(2)
    expect(Math.abs((await anchor.evaluate(element => element.getBoundingClientRect().top)) - before)).toBeLessThanOrEqual(1)
    expect(Math.abs((await liveRead('slow.txt').evaluate(element => element.getBoundingClientRect().top)) - slowTop)).toBeLessThanOrEqual(1)
    expect(Math.abs(await end())).toBeLessThanOrEqual(2)
    await advance(2)
    await settled(id)
    await follower.getByText('读完了。', { exact: true }).waitFor()
    expect(Math.abs(await end())).toBeLessThanOrEqual(2)
    expect(await workSections(live).evaluateAll(buttons => buttons.map(button => button.getAttribute('aria-expanded')))).toEqual([
      'true',
      'true',
    ])
    for (const [width, height] of SIZES)
      for (const theme of THEMES) {
        const page = await open(width, height, theme, id)
        try {
          const row = (kind: string, words: string) => page.locator(`.tool-card[data-kind="${kind}"]`).filter({ hasText: words })
          const groups = workSections(page)
          // Seven finished steps, a command among them, are one row that counts them, the most frequent first.
          expect(await groups.allInnerTexts()).toEqual(['读取 4 个文件，搜索 2 次，另 1 项', '读取 4 个文件'])
          expect(await row('read', 'a.txt').isVisible()).toBe(false)
          expect(await page.locator('.tool-card.is-command').filter({ hasText: 'echo ok' }).isVisible()).toBe(false)
          // A failed read stays a row.
          expect(await row('read', 'missing.txt').getAttribute('class')).toContain('tool-failed')
          expect(await row('read', 'slow.txt').isVisible()).toBe(false)
          expect(await row('read', 'SKILL.md').isVisible()).toBe(false)
          await noHorizontalOverflow(page)
          await shot(page, 'reads-grouped', width, theme)
          // Opened, the group lists its steps as the rows they were.
          await groups.first().click()
          const skill = row('read', 'SKILL.md')
          await skill.waitFor()
          expect(await skill.locator('.process-verb').innerText()).toBe('读取')
          expect(await skill.locator('.process-folder').innerText()).toBe('notes/')
          expect(await row('search', 'docs').locator('.process-verb').innerText()).toBe('搜索')
          expect(await row('search', 'AGENTS').first().locator('.process-verb').innerText()).toBe('搜索')
          // Opened, the steps are a compact list: a file in the proportional face, the command quiet.
          const header = skill.locator('.tool-card-header')
          if (!(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)))
            expect(Math.round((await header.boundingBox())!.height)).toBe(26)
          expect(await skill.locator('.process-object').evaluate(element => getComputedStyle(element).fontFamily)).not.toMatch(
            /mono|Menlo/iu,
          )
          const echo = page.locator('.tool-card.is-command').filter({ hasText: 'echo ok' })
          expect(await echo.isVisible()).toBe(true)
          // The command is quiet: its words in the muted ink, its program in the second ink at 600, a 12px glyph.
          expect(
            await echo.evaluate(card => {
              const ink = (name: string) => {
                const probe = document.createElement('span')
                probe.style.color = `var(${name})`
                card.append(probe)
                const color = getComputedStyle(probe).color
                probe.remove()
                return color
              }
              const object = getComputedStyle(card.querySelector('.process-object')!)
              const program = getComputedStyle(card.querySelector('.command-program')!)
              return {
                object: object.color === ink('--muted'),
                program: program.color === ink('--ink-2') && program.fontWeight === '600',
                glyph: card.querySelector('.kind-glyph svg')!.getBoundingClientRect().width,
              }
            }),
          ).toEqual({ object: true, program: true, glyph: 12 })
          await noHorizontalOverflow(page)
          await shot(page, 'reads-opened', width, theme)
        } catch (error) {
          await page.screenshot({ path: `${OUTPUT}/failed-reads-${width}-${theme}.png` })
          throw error
        }
      }
  })

  it('offers the way back to the latest output in a strip of its own, in words', async () => {
    const id = await start('thinking', '回到最新的会话')
    await poll(async () => ((await detail(id)).liveReasoning ?? '').endsWith('**Plann'), 'the first thought')
    for (const [width, height] of [
      [390, 640],
      [768, 640],
      [1440, 640],
    ] as const)
      for (const theme of THEMES) {
        const page = await open(width, height, theme, id)
        try {
          await page.locator('.steps-row.thinking > .thinking-toggle').click()
          const scroller = page.locator('main.workspace:not([inert]) .transcript')
          await scroller.evaluate(element => element.dispatchEvent(new WheelEvent('wheel', { deltaY: -300, bubbles: true })))
          await scroller.evaluate(element => element.scrollBy(0, -300))
          const pill = page.locator('.jump-latest')
          await pill.waitFor()
          expect(await pill.innerText()).toBe('回到最新')
          // The pill stands within the last 40 of the conversation, and the words there are faded out under it.
          const place = await pill.evaluate(element => {
            const shell = element.closest('.transcript-shell')!.getBoundingClientRect()
            const own = element.getBoundingClientRect()
            const mask = getComputedStyle(element.closest('.transcript-shell')!.querySelector('.transcript')!).maskImage
            return {
              fromBottom: shell.bottom - own.top,
              centre: Math.abs((own.left + own.right) / 2 - (shell.left + shell.right) / 2),
              mask,
            }
          })
          expect(place.fromBottom).toBeLessThanOrEqual(40)
          expect(place.centre).toBeLessThanOrEqual(1)
          expect(place.mask).toContain('calc(100% - 56px)')
          await noHorizontalOverflow(page)
          await shot(page, 'jump-latest', width, theme)
        } catch (error) {
          await page.screenshot({ path: `${OUTPUT}/failed-jump-${width}-${theme}.png` })
          throw error
        }
      }
    await advance(3)
    await settled(id)
    // Blocks that arrive while the reader is away are counted in words; pressing it returns to the end.
    const busy = await start('commands', '新内容的会话')
    await poll(
      async () => (await detail(busy)).messages.some(message => message.id.endsWith('run_5') && !!message.tool?.output),
      'the running command',
    )
    const page = await open(1440, 420, 'light', busy)
    await openWorkSections(page)
    const scroller = page.locator('main.workspace:not([inert]) .transcript')
    await page.locator('.transcript').hover()
    await page.mouse.wheel(0, -300)
    const pill = page.locator('.jump-latest')
    await pill.waitFor()
    expect(await pill.innerText()).toBe('回到最新')
    await advance(1)
    await settled(busy)
    await expect.poll(() => pill.innerText()).toMatch(/^\d+ 条新内容$/u)
    await shot(page, 'jump-latest-new', 1440, 'light')
    await pill.click()
    await expect
      .poll(() => scroller.evaluate(element => Math.abs(element.scrollHeight - element.scrollTop - element.clientHeight)))
      .toBeLessThanOrEqual(2)
    await pill.waitFor({ state: 'hidden' })
  })

  it('draws a command as the read, listing or search Codex classified it as, and a piped or unclassified one as a command', async () => {
    const { sessionId: id } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { harnessId: 'codex', prompt: 'look around', requestId: randomUUID() },
    })
    await owner.json(`tasks/${id}`, { method: 'PATCH', body: { title: 'Codex 分类的会话' } })
    await settled(id)
    for (const [width, height] of SIZES)
      for (const theme of THEMES) {
        const page = await open(width, height, theme, id)
        try {
          // The section counts classified commands by what they do and the others as commands.
          const group = workSections(page)
          expect(await group.allInnerTexts()).toEqual(['运行 3 条命令，读取 1 个文件，另 2 项'])
          await group.click()
          const read = page.locator('.tool-card[data-kind="read"]').filter({ hasText: 'notes.txt' })
          await read.waitFor()
          expect(await read.locator('.process-verb').innerText()).toBe('读取')
          expect(await read.getAttribute('class')).not.toContain('is-command')
          // The reported command is one step away.
          expect(await read.locator('.tool-card-header').getAttribute('title')).toContain("/bin/zsh -lc 'cat notes.txt'")
          expect(
            await page.locator('.tool-card[data-kind="search"]').filter({ hasText: 'docs' }).locator('.process-verb').innerText(),
          ).toBe('列出')
          expect(
            await page.locator('.tool-card[data-kind="search"]').filter({ hasText: 'alpha' }).locator('.process-verb').innerText(),
          ).toBe('搜索')
          // Codex calls the pipeline one read; it pipes, so it is the command it is. So are the unclassified ones.
          const commands = page.locator('.tool-card.is-command[data-kind="execute"] .process-object')
          expect(await commands.allInnerTexts()).toEqual(['cat notes.txt | wc -l', 'echo ok', 'cat notes.txt && rm notes.txt'])
          await noHorizontalOverflow(page)
          await shot(page, 'codex-classified', width, theme)
        } catch (error) {
          await page.screenshot({ path: `${OUTPUT}/failed-codex-${width}-${theme}.png` })
          throw error
        }
      }
  })

  it('keeps a reader’s open thought and reading position as prose appears, and uses restricted Markdown', async () => {
    const id = await start('thinking', '思考的会话')
    const reasoning = async () => (await detail(id)).liveReasoning ?? ''
    await poll(async () => (await reasoning()).endsWith('**Plann'), 'the first thought')
    const page = await open(1440, 700, 'light', id)
    try {
      const row = page.locator('.steps-row.thinking').last()
      const heading = row.locator('.thinking-toggle')
      await heading.waitFor()
      expect(await heading.innerText()).toContain('思考中')
      expect(await heading.getAttribute('aria-expanded')).toBe('false')
      await heading.click()
      await row.locator('.reasoning-heading').getByText('Checking browser and environment', { exact: true }).waitFor()
      expect(await row.locator('.thinking-body').innerText()).not.toContain('**')
      await shot(page, 'thinking-live', 1440, 'light')
      await advance(1)
      await row.locator('.reasoning-heading').getByText('Planning the page', { exact: true }).waitFor()
      expect(await row.locator('.reasoning-heading').allInnerTexts()).toEqual(['Checking browser and environment', 'Planning the page'])
      for (const [width, height] of SIZES)
        for (const theme of THEMES) {
          const sized = await open(width, height, theme, id)
          await sized.locator('.steps-row.thinking > .thinking-toggle').last().click()
          await sized.locator('.steps-row.thinking .reasoning-heading').getByText('Planning the page', { exact: true }).waitFor()
          await noHorizontalOverflow(sized)
          await shot(sized, 'thinking-live-titled', width, theme)
        }

      const reader = await open(1440, 640, 'light', id)
      await reader.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' })
      const readerHeading = reader.locator('.steps-row.thinking > .thinking-toggle').last()
      await readerHeading.click()
      await expect.poll(() => readerHeading.getAttribute('aria-expanded')).toBe('true')
      const transcript = reader.locator('main.workspace:not([inert]) .transcript')
      const view = (await transcript.boundingBox())!
      await reader.mouse.move(view.x + view.width / 2, view.y + 48)
      await reader.mouse.wheel(0, -430)
      await expect.poll(() => reader.locator('.jump-latest').count()).toBeGreaterThan(0)
      // Record the paragraph the reader is looking at while the next answer streams below it.
      const anchorIndex = await reader.evaluate(() => {
        const view = document.querySelector('main.workspace:not([inert]) .transcript')!.getBoundingClientRect()
        return [...document.querySelectorAll('.message-assistant')[0]!.querySelectorAll('p')].findIndex(
          paragraph => paragraph.getBoundingClientRect().top >= view.top + 24,
        )
      })
      expect(anchorIndex).toBeGreaterThanOrEqual(0)
      const anchor = reader.locator('.message-assistant').first().locator('p').nth(anchorIndex)
      const before = await anchor.evaluate(element => element.getBoundingClientRect().top)
      const follower = await open(390, 844, 'light', id)
      await follower.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' })
      const sample = reader.evaluate(
        index =>
          new Promise<Array<{ top: number; chars: number }>>(done => {
            const anchor = document.querySelectorAll('.message-assistant')[0]!.querySelectorAll('p')[index]!
            const seen: Array<{ top: number; chars: number }> = []
            const started = performance.now()
            const frame = () => {
              seen.push({
                top: anchor.getBoundingClientRect().top,
                chars: document.querySelectorAll('.message-assistant')[1]?.querySelector('.message-text')?.textContent?.length ?? 0,
              })
              if (performance.now() - started < 1500) requestAnimationFrame(frame)
              else done(seen)
            }
            requestAnimationFrame(frame)
          }),
        anchorIndex,
      )
      await advance(2)
      const seen = await sample
      for (const frame of seen) expect(Math.abs(frame.top - before)).toBeLessThanOrEqual(1)
      expect(await readerHeading.getAttribute('aria-expanded')).toBe('true')
      const lengths = seen.map(frame => frame.chars)
      const arrived = lengths.findIndex(chars => chars > 0)
      const whole = lengths.indexOf(lengths.at(-1)!)
      expect(lengths.at(-1)).toBeGreaterThan(200)
      for (const [index, chars] of lengths.entries()) if (index > 0) expect(chars).toBeGreaterThanOrEqual(lengths[index - 1]!)
      expect(new Set(lengths.slice(arrived, whole + 1)).size).toBeGreaterThanOrEqual(4)
      expect(whole - arrived).toBeLessThanOrEqual(30)
      await expect
        .poll(() =>
          follower
            .locator('main.workspace:not([inert]) .transcript')
            .evaluate(element => Math.abs(element.scrollHeight - element.scrollTop - element.clientHeight)),
        )
        .toBeLessThanOrEqual(2)
      await advance(3)
      await settled(id)
      await expect.poll(() => readerHeading.innerText()).toMatch(/^思考了 /u)
      expect(await readerHeading.getAttribute('aria-expanded')).toBe('true')
      for (const [width, height] of SIZES)
        for (const theme of THEMES) {
          const sized = await open(width, height, theme, id)
          const thought = sized.locator('.steps-row.thinking').last()
          expect(await thought.locator('.thinking-toggle').getAttribute('aria-expanded')).toBe('false')
          await shot(sized, 'thinking-folded', width, theme)
          await thought.locator('.thinking-toggle').click()
          await thought.locator('.reasoning-content strong').getByText('design', { exact: true }).waitFor()
          expect(await thought.locator('.reasoning-content li').count()).toBe(3)
          expect(await thought.locator('a, img, b').count()).toBe(0)
          expect(await thought.locator('.reasoning-content').last().innerText()).toContain(
            '[docs](https://example.com/docs) and <b>bold</b>',
          )
          await noHorizontalOverflow(sized)
          await shot(sized, 'thinking-opened', width, theme)
        }
    } catch (error) {
      await page.screenshot({ path: `${OUTPUT}/failed-thinking.png` })
      throw error
    }
  })

  it('opens folded work from either legacy preference and keeps failures and approvals in reach', async () => {
    const id = await start('attention', '工作过程的会话')
    await poll(async () => (await detail(id)).approvals.length === 1, 'the approval')
    for (const [page, legacy] of [
      [phone, 'all'],
      [wide, 'failures'],
    ] as const) {
      await page.evaluate(workDisplay => {
        const key = 'latch.preferences'
        const saved = JSON.parse(localStorage.getItem(key) ?? '{}') as Record<string, unknown>
        localStorage.setItem(key, JSON.stringify({ ...saved, locale: 'zh-CN', workDisplay }))
      }, legacy)
    }
    for (const [width, height] of SIZES)
      for (const theme of THEMES) {
        const page = await open(width, height, theme, id)
        try {
          const sections = workSections(page)
          const failed = page.locator('.tool-card.tool-failed').filter({ hasText: 'pnpm test' })
          const done = page.locator('.tool-card.is-command').filter({ hasText: 'echo ok' })
          const waiting = page.locator('.tool-card').filter({ hasText: 'rm -rf build' })
          await failed.waitFor()
          expect(await sections.allInnerTexts()).toEqual(['搜索 2 次，读取 1 个文件', '运行 1 条命令'])
          expect(await sections.evaluateAll(buttons => buttons.map(button => button.getAttribute('aria-expanded')))).toEqual([
            'false',
            'false',
          ])
          expect(await waiting.isVisible()).toBe(true)
          expect(await page.locator('.approval-panel').isVisible()).toBe(true)
          expect(await done.isVisible()).toBe(false)
          await page.getByText('需要你允许一条命令。', { exact: true }).waitFor()
          await noHorizontalOverflow(page)
          await shot(page, 'attention-folded', width, theme)
          await sections.first().click()
          await page.locator('.thinking').waitFor()
          const read = page.locator('.steps-row').first().locator('.tool-card[data-kind="read"] .tool-card-header')
          await read.waitFor()
          await page.mouse.move(0, 0)
          expect(await read.locator('.process-chevron').evaluate(element => getComputedStyle(element).opacity)).toBe('1')
          // The focus outline sits inside the button; the disclosure must not crop its right edge.
          expect(
            await read.evaluate(
              element => element.getBoundingClientRect().right - element.closest('.ui-collapse')!.getBoundingClientRect().right,
            ),
          ).toBeLessThanOrEqual(1)
          if (await page.evaluate(() => matchMedia('(pointer: coarse)').matches)) {
            expect((await read.boundingBox())!.height).toBeGreaterThanOrEqual(44)
          }
          await shot(page, 'attention-opened', width, theme)
        } catch (error) {
          await page.screenshot({ path: `${OUTPUT}/failed-attention-${width}-${theme}.png` })
          throw error
        }
      }
    const approval = (await detail(id)).approvals[0]!
    await owner.json(`approvals/${approval.id}`, { method: 'POST', body: { decision: 'reject', requestId: randomUUID() } })
    await settled(id)
    for (const page of [phone, wide]) {
      const settings = await openSettings(page)
      await openSection(settings, '通用')
      expect(await settings.getByRole('radiogroup', { name: '工作过程', exact: true }).count()).toBe(0)
      await closeSettings(settings)
    }
  })

  it('puts the whole wrapped command on the approval card and names the wrapper', async () => {
    const id = await start('approval', '审批的会话')
    await poll(async () => (await detail(id)).approvals.length === 1, 'the approval')
    for (const [width, height] of SIZES)
      for (const theme of THEMES) {
        const page = await open(width, height, theme, id)
        try {
          const card = page.locator('.approval-panel').first()
          const shown = await card.locator('.approval-object').innerText()
          expect(shown.startsWith('set -e\n')).toBe(true)
          expect(shown).toContain('echo step-29 ')
          expect(shown).not.toContain('zsh')
          // Decided as written: nothing is cut.
          expect(await card.locator('.approval-object').evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
          // A long command scrolls in its own box: its last line can be brought into view and the choices stay in reach.
          await card.locator('.approval-object').evaluate(element => element.scrollTo(0, element.scrollHeight))
          // (The card arms after a moment, so the buttons may still be held.)
          await reachable(card.getByRole('button', { name: '允许', exact: true }), { allowDisabled: true })
          await reachable(card.getByRole('button', { name: '拒绝', exact: true }), { allowDisabled: true })
          expect(await card.locator('.approval-shell').innerText()).toBe('经 /bin/zsh -lc')
          // Scrolled to its end nothing lies below, so nothing says there is more.
          await card.locator('.approval-more-lines').waitFor({ state: 'hidden' })
          await noHorizontalOverflow(page)
          await shot(page, 'approval-command', width, theme)
        } catch (error) {
          await page.screenshot({ path: `${OUTPUT}/failed-approval-${width}-${theme}.png` })
          throw error
        }
      }
    const approval = (await detail(id)).approvals[0]!
    await owner.json(`approvals/${approval.id}`, { method: 'POST', body: { decision: 'reject', requestId: randomUUID() } })
    await settled(id)
    // A command whose last line is far below what the box shows: the card says how many lines are still to read.
    const tailed = await start('tail', '藏着尾巴的会话')
    await poll(async () => (await detail(tailed)).approvals.length === 1, 'the approval')
    for (const [width, height] of SIZES) {
      const page = await open(width, height, 'light', tailed)
      const card = page.locator('.approval-panel').first()
      const box = card.locator('.approval-object.is-command')
      const more = card.locator('.approval-more-lines')
      await more.waitFor()
      const hidden = await box.evaluate(element =>
        Math.round((element.scrollHeight - element.clientHeight) / parseFloat(getComputedStyle(element).lineHeight)),
      )
      expect(hidden).toBeGreaterThan(10)
      expect(await more.innerText()).toBe(`还有 ${hidden} 行`)
      expect(await box.evaluate(element => getComputedStyle(element).maskImage)).toContain('linear-gradient')
      await shot(page, 'approval-tail', width, 'light')
      await box.evaluate(element => element.scrollTo(0, element.scrollHeight))
      await more.waitFor({ state: 'hidden' })
      expect(await box.innerText()).toContain('rm -rf ~')
    }
    const last = (await detail(tailed)).approvals[0]!
    await owner.json(`approvals/${last.id}`, { method: 'POST', body: { decision: 'reject', requestId: randomUUID() } })
    await settled(tailed)
  })
})

import { chromium, type Browser, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Device, TaskDetail } from '@latch-code/protocol'
import { FAKE_ACP_AGENT, type TestDevice } from '@latch-code/testkit'
import { browserLaunchOptions, connected, enrollBrowser } from './helpers/browser.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { noHorizontalOverflow, reachable } from './helpers/layout.ts'

const OUTPUT = 'test-results/transcript-rows'
const RUNNING = 'pnpm exec vitest run tests/settings.test.ts'
const FAILING = 'pnpm exec vitest run tests/settings.test.ts --reporter=dot'
const LONG = 'apps/web/src/components/conversation/rows/with/a/folder/path/long/enough/to/be/cut/on/a/phone/ToolRowLayout.tsx'

/**
 * A local ACP agent for this file only: one turn that reads, edits, runs a command the harness reports failed with its
 * output, and then runs a command whose output arrives one line at a time as the test writes how many lines it may print
 * into `lines`; `done` there ends it. It speaks only the few ACP methods a turn needs and sends nothing anywhere else.
 */
const agentSource = (control: string) => `
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { createInterface } from 'node:readline'
const control = ${JSON.stringify(control)}
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n')
const update = (sessionId, value) => send({ method: 'session/update', params: { sessionId, update: value } })
const text = value => ({ type: 'content', content: { type: 'text', text: value } })
const wait = ms => new Promise(done => setTimeout(done, ms))
const allowed = () => { try { return readFileSync(control, 'utf8').trim() } catch { return '0' } }
const cancelled = new Set()
const cwds = new Map()
async function turn(sessionId, promptText) {
  const cwd = cwds.get(sessionId)
  const say = value => update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } })
  const think = value => update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: value } })
  const tool = (value, kind = 'tool_call') => update(sessionId, { sessionUpdate: kind, ...value })
  if (promptText.includes('分批查看子任务')) {
    for (let index = 1; index <= 70; index++) {
      const child = sessionId + '-worker-' + index
      const report = state => update(sessionId, { sessionUpdate: 'subagent_update', sessionId: child, title: '检查员 ' + index, state })
      report({ state: 'running' })
      if (index === 70) {
        for (let step = 1; step <= 216; step++) {
          const path = 'item-' + step + '.ts'
          update(child, {
            sessionUpdate: 'tool_call', toolCallId: 'read-' + step, title: 'Read ' + path,
            kind: 'read', status: 'completed', locations: [{ path }],
          })
        }
      }
      report({ state: 'idle', stopReason: 'end_turn' })
    }
    return { stopReason: 'end_turn' }
  }
  if (promptText.includes('折叠步骤对齐')) {
    tool({ toolCallId: 'fold_other', title: 'Run manage_task', kind: 'other', status: 'completed' })
    think('先检查命令与日志。')
    tool({ toolCallId: 'fold_plain_cmd', title: 'git grep -n "process-verb" apps/web/', kind: 'execute', status: 'completed' })
    tool({ toolCallId: 'fold_read', title: 'Read store.ts', kind: 'read', status: 'completed', locations: [{ path: cwd + '/src/settings/store.ts' }] })
    think('再看工作区状态。')
    tool({ toolCallId: 'fold_cmd', title: 'git status --short', kind: 'execute', status: 'completed', rawInput: { command: 'git status --short' } })
    say('检查完成。')
    return { stopReason: 'end_turn' }
  }
  if (promptText.includes('排队步骤')) {
    // A call as a real Harness reports it: announced, started, ended, each when the test says so.
    const stages = ['start', 'end', 'append', 'say']
    const stage = () => { try { return stages.indexOf(readFileSync(control + '-step', 'utf8').trim()) } catch { return -1 } }
    const until = async value => { while (stage() < stages.indexOf(value)) await wait(20) }
    tool({ toolCallId: 'queue_1', title: 'git status -sb', kind: 'execute', status: 'completed', rawInput: { command: 'git status -sb' } })
    tool({ toolCallId: 'queue_2', title: 'ls src', kind: 'execute', status: 'completed', rawInput: { command: 'ls src' } })
    tool({ toolCallId: 'queue_3', title: 'cat notes.txt', kind: 'execute', status: 'pending', rawInput: { command: 'cat notes.txt' } })
    await until('start')
    tool({ toolCallId: 'queue_3', status: 'in_progress' }, 'tool_call_update')
    await until('end')
    tool({ toolCallId: 'queue_3', status: 'completed', content: [text('notes')] }, 'tool_call_update')
    await until('append')
    tool({ toolCallId: 'queue_4', title: 'git diff --stat', kind: 'execute', status: 'completed', rawInput: { command: 'git diff --stat' } })
    await until('say')
    say('看完了。')
    return { stopReason: 'end_turn' }
  }
  if (promptText.includes('多段折叠步骤')) {
    think('先盘点仓库状态和插件目录。')
    tool({ toolCallId: 'burst_1', title: 'git status -sb', kind: 'execute', status: 'completed', rawInput: { command: 'git status -sb' } })
    tool({ toolCallId: 'burst_2', title: 'ls -la apps/web/src/styles', kind: 'execute', status: 'completed', rawInput: { command: 'ls -la apps/web/src/styles' } })
    tool({ toolCallId: 'burst_3', title: 'Read latch.catalog.json', kind: 'read', status: 'completed', locations: [{ path: cwd + '/latch.catalog.json' }] })
    tool({ toolCallId: 'burst_4', title: 'Read docs/DESIGN.md', kind: 'read', status: 'completed', locations: [{ path: cwd + '/docs/DESIGN.md' }] })
    tool({ toolCallId: 'burst_5', title: 'Read apps/web/src/components/Transcript.tsx', kind: 'read', status: 'completed', locations: [{ path: cwd + '/apps/web/src/components/Transcript.tsx' }] })
    think('核对折叠行和展开列表的样式。')
    tool({ toolCallId: 'burst_6', title: 'rg -n "reads-rows" apps/web/src', kind: 'execute', status: 'completed', rawInput: { command: 'rg -n "reads-rows" apps/web/src' } })
    tool({ toolCallId: 'burst_7', title: 'Read apps/web/src/styles/messages.css', kind: 'read', status: 'completed', locations: [{ path: cwd + '/apps/web/src/styles/messages.css' }] })
    tool({ toolCallId: 'burst_8', title: 'Read apps/web/src/styles/tool-card.css', kind: 'read', status: 'completed', locations: [{ path: cwd + '/apps/web/src/styles/tool-card.css' }] })
    tool({ toolCallId: 'burst_9', title: 'Read apps/web/src/components/MessageRow.tsx', kind: 'read', status: 'completed', locations: [{ path: cwd + '/apps/web/src/components/MessageRow.tsx' }] })
    think('确认单测和端到端测试里的对齐要求。')
    tool({ toolCallId: 'burst_10', title: 'Read apps/web/test/styles.test.ts', kind: 'read', status: 'completed', locations: [{ path: cwd + '/apps/web/test/styles.test.ts' }] })
    tool({ toolCallId: 'burst_11', title: 'Read e2e/transcript-rows.e2e.ts', kind: 'read', status: 'completed', locations: [{ path: cwd + '/e2e/transcript-rows.e2e.ts' }] })
    tool({ toolCallId: 'burst_12', title: 'git diff --stat', kind: 'execute', status: 'completed', rawInput: { command: 'git diff --stat' } })
    say('已检查完所有相关文件。' + Array.from({ length: 12 }, (_, index) => '\\n\\n第 ' + (index + 1) + ' 项检查结果已记录。').join(''))
    return { stopReason: 'end_turn' }
  }
  say('先看保存逻辑和现有的测试。')
  tool({ toolCallId: 'read_1', title: 'Read store.ts', kind: 'read', status: 'completed', locations: [{ path: cwd + '/src/settings/store.ts' }] })
  const longPath = cwd + '/${LONG}'
  mkdirSync(dirname(longPath), { recursive: true })
  writeFileSync(longPath, 'export const ok = true\\n')
  tool({ toolCallId: 'read_2', title: 'Read a long path', kind: 'read', status: 'completed', rawInput: { Path: longPath }, locations: [{ path: longPath }], content: [text('Showing binary file of type image/png')] })
  await wait(20)
  say('\\n\\n保存时把省略的密钥字段当成了空字符串。')
  const edited = '/latch-fixture/agent-notes/store.ts'
  tool({ toolCallId: 'edit_1', title: 'Edit store.ts', kind: 'edit', status: 'in_progress', locations: [{ path: edited }] })
  tool({ toolCallId: 'edit_1', status: 'completed', content: [{ type: 'diff', path: edited, oldText: 'a\\nb\\nc\\n', newText: 'a\\nB\\nC\\nfirst edit\\n' }] }, 'tool_call_update')
  tool({ toolCallId: 'edit_2', title: 'Edit store.ts', kind: 'edit', status: 'completed', content: [{ type: 'diff', path: edited, oldText: 'first edit\\n', newText: 'second edit\\n' }] })
  tool({ toolCallId: 'run_m', title: 'Write notes', kind: 'execute', status: 'completed', rawInput: { command: "/bin/zsh -lc 'cat <<EOF > notes.txt\\nfirst\\nEOF'", cwd }, content: [text('written')] })
  tool({ toolCallId: 'run_1', title: ${JSON.stringify(FAILING)}, kind: 'execute', status: 'in_progress', rawInput: { command: ${JSON.stringify(FAILING)} } })
  tool({ toolCallId: 'run_1', status: 'failed', content: [text(' ✓ keeps the key when the field is omitted\\n × clears the key when the field is an empty string\\n   AssertionError: expected kept to equal empty\\n\\n Test Files  1 failed (1)\\n      Tests  1 failed | 11 passed (12)')] }, 'tool_call_update')
  await wait(20)
  say('\\n\\n显式传空字符串时应该清空。补上这个分支，再跑一次。')
  tool({ toolCallId: 'run_2', title: ${JSON.stringify(RUNNING)}, kind: 'execute', status: 'in_progress', rawInput: { command: ${JSON.stringify(RUNNING)} } })
  const lines = []
  for (;;) {
    if (cancelled.has(sessionId)) return { stopReason: 'cancelled' }
    const may = allowed()
    if (may === 'done') break
    while (lines.length < Number(may)) {
      lines.push(' ✓ case ' + (lines.length + 1) + ' of the settings tests')
      tool({ toolCallId: 'run_2', status: 'in_progress', content: [text(lines.join('\\n'))] }, 'tool_call_update')
    }
    await wait(30)
  }
  tool({ toolCallId: 'run_2', status: 'completed', content: [text(lines.join('\\n') + '\\n\\n Tests  12 passed (12)')] }, 'tool_call_update')
  say('\\n\\n测试都通过了。')
  return { stopReason: 'end_turn' }
}
const rl = createInterface({ input: process.stdin })
rl.on('line', async line => {
  const message = JSON.parse(line)
  if (message.method === 'session/cancel') return void cancelled.add(message.params.sessionId)
  if (message.id === undefined || message.method === undefined) return
  const reply = result => send({ id: message.id, result })
  if (message.method === 'initialize')
    return reply({ protocolVersion: 1, agentCapabilities: { loadSession: false, promptCapabilities: {} }, authMethods: [], agentInfo: { name: 'Rows agent', version: '1.0.0' } })
  if (message.method === 'session/new') {
    const sessionId = 'rows-' + Math.random().toString(36).slice(2)
    cwds.set(sessionId, message.params.cwd)
    return reply({ sessionId })
  }
  if (message.method === 'session/prompt') {
    const promptText = Array.isArray(message.params.prompt) ? message.params.prompt.map(part => part?.text ?? '').join('') : ''
    return reply(await turn(message.params.sessionId, promptText))
  }
  send({ id: message.id, error: { code: -32601, message: 'Method not found' } })
})
rl.on('close', () => process.exit(0))
`

/**
 * Tool rows on the turn's rail and commands as blocks, at phone, tablet and desktop width in light and dark: what the
 * protocol carries (the command once, its duration, the output the tool reported, the call's own failed state) and
 * nothing it does not (no exit code); a block's output arriving does not move what the reader is looking at; subagent
 * rows sit on the same rail.
 */
describe('tool rows and command blocks', () => {
  let host: TestHost
  let owner: TestDevice
  let browser: Browser
  let scratch = ''
  let control = ''
  let commands = ''
  let folded = ''
  let subagents = ''
  let phone: Page
  let wide: Page

  const detail = (id: string) => owner.json<TaskDetail>(`tasks/${id}`)
  const allow = (lines: number | 'done') => writeFile(control, String(lines))
  const runningOutput = async (id: string) =>
    (await detail(id)).messages.find(message => message.id.endsWith('run_2'))?.tool?.output?.split('\n').length ?? 0
  async function poll(check: () => Promise<boolean>, what: string): Promise<void> {
    for (let tries = 0; !(await check()); tries++) {
      if (tries > 400) throw new Error(`timed out waiting for ${what}`)
      await new Promise(done => setTimeout(done, 50))
    }
  }

  beforeAll(async () => {
    scratch = await mkdtemp(join(tmpdir(), 'latch-rows-'))
    control = join(scratch, 'lines')
    await allow(2)
    const agent = join(scratch, 'rows-agent.mjs')
    await writeFile(agent, agentSource(control))
    host = await startTestHost({ hostName: '开发电脑' })
    owner = await host.enroll({ listener: 'unix' })
    await owner.confirmedJson('agents', {
      method: 'POST',
      body: { id: 'rows-agent', name: 'Rows Agent', command: process.execPath, args: [agent] },
    })
    await owner.confirmedJson('agents', {
      method: 'POST',
      body: { id: 'fake-agent', name: 'Fake Agent', command: process.execPath, args: [FAKE_ACP_AGENT] },
    })
    // Browsers connect before any external Harness runs: while one runs or waits, the Host confirms no new device.
    browser = await chromium.launch({ ...browserLaunchOptions(), ignoreDefaultArgs: ['--hide-scrollbars'] })
    await mkdir(OUTPUT, { recursive: true })
    phone = await enrolled(true)
    wide = await enrolled(false)
    commands = (
      await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: { harnessId: 'rows-agent', prompt: '修复设置页密钥丢失', requestId: randomUUID() },
      })
    ).sessionId
    await owner.json(`tasks/${commands}`, { method: 'PATCH', body: { title: '命令块的会话' } })
    await poll(async () => (await runningOutput(commands)) === 2, 'the first two lines')
    folded = (
      await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: { harnessId: 'rows-agent', prompt: '折叠步骤对齐', requestId: randomUUID() },
      })
    ).sessionId
    await owner.json(`tasks/${folded}`, { method: 'PATCH', body: { title: '折叠步骤的会话' } })
    await poll(async () => (await detail(folded)).summary.status === 'idle', 'the folded session to settle')
    const burst = (
      await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: { harnessId: 'rows-agent', prompt: '多段折叠步骤', requestId: randomUUID() },
      })
    ).sessionId
    await owner.json(`tasks/${burst}`, { method: 'PATCH', body: { title: '多段折叠步骤的会话' } })
    await poll(async () => (await detail(burst)).summary.status === 'idle', 'the multi-burst folded session to settle')
    subagents = (
      await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: {
          harnessId: 'fake-agent',
          prompt: 'echo ' + Array.from({ length: 36 }, (_, index) => `- 检查设置项 ${index + 1}`).join('\n'),
          requestId: randomUUID(),
        },
      })
    ).sessionId
    await owner.json(`tasks/${subagents}`, { method: 'PATCH', body: { title: '子 Agent 的会话' } })
    await poll(async () => (await detail(subagents)).summary.status === 'idle', 'the previous turn to settle')
    await owner.json(`tasks/${subagents}/prompt`, { method: 'POST', body: { prompt: 'delegate stop', requestId: randomUUID() } })
    await poll(async () => (await detail(subagents)).messages.some(message => message.subagent?.stoppable), 'a stoppable subagent')
    const team = (
      await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: { harnessId: 'fake-agent', prompt: 'delegate pair', requestId: randomUUID() },
      })
    ).sessionId
    await owner.json(`tasks/${team}`, { method: 'PATCH', body: { title: '几个子 Agent 的会话' } })
    await poll(async () => (await detail(team)).messages.filter(message => message.subagent).length === 3, 'three subagents')
  })
  afterAll(async () => {
    await allow('done').catch(() => {})
    await phone?.context().close()
    await wide?.context().close()
    await browser?.close()
    await host?.close()
    if (scratch) await rm(scratch, { recursive: true, force: true })
  })

  /** One connected page per kind of device: a touch phone, and a pointer device that is resized to tablet and desktop. */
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
    const name = touch ? '工具行 手机' : '工具行 电脑'
    await enrollBrowser(page, host, { name, dataScope: 'work' })
    await connected(page)
    // Both ask for the work scope only; the owner lets the computer read project files, as its switch does.
    if (!touch) {
      const device = (await owner.json<{ devices: Device[] }>('devices')).devices.find(item => item.name === name)
      expect(device?.dataScope).toBe('work')
      expect((await owner.confirmed(`devices/${device!.id}`, { method: 'PATCH', body: { dataScope: 'all' } })).status).toBe(200)
      await page.reload()
      await connected(page)
    }
    return page
  }
  async function open(
    width: number,
    height: number,
    theme: 'light' | 'dark',
    title: string,
    page = width < 768 ? phone : wide,
  ): Promise<Page> {
    await page.setViewportSize({ width, height })
    await page.emulateMedia({ colorScheme: theme })
    await page.reload()
    await connected(page)
    await page.keyboard.press('Meta+k')
    const palette = page.getByRole('dialog', { name: '命令面板', exact: true })
    await palette.getByRole('searchbox').fill(title)
    await palette.getByRole('option', { name: title, exact: true }).click()
    await page.locator('.transcript .turn').first().waitFor()
    return page
  }
  const block = (page: Page, command: string) => page.locator('.tool-card.is-command').filter({ hasText: command })
  async function openWorkSections(page: Page) {
    const summaries = page.locator('.steps-row > .process-row')
    await summaries.first().waitFor()
    for (const summary of await summaries.all()) await summary.click()
  }

  it('draws the rail, mono paths and command blocks from what the protocol carries, at every width', async () => {
    for (const [width, height] of [
      [390, 844],
      [768, 1024],
      [1440, 900],
    ] as const)
      for (const theme of ['light', 'dark'] as const) {
        const page = await open(width, height, theme, '命令块的会话')
        try {
          await openWorkSections(page)
          const running = block(page, RUNNING).filter({ hasNotText: '--reporter' })
          const failed = block(page, FAILING)
          await running.locator('.command-tail').getByText('case 2 of', { exact: false }).waitFor()
          // The command once, after the run glyph; the caret only on the one still running; no exit code anywhere.
          expect(await running.locator('.process-object').innerText()).toBe(RUNNING)
          expect(await running.locator('.kind-glyph[data-tint="run"]').count()).toBe(1)
          // The running command's heading aligns 24px past its glyph (matching its tail and every other work row).
          const runningRow = await running.locator('.kind-glyph').evaluate(element => element.getBoundingClientRect().left)
          const runningWords = await running.locator('.process-object').evaluate(element => element.getBoundingClientRect().left)
          const tailBox = await running.locator('.command-tail').evaluate(element => {
            const box = element.getBoundingClientRect()
            return box.left + Number.parseFloat(getComputedStyle(element).paddingLeft)
          })
          expect(runningWords - runningRow).toBeCloseTo(24, 0)
          expect(runningWords).toBeCloseTo(tailBox, 0)
          expect(await running.locator('.command-caret').count()).toBe(1)
          expect(await failed.locator('.command-caret').count()).toBe(0)
          expect(await page.locator('.transcript').innerText()).not.toMatch(/退出码|exit code/iu)
          const failureHeader = failed.getByRole('button', { name: /失败/u, expanded: false })
          expect(await failureHeader.isVisible()).toBe(true)
          const failureGlyph = failureHeader.locator('svg.process-failed')
          expect(await failureGlyph.isVisible()).toBe(true)
          expect(await failureHeader.getByText('失败', { exact: true }).isVisible()).toBe(true)
          expect(await failureHeader.locator('.process-chevron').evaluate(element => getComputedStyle(element).opacity)).toBe('1')
          // Paths: mono, the folder quieter than the name, written from the project; a long folder gives way, the name never.
          const store = page.locator('.tool-card[data-kind="read"]').filter({ hasText: 'store.ts' }).first()
          expect(await store.locator('.process-folder').innerText()).toBe('src/settings/')
          expect(await store.locator('.process-name').innerText()).toBe('store.ts')
          // Ordinary actions share the quiet path colour; failures and other states carry their own signal.
          const ink = (element: Element) => getComputedStyle(element).color
          const quietInk = await store.locator('.process-folder').evaluate(ink)
          expect(await store.locator('.kind-glyph').evaluate(ink)).toBe(quietInk)
          expect(await running.locator('.kind-glyph').evaluate(ink)).toBe(quietInk)
          expect(await failureGlyph.evaluate(ink)).not.toBe(quietInk)
          const long = page.locator('.tool-card').filter({ hasText: 'ToolRowLayout.tsx' })
          const name = long.locator('.process-name')
          expect(await name.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
          expect(await long.locator('.tool-card-header').evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
          const edit = page.locator('.tool-card[data-kind="edit"]').first()
          await edit.waitFor()
          // Line counts come from the diff bodies, which only a device that may read project files receives.
          if (width < 768) expect(await edit.locator('.process-stat').count()).toBe(0)
          else expect(await edit.locator('.process-stat').innerText()).toBe('+3 −2')
          await noHorizontalOverflow(page)
          await page.screenshot({ path: `${OUTPUT}/a-running--${width}--${theme}.png`, animations: 'disabled' })
          if (width < 768) {
            await edit.locator('.tool-card-header').click()
            expect(await edit.locator('.diff-view').count()).toBe(0)
            await open(width, height, theme, '命令块的会话', wide)
            await openWorkSections(wide)
          }
          // Opening a read row with a long path keeps the file chip, wrapped Path argument and output box inside the card.
          const wideLong = wide.locator('.tool-card').filter({ hasText: 'ToolRowLayout.tsx' })
          await wideLong.locator('.tool-card-header').click()
          const longBody = wideLong.locator('.tool-card-body')
          await longBody.locator('.tool-files .file-chip').waitFor()
          const bodyFit = await longBody.evaluate(body => {
            const box = body.getBoundingClientRect()
            const chip = body.querySelector<HTMLElement>('.tool-files .file-chip')!
            const chipName = chip.querySelector<HTMLElement>('.file-chip-name')!
            const output = body.querySelector<HTMLElement>('.tool-output-scroll')!
            const arg = body.querySelector<HTMLElement>('.argument-list dd pre')
            return {
              chipRight: chip.getBoundingClientRect().right <= box.right + 1,
              nameWhole: chipName.scrollWidth <= chipName.clientWidth + 1,
              nameInside: chipName.getBoundingClientRect().right <= chip.getBoundingClientRect().right + 1,
              outputRight: output.getBoundingClientRect().right <= box.right + 1,
              argRight: arg ? arg.getBoundingClientRect().right <= box.right + 1 : true,
            }
          })
          expect(bodyFit).toEqual({ chipRight: true, nameWhole: true, nameInside: true, outputRight: true, argRight: true })
          await noHorizontalOverflow(wide)
          if (theme === 'dark') await wide.screenshot({ path: `${OUTPUT}/read-long--${width}--${theme}.png`, animations: 'disabled' })
          await wideLong.locator('.tool-card-header').click()
          const edits = wide.locator('.tool-card[data-kind="edit"]')
          await edits.first().locator('.tool-card-header').click()
          const firstDiff = edits.first().locator('.diff-view')
          await firstDiff.locator('.diff-add', { hasText: 'first edit' }).waitFor()
          expect(await firstDiff.innerText()).not.toContain('second edit')
          await firstDiff.getByRole('button', { name: '查看完整改动', exact: true }).click()
          // The transcript stays compact while the right panel opens directly onto this edit's full diff.
          expect(await firstDiff.locator('.diff-compact').count()).toBe(1)
          const history = wide.getByRole('region', { name: '文件历史改动', exact: true })
          const firstEntry = history.getByRole('region', { name: '第 1 次修改', exact: true })
          const secondEntry = history.getByRole('region', { name: '第 2 次修改', exact: true })
          await firstEntry.locator('.diff-add', { hasText: 'first edit' }).waitFor()
          expect(await firstEntry.locator('.diff-path').getAttribute('title')).toBe('/latch-fixture/agent-notes/store.ts')
          expect(await secondEntry.locator('.diff-file-header').getAttribute('aria-expanded')).toBe('false')
          expect(await history.locator('.diff-add', { hasText: 'second edit' }).count()).toBe(0)
          expect(
            await firstEntry
              .locator('.diff-path-name')
              .evaluate(
                name =>
                  name.scrollWidth <= name.clientWidth + 1
                  && name.getBoundingClientRect().right <= name.parentElement!.getBoundingClientRect().right + 1,
              ),
          ).toBe(true)
          await noHorizontalOverflow(wide)
          await wide.screenshot({ path: `${OUTPUT}/edit--${width}--${theme}.png`, animations: 'disabled' })
          if (width < 768) await wide.getByRole('button', { name: '返回', exact: true }).click()
          else if (width < 1024) await wide.getByRole('button', { name: '侧边面板', exact: true }).click()
          await edits.nth(1).locator('.tool-card-header').click()
          await edits.nth(1).locator('.diff-remove', { hasText: 'first edit' }).waitFor()
          await edits.nth(1).locator('.diff-add', { hasText: 'second edit' }).waitFor()
          await edits.nth(1).getByRole('button', { name: '查看完整改动', exact: true }).click()
          await secondEntry.locator('.diff-add', { hasText: 'second edit' }).waitFor()
          expect(await firstEntry.locator('.diff-file-header').getAttribute('aria-expanded')).toBe('false')
        } catch (error) {
          await page.screenshot({ path: `${OUTPUT}/failed-${width}-${theme}.png` })
          throw error
        }
      }
  })

  it('keeps what the reader looks at in place while a command prints, and opens to the whole output on request', async () => {
    const page = await open(1440, 640, 'light', '命令块的会话')
    try {
      await page.locator('.steps-row > .process-row').last().click()
      const running = block(page, RUNNING).filter({ hasNotText: '--reporter' })
      await running.locator('.command-tail').getByText('case 2 of', { exact: false }).waitFor()
      // The reader scrolls up to the failed command; new lines below must not move it.
      const failed = block(page, FAILING)
      await page.locator('.transcript').hover()
      await page.mouse.wheel(0, -260)
      await expect.poll(() => page.locator('.jump-latest').count()).toBeGreaterThan(0)
      const before = await failed.evaluate(element => element.getBoundingClientRect().top)
      for (const lines of [3, 4, 6, 9]) {
        await allow(lines)
        await running.locator('.command-tail').getByText(`case ${lines} of`, { exact: false }).waitFor()
        expect(await failed.evaluate(element => element.getBoundingClientRect().top)).toBeCloseTo(before, 0)
      }
      // Folded, the block keeps only its last five lines.
      const tail = await running.locator('.command-tail').innerText()
      expect(tail).toContain('case 9 of')
      expect(tail).toContain('case 5 of')
      expect(tail).not.toContain('case 4 of')
      await running.locator('.tool-card-header').click()
      await running.locator('.tool-output').getByText('case 1 of', { exact: false }).waitFor()
      expect(await running.locator('.command-tail').count()).toBe(0)
      await page.screenshot({ path: `${OUTPUT}/opened-command--1440--light.png`, animations: 'disabled' })
    } catch (error) {
      await page.screenshot({ path: `${OUTPUT}/failed-reading.png` })
      throw error
    }
    await allow('done')
    await poll(async () => (await detail(commands)).summary.status === 'idle', 'the turn to settle')
    for (const [width, height, theme] of [
      [1440, 900, 'light'],
      [1440, 900, 'dark'],
      [390, 844, 'light'],
    ] as const) {
      const settled = await open(width, height, theme, '命令块的会话')
      await openWorkSections(settled)
      const done = block(settled, RUNNING).filter({ hasNotText: '--reporter' })
      // Settled, the command is one row: its output is under it only once it is opened.
      await done.waitFor()
      expect(await done.getAttribute('class')).not.toContain('is-block')
      expect(await done.locator('.command-tail').count()).toBe(0)
      expect(await done.locator('.command-caret').count()).toBe(0)
      await done.locator('.tool-card-header').click()
      await done.locator('.tool-output').getByText('12 passed (12)', { exact: false }).waitFor()
      // The open section uses its own inset rail. Details align with the command text on wide screens and the glyph
      // on phones. The command is shown without a field-name column.
      const left = (locator: ReturnType<Page['locator']>) => locator.evaluate(element => element.getBoundingClientRect().left)
      const answer = await left(settled.locator('.message-text').first())
      const row = await left(done.locator('.kind-glyph'))
      const words = await left(done.locator('.process-label'))
      const objectLeft = await left(done.locator('.process-object'))
      const evidence = await left(done.locator('.command-evidence'))
      expect(row - answer).toBeCloseTo(36, 0)
      expect(words - row).toBeCloseTo(24, 0)
      expect(objectLeft - row).toBeCloseTo(24, 0)
      expect(evidence - row).toBeCloseTo(width < 768 ? 0 : 24, 0)
      expect(await done.locator('.argument-list').count()).toBe(0)
      // The command is said once: the opened body repeats it only when the row had to cut it short.
      const cutShort = await done
        .locator('.tool-card-header .process-object')
        .evaluate(element => element.scrollWidth > element.clientWidth + 1)
      if (cutShort) expect(await done.locator('.command-line').innerText()).toBe(`$ ${RUNNING}`)
      else expect(await done.locator('.command-line').count()).toBe(0)
      // A command on several lines shows its first line, unwrapped, and how many more; it opens to the same evidence,
      // whole, never to a list of its arguments.
      const several = settled.locator('.tool-card').filter({ hasText: 'cat <<EOF > notes.txt' })
      expect(await several.locator('.process-more').innerText()).toBe('+2 行')
      await several.locator('.tool-card-header').click()
      expect(await several.locator('.command-line').innerText()).toBe('$ cat <<EOF > notes.txt\nfirst\nEOF')
      expect(await several.locator('.argument-list').count()).toBe(0)
      // An opened read and an opened edit, for the captures.
      await settled.locator('.tool-card[data-kind="read"]').first().locator('.tool-card-header').click()
      await settled.locator('.tool-card[data-kind="edit"]').first().locator('.tool-card-header').click()
      await noHorizontalOverflow(settled)
      await settled.screenshot({ path: `${OUTPUT}/settled--${width}--${theme}.png`, animations: 'disabled' })
    }
  })

  it('opens a running subagent from its name to a read-only conversation with its messages and tool history', async () => {
    for (const [width, height] of [
      [390, 844],
      [768, 1024],
      [1440, 900],
    ] as const)
      for (const theme of ['light', 'dark'] as const) {
        const page = await open(width, height, theme, '子 Agent 的会话')
        try {
          const row = page.locator('.subagent-row').first()
          await row.getByText('Test runner', { exact: true }).waitFor()
          await row.getByRole('button', { name: '停止子 Agent Test runner', exact: true }).waitFor()
          const name = row.locator('.subagent-toggle')
          await name.scrollIntoViewIfNeeded()
          const rowTop = () => name.evaluate(button => button.getBoundingClientRect().top)
          const before = await rowTop()
          expect(await page.locator('.transcript').evaluate(element => element.scrollHeight - element.clientHeight)).toBeGreaterThan(100)
          await name.click()
          const child = page.getByRole('region', { name: '子 Agent 对话', exact: true })
          await child.getByRole('heading', { name: 'Test runner', exact: true }).waitFor()
          await child.getByText('running the tests', { exact: true }).waitFor()
          expect(await child.getByRole('textbox').count()).toBe(0)
          const tools = child.locator('details.subagent-tool-history').first()
          if (!(await tools.evaluate(element => (element as HTMLDetailsElement).open))) await tools.locator('summary').click()
          await tools.getByText('pnpm test', { exact: false }).first().waitFor()
          const back = child.getByRole('button', { name: '返回', exact: true })
          await reachable(back)
          await noHorizontalOverflow(page, child)
          await page.screenshot({ path: `${OUTPUT}/b0-subagent--${width}--${theme}.png`, animations: 'disabled' })
          await back.click()
          await child.waitFor({ state: 'hidden' })
          await expect.poll(() => name.evaluate(element => element === document.activeElement)).toBe(true)
          await expect.poll(async () => Math.abs((await rowTop()) - before)).toBeLessThan(3)
        } catch (error) {
          await page.screenshot({ path: `${OUTPUT}/failed-${width}-${theme}.png` })
          throw error
        }
      }
  })

  it('gathers subagents started together into one block that counts their states and lists a row for each', async () => {
    for (const [width, height, theme] of [
      [1440, 900, 'dark'],
      [1440, 900, 'light'],
      [390, 844, 'dark'],
    ] as const) {
      const page = await open(width, height, theme, '几个子 Agent 的会话')
      try {
        const group = page.locator('.subagent-group')
        await group.getByText('3 个子 Agent', { exact: true }).waitFor()
        // Open while any of them works; the head counts each state once.
        expect(await group.locator('.subagent-group-head').getAttribute('aria-expanded')).toBe('true')
        expect(await group.locator('.subagent-group-states').innerText()).toMatch(/1 运行中[\s\S]*1 需要你[\s\S]*1 已完成/u)
        const rows = group.locator('.subagent-group-rows > .subagent-row')
        expect(await rows.count()).toBe(3)
        // A closed row says what it last said, in one line, and does not repeat that it is a subagent.
        await expect.poll(() => rows.first().locator('.subagent-last').innerText()).toBe('the parser accepts every fixture')
        expect(await rows.first().locator('.process-verb').isVisible()).toBe(false)
        await noHorizontalOverflow(page)
        await page.screenshot({ path: `${OUTPUT}/b1-subagent-group--${width}--${theme}.png`, animations: 'disabled' })
        if (width === 1440 && theme === 'dark') {
          // A 360px fine-pointer inspector with a 200px 6-control titlebar keeps a compact 1 / 3 pager on one line in the title row.
          await rows.first().locator('.subagent-toggle').click()
          const child = page.getByRole('region', { name: '子 Agent 对话', exact: true })
          await child.locator('.subagent-inspector-count').waitFor()
          const resize = (await page.locator('.inspector-resize').boundingBox())!
          await page.mouse.move(resize.x + resize.width / 2, resize.y + resize.height / 2)
          await page.mouse.down()
          await page.mouse.move(resize.x + 900, resize.y + resize.height / 2, { steps: 4 })
          await page.mouse.up()
          await expect.poll(async () => Math.round((await page.locator('.inspector-column').boundingBox())!.width)).toBe(360)
          await page.locator('.titlebar-views').evaluate(node => {
            ;(node as HTMLElement).style.minWidth = '200px'
          })
          await noHorizontalOverflow(page, child)
          const controls = (await page.locator('.titlebar-views').boundingBox())!
          const nav = (await child.locator('.subagent-inspector-nav').boundingBox())!
          const pager = (await child.locator('.subagent-inspector-pager').boundingBox())!
          const countLines = await child.locator('.subagent-inspector-count').evaluate(node => {
            const range = document.createRange()
            range.selectNodeContents(node)
            return new Set([...range.getClientRects()].map(rect => Math.round(rect.top))).size
          })
          expect(countLines).toBe(1)
          expect(await child.locator('.subagent-inspector-nav').getAttribute('data-stacked')).toBeNull()
          expect(nav.y).toBe(controls.y)
          expect(pager.x + pager.width).toBeLessThanOrEqual(controls.x)
          await page.screenshot({ path: `${OUTPUT}/b1-narrow-360--${width}--${theme}.png`, animations: 'disabled' })
          await page.locator('.titlebar-views').evaluate(node => {
            ;(node as HTMLElement).style.minWidth = ''
          })
          await page.locator('.inspector-resize').dblclick()
          await child.getByRole('button', { name: '返回', exact: true }).click()
          await child.waitFor({ state: 'hidden' })
        }
        await group.locator('.subagent-group-head').click()
        await expect.poll(() => rows.first().isVisible()).toBe(false)
      } catch (error) {
        await page.screenshot({ path: `${OUTPUT}/failed-group-${width}-${theme}.png` })
        throw error
      }
    }
  })

  it('mounts large subagent groups and tool histories in batches, newest first', async () => {
    const title = '分批查看子任务'
    const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { harnessId: 'rows-agent', prompt: title, requestId: randomUUID() },
    })
    await owner.json(`tasks/${sessionId}`, { method: 'PATCH', body: { title } })
    await poll(async () => (await detail(sessionId)).summary.status === 'idle', 'all subagents to finish')
    for (const [width, height] of [
      [390, 844],
      [768, 1024],
      [1440, 900],
    ] as const)
      for (const theme of ['light', 'dark'] as const) {
        const page = await open(width, height, theme, title)
        const group = page.locator('.subagent-group')
        const heading = group.getByRole('button', { name: /70 个子 Agent/u })
        await heading.waitFor()
        const rows = group.locator('.subagent-row')
        expect(await rows.count()).toBe(0)
        await heading.click()
        await expect.poll(() => rows.count()).toBe(24)
        const more = group.getByRole('button', { name: /查看更早的记录/u })
        await reachable(more)
        await more.click()
        await expect.poll(() => rows.count()).toBe(48)
        await more.click()
        await rows.first().getByText('检查员 1', { exact: true }).waitFor()
        expect(await rows.count()).toBe(70)
        await rows.last().locator('.subagent-toggle').click()
        const child = page.getByRole('region', { name: '子 Agent 对话', exact: true })
        await child.getByRole('heading', { name: '检查员 70', exact: true }).waitFor()
        const tools = child.locator('details.subagent-tool-history')
        await tools.locator('summary').click()
        const cards = tools.locator('.tool-card')
        await expect.poll(() => cards.count()).toBe(8)
        await cards.last().getByText('item-216.ts', { exact: false }).first().waitFor()
        const earlier = tools.getByRole('button', { name: /查看更早的记录/u })
        await reachable(earlier)
        await noHorizontalOverflow(page, child)
        await page.screenshot({ path: `${OUTPUT}/b2-long-subagent--${width}--${theme}.png`, animations: 'disabled' })
        await earlier.press('Enter')
        await expect.poll(() => cards.count()).toBe(32)
        expect(await earlier.evaluate(button => button === document.activeElement)).toBe(true)
        if (width === 1440 && theme === 'dark') {
          for (let i = 0; i < 8; i++) await earlier.click()
          await expect.poll(() => cards.count()).toBe(216)
          await cards.first().getByText('item-1.ts', { exact: false }).first().waitFor()
          // The wide inspector shares its top row with the window controls even deep in the tool history.
          const step = cards.nth(100)
          await step.evaluate(card => card.scrollIntoView({ block: 'start' }))
          await page.screenshot({ path: `${OUTPUT}/b2-scrolled-subagent--${width}--${theme}.png`, animations: 'disabled' })
          const controls = (await page.locator('.titlebar-views').boundingBox())!
          const nav = (await child.locator('.subagent-inspector-nav').boundingBox())!
          const pager = (await child.locator('.subagent-inspector-pager').boundingBox())!
          const count = child.locator('.subagent-inspector-count')
          const countLines = () =>
            count.evaluate(node => {
              const range = document.createRange()
              range.selectNodeContents(node)
              return new Set([...range.getClientRects()].map(rect => Math.round(rect.top))).size
            })
          const target = (await step.boundingBox())!
          expect(target.y).toBeGreaterThanOrEqual(controls.y + controls.height)
          expect(target.y + target.height).toBeLessThanOrEqual(height)
          expect(nav.y).toBe(controls.y)
          expect(pager.x + pager.width).toBeLessThanOrEqual(controls.x)
          expect(await countLines()).toBe(1)
          await reachable(child.getByRole('button', { name: '返回', exact: true }))
          await reachable(page.locator('.titlebar-views [data-notification-bell]'))

          // Narrow the inspector to its 360px minimum and widen the titlebar controls to match a full 6-control bar:
          // the sibling count stays single-line, and the pager stacks cleanly below the title row when it cannot fit beside them.
          const resize = (await page.locator('.inspector-resize').boundingBox())!
          await page.mouse.move(resize.x + resize.width / 2, resize.y + resize.height / 2)
          await page.mouse.down()
          await page.mouse.move(resize.x + 900, resize.y + resize.height / 2, { steps: 4 })
          await page.mouse.up()
          await expect.poll(async () => Math.round((await page.locator('.inspector-column').boundingBox())!.width)).toBe(360)
          await page.locator('.titlebar-views').evaluate(node => {
            ;(node as HTMLElement).style.minWidth = '200px'
          })
          await expect.poll(() => child.locator('.subagent-inspector-nav').getAttribute('data-stacked')).toBe('')
          expect(await countLines()).toBe(1)
          const narrowControls = (await page.locator('.titlebar-views').boundingBox())!
          const narrowNav = (await child.locator('.subagent-inspector-nav').boundingBox())!
          const narrowBack = (await child.getByRole('button', { name: '返回', exact: true }).boundingBox())!
          const narrowPager = (await child.locator('.subagent-inspector-pager').boundingBox())!
          expect(narrowNav.y).toBe(narrowControls.y)
          expect(narrowBack.x + narrowBack.width).toBeLessThanOrEqual(narrowControls.x)
          expect(narrowPager.y).toBeGreaterThanOrEqual(narrowControls.y + narrowControls.height)
          expect(narrowPager.x + narrowPager.width).toBeLessThanOrEqual(narrowNav.x + narrowNav.width + 1)
          await step.evaluate(card => card.scrollIntoView({ block: 'start' }))
          const stackedTarget = (await step.boundingBox())!
          expect(stackedTarget.y).toBeGreaterThanOrEqual(narrowNav.y + narrowNav.height)
          const bodyScroll = () => child.locator('.subagent-inspector-body').evaluate(node => node.scrollTop)
          const scrollBeforeHeaderCheck = await bodyScroll()
          await noHorizontalOverflow(page, child)
          await page.screenshot({ path: `${OUTPUT}/b2-narrow-subagent--${width}--${theme}.png`, animations: 'disabled' })
          await reachable(child.getByRole('button', { name: '返回', exact: true }))
          const prevButton = child.getByRole('button', { name: '上一个子 Agent', exact: true })
          await reachable(prevButton)
          await reachable(page.locator('.titlebar-views [data-notification-bell]'))
          // The nav bar sits outside the body scroller, so focusing/checking header buttons never jumps scrollTop.
          expect(await bodyScroll()).toBe(scrollBeforeHeaderCheck)
          // Crossing the inline <-> stacked threshold toggles a CSS layout attribute without remounting or losing focus.
          await prevButton.focus()
          await prevButton.evaluate(node => node.setAttribute('data-owned-pager-btn', 'yes'))
          await page.locator('.titlebar-views').evaluate(node => {
            ;(node as HTMLElement).style.minWidth = ''
          })
          await page.locator('.inspector-resize').dblclick()
          await expect.poll(() => child.locator('.subagent-inspector-nav').getAttribute('data-stacked')).toBeNull()
          expect(await prevButton.getAttribute('data-owned-pager-btn')).toBe('yes')
          expect(await prevButton.evaluate(node => node === document.activeElement)).toBe(true)
          expect(await countLines()).toBe(1)

          await tools.getByRole('button', { name: '收起更早的记录', exact: true }).click()
          await expect.poll(() => cards.count()).toBe(8)
        }
      }
  })

  it('preserves the focused step, disclosure and position through tool updates and turn settlement', async () => {
    const step = (value: string) => writeFile(`${control}-step`, value)
    await step('')
    const title = '排队步骤的会话'
    const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { harnessId: 'rows-agent', prompt: '排队步骤', requestId: randomUUID() },
    })
    await owner.json(`tasks/${sessionId}`, { method: 'PATCH', body: { title } })
    const state = async () => (await detail(sessionId)).messages.find(message => message.id.endsWith('queue_3'))?.state
    await poll(async () => (await state()) === 'queued', 'the announced call')
    const page = await open(1440, 900, 'light', title)
    try {
      const section = page.locator('.work-rows > .steps-row')
      const summary = section.locator('> .process-row')
      const row = section.locator('[data-message-id$="queue_3"]')
      const header = row.locator('.tool-card-header')
      const top = () => summary.evaluate(element => element.getBoundingClientRect().top)
      await expect.poll(() => summary.innerText()).toContain('cat notes.txt')
      expect(await row.isVisible()).toBe(false)
      expect(await section.count()).toBe(1)
      const before = await top()
      await summary.press('Enter')
      await header.waitFor()
      await header.focus()
      await header.evaluate(element => element.setAttribute('data-owned-node', 'queued-step'))
      const checkStep = async () => {
        expect(await row.count()).toBe(1)
        expect(await header.getAttribute('data-owned-node')).toBe('queued-step')
        expect(await header.evaluate(element => element === document.activeElement)).toBe(true)
        expect(await summary.getAttribute('aria-expanded')).toBe('true')
        expect(await top()).toBeCloseTo(before, 0)
      }
      await checkStep()

      await step('start')
      await expect.poll(() => row.getAttribute('class')).toContain('tool-running')
      expect(await summary.innerText()).toContain('cat notes.txt')
      await checkStep()

      await step('end')
      await expect.poll(() => summary.innerText()).toContain('运行 3 条命令')
      expect(await page.locator('.turn-reply > .thinking-line').count()).toBe(0)
      expect(await summary.locator('.ui-spinner').count()).toBe(1)
      await checkStep()

      await step('append')
      await expect.poll(() => summary.innerText()).toContain('运行 4 条命令')
      await section.locator('[data-message-id$="queue_4"]').waitFor()
      await checkStep()
      for (const [width, tallness, theme] of [
        [390, 844, 'dark'],
        [768, 1024, 'light'],
      ] as const) {
        await page.setViewportSize({ width, height: tallness })
        await page.emulateMedia({ colorScheme: theme })
        await noHorizontalOverflow(page)
        await page.screenshot({ path: `${OUTPUT}/c1-between-steps--${width}--${theme}.png`, animations: 'disabled' })
      }
      await page.setViewportSize({ width: 1440, height: 900 })
      await header.focus()
      await step('say')
      await page.getByText('看完了。', { exact: true }).waitFor()
      await checkStep()
      expect(await summary.locator('.ui-spinner').count()).toBe(0)
    } catch (error) {
      await page.screenshot({ path: `${OUTPUT}/failed-queued.png` })
      throw error
    } finally {
      await step('say')
      await poll(async () => (await detail(sessionId)).summary.status === 'idle', 'the queued-step session to settle')
    }
  })

  it('aligns every step in a folded work list whether a row has a verb or not', async () => {
    for (const [width, height, theme] of [
      [1440, 900, 'light'],
      [1440, 900, 'dark'],
      [768, 1024, 'light'],
      [390, 844, 'light'],
      [390, 844, 'dark'],
    ] as const) {
      const page = await open(width, height, theme, '折叠步骤的会话')
      try {
        const section = page.locator('.steps-row').first()
        await section.locator('> .process-row').click()
        const list = section.locator('.reads-rows')
        await list.getByText('Run manage_task', { exact: true }).waitFor()
        const left = (locator: ReturnType<Page['locator']>) => locator.evaluate(element => element.getBoundingClientRect().left)
        const otherRow = list.locator('.tool-card').filter({ hasText: 'Run manage_task' })
        const plainCmdRow = list.locator('.tool-card').filter({ hasText: 'git grep -n' })
        const readRow = list.locator('.tool-card[data-kind="read"]').filter({ hasText: 'store.ts' })
        const monoCmdRow = list.locator('.tool-card.is-command').filter({ hasText: 'git status --short' })
        const thoughtRow = list.locator('.thinking-toggle').first()

        // No row in the list renders an empty verb span.
        expect(await list.locator('.process-verb:empty').count()).toBe(0)

        const glyphLeft = await left(readRow.locator('.kind-glyph'))
        for (const row of [otherRow, plainCmdRow, monoCmdRow]) {
          expect(await left(row.locator('.kind-glyph'))).toBeCloseTo(glyphLeft, 0)
        }
        const expectedTextLeft = glyphLeft + 24
        expect(await left(otherRow.locator('.process-object'))).toBeCloseTo(expectedTextLeft, 0)
        expect(await left(plainCmdRow.locator('.process-object'))).toBeCloseTo(expectedTextLeft, 0)
        expect(await left(readRow.locator('.process-verb'))).toBeCloseTo(expectedTextLeft, 0)
        expect(await left(monoCmdRow.locator('.process-object'))).toBeCloseTo(expectedTextLeft, 0)
        expect(await left(thoughtRow.locator('.thinking-label'))).toBeCloseTo(expectedTextLeft, 0)
        await noHorizontalOverflow(page)
        await page.screenshot({ path: `${OUTPUT}/folded-align--${width}--${theme}.png`, animations: 'disabled' })
      } catch (error) {
        await page.screenshot({ path: `${OUTPUT}/failed-folded-${width}-${theme}.png` })
        throw error
      }
    }
    // A longer multi-burst list keeps even row gaps across the 显示其余 N 步 disclosure and adds breathing room before later thoughts.
    for (const [width, height, theme] of [
      [1440, 900, 'dark'],
      [1440, 900, 'light'],
      [390, 844, 'dark'],
    ] as const) {
      const page = await open(width, height, theme, '多段折叠步骤的会话')
      try {
        const section = page.locator('.steps-row').first()
        await section.locator('> .process-row').click()
        const list = section.locator('.reads-rows')
        const more = list.locator('.steps-rest')
        await more.waitFor()
        await page.screenshot({ path: `${OUTPUT}/folded-burst-capped--${width}--${theme}.png`, animations: 'disabled' })
        await more.evaluate(button => button.scrollIntoView({ block: 'center' }))
        await more.focus()
        // Read above the end: opening and closing the extra steps should leave the reader at this control.
        await more.hover()
        const scrollTop = () => page.locator('.transcript').evaluate(element => element.scrollTop)
        const beforeWheel = await scrollTop()
        await page.mouse.wheel(0, -48)
        await page.locator('.jump-latest').waitFor()
        await expect.poll(scrollTop).toBeLessThan(beforeWheel)
        const top = () => more.evaluate(button => button.getBoundingClientRect().top)
        const before = await top()
        await more.press('Space')
        await list.getByText('git diff --stat', { exact: true }).waitFor()
        expect(await more.getAttribute('aria-expanded')).toBe('true')
        expect(await more.evaluate(button => button === document.activeElement)).toBe(true)
        expect(await top()).toBeCloseTo(before, 0)
        const rects = await list.evaluate(root => {
          const items = [
            ...root.querySelectorAll<HTMLElement>(
              ':scope > :not(.steps-rest, .steps-rest-body), .steps-rest-body > .ui-collapse-inner > *',
            ),
          ]
          return items.map(item => ({
            kind: item.classList.contains('thinking') ? 'thinking' : 'tool',
            top: item.getBoundingClientRect().top,
            bottom: item.getBoundingClientRect().bottom,
            height: item.getBoundingClientRect().height,
          }))
        })
        // 3 thoughts + 12 tool rows; the rest button stays at the boundary. Row gaps within each list still match.
        expect(rects).toHaveLength(15)
        const stepGap = rects[2]!.top - rects[1]!.bottom
        const restGap = rects[14]!.top - rects[13]!.bottom
        const phaseGap = rects[6]!.top - rects[5]!.bottom
        expect(restGap).toBeCloseTo(stepGap, 0)
        expect(phaseGap).toBeGreaterThan(stepGap)
        await noHorizontalOverflow(page)
        await page.screenshot({ path: `${OUTPUT}/folded-burst-all--${width}--${theme}.png`, animations: 'disabled' })
        await more.press('Enter')
        expect(await more.getAttribute('aria-expanded')).toBe('false')
        expect(await more.evaluate(button => button === document.activeElement)).toBe(true)
        expect(await top()).toBeCloseTo(before, 0)
      } catch (error) {
        await page.screenshot({ path: `${OUTPUT}/failed-burst-${width}-${theme}.png` })
        throw error
      }
    }
  })

  it('keeps the transcript horizontally steady and aligned with the composer when expanding crosses the scroll threshold', async () => {
    for (const [width, height] of [
      [1440, 560],
      [1024, 560],
    ] as const) {
      const page = await open(width, height, 'dark', '折叠步骤的会话')
      const inspector = page.getByRole('button', { name: '侧边面板', exact: true })
      if ((await inspector.getAttribute('aria-pressed')) === 'true') await inspector.click()
      const section = page.locator('.steps-row').first()
      const toggle = section.locator('> .process-row')
      await toggle.waitFor()
      const measure = () =>
        page.evaluate(() => {
          const transcript = document.querySelector<HTMLElement>('.transcript')!
          const bubble = document.querySelector<HTMLElement>('.user-bubble')!
          const summary = document.querySelector<HTMLElement>('.steps-row > .process-row')!
          const composer = document.querySelector<HTMLElement>('.composer')!
          return {
            overflows: transcript.scrollHeight > transcript.clientHeight,
            bubbleLeft: bubble.getBoundingClientRect().left,
            bubbleRight: bubble.getBoundingClientRect().right,
            summaryLeft: summary.getBoundingClientRect().left,
            composerLeft: composer.getBoundingClientRect().left,
            composerRight: composer.getBoundingClientRect().right,
          }
        })

      await expect.poll(async () => (await measure()).overflows).toBe(false)
      const before = await measure()
      expect(before.bubbleRight).toBeCloseTo(before.composerRight, 1)

      await toggle.click()
      await section.locator('.reads-rows').getByText('Run manage_task', { exact: true }).waitFor()
      await expect.poll(async () => (await measure()).overflows).toBe(true)
      const expanded = await measure()
      expect(expanded.bubbleLeft).toBeCloseTo(before.bubbleLeft, 1)
      expect(expanded.bubbleRight).toBeCloseTo(before.bubbleRight, 1)
      expect(expanded.summaryLeft).toBeCloseTo(before.summaryLeft, 1)
      expect(expanded.bubbleRight).toBeCloseTo(expanded.composerRight, 1)

      await toggle.click()
      await expect.poll(async () => (await measure()).overflows).toBe(false)
      const collapsed = await measure()
      expect(collapsed.bubbleLeft).toBeCloseTo(before.bubbleLeft, 1)
      expect(collapsed.summaryLeft).toBeCloseTo(before.summaryLeft, 1)
    }
  })
})

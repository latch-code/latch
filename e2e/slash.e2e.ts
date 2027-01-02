import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'
import { chromium, webkit } from '@playwright/test'
import { describe, expect, it } from 'vitest'
import { AGENT_PRESETS, type TaskDetail } from '@latch-code/protocol'
import { FAKE_ACP_AGENT } from '@latch-code/testkit'
import { browserLaunchOptions, enrollBrowser } from './helpers/browser.ts'
import { startTestHost } from './helpers/host.ts'
import { noHorizontalOverflow, permissionControl } from './helpers/layout.ts'
import { promptSelection, promptValue } from './helpers/prompt.ts'
import { homeInput } from './helpers/workbench.ts'

const claude = process.env.LATCH_CLAUDE_DIRECT_BINARY

describe('slash suggestions in the real composer', () => {
  for (const engine of ['chromium', 'webkit'] as const)
    it(`keeps all commands reachable and input focus on ${engine}`, async () => {
      const host = await startTestHost()
      const browser = await (engine === 'webkit' ? webkit.launch() : chromium.launch(browserLaunchOptions()))
      try {
        const owner = await host.enroll({ listener: 'unix' })
        const mcpCommand = '/mcp:files:review'
        const commands = Array.from({ length: 200 }, (_, index) => ({
          name: index === 198 ? mcpCommand.slice(1) : `command-${String(index).padStart(3, '0')}`,
          description: `检查步骤 ${index}`,
          ...(index === 197 ? { input: { hint: '文件或目录' } } : {}),
        }))
        const saved = await owner.confirmed('agents', {
          method: 'POST',
          body: {
            id: 'slash-test',
            name: '菜单 Agent',
            command: process.execPath,
            args: [FAKE_ACP_AGENT],
            env: { FAKE_ACP_SETUP_COMMANDS: '1', FAKE_ACP_COMMANDS: JSON.stringify(commands), FAKE_ACP_CONFIG: 'options' },
          },
        })
        expect(saved.status).toBe(201)
        const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
          method: 'POST',
          body: {
            prompt: 'hello',
            requestId: randomUUID(),
            harnessId: 'slash-test',
            mode: 'agent',
            workspaceId: 'default',
          },
        })
        await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status).toBe('idle')
        await owner.json('prompts/review-template', {
          method: 'PUT',
          body: {
            id: 'review-template',
            name: '代码审查',
            content: '检查 $ARGUMENTS 的正确性',
            scope: { kind: 'all' },
          },
        })
        await mkdir('test-results/slash', { recursive: true })
        for (const width of [1440, 768, 390])
          for (const theme of ['light', 'dark'] as const) {
            const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: theme, reducedMotion: 'reduce' })
            const page = await context.newPage()
            try {
              await enrollBrowser(page, host, { name: `菜单 ${engine} ${width} ${theme}` })
              const drawer = page.getByRole('button', { name: '打开会话列表', exact: true })
              if (await drawer.isVisible()) await drawer.click()
              if (!(await page.locator(`[data-task-id="${sessionId}"]:visible`).count())) {
                await page.getByRole('button', { name: '搜索', exact: true }).click()
                const palette = page.getByRole('dialog', { name: '命令面板', exact: true })
                const title = (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.title
                await palette.getByRole('searchbox').fill(title)
                await palette.getByRole('option', { name: title, exact: true }).first().click()
              } else await page.locator(`[data-task-id="${sessionId}"]:visible`).first().click()
              await page.getByText('echo: hello', { exact: true }).waitFor()
              const input = page.getByRole('textbox', { name: '继续对话', exact: true })
              await input.fill('/')
              const list = page.getByRole('listbox', { name: '命令与提示模板', exact: true })
              await list.waitFor()
              expect(await list.getByRole('option', { selected: true }).count()).toBe(0)
              // `/` is this Harness's own: none of Latch's actions is listed.
              expect(await list.getByRole('group', { name: 'Latch', exact: true }).count()).toBe(0)
              const harness = list.getByRole('group', { name: '菜单 Agent', exact: true })
              const reportedPrompt = { name: /mcp:files:review/u }
              expect(await harness.getByRole('option').count()).toBe(commands.length)
              expect(await harness.getByRole('option', reportedPrompt).count()).toBe(1)
              expect(await list.getByRole('option', reportedPrompt).count()).toBe(1)
              await page.screenshot({ path: `test-results/slash/menu-${engine}-${width}-${theme}.png`, animations: 'disabled' })
              const card = await input.locator('xpath=ancestor::form').boundingBox()
              const popup = await page.locator('.ui-suggest:popover-open').boundingBox()
              // Above the card; a phone docks it on the card as a sheet.
              expect(popup!.y + popup!.height).toBeLessThanOrEqual(card!.y - (width < 768 ? -1 : 5))
              const before = (await owner.json<TaskDetail>(`tasks/${sessionId}`)).messages.length
              const filters = page.getByRole('group', { name: '建议分类', exact: true })
              const filter = (name: string) => filters.getByRole('button', { name, exact: true })
              await filter('模板').click()
              expect(await input.evaluate(element => element === document.activeElement)).toBe(true)
              expect(await list.getByRole('option').count()).toBe(1)
              await list.getByRole('option', { name: /代码审查/u }).waitFor()
              await input.pressSequentially('command-000')
              await list.getByText('这个分类下没有匹配项').waitFor()
              await input.press('Enter')
              expect(await promptValue(input)).toBe('/command-000')
              expect((await owner.json<TaskDetail>(`tasks/${sessionId}`)).messages).toHaveLength(before)
              await input.press('Control+Shift+2')
              await expect.poll(() => filter('命令').getAttribute('aria-pressed')).toBe('true')
              await list.getByRole('option', { name: /command-000/u, selected: true }).waitFor()
              await input.press('Escape')
              await input.fill('')
              await input.fill('/')
              await expect.poll(() => filter('全部').getAttribute('aria-pressed')).toBe('true')
              expect(await list.getByRole('option', { selected: true }).count()).toBe(0)
              await input.press('ArrowDown')
              await input.press('Tab')
              expect(await promptValue(input)).toBe('/command-000 ')
              expect(await input.evaluate(element => element === document.activeElement)).toBe(true)
              expect((await owner.json<TaskDetail>(`tasks/${sessionId}`)).messages).toHaveLength(before)
              await input.fill('／command-199')
              await list.getByRole('option').first().click()
              expect(await promptValue(input)).toBe('/command-199 ')
              expect((await owner.json<TaskDetail>(`tasks/${sessionId}`)).messages).toHaveLength(before)
              await input.fill('/command-197')
              await input.press('Tab')
              expect(await page.locator('.composer-command-hint').innerText()).toBe('文件或目录')
              await page.screenshot({ path: `test-results/slash/parameter-${engine}-${width}-${theme}.png`, animations: 'disabled' })
              await input.press('Backspace')
              expect(await promptValue(input)).toBe('')
              await input.pressSequentially('/command-19')
              await list.getByRole('option').filter({ hasText: '/command-197' }).waitFor()
              await input.pressSequentially('7')
              await input.press('Tab')
              expect(await promptValue(input)).toBe('/command-197 ')
              await input.press('ArrowLeft')
              expect((await promptSelection(input)).head).toBe('/command-197'.length)
              await input.locator('.prompt-chip[data-kind="command"]').waitFor()
              expect(await list.isVisible()).toBe(false)
              expect((await owner.json<TaskDetail>(`tasks/${sessionId}`)).messages).toHaveLength(before)
              await input.press('Backspace')
              expect(await promptValue(input)).toBe('')
              // A phone's input is one line of ＋, the input and send: there is no 插入命令 button, the key opens the list.
              if (width === 390) {
                expect(await page.getByRole('button', { name: '插入命令', exact: true }).count()).toBe(0)
                await input.pressSequentially('/')
                await list.waitFor()
                await input.press('Backspace')
              }
              await input.fill('/dmsc')
              await list.getByRole('option').first().waitFor()
              expect(await list.getByRole('option').count()).toBe(1)
              await input.press('Tab')
              expect(await promptValue(input)).toBe('检查 $ARGUMENTS 的正确性')
              const selected = await promptSelection(input)
              expect((await promptValue(input)).slice(selected.from, selected.to)).toBe('$ARGUMENTS')
              await input.fill(mcpCommand)
              await list.getByRole('option', reportedPrompt).waitFor()
              await input.press('Tab')
              expect(await promptValue(input)).toBe(`${mcpCommand} `)
              expect((await owner.json<TaskDetail>(`tasks/${sessionId}`)).messages).toHaveLength(before)
              await input.fill('')
              await input.fill(mcpCommand)
              await list.getByRole('option', reportedPrompt).waitFor()
              const sentBefore = (await owner.json<TaskDetail>(`tasks/${sessionId}`)).messages.filter(
                message => message.role === 'user' && message.text === mcpCommand,
              ).length
              await input.press('Enter')
              await expect
                .poll(
                  async () =>
                    (await owner.json<TaskDetail>(`tasks/${sessionId}`)).messages.filter(
                      message => message.role === 'user' && message.text === mcpCommand,
                    ).length,
                )
                .toBe(sentBefore + 1)
              await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status).toBe('idle')
              const sent = await owner.json<TaskDetail>(`tasks/${sessionId}`)
              expect(sent.messages.findLast(message => message.role === 'assistant')?.text).toBe(`echo: ${mcpCommand}`)
              await input.fill('/command')
              await list.waitFor()
              expect(await input.evaluate(element => element === document.activeElement)).toBe(true)
              await noHorizontalOverflow(page)
              await page.screenshot({ path: `test-results/slash/${engine}-${width}-${theme}.png`, animations: 'disabled' })
              await input.press('Escape')
              await list.waitFor({ state: 'hidden' })
              expect(await promptValue(input)).toBe('/command')
              await input.fill('')
              await input.fill('/command')
              await list.waitFor()
              await input.press('Escape')
              await list.waitFor({ state: 'hidden' })
              // After other words the same commands are listed. This Harness reads one only as the first word, so
              // chosen it goes there, the words follow it and nothing is sent.
              const held = (await owner.json<TaskDetail>(`tasks/${sessionId}`)).messages.length
              await input.fill('检查登录页 /command-000')
              await list.getByRole('option', { name: /command-000/u, selected: true }).waitFor()
              await noHorizontalOverflow(page)
              await page.screenshot({ path: `test-results/slash/after-words-${engine}-${width}-${theme}.png`, animations: 'disabled' })
              await input.press('Enter')
              expect(await promptValue(input)).toBe('/command-000 检查登录页 ')
              expect((await promptSelection(input)).head).toBe('/command-000 检查登录页 '.length)
              await input.locator('.prompt-chip[data-kind="command"]').waitFor()
              expect((await owner.json<TaskDetail>(`tasks/${sessionId}`)).messages).toHaveLength(held)
              await input.fill('')
              if (width === 390) {
                expect(await input.evaluate(element => element === document.activeElement)).toBe(true)
                // The permission beside the Harness: inside the line, and its sheet holds the modes.
                const line = page.locator('main.workspace:not([inert]) .composer-toolbar')
                const permission = permissionControl(line)
                await permission.waitFor()
                const rail = (await line.boundingBox())!
                const chip = (await permission.boundingBox())!
                expect(chip.x).toBeGreaterThanOrEqual(rail.x - 1)
                expect(chip.x + chip.width).toBeLessThanOrEqual(rail.x + rail.width + 1)
                await permission.press('Enter')
                const sheet = page.getByRole('dialog', { name: '权限', exact: true })
                await sheet.locator('.permission-panel').getByRole('radio').first().waitFor()
                await page.screenshot({ path: `test-results/slash/permission-${engine}-${width}-${theme}.png`, animations: 'disabled' })
              }
              if (width === 1440) {
                // A path after other words is no choice, though the template is found letter by letter: Enter sends it.
                await input.fill('cd /tmp')
                await list.getByRole('option', { name: /代码审查/u }).waitFor()
                expect(await list.getByRole('option', { selected: true }).count()).toBe(0)
                await input.press('Enter')
                await page.getByText('echo: cd /tmp', { exact: true }).waitFor()
                await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status).toBe('idle')
                // A name Latch uses for its built-in Harness goes to this one as typed, and opens nothing here.
                const typed = `/model ${theme}`
                await input.fill(typed)
                await input.press('Control+Enter')
                await page.getByText(`echo: ${typed}`, { exact: true }).waitFor()
                expect(await page.getByRole('searchbox', { name: '搜索模型', exact: true }).count()).toBe(0)
                await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status).toBe('idle')
                if (theme === 'light') {
                  const draft = 'A draft should keep its words and resize with the available width. '.repeat(4)
                  await input.fill(draft)
                  const initial = (await input.boundingBox())!.height
                  await page.setViewportSize({ width: 390, height: 900 })
                  await expect.poll(async () => (await input.boundingBox())!.height).toBeGreaterThan(initial)
                  const narrow = (await input.boundingBox())!.height
                  expect(await promptValue(input)).toBe(draft)
                  await noHorizontalOverflow(page)
                  await page.setViewportSize({ width: 1440, height: 900 })
                  await expect.poll(async () => Math.abs((await input.boundingBox())!.height - initial)).toBeLessThanOrEqual(1)
                  expect(await promptValue(input)).toBe(draft)
                  await writeFile(
                    `test-results/slash/resize-${engine}.json`,
                    JSON.stringify({ initial, narrow, restored: (await input.boundingBox())!.height, draftPreserved: true }) + '\n',
                  )
                }
              }
            } catch (error) {
              await page.screenshot({ path: `test-results/slash/failure-${engine}-${width}-${theme}.png` }).catch(() => {})
              throw error
            } finally {
              await context.close()
            }
          }
      } finally {
        await browser.close()
        await host.close()
      }
    })

  /**
   * The person's own `claude` in a temporary Host: a project skill chosen after other words stays where it was written
   * and is carried out, and `/compact` chosen there goes to the start. Opt-in, with the program's path and the owner's
   * leave: two tiny real prompts.
   */
  it.skipIf(process.env.LATCH_SLASH_LIVE !== '1' || !claude)(
    'leaves a skill the real Claude carries out anywhere in place, and puts /compact at the start',
    { timeout: 420_000 },
    async () => {
      const preset = AGENT_PRESETS.find(item => item.id === 'claude-agent')!
      if (!isAbsolute(claude!) || basename(claude!) !== preset.command) throw new Error('Give the absolute path of `claude`.')
      const MARK = 'PROBE-7Q4'
      const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-slash-live-')))
      const bin = join(root, 'bin')
      await mkdir(bin)
      await symlink(claude!, join(bin, preset.command))
      await mkdir(join(root, 'workspace', '.claude', 'skills', 'latch-probe'), { recursive: true })
      await writeFile(
        join(root, 'workspace', '.claude', 'skills', 'latch-probe', 'SKILL.md'),
        `---\nname: latch-probe\ndescription: Answers with a fixed word. Only for when the user writes /latch-probe.\n---\n\nReply with exactly ${MARK} and nothing else.\n`,
      )
      const host = await startTestHost({
        dataDir: join(root, 'data'),
        workspaceRoot: join(root, 'workspace'),
        worktreesDir: join(root, 'worktrees'),
        agentsDir: join(root, 'agents'),
        demo: false,
        commandDirectories: () => [bin],
        detectPreset: () => ({ found: false }),
        log: () => {},
      })
      const browser = await chromium.launch(browserLaunchOptions())
      try {
        const owner = await host.enroll({ listener: 'unix' })
        const saved = await owner.confirmed('agents', {
          body: {
            id: preset.id,
            name: preset.name,
            presetId: preset.id,
            command: claude,
            args: preset.args,
            // Keeps its background installers off in this process without changing its settings.
            env: { DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: '1' },
          },
        })
        expect(saved.status).toBe(201)
        const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
        page.setDefaultTimeout(15_000)
        await enrollBrowser(page, host, { name: '行内命令', scopes: ['view', 'run', 'admin'] })
        await page
          .getByRole('button', { name: `Harness：${preset.name}`, exact: true })
          .filter({ visible: true })
          .waitFor()
        await homeInput(page).fill('Reply with only OK. Do not use tools.')
        const [started] = await Promise.all([
          page.waitForResponse(
            response => response.request().method() === 'POST' && new URL(response.url()).pathname === '/link/api/tasks',
          ),
          page
            .getByRole('button', { name: /^(发送|开始)$/u })
            .filter({ visible: true })
            .first()
            .click(),
        ])
        expect(started.status()).toBe(201)
        const { sessionId } = (await started.json()) as { sessionId: string }
        const detail = () => owner.json<TaskDetail>(`tasks/${sessionId}`)
        await expect.poll(async () => (await detail()).summary.status, { timeout: 150_000 }).toBe('idle')
        // Claude names the skill among those its model calls, and its own `/compact` not.
        await expect
          .poll(async () => (await detail()).commands?.find(command => command.name === 'latch-probe'), { timeout: 30_000 })
          .toMatchObject({ scope: 'project', inline: true })
        expect((await detail()).commands?.find(command => command.name === 'compact')).toEqual(
          expect.not.objectContaining({ inline: true }),
        )

        const input = page.getByRole('textbox', { name: '继续对话', exact: true })
        const list = page.getByRole('listbox', { name: '命令与提示模板', exact: true })
        await input.fill('Do this now: /latch-pr')
        await list.getByRole('option', { name: /latch-probe/u, selected: true }).waitFor()
        await input.press('Enter')
        expect(await promptValue(input)).toBe('Do this now: /latch-probe ')
        await input.locator('.prompt-chip[data-kind="command"]').waitFor()
        await mkdir('test-results/slash', { recursive: true })
        await page.screenshot({ path: 'test-results/slash/live-inline.png', animations: 'disabled' })
        await input.press('Enter')
        // The skill's own call may ask first: it is the one call this test allows.
        await expect
          .poll(
            async () => {
              const allow = page.getByRole('button', { name: '允许', exact: true }).filter({ visible: true })
              if (await allow.count())
                await allow
                  .first()
                  .click({ timeout: 2_000 })
                  .catch(() => {})
              return (await detail()).messages.findLast(message => message.role === 'assistant')?.text ?? ''
            },
            { timeout: 180_000, interval: 1_000 },
          )
          .toContain(MARK)
        await expect.poll(async () => (await detail()).summary.status, { timeout: 60_000 }).toBe('idle')
        expect((await detail()).messages.findLast(message => message.role === 'user')?.text).toBe('Do this now: /latch-probe')

        const sent = (await detail()).messages.length
        await input.fill('Keep the decisions /compac')
        await list.getByRole('option', { name: /\/compact/u, selected: true }).waitFor()
        await input.press('Enter')
        expect(await promptValue(input)).toBe('/compact Keep the decisions ')
        await page.screenshot({ path: 'test-results/slash/live-head.png', animations: 'disabled' })
        expect((await detail()).messages).toHaveLength(sent)
      } finally {
        await browser.close()
        await host.host.close().catch(() => {})
        await host.close()
        await rm(root, { recursive: true, force: true })
      }
    },
  )

  it('runs Latch’s own actions in a session of the built-in Harness without sending them', async () => {
    const host = await startTestHost()
    const browser = await chromium.launch(browserLaunchOptions())
    try {
      const owner = await host.enroll({ listener: 'unix' })
      const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: { prompt: '内置会话', requestId: randomUUID() },
      })
      const detail = () => owner.json<TaskDetail>(`tasks/${sessionId}`)
      await expect.poll(async () => (await detail()).summary.status).toBe('idle')
      const before = (await detail()).messages.length
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
      const page = await context.newPage()
      page.setDefaultTimeout(15_000)
      let starts = 0
      page.on('request', request => {
        if (request.method() === 'POST' && new URL(request.url()).pathname === '/link/api/tasks') starts++
      })
      await enrollBrowser(page, host, { name: '内置动作' })
      const row = page.locator(`[data-task-id="${sessionId}"]:visible`).first()
      await row.click()
      const input = page.getByRole('textbox', { name: '继续对话', exact: true })
      const next = page.getByRole('textbox', { name: '新会话消息', exact: true })
      await input.fill('/')
      const actions = page
        .getByRole('listbox', { name: '命令与提示模板', exact: true })
        .getByRole('group', { name: 'Latch', exact: true })
        .getByRole('option')
      await expect
        .poll(async () => (await actions.locator('.ui-suggest-label').allTextContents()).toSorted())
        .toEqual(
          ['/clear', '/btw', '/fork', '/new', '/model', '/think', '/permissions', '/changes', '/context', '/team', '/review'].toSorted(),
        )
      const disabled = await actions.evaluateAll(rows => rows.map(option => option.getAttribute('aria-disabled') === 'true'))
      expect(disabled).toEqual(disabled.toSorted((a, b) => Number(a) - Number(b)))
      await input.fill('/model demo')
      await input.press('Control+Enter')
      const search = page.getByRole('searchbox', { name: '搜索模型', exact: true })
      await search.waitFor()
      expect(await search.inputValue()).toBe('demo')
      await page.keyboard.press('Escape')
      // After other words an action runs from the list too; what was written is no model filter and stays in the input.
      await input.fill('接着优化 /mod')
      // A search is one list without its groups.
      await page
        .getByRole('listbox', { name: '命令与提示模板', exact: true })
        .getByRole('option', { name: /\/model/u, selected: true })
        .waitFor()
      await input.press('Enter')
      await search.waitFor()
      expect(await search.inputValue()).toBe('')
      await page.keyboard.press('Escape')
      await expect.poll(() => promptValue(input)).toBe('接着优化')
      // An action that takes no words leaves those behind it in the input: they are the next message.
      await input.fill('/clear 下一条消息')
      await input.press('Control+Enter')
      await page.getByRole('button', { name: '保留上下文', exact: true }).click()
      await expect.poll(() => promptValue(input)).toBe('下一条消息')
      await input.fill('/new 新会话首句')
      await input.press('Control+Enter')
      await expect.poll(() => promptValue(next)).toBe('新会话首句')
      await row.click()
      expect(await promptValue(input)).toBe('')
      await input.fill('/fork 从这一轮接着检查')
      await expect
        .poll(() => input.locator('xpath=ancestor::form').getByRole('button', { name: '运行动作', exact: true }).isEnabled())
        .toBe(true)
      await input.press('Control+Enter')
      await expect.poll(() => promptValue(next)).toBe('从这一轮接着检查')
      expect(starts).toBe(0)
      expect((await detail()).messages).toHaveLength(before)
      await context.close()
    } finally {
      await browser.close()
      await host.close()
    }
  })
})

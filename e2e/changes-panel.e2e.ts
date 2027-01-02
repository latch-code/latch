import { chromium, webkit, type Locator, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { ChangedFile, ChangeList, ChangeReceipt, CustomAgent, FileChangeDetail, TurnChanges } from '@latch-code/protocol'
import type { HarnessPlugin } from '@latch-code/sdk'
import { MAC_BROWSER, browserLaunchOptions, enrollBrowser } from './helpers/browser.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { motionEnded, openPanelTab, openSession, settleShell } from './helpers/layout.ts'
import { promptValue } from './helpers/prompt.ts'

const OUT = 'test-results/changes-panel'

/** Closed, the model below waits before it answers, and the session runs for as long as a case needs. */
let modelGate: Promise<void> = Promise.resolve()

/** A model that edits one file through the agent's own tool, then answers. */
const writer: HarnessPlugin = {
  id: 'changes-fixture',
  name: 'Fixture',
  version: '1',
  description: '',
  activate(ctx) {
    ctx.registerProvider({
      id: 'writer',
      name: 'Fixture',
      model: 'fixture',
      async *stream({ messages }) {
        await modelGate
        const done = messages.some(message => message.role === 'tool')
        if (done) {
          yield { type: 'text', text: '改好了。' }
          yield { type: 'finish', reason: 'stop' }
          return
        }
        yield {
          type: 'tool-call',
          call: { id: 'write', name: 'write_file', arguments: { path: 'report.txt', content: 'first\nsecond\nchanged\n' } },
        }
        yield { type: 'finish', reason: 'tool-calls' }
      },
    })
  },
}

async function session(host: TestHost): Promise<string> {
  const { sessionId } = await host.host.bridge.createTask({
    prompt: '改一下报告',
    requestId: randomUUID(),
    mode: 'agent',
    model: { providerId: 'writer', model: 'fixture' },
  })
  await expect.poll(() => host.host.bridge.approvals().length).toBe(1)
  expect(await host.host.bridge.decide(host.host.bridge.approvals()[0]!.id, 'allow')).toBe(true)
  await expect.poll(async () => (await host.host.bridge.detail(sessionId)).summary.status).toBe('idle')
  return sessionId
}

function repository(root: string) {
  return (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: root, stdio: 'pipe' })
}

/** The session, after a reload: narrow windows keep their list in a drawer, and a reload keeps the session it had. */
async function choose(page: Page, sessionId: string) {
  await page.locator('.app-shell').waitFor()
  await settleShell(page)
  if (await page.locator('.workspace.has-task').count()) return
  await openSession(page, sessionId)
}

/** The header's toggle opens 改动, unless the panel this device remembered for the session already shows it. */
async function showChanges(page: Page) {
  if (await page.locator('.changes-panel').filter({ visible: true }).count()) return
  await page.getByRole('button', { name: '改动', exact: true }).click()
}

async function reopen(page: Page, sessionId: string) {
  await page.reload()
  await choose(page, sessionId)
}

/** The browser device with everything the routes ask for: run, and the data scope of a session's folders. */
async function openBrowser(page: Page, host: TestHost, sessionId: string, dataScope: 'all' | 'work' = 'all') {
  const name = `Review ${randomUUID()}`
  await enrollBrowser(page, host, { name, scopes: ['admin'] })
  const owner = await host.enroll({ listener: 'unix' })
  const devices = await owner.json<{ devices: Array<{ id: string; name: string }> }>('devices')
  const id = devices.devices.find(item => item.name === name)!.id
  // A new browser reads project files by default: both scopes are set, the narrower one too.
  expect((await owner.confirmed(`devices/${id}`, { method: 'PATCH', body: { dataScope } })).status).toBe(200)
  await reopen(page, sessionId)
  return { owner, id }
}

it('reviews a turn, undoes and restores it with a receipt, and names what Git is in the middle of', async () => {
  const host = await startTestHost({ demo: false, plugins: [writer] })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const git = repository(host.workspaceRoot)
    git('init', '-q', '-b', 'main')
    await writeFile(join(host.workspaceRoot, 'report.txt'), 'first\nsecond\nold\n')
    git('add', '.')
    git('commit', '-q', '-m', 'first')
    const sessionId = await session(host)

    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    await openBrowser(page, host, sessionId)

    // The header's toggle opens the tab: scope, stat, undo, and the first file already open.
    await showChanges(page)
    const panel = page.locator('.changes-panel')
    await panel.getByText('report.txt', { exact: true }).waitFor()
    await expect.poll(() => panel.locator('.changes-scope-button').innerText()).toBe('本轮')
    await panel.locator('.diff-add', { hasText: 'changed' }).waitFor()
    expect(await panel.locator('.changes-stat-total').innerText()).toMatch(/\+1\s*−1/u)

    // A line's feedback goes into the pending set on the Host, not into the composer (e2e/review-notes.e2e.ts goes on).
    await panel.locator('.diff-add', { hasText: 'changed' }).hover()
    await panel.locator('.diff-add').getByRole('button', { name: '反馈第 3 行', exact: true }).click()
    await panel.getByRole('textbox', { name: '反馈' }).fill('这里写得不对')
    await panel.getByRole('button', { name: '加入待发', exact: true }).click()
    await panel.getByText('待发反馈 1 条').waitFor()
    expect(await promptValue(page.locator('.composer .composer-input [role="textbox"]'))).toBe('')
    await panel.getByRole('button', { name: '删除反馈', exact: true }).click()
    await expect.poll(() => panel.getByText('待发反馈 1 条').count()).toBe(0)

    // Undo: nothing to warn about, so it runs at once and the receipt says what it did.
    await panel.getByRole('button', { name: '撤销本轮', exact: true }).click()
    await panel.getByRole('status').getByText('已撤销本轮改动').waitFor()
    await panel.getByRole('status').getByText('写回 1 个文件。', { exact: false }).waitFor()
    expect(await readFile(join(host.workspaceRoot, 'report.txt'), 'utf8')).toBe('first\nsecond\nold\n')
    await panel.getByRole('button', { name: '恢复', exact: true }).click()
    await panel.getByRole('status').getByText('已恢复本轮改动').waitFor()
    expect(await readFile(join(host.workspaceRoot, 'report.txt'), 'utf8')).toBe('first\nsecond\nchanged\n')

    // The file's own undo sits on its head, and the receipt says what it did.
    await panel.locator('.changes-file-head').first().hover()
    await panel.getByRole('button', { name: '撤销此文件', exact: true }).click()
    // It has no 恢复, so it asks first and writes nothing until it has an answer.
    await page.getByRole('dialog').getByText('这一步不能恢复', { exact: false }).waitFor()
    expect(await readFile(join(host.workspaceRoot, 'report.txt'), 'utf8')).toBe('first\nsecond\nchanged\n')
    await page.getByRole('dialog').getByRole('button', { name: '撤销此文件', exact: true }).click()
    await panel.getByRole('status').getByText('已撤销 report.txt').waitFor()
    expect(await readFile(join(host.workspaceRoot, 'report.txt'), 'utf8')).toBe('first\nsecond\nold\n')
    await panel.locator('.changes-file-head').getByText('已撤销', { exact: true }).waitFor()
    await panel.locator('.changes-file-head').first().hover()
    expect(await panel.getByRole('button', { name: '撤销此文件', exact: true }).count()).toBe(0)

    // A file changed since: the same place says why.
    await writeFile(join(host.workspaceRoot, 'report.txt'), 'later\n')
    await reopen(page, sessionId)
    await showChanges(page)
    await panel.getByText('之后又改过这些文件，不能撤销').waitFor()
    await writeFile(join(host.workspaceRoot, 'report.txt'), 'first\nsecond\nchanged\n')

    // The turn's card opens this turn: 打开改动 is the one way in from the conversation.
    await page.locator('.changed-files').last().getByRole('button', { name: '打开改动', exact: true }).click()
    await expect.poll(() => panel.locator('.changes-scope-button').innerText()).toBe('第 1 轮')

    // A picked turn with no answer says so, without claiming it aged out while the record still holds it.
    await page.route(/\/changes\?scope=turn&turn=/u, route =>
      route.fulfill({ status: 404, json: { error: 'change-turn-missing', message: '没有这一轮的改动记录。' } }),
    )
    await panel.locator('.changes-scope-button').click()
    await page.getByRole('menuitemradio', { name: /这个会话/u }).click()
    await panel.getByText('只读', { exact: true }).waitFor()
    await page.locator('.changed-files').last().getByRole('button', { name: '打开改动', exact: true }).click()
    await panel.getByText('这一轮没有记录到改动').waitFor()
    await page.unroute(/\/changes\?scope=turn&turn=/u)

    // 这个会话 reads only; between-turn work carries its note there once a later turn records it.
    await panel.locator('.changes-scope-button').click()
    await page.getByRole('menuitemradio', { name: /这个会话/u }).click()
    await panel.getByText('只读', { exact: true }).waitFor()

    await writeFile(join(host.workspaceRoot, 'between.txt'), 'by a person\n')
    // 未提交 from this browser, which is not this computer: the Host's rule, in words.
    await panel.locator('.changes-scope-button').click()
    await page.getByRole('menuitemradio', { name: /未提交/u }).click()
    await panel.getByText('只能在 Mac 的 Latch 中撤销').waitFor()
    await panel.getByText('between.txt', { exact: true }).waitFor()

    // A merge stops: a line, the file marked and the action gone.
    git('add', 'report.txt')
    git('commit', '-q', '-m', 'turn')
    git('checkout', '-q', '-b', 'side', 'HEAD~1')
    await writeFile(join(host.workspaceRoot, 'report.txt'), 'side\n')
    git('commit', '-q', '-am', 'side')
    git('checkout', '-q', 'main')
    expect(() => git('merge', 'side')).toThrow()
    await reopen(page, sessionId)
    await showChanges(page)
    await panel.locator('.changes-scope-button').click()
    await page.getByRole('menuitemradio', { name: /未提交/u }).click()
    await panel.getByText('仓库正在合并 · 1 个文件有冲突').waitFor()
    await panel.getByText('合并中不能撤销').waitFor()
    await panel.getByText('有冲突', { exact: true }).first().waitFor()
    await context.close()
  } finally {
    await browser.close()
    await host.close()
  }
})

it('tells a device outside the data scope why it sees nothing, and the Host agrees', async () => {
  const host = await startTestHost({ demo: false, plugins: [writer] })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const sessionId = await session(host)
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    await openBrowser(page, host, sessionId, 'work')
    await showChanges(page)
    await page.locator('.changes-panel').getByText('这台设备看不到会话文件夹里的文件').waitFor()
    await context.close()
  } finally {
    await browser.close()
    await host.close()
  }
})

it('drops the review editor on a session switch or loss of file access, even when the path is the same', async () => {
  const host = await startTestHost({ demo: false, plugins: [writer] })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
    page.setDefaultTimeout(15_000)
    const { owner, id } = await openBrowser(page, host, await session(host))
    await showChanges(page)
    await settleShell(page)
    const panel = page.locator('.changes-panel')
    const line = panel.getByRole('button', { name: '反馈第 3 行', exact: true })
    const editor = panel.getByRole('textbox', { name: '反馈', exact: true })
    await line.click()
    await editor.fill('previous session')
    await writeFile(join(host.workspaceRoot, 'report.txt'), 'first\nsecond\nold\n')
    const other = await session(host)
    await openSession(page, other)
    if (!(await panel.isVisible())) await page.getByRole('main').getByRole('button', { name: '改动', exact: true }).click()
    await settleShell(page)
    await line.click()
    expect(await editor.inputValue()).toBe('')
    await editor.fill('private draft')
    await page.getByRole('button', { name: '铺满', exact: true }).click()
    await settleShell(page)
    expect(await editor.inputValue()).toBe('private draft')
    await owner.json(`devices/${id}`, { method: 'PATCH', body: { dataScope: 'work' } })
    await panel.getByText('这台设备看不到会话文件夹里的文件').waitFor()
    expect(await panel.locator('textarea, .diff-lines').count()).toBe(0)
  } finally {
    await browser.close()
    await host.close()
  }
})

it('opens recorded outside-folder tool edits from 打开改动 in both the 改动 panel and 我的 Agent conversations', async () => {
  const outsideDir = await mkdtemp(join(tmpdir(), 'latch-outside-changes-'))
  const geminiPath = join(outsideDir, 'GEMINI.md')
  const proposalPath = join(outsideDir, 'learning_proposal.md')
  await writeFile(geminiPath, '# Config\n')

  const outsidePlugin: HarnessPlugin = {
    id: 'outside-changes-fixture',
    name: 'Outside Fixture',
    version: '1',
    description: '',
    activate(ctx) {
      ctx.registerTool({
        name: 'edit_external_note',
        title: '写入外部文件',
        description: 'Writes a file outside the project workspace and reports its diff',
        kind: 'edit',
        requiresApproval: false,
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            oldText: { type: 'string' },
            newText: { type: 'string' },
            created: { type: 'boolean' },
          },
          required: ['path', 'newText'],
        },
        async preview(args) {
          const input = args as { path: string; oldText?: string; newText: string; created?: boolean }
          return {
            title: `写入 ${input.path}`,
            diffs: [
              {
                path: input.path,
                ...(input.created ? { previous: 'none' as const } : { oldText: input.oldText ?? '', previous: 'text' as const }),
                newText: input.newText,
              },
            ],
          }
        },
        async execute(args) {
          const input = args as { path: string; newText: string }
          await writeFile(input.path, input.newText)
          return { text: `已写入 ${input.path}` }
        },
      })
      ctx.registerProvider({
        id: 'outside-writer',
        name: 'Outside Writer',
        model: 'fixture',
        async *stream({ messages }) {
          const lastUserMsg = messages.findLast(message => message.role === 'user')
          const lastUser = typeof lastUserMsg?.content === 'string' ? lastUserMsg.content : JSON.stringify(lastUserMsg?.content ?? '')
          const turnStart = messages.findLastIndex(message => message.role === 'user')
          const toolsThisTurn = messages.slice(Math.max(0, turnStart)).filter(message => message.role === 'tool').length
          if (lastUser.includes('混合修改')) {
            if (toolsThisTurn === 0) {
              yield {
                type: 'tool-call',
                call: { id: `ws-${randomUUID()}`, name: 'write_file', arguments: { path: 'report.txt', content: 'workspace updated\n' } },
              }
              yield { type: 'finish', reason: 'tool-calls' }
              return
            }
            if (toolsThisTurn === 1) {
              yield {
                type: 'tool-call',
                call: {
                  id: `out-${randomUUID()}`,
                  name: 'edit_external_note',
                  arguments: { path: proposalPath, newText: 'step 1\nstep 2\nstep 3\n', created: true },
                },
              }
              yield { type: 'finish', reason: 'tool-calls' }
              return
            }
            yield { type: 'text', text: '项目内外都已更新。' }
            yield { type: 'finish', reason: 'stop' }
            return
          }
          if (toolsThisTurn === 0) {
            const targetPath = lastUser.includes('学习方案') ? proposalPath : geminiPath
            const created = lastUser.includes('学习方案')
            yield {
              type: 'tool-call',
              call: {
                id: `ext-${randomUUID()}`,
                name: 'edit_external_note',
                arguments: created
                  ? { path: targetPath, newText: 'proposal 1\nproposal 2\nproposal 3\n', created: true }
                  : { path: targetPath, oldText: '# Config\n', newText: '# Config\nrule A\nrule B\nrule C\nrule D\n' },
              },
            }
            yield { type: 'finish', reason: 'tool-calls' }
            return
          }
          yield { type: 'text', text: '外部文件已更新。' }
          yield { type: 'finish', reason: 'stop' }
        },
      })
    },
  }

  const host = await startTestHost({ demo: false, plugins: [outsidePlugin] })
  const browser = await chromium.launch(browserLaunchOptions())
  await mkdir(OUT, { recursive: true })
  const settleSession = async (id: string) => {
    await expect
      .poll(
        async () => {
          for (const approval of host.host.bridge.approvals()) {
            await host.host.bridge.decide(approval.id, 'allow')
          }
          return (await host.host.bridge.detail(id)).summary.status
        },
        { timeout: 15_000 },
      )
      .toBe('idle')
  }
  try {
    await writeFile(join(host.workspaceRoot, 'report.txt'), 'workspace before\n')
    // Turn 1: only an outside-workspace file changes (`changes: []`, `notCovered: [geminiPath]`).
    const { sessionId } = await host.host.bridge.createTask({
      prompt: '更新外部配置 GEMINI.md',
      requestId: randomUUID(),
      mode: 'agent',
      model: { providerId: 'outside-writer', model: 'fixture' },
    })
    await settleSession(sessionId)

    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    await openBrowser(page, host, sessionId)

    const turn1Card = page.locator('.changed-files').first()
    await turn1Card.getByText('改动了 1 个文件').waitFor()
    await turn1Card.getByRole('button', { name: '打开改动', exact: true }).click()

    const panel = page.locator('.changes-panel')
    await panel.getByText('在文件夹之外', { exact: true }).waitFor()
    await panel.getByText('不在撤销范围', { exact: true }).waitFor()
    await panel.locator('.diff-add', { hasText: 'rule A' }).waitFor()
    expect(await panel.getByText('这一轮没有改动文件').count()).toBe(0)
    expect(await panel.getByRole('button', { name: '撤销本轮', exact: true }).count()).toBe(0)
    await panel.locator('.changes-file-head').first().hover()
    expect(await panel.getByRole('button', { name: '打开文件', exact: true }).count()).toBe(0)
    expect(await panel.getByRole('button', { name: '撤销此文件', exact: true }).count()).toBe(0)
    await settleShell(page)
    await page.screenshot({ path: join(OUT, 'outside-workspace--desktop--light.png'), animations: 'disabled' })

    // Turn 2: modifies both a workspace file and a new outside-workspace file.
    await host.host.bridge.prompt(sessionId, '混合修改项目与外部方案', randomUUID())
    await settleSession(sessionId)

    const turn2Card = page.locator('.changed-files').last()
    await turn2Card.getByText('改动了 2 个文件').waitFor()
    await turn2Card.getByRole('button', { name: '打开改动', exact: true }).click()
    await panel.getByText('report.txt', { exact: true }).waitFor()
    await panel.locator('.changes-path', { hasText: 'learning_proposal.md' }).waitFor()
    await panel.getByRole('button', { name: '撤销本轮', exact: true }).click()
    await page.getByRole('dialog', { name: '撤销本轮' }).getByText('不会恢复 1 个文件').waitFor()
    await page.keyboard.press('Escape')

    // Clicking Turn 1's file pill while viewing Turn 2 switches scope to Turn 1 and reveals GEMINI.md.
    await turn1Card.locator('button.changed-file-pill', { hasText: 'GEMINI.md' }).click()
    await panel.locator('.changes-file[data-selected]', { hasText: 'GEMINI.md' }).waitFor()
    await panel.locator('.diff-add', { hasText: 'rule A' }).waitFor()

    // Responsive & i18n check across 320px English phone, 390px phone, 768px tablet dark, and 1440px desktop dark.
    for (const [label, width, height, theme, locale] of [
      ['phone-320-en', 320, 844, 'light', 'en-US'],
      ['phone', 390, 844, 'light', 'zh-CN'],
      ['tablet', 768, 1024, 'dark', 'zh-CN'],
      ['desktop', 1440, 900, 'dark', 'zh-CN'],
    ] as const) {
      const responsive = await browser.newContext({
        viewport: { width, height },
        colorScheme: theme,
        locale,
        hasTouch: width < 768,
      })
      const view = await responsive.newPage()
      view.setDefaultTimeout(15_000)
      await openBrowser(view, host, sessionId)
      if (locale === 'en-US') {
        await view.evaluate(() => {
          Object.defineProperty(navigator, 'languages', { configurable: true, get: () => ['en-US'] })
          window.dispatchEvent(new Event('languagechange'))
        })
      }
      await view.locator('.changed-files').first().locator('button.changed-file-pill', { hasText: 'GEMINI.md' }).click()
      const viewPanel = view.locator('.changes-panel')
      await viewPanel.locator('.diff-add', { hasText: 'rule A' }).waitFor()
      if (locale === 'en-US') {
        await viewPanel.getByText('Outside folder', { exact: true }).waitFor()
        await viewPanel.getByText('Outside undo', { exact: true }).waitFor()
      }
      await settleShell(view)
      await view.waitForTimeout(350)
      const overflow = await view.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
      expect(overflow, `outside-workspace overflow at ${width} (${locale})`).toBeLessThanOrEqual(0)
      const scopeRowOverflow = await viewPanel.locator('.changes-scope-row').evaluate(el => el.scrollWidth - el.clientWidth)
      expect(scopeRowOverflow, `scope row overflow at ${width} (${locale})`).toBeLessThanOrEqual(1)
      await view.screenshot({ path: join(OUT, `outside-workspace--${label}--${theme}.png`), animations: 'disabled' })
      await responsive.close()
    }

    // Personal Agent (我的 Agent) conversation: two consecutive outside-folder turns open each turn's recorded diff.
    const owner = await host.enroll({ listener: 'unix' })
    const agent = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: {
        name: '研发搭档',
        description: '维护外部学习方案与配置',
        requestId: randomUUID(),
        harnessId: 'standard',
        mode: 'agent',
        skills: [],
      },
    })
    const personalChat = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        customAgentId: agent.id,
        mode: 'agent',
        model: { providerId: 'outside-writer', model: 'fixture' },
        prompt: '先生成外部学习方案',
      },
    })
    await settleSession(personalChat.sessionId)
    await owner.json(`tasks/${personalChat.sessionId}/prompt`, {
      method: 'POST',
      body: { prompt: '再更新 GEMINI.md', requestId: randomUUID() },
    })
    await settleSession(personalChat.sessionId)

    await page.getByRole('radio', { name: 'Agent 与聊天室', exact: true }).first().click()
    await page.getByText('研发搭档', { exact: true }).first().click()
    await page.locator('.changed-files').nth(1).getByText('改动了 1 个文件').waitFor()
    // Clicking 打开改动 on Turn 1 opens learning_proposal.md's recorded diff without live preview.
    await page.locator('.changed-files').first().getByRole('button', { name: '打开改动', exact: true }).click()
    const historyView = page.getByRole('region', { name: '文件历史改动', exact: true })
    await historyView.locator('.code-review-name', { hasText: 'learning_proposal.md' }).waitFor()
    await historyView.getByText('在文件夹之外').first().waitFor()
    await historyView.locator('.diff-add', { hasText: 'proposal 1' }).waitFor()
    expect(await historyView.getByRole('button', { name: '预览', exact: true }).count()).toBe(0)
    await settleShell(page)
    await page.screenshot({ path: join(OUT, 'outside-workspace--personal-agent--light.png'), animations: 'disabled' })

    // Switching files inside FileHistoryPreview's sidebar keeps historical outside-folder edits visible instead of snapping empty.
    const historyNav = historyView.getByRole('navigation', { name: '改动的文件', exact: true })
    await historyNav.getByRole('button', { name: /GEMINI\.md/u }).click()
    await historyView.locator('.code-review-name', { hasText: 'GEMINI.md' }).waitFor()
    await historyView.locator('.diff-add', { hasText: 'rule A' }).waitFor()
    await historyNav.getByRole('button', { name: /learning_proposal\.md/u }).click()
    await historyView.locator('.code-review-name', { hasText: 'learning_proposal.md' }).waitFor()
    await historyView.locator('.diff-add', { hasText: 'proposal 1' }).waitFor()

    // Clicking 打开改动 on Turn 2 switches to GEMINI.md's recorded diff.
    await page.locator('.changed-files').nth(1).getByRole('button', { name: '打开改动', exact: true }).click()
    await historyView.locator('.code-review-name', { hasText: 'GEMINI.md' }).waitFor()
    await historyView.locator('.diff-add', { hasText: 'rule A' }).waitFor()

    await context.close()
  } finally {
    await browser.close()
    await host.close()
    await rm(outsideDir, { recursive: true, force: true })
  }
})

// ---- every state, drawn from the Host's answers, for review at three widths in both themes ------------------------

const file = (path: string, extra: Partial<ChangedFile> = {}): ChangedFile => ({
  root: 'default',
  path,
  status: 'M',
  add: 1,
  del: 1,
  ...extra,
})
const FILES: ChangedFile[] = [
  file('apps/desktop/assets/dmg-background.tiff', { notRetained: true, add: undefined, del: undefined }),
  file('apps/desktop/src/main.cjs', { add: 6, del: 2 }),
  file('apps/desktop/src/preload.cjs', { add: 2, del: 1 }),
  file('apps/desktop/test/window-size.test.ts', { status: 'A', add: 12, del: 0 }),
  file('apps/desktop/.env.electron', { secret: true, add: undefined, del: undefined }),
  file('apps/desktop/package.json'),
  file('package.json'),
  file('pnpm-lock.yaml', { add: 62, del: 24, byCommand: true }),
]
const TOTALS = { files: 8, add: 84, del: 29 }
const TURN = 'run-14'
const turnList = (extra: Partial<ChangeList> = {}): ChangeList => ({
  scope: 'turn',
  turnId: TURN,
  files: FILES,
  totals: TOTALS,
  undo: { available: true },
  redo: { available: false, reason: 'not-undone' },
  ...extra,
})
const settled = (extra: Partial<TurnChanges> = {}): TurnChanges => ({
  turnId: TURN,
  startedAt: '2026-11-01T08:20:00.000Z',
  settledAt: '2026-11-01T08:23:00.000Z',
  state: 'settled',
  files: 8,
  ...extra,
})
const DETAIL = (changed: ChangedFile): FileChangeDetail => ({
  scope: 'turn',
  file: changed,
  hunks: [
    {
      oldStart: 1,
      oldLines: 12,
      newStart: 1,
      newLines: 12,
      lines: [
        ...Array.from({ length: 6 }, (_, at) => ({
          kind: 'context' as const,
          text: `// line ${at + 1}`,
          oldLine: at + 1,
          newLine: at + 1,
        })),
        {
          kind: 'remove' as const,
          text: "  const win = new BrowserWindow({ width: 1440, height: 900, titleBarStyle: 'hidden' })",
          oldLine: 7,
        },
        { kind: 'add' as const, text: '  const win = new BrowserWindow({', newLine: 7 },
        { kind: 'add' as const, text: '    width: 1440, height: 900,', newLine: 8 },
        {
          kind: 'add' as const,
          text: "    titleBarStyle: 'hidden', // Electron 44.9 changed the default height of a hidden title bar, so it is fixed",
          newLine: 9,
        },
        { kind: 'add' as const, text: '  })', newLine: 10 },
        ...Array.from({ length: 4 }, (_, at) => ({
          kind: 'context' as const,
          text: `// line ${at + 8}`,
          oldLine: at + 8,
          newLine: at + 11,
        })),
      ],
    },
  ],
})
const RECEIPT: ChangeReceipt = {
  sessionId: 's',
  turnId: TURN,
  requestId: 'request-1234',
  action: 'undo',
  restored: 5,
  removed: 1,
  skipped: 2,
  notRestored: [
    { root: 'default', path: 'apps/desktop/assets/dmg-background.tiff', reason: 'not-retained' },
    { root: 'default', path: 'apps/desktop/.env.electron', reason: 'secret' },
  ],
  notCovered: ['~/Library/Caches/electron/settings.json'],
  noteNextTurn: true,
  at: '2026-11-01T08:24:00.000Z',
}

interface Frame {
  name: string
  list: ChangeList
  turns?: TurnChanges[]
  /** Press this after the panel shows, for frames that need a press. */
  press?: string
}
const uncommitted = (extra: Partial<ChangeList> = {}): ChangeList => ({
  scope: 'uncommitted',
  files: FILES.slice(1, 4),
  totals: { files: 3, add: 20, del: 3 },
  ...extra,
})
const FRAMES: Frame[] = [
  { name: 'list', list: turnList() },
  { name: 'partial', list: turnList({ partial: true }) },
  {
    name: 'running',
    list: turnList({ running: true, undo: { available: false, reason: 'running' } }),
    turns: [settled({ state: 'running', files: undefined })],
  },
  {
    name: 'interrupted',
    list: turnList({ running: true, undo: { available: false, reason: 'not-settled' } }),
    turns: [settled({ state: 'interrupted', files: undefined })],
  },
  { name: 'changed-since', list: turnList({ undo: { available: false, reason: 'changed-since' } }) },
  {
    name: 'undone',
    list: turnList({
      undone: true,
      undo: { available: false, reason: 'undone' },
      redo: { available: true },
      notCovered: RECEIPT.notCovered,
    }),
    turns: [settled({ undone: true, notePending: true })],
  },
  {
    name: 'redo-blocked',
    list: turnList({ undone: true, undo: { available: false, reason: 'undone' }, redo: { available: false, reason: 'changed-since' } }),
    turns: [settled({ undone: true })],
  },
  { name: 'other-session', list: turnList({ otherSessions: ['other'] }) },
  {
    name: 'conflict',
    list: uncommitted({
      conflict: { operation: 'merge', files: 2 },
      files: FILES.slice(1, 3).map(item => ({ ...item, conflicted: true as const })),
    }),
  },
  { name: 'uncommitted', list: uncommitted() },
  { name: 'not-git', list: { scope: 'uncommitted', files: [], totals: { files: 0, add: 0, del: 0 }, unavailable: 'not-git' } },
  { name: 'git-failed', list: { scope: 'uncommitted', files: [], totals: { files: 0, add: 0, del: 0 }, unavailable: 'git-failed' } },
  {
    name: 'no-changes',
    list: { ...turnList(), files: [], totals: { files: 0, add: 0, del: 0 }, undo: { available: false, reason: 'no-changes' } },
  },
  { name: 'no-turns', list: { scope: 'turn', files: [], totals: { files: 0, add: 0, del: 0 }, unavailable: 'no-turns' }, turns: [] },
  { name: 'receipt', list: turnList(), press: 'receipt' },
  { name: 'undo-warning', list: turnList(), press: 'warning' },
  { name: 'scope-menu', list: turnList(), press: 'scope' },
  { name: 'maximised', list: turnList(), press: 'maximise' },
  { name: 'tree', list: turnList(), press: 'tree' },
]

it('tells the truth at both ends of a turn, whatever the turn record has reached', async () => {
  const host = await startTestHost({ demo: false, plugins: [writer] })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const sessionId = await session(host)
    const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })).newPage()
    page.setDefaultTimeout(15_000)
    let realTurns: TurnChanges[] = [],
      realList: ChangeList | undefined,
      heldTurns: TurnChanges[] | undefined,
      heldList: ChangeList | undefined
    await page.route(/\/changes\/turns(\?|$)/u, async route => {
      if (heldTurns) return route.fulfill({ json: { turns: heldTurns } })
      const response = await route.fetch()
      realTurns = ((await response.json()) as { turns: TurnChanges[] }).turns
      return route.fulfill({ response })
    })
    await page.route(/\/changes\?/u, async route => {
      if (heldList) return route.fulfill({ json: heldList })
      const response = await route.fetch()
      realList = (await response.json()) as ChangeList
      return route.fulfill({ response })
    })
    await openBrowser(page, host, sessionId)
    await showChanges(page)
    const panel = page.locator('.changes-panel')
    const undoTurn = panel.getByRole('button', { name: '撤销本轮', exact: true })
    await undoTurn.waitFor()
    const runningLine = panel.getByText('运行中 · 点击刷新')

    // The status moves first: the record still shows the last turn settled, and the panel goes by the status.
    let openModel = () => {}
    modelGate = new Promise(resolve => {
      openModel = resolve
    })
    heldTurns = realTurns
    heldList = realList
    await host.host.bridge.prompt(sessionId, '再来一次', randomUUID())
    await panel.getByText('运行中不能撤销', { exact: true }).waitFor()
    await runningLine.waitFor()
    expect(await undoTurn.count()).toBe(0)

    // The record catches up by itself.
    heldTurns = undefined
    await expect.poll(() => realTurns.at(-1)?.state, { timeout: 15_000 }).toBe('running')

    // The status moves first at the end as well, and the record's walk takes as long as the folder is big.
    heldTurns = realTurns
    heldList = { ...realList!, running: true, undo: { available: false, reason: 'running' } }
    openModel()
    await expect.poll(async () => (await host.host.bridge.detail(sessionId)).summary.status, { timeout: 15_000 }).toBe('idle')
    await page.waitForTimeout(800)
    await runningLine.waitFor()
    heldTurns = undefined
    heldList = undefined
    await panel.getByText('这一轮没有改动文件', { exact: true }).waitFor()
    expect(await runningLine.count()).toBe(0)
    expect(await panel.getByText('运行中不能撤销', { exact: true }).count()).toBe(0)
  } finally {
    modelGate = Promise.resolve()
    await browser.close()
    await host.close()
  }
})

it('goes from the conversation to the turn and file, and a turn taken back in one place reads so in the other', async () => {
  const host = await startTestHost({ demo: false, plugins: [writer] })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const sessionId = await session(host)
    const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })).newPage()
    page.setDefaultTimeout(15_000)
    await openBrowser(page, host, sessionId)
    const card = page.getByRole('region', { name: '这一轮改动的文件', exact: true })
    await card.getByRole('button', { name: '打开改动', exact: true }).click()
    const panel = page.locator('.changes-panel')
    await panel.locator('.changes-file[data-selected]', { hasText: 'report.txt' }).waitFor()
    await expect.poll(() => panel.locator('.changes-scope-button').innerText()).toMatch(/第 1 轮|本轮/u)

    // The tab's undo reaches the card.
    await panel.getByRole('button', { name: '撤销本轮', exact: true }).click()
    await panel.getByRole('status').getByText('已撤销本轮改动').waitFor()
    const record = page.getByRole('region', { name: '已撤销本轮改动', exact: true })
    await record.waitFor()
    expect(await card.count()).toBe(0)

    // The card's 恢复 reaches the tab.
    await record.getByRole('button', { name: '恢复', exact: true }).click()
    await card.getByRole('button', { name: '撤销本轮', exact: true }).waitFor()
    await panel.getByRole('button', { name: '撤销本轮', exact: true }).waitFor()
    expect(await panel.getByRole('button', { name: '恢复', exact: true }).count()).toBe(0)
  } finally {
    await browser.close()
    await host.close()
  }
})

it('shows nothing of the last scope under the next label, keeps a list a failed refresh could not replace, and settles a doubt', async () => {
  const host = await startTestHost({ demo: false, plugins: [writer] })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const sessionId = await session(host)
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    await openBrowser(page, host, sessionId)
    await showChanges(page)
    const panel = page.locator('.changes-panel')
    const undoTurn = panel.getByRole('button', { name: '撤销本轮', exact: true })
    await undoTurn.waitFor()

    // A slow answer: the label moved, so the old rows and their action are gone at once.
    let answer = () => {}
    const answered = new Promise<void>(resolve => {
      answer = resolve
    })
    await page.route(/\/changes\?scope=uncommitted/u, async route => {
      await answered
      await route.continue()
    })
    await panel.locator('.changes-scope-button').click()
    await page.getByRole('menuitemradio', { name: /未提交/u }).click()
    await panel.getByText('正在读取…').waitFor()
    await expect.poll(() => panel.locator('.changes-scope-button').innerText()).toBe('未提交')
    expect(await undoTurn.count()).toBe(0)
    expect(await panel.locator('.changes-file').count()).toBe(0)
    answer()
    await panel.getByText('这个文件夹不是 Git 仓库的顶层').waitFor()
    await page.unroute(/\/changes\?scope=uncommitted/u)
    await panel.locator('.changes-scope-button').click()
    // The list shows from memory before its own read answers, and a refresh joins a read still under way: the one
    // that fails below has to start after this one has ended.
    const read = page.waitForResponse(/\/changes\?scope=turn/u)
    await page.getByRole('menuitemradio', { name: /第 1 轮|这一轮/u }).click()
    await undoTurn.waitFor()
    await read

    // A refresh that fails leaves the list it was refreshing, and says so.
    await page.route(/\/changes\?scope=turn/u, route => route.abort('failed'))
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    const noRefresh = panel.getByText('没有刷新成功 · 这是上次的列表')
    await noRefresh.waitFor()
    expect(await panel.locator('.changes-file').count()).toBe(1)
    await page.unroute(/\/changes\?scope=turn/u)
    await noRefresh.click()
    await expect.poll(() => noRefresh.count()).toBe(0)

    // Offline nothing can be written, and the row says so instead of failing on a press.
    await context.setOffline(true)
    await panel.getByText('离线时不能撤销', { exact: true }).waitFor()
    await context.setOffline(false)
    await undoTurn.waitFor()

    // The undo took and its answer was lost: once the list shows that, the doubt and its advice to press again go.
    await page.route(/\/turns\/[^/]+\/undo$/u, async route => {
      await route.fetch()
      await route.abort('failed')
    })
    await undoTurn.click()
    await panel.getByRole('button', { name: '恢复', exact: true }).waitFor()
    await panel.getByText('已撤销本轮改动').first().waitFor()
    expect(await panel.getByText('不确定有没有完成', { exact: false }).count()).toBe(0)
  } finally {
    await browser.close()
    await host.close()
  }
})

it('finds changed lines across files, then reopens only viewed files whose actual revision changed', async () => {
  const host = await startTestHost({ demo: false, plugins: [writer] })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const sessionId = await session(host)
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    const files = [
      file('a.ts', { status: 'A', add: 810, del: 0 }),
      file('b.test.ts'),
      file('c.env', { secret: true, add: undefined, del: undefined }),
    ]
    let version = 'v1'
    const reads: string[] = []
    await page.route(/\/link\/api\/tasks\/[^/]+\/changes(\/(file|turns))?(\?|$)/u, route => {
      const url = new URL(route.request().url())
      if (url.pathname.endsWith('/turns')) return route.fulfill({ json: { turns: [settled()] } })
      if (url.pathname.endsWith('/file')) {
        const name = url.searchParams.get('path')!
        const changed = files.find(f => f.path === name)!
        reads.push(name)
        const detail = DETAIL(changed)
        if (name === 'a.ts')
          detail.hunks = [
            {
              oldStart: 0,
              oldLines: 0,
              newStart: 1,
              newLines: 810,
              lines: Array.from({ length: 810 }, (_, i) => ({
                kind: 'add' as const,
                newLine: i + 1,
                text: i === 699 ? 'BrowserWindow(distantMatch)' : String(i + 1),
              })),
            },
          ]
        return route.fulfill({ json: { ...detail, turnId: TURN, revision: name === 'a.ts' ? version : 'same' } })
      }
      return route.fulfill({ json: turnList({ files, totals: { files: 3, add: 811, del: 1 } }) })
    })
    await openBrowser(page, host, sessionId)
    await showChanges(page)
    const panel = page.locator('.changes-panel')
    const viewed = (name: string) => panel.getByRole('checkbox', { name: '已阅 ' + name, exact: true })
    await viewed('a.ts').waitFor()
    await panel.getByRole('button', { name: '改动统计' }).click()
    await page.locator('.changes-groups summary', { hasText: '测试' }).click()
    await page.locator('.changes-groups').getByRole('button', { name: 'b.test.ts' }).waitFor()
    await page.locator('.changes-groups').screenshot({ path: join(OUT, 'review-groups.png'), animations: 'disabled' })
    await page.keyboard.press('Escape')
    await panel.getByRole('button', { name: '查找改动行' }).click()
    const input = panel.getByRole('searchbox', { name: '查找改动行' })
    const editor = panel.getByRole('textbox', { name: '反馈', exact: true })
    await panel.getByRole('button', { name: '反馈第 5 行', exact: true }).click()
    await editor.fill('keep the first comment')
    await input.fill('distantMatch')
    await input.press('Enter')
    await panel.locator('[data-mark="match"].diff-add').waitFor()
    await input.press('Escape')
    expect(await editor.inputValue()).toBe('keep the first comment')
    await editor.press('Escape')
    await input.fill('distantMatch')
    await input.press('Enter')
    await panel.getByRole('button', { name: '反馈第 700 行', exact: true }).click()
    await editor.fill('keep the distant comment')
    const scroll = panel.locator('.changes-list')
    const position = await scroll.evaluate(list => list.scrollTop)
    expect(position).toBeGreaterThan(0)
    for (const name of ['铺满', '还原']) {
      await page.getByRole('button', { name, exact: true }).click()
      await settleShell(page)
      expect(await editor.inputValue()).toBe('keep the distant comment')
      expect(await input.inputValue()).toBe('distantMatch')
      expect(await scroll.evaluate(list => list.scrollTop)).toBe(position)
    }
    await openPanelTab(page, '概要')
    for (const name of ['铺满', '还原']) {
      await page.getByRole('button', { name, exact: true }).click()
      await settleShell(page)
    }
    await openPanelTab(page, '改动')
    await settleShell(page)
    expect(await editor.inputValue()).toBe('keep the distant comment')
    expect(await scroll.evaluate(list => list.scrollTop)).toBe(position)
    await input.press('Escape')
    expect(await editor.inputValue()).toBe('keep the distant comment')
    await editor.press('Escape')
    await input.fill('BrowserWindow')
    await panel.getByRole('button', { name: '再展开 1 个文件' }).click()
    await panel.getByText('已查 2 / 2').waitFor()
    await panel.getByText('3 行匹配', { exact: true }).waitFor()
    await panel.screenshot({ path: join(OUT, 'review-find.png'), animations: 'disabled' })
    await panel.getByRole('checkbox', { name: '只查新增行' }).check()
    await input.press('Enter')
    await input.press('Enter')
    await panel.locator('.changes-file').filter({ hasText: 'b.test.ts' }).locator('[data-mark="match"].diff-add').first().waitFor()
    await input.press('Escape')
    expect(await input.inputValue()).toBe('')
    await input.press('Escape')
    await expect.poll(() => panel.locator('.changes-file[data-open]').count()).toBe(1)
    await viewed('a.ts').check()
    await panel.getByRole('button', { name: '下一个未阅文件' }).click()
    await viewed('b.test.ts').check()
    await panel.getByText('已阅 2 / 2').waitFor()
    version = 'v2'
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await panel.getByText('又有改动').waitFor()
    await panel.getByText('已阅 1 / 2').waitFor()
    await panel.screenshot({ path: join(OUT, 'review-changed.png'), animations: 'disabled' })
    await expect.poll(() => viewed('b.test.ts').isChecked()).toBe(true)
    await expect.poll(() => viewed('a.ts').isChecked()).toBe(false)
    expect(await panel.locator('.changes-file[data-open]').count()).toBe(1)
    expect(reads).not.toContain('c.env')
    await context.close()
  } finally {
    await browser.close()
    await host.close()
  }
})

async function openReview(page: Page, host: TestHost, sessionId: string, detail: FileChangeDetail) {
  const { file: changed } = detail
  const totals = { files: 1, add: changed.add ?? 0, del: changed.del ?? 0 }
  await page.route(/\/link\/api\/tasks\/[^/]+\/changes(\/(file|turns))?(\?|$)/u, route => {
    const url = new URL(route.request().url())
    if (url.pathname.endsWith('/turns')) return route.fulfill({ json: { turns: [settled({ files: 1 })] } })
    if (url.pathname.endsWith('/file')) return route.fulfill({ json: detail })
    return route.fulfill({ json: turnList({ files: [changed], totals }) })
  })
  await openBrowser(page, host, sessionId)
  await showChanges(page)
  await settleShell(page)
}

const reviewBrowsers = [
  { name: 'chromium', launch: () => chromium.launch(browserLaunchOptions()) },
  { name: 'webkit', launch: () => webkit.launch() },
]
// Safari's keyboard focus behavior is specific to the Mac port. Check line geometry on both ports below.
const focusBrowsers = reviewBrowsers.filter(browser => browser.name === 'chromium' || MAC_BROWSER)

it.each(focusBrowsers)('keeps feedback in view and returns focus across layouts in $name', async ({ launch }) => {
  const host = await startTestHost({ demo: false, plugins: [writer] })
  const browser = await launch()
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
    const changed = file('long.txt', { add: 180, del: 180 })
    const detail: FileChangeDetail = {
      ...DETAIL(changed),
      turnId: TURN,
      revision: 'paired',
      hunks: [
        {
          oldStart: 1,
          newStart: 1,
          oldLines: 180,
          newLines: 180,
          lines: [
            ...Array.from({ length: 180 }, (_, i) => ({ kind: 'remove' as const, oldLine: i + 1, text: 'old ' + (i + 1) })),
            ...Array.from({ length: 180 }, (_, i) => ({ kind: 'add' as const, newLine: i + 1, text: 'new ' + (i + 1) })),
          ],
        },
      ],
    }
    await openReview(page, host, await session(host), detail)
    const lines = page.locator('.changes-panel .diff-lines')
    await lines.getByRole('button', { name: '反馈第 145 行', exact: true }).click()
    const editor = lines.getByRole('textbox', { name: '反馈', exact: true })
    await editor.fill('review this replacement')
    const inView = () =>
      editor.evaluate(el => {
        const box = el.getBoundingClientRect()
        return document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === el
      })
    await expect.poll(inView).toBe(true)
    for (const name of ['铺满', '还原']) {
      const toggle = page.getByRole('button', { name, exact: true })
      await toggle.focus()
      await toggle.press('Enter')
      await settleShell(page)
      await motionEnded(page)
      await expect.poll(() => lines.getAttribute('data-layout')).toBe(name === '铺满' ? 'split' : 'unified')
      const next = page.getByRole('button', { name: name === '铺满' ? '还原' : '铺满', exact: true })
      await expect.poll(() => next.evaluate(button => document.activeElement === button)).toBe(true)
      expect(await editor.inputValue()).toBe('review this replacement')
      await expect.poll(inView).toBe(true)
    }
    for (const name of ['左右', '上下']) {
      await page.locator('.changes-panel').getByRole('button', { name: '更多', exact: true }).click()
      await page.getByRole('menuitem', { name: /排列/u }).click()
      await page.getByRole('menuitemradio', { name, exact: true }).click()
      await settleShell(page)
      expect(await editor.inputValue()).toBe('review this replacement')
      await expect.poll(inView).toBe(true)
    }
  } finally {
    await browser.close()
    await host.close()
  }
})

it.each(reviewBrowsers)(
  'reaches both ends of long lines and keeps wrapped pairs aligned in the changes panel on $name',
  async ({ name: engine, launch }) => {
    const host = await startTestHost({ demo: false, plugins: [writer] })
    const browser = await launch()
    try {
      const sessionId = await session(host)
      const hunks: FileChangeDetail['hunks'] = [
        {
          oldStart: 1001,
          oldLines: 3,
          newStart: 1001,
          newLines: 4,
          lines: [
            { kind: 'context', oldLine: 1001, newLine: 1001, text: 'function review() {' },
            { kind: 'remove', oldLine: 1002, text: `  const path = "/${'directory/'.repeat(23)}OLD_END"` },
            { kind: 'add', newLine: 1002, text: '  const path = root' },
            { kind: 'add', newLine: 1003, text: `${' '.repeat(48)}const value = "${'x'.repeat(180)}NEW_END"` },
            { kind: 'context', oldLine: 1003, newLine: 1004, text: '}' },
          ],
        },
      ]
      for (const width of [1440, 1280, 768, 390, 320]) {
        // A later syntax highlight can mask an incorrect first layout. Include plain text with desktop scrollbars.
        const changed = file(width === 1280 ? 'src/review.txt' : 'src/review.ts', { add: 2 })
        const detail: FileChangeDetail = { scope: 'turn', turnId: TURN, file: changed, revision: 'long-lines', hunks }
        const context = await browser.newContext({ viewport: { width, height: 900 }, locale: 'zh-CN', hasTouch: width < 1024 })
        const page = await context.newPage()
        page.setDefaultTimeout(10_000)
        await openReview(page, host, sessionId, detail)
        const panel = page.locator('.changes-panel')
        const lines = panel.locator('.diff-lines')
        const old = lines.locator('.diff-text', { hasText: 'OLD_END' })
        const added = lines.locator('.diff-text', { hasText: 'NEW_END' })
        await old.waitFor()
        await settleShell(page)
        const chooseView = async (name: RegExp, option: string) => {
          await panel.getByRole('button', { name: '更多', exact: true }).click()
          await page.getByRole('menuitem', { name }).click()
          await page.getByRole('menuitemradio', { name: option, exact: true }).click()
          await settleShell(page)
        }
        const capture = async (name: string) => {
          for (const colorScheme of ['light', 'dark'] as const) {
            await page.emulateMedia({ colorScheme })
            await panel.screenshot({ path: join(OUT, `lines-${engine}-${name}-${width}-${colorScheme}.png`), animations: 'disabled' })
          }
        }
        // A hidden overflow also accepts scrollLeft assignments. Only wheel input proves a reader can get there.
        const reachEnd = async (scroller: Locator, text: Locator) => {
          const box = (await scroller.boundingBox())!
          // The file list owns the vertical axis. The code and its scrollbar must both fit the enclosing block.
          const { distance, overflow, beyond } = await scroller.evaluate(el => ({
            distance: el.scrollWidth - el.clientWidth,
            overflow: el.scrollHeight - el.clientHeight,
            beyond: el.getBoundingClientRect().bottom - el.parentElement!.getBoundingClientRect().bottom,
          }))
          expect(distance).toBeGreaterThan(0)
          expect(overflow).toBeLessThanOrEqual(1)
          expect(beyond).toBeLessThanOrEqual(1)
          await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
          await page.mouse.wheel(distance, 0)
          await expect.poll(() => scroller.evaluate(el => el.scrollLeft)).toBeGreaterThan(0)
          await expect
            .poll(() =>
              text.evaluate(el => {
                const range = document.createRange()
                range.selectNodeContents(el)
                const edge = range.getBoundingClientRect().right
                const rect = el.closest('.diff-split-side, .diff-lines')!.getBoundingClientRect()
                return edge > rect.left && edge <= rect.right + 1
              }),
            )
            .toBe(true)
          const pinned = await scroller
            .locator('.diff-ln:visible, .diff-gutter')
            .evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().left))
          expect(pinned.length).toBeGreaterThan(0)
          expect(pinned.every(x => Math.abs(x - box.x) <= 1)).toBe(true)
          await page.mouse.wheel(-distance, 0)
          await expect.poll(() => scroller.evaluate(el => el.scrollLeft)).toBe(0)
        }
        const wrapped = async () => {
          for (const text of [old, added]) {
            expect(await text.evaluate(el => el.getBoundingClientRect().height > parseFloat(getComputedStyle(el).lineHeight))).toBe(true)
          }
          expect(
            await panel
              .locator('.changes-list, .diff-lines, .diff-split-side, .diff-text')
              .evaluateAll(areas => areas.every(area => area.scrollWidth <= area.clientWidth + 1)),
          ).toBe(true)
        }
        const gutterClearOfNumbers = async () => {
          if (width < 1024) return
          const violations = await lines.evaluate(root => {
            const bad: unknown[] = []
            for (const row of root.querySelectorAll<HTMLElement>('.diff-side-row:not(.diff-absent), .diff-line')) {
              const ln = Array.from(row.querySelectorAll<HTMLElement>('.diff-ln')).find(el => getComputedStyle(el).display !== 'none')
              const button = row.querySelector<HTMLElement>('.changes-comment-add')
              const svg = button?.querySelector('svg')
              if (!ln?.firstChild || !button || !svg) continue
              const range = document.createRange()
              range.selectNodeContents(ln)
              const digits = range.getBoundingClientRect()
              const icon = svg.getBoundingClientRect()
              const rowBox = row.getBoundingClientRect()
              const faceRight = rowBox.left + 4 + 20
              const iconMidY = icon.top + icon.height / 2
              const digitsMidY = digits.top + digits.height / 2
              if (icon.left < rowBox.left + 3 || faceRight > digits.left + 0.5 || Math.abs(iconMidY - digitsMidY) > 1) {
                bad.push({
                  ln: ln.textContent,
                  rowLeft: rowBox.left,
                  iconLeft: icon.left,
                  faceRight,
                  digitsLeft: digits.left,
                  iconMidY,
                  digitsMidY,
                })
              }
            }
            return bad
          })
          expect(violations).toEqual([])
        }
        if (width >= 768) {
          await chooseView(/排列/u, '左右')
          const left = lines.getByRole('region', { name: '修改前代码' })
          const right = lines.getByRole('region', { name: '修改后代码' })
          await left.waitFor()
          expect(await lines.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
          await gutterClearOfNumbers()
          await reachEnd(left, old)
          await reachEnd(right, added)
          await chooseView(/自动换行/u, '开')
          await wrapped()
          await gutterClearOfNumbers()
          const bounds = await lines.locator('.diff-split-side').evaluateAll(sides =>
            sides.map(side =>
              Array.from(side.querySelectorAll('.diff-side-row'), row => {
                const { top, bottom } = row.getBoundingClientRect()
                return [top, bottom]
              }),
            ),
          )
          expect(bounds).toHaveLength(2)
          expect(bounds[0]).toEqual(bounds[1])
          await capture('split-wrap')
          const editor = lines.getByRole('textbox', { name: '反馈', exact: true })
          const old1002 = lines.getByRole('button', { name: '反馈修改前第 1,002 行', exact: true })
          await old1002.click()
          // Clicking the sole picked line again while empty toggles the selection off.
          await old1002.click()
          expect(await editor.count()).toBe(0)
          await old1002.click()
          await lines.getByRole('button', { name: '反馈修改前第 1,001 行', exact: true }).click({ modifiers: ['Shift'] })
          await lines.getByText('第 1,001–1,002 行（修改前）', { exact: true }).waitFor()
          expect(await left.locator('[data-mark="selected"]').count()).toBe(2)
          expect(await right.locator('[data-mark="selected"]').count()).toBe(0)
          await page.keyboard.press('Escape')
          expect(await panel.isVisible()).toBe(true)
          expect(await editor.count()).toBe(0)
          if (width >= 1024 && (engine === 'chromium' || MAC_BROWSER)) {
            await expect.poll(() => old1002.evaluate(el => document.activeElement === el)).toBe(true)
          }
          await lines.getByRole('button', { name: '反馈第 1,002 行', exact: true }).click()
          await editor.fill('keep this draft')
          // Adjusting the selected range upward or downward after typing must never discard the draft.
          await lines.getByRole('button', { name: '反馈第 1,001 行', exact: true }).click({ modifiers: ['Shift'] })
          await lines.getByText('第 1,001–1,002 行', { exact: true }).waitFor()
          expect(await editor.inputValue()).toBe('keep this draft')
          await lines.getByRole('button', { name: '反馈第 1,003 行', exact: true }).click({ modifiers: ['Shift'] })
          await lines.getByText('第 1,002–1,003 行', { exact: true }).waitFor()
          expect(await editor.inputValue()).toBe('keep this draft')
          await chooseView(/排列/u, '上下')
          expect(await editor.inputValue()).toBe('keep this draft')
          if (width === 1440) {
            await chooseView(/排列/u, '自动')
            await page.getByRole('button', { name: '铺满', exact: true }).click()
            await settleShell(page)
            await expect.poll(() => lines.getAttribute('data-layout')).toBe('split')
            expect(await editor.inputValue()).toBe('keep this draft')
            // In wide split view, a right-pane note card aligns under the right column rather than the far-left margin.
            const alignedUnderRight = await lines.evaluate(root => {
              const card = root.querySelector<HTMLElement>('.changes-comment[data-side="new"]')
              const rightPane = root.querySelectorAll<HTMLElement>('.diff-split-side')[1]
              return Boolean(card && rightPane && card.getBoundingClientRect().left >= rightPane.getBoundingClientRect().left - 1)
            })
            expect(alignedUnderRight).toBe(true)
            await panel.getByRole('button', { name: '文件树', exact: true }).click()
            await settleShell(page)
            await wrapped()
            await gutterClearOfNumbers()
            await page.getByRole('button', { name: '还原', exact: true }).click()
            await settleShell(page)
            await expect.poll(() => lines.getAttribute('data-layout')).toBe('unified')
            expect(await editor.inputValue()).toBe('keep this draft')
          }
          await editor.press('Escape')
        } else await chooseView(/自动换行/u, '开')
        await wrapped()
        await gutterClearOfNumbers()
        await capture('unified-wrap')
        await chooseView(/自动换行/u, '关')
        await gutterClearOfNumbers()
        await reachEnd(lines, old)
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width)
        await context.close()
      }
    } finally {
      await browser.close()
      await host.close()
    }
  },
)

it('keeps a very long list quick: a window of tree rows, a page of file rows, each diff read on demand', async () => {
  const host = await startTestHost({ demo: false, plugins: [writer] })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const sessionId = await session(host)
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    let count = 0,
      detailReads = 0
    await page.route(/\/link\/api\/tasks\/[^/]+\/changes(\/(file|turns))?(\?|$)/u, route => {
      const url = new URL(route.request().url())
      if (url.pathname.endsWith('/turns')) return route.fulfill({ json: { turns: [settled()] } })
      if (url.pathname.endsWith('/file')) {
        detailReads++
        return route.fulfill({ json: DETAIL(FILES[1]!) })
      }
      const files = Array.from({ length: count }, (_, at) => file(`src/group-${Math.floor(at / 50)}/file-${at}.ts`))
      return route.fulfill({ json: turnList({ files, totals: { files: count, add: count, del: count } }) })
    })
    await openBrowser(page, host, sessionId)
    for (const size of [400, 1000, 5000, 20000]) {
      count = size
      detailReads = 0
      await reopen(page, sessionId)
      const started = Date.now()
      await showChanges(page)
      await page.locator('.changes-file').first().waitFor()
      const ready = Date.now() - started
      const panel = page.locator('.changes-panel')
      const treeShown = await panel.getByRole('button', { name: '文件树', exact: true }).getAttribute('aria-pressed')
      if (treeShown !== 'true') await panel.getByRole('button', { name: '文件树', exact: true }).click()
      await panel.locator('.changes-tree').waitFor()
      const treeRows = await panel.locator('.changes-tree-row').count()
      expect(ready, `panel with ${size} files`).toBeLessThan(5000)
      expect(await panel.locator('.changes-file').count()).toBeLessThanOrEqual(150)
      expect(treeRows).toBeLessThanOrEqual(400)
      expect(detailReads).toBeLessThanOrEqual(1)
      if (size >= 1000) expect(detailReads).toBe(0)
      await panel.getByRole('button', { name: '文件树', exact: true }).click()
    }
    await context.close()
  } finally {
    await browser.close()
    await host.close()
  }
})

it('draws every state at three widths in both themes', async () => {
  const host = await startTestHost({ demo: false, plugins: [writer] })
  const browser = await chromium.launch(browserLaunchOptions())
  await mkdir(OUT, { recursive: true })
  try {
    const sessionId = await session(host)
    for (const [viewport, width, height, theme] of [
      ['phone', 390, 844, 'light'],
      ['tablet', 768, 1024, 'dark'],
      ['desktop', 1440, 900, 'light'],
      ['desktop', 1440, 900, 'dark'],
    ] as const) {
      const context = await browser.newContext({ viewport: { width, height }, colorScheme: theme, locale: 'zh-CN', hasTouch: width < 768 })
      const page = await context.newPage()
      page.setDefaultTimeout(15_000)
      let frame = FRAMES[0]!
      await page.route(/\/link\/api\/tasks\/[^/]+\/changes(\/(file|turns))?(\?|$)/u, route => {
        const url = new URL(route.request().url())
        if (url.pathname.endsWith('/turns')) return route.fulfill({ json: { turns: frame.turns ?? [settled()] } })
        if (url.pathname.endsWith('/file')) {
          const changed = frame.list.files.find(item => item.path === url.searchParams.get('path')) ?? FILES[1]!
          return route.fulfill({ json: DETAIL(changed) })
        }
        return route.fulfill({ json: frame.list })
      })
      await page.route(/\/link\/api\/tasks\/[^/]+\/turns\/[^/]+\/undo$/u, route => {
        // The list the Host answers after an undo: the row then offers 恢复, and the receipt stands above it.
        frame = {
          ...frame,
          list: turnList({ undone: true, undo: { available: false, reason: 'undone' }, redo: { available: true } }),
          turns: [settled({ undone: true })],
        }
        return route.fulfill({ json: RECEIPT })
      })
      await openBrowser(page, host, sessionId)
      for (const next of FRAMES) {
        frame = next
        await reopen(page, sessionId)
        await showChanges(page)
        const panel = page.locator('.changes-panel')
        await panel.locator('.changes-scope-row').waitFor()
        if (next.list.scope === 'uncommitted') {
          await panel.locator('.changes-scope-button').click()
          await page.getByRole('menuitemradio', { name: /未提交/u }).click()
        }
        if (next.press === 'receipt' || next.press === 'warning') await panel.getByRole('button', { name: '撤销本轮', exact: true }).click()
        if (next.press === 'receipt') await page.getByRole('button', { name: '撤销本轮', exact: true }).last().click()
        if (next.press === 'scope') await panel.locator('.changes-scope-button').click()
        if (next.press === 'maximise' && width >= 768) await page.getByRole('button', { name: '铺满', exact: true }).click()
        if (next.press === 'tree' && width >= 768) await panel.getByRole('button', { name: '文件树', exact: true }).click()
        await page.waitForTimeout(350)
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
        expect(overflow, `${next.name} at ${width}`).toBeLessThanOrEqual(0)
        // A path gives up folders only when it really does not fit.
        const needlesslyCut = await panel.locator('.changes-path[title]').evaluateAll(paths =>
          paths.flatMap(path => {
            const shown = path.textContent
            if (!shown.startsWith('…')) return []
            path.textContent = path.getAttribute('title')
            const fits = path.scrollWidth <= path.clientWidth + 1
            path.textContent = shown
            return fits ? [shown] : []
          }),
        )
        expect(needlesslyCut, `${next.name} at ${width}`).toEqual([])
        await page.screenshot({ path: join(OUT, `${next.name}--${viewport}--${theme}.png`) })
      }
      await context.close()
    }
    expect(existsSync(join(OUT, 'list--desktop--light.png'))).toBe(true)
  } finally {
    await browser.close()
    await host.close()
  }
})

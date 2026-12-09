import { chromium, type Browser, type Locator, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { TaskDetail } from '@latch-code/protocol'
import { FAKE_ACP_AGENT, installFakeGh, type TestDevice } from '@latch-code/testkit'
import { browserLaunchOptions, enrollBrowser } from './helpers/browser.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { noHorizontalOverflow, openPanelTab, openSession, reachable, settleShell, showTooltip } from './helpers/layout.ts'
import { promptValue } from './helpers/prompt.ts'

const OUT = 'test-results/pr-checks'
const SLOW = { timeout: 30_000 }

async function shot(page: Page, name: string) {
  await mkdir(OUT, { recursive: true })
  await page.waitForTimeout(250)
  await page.screenshot({ path: join(OUT, `${name}.png`) })
}

/** The state in light and dark, and at 768 when asked; the page comes back as it was. */
async function shots(page: Page, name: string, tablet = false) {
  const { width, height } = page.viewportSize()!
  await shot(page, `${name}--${width}--light`)
  await page.emulateMedia({ colorScheme: 'dark' })
  await shot(page, `${name}--${width}--dark`)
  if (tablet) {
    await page.setViewportSize({ width: 768, height: 1024 })
    await shot(page, `${name}--768--dark`)
    await page.emulateMedia({ colorScheme: 'light' })
    await shot(page, `${name}--768--light`)
    await page.setViewportSize({ width, height })
  }
  await page.emulateMedia({ colorScheme: 'light' })
}

async function choose(page: Page, sessionId: string) {
  await page.locator('.app-shell').waitFor()
  await settleShell(page)
  await openSession(page, sessionId)
}

async function openBrowser(browser: Browser, host: TestHost, owner: TestDevice, sessionId: string, width: number, height: number) {
  const context = await browser.newContext({
    viewport: { width, height },
    locale: 'zh-CN',
    ...(width < 768 ? { isMobile: true, hasTouch: true } : {}),
  })
  const page = await context.newPage()
  page.setDefaultTimeout(15_000)
  const name = `PR ${randomUUID()}`
  await enrollBrowser(page, host, { name, scopes: ['admin'] })
  const devices = await owner.json<{ devices: Array<{ id: string; name: string }> }>('devices')
  const id = devices.devices.find(item => item.name === name)!.id
  expect((await owner.confirmed(`devices/${id}`, { method: 'PATCH', body: { dataScope: 'all' } })).status).toBe(200)
  await page.reload()
  await choose(page, sessionId)
  return { context, page, deviceId: id }
}

async function openDelivery(page: Page): Promise<Locator> {
  const tab = page.getByRole('tab', { name: '交付', exact: true })
  if (!(await tab.isVisible())) {
    // A session opens with its panel already showing 概要 where there is room (382abe25): the toggle would shut it.
    const toggle = page.getByRole('button', { name: '侧边面板', exact: true }).first()
    if ((await toggle.getAttribute('aria-pressed')) !== 'true') await toggle.click()
    await openPanelTab(page, '交付')
  } else await tab.click()
  const panel = page.locator('.delivery-panel').filter({ visible: true })
  await panel.waitFor()
  return panel
}

const comeBack = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event('focus')))

it('creates a PR through a fake gh, binds an open one instead of a second, and brings checks and reviews back into the draft', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'latch-pr-e2e-'))
  const home = join(scratch, 'home')
  await mkdir(home)
  const gh = await installFakeGh(join(scratch, 'gh'))
  let pollFollow!: () => Promise<void>
  const host = await startTestHost({
    demo: false,
    gitDelivery: {
      home,
      registerPoll: poll => {
        pollFollow = poll
      },
      // Tokens the Host holds never reach gh: the fake records a violation if they do.
      hostEnv: { HOME: home, USER: 'tester', PATH: '/usr/bin:/bin', TMPDIR: scratch, GH_TOKEN: 'ghp_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' },
      shell: gh.shell,
    },
  })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const env = { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: '1' }
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: host.workspaceRoot, env, stdio: ['ignore', 'pipe', 'pipe'] })
        .toString('utf8')
        .trim()
    const bare = join(scratch, 'remote.git')
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare], { env })
    git('init', '-q', '-b', 'main')
    git('config', 'user.name', 'Tester')
    git('config', 'user.email', 'tester@example.invalid')
    // The fake agent's edits stay out of the way of the PR step.
    await appendFile(join(host.workspaceRoot, '.git', 'info', 'exclude'), 'agent-edit.txt\ncommand-edit.txt\n')
    git('commit', '-q', '--allow-empty', '-m', 'first')
    // GitHub by name, a local bare repository in fact: nothing leaves this computer.
    git('remote', 'add', 'origin', 'https://github.com/acme/widgets.git')
    git('config', 'remote.origin.pushurl', bare)
    git('push', '-q', '-u', 'origin', 'main')
    git('switch', '-q', '-c', 'feat/currency-filter')
    git('commit', '-q', '--allow-empty', '-m', 'Add a currency filter to transactions')
    git('push', '-q', '-u', 'origin', 'feat/currency-filter')

    const owner = await host.enroll({ listener: 'unix' })
    expect(
      (
        await owner.confirmed('agents', {
          method: 'POST',
          body: { id: 'fake', name: 'Fake', command: process.execPath, args: [FAKE_ACP_AGENT] },
        })
      ).status,
    ).toBe(201)
    const start = async () => {
      const created = await owner.confirmed('tasks', {
        method: 'POST',
        body: { prompt: 'shell-edit', requestId: randomUUID(), mode: 'agent', harnessId: 'fake', workspaceId: 'default' },
      })
      const { sessionId } = (await created.json()) as { sessionId: string }
      await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status, SLOW).toBe('idle')
      return sessionId
    }
    const first = await start()
    const second = await start()

    const desk = await openBrowser(browser, host, owner, first, 1440, 900)
    const page = desk.page
    const panel = await openDelivery(page)
    const primary = panel.locator('.delivery-foot .ui-button[data-variant="primary"]')
    const section = panel.getByRole('region', { name: 'PR', exact: true })
    await expect.poll(() => primary.innerText(), SLOW).toBe('创建 PR')
    // The title defaults to the last commit's subject, the base to the repository's default branch.
    expect(await section.getByLabel('标题').getAttribute('placeholder')).toBe('Add a currency filter to transactions')
    expect(await section.getByLabel('合入').getAttribute('placeholder')).toBe('main')
    await section.getByLabel('正文').fill('Closes #4')
    await shots(page, 'create', true)

    await primary.click()
    const row = section.locator('.delivery-pr')
    await row.getByText('#1').waitFor()
    await row.getByText('开启', { exact: true }).waitFor()
    expect(await row.getByRole('link', { name: '打开' }).getAttribute('href')).toBe('https://github.com/acme/widgets/pull/1')
    expect(await row.getByRole('link', { name: '打开' }).getAttribute('target')).toBe('_blank')
    await section.getByText('没有检查').waitFor()
    expect(await primary.count()).toBe(0)
    expect(await gh.bodies()).toEqual(['Closes #4'])
    const creates = async () => (await gh.calls()).filter(args => args[0] === 'pr' && args[1] === 'create').length
    expect(await creates()).toBe(1)
    await shots(page, 'bound')

    // Another session on the same branch: 创建 PR finds the open one and binds it, nothing is created twice.
    await choose(page, second)
    const other = await openDelivery(page)
    await expect.poll(() => other.locator('.delivery-foot .ui-button[data-variant="primary"]').innerText(), SLOW).toBe('创建 PR')
    await other.locator('.delivery-foot .ui-button[data-variant="primary"]').click()
    await other.locator('.delivery-pr').getByText('#1').waitFor()
    expect(await creates()).toBe(1)
    await choose(page, first)
    await openDelivery(page)
    // Following starts on 只提醒; the mode is said beside 停止跟进 once it runs.
    expect(
      await section
        .getByRole('radiogroup', { name: '跟进方式', exact: true })
        .getByRole('radio', { name: '只提醒', exact: true })
        .getAttribute('aria-checked'),
    ).toBe('true')
    await section.getByRole('button', { name: '开始跟进', exact: true }).click()
    await section.getByRole('button', { name: '停止跟进', exact: true }).waitFor()
    await section.getByText('正在跟进 · 只提醒', { exact: true }).waitFor()
    await page.getByRole('button', { name: '侧边面板', exact: true }).first().click()
    await panel.waitFor({ state: 'hidden' })

    // A failing check: its log, read on request, and into the draft fenced with the check's name; nothing is sent.
    const head = git('rev-parse', 'HEAD')
    await gh.update(state => {
      const pr = state.prs[0]!
      pr.headRefOid = head
      pr.reviewDecision = 'CHANGES_REQUESTED'
      pr.statusCheckRollup = [
        {
          __typename: 'CheckRun',
          name: 'lint',
          workflowName: 'CI',
          status: 'COMPLETED',
          conclusion: 'SUCCESS',
          startedAt: '2026-11-12T10:00:00Z',
          completedAt: '2026-11-12T10:00:41Z',
        },
        {
          __typename: 'CheckRun',
          name: 'test (node 24)',
          workflowName: 'CI',
          status: 'COMPLETED',
          conclusion: 'FAILURE',
          startedAt: '2026-11-12T10:00:00Z',
          completedAt: '2026-11-12T10:01:12Z',
          detailsUrl: 'https://github.com/acme/widgets/actions/runs/7/job/42',
        },
        { __typename: 'CheckRun', name: 'docs', workflowName: 'CI', status: 'COMPLETED', conclusion: 'SKIPPED' },
      ]
      state.logs['42'] = [
        'test (node 24)\tRun tests\t2026-11-12T10:01:10.0000000Z FAIL src/api/transactions.test.ts > rounds JPY to 0 decimals',
        'test (node 24)\tRun tests\t2026-11-12T10:01:10.0000000Z   expected "¥1,235", received "¥1,234.50"',
        'test (node 24)\tRun tests\t2026-11-12T10:01:11.0000000Z ##[error]Process completed with exit code 1.',
      ].join('\n')
      pr.reviews = [
        { author: { login: 'reviewer' }, state: 'CHANGES_REQUESTED', body: 'Round JPY to whole yen.', submittedAt: '2026-11-12T10:05:00Z' },
      ]
      pr.lineComments = [
        {
          user: { login: 'reviewer' },
          path: 'src/filters/CurrencyFilter.tsx',
          line: 18,
          body: "'formatCode' is declared but never used",
          created_at: '2026-11-12T10:06:00Z',
        },
        {
          user: { login: 'tester' },
          path: 'src/api/currency.ts',
          line: 27,
          body: 'Cover currencies without fractional units.',
          created_at: '2026-11-12T10:07:00Z',
        },
      ]
    })
    await pollFollow()
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
    const feedback = page.getByRole('button', { name: '查看反馈', exact: true })
    await feedback.waitFor()
    await shots(page, 'follow-when-panel-closed', true)
    await feedback.click()
    await panel.waitFor()
    await section.getByRole('button', { name: '停止跟进', exact: true }).click()
    await section.getByRole('button', { name: '开始跟进', exact: true }).waitFor()
    await section.getByRole('button', { name: '刷新' }).click()
    const failing = section.locator('.delivery-check[data-state="fail"]')
    await failing.getByText('test (node 24)').waitFor()
    await section.locator('.delivery-check[data-state="pass"]').getByText('0:41').waitFor()
    await section.locator('.delivery-check[data-state="skipped"]').getByText('跳过').waitFor()
    await panel.locator('.delivery-foot').getByText('检查失败').waitFor()
    await row.getByText('要求修改').waitFor()

    const draft = page.locator('.composer .composer-input [role="textbox"]').first()
    const comment = section.getByRole('article', { name: 'reviewer · src/filters/CurrencyFilter.tsx:18' })
    const anotherComment = section.getByRole('article', { name: 'tester · src/api/currency.ts:27' })
    const checkPick = failing.getByRole('checkbox', { name: '选择 CI · test (node 24)' })
    const commentPick = comment.getByRole('checkbox', { name: '选择 reviewer · src/filters/CurrencyFilter.tsx:18' })
    const anotherPick = anotherComment.getByRole('checkbox', { name: '选择 tester · src/api/currency.ts:27' })
    const batch = (count: number) => section.getByRole('button', { name: `将 ${count} 项加入草稿` })
    const existingDraft = '先保留这段草稿。\n再检查日元取整。'
    const commentQuote = "PR #1 · reviewer · src/filters/CurrencyFilter.tsx:18：\n\n```text\n'formatCode' is declared but never used\n```"
    const messages = (await owner.json<TaskDetail>(`tasks/${first}`)).messages.length
    await draft.fill(existingDraft)
    await checkPick.press('Space')
    await commentPick.check()
    await anotherPick.check()
    await anotherPick.uncheck()
    await batch(2).waitFor()
    await anotherPick.check()
    const logReadsBeforeBatch = (await gh.calls()).filter(args => args[0] === 'run' && args[1] === 'view').length
    await shots(page, 'feedback-selected')
    await batch(3).click()
    await expect
      .poll(() => promptValue(draft), SLOW)
      .toBe(
        [
          existingDraft,
          `PR #1 的检查 test (node 24) 失败（${head.slice(0, 7)}）`,
          commentQuote,
          'PR #1 · tester · src/api/currency.ts:27：\n\n```text\nCover currencies without fractional units.\n```',
        ].join('\n\n'),
      )
    expect((await owner.json<TaskDetail>(`tasks/${first}`)).messages.length).toBe(messages)
    expect((await gh.calls()).filter(args => args[0] === 'run' && args[1] === 'view').length).toBe(logReadsBeforeBatch)
    expect(await checkPick.isChecked()).toBe(false)
    expect(await commentPick.isChecked()).toBe(false)
    expect(await anotherPick.isChecked()).toBe(false)
    await draft.fill('')

    // The same feedback survives refresh and reordering. A comment whose words changed must be picked again.
    await checkPick.check()
    await commentPick.check()
    await anotherPick.check()
    await gh.update(state => {
      const pr = state.prs[0]
      pr.lineComments = [
        { user: { login: 'reviewer' }, path: 'src/api/currency.ts', line: 2, body: 'Earlier note.', created_at: '2026-11-12T10:04:00Z' },
        pr.lineComments[0],
        { ...pr.lineComments[1], body: 'Also cover currencies with three fractional digits.' },
      ]
    })
    await section.getByRole('button', { name: '刷新' }).click()
    await anotherComment.getByText('Also cover currencies with three fractional digits.').waitFor()
    await batch(2).waitFor()
    expect(await checkPick.isChecked()).toBe(true)
    expect(await commentPick.isChecked()).toBe(true)
    expect(await anotherPick.isChecked()).toBe(false)

    await gh.update(state => {
      const pr = state.prs[0]
      pr.lineComments.push(pr.lineComments[1])
    })
    await section.getByRole('button', { name: '刷新' }).click()
    await expect.poll(() => comment.count(), SLOW).toBe(2)
    await batch(1).waitFor()
    expect(await commentPick.first().isChecked()).toBe(false)
    expect(await commentPick.last().isChecked()).toBe(false)
    await gh.update(state => {
      state.prs[0].lineComments.pop()
    })
    await section.getByRole('button', { name: '刷新' }).click()
    await expect.poll(() => comment.count(), SLOW).toBe(1)
    expect(await commentPick.isChecked()).toBe(false)

    // A different session bound to the very same PR never inherits its selection or draft.
    await draft.fill(existingDraft)
    await choose(page, second)
    await openDelivery(page)
    await commentPick.waitFor()
    expect(await commentPick.isChecked()).toBe(false)
    expect(await promptValue(draft)).toBe('')
    await choose(page, first)
    await openDelivery(page)
    await commentPick.waitFor()
    expect(await commentPick.isChecked()).toBe(false)
    expect(await promptValue(draft)).toBe(existingDraft)
    await draft.fill('')

    await failing.getByRole('button', { name: '查看日志' }).click()
    const log = section.getByLabel('test (node 24) 的日志')
    await expect.poll(() => log.innerText(), SLOW).toContain('rounds JPY to 0 decimals')
    expect(await log.innerText()).toContain('error: Process completed with exit code 1.')
    expect(await log.innerText()).not.toContain('2026-11-12T')
    await shots(page, 'check-failed', true)
    // A tablet has no room for the panel beside the conversation: back at 1440 it opens again and reads afresh, with
    // no log open.
    if (!(await log.isVisible())) {
      await failing.getByRole('button', { name: '查看日志' }).click()
      await expect.poll(() => log.innerText(), SLOW).toContain('rounds JPY to 0 decimals')
    }
    await checkPick.check()
    await section.locator('.delivery-log').getByRole('button', { name: '加入对话' }).click()
    await expect.poll(() => promptValue(draft), SLOW).toContain(`PR #1 的检查 test (node 24) 失败（${head.slice(0, 7)}）：`)
    expect(await checkPick.isChecked()).toBe(false)
    expect(await promptValue(draft)).toContain('```text\n[Run tests]\nFAIL src/api/transactions.test.ts')
    expect((await owner.json<TaskDetail>(`tasks/${first}`)).messages.length).toBe(messages)
    await draft.fill('')

    // Reviews and comments, read-only, each into the draft with its author and place.
    await comment.getByText("'formatCode' is declared but never used").waitFor()
    await section.getByRole('article', { name: 'reviewer · 要求修改' }).getByText('Round JPY to whole yen.').waitFor()
    await comment.getByRole('button', { name: '加入对话' }).click()
    await expect.poll(() => promptValue(draft), SLOW).toBe(commentQuote)
    await draft.fill('')
    await shots(page, 'reviews')

    // A cached log and an authorized response already in flight both expire on a scope reduction, even on the same SHA.
    await gh.update(state => {
      const pr = state.prs[0]!
      pr.statusCheckRollup = [
        ...pr.statusCheckRollup,
        {
          __typename: 'CheckRun',
          name: 'late check',
          status: 'COMPLETED',
          conclusion: 'FAILURE',
          detailsUrl: 'https://github.com/acme/widgets/actions/runs/7/job/43',
        },
      ]
      state.logs['43'] = 'late check\tTest\t2026-11-12T10:01:11.0000000Z Previous authorized result.\n'
    })
    await section.getByRole('button', { name: '刷新' }).click()
    const lateCheck = section.locator('.delivery-check').filter({ hasText: 'late check' })
    const openLog = lateCheck.getByRole('button', { name: '查看日志' })
    const logPath = `**/link/api/tasks/${first}/git/pr/checks/43/log`
    let release!: () => void
    let finish!: () => void
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    const finished = new Promise<void>(resolve => {
      finish = resolve
    })
    let authorized: number | undefined
    await page.route(logPath, async route => {
      try {
        const response = await route.fetch()
        authorized = response.status()
        await gate
        // The page may already have aborted the intercepted request.
        await route.fulfill({ response }).catch(() => {})
      } finally {
        finish()
      }
    })
    try {
      await openLog.click()
      await expect.poll(() => authorized, SLOW).toBe(200)
      await log.waitFor()
      await checkPick.check()
      await commentPick.check()
      await batch(2).waitFor()
      await owner.json(`devices/${desk.deviceId}`, { method: 'PATCH', body: { dataScope: 'work' } })
      await panel.getByText('这台设备看不到会话文件夹里的文件').waitFor()
      await log.waitFor({ state: 'hidden' })
      await comment.waitFor({ state: 'hidden' })
      await checkPick.waitFor({ state: 'hidden' })
      await batch(2).waitFor({ state: 'hidden' })
      expect((await owner.confirmed(`devices/${desk.deviceId}`, { method: 'PATCH', body: { dataScope: 'all' } })).status).toBe(200)
      await openLog.waitFor()
      await commentPick.waitFor()
      expect(await checkPick.isChecked()).toBe(false)
      expect(await commentPick.isChecked()).toBe(false)
      await expect.poll(() => openLog.getAttribute('aria-expanded'), SLOW).toBe('false')
      expect(await log.count()).toBe(0)
    } finally {
      release()
      if (authorized !== undefined) await finished
      await page.unroute(logPath)
    }
    await settleShell(page)
    expect(await section.locator('.delivery-log').count()).toBe(0)
    expect(await openLog.getAttribute('aria-expanded')).toBe('false')
    await gh.update(state => {
      state.logs['43'] = 'late check\tTest\t2026-11-12T10:02:11.0000000Z Fresh authorized result.\n'
    })
    await openLog.click()
    const fresh = section.getByLabel('late check 的日志')
    await expect.poll(() => fresh.innerText(), SLOW).toContain('Fresh authorized result.')
    expect(await fresh.innerText()).not.toContain('Previous authorized result.')
    // Subsequent views of the same PR exercise its original three checks.
    await gh.update(state => {
      const pr = state.prs[0]!
      pr.statusCheckRollup = pr.statusCheckRollup.slice(0, 3)
    })

    // The Agent commits again here: the checks are of the older commit until GitHub reports the new one.
    git('commit', '-q', '--allow-empty', '-m', 'Round JPY')
    await comeBack(page)
    await section.getByText('旧提交', { exact: true }).waitFor()
    await shots(page, 'stale')
    await checkPick.check()
    await commentPick.check()
    const newHead = git('rev-parse', 'HEAD')
    await gh.update(state => {
      state.prs[0].headRefOid = newHead
    })
    await section.getByRole('button', { name: '刷新' }).click()
    await section.getByText(newHead.slice(0, 7), { exact: true }).waitFor()
    expect(await checkPick.isChecked()).toBe(false)
    expect(await commentPick.isChecked()).toBe(false)

    // gh logged out, then gone: short words, the command behind the Hint.
    await gh.update(state => {
      state.loggedIn = false
    })
    await section.getByRole('button', { name: '刷新' }).click()
    await section.getByText('gh 未登录').waitFor()
    // The ⓘ is a mark whose tooltip is the detail (00d98cb1), held on touch.
    const hint = await showTooltip(
      page,
      section.locator('.delivery-line', { hasText: 'gh 未登录' }).getByRole('img', { name: '说明' }),
      (page.viewportSize()?.width ?? 0) < 768,
    )
    await hint.tip.getByText('在终端里运行 gh auth login。').waitFor()
    await shots(page, 'logged-out')
    await hint.close()
    await gh.setMissing(true)
    await section.getByRole('button', { name: '重试' }).click()
    await section.getByText('没有 gh', { exact: true }).waitFor()
    await gh.setMissing(false)
    await gh.update(state => {
      state.loggedIn = true
    })

    // A phone at 390 and 320: the same step, nothing wider than the window.
    const phone = await openBrowser(browser, host, owner, first, 390, 844)
    const small = await openDelivery(phone.page)
    const smallSection = small.getByRole('region', { name: 'PR', exact: true })
    await smallSection.locator('.delivery-check[data-state="fail"]').getByText('test (node 24)').waitFor()
    await noHorizontalOverflow(phone.page)
    await shots(phone.page, 'check-failed')
    await smallSection.locator('.delivery-check[data-state="fail"]').getByRole('button', { name: '查看日志' }).click()
    await smallSection.getByLabel('test (node 24) 的日志').waitFor()
    await noHorizontalOverflow(phone.page)
    await shots(phone.page, 'log')
    await smallSection.locator('.delivery-check[data-state="fail"]').getByRole('checkbox').check()
    await smallSection.getByRole('article', { name: 'reviewer · src/filters/CurrencyFilter.tsx:18' }).getByRole('checkbox').check()
    await smallSection.getByRole('article', { name: 'tester · src/api/currency.ts:27' }).getByRole('checkbox').check()
    const phoneBatch = smallSection.getByRole('button', { name: '将 3 项加入草稿' })
    await reachable(phoneBatch)
    await shots(phone.page, 'feedback-selected')
    await phone.page.setViewportSize({ width: 320, height: 700 })
    await noHorizontalOverflow(phone.page, small)
    await reachable(phoneBatch)
    await shots(phone.page, 'feedback-selected')
    await phoneBatch.tap()
    const phoneDraft = phone.page.locator('.composer .composer-input [role="textbox"]').first()
    await expect
      .poll(() => promptValue(phoneDraft), SLOW)
      .toContain(`PR #1 的检查 test (node 24) 失败（${newHead.slice(0, 7)}）：\n\n\`\`\`text\n[Run tests]`)
    expect(await promptValue(phoneDraft)).toContain(commentQuote)
    expect((await owner.json<TaskDetail>(`tasks/${first}`)).messages.length).toBe(messages)

    expect(await gh.violations()).toEqual([])
    expect((await gh.calls()).some(args => args.includes('auth'))).toBe(false)
    for (const item of [desk, phone]) await item.context.close()
  } finally {
    await browser.close()
    await host.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

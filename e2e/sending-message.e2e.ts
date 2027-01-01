import { randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { chromium } from '@playwright/test'
import { expect, test } from 'vitest'
import type { AppSnapshot, TaskDetail } from '@latch-code/protocol'
import type { HarnessPlugin } from '@latch-code/sdk'
import { FAKE_ACP_AGENT } from '@latch-code/testkit'
import { browserLaunchOptions, connected, enrollBrowser } from './helpers/browser.ts'
import { startTestHost } from './helpers/host.ts'
import { composerEntry, noHorizontalOverflow, openSession, permissionControl, permissionWords, showTooltip } from './helpers/layout.ts'
import { homeInput } from './helpers/workbench.ts'
import { promptValue } from './helpers/prompt.ts'

test('shows immediate text, delays delivery wording and retries an uncertain input with the same identity on three widths', async () => {
  const host = await startTestHost({ uiDir: resolve('dist/web') }),
    browser = await chromium.launch(browserLaunchOptions())
  try {
    const owner = await host.enroll({ listener: 'unix' })
    for (const width of [1440, 768, 390]) {
      const title = `发送状态 ${width}`
      const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: { prompt: title, requestId: randomUUID() },
      })
      const path = `tasks/${sessionId}`
      await expect.poll(async () => (await owner.json<TaskDetail>(path)).summary.status).toBe('idle')
      const context = await browser.newContext({
          viewport: { width, height: 960 },
          colorScheme: width === 390 ? 'dark' : 'light',
          reducedMotion: 'reduce',
        }),
        page = await context.newPage()
      await enrollBrowser(page, host, { name: `发送 ${width}` })
      await page.keyboard.press('Meta+k')
      const palette = page.getByRole('dialog', { name: '命令面板', exact: true })
      await palette.getByRole('searchbox').fill(title)
      await palette.getByRole('option', { name: title, exact: true }).click()
      let release!: () => void
      const delayed = new Promise<void>(resolve => {
          release = resolve
        }),
        requests: Array<{ prompt: string; requestId: string }> = []
      let count = 0
      await page.route(`**/link/api/${path}/prompt`, async route => {
        count++
        requests.push(route.request().postDataJSON() as { prompt: string; requestId: string })
        if (count === 1) {
          await delayed
          await route.continue()
        } else if (count === 2) await route.abort('failed')
        else await route.continue()
      })
      const input = page.getByRole('textbox', { name: '继续对话', exact: true })
      const text = `慢请求 ${width}`
      await input.fill(text)
      await input.press('Enter')
      const pending = page.locator('.sending-message').filter({ visible: true })
      await expect.poll(() => pending.isVisible()).toBe(true)
      expect(await pending.getByText(text, { exact: true }).isVisible()).toBe(true)
      await expect.poll(() => pending.getByText('发送中…', { exact: true }).isVisible()).toBe(true)
      expect((await owner.json<TaskDetail>(path)).messages.filter(message => message.text === text)).toEqual([])
      await page.screenshot({ path: `test-results/sending-${width}.png`, fullPage: true })
      release()
      await expect.poll(async () => (await owner.json<TaskDetail>(path)).messages.some(message => message.text === text)).toBe(true)
      await expect.poll(async () => (await owner.json<TaskDetail>(path)).summary.status).toBe('idle')
      await expect.poll(() => pending.count()).toBe(0)
      expect(await page.locator('.user-bubble').getByText(text, { exact: true }).count()).toBe(1)
      await expect.poll(() => page.getByRole('button', { name: '发送', exact: true }).isVisible()).toBe(true)
      const unknown = `断线后的提交 ${width}`
      await input.fill(unknown)
      await input.press('Enter')
      await expect.poll(() => pending.getByText('未确认送达', { exact: false }).isVisible()).toBe(true)
      expect((await owner.json<TaskDetail>(path)).messages.some(message => message.text === unknown)).toBe(false)
      await page.screenshot({ path: `test-results/sending-unknown-${width}.png`, fullPage: true })
      expect(await page.getByRole('button', { name: '重试这次提交', exact: true }).count()).toBe(1)
      await page.getByRole('button', { name: '重试这次提交', exact: true }).click()
      await expect.poll(() => requests.length).toBe(3)
      expect(requests[2]).toEqual(requests[1])
      await expect
        .poll(async () => (await owner.json<TaskDetail>(path)).messages.filter(message => message.text === unknown).length)
        .toBe(1)
      await expect.poll(() => pending.count()).toBe(0)
      expect(await page.locator('.user-bubble').getByText(unknown, { exact: true }).count()).toBe(1)
      await context.close()
    }
  } finally {
    await browser.close()
    await host.close()
  }
}, 60_000)

test('a slow or unconfirmed message stays isolated to its own session, lets another session send concurrently, and syncs across windows', async () => {
  const host = await startTestHost({ uiDir: resolve('dist/web') }),
    browser = await chromium.launch(browserLaunchOptions())
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const start = async (title: string) => {
      const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: { prompt: title, requestId: randomUUID() },
      })
      await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status).toBe('idle')
      return sessionId
    }
    const home = await start('发出去的会话')
    const elsewhere = await start('另一个会话')
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, reducedMotion: 'reduce' }),
      page = await context.newPage()
    await enrollBrowser(page, host, { name: '未确认' })
    let releaseFirst!: () => void
    const holdFirst = new Promise<void>(resolve => {
      releaseFirst = resolve
    })
    let aborted = false
    await page.route(`**/link/api/tasks/${home}/prompt`, async route => {
      if (aborted) return route.continue()
      aborted = true
      await holdFirst
      return route.abort('failed')
    })
    await page.locator(`[data-task-id="${home}"]`).first().click()
    const input = page.getByRole('textbox', { name: '继续对话', exact: true })
    await input.fill('断线的消息')
    await input.press('Enter')
    const sendingBubble = page.locator('.sending-message').filter({ visible: true })
    await expect.poll(() => sendingBubble.isVisible()).toBe(true)

    // Switch to another session while home is still in flight: no lock, no pending placeholder, and sending works immediately.
    await page.locator(`[data-task-id="${elsewhere}"]`).first().click()
    await page.locator('.user-bubble').getByText('另一个会话', { exact: true }).waitFor()
    const row = page.locator('.pending-submission').filter({ visible: true })
    expect(await row.count()).toBe(0)
    expect(await input.getAttribute('placeholder')).not.toBe('等待确认上一条提交…')
    await input.fill('并发发送的消息')
    await input.press('Enter')
    await expect
      .poll(
        async () =>
          (await owner.json<TaskDetail>(`tasks/${elsewhere}`)).messages.filter(message => message.text === '并发发送的消息').length,
      )
      .toBe(1)
    await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${elsewhere}`)).summary.status).toBe('idle')

    // Now the in-flight request for home fails uncertainly: elsewhere stays completely unaffected.
    releaseFirst()
    await page.waitForTimeout(200)
    expect(await row.count()).toBe(0)
    expect(await input.getAttribute('placeholder')).not.toBe('等待确认上一条提交…')

    // Returning to home shows its own unconfirmed card, and another window opened to home mirrors and clears it together.
    await page.locator(`[data-task-id="${home}"]`).first().click()
    await row.getByRole('button', { name: '重试这次提交', exact: true }).waitFor()
    const other = await context.newPage()
    await other.goto(page.url())
    await other.locator(`[data-task-id="${home}"]`).first().click()
    const otherRow = other.locator('.pending-submission').filter({ visible: true })
    await otherRow.waitFor()

    await row.getByRole('button', { name: '重试这次提交', exact: true }).click()
    await expect
      .poll(async () => (await owner.json<TaskDetail>(`tasks/${home}`)).messages.filter(message => message.text === '断线的消息').length)
      .toBe(1)
    await expect.poll(() => row.count()).toBe(0)
    await page.locator(`[data-task-id="${elsewhere}"]`).first().click()
    expect(await row.count()).toBe(0)
    await expect.poll(() => otherRow.count()).toBe(0)
    await context.close()
  } finally {
    await browser.close()
    await host.close()
  }
}, 60_000)

// Acceptance screenshots go where the person running it says, else beside the other test results.
const SHOTS = resolve(process.env.LATCH_PENDING_SHOTS ?? 'test-results/pending-escape')

test('a retry that stays unconfirmed says why, leaves another session unlocked, and 放弃这次提交 restores its draft at home', async () => {
  const host = await startTestHost({ uiDir: resolve('dist/web') }),
    browser = await chromium.launch(browserLaunchOptions())
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const start = async (title: string) => {
      const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: { prompt: title, requestId: randomUUID() },
      })
      await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status).toBe('idle')
      return sessionId
    }
    for (const width of [1440, 390]) {
      const home = await start(`卡住的会话 ${width}`)
      await start(`旁边的会话 ${width}`)
      const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: 'reduce' }),
        page = await context.newPage()
      await enrollBrowser(page, host, { name: `放弃 ${width}` })
      const requests: Array<{ requestId: string; prompt: string }> = []
      // The Host keeps answering with its own 5xx, as a Harness that times out every time does.
      let failing = true
      await page.route(`**/link/api/tasks/${home}/prompt`, async route => {
        requests.push(route.request().postDataJSON() as { requestId: string; prompt: string })
        if (!failing) return route.continue()
        return route.fulfill({
          status: 504,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'agent-timeout', message: '夹具：Agent 停止响应' }),
        })
      })
      const open = async (title: string) => {
        await page.keyboard.press('Meta+k')
        const palette = page.getByRole('dialog', { name: '命令面板', exact: true })
        await palette.getByRole('searchbox').fill(title)
        await palette.getByRole('option', { name: title, exact: true }).click()
        await expect.poll(() => page.getByRole('dialog').count()).toBe(0)
        await page.locator('.user-bubble').getByText(title, { exact: true }).waitFor()
      }
      await open(`卡住的会话 ${width}`)
      const input = page.getByRole('textbox', { name: '继续对话', exact: true })
      const text = `卡住的消息 ${width}`
      await input.fill(text)
      await input.press('Enter')
      const card = page.locator('.pending-submission').filter({ visible: true })
      await card.getByText('Harness 没有在时限内答复。', { exact: true }).waitFor()
      expect(await card.getByText('夹具：Agent 停止响应', { exact: true }).count()).toBe(0)
      await card.getByRole('button', { name: '重试这次提交', exact: true }).click()
      await expect.poll(() => requests.length).toBe(2)
      expect(requests[1]).toEqual(requests[0])
      await card.getByText('Harness 没有在时限内答复。', { exact: true }).waitFor()
      if (width >= 768) {
        // A reload keeps the reason the last try heard, not a general 没有收到电脑的答复.
        await page.reload()
        await card.getByText('Harness 没有在时限内答复。', { exact: true }).waitFor()
        expect(await card.getByText('没有收到电脑的答复').count()).toBe(0)
      }
      expect(await card.getByRole('button', { name: '放弃这次提交', exact: true }).isEnabled()).toBe(true)
      // The ⓘ is a mark whose tooltip is the detail (00d98cb1), held on touch.
      const hint = await showTooltip(page, card.getByRole('img', { name: '说明', exact: true }))
      await hint.tip.getByText('再发送就是第二条消息', { exact: false }).waitFor()
      for (const scheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: scheme })
        await page.screenshot({ path: `${SHOTS}/unconfirmed-reason--${scheme}--${width}.png` })
      }
      await page.emulateMedia({ colorScheme: 'light' })
      await hint.close()

      if (width >= 768) {
        // In the session: the text goes back into the input and is sent as a new message with a new requestId.
        await card.getByRole('button', { name: '放弃这次提交', exact: true }).click()
        await expect.poll(() => card.count()).toBe(0)
        expect(await promptValue(input)).toBe(text)
      } else {
        // Another session stays completely unlocked while home is unconfirmed; returning home still lets the person abandon and resend.
        await open(`旁边的会话 ${width}`)
        expect(await card.count()).toBe(0)
        expect(await input.getAttribute('placeholder')).not.toBe('等待确认上一条提交…')
        for (const scheme of ['light', 'dark'] as const) {
          await page.emulateMedia({ colorScheme: scheme })
          await page.screenshot({ path: `${SHOTS}/elsewhere--${scheme}--${width}.png` })
        }
        await page.emulateMedia({ colorScheme: 'light' })
        expect(await promptValue(input)).toBe('')
        await open(`卡住的会话 ${width}`)
        await card.getByRole('button', { name: '放弃这次提交', exact: true }).waitFor()
        await card.getByRole('button', { name: '放弃这次提交', exact: true }).click()
        await expect.poll(() => card.count()).toBe(0)
        await expect.poll(() => promptValue(input)).toBe(text)
      }
      failing = false
      await input.press('Enter')
      await expect
        .poll(async () => (await owner.json<TaskDetail>(`tasks/${home}`)).messages.filter(message => message.text === text).length)
        .toBe(1)
      expect(requests).toHaveLength(3)
      expect(requests[2]!.requestId).not.toBe(requests[0]!.requestId)
      await expect.poll(() => card.count()).toBe(0)
      await context.close()
    }
  } finally {
    await browser.close()
    await host.close()
  }
}, 90_000)

test('a Harness that cannot start is a refusal, not an unconfirmed message: the text stays, with its reason and next steps', async () => {
  const host = await startTestHost({ uiDir: resolve('dist/web') }),
    browser = await chromium.launch(browserLaunchOptions())
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { prompt: '起不来的会话', requestId: randomUUID() },
    })
    await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status).toBe('idle')
    for (const [width, scheme] of [
      [1440, 'light'],
      [1440, 'dark'],
      [390, 'light'],
      [390, 'dark'],
    ] as const) {
      const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: scheme, reducedMotion: 'reduce' }),
        page = await context.newPage()
      await enrollBrowser(page, host, { name: `起不来 ${width} ${scheme}`, scopes: ['admin'] })
      let tries = 0
      // The Host's answer when the agent's process exits before the turn is recorded.
      await page.route(`**/link/api/tasks/${sessionId}/prompt`, route => {
        tries++
        return route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'agent-start-failed', message: 'Flaky Agent 启动失败：进程退出（退出码 1）' }),
        })
      })
      await openSession(page, sessionId)
      const input = page.getByRole('textbox', { name: '继续对话', exact: true })
      const text = `发给起不来的 Agent ${width}`
      await input.fill(text)
      await input.press('Enter')
      const notice = page.locator('.composer-stack .ui-notice').filter({ hasText: 'Harness 未能启动，消息没有发出。' })
      await notice.waitFor()
      expect(await notice.getByText('Flaky Agent 启动失败', { exact: false }).count()).toBe(0)
      await notice.getByRole('button', { name: '打开设置 › Harness', exact: true }).waitFor()
      await notice.getByRole('button', { name: '重试', exact: true }).waitFor()
      expect(await page.locator('.pending-submission').filter({ visible: true }).count()).toBe(0)
      expect(await promptValue(input)).toBe(text)
      await page.screenshot({ path: `${SHOTS}/start-failed--${scheme}--${width}.png` })
      const answered = page.waitForResponse(response => response.url().endsWith(`/tasks/${sessionId}/prompt`))
      await notice.getByRole('button', { name: '重试', exact: true }).click()
      await answered
      expect(tries).toBe(2)
      await notice.waitFor()
      await expect.poll(() => page.locator('.pending-submission').filter({ visible: true }).count()).toBe(0)
      // Clicking 关闭 dismisses the error banner while keeping the unsent draft intact.
      await notice.getByRole('button', { name: '关闭', exact: true }).click()
      await notice.waitFor({ state: 'hidden' })
      expect(await promptValue(input)).toBe(text)
      // Clearing the draft after a refusal also auto-clears the banner without requiring a separate click.
      const retried = page.waitForResponse(response => response.url().endsWith(`/tasks/${sessionId}/prompt`))
      await input.press('Enter')
      await retried
      expect(tries).toBe(3)
      await notice.waitFor()
      await input.fill('')
      await notice.waitFor({ state: 'hidden' })
      // Nothing is held for later: a reload has no unconfirmed message, here or for the next session.
      await page.reload()
      await page.locator('.app-shell').waitFor()
      expect(await page.locator('.pending-submission').filter({ visible: true }).count()).toBe(0)
      await context.close()
    }
  } finally {
    await browser.close()
    await host.close()
  }
}, 120_000)

test('only a message the Host lists by this requestId counts as delivered, from here, from another session and with attachments', async () => {
  const host = await startTestHost({ uiDir: resolve('dist/web') }),
    browser = await chromium.launch(browserLaunchOptions())
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const start = async (title: string) => {
      const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: { prompt: title, requestId: randomUUID() },
      })
      await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status).toBe('idle')
      return sessionId
    }
    const home = await start('送达核对')
    const other = await start('别处')
    const path = `tasks/${home}`
    const texts = async (text: string) => (await owner.json<TaskDetail>(path)).messages.filter(message => message.text === text).length
    // The same words are already in the session, under another requestId.
    await owner.json(`${path}/prompt`, { method: 'POST', body: { prompt: '同样的文字', requestId: randomUUID() } })
    await expect.poll(async () => (await owner.json<TaskDetail>(path)).summary.status).toBe('idle')
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, reducedMotion: 'reduce' }),
      page = await context.newPage()
    await enrollBrowser(page, host, { name: '已送达' })
    let mode: 'refuse' | 'lose' | 'publish-unknown' = 'refuse'
    let release!: () => void
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    const requests: Array<{ requestId: string; prompt: string; attachmentIds?: string[] }> = []
    await page.route(`**/link/api/${path}/prompt`, async route => {
      const body = route.request().postDataJSON() as { requestId: string; prompt: string; attachmentIds?: string[] }
      requests.push(body)
      const fail = (status: number, error: string) =>
        route.fulfill({ status, contentType: 'application/json', body: JSON.stringify({ error, message: '没有答复' }) })
      if (mode === 'refuse') return fail(502, 'bad-gateway')
      if (mode === 'lose') {
        await route.fetch()
        await gate
        return fail(504, 'gateway')
      }
      // The Host takes it, then asks for the same request again (attachment-publish-unknown); the second goes through.
      if (requests.filter(item => item.requestId === body.requestId).length > 1) return route.continue()
      await route.fetch()
      return fail(503, 'attachment-publish-unknown')
    })
    await page.locator(`[data-task-id="${home}"]`).first().click()
    const input = page.getByRole('textbox', { name: '继续对话', exact: true })
    const card = page.locator('.pending-submission').filter({ visible: true })

    // Same text, another requestId: never taken for this one.
    await input.fill('同样的文字')
    await input.press('Enter')
    await card.getByRole('button', { name: '放弃这次提交', exact: true }).waitFor()
    await card.getByRole('button', { name: '放弃这次提交', exact: true }).click()
    await expect.poll(() => card.count()).toBe(0)
    expect(await promptValue(input)).toBe('同样的文字')
    expect(await page.getByText('已送达', { exact: true }).count()).toBe(0)
    expect(await texts('同样的文字')).toBe(1)

    // The Host has it, the answer is lost while viewing another session: other stays clean, and returning home settles it automatically.
    mode = 'lose'
    await input.fill('丢了答复的消息')
    await input.press('Enter')
    await expect.poll(() => texts('丢了答复的消息')).toBe(1)
    await page.locator(`[data-task-id="${other}"]`).first().click()
    await page.locator('.user-bubble').getByText('别处', { exact: true }).waitFor()
    release()
    await page.waitForTimeout(200)
    expect(await card.count()).toBe(0)
    await page.locator(`[data-task-id="${home}"]`).first().click()
    await page.locator('.user-bubble').getByText('丢了答复的消息', { exact: true }).waitFor()
    await page.getByText('已送达', { exact: true }).waitFor()
    await expect.poll(() => card.count()).toBe(0)
    // The draft that still held the delivered text went with it.
    expect(await promptValue(input)).toBe('')
    expect(await texts('丢了答复的消息')).toBe(1)

    // With an attachment, a listed message is sent once more with the same requestId instead of being settled.
    mode = 'publish-unknown'
    await page.getByLabel('选择附件').setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('附件内容') })
    await expect.poll(() => page.getByRole('button', { name: 'notes.txt', exact: true }).isEnabled()).toBe(true)
    await input.fill('带附件的消息')
    await input.press('Enter')
    await expect.poll(() => requests.filter(item => item.prompt === '带附件的消息').length).toBe(2)
    const [first, second] = requests.filter(item => item.prompt === '带附件的消息')
    expect(second).toEqual(first)
    expect(first!.attachmentIds).toHaveLength(1)
    await expect.poll(() => card.count()).toBe(0)
    expect(await texts('带附件的消息')).toBe(1)
    await context.close()
  } finally {
    await browser.close()
    await host.close()
  }
}, 90_000)

test('opens the new-session transcript on send, keeps the lost receipt, and opens three warm transcripts without reading again', async () => {
  // Only this empty directory is searched, and nothing is detected: no agent installed here can be found or started.
  const bin = await mkdtemp(join(tmpdir(), 'latch-e2e-sending-'))
  const host = await startTestHost({
      uiDir: resolve('dist/web'),
      hostName: '验收电脑',
      commandDirectories: () => [bin],
      detectPreset: () => ({ found: false }),
    }),
    browser = await chromium.launch(browserLaunchOptions())
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const permission = '核对每一次文件编辑和终端命令执行'
    const saved = await owner.confirmed('agents', {
      method: 'POST',
      body: {
        id: 'fake',
        name: 'Fake',
        command: process.execPath,
        args: [FAKE_ACP_AGENT],
        env: { FAKE_ACP_CONFIG: 'options', FAKE_ACP_MODES: `${permission},plan` },
      },
    })
    expect(saved.status).toBe(201)
    expect((await owner.json<AppSnapshot>('snapshot')).catalog?.harnesses.find(item => item.id === 'fake')?.level).toBe('L3')
    const prior = await Promise.all(
      ['已打开的记录甲', '已打开的记录乙'].map(async title => {
        const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
          method: 'POST',
          body: { prompt: title, requestId: randomUUID(), harnessId: 'standard' },
        })
        await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status).toBe('idle')
        return { sessionId, title }
      }),
    )
    const output = 'test-results/composer-rest'
    await mkdir(output, { recursive: true })
    for (const width of [1440, 1100, 768, 390]) {
      const context = await browser.newContext({
        viewport: { width, height: width === 390 ? 844 : 900 },
        hasTouch: width <= 768,
        isMobile: width === 390,
        reducedMotion: 'reduce',
        deviceScaleFactor: 1,
      })
      let release = () => {}
      try {
        const page = await context.newPage()
        await enrollBrowser(page, host, { name: `开始会话 ${width}` })
        await connected(page)
        if (width === 390) await page.locator('.phone-list').getByRole('button', { name: '新建会话', exact: true }).first().click()
        await homeInput(page).waitFor()
        const delayed = new Promise<void>(resolve => {
          release = resolve
        })
        const starts: Array<{ prompt: string; requestId: string; harnessId?: string }> = []
        await page.route('**/link/api/tasks', async route => {
          if (route.request().method() !== 'POST') return route.continue()
          starts.push(route.request().postDataJSON() as (typeof starts)[number])
          if (starts.length !== 1) return route.continue()
          const accepted = await route.fetch()
          await delayed
          await route.abort(accepted.ok() ? 'connectionreset' : 'failed')
          await accepted.dispose()
        })
        const title = `echo 一条新消息 ${width}`
        await homeInput(page).fill(title)
        const sending = page.locator('main.workspace[data-pending-start]:not([inert])')
        const send = page.locator('.workbench-home').getByRole('button', { name: '发送', exact: true })
        await send.click()
        await sending.getByRole('heading', { name: 'Fake · 无项目', exact: true }).waitFor()
        const bubble = sending.locator('.transcript .user-bubble')
        expect(await bubble.getByText(title, { exact: true }).isVisible()).toBe(true)
        await page.waitForTimeout(2_000)
        await sending.getByText('发送中…', { exact: true }).waitFor()

        const shot = async (state: string) => {
          for (const colorScheme of ['light', 'dark'] as const) {
            await page.emulateMedia({ colorScheme })
            await noHorizontalOverflow(page)
            await page.screenshot({ path: `${output}/${state}--${colorScheme}--${width}.png`, animations: 'disabled' })
          }
        }
        await shot('first-message-sending')
        release()
        const retry = sending.getByRole('button', { name: '重试这次提交', exact: true })
        await retry.waitFor()
        const input = sending.locator('form[hidden] .composer-input [role="textbox"]')
        expect(await promptValue(input)).toBe(title)
        expect(await input.isVisible()).toBe(false)
        expect(await sending.locator('.pending-submission').getByText(title, { exact: true }).count()).toBe(0)
        const [request] = starts
        expect(request).toMatchObject({ prompt: title, harnessId: 'fake', requestId: expect.any(String) })
        expect(await sending.getAttribute('data-pending-start')).toBe(request!.requestId)
        await shot('first-message-unknown')
        await retry.click()
        await sending.waitFor({ state: 'detached' })
        const real = page.locator('main.workspace:not([inert]) .transcript')
        await real.locator('.user-bubble').getByText(title, { exact: true }).waitFor()
        expect(starts).toEqual([request, request])
        const matches = (await owner.json<AppSnapshot>('snapshot')).tasks.filter(task => task.title === title)
        expect(matches).toHaveLength(1)
        const task = matches[0]!
        expect((await owner.json<TaskDetail>(`tasks/${task.id}`)).messages.filter(message => message.role === 'user')).toHaveLength(1)
        if (width === 390) {
          // The permission is said beside the Harness; its glyph is never cut, whatever the model's name is, and the
          // entry, microphone when present, and send stay beside each other.
          const form = page.locator('main.workspace:not([inert]) form.composer')
          const mark = permissionControl(form)
          await mark.waitFor()
          expect(await permissionWords(form)).toBe(`权限：${permission}`)
          expect(
            await mark.evaluate(button => {
              const glyph = button.querySelector('svg')!.getBoundingClientRect()
              const box = button.getBoundingClientRect()
              return {
                inside: glyph.left >= box.left - 1 && glyph.right <= box.right + 1 && box.right <= window.innerWidth,
                vertical: glyph.height <= box.height,
              }
            }),
          ).toEqual({ inside: true, vertical: true })
          const sendBox = (await form.locator('.composer-slot').boundingBox())!
          const entryBox = (await composerEntry(form).boundingBox())!
          const microphone = form.getByRole('button', { name: '开始听写', exact: true })
          const boxes = [entryBox]
          if (await microphone.isVisible()) boxes.push((await microphone.boundingBox())!)
          boxes.push(sendBox)
          for (const [i, previous] of boxes.slice(0, -1).entries()) {
            const next = boxes[i + 1]!
            const gap = next.x - (previous.x + previous.width)
            expect(gap).toBeGreaterThanOrEqual(0)
            expect(gap).toBeLessThan(12)
            expect(Math.min(previous.y + previous.height, next.y + next.height)).toBeGreaterThan(Math.max(previous.y, next.y))
          }
        }
        await shot('first-message-confirmed')
        if (width === 1440 || width === 390) {
          await context.setOffline(true)
          await page.locator('.app-shell[data-connection="offline"]').waitFor()
          await openSession(page, prior[0]!.sessionId)
          await real.locator('.transcript-skeleton').waitFor()
          await shot('cold-transcript')
          await context.setOffline(false)
          await connected(page)
          for (const entry of prior) {
            await openSession(page, entry.sessionId)
            await real.getByText(entry.title, { exact: true }).waitFor()
          }
          await context.setOffline(true)
          await page.locator('.app-shell[data-connection="offline"]').waitFor()
          for (const entry of [...prior, { sessionId: task.id, title }]) {
            await openSession(page, entry.sessionId)
            expect(await real.getByText(entry.title, { exact: true }).isVisible()).toBe(true)
            expect(await real.locator('.transcript-skeleton').count()).toBe(0)
          }
          await shot('cached-transcript-offline')
        }
      } finally {
        release()
        await context.close()
      }
    }
  } finally {
    await browser.close()
    await host.close()
    await rm(bin, { recursive: true, force: true })
  }
}, 100_000)

test('keeps conversation, backdrop, composer, header height, bubble position and connection steady across Home start to confirmed session', async () => {
  const host = await startTestHost({ uiDir: resolve('dist/web') })
  const browser = await chromium.launch(browserLaunchOptions())
  const projectDir = await mkdtemp(join(tmpdir(), 'latch-send-steady-'))
  try {
    const owner = await host.enroll({ listener: 'unix' })
    await owner.addFolders({ name: '稳态项目', paths: [projectDir] })
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      colorScheme: 'dark',
      deviceScaleFactor: 1,
    })
    let release = () => {}
    try {
      const page = await context.newPage()
      await enrollBrowser(page, host, { name: '稳态发送' })
      await connected(page)
      // Enable the standard backdrop so we verify the canvas stays mounted seamlessly across start -> confirmed session.
      await page.evaluate(() => {
        const key = 'latch.preferences'
        const current = JSON.parse(localStorage.getItem(key) ?? '{}') as Record<string, unknown>
        localStorage.setItem(key, JSON.stringify({ ...current, backdrop: 'standard' }))
      })
      await page.reload()
      await connected(page)
      await homeInput(page).waitFor()
      await page
        .locator('.workbench-home')
        .getByRole('button', { name: /^项目：/u })
        .click()
      await page.getByRole('menuitemradio', { name: '稳态项目', exact: true }).click()

      const held = new Promise<void>(resolve => {
        release = resolve
      })
      const detailGets: string[] = []
      await page.route('**/link/api/tasks', async route => {
        if (route.request().method() !== 'POST') return route.continue()
        await held
        await route.continue()
      })
      page.on('request', request => {
        if (request.method() === 'GET' && /^\/link\/api\/tasks\/[^/]+$/u.test(new URL(request.url()).pathname))
          detailGets.push(new URL(request.url()).pathname)
      })
      // Observe every data-connection value on .app-shell from send through confirmation.
      await page.evaluate(() => {
        const shell = document.querySelector('.app-shell')!
        const states = [shell.getAttribute('data-connection')]
        ;(window as unknown as Record<string, unknown>).__connStates = states
        new MutationObserver(() => states.push(shell.getAttribute('data-connection'))).observe(shell, {
          attributes: true,
          attributeFilter: ['data-connection'],
        })
      })

      const prompt = '稳态发送不能闪动或跳位'
      await homeInput(page).fill(prompt)
      await homeInput(page).press('Enter')

      const sending = page.locator('main.workspace[data-pending-start]:not([inert])')
      await sending.locator('.sending-message .user-bubble').getByText(prompt, { exact: true }).waitFor()

      // Composer form stays visible and empty/locked during active sending; Home-only footer does not leak into composer-dock.
      const sendingForm = sending.locator('.composer-dock form.composer:not([hidden])')
      expect(await sendingForm.isVisible()).toBe(true)
      expect(await sending.locator('.composer-dock .home-place').count()).toBe(0)
      const sendingInput = sendingForm.locator('.composer-input [role="textbox"]')
      expect(await sendingInput.isDisabled()).toBe(true)
      expect(await promptValue(sendingInput)).toBe('')

      // Capture exact DOM identities and settled geometry while sending (after the one-time rise animation finishes).
      const before = await page.evaluate(async () => {
        const workspace = document.querySelector('main.workspace:not([inert])')!
        const bubbleEl = workspace.querySelector('.sending-message .user-bubble')!
        await Promise.all(bubbleEl.getAnimations().map(animation => animation.finished.catch(() => {})))
        const conversation = workspace.querySelector('.conversation')!
        const transcript = workspace.querySelector('.transcript')!
        const backdrop = workspace.querySelector('canvas.workbench-backdrop')
        const editor = workspace.querySelector('.composer-dock .cm-editor')!
        const topbar = workspace.querySelector('.topbar')!.getBoundingClientRect()
        const bubble = bubbleEl.getBoundingClientRect()
        ;(window as unknown as Record<string, unknown>).__sendNodes = { conversation, transcript, backdrop, editor }
        return {
          hasBackdrop: backdrop !== null,
          topbarHeight: topbar.height,
          bubbleY: bubble.y,
        }
      })
      expect(before.hasBackdrop).toBe(true)
      const shotDir = resolve('test-results/send-steady')
      await mkdir(shotDir, { recursive: true })
      await page.screenshot({ path: join(shotDir, 'sending-dark-1440.png'), animations: 'disabled' })

      release()
      await sending.waitFor({ state: 'detached' })
      const confirmedBubble = page.locator('main.workspace:not([inert]) .transcript .turn .user-bubble').getByText(prompt, { exact: true })
      await confirmedBubble.waitFor()
      await page.locator('.sending-message').waitFor({ state: 'detached' })
      await page.screenshot({ path: join(shotDir, 'confirmed-dark-1440.png'), animations: 'disabled' })

      const after = await page.evaluate(() => {
        const workspace = document.querySelector('main.workspace:not([inert])')!
        const nodes = (window as unknown as Record<string, Record<string, Element | null>>).__sendNodes!
        const topbar = workspace.querySelector('.topbar')!.getBoundingClientRect()
        const bubble = workspace.querySelector('.turn .user-bubble')!.getBoundingClientRect()
        const userRow = workspace.querySelector('.turn .message-user')!
        return {
          sameConversation: workspace.querySelector('.conversation') === nodes.conversation,
          sameTranscript: workspace.querySelector('.transcript') === nodes.transcript,
          sameBackdrop: workspace.querySelector('canvas.workbench-backdrop') === nodes.backdrop,
          sameEditor: workspace.querySelector('.composer-dock .cm-editor') === nodes.editor,
          topbarHeight: topbar.height,
          bubbleY: bubble.y,
          replayedArrived: userRow.matches('[data-arrived]:not([data-arrived-settled])'),
          connStates: (window as unknown as Record<string, Array<string | null>>).__connStates!,
        }
      })

      expect(after.sameConversation).toBe(true)
      expect(after.sameTranscript).toBe(true)
      expect(after.sameBackdrop).toBe(true)
      expect(after.sameEditor).toBe(true)
      expect(Math.abs(after.topbarHeight - before.topbarHeight)).toBeLessThanOrEqual(2)
      expect(Math.abs(after.bubbleY - before.bubbleY)).toBeLessThanOrEqual(2)
      expect(after.replayedArrived).toBe(false)
      expect(after.connStates.every(state => state === 'connected')).toBe(true)
      expect(await promptValue(page.getByRole('textbox', { name: '继续对话', exact: true }))).toBe('')
    } finally {
      release()
      await context.close()
    }
  } finally {
    await browser.close()
    await host.close()
    await rm(projectDir, { recursive: true, force: true })
  }
}, 60_000)

test('clears sent text from the composer even after switching away and returning while POST is in flight', async () => {
  const host = await startTestHost({ uiDir: resolve('dist/web') })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const { sessionId: sessionA } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { prompt: '会话甲', requestId: randomUUID() },
    })
    const { sessionId: sessionB } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { prompt: '会话乙', requestId: randomUUID() },
    })
    await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionA}`)).summary.status).toBe('idle')
    await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionB}`)).summary.status).toBe('idle')

    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
    let release = () => {}
    try {
      const page = await context.newPage()
      await enrollBrowser(page, host, { name: '切走返回清草稿' })
      await connected(page)
      await openSession(page, sessionA)

      const held = new Promise<void>(resolve => {
        release = resolve
      })
      await page.route(`**/link/api/tasks/${sessionA}/prompt`, async route => {
        await held
        await route.continue()
      })

      const input = page.getByRole('textbox', { name: '继续对话', exact: true })
      const sentText = '切走再切回来发送后不能有文本残留'
      await input.fill(sentText)
      await input.press('Enter')
      await page.locator('.sending-message').getByText(sentText, { exact: true }).waitFor()

      // Switch to session B and return to session A while POST /prompt is still in flight.
      await openSession(page, sessionB)
      await openSession(page, sessionA)

      release()
      await page.locator('main.workspace:not([inert]) .turn .user-bubble').getByText(sentText, { exact: true }).waitFor()
      await page.locator('.sending-message').waitFor({ state: 'detached' })

      expect(await promptValue(input)).toBe('')

      // Reloading must not resurrect the already-sent text from sessionDrafts.
      await page.reload()
      await connected(page)
      await openSession(page, sessionA)
      expect(await promptValue(input)).toBe('')
    } finally {
      release()
      await context.close()
    }
  } finally {
    await browser.close()
    await host.close()
  }
}, 60_000)

test('draws image attachment tiles immediately during sending without a count placeholder or skeleton flash on confirmation', async () => {
  const visionPlugin: HarnessPlugin = {
    id: 'sending-attachment-ui',
    name: '发送态附件测试',
    version: '1.0.0',
    description: '测试',
    activate(context) {
      context.registerProvider({
        id: 'vision',
        name: 'Fixture vision',
        model: 'fixture',
        modelCapabilities: { fixture: { vision: true } },
        async *stream(input) {
          const count = input.messages.at(-1)?.attachments?.length ?? 0
          yield { type: 'text', text: `已收到 ${count} 个附件。` }
          yield { type: 'finish', reason: 'stop' }
        },
      })
    },
  }
  const host = await startTestHost({ uiDir: resolve('dist/web'), demo: false, plugins: [visionPlugin] })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark', locale: 'zh-CN' })
    let releaseStart = () => {}
    let releaseFollowUp = () => {}
    try {
      const page = await context.newPage()
      await enrollBrowser(page, host, { name: '发送态附件', scopes: ['admin'] })
      await connected(page)

      const shotDir = resolve('test-results/send-steady')
      await mkdir(shotDir, { recursive: true })
      const sampleImage = await page.screenshot({ animations: 'disabled' })

      const home = page.locator('.workbench-home')
      await expect.poll(() => home.locator('.composer').getByRole('button', { name: '更多', exact: true }).isEnabled()).toBe(true)
      await home.getByLabel('选择附件', { exact: true }).setInputFiles({
        name: 'preview-shot.png',
        mimeType: 'image/png',
        buffer: sampleImage,
      })
      const drafts = home.getByLabel('消息附件', { exact: true })
      await expect.poll(() => drafts.locator('[data-state="ready"]').count()).toBe(1)
      await expect.poll(() => drafts.locator('img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true)

      const startHeld = new Promise<void>(resolve => {
        releaseStart = resolve
      })
      await page.route('**/link/api/tasks', async route => {
        if (route.request().method() !== 'POST') return route.continue()
        await startHeld
        await route.continue()
      })

      const prompt = '发送中直接展示附件图片，不出现计数占位或闪烁'
      await homeInput(page).fill(prompt)
      await homeInput(page).press('Enter')

      const sending = page.locator('main.workspace[data-pending-start]:not([inert]) .sending-message')
      await sending.locator('.user-bubble').getByText(prompt, { exact: true }).waitFor()
      expect(await sending.locator('.sending-attachments').count()).toBe(0)
      expect(await sending.locator('.attachment-tile-skeleton').count()).toBe(0)
      await expect
        .poll(() => sending.locator('.message-attachments img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0))
        .toBe(true)

      await expect.poll(() => sending.getByText('发送中…', { exact: true }).isVisible()).toBe(true)
      await page.screenshot({ path: join(shotDir, 'attachment-sending-dark-1440.png'), animations: 'disabled' })

      const before = await page.evaluate(async () => {
        const row = document.querySelector('main.workspace:not([inert]) .sending-message .message-user')!
        const attachmentsEl = row.querySelector('.message-attachments')!
        const bubbleEl = row.querySelector('.user-bubble')!
        await Promise.all(
          [...attachmentsEl.getAnimations(), ...bubbleEl.getAnimations()].map(animation => animation.finished.catch(() => {})),
        )
        const skeletonsSeen: number[] = []
        ;(window as unknown as Record<string, unknown>).__skeletonsSeen = skeletonsSeen
        const workspace = document.querySelector('main.workspace:not([inert])')!
        new MutationObserver(() => {
          const count = workspace.querySelectorAll('.message-user .attachment-tile-skeleton').length
          if (count > 0) skeletonsSeen.push(count)
        }).observe(workspace, { childList: true, subtree: true })
        return {
          attachmentsY: attachmentsEl.getBoundingClientRect().y,
          bubbleY: bubbleEl.getBoundingClientRect().y,
        }
      })

      releaseStart()
      await page.locator('.sending-message').waitFor({ state: 'detached' })
      const confirmedTurn = page.locator('main.workspace:not([inert]) .transcript .turn').first()
      await confirmedTurn.locator('.user-bubble').getByText(prompt, { exact: true }).waitFor()
      await page.getByText('已收到 1 个附件。', { exact: true }).waitFor()
      const after = await page.evaluate(() => {
        const userRow = document.querySelector('main.workspace:not([inert]) .turn .message-user')!
        const attachmentsEl = userRow.querySelector('.message-attachments')!
        const bubbleEl = userRow.querySelector('.user-bubble')!
        const img = attachmentsEl.querySelector<HTMLImageElement>('img')!
        const hasPlaceholder = attachmentsEl.querySelector('.attachment-tile-placeholder') !== null
        return {
          attachmentsY: attachmentsEl.getBoundingClientRect().y,
          bubbleY: bubbleEl.getBoundingClientRect().y,
          replayedArrived: userRow.matches('[data-arrived]:not([data-arrived-settled])'),
          visiblyPainted: (img.complete && img.naturalWidth > 0) || hasPlaceholder,
          skeletonsSeen: (window as unknown as Record<string, number[]>).__skeletonsSeen!,
        }
      })
      expect(Math.abs(after.attachmentsY - before.attachmentsY)).toBeLessThanOrEqual(2)
      expect(Math.abs(after.bubbleY - before.bubbleY)).toBeLessThanOrEqual(2)
      expect(after.replayedArrived).toBe(false)
      expect(after.visiblyPainted).toBe(true)
      expect(after.skeletonsSeen).toEqual([])
      await expect
        .poll(() =>
          confirmedTurn.locator('.message-attachments img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0),
        )
        .toBe(true)
      expect(await confirmedTurn.locator('.attachment-tile-placeholder').count()).toBe(0)
      await page.screenshot({ path: join(shotDir, 'attachment-confirmed-dark-1440.png'), animations: 'disabled' })

      // Image-only follow-up on mobile width in light mode also shows the picture tile directly while sending.
      await page.setViewportSize({ width: 390, height: 844 })
      await page.emulateMedia({ colorScheme: 'light' })
      await noHorizontalOverflow(page)

      const followUpHeld = new Promise<void>(resolve => {
        releaseFollowUp = resolve
      })
      await page.route('**/link/api/tasks/*/prompt', async route => {
        await followUpHeld
        await route.continue()
      })

      const composer = page.locator('.composer').filter({ visible: true }).first()
      await composer.getByLabel('选择附件', { exact: true }).setInputFiles({
        name: 'mobile-only.png',
        mimeType: 'image/png',
        buffer: sampleImage,
      })
      const sessionDrafts = composer.getByLabel('消息附件', { exact: true })
      await expect.poll(() => sessionDrafts.locator('[data-state="ready"]').count()).toBe(1)
      await expect
        .poll(() => sessionDrafts.locator('img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0))
        .toBe(true)

      await composer.getByRole('button', { name: '发送', exact: true }).click()
      const followSending = page.locator('.sending-message').filter({ visible: true })
      await followSending.locator('.message-attachments img').waitFor()
      expect(await followSending.locator('.sending-attachments').count()).toBe(0)
      expect(await followSending.locator('.attachment-tile-skeleton').count()).toBe(0)
      await expect
        .poll(() =>
          followSending.locator('.message-attachments img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0),
        )
        .toBe(true)
      await expect.poll(() => followSending.getByText('发送中…', { exact: true }).isVisible()).toBe(true)
      await page.screenshot({ path: join(shotDir, 'attachment-only-sending-light-390.png'), animations: 'disabled' })

      releaseFollowUp()
      await page.locator('.sending-message').waitFor({ state: 'detached' })
      await expect.poll(() => page.locator('.turn .message-user .message-attachments').count()).toBe(2)
      await noHorizontalOverflow(page)
      await page.screenshot({ path: join(shotDir, 'attachment-only-confirmed-light-390.png'), animations: 'disabled' })
    } finally {
      releaseStart()
      releaseFollowUp()
      await context.close()
    }
  } finally {
    await browser.close()
    await host.close()
  }
}, 60_000)

test('auto-clears turn-scoped composer action errors on typing or when the active turn ends', async () => {
  const host = await startTestHost({ uiDir: resolve('dist/web') }),
    browser = await chromium.launch(browserLaunchOptions())
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { prompt: '生成需要审批的报告', requestId: randomUUID() },
    })
    await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).approvals[0]?.id).toBeTruthy()
    const approvalId = (await owner.json<TaskDetail>(`tasks/${sessionId}`)).approvals[0]!.id

    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark', reducedMotion: 'reduce' })
    try {
      const page = await context.newPage()
      await enrollBrowser(page, host, { name: '回合异常自动清理', scopes: ['admin'] })
      await page.route(`**/link/api/tasks/${sessionId}/cancel`, route =>
        route.fulfill({
          status: 409,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'task-running', message: '请等这一轮结束。' }),
        }),
      )
      await openSession(page, sessionId)
      const stopButton = page.locator('.composer-slot').getByRole('button', { name: '停止', exact: true })
      await stopButton.waitFor()
      await stopButton.click()

      const notice = page.locator('.composer-stack .ui-notice').filter({ hasText: '请等这一轮结束。' })
      await notice.waitFor()
      await notice.getByRole('button', { name: '关闭', exact: true }).waitFor()

      // Typing in the composer immediately clears the stale action error.
      const input = page.getByRole('textbox', { name: '继续对话', exact: true })
      await input.fill('继续')
      await notice.waitFor({ state: 'hidden' })

      // When a turn-scoped error is shown and the turn finishes, it disappears automatically without a click.
      await input.fill('')
      await stopButton.waitFor()
      await stopButton.click()
      await notice.waitFor()

      await owner.json(`approvals/${encodeURIComponent(approvalId)}`, {
        method: 'POST',
        body: { decision: 'allow', requestId: randomUUID() },
      })
      await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status).toBe('idle')
      await notice.waitFor({ state: 'hidden' })
    } finally {
      await context.close()
    }
  } finally {
    await browser.close()
    await host.close()
  }
}, 60_000)

test('exposes Stop and Esc Esc during a slow cold reattach on an existing session, keeps placeholder coherent, and lets an immediate retry succeed', async () => {
  const root = await mkdtemp(join('/tmp', 'latch-e2e-slow-attach-'))
  const gate = join(root, 'hang-resume')
  const pidLog = join(root, 'pids.log')
  const wrapper = join(root, 'fake-acp.sh')
  await writeFile(
    wrapper,
    [
      '#!/bin/sh',
      `echo "$$" >> '${pidLog}'`,
      `if [ -f '${gate}' ]; then export FAKE_ACP_RESUME_DELAY=30000; fi`,
      'export FAKE_ACP_CAPS=resume',
      `exec '${process.execPath}' '${FAKE_ACP_AGENT}' "$@"`,
      '',
    ].join('\n'),
    { mode: 0o755 },
  )
  await chmod(wrapper, 0o755)
  const isAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }

  const host = await startTestHost({ uiDir: resolve('dist/web') }),
    browser = await chromium.launch(browserLaunchOptions())
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, reducedMotion: 'reduce' }),
      page = await context.newPage()
    await enrollBrowser(page, host, {
      name: '弱网重连停止',
      scopes: ['view', 'run', 'approve:standard', 'approve:elevated', 'admin'],
    })
    const owner = await host.enroll({ listener: 'unix' })
    await owner.confirmedJson('agents', {
      method: 'POST',
      body: { id: 'slow-acp', name: 'Slow ACP', command: wrapper, args: [], env: { FAKE_ACP_STATE: join(root, 'state.json') } },
    })
    const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { prompt: 'echo first-turn', requestId: randomUUID(), harnessId: 'slow-acp' },
    })
    await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status).toBe('idle')
    const initialPids = (await readFile(pidLog, 'utf8')).trim().split('\n').map(Number).filter(Boolean)
    expect(initialPids.length).toBeGreaterThan(0)
    // Reclaim the idle warm process so subsequent prompts exercise cold `session/resume` (and verify idle exit stays ready).
    for (const pid of initialPids) {
      if (isAlive(pid)) process.kill(pid, 'SIGTERM')
    }
    await expect.poll(() => initialPids.every(pid => !isAlive(pid))).toBe(true)
    expect((await owner.json<AppSnapshot>('snapshot')).catalog?.harnesses.find(h => h.id === 'slow-acp')?.status).toBe('ready')

    await openSession(page, sessionId)
    await writeFile(gate, '1')

    const input = page.getByRole('textbox', { name: '继续对话', exact: true })
    await input.fill('弱网下卡在恢复阶段的提问')
    await input.press('Enter')

    const pending = page.locator('.sending-message').filter({ visible: true })
    await expect.poll(() => pending.getByText('发送中…', { exact: true }).isVisible()).toBe(true)
    // While the turn-starting message is still connecting/sending, placeholder must not claim "补充或排队一条消息".
    expect(await page.locator('.composer .cm-placeholder').textContent()).toBe('输入消息…')
    // And the Stop button must appear in the composer action slot so the user is never trapped waiting 150s.
    const stopButton = page.locator('.composer-slot .stop-button')
    await expect.poll(() => stopButton.isVisible()).toBe(true)

    await stopButton.click()
    await expect.poll(() => pending.count()).toBe(0)
    await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status).toBe('cancelled')

    // Window-level `Esc Esc` also cancels while the editor is disabled during cold reattach.
    await expect.poll(async () => (await input.getAttribute('aria-disabled')) !== 'true').toBe(true)
    await input.fill('弱网下双按退出键停止')
    await input.press('Enter')
    await expect.poll(() => pending.getByText('发送中…', { exact: true }).isVisible()).toBe(true)
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    await expect.poll(() => pending.count()).toBe(0)
    await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status).toBe('cancelled')

    // Network recovers: immediate retry succeeds on a fresh process without hitting any wedged pipe.
    await rm(gate, { force: true })
    await expect.poll(async () => (await input.getAttribute('aria-disabled')) !== 'true').toBe(true)
    await input.fill('echo recovered-turn')
    await input.press('Enter')
    await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status).toBe('idle')
    await expect
      .poll(async () =>
        (await owner.json<TaskDetail>(`tasks/${sessionId}`)).messages.some(
          m => m.role === 'assistant' && m.text.includes('recovered-turn'),
        ),
      )
      .toBe(true)
    await context.close()
  } finally {
    await browser.close()
    await host.close()
    await rm(root, { recursive: true, force: true }).catch(() => {})
  }
}, 60_000)

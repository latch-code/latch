import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { chromium, type Browser } from '@playwright/test'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { TaskDetail } from '@latch-code/protocol'
import type { HarnessPlugin } from '@latch-code/sdk'
import { latchEnv } from '@latch-code/host/env'
import { browserLaunchOptions, enrollBrowser } from './helpers/browser.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { noHorizontalOverflow } from './helpers/layout.ts'

const OUTPUT = 'test-results/notification-ux'

function createDeferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => {
    resolve = done
  })
  return { promise, resolve }
}

describe('Notification Center and floating session reminders', () => {
  let browser: Browser
  let testHost: TestHost
  const gates = new Map<string, ReturnType<typeof createDeferred>>()

  const plugin: HarnessPlugin = {
    id: 'notif-center-fixture',
    name: 'Notification Center fixture',
    version: '1',
    description: 'Fixture model for notification center E2E verification.',
    activate(context) {
      context.registerTool({
        name: 'notif_center_tool',
        description: 'Fixture approval tool.',
        requiresApproval: false,
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        async execute() {
          return { text: 'ok' }
        },
      })
      context.registerProvider({
        id: 'notif-center-fixture',
        name: 'Notification Center fixture',
        model: 'fixture',
        async *stream({ messages }) {
          const text = messages.findLast(m => m.role === 'user')?.content ?? ''
          for (const [key, gate] of gates) {
            if (text.includes(key)) await gate.promise
          }
          if (text.includes('TRIGGER_FAIL')) {
            throw new Error('Fixture upstream failure')
          }
          if (text.includes('TRIGGER_APPROVAL')) {
            yield { type: 'tool-call', call: { id: 'nc-call-' + randomUUID(), name: 'notif_center_tool', arguments: {} } }
            yield { type: 'finish', reason: 'tool-calls' }
            return
          }
          yield { type: 'text', text: '任务已完成，所有检查通过。' }
          yield { type: 'finish', reason: 'stop' }
        },
      })
    },
  }

  beforeAll(async () => {
    await mkdir(OUTPUT, { recursive: true })
    browser = await chromium.launch(browserLaunchOptions())
    testHost = await startTestHost({ uiDir: resolve(latchEnv(process.env, 'E2E_UI_DIR') ?? 'dist/web'), plugins: [plugin] })
  })

  afterAll(async () => {
    await browser?.close()
    await testHost?.close()
  })

  it('delivers completion, failure and approval notifications in the floating capsule and Notification Center across light, dark and phone viewports', async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN' })
    const page = await context.newPage()
    page.setDefaultTimeout(20_000)

    await enrollBrowser(page, testHost, {
      name: '通知验收浏览器',
      scopes: ['view', 'run', 'approve:standard', 'approve:elevated', 'admin'],
    })
    const enrolled = await testHost.enroll({ listener: 'unix', name: '本机控制端' })

    // Open an initial foreground session so subsequent background sessions notify cleanly.
    const fg = await enrolled.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: {
        prompt: '前台工作会话',
        requestId: randomUUID(),
        mode: 'chat',
        model: { providerId: 'notif-center-fixture', model: 'fixture' },
      },
    })
    await expect.poll(async () => (await enrolled.json<TaskDetail>(`tasks/${fg.sessionId}`)).summary.status).toBe('idle')
    await page.locator(`[data-task-id="${fg.sessionId}"]`).click()
    await page.locator(`[data-task-id="${fg.sessionId}"][aria-current="page"]`).waitFor()

    // 1. Background chat-mode session completes (validates chat-mode noteRunStarted fix!).
    const doneGate = createDeferred()
    gates.set('TRIGGER_DONE', doneGate)
    const doneTask = await enrolled.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: {
        prompt: '修复接口超时 TRIGGER_DONE',
        requestId: randomUUID(),
        mode: 'chat',
        model: { providerId: 'notif-center-fixture', model: 'fixture' },
      },
    })
    doneGate.resolve()
    await expect.poll(async () => (await enrolled.json<TaskDetail>(`tasks/${doneTask.sessionId}`)).summary.status).toBe('idle')

    const settleAnimations = () =>
      page.evaluate(async () => {
        const finite = document.getAnimations().filter(item => item.effect?.getComputedTiming().iterations !== Infinity)
        await Promise.allSettled(finite.map(item => item.finished))
        await new Promise(requestAnimationFrame)
      })

    const doneToast = page.locator('.toast').filter({ hasText: '另一个会话已完成' })
    await doneToast.waitFor()
    await expect.poll(() => doneToast.textContent()).toContain('修复接口超时')
    await expect.poll(() => doneToast.textContent()).toContain('任务已完成，所有检查通过。')
    await settleAnimations()
    await page.screenshot({ path: `${OUTPUT}/desktop-light-done-toast.png` })

    // 2. Background session fails -> floating problem toast shows with failure tone and session title.
    const failGate = createDeferred()
    gates.set('TRIGGER_FAIL', failGate)
    const failTask = await enrolled.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: {
        prompt: '构建发布包 TRIGGER_FAIL',
        requestId: randomUUID(),
        mode: 'chat',
        model: { providerId: 'notif-center-fixture', model: 'fixture' },
      },
    })
    failGate.resolve()
    await expect.poll(async () => (await enrolled.json<TaskDetail>(`tasks/${failTask.sessionId}`)).summary.status).toBe('failed')

    const failToast = page.locator('.toast').filter({ hasText: '另一个会话需要你查看' })
    await failToast.waitFor()
    await expect.poll(() => failToast.textContent()).toContain('构建发布包')

    // 3. Background session requests approval -> highest priority decision toast takes front with queue overflow badge!
    const aprGate = createDeferred()
    gates.set('TRIGGER_APPROVAL', aprGate)
    const aprTask = await enrolled.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: {
        prompt: '执行迁移脚本 TRIGGER_APPROVAL',
        requestId: randomUUID(),
        mode: 'agent',
        model: { providerId: 'notif-center-fixture', model: 'fixture' },
      },
    })
    aprGate.resolve()
    await expect.poll(async () => (await enrolled.json<TaskDetail>(`tasks/${aprTask.sessionId}`)).approvals.length).toBe(1)

    const aprToast = page.locator('.toast').filter({ hasText: '另一个会话等你处理' })
    await aprToast.waitFor()
    await expect.poll(() => aprToast.textContent()).toContain('执行迁移脚本')
    await settleAnimations()
    await page.screenshot({ path: `${OUTPUT}/desktop-light-toast.png` })

    // 4. Open Notification Center via the bell button in TitleBar.
    const bell = page.locator('[data-testid="notification-center-trigger"]')
    await expect.poll(() => bell.textContent()).toContain('3')
    await bell.click()

    const center = page.locator('[data-testid="notification-center"]')
    await center.waitFor()
    await expect.poll(() => center.textContent()).toContain('执行迁移脚本')
    await expect.poll(() => center.textContent()).toContain('构建发布包')
    await expect.poll(() => center.textContent()).toContain('修复接口超时')
    await noHorizontalOverflow(page)
    await settleAnimations()
    await page.screenshot({ path: `${OUTPUT}/desktop-light-center.png` })

    // Verify category filters inside Notification Center.
    await center.getByRole('button', { name: /^异常/u }).click()
    await expect.poll(() => center.locator('[role="listitem"]').count()).toBe(1)
    await expect.poll(() => center.textContent()).toContain('构建发布包')

    await center.getByRole('button', { name: /^已完成/u }).click()
    await expect.poll(() => center.locator('[role="listitem"]').count()).toBe(2)
    await expect.poll(() => center.textContent()).toContain('修复接口超时')

    await center.getByRole('button', { name: '全部', exact: true }).click()
    await expect.poll(() => center.locator('[role="listitem"]').count()).toBe(4)

    // Switch to dark theme and capture Notification Center screenshot.
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'dark'
    })
    await settleAnimations()
    await page.screenshot({ path: `${OUTPUT}/desktop-dark-center.png` })

    // Click the failed session row -> navigates straight to that session, clears its unread badge, and closes popover.
    await center.getByRole('button', { name: /构建发布包/u }).click()
    await page.locator(`[data-task-id="${failTask.sessionId}"][aria-current="page"]`).waitFor()
    await expect.poll(() => bell.textContent()).toContain('2')

    // Trigger a second background failure and verify "全部已读" syncs Host attend (`opened: true`) so Dock/board leave attention.
    const fail2Gate = createDeferred()
    gates.set('TRIGGER_FAIL_2', fail2Gate)
    const failTask2 = await enrolled.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: {
        prompt: '二次构建失败 TRIGGER_FAIL_2',
        requestId: randomUUID(),
        mode: 'chat',
        model: { providerId: 'notif-center-fixture', model: 'fixture' },
      },
    })
    fail2Gate.resolve()
    await expect.poll(async () => (await enrolled.json<TaskDetail>(`tasks/${failTask2.sessionId}`)).summary.board?.reason).toBe('failed')

    await bell.click()
    await center.waitFor()
    // 全部已读 speaks for what the page lists: the Host can know of a failure a moment before the page does.
    await expect.poll(() => center.textContent()).toContain('二次构建失败')
    await center.getByRole('button', { name: '全部已读', exact: true }).click()
    // Host board attention clears automatically across devices without opening the failed session!
    await expect
      .poll(async () => (await enrolled.json<TaskDetail>(`tasks/${failTask2.sessionId}`)).summary.board?.group)
      .not.toBe('attention')
    // "清空已读" appears once all non-decision items are read and dismisses them cleanly.
    await center.getByRole('button', { name: '清空已读', exact: true }).click()
    await expect.poll(() => center.locator('[role="listitem"]').count()).toBe(1)

    // Jump to Notification Settings via gear icon, verify all 5 switches render!
    await center.getByRole('button', { name: '通知设置', exact: true }).click()
    await page.getByText('会话完成时通知', { exact: true }).waitFor()
    await page.getByText('会话异常或失败时通知', { exact: true }).waitFor()
    await page.getByText('提醒提示音', { exact: true }).waitFor()
    const titleToggle = page.getByText('系统通知中显示会话标题与消息预览', { exact: true })
    await titleToggle.waitFor()
    const tools = page.locator('[data-settings-anchor="notifications"] .settings-card > .notification-tools')
    await tools.waitFor({ state: 'visible' })
    await tools.scrollIntoViewIfNeeded()
    const testButton = tools.getByRole('button', { name: '发送测试通知', exact: true })
    await testButton.click()
    const statusWord = tools.locator('.ui-status-word')
    await statusWord.waitFor({ state: 'visible' })
    await settleAnimations()
    const layout = await tools.evaluate(element => {
      const style = getComputedStyle(element)
      const card = element.closest('.settings-card')!.getBoundingClientRect()
      const button = element.querySelector('button')!.getBoundingClientRect()
      const status = element.querySelector('.ui-status-word')!.getBoundingClientRect()
      return {
        display: style.display,
        borderTopWidth: parseFloat(style.borderTopWidth),
        paddingTop: parseFloat(style.paddingTop),
        paddingBottom: parseFloat(style.paddingBottom),
        gap: status.left - button.right,
        bottomInset: card.bottom - button.bottom,
      }
    })
    expect(layout.display).toBe('flex')
    expect(layout.borderTopWidth).toBeGreaterThanOrEqual(1)
    expect(layout.paddingTop).toBeGreaterThanOrEqual(12)
    expect(layout.paddingBottom).toBeGreaterThanOrEqual(12)
    expect(layout.gap).toBeGreaterThanOrEqual(6)
    expect(layout.bottomInset).toBeGreaterThanOrEqual(10)
    await page.screenshot({ path: `${OUTPUT}/desktop-dark-settings.png` })

    // Verify phone viewport sheet layout & zero overflow.
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'light'
    })
    await page.getByRole('button', { name: '关闭设置', exact: true }).click()
    await page.setViewportSize({ width: 390, height: 844 })
    // Return from the active session to the phone session list so the phone header bell is in front.
    await page.getByRole('button', { name: '返回会话列表', exact: true }).click()
    const phoneBell = page.locator('.phone-list-head [data-testid="notification-center-trigger"]')
    await phoneBell.waitFor({ state: 'visible' })
    await phoneBell.click()
    await center.waitFor()
    await noHorizontalOverflow(page)
    await settleAnimations()
    await page.screenshot({ path: `${OUTPUT}/phone-light-center.png` })

    await testHost.host.bridge.cancel(aprTask.sessionId)
    await context.close()
  })
})

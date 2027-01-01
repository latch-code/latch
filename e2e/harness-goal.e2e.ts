import { randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from '@playwright/test'
import { expect, it } from 'vitest'
import type { TaskDetail } from '@latch-code/protocol'
import { FAKE_CODEX_APP_SERVER } from '@latch-code/testkit'
import { browserLaunchOptions, connected, enrollBrowser } from './helpers/browser.ts'
import { startTestHost } from './helpers/host.ts'
import { noHorizontalOverflow, openSession, reachable } from './helpers/layout.ts'
import { promptValue } from './helpers/prompt.ts'

const OUT = 'test-results/harness-goal'

it('shows why a command was refused, and drives a goal by its buttons beside an unsent draft', async () => {
  const root = await mkdtemp(join(tmpdir(), 'latch-e2e-goal-'))
  const bin = join(root, 'bin')
  const command = join(bin, 'codex')
  await mkdir(bin)
  await writeFile(command, `#!/bin/sh\nexec '${process.execPath}' '${FAKE_CODEX_APP_SERVER}' "$@"\n`)
  await chmod(command, 0o755)
  const host = await startTestHost({
    dataDir: join(root, 'data'),
    workspaceRoot: join(root, 'default'),
    commandDirectories: () => [bin],
    loginPrograms: name => (name === 'codex' ? command : undefined),
  })
  const browser = await chromium.launch(browserLaunchOptions())
  await mkdir(OUT, { recursive: true })
  try {
    const owner = await host.enroll({ listener: 'unix' })
    await owner.confirmedJson('agents', {
      body: {
        id: 'codex',
        presetId: 'codex',
        name: 'Codex',
        command: 'codex',
        args: [],
        env: { FAKE_CODEX_STATE: join(root, 'threads.json') },
      },
    })
    for (const [width, colorScheme] of [
      [1440, 'light'],
      [390, 'dark'],
    ] as const) {
      const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: { prompt: 'hello', requestId: randomUUID(), harnessId: 'codex', mode: 'agent', workspaceId: 'default' },
      })
      const detail = () => owner.json<TaskDetail>(`tasks/${sessionId}`)
      await expect.poll(async () => (await detail()).summary.status).toBe('idle')
      const context = await browser.newContext({
        viewport: { width, height: 900 },
        colorScheme,
        reducedMotion: 'reduce',
        locale: 'zh-CN',
        ...(width === 390 ? { isMobile: true, hasTouch: true } : {}),
      })
      const page = await context.newPage()
      page.setDefaultTimeout(15_000)
      const shot = (name: string) => page.screenshot({ path: `${OUT}/${name}-${width}-${colorScheme}.png`, animations: 'disabled' })
      try {
        await enrollBrowser(page, host)
        await connected(page)
        await openSession(page, sessionId)
        const input = page.getByRole('textbox', { name: '继续对话', exact: true })
        const form = input.locator('xpath=ancestor::form')
        const menu = page.getByRole('listbox', { name: '命令与提示模板', exact: true })

        // The text comes back into the input, and the menu it would open while typed stays out of the way of the reason.
        await input.fill('/logout')
        await menu.waitFor()
        await form.getByRole('button', { name: '发送', exact: true }).click()
        const reason = page.getByText('/logout 会改变这台电脑上的登录，没有发送。')
        await reachable(reason)
        expect(await promptValue(input)).toBe('/logout')
        expect(await menu.count()).toBe(0)
        expect((await detail()).messages.filter(message => message.role === 'user')).toHaveLength(1)
        await shot('refused')
        await input.press('End')
        await input.press('Backspace')
        await menu.waitFor()

        await input.fill('/goal sleep 让每一条测试都通过')
        await form.getByRole('button', { name: '发送', exact: true }).click()
        const goal = page.getByRole('region', { name: '目标', exact: true })
        await goal.getByRole('button', { name: 'sleep 让每一条测试都通过', exact: true }).waitFor()
        await goal.getByText('进行中', { exact: true }).waitFor()
        await noHorizontalOverflow(page)
        await shot('active')

        // Away from the send button, whose hover card would cover the strip.
        await page.mouse.move(width / 2, 300)
        await input.fill('还没写完的话')
        await goal.getByRole('button', { name: '暂停目标', exact: true }).click()
        await goal.getByText('已暂停', { exact: true }).waitFor()
        expect(await promptValue(input)).toBe('还没写完的话')
        // The turn under way goes on by itself; stopping it leaves the goal where it was paused.
        expect((await detail()).summary.status).toBe('running')
        await input.fill('')
        await form.getByRole('button', { name: '停止', exact: true }).click()
        await expect.poll(async () => (await detail()).summary.status).toBe('cancelled')
        await shot('paused')

        await goal.getByRole('button', { name: '继续目标', exact: true }).click()
        await goal.getByText('进行中', { exact: true }).waitFor()
        await expect.poll(async () => (await detail()).summary.status).toBe('running')
        await goal.getByRole('button', { name: '清除目标', exact: true }).click()
        await goal.waitFor({ state: 'detached' })
        expect((await detail()).goal).toBeUndefined()
        await owner.json(`tasks/${sessionId}/cancel`, { method: 'POST', body: {} })
      } catch (error) {
        await shot('failure').catch(() => {})
        throw error
      } finally {
        await context.close()
      }
    }
  } finally {
    await browser.close()
    await host.close()
    await rm(root, { recursive: true, force: true })
  }
})

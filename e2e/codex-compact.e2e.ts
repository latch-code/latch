import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { chromium } from '@playwright/test'
import { expect, it, vi } from 'vitest'
import type { AppSnapshot, TaskDetail } from '@latch-code/protocol'
import { startFakeModels } from '@latch-code/testkit'
import { browserLaunchOptions, connected, enrollBrowser } from './helpers/browser.ts'
import { startTestHost } from './helpers/host.ts'
import { noHorizontalOverflow } from './helpers/layout.ts'
import { promptValue } from './helpers/prompt.ts'

const binary = process.env.LATCH_CODEX_GATEWAY_BINARY
it.skipIf(process.env.LATCH_SLASH_LIVE !== '1' || !binary)(
  'runs a real Codex compact and review from the input, each as a turn that can be stopped or refused',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'latch-codex-compact-ui-'))
    let service: Awaited<ReturnType<typeof startFakeModels>> | undefined
    let host: Awaited<ReturnType<typeof startTestHost>> | undefined
    let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
    const output = 'test-results/codex-compact-live'
    try {
      for (const name of ['HOME', 'CODEX_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME']) {
        const path = join(root, name.toLowerCase())
        await mkdir(path)
        vi.stubEnv(name, path)
      }
      let hold = false
      service = await startFakeModels({ replyFor: () => ({ text: 'The public plan is retained.', ...(hold ? { delayMs: 30_000 } : {}) }) })
      host = await startTestHost({
        demo: false,
        dataDir: join(root, 'data'),
        workspaceRoot: join(root, 'project'),
        uiDir: resolve(process.env.LATCH_E2E_UI_DIR ?? 'dist/web'),
        commandDirectories: () => [dirname(binary!)],
        loginPrograms: name => (name === 'codex' ? binary : undefined),
        detectPreset: preset => (preset.id === 'codex' ? { found: true, path: binary! } : { found: false }),
      })
      const owner = await host.enroll({ listener: 'unix' })
      expect(
        (
          await owner.confirmed('providers', {
            method: 'POST',
            body: {
              name: 'Local command fixture',
              kind: 'openai-responses',
              baseURL: `${service.origin}/v1`,
              apiKey: 'sk-test-compact-local-only',
              models: ['gpt-5.5'],
              defaultModel: 'gpt-5.5',
              confirmOrigin: true,
            },
          })
        ).status,
      ).toBe(201)
      expect(
        (
          await owner.confirmed('agents', {
            method: 'POST',
            body: {
              id: 'codex',
              name: 'Codex',
              presetId: 'codex',
              command: 'codex',
              args: [],
              env: {},
            },
          })
        ).status,
      ).toBe(201)
      browser = await chromium.launch(browserLaunchOptions())
      const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, locale: 'zh-CN', reducedMotion: 'reduce' })
      await mkdir(output, { recursive: true })
      try {
        await enrollBrowser(page, host)
        await connected(page)
        await page
          .getByRole('button', { name: /^模型：/u })
          .filter({ visible: true })
          .first()
          .click()
        const models = page.locator(':popover-open')
        await models.getByRole('tab', { name: 'Latch 网关', exact: true }).click()
        await models.getByRole('menuitemradio', { name: /^gpt-5\.5/iu }).click()
        await page.keyboard.press('Escape')
        const first = page.getByRole('textbox', { name: '新会话消息', exact: true })
        await first.fill('Remember the public plan: check the heading, then report.')
        await first.press('Meta+Enter')
        await expect.poll(async () => (await owner.json<AppSnapshot>('snapshot')).tasks.length).toBe(1)
        const id = (await owner.json<AppSnapshot>('snapshot')).tasks[0]!.id
        const detail = () => owner.json<TaskDetail>(`tasks/${id}`)
        await expect.poll(async () => (await detail()).summary.status).toBe('idle')
        expect((await detail()).commands).toContainEqual(expect.objectContaining({ name: 'compact', idleOnly: true }))
        const input = page.getByRole('textbox', { name: '继续对话', exact: true })
        const list = page.getByRole('listbox', { name: '命令与提示模板', exact: true })
        for (const [width, theme] of [
          [1440, 'light'],
          [768, 'dark'],
          [390, 'dark'],
        ] as const) {
          await page.setViewportSize({ width, height: 1000 })
          await page.emulateMedia({ colorScheme: theme })
          await input.fill('')
          await input.fill('/compact')
          await list.getByRole('option').filter({ hasText: '/compact' }).waitFor()
          await noHorizontalOverflow(page)
          await page.screenshot({ path: `${output}/menu-${width}-${theme}.png`, animations: 'disabled' })
        }
        await list.getByRole('option').filter({ hasText: '/compact' }).click()
        expect((await promptValue(input)).trim()).toBe('/compact')
        await input.press('Meta+Enter')
        await expect.poll(async () => (await detail()).messages.some(message => message.text === 'Codex 已压缩上下文')).toBe(true)
        await expect.poll(async () => (await detail()).summary.status).toBe('idle')
        await page.screenshot({ path: `${output}/completed-390-dark.png`, animations: 'disabled' })
        hold = true
        const before = service.requests.length
        await input.fill('/compact')
        await input.press('Meta+Enter')
        await expect.poll(() => service!.requests.length).toBe(before + 1)
        expect((await detail()).summary.status).toBe('running')
        await input.fill('/compact')
        // Chosen during a turn it stays in the input; sent, it waits in the queue for a turn of its own.
        expect(await list.getByRole('option').filter({ hasText: '/compact' }).getAttribute('aria-disabled')).toBeNull()
        await input.fill('')
        const queued = await owner.request(`tasks/${id}/prompt`, {
          method: 'POST',
          body: { prompt: '/compact', requestId: randomUUID(), queue: true },
        })
        expect(queued.status).toBe(202)
        const [waiting] = (await detail()).queue ?? []
        expect(waiting?.text).toBe('/compact')
        expect((await owner.request(`tasks/${id}/queue/${waiting!.id}`, { method: 'DELETE' })).status).toBe(200)
        await page.screenshot({ path: `${output}/running-390-dark.png`, animations: 'disabled' })
        await page.getByRole('button', { name: '停止', exact: true }).filter({ visible: true }).click()
        await expect.poll(async () => (await detail()).summary.status).toBe('cancelled')
        await expect.poll(async () => (await detail()).messages.some(message => message.text === 'Codex 已取消压缩上下文')).toBe(true)
        await page.screenshot({ path: `${output}/cancelled-390-dark.png`, animations: 'disabled' })
        hold = false
        const review = async () => {
          await input.fill('')
          await input.fill('/review check the public plan')
          await input.press('Meta+Enter')
        }
        const chooseMode = (value: string) => owner.json(`tasks/${id}/config`, { method: 'POST', body: { configId: 'mode', value } })
        // A review never asks, so it runs in Read Only and is refused, before any request, in every other mode.
        await chooseMode('workspace-write')
        const beforeReview = service.requests.length
        await review()
        await expect.poll(async () => (await detail()).summary.status).toBe('failed')
        expect(service.requests).toHaveLength(beforeReview)
        expect((await detail()).messages.some(message => message.text.includes('Codex 审阅时不会询问'))).toBe(true)
        await page.screenshot({ path: `${output}/review-refused-390-dark.png`, animations: 'disabled' })
        await chooseMode('read-only')
        await review()
        await expect.poll(() => service!.requests.length).toBeGreaterThan(beforeReview)
        await expect.poll(async () => (await detail()).summary.status).toBe('idle')
        expect((await detail()).messages.at(-1)).toMatchObject({ role: 'assistant', state: 'completed' })
        await page.screenshot({ path: `${output}/reviewed-390-dark.png`, animations: 'disabled' })
        await writeFile(
          `${output}/evidence.json`,
          JSON.stringify(
            {
              actualCli: true,
              modelUpstream: 'local controlled Responses fixture',
              testPresence: true,
              temporaryHome: true,
              cliStorageReadByTest: false,
              modelRequests: service.requests.length,
              commands: (await detail()).commands,
              status: (await detail()).summary.status,
              reviewRefusedWithoutModelRequest: true,
              reviewedInReadOnly: true,
            },
            null,
            2,
          ) + '\n',
        )
      } catch (error) {
        await page.screenshot({ path: `${output}/failure.png`, animations: 'disabled' })
        throw error
      }
    } finally {
      try {
        await browser?.close()
      } finally {
        try {
          await host?.close()
        } finally {
          try {
            await service?.close()
          } finally {
            vi.unstubAllEnvs()
            await rm(root, { recursive: true, force: true })
          }
        }
      }
    }
  },
)

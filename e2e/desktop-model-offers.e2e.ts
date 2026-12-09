import { _electron, type ElectronApplication, type Page } from '@playwright/test'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { startFakeModels } from '@latch-code/testkit'
import type { ModelServiceOffersResponse, ProviderSettings } from '@latch-code/protocol'
import type { LatchPlugin } from '@latch-code/sdk'
import { writeHostState } from '@latch-code/host/host-state'
import { desktopShellEnvironment } from '@latch-code/host/desktop-host'
import { latchEnv } from '@latch-code/host/env'
import { startTestHost } from './helpers/host.ts'
import { noHorizontalOverflow, openSection, openSettings } from './helpers/layout.ts'

const OUTPUT = 'test-results/desktop-model-offers'
const KEY = 'sk-test-offered-service-0123456789'

async function capture(page: Page, name: string) {
  await page.screenshot({ path: `${OUTPUT}/${name}.png`, animations: 'disabled' })
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' })
  await page.screenshot({ path: `${OUTPUT}/${name}-dark.png`, animations: 'disabled' })
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' })
}

describe.skipIf(latchEnv(process.env, 'ELECTRON_E2E') !== '1' || process.platform !== 'darwin')(
  'native desktop shell: a model service a plugin offers',
  () => {
    it('lists the offer under 设置 › 模型服务, shows the added service with its plugin, and follows a moved address with the key typed again', async () => {
      const root = await mkdtemp(join(tmpdir(), 'latch-electron-model-offers-'))
      const first = await startFakeModels()
      const second = await startFakeModels()
      const answer: { value: string | undefined } = { value: `${first.origin}/v1` }
      const plugin: LatchPlugin = {
        id: 'local-models',
        name: '本机模型',
        version: '1.0.0',
        description: 'Runs a model service on this computer',
        activate(context) {
          context.registerModelService({
            id: 'runner',
            name: '本机运行器',
            kind: 'openai-compatible',
            help: '先启动本机运行器。',
            endpoint: () => answer.value,
          })
        },
      }
      const host = await startTestHost({ demo: false, plugins: [plugin] })
      let application: ElectronApplication | undefined
      try {
        const owner = await host.enroll({ listener: 'unix' })
        await writeHostState(host.dataDir, {
          version: 2,
          pid: process.pid,
          hostId: host.host.hostId,
          instanceId: host.host.instanceId,
          socketPath: host.host.socketPath,
          loopbackOrigin: host.host.loopbackOrigin,
          tlsOrigin: null,
          startedAt: new Date().toISOString(),
          dataDir: host.dataDir,
        })
        await mkdir(OUTPUT, { recursive: true })
        application = await _electron.launch({
          args: [
            resolve('apps/desktop/src/main.cjs'),
            `--latch-host-state=${join(host.dataDir, 'host.json')}`,
            `--latch-user-data=${join(root, 'electron')}`,
            '--latch-onboarding=done',
            '--use-mock-keychain',
          ],
          cwd: process.cwd(),
          env: Object.fromEntries(
            Object.entries(desktopShellEnvironment(process.env)).filter((entry): entry is [string, string] => entry[1] !== undefined),
          ),
          timeout: 30_000,
        })
        const app = application
        const page = await app.firstWindow()
        page.setDefaultTimeout(20_000)
        await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' })
        const resize = (width: number, height = 900) =>
          app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0]!.setContentSize(w!, h!), [width, height])
        await resize(1440)
        await page.getByRole('button', { name: '继续', exact: true }).click()
        await page.locator('.app-shell[data-connection="connected"]').waitFor()

        // ---- The offer, before anything is added ----
        const settings = await openSettings(page)
        await openSection(settings, '模型服务')
        const group = settings.getByText('插件提供', { exact: true })
        await group.waitFor()
        const offers = settings.locator('.provider-row', { hasText: '本机运行器' })
        await offers.waitFor()
        await offers.getByText('运行中', { exact: true }).waitFor()
        for (const width of [1440, 820, 390]) {
          await resize(width)
          await noHorizontalOverflow(page)
          await capture(page, `offer-${width}`)
        }
        await resize(1440)

        // 添加 opens the usual form with the offer's address and protocol fixed.
        await offers.getByRole('button', { name: '添加 本机运行器', exact: true }).click()
        const dialog = page.getByRole('dialog', { name: '添加 本机运行器', exact: true })
        await dialog.waitFor()
        await dialog.locator('input').first().waitFor()
        await capture(page, 'add-offer-1440')
        await page.keyboard.press('Escape')
        await dialog.waitFor({ state: 'detached' })

        // Added on this Mac (the form's own steps are the saved-service form's, covered elsewhere).
        const created = await owner.confirmed('providers', {
          method: 'POST',
          body: {
            name: '本机运行器',
            kind: 'openai-compatible',
            baseURL: `${first.origin}/v1`,
            apiKey: KEY,
            models: ['fake-model'],
            defaultModel: 'fake-model',
            offer: { pluginId: 'local-models', id: 'runner' },
          },
        })
        expect(created.status).toBe(201)
        const provider = ((await created.json()) as { provider: ProviderSettings }).provider
        await group.waitFor({ state: 'detached' })
        // The saved list is read when the page opens; this service was added outside it.
        await openSection(settings, 'Harness')
        await openSection(settings, '模型服务')
        const row = offers
        await row.getByText('本机模型', { exact: true }).waitFor()
        await capture(page, 'added-1440')

        // ---- The service moved to another port: said on its row, and followed with the key typed again ----
        answer.value = `${second.origin}/v1`
        await expect.poll(async () => (await owner.json<ModelServiceOffersResponse>('model-service-offers')).offers[0]?.moved).toBe(true)
        await row.getByText('地址变了', { exact: true }).waitFor()
        expect(await row.getByText('已连接', { exact: true }).count()).toBe(0)
        await capture(page, 'moved-1440')
        await row.getByRole('button', { name: '更新地址', exact: true }).click()
        const move = page
          .locator('dialog[open], [role="dialog"]')
          .filter({ has: page.locator('input[type="password"]') })
          .last()
        await move.waitFor()
        await capture(page, 'move-dialog-1440')
        await move.locator('input[type="password"]').fill(KEY)
        await move.getByRole('button').last().click()
        await expect
          .poll(
            async () =>
              (await owner.json<{ providers: ProviderSettings[] }>('providers')).providers.find(item => item.id === provider.id)?.baseURL,
          )
          .toBe(`${second.origin}/v1`)
        await row.getByText('地址变了', { exact: true }).waitFor({ state: 'detached' })
        await capture(page, 'followed-1440')
      } finally {
        await application?.close()
        await host.close()
        await first.close()
        await second.close()
        await rm(root, { recursive: true, force: true })
      }
    })
  },
)

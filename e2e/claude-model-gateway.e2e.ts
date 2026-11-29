import { chromium } from '@playwright/test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { AppSnapshot, ProviderSettings, TaskDetail } from '@latch-code/protocol'
import { startFakeModels } from '@latch-code/testkit'
import { browserLaunchOptions, connected, enrollBrowser } from './helpers/browser.ts'
import { startTestHost } from './helpers/host.ts'
import { noHorizontalOverflow } from './helpers/layout.ts'

afterEach(() => vi.unstubAllEnvs())

const live = process.env.LATCH_CLAUDE_GATEWAY_BINARY
/** The person's own `claude` runs on the Agent SDK wire, which takes no arguments; anything else is the adapter. */
const program = live !== undefined && basename(live) === 'claude' ? 'claude' : 'claude-agent-acp'
it.skipIf(!live).each(['anthropic', 'openai-compatible', 'openai-responses'] as const)(
  'chooses real Claude %s gateway models in the normal menus and restores the exact model',
  async kind => {
    const harness = 'claude-agent'
    const root = await mkdtemp(join(tmpdir(), `latch-ui-${harness}-gateway-`))
    for (const name of ['HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'CLAUDE_CONFIG_DIR']) {
      const directory = join(root, name.toLowerCase())
      await mkdir(directory)
      vi.stubEnv(name, directory)
    }
    vi.stubEnv('NO_PROXY', '127.0.0.1,localhost,::1')
    for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']) vi.stubEnv(name, 'http://127.0.0.1:9')
    const command = live!
    const service = await startFakeModels({ replies: [{ text: 'gateway menu answer' }] })
    const names = ['service-only-model', 'service-only-next']
    const serviceName =
      kind === 'anthropic' ? 'Temporary Anthropic' : kind === 'openai-responses' ? 'Temporary Responses' : 'Temporary Chat'
    const nativeValue = (id: string) => id
    const options = {
      uiDir: process.env.LATCH_E2E_UI_DIR ?? resolve('dist/web'),
      demo: false,
      dataDir: join(root, 'host'),
      workspaceRoot: join(root, 'project'),
      commandDirectories: () => [dirname(command)],
      loginPrograms: (name: string) => (name === program ? command : undefined),
      detectPreset: (preset: { id: string }) => (preset.id === harness ? { found: true, path: command } : { found: false }),
    }
    let host = await startTestHost(options)
    const port = Number(new URL(host.host.loopbackOrigin).port)
    let owner = await host.enroll({ listener: 'unix' })
    const browser = await chromium.launch(browserLaunchOptions())
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, locale: 'zh-CN', reducedMotion: 'reduce' })
    page.setDefaultTimeout(20_000)
    const output = `test-results/claude-model-gateway/${kind}`
    await mkdir(output, { recursive: true })
    const chip = (name: string) =>
      page
        .getByRole('button', { name: new RegExp(`^${name}：`, 'u') })
        .filter({ visible: true })
        .first()
    const row = (name: string | RegExp) =>
      page.getByRole('menuitemradio', { name }).or(page.getByRole('option', { name })).or(page.getByRole('radio', { name })).first()
    // The model panel lists one source at a time: the service's models are under Latch 网关 on the rail.
    const serviceSource = async () => {
      const tab = page
        .getByRole('tablist', { name: '来源', exact: true })
        .getByRole('tab', { name: 'Latch 网关', exact: true })
        .filter({ visible: true })
        .first()
      await tab.waitFor()
      await tab.click()
    }
    try {
      const added = await owner.confirmed('providers', {
        body: {
          name: serviceName,
          kind,
          baseURL: `${service.origin}/v1`,
          apiKey: 'sk-test-ui-gateway-0123456789',
          models: names,
          modelCapabilities: Object.fromEntries(
            names.map(model => [model, { thinking: ['none', 'low', 'medium', 'high', 'xhigh', 'max'] }]),
          ),
          defaultModel: names[0],
          confirmOrigin: true,
        },
      })
      expect(added.status).toBe(201)
      const provider = ((await added.json()) as { provider: ProviderSettings }).provider
      expect(
        (
          await owner.confirmed('agents', {
            body: {
              id: harness,
              name: harness,
              presetId: harness,
              command,
              args: program === 'claude' ? [] : ['--hide-claude-auth'],
              env: {},
            },
          })
        ).status,
      ).toBe(201)
      await enrollBrowser(page, host)
      await connected(page)
      await chip('模型').click()
      await serviceSource()
      await row(names[0]!).waitFor()
      if (kind !== 'anthropic')
        await page
          .getByRole('group', { name: serviceName, exact: true })
          .filter({ visible: true })
          .first()
          .locator('.ui-board-heading', { hasText: '实验性' })
          .waitFor()
      await page.screenshot({ path: `${output}/draft.png`, animations: 'disabled' })
      await row(names[0]!).click()
      const draft = page.getByRole('textbox', { name: '新会话消息', exact: true })
      await draft.fill('model Reply once through the chosen service.')
      await draft.press('Meta+Enter')
      await expect.poll(async () => (await owner.json<AppSnapshot>('snapshot')).tasks.length).toBe(1)
      const sessionId = (await owner.json<AppSnapshot>('snapshot')).tasks[0]!.id
      const detail = () => owner.json<TaskDetail>(`tasks/${sessionId}`)
      await expect.poll(async () => (await detail()).summary.status, { timeout: 60_000 }).toBe('idle')
      expect(
        service.requests.some(
          request =>
            request.model === names[0]
            && request.wire
              === (kind === 'anthropic' ? 'anthropic-messages' : kind === 'openai-responses' ? 'responses' : 'chat-completions'),
        ),
      ).toBe(true)
      expect((await detail()).summary.modelRoute?.providerId).toBe(provider.id)
      await page
        .locator('.transcript')
        .getByText(/gateway menu answer/u)
        .first()
        .waitFor()
      for (const [width, colorScheme] of [
        [1440, 'light'],
        [820, 'dark'],
        [390, 'light'],
      ] as const) {
        const chosen = names[width === 820 ? 0 : 1]!
        await page.setViewportSize({ width, height: 1000 })
        await page.emulateMedia({ colorScheme })
        // A session's switch keeps the panel open on the new model's levels: closed before the chip opens it again.
        const panel = page.locator('.model-board').filter({ visible: true })
        if (await panel.count()) {
          await page.keyboard.press('Escape')
          await expect.poll(() => panel.count()).toBe(0)
        }
        await chip('模型').click()
        await row(new RegExp(chosen, 'u')).waitFor()
        await noHorizontalOverflow(page)
        await page.screenshot({ path: `${output}/models-${width}.png`, animations: 'disabled' })
        await row(new RegExp(chosen, 'u')).click()
        await expect
          .poll(async () => (await detail()).config?.find(option => option.category === 'model')?.currentValue)
          .toBe(nativeValue(chosen))
        // The panel stays open on the new model's levels; left open, the next width draws a second one over it.
        await page.keyboard.press('Escape')
        await expect.poll(() => page.getByRole('menuitemradio', { name: new RegExp(chosen, 'u') }).count()).toBe(0)
      }
      await page.setViewportSize({ width: 1440, height: 1000 })
      await host.close()
      host = await startTestHost({ ...options, port })
      owner = await host.enroll({ listener: 'unix' })
      await page.reload()
      await connected(page)
      const next = page.getByRole('textbox', { name: '继续对话', exact: true })
      await next.fill('model Reply once after recovery.')
      await next.press('Meta+Enter')
      await expect.poll(async () => service.requests.some(request => request.model === names[1]), { timeout: 60_000 }).toBe(true)
      await expect.poll(async () => (await detail()).summary.status).toBe('idle')
      expect((await detail()).config?.find(option => option.category === 'model')?.currentValue).toBe(nativeValue(names[1]!))
      await expect
        .poll(() =>
          page
            .locator('.transcript')
            .getByText(/gateway menu answer/u)
            .count(),
        )
        .toBe(2)
      await noHorizontalOverflow(page)
      await page.screenshot({ path: `${output}/restored.png`, animations: 'disabled' })
      await writeFile(
        `${output}/evidence.json`,
        JSON.stringify({
          actualCli: Boolean(live),
          upstream:
            kind === 'anthropic'
              ? 'local fake Anthropic Messages'
              : kind === 'openai-responses'
                ? 'local fake Responses'
                : 'local fake Chat Completions',
          testPresence: true,
          privateHome: true,
          model: names[1],
          requests: service.requests.length,
        }),
      )
    } catch (error) {
      if (await page.locator('.app-shell').count()) {
        await page.screenshot({ path: `${output}/failure.png`, animations: 'disabled' })
        await writeFile(
          `${output}/failure-models.json`,
          JSON.stringify((await owner.json<AppSnapshot>('snapshot')).tasks.map(task => ({ id: task.id, route: task.modelRoute }))),
        )
        await writeFile(`${output}/failure-menu.txt`, (await page.locator('[role=menu], [role=listbox]').allTextContents()).join('\n'))
      }
      throw error
    } finally {
      await browser.close()
      await host.close()
      await service.close()
      await rm(root, { recursive: true, force: true })
    }
  },
)

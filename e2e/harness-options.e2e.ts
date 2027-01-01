import { chromium, type Browser, type Locator, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { AGENT_PRESETS, type AppSnapshot, type TaskDetail } from '@latch-code/protocol'
import { FAKE_ACP_AGENT, FAKE_CODEX_APP_SERVER, type TestDevice } from '@latch-code/testkit'
import { browserLaunchOptions, connected, enrollBrowser } from './helpers/browser.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { noHorizontalOverflow, openSession, permissionControl, permissionWords, settleShell } from './helpers/layout.ts'
import { promptValue } from './helpers/prompt.ts'

const OUTPUT = 'test-results/harness-options'

function holdRequest() {
  let release!: () => void
  const waiting = new Promise<void>(resolve => {
    release = resolve
  })
  return { waiting, release }
}
/** The phone's entry on the start page: the same one entry as on a desktop, at the end of the input's line. */
const phonePermission = (page: Page) => permissionControl(page.locator('.workbench-home form.composer'))

const refreshModels = (page: Page) =>
  page.getByRole('menuitem', { name: '刷新模型列表', exact: true }).or(page.getByRole('button', { name: '刷新模型列表', exact: true }))

/** The new draft is the home's input: already in sight, or where 新建会话 leads. */
async function openNew(page: Page) {
  const home = page.locator('.workbench-home')
  if (!(await home.isVisible())) await page.getByRole('button', { name: '新建会话', exact: true }).filter({ visible: true }).first().click()
  await home.getByRole('textbox', { name: '新会话消息', exact: true }).waitFor()
}

/** Each level's own sentence, the same in Codex's list and in the sessions the fake agent opens. */
const LEVELS: Record<string, string> = {
  low: 'Prefer for routine or latency-sensitive tasks.',
  high: 'The default balance for most tasks.',
  max: 'Reserve for the hardest quality-first tasks.',
}
const effort = (reasoningEffort: string) => ({ reasoningEffort, description: LEVELS[reasoningEffort]! })
/** What Codex's own model list says, in the shape the session's options take after it. */
const CODEX_MODELS = JSON.stringify([
  {
    id: 'small',
    displayName: 'Small',
    hidden: false,
    isDefault: true,
    defaultReasoningEffort: 'low',
    supportedReasoningEfforts: [effort('low'), effort('high')],
  },
  {
    id: 'large',
    displayName: 'Large',
    hidden: false,
    isDefault: false,
    defaultReasoningEffort: 'low',
    supportedReasoningEfforts: [effort('low'), effort('high'), effort('max')],
  },
])

/** A Harness's own models, thinking and modes, chosen in a draft from what it listed or its last session offered. */
describe("choosing a Harness's own options before the first message", () => {
  let directory: string
  let models: string
  let log: string
  let host: TestHost
  let owner: TestDevice
  let browser: Browser

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'latch-e2e-options-'))
    models = join(directory, 'models')
    log = join(directory, 'agent.log')
    const bin = join(directory, 'bin')
    await mkdir(bin)
    // Only the adapter: with no Codex of its own here, choosing the preset saves it on codex-acp, which runs the Codex it
    // ships (here, the fake app-server the fake agent answers as).
    for (const name of ['codex-acp']) {
      await writeFile(
        join(bin, name),
        [
          '#!/bin/sh',
          `export FAKE_ACP_STATE='${join(directory, 'state.json')}' FAKE_ACP_LOG='${log}' FAKE_ACP_MODELS_FILE='${models}' FAKE_ACP_CONFIG_ANSWER_FILE='${join(directory, 'config-answer')}'`,
          'export FAKE_ACP_MODES=read-only,workspace-write,agent,agent-full-access FAKE_ACP_INITIAL_MODE=read-only FAKE_ACP_CONFIG=options FAKE_ACP_CAPS=resume',
          `export FAKE_ACP_EFFORT_BY_MODEL=1 FAKE_ACP_EFFORT_ID=reasoning_effort FAKE_ACP_EFFORT_DESCRIPTIONS=1 FAKE_CODEX_MODELS='${CODEX_MODELS}'`,
          `exec '${process.execPath}' '${FAKE_ACP_AGENT}' "$@"`,
        ].join('\n'),
      )
      await chmod(join(bin, name), 0o755)
    }
    host = await startTestHost({
      demo: false,
      sessionFolders: true,
      hostName: '测试执行电脑',
      detectPreset: preset => (preset.id === 'codex' ? { found: true, path: join(bin, 'codex-acp') } : { found: false }),
      // Only this directory: no agent installed on the computer running the test is ever found.
      commandDirectories: () => [bin],
    })
    owner = await host.enroll({ listener: 'unix' })
    // Saved on this Mac first: a page elsewhere is offered no preset, and nothing reads a definition not confirmed here.
    const preset = AGENT_PRESETS.find(item => item.id === 'codex')!
    const saved = await owner.confirmed('agents', {
      method: 'POST',
      body: { id: 'codex', name: 'Codex', presetId: 'codex', command: preset.command, args: preset.args, env: {} },
    })
    expect(saved.status).toBe(201)
    browser = await chromium.launch(browserLaunchOptions())
    await mkdir(OUTPUT, { recursive: true })
  })
  afterAll(async () => {
    await browser?.close()
    await host?.close()
    await rm(directory, { recursive: true, force: true })
  })
  afterEach(async context => {
    try {
      const snapshot = await owner.json<AppSnapshot>('snapshot')
      const tasks = snapshot.tasks
      if (context.task.result?.state === 'fail') {
        const pages = browser.contexts().flatMap(context => context.pages())
        await Promise.allSettled(
          pages.map(async (page, index) => {
            if (await page.locator('.app-shell').count())
              await page.screenshot({ path: `${OUTPUT}/failure-${index}.png`, animations: 'disabled' })
          }),
        )
      }
      for (const task of tasks.filter(task => task.status === 'running' || task.status === 'waiting-approval'))
        await owner.json(`tasks/${task.id}/cancel`, { method: 'POST', body: { requestId: randomUUID(), runId: task.runId } })
    } finally {
      await Promise.all(browser.contexts().map(context => context.close()))
    }
  })

  const open = async (width: number, theme: 'light' | 'dark', beforeEnroll?: (page: Page) => Promise<void>): Promise<Page> => {
    const context = await browser.newContext({
      viewport: { width, height: 900 },
      colorScheme: theme,
      locale: 'zh-CN',
      reducedMotion: 'reduce',
    })
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    await beforeEnroll?.(page)
    await enrollBrowser(page, host, { scopes: ['view', 'run', 'admin'] })
    await connected(page)
    return page
  }
  const shot = (page: Page, name: string) => page.screenshot({ path: `${OUTPUT}/${name}.png`, animations: 'disabled' })
  const input = (page: Page) => page.getByRole('textbox', { name: '新会话消息', exact: true })
  // 思考 is set in the model's entry: its level stands after the model's name on the one chip, and the chip opens both.
  const chip = (page: Page, name: string): Locator =>
    page.getByRole('button', { name: new RegExp(`^${name === '思考' ? '模型' : name}：`, 'u') }).first()
  /** Opens the entry's panel for a level, unless a model picked a moment ago left it open. */
  const openThinking = async (page: Page) => {
    const entry = chip(page, '思考')
    if ((await entry.getAttribute('aria-expanded')) !== 'true') await entry.click()
  }
  /** Opens the permission's popover beside the Harness, unless it is open already. */
  const openEntry = async (page: Page) => {
    const control = permissionControl(page)
    if ((await control.getAttribute('aria-expanded')) !== 'true') await control.click()
  }
  const send = async (page: Page, text: string) => {
    await input(page).fill(text)
    await input(page).press('Meta+Enter')
    // With no project yet, sending asks where; a new empty folder is fine here.
    const elsewhere = page.getByRole('menuitemradio', { name: /^不选项目/u }).or(page.getByRole('radio', { name: /^不选项目/u }))
    if (
      await elsewhere.waitFor({ timeout: 3_000 }).then(
        () => true,
        () => false,
      )
    ) {
      await elsewhere.click()
      await input(page).press('Meta+Enter')
    }
    await page
      .locator('.transcript')
      .getByText(`echo: ${text}`, { exact: true })
      .first()
      .waitFor({ timeout: 20_000 })
      .catch(async (error: unknown) => {
        await shot(page, `failed-send-${text}`)
        throw error
      })
  }
  const startNew = async (page: Page) => {
    await openNew(page)
    await input(page).waitFor()
  }
  const latest = async () => {
    const tasks = (await owner.json<AppSnapshot>('snapshot')).tasks.toSorted((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? ''))
    return owner.json<TaskDetail>(`tasks/${tasks.at(-1)!.id}`)
  }
  const current = (detail: TaskDetail, id: string) => detail.config?.find(option => option.id === id)?.currentValue
  /** A row of an open picker; a searchable one lists its rows as options. */
  // The 模型 and 思考 chips open the same panel: the row is the one in the layer that is open, not one fading out.
  const row = (page: Page, name: RegExp | string) =>
    page
      .locator(':popover-open, dialog[open]')
      .getByRole('menuitemradio', { name })
      .or(page.locator(':popover-open, dialog[open]').getByRole('option', { name }))
      .or(page.locator(':popover-open, dialog[open]').getByRole('radio', { name }))
      .filter({ visible: true })
      .first()

  it("prefetches Codex's own list in the draft composer while keeping an earlier choice, and starts on the picks", async () => {
    const read = holdRequest()
    let reads = 0
    const page = await open(1440, 'light', async created => {
      await created.route('**/link/api/agents/codex/catalogue', async route => {
        reads++
        await read.waiting
        await route.continue().catch(() => {})
      })
    })
    await expect.poll(() => chip(page, '模型').innerText()).toContain('正在读取…')
    // The three controls carry their names for the keys that open them, in a draft as in a session.
    await expect
      .poll(() =>
        page
          .locator('.composer-stack [data-composer-control]')
          .filter({ visible: true })
          .evaluateAll(nodes => nodes.map(node => (node as HTMLElement).dataset.composerControl)),
      )
      .toEqual(['harness', 'permission', 'model'])
    const agent = async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean)
    // The known ladder is available before the prefetch settles, even though Codex's model/list reports no modes.
    await openEntry(page)
    await row(page, /Read Only/u).waitFor()
    await row(page, /Auto Review/u).waitFor()
    await row(page, /Full Access/u).waitFor()
    await row(page, /Workspace Write/u).click()
    // The popover stays open on the choice: the control follows it.
    await expect.poll(() => permissionWords(page)).toContain('Workspace Write')
    await shot(page, 'permission-before-read-1440-light')
    await page.keyboard.press('Escape')
    // The first read can finish before the snapshot carrying it. Opening the panel in that gap must not start the CLI twice.
    const snapshot = holdRequest()
    await page.route('**/link/api/snapshot', async route => {
      await snapshot.waiting
      await route.continue()
    })
    try {
      await chip(page, '模型').click()
      const answered = page.waitForResponse('**/link/api/agents/codex/catalogue')
      read.release()
      await (await answered).finished()
      await page.keyboard.press('Escape')
      await chip(page, '模型').click()
      await page.getByText('正在读取 Codex 的模型列表…', { exact: true }).waitFor()
      await page.keyboard.press('Escape')
      expect(reads).toBe(1)
    } finally {
      snapshot.release()
    }
    await expect.poll(() => chip(page, '模型').innerText(), { timeout: 20_000 }).toContain('Small')
    await expect.poll(() => chip(page, '思考').innerText()).toContain('Low')
    await chip(page, '模型').click()
    await refreshModels(page).waitFor()
    await row(page, /Large/u).waitFor()
    await shot(page, 'read-1440-light')
    expect((await agent()).filter(line => line.includes('"session/new"'))).toEqual([])
    expect((await agent()).filter(line => line.includes('"model/list"')).length).toBe(1)
    await page.keyboard.press('Escape')
    // A late catalogue must keep the earlier draft choice.
    await expect.poll(() => permissionWords(page)).toContain('Workspace Write')
    await openEntry(page)
    await row(page, /Read Only/u).click()
    await page.keyboard.press('Escape')
    // Opening it again reads nothing more.
    await chip(page, '模型').click()
    await page.keyboard.press('Escape')
    expect((await agent()).filter(line => line.includes('"model/list"')).length).toBe(1)

    await send(page, '第一轮')
    await startNew(page)
    // What the first session offered, before anything is sent.
    await expect.poll(() => chip(page, '模型').innerText()).toContain('Small')
    await expect.poll(() => chip(page, '思考').innerText()).toContain('Low')
    await expect.poll(() => permissionWords(page)).toContain('Read Only')
    await chip(page, '模型').click()
    await row(page, /Large/u).waitFor()
    await refreshModels(page).waitFor()
    expect(await page.getByText('发第一条消息后可以换', { exact: true }).count()).toBe(0)
    await shot(page, 'listed-1440-light')
    await row(page, /Large/u).click()
    await page.keyboard.press('Escape')
    // Codex's list said what thinking Large offers, so 思考 says it before any session ran on Large.
    await expect.poll(() => chip(page, '模型').innerText()).toContain('Large')
    await expect.poll(() => chip(page, '思考').innerText()).toContain('Low')
    await openThinking(page)
    await row(page, /^Max/u).waitFor()
    await shot(page, 'large-thinking-1440-light')
    await row(page, /^Max/u).click()
    await page.keyboard.press('Escape')

    // Four modes, one segment each, tightest first: moving previews a mode's name and line, choosing takes Enter.
    await openEntry(page)
    await expect
      .poll(() =>
        page
          .locator('.ui-mode-strip-option')
          .filter({ visible: true })
          .evaluateAll(nodes => nodes.map(node => node.getAttribute('aria-label'))),
      )
      .toEqual(['Read Only', 'Workspace Write', 'Auto Review', 'Full Access'])
    await expect.poll(() => page.locator('.ui-mode-strip-name').filter({ visible: true }).innerText()).toBe('Read Only')
    // The strip is the popover's one tab stop: from there the arrows preview.
    await page.locator('.permission-panel [role="radio"][aria-checked="true"]').filter({ visible: true }).first().focus()
    await page.keyboard.press('ArrowRight')
    await expect.poll(() => page.locator('.ui-mode-strip-name').filter({ visible: true }).innerText()).toBe('Workspace Write')
    expect(await permissionWords(page)).toContain('Read Only')
    await shot(page, 'permission-strip-1440-light')
    await page.keyboard.press('Enter')
    await expect.poll(() => permissionWords(page)).toContain('Workspace Write')
    await shot(page, 'picked-1440-light')

    // Record each state actually drawn between selecting the session and the first reply, including the time the
    // Harness takes to apply each choice. Checking the final chip alone misses a flash of its initial defaults.
    const readLabels = await page.evaluateHandle(() => {
      const seen = new Set<string>()
      const observer = new MutationObserver(() => {
        const thinking = document.querySelector('.transcript .thinking-line')
        if (!thinking) return
        const authorModel = thinking.closest('.turn-reply')?.querySelector('.assistant-meta-model')?.textContent ?? ''
        const model = document.querySelector<HTMLElement>('[data-composer-control="model"] button.entry-picker')?.innerText ?? ''
        const permission = document.querySelector('[data-composer-control="permission"] button')?.getAttribute('aria-label') ?? ''
        seen.add([authorModel, model.replace(/\s+/gu, ' ').trim(), permission].join(' / '))
      })
      observer.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true })
      return () => {
        observer.disconnect()
        return [...seen]
      }
    })
    const answer = join(directory, 'config-answer')
    await writeFile(answer, 'slow:750')
    try {
      await Promise.all([
        send(page, '第二轮'),
        page
          .locator('.transcript .thinking-line')
          .waitFor()
          .then(() => shot(page, 'starting-1440-light')),
      ])
    } finally {
      await rm(answer)
    }
    expect(await readLabels.evaluate(read => read())).toEqual(['Large / Large Max / 权限：Workspace Write'])
    const second = await latest()
    expect(current(second, 'model')).toBe('large')
    expect(current(second, 'reasoning_effort')).toBe('max')
    expect(current(second, 'mode')).toBe('workspace-write')
    expect((await agent()).filter(line => line.includes('"session/set_config_option"')).length).toBeGreaterThanOrEqual(2)

    // The model, its thinking and the mode the person picked stay picked for the next draft.
    await startNew(page)
    await expect.poll(() => chip(page, '模型').innerText()).toContain('Large')
    await expect.poll(() => chip(page, '思考').innerText()).toContain('Max')
    await expect.poll(() => permissionWords(page)).toContain('Workspace Write')
    await openThinking(page)
    // Routine descriptions stay out of the list; every level remains reachable by its own name.
    for (const level of ['Low', 'High', 'Max']) await row(page, new RegExp(`^${level}`, 'u')).waitFor()
    for (const text of Object.values(LEVELS)) expect(await page.getByText(text, { exact: true }).count()).toBe(0)
    await shot(page, 'thinking-compact-1440-light')
    await row(page, /^High/u).click()
    await page.keyboard.press('Escape')
    await expect.poll(() => chip(page, '思考').innerText()).toContain('High')
    expect(await chip(page, '模型').innerText()).toContain('Large')
    await page.reload()
    await connected(page)
    // A reload opens the session that was open; the draft's picks wait on the home, where 新建会话 leads.
    await startNew(page)
    await expect.poll(() => chip(page, '模型').innerText()).toContain('Large')
    await expect.poll(() => chip(page, '思考').innerText()).toContain('High')
    await expect.poll(() => permissionWords(page)).toContain('Workspace Write')
    await noHorizontalOverflow(page)
    await page.context().close()
  })

  it('fails the turn with the model it no longer offers, and goes on once another is picked', async () => {
    await writeFile(models, 'small')
    // A fresh browser sees the Large model and Max level reported by the preceding session.
    const page = await open(1440, 'dark')
    await chip(page, '模型').click()
    await shot(page, 'listed-1440-dark')
    await row(page, /Large/u).click()
    await page.keyboard.press('Escape')
    await expect.poll(() => chip(page, '模型').innerText()).toContain('Large')
    await expect.poll(() => chip(page, '思考').innerText()).toContain('Max')
    await openThinking(page)
    await row(page, /^High/u).click()
    await page.keyboard.press('Escape')
    await expect.poll(() => chip(page, '思考').innerText()).toContain('High')
    await openEntry(page)
    await row(page, /Workspace Write/u).click()
    await page.keyboard.press('Escape')
    await input(page).fill('第三轮')
    await input(page).press('Meta+Enter')
    // With no project yet, sending asks where; a new empty folder is fine here.
    const elsewhere = page.getByRole('menuitemradio', { name: /^不选项目/u }).or(page.getByRole('radio', { name: /^不选项目/u }))
    if (
      await elsewhere.waitFor({ timeout: 3_000 }).then(
        () => true,
        () => false,
      )
    ) {
      await elsewhere.click()
      await input(page).press('Meta+Enter')
    }
    await page
      .getByText('Codex 现在没有模型「Large」，这条消息没有发出。再发送会用「Small」，也可以先在模型里换一个。')
      .first()
      .waitFor({ timeout: 20_000 })
    await shot(page, 'model-gone-1440-dark')
    // The session shows what it runs on now, the rest of the draft with it, and a retry runs on that.
    await expect.poll(() => chip(page, '模型').innerText()).toContain('Small')
    await expect.poll(() => chip(page, '思考').innerText()).toContain('High')
    await expect.poll(() => permissionWords(page)).toContain('Workspace Write')
    await page.getByRole('button', { name: '重试', exact: true }).first().click()
    await page.locator('.transcript').getByText('echo: 第三轮', { exact: true }).first().waitFor({ timeout: 20_000 })
    const retried = await latest()
    expect([current(retried, 'model'), current(retried, 'reasoning_effort'), current(retried, 'mode')]).toEqual([
      'small',
      'high',
      'workspace-write',
    ])
    await expect.poll(async () => (await latest()).summary.status).toBe('idle')
    await page.waitForTimeout(1500)
    await shot(page, 'model-gone-recovered-1440-dark')
    // The next draft has caught up with what the agent offers.
    await startNew(page)
    await expect.poll(() => chip(page, '模型').innerText()).toContain('Small')
    await chip(page, '模型').click()
    expect(await row(page, /Large/u).count()).toBe(0)
    await page.keyboard.press('Escape')
    await page.context().close()
    await rm(models)
  })

  it('starts on a model ID typed for the Harness, and forgets it once removed', async () => {
    const page = await open(1280, 'dark')
    await chip(page, '模型').click()
    await page
      .getByRole('menuitem', { name: '填写模型 ID…', exact: true })
      .or(page.getByRole('button', { name: '填写模型 ID…', exact: true }))
      .click()
    await page.getByRole('textbox', { name: '模型 ID' }).fill('vendor/typed')
    await shot(page, 'typed-panel-1280-dark')
    await page.getByRole('button', { name: '添加并选用' }).click()
    await page.getByRole('textbox', { name: '模型 ID' }).waitFor({ state: 'hidden' })
    await expect.poll(() => chip(page, '模型').innerText()).toContain('vendor/typed')
    await send(page, '第四轮')
    expect(current(await latest(), 'model')).toBe('vendor/typed')
    await startNew(page)
    await chip(page, '模型').click()
    await row(page, /vendor\/typed/u).waitFor()
    await page
      .getByRole('menuitem', { name: '填写模型 ID…', exact: true })
      .or(page.getByRole('button', { name: '填写模型 ID…', exact: true }))
      .click()
    const removeTyped = page.getByRole('button', { name: '移除 vendor/typed' })
    await removeTyped.click()
    await removeTyped.waitFor({ state: 'hidden' })
    await expect
      .poll(async () => (await owner.json<AppSnapshot>('snapshot')).catalog!.harnesses.find(item => item.id === 'codex')?.customModels)
      .toBeUndefined()
    await page.context().close()
  })

  it('sends a message after the thinking picked a moment before, so its turn runs on it', async () => {
    const page = await open(1440, 'light')
    await send(page, '第五轮')
    const session = await latest()
    expect(current(session, 'reasoning_effort')).toBe('low')
    const order: string[] = []
    page.on('request', request => {
      if (request.method() === 'POST' && /\/tasks\/[^/]+\/prompt$/u.test(request.url())) order.push('prompt sent')
    })
    page.on('response', response => {
      if (response.request().method() === 'POST' && /\/tasks\/[^/]+\/config$/u.test(response.url())) order.push('config answered')
    })
    // The change takes a while to reach the Host; the message must not overtake it.
    await page.route(/\/tasks\/[^/]+\/config$/u, async route => {
      await new Promise(resolve => setTimeout(resolve, 1500))
      await route.continue()
    })
    // In a session too, each control carries its name.
    expect(
      await page
        .locator('.composer-stack [data-composer-control]')
        .filter({ visible: true })
        .evaluateAll(nodes => nodes.map(node => (node as HTMLElement).dataset.composerControl)),
    ).toEqual(['harness', 'permission', 'model'])
    await openThinking(page)
    await row(page, /^High/u).click()
    await page.keyboard.press('Escape')
    const next = page.getByRole('textbox', { name: '继续对话', exact: true })
    await next.fill('第六轮')
    await next.press('Meta+Enter')
    await page.locator('.transcript').getByText('echo: 第六轮', { exact: true }).first().waitFor({ timeout: 20_000 })
    await shot(page, 'thinking-then-send-1440-light')
    expect(order).toEqual(['config answered', 'prompt sent'])
    const after = await owner.json<TaskDetail>(`tasks/${session.summary.id}`)
    expect(current(after, 'reasoning_effort')).toBe('high')
    expect(await page.getByText('结果未知', { exact: false }).count()).toBe(0)
    await expect.poll(() => chip(page, '思考').innerText()).toContain('High')
    await page.context().close()
  })

  it.each(['unsupported', 'error-after-take'])(
    'keeps the next message as a draft if tightening permissions after a stop fails (%s)',
    async outcome => {
      const page = await open(1440, 'light')
      const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: {
          harnessId: 'codex',
          requestId: randomUUID(),
          prompt: 'steerable hold',
          config: [{ configId: '~mode', value: 'agent-full-access' }],
        },
      })
      await openSession(page, sessionId)
      await page.locator('.transcript').getByText('working', { exact: true }).waitFor()
      await expect.poll(() => permissionWords(page)).toContain('Full Access')
      await owner.json(`tasks/${sessionId}/prompt`, {
        method: 'POST',
        body: { requestId: randomUUID(), prompt: '排队的消息', queue: true },
      })
      await page.getByRole('button', { name: '停止', exact: true }).filter({ visible: true }).click()
      await expect.poll(async () => (await latest()).summary.status).toBe('cancelled')
      const queue = page.getByRole('region', { name: '排队发送', exact: true })
      await queue.getByRole('button', { name: '展开排队消息', exact: true, expanded: false }).click()
      const resume = queue.getByRole('button', { name: '确认恢复', exact: true })
      await expect.poll(() => resume.isEnabled()).toBe(true)

      const answer = join(directory, 'config-answer')
      let release!: () => void
      const waiting = new Promise<void>(resolve => {
        release = resolve
      })
      const sent: string[] = []
      page.on('request', request => {
        if (request.method() === 'POST' && request.url().endsWith(`/tasks/${sessionId}/prompt`)) sent.push('prompt')
      })
      try {
        await writeFile(answer, outcome)
        await page.route(
          `**/tasks/${sessionId}/config`,
          async route => {
            await waiting
            await route.continue()
          },
          { times: 1 },
        )
        await openEntry(page)
        const response = page.waitForResponse(`**/tasks/${sessionId}/config`)
        await row(page, /Read Only/u).click()
        await page.keyboard.press('Escape')
        expect(await resume.isEnabled()).toBe(false)
        expect(await queue.getByRole('button', { name: '编辑', exact: true }).isEnabled()).toBe(true)
        expect(await queue.getByRole('button', { name: '移除', exact: true }).isEnabled()).toBe(true)
        const next = page.getByRole('textbox', { name: '继续对话', exact: true })
        await next.fill('切换权限后继续')
        await next.press('Meta+Enter')
        release()
        expect((await response).ok()).toBe(false)
        await rm(answer)
        if (outcome === 'unsupported') {
          await openEntry(page)
          await expect.poll(() => permissionControl(page).getAttribute('aria-busy')).toBeNull()
          await row(page, /Read Only/u).click()
          await page.keyboard.press('Escape')
        } else {
          const check = page.locator('[data-config-unknown]').getByRole('button', { name: '核对', exact: true })
          await check.waitFor()
          expect(await resume.isEnabled()).toBe(false)
          await shot(page, 'permission-unconfirmed-after-stop-1440-light')
          await next.press('Meta+Enter')
          await check.click()
          await check.waitFor({ state: 'hidden' })
        }
        await expect.poll(() => permissionWords(page)).toContain('Read Only')
        await expect.poll(() => resume.isEnabled()).toBe(true)
        expect(sent).toEqual([])
        expect(await promptValue(next)).toBe('切换权限后继续')
        await next.press('Meta+Enter')
        await page.locator('.transcript').getByText('echo: 切换权限后继续', { exact: true }).waitFor()
        expect(sent).toEqual(['prompt'])
        const turns = (await readFile(log, 'utf8'))
          .trim()
          .split('\n')
          .map(line => JSON.parse(line) as { event: string; mode?: string })
        expect(turns.findLast(turn => turn.event === 'prompt-mode')?.mode).toBe('read-only')
      } finally {
        release()
        await rm(answer, { force: true })
      }
    },
  )

  it.each(['unsupported', 'error-after-take'])(
    'keeps the attachment and draft when a permission change fails while sending waits for the upload (%s)',
    async outcome => {
      const page = await open(1440, 'light')
      const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: {
          harnessId: 'codex',
          requestId: randomUUID(),
          prompt: '第一轮',
          config: [{ configId: '~mode', value: 'agent-full-access' }],
        },
      })
      await openSession(page, sessionId)
      await page.locator('.transcript').getByText('echo: 第一轮', { exact: true }).waitFor()
      await expect.poll(() => permissionWords(page)).toContain('Full Access')

      const answer = join(directory, 'config-answer')
      let release!: () => void
      const uploading = new Promise<void>(resolve => {
        release = resolve
      })
      const prompts: string[][] = []
      page.on('request', request => {
        if (request.method() === 'POST' && request.url().endsWith(`/tasks/${sessionId}/prompt`))
          prompts.push(request.postDataJSON().attachmentIds ?? [])
      })
      try {
        await page.route(
          '**/link/api/attachments',
          async route => {
            await uploading
            await route.continue()
          },
          { times: 1 },
        )
        const composer = page.locator('form.composer:visible')
        const next = composer.getByRole('textbox', { name: '继续对话', exact: true })
        await composer.getByLabel('选择附件', { exact: true }).setInputFiles({
          name: 'notes.txt',
          mimeType: 'text/plain',
          buffer: Buffer.from('permission test'),
        })
        await next.fill('带附件继续')
        await composer.getByRole('button', { name: '发送', exact: true }).click()
        const cancel = composer.getByRole('button', { name: '取消发送', exact: true })
        await cancel.waitFor()

        await writeFile(answer, outcome)
        await openEntry(page)
        const changed = page.waitForResponse(`**/tasks/${sessionId}/config`)
        await row(page, /Read Only/u).click()
        await page.keyboard.press('Escape')
        const check = composer.locator('[data-config-unknown]').getByRole('button', { name: '核对', exact: true })
        expect((await changed).ok()).toBe(false)
        if (outcome === 'error-after-take') await check.waitFor()
        else await expect.poll(() => permissionControl(page).getAttribute('aria-busy')).toBeNull()
        const response = page.waitForResponse('**/link/api/attachments')
        release()
        const uploaded = await response
        expect(uploaded.ok()).toBe(true)
        const { attachment } = (await uploaded.json()) as { attachment: { id: string } }
        await cancel.waitFor({ state: 'hidden' })
        await rm(answer)
        if (outcome === 'error-after-take') {
          await check.click()
          await check.waitFor({ state: 'hidden' })
        } else {
          await openEntry(page)
          await row(page, /Read Only/u).click()
          await page.keyboard.press('Escape')
        }
        await expect.poll(() => permissionWords(page)).toContain('Read Only')
        expect(prompts).toEqual([])
        expect(await promptValue(next)).toBe('带附件继续')
        expect(
          await composer.locator('.attachment-draft[data-state="ready"]').getByRole('button', { name: 'notes.txt', exact: true }).count(),
        ).toBe(1)
        await next.press('Meta+Enter')
        await expect.poll(() => prompts).toEqual([[attachment.id]])
        await expect
          .poll(
            async () => (await latest()).messages.find(message => message.role === 'user' && message.text === '带附件继续')?.attachments,
          )
          .toMatchObject([{ id: attachment.id }])
      } finally {
        release()
        await rm(answer, { force: true })
      }
    },
  )

  it('resends a turn after the thinking picked a moment before, so the retry runs on it', async () => {
    const page = await open(1440, 'dark')
    await send(page, '第七轮')
    const session = await latest()
    expect(current(session, 'reasoning_effort')).toBe('low')
    const order: string[] = []
    page.on('request', request => {
      if (request.method() === 'POST' && /\/tasks\/[^/]+\/prompt$/u.test(request.url())) order.push('prompt sent')
    })
    page.on('response', response => {
      if (response.request().method() === 'POST' && /\/tasks\/[^/]+\/config$/u.test(response.url())) order.push('config answered')
    })
    await page.route(/\/tasks\/[^/]+\/config$/u, async route => {
      await new Promise(resolve => setTimeout(resolve, 1500))
      await route.continue()
    })
    await openThinking(page)
    await row(page, /^High/u).click()
    await page.keyboard.press('Escape')
    const transcript = page.locator('.transcript')
    await transcript.getByText('echo: 第七轮', { exact: true }).hover()
    await transcript.getByRole('button', { name: '重试', exact: true }).last().click()
    await expect.poll(() => transcript.getByText('echo: 第七轮', { exact: true }).count(), { timeout: 20_000 }).toBe(2)
    await shot(page, 'thinking-then-retry-1440-dark')
    expect(order).toEqual(['config answered', 'prompt sent'])
    const after = await owner.json<TaskDetail>(`tasks/${session.summary.id}`)
    expect(current(after, 'reasoning_effort')).toBe('high')
    expect(after.messages.filter(message => message.role === 'user').map(message => message.text)).toEqual(['第七轮', '第七轮'])
    expect(await page.getByText('结果未知', { exact: false }).count()).toBe(0)
    expect(await page.getByText('设置未能切换', { exact: false }).count()).toBe(0)
    await page.context().close()
  })

  it('reselects the current strict mode after an interrupted draft and never reapplies its wide mode', async () => {
    const page = await open(1440, 'light')
    const answer = join(directory, 'config-answer')
    try {
      await chip(page, '模型').click()
      await row(page, /Small/u).waitFor()
      await page.keyboard.press('Escape')
      await openThinking(page)
      await row(page, /^High/u).click()
      await openEntry(page)
      await row(page, /Full Access/u).click()
      await page.keyboard.press('Escape')
      const logStart = (await readFile(log, 'utf8')).length
      await writeFile(answer, 'exit-before-take')
      await input(page).fill('中断的草稿')
      await input(page).press('Meta+Enter')
      const elsewhere = page.getByRole('menuitemradio', { name: /^不选项目/u }).or(page.getByRole('radio', { name: /^不选项目/u }))
      if (
        await elsewhere.waitFor({ timeout: 2_000 }).then(
          () => true,
          () => false,
        )
      ) {
        await elsewhere.click()
        await input(page).press('Meta+Enter')
      }
      await expect.poll(async () => (await latest()).summary.status).toBe('failed')
      const session = await latest()
      expect(current(session, 'mode')).toBe('read-only')
      // The chip shows the pending choice for the next send, even while the Agent is still read-only.
      expect(session.startChoices?.find(choice => choice.category === 'mode')?.value).toBe('agent-full-access')
      await writeFile(answer, '')
      await expect.poll(() => permissionWords(page)).toContain('Full Access')
      await openEntry(page)
      const accepted = page.waitForResponse(
        response => response.request().method() === 'POST' && /\/tasks\/[^/]+\/config$/u.test(response.url()),
      )
      await row(page, /Read Only/u).click()
      await page.keyboard.press('Escape')
      expect((await accepted).ok()).toBe(true)
      await expect.poll(() => permissionWords(page)).toContain('Read Only')
      const next = page.getByRole('textbox', { name: '继续对话', exact: true })
      await next.fill('重选严格档后继续')
      await next.press('Meta+Enter')
      await page.locator('.transcript').getByText('echo: 重选严格档后继续', { exact: true }).waitFor()
      const after = await owner.json<TaskDetail>(`tasks/${session.summary.id}`)
      expect(current(after, 'mode')).toBe('read-only')
      expect(after.permission?.expectedMode).toBe('read-only')
      const modeWrites = (await readFile(log, 'utf8'))
        .slice(logStart)
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line) as { event: string; params?: { configId?: string; value?: string; sessionId?: string } })
      // The attempted draft failed before any Agent mode write; this explicit strict choice must not revive it.
      expect(
        modeWrites.filter(item => item.event === 'recv' && item.params?.configId === 'mode' && item.params.value === 'agent-full-access'),
      ).toHaveLength(0)
    } finally {
      await rm(answer, { force: true })
      await page.context().close()
    }
  })

  for (const theme of ['light', 'dark'] as const)
    it(`lists the same on a phone, ${theme}`, async () => {
      const page = await open(390, theme)
      await openNew(page)
      // The permission beside the Harness: its own sheet sets it.
      const chips = page.locator('.workbench-home form.composer')
      const permission = phonePermission(page)
      await chips.getByRole('button', { name: /^模型/u }).waitFor()
      expect(await chips.getByText('开始后可以换', { exact: false }).count()).toBe(0)
      await shot(page, `chips-390-${theme}`)
      await permission.click()
      // The same segments in the sheet, larger.
      await row(page, /^Auto Review$/u).waitFor()
      expect((await row(page, /^Workspace Write$/u).boundingBox())!.height).toBeGreaterThanOrEqual(44)
      await shot(page, `sheet-permission-390-${theme}`)
      await row(page, /^Workspace Write$/u).click()
      await page.keyboard.press('Escape')
      await expect.poll(() => permissionWords(page)).toContain('Workspace Write')
      await noHorizontalOverflow(page)
      await page.context().close()
    })
})

/** A Harness Latch has no permission profile for: only a read or a session says what modes it has. */
describe('opening 权限 first on a Harness that declares no modes', () => {
  let directory: string
  let host: TestHost
  let owner: TestDevice
  let browser: Browser

  beforeAll(async () => {
    browser = await chromium.launch(browserLaunchOptions())
    await mkdir(OUTPUT, { recursive: true })
  })
  afterAll(async () => {
    await browser?.close()
  })
  // A Host each, so the agent each case saves is the only one and the draft starts on it without anything choosing it.
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'latch-e2e-permission-read-'))
    host = await startTestHost({
      demo: false,
      detectPreset: () => ({ found: false }),
      // Only this empty directory: no agent installed on the computer running the test is ever found.
      commandDirectories: () => [directory],
    })
    owner = await host.enroll({ listener: 'unix' })
    const saved = await owner.confirmed('agents', {
      method: 'POST',
      body: {
        id: 'generic',
        name: 'Generic',
        command: process.execPath,
        args: [FAKE_ACP_AGENT],
        env: { FAKE_ACP_CONFIG: 'options', FAKE_ACP_MODES: 'ask,auto', FAKE_ACP_INITIAL_MODE: 'ask' },
      },
    })
    expect(saved.status).toBe(201)
    const harness = await generic()
    expect(harness).toMatchObject({ level: 'L3', catalogueRead: { when: 'select' } })
    expect(harness?.permission).toBeUndefined()
    expect(harness?.catalogue).toBeUndefined()
  })
  afterEach(async () => {
    await host?.close()
    await rm(directory, { recursive: true, force: true })
  })

  const generic = async () => (await owner.json<AppSnapshot>('snapshot')).catalog?.harnesses.find(item => item.id === 'generic')
  const open = async (width: number, theme: 'light' | 'dark', beforeEnroll?: (page: Page) => Promise<void>): Promise<Page> => {
    const context = await browser.newContext({
      viewport: { width, height: 900 },
      colorScheme: theme,
      locale: 'zh-CN',
      reducedMotion: 'reduce',
    })
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    await beforeEnroll?.(page)
    await enrollBrowser(page, host, { scopes: ['view', 'run', 'admin'] })
    await connected(page)
    return page
  }
  const shot = (page: Page, name: string) => page.screenshot({ path: `${OUTPUT}/${name}.png`, animations: 'disabled' })
  /** A row of the open 权限 menu or sheet. */
  const mode = (page: Page, name: string) =>
    page
      .getByRole('menuitemradio', { name, exact: true })
      .or(page.getByRole('option', { name, exact: true }))
      .or(page.getByRole('radio', { name, exact: true }))
      .first()

  it('prefetches its modes on a phone when the new-session screen opens and offers them before the first message', async () => {
    const page = await open(390, 'dark')
    try {
      // On the phone session list, before opening 新建会话, nothing is prefetched yet.
      expect((await generic())?.catalogue).toBeUndefined()
      await openNew(page)
      const sheet = page.locator('.workbench-home form.composer')
      await sheet.waitFor()
      expect(await sheet.getByRole('button', { name: /^Harness：/u }).getAttribute('aria-label')).toBe('Harness：Generic')
      const permission = phonePermission(page)
      await expect.poll(async () => (await generic())?.catalogue, { timeout: 20_000 }).toMatchObject({ source: 'check' })
      await expect.poll(() => permissionWords(page)).toBe('权限：ask')
      expect(await page.getByText('开始后才知道', { exact: false }).count()).toBe(0)
      await shot(page, 'permission-before-read-390-dark')
      await permission.click()
      await mode(page, 'auto')
        .waitFor()
        .catch(async (error: unknown) => {
          await shot(page, 'failed-permission-read-390-dark')
          throw error
        })
      await shot(page, 'permission-read-390-dark')
      await mode(page, 'auto').click()
      await expect.poll(() => permissionWords(page)).toBe('权限：auto')
      await noHorizontalOverflow(page)
    } finally {
      await page.context().close()
    }
  })

  it('prefetches its modes on a desktop before 权限 opens', async () => {
    const page = await open(1280, 'light')
    try {
      expect(
        await page
          .getByRole('button', { name: /^Harness：/u })
          .first()
          .getAttribute('aria-label'),
      ).toBe('Harness：Generic')
      const chip = permissionControl(page)
      await expect.poll(async () => (await generic())?.catalogue, { timeout: 20_000 }).toMatchObject({ source: 'check' })
      await expect.poll(() => permissionWords(page)).toBe('权限：ask')
      await chip.click()
      await mode(page, 'auto').waitFor()
      await shot(page, 'permission-read-1280-light')
    } finally {
      await page.context().close()
    }
  })
})

/** A Harness Latch has a profile for, whose read opens a session and so reports its modes and per-model thinking too. */
describe('prefetching composer options and keeping a choice made while reading', () => {
  let directory: string
  let log: string
  let host: TestHost
  let browser: Browser

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'latch-e2e-permission-modes-'))
    log = join(directory, 'agent.log')
    const bin = join(directory, 'bin')
    await mkdir(bin)
    await writeFile(
      join(bin, 'qwen'),
      [
        '#!/bin/sh',
        `export FAKE_ACP_STATE='${join(directory, 'state.json')}' FAKE_ACP_LOG='${log}'`,
        'export FAKE_ACP_MODES=plan,default,auto-edit,auto,yolo FAKE_ACP_INITIAL_MODE=default FAKE_ACP_CONFIG=options FAKE_ACP_EFFORT_BY_MODEL=1',
        `exec '${process.execPath}' '${FAKE_ACP_AGENT}' "$@"`,
      ].join('\n'),
    )
    await chmod(join(bin, 'qwen'), 0o755)
    host = await startTestHost({
      demo: false,
      detectPreset: preset => (preset.id === 'qwen' ? { found: true, path: join(bin, 'qwen') } : { found: false }),
      // Only this directory: no agent installed on the computer running the test is ever found.
      commandDirectories: () => [bin],
    })
    const owner = await host.enroll({ listener: 'unix' })
    const saved = await owner.confirmed('agents', {
      method: 'POST',
      body: {
        id: 'qwen',
        name: 'Qwen Code',
        presetId: 'qwen',
        command: 'qwen',
        args: ['--acp'],
        env: {},
      },
    })
    expect(saved.status).toBe(201)
    const qwen = (await owner.json<AppSnapshot>('snapshot')).catalog!.harnesses.find(harness => harness.id === 'qwen')
    expect(qwen?.catalogueRead).toEqual({ when: 'select', modes: true })
    browser = await chromium.launch(browserLaunchOptions())
    await mkdir(OUTPUT, { recursive: true })
  })
  afterAll(async () => {
    await browser?.close()
    await host?.close()
    await rm(directory, { recursive: true, force: true })
  })

  it('prefetches models and thinking on mount while keeping a choice made before the read finishes', async () => {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      colorScheme: 'dark',
      locale: 'zh-CN',
      reducedMotion: 'reduce',
    })
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    try {
      let releaseInitial!: () => void
      const initialGate = new Promise<void>(resolve => {
        releaseInitial = resolve
      })
      let release!: () => void,
        modelReads = 0
      const gate = new Promise<void>(resolve => {
        release = resolve
      })
      await page.route('**/link/api/agents/qwen/catalogue', async route => {
        const body = route.request().postDataJSON() as { model?: string } | null
        if (body?.model === 'large') {
          modelReads++
          await gate
        } else {
          await initialGate
        }
        return route.continue()
      })
      await enrollBrowser(page, host, { scopes: ['view', 'run', 'admin'] })
      await connected(page)
      const shot = (name: string) => page.screenshot({ path: `${OUTPUT}/${name}.png`, animations: 'disabled' })
      const sent = async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(line => line.includes('"session/new"'))
      expect(
        await page
          .getByRole('button', { name: /^Harness：/u })
          .first()
          .getAttribute('aria-label'),
      ).toBe('Harness：Qwen Code')
      const chip = permissionControl(page)
      await expect.poll(() => permissionWords(page)).toBe('权限：Default')
      await chip.click()
      const rule = page
        .getByRole('menuitemradio', { name: /^Auto$/u })
        .or(page.getByRole('radio', { name: /^Auto$/u }))
        .first()
      await rule.waitFor({ timeout: 20_000 })
      await rule.click()
      await expect.poll(() => permissionWords(page)).toBe('权限：Auto')
      await shot('permission-request-1280-dark')
      releaseInitial()
      await expect.poll(sent).toHaveLength(1)
      await page
        .getByRole('button', { name: /^模型：/u })
        .filter({ visible: true })
        .first()
        .click()
      const menu = page.locator('[role=menu], [role=listbox]').filter({ visible: true }).first()
      await menu.getByText('刷新模型列表', { exact: true }).waitFor()
      const large = menu.getByRole('menuitemradio', { name: /^Large/u })
      const small = menu.getByRole('menuitemradio', { name: /^Small/u })
      const max = page.locator('.ui-board').filter({ visible: true }).getByRole('menuitemradio', { name: /^Max/u })
      try {
        await large.click()
        await expect.poll(() => modelReads).toBe(1)
        await small.click()
      } finally {
        release()
      }
      await expect.poll(async () => (await sent()).length).toBe(2)
      await menu.getByText('刷新模型列表', { exact: true }).waitFor()
      expect(await small.getAttribute('aria-checked')).toBe('true')
      expect(await max.count()).toBe(0)
      await large.click()
      await max.waitFor()
      expect(modelReads).toBe(1)
      await shot('qwen-picked-model-levels-1280-dark')
      await page.keyboard.press('Escape')
      await expect.poll(() => permissionWords(page)).toBe('权限：Auto')
      expect(await page.getByText('发第一条消息后可以换', { exact: false }).count()).toBe(0)
      await shot('permission-read-1280-dark')
      await noHorizontalOverflow(page)
    } finally {
      await context.close()
    }
  })
})

/** Codex over its own app-server, saved on this Mac: its model/list says the models a draft offers. */
describe("choosing one of Codex's own models in a draft", () => {
  let directory: string
  let log: string
  let host: TestHost
  let browser: Browser

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'latch-e2e-codex-models-'))
    log = join(directory, 'codex.log')
    const bin = join(directory, 'bin')
    await mkdir(bin)
    await writeFile(
      join(bin, 'codex'),
      [
        '#!/bin/sh',
        `export FAKE_ACP_LOG='${log}' FAKE_CODEX_STATE='${join(directory, 'threads.json')}' FAKE_CODEX_TIERS=1`,
        `exec '${process.execPath}' '${FAKE_CODEX_APP_SERVER}' "$@"`,
      ].join('\n'),
    )
    await chmod(join(bin, 'codex'), 0o755)
    host = await startTestHost({ demo: false, sessionFolders: true, commandDirectories: () => [bin] })
    const owner = await host.enroll({ listener: 'unix' })
    const saved = await owner.confirmed('agents', {
      method: 'POST',
      body: { id: 'codex', name: 'Codex', presetId: 'codex', command: join(bin, 'codex'), args: [], env: {} },
    })
    expect(saved.status).toBe(201)
    browser = await chromium.launch(browserLaunchOptions())
    await mkdir(OUTPUT, { recursive: true })
  })
  afterAll(async () => {
    await browser?.close()
    await host?.close()
    await rm(directory, { recursive: true, force: true })
  })

  const lines = async () =>
    (await readFile(log, 'utf8').catch(() => ''))
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line) as { event: string; method?: string | null; params?: Record<string, unknown> })
  const received = async (method: string) => (await lines()).filter(line => line.event === 'recv' && line.method === method)
  // 思考 is set in the model's entry: its level stands after the model's name on the one chip, and the chip opens both.
  const chip = (page: Page, name: string): Locator =>
    page.getByRole('button', { name: new RegExp(`^${name === '思考' ? '模型' : name}：`, 'u') }).first()
  /** Opens the entry's panel for a level, unless a model picked a moment ago left it open. */
  const openThinking = async (page: Page) => {
    const entry = chip(page, '思考')
    if ((await entry.getAttribute('aria-expanded')) !== 'true') await entry.click()
  }
  /** Opens the permission's popover beside the Harness, unless it is open already. */
  const openEntry = async (page: Page) => {
    const control = permissionControl(page)
    if ((await control.getAttribute('aria-expanded')) !== 'true') await control.click()
  }
  const row = (page: Page, name: RegExp) =>
    page
      .getByRole('menuitemradio', { name })
      .or(page.locator(':popover-open, dialog[open]').getByRole('option', { name }))
      .or(page.locator(':popover-open, dialog[open]').getByRole('radio', { name }))
      .filter({ visible: true })
      .first()

  it('prefetches its list in the draft, lists the real names with the default marked, and starts on the one picked', async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
    const response = holdRequest()
    try {
      const page = await context.newPage()
      page.setDefaultTimeout(15_000)
      // The Host can publish the models before the catalogue request itself finishes.
      await page.route(
        '**/link/api/agents/codex/catalogue',
        async route => {
          const read = await route.fetch()
          await response.waiting
          await route.fulfill({ response: read })
        },
        { times: 1 },
      )
      await enrollBrowser(page, host, { scopes: ['view', 'run', 'admin'] })
      await connected(page)
      // The draft starts on Codex, the one Harness saved; showing it reads model/list once, with no thread, and opening
      // the model menu does not read again.
      expect(await chip(page, 'Harness').getAttribute('aria-label')).toBe('Harness：Codex')
      await expect.poll(async () => (await received('model/list')).length, { timeout: 15_000 }).toBe(1)
      await chip(page, '模型').click()
      await expect.poll(() => chip(page, '模型').innerText(), { timeout: 15_000 }).toContain('GPT Fake')
      await row(page, /^GPT Fake Mini/u).waitFor()
      expect(await chip(page, '模型').getAttribute('aria-busy')).not.toBe('true')
      response.release()
      expect(await received('model/list')).toHaveLength(1)
      expect(await received('thread/start')).toEqual([])
      const menu = page.locator('.ui-menu, [role="menu"], [role="listbox"]').filter({ hasText: 'GPT Fake Mini', visible: true }).first()
      await menu.waitFor()
      await row(page, /^GPT Fake 默认/u).waitFor()
      expect(await menu.getByText('Codex', { exact: true }).count()).toBe(1)
      for (const gone of ['Codex 自己的模型', '默认模型', '服务用不了']) expect(await menu.getByText(gone).count()).toBe(0)
      await menu.getByText('刷新模型列表', { exact: true }).waitFor()
      await page.screenshot({ path: `${OUTPUT}/codex-models-1440-light.png`, animations: 'disabled' })
      await page.emulateMedia({ colorScheme: 'dark' })
      await page.screenshot({ path: `${OUTPUT}/codex-models-1440-dark.png`, animations: 'disabled' })
      await page.emulateMedia({ colorScheme: 'light' })

      // A slow refresh must keep the cached list, the pick and the selected model's own levels usable.
      const refresh = holdRequest()
      await page.route(
        '**/link/api/agents/codex/catalogue',
        async route => {
          await refresh.waiting
          await route.continue()
        },
        { times: 1 },
      )
      try {
        await menu.getByText('刷新模型列表', { exact: true }).click()
        await menu.getByText('正在读取 Codex 的模型列表…', { exact: true }).waitFor()
        await row(page, /^GPT Fake Mini/u).click()
        expect(await chip(page, '模型').innerText()).toContain('GPT Fake Mini')
        expect(await row(page, /^High/u).count()).toBe(0)
        expect(await row(page, /^Medium/u).isEnabled()).toBe(true)
      } finally {
        refresh.release()
      }
      await expect.poll(async () => (await received('model/list')).length, { timeout: 15_000 }).toBe(2)
      await page.keyboard.press('Escape')
      await expect.poll(() => chip(page, '模型').innerText()).toContain('GPT Fake Mini')
      // 思考 offers exactly the levels Codex listed for that model.
      await openThinking(page)
      await row(page, /^Medium/u).waitFor()
      expect(await row(page, /^High/u).count()).toBe(0)
      await page.keyboard.press('Escape')

      const input = page.getByRole('textbox', { name: '新会话消息', exact: true })
      await input.fill('第一轮')
      await input.press('Meta+Enter')
      const elsewhere = page.getByRole('menuitemradio', { name: /^不选项目/u }).or(page.getByRole('radio', { name: /^不选项目/u }))
      if (
        await elsewhere.waitFor({ timeout: 3_000 }).then(
          () => true,
          () => false,
        )
      ) {
        await elsewhere.click()
        await input.press('Meta+Enter')
      }
      await page.locator('.transcript').getByText('echo: 第一轮', { exact: true }).first().waitFor({ timeout: 20_000 })
      const started = await received('thread/start')
      const turns = await received('turn/start')
      expect(started.at(-1)?.params?.model ?? turns.at(-1)?.params?.model).toBe('gpt-fake-mini')
    } finally {
      response.release()
      await context.close()
    }
  })

  it('lists the same on a phone', async () => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      locale: 'zh-CN',
      reducedMotion: 'reduce',
      isMobile: true,
      hasTouch: true,
    })
    try {
      const page = await context.newPage()
      page.setDefaultTimeout(15_000)
      await enrollBrowser(page, host, { scopes: ['view', 'run', 'admin'] })
      await connected(page)
      await openNew(page)
      const sheet = page.locator('.workbench-home form.composer')
      await sheet.waitFor()
      await sheet.getByRole('button', { name: /^Harness/u }).click()
      await row(page, /^Codex/u).click()
      await sheet.getByRole('button', { name: /^模型/u }).click()
      await row(page, /^GPT Fake Mini/u).waitFor()
      await row(page, /^GPT Fake 默认/u).waitFor()
      await page.screenshot({ path: `${OUTPUT}/codex-models-390-light.png`, animations: 'disabled' })
      await page.emulateMedia({ colorScheme: 'dark' })
      await page.screenshot({ path: `${OUTPUT}/codex-models-390-dark.png`, animations: 'disabled' })
      await noHorizontalOverflow(page)
    } finally {
      await context.close()
    }
  })
  const openCodex = async (page: Page, model: string, mode?: string) => {
    page.setDefaultTimeout(15_000)
    const owner = await host.enroll({ listener: 'unix' })
    await enrollBrowser(page, host, { scopes: ['view', 'run', 'admin'] })
    const { sessionId } = await owner.confirmedJson<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: {
        harnessId: 'codex',
        requestId: randomUUID(),
        prompt: '选择模型',
        config: [{ configId: 'model', value: model }, ...(mode ? [{ configId: 'mode', value: mode }] : [])],
      },
    })
    await openSession(page, sessionId)
    await page.locator('.transcript').getByText('echo: 选择模型', { exact: true }).first().waitFor()
    return sessionId
  }

  it('keeps the full permission warning, more options and a saving model separately tappable on phones', async () => {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: 'zh-CN' })
    const gate = holdRequest()
    try {
      const id = await openCodex(page, 'gpt-fake-mini', 'agent-full-access')
      await page.route(`**/tasks/${id}/config`, async route => {
        await gate.waiting
        await route.continue()
      })
      const entry = chip(page, '模型')
      await entry.tap()
      await row(page, /^GPT Fake$/u).tap()
      await row(page, /^Medium/u).tap()
      await page.keyboard.press('Escape')
      await page.locator('button.model-picker[aria-busy=true]:visible').waitFor()
      const toolbar = page.locator('.composer-toolbar:visible').first()
      await toolbar.getByRole('button', { name: '更多选项', exact: true }).waitFor()
      expect(await toolbar.locator('.composer-permission[data-amber]').innerText()).toBe('Full Access')
      const checkButtons = async (width: number) => {
        await page.setViewportSize({ width, height: 844 })
        const problems = await toolbar.evaluate(node => {
          const buttons = [...node.querySelectorAll('button')].filter(button => button.getClientRects().length)
          const slots = buttons
            .map(button => ({ button, rect: button.getBoundingClientRect() }))
            .toSorted((a, b) => a.rect.left - b.rect.left)
          return slots.flatMap(({ button, rect }, index) => {
            const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)
            if (!button.contains(hit)) return [`missed ${button.className}`]
            if (index && rect.left < slots[index - 1].rect.right - 0.5) return [`overlap at ${button.className}`]
            return []
          })
        })
        expect(problems, `toolbar at ${width}px`).toEqual([])
      }
      for (const width of [320, 360, 392, 432, 390]) await checkButtons(width)
      expect(await entry.locator('.ui-spinner').isVisible()).toBe(true)
      expect(await entry.innerText()).toContain('Medium')
      gate.release()
      await expect.poll(() => entry.getAttribute('aria-busy')).toBeNull()
      await checkButtons(320)
      await entry.locator('.model-level > .ui-icon').waitFor()
      await entry.tap()
      expect(await row(page, /^Medium/u).getAttribute('aria-checked')).toBe('true')
      // The unknown outcome adds text to the level while the receipt offers actions above the input.
      await page.route(`**/tasks/${id}/config`, route => route.fulfill({ status: 504, json: { error: 'config-unknown' } }))
      await row(page, /^High/u).tap()
      await page.keyboard.press('Escape')
      await toolbar.locator('.ui-sheet:visible').waitFor({ state: 'hidden' })
      await page.locator('[data-config-unknown]').waitFor()
      await checkButtons(360)
      await checkButtons(390)
    } finally {
      gate.release()
      await page.close()
    }
  })

  it('does not show an earlier effort as selected after sending a model that cannot keep it', async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
    const first = holdRequest()
    const second = holdRequest()
    try {
      const id = await openCodex(page, 'gpt-fake')
      const writes: string[] = []
      await page.route(`**/tasks/${id}/config`, async route => {
        const { value } = route.request().postDataJSON()
        writes.push(value)
        if (writes.length === 1) await first.waiting
        if (writes.length === 2) await second.waiting
        await route.continue()
      })
      await openThinking(page)
      await row(page, /^High/u).click()
      await row(page, /^GPT Fake Mini/u).click()
      first.release()
      await expect.poll(() => writes).toEqual(['high', 'gpt-fake-mini'])
      await row(page, /^GPT Fake$/u).click()
      const selected = await row(page, /^High/u).getAttribute('aria-checked')
      await row(page, /^High/u).click()
      await page.keyboard.press('Escape')
      const next = page.getByRole('textbox', { name: '继续对话', exact: true })
      await next.fill('再选一次')
      await next.press('Meta+Enter')
      second.release()
      await page.locator('.transcript').getByText('echo: 再选一次', { exact: true }).first().waitFor()
      expect((await received('turn/start')).at(-1)?.params).toMatchObject({ model: 'gpt-fake', effort: 'high' })
      expect(writes).toEqual(['high', 'gpt-fake-mini', 'gpt-fake', 'high'])
      expect(selected).toBe('false')
    } finally {
      first.release()
      second.release()
      await page.close()
    }
  })

  it('carries an in-flight level to the new model and accepts a change back before sending', async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
    const gate = holdRequest()
    try {
      const sessionId = await openCodex(page, 'gpt-fake')
      const writes: string[] = []
      await page.route(`**/tasks/${sessionId}/config`, async route => {
        const { value } = route.request().postDataJSON()
        writes.push(value)
        if (writes.length === 1) await gate.waiting
        await route.continue()
      })
      await openThinking(page)
      expect(await row(page, /^Medium/u).getAttribute('aria-checked')).toBe('true')
      await row(page, /^Low/u).click()
      await expect.poll(() => writes).toEqual(['low'])
      await row(page, /^GPT Fake Mini/u).click()
      const carried = await row(page, /^Low/u).getAttribute('aria-checked')
      await row(page, /^Medium/u).click()
      await page.keyboard.press('Escape')
      const next = page.getByRole('textbox', { name: '继续对话', exact: true })
      await next.fill('切回中等')
      await next.press('Meta+Enter')
      gate.release()
      await page.locator('.transcript').getByText('echo: 切回中等', { exact: true }).first().waitFor()
      expect((await received('turn/start')).at(-1)?.params).toMatchObject({ model: 'gpt-fake-mini', effort: 'medium' })
      expect(carried).toBe('true')
      expect(writes).toEqual(['low', 'gpt-fake-mini', 'medium'])
    } finally {
      gate.release()
      await page.close()
    }
  })

  it.each([400, 504])('keeps a waiting attachment draft when a model change fails first (%i)', async status => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
    const gate = holdRequest()
    try {
      const sessionId = await openCodex(page, 'gpt-fake')
      const prompts: string[] = []
      page.on('request', request => {
        if (request.method() === 'POST' && request.url().endsWith(`/tasks/${sessionId}/prompt`)) prompts.push(request.postDataJSON().prompt)
      })
      await page.route('**/link/api/attachments', async route => {
        await gate.waiting
        await route.continue()
      })
      await page.route(`**/tasks/${sessionId}/config`, route =>
        route.fulfill({ status, json: { error: status === 400 ? 'config-value-invalid' : 'config-unknown' } }),
      )
      const composer = page.locator('form.composer:visible')
      const next = composer.getByRole('textbox', { name: '继续对话', exact: true })
      await composer.getByLabel('选择附件', { exact: true }).setInputFiles({
        name: 'notes.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('model pick'),
      })
      await next.fill('附件等待设置')
      await next.press('Meta+Enter')
      const cancel = composer.getByRole('button', { name: '取消发送', exact: true })
      await cancel.waitFor()
      await openThinking(page)
      const failed = page.waitForResponse(`**/tasks/${sessionId}/config`)
      await row(page, /^GPT Fake Mini/u).click()
      expect((await failed).status()).toBe(status)
      await page.keyboard.press('Escape')
      if (status === 504) await composer.locator('[data-config-unknown]').waitFor()
      await expect.poll(() => chip(page, '模型').innerText()).not.toContain('Mini')
      const done = page.waitForResponse('**/link/api/attachments')
      gate.release()
      expect((await done).ok()).toBe(true)
      await cancel.waitFor({ state: 'hidden' })
      expect(prompts).toEqual([])
      expect(await promptValue(next)).toBe('附件等待设置')
      await composer.locator('.attachment-draft[data-state="ready"]').getByRole('button', { name: 'notes.txt', exact: true }).waitFor()
    } finally {
      gate.release()
      await page.close()
    }
  })

  it.each(['applied', 'refused', 'unknown', 'unknown-level'])(
    'keeps quick Codex picks visible and sends only after confirmation (%s)',
    async outcome => {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
      const gate = holdRequest()
      const read = holdRequest()
      try {
        const page = await context.newPage()
        const sessionId = await openCodex(page, 'gpt-fake-mini')
        const writes: string[] = []
        const requests: string[] = []
        // Both answers can arrive before the page sees the session with its confirmed model.
        await page.route(`**/tasks/${sessionId}?*`, async route => {
          if (outcome === 'unknown-level' && writes.includes('reasoning_effort=high')) await read.waiting
          await route.continue()
        })
        await page.route(`**/tasks/${sessionId}/config`, async route => {
          const { configId, value, requestId } = route.request().postDataJSON()
          requests.push(requestId)
          writes.push(`${configId}=${value}`)
          if (writes.length === 1) await gate.waiting
          if (outcome === 'refused') return route.fulfill({ status: 400, json: { error: 'config-value-invalid' } })
          if (outcome === 'unknown' || (outcome === 'unknown-level' && configId === 'reasoning_effort'))
            return route.fulfill({ status: 504, json: { error: 'config-unknown' } })
          if (outcome === 'unknown-level') return route.fulfill({ json: {} })
          await route.continue()
        })
        page.on('request', request => {
          if (request.method() === 'POST' && request.url().endsWith(`/tasks/${sessionId}/prompt`)) writes.push('prompt')
        })
        await openThinking(page)
        await row(page, /^GPT Fake$/u).click()
        await expect.poll(() => writes).toEqual(['model=gpt-fake'])
        // Even after the slow-write hint, the chip keeps the selection and the panel keeps accepting its settings.
        if (outcome === 'applied') {
          await page.locator('.ui-board-levels[aria-busy=true]:visible').waitFor()
          expect(await chip(page, '模型').getAttribute('aria-busy')).toBe('true')
        }
        expect(await chip(page, '模型').innerText()).toContain('GPT Fake')
        expect(await chip(page, '模型').innerText()).not.toContain('Mini')
        await row(page, /^Low/u).click()
        await row(page, /^High/u).click()
        const fast = page.locator('.model-setting:visible').getByRole('radio', { name: '快速', exact: true })
        await fast.click()
        expect(await row(page, /^High/u).getAttribute('aria-checked')).toBe('true')
        expect(await fast.getAttribute('aria-checked')).toBe('true')
        expect(await chip(page, '模型').innerText()).toContain('High')
        await page.keyboard.press('Escape')
        if (outcome === 'applied') {
          for (const width of [390, 768, 1440]) {
            await page.setViewportSize({ width, height: width === 390 ? 844 : 900 })
            await chip(page, '模型').click()
            await page.locator('.ui-board:visible [aria-busy=true]').first().waitFor()
            expect(await row(page, /^High/u).getAttribute('aria-checked')).toBe('true')
            expect(await fast.getAttribute('aria-checked')).toBe('true')
            for (const colorScheme of ['light', 'dark'] as const) {
              await page.emulateMedia({ colorScheme })
              await noHorizontalOverflow(page, page.locator('.ui-board:visible'))
              await page.screenshot({ path: `${OUTPUT}/codex-saving-${width}-${colorScheme}.png`, animations: 'disabled' })
            }
            await page.keyboard.press('Escape')
            await expect.poll(() => chip(page, '模型').getAttribute('aria-expanded')).toBe('false')
            // Narrow toolbars normally show only the level. A slow save still needs a visible progress indicator.
            const entry = chip(page, '模型')
            expect(await entry.locator('.ui-spinner').isVisible()).toBe(true)
            expect(await entry.innerText()).toContain('GPT Fake')
            expect(await entry.innerText()).toContain('High')
            await noHorizontalOverflow(page, page.locator('.composer-toolbar:visible').first())
            await page.screenshot({ path: `${OUTPUT}/codex-saving-entry-${width}.png`, animations: 'disabled' })
          }
          await expect.poll(() => chip(page, '模型').evaluate(el => el === document.activeElement)).toBe(true)
        }
        const next = page.getByRole('textbox', { name: '继续对话', exact: true })
        await next.fill('按最新选择继续')
        await next.press('Meta+Enter')
        expect(writes).toEqual(['model=gpt-fake'])
        gate.release()
        if (outcome !== 'applied') {
          // A later failure keeps the earlier, confirmed model. Neither the unsent speed nor the prompt follows.
          const attempted = outcome === 'unknown-level' ? ['model=gpt-fake', 'reasoning_effort=high'] : ['model=gpt-fake']
          if (outcome !== 'unknown-level') await expect.poll(() => chip(page, '模型').innerText()).toContain('GPT Fake Mini')
          if (outcome !== 'refused') {
            const bar = page.locator('[data-config-unknown]')
            await bar.waitFor()
            if (outcome === 'unknown-level') {
              expect(await chip(page, '模型').innerText()).not.toContain('Mini')
              const owner = await host.enroll({ listener: 'unix' })
              const body = { configId: 'model', value: 'gpt-fake', requestId: randomUUID() }
              await owner.json(`tasks/${sessionId}/config`, { method: 'POST', body })
              const answered = page.waitForResponse(`**/tasks/${sessionId}?*`)
              read.release()
              await answered
              await settleShell(page)
              expect(await chip(page, '模型').innerText()).not.toContain('Mini')
            }
            const send = page.locator('form.composer:visible').getByRole('button', { name: '发送', exact: true })
            expect(await send.isEnabled()).toBe(false)
            await next.press('Meta+Enter')
            expect(writes).toEqual(attempted)
            const request = requests.at(-1)
            await bar.getByRole('button', { name: '重试同一请求', exact: true }).click()
            await expect.poll(() => writes).toEqual([...attempted, attempted.at(-1)])
            expect(requests.at(-1)).toBe(request)
          } else expect(writes).toEqual(attempted)
          expect(await promptValue(next)).toBe('按最新选择继续')
          return
        }
        await page.locator('.transcript').getByText('echo: 按最新选择继续', { exact: true }).first().waitFor()
        expect(writes).toEqual(['model=gpt-fake', 'reasoning_effort=high', 'service_tier=priority', 'prompt'])
        expect(new Set(requests).size).toBe(3)
        expect((await received('turn/start')).at(-1)?.params).toMatchObject({ model: 'gpt-fake', effort: 'high', serviceTier: 'priority' })
      } finally {
        gate.release()
        read.release()
        await context.close()
      }
    },
  )

  it('keeps identical model IDs on their own accounts across selection, search and session start', async () => {
    const accountDirectory = join(directory, 'work-account')
    await mkdir(accountDirectory)
    const owner = await host.enroll({ listener: 'unix' })
    const { agent } = await owner.confirmedJson<{ agent: { id: string } }>('agents', {
      method: 'POST',
      body: { name: 'Codex · 工作', presetId: 'codex', command: 'codex', args: [], accountDirectory, sessions: 'separate' },
    })
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
    try {
      const page = await context.newPage()
      page.setDefaultTimeout(15_000)
      const reads: boolean[] = []
      const prefetch = holdRequest()
      await page.route(`**/link/api/agents/${agent.id}/catalogue`, async route => {
        reads.push(route.request().postDataJSON().auto)
        await prefetch.waiting
        await route.continue()
      })
      await enrollBrowser(page, host, { scopes: ['view', 'run', 'admin'] })
      await connected(page)
      const work = page.getByRole('tab', { name: 'Codex · 工作', exact: true }).filter({ visible: true })
      try {
        expect(reads).toEqual([])
        await chip(page, '模型').click()
        await row(page, /^GPT Fake Mini/u).waitFor()
        await expect.poll(() => reads).toEqual([true])
        expect(await work.getAttribute('aria-selected')).toBe('false')
        expect(await chip(page, '模型').innerText()).toContain('GPT Fake')
        await page.keyboard.press('Escape')
        await chip(page, '模型').click()
        await work.waitFor()
        expect(reads).toEqual([true])
      } finally {
        prefetch.release()
      }
      // The other account is searchable before its first click. The tab switch uses that same catalogue.
      const search = page.locator('.ui-board-search input:visible')
      await search.fill('Mini')
      await expect.poll(() => page.locator('.ui-board-item:visible').filter({ hasText: 'GPT Fake Mini' }).count()).toBe(2)
      await search.fill('')
      await work.click()
      expect(await row(page, /^GPT Fake Mini/u).isVisible()).toBe(true)
      await expect.poll(() => chip(page, 'Harness').innerText()).toContain('Codex · 工作')
      // A short list and its speed control must fit without a scroll or a partially hidden last target.
      const mini = row(page, /^GPT Fake Mini/u)
      expect(
        await mini.evaluate(element => {
          const bounds = element.getBoundingClientRect()
          const rows = element.closest('.ui-board-rows')!.getBoundingClientRect()
          return (
            bounds.top >= rows.top
            && bounds.bottom <= rows.bottom
            && element.contains(document.elementFromPoint(bounds.left + bounds.width / 2, bounds.bottom - 2))
          )
        }),
      ).toBe(true)
      const shot = (name: string) => page.screenshot({ path: `${OUTPUT}/accounts-${name}.png`, animations: 'disabled' })
      await shot('1440-light')
      const board = page.locator('.ui-board:visible')
      const withSpeed = (await board.boundingBox())!.height
      await mini.click()
      await expect.poll(() => board.locator('.ui-board-foot').count()).toBe(0)
      expect((await board.boundingBox())!.height).toBe(withSpeed)
      await row(page, /^GPT Fake 默认/u).click()
      await page.keyboard.press('Escape')
      // The Harness menu lists Codex once, checked for the chosen account, whose name stays on the button.
      await chip(page, 'Harness').click()
      const menu = page.locator(':popover-open, dialog[open]').filter({ visible: true })
      await row(page, /^Codex/u).waitFor()
      expect(await menu.getByRole('menuitemradio').filter({ hasText: 'Codex' }).count()).toBe(1)
      expect(await menu.getByText('Codex · 工作', { exact: true }).count()).toBe(0)
      expect(await row(page, /^Codex/u).getAttribute('aria-checked')).toBe('true')
      await shot('harness-menu-1440-light')
      await page.keyboard.press('Escape')
      await expect.poll(() => chip(page, 'Harness').innerText()).toContain('Codex · 工作')
      for (const width of [390, 820, 1440]) {
        await page.setViewportSize({ width, height: 900 })
        await page.emulateMedia({ colorScheme: 'dark' })
        await chip(page, '模型').click()
        await work.waitFor()
        await noHorizontalOverflow(page)
        await shot(`${width}-dark`)
        await page.keyboard.press('Escape')
      }
      await chip(page, '模型').click()
      await page.getByRole('tab', { name: 'Codex', exact: true }).filter({ visible: true }).click()
      await page.locator('.ui-board-search input:visible').fill('Mini')
      const workResults = page.locator('.ui-board-section:visible').filter({ has: page.getByText('Codex · 工作', { exact: true }) })
      await workResults.getByText('GPT Fake Mini', { exact: true }).click()
      await page.keyboard.press('Escape')
      await expect.poll(() => chip(page, 'Harness').innerText()).toContain('Codex · 工作')
      await expect.poll(() => chip(page, '模型').innerText()).toContain('GPT Fake Mini')
      expect(reads).toEqual([true])
      const input = page.getByRole('textbox', { name: '新会话消息', exact: true })
      await input.fill('账号选择')
      await input.press('Meta+Enter')
      const elsewhere = page.getByRole('menuitemradio', { name: /^不选项目/u }).or(page.getByRole('radio', { name: /^不选项目/u }))
      if (
        await elsewhere.waitFor({ timeout: 3000 }).then(
          () => true,
          () => false,
        )
      ) {
        await elsewhere.click()
        await input.press('Meta+Enter')
      }
      await page.locator('.transcript').getByText('echo: 账号选择', { exact: true }).first().waitFor()
      expect((await owner.json<AppSnapshot>('snapshot')).tasks.some(task => task.harnessId === agent.id)).toBe(true)
      expect((await received('thread/start')).at(-1)?.params?.model ?? (await received('turn/start')).at(-1)?.params?.model).toBe(
        'gpt-fake-mini',
      )
      // An open session offers the preset's other ready account too: picking its model moves the session there.
      await chip(page, '模型').click()
      await page.getByRole('tab', { name: 'Codex', exact: true }).waitFor()
      await page.keyboard.press('Escape')
      for (const width of [390, 820, 1440])
        for (const scheme of ['light', 'dark'] as const) {
          await page.setViewportSize({ width, height: 900 })
          await page.emulateMedia({ colorScheme: scheme })
          await chip(page, '模型').click()
          await page.getByRole('tab', { name: 'Codex', exact: true }).filter({ visible: true }).waitFor()
          await noHorizontalOverflow(page)
          await page.screenshot({ path: `${OUTPUT}/accounts-session-${width}-${scheme}.png`, animations: 'disabled' })
          await page.keyboard.press('Escape')
        }
      // Clicking another account's tab in an open session shows its cached thinking levels right away and moves on pick.
      await page.setViewportSize({ width: 1440, height: 900 })
      await page.emulateMedia({ colorScheme: 'light' })
      await chip(page, '模型').click()
      await page.getByRole('tab', { name: 'Codex', exact: true }).filter({ visible: true }).click()
      await row(page, /^GPT Fake 默认/u).focus()
      await row(page, /^High/u).waitFor()
      await page.screenshot({ path: `${OUTPUT}/accounts-session-other-1440-light.png`, animations: 'disabled' })
      await page.emulateMedia({ colorScheme: 'dark' })
      await page.screenshot({ path: `${OUTPUT}/accounts-session-other-1440-dark.png`, animations: 'disabled' })
      await page.emulateMedia({ colorScheme: 'light' })
      const move = holdRequest()
      const moving: string[] = []
      await page.route('**/link/api/tasks/*/config', async route => {
        const { account, configId } = route.request().postDataJSON()
        moving.push(account ?? configId)
        if (account) await move.waiting
        await route.continue()
      })
      try {
        await row(page, /^High/u).click()
        await expect.poll(() => moving).toEqual(['codex'])
        expect(await chip(page, '模型').innerText()).toContain('High')
        expect(await chip(page, 'Harness').innerText()).toBe('Codex · 工作')
        const fast = page.locator('.model-setting:visible').getByRole('radio', { name: '快速', exact: true })
        await fast.click()
        expect(await fast.getAttribute('aria-checked')).toBe('true')
        expect(moving).toEqual(['codex'])
      } finally {
        move.release()
      }
      await expect.poll(() => chip(page, 'Harness').innerText()).toBe('Codex')
      await expect.poll(() => moving).toEqual(['codex', 'reasoning_effort', 'service_tier'])
      await expect.poll(() => chip(page, '模型').innerText()).toContain('High')
      await page.keyboard.press('Escape')
      // The first turn in the separate store carries the text record. The next one reports an automatic compaction.
      const followUp = page.getByRole('textbox', { name: '继续对话', exact: true })
      const priorTurns = (await received('turn/start')).length
      await followUp.fill('接着做')
      await followUp.press('Meta+Enter')
      await expect.poll(async () => (await received('turn/start')).length).toBe(priorTurns + 1)
      await page
        .locator('.transcript')
        .getByText(/echo:.*接着做/su)
        .first()
        .waitFor()
      expect((await received('turn/start')).at(-1)?.params).toMatchObject({ model: 'gpt-fake', effort: 'high', serviceTier: 'priority' })
      await followUp.fill('auto-compact-complete')
      await followUp.press('Meta+Enter')
      await page.locator('.transcript').getByText('Codex 已压缩上下文', { exact: true }).waitFor()
      const selected = await page.locator('.session-item-main[aria-current="page"]:visible > .sr-only').textContent()
      expect(selected).toContain('Codex')
      expect(selected).not.toContain('Codex · 工作')
      await page.locator('.vitals-item[data-item="tokens"]:visible').hover()
      await page.getByRole('tooltip').getByText('Codex 报告', { exact: true }).waitFor()
      await page.emulateMedia({ colorScheme: 'dark' })
      await shot('session-compaction')
      await openNew(page)
      await expect.poll(() => chip(page, 'Harness').innerText()).toContain('Codex · 工作')
      await input.fill('保留原来的草稿')
      expect((await owner.request(`agents/${agent.id}`, { method: 'DELETE' })).ok).toBe(true)
      const unavailable = page.locator('.setup-card').getByText('原来选择的账号已停用或移除。请重新选择 Harness。', { exact: true })
      await unavailable.waitFor()
      expect(await promptValue(input)).toBe('保留原来的草稿')
      await page.reload()
      await connected(page)
      await openNew(page)
      await unavailable.waitFor()
      expect(await promptValue(input)).toBe('保留原来的草稿')
    } finally {
      await context.close()
    }
  })

  it('shows a cold session account as reading until it has actual choices', async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
    const gate = holdRequest()
    const owner = await host.enroll({ listener: 'unix' })
    const accountDirectory = await mkdtemp(join(directory, 'cold-'))
    const { agent } = await owner.confirmedJson<{ agent: { id: string } }>('agents', {
      method: 'POST',
      body: { name: 'Codex · 测试', presetId: 'codex', command: 'codex', args: [], accountDirectory, sessions: 'separate' },
    })
    try {
      let reads = 0
      await page.route(`**/agents/${agent.id}/catalogue`, async route => {
        reads++
        await gate.waiting
        await route.continue()
      })
      await openCodex(page, 'gpt-fake')
      await openThinking(page)
      await page.getByRole('tab', { name: 'Codex · 测试', exact: true }).click()
      await expect.poll(() => reads).toBe(1)
      const item = page.locator('.ui-board-item:visible').first()
      expect(await item.getAttribute('aria-disabled')).toBe('true')
      expect(await item.innerText()).toContain('正在读取')
      gate.release()
      await row(page, /^GPT Fake Mini/u).waitFor()
      expect(await chip(page, 'Harness').innerText()).toBe('Codex')
      expect(reads).toBe(1)
    } finally {
      gate.release()
      await page.close()
      await owner.request(`agents/${agent.id}`, { method: 'DELETE' })
    }
  })
})

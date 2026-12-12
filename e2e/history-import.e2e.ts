import { chromium, type Browser, type Locator, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { AppSnapshot, HistoryImportResult, HistoryList } from '@latch-code/protocol'
import { FAKE_ACP_AGENT, FAKE_HISTORY_SECRETS, fakeConversation, writeFakeHistory, type TestDevice } from '@latch-code/testkit'
import { browserLaunchOptions, connected, enrollBrowser } from './helpers/browser.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { noHorizontalOverflow, showShelvesWhole, tooltipText } from './helpers/layout.ts'

const OUTPUT = 'test-results/history-import'
const CODEX_ENV = {
  FAKE_ACP_CONFIG: 'options',
  FAKE_ACP_MODES: 'read-only,workspace-write,agent,agent-full-access',
  FAKE_ACP_INITIAL_MODE: 'agent-full-access',
  FAKE_ACP_CAPS: 'list,load,resume,close,delete,dirs',
}

interface LogEntry {
  event: string
  method?: string | null
  params?: Record<string, unknown>
}

const readLog = async (path: string): Promise<LogEntry[]> =>
  (await readFile(path, 'utf8').catch(() => ''))
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line) as LogEntry)

describe('接入已有会话 from the home', () => {
  let root: string
  let host: TestHost
  let owner: TestDevice
  let browser: Browser
  let projectId: string
  let codexLog: string
  let plainLog: string
  let historyFile: string
  let codexState: string
  let claudeLog: string

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'latch-e2e-history-')))
    const workspaceRoot = join(root, 'workspace')
    const main = join(workspaceRoot, 'app')
    const other = join(workspaceRoot, 'docs')
    const outside = join(root, 'elsewhere')
    for (const folder of [main, join(main, 'web'), other, outside]) await mkdir(folder, { recursive: true })
    const history = await writeFakeHistory(root, [
      {
        sessionId: 'ext-web',
        cwd: join(main, 'web'),
        title: 'Web build',
        updatedAt: '2026-11-11T08:00:00.000Z',
        updates: fakeConversation(),
      },
      {
        sessionId: 'ext-login',
        cwd: main,
        title: `Login bug ${FAKE_HISTORY_SECRETS.openai}`,
        updatedAt: '2026-11-10T08:00:00.000Z',
        updates: fakeConversation(),
      },
      {
        sessionId: 'ext-rebuild',
        cwd: main,
        title: 'Rebuild me',
        updatedAt: '2026-11-09T08:00:00.000Z',
        updates: fakeConversation(),
      },
      { sessionId: 'ext-lost', cwd: main, title: 'Lost later', updatedAt: '2026-11-08T10:00:00.000Z', updates: fakeConversation() },
      { sessionId: 'ext-phone', cwd: main, title: 'Phone notes', updatedAt: '2026-11-08T09:00:00.000Z', updates: fakeConversation() },
      { sessionId: 'ext-busy', cwd: main, title: 'Open in a terminal', updatedAt: '2026-11-08T08:00:00.000Z', busy: true, updates: [] },
      { sessionId: 'ext-other', cwd: other, title: 'Docs session', updates: [] },
      { sessionId: 'ext-outside', cwd: outside, title: 'Outside secret title', updates: [] },
    ])
    historyFile = history
    codexState = join(root, 'codex-state.json')
    codexLog = join(root, 'codex.log')
    plainLog = join(root, 'plain.log')
    host = await startTestHost({ workspaceRoot })
    owner = await host.enroll({ listener: 'unix' })
    const codex = await owner.confirmed('agents', {
      method: 'POST',
      body: {
        id: 'codex',
        name: 'Codex',
        presetId: 'codex',
        command: process.execPath,
        args: [FAKE_ACP_AGENT],
        env: { ...CODEX_ENV, FAKE_ACP_STATE: join(root, 'codex-state.json'), FAKE_ACP_LOG: codexLog, FAKE_ACP_HISTORY_FILE: history },
      },
    })
    expect(codex.status).toBe(201)
    const plain = await owner.confirmed('agents', {
      method: 'POST',
      body: { id: 'fake', name: 'Fake', command: process.execPath, args: [FAKE_ACP_AGENT], env: { FAKE_ACP_LOG: plainLog } },
    })
    expect(plain.status).toBe(201)
    // The fake agent as Claude's adapter, whose `session/delete` deletes Claude's own transcript.
    claudeLog = join(root, 'claude.log')
    const claude = await owner.confirmed('agents', {
      method: 'POST',
      body: {
        id: 'claude',
        name: 'Claude Agent',
        presetId: 'claude-agent',
        command: process.execPath,
        args: [FAKE_ACP_AGENT],
        env: {
          ...CODEX_ENV,
          FAKE_ACP_VERSION: '0.101.0',
          FAKE_ACP_MODES: 'default,acceptEdits,plan,bypassPermissions',
          FAKE_ACP_INITIAL_MODE: 'default',
          FAKE_ACP_STATE: join(root, 'claude-state.json'),
          FAKE_ACP_LOG: claudeLog,
          FAKE_ACP_HISTORY_FILE: history,
        },
      },
    })
    expect(claude.status).toBe(201)
    const added = await owner.addFolders({ name: 'Shop', paths: [main, other] })
    expect(added.status).toBe(201)
    projectId = ((await added.json()) as { workspace: { id: string } }).workspace.id
    await owner.json('preferences', { method: 'PUT', body: { defaults: { workspaceId: projectId, harnessId: 'codex' } } })
    browser = await chromium.launch(browserLaunchOptions())
    await mkdir(OUTPUT, { recursive: true })
  })
  afterAll(async () => {
    await browser?.close()
    await host?.close()
    await rm(root, { recursive: true, force: true })
  })

  /** A browser device; `all` widens its data scope, as the Mac's 「也能看私有内容」 does. */
  const open = async (width: number, theme: 'light' | 'dark', scope: 'all' | 'work' = 'all'): Promise<Page> => {
    const context = await browser.newContext({
      viewport: { width, height: width < 768 ? 844 : 900 },
      colorScheme: theme,
      locale: 'zh-CN',
      reducedMotion: 'reduce',
      ...(width < 768 ? { isMobile: true, hasTouch: true } : {}),
    })
    const page = await context.newPage()
    page.setDefaultTimeout(20_000)
    const name = `History ${randomUUID()}`
    await enrollBrowser(page, host, { name, scopes: ['admin'] })
    if (scope === 'all') {
      const devices = await owner.json<{ devices: Array<{ id: string; name: string }> }>('devices')
      const id = devices.devices.find(item => item.name === name)!.id
      expect((await owner.confirmed(`devices/${id}`, { method: 'PATCH', body: { dataScope: 'all' } })).status).toBe(200)
      await page.reload()
      await connected(page)
    }
    // A phone's Code opens on its list; 新建会话 pushes the start screen, where the entry is.
    if (width >= 768) await page.getByRole('button', { name: '新建会话', exact: true }).filter({ visible: true }).click()
    else await page.locator('.phone-list').getByRole('button', { name: '新建会话', exact: true }).click()
    return page
  }
  const shot = (page: Page, name: string) => page.screenshot({ path: `${OUTPUT}/${name}.png`, animations: 'disabled' })
  const dialogOf = (page: Page) => page.getByRole('dialog', { name: '接入已有会话', exact: true })
  const rows = (dialog: Locator) => dialog.locator('.history-row-title')
  const tasks = async () => (await owner.json<AppSnapshot>('snapshot')).tasks
  const openEntry = async (page: Page) => {
    await page.getByRole('button', { name: '接入已有会话', exact: true }).click()
    const dialog = dialogOf(page)
    await dialog.locator('.history-row').first().waitFor()
    return dialog
  }

  it('distinguishes a partially scanned empty project from a complete list and reports the matching row limit', async () => {
    const page = await open(390, 'dark')
    const history = await readFile(historyFile, 'utf8')
    try {
      const main = join(root, 'workspace', 'app')
      const seed = (count: number, onlyLast: boolean) =>
        writeFakeHistory(
          root,
          Array.from({ length: count }, (_, i) => ({
            sessionId: 'large-' + i,
            cwd: !onlyLast || i === count - 1 ? main : join(root, 'elsewhere'),
            title: 'Note ' + i,
            updates: [],
          })),
        )
      await seed(501, true)
      const read = page.waitForResponse(r => r.url().endsWith('/history/list'))
      const entry = page.locator('.workbench-home').getByRole('button', { name: '接入已有会话', exact: true })
      await entry.click()
      const data = (await (await read).json()) as HistoryList
      expect([data.scanned, data.rows.length, data.truncated]).toEqual([500, 0, true])
      const dialog = dialogOf(page)
      await dialog.getByText(/只读了最近/u).waitFor()
      expect(await dialog.innerText()).not.toContain('这个项目里没有')
      await noHorizontalOverflow(page)
      await shot(page, 'scan-limit-390-dark')
      await page.goBack()
      await dialog.waitFor({ state: 'detached' })
      await seed(51, false)
      await entry.click()
      await dialog.getByText('找到 51 个会话，只显示最近 50 个', { exact: true }).waitFor()
      expect(await rows(dialog).count()).toBe(50)
      await noHorizontalOverflow(page)
      await shot(page, 'row-limit-390-dark')
    } finally {
      await writeFile(historyFile, history)
      await page.context().close()
    }
  })

  it('lists the project’s sessions, previews one redacted, says busy, imports it as it was and continues it', async () => {
    const page = await open(1440, 'light')
    await page.getByRole('button', { name: '接入已有会话', exact: true }).waitFor()
    await shot(page, 'entry-1440-light')
    const dialog = await openEntry(page)
    // Newest first, only the primary folder and below; the other folder is a count, outside is nothing at all.
    expect(await rows(dialog).allTextContents()).toEqual([
      'Web build',
      'Login bug [redacted]',
      'Rebuild me',
      'Lost later',
      'Phone notes',
      'Open in a terminal',
    ])
    await dialog.getByText('另有 1 个在项目的其他文件夹里 · 尚未支持').waitFor()
    await dialog.locator('.history-row-folder', { hasText: 'web/' }).waitFor()
    expect(await dialog.textContent()).not.toContain('Outside secret title')
    expect(await dialog.textContent()).not.toContain(FAKE_HISTORY_SECRETS.openai)
    await dialog.locator('.history-scope').getByText('Shop', { exact: true }).waitFor()
    await shot(page, 'list-1440-light')

    // Busy: said plainly, nothing to take it over with.
    await dialog.getByRole('button', { name: /Open in a terminal/u }).click()
    await dialog.getByText('这个会话正在别处使用', { exact: true }).waitFor()
    expect(await dialog.getByRole('button', { name: /接管|接入/u }).count()).toBe(0)
    await shot(page, 'busy-1440-light')
    await dialog.getByRole('button', { name: '返回列表', exact: true }).click()

    await dialog.getByRole('button', { name: /Login bug/u }).click()
    await dialog.locator('.history-message[data-role="user"]').first().waitFor()
    const text = (await dialog.locator('.history-messages').textContent()) ?? ''
    expect(text).toContain('My key is [redacted]')
    expect(text).not.toContain(FAKE_HISTORY_SECRETS.openai)
    expect(text).not.toContain('hidden reasoning')
    expect(text).not.toContain('OPENAI_API_KEY')
    await dialog.locator('.history-message[data-role="tool"]', { hasText: '输出已隐藏' }).waitFor()
    await dialog.getByText('工具输出和思考不显示', { exact: true }).waitFor()
    await dialog.getByText('原样接入', { exact: true }).waitFor()
    await shot(page, 'preview-1440-light')

    const before = (await tasks()).length
    await dialog.getByRole('button', { name: '接入', exact: true }).click()
    await dialog.waitFor({ state: 'detached' })
    await page.locator('.topbar-imported', { hasText: '已接入' }).waitFor()
    await page.locator('.transcript').getByText('The bug is in the session check.', { exact: true }).waitFor()
    expect((await tasks()).length).toBe(before + 1)
    await shot(page, 'imported-1440-light')

    const composer = page.getByRole('textbox', { name: '继续对话', exact: true })
    await composer.fill('echo 继续往下')
    await composer.press('Enter')
    await page.locator('.transcript').getByText('echo: echo 继续往下', { exact: true }).waitFor()
    const resumed = (await readLog(codexLog)).filter(entry => entry.event === 'recv' && entry.method === 'session/resume')
    expect(resumed.some(entry => entry.params?.sessionId === 'ext-login')).toBe(true)
    // Never prompted while previewing: the one prompt is the person's.
    const prompts = (await readLog(codexLog)).filter(entry => entry.event === 'recv' && entry.method === 'session/prompt')
    expect(prompts).toHaveLength(1)

    // Again: the row says 已接入 and opens the same session, without another.
    const importedId = (await tasks()).find(task => task.imported?.mode === 'native')!.id
    await page.getByRole('button', { name: '新建会话', exact: true }).first().click()
    const again = await openEntry(page)
    const row = again.locator('.history-row[data-imported]')
    await row.getByText('已接入', { exact: true }).waitFor()
    await shot(page, 'list-imported-1440-light')
    await row.click()
    await again.waitFor({ state: 'detached' })
    await page.locator('.topbar-imported').waitFor()
    expect((await tasks()).filter(task => task.imported).map(task => task.id)).toEqual([importedId])
    await page.context().close()
  })

  it('opens the session another request brought in first, from a 409', async () => {
    const page = await open(768, 'dark')
    const dialog = await openEntry(page)
    await dialog.getByRole('button', { name: /Web build/u }).click()
    await dialog.getByRole('button', { name: '接入', exact: true }).waitFor()
    // Meanwhile another device brings the same session in.
    const listed = await owner.json<HistoryList>('history/list', { method: 'POST', body: { projectId, harnessId: 'codex' } })
    const handle = listed.rows.find(item => item.title === 'Web build')!.handle
    const first = await owner.json<HistoryImportResult>('history/imports', { method: 'POST', body: { requestId: randomUUID(), handle } })
    const refused = page.waitForResponse(response => response.url().endsWith('/history/imports') && response.request().method() === 'POST')
    await dialog.getByRole('button', { name: '接入', exact: true }).click()
    expect((await refused).status()).toBe(409)
    await dialog.waitFor({ state: 'detached' })
    await page.locator('.topbar-imported').waitFor()
    await page.locator('.topbar h1', { hasText: 'Web build' }).waitFor()
    expect((await tasks()).filter(task => task.title === 'Web build').map(task => task.id)).toEqual([first.taskId])
    await shot(page, 'already-imported-768-dark')
    await page.context().close()
  })

  it('rebuilds as text into another ACP Harness that sends nothing until the first message', async () => {
    const page = await open(1440, 'dark')
    const dialog = await openEntry(page)
    await dialog.getByRole('button', { name: /Rebuild me/u }).click()
    await dialog.getByRole('button', { name: '接入', exact: true }).waitFor()
    await dialog.getByRole('button', { name: /继续用/u }).click()
    await page
      .getByRole('menuitemradio', { name: /Fake/u })
      .or(page.getByRole('radio', { name: /Fake/u }))
      .first()
      .click()
    await dialog.getByText('按文字重建，不是原样恢复', { exact: true }).waitFor()
    await shot(page, 'rebuild-1440-dark')
    await dialog.getByRole('button', { name: '接入', exact: true }).click()
    await dialog.waitFor({ state: 'detached' })
    await page.locator('.topbar-imported', { hasText: '已接入 · 按文字重建' }).waitFor()
    // Where the rebuilt text goes is the short line's tooltip.
    const seed = page.locator('.composer-seed')
    await seed.getByText('按文字重建，不是原样恢复', { exact: true }).waitFor()
    expect(await seed.getByRole('tooltip', { includeHidden: true }).textContent()).toMatch(/第一条消息会把重建的对话文字一起发给/u)
    await shot(page, 'rebuilt-waiting-1440-dark')
    const sent = async () => (await readLog(plainLog)).filter(entry => entry.event === 'recv' && entry.method === 'session/prompt')
    expect(await sent()).toHaveLength(0)

    const composer = page.getByRole('textbox', { name: '继续对话', exact: true })
    await composer.fill('echo 按重建继续')
    await composer.press('Enter')
    await page.locator('.message-user .fork-context summary', { hasText: '按 Codex 会话的文字重建' }).waitFor()
    await shot(page, 'rebuilt-sent-1440-dark')
    // The rebuilt conversation is folded away; the bubble's own words are the person's alone.
    const own = () =>
      page
        .locator('.message-user .user-bubble-text')
        .first()
        .evaluate(element =>
          [...element.childNodes]
            .filter(node => !(node instanceof HTMLDetailsElement))
            .map(node => node.textContent)
            .join('')
            .trim(),
        )
    await expect.poll(own).toBe('echo 按重建继续')
    await expect.poll(async () => (await sent()).length).toBe(1)
    const prompt = JSON.stringify((await sent())[0]!.params)
    expect(prompt).toContain('Fix the login bug')
    expect(prompt).not.toContain(FAKE_HISTORY_SECRETS.openai)
    expect(prompt).not.toContain('hidden reasoning')
    expect(await page.locator('.composer-seed').count()).toBe(0)
    await page.context().close()
  })

  it('rebuilds as text a session its Harness lost, and keeps the original to read with a link', async () => {
    // Brought in as it was, then gone from the agent's own store.
    const listed = await owner.json<HistoryList>('history/list', { method: 'POST', body: { projectId, harnessId: 'codex' } })
    const handle = listed.rows.find(item => item.title === 'Lost later')!.handle
    const lost = await owner.json<HistoryImportResult>('history/imports', { method: 'POST', body: { requestId: randomUUID(), handle } })
    const history = JSON.parse(await readFile(historyFile, 'utf8')) as { sessions: Array<{ sessionId: string }> }
    await writeFile(historyFile, JSON.stringify({ sessions: history.sessions.filter(item => item.sessionId !== 'ext-lost') }))
    const state = JSON.parse(await readFile(codexState, 'utf8').catch(() => '{}')) as Record<string, unknown>
    delete state['ext-lost']
    await writeFile(codexState, JSON.stringify(state))

    const page = await open(1440, 'light')
    await page
      .getByRole('button', { name: /Lost later/u })
      .first()
      .click()
    await page.locator('.topbar-imported', { hasText: '已接入' }).waitFor()
    const composer = page.getByRole('textbox', { name: '继续对话', exact: true })
    await composer.fill('echo 还在吗')
    const refused = page.waitForResponse(response => /\/tasks\/[^/]+\/prompt$/u.test(response.url()))
    await composer.press('Enter')
    expect((await refused).status()).toBe(409)
    const stop = page.locator('.composer-stop')
    await stop.getByText('Harness 找不到原来的会话了', { exact: true }).waitFor()
    await shot(page, 'lost-1440-light')

    const prompts = async () =>
      (await readLog(plainLog)).filter(entry => entry.event === 'recv' && entry.method === 'session/prompt').length
    const before = await prompts()
    await stop.getByRole('button', { name: '按文字重建', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '按文字重建', exact: true })
    await dialog.getByRole('button', { name: /继续用/u }).click()
    await page
      .getByRole('menuitemradio', { name: /Fake/u })
      .or(page.getByRole('radio', { name: /Fake/u }))
      .first()
      .click()
    await dialog.getByText('按文字重建，不是原样恢复', { exact: true }).waitFor()
    await shot(page, 'lost-rebuild-1440-light')
    // Lose only the answer. The saved target can make the original read-only before the retry.
    const attempts: Array<{ requestId: string; fromTaskId: string; harnessId: string }> = []
    page.on('request', request => {
      if (request.method() === 'POST' && request.url().endsWith('/history/imports')) attempts.push(request.postDataJSON())
    })
    await page.route(
      '**/history/imports',
      async route => {
        const response = await route.fetch()
        expect(response.status()).toBe(201)
        await route.fulfill({ status: 502, json: { error: 'bad-gateway' } })
      },
      { times: 1 },
    )
    await dialog.getByRole('button', { name: '按文字重建', exact: true }).click()
    await dialog.getByText('结果未确认', { exact: true }).waitFor()
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached' })
    await page.getByRole('button', { name: '新建会话', exact: true }).filter({ visible: true }).click()
    const recovery = await openEntry(page)
    await recovery.getByText('结果未确认', { exact: true }).waitFor()
    await recovery.getByRole('button', { name: '重试', exact: true }).click()
    await page.locator('.topbar-imported', { hasText: '已接入 · 按文字重建' }).waitFor()
    expect(attempts).toHaveLength(2)
    expect(attempts[0]).toMatchObject({ fromTaskId: lost.taskId, harnessId: 'fake' })
    expect(attempts[1]).toEqual(attempts[0])
    await page.locator('.composer-seed').waitFor()
    const rebuilt = (await tasks()).find(task => task.imported?.fromTaskId === lost.taskId)!
    expect(rebuilt.harnessId).toBe('fake')
    await new Promise(resolve => setTimeout(resolve, 500))
    expect(await prompts()).toBe(before)
    await shot(page, 'lost-rebuilt-1440-light')

    // The original stays to read, with the way to the new one. Past its shelf's first five it is behind 展开显示.
    await showShelvesWhole(page)
    await page.locator(`.sidebar [data-task-id="${lost.taskId}"]`).click()
    await shot(page, 'lost-original-1440-light')
    const link = page.locator('.history-rebuilt')
    await link.getByText('已按文字重建为新会话', { exact: true }).waitFor()
    await page.getByText('已按文字重建为新会话 · 这个会话只能查看').first().waitFor()
    await shot(page, 'lost-original-1440-light')
    await link.getByRole('button', { name: /打开/u }).click()
    await page.locator('.topbar-imported', { hasText: '按文字重建' }).waitFor()
    await page.context().close()
  })

  it('shows a work-scope device the entry locked', async () => {
    const page = await open(1440, 'light', 'work')
    const locked = page.locator('.history-entry[data-locked]')
    await locked.getByText('接入已有会话', { exact: true }).waitFor()
    expect(await page.getByRole('button', { name: '接入已有会话', exact: true }).count()).toBe(0)
    expect(await tooltipText(page, locked.getByText('接入已有会话', { exact: true }))).toMatch(/开启「也能看私有内容」后可用/u)
    // Nor does it see the sessions brought in, which are private.
    const listed = (await page.evaluate(() => [...document.querySelectorAll('[data-task-id]')].map(item => item.textContent))).join('\n')
    expect(listed).not.toContain('Login bug')
    await shot(page, 'locked-1440-light')
    await page.context().close()
  })

  it('goes through the same pages at 390', async () => {
    const page = await open(390, 'dark')
    await page.locator('.workbench-home').getByRole('button', { name: '接入已有会话', exact: true }).click()
    const dialog = dialogOf(page)
    await dialog.locator('.history-row').first().waitFor()
    await noHorizontalOverflow(page)
    await shot(page, 'list-390-dark')
    await dialog.getByRole('button', { name: /Open in a terminal/u }).click()
    await dialog.getByText('这个会话正在别处使用', { exact: true }).waitFor()
    await shot(page, 'busy-390-dark')
    // The browser's back goes from a preview to the list.
    await page.goBack()
    await dialog.getByRole('button', { name: /Phone notes/u }).click()
    await dialog.getByRole('button', { name: '接入', exact: true }).waitFor()
    await noHorizontalOverflow(page)
    await shot(page, 'preview-390-dark')
    await dialog.getByRole('button', { name: '接入', exact: true }).click()
    await dialog.waitFor({ state: 'detached' })
    await page.locator('.topbar-imported').waitFor()
    await page.locator('.topbar h1', { hasText: 'Phone notes' }).waitFor()
    await noHorizontalOverflow(page)
    await shot(page, 'imported-390-dark')
    await page.context().close()
  })

  it('lists Claude’s sessions and deletes one’s original only when chosen for that deletion', async () => {
    await owner.json('preferences', { method: 'PUT', body: { defaults: { workspaceId: projectId, harnessId: 'claude' } } })
    try {
      for (const [width, theme] of [
        [1440, 'light'],
        [1440, 'dark'],
        [390, 'light'],
        [390, 'dark'],
      ] as const) {
        const page = await open(width, theme)
        const dialog = width < 768 ? dialogOf(page) : await openEntry(page)
        if (width < 768) {
          await page.locator('.workbench-home').getByRole('button', { name: '接入已有会话', exact: true }).click()
          await dialog.locator('.history-row').first().waitFor()
        }
        // The list is of one Harness at a time: Claude's.
        const picker = dialog.locator('.history-scope').getByRole('button').first()
        if (!(await picker.innerText()).includes('Claude Agent')) {
          await picker.click()
          await page
            .getByRole('menuitemradio', { name: /Claude Agent/u })
            .or(page.getByRole('radio', { name: /Claude Agent/u }))
            .or(page.getByRole('option', { name: /Claude Agent/u }))
            .first()
            .click()
        }
        await expect.poll(() => picker.innerText()).toContain('Claude Agent')
        await dialog.locator('.history-row').first().waitFor()
        if (width < 768) await noHorizontalOverflow(page)
        await expect.poll(() => rows(dialog).allTextContents(), { timeout: 15_000 }).toContain('Login bug [redacted]')
        await shot(page, `claude-list-${width}-${theme}`)
        await page.context().close()
      }
      const listed = await owner.json<HistoryList>('history/list', { method: 'POST', body: { projectId, harnessId: 'claude' } })
      const imported = async (title: string) =>
        (
          await owner.json<HistoryImportResult>('history/imports', {
            method: 'POST',
            body: { requestId: randomUUID(), handle: listed.rows.find(item => item.title === title)!.handle },
          })
        ).taskId
      const deletes = async () =>
        (await readLog(claudeLog))
          .filter(entry => entry.event === 'recv' && entry.method === 'session/delete')
          .map(entry => entry.params?.sessionId)
      const ask = async (page: Page, id: string, phone = false) => {
        if (phone) {
          // From the start screen back to the list, then into the session.
          await page.goBack()
          await page.locator(`.phone-list [data-task-id="${id}"]`).click()
        } else await page.locator(`.sidebar [data-task-id="${id}"]`).click()
        await page.locator('.topbar .topbar-title-button').click()
        await page.getByRole('menu').locator('[data-label="删除"]').click()
        return page.getByRole('dialog', { name: '删除会话', exact: true })
      }
      const first = await imported('Phone notes')
      for (const [width, theme] of [
        [1440, 'light'],
        [1440, 'dark'],
        [390, 'light'],
        [390, 'dark'],
      ] as const) {
        const page = await open(width, theme)
        const confirm = await ask(page, first, width < 768)
        const choice = confirm.getByRole('checkbox', { name: '同时删除 Claude Agent 里的原会话' })
        expect(await choice.isChecked()).toBe(false)
        expect(await confirm.textContent()).not.toContain('原会话不会删除')
        if (width < 768) await noHorizontalOverflow(page)
        await shot(page, `delete-original-${width}-${theme}`)
        await page.context().close()
      }
      // Kept unless chosen.
      const page = await open(1440, 'light')
      let confirm = await ask(page, first)
      await confirm.getByRole('button', { name: '删除', exact: true }).click()
      await confirm.waitFor({ state: 'detached' })
      expect((await tasks()).some(task => task.id === first)).toBe(false)
      await new Promise(resolve => setTimeout(resolve, 500))
      expect(await deletes()).not.toContain('ext-phone')
      // Chosen: Claude is asked to delete it.
      const second = await imported('Rebuild me')
      confirm = await ask(page, second)
      await confirm.getByRole('checkbox', { name: '同时删除 Claude Agent 里的原会话' }).check()
      await confirm.getByRole('button', { name: '删除', exact: true }).click()
      await confirm.waitFor({ state: 'detached' })
      await expect.poll(deletes, { timeout: 10_000 }).toContain('ext-rebuild')
      await page.context().close()
    } finally {
      await owner.json('preferences', { method: 'PUT', body: { defaults: { workspaceId: projectId, harnessId: 'codex' } } })
    }
  })

  it.each([201, 502, 410])('keeps a late import (%i) out of the newer preview', async status => {
    const first = `Waiting ${status}`
    const second = `Selected ${status}`
    await writeFakeHistory(
      root,
      [first, second].map((title, i) => ({
        sessionId: `stale-${status}-${i}`,
        cwd: join(root, 'workspace', 'app'),
        title,
        updates: fakeConversation(),
      })),
    )
    const page = await open(1440, 'light')
    let release!: () => void
    const waiting = new Promise<void>(resolve => (release = resolve))
    try {
      const dialog = await openEntry(page)
      await dialog.getByText(first, { exact: true }).click()
      const attempts: string[] = []
      page.on('request', request => {
        if (request.method() === 'POST' && request.url().endsWith('/history/imports')) attempts.push(request.postData()!)
      })
      let received = false
      await page.route(
        '**/history/imports',
        async route => {
          const response = await route.fetch()
          received = true
          await waiting
          if (status === 201) await route.fulfill({ response })
          else await route.fulfill({ status, json: { error: status === 410 ? 'history-handle-expired' : 'bad-gateway' } })
        },
        { times: 1 },
      )
      await dialog.getByRole('button', { name: '接入', exact: true }).click()
      await expect.poll(() => received).toBe(true)
      await dialog.getByRole('button', { name: '返回列表', exact: true }).click()
      await dialog.getByText(second, { exact: true }).click()
      await dialog.locator('.history-messages').waitFor()
      const waitingOnFirst = dialog.getByText('上次接入还在进行中', { exact: true })
      await waitingOnFirst.waitFor()
      const result = page.waitForResponse(r => r.url().endsWith('/history/imports'))
      release()
      expect((await result).status()).toBe(status)
      await waitingOnFirst.waitFor({ state: 'detached' })
      await dialog.getByRole('heading', { name: second, exact: true }).waitFor()
      expect(await dialog.getByRole('button', { name: '接入', exact: true }).isEnabled()).toBe(status !== 502)
      expect(await dialog.getByRole('alert').count()).toBe(0)
      expect(await dialog.getByRole('button', { name: '重试', exact: true }).count()).toBe(0)
      if (status === 502) await dialog.getByText('上次接入结果未确认，请在接入列表中处理', { exact: true }).waitFor()
      await dialog.getByRole('button', { name: '返回列表', exact: true }).click()
      if (status === 201) await dialog.locator('.history-row[data-imported]').getByText(first, { exact: true }).waitFor()
      if (status === 502) {
        await dialog.getByRole('button', { name: '重试', exact: true }).click()
        await page.locator('.topbar h1', { hasText: first }).waitFor()
        expect(attempts).toHaveLength(2)
        expect(attempts[0]).toBe(attempts[1])
      }
    } finally {
      release()
      await page.unrouteAll({ behavior: 'wait' })
      await page.context().close()
    }
  })

  it('preserves an uncertain import across back and reload without closing its preview or switching targets', async () => {
    await writeFakeHistory(root, [
      { sessionId: 'extra-1', cwd: join(root, 'workspace', 'app'), title: 'Other preview', updates: fakeConversation() },
    ])
    const page = await open(768, 'dark')
    try {
      const dialog = await openEntry(page)
      const attempts: Array<{ requestId: string; previewId: string; harnessId: string }> = []
      const closed: string[] = []
      page.on('request', request => {
        if (request.method() === 'DELETE' && request.url().includes('/history/previews/')) closed.push(request.url())
        if (request.method() === 'POST' && request.url().endsWith('/history/imports')) attempts.push(request.postDataJSON())
      })
      await page.route(
        '**/history/imports',
        async route => {
          const response = await route.fetch()
          expect(response.status()).toBe(201)
          await route.fulfill({ status: 502, json: { error: 'bad-gateway' } })
        },
        { times: 1 },
      )
      await dialog.getByRole('button', { name: /Other preview/u }).click()
      await dialog.getByRole('button', { name: /继续用/u }).click()
      await page
        .getByRole('menuitemradio', { name: /Fake/u })
        .or(page.getByRole('radio', { name: /Fake/u }))
        .first()
        .click()
      await dialog.getByRole('button', { name: '接入', exact: true }).click()
      await dialog.getByText('结果未确认', { exact: true }).waitFor()
      await dialog.getByRole('button', { name: '返回列表', exact: true }).click()
      await dialog.getByText('结果未确认', { exact: true }).waitFor()
      await shot(page, 'pending-768-dark')
      expect(closed).toHaveLength(0)
      await page.reload()
      await connected(page)
      await page.getByRole('button', { name: '新建会话', exact: true }).filter({ visible: true }).click()
      const again = await openEntry(page)
      await again.getByText('结果未确认', { exact: true }).waitFor()
      expect(await again.locator('.history-footer').innerText()).toContain('Shop · Codex → Fake')
      expect(attempts).toHaveLength(1)
      await again.getByRole('button', { name: '重试', exact: true }).click()
      await page.locator('.topbar-imported', { hasText: '按文字重建' }).waitFor()
      expect(attempts).toHaveLength(2)
      expect(attempts[0]).toEqual(attempts[1])
      expect((await tasks()).filter(task => task.title === 'Other preview')).toHaveLength(1)
    } finally {
      await page.context().close()
    }
  })
})

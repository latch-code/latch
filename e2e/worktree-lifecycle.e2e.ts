import { chromium, type Locator, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { AGENT_PRESETS, type AppSnapshot, type TaskDetail } from '@latch-code/protocol'
import { FAKE_ACP_AGENT } from '@latch-code/testkit'
import { browserLaunchOptions, connected, enrollBrowser } from './helpers/browser.ts'
import { startTestHost } from './helpers/host.ts'
import {
  backToPhoneSessions,
  closeSettings,
  motionEnded,
  noHorizontalOverflow,
  openPanelTab,
  openSection,
  openSession,
  openSettings,
  reachable,
  settleShell,
} from './helpers/layout.ts'

const OUT = 'test-results/worktree-lifecycle'

/** A choice in a menu, or in the phone's sheet. */
const choice = (page: Page, name: RegExp): Locator =>
  page.getByRole('menuitemradio', { name }).or(page.getByRole('radio', { name })).first()

async function openDelete(page: Page) {
  await page.getByRole('button', { name: '会话操作' }).first().click()
  await page.getByRole('menuitem', { name: '删除' }).click()
  const dialog = page.getByRole('dialog', { name: '删除会话' })
  await dialog.locator('.worktree-choice-group').waitFor()
  return dialog
}

const releaseIgnored = (dialog: Locator) => dialog.locator('.worktree-delete-summary').getByRole('checkbox', { name: /同时释放.*被忽略/u })

async function reviewIgnoredRelease(page: Page, dialog: Locator, width: number, height: number) {
  await page.setViewportSize({ width, height })
  const touch = width <= 768
  expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(touch)
  const activate = (control: Locator) => (touch ? control.tap() : control.click())
  const summary = dialog.locator('.worktree-delete-summary')
  const release = releaseIgnored(dialog)
  const label = summary.locator('.ui-check label', { hasText: /同时释放.*被忽略/u })
  const manual = dialog.getByRole('radio', { name: /自主选择释放项/u })
  const keep = dialog.getByRole('radio', { name: /^保留工作树/u })
  const clean = dialog.getByRole('radio', { name: /同时释放空白\/已合并工作树/u })
  const web = dialog.getByRole('checkbox', { name: 'repo-web', exact: true })
  const api = dialog.getByRole('checkbox', { name: 'repo-api', exact: true })
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme })
    await motionEnded(page)
    expect(await release.isChecked()).toBe(false)
    await reachable(label, { touchTarget: true })
    await noHorizontalOverflow(page, summary)
    await page.screenshot({ path: `${OUT}/delete-ignored--${width}--${colorScheme}.png` })
    await activate(label)
    await expect.poll(() => release.isChecked()).toBe(true)
    await activate(manual)
    expect(await web.isChecked()).toBe(true)
    expect(await api.isChecked()).toBe(true)
    await noHorizontalOverflow(page, dialog.locator('.worktree-bundle-list'))
    await activate(keep)
    expect(await release.isChecked()).toBe(false)
    await reachable(dialog.getByRole('button', { name: '删除', exact: true }))
    await activate(manual)
    expect(await web.isChecked()).toBe(false)
    expect(await api.isChecked()).toBe(false)
    await activate(clean)
  }
}

it('starts a worktree from another branch, then removes a dirty one after the discard confirmation and a clean one', async () => {
  await mkdir(OUT, { recursive: true })
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'latch-e2e-worktree-lifecycle-')))
  const bin = join(directory, 'bin')
  await mkdir(bin)
  await writeFile(
    join(bin, 'qwen'),
    [
      '#!/bin/sh',
      `export FAKE_ACP_LOG='${join(directory, 'qwen.log')}' FAKE_ACP_CONFIG=options FAKE_ACP_MODES=plan,default,auto-edit,auto,yolo FAKE_ACP_INITIAL_MODE=default`,
      `exec '${process.execPath}' '${FAKE_ACP_AGENT}' "$@"`,
    ].join('\n'),
  )
  await chmod(join(bin, 'qwen'), 0o755)
  const host = await startTestHost({
    demo: false,
    sessionFolders: true,
    detectPreset: preset => (preset.id === 'qwen' ? { found: true, path: join(bin, 'qwen') } : { found: false }),
    commandDirectories: () => [bin],
  })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const project = join(host.root, 'lifecycle')
    await mkdir(project)
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'init.defaultBranch=main', ...args], {
        cwd: project,
        stdio: 'pipe',
      }).toString('utf8')
    git('init', '-q')
    await writeFile(join(project, 'README.md'), '# lifecycle\n')
    await writeFile(join(project, '.gitignore'), 'dist/\n.env\n')
    git('add', '-A')
    git('commit', '-qm', 'first')
    git('checkout', '-q', '-b', 'feature/login')
    await writeFile(join(project, 'login.txt'), 'login\n')
    git('add', '-A')
    git('commit', '-qm', 'login')
    const feature = git('rev-parse', 'HEAD').trim()
    git('checkout', '-q', 'main')

    const owner = await host.enroll({ listener: 'unix' })
    const preset = AGENT_PRESETS.find(item => item.id === 'qwen')!
    await owner.confirmedJson('agents', {
      method: 'POST',
      body: { id: 'qwen', name: preset.name, presetId: 'qwen', command: preset.command, args: preset.args, env: {}, enabled: true },
    })
    await owner.addFolders({ paths: [project] })

    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    await enrollBrowser(page, host, { name: '工作树生命周期', scopes: ['admin'] })
    // Removing a worktree discards files: only a device that may read the project's files can.
    const devices = await owner.json<{ devices: Array<{ id: string; name: string }> }>('devices')
    const id = devices.devices.find(item => item.name === '工作树生命周期')!.id
    expect((await owner.confirmed(`devices/${id}`, { method: 'PATCH', body: { dataScope: 'all' } })).status).toBe(200)
    await page.reload()
    await connected(page)
    await page
      .getByRole('button', { name: /^Harness：/u })
      .first()
      .click()
    await choice(page, /Qwen Code/u).click()

    // 其他起点…: a new branch from feature/login.
    const folder = page.getByRole('button', { name: /^文件夹：/u }).first()
    await folder.click()
    await page.getByRole('menuitem', { name: '其他起点…' }).click()
    const panel = page.locator('.worktree-start')
    await panel.waitFor()
    await panel.getByRole('button', { name: /feature\/login/u }).waitFor()
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme })
      await page.screenshot({ path: `${OUT}/start-panel--1440--${colorScheme}.png` })
    }
    await page.emulateMedia({ colorScheme: 'light' })
    // Checking out main is refused before the Host is asked: it is checked out in the project folder.
    await panel.getByRole('radio', { name: '检出分支' }).click()
    expect(await panel.getByRole('button', { name: /^main/u }).getAttribute('aria-disabled')).toBe('true')
    await panel.getByRole('radio', { name: '新分支' }).click()
    await panel.getByRole('button', { name: /feature\/login/u }).click()
    expect(await folder.getAttribute('aria-label')).toBe('文件夹：新工作树')
    const row = page.locator('.home-place, .composer-status').filter({ visible: true })
    await expect.poll(() => row.locator('[data-seg="branch"]').count()).toBe(1)
    await expect.poll(() => row.innerText()).toContain(`从 feature/login 的 ${feature.slice(0, 7)}`)

    const input = page.getByRole('textbox', { name: '新会话消息', exact: true })
    await input.fill('shell-edit')
    await input.press('Enter')
    await page.locator('.topbar-crumb-worktree').waitFor({ timeout: 30_000 })
    const first = (await owner.json<AppSnapshot>('snapshot')).tasks[0]!
    await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${first.id}`)).summary.status, { timeout: 30_000 }).toBe('idle')
    expect(first.worktree?.branch).toMatch(/^latch\//u)
    expect(git('-C', first.cwd!, 'rev-parse', 'HEAD').trim()).toBe(feature)
    expect(existsSync(join(first.cwd!, 'agent-edit.txt'))).toBe(true)

    // 移除工作树…: what is there, then the discard box before the button works.
    await page.getByRole('button', { name: '会话操作' }).first().click()
    await page.getByRole('menuitem', { name: '移除工作树…' }).click()
    const dialog = page.getByRole('dialog', { name: /的工作树$/u })
    await dialog.getByText('未跟踪 2').waitFor()
    // Its branch has no commits past feature/login, where it started: deleting it loses nothing, and the dialog says so.
    await dialog.getByText('没有新提交，会删除').waitFor()
    await dialog.getByText('没有新提交', { exact: true }).waitFor()
    const remove = dialog.getByRole('button', { name: '移除工作树' })
    expect(await remove.isDisabled()).toBe(true)
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme })
      await page.screenshot({ path: `${OUT}/remove-dirty--1440--${colorScheme}.png` })
    }
    await page.emulateMedia({ colorScheme: 'light' })
    await dialog.getByRole('checkbox', { name: '丢弃 2 个未提交的文件' }).check()
    await remove.click()
    await dialog.waitFor({ state: 'detached' })
    await page.getByText('已移除工作树和分支').first().waitFor()
    expect(existsSync(first.cwd!)).toBe(false)
    // The title row says it, once: a session's input has no line under it to repeat it.
    await expect.poll(() => page.locator('.topbar-crumb-worktree').innerText()).toContain('工作树已移除')
    expect(await page.locator('main.workspace form.composer .composer-status').count()).toBe(0)
    expect((await owner.json<TaskDetail>(`tasks/${first.id}`)).summary.worktree?.removed).toBe(true)
    // It only reads now: no input, no attachments, no 撤销本轮; the reason is behind the label's Hint.
    await page.locator('.composer-readonly').getByText('只能查看', { exact: true }).waitFor()
    expect(await page.getByRole('textbox', { name: '继续对话', exact: true }).count()).toBe(0)
    expect(await page.getByRole('button', { name: '添加文件' }).count()).toBe(0)
    expect(await page.getByRole('button', { name: '撤销本轮' }).count()).toBe(0)
    await page.screenshot({ path: `${OUT}/removed-session--1440.png` })

    // A clean one, at 390: the dialog fits the phone.
    const second = (
      await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: {
          prompt: 'hello',
          requestId: crypto.randomUUID(),
          mode: 'agent',
          harnessId: 'qwen',
          workspaceId: 'lifecycle',
          worktree: true,
        },
      })
    ).sessionId
    await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${second}`)).summary.status, { timeout: 30_000 }).toBe('idle')
    const secondCwd = (await owner.json<TaskDetail>(`tasks/${second}`)).summary.cwd!
    await page.locator(`.session-item-main[data-task-id="${second}"]`).click()
    await page.locator('.topbar-crumb-worktree').waitFor()
    await page.setViewportSize({ width: 390, height: 844 })
    // The phone's title opens the same session menu.
    await page.locator('.topbar-title-button').first().click()
    await page.getByRole('menuitem', { name: '移除工作树…' }).click()
    const sheet = page.getByRole('dialog', { name: /的工作树$/u })
    await sheet.getByText('没有新提交', { exact: true }).waitFor()
    await sheet.getByText('已合并，会删除').waitFor()
    await noHorizontalOverflow(page)
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme })
      await page.screenshot({ path: `${OUT}/remove-clean--390--${colorScheme}.png` })
    }
    await page.emulateMedia({ colorScheme: 'light' })
    await sheet.getByRole('button', { name: '移除工作树' }).click()
    await sheet.waitFor({ state: 'detached' })
    expect(existsSync(secondCwd)).toBe(false)
    // Both went: the first had no commits past where it started, the second is main's commit.
    expect(git('for-each-ref', '--format=%(refname)', 'refs/heads').trim().split('\n').toSorted()).toEqual(
      ['refs/heads/feature/login', 'refs/heads/main'].toSorted(),
    )

    // At 320 the row of chips over the phone's home input offers the same start points.
    await page.setViewportSize({ width: 320, height: 640 })
    await backToPhoneSessions(page)
    await page.getByRole('button', { name: '新建会话', exact: true }).first().click()
    await page
      .getByRole('button', { name: /^文件夹：/u })
      .first()
      .click()
    await page.getByText('其他起点…', { exact: true }).click()
    await page
      .locator('.worktree-start')
      .getByRole('button', { name: /feature\/login/u })
      .waitFor()
    await noHorizontalOverflow(page)
    await page.screenshot({ path: `${OUT}/start-panel--320.png` })
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')

    // A leftover (its session deleted) is listed in 设置 › 项目 and removed there, at 768 in the dark theme.
    const third = (
      await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: {
          prompt: 'hello',
          requestId: crypto.randomUUID(),
          mode: 'agent',
          harnessId: 'qwen',
          workspaceId: 'lifecycle',
          worktree: true,
        },
      })
    ).sessionId
    await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${third}`)).summary.status, { timeout: 30_000 }).toBe('idle')
    const thirdCwd = (await owner.json<TaskDetail>(`tasks/${third}`)).summary.cwd!
    await mkdir(join(thirdCwd, 'dist'))
    await writeFile(join(thirdCwd, 'dist', 'index.js'), 'export {}\n')
    await page.setViewportSize({ width: 1440, height: 900 })
    await openSession(page, third)
    const generated = await openDelete(page)
    expect(await releaseIgnored(generated).isChecked()).toBe(false)
    await generated.getByRole('button', { name: '取消' }).click()
    await generated.waitFor({ state: 'detached' })

    // A local configuration file among the ignored outputs must prevent the shortcut and survive session deletion.
    const localConfig = join(thirdCwd, '.env')
    await writeFile(localConfig, 'PORT=3000\n')
    const mixed = await openDelete(page)
    expect(await releaseIgnored(mixed).count()).toBe(0)
    expect(await mixed.locator('.worktree-delete-summary').textContent()).not.toContain('有未提交改动')
    await mixed.getByRole('button', { name: '删除', exact: true }).click()
    await mixed.waitFor({ state: 'detached' })
    expect(await readFile(localConfig, 'utf8')).toBe('PORT=3000\n')
    await page.setViewportSize({ width: 768, height: 1024 })
    await page.emulateMedia({ colorScheme: 'dark' })
    await page.reload()
    await connected(page)
    const settings = await openSettings(page)
    await openSection(settings, '项目')
    await settings
      .getByRole('button', { name: /lifecycle/u })
      .first()
      .click()
    const leftover = settings.locator('.settings-row', { hasText: thirdCwd.split('/').at(-1)! })
    await leftover.waitFor()
    await page.screenshot({ path: `${OUT}/leftovers--768--dark.png` })
    await leftover.getByRole('button', { name: '移除…' }).click()
    const confirm = page.getByRole('dialog', { name: /的工作树$/u })
    await confirm.getByText('没有新提交', { exact: true }).waitFor()
    expect(await confirm.getByRole('button', { name: '移除工作树' }).isDisabled()).toBe(true)
    await confirm.getByRole('checkbox', { name: '丢弃 2 个被忽略的文件' }).check()
    await confirm.getByRole('button', { name: '移除工作树' }).click()
    await confirm.waitFor({ state: 'detached' })
    await leftover.waitFor({ state: 'detached' })
    expect(existsSync(thirdCwd)).toBe(false)
    await closeSettings(settings)
    await context.close()
  } finally {
    await browser.close()
    await host.close()
    await rm(directory, { recursive: true, force: true })
  }
}, 180_000)

it('renders multi-repo worktree bundles, selective release, session delete disposition, repo switcher, room isolation, and cleanup settings', async () => {
  await mkdir(OUT, { recursive: true })
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'latch-e2e-multi-wt-')))
  const bin = join(directory, 'bin')
  await mkdir(bin)
  await writeFile(
    join(bin, 'qwen'),
    [
      '#!/bin/sh',
      `export FAKE_ACP_LOG='${join(directory, 'qwen.log')}' FAKE_ACP_CONFIG=options FAKE_ACP_MODES=plan,default,auto-edit,auto,yolo FAKE_ACP_INITIAL_MODE=default`,
      `exec '${process.execPath}' '${FAKE_ACP_AGENT}' "$@"`,
    ].join('\n'),
  )
  await chmod(join(bin, 'qwen'), 0o755)
  const host = await startTestHost({
    demo: false,
    sessionFolders: true,
    detectPreset: preset => (preset.id === 'qwen' ? { found: true, path: join(bin, 'qwen') } : { found: false }),
    commandDirectories: () => [bin],
  })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const repoWeb = join(host.root, 'repo-web')
    const repoApi = join(host.root, 'repo-api')
    const plainDocs = join(host.root, 'plain-docs')
    for (const dir of [repoWeb, repoApi, plainDocs]) await mkdir(dir)
    for (const [dir, file] of [
      [repoWeb, 'web.ts'],
      [repoApi, 'api.ts'],
    ] as const) {
      const git = (...args: string[]) =>
        execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'init.defaultBranch=main', ...args], {
          cwd: dir,
          stdio: 'pipe',
        }).toString('utf8')
      git('init', '-q')
      await writeFile(join(dir, file), `export const ok = true\n`)
      await writeFile(join(dir, '.gitignore'), 'node_modules/\ndist/\ntest-results/\n')
      git('add', '-A')
      git('commit', '-qm', 'init')
    }
    const owner = await host.enroll({ listener: 'unix' })
    const preset = AGENT_PRESETS.find(item => item.id === 'qwen')!
    await owner.confirmedJson('agents', {
      method: 'POST',
      body: { id: 'qwen', name: preset.name, presetId: 'qwen', command: 'qwen', args: ['--acp'], env: {} },
    })
    const wsRes = await owner.addFolders({ paths: [repoWeb, repoApi, plainDocs], name: 'multi-stack' })
    expect(wsRes.status).toBe(201)
    const { workspace: ws } = (await wsRes.json()) as { workspace: { id: string } }
    await owner.request('custom-agents', {
      method: 'POST',
      body: {
        requestId: crypto.randomUUID(),
        name: '评审助手',
        description: '多仓代码评审',
        harnessId: 'qwen',
        mode: 'agent',
        instructions: '你是评审助手',
        skills: [],
      },
    })

    const gitIn = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: 'pipe' })
    const linkedTree = async (repo: string) => {
      const paths = gitIn(repo, 'worktree', 'list', '--porcelain', '-z')
        .split('\0')
        .filter(line => line.startsWith('worktree '))
        .map(line => line.slice(9))
      expect(paths).toHaveLength(2)
      const tree = paths[1]!
      expect(await realpath(tree)).not.toBe(await realpath(repo))
      return tree
    }
    const startBundle = async (prompt: string) => {
      const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: { prompt, requestId: crypto.randomUUID(), mode: 'agent', harnessId: 'qwen', workspaceId: ws.id, worktree: true },
      })
      await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status, { timeout: 30_000 }).toBe('idle')
      return { sessionId, trees: await Promise.all([linkedTree(repoWeb), linkedTree(repoApi)]) }
    }
    const { trees } = await startBundle('hello multi repo')
    for (const tree of trees) {
      await writeFile(join(tree, 'only-here.txt'), 'worktree only\n', { flag: 'wx' })
      gitIn(tree, 'add', '--', 'only-here.txt')
    }
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    await enrollBrowser(page, host, { name: '多仓工作树', scopes: ['admin'] })
    const devices = await owner.json<{ devices: Array<{ id: string; name: string }> }>('devices')
    const id = devices.devices.find(item => item.name === '多仓工作树')!.id
    expect((await owner.confirmed(`devices/${id}`, { method: 'PATCH', body: { dataScope: 'all' } })).status).toBe(200)
    await page.reload()
    await connected(page)

    // 0. Open multi-repo FolderControl menu on the start screen and verify flush-left footer alignment across breakpoints & themes.
    const folderTrigger = page.getByRole('button', { name: /^文件夹：/u }).first()
    await folderTrigger.click()
    const folderMenu = page.getByRole('menu', { name: '文件夹', exact: true })
    await folderMenu.locator('.worktree-bundle-preview-name').first().waitFor({ timeout: 15_000 })
    const aligned = await folderMenu.evaluate(menu => {
      const checkSlot = Math.round(menu.querySelector('.ui-menu-item-lead')!.getBoundingClientRect().left)
      const repoLeft = Math.round(menu.querySelector('.worktree-bundle-preview-name')!.getBoundingClientRect().left)
      const otherStartLeft = Math.round(menu.querySelector('.ui-menu-footer-text')!.getBoundingClientRect().left)
      const noteLeft = Math.round(menu.querySelector('.model-note .ui-hint-label')!.getBoundingClientRect().left)
      return { checkSlot, repoLeft, otherStartLeft, noteLeft }
    })
    expect(aligned.otherStartLeft).toBe(aligned.repoLeft)
    expect(aligned.noteLeft).toBe(aligned.repoLeft)
    expect(aligned.repoLeft).toBe(aligned.checkSlot)
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme })
      await page.screenshot({ path: `${OUT}/folder-menu-multi--1440--${colorScheme}.png` })
    }
    await page.setViewportSize({ width: 768, height: 1024 })
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme })
      await page.screenshot({ path: `${OUT}/folder-menu-multi--768--${colorScheme}.png` })
    }
    await page.keyboard.press('Escape')
    await page.setViewportSize({ width: 390, height: 844 })
    await settleShell(page)
    if ((await page.locator('.workbench-home').filter({ visible: true }).count()) === 0) {
      await page.getByRole('button', { name: '新建会话', exact: true }).first().click()
    }
    await page
      .getByRole('button', { name: /^文件夹：/u })
      .first()
      .click()
    const folderSheet = page.getByRole('dialog', { name: '文件夹', exact: true })
    await folderSheet.locator('.worktree-bundle-preview-name').first().waitFor({ timeout: 15_000 })
    const sheetAligned = await folderSheet.evaluate(sheet => {
      const repoLeft = Math.round(sheet.querySelector('.worktree-bundle-preview-name')!.getBoundingClientRect().left)
      const otherStartLeft = Math.round(sheet.querySelector('.ui-menu-footer-text')!.getBoundingClientRect().left)
      const noteLeft = Math.round(sheet.querySelector('.model-note .ui-hint-label')!.getBoundingClientRect().left)
      return { repoLeft, otherStartLeft, noteLeft }
    })
    expect(sheetAligned.otherStartLeft).toBe(sheetAligned.repoLeft)
    expect(sheetAligned.noteLeft).toBe(sheetAligned.repoLeft)
    await noHorizontalOverflow(page)
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme })
      await page.screenshot({ path: `${OUT}/folder-menu-multi--390--${colorScheme}.png` })
    }
    await page.emulateMedia({ colorScheme: 'light' })
    await page.keyboard.press('Escape')
    await folderSheet.waitFor({ state: 'hidden' })
    await backToPhoneSessions(page)
    await page.setViewportSize({ width: 1440, height: 900 })

    // 1. Open multi-repo session, verify `2 仓` header pill, and check `.delivery-repo-bar` with both active Git repos!
    await page
      .getByRole('button', { name: /hello multi repo/u })
      .first()
      .click()
    await page.locator('.topbar-crumb-repos').getByText('2 仓').waitFor({ timeout: 15_000 })
    const panel = page.getByRole('group', { name: '工作台面板' }).getByRole('button', { name: '侧边面板' })
    if ((await panel.getAttribute('aria-pressed')) !== 'true') await panel.click()
    await openPanelTab(page, '交付')
    await page.locator('.delivery-repo-bar').waitFor({ timeout: 15_000 })
    expect(await page.locator('.delivery-repo-pill').count()).toBe(2)
    const tabs = page.locator('.delivery-repo-pill')
    const skip = page.getByRole('switch', { name: '跳过钩子' })
    const message = page.locator('.delivery-panel:visible').getByLabel('提交信息', { exact: true })
    const chooseRepo = async (index: number) => {
      await tabs.nth(index).click()
      await expect.poll(() => tabs.nth(index).getAttribute('aria-selected')).toBe('true')
      await message.waitFor()
    }
    await chooseRepo(0)
    await message.fill('只提交第一个仓库的改动')
    await skip.click()
    await expect.poll(() => skip.getAttribute('aria-checked')).toBe('true')
    await chooseRepo(1)
    expect(await skip.getAttribute('aria-checked')).toBe('false')
    expect(await message.inputValue()).toBe('')
    await message.fill('只提交第二个仓库的改动')
    await chooseRepo(0)
    expect(await message.inputValue()).toBe('只提交第一个仓库的改动')
    expect(await skip.getAttribute('aria-checked')).toBe('false')
    await page.screenshot({ path: `${OUT}/multi-delivery--1440--light.png` })
    await chooseRepo(1)
    expect(await message.inputValue()).toBe('只提交第二个仓库的改动')
    for (const tree of trees) {
      gitIn(tree, 'restore', '--staged', '--', 'only-here.txt')
      await rm(join(tree, 'only-here.txt'))
      expect(gitIn(tree, 'status', '--porcelain')).toBe('')
    }

    // 2. Open selective multi-repo release modal -> screenshot desktop light/dark + 390px phone -> partially release 1 repo!
    await page.getByRole('button', { name: '会话操作' }).first().click()
    await page.getByRole('menuitem', { name: '移除工作树…' }).click()
    const bundleDialog = page.getByRole('dialog', { name: /的工作树$/u })
    await bundleDialog.locator('.worktree-bundle-card').first().waitFor({ timeout: 15_000 })
    expect(await bundleDialog.locator('.worktree-bundle-card').count()).toBe(2)
    await noHorizontalOverflow(page)
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme })
      await page.screenshot({ path: `${OUT}/multi-release--1440--${colorScheme}.png` })
    }

    // Also inspect multi-repo release sheet at 390px phone viewport!
    await page.setViewportSize({ width: 390, height: 844 })
    await page.emulateMedia({ colorScheme: 'light' })
    await noHorizontalOverflow(page)
    await page.screenshot({ path: `${OUT}/multi-release--390--light.png` })

    // Back to 1440px, uncheck repo-api and partially release ONLY repo-web -> header updates to `1/2 仓`!
    await page.setViewportSize({ width: 1440, height: 900 })
    const apiCard = bundleDialog.locator('.worktree-bundle-card', { hasText: 'repo-api' })
    await apiCard.locator('input[type="checkbox"]').first().uncheck()
    await bundleDialog.getByRole('button', { name: /释放所选 1 个工作树/u }).click()
    await bundleDialog.waitFor({ state: 'detached' })
    await page.locator('.topbar-crumb-repos').getByText('1/2 仓').waitFor({ timeout: 15_000 })

    // 3. Open Delete Session dialog -> verify worktree status summary (including remaining repo name), manual selection,
    //    responsive tablet/phone layouts, and smooth deletion with ZERO mid-delete UI collapse ("二次删除跳变")!
    const delDialog = await openDelete(page)
    const summaryBar = delDialog.locator('.worktree-delete-summary')
    await summaryBar.waitFor({ timeout: 5_000 })
    expect(await summaryBar.textContent()).toContain('repo-api')
    await noHorizontalOverflow(page)
    await page.screenshot({ path: `${OUT}/delete-disposition--1440--light.png` })
    // Inspect expanded manual-selection mode visually and switch back to clean mode.
    await delDialog.getByRole('radio', { name: /自主选择释放项/u }).click()
    await delDialog.locator('.worktree-bundle-list').waitFor({ timeout: 5_000 })
    await noHorizontalOverflow(page)
    await page.screenshot({ path: `${OUT}/delete-selected--1440--light.png` })
    await delDialog.getByRole('radio', { name: /同时释放空白\/已合并工作树/u }).click()
    await page.emulateMedia({ colorScheme: 'dark' })
    await page.screenshot({ path: `${OUT}/delete-disposition--1440--dark.png` })
    // Check tablet (768px) and phone (390px) viewport layouts of DeleteSessionDialog too.
    await page.setViewportSize({ width: 768, height: 1024 })
    await page.emulateMedia({ colorScheme: 'light' })
    await noHorizontalOverflow(page)
    await page.screenshot({ path: `${OUT}/delete-disposition--768--light.png` })
    await page.setViewportSize({ width: 390, height: 844 })
    await noHorizontalOverflow(page)
    await page.screenshot({ path: `${OUT}/delete-disposition--390--light.png` })
    await page.setViewportSize({ width: 1440, height: 900 })

    // Observe the open dialog DOM while deleting: the worktree section must NEVER disappear before the dialog detaches,
    // and the primary button must NEVER flip back to bare "删除".
    await page.evaluate(() => {
      const w = window as unknown as { __deleteCollapse?: string }
      w.__deleteCollapse = ''
      const dlg = document.querySelector('[role="dialog"][aria-label="删除会话"]')
      if (!dlg) return
      const observer = new MutationObserver(() => {
        if (!document.body.contains(dlg)) {
          observer.disconnect()
          return
        }
        if (!dlg.querySelector('.worktree-choice-group')) {
          w.__deleteCollapse = 'choice-group-vanished'
        }
        const destroyBtn = dlg.querySelector('footer button:last-of-type')
        if (destroyBtn?.textContent?.trim() === '删除') {
          w.__deleteCollapse = 'button-reverted-to-delete'
        }
      })
      observer.observe(dlg, { childList: true, subtree: true, characterData: true })
    })
    await delDialog.getByRole('button', { name: '删除并清理', exact: true }).click()
    await delDialog.waitFor({ state: 'detached', timeout: 15_000 })
    expect(await page.evaluate(() => (window as unknown as { __deleteCollapse?: string }).__deleteCollapse)).toBe('')
    await page
      .getByText(/会话已删除，已释放 1 个工作树/u)
      .first()
      .waitFor({ timeout: 10_000 })
    // Confirm the specific worktree outcome toast is not overwritten by a delayed generic "会话已删除" SSE toast.
    await page.waitForTimeout(200)
    const toastText = await page
      .locator('.ui-toast')
      .first()
      .textContent()
      .catch(() => null)
    if (toastText !== null) expect(toastText).toMatch(/会话已删除，已释放 1 个工作树/u)
    // Both worktrees (repo-web released earlier + repo-api released on delete) are completely gone on disk.
    expect(existsSync(trees[0])).toBe(false)
    expect(existsSync(trees[1])).toBe(false)

    // Explicitly include an ignored-only repo alongside a clean one. Neither repo has changes to commit.
    const generated = await startBundle('核对构建产物')
    const [web, api] = generated.trees
    for (const folder of ['packages/web/node_modules', 'dist', 'test-results']) {
      await mkdir(join(web, folder), { recursive: true })
      await writeFile(join(web, folder, 'output.txt'), 'generated\n')
    }
    expect(gitIn(web, 'status', '--porcelain')).toBe('')
    await openSession(page, generated.sessionId)
    const preview = page.waitForResponse(response => response.url().endsWith('/outputs/cleanup/preview'))
    const disposition = await openDelete(page)
    const response = await preview
    expect(response.status(), (await response.json()).error).toBe(200)
    const summary = disposition.locator('.worktree-delete-summary')
    const text = await summary.innerText()
    expect(text).toContain('0 个未提交')
    expect(text).not.toContain('有未提交改动')
    for (const folder of ['node_modules', 'dist', 'test-results']) expect(text).toContain(folder)
    // Keep a real touch context separate from the mouse and keyboard context.
    const touch = await browser.newPage({
      viewport: { width: 768, height: 1024 },
      locale: 'zh-CN',
      isMobile: true,
      hasTouch: true,
      reducedMotion: 'reduce',
    })
    await enrollBrowser(touch, host, { name: '触屏工作树', scopes: ['admin'], dataScope: 'all' })
    await openSession(touch, generated.sessionId)
    const sheet = await openDelete(touch)
    await reviewIgnoredRelease(touch, sheet, 768, 1024)
    await reviewIgnoredRelease(touch, sheet, 390, 844)
    await reviewIgnoredRelease(touch, sheet, 320, 640)
    await sheet.getByRole('button', { name: '取消' }).tap()
    await sheet.waitFor({ state: 'detached' })
    await touch.close()
    expect(existsSync(web) && existsSync(api)).toBe(true)

    await reviewIgnoredRelease(page, disposition, 1440, 900)
    await releaseIgnored(disposition).press('Space')
    expect(await releaseIgnored(disposition).isChecked()).toBe(true)
    await disposition.getByRole('button', { name: '删除并清理', exact: true }).click()
    await disposition.waitFor({ state: 'detached' })
    expect(existsSync(web)).toBe(false)
    expect(existsSync(api)).toBe(false)

    // 4. Open Settings › 数据 -> verify Worktree auto-cleanup policy section!
    await page.emulateMedia({ colorScheme: 'light' })
    const settings = await openSettings(page)
    await openSection(settings, '数据')
    const gcHeading = settings.getByRole('heading', { name: '工作树自动回收' })
    await gcHeading.waitFor({ timeout: 15_000 })
    await gcHeading.scrollIntoViewIfNeeded()
    await page.screenshot({ path: `${OUT}/data-gc-settings--1440--light.png` })
    await closeSettings(settings)

    // 5. Switch to 我的 Agent -> open 新建聊天室 -> select multi-stack -> verify 2-card Workspace Isolation selector (default Shared)!
    await page.getByRole('radio', { name: 'Agent 与聊天室', exact: true }).first().click()
    await page.getByRole('button', { name: '新建聊天室' }).first().click()
    const roomDialog = page.getByRole('dialog', { name: '新建聊天室' })
    await roomDialog.waitFor({ timeout: 15_000 })
    await roomDialog.locator('select').first().selectOption(ws.id)
    await roomDialog.locator('.worktree-mode-cards').waitFor({ timeout: 15_000 })
    expect(await roomDialog.getByRole('radio', { name: /共享项目目录/u }).getAttribute('aria-checked')).toBe('true')
    await roomDialog.getByText('改代码时在 2 个仓库各建工作树', { exact: false }).waitFor()
    await page.screenshot({ path: `${OUT}/room-create-isolation--1440--light.png` })
    await page.emulateMedia({ colorScheme: 'dark' })
    await page.screenshot({ path: `${OUT}/room-create-isolation--1440--dark.png` })

    await context.close()
  } finally {
    await browser.close()
    await host.close()
    await rm(directory, { recursive: true, force: true })
  }
}, 180_000)

import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium } from '@playwright/test'
import { expect, it } from 'vitest'
import type { OutputsCleanupPreview } from '@latch-code/protocol'
import type { HarnessPlugin } from '@latch-code/sdk'
import { browserLaunchOptions, enrollBrowser } from './helpers/browser.ts'
import { MAC_HOST, startTestHost, type TestHost } from './helpers/host.ts'
import { noHorizontalOverflow, openSession, reachable, settleShell } from './helpers/layout.ts'

const OUT = 'test-results/generated-outputs'

async function startOutputsHost(writeOutputs: (workspace: string) => Promise<void>) {
  let workspace = ''
  const plugin: HarnessPlugin = {
    id: 'generated-outputs-fixture',
    name: 'Fixture',
    version: '1',
    description: '',
    activate(ctx) {
      ctx.registerProvider({
        id: 'writer',
        name: 'Fixture',
        model: 'fixture',
        async *stream() {
          await new Promise(resolve => setTimeout(resolve, 40))
          await writeOutputs(workspace)
          yield { type: 'text', text: '已完成代码修改并完成端到端截图验证。' }
          yield { type: 'finish', reason: 'stop' }
        },
      })
    },
  }

  const host = await startTestHost({ demo: false, plugins: [plugin] })
  workspace = host.workspaceRoot
  return host
}

async function prepareWorkspace(host: TestHost) {
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
      cwd: host.workspaceRoot,
      env: { PATH: process.env.PATH, HOME: host.root, GIT_CONFIG_NOSYSTEM: '1' },
      stdio: 'pipe',
    })
  git('init', '-q', '-b', 'main')
  await writeFile(join(host.workspaceRoot, '.gitignore'), '/test-results/\n')
  await mkdir(join(host.workspaceRoot, 'src'), { recursive: true })
  await writeFile(join(host.workspaceRoot, 'src', 'app.ts'), 'export const ready = false\n')
  git('add', '.')
  git('commit', '-q', '-m', 'init')
}

async function createSettledSession(host: TestHost) {
  const { sessionId } = await host.host.bridge.createTask({
    prompt: '验证修改并生成测试截图',
    requestId: randomUUID(),
    mode: 'agent',
    model: { providerId: 'writer', model: 'fixture' },
  })

  await expect
    .poll(
      async () => {
        const detail = await host.host.bridge.detail(sessionId)
        return detail.summary.status === 'idle' && detail.messages.some(m => (m.outputs?.length ?? 0) >= 3 && !m.outputsPending)
      },
      { timeout: 15_000 },
    )
    .toBe(true)
  return sessionId
}

it.skipIf(!MAC_HOST)(
  'separates gitignored outputs from code changes, opens the Generated panel from the turn card, and cleans up ignored files',
  async () => {
    let pngBytes: Buffer = Buffer.alloc(0)
    const host = await startOutputsHost(async workspace => {
      await mkdir(join(workspace, 'src'), { recursive: true })
      await mkdir(join(workspace, 'docs'), { recursive: true })
      await mkdir(join(workspace, 'test-results', 'reply-media'), { recursive: true })
      await writeFile(join(workspace, 'src', 'app.ts'), 'export const ready = true\n')
      await writeFile(join(workspace, 'docs', 'summary.html'), '<!doctype html><title>Summary</title><h1>Report</h1>\n')
      await writeFile(join(workspace, 'test-results', 'reply-media', 'desktop-1440.png'), pngBytes)
      await writeFile(join(workspace, 'test-results', 'reply-media', 'phone-390.png'), pngBytes)
    })
    const browser = await chromium.launch(browserLaunchOptions())
    try {
      await mkdir(OUT, { recursive: true })

      // Draw a valid crisp PNG via headless browser canvas so thumbnails render cleanly.
      const drawPage = await browser.newPage()
      const b64 = await drawPage.evaluate(() => {
        const canvas = document.createElement('canvas')
        canvas.width = 480
        canvas.height = 300
        const ctx = canvas.getContext('2d')!
        const g = ctx.createLinearGradient(0, 0, 480, 300)
        g.addColorStop(0, '#2c5ad6')
        g.addColorStop(1, '#182b66')
        ctx.fillStyle = g
        ctx.fillRect(0, 0, 480, 300)
        ctx.fillStyle = 'rgba(255,255,255,0.9)'
        ctx.beginPath()
        ctx.arc(160, 150, 64, 0, Math.PI * 2)
        ctx.fill()
        return canvas.toDataURL('image/png').split(',')[1]!
      })
      pngBytes = Buffer.from(b64, 'base64')
      await drawPage.close()

      await prepareWorkspace(host)
      const sessionId = await createSettledSession(host)

      // Check responsive rendering on phone (390 light) and tablet (768 dark) first before deleting files.
      for (const [width, theme] of [
        [390, 'light'],
        [768, 'dark'],
      ] as const) {
        const ctx = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: theme, locale: 'zh-CN' })
        const p = await ctx.newPage()
        try {
          await enrollBrowser(p, host, { name: `Outputs ${width} ${theme}`, scopes: ['admin'], dataScope: 'all' })
          await openSession(p, sessionId)
          await p.getByRole('region', { name: '这一轮改动的文件', exact: true }).getByText('改动了 2 个文件').waitFor()
          await p
            .getByRole('region', { name: '这一轮生成的文件', exact: true })
            .getByRole('button', { name: '查看与清理', exact: true })
            .click()
          const panel = p.getByRole('region', { name: '生成文件', exact: true })
          await panel.getByText('临时产物', { exact: true }).waitFor()
          await settleShell(p)
          expect(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
          await p.screenshot({ path: `${OUT}/panel-${width}-${theme}.png`, animations: 'disabled' })
        } finally {
          await ctx.close()
        }
      }

      // Desktop dark (1440 dark) and desktop light (1440 light) + grid toggle + full one-click cleanup flow.
      const darkCtx = await browser.newContext({ viewport: { width: 1440, height: 920 }, colorScheme: 'dark', locale: 'zh-CN' })
      const darkPage = await darkCtx.newPage()
      try {
        await enrollBrowser(darkPage, host, { name: 'Outputs 1440 dark', scopes: ['admin'], dataScope: 'all' })
        await openSession(darkPage, sessionId)
        await darkPage
          .getByRole('region', { name: '这一轮生成的文件', exact: true })
          .getByRole('button', { name: '查看与清理', exact: true })
          .click()
        const panel = darkPage.getByRole('region', { name: '生成文件', exact: true })
        await panel.getByText('desktop-1440.png', { exact: true }).waitFor()
        await panel.locator('.outputs-thumb-tile img').first().waitFor()
        await settleShell(darkPage)
        await darkPage.screenshot({ path: `${OUT}/panel-1440-dark.png`, animations: 'disabled' })
      } finally {
        await darkCtx.close()
      }

      const lightCtx = await browser.newContext({ viewport: { width: 1440, height: 920 }, colorScheme: 'light', locale: 'zh-CN' })
      const page = await lightCtx.newPage()
      try {
        await enrollBrowser(page, host, { name: 'Outputs 1440 light', scopes: ['admin'], dataScope: 'all' })
        await openSession(page, sessionId)

        // Turn changed-files card only counts the 2 unignored files (`src/app.ts` and `docs/summary.html`), NOT the 2 gitignored screenshots!
        const changedCard = page.getByRole('region', { name: '这一轮改动的文件', exact: true })
        await changedCard.getByText('改动了 2 个文件', { exact: true }).waitFor()
        const producedCard = page.getByRole('region', { name: '这一轮生成的文件', exact: true })
        await producedCard.getByText('生成了 3 个文件', { exact: true }).waitFor()
        await producedCard.getByText('含 2 个忽略文件', { exact: true }).waitFor()

        // Expanding and collapsing the inline file list keeps decoded thumbnails intact during the Collapse exit animation.
        const toggleFiles = producedCard.getByRole('button', { name: '显示文件', exact: true })
        await toggleFiles.click()
        const inlineThumbs = producedCard.locator('.file-output-thumbnail img')
        await expect
          .poll(() => inlineThumbs.evaluateAll(nodes => nodes.length === 2 && nodes.every(n => (n as HTMLImageElement).naturalWidth > 0)))
          .toBe(true)
        await toggleFiles.click()
        expect(
          await inlineThumbs.evaluateAll(nodes =>
            nodes.every(n => {
              const img = n as HTMLImageElement
              return img.hasAttribute('src') && img.hasAttribute('data-loaded') && img.complete && img.naturalWidth > 0
            }),
          ),
        ).toBe(true)

        await producedCard.getByRole('button', { name: '查看与清理', exact: true }).click()
        const panel = page.getByRole('region', { name: '生成文件', exact: true })
        await panel.getByText('临时产物', { exact: true }).waitFor()
        await panel.getByText('新建文件', { exact: true }).waitFor()
        await panel.locator('.outputs-thumb-tile img').first().waitFor()
        await settleShell(page)
        await page.screenshot({ path: `${OUT}/panel-1440-light.png`, animations: 'disabled' })

        // Verify contact-sheet grid view toggle renders cleanly, then return to list view.
        await panel.getByRole('button', { name: '缩略图网格', exact: true }).click()
        await panel.locator('.outputs-card-media img').first().waitFor()
        await settleShell(page)
        await page.screenshot({ path: `${OUT}/panel-grid-1440-light.png`, animations: 'disabled' })
        const thumbnail = panel
          .locator('.outputs-card-open')
          .filter({ has: page.locator('img') })
          .first()
        await thumbnail.click()
        const large = page.locator('dialog.picture-viewer')
        await expect
          .poll(() => large.locator('.picture-viewer-image').evaluate((node: HTMLImageElement) => node.naturalWidth))
          .toBeGreaterThan(0)
        await page.keyboard.press('Escape')
        await large.waitFor({ state: 'detached' })
        await expect.poll(() => thumbnail.evaluate(element => document.activeElement === element)).toBe(true)
        await panel.getByRole('button', { name: '列表视图', exact: true }).click()

        // Click one-click cleanup for temporary/ignored files.
        await panel.getByRole('button', { name: '清理临时文件 (2)', exact: true }).click()
        const dialog = page.getByRole('dialog', { name: '删除 2 个生成文件？', exact: true })
        await dialog.getByText('test-results/reply-media/desktop-1440.png', { exact: true }).waitFor()
        await page.screenshot({ path: `${OUT}/confirm-1440-light.png`, animations: 'disabled' })
        await dialog.getByRole('button', { name: '永久删除', exact: true }).click()

        // Wait for cleanup to finish: temporary section disappears while `docs/summary.html` remains intact!
        await expect.poll(() => existsSync(join(host.workspaceRoot, 'test-results')), { timeout: 10_000 }).toBe(false)
        expect(existsSync(join(host.workspaceRoot, 'docs', 'summary.html'))).toBe(true)
        expect(existsSync(join(host.workspaceRoot, 'src', 'app.ts'))).toBe(true)
        await expect.poll(() => panel.getByText('临时产物', { exact: true }).count()).toBe(0)
        await panel.getByText('summary.html', { exact: true }).waitFor()
      } finally {
        await lightCtx.close()
      }
    } finally {
      await host.close()
      await browser.close()
    }
  },
)

it.skipIf(!MAC_HOST).each([
  [390, true],
  [768, false],
  [1440, true],
] as const)('retains or clears temporary outputs as chosen in the delete session dialog at %s', async (width, clean) => {
  const removable = 'test-results/screenshots/approval-advisory--desktop-light.png'
  const edited = 'test-results/screenshots/approval-advisory--phone-dark.png'
  const report = 'docs/summary.html'
  const host = await startOutputsHost(async workspace => {
    await mkdir(join(workspace, 'test-results/screenshots'), { recursive: true })
    await mkdir(join(workspace, 'docs'), { recursive: true })
    await writeFile(join(workspace, removable), 'original screenshot')
    await writeFile(join(workspace, edited), 'original screenshot')
    await writeFile(join(workspace, report), '<h1>Project report</h1>')
  })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    await prepareWorkspace(host)
    const sessionId = await createSettledSession(host)
    const changeAfterPreview = width === 1440
    if (!changeAfterPreview) await writeFile(join(host.workspaceRoot, edited), 'edited since generation')
    const context = await browser.newContext({
      viewport: { width, height: width === 390 ? 844 : 900 },
      reducedMotion: 'reduce',
      locale: 'zh-CN',
    })
    const page = await context.newPage()
    await enrollBrowser(page, host, { name: '会话清理验收', scopes: ['admin'], dataScope: 'all' })
    await openSession(page, sessionId)
    await page.locator('.topbar .topbar-title-button').click()
    const taskURL = `/link/api/tasks/${sessionId}`
    const nextPreview = async () => {
      const res = await page.waitForResponse(res => res.url().endsWith(`${taskURL}/outputs/cleanup/preview`))
      expect(res.request().postDataJSON()).toEqual({ scope: 'temporary' })
      expect(res.ok()).toBe(true)
      return (await res.json()) as OutputsCleanupPreview
    }
    const nextDeletion = () => page.waitForResponse(res => res.request().method() === 'DELETE' && res.url().endsWith(taskURL))
    const [initial] = await Promise.all([
      nextPreview(),
      page.getByRole('menu').getByRole('menuitem', { name: '删除', exact: true }).click(),
    ])
    const dialog = page.getByRole('dialog', { name: '删除会话', exact: true })
    const choice = dialog.getByRole('checkbox', { name: /同时清理临时产物/u })
    const deleteSession = dialog.getByRole('button', { name: '删除', exact: true })
    const deleteAndClean = dialog.getByRole('button', { name: '删除并清理', exact: true })
    const changedNotice = dialog.getByText('临时产物已变化。请重新核对，如需清理请再次勾选。')
    let plan = initial
    if (changeAfterPreview) {
      expect(initial.remove).toBe(2)
      expect(await choice.isChecked()).toBe(false)
      await choice.check()
      await writeFile(join(host.workspaceRoot, edited), 'edited since generation')
      const [stale, refreshed] = await Promise.all([nextDeletion(), nextPreview(), deleteAndClean.click()])
      expect(stale.status()).toBe(409)
      await changedNotice.waitFor()
      expect((await host.host.bridge.listTasks()).some(task => task.id === sessionId)).toBe(true)
      plan = refreshed
    }
    expect(plan.remove).toBe(1)
    await dialog.getByRole('checkbox', { name: /同时清理临时产物.*1 个文件/u }).waitFor()
    expect(await choice.isChecked()).toBe(false)
    await deleteSession.waitFor()
    await dialog.getByText('保留 1 个已修改或无法校验的临时产物。').waitFor()
    if (clean) {
      await choice.check()
      if (changeAfterPreview) await changedNotice.waitFor({ state: 'hidden' })
      await dialog.getByText('查看文件路径', { exact: true }).click()
      await dialog.getByText(removable, { exact: true }).waitFor()
      expect(await dialog.getByText(edited, { exact: true }).count()).toBe(0)
      expect(await dialog.getByText(report, { exact: true }).count()).toBe(0)
      expect(await readFile(join(host.workspaceRoot, removable), 'utf8')).toBe('original screenshot')
    }
    const confirm = clean ? deleteAndClean : deleteSession
    await mkdir(OUT, { recursive: true })
    for (const theme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: theme })
      await settleShell(page)
      await noHorizontalOverflow(page, dialog)
      await reachable(confirm)
      await page.screenshot({ path: `${OUT}/delete-session-${width}-${theme}.png`, animations: 'disabled' })
    }
    const [deleted] = await Promise.all([nextDeletion(), confirm.click()])
    expect(deleted.ok()).toBe(true)
    if (clean)
      expect(deleted.request().postDataJSON()).toMatchObject({
        temporaryOutputs: { confirm: plan.planHash, requestId: expect.any(String) },
      })
    else expect(deleted.request().postData()).toBeNull()
    await dialog.waitFor({ state: 'detached' })
    expect((await host.host.bridge.listTasks()).some(task => task.id === sessionId)).toBe(false)
    expect(existsSync(join(host.workspaceRoot, removable))).toBe(!clean)
    expect(await readFile(join(host.workspaceRoot, edited), 'utf8')).toBe('edited since generation')
    expect(await readFile(join(host.workspaceRoot, report), 'utf8')).toBe('<h1>Project report</h1>')
  } finally {
    await browser.close()
    await host.close()
  }
})

it.skipIf(!MAC_HOST)('wraps long unbroken paths inside the generated-files cleanup confirmation dialog across viewports', async () => {
  const longPaths = [
    'test-results/native/android/.gradle/9.1.0/checksums/checksums.lock',
    'test-results/native/android/.gradle/9.1.0/checksums/md5-checksums.lock',
    'test-results/native/android/.gradle/9.1.0/checksums/sha1-checksums.lock',
    'test-results/native/android/.gradle/9.1.0/executionHistory/executionHistory.bin',
    'test-results/native/android/.gradle/9.1.0/executionHistory/executionHistory.lock',
    'test-results/native/android/.gradle/9.1.0/fileChanges/last-build.bin',
    'test-results/native/android/.gradle/9.1.0/fileHashes/fileHashes.bin',
    'test-results/native/android/.gradle/9.1.0/fileHashes/fileHashes.lock',
    'test-results/native/android/.gradle/9.1.0/fileHashes/resourceHashesCache.bin',
    'test-results/native/android/.gradle/9.1.0/dependencies-accessors/veryLongUnbrokenGeneratedHashSegment0123456789abcdef.bin',
    'test-results/native/android/.gradle/9.1.0/vcsMetadata/metadata.bin',
    'test-results/native/android/.gradle/9.1.0/gc.properties',
    'test-results/native/android/.gradle/9.1.0/extra/trailing.bin',
  ]
  const host = await startOutputsHost(async workspace => {
    for (const rel of longPaths) {
      const full = join(workspace, rel)
      await mkdir(join(full, '..'), { recursive: true })
      await writeFile(full, 'generated cache payload\n'.repeat(120))
    }
  })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    await prepareWorkspace(host)
    const sessionId = await createSettledSession(host)
    await mkdir(OUT, { recursive: true })
    for (const [width, height, theme] of [
      [1440, 900, 'light'],
      [1440, 900, 'dark'],
      [768, 900, 'light'],
      [390, 844, 'dark'],
    ] as const) {
      const context = await browser.newContext({
        viewport: { width, height },
        colorScheme: theme,
        reducedMotion: 'reduce',
        locale: 'zh-CN',
      })
      const page = await context.newPage()
      try {
        await enrollBrowser(page, host, { name: `Confirm ${width} ${theme}`, scopes: ['admin'], dataScope: 'all' })
        await openSession(page, sessionId)
        await page
          .getByRole('region', { name: '这一轮生成的文件', exact: true })
          .getByRole('button', { name: '查看与清理', exact: true })
          .click()
        const panel = page.getByRole('region', { name: '生成文件', exact: true })
        await panel.getByRole('button', { name: `清理临时文件 (${longPaths.length})`, exact: true }).click()
        const dialog = page.getByRole('dialog', { name: `删除 ${longPaths.length} 个生成文件？`, exact: true })
        await dialog.getByText(longPaths[0]!, { exact: true }).waitFor()
        await settleShell(page)
        await noHorizontalOverflow(page, dialog)
        const geometry = await dialog.evaluate(element => {
          const surface = element.querySelector<HTMLElement>('.ui-modal-surface, .ui-sheet-surface')!
          const body = element.querySelector<HTMLElement>('.ui-modal-body')!
          const message = element.querySelector<HTMLElement>('.ui-confirm-message')!
          const paths = element.querySelector<HTMLElement>('.outputs-confirm-paths')!
          const surfaceBox = surface.getBoundingClientRect()
          const bodyBox = body.getBoundingClientRect()
          const messageBox = message.getBoundingClientRect()
          const pathsBox = paths.getBoundingClientRect()
          return {
            bodyOverflow: body.scrollWidth - body.clientWidth,
            pathsOverflow: paths.scrollWidth - paths.clientWidth,
            messageRightGap: surfaceBox.right - messageBox.right,
            pathsRightGap: surfaceBox.right - pathsBox.right,
            pathsOutsideBody: pathsBox.right - bodyBox.right,
          }
        })
        expect(geometry.bodyOverflow).toBeLessThanOrEqual(1)
        expect(geometry.pathsOverflow).toBeLessThanOrEqual(1)
        expect(geometry.messageRightGap).toBeGreaterThanOrEqual(15)
        expect(geometry.pathsRightGap).toBeGreaterThanOrEqual(15)
        expect(geometry.pathsOutsideBody).toBeLessThanOrEqual(1)
        await reachable(dialog.getByRole('button', { name: '永久删除', exact: true }))
        await page.screenshot({ path: `${OUT}/confirm-long-paths-${width}-${theme}.png`, animations: 'disabled' })
        await dialog.getByRole('button', { name: '取消', exact: true }).click()
        await dialog.waitFor({ state: 'detached' })
      } finally {
        await context.close()
      }
    }
  } finally {
    await browser.close()
    await host.close()
  }
})

it.skipIf(!MAC_HOST)(
  'centers and insets the all-cleaned empty state in the generated-files panel across viewports and themes',
  async () => {
    const generated = Array.from({ length: 6 }, (_, index) => `test-results/check/shot-${index + 1}.txt`)
    const host = await startOutputsHost(async workspace => {
      for (const rel of generated) {
        const full = join(workspace, rel)
        await mkdir(join(full, '..'), { recursive: true })
        await writeFile(full, `capture ${rel}\n`)
      }
    })
    const browser = await chromium.launch(browserLaunchOptions())
    try {
      await prepareWorkspace(host)
      const sessionId = await createSettledSession(host)
      await mkdir(OUT, { recursive: true })

      // Clean all 6 files through the panel UI once so the session enters the all-cleaned state.
      const setupCtx = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        colorScheme: 'light',
        reducedMotion: 'reduce',
        locale: 'zh-CN',
      })
      try {
        const setupPage = await setupCtx.newPage()
        await enrollBrowser(setupPage, host, { name: 'Clean all setup', scopes: ['admin'], dataScope: 'all' })
        await openSession(setupPage, sessionId)
        await setupPage
          .getByRole('region', { name: '这一轮生成的文件', exact: true })
          .getByRole('button', { name: '查看与清理', exact: true })
          .click()
        const panel = setupPage.getByRole('region', { name: '生成文件', exact: true })
        await panel.getByRole('button', { name: '清理临时文件 (6)', exact: true }).click()
        const dialog = setupPage.getByRole('dialog', { name: '删除 6 个生成文件？', exact: true })
        await dialog.getByRole('button', { name: '永久删除', exact: true }).click()
        await dialog.waitFor({ state: 'detached' })
        await panel.getByText('生成的文件已全部清理', { exact: true }).waitFor()
      } finally {
        await setupCtx.close()
      }

      for (const [width, height, theme] of [
        [1440, 900, 'light'],
        [1440, 900, 'dark'],
        [768, 900, 'light'],
        [390, 844, 'dark'],
      ] as const) {
        const context = await browser.newContext({
          viewport: { width, height },
          colorScheme: theme,
          reducedMotion: 'reduce',
          locale: 'zh-CN',
        })
        const page = await context.newPage()
        try {
          await enrollBrowser(page, host, { name: `Empty ${width} ${theme}`, scopes: ['admin'], dataScope: 'all' })
          await openSession(page, sessionId)
          await page
            .getByRole('region', { name: '这一轮生成的文件', exact: true })
            .getByRole('button', { name: '查看与清理', exact: true })
            .click()
          const panel = page.getByRole('region', { name: '生成文件', exact: true })
          await panel.getByText('生成的文件已全部清理', { exact: true }).waitFor()
          await panel.getByText('这个会话曾生成 6 个文件，当前都已从目录中移除。', { exact: true }).waitFor()
          await settleShell(page)
          await noHorizontalOverflow(page, panel)
          const refresh = panel.getByRole('button', { name: '刷新生成文件', exact: true })
          await reachable(refresh)

          const geometry = await panel.evaluate(element => {
            const bar = element.querySelector<HTMLElement>('.outputs-bar')!
            const body = element.querySelector<HTMLElement>('.outputs-body')!
            const empty = element.querySelector<HTMLElement>('.outputs-body > .ui-empty')!
            const title = empty.querySelector<HTMLElement>('.ui-empty-title')!
            const description = empty.querySelector<HTMLElement>('.ui-empty-description')!
            const refreshButton = bar.querySelector<HTMLElement>('button[aria-label="刷新生成文件"]')!
            const barBox = bar.getBoundingClientRect()
            const bodyBox = body.getBoundingClientRect()
            const titleBox = title.getBoundingClientRect()
            const descBox = description.getBoundingClientRect()
            const refreshBox = refreshButton.getBoundingClientRect()
            return {
              bodyOverflow: body.scrollWidth - body.clientWidth,
              barOverflow: bar.scrollWidth - bar.clientWidth,
              titleLeftGap: titleBox.left - bodyBox.left,
              descLeftGap: descBox.left - bodyBox.left,
              descRightGap: bodyBox.right - descBox.right,
              topGap: titleBox.top - bodyBox.top,
              bottomGap: bodyBox.bottom - descBox.bottom,
              refreshRightClip: refreshBox.right - barBox.right,
            }
          })
          expect(geometry.bodyOverflow).toBeLessThanOrEqual(1)
          expect(geometry.barOverflow).toBeLessThanOrEqual(1)
          expect(geometry.titleLeftGap).toBeGreaterThanOrEqual(20)
          expect(geometry.descLeftGap).toBeGreaterThanOrEqual(20)
          expect(geometry.descRightGap).toBeGreaterThanOrEqual(20)
          expect(geometry.topGap).toBeGreaterThan(40)
          expect(geometry.bottomGap).toBeGreaterThan(40)
          expect(geometry.refreshRightClip).toBeLessThanOrEqual(0)
          await page.screenshot({ path: `${OUT}/all-cleaned-${width}-${theme}.png`, animations: 'disabled' })
        } finally {
          await context.close()
        }
      }
    } finally {
      await browser.close()
      await host.close()
    }
  },
)

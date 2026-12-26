import { chromium, type Browser, type Page } from '@playwright/test'
import { mkdir } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { HarnessPlugin, ModelMessage } from '@latch-code/sdk'
import { browserLaunchOptions, enrollBrowser } from './helpers/browser.ts'
import { MAC_HOST, startTestHost, type TestHost } from './helpers/host.ts'

const OUT = 'test-results/attachment-tiles'
const PDF_NAME = '报告-2026 年第三季度经营分析（最终版）.pdf'
/** A one-page PDF; only its type matters here, the agent reads it by its path. */
const pdf = Buffer.from(
  '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n',
)
const source = Buffer.from('export function total(values: number[]): number {\n  return values.reduce((sum, value) => sum + value, 0)\n}\n')
const markdown = Buffer.from(
  [
    '# 应用内更新调研',
    '',
    '围绕桌面端自动更新机制的对比记录：',
    '',
    '| 项目 | 渠道 | 自动下载 |',
    '| --- | --- | --- |',
    '| Orca | GitHub Releases | 默认关闭 |',
    '| T3 Code | Stable / Nightly | 默认开启 |',
    '',
    '```ts',
    'export const checkIntervalHours = 24',
    '```',
  ].join('\n'),
)

/** A picture and a short video drawn by the page itself, so the test needs no media files or encoder. */
async function media(page: Page): Promise<{ png: Buffer; webm: Buffer }> {
  const { png, webm } = await page.evaluate(async () => {
    const canvas = document.createElement('canvas')
    canvas.width = 640
    canvas.height = 400
    const ctx = canvas.getContext('2d')!
    const paint = (shift: number) => {
      const gradient = ctx.createLinearGradient(0, 0, 640, 400)
      gradient.addColorStop(0, `hsl(${210 + shift} 70% 62%)`)
      gradient.addColorStop(1, `hsl(${250 + shift} 60% 32%)`)
      ctx.fillStyle = gradient
      ctx.fillRect(0, 0, 640, 400)
      ctx.fillStyle = 'rgba(255,255,255,0.85)'
      ctx.beginPath()
      ctx.arc(200 + shift * 4, 210, 80, 0, Math.PI * 2)
      ctx.fill()
    }
    paint(0)
    const png = canvas.toDataURL('image/png').split(',')[1]!
    const recorder = new MediaRecorder(canvas.captureStream(30), { mimeType: 'video/webm' })
    const parts: Blob[] = []
    recorder.ondataavailable = event => parts.push(event.data)
    const stopped = new Promise(resolve => (recorder.onstop = resolve))
    recorder.start()
    for (let frame = 0; frame < 45; frame++) {
      paint(frame)
      await new Promise(resolve => setTimeout(resolve, 33))
    }
    recorder.stop()
    await stopped
    const bytes = new Uint8Array(await new Blob(parts, { type: 'video/webm' }).arrayBuffer())
    let binary = ''
    for (const byte of bytes) binary += String.fromCharCode(byte)
    return { png, webm: btoa(binary) }
  })
  return { png: Buffer.from(png, 'base64'), webm: Buffer.from(webm, 'base64') }
}

describe('attachment tiles', () => {
  let host: TestHost, browser: Browser
  const seen: ModelMessage[][] = []
  beforeAll(async () => {
    const plugin: HarnessPlugin = {
      id: 'tiles',
      name: '附件',
      version: '1.0.0',
      description: '测试',
      activate(context) {
        context.registerProvider({
          id: 'vision',
          name: 'Fixture vision',
          model: 'fixture',
          modelCapabilities: { fixture: { vision: true } },
          async *stream(input) {
            seen.push(structuredClone(input.messages))
            yield { type: 'text', text: '已收到附件。' }
            yield { type: 'finish', reason: 'stop' }
          },
        })
      },
    }
    host = await startTestHost({ demo: false, plugins: [plugin] })
    browser = await chromium.launch(browserLaunchOptions())
    await mkdir(OUT, { recursive: true })
  })
  afterAll(async () => {
    await browser?.close()
    await host?.close()
  })

  it('draws an image, a video, a PDF and a source file as tiles in the draft and the message, and hands each to the agent', async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 960 }, locale: 'zh-CN' })
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    try {
      const contentRequests: string[] = []
      page.on('request', request => {
        const pathname = new URL(request.url()).pathname
        if (pathname.includes('/attachments/') && pathname.endsWith('/content'))
          contentRequests.push(`${request.resourceType()} ${request.headers().range ?? 'whole'}`)
      })
      await enrollBrowser(page, host, { name: '附件样式', scopes: ['admin'] })
      const home = page.locator('.workbench-home')
      await home.getByRole('textbox', { name: '新会话消息', exact: true }).waitFor()
      const { png, webm } = await media(page)
      await home.getByLabel('选择附件', { exact: true }).setInputFiles([
        { name: '首页截图.png', mimeType: 'image/png', buffer: png },
        { name: 'screen-recording.webm', mimeType: 'video/webm', buffer: webm },
        { name: PDF_NAME, mimeType: 'application/pdf', buffer: pdf },
        { name: 'total.ts', mimeType: 'video/mp2t', buffer: source },
      ])
      const drafts = home.getByLabel('消息附件', { exact: true })
      await expect
        .poll(async () => {
          const states = await drafts
            .locator('.attachment-draft')
            .evaluateAll(nodes => nodes.map(node => `${node.getAttribute('data-state')} ${node.textContent}`))
          return states.filter(state => state.startsWith('ready')).length === 4 ? 4 : states.join(' | ')
        })
        .toBe(4)
      // The media itself: the picture, and the video's first frame with its play mark and length.
      await expect
        .poll(() => drafts.locator('[data-type="image"] img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0))
        .toBe(true)
      await expect.poll(() => drafts.locator('video').evaluate((video: HTMLVideoElement) => video.readyState >= 2)).toBe(true)
      await drafts.locator('[data-type="video"] .attachment-tile-duration').waitFor()
      await drafts.locator('[data-type="video"] .attachment-tile-play').waitFor()
      expect(await drafts.locator('[data-type="pdf"] .attachment-tile-ext').innerText()).toBe('PDF')
      expect(await drafts.locator('[data-type="code"] .attachment-tile-ext').innerText()).toBe('TS')
      // Nothing is refused and nothing red is said; what goes by its path says so only on hover.
      expect(await page.locator('.attachment-draft[data-state="refused"], .attachment-draft[data-state="failed"]').count()).toBe(0)
      expect(await drafts.locator('.attachment-draft[data-delivery="path"]').count()).toBe(2)
      expect(await drafts.locator('[data-type="pdf"]').getAttribute('title')).toContain('以文件交给 Agent')
      expect(await drafts.locator('[data-type="image"]').getAttribute('title')).not.toContain('以文件交给 Agent')
      // The long CJK name is cut in its middle: its end stays.
      expect(await drafts.locator('[data-type="pdf"] .attachment-tile-tail').innerText()).toBe('版）.pdf')
      for (const width of [390, 820, 1440]) {
        await page.setViewportSize({ width, height: 960 })
        for (const theme of ['light', 'dark'] as const) {
          await page.emulateMedia({ colorScheme: theme })
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
          await expect
            .poll(() =>
              drafts
                .locator('.attachment-draft')
                .first()
                .evaluate(node => node.getBoundingClientRect().width),
            )
            .toBe(64)
          await page
            .locator('.composer')
            .filter({ visible: true })
            .first()
            .screenshot({ path: `${OUT}/draft-${width}-${theme}.png`, animations: 'disabled' })
        }
      }
      await page.setViewportSize({ width: 1440, height: 960 })
      // The × shows only while its tile is hovered or holds the focus.
      const image = drafts.locator('.attachment-draft[data-kind="image"]').first()
      const remove = image.locator('.attachment-remove')
      const opacity = () => remove.evaluate(node => getComputedStyle(node).opacity)
      await page.mouse.move(0, 0)
      await expect.poll(opacity).toBe('0')
      for (const theme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: theme })
        await image.locator('.attachment-tile').hover()
        await expect.poll(opacity).toBe('1')
        await page
          .locator('.composer')
          .filter({ visible: true })
          .first()
          .screenshot({ path: `${OUT}/draft-hover-1440-${theme}.png`, animations: 'disabled' })
      }
      await page.mouse.move(0, 0)
      await remove.focus()
      await expect.poll(opacity).toBe('1')
      await remove.blur()
      await page.emulateMedia({ colorScheme: 'light' })
      // The video plays frameless over the dimmed window, matching PictureViewer.
      await drafts.getByRole('button', { name: 'screen-recording.webm', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: 'screen-recording.webm', exact: true })
      await expect.poll(() => dialog.locator('video').evaluate((video: HTMLVideoElement) => video.readyState >= 2)).toBe(true)
      expect(await dialog.locator('.ui-modal-surface').evaluate(node => getComputedStyle(node).backgroundColor)).toBe('rgba(0, 0, 0, 0)')
      expect(await dialog.locator('.ui-modal-header').count()).toBe(0)
      await page.screenshot({ path: `${OUT}/draft-video-1440-light.png`, animations: 'disabled' })
      await page.emulateMedia({ colorScheme: 'dark' })
      await page.screenshot({ path: `${OUT}/draft-video-1440-dark.png`, animations: 'disabled' })
      await page.emulateMedia({ colorScheme: 'light' })
      await dialog.getByRole('button', { name: '关闭', exact: true }).click()

      // Code opens on the same frameless stage with syntax highlighting, and clicking beside the sheet closes it.
      await drafts.getByRole('button', { name: 'total.ts', exact: true }).click()
      const codeDialog = page.getByRole('dialog', { name: 'total.ts', exact: true })
      await codeDialog.locator('.attachment-preview-code .syn-keyword').first().waitFor()
      expect(await codeDialog.locator('.ui-modal-surface').evaluate(node => getComputedStyle(node).backgroundColor)).toBe(
        'rgba(0, 0, 0, 0)',
      )
      expect(await codeDialog.locator('.ui-modal-header').count()).toBe(0)
      await page.screenshot({ path: `${OUT}/draft-code-1440-light.png`, animations: 'disabled' })
      await page.mouse.click(24, 24)
      await expect.poll(() => codeDialog.count()).toBe(0)

      // Markdown renders headings, GFM tables and highlighted code on the frameless stage, with a source toggle in the top-right pill.
      await home.getByLabel('选择附件', { exact: true }).setInputFiles({
        name: 'update-notes.md',
        mimeType: 'text/markdown',
        buffer: markdown,
      })
      await expect.poll(() => drafts.locator('.attachment-draft[data-state="ready"]').count()).toBe(5)
      await drafts.getByRole('button', { name: 'update-notes.md', exact: true }).click()
      const mdDialog = page.getByRole('dialog', { name: 'update-notes.md', exact: true })
      await mdDialog.getByRole('heading', { name: '应用内更新调研', exact: true }).waitFor()
      expect(await mdDialog.locator('table tbody tr').count()).toBe(2)
      expect(await mdDialog.locator('.ui-modal-surface').evaluate(node => getComputedStyle(node).backgroundColor)).toBe('rgba(0, 0, 0, 0)')
      expect(await mdDialog.locator('.ui-modal-header').count()).toBe(0)
      for (const width of [390, 820, 1440]) {
        await page.setViewportSize({ width, height: 960 })
        for (const theme of ['light', 'dark'] as const) {
          await page.emulateMedia({ colorScheme: theme })
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
          await page.screenshot({ path: `${OUT}/draft-markdown-${width}-${theme}.png`, animations: 'disabled' })
        }
      }
      await page.setViewportSize({ width: 1440, height: 960 })
      await page.emulateMedia({ colorScheme: 'light' })
      const sourceToggle = mdDialog.getByRole('button', { name: '源码', exact: true })
      await sourceToggle.click()
      expect(await sourceToggle.getAttribute('aria-pressed')).toBe('true')
      await mdDialog.locator('.attachment-preview-code').getByText('# 应用内更新调研').waitFor()
      await page.screenshot({ path: `${OUT}/draft-markdown-source-1440-light.png`, animations: 'disabled' })
      await mdDialog.getByRole('button', { name: '关闭', exact: true }).click()
      await drafts.getByRole('button', { name: '移除附件 update-notes.md', exact: true }).click()
      await expect.poll(() => drafts.locator('.attachment-draft').count()).toBe(4)

      await home.getByRole('textbox', { name: '新会话消息', exact: true }).fill('看看这些附件')
      await home.getByRole('button', { name: '发送', exact: true }).click()
      await page.getByText('已收到附件。', { exact: true }).waitFor()
      // What the model got: the picture and the source text natively, the video and the PDF by their paths.
      const user = seen.at(-1)!.find(message => message.role === 'user')!
      expect(user.attachments?.map(item => item.type)).toEqual(['image', 'text'])
      expect(user.content).toMatch(/- screen-recording\.webm（video\/webm，\d+ KB）：\/.+\/screen-recording\.webm/u)
      expect(user.content).toContain(`- ${PDF_NAME}（application/pdf，`)
      const message = page.locator('.message-user')
      await expect
        .poll(() =>
          message
            .locator('.message-attachments [data-type="image"] img')
            .evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0),
        )
        .toBe(true)
      await expect
        .poll(() => message.locator('.message-attachments video').evaluate((video: HTMLVideoElement) => video.readyState >= 2))
        .toBe(true)
      expect(await message.locator('.message-attachment').count()).toBe(4)
      for (const width of [390, 820, 1440]) {
        await page.setViewportSize({ width, height: 960 })
        for (const theme of ['light', 'dark'] as const) {
          await page.emulateMedia({ colorScheme: theme })
          await page.waitForTimeout(300)
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
          await page.screenshot({ path: `${OUT}/message-${width}-${theme}.png`, animations: 'disabled' })
        }
      }
      // One request per drawn picture and video: a video tile reads its metadata and first frame in one range request.
      expect(contentRequests.filter(request => request.startsWith('media'))).toHaveLength(1)
      // Only a Mac Host makes thumbnails: elsewhere the tile's request for one is refused and it reads the picture itself.
      expect(contentRequests.filter(request => request.startsWith('image'))).toHaveLength(MAC_HOST ? 1 : 2)
      // After a reload the sent message still draws its media.
      await page.setViewportSize({ width: 1440, height: 960 })
      await page.emulateMedia({ colorScheme: 'light' })
      await page.reload()
      await expect
        .poll(() =>
          page
            .locator('.message-user .message-attachments [data-type="image"] img')
            .evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0),
        )
        .toBe(true)
      // A sent picture is looked at large over the page, not in the file pane.
      await page.locator('.message-user .message-attachment[data-type="image"]').getByRole('button').first().click()
      const large = page.locator('dialog.picture-viewer')
      const shownImage = large.locator('img.picture-viewer-image')
      await expect.poll(() => shownImage.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true)
      const [natural, shown] = await Promise.all([
        shownImage.evaluate((img: HTMLImageElement) => [img.naturalWidth, img.naturalHeight] as const),
        shownImage.boundingBox(),
      ])
      // Larger than its tile, never past its own size, whole in the window; no panel round it, its surface is clear.
      expect(shown!.width).toBeGreaterThan(104)
      expect(shown!.width).toBeLessThanOrEqual(natural[0] + 0.5)
      expect(shown!.y + shown!.height).toBeLessThanOrEqual(960.5)
      expect(Math.abs(shown!.width / shown!.height - natural[0] / natural[1])).toBeLessThan(0.02)
      expect(await large.locator('.ui-modal-surface').evaluate(node => getComputedStyle(node).backgroundColor)).toBe('rgba(0, 0, 0, 0)')
      expect(await large.getAttribute('aria-label')).toBe('首页截图.png')
      expect(await page.getByRole('region', { name: '文件预览', exact: true }).count()).toBe(0)
      await page.screenshot({ path: `${OUT}/large-image-1440-light.png`, animations: 'disabled' })
      await large.getByRole('button', { name: '关闭', exact: true }).click()
      await expect.poll(() => large.count()).toBe(0)
      // A sent video plays here too. Only the explicit file action changes panes.
      const tile = page.locator('.message-user').getByRole('button', { name: /^screen-recording\.webm / })
      const preview = page.getByRole('region', { name: '文件预览', exact: true })
      for (const width of [390, 820, 1440]) {
        await page.setViewportSize({ width, height: 960 })
        await tile.click()
        const player = dialog.locator('video')
        await expect.poll(() => player.evaluate((node: HTMLVideoElement) => node.controls && node.readyState >= 2)).toBe(true)
        expect(await preview.count()).toBe(0)
        for (const theme of ['light', 'dark'] as const) {
          await page.emulateMedia({ colorScheme: theme })
          const box = (await player.boundingBox())!
          expect(box.x).toBeGreaterThanOrEqual(0)
          expect(box.x + box.width).toBeLessThanOrEqual(width + 0.5)
          await page.screenshot({ path: `${OUT}/sent-video-${width}-${theme}.png`, animations: 'disabled' })
        }
        await page.keyboard.press('Escape')
        await dialog.waitFor({ state: 'detached' })
        await expect.poll(() => tile.evaluate(el => el === document.activeElement)).toBe(true)
      }
      await page.emulateMedia({ colorScheme: 'light' })
      await tile.click()
      await dialog.getByRole('button', { name: '在文件中打开', exact: true }).click()
      await dialog.waitFor({ state: 'detached' })
      await preview.waitFor()
      await page.screenshot({ path: `${OUT}/preview-video-1440-light.png`, animations: 'disabled' })
    } finally {
      await context.close()
    }
  })
  for (const [width, theme] of [
    [390, 'dark'],
    [1440, 'light'],
  ] as const)
    it(`shows progress and a failure on the tile at ${width}/${theme}`, async () => {
      const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: theme, locale: 'zh-CN' })
      const page = await context.newPage()
      page.setDefaultTimeout(15_000)
      try {
        await enrollBrowser(page, host, { name: `附件状态 ${width}`, scopes: ['admin'] })
        const home = page.locator('.workbench-home')
        if (!(await home.isVisible()))
          await page.getByRole('button', { name: '新建会话', exact: true }).filter({ visible: true }).first().click()
        await home.getByRole('textbox', { name: '新会话消息', exact: true }).waitFor()
        const { png } = await media(page)
        let release!: () => void
        const held = new Promise<void>(resolve => (release = resolve))
        await page.route('**/link/api/attachments', async route => {
          const name = JSON.parse(Buffer.from(route.request().headers()['x-latch-attachment']!, 'base64url').toString()).name as string
          if (name === 'slow.png') {
            await held
            await route.continue()
          } else if (name === 'huge.mov')
            await route.fulfill({ status: 413, json: { error: 'attachment-too-large', message: '每个文件最多 50 MB。' } })
          else await route.continue()
        })
        await home.getByLabel('选择附件', { exact: true }).setInputFiles([
          { name: 'slow.png', mimeType: 'image/png', buffer: png },
          { name: 'huge.mov', mimeType: 'video/quicktime', buffer: Buffer.alloc(2048, 1) },
        ])
        const drafts = home.getByLabel('消息附件', { exact: true })
        await drafts.locator('.attachment-draft[data-state="refused"]').getByText('每个文件最多 50 MB。').waitFor()
        await drafts.locator('.attachment-draft[data-state="uploading"] .attachment-tile-progress').waitFor()
        await page.waitForTimeout(300)
        await page
          .locator('.composer')
          .filter({ visible: true })
          .first()
          .screenshot({ path: `${OUT}/states-${width}-${theme}.png`, animations: 'disabled' })
        release()
        await drafts.locator('.attachment-draft[data-state="ready"]').waitFor()
      } finally {
        await context.close()
      }
    })
})

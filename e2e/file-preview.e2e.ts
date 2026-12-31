import { chromium, type Browser } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { mkdir, rmdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { strToU8, zipSync } from 'fflate'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { HarnessPlugin } from '@latch-code/sdk'
import { browserLaunchOptions, enrollBrowser } from './helpers/browser.ts'
import { openSession, closeActiveFile, noHorizontalOverflow, openFileFind, openPanelTab } from './helpers/layout.ts'
import { MAC_HOST, startTestHost, type TestHost } from './helpers/host.ts'
import { visualContext, VISUAL_VIEWPORTS } from './helpers/visual.ts'

const TECHNICAL_REPLY = [
  '### 接入与协议层',
  '服务从 [main.go](main.go) 启动，[router.go](router.go) 负责注册路由。[idl](idl) 保存协议定义，请求和响应的例子见 [API.md](docs/API.md)。',
  '',
  '- **请求入口**：`POST /chat` 接收消息，[router.go](router.go) 把请求交给 `HandleChat`。',
  '- **流式返回**：处理器通过 `SSE` 逐段发送结果。客户端按 `event_id` 记录位置，重连后继续接收。',
  '',
  '事件格式和浏览器的重连规则见 [SSE 协议说明](https://example.invalid/events)。',
].join('\n')

describe('authenticated file column', () => {
  let host: TestHost, browser: Browser, sessionId: string
  beforeAll(async () => {
    const plugin: HarnessPlugin = {
      id: 'file-preview-fixture',
      name: '文件预览测试',
      version: '1.0.0',
      description: '本地测试模型',
      activate(context) {
        context.registerProvider({
          id: 'files',
          name: 'Files',
          model: 'fixture',
          async *stream({ messages }) {
            if (messages.some(message => message.role === 'user' && message.content === '项目目录在哪里')) {
              yield { type: 'text', text: `主目录 [latch](<${host.workspaceRoot}>) 的构建配置见 [Makefile](Makefile)。` }
              yield { type: 'finish', reason: 'stop' }
              return
            }
            if (messages.some(message => message.role === 'user' && message.content === '梳理请求入口')) {
              yield {
                type: 'reasoning',
                text: '先读 [main.go](main.go)，再核对 `HandleChat` 和[协议说明](https://example.invalid/events)。',
              }
              yield { type: 'text', text: TECHNICAL_REPLY }
              yield { type: 'finish', reason: 'stop' }
              return
            }
            yield {
              type: 'text',
              text: '文件：[report.txt](report.txt)、[letter.docx](letter.docx)、[table.csv](table.csv)、[.env](.env)、[picture.svg](picture.svg)、[tone.wav](tone.wav)、[guide.md](docs/guide.md)、[pixel.png](pixel.png)。',
            }
            yield { type: 'finish', reason: 'stop' }
          },
        })
      },
    }
    host = await startTestHost({ demo: false, plugins: [plugin] })
    await writeFile(join(host.workspaceRoot, 'report.txt'), 'first line\nsecond line\nthird line')
    await mkdir(join(host.workspaceRoot, 'docs'))
    await writeFile(
      join(host.workspaceRoot, 'pixel.png'),
      Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aP1kAAAAASUVORK5CYII=', 'base64'),
    )
    await writeFile(
      join(host.workspaceRoot, 'docs/guide.md'),
      '# Project guide\n\nEuler: $e^{i\\pi}+1=0$.\n\n![Local plot](../pixel.png)\n\n![Private](../.env)\n\n![External](https://example.invalid/beacon.png)\n\n[Read report](../report.txt)\n\n```mermaid\nflowchart LR\n  A[Input] --> B[Output]\n```\n\n```typescript\nconst answer = 42\n```',
    )
    await writeFile(
      join(host.workspaceRoot, 'picture.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><script>parent.PREVIEW_SCRIPT_RAN=true</script><rect width="40" height="20" fill="gray"/></svg>',
    )
    const audio = Buffer.alloc(44 + 16000)
    audio.write('RIFF', 0)
    audio.writeUInt32LE(audio.length - 8, 4)
    audio.write('WAVEfmt ', 8)
    audio.writeUInt32LE(16, 16)
    audio.writeUInt16LE(1, 20)
    audio.writeUInt16LE(1, 22)
    audio.writeUInt32LE(8000, 24)
    audio.writeUInt32LE(16000, 28)
    audio.writeUInt16LE(2, 32)
    audio.writeUInt16LE(16, 34)
    audio.write('data', 36)
    audio.writeUInt32LE(16000, 40)
    await writeFile(join(host.workspaceRoot, 'tone.wav'), audio)
    await writeFile(join(host.workspaceRoot, '.env'), 'MODEL_API_KEY=fixture-value-only')
    await writeFile(join(host.workspaceRoot, 'table.csv'), 'name,value\nhello,=1+1\n')
    await writeFile(
      join(host.workspaceRoot, 'letter.docx'),
      zipSync({
        '[Content_Types].xml': strToU8(
          '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
        ),
        '_rels/.rels': strToU8(
          '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="doc" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
        ),
        'word/document.xml': strToU8(
          '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Document in isolated frame</w:t></w:r></w:p><w:sectPr/></w:body></w:document>',
        ),
      }),
    )
    ;({ sessionId } = await host.host.bridge.createTask({
      prompt: '列出测试文件',
      requestId: randomUUID(),
      mode: 'chat',
      model: { providerId: 'files', model: 'fixture' },
    }))
    for (let attempts = 0; (await host.host.bridge.detail(sessionId)).summary.status !== 'idle'; attempts++) {
      if (attempts > 100) throw new Error('The file preview fixture did not settle')
      await new Promise(done => setTimeout(done, 50))
    }
    browser = await chromium.launch(browserLaunchOptions())
  })
  afterAll(async () => {
    await browser?.close()
    await host?.close()
  })
  it.skipIf(!MAC_HOST)('keeps files, code and links distinct in a technical reply at three widths in both themes', async () => {
    await mkdir(join(host.workspaceRoot, 'idl'), { recursive: true })
    await writeFile(join(host.workspaceRoot, 'main.go'), 'package main\nfunc main() {}')
    await writeFile(join(host.workspaceRoot, 'router.go'), 'package main\nfunc HandleChat() {}')
    await writeFile(
      join(host.workspaceRoot, 'docs/API.md'),
      '## 请求示例\n\n路由注册[见 `router.go`](../router.go)，另见 [`main.go` 的协议示例](https://example.invalid/events)。',
    )
    const { sessionId: technicalId } = await host.host.bridge.createTask({
      prompt: '梳理请求入口',
      requestId: randomUUID(),
      mode: 'chat',
      model: { providerId: 'files', model: 'fixture' },
    })
    await mkdir('test-results/file-chips', { recursive: true })
    for (const viewport of VISUAL_VIEWPORTS) {
      for (const theme of ['light', 'dark'] as const) {
        const context = await visualContext(browser, viewport)
        try {
          const page = await context.newPage()
          await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
          await enrollBrowser(page, host, { name: '技术回复', scopes: ['admin'] })
          await openSession(page, technicalId)
          const reply = page.locator('.message-content').filter({ hasText: '接入与协议层' })
          const file = reply.getByRole('button', { name: '预览文件：main.go', exact: true })
          await file.waitFor()
          expect(await reply.getByRole('button', { name: '预览文件：router.go', exact: true }).count()).toBe(2)
          const folder = reply.getByRole('button', { name: '打开文件夹：idl', exact: true })
          await folder.locator('.latch-glyph-folder').waitFor()
          expect(await reply.locator('code').allTextContents()).toEqual(['POST /chat', 'HandleChat', 'SSE', 'event_id'])
          expect(await reply.locator('code :is(a,button), :is(a,button) code, code[tabindex]').count()).toBe(0)
          const external = reply.getByRole('link', { name: 'SSE 协议说明', exact: true })
          expect(await external.getAttribute('target')).toBe('_blank')
          expect(await external.getAttribute('rel')).toContain('noopener')
          expect(await reply.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
          await page.mouse.move(0, 0)
          const fills = (selector: string) =>
            reply.locator(selector).evaluateAll(nodes => [...new Set(nodes.map(node => getComputedStyle(node).backgroundColor))])
          const codeFill = await reply.evaluate(node => {
            const swatch = document.createElement('span').style
            swatch.backgroundColor = getComputedStyle(node).getPropertyValue('--content-code-tint')
            return swatch.backgroundColor
          })
          expect(codeFill).not.toBe('rgba(0, 0, 0, 0)')
          expect(await fills('code')).toEqual([codeFill])
          expect(await fills('[data-file-chip]')).toEqual(['rgba(0, 0, 0, 0)'])
          const ink = await folder.evaluate(button => {
            const label = button.querySelector<HTMLElement>('.file-chip-text')!
            const font = getComputedStyle(label)
            const canvas = document.createElement('canvas').getContext('2d')!
            canvas.font = `${font.fontWeight} ${font.fontSize} ${font.fontFamily}`
            const { actualBoundingBoxAscent: ascent, actualBoundingBoxDescent: descent } = canvas.measureText(label.textContent!)
            // An empty inline-block ends at the text baseline, including when touch adds a dotted underline.
            const marker = document.createElement('span')
            marker.style.display = 'inline-block'
            label.append(marker)
            const textCenter = marker.getBoundingClientRect().bottom + (descent - ascent) / 2
            marker.remove()
            const path = button.querySelector<SVGPathElement>('.latch-glyph-folder path')!
            const bounds = path.getBoundingClientRect()
            const stroke = parseFloat(getComputedStyle(path).strokeWidth) * path.getScreenCTM()!.d
            return { centerOffset: bounds.top + bounds.height / 2 - textCenter, heightRatio: (bounds.height + stroke) / (ascent + descent) }
          })
          expect(Math.abs(ink.centerOffset)).toBeLessThanOrEqual(1)
          expect(ink.heightRatio).toBeGreaterThanOrEqual(0.9)
          expect(ink.heightRatio).toBeLessThanOrEqual(1.2)
          expect(await external.evaluate(node => getComputedStyle(node).textDecorationLine)).toContain('underline')
          if (viewport.touch)
            expect(await file.locator('.file-chip-text').evaluate(node => getComputedStyle(node).textDecorationLine)).toContain('underline')
          await reply.screenshot({ path: `test-results/file-chips/prose-${viewport.name}-${theme}.png`, animations: 'disabled' })
          await file.dispatchEvent('contextmenu', { bubbles: true, cancelable: true })
          await page.locator('.ui-menu-item', { hasText: '临时查看' }).filter({ visible: true }).click()
          const peek = page.getByRole('dialog', { name: '临时查看' })
          await peek.getByText('func main() {}', { exact: true }).waitFor()
          const openInPanel = peek.getByRole('button', { name: '在文件面板中打开', exact: true })
          await peek.getByText('只读', { exact: true }).waitFor()
          await openInPanel.locator('svg').waitFor()
          expect(await openInPanel.innerText()).toBe(viewport.name === 'phone' ? '' : '在文件面板中打开')
          if (viewport.touch) {
            const box = (await openInPanel.boundingBox())!
            expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44)
          }
          expect(await peek.getByRole('button', { name: '编辑', exact: true }).count()).toBe(0)
          expect(await peek.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
          await page.screenshot({ path: `test-results/file-chips/peek-${viewport.name}-${theme}.png`, animations: 'disabled' })
          await page.keyboard.press('Escape')
          await peek.waitFor({ state: 'hidden' })
          await expect.poll(() => file.evaluate(el => document.activeElement === el)).toBe(true)
          if (viewport.name === 'phone' && theme === 'light') {
            // A Markdown file also has a source toggle. Its name must still fit beside all five controls.
            await page.setViewportSize({ width: 320, height: viewport.height })
            await reply
              .getByRole('button', { name: '预览文件：docs/API.md', exact: true })
              .dispatchEvent('contextmenu', { bubbles: true, cancelable: true })
            await page.locator('.ui-menu-item', { hasText: '临时查看' }).filter({ visible: true }).click()
            await peek.getByRole('heading', { name: '请求示例', exact: true }).waitFor()
            await openInPanel.waitFor()
            const name = peek.getByText('API.md', { exact: true })
            expect(await name.evaluate(el => el.clientWidth > 0 && el.scrollWidth <= el.clientWidth + 1)).toBe(true)
            expect(await peek.locator('.file-preview-head').evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
            await page.keyboard.press('Escape')
            await peek.waitFor({ state: 'hidden' })
          }
          if (viewport.name === 'desktop' && theme === 'light') {
            await file.hover()
            expect(await file.evaluate(node => getComputedStyle(node).backgroundColor)).toBe('rgba(0, 0, 0, 0)')
            expect(await file.locator('.file-chip-text').evaluate(node => getComputedStyle(node).textDecorationLine)).toBe('underline')
            const thought = page.locator('.thinking-toggle').last()
            await thought.click()
            const body = page.locator('.reasoning-content').filter({ hasText: '先读' })
            await body.getByText('HandleChat', { exact: true }).waitFor()
            expect(await body.locator('a,button,[tabindex]').count()).toBe(0)
            await thought.click()
            await context.route('https://example.invalid/events', route => route.fulfill({ body: 'SSE' }))
            const [popup] = await Promise.all([page.waitForEvent('popup'), external.click()])
            await popup.waitForURL('https://example.invalid/events')
            expect(await popup.evaluate(() => window.opener)).toBe(null)
            await popup.close()
            await file.focus()
            await page.keyboard.press('Tab')
            await page.keyboard.press('Shift+Tab')
            expect(
              await file.evaluate(node => {
                const style = getComputedStyle(node)
                return node.matches(':focus-visible') && style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0
              }),
            ).toBe(true)
            await page.keyboard.press('Enter')
            const preview = page.getByRole('region', { name: '文件预览', exact: true })
            await preview.getByText('func main() {}', { exact: true }).waitFor()
            await closeActiveFile(page)
            await reply.getByRole('button', { name: '预览文件：docs/API.md', exact: true }).click()
            await preview.getByRole('heading', { name: '请求示例', exact: true }).waitFor()
            const docFile = preview.getByRole('button', { name: '见 router.go', exact: true })
            const docLink = preview.getByRole('link', { name: 'main.go 的协议示例', exact: true })
            expect(await docLink.getAttribute('href')).toBe('https://example.invalid/events')
            for (const link of [docFile, docLink]) {
              expect(await link.locator('a,button,[tabindex]').count()).toBe(0)
              expect(await link.locator('code').evaluate(node => getComputedStyle(node).backgroundColor)).toBe('rgba(0, 0, 0, 0)')
            }
            await file.click({ button: 'right' })
            await page.getByRole('menuitem', { name: '临时查看' }).click()
            await peek.getByText('func main() {}', { exact: true }).waitFor()
            await openInPanel.click()
            await peek.waitFor({ state: 'hidden' })
            await preview.getByText('func main() {}', { exact: true }).waitFor()
            await closeActiveFile(page)
            await docFile.press('Enter')
            await preview.getByText('func HandleChat() {}', { exact: true }).waitFor()
            await folder.click()
            await expect.poll(() => page.getByRole('treeitem', { name: 'idl', exact: true }).getAttribute('aria-expanded')).toBe('true')
            await page.getByText('空文件夹', { exact: true }).waitFor()
            const idl = join(host.workspaceRoot, 'idl')
            await rmdir(idl)
            await writeFile(idl, 'interface definitions')
            try {
              await folder.click()
              await preview.getByText('interface definitions', { exact: true }).waitFor()
              await reply.getByRole('button', { name: '预览文件：idl', exact: true }).waitFor()
            } finally {
              await unlink(idl)
              await mkdir(idl)
            }
          }
        } finally {
          await context.close()
        }
      }
    }
  })
  it.skipIf(!MAC_HOST)('opens an absolute project folder before the batch lookup finishes and previews an extensionless file', async () => {
    await writeFile(join(host.workspaceRoot, 'Makefile'), 'all: build')
    const { sessionId: project } = await host.host.bridge.createTask({
      prompt: '项目目录在哪里',
      requestId: randomUUID(),
      mode: 'chat',
      model: { providerId: 'files', model: 'fixture' },
    })
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'zh-CN' })
    try {
      const page = await context.newPage()
      await page.route('**/files/resolve', route => {
        if (route.request().postDataJSON().paths.length > 1) return route.abort()
        return route.continue()
      })
      await enrollBrowser(page, host, { name: '目录链接', scopes: ['admin'] })
      await openSession(page, project)
      const reply = page.locator('.message-content').filter({ hasText: '构建配置见' })
      await reply.getByRole('button').filter({ hasText: 'latch' }).click()
      const tree = page.getByRole('tree', { name: '项目文件夹' })
      await tree.getByRole('treeitem', { name: 'Makefile', exact: true }).waitFor()
      expect(await page.locator('.file-preview').count()).toBe(0)
      const file = reply.getByRole('button', { name: '预览文件：Makefile', exact: true })
      expect(await file.locator('.latch-glyph-folder').count()).toBe(0)
      await file.click()
      await page.getByRole('region', { name: '文件预览', exact: true }).getByText('all: build', { exact: true }).waitFor()
    } finally {
      await context.close()
    }
  })
  it('keeps the chosen line input when deferred find focus runs', async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'zh-CN' })
    const page = await context.newPage()
    try {
      await enrollBrowser(page, host, { name: '查找焦点', scopes: ['admin'] })
      await openSession(page, sessionId)
      await page.getByRole('button', { name: '预览文件：report.txt', exact: true }).click()
      const preview = page.getByRole('region', { name: '文件预览', exact: true })
      await preview.getByText('second line', { exact: true }).waitFor()
      const openWithFindFrameHeld = async () => {
        await preview.getByRole('button', { name: '文件操作', exact: true }).click()
        await page.evaluate(() => {
          const schedule = window.requestAnimationFrame
          const cancel = window.cancelAnimationFrame
          const held = new Map<number, FrameRequestCallback>()
          let id = 1_000_000
          window.requestAnimationFrame = callback => {
            held.set(++id, callback)
            return id
          }
          window.cancelAnimationFrame = id => {
            if (!held.delete(id)) cancel(id)
          }
          Object.assign(window, {
            releaseTextFindFrames() {
              window.requestAnimationFrame = schedule
              window.cancelAnimationFrame = cancel
              for (const callback of held.values()) callback(performance.now())
              held.clear()
            },
          })
        })
        // Hold the page's next frame so the person can move focus before the requested autofocus runs.
        await page.getByRole('menuitem', { name: '查找', exact: true }).dispatchEvent('click')
      }
      const releaseFindFrames = () => page.evaluate(() => (window as unknown as { releaseTextFindFrames(): void }).releaseTextFindFrames())
      await openWithFindFrameHeld()
      const line = preview.getByLabel('跳到行', { exact: true })
      await line.focus()
      await page.keyboard.press('ControlOrMeta+a')
      await releaseFindFrames()
      await page.keyboard.type('2')
      await expect.poll(() => line.inputValue()).toBe('2')
      expect(await preview.getByRole('searchbox', { name: '查找文件内容', exact: true }).inputValue()).toBe('')
      expect(await line.evaluate(element => document.activeElement === element)).toBe(true)
      await page.keyboard.press('Meta+f')
      await expect
        .poll(() =>
          preview.getByRole('searchbox', { name: '查找文件内容', exact: true }).evaluate(element => document.activeElement === element),
        )
        .toBe(true)
      await openPanelTab(page, '概要')
      await openPanelTab(page, 'report.txt')
      await preview.getByText('second line', { exact: true }).waitFor()
      await openWithFindFrameHeld()
      await preview.getByLabel('跳到行', { exact: true }).fill('2')
      await expect.poll(() => preview.locator('.file-line-number').first().innerText()).toBe('2')
      // When the person has moved to the file tab, Delete closes the tab rather than editing the search query.
      const fileTab = page
        .getByRole('tablist', { name: '会话面板', exact: true })
        .getByRole('tab', { selected: true, name: /^report\.txt/u })
      await fileTab.focus()
      await releaseFindFrames()
      expect(await fileTab.evaluate(el => document.activeElement === el)).toBe(true)
      await page.keyboard.press('Delete')
      await preview.waitFor({ state: 'hidden' })
      await page.getByRole('button', { name: '打开面板', exact: true }).filter({ visible: true }).click()
      const menu = page.getByRole('menu', { name: '打开面板', exact: true })
      await menu.getByRole('menuitem', { name: '重新打开：report.txt', exact: true }).waitFor()
      await menu.screenshot({ path: 'test-results/file-chips/reopen.png', animations: 'disabled' })
      await menu.getByRole('menuitem', { name: '重新打开：report.txt', exact: true }).click()
      await preview.getByText('second line', { exact: true }).waitFor()
      expect(await preview.locator('.file-line-number').first().innerText()).toBe('2')
    } finally {
      await context.close()
    }
  })
  for (const [width, height, theme] of [
    [320, 640, 'dark'],
    [390, 844, 'light'],
    [900, 1000, 'dark'],
    [1440, 1000, 'light'],
  ] as const) {
    it(`reads text, office and CSV through the same column at ${width}px/${theme}`, async () => {
      const context = await browser.newContext({
        viewport: { width, height },
        colorScheme: theme,
        locale: 'zh-CN',
        hasTouch: width === 320,
      })
      context.setDefaultTimeout(15_000)
      const page = await context.newPage()
      try {
        await enrollBrowser(page, host, { name: `预览 ${width}`, scopes: ['admin'] })
        await openSession(page, sessionId)
        const transcript = page.locator('.transcript')
        // Closing the last file leaves the panel on the session's 概要 (382abe25): on a phone that is still a page over the
        // conversation, so it goes back to the conversation for the next file.
        const closeFile = async () => {
          await closeActiveFile(page)
          if (width < 768 && (await page.locator('.info-page .session-overview').filter({ visible: true }).count())) {
            await page.locator('.info-page-head').getByRole('button', { name: '返回', exact: true }).click()
            await page.locator('.info-page').waitFor({ state: 'detached' })
          }
        }
        await transcript.getByRole('button', { name: '预览文件：report.txt', exact: true }).click()
        const preview = page.getByRole('region', { name: '文件预览', exact: true })
        await preview.getByText('second line', { exact: true }).waitFor()
        const search = preview.getByRole('searchbox', { name: '查找文件内容', exact: true })
        const focusFind = async () => {
          await openFileFind(page)
          await expect.poll(() => search.evaluate(el => document.activeElement === el)).toBe(true)
        }
        await focusFind()
        if (width < 768) {
          const close = preview.getByRole('button', { name: '关闭查找', exact: true })
          const emptyBox = (await close.boundingBox())!
          // A filled query also reserves space for its own clear button.
          await search.fill('second')
          const box = (await close.boundingBox())!
          const field = (await search.boundingBox())!
          expect(box).toEqual(emptyBox)
          expect(Math.abs(box.y + box.height / 2 - field.y - field.height / 2)).toBeLessThanOrEqual(1)
          expect(field.width).toBeGreaterThanOrEqual(32)
          await noHorizontalOverflow(page, preview.locator('.file-find'))
          await page.screenshot({ path: `test-results/file-preview/find-${width}-${theme}.png`, animations: 'disabled' })
          if (width === 320) {
            expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44)
            await close.tap({ position: { x: 4, y: 4 } })
          } else await close.click()
          await search.waitFor({ state: 'hidden' })
          await focusFind()
          expect(await search.inputValue()).toBe('')
        }
        expect(await preview.getByLabel('跳到行', { exact: true }).inputValue()).toBe('1')
        await preview.getByLabel('跳到行', { exact: true }).fill('2')
        await expect.poll(() => preview.getByLabel('跳到行', { exact: true }).inputValue()).toBe('2')
        await focusFind()
        expect(await preview.getByLabel('跳到行', { exact: true }).inputValue()).toBe('2')
        if (width === 1440) {
          await writeFile(join(host.workspaceRoot, 'report.txt'), 'updated first\nupdated second\nupdated third')
          await preview.getByText('updated second', { exact: true }).waitFor()
          await preview.getByRole('status', { name: '', exact: true }).filter({ hasText: '已更新' }).waitFor()
          expect(await preview.getByLabel('跳到行', { exact: true }).inputValue()).toBe('2')
        }
        const blocked = await page.evaluate(() => {
          try {
            Reflect.set(document.createElement('div'), 'innerHTML', '<img src=x onerror=alert(1)>')
            return false
          } catch {
            return true
          }
        })
        expect(blocked).toBe(true)
        await mkdir('test-results/file-preview', { recursive: true })
        await page.screenshot({ path: `test-results/file-preview/text-${width}-${theme}.png`, animations: 'disabled' })
        await closeFile()
        await transcript.getByRole('button', { name: '预览文件：letter.docx', exact: true }).click()
        const frame = page.frameLocator('iframe[title="文档预览"]')
        await frame.getByText('Document in isolated frame', { exact: true }).waitFor()
        const documentFrame = page.frames().find(frame => frame.url().includes('/preview-frame/office.html'))!
        expect(
          await documentFrame.evaluate(() => {
            try {
              void parent.document.body
              return false
            } catch {
              return true
            }
          }),
        ).toBe(true)
        expect(
          await documentFrame.evaluate(async () => {
            try {
              await fetch('/link/api/snapshot')
              return false
            } catch {
              return true
            }
          }),
        ).toBe(true)
        await page.screenshot({ path: `test-results/file-preview/docx-${width}-${theme}.png`, animations: 'disabled' })
        await closeFile()
        await transcript.getByRole('button', { name: '预览文件：table.csv', exact: true }).click()
        await preview.getByRole('gridcell', { name: '=1+1', exact: true }).waitFor()
        await closeFile()
        await transcript.getByRole('button', { name: '预览文件：picture.svg', exact: true }).click()
        await expect.poll(() => preview.locator('img').evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(40)
        expect(await page.evaluate(() => Reflect.get(globalThis, 'PREVIEW_SCRIPT_RAN'))).toBeUndefined()
        await closeFile()
        const audioChip = transcript.getByRole('button', { name: '预览文件：tone.wav', exact: true })
        await audioChip.click()
        const audioViewer = page.locator('dialog.picture-viewer')
        await expect.poll(() => audioViewer.locator('audio').evaluate((el: HTMLAudioElement) => el.duration)).toBe(1)
        expect(await preview.isVisible()).toBe(false)
        await audioViewer.getByRole('button', { name: '在文件中打开', exact: true }).click()
        await audioViewer.waitFor({ state: 'detached' })
        await expect
          .poll(() =>
            preview.locator('audio').evaluate((audio: HTMLAudioElement) => (Number.isFinite(audio.duration) ? audio.duration : 0)),
          )
          .toBe(1)
        await closeFile()
        await transcript.getByRole('button', { name: '预览文件：docs/guide.md', exact: true }).click()
        await preview.getByRole('heading', { name: 'Project guide' }).waitFor()
        await preview.locator('.katex').waitFor()
        await expect
          .poll(() =>
            preview.getByRole('img', { name: 'Local plot', exact: true }).evaluate((image: HTMLImageElement) => image.naturalWidth),
          )
          .toBe(1)
        expect(await preview.getByRole('img', { name: 'Private', exact: true }).count()).toBe(0)
        expect(await preview.getByRole('img', { name: 'External', exact: true }).count()).toBe(0)
        const showDiagram = preview.getByRole('button', { name: '显示图表', exact: true })
        if (await showDiagram.count()) await showDiagram.click()
        await preview.getByRole('img', { name: 'Mermaid 图表', exact: true }).waitFor()
        await preview.locator('.syn-keyword', { hasText: 'const' }).waitFor()
        await page.screenshot({ path: `test-results/file-preview/markdown-${width}-${theme}.png`, animations: 'disabled' })
        await preview.getByRole('button', { name: '源码', exact: true }).click()
        await preview.locator('.file-text').waitFor()
        await preview.getByRole('button', { name: '源码', exact: true }).click()
        await preview.getByRole('button', { name: 'Read report', exact: true }).click()
        await preview.getByText(width === 1440 ? 'updated second' : 'second line', { exact: true }).waitFor()
        await closeFile()
        await page.getByRole('tab', { name: 'guide.md', exact: true }).click()
        await closeFile()
        await transcript.getByRole('button', { name: '预览文件：.env', exact: true }).click()
        await preview.getByText('这个文件可能包含密钥。', { exact: false }).waitFor()
        expect(await preview.getByRole('button', { name: '显示内容', exact: true }).count()).toBe(0)
        expect(await preview.innerText()).not.toContain('fixture-value-only')
        await page.screenshot({ path: `test-results/file-preview/secret-${width}-${theme}.png`, animations: 'disabled' })
      } catch (cause) {
        await page
          .screenshot({ path: `test-results/file-preview/failed-${width}-${theme}.png`, animations: 'disabled' })
          .catch(() => undefined)
        console.error(
          await page
            .locator('.file-preview')
            .innerText()
            .catch(() => 'No preview'),
        )
        throw cause
      } finally {
        await context.close()
      }
    })
  }
})

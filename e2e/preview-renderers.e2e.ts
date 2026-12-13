import { documentFixtures } from '@latch-code/testkit'
import { mkdir, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { createServer, type ViteDevServer } from 'vite'
import { chromium, type Browser, type Locator, type Page } from '@playwright/test'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { strToU8, unzipSync, zipSync } from 'fflate'
import { browserLaunchOptions } from './helpers/browser.ts'
import { recordClipboardWrites } from './helpers/clipboard.ts'
import { noHorizontalOverflow } from './helpers/layout.ts'
import { visualContext, VISUAL_VIEWPORTS } from './helpers/visual.ts'
const { word, workbook, presentation, pdf } = documentFixtures(files =>
  Array.from(zipSync(Object.fromEntries(Object.entries(files).map(([key, value]) => [key, strToU8(value)])))),
)
const architecture = [
  '## 一次请求如何流转',
  '',
  '```mermaid',
  'flowchart TD',
  'subgraph Entry[接入层]',
  'Desktop[桌面客户端] --> Router[请求路由]',
  'Mobile[手机浏览器] --> Router',
  'end',
  'subgraph Work[会话与执行]',
  'Router --> Session[会话管理]',
  'Session --> Queue[任务队列]',
  'Queue --> Agent[执行任务]',
  'end',
  'subgraph Output[结果与通知]',
  'Agent --> History[保存会话记录]',
  'Agent --> Stream[推送增量消息]',
  'end',
  '```',
  '',
  '请求从接入层进入，执行结果写入会话并推送给客户端。',
].join('\n')

async function expectFittedDiagram(viewport: Locator) {
  await expect
    .poll(() =>
      viewport.evaluate(element => {
        const image = element.querySelector('img')
        if (!image?.complete || !image.naturalWidth) return false
        const box = element.getBoundingClientRect(),
          rect = image.getBoundingClientRect()
        const fit = Math.min(1, element.clientWidth / image.naturalWidth, element.clientHeight / image.naturalHeight)
        return (
          fit > 0
          && Math.abs(rect.width - image.naturalWidth * fit) < 1
          && Math.abs(rect.height - image.naturalHeight * fit) < 1
          && rect.left >= box.left - 1
          && rect.top >= box.top - 1
          && rect.right <= box.right + 1
          && rect.bottom <= box.bottom + 1
        )
      }),
    )
    .toBe(true)
}

describe('isolated document renderers', () => {
  let server: ViteDevServer, browser: Browser, page: Page, origin: string
  async function openPage() {
    const page = await browser.newPage({ viewport: { width: 1000, height: 900 }, reducedMotion: 'reduce' })
    page.setDefaultTimeout(15_000)
    await page.goto(`${origin}/test/preview-harness.html`)
    await page.waitForFunction(() => typeof window.startPreview === 'function')
    return page
  }
  beforeAll(async () => {
    const office = await readFile(resolve('dist/web/preview-frame/office.html')),
      diagram = await readFile(resolve('dist/web/preview-frame/diagram.html')),
      diagramManifest = JSON.parse(await readFile(resolve('dist/web/preview-frame/diagram.json'), 'utf8')) as { scriptHash: string },
      manifest = JSON.parse(await readFile(resolve('dist/web/preview-frame/office.json'), 'utf8')) as { scriptHash: string }
    server = await createServer({
      configFile: false,
      root: resolve('apps/web'),
      server: { host: '127.0.0.1', port: 0 },
      optimizeDeps: {
        entries: ['test/preview-harness.tsx'],
        include: [
          'katex',
          'papaparse',
          '@shikijs/core',
          '@shikijs/engine-javascript',
          ...[...new Set((await readFile(resolve('apps/web/src/preview/highlight.worker.ts'), 'utf8')).match(/@shikijs\/langs\/[a-z]+/gu))],
        ],
      },
      plugins: [
        {
          name: 'preview-test-frame',
          configureServer(instance) {
            instance.middlewares.use(async (req, res, next) => {
              const path = (req.url ?? '').split('?')[0]!
              if (path === '/preview-frame/office.html' || path === '/preview-frame/diagram.html') {
                res.setHeader('content-type', 'text/html')
                res.setHeader(
                  'content-security-policy',
                  `sandbox allow-scripts;default-src 'none';script-src '${path.includes('diagram') ? diagramManifest.scriptHash : manifest.scriptHash}';style-src 'unsafe-inline';img-src blob: data:;font-src blob: data:;media-src blob: data:;worker-src 'none';frame-src 'none';connect-src 'none';form-action 'none';base-uri 'none';frame-ancestors 'self'`,
                )
                res.end(path.includes('diagram') ? diagram : office)
              } else if (path.startsWith('/link/preview-assets/pdf/')) {
                try {
                  res.end(await readFile(resolve('dist/web', path.replace('/link/', ''))))
                } catch {
                  res.statusCode = 404
                  res.end()
                }
              } else next()
            })
          },
        },
      ],
    })
    await server.listen()
    origin = server.resolvedUrls!.local[0]!.replace(/\/$/u, '')
    browser = await chromium.launch(browserLaunchOptions())
    page = await openPage()
  })
  afterAll(async () => {
    await browser?.close()
    await server?.close()
  })
  const open = async (kind: 'pptx' | 'docx' | 'xlsx' | 'csv' | 'pdf', bytes: number[]) => {
    await page.evaluate(([kind, bytes]) => window.startPreview(kind, bytes), [kind, bytes] as const)
  }
  it('refuses a real slide with ten thousand shapes before rendering and remains usable for the next document', async () => {
    const files = unzipSync(Uint8Array.from(presentation(1)))
    const source = new TextDecoder().decode(files['ppt/slides/slide1.xml'])
    const shape = source.match(/<p:sp>[\s\S]*?<\/p:sp>/u)?.[0]
    expect(shape).toBeDefined()
    files['ppt/slides/slide1.xml'] = strToU8(
      source.replace(shape!, Array.from({ length: 10_000 }, (_, i) => shape!.replace('id="2"', 'id="' + (i + 2) + '"')).join('')),
    )
    await open('pptx', Array.from(zipSync(files)))
    await page.getByText('这份演示文稿的内容过于复杂，暂时无法预览。可以下载或在电脑上打开。', { exact: true }).waitFor()
    expect(
      await page.evaluate(() =>
        window.previewEvents.some(event => typeof event === 'object' && event !== null && 'type' in event && event.type === 'rendered'),
      ),
    ).toBe(false)
    expect(await page.locator('iframe').count()).toBe(0)
    await open('docx', word())
    await page.frameLocator('iframe').getByText('Hello DOCX', { exact: true }).waitFor()
  })
  it('renders PPTX as a windowed page list with fit, page navigation and expandable speaker notes', async () => {
    await open('pptx', presentation())
    const frame = page.frameLocator('iframe[title="文档沙箱"]')
    await frame.getByText('Page 1', { exact: true }).waitFor()
    await page.getByRole('status').filter({ hasText: '1 / 25 页' }).waitFor()
    const thumbWidth = (element: Element) => {
      const rail = getComputedStyle(element, '::-webkit-scrollbar')
      const thumb = getComputedStyle(element, '::-webkit-scrollbar-thumb')
      return parseFloat(rail.width) - parseFloat(thumb.borderLeftWidth) - parseFloat(thumb.borderRightWidth)
    }
    const previewThumbWidth = await frame.locator('html').evaluate(thumbWidth)
    expect(previewThumbWidth).toBeGreaterThan(0)
    expect(previewThumbWidth).toBe(await page.locator('html').evaluate(thumbWidth))
    expect(await frame.getByText('Page 25', { exact: true }).count()).toBe(0)
    await frame.getByText('备注', { exact: true }).first().click()
    await frame.getByText('Speaker note', { exact: true }).waitFor()
    await frame.getByText('1 / 25', { exact: true }).waitFor()
    await frame.locator('body').evaluate(body => {
      body.tabIndex = -1
      body.focus({ preventScroll: true })
    })
    await page.keyboard.press('ArrowRight')
    await page.getByRole('status').filter({ hasText: '2 / 25 页' }).waitFor()
    await page.getByRole('button', { name: '引用到对话', exact: true }).click()
    await expect.poll(() => page.evaluate(() => window.previewQuotes.at(-1)?.page)).toBe(1)
    expect(await page.evaluate(() => window.previewQuotes.at(-1)?.text)).toContain('Page 2')
    await page.getByRole('button', { name: '适应宽度', exact: true }).click()
    expect(await page.getByRole('button', { name: '适应宽度', exact: true }).getAttribute('aria-pressed')).toBe('false')
    await frame.locator('body').evaluate(body => {
      body.tabIndex = -1
      body.focus({ preventScroll: true })
    })
    await page.keyboard.press('Meta+=')
    await expect
      .poll(() =>
        page.evaluate(() =>
          window.previewEvents.some(
            value =>
              !!value
              && typeof value === 'object'
              && 'type' in value
              && value.type === 'view'
              && 'zoomPercent' in value
              && value.zoomPercent === 110,
          ),
        ),
      )
      .toBe(true)
    await expect.poll(() => page.getByRole('status').allTextContents()).toContain('2 / 25 页')
    await open('pptx', presentation(24))
    await page.getByRole('status').filter({ hasText: '2 / 24 页' }).waitFor()
    expect(await page.getByRole('button', { name: '适应宽度', exact: true }).getAttribute('aria-pressed')).toBe('false')
    await frame.locator('body').evaluate(body => {
      const start = new Event('touchstart', { bubbles: true }),
        end = new Event('touchend', { bubbles: true })
      Object.defineProperty(start, 'touches', { value: [{ clientX: 280, clientY: 200 }] })
      Object.defineProperty(end, 'touches', { value: [] })
      Object.defineProperty(end, 'changedTouches', { value: [{ clientX: 100, clientY: 200 }] })
      body.dispatchEvent(start)
      body.dispatchEvent(end)
    })
    await page.getByRole('status').filter({ hasText: '3 / 24 页' }).waitFor()
  })
  it('renders DOCX with no altChunk iframe, keeps an opaque origin, and never requests external relationships', async () => {
    const requested: string[] = []
    page.on('request', request => {
      if (request.url().includes('example.invalid')) requested.push(request.url())
    })
    await open('docx', word())
    await page.frameLocator('iframe[title="文档沙箱"]').getByText('Hello DOCX', { exact: true }).waitFor()
    expect(await page.frameLocator('iframe[title="文档沙箱"]').locator('iframe').count()).toBe(0)
    expect(await page.frameLocator('iframe[title="文档沙箱"]').locator('a[href^="https://example.invalid"]').count()).toBe(0)
    expect(requested).toEqual([])
    await page.evaluate(() => {
      window.open = url => {
        window.previewOpened.push(String(url))
        return null
      }
    })
    const link = page.frameLocator('iframe[title="文档沙箱"]').getByText('External link', { exact: true })
    await link.evaluate(element => element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })))
    expect(await page.evaluate(() => window.previewOpened)).toEqual([])
    await link.click()
    await expect.poll(() => page.evaluate(() => window.previewOpened.at(-1))).toBe('https://example.invalid/never-load')
    expect(await page.getByRole('button', { name: '打开链接', exact: true }).count()).toBe(0)
    expect(requested).toEqual([])
    expect(await page.evaluate(() => Reflect.get(window, 'PWNED'))).toBeUndefined()
    expect(await page.locator('iframe').getAttribute('sandbox')).toBe('allow-scripts')
    await page
      .frameLocator('iframe[title="文档沙箱"]')
      .getByText('Hello DOCX', { exact: true })
      .evaluate(element => {
        const range = element.ownerDocument.createRange()
        range.selectNodeContents(element)
        const selection = element.ownerDocument.getSelection()!
        selection.removeAllRanges()
        selection.addRange(range)
      })
    await page.getByRole('button', { name: '引用到对话', exact: true }).click()
    await expect.poll(() => page.evaluate(() => window.previewQuotes.at(-1)?.text)).toBe('Hello DOCX')
    expect(await page.evaluate(() => window.previewQuotes.at(-1)?.page)).toBe(0)
    await open('docx', [80, 75, 3, 4])
    await page.getByText('文档压缩结构超出预览上限，可以下载或在电脑上打开。 之前读到的内容仍保留在这里。', { exact: true }).waitFor()
    await page.frameLocator('iframe[title="文档沙箱"]').getByText('Hello DOCX', { exact: true }).waitFor()
    expect(await page.getByRole('button', { name: '引用到对话', exact: true }).getAttribute('aria-disabled')).toBe('true')
  })
  it('reads XLSX cached values, formulas, dates, hidden sheets and literal text without running formulas or markup', async () => {
    await open('xlsx', workbook())
    await page.getByRole('gridcell', { name: '表格标题', exact: true }).waitFor()
    await page.getByRole('gridcell', { name: '999', exact: true }).waitFor()
    expect(await page.getByRole('gridcell', { name: '<script>bad</script>', exact: true }).count()).toBe(1)
    expect(await page.getByRole('tab', { name: '隐藏', exact: true }).count()).toBe(0)
    expect(await page.getByRole('gridcell', { name: '999', exact: true }).getAttribute('title')).toContain('1+1')
    const metadata = (await page.evaluate(() =>
      window.previewEvents.find((value: any) => value.type === 'rendered' && value.kind === 'xlsx'),
    )) as { sheets: Array<{ frozen: { rows: number; cols: number } }> }
    expect(metadata.sheets[0]!.frozen).toEqual({ rows: 1, cols: 1 })
    await page.getByRole('gridcell', { name: '999', exact: true }).click()
    await page.getByRole('button', { name: '引用到对话', exact: true }).click()
    await expect.poll(() => page.evaluate(() => window.previewQuotes.at(-1)?.cells)).toEqual({ sheet: '数据', start: [1, 1], end: [1, 1] })
    expect(await page.evaluate(() => window.previewQuotes.at(-1)?.text)).toBe('999')
    const frozen = await page.getByRole('gridcell', { name: '表格标题', exact: true }).boundingBox()
    const numeric = await page.getByRole('gridcell', { name: '999', exact: true }).boundingBox()
    expect(frozen!.y + frozen!.height).toBeLessThanOrEqual(numeric!.y + 1)
    const resize = page.getByRole('separator', { name: '调整 B 列宽', exact: true })
    const before = Number(await resize.getAttribute('aria-valuenow'))
    await resize.focus()
    await resize.press('ArrowRight')
    expect(Number(await resize.getAttribute('aria-valuenow'))).toBe(before + 8)
    await page.getByRole('gridcell', { name: '999', exact: true }).click()
    await mkdir('test-results/documents', { recursive: true })
    for (const [width, theme] of [
      [390, 'light'],
      [900, 'dark'],
      [1440, 'light'],
      [1440, 'dark'],
    ] as const) {
      await page.setViewportSize({ width, height: 900 })
      await page.emulateMedia({ colorScheme: theme })
      await page.getByRole('gridcell', { name: '999', exact: true }).waitFor()
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
      await page.screenshot({ path: 'test-results/documents/quoted-grid-' + width + '-' + theme + '.png', animations: 'disabled' })
    }
    await page.setViewportSize({ width: 1000, height: 900 })
  })
  it('parses CSV in a worker and leaves formula-looking values as text', async () => {
    await open('csv', Array.from(strToU8('name,value\nhello,=1+1\n')))
    await page.getByRole('gridcell', { name: '=1+1', exact: true }).waitFor()
    await page.getByRole('grid', { name: '表格', exact: true }).focus()
    await page.keyboard.press('ArrowDown')
    expect(await page.getByRole('gridcell', { name: 'hello', exact: true }).getAttribute('aria-selected')).toBe('true')
    await page.getByRole('button', { name: '冻结首行首列', exact: true }).click()
    await page.getByRole('button', { name: '引用到对话', exact: true }).click()
    expect(await page.evaluate(() => window.previewQuotes.at(-1))).toMatchObject({
      text: 'hello',
      cells: { sheet: '表格', start: [1, 0], end: [1, 0] },
    })
    await open('csv', Array.from(strToU8('name,value\nupdated,=1+1\n')))
    await page.getByRole('gridcell', { name: 'updated', exact: true }).waitFor()
    expect(await page.getByRole('gridcell', { name: 'updated', exact: true }).getAttribute('aria-selected')).toBe('true')
    expect(await page.getByRole('button', { name: '冻结首行首列', exact: true }).getAttribute('aria-pressed')).toBe('false')
  })
  it('highlights bounded closed code in a worker, marks hidden characters and renders trusted math DOM', async () => {
    await page.evaluate(() =>
      window.startRichPreview(
        '```ts\nconst answer = "safe" // note\nconst hidden = "a\u202Eb"\n```\n\nPrice $5 和 $10. Math $x^2$ and \\(y^2\\).\n\n$$\n\\frac{1}{2}\n$$',
      ),
    )
    await page.locator('.syn-keyword').first().waitFor()
    expect(await page.locator('.syn-comment').first().textContent()).toContain('// note')
    expect(await page.locator('.message-code').textContent()).toContain('\\u{202E}')
    expect(await page.locator('.message-code').textContent()).not.toContain('\u202E')
    await page.locator('.message-math .katex').first().waitFor()
    expect(await page.locator('.message-math .katex').count()).toBe(3)
    expect(await page.locator('.message-content').textContent()).toContain('Price $5 和 $10.')
    expect(
      await page
        .locator('.message-math')
        .evaluateAll(nodes => nodes.every(node => !node.querySelector('a,img,script,iframe,foreignObject'))),
    ).toBe(true)
  })
  it('keeps expanded code, focus and existing table rows while streaming and when the original document settles', async ({
    onTestFinished,
  }) => {
    const page = await openPage()
    onTestFinished(() => page.close())
    const code = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join('\n')
    const prefix = `\`\`\`text\n${code}\n\`\`\`\n\n`
    await page.evaluate(text => window.startRichPreview(text, true), `${prefix}**尾部`)
    const expand = page.getByRole('button', { name: '展开全部 30 行', exact: true })
    await expand.click()
    await page.getByRole('button', { name: '收起代码', exact: true }).focus()
    await page.locator('.message-code').evaluate(element => element.setAttribute('data-owned-node', 'prefix-code'))
    await page.evaluate(text => window.startRichPreview(text, true), `${prefix}**尾部续写**\n\n下一段`)
    expect(await page.locator('[data-owned-node="prefix-code"]').count()).toBe(1)
    expect(await page.getByRole('button', { name: '收起代码', exact: true }).getAttribute('aria-expanded')).toBe('true')
    expect(await page.evaluate(() => document.activeElement?.textContent)).toBe('收起代码')

    const copied = await recordClipboardWrites(page)
    await page.getByRole('button', { name: '复制代码', exact: true }).click()
    await page.getByText('代码已复制到剪贴板', { exact: true }).waitFor()
    expect(await copied()).toEqual([`${code}\n`])
    await page.getByRole('button', { name: '收起代码', exact: true }).focus()
    await page.evaluate(text => window.startRichPreview(text, false), `${prefix}**尾部续写**\n\n下一段`)
    expect(await page.locator('[data-owned-node="prefix-code"]').count()).toBe(1)
    expect(await page.getByRole('button', { name: '收起代码', exact: true }).getAttribute('aria-expanded')).toBe('true')
    expect(await page.evaluate(() => document.activeElement?.textContent)).toBe('收起代码')
    await page.getByRole('button', { name: '复制代码', exact: true }).click()
    await expect.poll(copied).toEqual([`${code}\n`, `${code}\n`])

    const table = '| 名称 | 结果 |\n| --- | --- |\n| 第一行 | 完成 |'
    await page.evaluate(text => window.startRichPreview(text, true), table)
    await page
      .locator('tbody tr')
      .first()
      .evaluate(element => element.setAttribute('data-owned-node', 'first-row'))
    await page.evaluate(text => window.startRichPreview(text, true), `${table}\n| 第二行 | 继续 |`)
    await expect.poll(() => page.locator('tbody tr').count()).toBe(2)
    expect(await page.locator('[data-owned-node="first-row"]').count()).toBe(1)
    await page.evaluate(text => window.startRichPreview(text, false), `${table}\n| 第二行 | 继续 |`)
    expect(await page.locator('[data-owned-node="first-row"]').count()).toBe(1)
  })
  it('keeps unfinished diagrams and math inert, then renders only the completed structures', async () => {
    const diagram = '```mermaid\ngraph TD\n A-->B'
    await page.evaluate(text => window.startRichPreview(text, true), diagram)
    await page.locator('.message-code').waitFor()
    expect(await page.locator('iframe,.message-diagram').count()).toBe(0)
    await page.evaluate(text => window.startRichPreview(text, false), diagram)
    expect(await page.locator('iframe,.message-diagram').count()).toBe(0)
    const math = '$$\n\\frac{1}{2}'
    await page.evaluate(text => window.startRichPreview(text, true), math)
    await page.getByText('math', { exact: true }).waitFor()
    expect(await page.locator('.katex,.katex-error').count()).toBe(0)
    await page.evaluate(text => window.startRichPreview(text, true), `${math}\n$$`)
    await page.locator('.message-math .katex').waitFor()
    expect(await page.locator('.katex-error').count()).toBe(0)
  })
  it('shows streaming, settled and inert failed content at phone, tablet and desktop widths in both themes', async () => {
    const prefix =
      '# 工作记录\n\n已经检查 **输入**，保留 `原始内容`。\n\n| 项目 | 结果 |\n| --- | --- |\n| 测试 | 通过 |\n\n```ts\nconst value = 42\n```\n\n'
    await mkdir('test-results/stream-markdown', { recursive: true })
    for (const width of [320, 390, 768, 1024, 1440])
      for (const theme of ['light', 'dark']) {
        await page.setViewportSize({ width, height: 900 })
        await page.evaluate(theme => {
          document.documentElement.dataset.theme = theme
        }, theme)
        await page.evaluate(text => window.startRichPreview(text, true), `${prefix}接下来：**正在检查`)
        await page.getByText('正在检查', { exact: true }).waitFor()
        expect(await page.locator('.message-content').getAttribute('aria-busy')).toBe('true')
        expect(await page.locator('.message-content').innerText()).not.toContain('**')
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
        await page.screenshot({ path: `test-results/stream-markdown/streaming-${width}-${theme}.png`, animations: 'disabled' })
        await page.evaluate(
          text => window.startRichPreview(text, false),
          `${prefix}接下来：**已经检查**\n\n\`\`\`mermaid\n%%{init:{"securityLevel":"loose"}}%%\ngraph TD;A-->B\n\`\`\``,
        )
        await page.getByText('securityLevel', { exact: false }).waitFor()
        expect(await page.locator('iframe').count()).toBe(0)
        expect(await page.locator('.message-content').getAttribute('aria-busy')).toBe(null)
        await page.screenshot({ path: `test-results/stream-markdown/settled-${width}-${theme}.png`, animations: 'disabled' })
      }
    await page.setViewportSize({ width: 1000, height: 900 })
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'light'
    })
  })
  it('renders Mermaid only through an opaque no-network frame and uses an inert SVG image', async () => {
    const external: string[] = []
    page.on('request', request => {
      if (request.url().includes('example.invalid')) external.push(request.url())
    })
    const source = [
      'graph LR',
      'Desktop[桌面端] --> Host[Host]',
      'Browser[浏览器] --> Host',
      'Host --> Harness[Harness]',
      'Host --> History[会话记录]',
      'Harness --> Model[模型服务]',
      'Harness --> Tools[项目工具]',
      '',
    ].join('\n')
    await page.evaluate(text => window.startRichPreview(text), `## 请求如何到达模型\n\n\`\`\`mermaid\n${source}\`\`\``)
    const image = page.getByRole('img', { name: 'Mermaid 图表', exact: true })
    await image.waitFor()
    expect(await image.getAttribute('src')).toMatch(/^blob:/u)
    expect(await page.locator('.message-content :is(svg:not(button .ui-icon), foreignObject)').count()).toBe(0)
    expect(external).toEqual([])
    const actions = page.getByRole('button', { name: '图表操作', exact: true })
    const copied = await recordClipboardWrites(page)
    await actions.click()
    await page.getByRole('menuitem', { name: '复制为代码', exact: true }).waitFor()
    await mkdir('test-results/diagrams', { recursive: true })
    await page.locator('.message-content').screenshot({ path: 'test-results/diagrams/actions-desktop-light.png', animations: 'disabled' })
    await page.getByRole('menuitem', { name: '复制为代码', exact: true }).click()
    await expect.poll(copied).toEqual([source])
    await actions.click()
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('menuitem', { name: '下载图像', exact: true }).click(),
    ])
    expect(download.suggestedFilename()).toMatch(/\.svg$/u)
    expect(await readFile(await download.path(), 'utf8')).toBe(
      await image.evaluate(async (element: HTMLImageElement) => (await fetch(element.src)).text()),
    )
    await actions.click()
    await page.getByRole('menuitem', { name: '查看源码', exact: true }).click()
    await page.getByText('graph LR', { exact: false }).waitFor()
    await page.getByRole('button', { name: '显示图表', exact: true }).click()
    await image.waitFor()
    await page.evaluate(() => window.startRichPreview('```mermaid\n%%{init:{"securityLevel":"loose"}}%%\ngraph TD;A-->B\n```'))
    await page.getByText('securityLevel', { exact: false }).waitFor()
    expect(await page.locator('iframe').count()).toBe(0)
    expect(await page.locator('.message-content').textContent()).toContain('securityLevel')
  })
  it('draws a ```svg fence through the same frame and keeps anything active, external or oversized as code', async () => {
    const external: string[] = []
    page.on('request', request => {
      if (!request.url().startsWith(origin) && !request.url().startsWith('blob:') && !request.url().startsWith('data:'))
        external.push(request.url())
    })
    const root = '<svg viewBox="0 0 320 120" width="320">'
    const fence = (body: string, head = root) => `前文\n\n\`\`\`svg\n${head}${body}</svg>\n\`\`\``
    // Written as models write it: an XML declaration, a comment, no namespace, editor metadata, a filter and an animation.
    await page.evaluate(
      text => window.startRichPreview(text),
      `前文\n\n\`\`\`svg\n<?xml version="1.0"?>\n<!-- 两步 -->\n${root}<title>读 &amp; 写 -> 两步</title><metadata>x</metadata><defs><filter id="f"><feGaussianBlur stdDeviation="2"/></filter></defs><rect width="120" height="48" rx="8" fill="var(--latch-surface)" stroke="currentColor" filter="url(#f)" data-x="1"><animate attributeName="x" to="40" dur="1s"/></rect><text x="60" y="28" text-anchor="middle" fill="var(--latch-text)">读 -&gt; 写 &lt;</text></svg>\n\`\`\``,
    )
    const image = page.getByRole('img', { name: '读 & 写 -> 两步', exact: true })
    await image.waitFor()
    expect(await image.getAttribute('src')).toMatch(/^blob:/u)
    expect(await image.evaluate((element: HTMLImageElement) => [element.naturalWidth, element.naturalHeight])).toEqual([320, 120])
    expect(await page.locator('.message-content :is(svg:not(button .ui-icon), foreignObject)').count()).toBe(0)
    const drawn = () => image.evaluate(async (element: HTMLImageElement) => (await fetch(element.src)).text())
    const light = await drawn()
    expect(light).toContain('#f3f3f6')
    expect(light).toContain('stroke="#17171a"')
    expect(light).not.toMatch(/var\(|currentColor|metadata|filter|animate|data-x|<!--|<\?/u)
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'dark'
    })
    await expect.poll(drawn).toContain('#ececef')
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'light'
    })
    await page.getByRole('button', { name: '图表操作', exact: true }).click()
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('menuitem', { name: '下载图像', exact: true }).click(),
    ])
    expect(download.suggestedFilename()).toBe('drawing.svg')
    // A huge size is drawn at most 4096 pixels on its longer side, at its own shape.
    await page.evaluate(text => window.startRichPreview(text), fence('<rect width="10" height="10"/>', '<svg viewBox="0 0 100000 50000">'))
    const big = page.getByRole('img', { name: 'SVG 图', exact: true })
    await big.waitFor()
    expect(await big.evaluate((element: HTMLImageElement) => [element.naturalWidth, element.naturalHeight])).toEqual([4096, 2048])
    const refused = [
      '<script>parent.SVG_RAN=true</script>',
      '<rect width="10" height="10" onload="parent.SVG_RAN=true"/>',
      '<foreignObject width="10" height="10"><div xmlns="http://www.w3.org/1999/xhtml">x</div></foreignObject>',
      '<use href="https://example.invalid/sprite.svg#a"/>',
      '<image href="https://example.invalid/beacon.png" width="10" height="10"/>',
      '<image href="data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciLz4=" width="10" height="10"/>',
      '<a href="https://example.invalid/"><text>x</text></a>',
      '<rect width="10" height="10" style="fill:url(https://example.invalid/fill)"/>',
      '<style>@import url(https://example.invalid/x.css);</style>',
      '<style>rect{fill:url(&#x68;ttps://example.invalid/x)}</style>',
      `${'<g>'.repeat(40)}<rect/>${'</g>'.repeat(40)}`,
    ]
    const sources = [
      ...refused.map(body => fence(body)),
      `\`\`\`svg\n<!DOCTYPE svg [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;&a;&a;">]>${root}<text>&b;</text></svg>\n\`\`\``,
      fence(`<desc>${'x'.repeat(101_000)}</desc>`),
      fence('<rect/>', '<svg>'),
    ]
    const note = page.locator('.message-code .message-code-note')
    for (const text of sources) {
      await page.evaluate(() => window.startRichPreview('下一段'))
      await expect.poll(() => note.count()).toBe(0)
      await page.evaluate(text => window.startRichPreview(text), text)
      await expect
        .poll(
          () =>
            page.evaluate(
              () =>
                document.querySelector('.message-code .message-code-note')?.textContent === '按代码显示'
                && !document.querySelector('.message-diagram, .message-content img'),
            ),
          { timeout: 15_000 },
        )
        .toBe(true)
    }
    expect(await page.evaluate(() => (window as unknown as { SVG_RAN?: boolean }).SVG_RAN)).toBeUndefined()
    expect(external).toEqual([])
  })
  it('zooms and pans a large Mermaid diagram, fits it again, and restores focus after closing the expanded view', async ({
    onTestFinished,
  }) => {
    const page = await openPage()
    onTestFinished(() => page.close())
    await page.evaluate(text => window.startRichPreview(text), architecture)
    const viewport = page.getByRole('region', { name: '图表画布', exact: true })
    await expectFittedDiagram(viewport)
    await viewport.hover()
    const image = viewport.getByRole('img', { name: 'Mermaid 图表', exact: true })
    const readScale = () => page.getByRole('status', { name: '缩放比例', exact: true }).innerText().then(parseFloat)
    const fit = await readScale()
    const imageHeight = () => image.evaluate(node => node.getBoundingClientRect().height)
    const fittedHeight = await imageHeight()
    const zoomIn = page.getByRole('button', { name: '放大', exact: true })
    await zoomIn.click()
    await expect.poll(imageHeight).toBeGreaterThan(fittedHeight)
    const enlarged = await readScale()
    expect(enlarged).toBeGreaterThan(fit)
    await page.getByRole('button', { name: '缩小', exact: true }).click()
    expect(await readScale()).toBeLessThan(enlarged)
    await zoomIn.click()
    await zoomIn.click()
    await expect.poll(() => viewport.evaluate(node => node.scrollHeight - node.clientHeight)).toBeGreaterThan(60)
    const before = await viewport.evaluate(node => node.scrollTop)
    const bounds = (await viewport.boundingBox())!
    const x = bounds.x + bounds.width / 2,
      y = bounds.y + bounds.height / 2
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x, y - 50, { steps: 6 })
    await page.mouse.up()
    await expect.poll(() => viewport.evaluate(node => node.scrollTop)).toBeGreaterThan(before)
    await page.getByRole('button', { name: '适应全图', exact: true }).click()
    await expectFittedDiagram(viewport)
    expect(await readScale()).toBe(fit)
    const expand = page.getByRole('button', { name: '展开图表', exact: true })
    const inlineSource = await image.getAttribute('src')
    await expand.click()
    const dialog = page.getByRole('dialog')
    const expandedViewport = dialog.getByRole('region', { name: '图表画布', exact: true })
    const expandedScale = () => dialog.getByRole('status', { name: '缩放比例', exact: true }).innerText().then(parseFloat)
    // The controls occupy part of the modal once the image loads. Wait for that viewport's fitted size.
    await dialog.getByRole('button', { name: '放大', exact: true }).waitFor()
    await expectFittedDiagram(expandedViewport)
    expect(await expandedViewport.getByRole('img').getAttribute('src')).toBe(inlineSource)
    await expandedViewport.press('0')
    await expect.poll(expandedScale).toBe(100)
    await expandedViewport.press('=')
    await expect.poll(expandedScale).toBeGreaterThan(100)
    await expandedViewport.press('f')
    await expectFittedDiagram(expandedViewport)
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
    expect(await expand.evaluate(node => node === document.activeElement)).toBe(true)

    await page.setViewportSize({ width: 390, height: 844 })
    await page.evaluate(() => window.startRichPreview('```mermaid\ngraph LR\n A((读)) --> B((写))\n```'))
    await expectFittedDiagram(viewport)
    await viewport.hover()
    const natural = await image.evaluate((element: HTMLImageElement) => element.naturalWidth)
    expect(await viewport.evaluate(element => element.clientWidth)).toBeGreaterThanOrEqual(natural)
    const picture = (await image.boundingBox())!
    expect(picture.width).toBeCloseTo(natural, 0)
    const controls = page.locator('.diagram-zoom-controls')
    expect(await controls.evaluate(element => getComputedStyle(element).opacity)).toBe('1')
    expect((await controls.boundingBox())!.y).toBeGreaterThanOrEqual(picture.y + picture.height - 1)
  })
  it.each(VISUAL_VIEWPORTS)('fits the inline and expanded diagram on $name in both themes', async viewport => {
    const context = await visualContext(browser, viewport)
    try {
      await mkdir('test-results/diagrams', { recursive: true })
      for (const theme of ['light', 'dark'] as const) {
        const page = await context.newPage()
        await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
        await page.goto(origin + '/test/preview-harness.html')
        await page.waitForFunction(() => typeof window.startRichPreview === 'function')
        await page.evaluate(
          ({ theme, text }) => {
            document.documentElement.dataset.theme = theme
            window.startRichPreview(text)
          },
          { theme, text: architecture },
        )
        if (viewport.touch) await page.getByRole('button', { name: '显示图表', exact: true }).click()
        await expectFittedDiagram(page.getByRole('region', { name: '图表画布', exact: true }))
        await noHorizontalOverflow(page)
        await page.mouse.move(0, 0)
        await page
          .locator('.message-content')
          .screenshot({ path: `test-results/diagrams/inline-${viewport.name}-${theme}.png`, animations: 'disabled' })
        await page.getByRole('button', { name: '展开图表', exact: true }).click()
        const dialog = page.getByRole('dialog')
        await expectFittedDiagram(dialog.getByRole('region', { name: '图表画布', exact: true }))
        await noHorizontalOverflow(page, dialog)
        await page.mouse.move(0, 0)
        await page.screenshot({ path: `test-results/diagrams/expanded-${viewport.name}-${theme}.png`, animations: 'disabled' })
        if (viewport.name === 'phone' && theme === 'light') {
          const scale = dialog.getByRole('status', { name: '缩放比例', exact: true })
          const fit = parseFloat(await scale.innerText())
          const box = (await dialog.getByRole('region', { name: '图表画布' }).boundingBox())!
          const x = box.x + box.width / 2,
            y = box.y + box.height / 2
          const cdp = await context.newCDPSession(page)
          await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchStart',
            touchPoints: [
              { x: x - 20, y },
              { x: x + 20, y },
            ],
          })
          await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchMove',
            touchPoints: [
              { x: x - 45, y },
              { x: x + 45, y },
            ],
          })
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
          await expect.poll(() => scale.innerText().then(parseFloat)).toBeGreaterThan(fit)
          await page.screenshot({ path: 'test-results/diagrams/expanded-phone-zoomed.png', animations: 'disabled' })
        }
        await page.close()
      }
    } finally {
      await context.close()
    }
  })
  it('resolves local Markdown images and relative file links without requesting network images', async () => {
    const requests: string[] = []
    page.on('request', request => {
      if (request.url().includes('example.invalid')) requests.push(request.url())
    })
    await page.evaluate(() =>
      window.startRichPreview(
        '![local](images/a.svg)\n\n[Open file](../b.md)\n\n![external](https://example.invalid/never.png)',
        false,
        true,
      ),
    )
    const local = page.getByRole('img', { name: 'local', exact: true })
    await local.waitFor()
    expect(await local.getAttribute('width')).toBe('100')
    expect(await local.getAttribute('height')).toBe('50')
    expect(await page.evaluate(() => window.previewImages)).toEqual(['docs/images/a.svg'])
    await page.getByRole('button', { name: 'Open file', exact: true }).click()
    expect(await page.evaluate(() => window.previewOpened)).toEqual(['b.md'])
    expect(await page.getByRole('link', { name: '外部图片：external', exact: true }).count()).toBe(1)
    expect(requests).toEqual([])
  })
  it('refuses active math DOM and unsafe TeX commands', async () => {
    await page.evaluate(() =>
      window.startRichPreview('$\\href{javascript:alert(1)}{click}$ $\\includegraphics{https://example.invalid/pixel}$'),
    )
    await page.locator('.message-math :is(code,.katex)').first().waitFor()
    expect(await page.locator('.message-math a,.message-math img,.message-math script').count()).toBe(0)
    const refused = await page.evaluate(() =>
      ['script', 'img', 'iframe'].map(name => {
        const root = document.createElement('span')
        root.append(document.createElement(name))
        return window.validatePreviewMath(root)
      }),
    )
    expect(refused).toEqual([false, false, false])
  })
  it('keeps the unfinished line of a streaming fence plain until it is finished', async () => {
    await page.evaluate(() => window.startRichPreview('```ts\nconst streamingValue = 37', true))
    await page.getByText('streamingValue', { exact: false }).waitFor()
    await page.waitForTimeout(400)
    expect(await page.locator('.syn-keyword').count()).toBe(0)
    await page.evaluate(() => window.startRichPreview('```ts\nconst streamingValue = 37\nconst more', true))
    await page.locator('.syn-keyword', { hasText: 'const' }).first().waitFor()
    expect(await page.locator('.syn-keyword', { hasText: 'const' }).count()).toBe(1)
    await page.evaluate(() => window.startRichPreview('```ts\nconst streamingValue = 37\n```', true))
    await page.locator('.syn-keyword').first().waitFor()
  })
  it('renders PDF canvas and selectable text using inclusive parent range reads', async () => {
    await open('pdf', pdf())
    await page.locator('.pdf-text-layer').getByText('Hello PDF', { exact: true }).waitFor()
    expect(await page.locator('.pdf-page canvas').evaluate(canvas => (canvas as HTMLCanvasElement).width)).toBeGreaterThan(0)
    const ranges = await page.evaluate(() => window.previewRanges)
    expect(ranges[0]).toEqual([0, 65535])
    expect(ranges.length).toBeGreaterThan(1)
    expect(ranges.some(([, end]) => end === pdf().length - 1)).toBe(true)
    await page.getByRole('searchbox', { name: '查找 PDF 文字', exact: true }).fill('Hello')
    await page.getByRole('button', { name: '1/1 匹配页', exact: true }).waitFor()
    expect(await page.evaluate(() => Reflect.get(window, 'PWNED'))).toBeUndefined()
    for (const [width, dark] of [
      [390, true],
      [768, false],
      [1440, false],
    ] as const) {
      await page.setViewportSize({ width, height: 900 })
      await page.emulateMedia({ colorScheme: dark ? 'dark' : 'light' })
      await page.locator('.pdf-text-layer').getByText('Hello PDF', { exact: true }).waitFor()
      await page.waitForFunction(() => {
        const canvas = document.querySelector('.pdf-page canvas') as HTMLCanvasElement | null
        if (!canvas || !canvas.width || !canvas.height) return false
        const viewport = canvas.closest('.pdf-scroll')!.getBoundingClientRect(),
          rect = canvas.getBoundingClientRect()
        if (rect.width > viewport.width || rect.top < viewport.top - 2) return false
        const pixels = canvas.getContext('2d')?.getImageData(0, 0, canvas.width, canvas.height).data
        return pixels?.some((value, index) => index % 4 !== 3 && value < 100)
      })
      await page.screenshot({ path: `test-results/documents/pdf-${width}-${dark ? 'dark' : 'light'}.png`, fullPage: false })
    }
  })
  it('releases a PDF worker when a document cannot be parsed', async () => {
    await open('pdf', pdf())
    await page.locator('.pdf-text-layer').getByText('Hello PDF', { exact: true }).waitFor()
    let created = false,
      closed = false
    page.once('worker', worker => {
      created = true
      worker.once('close', () => {
        closed = true
      })
    })
    await open('pdf', Array.from(strToU8('This is not a PDF document.')))
    await page.locator('.ui-notice').filter({ hasText: '无法显示这个 PDF，请下载或在 Mac 上打开。' }).waitFor()
    await page.locator('.pdf-text-layer').getByText('Hello PDF', { exact: true }).waitFor()
    expect(created).toBe(true)
    await expect.poll(() => closed).toBe(true)
  })
  it('ignores a valid old-frame page reply after replacing the document version', async () => {
    await open('pptx', presentation(3))
    await page.getByRole('status').filter({ hasText: '1 / 3 页' }).waitFor()
    await page.evaluate(() => {
      window.previewHoldPages = true
      window.previewDeferred = []
    })
    const deck = page.frameLocator('iframe[title="文档沙箱"]')
    await deck.locator('body').evaluate(body => {
      body.tabIndex = -1
      body.focus({ preventScroll: true })
    })
    await page.keyboard.press('ArrowRight')
    await expect.poll(() => page.evaluate(() => window.previewDeferred.length)).toBeGreaterThan(0)
    await page.evaluate(() => {
      window.previewHoldPages = false
    })
    await open('pptx', presentation(2))
    await page.getByRole('status').filter({ hasText: '1 / 2 页' }).waitFor()
    await page.evaluate(() => {
      window.previewDeferred.splice(0).forEach(deliver => deliver())
    })
    expect(await page.getByRole('status').filter({ hasText: '1 / 2 页' }).count()).toBe(1)
    expect(await page.getByRole('status').filter({ hasText: '2 / 3 页' }).count()).toBe(0)
  })
  it('lets a full diff reach the end of a long line, with its head still in view', async () => {
    const long = `const value = "${'x'.repeat(390)}" // END`
    const lines = Array.from({ length: 80 }, (_, index) => `line ${index}`)
    const after = [long, ...lines].join('\n') + '\n'
    for (const diff of [
      { path: 'src/new.ts', previous: 'none' as const, newText: after },
      { path: 'src/edit.ts', previous: 'text' as const, oldText: `first\n${lines.join('\n')}\n`, newText: after },
    ]) {
      await page.evaluate(file => {
        window.startFullDiff(file)
      }, diff)
      const reached = await page.locator('#diff-panel .diff-text', { hasText: '// END' }).evaluate(line => {
        const panel = document.getElementById('diff-panel')!
        const body = panel.querySelector<HTMLElement>('.diff-body')!
        body.scrollLeft = 1e6
        panel.scrollTop = 200
        const text = document.createRange()
        text.selectNodeContents(line)
        return {
          end: text.getBoundingClientRect().right - panel.getBoundingClientRect().right,
          head: panel.querySelector('.diff-file-head')!.getBoundingClientRect().top - panel.getBoundingClientRect().top,
          innerScroll: body.scrollHeight - body.clientHeight,
        }
      })
      expect(reached.end).toBeLessThanOrEqual(0)
      expect(reached.head).toBe(0)
      expect(reached.innerScroll).toBe(0)
    }
  })
})

import { chromium, type Browser, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { HarnessPlugin } from '@latch-code/sdk'
import { browserLaunchOptions, enrollBrowser } from './helpers/browser.ts'
import { noHorizontalOverflow, openSession } from './helpers/layout.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { visualContext, VISUAL_VIEWPORTS } from './helpers/visual.ts'

const OUTPUT = 'test-results/inline-svg'

/** A drawing as the guidance asks for one: a view box, the theme's variables, boxes, arrows with a marker and labels. */
const ARCHITECTURE = [
  '<svg viewBox="0 0 680 300" width="680" xmlns="http://www.w3.org/2000/svg">',
  '<title>Latch 请求路径</title>',
  '<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="var(--latch-muted)"/></marker></defs>',
  '<style>.box{fill:var(--latch-surface);stroke:var(--latch-border)}.label{font:500 14px system-ui,sans-serif;fill:var(--latch-text)}.note{font:12px system-ui,sans-serif;fill:var(--latch-muted)}.edge{stroke:var(--latch-muted);stroke-width:1.5;fill:none;marker-end:url(#arrow)}</style>',
  '<!-- clients -->',
  '<rect class="box" x="20" y="30" width="150" height="52" rx="10"/><text class="label" x="95" y="61" text-anchor="middle">桌面端</text>',
  '<rect class="box" x="20" y="124" width="150" height="52" rx="10"/><text class="label" x="95" y="155" text-anchor="middle">浏览器</text>',
  '<rect class="box" x="20" y="218" width="150" height="52" rx="10"/><text class="label" x="95" y="249" text-anchor="middle">手机</text>',
  '<rect x="265" y="106" width="150" height="88" rx="12" fill="var(--latch-surface)" stroke="var(--latch-chart-1)" stroke-width="2"/>',
  '<text class="label" x="340" y="144" text-anchor="middle">Host</text>',
  '<text class="note" x="340" y="166" text-anchor="middle">会话 · 权限 · 审计</text>',
  '<rect class="box" x="510" y="30" width="150" height="52" rx="10"/><text class="label" x="585" y="61" text-anchor="middle">Harness</text>',
  '<rect class="box" x="510" y="124" width="150" height="52" rx="10"/><text class="label" x="585" y="155" text-anchor="middle">模型服务</text>',
  '<rect class="box" x="510" y="218" width="150" height="52" rx="10"/><text class="label" x="585" y="249" text-anchor="middle">项目目录</text>',
  '<path class="edge" d="M170 56C220 56 218 128 263 134"/>',
  '<path class="edge" d="M170 150H263"/>',
  '<path class="edge" d="M170 244C220 244 218 172 263 166"/>',
  '<text class="note" x="216" y="141" text-anchor="middle">HTTP + SSE</text>',
  '<path class="edge" d="M415 134C460 128 462 56 508 56"/>',
  '<path class="edge" d="M415 150H508"/>',
  '<path class="edge" d="M415 166C460 172 462 244 508 244"/>',
  '<text class="note" x="462" y="141" text-anchor="middle">ACP</text>',
  '</svg>',
].join('\n')
const HALF = ARCHITECTURE.indexOf('<rect class="box" x="510"')
const OPENING = `这一轮把请求路径整理成了一张图：\n\n\`\`\`svg\n${ARCHITECTURE.slice(0, HALF)}`
const CLOSING = `${ARCHITECTURE.slice(HALF)}\n\`\`\`\n\nHost 是唯一的权威，客户端只经它到达 Harness。`

function gate() {
  let release!: () => void
  const waiting = new Promise<void>(resolve => {
    release = resolve
  })
  return { waiting, release }
}

describe('a drawing in a reply', () => {
  let host: TestHost, browser: Browser, sessionId: string, beacon: Server, beaconUrl: string
  const hits: string[] = []
  let step = gate()
  beforeAll(async () => {
    beacon = createServer((req, res) => {
      hits.push(req.url ?? '')
      res.end()
    })
    await new Promise<void>(resolve => beacon.listen(0, '127.0.0.1', resolve))
    beaconUrl = `http://127.0.0.1:${(beacon.address() as AddressInfo).port}`
    const plugin: HarnessPlugin = {
      id: 'inline-svg-fixture',
      name: '绘图测试',
      version: '1.0.0',
      description: '本地测试模型',
      activate(context) {
        context.registerProvider({
          id: 'drawings',
          name: 'Drawings',
          model: 'fixture',
          async *stream({ messages }) {
            const prompt = messages.findLast(message => message.role === 'user')?.content
            if (prompt === '画结构图') {
              yield { type: 'text', text: OPENING }
              await step.waiting
              yield { type: 'text', text: CLOSING }
            } else if (prompt === '画外链图') {
              yield {
                type: 'text',
                text: [
                  '外链的图只显示代码：',
                  '',
                  '```svg',
                  '<svg viewBox="0 0 100 40" xmlns="http://www.w3.org/2000/svg">',
                  `<image href="${beaconUrl}/image.png" width="100" height="40"/>`,
                  `<rect width="100" height="40" style="fill:url(${beaconUrl}/fill)"/>`,
                  `<use href="${beaconUrl}/sprite.svg#a"/>`,
                  '</svg>',
                  '```',
                ].join('\n'),
              }
            } else if (prompt === '画文件图') {
              yield { type: 'text', text: '图在文件里：\n\n![请求路径](flow.svg)\n\n不能画的文件仍是文件：\n\n![坏图](bad.svg)' }
            } else yield { type: 'text', text: `${OPENING}${CLOSING}` }
            yield { type: 'finish', reason: 'stop' }
          },
        })
      },
    }
    host = await startTestHost({ demo: false, plugins: [plugin] })
    await writeFile(join(host.workspaceRoot, 'flow.svg'), ARCHITECTURE.replace('Latch 请求路径', '文件里的请求路径'))
    await writeFile(
      join(host.workspaceRoot, 'bad.svg'),
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><image href="${beaconUrl}/file.png"/></svg>`,
    )
    ;({ sessionId } = await host.host.bridge.createTask({
      prompt: '开始',
      requestId: randomUUID(),
      mode: 'chat',
      model: { providerId: 'drawings', model: 'fixture' },
    }))
    for (let tries = 0; (await host.host.bridge.detail(sessionId)).summary.status !== 'idle'; tries++) {
      if (tries > 200) throw new Error('The first turn did not settle')
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    browser = await chromium.launch(browserLaunchOptions())
    await mkdir(OUTPUT, { recursive: true })
  })
  afterAll(async () => {
    await browser?.close()
    await host?.close()
    await new Promise(resolve => beacon?.close(resolve))
  })

  async function send(page: Page, prompt: string) {
    const input = page.getByRole('textbox', { name: '继续对话', exact: true })
    await input.fill(prompt)
    await input.press('Meta+Enter')
  }
  const lastReply = (page: Page) => page.locator('.turn-reply .message-content').last()

  it('shows code while the fence is open, the drawing once it closes, and code for a drawing that reaches out', async () => {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
    const page = await context.newPage()
    page.setDefaultTimeout(20_000)
    const outside: string[] = []
    page.on('request', request => {
      if (request.url().startsWith(beaconUrl)) outside.push(request.url())
    })
    try {
      await enrollBrowser(page, host)
      await openSession(page, sessionId)
      step = gate()
      await send(page, '画结构图')
      const reply = lastReply(page)
      await expect.poll(() => reply.locator('.message-code.is-open').textContent()).toContain('浏览器')
      expect(await reply.locator('.message-diagram, img').count()).toBe(0)
      step.release()
      const image = reply.getByRole('img', { name: 'Latch 请求路径', exact: true })
      await image.waitFor()
      expect(await image.getAttribute('src')).toMatch(/^blob:/u)
      expect(await reply.locator('.message-code').count()).toBe(0)
      expect(await page.locator('.transcript-content :is(svg foreignObject, svg text)').count()).toBe(0)
      await expect.poll(async () => (await host.host.bridge.detail(sessionId)).summary.status).toBe('idle')

      await send(page, '画外链图')
      await expect.poll(() => lastReply(page).locator('.message-code-note').textContent()).toBe('按代码显示')
      expect(await lastReply(page).locator('.message-diagram, img').count()).toBe(0)
      await expect.poll(async () => (await host.host.bridge.detail(sessionId)).summary.status).toBe('idle')

      await send(page, '画文件图')
      const file = lastReply(page).getByRole('img', { name: '文件里的请求路径', exact: true })
      await file.waitFor()
      expect(await file.getAttribute('src')).toMatch(/^blob:/u)
      // The file that cannot be drawn stays its chip once the frame refused it.
      await expect
        .poll(async () => [await lastReply(page).locator('.message-diagram').count(), await lastReply(page).getByText('坏图').count()])
        .toEqual([1, 1])
      await page.waitForTimeout(500)
      expect(outside).toEqual([])
      expect(hits).toEqual([])
    } finally {
      await context.close()
    }
  })

  it.each(VISUAL_VIEWPORTS.filter(viewport => viewport.name !== 'tablet'))(
    'draws the reply’s drawing on $name in both themes',
    async viewport => {
      const context = await visualContext(browser, viewport)
      try {
        const page = await context.newPage()
        page.setDefaultTimeout(20_000)
        await enrollBrowser(page, host)
        for (const theme of ['light', 'dark'] as const) {
          await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
          await page.reload()
          await openSession(page, sessionId)
          const reply = page.locator('.turn-reply .message-content').first()
          // A drawing is made as it nears the view. The page follows its end while the last reply's drawings come in, and
          // takes a script's scroll back; a wheel is the reader's, once the session stands at its end.
          const transcript = page.locator('.transcript')
          const top = () => transcript.evaluate(element => element.scrollTop)
          await expect.poll(top).toBeGreaterThan(0)
          await transcript.hover()
          await page.mouse.wheel(0, -10_000)
          await expect.poll(top).toBe(0)
          // Touch screens show the source first, as for Mermaid, and draw on request.
          if (viewport.touch) await reply.getByRole('button', { name: '显示图表', exact: true }).click()
          const image = reply.getByRole('img', { name: 'Latch 请求路径', exact: true })
          // The page gives a drawing five seconds; the first one on a slow computer takes more than a poll's one.
          await expect
            .poll(() => image.evaluate((element: HTMLImageElement) => element.complete && element.naturalWidth), { timeout: 6_000 })
            .toBe(680)
          // The Host box is filled with var(--latch-surface): the theme's value is in the drawing itself.
          const surface = await image.evaluate((element: HTMLImageElement) => {
            const canvas = document.createElement('canvas')
            canvas.width = 680
            canvas.height = 300
            const context = canvas.getContext('2d')!
            context.drawImage(element, 0, 0, 680, 300)
            return Array.from(context.getImageData(340, 124, 1, 1).data.slice(0, 3))
          })
          expect(surface).toEqual(theme === 'dark' ? [33, 33, 38] : [243, 243, 246])
          await noHorizontalOverflow(page)
          await page.mouse.move(0, 0)
          await reply.screenshot({ path: `${OUTPUT}/${viewport.name}-${theme}.png`, animations: 'disabled' })
        }
      } finally {
        await context.close()
      }
    },
  )
})

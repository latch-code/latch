import { _electron, chromium, type ElectronApplication } from '@playwright/test'
import { createSocket } from 'node:dgram'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { HarnessPlugin } from '@latch-code/sdk'
import { desktopShellEnvironment } from '@latch-code/host/desktop-host'
import { writeHostState } from '@latch-code/host/host-state'
import { latchEnv } from '@latch-code/host/env'
import { startTestHost } from './helpers/host.ts'
import { browserLaunchOptions, enrollBrowser } from './helpers/browser.ts'
import { openSession, closeActiveFile, settleShell } from './helpers/layout.ts'

async function beacon() {
  let requests = 0,
    datagrams = 0
  const http = createServer((_req, res) => {
    requests++
    res.end('unexpected')
  })
  const udp = createSocket('udp4')
  udp.on('message', () => {
    datagrams++
  })
  await Promise.all([
    new Promise<void>(done => http.listen(0, '127.0.0.1', done)),
    new Promise<void>(done => udp.bind(0, '127.0.0.1', done)),
  ])
  const address = http.address()
  if (!address || typeof address === 'string') throw new Error('Missing local address')
  return {
    origin: `http://127.0.0.1:${address.port}`,
    udpPort: udp.address().port,
    requests: () => requests,
    datagrams: () => datagrams,
    close: async () => {
      http.closeAllConnections()
      await Promise.all([new Promise<void>(done => http.close(() => done())), new Promise<void>(done => udp.close(done))])
    },
  }
}
const html = (origin: string) => `<!doctype html><html><head>
<meta http-equiv="refresh" content="0;url=${origin}/refresh"><base href="${origin}/">
<link rel="preconnect" href="${origin}"><style>body{font-family:system-ui;padding:24px}h1{font-size:24px}</style>
</head><body><h1>Local HTML slides</h1><p id="status">Static content</p>
<img src="${origin}/image" onerror="document.getElementById('status').textContent='Event ran'">
<iframe src="${origin}/frame"></iframe><a href="https://example.invalid/document-link">Document link</a>
<script src="${origin}/external.js"></script><script>
document.getElementById('status').textContent='Scripts ran';
try{parent.document.body.dataset.previewEscape='yes'}catch{}
fetch('${origin}/fetch').catch(()=>{});try{new WebSocket('${origin.replace('http:', 'ws:')}/socket')}catch{}
const img=new Image();img.src='${origin}/script-image';document.body.append(img);
fetch('latch://app/link/api/snapshot').then(()=>{document.body.dataset.hostAccess='yes'}).catch(()=>{});
setTimeout(()=>{document.body.dataset.settled='yes'},250);
</script></body></html>`
const deck = `<!doctype html><html><head><style>html,body{margin:0;overflow:hidden;height:100%;background:#000;color:#fff}
#stage{position:absolute;left:50%;top:50%;width:1280px;height:720px}.slide{display:none}.slide.active{display:block}</style></head><body>
<div id="stage"><section class="slide active"><h1>First slide</h1></section><section class="slide"><h1>Second slide</h1></section></div><script>
const all=[...document.querySelectorAll('.slide')];let at=0;
function fit(){const s=Math.min(innerWidth/1280,innerHeight/720);document.getElementById('stage').style.transform='translate(-50%,-50%) scale('+s+')'}
document.addEventListener('DOMContentLoaded',fit);addEventListener('resize',fit);
document.addEventListener('keydown',e=>{if(e.key!=='ArrowRight')return;at=Math.min(all.length-1,at+1);all.forEach((s,i)=>s.classList.toggle('active',i===at))});
</script></body></html>`
const plain = `<!doctype html><html><head><style>body{font-family:system-ui;padding:24px}</style></head><body><h1>Plain HTML</h1><p>Static document without scripts</p></body></html>`
const prototype = `<!doctype html><html><head><style>
html,body{margin:0;height:100%;background:#0b0c0e;color:#eff0f2;font-family:system-ui}
header{padding:12px 16px;background:#141518;border-bottom:1px solid rgba(255,255,255,.1)}
main{padding:16px}
nav{position:fixed;left:50%;bottom:12px;transform:translateX(-50%);padding:6px 12px;border-radius:999px;background:#1d2026}
</style></head><body>
<header>Prototype header <svg width="8" height="8"><defs><symbol id="dot" viewBox="0 0 8 8"><circle cx="4" cy="4" r="3" fill="#fff"/></symbol></defs><use id="dot-use" href="#dot"/></svg></header>
<main id="stage"></main>
<nav><button id="toggle-btn" type="button">Switch</button></nav>
<script>
const initial = localStorage.getItem('theme') || 'dark';
localStorage.setItem('theme', initial);
sessionStorage.setItem('view', 'compare');
document.cookie = 'mode=room';
history.replaceState({ v: 1 }, '', '/variant/d');
const render = (label) => {
  document.getElementById('stage').innerHTML =
    '<article id="rendered">' + label + ' · ' + localStorage.getItem('theme') + ' · ' + sessionStorage.getItem('view') + ' · ' + document.cookie + '</article>';
};
document.getElementById('toggle-btn').onclick = () => {
  localStorage.setItem('theme', 'light');
  render('Switched prototype');
};
render('Interactive prototype rendered');
</script></body></html>`
async function fixture(origin: string, manual = false) {
  const plugin: HarnessPlugin = {
    id: 'html-fixture',
    name: 'HTML fixture',
    version: '1',
    description: '',
    activate(ctx) {
      ctx.registerProvider({
        id: 'html',
        name: 'Fixture',
        model: 'fixture',
        async *stream() {
          yield {
            type: 'text',
            text: '[slides.html](slides.html) [deck.html](deck.html) [hang.html](hang.html) [plain.html](plain.html) [prototype.html](prototype.html)',
          }
          yield { type: 'finish', reason: 'stop' }
        },
      })
    },
  }
  const host = await startTestHost({ demo: false, plugins: [plugin], ...(manual ? { presenceMode: 'manual' } : {}) })
  await writeFile(join(host.workspaceRoot, 'slides.html'), html(origin))
  await writeFile(join(host.workspaceRoot, 'deck.html'), deck)
  await writeFile(join(host.workspaceRoot, 'plain.html'), plain)
  await writeFile(join(host.workspaceRoot, 'prototype.html'), prototype)
  await writeFile(
    join(host.workspaceRoot, 'hang.html'),
    '<!doctype html><html><body><p>Hanging page</p><script>while(1);</script></body></html>',
  )
  const { sessionId } = await host.host.bridge.createTask({
    prompt: 'Preview HTML',
    requestId: randomUUID(),
    mode: 'chat',
    model: { providerId: 'html', model: 'fixture' },
  })
  await expect.poll(async () => (await host.host.bridge.detail(sessionId)).summary.status).toBe('idle')
  return { host, sessionId }
}
describe('opaque HTML previews', () => {
  it('shows static HTML at phone, tablet and desktop widths without executing document scripts or loading resources', async () => {
    const counter = await beacon(),
      { host, sessionId } = await fixture(counter.origin)
    const browser = await chromium.launch(browserLaunchOptions())
    try {
      for (const [width, theme] of [
        [390, 'light'],
        [900, 'dark'],
        [1440, 'light'],
      ] as const) {
        const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: theme })
        const page = await context.newPage()
        page.setDefaultTimeout(15_000)
        try {
          await enrollBrowser(page, host, { name: `HTML ${width}`, scopes: ['admin'] })
          await openSession(page, sessionId)
          await page.getByRole('button', { name: '预览文件：slides.html', exact: true }).click()
          const preview = page.getByRole('region', { name: '文件预览', exact: true })
          const frame = page.frameLocator('iframe[title="文档预览"]')
          await frame.getByRole('heading', { name: 'Local HTML slides' }).waitFor()
          await frame.getByText('Static content', { exact: true }).waitFor()
          // Scripted pages tell the reader that scripts did not run and linked scripts were skipped, without offering an unavailable button.
          await preview.getByText('页面脚本没有运行。', { exact: false }).waitFor()
          await preview.getByText('页面引用的脚本或样式文件没有加载', { exact: false }).waitFor()
          await preview.getByText('只能在 Mac 上的 Latch 里运行页面脚本。', { exact: false }).waitFor()
          expect(await preview.getByRole('button', { name: '运行页面脚本', exact: true }).count()).toBe(0)
          expect(await preview.getByRole('note').count()).toBe(0)
          await preview.getByRole('button', { name: '文件操作', exact: true }).click()
          expect(await page.getByRole('menuitem', { name: /运行页面脚本/u }).count()).toBe(0)
          await page.keyboard.press('Escape')
          expect(await page.evaluate(() => document.body.dataset.previewEscape)).toBeUndefined()
          await settleShell(page)
          await page.evaluate(() => {
            window.open = url => {
              document.body.dataset.openedDocumentLink = String(url)
              return null
            }
          })
          await frame.getByRole('link', { name: 'Document link' }).click()
          await expect
            .poll(() => page.evaluate(() => document.body.dataset.openedDocumentLink))
            .toBe('https://example.invalid/document-link')
          expect(await preview.getByText('文档请求打开：', { exact: false }).count()).toBe(0)
          await preview.getByRole('button', { name: '源码', exact: true }).click()
          await preview.locator('.file-text').waitFor()
          await preview.getByRole('button', { name: '源码', exact: true }).click()
          await frame.getByText('Static content', { exact: true }).waitFor()
          await mkdir('test-results/html', { recursive: true })
          await page.screenshot({ path: `test-results/html/static-${width}-${theme}.png`, animations: 'disabled' })
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
          if (width === 1440) {
            // Pure static HTML stays quiet with no notice banner.
            await page.getByRole('button', { name: '预览文件：plain.html', exact: true }).click()
            await frame.getByRole('heading', { name: 'Plain HTML' }).waitFor()
            expect(await preview.locator('.ui-notice').count()).toBe(0)
            // Non-deck interactive HTML keeps same-document SVG fragment references and tells why its scripted stage is empty.
            await page.getByRole('button', { name: '预览文件：prototype.html', exact: true }).click()
            await frame.getByText('Prototype header', { exact: false }).waitFor()
            await preview.getByText('页面脚本没有运行。', { exact: false }).waitFor()
            const protoFrame = page.frames().find(item => item.url().includes('/preview-frame/html.html'))!
            expect(await protoFrame.locator('#dot-use').getAttribute('href')).toBe('#dot')
            expect(await protoFrame.locator('#stage').evaluate(el => el.children.length)).toBe(0)
          }
        } finally {
          await context.close()
        }
      }
      expect(counter.requests()).toBe(0)
      expect(counter.datagrams()).toBe(0)
    } finally {
      await browser.close()
      await host.close()
      await counter.close()
    }
  })
  it.skipIf(latchEnv(process.env, 'ELECTRON_E2E') !== '1' || process.platform !== 'darwin')(
    'runs explicitly enabled desktop scripts while blocking network, Host access, navigation and WebRTC UDP',
    async () => {
      const counter = await beacon(),
        { host, sessionId } = await fixture(counter.origin, true)
      const root = await mkdtemp(join(tmpdir(), 'latch-html-electron-'))
      let application: ElectronApplication | undefined
      try {
        const control = await chromium.launch(browserLaunchOptions())
        try {
          const controlPage = await control.newPage()
          await controlPage.evaluate(async port => {
            const pc = new RTCPeerConnection({ iceServers: [{ urls: `stun:127.0.0.1:${port}` }] })
            pc.createDataChannel('control')
            await pc.setLocalDescription(await pc.createOffer())
            await new Promise(done => setTimeout(done, 1500))
            pc.close()
          }, counter.udpPort)
          expect(counter.datagrams()).toBeGreaterThan(0)
        } finally {
          await control.close()
        }
        const controlDatagrams = counter.datagrams()
        await writeHostState(host.dataDir, {
          version: 2,
          pid: process.pid,
          hostId: host.host.hostId,
          instanceId: host.host.instanceId,
          socketPath: host.host.socketPath,
          loopbackOrigin: host.host.loopbackOrigin,
          tlsOrigin: host.host.tlsOrigin ?? null,
          startedAt: new Date().toISOString(),
          dataDir: host.dataDir,
        })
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
        })
        const page = await application.firstWindow()
        page.setDefaultTimeout(20_000)
        // The first connection on a Host with no enrolled device takes no confirmation.
        await page.getByRole('button', { name: '继续', exact: true }).click()
        await page.locator('.app-shell[data-connection="connected"]').waitFor()
        expect(host.presence.requests).toHaveLength(0)
        await openSession(page, sessionId)
        await page.getByRole('button', { name: '预览文件：slides.html', exact: true }).click()
        const preview = page.getByRole('region', { name: '文件预览', exact: true })
        await page.frameLocator('iframe').getByText('Static content', { exact: true }).waitFor()
        await settleShell(page)
        await application.evaluate(({ shell, dialog }) => {
          const state = { opened: [] as string[], dialogs: 0 }
          Object.assign(globalThis, { documentLinks: state })
          shell.openExternal = async url => {
            state.opened.push(url)
          }
          dialog.showMessageBox = (async () => {
            state.dialogs++
            return { response: 1, checkboxChecked: false }
          }) as typeof dialog.showMessageBox
        })
        const link = page.frameLocator('iframe').getByRole('link', { name: 'Document link' })
        await link.evaluate(element => element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })))
        const links = () =>
          application!.evaluate(() => (globalThis as unknown as { documentLinks: { opened: string[]; dialogs: number } }).documentLinks)
        expect(await links()).toEqual({ opened: [], dialogs: 0 })
        await link.click()
        await expect.poll(async () => (await links()).opened).toEqual(['https://example.invalid/document-link'])
        expect((await links()).dialogs).toBe(0)
        await page.evaluate(() => window.open('https://example.invalid/programmatic'))
        await expect.poll(async () => (await links()).dialogs).toBe(1)
        expect((await links()).opened).toEqual(['https://example.invalid/document-link'])
        await preview.getByRole('button', { name: '文件操作', exact: true }).click()
        await page.getByRole('menuitem', { name: /运行页面脚本/u }).click()
        await page.frameLocator('iframe').getByText('Scripts ran', { exact: true }).waitFor()
        const frame = page.frames().find(frame => frame.url().startsWith('latch-frame://preview/html-script.html'))!
        await expect.poll(() => frame.evaluate(() => document.body.dataset.settled)).toBe('yes')
        expect(await frame.evaluate(() => document.body.dataset.hostAccess)).toBeUndefined()
        expect(await page.evaluate(() => document.body.dataset.previewEscape)).toBeUndefined()
        // Exercise the platform policy using the original top-level constructor, independently of frame deletion.
        expect(
          await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.getWebRTCIPHandlingPolicy()),
        ).toBe('disable_non_proxied_udp')
        await page.evaluate(async port => {
          const pc = new RTCPeerConnection({
            iceServers: [
              { urls: `stun:127.0.0.1:${port}` },
              { urls: `turn:127.0.0.1:${port}?transport=udp`, username: 'fixture', credential: 'fixture' },
            ],
          })
          pc.createDataChannel('fixture')
          await pc.setLocalDescription(await pc.createOffer())
          await new Promise(done => setTimeout(done, 3000))
          pc.close()
        }, counter.udpPort)
        expect(counter.datagrams()).toBe(controlDatagrams)
        expect(counter.requests()).toBe(0)
        await closeActiveFile(page)
        await page.getByRole('button', { name: '预览文件：slides.html', exact: true }).click()
        await page.frameLocator('iframe').getByText('Scripts ran', { exact: true }).waitFor()
        const reopened = page.frames().find(frame => frame.url().startsWith('latch-frame://preview/html-script.html'))!
        await reopened
          .evaluate(origin => {
            location.href = `${origin}/self-navigation`
          }, counter.origin)
          .catch(() => undefined)
        await page.waitForTimeout(400)
        expect(counter.requests()).toBe(0)
        expect(page.url()).toBe('latch://app/link/')
        await mkdir('test-results/html', { recursive: true })
        await page.screenshot({ path: 'test-results/html/desktop-scripts.png', animations: 'disabled' })
        // A non-deck interactive prototype also offers the inline Run page scripts button, and ephemeral storage/cookie/history shims keep its scripts from crashing in the opaque frame.
        await page.getByRole('button', { name: '预览文件：prototype.html', exact: true }).click()
        await page.frameLocator('iframe').getByText('Prototype header', { exact: false }).waitFor()
        await preview.getByText('页面脚本没有运行。', { exact: false }).waitFor()
        // The notice fits cleanly inside the preview without pushing the sandbox past the panel height.
        expect(
          await page.evaluate(() => {
            const body = document.querySelector('.file-preview-body') as HTMLElement
            const notice = document.querySelector('.html-preview > .ui-notice') as HTMLElement
            return body.scrollHeight <= body.clientHeight + 1 && Number.parseFloat(getComputedStyle(notice).marginLeft) > 0
          }),
        ).toBe(true)
        await page.screenshot({ path: 'test-results/html/desktop-prototype-static.png', animations: 'disabled' })
        await preview.getByRole('button', { name: '运行页面脚本', exact: true }).click()
        await preview.getByText('页面脚本没有运行', { exact: false }).waitFor({ state: 'detached' })
        await page
          .frameLocator('iframe')
          .getByText('Interactive prototype rendered · dark · compare · mode=room', { exact: true })
          .waitFor()
        const protoScriptFrame = page.frames().find(item => item.url().startsWith('latch-frame://preview/html-script.html'))!
        expect(await protoScriptFrame.evaluate(() => self.origin)).toBe('null')
        await page.frameLocator('iframe').getByRole('button', { name: 'Switch', exact: true }).click()
        await page.frameLocator('iframe').getByText('Switched prototype · light · compare · mode=room', { exact: true }).waitFor()
        await page.screenshot({ path: 'test-results/html/desktop-prototype-scripts.png', animations: 'disabled' })
        // Reopening keeps the file's script preference, while ephemeral storage starts clean every time.
        await closeActiveFile(page)
        await page.getByRole('button', { name: '预览文件：prototype.html', exact: true }).click()
        await page
          .frameLocator('iframe')
          .getByText('Interactive prototype rendered · dark · compare · mode=room', { exact: true })
          .waitFor()
        // A deck offers its scripts where it shows, and running them hands it the keyboard.
        await page.getByRole('button', { name: '预览文件：deck.html', exact: true }).click()
        await page.frameLocator('iframe').getByText('First slide', { exact: true }).waitFor()
        await preview.getByRole('button', { name: '运行页面脚本', exact: true }).click()
        await preview.getByText('页面脚本没有运行', { exact: false }).waitFor({ state: 'detached' })
        await page.frameLocator('iframe').getByText('First slide', { exact: true }).waitFor()
        await page.screenshot({ path: 'test-results/html/desktop-deck.png', animations: 'disabled' })
        await page.keyboard.press('ArrowRight')
        await page.frameLocator('iframe').getByText('Second slide', { exact: true }).waitFor()
        // A page that never finishes starting is called stopped, not left looking loaded.
        await page.getByRole('button', { name: '预览文件：hang.html', exact: true }).click()
        await page.frameLocator('iframe').getByText('Hanging page', { exact: true }).waitFor()
        await preview.getByRole('button', { name: '文件操作', exact: true }).click()
        await page.getByRole('menuitem', { name: /运行页面脚本/u }).click()
        await preview.getByText('文档预览已停止', { exact: false }).waitFor({ timeout: 30_000 })
      } finally {
        await application?.close()
        await host.close()
        await counter.close()
        await rm(root, { recursive: true, force: true })
      }
    },
  )
})

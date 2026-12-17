import { _electron, type ElectronApplication } from '@playwright/test'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, mkdtemp, open, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it, type TestContext } from 'vitest'
import { writeHostState } from '@latch-code/host/host-state'
import { desktopShellEnvironment } from '@latch-code/host/desktop-host'
import type { HarnessPlugin, ModelMessage } from '@latch-code/sdk'
import { latchEnv } from '@latch-code/host/env'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { openSession } from './helpers/layout.ts'
import { promptSelection, promptValue, setPromptSelection } from './helpers/prompt.ts'

async function openDesktop({ onTestFinished }: TestContext, plugin?: HarnessPlugin, now = Date.now) {
  const root = await mkdtemp(join(tmpdir(), 'latch-electron-attachment-'))
  let application: ElectronApplication | undefined
  let fixture: TestHost | undefined
  onTestFinished(async () => {
    await application?.close()
    await fixture?.close()
    await rm(root, { recursive: true, force: true })
  })
  fixture = await startTestHost({
    ...(plugin ? { demo: false, plugins: [plugin] } : {}),
    now,
    presenceMode: 'manual',
    uiDir: resolve(process.env.LATCH_E2E_UI_DIR ?? 'dist/web'),
  })
  const host = fixture.host
  await writeHostState(fixture.dataDir, {
    version: 2,
    pid: process.pid,
    hostId: host.hostId,
    instanceId: host.instanceId,
    socketPath: host.socketPath,
    loopbackOrigin: host.loopbackOrigin,
    tlsOrigin: host.tlsOrigin ?? null,
    startedAt: new Date().toISOString(),
    dataDir: fixture.dataDir,
  })
  application = await _electron.launch({
    args: [
      resolve('apps/desktop/src/main.cjs'),
      `--latch-host-state=${join(fixture.dataDir, 'host.json')}`,
      `--latch-user-data=${join(root, 'electron')}`,
      '--latch-onboarding=done',
      '--use-mock-keychain',
    ],
    cwd: process.cwd(),
    env: Object.fromEntries(
      Object.entries(desktopShellEnvironment(process.env)).filter((entry): entry is [string, string] => entry[1] !== undefined),
    ),
    timeout: 30000,
  })
  const page = await application.firstWindow()
  page.setDefaultTimeout(20000)
  // The first connection on a Host with no enrolled device takes no confirmation.
  await page.getByRole('button', { name: '继续', exact: true }).click()
  await page.locator('.app-shell[data-connection="connected"]').waitFor()
  expect(fixture.presence.requests).toHaveLength(0)
  const composer = page.getByRole('region', { name: '新会话', exact: true }).locator('form')
  return { page, application, composer, root, fixture }
}

function attachmentReceiver(receive: (messages: ModelMessage[]) => void | Promise<void>): HarnessPlugin {
  return {
    id: 'electron-attachment',
    name: 'test',
    version: '1',
    description: '',
    activate(ctx) {
      ctx.registerProvider({
        id: 'visual',
        name: 'Fixture',
        model: 'fixture',
        modelCapabilities: { fixture: { vision: true } },
        async *stream({ messages }) {
          await receive(messages)
          yield { type: 'text', text: '桌面附件已收到' }
          yield { type: 'finish', reason: 'stop' }
        },
      })
    },
  }
}

async function digest(path: string) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

describe.skipIf(latchEnv(process.env, 'ELECTRON_E2E') !== '1' || process.platform !== 'darwin')('desktop composer attachments', () => {
  it('pastes long plain text from the Edit menu as one undoable change', async context => {
    const { application, composer } = await openDesktop(context)
    const input = composer.getByRole('textbox', { name: '新会话消息', exact: true })
    await input.fill('before item after')
    await expect.poll(() => promptValue(input)).toBe('before item after')
    await setPromptSelection(input, 7, 11)
    expect(await promptSelection(input)).toEqual({ from: 7, to: 11, head: 11 })
    const log = '测试日志\n'.repeat(500)
    const accelerator = await application.evaluate(({ BrowserWindow, Menu }, text) => {
      const target = BrowserWindow.getAllWindows().find(window => window.webContents.getURL() === 'latch://app/link/')!
      target.focus()
      const contents = target.webContents
      // Invoke the actual menu action, with the native paste replaced by a paste event from an isolated clipboard.
      contents.pasteAndMatchStyle = () => {
        void contents.executeJavaScript(`{
          const data = new DataTransfer();
          data.setData('text/plain', ${JSON.stringify(text)});
          document.activeElement?.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
        }`)
      }
      const item = Menu.getApplicationMenu()!.getMenuItemById('paste-plain-text')!
      item.click()
      return item.accelerator
    }, log)
    expect(accelerator).toBe('Command+Shift+V')
    await expect.poll(async () => (await promptValue(input)).length).toBe(log.length + 'before  after'.length)
    expect(await promptValue(input)).toBe(`before ${log} after`)
    expect(await promptSelection(input)).toEqual({ from: 7 + log.length, to: 7 + log.length, head: 7 + log.length })
    expect(await composer.locator('.attachment-draft').count()).toBe(0)
    await input.press('Meta+z')
    expect(await promptValue(input)).toBe('before item after')
  })

  it('plays a draft and sent recording in place and opens a private image above the JSON limit', async context => {
    let sentBytes = 0
    const plugin = attachmentReceiver(messages => {
      const image = messages.flatMap(message => message.attachments ?? []).find(item => item.type === 'image')
      if (image?.type === 'image') sentBytes = Buffer.from(image.data, 'base64').length
    })
    const { page, composer } = await openDesktop(context, plugin)
    const image = Buffer.concat([await page.screenshot({ animations: 'disabled' }), Buffer.alloc(2 * 1024 * 1024)])
    // A second of silence in an 8 kHz mono WAV. Exercise both a local blob and the desktop's private content protocol.
    const header = Buffer.from('52494646a43e000057415645666d74201000000001000100401f0000803e00000200100064617461803e0000', 'hex')
    await composer.getByLabel('选择附件').setInputFiles([
      { name: 'large.png', mimeType: 'image/png', buffer: image },
      { name: 'silent.wav', mimeType: 'audio/wav', buffer: Buffer.concat([header, Buffer.alloc(16000)]) },
    ])
    const checkAudio = async () => {
      const dialog = page.getByRole('dialog', { name: 'silent.wav', exact: true })
      await expect.poll(() => dialog.locator('audio').evaluate((el: HTMLAudioElement) => el.duration)).toBe(1)
      expect(await page.getByRole('region', { name: '文件预览', exact: true }).count()).toBe(0)
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'detached' })
    }
    await composer.getByRole('button', { name: 'silent.wav', exact: true }).click()
    await checkAudio()
    await expect.poll(() => composer.getByRole('button', { name: 'large.png', exact: true }).isEnabled(), { timeout: 15000 }).toBe(true)
    await expect
      .poll(() => composer.locator('.attachment-draft img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0))
      .toBe(true)
    await composer.getByRole('button', { name: '发送', exact: true }).click()
    await page.getByText('桌面附件已收到', { exact: true }).waitFor()
    expect(sentBytes).toBe(image.length)
    await page
      .locator('.message-user')
      .getByRole('button', { name: /^silent\.wav /u })
      .click()
    await checkAudio()
    const sent = page.locator('.message-user').getByRole('button', { name: /^large\.png/u })
    await expect.poll(() => sent.locator('img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true)
    await sent.click()
    const picture = page.getByRole('dialog', { name: 'large.png', exact: true })
    await expect
      .poll(() =>
        picture
          .getByRole('img', { name: 'large.png', exact: true })
          .evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0),
      )
      .toBe(true)
    expect(await picture.evaluate(element => element.matches('.picture-viewer:modal'))).toBe(true)
    await picture.getByRole('button', { name: '在文件中打开', exact: true }).click()
    const preview = page.getByRole('region', { name: '文件预览', exact: true })
    await expect.poll(() => preview.locator('img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true)
    expect(page.url()).toBe('latch://app/link/')
    await mkdir('test-results/attachments', { recursive: true })
    await page.screenshot({ path: 'test-results/attachments/electron-private-image.png', animations: 'disabled' })
  })

  it('previews a phone upload in the desktop queue editor before the message is sent', async context => {
    let release!: () => void
    const waiting = new Promise<void>(done => {
      release = done
    })
    const { page, fixture } = await openDesktop(
      context,
      attachmentReceiver(() => waiting),
    )
    try {
      const phone = await fixture.enroll({ name: '上传手机', scopes: ['view', 'run'] })
      const { sessionId } = await phone.json<{ sessionId: string }>('tasks', {
        body: {
          requestId: randomUUID(),
          harnessId: 'standard',
          model: { providerId: 'visual', model: 'fixture' },
          prompt: '先检查当前布局',
        },
      })
      await openSession(page, sessionId)
      // Only the phone uploads this file. The Electron renderer has no draft blob for it.
      const png = Buffer.from(
        await page.evaluate(() => {
          const canvas = document.createElement('canvas')
          canvas.width = 1280
          canvas.height = 800
          const draw = canvas.getContext('2d')!
          draw.scale(10, 10)
          draw.fillStyle = '#315568'
          draw.fillRect(0, 0, 128, 80)
          draw.fillStyle = 'white'
          draw.fillRect(12, 20, 72, 8)
          draw.fillRect(12, 48, 100, 4)
          return canvas.toDataURL('image/png').split(',')[1]
        }),
        'base64',
      )
      const metadata = { requestId: randomUUID(), sessionId, name: 'phone.png', size: png.length, selection: { harnessId: 'standard' } }
      const { attachment } = await phone.json<{ attachment: { id: string } }>('attachments', {
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          'x-latch-attachment': Buffer.from(JSON.stringify(metadata)).toString('base64url'),
        },
        rawBody: png,
      })
      await phone.json(`tasks/${sessionId}/prompt`, {
        body: { requestId: randomUUID(), prompt: '再按手机截图检查按钮', queue: true, attachmentIds: [attachment.id] },
      })
      const queue = page.getByRole('region', { name: '排队发送', exact: true })
      const expand = queue.getByRole('button', { name: '展开排队消息', exact: true, expanded: false })
      await expand.waitFor()
      expect(await queue.getByRole('listitem').count()).toBe(0)
      await expand.click()
      await queue.getByRole('button', { name: '编辑', exact: true }).click()
      const editor = page.getByRole('form', { name: '正在编辑排队消息', exact: true })
      const tile = editor.getByRole('button', { name: /^phone\.png /u })
      await expect
        .poll(() => tile.locator('img').evaluate((img: HTMLImageElement) => [img.naturalWidth, img.naturalHeight]))
        .toEqual([360, 225])
      await editor.screenshot({ path: 'test-results/attachments/electron-queued-phone-image.png', animations: 'disabled' })
      await tile.click()
      const viewer = page.getByRole('dialog', { name: 'phone.png', exact: true })
      await expect
        .poll(() => viewer.getByRole('img', { name: 'phone.png', exact: true }).evaluate((img: HTMLImageElement) => img.naturalWidth))
        .toBe(1280)
      await page.keyboard.press('Escape')
      await viewer.waitFor({ state: 'hidden' })
      await editor.getByRole('button', { name: '取消', exact: true }).click()
      release()
      await queue.waitFor({ state: 'hidden' })
      await expect
        .poll(() => page.locator('.message-user .message-attachments img').evaluate((img: HTMLImageElement) => img.naturalWidth))
        .toBe(360)
    } finally {
      release()
    }
  })

  it('delivers a 51 MiB MOV by path and downloads the same bytes after its preview handle expires', async context => {
    let received: ModelMessage | undefined
    const plugin = attachmentReceiver(messages => {
      received = messages.find(message => message.role === 'user')
    })
    let hostClockOffset = 0
    const { page, composer, application, root } = await openDesktop(context, plugin, () => Date.now() + hostClockOffset)
    const movie = join(root, 'ScreenRecording.MOV')
    const size = 51 * 1024 * 1024
    const file = await open(movie, 'wx')
    try {
      // A distinct byte in each part makes a missing or repeated part detectable even in a sparse file.
      await file.truncate(size)
      await file.write(Buffer.from('0000001466747970717420200000000071742020', 'hex'))
      for (let mib = 1; mib < 51; mib += 8) await file.write(Buffer.from([mib]), 0, 1, mib * 1024 * 1024)
    } finally {
      await file.close()
    }
    const expected = await digest(movie)
    const parts: number[] = []
    page.on('response', response => {
      const part = /\/attachments\/uploads\/[^/]+\/parts\/(\d+)$/u.exec(response.url())
      if (part && response.ok() && response.request().method() === 'PUT') parts.push(Number(part[1]))
    })
    await composer.getByLabel('选择附件').setInputFiles(movie)
    await composer
      .locator('.attachment-draft[data-state="ready"]')
      .getByLabel('ScreenRecording.MOV', { exact: true })
      .waitFor({ timeout: 40_000 })
    expect(parts).toEqual([0, 1, 2, 3, 4, 5, 6])
    await composer.getByRole('button', { name: '发送', exact: true }).click()
    await page.getByText('桌面附件已收到', { exact: true }).waitFor()
    expect(received?.content).toContain('video/quicktime')
    const delivered = received?.content.match(/：(\/[^\n]+\/ScreenRecording\.MOV)$/mu)?.[1]
    expect(delivered).toBeDefined()
    expect(delivered).not.toBe(movie)
    expect(await digest(delivered!)).toBe(expected)

    // Keep the download in this test's temporary directory, without presenting the system save panel.
    const saved = join(root, 'downloaded.MOV')
    await application.evaluate(({ BrowserWindow }, destination) => {
      const window = BrowserWindow.getAllWindows().find(item => item.webContents.getURL() === 'latch://app/link/')!
      window.webContents.session.on('will-download', (_event, item) => item.setSavePath(destination))
    }, saved)
    await page.locator('.message-user').getByRole('button', { name: 'ScreenRecording.MOV 51 MB', exact: true }).click()
    const preview = page.getByRole('region', { name: '文件预览', exact: true })
    await preview.getByRole('button', { name: '文件操作', exact: true }).click()
    // Let the ten-minute handle lapse while the pane stays open. Only the Host's clock advances.
    hostClockOffset = 11 * 60_000
    await Promise.all([
      page.waitForResponse(response => /\/attachments\/[^/]+\/resolve$/u.test(response.url()) && response.ok()),
      page.getByRole('menuitem', { name: '下载文件', exact: true }).click(),
    ])
    await expect.poll(async () => (await stat(saved).catch(() => undefined))?.size, { timeout: 30_000 }).toBe(size)
    expect(await digest(saved)).toBe(expected)
  })
})

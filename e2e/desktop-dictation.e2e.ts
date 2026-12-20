import { _electron, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { desktopShellEnvironment } from '@latch-code/host/desktop-host'
import { latchEnv } from '@latch-code/host/env'
import { writeHostState } from '@latch-code/host/host-state'
import { expect, it } from 'vitest'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { promptValue, setPromptSelection } from './helpers/prompt.ts'

const enabled = latchEnv(process.env, 'ELECTRON_E2E') === '1' && process.platform === 'darwin'
const part = '假转写片段'
const final = '这是本机听写的文字。'
const recognizeSyntheticMandarin = process.env.LATCH_E2E_DICTATION_AUDIO === '1'
const results = 'test-results/voice-two-line'
const run = promisify(execFile)

async function waitForWorkbenchFocus(application: ElectronApplication, canRestoreFocus: boolean) {
  await application.evaluate(async ({ app, BrowserWindow }, mayFocus) => {
    const window = BrowserWindow.getAllWindows().find(item => item.webContents.getURL().startsWith('latch://app/link/'))!
    if (mayFocus && !window.isVisible()) window.show()
    const deadline = Date.now() + 8000
    let retryAt = 0
    let attempts = 0
    while (!window.isFocused() || !window.webContents.isFocused()) {
      const now = Date.now()
      if (now >= deadline) {
        throw new Error(`The Latch workbench did not take focus (window=${window.isFocused()}, contents=${window.webContents.isFocused()})`)
      }
      if (mayFocus && now >= retryAt && attempts < 4) {
        attempts += 1
        retryAt = now + 200
        if (!window.isFocused()) {
          app.focus({ steal: true })
          window.focus()
        } else {
          window.webContents.focus()
        }
      }
      await new Promise(done => setTimeout(done, 25))
    }
  }, canRestoreFocus)
}

async function clickDictation(application: ElectronApplication, target: Locator) {
  await waitForWorkbenchFocus(application, await target.evaluate(button => !button.closest('.composer-toolbar[data-dictating]')))
  await target.click()
}

async function withDesktopDictation(
  fixture: (directory: string) => Promise<string>,
  verify: (application: ElectronApplication, page: Page, host: TestHost) => Promise<void>,
  { language, holdReady = false }: { language?: 'zh-CN'; holdReady?: boolean } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), 'latch-electron-dictation-'))
  const host = await startTestHost({ hostName: '听写验收' })
  let application: ElectronApplication | undefined
  try {
    await writeHostState(host.dataDir, {
      version: 2,
      pid: process.pid,
      hostId: host.host.hostId,
      instanceId: host.host.instanceId,
      socketPath: host.host.socketPath,
      loopbackOrigin: host.host.loopbackOrigin,
      tlsOrigin: null,
      startedAt: new Date().toISOString(),
      dataDir: host.dataDir,
    })
    const command = await fixture(directory)
    const bootstrap = join(directory, 'dictation-bootstrap.cjs')
    await writeFile(
      bootstrap,
      String.raw`
const { spawn } = require('node:child_process')
const { app } = require('electron')
const dictation = require(${JSON.stringify(resolve('apps/desktop/src/dictation.cjs'))})
const register = dictation.handleDictationRequests
const fixture = globalThis.dictationFixture = { launches: 0, closes: 0 }
globalThis.dictationFocusLosses = 0
app.on('browser-window-created', (_event, window) => {
  const interrupted = () => globalThis.dictationFocusLosses++
  window.on('blur', interrupted)
  window.on('hide', interrupted)
  window.webContents.on('blur', interrupted)
})
dictation.handleDictationRequests = options => register({
  ...options,
  installed: () => true,
  // System Settings is never opened from a test: the pane main would open is recorded instead.
  openSettings: async permission => {
    globalThis.dictationSettings = permission
    return true
  },
  launch(_defaultPath, locale) {
    fixture.launches++
    const waiting = ${holdReady} && fixture.launches === 1
    const mode = waiting ? 'waiting' : ${holdReady} && fixture.launches === 2 ? 'denied' : 'success'
    const child = spawn(${command}, {
      env: {}, stdio: waiting ? ['pipe', 'pipe', 'ignore', 'pipe'] : ['pipe', 'pipe', 'ignore'],
    })
    if (waiting) globalThis.releaseDictationReady = () => child.stdio[3].end('ready')
    child.once('close', () => fixture.closes++)
    return child
  },
})
require(${JSON.stringify(resolve('apps/desktop/src/main.cjs'))})
`,
    )
    application = await _electron.launch({
      args: [
        bootstrap,
        `--latch-host-state=${join(host.dataDir, 'host.json')}`,
        `--latch-user-data=${join(directory, 'electron')}`,
        '--latch-onboarding=done',
        '--use-mock-keychain',
        '-AppleLanguages',
        '(zh-CN)',
      ],
      cwd: process.cwd(),
      env: Object.fromEntries(
        Object.entries(desktopShellEnvironment(process.env)).filter((entry): entry is [string, string] => entry[1] !== undefined),
      ),
      timeout: 30_000,
    })
    const page = await application.firstWindow()
    page.setDefaultTimeout(20_000)
    if (language) {
      await page.evaluate(dictationLanguage => localStorage.setItem('latch.preferences', JSON.stringify({ dictationLanguage })), language)
      await page.reload()
    }
    const connect = page.getByRole('button', { name: /^(继续|Continue)$/u })
    await connect.waitFor()
    expect(
      await page.evaluate(async () => {
        const dictation = window.latchShell?.dictation
        if (!dictation) return undefined
        return { available: await dictation.available(), started: await dictation.start('no-native-gesture', navigator.language) }
      }),
    ).toEqual({ available: true, started: false })
    await connect.click()
    await page.locator('.app-shell[data-connection="connected"]').waitFor()
    // A directly launched Electron test window can be hidden by macOS during startup. Let it settle before testing a gesture.
    await application.evaluate(() => new Promise(done => setTimeout(done, Math.max(0, 3000 - process.uptime() * 1000))))
    await verify(application, page, host)
  } finally {
    await application?.close()
    await host.close()
    await rm(directory, { recursive: true, force: true })
  }
}

async function fakeTranscription(directory: string): Promise<string> {
  const helper = join(directory, 'dictation-fixture.cjs')
  await writeFile(
    helper,
    String.raw`
const { createInterface } = require('node:readline')
const { Socket } = require('node:net')
const send = value => process.stdout.write(JSON.stringify(value) + '\n')
if (process.argv[2] === 'denied') {
  send({ type: 'error', reason: 'denied', permission: 'speech' })
} else {
  send({ type: 'authorized' })
  createInterface({ input: process.stdin }).on('line', value => {
    if (value === 'begin') {
      const ready = () => {
        send({ type: 'ready' })
        send({ type: 'partial', text: ${JSON.stringify(part)} })
      }
      if (process.argv[2] === 'waiting') new Socket({ fd: 3, readable: true, writable: false }).once('data', ready)
      else ready()
    }
    if (value === 'stop') send({ type: 'final', text: ${JSON.stringify(final)} })
  })
}
`,
  )
  return `${JSON.stringify(process.execPath)}, [${JSON.stringify(helper)}, mode, locale]`
}

it.skipIf(!enabled)('inserts only completed click dictation and stops on cancel, denial, or real window blur', async () => {
  await withDesktopDictation(
    fakeTranscription,
    async (application, page, host) => {
      const draft = page.getByRole('textbox', { name: /^(新会话消息|New session message)$/u })
      const preview = draft.locator('.composer-dictation-preview')
      const toolbar = page.locator('.composer-voice-toolbar')
      const elapsed = toolbar.locator('.composer-voice-elapsed')
      const actions = page.locator('.composer-toolbar[data-dictating]')
      const begin = page.getByRole('button', { name: /^(开始听写|Start dictation)$/u })
      const end = actions.getByRole('button', { name: /^(完成听写|Finish dictation)$/u })
      const cancel = actions.getByRole('button', { name: /^(取消听写|Cancel dictation)$/u })
      const before = '原有',
        after = '草稿。'
      const existing = before + after
      const first = before + final + after
      await draft.fill(existing)
      await setPromptSelection(draft, before.length)
      await begin.focus()
      await clickDictation(application, begin)
      await expect.poll(() => toolbar.getAttribute('data-phase')).toBe('starting')
      expect(await elapsed.count()).toBe(0)
      await expect.poll(() => application.evaluate(() => typeof Reflect.get(globalThis, 'releaseDictationReady'))).toBe('function')
      await application.evaluate(() => {
        const release = Reflect.get(globalThis, 'releaseDictationReady')
        if (typeof release !== 'function') throw new Error('The dictation permission fixture did not start')
        release()
      })
      await preview.waitFor()
      expect(await preview.textContent()).toBe(part)
      expect(await preview.getAttribute('aria-hidden')).toBe('true')
      expect(await preview.locator('.composer-dictation-marker').count()).toBe(0)
      expect(await draft.textContent()).toBe(before + part + after)
      expect(await promptValue(draft)).toBe(existing)
      expect(await elapsed.textContent()).toBe('0:00')
      expect(await end.textContent()).toMatch(/^(完成|Done)$/u)
      expect(await cancel.textContent()).toMatch(/^(取消|Cancel)$/u)
      await page.locator('.composer-stack').screenshot({ path: `${results}/electron-listening.png`, animations: 'disabled' })
      await clickDictation(application, end)
      await preview.waitFor({ state: 'detached' })
      await expect.poll(() => promptValue(draft)).toBe(first)

      await clickDictation(application, begin)
      await page.getByText(/无法使用听写|Dictation is off/u).waitFor()
      expect(await promptValue(draft)).toBe(first)
      // The refusal names where to allow it; a real press opens the pane of the permission the helper was refused.
      const settings = page.getByRole('button', { name: /^(打开系统设置|Open System Settings)$/u })
      await page.locator('.composer-stack').screenshot({ path: `${results}/electron-denied.png`, animations: 'disabled' })
      await settings.click()
      await expect.poll(() => application.evaluate(() => Reflect.get(globalThis, 'dictationSettings'))).toBe('speech')
      await page.getByRole('button', { name: /^(关闭听写提示|Dismiss dictation message)$/u }).click()
      await expect.poll(() => application.evaluate(() => Reflect.get(globalThis, 'dictationFixture'))).toEqual({ launches: 2, closes: 2 })
      await clickDictation(application, begin)
      await preview.waitFor()
      await clickDictation(application, cancel)
      await preview.waitFor({ state: 'detached' })
      expect(await promptValue(draft)).toBe(first)
      await expect.poll(() => application.evaluate(() => Reflect.get(globalThis, 'dictationFixture'))).toEqual({ launches: 3, closes: 3 })
      await clickDictation(application, begin)
      await preview.waitFor()
      const otherWindow = await application.evaluate(async ({ BrowserWindow }) => {
        const window = new BrowserWindow({ show: false, width: 300, height: 200 })
        await window.loadURL('about:blank')
        window.show()
        window.focus()
        return window.id
      })
      await preview.waitFor({ state: 'detached' })
      await expect.poll(() => application.evaluate(() => Reflect.get(globalThis, 'dictationFixture'))).toEqual({ launches: 4, closes: 4 })
      await application.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)?.destroy(), otherWindow)
      expect(await promptValue(draft)).toBe(first)

      // A refreshed renderer can load the new preload while the desktop main process still runs the previous build.
      await application.evaluate(({ ipcMain }) => ipcMain.removeHandler('latch:dictation:available'))
      await clickDictation(application, begin)
      await page
        .getByRole('status')
        .filter({ hasText: /完全退出.*重新打开 Latch|quit Latch completely and reopen it/iu })
        .waitFor()
      expect(await promptValue(draft)).toBe(first)
      expect(await application.evaluate(() => Reflect.get(globalThis, 'dictationFixture'))).toEqual({ launches: 4, closes: 4 })
      expect(await host.host.bridge.listTasks()).toEqual([])
    },
    { holdReady: true },
  )
})

it.skipIf(!enabled)('keeps the same Electron button captured until releasing a hold inserts the transcript', async () => {
  await withDesktopDictation(fakeTranscription, async (application, page, host) => {
    const draft = page.getByRole('textbox', { name: /^(新会话消息|New session message)$/u })
    const preview = draft.locator('.composer-dictation-preview')
    const begin = page.getByRole('button', { name: /^(开始听写|Start dictation)$/u })
    const end = page.getByRole('button', { name: /^(完成听写|Finish dictation)$/u })
    const existing = '原有草稿。'
    await draft.fill(existing)
    await setPromptSelection(draft, existing.length)
    const focusLosses = () => application.evaluate(() => Number(Reflect.get(globalThis, 'dictationFocusLosses')))

    // CDP mouse events reach Electron's before-mouse-event hook and preserve Chromium's button state across the hold.
    // A real focus interruption may cancel that hold. Allow one new press after confirming the interrupted draft survived.
    for (const retryAllowed of [true, false]) {
      await waitForWorkbenchFocus(application, true)
      const lossesBefore = await focusLosses()
      const button = await begin.elementHandle()
      await button.evaluate(node => {
        const hold = { pointerId: 0, releasing: false, interrupted: false }
        Reflect.set(node, 'dictationTestHold', hold)
        node.addEventListener(
          'pointerdown',
          event => {
            if (event instanceof PointerEvent && event.isTrusted) hold.pointerId = event.pointerId
          },
          { once: true },
        )
        node.addEventListener(
          'lostpointercapture',
          () => {
            if (!hold.releasing) hold.interrupted = true
          },
          { once: true },
        )
      })
      const point = await button.boundingBox()
      if (!point) throw new Error('The hold-to-dictate button is not visible')
      await page.mouse.move(point.x + point.width / 2, point.y + point.height / 2)
      await page.mouse.down()
      try {
        try {
          await preview.waitFor({ timeout: 3500 })
          expect(
            await end.evaluate(
              (current, original) => {
                const pointer = Reflect.get(original, 'dictationTestHold').pointerId
                return current === original && current.hasPointerCapture(pointer)
              },
              button,
              { timeout: 1500 },
            ),
          ).toBe(true)
        } finally {
          await button.evaluate(node => {
            Reflect.get(node, 'dictationTestHold').releasing = true
          })
          await page.mouse.up()
        }
        await expect.poll(() => promptValue(draft)).toBe(existing + final)
        expect(await host.host.bridge.listTasks()).toEqual([])
        return
      } catch (error) {
        const interrupted =
          (await focusLosses()) > lossesBefore || (await button.evaluate(node => Reflect.get(node, 'dictationTestHold').interrupted))
        if (!retryAllowed || !interrupted || (await promptValue(draft)) !== existing) throw error
        await begin.waitFor()
      } finally {
        await button.dispose()
      }
    }
  })
})

// This entry point is compiled in a temporary directory and substitutes an audio file for AVAudioEngine only in this test.
const sampleAdapter = String.raw`
import AVFoundation
import Darwin
import Foundation

@main
enum SampleAudio {
  @MainActor static func main() async throws {
    #if compiler(>=6.2)
    if #available(macOS 26, *), CommandLine.arguments.count == 3,
       let transcriber = try await MacSpeechTranscriber.prepareInstalled(for: Locale(identifier: CommandLine.arguments[1])) {
      let file = try AVAudioFile(forReading: URL(fileURLWithPath: CommandLine.arguments[2]))
      guard file.length <= 15 * AVAudioFramePosition(file.processingFormat.sampleRate) else { Darwin._exit(1) }
      DictationEvent(type: "authorized").send()
      guard await command() == "begin" else { return }
      let input = try await transcriber.start(format: file.processingFormat) { event in
        event.send()
        if event.type != "partial" { Darwin._exit(0) }
      }
      guard let buffer = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: 2048) else { Darwin._exit(1) }
      DictationEvent(type: "ready").send()
      while file.framePosition < file.length {
        try file.read(into: buffer)
        input.append(buffer)
        await Task.yield()
      }
      guard await command() == "stop" else { return }
      input.finish()
      try await Task.sleep(for: .seconds(12))
      Darwin._exit(1)
    }
    #endif
    DictationEvent(type: "error", reason: "unavailable").send()
  }

  private static func command() async -> String? {
    await withCheckedContinuation { continuation in
      DispatchQueue.global().async { continuation.resume(returning: readLine()) }
    }
  }
}
`

it.skipIf(!enabled || !recognizeSyntheticMandarin)(
  'transcribes a synthetic Mandarin sample on-device and inserts it into the Electron draft',
  async () => {
    const words = '请先检查这次修改，然后补上测试。'
    await withDesktopDictation(
      async directory => {
        const adapter = join(directory, 'SampleAudio.swift')
        const helper = join(directory, 'transcribe-sample')
        const sample = join(directory, 'mandarin.aiff')
        await run('/usr/bin/say', ['-v', 'Tingting', '-o', sample, words], { timeout: 30_000 })
        await writeFile(adapter, sampleAdapter)
        await run(
          '/usr/bin/xcrun',
          [
            'swiftc',
            '-swift-version',
            '6',
            '-O',
            '-parse-as-library',
            '-D',
            'LATCH_SPEECH_TRANSCRIBER',
            resolve('native/macos/MacSpeechTranscriber.swift'),
            adapter,
            '-o',
            helper,
          ],
          { timeout: 60_000 },
        )
        return `${JSON.stringify(helper)}, [locale, ${JSON.stringify(sample)}]`
      },
      async (application, page, host) => {
        const draft = page.getByRole('textbox', { name: /^(新会话消息|New session message)$/u })
        const begin = page.getByRole('button', { name: /^(开始听写|Start dictation)$/u })
        const end = page.getByRole('button', { name: /^(完成听写|Finish dictation)$/u })
        const existing = '原有草稿。'
        await draft.fill(existing)
        await clickDictation(application, begin)
        await expect
          .poll(async () => (await page.locator('.composer-dictation-live').allTextContents()).join(''), { timeout: 20_000 })
          .toMatch(/正在听写|Listening/u)
        await draft.locator('.composer-dictation-preview').waitFor()
        expect(await promptValue(draft)).toBe(existing)
        await clickDictation(application, end)
        const text = () => promptValue(draft)
        await expect.poll(async () => (await text())?.replace(/\s/gu, ''), { timeout: 8000 }).toBe(existing + words)
        await page.screenshot({ path: `${results}/native-speech-draft.png`, animations: 'disabled' })
        await writeFile(`${results}/native-speech-transcript.txt`, `${await text()}\n`)
        expect(await host.host.bridge.listTasks()).toEqual([])
      },
      { language: 'zh-CN' },
    )
  },
)

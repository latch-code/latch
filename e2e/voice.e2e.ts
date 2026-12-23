import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { mkdir, writeFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { browserLaunchOptions, connected, enrollBrowser } from './helpers/browser.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { noHorizontalOverflow, openSession, phoneStartScreen, reachable, settleShell } from './helpers/layout.ts'
import { promptValue, setPromptSelection } from './helpers/prompt.ts'
import { stillMotion } from './helpers/visual.ts'

const OUTPUT = 'test-results/voice-two-line/web'
const DESIGN_TRANSCRIPT = '检查相关测试，再看看移动端的布局。'
const recordVideo = process.env.LATCH_VOICE_RECORD === '1'
type SpeechSignal = {
  type: 'partial' | 'final' | 'late' | 'error' | 'availability' | 'defer-ready' | 'ready' | 'defer-final'
  text: string
}

async function installSpeechFixture(context: BrowserContext, supported = true) {
  await context.addInitScript(local => {
    let availability = 'available'
    let recognition: Recognition | undefined
    let finalText = ''
    let deferReady = false
    let deferFinal = false

    class Recognition {
      static async available(options: { processLocally: boolean }) {
        if (!options.processLocally) throw new Error('Cloud detection is forbidden')
        return availability
      }

      static async install(options: { processLocally: boolean }) {
        if (!options.processLocally) throw new Error('Cloud installation is forbidden')
        availability = 'available'
        return true
      }

      lang = ''
      private local = false
      get processLocally() {
        return this.local
      }
      set processLocally(value: boolean) {
        this.local = value
      }
      onaudiostart?: () => void
      onresult?: (event: { results: Array<{ 0: { transcript: string }; isFinal: boolean }> }) => void
      onerror?: (event: { error: string }) => void
      onend?: () => void

      start() {
        if (!this.processLocally) throw new Error('Cloud recognition is forbidden')
        recognition = this
        finalText = ''
        document.documentElement.dataset.speechLocale = this.lang
        delete document.documentElement.dataset.speechCanceled
        if (!deferReady) this.onaudiostart?.()
      }

      stop() {
        if (deferFinal) return
        this.onresult?.({ results: [{ 0: { transcript: finalText }, isFinal: true }] })
        this.onend?.()
      }

      abort() {
        document.documentElement.dataset.speechCanceled = 'yes'
      }
    }
    class CloudOnlyRecognition {
      start() {
        document.documentElement.dataset.cloudSpeechStarted = 'yes'
      }
    }
    Object.defineProperty(window, 'SpeechRecognition', { configurable: true, value: local ? Recognition : CloudOnlyRecognition })
    window.addEventListener('latch-test-speech', event => {
      const signal = (event as CustomEvent<SpeechSignal>).detail
      if (signal.type === 'availability') availability = signal.text
      else if (signal.type === 'defer-ready') deferReady = true
      else if (signal.type === 'ready') recognition?.onaudiostart?.()
      else if (signal.type === 'defer-final') deferFinal = true
      else if (signal.type === 'error') recognition?.onerror?.({ error: signal.text })
      else if (signal.type === 'final') finalText = signal.text
      else if (signal.type === 'late') {
        finalText = signal.text
        deferFinal = false
        recognition?.stop()
      } else recognition?.onresult?.({ results: [{ 0: { transcript: signal.text }, isFinal: false }] })
    })
  }, supported)
}

function speech(page: Page, type: SpeechSignal['type'], text: string) {
  return page.evaluate(detail => window.dispatchEvent(new CustomEvent('latch-test-speech', { detail })), { type, text })
}

const mic = (page: Page) => page.getByRole('button', { name: '开始听写', exact: true })
const finish = (page: Page) => page.getByRole('button', { name: '完成听写', exact: true })
const field = (page: Page) => page.getByRole('textbox', { name: '新会话消息', exact: true })
const cancelDictation = (page: Page) => page.getByRole('button', { name: '取消听写', exact: true })
const voiceStatus = (page: Page) => page.locator('.composer-dictation-live')
const listening = (page: Page) => expect.poll(() => voiceStatus(page).textContent()).toBe('正在听写…')
const elapsed = (page: Page) => page.locator('.composer-voice-elapsed')

// Starts after browser enrollment so the captured frames only contain the isolated test conversation.
async function captureMotion(page: Page): Promise<() => Promise<void>> {
  const cdp = await page.context().newCDPSession(page)
  const frames: { data: string; at: number }[] = []
  cdp.on('Page.screencastFrame', event => {
    void cdp.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => undefined)
    if (event.metadata.timestamp !== undefined) frames.push({ data: event.data, at: event.metadata.timestamp })
  })
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 90, maxWidth: 1440, maxHeight: 900, everyNthFrame: 2 })
  return async () => {
    await cdp.send('Page.stopScreencast')
    await cdp.detach()
    const directory = `${OUTPUT}/frames`
    await mkdir(directory, { recursive: true })
    const timeline: string[] = []
    for (const [index, frame] of frames.entries()) {
      const path = `frame-${index}.jpg`
      await writeFile(`${directory}/${path}`, Buffer.from(frame.data, 'base64'))
      timeline.push(`file '${path}'`)
      timeline.push(`duration ${Math.max(1 / 30, (frames[index + 1]?.at ?? frame.at + 1) - frame.at)}`)
    }
    if (frames.length) timeline.push(`file 'frame-${frames.length - 1}.jpg'`)
    await writeFile(`${directory}/timeline.txt`, timeline.join('\n') + '\n')
  }
}

describe('local dictation in the composer', () => {
  let browser: Browser
  let host: TestHost
  let now: number

  beforeAll(async () => {
    browser = await chromium.launch(browserLaunchOptions())
    now = Date.now()
    host = await startTestHost({ now: () => now, hostName: '听写测试电脑' })
    await mkdir(OUTPUT, { recursive: true })
  })

  afterAll(async () => {
    await browser?.close()
    await host?.close()
  })

  async function open(width = 1440, height = 900, touch = false, dark = false, supported = true, target = host, motion = false) {
    const context = await browser.newContext({
      viewport: { width, height },
      hasTouch: touch,
      isMobile: touch,
      colorScheme: dark ? 'dark' : 'light',
      locale: 'zh-CN',
      reducedMotion: motion ? 'no-preference' : 'reduce',
    })
    await installSpeechFixture(context, supported)
    if (!motion) await stillMotion(context)
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    await page.clock.setFixedTime(now)
    await enrollBrowser(page, target, { scopes: ['view', 'run', 'admin'] })
    await connected(page)
    if (width < 768) await phoneStartScreen(page)
    await mic(page).waitFor()
    return page
  }

  it('previews interim text and inserts the final text as one undoable draft edit, preserving selections and edits', async () => {
    const page = await open()
    const input = field(page)
    try {
      await input.fill('请检查提交内容')
      await setPromptSelection(input, 1, 3)
      await mic(page).click()
      await listening(page)
      await speech(page, 'partial', '草稿预览')
      const preview = input.locator('.composer-dictation-preview')
      await preview.waitFor()
      expect(await preview.getAttribute('aria-hidden')).toBe('true')
      expect(await preview.locator('svg').count()).toBe(0)
      expect(await input.locator('.cm-line').first().textContent()).toBe('请检查草稿预览提交内容')
      expect(await promptValue(input)).toBe('请检查提交内容')
      await setPromptSelection(input, 0, '请检查提交内容'.length)
      const copied = await input.evaluate(element => {
        const clipboardData = new DataTransfer()
        element.dispatchEvent(new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData }))
        return clipboardData.getData('text/plain')
      })
      expect(copied).toBe('请检查提交内容')
      await input.evaluate(element => {
        const view = Reflect.get(element, 'cmTile').root.view as {
          state: { doc: object }
          update(transactions: readonly { docChanged: boolean }[]): void
        }
        const widget = element.querySelector('.composer-dictation-preview')!
        const text = widget.firstChild
        const original = view.state.doc
        const update = view.update
        let writes = 0
        view.update = transactions => {
          writes += transactions.filter(transaction => transaction.docChanged).length
          update.call(view, transactions)
        }
        Reflect.set(element, 'voicePreviewTrace', {
          unchanged: () =>
            original === view.state.doc && widget === element.querySelector('.composer-dictation-preview') && text === widget.firstChild,
          finish: () => {
            view.update = update
            Reflect.deleteProperty(element, 'voicePreviewTrace')
            return writes
          },
        })
      })
      const revisions = [...Array.from({ length: 12 }, (_, index) => '重新核对 Safari'.repeat(index + 1)), '👍🏽', 'e\u0301', '👩‍💻']
      for (const ending of revisions) {
        await speech(page, 'partial', `草稿预览 ${ending}`)
        await expect.poll(() => preview.textContent()).toBe(`草稿预览 ${ending}`)
        expect(await input.evaluate(element => Reflect.get(element, 'voicePreviewTrace').unchanged())).toBe(true)
      }
      expect(await page.getByRole('button', { name: '发送', exact: true }).count()).toBe(0)
      await speech(page, 'final', '一下')
      await finish(page).click()
      await expect.poll(() => promptValue(input)).toBe('请检查一下提交内容')
      expect(await input.evaluate(element => Reflect.get(element, 'voicePreviewTrace').finish())).toBe(1)
      await input.press('ControlOrMeta+z')
      await expect.poll(() => promptValue(input)).toBe('请检查提交内容')

      await mic(page).click()
      await listening(page)
      await input.fill('请保留后来输入的文字。')
      await speech(page, 'final', '再运行测试。')
      await finish(page).click()
      await expect.poll(() => promptValue(input)).toBe('请保留后来输入的文字。再运行测试。')
      expect(await page.locator('.transcript').getByText('请保留后来输入的文字。再运行测试。').count()).toBe(0)

      await mic(page).click()
      await listening(page)
      await speech(page, 'partial', '这部分要丢弃')
      await input.press('Escape')
      await page.getByText('这部分要丢弃', { exact: true }).waitFor({ state: 'hidden' })
      expect(await preview.count()).toBe(0)
      expect(await page.locator('html').getAttribute('data-speech-canceled')).toBe('yes')
      expect(await promptValue(input)).toBe('请保留后来输入的文字。再运行测试。')
      const submitted = page.waitForResponse(response => response.url().endsWith('/api/tasks') && response.request().method() === 'POST')
      await page.getByRole('button', { name: '发送', exact: true }).click()
      await page.locator('.transcript').getByText('请保留后来输入的文字。再运行测试。', { exact: true }).first().waitFor()
      const { sessionId } = (await (await submitted).json()) as { sessionId: string }
      const startNew = page.getByRole('button', { name: '新建会话', exact: true }).filter({ visible: true }).first()
      await startNew.click()
      await field(page).fill('留在新会话里的草稿。')
      await mic(page).click()
      await listening(page)
      await openSession(page, sessionId)
      expect(await page.locator('html').getAttribute('data-speech-canceled')).toBe('yes')
      await speech(page, 'late', '迟到的识别结果。')
      const sessionInput = page.getByRole('textbox', { name: '继续对话', exact: true })
      await expect.poll(() => promptValue(sessionInput)).toBe('')
      await startNew.click()
      await expect.poll(() => promptValue(field(page))).toBe('留在新会话里的草稿。')
    } finally {
      await page.context().close()
    }
  })

  it('keeps the Agent stop reachable and blocks both delivery actions while dictation is active', async () => {
    const runningHost = await startTestHost({
      demo: false,
      hostName: '听写运行夹具',
      providerId: 'voice-fixture',
      plugins: [
        {
          id: 'voice-run-fixture',
          name: '听写运行夹具',
          version: '1.0.0',
          description: '用本地模型流检查听写和运行停止能够共存。',
          activate(context) {
            context.registerProvider({
              id: 'voice-fixture',
              name: '本地夹具',
              model: 'fixture',
              async *stream({ signal }) {
                yield { type: 'text', text: '我先检查这次改动涉及的文件。' }
                if (!signal?.aborted) await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }))
              },
            })
          },
        },
      ],
    })
    try {
      const page = await open(1440, 900, false, false, true, runningHost, recordVideo)
      try {
        const submitted = page.waitForResponse(response => response.url().endsWith('/api/tasks') && response.request().method() === 'POST')
        await field(page).fill('核对听写时仍能停止运行')
        await page.getByRole('button', { name: '发送', exact: true }).click()
        const { sessionId } = (await (await submitted).json()) as { sessionId: string }
        await page.locator('.transcript').getByText('我先检查这次改动涉及的文件。', { exact: true }).waitFor()
        const input = page.getByRole('textbox', { name: '继续对话', exact: true })
        const stop = page.getByRole('button', { name: '停止运行', exact: true })
        const send = page.getByRole('button', { name: /^(立即发送|排队发送)$/u })
        const prefix = '检查相关测试，'
        const suffix = '再看看移动端的布局。'
        await input.fill(prefix)
        await send.waitFor()
        if (!recordVideo) await page.clock.install()
        const endCapture = recordVideo ? await captureMotion(page) : undefined
        await speech(page, 'defer-ready', '')
        await mic(page).click()
        await expect.poll(() => voiceStatus(page).textContent()).toBe('正在启动听写…')
        expect(await elapsed(page).count()).toBe(0)
        if (recordVideo) await page.waitForTimeout(550)
        else await page.clock.fastForward(1250)
        await speech(page, 'ready', '')
        await listening(page)
        expect(await elapsed(page).textContent()).toBe('0:00')
        expect(await send.count()).toBe(0)
        expect(await page.locator('.composer-voice-run').isVisible()).toBe(true)
        expect(await stop.evaluate(element => getComputedStyle(element).fontWeight)).toBe('400')
        expect(await cancelDictation(page).evaluate(element => getComputedStyle(element).fontWeight)).toBe('400')
        await speech(page, 'partial', '再看看')
        if (recordVideo) await page.waitForTimeout(450)
        await speech(page, 'partial', '再看看移动端')
        if (recordVideo) await page.waitForTimeout(350)
        await speech(page, 'partial', suffix)
        if (!recordVideo) await page.clock.fastForward(8000)
        await expect.poll(() => elapsed(page).textContent(), { interval: 60, timeout: 11_000 }).toBe('0:08')
        const screenshotOptions = { animations: recordVideo ? 'allow' : 'disabled', caret: 'hide' } as const
        await page.mouse.move(4, 4)
        await page.locator('.composer-stack:visible').screenshot({ path: `${OUTPUT}/desktop-running-light.png`, ...screenshotOptions })
        await page.screenshot({ path: `${OUTPUT}/desktop-running-full.png`, ...screenshotOptions })
        const glyph = page.locator('.composer-voice-toolbar[data-phase="recording"] .composer-voice-glyph')
        if (recordVideo) {
          expect(await glyph.evaluate(element => getComputedStyle(element).animationName)).toBe('composer-voice-breath')
        }
        await speech(page, 'defer-final', '')
        const finishBounds = (await finish(page).boundingBox())!
        await finish(page).click()
        await expect.poll(() => voiceStatus(page).textContent()).toBe('正在整理听写…')
        const frozen = await elapsed(page).textContent()
        if (recordVideo) await page.waitForTimeout(1150)
        else await page.clock.fastForward(1500)
        expect(await elapsed(page).textContent()).toBe(frozen)
        await speech(page, 'late', suffix)
        await expect.poll(() => promptValue(input)).toBe(DESIGN_TRANSCRIPT)
        await send.waitFor()
        const pointer = { x: finishBounds.x + finishBounds.width / 2, y: finishBounds.y + finishBounds.height / 2 }
        const underneath = await send.evaluate((button, { x, y }) => button.contains(document.elementFromPoint(x, y)), pointer)
        expect(underneath).toBe(true)
        const delivery = page.getByRole('menu', { name: '选择发送方式', exact: true })
        await page.waitForTimeout(300)
        expect(await delivery.isVisible()).toBe(false)
        if (recordVideo) {
          await page.waitForTimeout(750)
          await endCapture?.()
        }
        await page.locator('.composer-stack:visible').screenshot({
          path: `${OUTPUT}/desktop-draft-ready.png`,
          animations: 'disabled',
          caret: 'hide',
        })
        await send.press('ArrowDown')
        await delivery.waitFor()
        await page.keyboard.press('Escape')
        await delivery.waitFor({ state: 'hidden' })
        await input.focus()
        await page.mouse.move(pointer.x - 2, pointer.y)
        await delivery.waitFor()
        await page.mouse.move(4, 4)
        await delivery.waitFor({ state: 'hidden' })

        const phone = await open(320, 844, true, true, true, runningHost)
        try {
          await openSession(phone, sessionId)
          const mobileInput = phone.getByRole('textbox', { name: '继续对话', exact: true })
          await mobileInput.fill(prefix)
          await phone.clock.install()
          await mic(phone).tap()
          await listening(phone)
          await speech(phone, 'partial', suffix)
          await phone.clock.fastForward(8000)
          await expect.poll(() => elapsed(phone).textContent()).toBe('0:08')
          await phone.locator('.composer-stack:visible').screenshot({
            path: `${OUTPUT}/phone-running-dark.png`,
            animations: 'disabled',
            caret: 'hide',
          })
          await phone.screenshot({ path: `${OUTPUT}/phone-running-full.png`, animations: 'disabled', caret: 'hide' })
          await cancelDictation(phone).tap()
        } finally {
          await phone.context().close()
        }

        await mic(page).click()
        await speech(page, 'ready', '')
        await listening(page)
        if (recordVideo) {
          await page.evaluate(() => {
            document.documentElement.dataset.motion = 'reduce'
          })
          expect(await glyph.evaluate(element => getComputedStyle(element).animationName)).toBe('none')
          expect(await glyph.locator('..').evaluate(element => getComputedStyle(element).transform)).toBe('none')
        }
        await reachable(stop)
        await stop.click()
        await expect.poll(async () => (await runningHost.host.bridge.detail(sessionId)).summary.status).toBe('cancelled')
        await listening(page)
        await cancelDictation(page).click()
        expect(await promptValue(input)).toBe(DESIGN_TRANSCRIPT)
      } finally {
        await page.context().close()
      }
    } finally {
      await runningHost.close()
    }
  })

  it('keeps the empty placeholder out of the preview and waits for IME composition before inserting the final result', async () => {
    const page = await open()
    const input = field(page)
    try {
      await mic(page).click()
      await listening(page)
      await speech(page, 'partial', '先检查工作树。')
      const preview = input.locator('.composer-dictation-preview')
      await preview.waitFor()
      expect(await promptValue(input)).toBe('')
      expect(await input.locator('.cm-placeholder').isVisible()).toBe(false)
      await page.locator('.composer-stack').screenshot({ path: `${OUTPUT}/desktop-empty.png`, animations: 'disabled', caret: 'hide' })
      await cancelDictation(page).click()

      await input.fill('请继续')
      await mic(page).click()
      await listening(page)
      await input.focus()
      await input.press('End')
      const cdp = await page.context().newCDPSession(page)
      await cdp.send('Input.imeSetComposition', { text: 'ni', selectionStart: 2, selectionEnd: 2 })
      await speech(page, 'partial', '补充')
      await speech(page, 'late', '补充听写。')
      await expect.poll(() => voiceStatus(page).textContent()).toBe('正在整理听写…')
      expect(await promptValue(input)).not.toContain('补充')
      expect(await preview.count()).toBe(0)
      await cdp.send('Input.imeSetComposition', { text: 'nihao', selectionStart: 5, selectionEnd: 5 })
      await cdp.send('Input.insertText', { text: '你好' })
      await cdp.detach()
      await expect.poll(() => promptValue(input)).toBe('请继续你好补充听写。')
    } finally {
      await page.context().close()
    }
  })

  it('opens language choices with the context gesture, downloads only on request, and recovers after permission denial', async () => {
    const page = await open()
    try {
      await mic(page).click({ button: 'right' })
      await page.getByRole('menuitemradio', { name: '英语', exact: true }).click()
      await mic(page).press('Shift+F10')
      const english = page.getByRole('menuitemradio', { name: '英语', exact: true })
      await english.waitFor()
      expect(await english.getAttribute('aria-checked')).toBe('true')
      await page.keyboard.press('Escape')

      await speech(page, 'availability', 'downloadable')
      await mic(page).click()
      const download = page.getByRole('button', { name: '下载语言包', exact: true })
      await download.waitFor()
      expect(await page.locator('html').getAttribute('data-speech-locale')).toBeNull()
      await download.click()
      await page.getByText('离线语言包已下载，再点麦克风开始听写。', { exact: true }).waitFor()
      expect(await page.locator('html').getAttribute('data-speech-locale')).toBeNull()
      await mic(page).click()
      await listening(page)
      expect(await page.locator('html').getAttribute('data-speech-locale')).toBe('en-US')
      await speech(page, 'error', 'not-allowed')
      await page.getByText('无法使用听写。请在系统或浏览器设置中允许麦克风和语音识别，再试一次。', { exact: true }).waitFor()
      await mic(page).click()
      await listening(page)
      await finish(page).click()
      await page.getByText('没有听到可识别的语音，请再试一次。', { exact: true }).waitFor()
    } finally {
      await page.context().close()
    }
  })

  it('offers system dictation when the browser only supports cloud recognition', async () => {
    const page = await open(1440, 900, false, false, false)
    try {
      await mic(page).click()
      await page.getByText('当前环境或语言无法在设备上识别。可更换听写语言，或在输入框使用系统听写。', { exact: true }).waitFor()
      expect(await page.locator('html').getAttribute('data-cloud-speech-started')).toBeNull()
    } finally {
      await page.context().close()
    }
  })

  for (const [name, width, height, touch, dark, narrow] of [
    ['phone-light', 320, 844, true, false],
    ['phone-dark', 320, 844, true, true],
    ['tablet-light', 768, 1024, true, false],
    ['tablet-dark', 768, 1024, true, true],
    ['desktop-light', 1440, 900, false, false],
    ['desktop-dark', 1440, 900, false, true],
    ['desktop-narrow', 1440, 900, false, false, true],
  ] as const) {
    it(`fits and finishes a hold at ${name}`, async () => {
      const page = await open(width, height, touch, dark)
      try {
        if (narrow) await page.addStyleTag({ content: '.workbench-home .composer-stack { max-width: 510px }' })
        await field(page).fill('检查相关测试，')
        await reachable(mic(page))
        const bounds = (await mic(page).boundingBox())!
        if (touch) {
          expect(bounds.height).toBeGreaterThanOrEqual(44)
          // The narrowest phone draws it 32 px wide for the model's name; a press 21 px to its free side is still its own.
          const beside = await mic(page).evaluate(button => {
            const box = button.getBoundingClientRect()
            return button.contains(document.elementFromPoint(box.x + box.width / 2 - 21, box.y + box.height / 2))
          })
          expect(beside).toBe(true)
        }
        await noHorizontalOverflow(page, page.locator('.composer-toolbar'))
        if (touch) await mic(page).tap()
        else await mic(page).click()
        await listening(page)
        await speech(page, 'partial', '再看看移动端的布局。')
        const preview = field(page).locator('.composer-dictation-preview')
        await preview.getByText('再看看移动端的布局。', { exact: true }).waitFor()
        expect(await finish(page).innerText()).toBe('完成')
        expect(await page.locator('.composer-controls[inert]').count()).toBe(1)
        expect(await page.locator('.composer-voice-glyph').evaluate(element => getComputedStyle(element).animationName)).toBe('none')
        await noHorizontalOverflow(page, page.locator('.composer-toolbar'))
        const cancel = cancelDictation(page)
        await reachable(cancel)
        expect(await cancel.innerText()).toBe('取消')
        if (touch) {
          expect((await finish(page).boundingBox())!.height).toBeGreaterThanOrEqual(44)
          expect((await cancel.boundingBox())!.height).toBeGreaterThanOrEqual(44)
        }
        await page.locator('.composer-stack').screenshot({ path: `${OUTPUT}/${name}.png`, animations: 'disabled', caret: 'hide' })
        if (name === 'phone-dark' || narrow) {
          const long =
            '顺便检查 Safari 的窄屏布局。用真实窗口核对两种主题，试试把窗口横向缩小，再确认权限、听写和取消三个控件都还能点到。记录结果后可以补上这条回归测试。'
          await speech(page, 'partial', long)
          await preview.getByText(long, { exact: true }).waitFor()
          const fragments = await preview.evaluate(node => node.getClientRects().length)
          expect(fragments).toBeGreaterThan(1)
          await noHorizontalOverflow(page, page.locator('.composer-toolbar'))
          await page.locator('.composer-stack').screenshot({ path: `${OUTPUT}/${name}-long.png`, animations: 'disabled', caret: 'hide' })
        }
        await cancel.click()
        await mic(page).waitFor()
        await settleShell(page)
        await reachable(mic(page))

        await mic(page).evaluate(button => {
          button.addEventListener(
            'pointerdown',
            event => {
              button.setAttribute('data-hold-test', String((event as PointerEvent).pointerId))
            },
            { once: true },
          )
        })
        const hold = (await mic(page).boundingBox())!
        const x = hold.x + hold.width / 2
        const y = hold.y + hold.height / 2
        const input = touch ? await page.context().newCDPSession(page) : undefined
        if (input) await input.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
        else {
          await page.mouse.move(x, y)
          await page.mouse.down()
        }
        await listening(page)
        expect(await finish(page).evaluate(element => element.hasPointerCapture(Number(element.getAttribute('data-hold-test'))))).toBe(true)
        await speech(page, 'final', '再看看移动端的布局。')
        if (input) await input.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
        else await page.mouse.up()
        await expect.poll(() => promptValue(field(page))).toBe(DESIGN_TRANSCRIPT)
        await mic(page).waitFor()
      } finally {
        await page.context().close()
      }
    })
  }
})

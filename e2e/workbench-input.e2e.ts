import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium, webkit, type Page } from '@playwright/test'
import { expect, it } from 'vitest'
import type { Device, TaskDetail } from '@latch-code/protocol'
import type { HarnessPlugin } from '@latch-code/sdk'
import { MAC_BROWSER, browserLaunchOptions, connected, enrollBrowser } from './helpers/browser.ts'
import { startTestHost } from './helpers/host.ts'
import { promptValue } from './helpers/prompt.ts'

async function choose(page: Page, title: string) {
  await page.keyboard.press('Meta+k')
  const palette = page.getByRole('dialog', { name: '命令面板', exact: true })
  await palette.getByRole('searchbox').fill(title)
  await palette.getByRole('option', { name: title, exact: true }).click()
  await palette.waitFor({ state: 'hidden' })
}

// WebKit here is the Mac's: the case follows where focus and the reading position go.
it.each([{ name: 'chromium', engine: chromium }, ...(MAC_BROWSER ? [{ name: 'webkit', engine: webkit }] : [])])(
  '$name keeps the conversation, files, attachments and independent home draft through a new submission with an unknown result',
  async ({ engine, name }) => {
    let calls = 0
    const plugin: HarnessPlugin = {
      id: 'home-input',
      name: '首页输入验收',
      version: '1',
      description: 'Local fixture only.',
      activate(context) {
        context.registerProvider({
          id: 'home-model',
          name: '本地验收模型',
          model: 'fixture',
          async *stream() {
            calls++
            yield { type: 'text', text: '工作记录已保留。\n\n'.repeat(80) }
            yield { type: 'finish', reason: 'stop' }
          },
        })
      },
    }
    const host = await startTestHost({ demo: false, plugins: [plugin], providerId: 'home-model' })
    const browser = await engine.launch(engine === chromium ? browserLaunchOptions() : undefined)
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'zh-CN', reducedMotion: 'reduce' })
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    try {
      const owner = await host.enroll({ listener: 'unix' })
      const folder = join(host.root, 'home-project')
      await mkdir(folder)
      await writeFile(join(folder, 'home-reading.txt'), '文件预览在总览背后保留。')
      const added = await owner.addFolders({ name: '首页项目', paths: [folder] })
      const { workspace } = (await added.json()) as { workspace: { id: string } }
      const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          prompt: '原会话',
          workspaceId: workspace.id,
          model: { providerId: 'home-model', model: 'fixture' },
        },
      })
      await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status).toBe('idle')
      await owner.json(`tasks/${sessionId}`, { method: 'PATCH', body: { title: '原会话' } })
      await enrollBrowser(page, host, { name: '输入目标验收', scopes: ['admin'] })
      const { devices } = await owner.json<{ devices: Device[] }>('devices')
      const device = devices.find(item => item.name === '输入目标验收')!
      await owner.confirmedJson(`devices/${device.id}`, { method: 'PATCH', body: { dataScope: 'all' } })
      await page.reload()
      await connected(page)
      await expect
        .poll(() =>
          page.locator('.workbench-home .composer-input [role="textbox"]').evaluate(element => element === document.activeElement),
        )
        .toBe(true)
      let releaseDetail!: () => void
      const detailGate = new Promise<void>(resolve => {
        releaseDetail = resolve
      })
      await page.route(`**/link/api/tasks/${sessionId}`, async route => {
        await detailGate
        await route.continue()
      })
      await choose(page, '原会话')
      const input = page.locator('.workspace .composer-input [role="textbox"]').first()
      await input.fill('只属于原会话的草稿')
      releaseDetail()
      await page.locator('.transcript').getByText('工作记录已保留。', { exact: true }).first().waitFor()
      expect(await promptValue(input)).toBe('只属于原会话的草稿')
      await page.unroute(`**/link/api/tasks/${sessionId}`)
      await page.getByRole('button', { name: '收起侧栏', exact: true }).click()
      await page.locator('.work-rail').getByRole('button', { name: '新建会话', exact: true }).click({ trial: true })
      await page.getByRole('button', { name: '展开侧栏', exact: true }).click()
      expect(await promptValue(input)).toBe('只属于原会话的草稿')
      await page
        .locator('.workspace')
        .getByLabel('选择附件', { exact: true })
        .setInputFiles({ name: 'session.txt', mimeType: 'text/plain', buffer: Buffer.from('session attachment') })
      await expect.poll(() => page.locator('.workspace').getByRole('button', { name: 'session.txt', exact: true }).isEnabled()).toBe(true)
      await page.keyboard.press('Alt+p')
      const files = page.getByRole('dialog', { name: '搜索文件', exact: true })
      await files.getByRole('searchbox').fill('home-reading.txt')
      await files.getByRole('option', { name: 'home-reading.txt', exact: true }).click()
      const preview = page.getByRole('region', { name: '文件预览', exact: true })
      await preview.getByText('文件预览在总览背后保留。', { exact: true }).waitFor()
      await preview.getByRole('button', { name: '编辑', exact: true }).click()
      const edit = page.getByLabel('home-reading.txt 的内容', { exact: true })
      await edit.fill('尚未保存的原会话编辑。')
      const transcript = page.locator('.transcript').first()
      await transcript.hover()
      const bottom = await transcript.evaluate(element => element.scrollTop)
      await page.mouse.wheel(0, -1500)
      await expect.poll(() => transcript.evaluate(element => element.scrollTop)).toBeLessThan(bottom)
      // For 700 ms after a wheel the reader is still scrolling: a new layout is then taken as the place they went to, and
      // nothing is put back. The place to return to is the one they stop at.
      await page.waitForTimeout(700)
      const reading = await transcript.evaluate(element => {
        const top = element.getBoundingClientRect().top
        const paragraphs = [...element.querySelectorAll('p')].map(paragraph => paragraph.getBoundingClientRect().top)
        const index = paragraphs.findIndex(y => y >= top + 24)
        return index < 0 ? undefined : { index, offset: paragraphs[index]! - top }
      })
      if (!reading) throw new Error('No paragraph at the reading position')
      const readingLine = await transcript.locator('p').nth(reading.index).elementHandle()
      const mounted = await transcript.elementHandle()
      await page.locator('.sidebar [data-space-primary]').click()
      const home = page.locator('.workbench-home')
      const draft = home.getByRole('textbox', { name: '新会话消息', exact: true })
      expect(await promptValue(draft)).toBe('')
      await draft.fill('只属于首页的新任务')
      await home
        .getByLabel('选择附件', { exact: true })
        .setInputFiles({ name: 'home.txt', mimeType: 'text/plain', buffer: Buffer.from('home attachment') })
      await expect.poll(() => home.getByRole('button', { name: 'home.txt', exact: true }).isEnabled()).toBe(true)
      expect(await home.getByRole('button', { name: 'session.txt', exact: true }).count()).toBe(0)
      // 新建会话 is the home with its input focused: the reading session stays open under it, so its unsaved edit is
      // not asked about, and the home keeps its route, draft and attachment target.
      await home.getByRole('button', { name: 'home.txt', exact: true }).focus()
      await page.locator('.sidebar').getByRole('button', { name: '新建会话', exact: true }).click()
      await expect.poll(() => draft.evaluate(element => element === document.activeElement)).toBe(true)
      expect(await page.getByRole('dialog', { name: '放弃你的修改？', exact: true }).count()).toBe(0)
      expect(await home.isVisible()).toBe(true)
      expect(await page.locator('main.workspace').getAttribute('inert')).toBe('')
      expect(await mounted!.evaluate(element => element.isConnected)).toBe(true)
      expect(await promptValue(draft)).toBe('只属于首页的新任务')
      expect(await home.getByRole('button', { name: 'home.txt', exact: true }).isEnabled()).toBe(true)
      await page.setViewportSize({ width: 390, height: 844 })
      await home.locator('.workbench-phone-heading').waitFor()
      // A phone has no sheet for a new session: the key leads to the same home input, with what it already holds.
      await home.getByRole('button', { name: 'home.txt', exact: true }).focus()
      await page.keyboard.press('Alt+n')
      await expect.poll(() => draft.evaluate(element => element === document.activeElement)).toBe(true)
      expect(await page.getByRole('dialog', { name: '新会话', exact: true }).count()).toBe(0)
      expect(await page.getByRole('button', { name: '新会话选项', exact: true }).count()).toBe(0)
      expect(await promptValue(draft)).toBe('只属于首页的新任务')
      expect(await home.getByRole('button', { name: 'home.txt', exact: true }).isEnabled()).toBe(true)
      expect(await home.getByRole('button', { name: 'session.txt', exact: true }).count()).toBe(0)
      expect(await page.getByRole('dialog', { name: '放弃你的修改？', exact: true }).count()).toBe(0)
      // The phone's input is the text over one line of ＋, the Harness, the one entry and send; the project is the
      // headline's over it.
      const line = home.locator('form.composer .composer-toolbar')
      expect(
        await home
          .locator('.home-headline')
          .getByRole('button', { name: /^项目：/u })
          .count(),
      ).toBe(1)
      expect(await line.getByRole('button', { name: /^Harness：/u }).count()).toBe(1)
      expect(await home.locator('form.composer .composer-input [role="textbox"]').count()).toBe(1)
      expect(await line.locator('.send-button').getAttribute('aria-label')).toBe('发送')
      expect(await home.isVisible()).toBe(true)
      await page.setViewportSize({ width: 1440, height: 1000 })
      // The session under the home is still the current row; it leads back.
      await page.locator(`.sidebar [data-task-id="${sessionId}"]`).filter({ visible: true }).click()
      expect(await promptValue(input)).toBe('只属于原会话的草稿')
      expect(await mounted!.evaluate(element => element.isConnected)).toBe(true)
      expect(await readingLine.evaluate(element => element.isConnected)).toBe(true)
      // The same paragraph should stay in the reading viewport, allowing for pixel rounding after resizing.
      await expect
        .poll(async () => {
          const offset = await readingLine.evaluate(
            element => element.getBoundingClientRect().top - element.closest('.transcript')!.getBoundingClientRect().top,
          )
          return Math.abs(offset - reading.offset)
        })
        .toBeLessThanOrEqual(2)
      expect(await edit.isVisible()).toBe(true)
      expect(await edit.inputValue()).toBe('尚未保存的原会话编辑。')
      await edit.fill('文件预览在总览背后保留。')
      expect(await page.locator('.workspace').getByRole('button', { name: 'session.txt', exact: true }).isEnabled()).toBe(true)
      expect(await page.locator('.workspace').getByRole('button', { name: 'home.txt', exact: true }).count()).toBe(0)
      await page.locator('.sidebar [data-space-primary]').click()
      expect(await promptValue(draft)).toBe('只属于首页的新任务')
      for (const width of [320, 390]) {
        await page.setViewportSize({ width, height: 844 })
        // A phone's start screen is pushed over its list: its heading holds the way back and 搜索.
        const navigation = home.locator('.workbench-phone-heading')
        for (const label of ['返回会话列表', '搜索'])
          expect((await navigation.getByRole('button', { name: label, exact: true }).boundingBox())!.height).toBeGreaterThanOrEqual(44)
        await navigation.getByRole('button', { name: '搜索', exact: true }).click()
        const palette = page.getByRole('dialog', { name: '命令面板', exact: true })
        await palette.getByRole('searchbox').fill('原会话')
        await page.keyboard.press('Escape')
        expect(await palette.getByRole('searchbox').inputValue()).toBe('')
        await page.keyboard.press('Escape')
        await palette.waitFor({ state: 'hidden' })
        expect(await promptValue(draft)).toBe('只属于首页的新任务')
        await navigation.getByRole('button', { name: '返回会话列表', exact: true }).click()
        const history = page.locator('.phone-list:not([inert])')
        await history.locator(`[data-task-id="${sessionId}"]`).click()
        await page.locator('.workspace .topbar').getByRole('button', { name: '返回会话列表', exact: true }).click()
        await history.getByRole('button', { name: '新建会话', exact: true }).click()
        expect(await promptValue(draft)).toBe('只属于首页的新任务')
        expect(await home.getByRole('button', { name: 'home.txt', exact: true }).isEnabled()).toBe(true)
      }
      await page.setViewportSize({ width: 1440, height: 1000 })
      await home.getByRole('button', { name: /^项目：/u }).click()
      await page.getByRole('menuitemradio', { name: '首页项目', exact: true }).click()
      const requests: Array<{ requestId: string; sessionId?: string; prompt: string; attachmentIds?: string[] }> = []
      await page.route('**/link/api/tasks', async route => {
        if (route.request().method() !== 'POST') return route.continue()
        requests.push(route.request().postDataJSON() as (typeof requests)[number])
        if (requests.length === 1) return route.abort('failed')
        return route.continue()
      })
      await home.getByRole('button', { name: '发送', exact: true }).click()
      const sending = page.locator('main.workspace[data-pending-start]:not([inert])')
      const firstMessage = sending.locator('.transcript .user-bubble').getByText('只属于首页的新任务', { exact: true })
      const pending = sending.locator('.pending-submission')
      const retry = pending.getByRole('button', { name: '重试这次提交', exact: true })
      await firstMessage.waitFor()
      await retry.waitFor()
      expect(await home.isVisible()).toBe(false)
      expect(await promptValue(sending.locator('form[hidden] .composer-input [role="textbox"]'))).toBe('只属于首页的新任务')
      const [request] = requests
      expect(request).toMatchObject({ requestId: expect.any(String), prompt: '只属于首页的新任务' })
      expect(request!.sessionId).toBeUndefined()
      expect(request!.attachmentIds).toHaveLength(1)
      expect(await sending.getAttribute('data-pending-start')).toBe(request!.requestId)
      expect(await host.host.bridge.listTasks()).toHaveLength(1)
      const pendingBox = await pending.boundingBox()
      const messageBox = await firstMessage.boundingBox()
      expect(pendingBox!.y - (messageBox!.y + messageBox!.height)).toBeGreaterThanOrEqual(8)
      expect(pendingBox!.y + pendingBox!.height).toBeLessThanOrEqual(page.viewportSize()!.height)
      await retry.click()
      await expect.poll(() => calls).toBe(2)
      expect(requests).toEqual([request, request])
      await sending.waitFor({ state: 'detached' })
      await page.locator('main.workspace:not([inert]) .transcript .user-bubble').getByText('只属于首页的新任务', { exact: true }).waitFor()
      const tasks = await host.host.bridge.listTasks()
      expect(tasks).toHaveLength(2)
      const created = await owner.json<TaskDetail>(`tasks/${tasks.find(task => task.id !== sessionId)!.id}`)
      expect(created.messages.find(message => message.role === 'user')?.attachments?.map(item => item.name)).toEqual(['home.txt'])
      await choose(page, '原会话')
      expect(await promptValue(input)).toBe('只属于原会话的草稿')
      await mkdir('test-results/workbench-input', { recursive: true })
      await page.screenshot({ path: `test-results/workbench-input/restored-session-${name}.png`, animations: 'disabled' })
    } finally {
      await context.close()
      await browser.close()
      await host.close()
    }
  },
)

it.each([{ name: 'chromium', engine: chromium }, ...(MAC_BROWSER ? [{ name: 'webkit', engine: webkit }] : [])])(
  '$name grows the composer without transient scrollbars or line-wrap jumps and keeps text width steady across the scroll threshold',
  async ({ engine }) => {
    const plugin: HarnessPlugin = {
      id: 'composer-scroll-stability',
      name: '输入框滚动稳定验收',
      version: '1',
      description: 'Local fixture only.',
      activate(context) {
        context.registerProvider({
          id: 'composer-model',
          name: '本地验收模型',
          model: 'fixture',
          async *stream() {
            yield { type: 'text', text: '收到。' }
            yield { type: 'finish', reason: 'stop' }
          },
        })
      },
    }
    const host = await startTestHost({ demo: false, plugins: [plugin], providerId: 'composer-model' })
    const browser = await engine.launch(
      engine === chromium ? { ...browserLaunchOptions(), ignoreDefaultArgs: ['--hide-scrollbars'] } : undefined,
    )
    // Keep motion enabled so the 120ms `.cm-scroller` height transition actually runs.
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'no-preference' })
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    try {
      const owner = await host.enroll({ listener: 'unix' })
      const folder = join(host.root, 'composer-project')
      await mkdir(folder)
      const added = await owner.addFolders({ name: '输入项目', paths: [folder] })
      const { workspace } = (await added.json()) as { workspace: { id: string } }
      const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          prompt: '初始消息',
          workspaceId: workspace.id,
          model: { providerId: 'composer-model', model: 'fixture' },
        },
      })
      await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status).toBe('idle')
      await enrollBrowser(page, host, { name: '输入框验收', scopes: ['admin'] })
      await connected(page)
      await choose(page, '初始消息')
      const textbox = page.locator('.workspace .composer-input [role="textbox"]').first()
      await textbox.waitFor()
      await textbox.click()

      const twoLineDraft =
        '我发现我们现在的侧边栏拖拽以及左右侧栏的出现和消失没有流畅的过渡动画，而且存在比较严重的不跟手问题，请整体帮我排查下现在的 UI 表现和性能问题，分析出我们的瓶颈在哪'

      const before = await page.evaluate(() => {
        const scroller = document.querySelector<HTMLElement>('.workspace .composer-input .cm-scroller')!
        const content = scroller.querySelector<HTMLElement>('.cm-content')!
        const style = getComputedStyle(content)
        return {
          height: scroller.getBoundingClientRect().height,
          textBoxWidth: content.clientWidth - Number.parseFloat(style.paddingLeft) - Number.parseFloat(style.paddingRight),
          overflowY: getComputedStyle(scroller).overflowY,
          scrollable: scroller.hasAttribute('data-scrollable'),
        }
      })
      expect(before.overflowY).toBe('clip')
      expect(before.scrollable).toBe(false)

      // Instrument every animation frame across the 120ms growth transition while pasting 2 lines.
      const transitionCheck = page.evaluate(draft => {
        const scroller = document.querySelector<HTMLElement>('.workspace .composer-input .cm-scroller')!
        const content = scroller.querySelector<HTMLElement>('.cm-content')!
        let scrollEvents = 0
        const onScroll = () => {
          scrollEvents++
        }
        scroller.addEventListener('scroll', onScroll, { passive: true })

        const data = new DataTransfer()
        data.setData('text/plain', draft)
        content.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))

        return new Promise<{
          scrollEvents: number
          maxScrollTop: number
          maxTrackWidth: number
          sawScrollable: boolean
          sawUiScrolling: boolean
          overflowValues: string[]
          lineWidths: number[]
          finalHeight: number
          finalTextBoxWidth: number
        }>(resolve => {
          const started = performance.now()
          const startHeight = scroller.getBoundingClientRect().height
          let grownAt: number | undefined
          let maxScrollTop = 0
          let maxTrackWidth = 0
          let sawScrollable = false
          let sawUiScrolling = false
          const overflowValues = new Set<string>()
          const lineWidths = new Set<number>()
          const sample = () => {
            const scrollerStyle = getComputedStyle(scroller)
            const contentStyle = getComputedStyle(content)
            maxScrollTop = Math.max(maxScrollTop, scroller.scrollTop)
            maxTrackWidth = Math.max(maxTrackWidth, scroller.offsetWidth - scroller.clientWidth)
            if (scroller.hasAttribute('data-scrollable')) sawScrollable = true
            if (scroller.classList.contains('ui-scrolling')) sawUiScrolling = true
            overflowValues.add(scrollerStyle.overflowY)
            const textBoxWidth = Math.round(
              content.clientWidth - Number.parseFloat(contentStyle.paddingLeft) - Number.parseFloat(contentStyle.paddingRight),
            )
            lineWidths.add(textBoxWidth)
            if (scroller.getBoundingClientRect().height > startHeight) grownAt ??= performance.now()
            // The growth starts once the pasted text is laid out, a frame or more later. Watch until well past its end.
            if (performance.now() < (grownAt === undefined ? started + 5_000 : grownAt + 240)) {
              requestAnimationFrame(sample)
              return
            }
            scroller.removeEventListener('scroll', onScroll)
            const finalStyle = getComputedStyle(content)
            resolve({
              scrollEvents,
              maxScrollTop,
              maxTrackWidth,
              sawScrollable,
              sawUiScrolling,
              overflowValues: [...overflowValues],
              lineWidths: [...lineWidths],
              finalHeight: scroller.getBoundingClientRect().height,
              finalTextBoxWidth:
                content.clientWidth - Number.parseFloat(finalStyle.paddingLeft) - Number.parseFloat(finalStyle.paddingRight),
            })
          }
          requestAnimationFrame(sample)
        })
      }, twoLineDraft)

      const result = await transitionCheck
      expect(result.scrollEvents).toBe(0)
      expect(result.maxScrollTop).toBe(0)
      expect(result.maxTrackWidth).toBe(0)
      expect(result.sawScrollable).toBe(false)
      expect(result.sawUiScrolling).toBe(false)
      expect(result.overflowValues).toEqual(['clip'])
      expect(result.lineWidths).toHaveLength(1)
      expect(result.finalHeight).toBeGreaterThan(before.height + 16)
      expect(Math.abs(result.finalTextBoxWidth - before.textBoxWidth)).toBeLessThanOrEqual(1)

      // Crossing `--prompt-max-height` enables scrolling while keeping the text box width identical (zero horizontal reflow).
      const longDraft = Array.from({ length: 12 }, (_, index) => `第 ${index + 1} 行：${twoLineDraft}`).join('\n')
      await textbox.fill(longDraft)
      await expect
        .poll(() =>
          page.evaluate(() =>
            document.querySelector<HTMLElement>('.workspace .composer-input .cm-scroller')!.hasAttribute('data-scrollable'),
          ),
        )
        .toBe(true)
      const scrolled = await page.evaluate(() => {
        const scroller = document.querySelector<HTMLElement>('.workspace .composer-input .cm-scroller')!
        const content = scroller.querySelector<HTMLElement>('.cm-content')!
        const style = getComputedStyle(content)
        scroller.scrollTop = 48
        return {
          overflowY: getComputedStyle(scroller).overflowY,
          height: scroller.getBoundingClientRect().height,
          maxHeight: Number.parseFloat(getComputedStyle(scroller).maxHeight),
          trackWidth: scroller.offsetWidth - scroller.clientWidth,
          textBoxWidth: content.clientWidth - Number.parseFloat(style.paddingLeft) - Number.parseFloat(style.paddingRight),
          scrollTop: scroller.scrollTop,
        }
      })
      expect(scrolled.overflowY).toBe('auto')
      expect(scrolled.height).toBeLessThanOrEqual(scrolled.maxHeight + 1)
      expect(scrolled.trackWidth).toBe(10)
      expect(scrolled.scrollTop).toBeGreaterThan(0)
      expect(Math.abs(scrolled.textBoxWidth - before.textBoxWidth)).toBeLessThanOrEqual(1)

      // Shrinking back under `--prompt-max-height` exits scrollable mode, resets scrollTop to 0, and keeps text width unchanged.
      await textbox.fill(twoLineDraft)
      await expect
        .poll(() =>
          page.evaluate(() =>
            document.querySelector<HTMLElement>('.workspace .composer-input .cm-scroller')!.hasAttribute('data-scrollable'),
          ),
        )
        .toBe(false)
      const shrunk = await page.evaluate(() => {
        const scroller = document.querySelector<HTMLElement>('.workspace .composer-input .cm-scroller')!
        const content = scroller.querySelector<HTMLElement>('.cm-content')!
        const style = getComputedStyle(content)
        return {
          overflowY: getComputedStyle(scroller).overflowY,
          scrollTop: scroller.scrollTop,
          textBoxWidth: content.clientWidth - Number.parseFloat(style.paddingLeft) - Number.parseFloat(style.paddingRight),
        }
      })
      expect(shrunk.overflowY).toBe('clip')
      expect(shrunk.scrollTop).toBe(0)
      expect(Math.abs(shrunk.textBoxWidth - before.textBoxWidth)).toBeLessThanOrEqual(1)
    } finally {
      await context.close()
      await browser.close()
      await host.close()
    }
  },
  120_000,
)

import { mkdir } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { chromium, type Locator } from '@playwright/test'
import { expect, it } from 'vitest'
import { codeContextQuote, codeContextStart, type AppSnapshot, type TaskDetail } from '@latch-code/protocol'
import type { TestDevice } from '@latch-code/testkit'
import { browserLaunchOptions, connected, enrollBrowser } from './helpers/browser.ts'
import { startTestHost } from './helpers/host.ts'
import { noHorizontalOverflow, openSession, phoneStartScreen, reachable } from './helpers/layout.ts'
import { promptValue, setPromptSelection } from './helpers/prompt.ts'
import { VISUAL_TIME, VISUAL_VIEWPORTS, visualContext } from './helpers/visual.ts'
import { homeInput, switchView } from './helpers/workbench.ts'

const passage = 'Keep the original\nrevision.'
const sourceTitle = '审阅配对页的粘贴入口'

it.each([
  { width: 1440, height: 960 },
  { width: 820, height: 1180 },
  { width: 390, height: 844 },
])('references authorized work and returns to a quoted passage at $width px', async ({ width, height }) => {
  let clock = VISUAL_TIME - 4 * 24 * 60 * 60_000
  const host = await startTestHost({
    now: () => VISUAL_TIME,
    clock: () => clock,
    hostName: '工作电脑',
    providerId: 'reference-ui',
    plugins: [
      {
        id: 'reference-fixture',
        name: 'References',
        version: '1',
        description: '',
        activate(context) {
          context.registerProvider({
            id: 'reference-ui',
            name: 'References',
            model: 'fake',
            async *stream() {
              yield { type: 'text', text: `First result. ${passage} Last result.` }
              yield { type: 'finish', reason: 'stop' }
            },
          })
        },
      },
    ],
  })
  // The headless shell does not move a read-only caret, even with the caret-browsing flag.
  const browser = await chromium.launch({ ...browserLaunchOptions(), channel: 'chromium', args: ['--enable-caret-browsing'] })
  try {
    const owner = await host.enroll({ listener: 'unix' })
    async function start(prompt: string) {
      const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: { requestId: randomUUID(), prompt, workspaceId: 'default', mode: 'agent' },
      })
      await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status).toBe('idle')
      return sessionId
    }
    for (const title of [
      '整理旧的配对文档',
      '把 relay 的超时设为可配置',
      '检查 iPad 恢复会话后的草稿与附件',
      '官网首页换新截图',
      '每日依赖检查',
      '分析 relay 连接超时',
      '升级 swift-nio 至 2.104',
    ]) {
      await start(title)
      clock += 12 * 60 * 60_000
    }
    const source = await start(sourceTitle)
    await owner.json(`tasks/${source}`, { method: 'PATCH', body: { title: sourceTitle } })
    clock = VISUAL_TIME
    const target = await start('继续检查配对流程')
    const page = await browser.newPage({
      viewport: { width, height },
      hasTouch: width <= 820,
      colorScheme: width === 390 ? 'dark' : 'light',
      reducedMotion: 'reduce',
      timezoneId: 'Asia/Shanghai',
    })
    await page.clock.setFixedTime(VISUAL_TIME)
    page.setDefaultTimeout(10000)
    const shots = 'test-results/conversation-references'
    await mkdir(shots, { recursive: true })
    const capture = async (step: string, prepare?: () => Promise<void>) => {
      await prepare?.()
      await page.screenshot({ path: `${shots}/${step}-${width}.png`, animations: 'disabled' })
    }
    await enrollBrowser(page, host, { name: '会话上下文' })
    await openSession(page, target)
    const input = page.locator('.composer .cm-content:visible')
    const codeQuote = codeContextQuote('配对页截取的旧提示。', 'zh')
    if (width === 1440) await input.fill(`请比对两条提示。\n\n${codeQuote}`)
    const openPicker = async () => {
      await page.locator('.attachment-button:visible').click()
      await page.getByRole('menuitem', { name: '引用会话', exact: true }).click()
    }
    const referencePath = `/link/api/tasks/${target}/conversation-references`
    // Hold the actual Host response after the authorization has already been created or revoked.
    async function checkPendingWrite(method: 'POST' | 'DELETE', dialog: Locator, write: () => Promise<void>) {
      let release!: () => void
      const held = new Promise<void>(resolve => {
        release = resolve
      })
      let committed = false
      await page.route(
        `**${referencePath}`,
        async route => {
          expect(route.request().method()).toBe(method)
          const response = await route.fetch()
          committed = response.ok()
          await held
          await route.fulfill({ response })
        },
        { times: 1 },
      )
      try {
        await write()
        await expect.poll(() => committed).toBe(true)
        await page.keyboard.press('Escape')
        expect(await dialog.evaluate(element => element.matches(':modal'))).toBe(true)
        expect(await dialog.getByRole('button', { name: '关闭', exact: true }).count()).toBe(0)
      } finally {
        release()
      }
    }
    const requests: string[] = []
    page.on('request', request => {
      if (request.method() === 'POST' && new URL(request.url()).pathname === referencePath) requests.push(request.postData() ?? '')
    })
    const picker = page.getByRole('dialog', { name: '引用会话' })
    const search = picker.getByRole('searchbox', { name: '搜索会话标题' })
    const includeOutputs = picker.getByRole('checkbox', { name: '包含工具输出' })
    const confirm = picker.getByRole('button', { name: '引用', exact: true })
    const candidate = picker.getByRole('radio', { name: sourceTitle, exact: true })
    await openPicker()
    await candidate.waitFor({ state: 'attached' })
    expect(await confirm.isDisabled()).toBe(true)
    expect(await includeOutputs.isChecked()).toBe(false)
    await picker.getByText(/引用时已结束的全部问答/u).waitFor()
    await search.fill('找不到这条会话')
    expect(await picker.getByRole('radio').count()).toBe(0)
    expect(await confirm.isDisabled()).toBe(true)
    await search.fill('粘贴')
    await search.press('ArrowDown')
    await expect.poll(() => candidate.isChecked()).toBe(true)
    expect(await confirm.isEnabled()).toBe(true)
    expect(await candidate.evaluate(element => element === document.activeElement)).toBe(true)
    await search.fill('不在结果里')
    expect(await confirm.isDisabled()).toBe(true)
    await search.fill('粘贴')
    expect(await candidate.isChecked()).toBe(false)
    await search.press('Enter')
    expect(await candidate.isChecked()).toBe(true)
    await picker.getByRole('button', { name: '关闭', exact: true }).click()
    await picker.waitFor({ state: 'hidden' })
    expect(requests).toHaveLength(0)
    await openPicker()
    await candidate.waitFor({ state: 'attached' })
    expect(await candidate.isChecked()).toBe(false)
    expect(await confirm.isDisabled()).toBe(true)
    if (width === 390) {
      // The attachment sheet has closed. The remaining picker must keep its own scrim.
      await expect
        .poll(() =>
          picker.evaluate(
            dialog =>
              document.querySelectorAll('dialog:modal').length === 1
              && getComputedStyle(dialog, '::backdrop').backgroundColor !== 'rgba(0, 0, 0, 0)',
          ),
        )
        .toBe(true)
    }
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme })
      await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe(colorScheme)
      await capture(`picker-${colorScheme}`)
      if (width === 1440 && colorScheme === 'light') {
        await picker.screenshot({ path: `${shots}/picker-desktop-detail.png`, animations: 'disabled', caret: 'hide' })
      }
    }
    // The selection and the grant's scope are both reversible until the explicit confirmation.
    const confirmBeforeScroll = await confirm.boundingBox()
    await picker.getByText('整理旧的配对文档', { exact: true }).click()
    const other = picker.getByRole('radio', { name: '整理旧的配对文档', exact: true })
    expect(await other.isChecked()).toBe(true)
    expect(await confirm.boundingBox()).toEqual(confirmBeforeScroll)
    await picker.getByText(sourceTitle, { exact: true }).click()
    expect(await candidate.isChecked()).toBe(true)
    expect(await other.isChecked()).toBe(false)
    if (width === 390) {
      const trailingEdge = await includeOutputs.evaluate(input => {
        const box = input.closest('label')!.getBoundingClientRect()
        return { x: box.right - 8, y: box.top + box.height / 2 }
      })
      await page.touchscreen.tap(trailingEdge.x, trailingEdge.y)
      expect(await includeOutputs.isChecked()).toBe(true)
    } else await includeOutputs.check()
    await picker.getByText(/“工作”范围可见的已结束工具输出/u).waitFor()
    await capture('picker-selected')
    await search.fill('粘贴')
    await includeOutputs.setChecked(width === 390)
    await capture('picker')
    expect(requests).toHaveLength(0)
    if (width === 1440) {
      const english = await browser.newPage({ locale: 'en-US', viewport: { width, height }, colorScheme: 'dark' })
      await english.clock.setFixedTime(VISUAL_TIME)
      await enrollBrowser(english, host, { followSystemLanguage: true })
      await openSession(english, target)
      await english.locator('.attachment-button:visible').click()
      await english.getByRole('menuitem', { name: 'Reference a conversation', exact: true }).click()
      const dialog = english.getByRole('dialog', { name: 'Reference a conversation' })
      await dialog.getByText(/all user and assistant messages settled at the time of reference/u).waitFor()
      await dialog.getByText(sourceTitle, { exact: true }).click()
      await dialog.getByRole('checkbox', { name: 'Include tool outputs' }).check()
      await dialog.getByText(/outputs visible with work access/u).waitFor()
      await dialog.getByRole('button', { name: 'Add reference' }).waitFor()
      await english.screenshot({ path: `${shots}/picker-en-dark.png`, animations: 'disabled' })
      await english.close()
    }
    if (width === 1440) {
      const attempts: string[] = []
      const url = `**/link/api/tasks/${target}/conversation-references`
      await page.route(url, async route => {
        attempts.push(route.request().postDataJSON().requestId)
        await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'fixture unavailable' }) })
      })
      for (const include of [false, true, false]) {
        await includeOutputs.setChecked(include)
        const failed = page.waitForResponse(response => response.status() === 503 && response.url().endsWith('/conversation-references'))
        await confirm.click()
        await failed
        await expect.poll(() => includeOutputs.isEnabled()).toBe(true)
        expect(await picker.getByRole('button', { name: '关闭', exact: true }).isEnabled()).toBe(true)
      }
      expect(attempts[0]).toBe(attempts[2])
      expect(attempts[1]).not.toBe(attempts[0])
      await page.unroute(url)
    }
    const grant = page.waitForRequest(
      request => request.method() === 'POST' && new URL(request.url()).pathname === `/link/api/tasks/${target}/conversation-references`,
    )
    await checkPendingWrite('POST', picker, () => (width === 1440 ? confirm.press('Enter') : confirm.click()))
    const submitted = (await grant).postDataJSON()
    expect(submitted).toMatchObject({ history: 'all-settled', source })
    if (width === 390) expect(submitted.includeToolOutputs).toBe(true)
    else expect(submitted).not.toHaveProperty('includeToolOutputs')
    await expect.poll(() => promptValue(input)).toContain('[conversation-ref:')
    const authorizedDraft = await promptValue(input)
    expect(authorizedDraft).not.toContain(passage)
    if (width === 1440) {
      const quote = codeContextStart(authorizedDraft)
      expect(quote).toBeDefined()
      expect(authorizedDraft.slice(0, quote)).toContain('[conversation-ref:')
      expect(authorizedDraft.slice(quote)).toBe(codeQuote)
      // This fixture sends from a Code session, where the Host accepts the explicit reference separately from a Code quote.
      const marker = authorizedDraft.split('\n').find(line => line.startsWith('[conversation-ref:'))
      await input.fill(`${marker}\n`)
    }
    await input.locator('.prompt-chip[data-kind=conversation] .prompt-chip-label').filter({ hasText: sourceTitle }).waitFor()
    await capture('draft', () => input.locator('.prompt-chip[data-kind=conversation]').waitFor())
    if (width === 390) {
      await openPicker()
      expect(await includeOutputs.isChecked()).toBe(false)
      await picker.getByRole('button', { name: '已授权引用' }).click()
      await page.getByRole('dialog', { name: '已授权引用' }).getByText('消息正文和工具输出', { exact: true }).waitFor()
      await page.keyboard.press('Escape')
    }
    await input.press('Meta+Enter')
    await expect
      .poll(async () =>
        (await owner.json<TaskDetail>(`tasks/${target}`)).messages.some(m => m.role === 'user' && m.text.includes('[conversation-ref:')),
      )
      .toBe(true)
    await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${target}`)).summary.status).toBe('idle')
    const reply = page.locator('.message-assistant:not(.is-live) .message-text p').first()
    const action = page.getByRole('button', { name: '引用这句话', exact: true })
    const selected = () =>
      page.evaluate(() => {
        const selection = document.getSelection()
        return selection?.rangeCount ? selection.getRangeAt(0).toString() : ''
      })
    await reply.scrollIntoViewIfNeeded()
    // A programmatic highlight can run in the click immediately after pointerup.
    await reply.evaluate(node => {
      node.addEventListener('click', () => document.getSelection()!.setBaseAndExtent(node.firstChild!, 0, node.firstChild!, 5), {
        once: true,
      })
    })
    await reply.click()
    expect(await selected()).toBe('First')
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    expect(await action.isVisible()).toBe(false)

    if (width === 390) {
      // The OS normally chooses the word on a long press. Reproduce its selection and pointer handoff explicitly.
      for (const end of ['touchcancel', 'touchend'] as const) {
        await reply.evaluate(node => {
          const selection = document.getSelection()!
          selection.removeAllRanges()
          const touch = new Touch({ identifier: 1, target: node })
          node.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [touch] }))
          node.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: 1, pointerType: 'touch' }))
          selection.setBaseAndExtent(node.firstChild!, 0, node.firstChild!, 5)
        })
        expect(await action.isVisible()).toBe(false)
        await reply.dispatchEvent(end)
        await expect.poll(() => action.isVisible()).toBe(end === 'touchend')
      }
    }

    await reply.click()
    // Chromium extends an existing selection with Shift+Arrow even when static text has no keyboard caret.
    await reply.evaluate(node => document.getSelection()!.setBaseAndExtent(node.firstChild!, 0, node.firstChild!, 1))
    await page.keyboard.down('Shift')
    await page.keyboard.press('ArrowRight')
    await expect.poll(selected).toBe('Fi')
    expect(await action.isVisible()).toBe(false)
    await page.keyboard.up('Shift')
    await action.waitFor()

    const points = await reply.evaluate((node, phrase) => {
      const text = node.firstChild!
      const start = text.textContent!.indexOf(phrase)
      const point = (index: number) => {
        const range = document.createRange()
        range.setStart(text, index)
        range.collapse(true)
        const bounds = range.getBoundingClientRect()
        return { x: bounds.left, y: bounds.top + bounds.height / 2 }
      }
      return { start: point(start), middle: point(start + 'Keep the'.length), end: point(start + phrase.length) }
    }, passage)
    await page.mouse.move(points.start.x, points.start.y)
    await page.mouse.down()
    expect(await action.isVisible()).toBe(false)
    await page.mouse.move(points.middle.x, points.middle.y, { steps: 6 })
    await expect.poll(selected).toBe('Keep the')
    // Someone can pause to read with the button still down. Even a settled selection must stay unobstructed.
    await page.waitForTimeout(350)
    expect(await action.isVisible()).toBe(false)
    await page.mouse.move(points.end.x, points.end.y, { steps: 6 })
    await expect.poll(selected).toBe(passage)
    expect(await action.isVisible()).toBe(false)
    await page.mouse.up()
    await action.waitFor()
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme })
      await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe(colorScheme)
      const alpha = await action.evaluate(button => {
        const canvas = document.createElement('canvas').getContext('2d')!
        for (const surface of [button.closest('.reply-quote-action')!, button]) {
          canvas.fillStyle = getComputedStyle(surface).backgroundColor
          canvas.fillRect(0, 0, 1, 1)
        }
        return canvas.getImageData(0, 0, 1, 1).data[3]
      })
      expect(alpha).toBe(255)
      await capture(`quote-action-${colorScheme}`)
      if (width === 1440 && colorScheme === 'dark') {
        const clip = await action.evaluate(button => {
          const control = button.getBoundingClientRect()
          const text = document.getSelection()!.getRangeAt(0).cloneRange()
          text.selectNodeContents(text.commonAncestorContainer)
          const paragraph = text.getBoundingClientRect()
          const x = Math.max(0, Math.min(control.left, paragraph.left) - 20)
          const y = Math.max(0, Math.min(control.top, paragraph.top) - 20)
          return {
            x,
            y,
            width: Math.min(innerWidth, Math.max(control.right, paragraph.right) + 20) - x,
            height: Math.min(innerHeight, Math.max(control.bottom, paragraph.bottom) + 20) - y,
          }
        })
        await page.screenshot({ path: `${shots}/quote-action-detail-dark.png`, clip, animations: 'disabled' })
      }
    }
    await page.emulateMedia({ colorScheme: width === 390 ? 'dark' : 'light' })
    // Scrolling a settled selection keeps its action available.
    await page.locator('.transcript:visible').first().dispatchEvent('scroll')
    if (width === 390) await action.tap()
    else await action.click()
    const quotedText = '> Keep the original\n> revision.'
    await expect.poll(() => promptValue(input)).toContain(quotedText)
    const chip = input.locator('.prompt-chip[data-kind=quote]')
    await chip.locator('.prompt-chip-icon svg.lucide-quote').waitFor()
    expect((await chip.locator('.prompt-chip-label').innerText()).replace(/\s+/gu, ' ')).toBe(passage.replace('\n', ' '))
    expect(await chip.evaluate(node => getComputedStyle(node).backgroundColor)).not.toBe('rgba(0, 0, 0, 0)')
    const outsideChip = await input.evaluate(element => {
      const copy = element.cloneNode(true) as HTMLElement
      copy.querySelector('.prompt-chip[data-kind=quote]')?.remove()
      return copy.textContent ?? ''
    })
    expect(outsideChip.trim()).toBe('')
    const reference = await promptValue(input)
    const modifier = process.platform === 'darwin' ? 'Meta' : 'Control'
    const undo = `${modifier}+z`
    // Immediately after quoting, the focused caret can delete the entire item and its generated separator.
    await page.keyboard.press('Backspace')
    expect(await promptValue(input)).toBe('')
    expect(await chip.count()).toBe(0)
    await page.keyboard.press(undo)
    expect(await promptValue(input)).toBe(reference)
    expect(await chip.count()).toBe(1)
    await page.keyboard.press(undo)
    expect(await promptValue(input)).toBe('')
    await page.keyboard.press(`${modifier}+Shift+z`)
    expect(await promptValue(input)).toBe(reference)
    const followUp = '请按这两行继续检查。'
    await page.keyboard.insertText(followUp)
    const draft = await promptValue(input)
    expect(draft).toBe(reference + followUp)
    const composer = page.locator('form.composer:visible')
    await composer.screenshot({ path: `${shots}/quote-draft-${width}.png`, animations: 'disabled', caret: 'hide' })
    if (width === 1440) {
      await page.emulateMedia({ colorScheme: 'dark' })
      await composer.screenshot({ path: `${shots}/quote-draft-dark-1440.png`, animations: 'disabled', caret: 'hide' })
      await page.emulateMedia({ colorScheme: 'light' })
    }
    await setPromptSelection(input, reference.length)
    await input.press('ArrowLeft')
    await input.press('Delete')
    expect(await chip.count()).toBe(0)
    expect(await promptValue(input)).toBe(followUp)
    await input.press(undo)
    expect(await promptValue(input)).toBe(draft)
    expect(await chip.count()).toBe(1)
    const code = draft.split('\n')[0]! + '\n> Example markup'
    const message = draft + '\n```text\n' + code + '\n```'
    await input.fill(message)
    await expect.poll(() => input.locator('.prompt-chip[data-kind=quote]').count()).toBe(1)
    await input.press('Meta+Enter')
    const sent = page.locator('.message-user').last()
    const sourceLink = sent.locator('button.user-reply-quote')
    await sourceLink.waitFor()
    expect(await sourceLink.innerText()).toBe(passage)
    expect(await sourceLink.getAttribute('aria-label')).toContain('查看引用原文')
    expect(await sent.locator('.user-bubble').innerText()).not.toContain('查看引用原文')
    expect(await sent.locator('[role="tooltip"]').filter({ hasText: '查看引用原文' }).isVisible()).toBe(false)
    expect((await owner.json<TaskDetail>(`tasks/${target}`)).messages).toContainEqual(
      expect.objectContaining({ role: 'user', text: message }),
    )
    expect(await sent.locator('pre.user-code').textContent()).toBe(code)
    await page.reload()
    await sourceLink.click()
    await expect.poll(selected).toBe(passage)
    await capture('passage', async () => {
      await sourceLink.click()
      await expect.poll(selected).toBe(passage)
    })
    expect(await action.isVisible()).toBe(false)
    expect(await sourceLink.evaluate(button => document.activeElement === button)).toBe(true)
    await page.keyboard.press('Shift+ArrowRight')
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    expect(await selected()).toBe(passage)
    expect(await action.isVisible()).toBe(false)
    if (width === 1440) {
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme })
        await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe(colorScheme)
        await sent.screenshot({ path: `${shots}/quote-sent-${colorScheme}-${width}.png`, animations: 'disabled' })
      }
      await page.emulateMedia({ colorScheme: 'light' })
    }
    if (width === 390) {
      await openPicker()
      await picker.getByRole('button', { name: '已授权引用' }).click()
      const revoked = page.waitForResponse(
        response => response.request().method() === 'DELETE' && new URL(response.url()).pathname === referencePath,
      )
      const grants = page.getByRole('dialog', { name: '已授权引用' })
      await checkPendingWrite('DELETE', grants, () => grants.getByRole('button', { name: '撤销', exact: true }).click())
      expect((await revoked).ok()).toBe(true)
      await expect.poll(() => page.getByRole('button', { name: '撤销', exact: true }).count()).toBe(0)
    }
  } finally {
    await browser.close()
    await host.close()
  }
})

async function startSession(owner: TestDevice, title: string, prompt = title) {
  const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
    method: 'POST',
    body: { prompt, requestId: randomUUID(), mode: 'agent', workspaceId: 'default' },
  })
  await expect.poll(async () => (await owner.json<TaskDetail>('tasks/' + sessionId)).summary.status).toBe('idle')
  await owner.json('tasks/' + sessionId, { method: 'PATCH', body: { title } })
  return sessionId
}

it('adds explicit references from @ and sidebar drops without sending unfinished grants or changing sessions', async () => {
  const host = await startTestHost({ hostName: '工作电脑' })
  const browser = await chromium.launch({ ...browserLaunchOptions(), channel: 'chromium' })
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const disk = await startSession(owner, '分析磁盘空间')
    const search = await startSession(owner, '搜索结果缓存')
    const target = await startSession(owner, '整理本周工作')
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce', colorScheme: 'light' })
    page.setDefaultTimeout(8000)
    await enrollBrowser(page, host, { name: '会话引用' })
    await openSession(page, target)
    const input = page.locator('.composer .cm-content:visible')
    const chip = input.locator('.prompt-chip[data-kind="conversation"]:not([aria-busy])')
    const menu = page.locator('.ui-suggest:popover-open')
    const endpoint = '**/link/api/tasks/' + target + '/conversation-references'
    const requests: { source: string; requestId: string; includeToolOutputs?: true }[] = []
    const shots = 'test-results/conversation-references'
    await mkdir(shots, { recursive: true })
    let release!: () => void
    const released = new Promise<void>(resolve => {
      release = resolve
    })
    let releaseDrag!: () => void
    const heldDrag = new Promise<void>(resolve => {
      releaseDrag = resolve
    })
    let reject = false
    await page.route(endpoint, async route => {
      if (route.request().method() !== 'POST') return route.continue()
      const body = route.request().postDataJSON()
      const index = requests.push(body)
      if (reject)
        return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'temporary failure' }) })
      const response = await route.fetch()
      if (index === 1) await released
      if (index === 4) await heldDrag
      await route.fulfill({ response })
    })
    for (const [width, height] of [
      [1440, 900],
      [820, 1080],
      [390, 844],
    ] as const) {
      await page.setViewportSize({ width, height })
      await input.fill('@')
      await menu.getByRole('option').filter({ hasText: '分析磁盘空间' }).waitFor()
      expect(await menu.getByRole('option').filter({ hasText: '整理本周工作' }).count()).toBe(0)
      expect(await input.getAttribute('aria-activedescendant')).toBeNull()
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme })
        await page.screenshot({ path: shots + '/mentions-' + width + '-' + colorScheme + '.png', animations: 'disabled' })
        const bounds = (await menu.boundingBox())!
        expect(bounds.y).toBeGreaterThanOrEqual(0)
        expect(bounds.x + bounds.width).toBeLessThanOrEqual(width + 1)
      }
      await input.press('Escape')
      await input.fill('')
    }
    expect(requests).toEqual([])
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.emulateMedia({ colorScheme: 'light' })
    await input.fill('请结合@@磁盘 的结果')
    await setPromptSelection(input, '请结合@@磁盘'.length)
    await menu.getByRole('option').filter({ hasText: '分析磁盘空间' }).waitFor()
    try {
      await input.press('Enter')
      await input.locator('.prompt-chip[aria-busy=true]').waitFor()
      await expect.poll(() => requests.length).toBe(1)
      expect(requests[0]).toMatchObject({ source: disk, history: 'all-settled' })
      expect(requests[0]).not.toHaveProperty('includeToolOutputs')
      await input.press('Meta+Enter')
      expect((await owner.json<TaskDetail>('tasks/' + target)).messages.filter(m => m.role === 'user')).toHaveLength(1)
      await setPromptSelection(input, (await promptValue(input)).length)
      await page.keyboard.insertText('，继续')
    } finally {
      release()
    }
    await chip.waitFor()
    await chip.click()
    const detail = page.getByRole('dialog', { name: '引用会话', exact: true })
    await detail.getByText('分析磁盘空间', { exact: true }).waitFor()
    expect(await detail.getByRole('checkbox', { name: '包含工具输出' }).isChecked()).toBe(false)
    await page.screenshot({ path: shots + '/mentions-scope.png', animations: 'disabled' })
    await detail.getByRole('button', { name: '关闭', exact: true }).click()
    await detail.waitFor({ state: 'hidden' })
    const text = await promptValue(input)
    expect(text).toMatch(/^请结合 \[conversation-ref:.*\] 分析磁盘空间 · read_conversation_reference 的结果，继续$/u)
    const source = (id: string) => page.locator('button.session-item-main[data-task-id="' + id + '"]:visible').first()
    const drop = async (id: string) => source(id).dragTo(page.locator('main.workspace'), { targetPosition: { x: 170, y: 210 } })
    await drop(disk)
    expect(await promptValue(input)).toBe(text)
    expect(requests).toHaveLength(1)
    reject = true
    await drop(search)
    const retry = page.locator('.composer').getByRole('button', { name: '重试', exact: true })
    await retry.waitFor()
    reject = false
    await retry.click()
    await expect.poll(() => chip.count()).toBe(2)
    expect(requests[1]!.requestId).toBe(requests[2]!.requestId)
    expect(await chip.locator('.prompt-chip-label').allTextContents()).toEqual(['分析磁盘空间', '搜索结果缓存'])
    await page.screenshot({ path: shots + '/mentions-draft.png', animations: 'disabled' })
    await input.press('ControlOrMeta+z')
    await expect.poll(() => promptValue(input)).toBe(text)
    await input.fill('')
    // The second drop settles first. Neither marker may get ahead of the other in the final draft.
    try {
      await drop(search)
      await expect.poll(() => requests.length).toBe(4)
      await drop(disk)
      await chip.filter({ hasText: '分析磁盘空间' }).waitFor()
      expect(await input.locator('.prompt-chip[aria-busy=true]').count()).toBe(1)
    } finally {
      releaseDrag()
    }
    await expect.poll(() => chip.count()).toBe(2)
    expect(await chip.locator('.prompt-chip-label').allTextContents()).toEqual(['搜索结果缓存', '分析磁盘空间'])
    expect(await source(target).getAttribute('aria-current')).toBe('page')
    await input.press('Meta+Enter')
    await expect
      .poll(
        async () =>
          (await owner.json<TaskDetail>('tasks/' + target)).messages
            .filter(m => m.role === 'user')
            .at(-1)
            ?.text.match(/\[conversation-ref:/gu)?.length,
      )
      .toBe(2)
  } finally {
    await browser.close()
    await host.close()
  }
})

it.each(VISUAL_VIEWPORTS)('starts one session with the chosen references on $name', async viewport => {
  const host = await startTestHost({ hostName: '工作电脑', sessionFolders: true })
  const browser = await chromium.launch({ ...browserLaunchOptions(), channel: 'chromium' })
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const project = join(host.root, 'studio')
    await mkdir(project)
    expect((await owner.addFolders({ paths: [project] })).ok).toBe(true)
    const disk = await startSession(owner, '磁盘空间', '磁盘正文不进入草稿')
    const cache = await startSession(owner, '缓存策略', '缓存正文不进入草稿')
    const extra = viewport.name === 'desktop' ? await startSession(owner, '旧的排查记录') : undefined
    const page = await (await visualContext(browser, viewport)).newPage()
    await enrollBrowser(page, host, { name: '新建会话引用' })
    await phoneStartScreen(page)
    const home = page.locator('.workbench-home')
    const input = homeInput(page)
    const chips = input.locator('.prompt-chip[data-kind="conversation"]:not([aria-busy])')
    const menu = page.locator('.ui-suggest:popover-open')
    const picker = page.getByRole('dialog', { name: '引用会话' })
    const openPicker = async () => {
      await page.locator('.attachment-button:visible').click()
      await page.getByRole('menuitem', { name: '引用会话', exact: true }).click()
    }
    const openGrants = async () => {
      await openPicker()
      await picker.getByRole('button', { name: '已授权引用' }).click()
      return page.getByRole('dialog', { name: '已授权引用' })
    }
    const attempts: { source: string; requestId: string }[] = []
    const starts: { prompt: string; conversationRefIds?: string[] }[] = []
    page.on('request', request => {
      if (request.method() !== 'POST') return
      const path = new URL(request.url()).pathname
      if (path === '/link/api/conversation-references') attempts.push(request.postDataJSON())
      if (path === '/link/api/tasks') starts.push(request.postDataJSON())
    })
    await expect.poll(() => input.getAttribute('aria-placeholder')).toContain('@ 引用会话')
    await input.fill('请结合 @')
    const first = menu.getByRole('option').filter({ hasText: '磁盘空间' })
    await first.waitFor()
    expect(attempts).toEqual([])
    if (extra) {
      // Lose the first reply after the Host recorded the grant. Retrying must reuse its request ID.
      await page.route(
        '**/link/api/conversation-references',
        async route => {
          const response = await route.fetch()
          if (route.request().method() !== 'POST' || !response.ok()) return route.fulfill({ response })
          await route.fulfill({ status: 503, json: { error: 'temporary', message: '未收到回执' } })
        },
        { times: 1 },
      )
    }
    if (viewport.name === 'phone') {
      await input.fill('请结合')
      await openPicker()
      await picker.getByText('磁盘空间', { exact: true }).click()
      await picker.getByRole('checkbox', { name: '包含工具输出' }).check()
      await picker.getByRole('button', { name: '引用', exact: true }).click()
    } else await first.click()
    if (extra) {
      const retry = home.getByRole('button', { name: '重试', exact: true })
      await retry.waitFor()
      expect(await promptValue(input)).toContain('请结合')
      expect(await home.getByRole('button', { name: '发送', exact: true }).isDisabled()).toBe(true)
      await retry.click()
    }
    await chips.filter({ hasText: '磁盘空间' }).waitFor()
    expect(attempts[0]).toMatchObject({ source: disk, history: 'all-settled' })
    if (extra) expect(attempts[1]).toEqual(attempts[0])
    await setPromptSelection(input, (await promptValue(input)).length)
    await page.keyboard.insertText('和@@缓存')
    await reachable(menu.getByRole('option').filter({ hasText: '缓存策略' }))
    if (viewport.name === 'phone') {
      const title = home.locator('.workbench-phone-heading h1')
      expect(
        await title.evaluate(
          node => node.scrollWidth <= node.clientWidth && node.clientHeight <= parseFloat(getComputedStyle(node).lineHeight),
        ),
      ).toBe(true)
    }
    await noHorizontalOverflow(page)
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme })
      await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe(colorScheme)
      await page.screenshot({
        path: 'test-results/conversation-references/first-' + viewport.name + '-' + colorScheme + '.png',
        animations: 'disabled',
      })
    }
    await input.press('Enter')
    await expect.poll(() => chips.count()).toBe(2)
    expect(attempts.at(-1)).toMatchObject({ source: cache, history: 'all-settled' })
    if (extra) {
      await page
        .locator('button.session-item-main[data-task-id="' + extra + '"]:visible')
        .first()
        .dragTo(home)
      await expect.poll(() => chips.count()).toBe(3)
      const grants = await openGrants()
      await grants.locator('.reference-grant').filter({ hasText: '旧的排查记录' }).getByRole('button', { name: '撤销' }).click()
      await expect.poll(() => chips.count()).toBe(2)
      await grants.getByRole('button', { name: '关闭', exact: true }).click()
      await home.getByRole('button', { name: /^项目：/u }).click()
      await page.getByRole('menuitemradio', { name: /^不选项目/u }).click()
      await home
        .locator('.ui-notice-text')
        .filter({ hasText: /当前选择不支持引用会话/u })
        .waitFor()
      expect(await home.getByRole('button', { name: '发送', exact: true }).isDisabled()).toBe(true)
      await home.getByRole('button', { name: /^项目：/u }).click()
      await page.getByRole('menuitemradio', { name: /studio/u }).click()
      await expect.poll(() => input.getAttribute('aria-placeholder')).toContain('@ 引用会话')
      const before = await promptValue(input)
      await page.reload()
      await connected(page)
      await expect.poll(() => promptValue(input)).toBe(before)
    }
    const prompt = (await promptValue(input)).trim()
    const ids = [...prompt.matchAll(/\[conversation-ref:([\da-f-]+)\]/gu)].map(match => match[1])
    expect(ids).toHaveLength(2)
    expect(prompt).not.toContain('正文不进入草稿')
    expect(starts).toEqual([])
    const prepared = attempts.length
    if (viewport.name === 'tablet') await page.route('**/link/api/tasks', route => route.abort('failed'), { times: 1 })
    const created = page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/link/api/tasks'))
    await home.getByRole('button', { name: '发送', exact: true }).click()
    if (viewport.name === 'tablet') await page.getByRole('button', { name: '重试这次提交', exact: true }).click()
    const { sessionId } = await (await created).json()
    await page.getByRole('textbox', { name: '继续对话', exact: true }).waitFor()
    expect(attempts).toHaveLength(prepared)
    expect(starts[0]).toMatchObject({ prompt, conversationRefIds: ids })
    expect(starts).toEqual(viewport.name === 'tablet' ? [starts[0], starts[0]] : [starts[0]])
    const detail = await owner.json<TaskDetail>('tasks/' + sessionId)
    expect(detail.messages.filter(message => message.role === 'user')).toMatchObject([{ text: prompt }])
    expect((await owner.json<AppSnapshot>('snapshot')).tasks).toHaveLength(extra ? 4 : 3)
    const grants = await openGrants()
    await expect
      .poll(() => grants.locator('.reference-row-title').allTextContents())
      .toEqual(expect.arrayContaining(['磁盘空间', '缓存策略']))
    expect(await grants.getByRole('button', { name: '撤销' }).count()).toBe(2)
    if (viewport.name === 'phone') await grants.getByText('消息正文和工具输出', { exact: true }).waitFor()
    if (extra) {
      await grants.getByRole('button', { name: '关闭', exact: true }).click()
      await switchView(page, 'board')
      await page.locator('.work-board').getByRole('button', { name: '新建', exact: true }).click()
      const dialog = page.getByRole('dialog', { name: '新建' })
      const draft = dialog.locator('.composer .cm-content')
      await draft.fill('再查 @@旧的排查记录')
      await menu.getByRole('option').filter({ hasText: '旧的排查记录' }).click()
      await draft.locator('.prompt-chip[data-kind="conversation"]:not([aria-busy])').waitFor()
      const later = dialog.getByRole('switch', { name: '先不开始' })
      await later.click()
      const send = dialog.getByRole('button', { name: '发送', exact: true })
      await dialog.locator('.ui-notice-text').filter({ hasText: '待办不支持会话引用' }).waitFor()
      expect(await send.isDisabled()).toBe(true)
      await later.click()
      await send.click()
      await dialog.waitFor({ state: 'hidden' })
      expect(starts).toHaveLength(2)
      expect(starts[1].conversationRefIds).toHaveLength(1)
    }
  } finally {
    await browser.close()
    await host.close()
  }
})

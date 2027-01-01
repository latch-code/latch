import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium, type Locator, type Page } from '@playwright/test'
import { describe, expect, it } from 'vitest'
import type { TaskDetail } from '@latch-code/protocol'
import type { HarnessPlugin, ModelProvider } from '@latch-code/sdk'
import { FAKE_ACP_AGENT } from '@latch-code/testkit'
import { browserLaunchOptions, enrollBrowser } from './helpers/browser.ts'
import { startTestHost } from './helpers/host.ts'
import { closeSettings, noHorizontalOverflow, openSection, openSession, openSettings, reachable } from './helpers/layout.ts'
import { promptValue } from './helpers/prompt.ts'

const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aV1cAAAAASUVORK5CYII=', 'base64')

async function queueByDefault(page: Page): Promise<void> {
  const settings = await openSettings(page)
  await openSection(settings, '通用')
  await settings.getByRole('radiogroup', { name: '运行中默认发送方式' }).getByRole('radio', { name: '排队', exact: true }).click()
  await closeSettings(settings)
}

const expand = (tray: Locator) => tray.getByRole('button', { name: '展开排队消息', exact: true, expanded: false })
const collapse = (tray: Locator) => tray.getByRole('button', { name: '收起排队消息', exact: true, expanded: true })

async function expectCollapsed(tray: Locator): Promise<void> {
  await expand(tray).waitFor()
  await expect.poll(() => tray.getByRole('listitem').count()).toBe(0)
  expect(await tray.getByRole('button').count()).toBe(1)
  await expect.poll(() => tray.evaluate(node => node.getBoundingClientRect().height)).toBeLessThanOrEqual(46)
}

async function imageQueue() {
  const first = '先等待界面草稿'
  let release = () => {}
  const finish = new Promise<void>(resolve => {
    release = resolve
  })
  const seen: Array<{ text: string; images: string[] }> = []
  const host = await startTestHost({
    providerId: 'queue-vision',
    plugins: [
      {
        id: 'queued-image-fixture',
        name: '排队图片测试',
        version: '1',
        description: '',
        activate(ctx) {
          ctx.registerProvider({
            id: 'queue-vision',
            name: 'Vision fixture',
            model: 'fixture',
            modelCapabilities: { fixture: { vision: true } },
            async *stream({ messages }) {
              const last = messages.at(-1)!
              seen.push({ text: last.content, images: (last.attachments ?? []).flatMap(a => (a.type === 'image' ? [a.data] : [])) })
              if (last.content === first) {
                await finish
              }
              yield { type: 'text', text: '已核对' }
              yield { type: 'finish', reason: 'stop' }
            },
          })
        },
      },
    ],
  })
  return { host, first, seen, release }
}

function queueScreenshots(page: Page) {
  return page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 128
    canvas.height = 80
    const draw = canvas.getContext('2d')!
    return ['#315568', '#467147'].map(background => {
      draw.fillStyle = background
      draw.fillRect(0, 0, canvas.width, canvas.height)
      draw.fillStyle = 'white'
      draw.fillRect(12, 20, 72, 8)
      draw.fillRect(12, 48, 100, 4)
      return canvas.toDataURL('image/png').split(',')[1]!
    })
  })
}

describe('queued follow-ups', () => {
  it('queues and edits during work, drains after success, parks at stop, resumes explicitly and displays dropped authority', async () => {
    const releases = new Map<string, () => void>(),
      calls: string[] = []
    const provider: ModelProvider = {
      id: 'queue-browser-model',
      name: '测试模型',
      model: 'fake',
      async *stream({ messages, signal }) {
        const prompt = messages.at(-1)?.content ?? ''
        calls.push(prompt)
        yield { type: 'text', text: `正在处理：${prompt}` }
        await new Promise<void>((resolve, reject) => {
          const abort = () => reject(signal.reason)
          if (signal.aborted) {
            abort()
            return
          }
          signal.addEventListener('abort', abort, { once: true })
          releases.set(prompt, () => {
            signal.removeEventListener('abort', abort)
            resolve()
          })
        })
        yield { type: 'finish', reason: 'stop' }
      },
    }
    const plugin: HarnessPlugin = {
      id: 'queue-browser-fixture',
      name: '排队测试',
      version: '1',
      description: '',
      activate(ctx) {
        ctx.registerProvider(provider)
      },
    }
    const host = await startTestHost({ plugins: [plugin], providerId: provider.id }),
      browser = await chromium.launch(browserLaunchOptions())
    try {
      const owner = await host.enroll({ listener: 'unix' })
      for (const width of [1440, 768, 390]) {
        const first = `排队会话 ${width}`,
          edited = `编辑后的下一句 ${width}`,
          second = `再下一句 ${width}`
        const created = await owner.json<{ sessionId: string }>('tasks', {
          method: 'POST',
          body: { prompt: first, requestId: randomUUID() },
        })
        const path = `tasks/${created.sessionId}`
        await expect.poll(() => calls.includes(first)).toBe(true)
        const context = await browser.newContext({
            viewport: { width, height: 960 },
            hasTouch: width === 390,
            reducedMotion: width === 768 ? 'no-preference' : 'reduce',
            colorScheme: width === 390 ? 'dark' : 'light',
          }),
          page = await context.newPage()
        await enrollBrowser(page, host, { name: `排队 ${width}` })
        const deviceId = await page.evaluate(
          async () => ((await (await fetch('/link/api/snapshot')).json()) as { device: { id: string } }).device.id,
        )
        await page.keyboard.press('Meta+k')
        const palette = page.getByRole('dialog', { name: '命令面板', exact: true })
        await palette.getByRole('searchbox').fill(first)
        await palette.getByRole('option', { name: first, exact: true }).click()
        const input = page.getByRole('textbox', { name: '继续对话', exact: true }),
          tray = page.getByRole('region', { name: '排队发送', exact: true })
        await queueByDefault(page)
        if (width === 390) await openSession(page, created.sessionId)
        const enqueue = async (text: string, byKeyboard = false) => {
          await input.fill(text)
          expect(await page.locator('form.composer:visible').getByRole('button', { name: '停止', exact: true }).count()).toBe(0)
          const reply = page.waitForResponse(
            response =>
              response.request().method() === 'POST'
              && response.url().endsWith(`${path}/prompt`)
              && response.request().postDataJSON()?.prompt === text,
          )
          if (byKeyboard) await input.press('Enter')
          else await page.getByRole('button', { name: '排队发送', exact: true }).click()
          expect((await reply).status()).toBe(202)
        }
        await enqueue(`下一句 ${width}`, width === 1440)
        await expectCollapsed(tray)
        expect(await tray.locator('.prompt-queue-title').textContent()).toBe('接下来 · 1')
        if (width === 390) await expand(tray).tap()
        else if (width === 768) await expand(tray).press('Enter')
        else await expand(tray).click()
        await collapse(tray).waitFor()
        // The row's text, not its tooltip, which repeats it when the line is cut off.
        await tray.locator('.prompt-queue-text', { hasText: `下一句 ${width}` }).waitFor()
        await enqueue(second)
        await expect.poll(() => tray.locator('.prompt-queue-title').textContent()).toBe('接下来 · 2')
        await expect.poll(async () => (await owner.json<TaskDetail>(path)).queue?.length).toBe(2)
        if (width === 1440) {
          const other = '切换到没有排队内容的会话'
          const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
            method: 'POST',
            body: { prompt: other, requestId: randomUUID() },
          })
          await expect.poll(() => releases.has(other)).toBe(true)
          releases.get(other)!()
          await openSession(page, sessionId)
          await tray.waitFor({ state: 'hidden' })
          await openSession(page, created.sessionId)
          await expectCollapsed(tray)
          await expand(tray).click()
        }
        if (width === 390) {
          // The queue can grow past the mounted batch while this phone is reading the conversation.
          const extra: string[] = []
          for (let index = 3; index <= 27; index++) {
            const prompt =
              index === 27 ? '后续消息 27 检查长消息折行时，能否看清前后两条消息的分界，并确认所有按钮都能点到。' : `后续消息 ${index}`
            const { queued } = await owner.json<{ queued: { id: string } }>(path + '/prompt', {
              method: 'POST',
              body: { prompt, queue: true, requestId: randomUUID() },
            })
            extra.push(queued.id)
          }
          await expect.poll(() => tray.locator('.prompt-queue-title').textContent()).toBe('接下来 · 27')
          await collapse(tray).tap()
          await expectCollapsed(tray)
          await expand(tray).tap()
          const list = tray.locator('.prompt-queue-list')
          await expect.poll(() => list.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true)
          await list.evaluate(el => el.scrollTo(0, el.scrollHeight))
          const last = tray.locator('.prompt-queue-text', { hasText: '后续消息 27' })
          await last.scrollIntoViewIfNeeded()
          await expect.poll(() => last.getAttribute('tabindex')).toBe('0')
          expect(await last.evaluate(el => Math.round(el.clientHeight / parseFloat(getComputedStyle(el).lineHeight)))).toBe(2)
          await noHorizontalOverflow(page, tray)
          await expect.poll(() => input.isVisible()).toBe(true)
          await page.screenshot({ path: 'test-results/queue-long-phone.png', fullPage: true })
          for (const id of extra) await owner.json(path + '/queue/' + id, { method: 'DELETE' })
          await expect.poll(() => tray.getByRole('listitem').count()).toBe(2)
        }
        // Leave the send button's hover preview before returning to the draft and editing a queue row.
        await page.mouse.move(0, 0)
        await input.fill(`仍在输入的草稿 ${width}`)
        await tray.getByRole('button', { name: '编辑', exact: true }).first().click()
        const composer = page.locator('form.composer:visible'),
          editInput = composer.getByRole('textbox', { name: '排队消息', exact: true })
        await expect.poll(() => promptValue(editInput)).toBe(`下一句 ${width}`)
        await tray.locator('.prompt-queue-row[aria-current="true"]').getByText('编辑中').waitFor()
        await composer.getByText('正在编辑第 1 条排队消息').waitFor()
        await editInput.fill(edited)
        await collapse(tray).press('Space')
        await expectCollapsed(tray)
        expect(await promptValue(editInput)).toBe(edited)
        await expand(tray).press('Enter')
        await tray.locator('.prompt-queue-row[aria-current="true"]').getByText('编辑中').waitFor()
        expect(await promptValue(editInput)).toBe(edited)
        await composer.getByRole('button', { name: /^保存/u }).click()
        await tray.locator('.prompt-queue-text', { hasText: edited }).waitFor()
        const rows = tray.getByRole('listitem')
        const grip = rows.nth(1).getByRole('button', { name: '调整顺序', exact: true })
        if (width === 1440) {
          const third = '最后再检查一遍'
          await input.fill('')
          await enqueue(third)
          await rows.nth(2).waitFor()
          await input.fill(`仍在输入的草稿 ${width}`)
          const order = () => rows.locator('.prompt-queue-text').allTextContents()
          const firstGrip = rows.first().getByRole('button', { name: '调整顺序', exact: true })
          let writes = 0
          page.on('request', request => {
            if (request.method() === 'PUT' && request.url().endsWith('/queue')) writes++
          })
          await firstGrip.dragTo(rows.nth(1), { targetPosition: { x: 60, y: 5 } })
          // The upper half of the last row means the gap before it, not the end of the list.
          await firstGrip.dragTo(rows.nth(2), { targetPosition: { x: 60, y: 5 } })
          await expect.poll(order).toEqual([second, edited, third])
          expect(writes).toBe(1)
          const lastGrip = rows.nth(2).getByRole('button', { name: '调整顺序', exact: true })
          const rowHeight = (await rows.first().boundingBox())!.height
          await lastGrip.dragTo(rows.first(), { targetPosition: { x: 60, y: rowHeight - 5 } })
          await expect.poll(order).toEqual([second, third, edited])
          expect(writes).toBe(2)
          await rows.nth(1).getByRole('button', { name: '编辑', exact: true }).click()
          await expect.poll(() => promptValue(editInput)).toBe(third)
          await editInput.fill('保留这份修改')
          await expect.poll(() => promptValue(editInput)).toBe('保留这份修改')
          const other = (await owner.json<TaskDetail>(path)).queue![1]!
          await owner.json(`${path}/queue/${other.id}`, {
            method: 'PATCH',
            body: { text: '来自另一台设备', contentRevision: other.contentRevision ?? 0 },
          })
          await composer.getByText(/这条消息已更新/u).waitFor()
          expect(await editInput.isEditable()).toBe(false)
          expect(await promptValue(editInput)).toBe('保留这份修改')
          expect(await composer.getByRole('button', { name: '保存', exact: true }).isEnabled()).toBe(false)
          await composer.getByRole('button', { name: '关闭', exact: true }).click()
          await expect.poll(order).toEqual([second, '来自另一台设备', edited])
          await rows.nth(1).getByRole('button', { name: '移除', exact: true }).click()
        } else {
          if (width === 768) await grip.press('Enter')
          else await grip.tap()
          const up = page.getByRole('menuitem', { name: '上移', exact: true })
          if (width === 768) await up.press('Enter')
          else await up.tap()
        }
        await expect.poll(() => rows.locator('.prompt-queue-text').allTextContents()).toEqual([second, edited])
        expect(await promptValue(input)).toBe(`仍在输入的草稿 ${width}`)
        expect((await owner.json<TaskDetail>(path)).queue?.map(item => item.text)).toEqual([second, edited])
        await input.fill('')
        await page.screenshot({ path: `test-results/queue-waiting-${width}.png`, fullPage: true })
        await page.emulateMedia({ colorScheme: width === 390 ? 'light' : 'dark' })
        await page.screenshot({ path: `test-results/queue-waiting-${width}-alternate.png`, fullPage: true })
        await page.emulateMedia({ colorScheme: width === 390 ? 'dark' : 'light' })
        releases.get(first)!()
        await expect.poll(() => calls.includes(second)).toBe(true)
        await expect.poll(async () => (await owner.json<TaskDetail>(path)).queue?.map(item => item.text)).toEqual([edited])
        await expect.poll(() => rows.locator('.prompt-queue-text').allTextContents()).toEqual([edited])
        await collapse(tray).click()
        await expectCollapsed(tray)
        await page.getByRole('button', { name: '停止', exact: true }).click()
        await tray.getByText('已暂停 · 请确认队列', { exact: true }).waitFor()
        await expectCollapsed(tray)
        await page.screenshot({ path: `test-results/queue-parked-${width}-collapsed.png`, animations: 'disabled' })
        await expand(tray).click()
        await expect
          .poll(() =>
            tray
              .locator('.prompt-queue-row')
              .first()
              .evaluate(el => el === document.activeElement),
          )
          .toBe(true)
        await tray.getByRole('button', { name: '确认恢复', exact: true }).click({ trial: true })
        await page.screenshot({ path: `test-results/queue-parked-${width}.png`, fullPage: true })
        await tray.getByRole('button', { name: '确认恢复', exact: true }).click()
        await tray.getByText('下一轮完成后自动发送', { exact: true }).waitFor()
        expect(calls).not.toContain(edited)
        await tray.getByRole('button', { name: '发送', exact: true }).click()
        await expect.poll(() => calls.includes(edited)).toBe(true)
        await tray.waitFor({ state: 'hidden' })
        await enqueue(`暂时不用 ${width}`)
        await expectCollapsed(tray)
        await expand(tray).click()
        await tray.getByRole('button', { name: '移除', exact: true }).click()
        await expect.poll(async () => (await owner.json<TaskDetail>(path)).queue).toEqual([])
        await tray.waitFor({ state: 'hidden' })
        await enqueue(`权限改变后不发送 ${width}`)
        await expectCollapsed(tray)
        await expand(tray).click()
        await tray.locator('.prompt-queue-text', { hasText: `权限改变后不发送 ${width}` }).waitFor()
        await owner.json(`devices/${deviceId}`, { method: 'PATCH', body: { scopes: ['view'] } })
        releases.get(edited)!()
        await tray.getByText('未发送 · 请检查排队内容', { exact: true }).waitFor()
        await page.screenshot({ path: `test-results/queue-dropped-${width}.png`, fullPage: true })
        expect(calls).not.toContain(`权限改变后不发送 ${width}`)
        const final = await owner.json<TaskDetail>(path)
        expect(final.messages.find(message => message.text === edited)?.queuedAt).toEqual(expect.any(String))
        await owner.json(`${path}/queue/${final.queue![0]!.id}`, { method: 'DELETE' })
        await context.close()
      }
    } finally {
      await browser.close()
      await host.close()
    }
  })
  it('restores queued attachments after reload, isolates edits from the current draft and delivers the saved files once', async () => {
    const { host, first, seen, release } = await imageQueue()
    const follow = '下一轮按图检查按钮'
    const browser = await chromium.launch(browserLaunchOptions())
    try {
      const owner = await host.enroll({ listener: 'unix' })
      const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, colorScheme: 'dark' })
      page.setDefaultTimeout(15_000)
      await enrollBrowser(page, host, { name: '排队截图' })
      const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: { prompt: first, requestId: randomUUID() },
      })
      await expect.poll(() => seen.length).toBe(1)
      await openSession(page, sessionId)
      const composer = page.locator('form.composer:visible')
      const screenshots = await queueScreenshots(page)
      const attach = async (names: string[], count: number) => {
        await composer.getByLabel('选择附件', { exact: true }).setInputFiles(
          names.map(name => ({
            name,
            mimeType: 'image/png',
            buffer: Buffer.from(screenshots[0], 'base64'),
          })),
        )
        await expect.poll(() => composer.locator('.attachment-draft[data-state="ready"]').count()).toBe(count)
      }
      const remove = (name: string) => composer.getByRole('button', { name: `移除附件 ${name}`, exact: true })
      const input = composer.getByRole('textbox')
      const drop = async (target: typeof input, name: string, bytes: string, whileLocked?: () => Promise<void>) => {
        const dataTransfer = await page.evaluateHandle(
          file => {
            const data = new DataTransfer()
            data.items.add(new File([Uint8Array.from(atob(file.bytes), c => c.charCodeAt(0))], file.name, { type: 'image/png' }))
            return data
          },
          { bytes, name },
        )
        await target.dispatchEvent('dragenter', { dataTransfer })
        await target.dispatchEvent('dragover', { dataTransfer })
        if (whileLocked) {
          expect(await page.locator('.attachment-drop-mask').count()).toBe(0)
          await whileLocked()
        } else await page.getByText('松开以添加到正在编辑的排队消息', { exact: true }).waitFor()
        await target.dispatchEvent('drop', { dataTransfer })
        await dataTransfer.dispose()
        expect(await page.locator('.attachment-drop-mask').count()).toBe(0)
      }
      const save = composer.getByRole('button', { name: /^保存/u })
      const cancel = composer.getByRole('button', { name: /^取消/u })
      await attach(['button.png', 'before.png'], 2)
      await composer.getByRole('button', { name: '排队发送', exact: true }).click()
      const queue = page.getByRole('region', { name: '排队发送', exact: true })
      const edit = queue.getByRole('button', { name: '编辑', exact: true })
      await expectCollapsed(queue)
      await expand(queue).click()
      await queue.getByText('2 个附件').waitFor()
      // The turn takes no attachments: the message can only go when it ends.
      await queue.getByRole('button', { name: '打断并发送', exact: true }).waitFor()
      expect(await queue.getByRole('button', { name: '引导', exact: true }).count()).toBe(0)
      await page.reload()
      await expectCollapsed(queue)
      await expand(queue).click()
      await queue.getByText('2 个附件').waitFor()
      const draft = '这是还没排队的草稿'
      await input.fill(draft)
      await attach(['draft.png'], 1)
      await edit.click()
      await remove('button.png').waitFor()
      await remove('before.png').waitFor()
      await expect
        .poll(() =>
          composer
            .locator('.attachment-draft img')
            .evaluateAll(images => images.filter(img => img instanceof HTMLImageElement && img.naturalWidth === 128).length),
        )
        .toBe(2)
      expect(await promptValue(input)).toBe('')
      expect(await remove('draft.png').count()).toBe(0)
      await remove('before.png').click()
      const [uploaded] = await Promise.all([
        page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/link/api/attachments')),
        drop(page.locator('main.workspace'), 'temporary.png', screenshots[0]),
      ])
      await expect.poll(() => remove('temporary.png').count()).toBe(1)
      const { attachment: temporary } = (await uploaded.json()) as { attachment: { id: string } }
      await input.fill('取消这次修改')
      const [released] = await Promise.all([
        page.waitForResponse(
          response => response.request().method() === 'DELETE' && response.url().endsWith(`/attachments/${temporary.id}`),
        ),
        cancel.click(),
      ])
      expect(released.ok()).toBe(true)
      await expect.poll(() => promptValue(input)).toBe(draft)
      await remove('draft.png').waitFor()
      expect(await composer.locator('.attachment-draft').count()).toBe(1)
      await edit.click()
      await remove('before.png').click()
      await drop(input, 'after.png', screenshots[1])
      await expect.poll(() => composer.locator('.attachment-draft[data-state="ready"]').count()).toBe(2)
      expect(await promptValue(input)).toBe('')
      for (const [width, height] of [
        [390, 844],
        [768, 1024],
        [1440, 900],
      ] as const) {
        await page.setViewportSize({ width, height })
        for (const colorScheme of ['light', 'dark'] as const) {
          await page.emulateMedia({ colorScheme })
          await reachable(save)
          await reachable(cancel)
          await noHorizontalOverflow(page, composer)
          await page.screenshot({ path: `test-results/queue-edit-${width}-${colorScheme}.png`, animations: 'disabled' })
        }
      }
      const changes: Array<{ body: unknown; status: number }> = []
      const path = `**/tasks/${sessionId}/queue/*`
      await page.route(path, async route => {
        if (route.request().method() !== 'PATCH') return route.continue()
        const response = await route.fetch()
        changes.push({ body: route.request().postDataJSON(), status: response.status() })
        if (changes.length === 1) return route.abort('connectionreset')
        return route.fulfill({ response })
      })
      await save.click()
      const retry = composer.getByRole('button', { name: '重试保存', exact: true })
      await retry.waitFor()
      expect(await input.isEditable()).toBe(false)
      expect(await remove('after.png').isDisabled()).toBe(true)
      // A drag that began in a locked editor must not fall through to the draft if the retry finishes before drop.
      await drop(input, 'locked.png', screenshots[0], async () => {
        await retry.click()
        await expect.poll(() => promptValue(input)).toBe(draft)
      })
      expect(await remove('locked.png').count()).toBe(0)
      expect(changes).toHaveLength(2)
      expect(changes[0]!.status).toBe(200)
      expect(changes[1]).toEqual(changes[0])
      await page.unroute(path)
      await remove('draft.png').waitFor()
      expect(await composer.locator('.attachment-draft').count()).toBe(1)
      await edit.click()
      await remove('button.png').waitFor()
      await remove('after.png').waitFor()
      expect(await remove('before.png').count()).toBe(0)
      await input.fill(follow)
      await save.click()
      await expect.poll(() => promptValue(input)).toBe(draft)
      expect(seen).toHaveLength(1)
      release()
      await expect.poll(() => seen.slice(1)).toEqual([{ text: follow, images: screenshots }])
      const detail = () => owner.json<TaskDetail>(`tasks/${sessionId}`)
      await expect.poll(async () => (await detail()).queue ?? []).toEqual([])
      const delivered = (await detail()).messages.filter(message => message.queuedAt)
      expect(delivered).toHaveLength(1)
      expect(delivered[0]?.attachments?.map(file => file.name)).toEqual(['button.png', 'after.png'])
    } finally {
      release()
      await browser.close()
      await host.close()
    }
  })

  it('recovers phone images on a second device when a queued preview and the first sent batch miss', async () => {
    const { host, first, seen, release } = await imageQueue()
    const browser = await chromium.launch(browserLaunchOptions())
    try {
      const owner = await host.enroll({ listener: 'unix' })
      const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true })
      const pc = await browser.newPage({ viewport: { width: 1440, height: 900 } })
      await enrollBrowser(phone, host, { name: '上传手机' })
      await enrollBrowser(pc, host, { name: '查看电脑' })
      const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: { prompt: first, requestId: randomUUID() },
      })
      await expect.poll(() => seen.length).toBe(1)
      await openSession(phone, sessionId)
      await openSession(pc, sessionId)
      const screenshots = await queueScreenshots(phone)
      const composer = phone.locator('form.composer:visible')
      await composer
        .getByLabel('选择附件', { exact: true })
        .setInputFiles(
          screenshots.map((data, index) => ({ name: `phone-${index}.png`, mimeType: 'image/png', buffer: Buffer.from(data, 'base64') })),
        )
      await expect.poll(() => composer.locator('.attachment-draft[data-state="ready"]').count()).toBe(2)
      await composer.getByRole('button', { name: '排队发送', exact: true }).click()
      const queue = pc.getByRole('region', { name: '排队发送', exact: true })
      await expectCollapsed(queue)
      await expand(queue).click()
      await queue.getByText('2 个附件', { exact: true }).waitFor()
      await expectCollapsed(phone.getByRole('region', { name: '排队发送', exact: true }))

      // A real miss while queued and a temporary miss at publication must not keep the sent tiles on file icons.
      let editing = true
      let missedSentBatch = false
      await pc.route(/\/attachments\/(?:[^/]+\/)?resolve$/u, async route => {
        const response = await route.fetch()
        if (!response.ok()) return route.fulfill({ response })
        if (!route.request().url().endsWith('/attachments/resolve')) {
          if (editing) return route.abort('connectionreset')
          return route.fulfill({ response })
        }
        const { files } = (await response.json()) as { files: Array<{ id: string; status: string }> }
        if (missedSentBatch || files.length !== 2 || !files.every(entry => entry.status === 'ok')) return route.fulfill({ response })
        if (!editing) missedSentBatch = true
        return route.fulfill({ response, json: { files: files.map(({ id }) => ({ id, status: 'missing' })) } })
      })
      await queue.getByRole('button', { name: '编辑', exact: true }).click()
      const editor = pc.getByRole('form', { name: '正在编辑排队消息', exact: true })
      for (const name of ['phone-0.png', 'phone-1.png'])
        await editor.getByRole('button', { name: `移除附件 ${name}`, exact: true }).waitFor()
      await expect.poll(() => editor.locator('.attachment-tile-type').count()).toBe(2)
      await editor.getByRole('button', { name: '取消', exact: true }).click()
      await editor.waitFor({ state: 'hidden' })
      editing = false
      release()
      await expect.poll(() => seen.slice(1).map(turn => turn.images)).toEqual([screenshots])
      await queue.waitFor({ state: 'hidden' })
      const pictures = pc.locator('.message-user .message-attachments img')
      await expect
        .poll(() => pictures.evaluateAll(nodes => nodes.map(node => node instanceof HTMLImageElement && node.naturalWidth)))
        .toEqual([128, 128])
      expect(missedSentBatch).toBe(true)
      await pc.unrouteAll({ behavior: 'wait' })
    } finally {
      release()
      await browser.close()
      await host.close()
    }
  })

  it('steers a queued text message into the current Latch turn and saves the other message for the next turn', async () => {
    const first = '先检查对话布局',
      later = '下一轮补一份检查清单',
      now = '先检查窄窗口下的输入栏',
      draft = '还在写的草稿'
    let releaseFirst = () => {},
      releaseSteered = () => {}
    const firstResponse = new Promise<void>(resolve => {
      releaseFirst = resolve
    })
    const steeredResponse = new Promise<void>(resolve => {
      releaseSteered = resolve
    })
    const calls: string[] = []
    const provider: ModelProvider = {
      id: 'queue-steering-model',
      name: '引导测试模型',
      model: 'fake',
      async *stream({ messages }) {
        const prompt = messages.at(-1)?.content ?? ''
        calls.push(prompt)
        if (prompt === first) {
          yield { type: 'text', text: '正在检查对话布局' }
          await firstResponse
        } else if (prompt === now) {
          await steeredResponse
        }
        yield { type: 'text', text: '已检查' }
        yield { type: 'finish', reason: 'stop' }
      },
    }
    const host = await startTestHost({
      providerId: provider.id,
      plugins: [
        { id: 'queue-steering-fixture', name: '引导测试', version: '1', description: '', activate: ctx => ctx.registerProvider(provider) },
      ],
    })
    const browser = await chromium.launch(browserLaunchOptions())
    try {
      const owner = await host.enroll({ listener: 'unix' })
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
      await enrollBrowser(page, host, { name: 'Latch 队列引导' })
      const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: { harnessId: 'standard', prompt: first, requestId: randomUUID() },
      })
      const path = `tasks/${sessionId}`
      const detail = () => owner.json<TaskDetail>(path)
      await expect.poll(() => calls).toEqual([first])
      await expect.poll(async () => (await detail()).steer).toBe(true)
      const runId = (await detail()).summary.runId
      expect(runId).toEqual(expect.any(String))
      await openSession(page, sessionId)
      await queueByDefault(page)
      const input = page.getByRole('textbox', { name: '继续对话', exact: true })
      const tray = page.getByRole('region', { name: '排队发送', exact: true })
      for (const text of [later, now]) {
        await input.fill(text)
        const [queued] = await Promise.all([
          page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith(`${path}/prompt`)),
          input.press('Enter'),
        ])
        expect(queued.status()).toBe(202)
        expect(queued.request().postDataJSON()).toMatchObject({ prompt: text, queue: true })
        if (text === later) await expand(tray).click()
        await tray.locator('.prompt-queue-text', { hasText: text }).waitFor()
      }
      await input.fill(draft)
      const row = tray.getByRole('listitem').filter({ hasText: now })
      const steer = row.getByRole('button', { name: '引导', exact: true })
      const rowActions = row.getByRole('button', { name: /^(引导|编辑|移除)$/u })
      for (const [width, height] of [
        [390, 844],
        [768, 1024],
        [1440, 900],
      ] as const) {
        await page.setViewportSize({ width, height })
        for (const colorScheme of ['light', 'dark'] as const) {
          await page.emulateMedia({ colorScheme })
          await steer.click({ trial: true })
          await page.mouse.move(0, 0)
          await expect
            .poll(() => rowActions.evaluateAll(actions => actions.map(action => getComputedStyle(action).backgroundColor)))
            .toEqual(Array(3).fill('rgba(0, 0, 0, 0)'))
          await noHorizontalOverflow(page, tray)
          await page.screenshot({ path: `test-results/queue-steer-standard-${width}-${colorScheme}.png`, animations: 'disabled' })
          await collapse(tray).click()
          await expectCollapsed(tray)
          await reachable(expand(tray))
          await noHorizontalOverflow(page, tray)
          expect(await promptValue(input)).toBe(draft)
          await page.mouse.move(0, 0)
          await page.screenshot({ path: `test-results/queue-folded-${width}-${colorScheme}.png`, animations: 'disabled' })
          await expand(tray).click()
        }
      }
      const [accepted] = await Promise.all([
        page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/steer')),
        steer.click(),
      ])
      expect(accepted.status()).toBe(200)
      expect(accepted.request().postDataJSON()).toEqual({ runId, contentRevision: 0 })
      await expect.poll(async () => (await detail()).queue?.map(item => item.text)).toEqual([later])
      await collapse(tray).click()
      await expectCollapsed(tray)
      await expect.poll(() => tray.locator('.prompt-queue-title').textContent()).toBe('接下来 · 1')
      expect(await promptValue(input)).toBe(draft)
      expect(calls).toEqual([first])
      releaseFirst()
      await expect.poll(() => calls).toEqual([first, now])
      const during = await detail()
      expect(during.summary).toMatchObject({ runId, status: 'running' })
      expect(during.messages.filter(message => message.steered)).toMatchObject([{ role: 'user', text: now, queuedAt: expect.any(String) }])
      expect(during.queue?.map(item => item.text)).toEqual([later])
      releaseSteered()
      await expect.poll(() => calls).toEqual([first, now, later])
      await expect.poll(async () => (await detail()).queue).toEqual([])
      await tray.waitFor({ state: 'hidden' })
      const nextPrompt = (await detail()).messages.find(message => message.role === 'user' && message.text === later)
      expect(nextPrompt).toMatchObject({ queuedAt: expect.any(String) })
      expect(nextPrompt?.steered).toBeUndefined()
    } finally {
      releaseFirst()
      releaseSteered()
      await browser.close()
      await host.close()
    }
  })

  it('ends an ACP turn that takes no message while it runs, and sends the queued one next', async () => {
    const host = await startTestHost()
    const browser = await chromium.launch(browserLaunchOptions())
    try {
      const owner = await host.enroll({ listener: 'unix' })
      await owner.confirmedJson('agents', {
        method: 'POST',
        body: { id: 'queue-agent', name: 'Queue fixture', command: process.execPath, args: [FAKE_ACP_AGENT] },
      })
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
      await enrollBrowser(page, host, { name: '打断并发送' })
      const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: { harnessId: 'queue-agent', prompt: 'steerable hold', requestId: randomUUID() },
      })
      await openSession(page, sessionId)
      const input = page.getByRole('textbox', { name: '继续对话', exact: true })
      const tray = page.getByRole('region', { name: '排队发送', exact: true })
      const queued = '下一轮再检查'
      await input.fill(queued)
      await page.getByRole('button', { name: '排队发送', exact: true }).click()
      await expectCollapsed(tray)
      await expand(tray).click()
      await tray.locator('.prompt-queue-text', { hasText: queued }).waitFor()
      const interrupt = tray.getByRole('button', { name: '打断并发送', exact: true })
      await interrupt.waitFor()
      expect(await tray.getByRole('button', { name: '引导', exact: true }).count()).toBe(0)
      const detail = () => owner.json<TaskDetail>(`tasks/${sessionId}`)
      const before = await detail()
      expect(before.queue?.map(item => item.text)).toEqual([queued])
      await interrupt.click()
      await tray.waitFor({ state: 'detached' })
      // Stopped, the first turn leaves the session cancelled; the second one, done, leaves it idle.
      await expect.poll(async () => (await detail()).summary.status).toBe('idle')
      const after = await detail()
      expect(after.summary.runId).not.toBe(before.summary.runId)
      expect(after.messages.filter(message => message.role === 'user').map(message => [message.text, message.steered])).toEqual([
        ['steerable hold', undefined],
        [queued, undefined],
      ])
      await page.locator('.transcript .user-bubble').filter({ hasText: queued }).waitFor()
    } finally {
      await browser.close()
      await host.close()
    }
  })

  it('sends an attachment from the queue or composer into the live turn and preserves other queued messages and drafts', async () => {
    const host = await startTestHost()
    const log = join(host.root, 'agent.jsonl')
    const browser = await chromium.launch(browserLaunchOptions())
    try {
      const owner = await host.enroll({ listener: 'unix' })
      await owner.confirmedJson('agents', {
        method: 'POST',
        body: {
          id: 'steer-agent',
          name: 'Steer fixture',
          command: process.execPath,
          args: [FAKE_ACP_AGENT],
          env: { FAKE_ACP_CAPS: 'steer,steerAttachments,images', FAKE_ACP_LOG: log },
        },
      })
      const page = await browser.newPage({
        viewport: { width: 1440, height: 900 },
        colorScheme: 'dark',
        reducedMotion: 'reduce',
      })
      await enrollBrowser(page, host, { name: '队列追加' })
      const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: { harnessId: 'steer-agent', prompt: 'steerable hold', requestId: randomUUID() },
      })
      const path = `tasks/${sessionId}`
      const detail = () => owner.json<TaskDetail>(path)
      await expect.poll(async () => (await detail()).steerAttachments).toBe(true)
      const runId = (await detail()).summary.runId
      const earlier = '下一轮再看',
        now = '先看这个问题'
      await openSession(page, sessionId)
      const input = page.getByRole('textbox', { name: '继续对话', exact: true })
      const tray = page.getByRole('region', { name: '排队发送', exact: true })
      const composer = page.locator('form.composer:visible')
      const send = composer.locator('.composer-slot').getByRole('button', { name: '立即发送', exact: true })
      const queue = composer.locator('.composer-slot').getByRole('button', { name: '排队发送', exact: true })
      const menu = page.getByRole('menu', { name: '选择发送方式' })
      const sendChoice = menu.getByRole('menuitem', { name: '立即发送', exact: true })
      const queueChoice = menu.getByRole('menuitem', { name: '排队发送', exact: true })
      const mac = await page.evaluate(() => navigator.platform.startsWith('Mac'))
      const menuKeys = async () => {
        await menu.waitFor()
        expect(await menu.getByRole('menuitem').count()).toBe(2)
        const keys = await Promise.all([sendChoice.locator('kbd').allInnerTexts(), queueChoice.locator('kbd').allInnerTexts()])
        return keys.map(caps => caps.join(' · '))
      }
      const promptResponse = () =>
        page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith(`${path}/prompt`))
      const attach = async () => {
        await composer.getByLabel('选择附件', { exact: true }).setInputFiles({ name: 'button.png', mimeType: 'image/png', buffer: image })
        await expect.poll(() => composer.locator('.attachment-draft[data-state="ready"]').count()).toBe(1)
      }
      await attach()
      await input.fill(earlier)
      await send.hover()
      expect(await menuKeys()).toEqual(['Enter', mac ? '⌘⏎' : 'Ctrl Enter'])
      await queueChoice.click()
      await expect.poll(async () => (await detail()).queue?.map(item => [item.text, item.attachmentCount])).toEqual([[earlier, 1]])
      await input.fill(now)
      await queueByDefault(page)
      await queue.hover()
      expect(await menuKeys()).toEqual([mac ? '⌘⏎' : 'Ctrl Enter', 'Enter'])
      const menuBox = (await menu.boundingBox())!
      const trigger = (await queue.boundingBox())!
      await page.screenshot({
        path: 'test-results/queue-send-menu-default.png',
        animations: 'disabled',
        clip: { x: menuBox.x - 12, y: menuBox.y - 12, width: menuBox.width + 24, height: trigger.y + trigger.height - menuBox.y + 24 },
      })
      await input.click()
      const shortcuts = await openSettings(page)
      await openSection(shortcuts, '快捷键')
      const bind = async (action: string, chord: string, label: RegExp) => {
        const edit = shortcuts.getByRole('button', { name: `改「${action}」的快捷键`, exact: true })
        await edit.click()
        await shortcuts.getByRole('status').getByText('按下新的组合键').waitFor()
        await page.keyboard.press(chord)
        await expect.poll(() => edit.locator('kbd').last().innerText()).toMatch(label)
      }
      const queueChord = 'Control+Alt+KeyG'
      const directChord = 'Control+Shift+KeyY'
      await bind('立即发送', directChord, /Y$/u)
      await bind('排队发送', queueChord, /G$/u)
      await closeSettings(shortcuts)
      await page.reload()
      await openSession(page, sessionId)
      await attach()
      await input.fill(now)
      await queue.waitFor()
      const [queuedResponse] = await Promise.all([promptResponse(), input.press(queueChord)])
      expect(queuedResponse.status()).toBe(202)
      expect(queuedResponse.request().postDataJSON()).toMatchObject({ queue: true, prompt: now, attachmentIds: [expect.any(String)] })
      await expect.poll(async () => (await detail()).queue?.map(item => item.text)).toEqual([earlier, now])
      await expectCollapsed(tray)
      await expect.poll(() => tray.locator('.prompt-queue-title').textContent()).toBe('接下来 · 2')
      await expand(tray).click()
      const row = tray.getByRole('listitem').filter({ hasText: now })
      await input.fill('还在写的草稿')
      const steer = row.getByRole('button', { name: '引导', exact: true })
      await steer.waitFor()
      for (const [width, height] of [
        [390, 844],
        [768, 1024],
        [1440, 900],
      ] as const) {
        await page.setViewportSize({ width, height })
        await page.emulateMedia({ colorScheme: width === 768 ? 'light' : 'dark' })
        await steer.click({ trial: true })
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
        await page.screenshot({ path: `test-results/queue-steer-${width}.png`, animations: 'disabled' })
      }
      const [steered] = await Promise.all([
        page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/steer')),
        steer.click(),
      ])
      expect(steered.status()).toBe(200)
      expect(steered.request().postDataJSON()).toEqual({ runId, contentRevision: 0 })
      await expect
        .poll(async () => (await detail()).messages.filter(message => message.steered).map(message => message.text))
        .toEqual([now])
      const after = await detail()
      expect(after.summary).toMatchObject({ status: 'running', runId })
      expect(after.queue?.map(item => item.text)).toEqual([earlier])
      expect(after.messages.find(message => message.steered)).toMatchObject({
        queuedAt: expect.any(String),
        attachments: [{ name: 'button.png' }],
      })
      expect(await promptValue(input)).toBe('还在写的草稿')
      await input.fill('')
      await attach()
      await queue.hover()
      expect(await menuKeys()).toEqual([
        expect.stringContaining(mac ? '⇧⌘Y' : 'Ctrl Shift Y'),
        expect.stringContaining(mac ? '⌥⌘G' : 'Ctrl Alt G'),
      ])
      await page.screenshot({ path: 'test-results/queue-send-menu.png', animations: 'disabled' })
      const [directResponse] = await Promise.all([promptResponse(), sendChoice.click()])
      expect(directResponse.status()).toBe(200)
      expect(directResponse.request().postDataJSON()).toMatchObject({ steer: true, prompt: '', attachmentIds: [expect.any(String)] })
      await expect.poll(async () => (await detail()).messages.filter(message => message.steered).length).toBe(2)
      const immediate = '使用快捷键立即发送'
      // The sent file leaves the input a moment after the Host has it; typing before that would send it a second time.
      await expect.poll(() => composer.locator('.attachment-draft').count()).toBe(0)
      await input.fill(immediate)
      const [shortcutResponse] = await Promise.all([promptResponse(), input.press(directChord)])
      expect(shortcutResponse.status()).toBe(200)
      expect(shortcutResponse.request().postDataJSON()).toMatchObject({ steer: true, prompt: immediate })
      expect(shortcutResponse.request().postDataJSON()).not.toHaveProperty('attachmentIds')
      await expect.poll(async () => (await detail()).messages.filter(message => message.steered).length).toBe(3)
      expect((await detail()).queue?.map(item => item.text)).toEqual([earlier])
      const received = (await readFile(log, 'utf8'))
        .trimEnd()
        .split('\n')
        .map(line => JSON.parse(line) as { method?: string; params?: { prompt: unknown[] } })
        .filter(event => event.method === '_session/steering')
        .map(event => event.params?.prompt)
      const imageBlock = { type: 'image', data: image.toString('base64'), mimeType: 'image/png' }
      expect(received).toEqual([[{ type: 'text', text: now }, imageBlock], [imageBlock], [{ type: 'text', text: immediate }]])
      await page.setViewportSize({ width: 390, height: 844 })
      const emulation = await page.context().newCDPSession(page)
      await emulation.send('Emulation.setTouchEmulationEnabled', { enabled: true })
      await input.fill('从手机选择排队')
      const point = await queue.evaluate(button => {
        const { x, y, width, height } = button.getBoundingClientRect()
        return { x: x + width / 2, y: y + height / 2 }
      })
      await emulation.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] })
      await emulation.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await menu.getByRole('menuitem', { name: '排队发送', exact: true }).click()
      await expect.poll(async () => (await detail()).queue?.map(item => item.text)).toEqual([earlier, '从手机选择排队'])
      expect((await detail()).messages.filter(message => message.steered)).toHaveLength(3)
      await page.getByRole('button', { name: '停止', exact: true }).click()
    } finally {
      await browser.close()
      await host.close()
    }
  })
  it('supports one-click confirm of a paused multi-item queue while running, dropped-item cleanup, and bulk clear across viewports', async () => {
    const releases = new Map<string, () => void>(),
      calls: string[] = []
    const provider: ModelProvider = {
      id: 'queue-resume-browser-model',
      name: '测试模型',
      model: 'fake',
      async *stream({ messages, signal }) {
        const prompt = messages.at(-1)?.content ?? ''
        calls.push(prompt)
        yield { type: 'text', text: `正在处理：${prompt}` }
        await new Promise<void>((resolve, reject) => {
          const abort = () => reject(signal.reason)
          if (signal.aborted) {
            abort()
            return
          }
          signal.addEventListener('abort', abort, { once: true })
          releases.set(prompt, () => {
            signal.removeEventListener('abort', abort)
            resolve()
          })
        })
        yield { type: 'finish', reason: 'stop' }
      },
    }
    const plugin: HarnessPlugin = {
      id: 'queue-resume-browser-fixture',
      name: '一键确认测试',
      version: '1',
      description: '',
      activate(ctx) {
        ctx.registerProvider(provider)
      },
    }
    const host = await startTestHost({ plugins: [plugin], providerId: provider.id })
    const owner = await host.enroll({ listener: 'unix' })
    const first = '第一轮任务'
    const created = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { prompt: first, requestId: randomUUID() },
    })
    const path = `tasks/${created.sessionId}`
    await expect.poll(() => releases.has(first)).toBe(true)
    const browser = await chromium.launch(browserLaunchOptions())
    try {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce', colorScheme: 'light' })
      const page = await context.newPage()
      await enrollBrowser(page, host, { name: '一键确认' })
      await openSession(page, created.sessionId)
      const tray = page.getByRole('region', { name: '排队发送', exact: true })
      // Enqueue two items, stop the turn so they park, then confirm while idle so the list returns to normal without sending early.
      for (const prompt of ['检查改动是否优雅', '补充多条回归验证']) {
        await owner.json(`${path}/prompt`, { method: 'POST', body: { prompt, queue: true, requestId: randomUUID() } })
      }
      await owner.json(`${path}/cancel`, { method: 'POST', body: { requestId: randomUUID() } })
      await expect.poll(async () => (await owner.json<TaskDetail>(path)).queue?.map(item => item.state)).toEqual(['parked', 'parked'])
      await tray.getByText('已暂停 · 请确认队列', { exact: true }).waitFor()
      await expand(tray).click()
      const confirmAll = tray.getByRole('button', { name: '确认全部恢复 (2)', exact: true })
      await confirmAll.waitFor()
      for (const [width, height, scheme] of [
        [390, 844, 'dark'],
        [768, 1024, 'light'],
        [1440, 900, 'light'],
        [1440, 900, 'dark'],
      ] as const) {
        await page.setViewportSize({ width, height })
        await page.emulateMedia({ colorScheme: scheme })
        await confirmAll.click({ trial: true })
        await noHorizontalOverflow(page, tray)
        await page.screenshot({ path: `test-results/queue-paused-idle-${width}-${scheme}.png`, animations: 'disabled' })
      }
      const [resumed] = await Promise.all([
        page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/queue/resume')),
        confirmAll.click(),
      ])
      expect(resumed.status()).toBe(200)
      await expect.poll(async () => (await owner.json<TaskDetail>(path)).queue?.map(item => item.state)).toEqual(['waiting', 'waiting'])
      await tray.getByText('下一轮完成后自动发送', { exact: true }).waitFor()
      expect(calls).toEqual([first])
      // Start the next turn -> the already-normal queue automatically binds to it and dispatches FIFO once it completes.
      const runningTurn = '继续当前实现'
      await owner.json(`${path}/prompt`, { method: 'POST', body: { prompt: runningTurn, requestId: randomUUID() } })
      await expect.poll(() => releases.has(runningTurn)).toBe(true)
      for (const [width, height, scheme] of [
        [390, 844, 'dark'],
        [1440, 900, 'light'],
      ] as const) {
        await page.setViewportSize({ width, height })
        await page.emulateMedia({ colorScheme: scheme })
        await noHorizontalOverflow(page, tray)
        await page.screenshot({ path: `test-results/queue-restored-running-${width}-${scheme}.png`, animations: 'disabled' })
      }
      // Complete the running turn -> first restored item auto-dispatches, then clear the remaining two after adding another.
      releases.get(runningTurn)!()
      await expect.poll(() => calls.includes('检查改动是否优雅')).toBe(true)
      await owner.json(`${path}/prompt`, { method: 'POST', body: { prompt: '额外待清空项', queue: true, requestId: randomUUID() } })
      // The list of before also had two: the first of them has to be gone. What is being confirmed is the list as it was read.
      await expect
        .poll(() => tray.getByRole('listitem').allTextContents())
        .toEqual([expect.stringContaining('补充多条回归验证'), expect.stringContaining('额外待清空项')])
      await tray.getByRole('button', { name: '清空队列', exact: true }).click()
      await tray.getByRole('button', { name: '确认清空', exact: true }).click()
      await tray.waitFor({ state: 'hidden' })
      expect((await owner.json<TaskDetail>(path)).queue ?? []).toEqual([])
      releases.get('检查改动是否优雅')!()
      await context.close()
    } finally {
      await browser.close()
      await host.close()
    }
  })
})

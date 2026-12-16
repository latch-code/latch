import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium, type Page } from '@playwright/test'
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
        // The row's text, not its tooltip, which repeats it when the line is cut off.
        await tray.locator('.prompt-queue-text', { hasText: `下一句 ${width}` }).waitFor()
        await enqueue(second)
        await expect.poll(() => tray.locator('.prompt-queue-title').textContent()).toBe('接下来 · 2')
        await expect.poll(async () => (await owner.json<TaskDetail>(path)).queue?.length).toBe(2)
        if (width === 390) {
          // The queue can grow past the mounted batch while this phone is reading the conversation.
          const extra: string[] = []
          for (let index = 3; index <= 27; index++) {
            const { queued } = await owner.json<{ queued: { id: string } }>(path + '/prompt', {
              method: 'POST',
              body: { prompt: `后续消息 ${index}`, queue: true, requestId: randomUUID() },
            })
            extra.push(queued.id)
          }
          await expect.poll(() => tray.locator('.prompt-queue-title').textContent()).toBe('接下来 · 27')
          const list = tray.locator('.prompt-queue-list')
          await expect.poll(() => list.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true)
          await list.evaluate(el => el.scrollTo(0, el.scrollHeight))
          const last = tray.locator('.prompt-queue-text', { hasText: '后续消息 27' })
          await last.scrollIntoViewIfNeeded()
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
          editInput = composer.getByRole('textbox')
        await expect.poll(() => promptValue(editInput)).toBe(`下一句 ${width}`)
        await editInput.fill(edited)
        await composer.getByRole('button', { name: /^保存/u }).click()
        await tray.locator('.prompt-queue-text', { hasText: edited }).waitFor()
        const rows = tray.getByRole('listitem')
        const grip = rows.nth(1).getByRole('button', { name: '调整顺序', exact: true })
        if (width === 1440) {
          await grip.dragTo(rows.first())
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
        await page.getByRole('button', { name: '停止', exact: true }).click()
        await tray.getByText('已暂停 · 请确认后发送', { exact: true }).waitFor()
        await page.screenshot({ path: `test-results/queue-parked-${width}.png`, fullPage: true })
        await tray.getByRole('button', { name: '发送', exact: true }).click()
        await expect.poll(() => calls.includes(edited)).toBe(true)
        await enqueue(`暂时不用 ${width}`)
        await tray.getByRole('button', { name: '移除', exact: true }).click()
        await expect.poll(async () => (await owner.json<TaskDetail>(path)).queue).toEqual([])
        await enqueue(`权限改变后不发送 ${width}`)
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
    const first = '先等待界面草稿'
    const follow = '下一轮按图检查按钮'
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
      const screenshots = await page.evaluate(() => {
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
      const attach = async (names: string[], count: number) => {
        await composer.getByLabel('选择附件', { exact: true }).setInputFiles(
          names.map(name => ({
            name,
            mimeType: 'image/png',
            buffer: Buffer.from(screenshots[name === 'after.png' ? 1 : 0]!, 'base64'),
          })),
        )
        await expect.poll(() => composer.locator('.attachment-draft[data-state="ready"]').count()).toBe(count)
      }
      const remove = (name: string) => composer.getByRole('button', { name: `移除附件 ${name}`, exact: true })
      const input = composer.getByRole('textbox')
      const save = composer.getByRole('button', { name: /^保存/u })
      const cancel = composer.getByRole('button', { name: /^取消/u })
      await attach(['button.png', 'before.png'], 2)
      await composer.getByRole('button', { name: '排队发送', exact: true }).click()
      const queue = page.getByRole('region', { name: '排队发送', exact: true })
      const edit = queue.getByRole('button', { name: '编辑', exact: true })
      await queue.getByText('2 个附件').waitFor()
      await queue.getByText('本轮不能接收附件', { exact: true }).waitFor()
      expect(await queue.getByRole('button', { name: '引导', exact: true }).count()).toBe(0)
      await page.reload()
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
        attach(['temporary.png'], 2),
      ])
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
      await edit.click()
      await remove('before.png').click()
      await attach(['after.png'], 2)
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
      await retry.click()
      await expect.poll(() => promptValue(input)).toBe(draft)
      expect(changes).toHaveLength(2)
      expect(changes[0]!.status).toBe(200)
      expect(changes[1]).toEqual(changes[0])
      await page.unroute(path)
      await remove('draft.png').waitFor()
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
        }
      }
      const [accepted] = await Promise.all([
        page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/steer')),
        steer.click(),
      ])
      expect(accepted.status()).toBe(200)
      expect(accepted.request().postDataJSON()).toEqual({ runId, contentRevision: 0 })
      await expect.poll(async () => (await detail()).queue?.map(item => item.text)).toEqual([later])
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

  it('explains why steering is unavailable with an ACP turn that does not offer it', async () => {
    const host = await startTestHost()
    const browser = await chromium.launch(browserLaunchOptions())
    try {
      const owner = await host.enroll({ listener: 'unix' })
      await owner.confirmedJson('agents', {
        method: 'POST',
        body: { id: 'queue-agent', name: 'Queue fixture', command: process.execPath, args: [FAKE_ACP_AGENT] },
      })
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
      await enrollBrowser(page, host, { name: '暂不可引导' })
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
      await tray.locator('.prompt-queue-text', { hasText: queued }).waitFor()
      await tray.getByText('本轮暂不能从队列引导', { exact: true }).waitFor()
      expect(await tray.getByRole('button', { name: '引导', exact: true }).count()).toBe(0)
      const detail = await owner.json<TaskDetail>(`tasks/${sessionId}`)
      expect(detail.queue?.map(item => item.text)).toEqual([queued])
      expect(detail.messages.filter(message => message.steered)).toEqual([])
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
})

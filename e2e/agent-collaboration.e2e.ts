import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium, webkit, type Locator, type Page } from '@playwright/test'
import { expect, it } from 'vitest'
import type { HarnessPlugin } from '@latch-code/sdk'
import { recordClipboardWrites } from './helpers/clipboard.ts'
import { promptValue } from './helpers/prompt.ts'
import type { AgentRoomDetail, AppSnapshot, TaskDetail, CustomAgent, ProjectLedgerView, WorkspaceInfo } from '@latch-code/protocol'
import { FAKE_ACP_AGENT, type TestDevice } from '@latch-code/testkit'
import { browserLaunchOptions, connected, enrollBrowser } from './helpers/browser.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { stillMotion, VISUAL_VIEWPORTS } from './helpers/visual.ts'
import { checkPhoneTabs, noHorizontalOverflow, openSession, reachable, settleShell, showSidebarSpace } from './helpers/layout.ts'

const output = 'test-results/agent-collaboration'
const button = (page: Page | Locator, name: string) => page.getByRole('button', { name, exact: true })
const title = '返回体验评审'
const projectName = '星图工作台'
const decision = '回到上一个仍可访问的会话。没有历史时回到项目。'
const clarification = '如果没有历史记录呢？'
const note = '移动端的返回入口也要保留。'
const desktop = { width: 1440, height: 900 }

function checkedRequestId(body: unknown) {
  if (!body || typeof body !== 'object' || !('requestId' in body) || typeof body.requestId !== 'string' || !body.requestId)
    throw new Error('Missing request ID')
  return body.requestId
}

function readSnapshot(page: Page): Promise<AppSnapshot> {
  return page.evaluate(async () => {
    const response = await fetch('/link/api/snapshot')
    if (!response.ok) throw new Error('Snapshot unavailable')
    return response.json()
  })
}

async function fixture(host: TestHost, owner: TestDevice) {
  const folder = join(host.root, projectName)
  await mkdir(folder)
  await writeFile(join(folder, 'README.md'), '# ' + projectName + '\n')
  const createdProject = await owner.addFolders({ name: projectName, paths: [folder] })
  expect(createdProject.ok).toBe(true)
  const { workspace }: { workspace: WorkspaceInfo } = await createdProject.json()
  expect(workspace.folders?.[0]?.id).toBeTruthy()
  const create = async (id: string, name: string, description: string, answers: string[], hue: string) => {
    const file = join(host.root, id + '-answers.json')
    await writeFile(file, JSON.stringify(answers))
    expect(
      (
        await owner.confirmed('agents', {
          method: 'POST',
          body: {
            id,
            name,
            command: process.execPath,
            args: [FAKE_ACP_AGENT],
            env: { FAKE_ACP_REPLY_QUEUE: file },
          },
        })
      ).status,
    ).toBe(201)
    const created = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name,
        description,
        harnessId: id,
        mode: 'agent',
        skills: [],
        instructions: description,
        avatar: {
          kind: 'matrix',
          icon: id === 'implement' ? 'fox' : 'owl',
          tone: 'tint',
          bracket: id === 'implement' ? 'curly' : 'round',
          eyes: id === 'verify' ? 'arc' : 'dot',
          hue,
        },
      },
    })
    return created
  }
  const alex = await create('implement', 'Alex', '负责实现与回归', ['建议保留上一个可访问的会话，同时跳过已移除的记录。'], 'pine')
  const joe = await create(
    'verify',
    '小乔',
    '从使用者视角检查边界',
    [
      '补充一个边界，如果上一条已被移除，直接回到项目更稳定。@你 希望优先回到项目，还是继续找可用的上一条？',
      '没有历史时建议显示项目首页，保留创建会话的入口。',
    ],
    'wisteria',
  )
  const { room } = await owner.json<{ room: AgentRoomDetail }>('agent-rooms', {
    method: 'POST',
    body: {
      requestId: randomUUID(),
      title,
      memberIds: [alex.id, joe.id],
      workspaceId: workspace.id,
    },
  })
  const state = () => owner.json<AgentRoomDetail>('agent-rooms/' + room.room.id)
  return { workspace, alex, joe, room, state }
}
async function prepare(page: Page, host: TestHost, owner: TestDevice) {
  const name = 'Collaboration screen'
  const settled = page.waitForEvent('requestfinished', request => /\/material-[^/]+\.svg$/u.test(request.url()))
  await enrollBrowser(page, host, { name })
  // WebKit reports a load that starts while its page is left as a page error. So the page is left once its last load, the
  // file icons, is done, and is away while the new scope would make it open its stream again.
  await settled
  const workbench = page.url()
  await page.goto('about:blank')
  const id = host.host.security.devices.list().find(device => device.name === name)!.id
  expect((await owner.confirmed(`devices/${id}`, { method: 'PATCH', body: { dataScope: 'all' } })).status).toBe(200)
  await page.goto(workbench)
  await connected(page)
  page.setDefaultTimeout(5_000)
}
async function capture(page: Page, name: string) {
  await page.mouse.move(0, 0)
  await page.evaluate(async () => {
    await document.fonts.ready
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  })
  await page.screenshot({ path: join(output, name + '.png'), animations: 'disabled' })
  await noHorizontalOverflow(page)
}
async function changeLanguage(page: Page, locale: 'en' | 'zh-CN') {
  await page.evaluate(value => {
    Object.defineProperty(navigator, 'languages', { configurable: true, get: () => [value] })
    window.dispatchEvent(new Event('languagechange'))
  }, locale)
  await expect.poll(() => page.locator('html').getAttribute('lang')).toBe(locale)
}
async function visibleTerms(action: Locator, terms: string) {
  await expect
    .poll(() =>
      action.evaluate(el => {
        const description = document.getElementById(el.getAttribute('aria-describedby') ?? '')
        if (!description) return undefined
        const rect = description.getBoundingClientRect()
        const buttonRect = el.getBoundingClientRect()
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
        return rect.width > 0
          && rect.height > 0
          && rect.top >= 0
          && rect.left >= 0
          && rect.bottom <= window.innerHeight
          && rect.right <= window.innerWidth
          && buttonRect.bottom <= window.innerHeight
          && description.contains(hit)
          ? description.textContent
          : undefined
      }),
    )
    .toBe(terms)
}
async function alignedResponders(dialog: Locator) {
  const choices = dialog.locator('.collab-choice')
  await expect.poll(() => choices.count()).toBe(2)
  await expect
    .poll(() =>
      choices.evaluateAll(items =>
        items.every(item => {
          const check = item.querySelector('input')?.getBoundingClientRect()
          const person = item.querySelector('.collab-person')?.getBoundingClientRect()
          return !!check && !!person && Math.abs(check.top + check.height / 2 - person.top - person.height / 2) <= 1
        }),
      ),
    )
    .toBe(true)
}
async function themes(page: Page, name: string, scope?: Locator) {
  for (const theme of ['light', 'dark']) {
    await page.evaluate(t => (document.documentElement.dataset.theme = t), theme)
    if (scope) await noHorizontalOverflow(page, scope)
    await capture(page, page.viewportSize()!.width + '-' + theme + '-' + name)
  }
  await page.evaluate(() => (document.documentElement.dataset.theme = 'light'))
}
/** With an empty input, the round panel is where responders are chosen. */
const chooseResponders = async (page: Page) => {
  await button(page, '本轮协作').first().click()
  await button(page.locator('.collab-round'), '选择回应人').click()
}
async function openRecordOnly(page: Page, scope = page.locator('.collab-decision'), entry = '只记录决定') {
  await button(scope, '更多操作').click()
  await page.getByRole('menuitem', { name: entry, exact: true }).click()
}

async function focusedReply(page: Page) {
  const input = page.locator('.agent-room-input-wrap [role="textbox"]')
  await page.locator('.agent-room-reply-bar').waitFor()
  await expect.poll(() => input.evaluate(el => document.activeElement === el)).toBe(true)
  expect(await page.locator('.collab-dialog').count()).toBe(0)
  return input
}

const selectRoom = async (page: Page) => {
  await showSidebarSpace(page, 'Agent 与聊天室')
  await page
    .locator('aside')
    .getByRole('button', { name: new RegExp(title, 'u') })
    .first()
    .click()
  await page.getByRole('heading', { name: title }).waitFor()
}
it('pins responders in the room, keeps one decision through the inbox and follow-up, then records it without starting another run', async () => {
  const host = await startTestHost({ demo: false, hostName: '演示 Mac' })
  const browser = await chromium.launch(browserLaunchOptions())
  await mkdir(output, { recursive: true })
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const { state, alex, joe } = await fixture(host, owner)
    const context = await browser.newContext({ viewport: desktop, locale: 'zh-CN', timezoneId: 'Asia/Shanghai', reducedMotion: 'reduce' })
    await stillMotion(context)
    const page = await context.newPage()
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await prepare(page, host, owner)
    try {
      await selectRoom(page)
      await chooseResponders(page)
      const dialog = page.locator('.collab-dialog')
      await dialog.getByRole('textbox').fill('从待办返回代码会话时，怎样避免落到已删除的记录？请先给方案，再核对边界。' + note)
      const send = button(dialog, '发到聊天室')
      expect(await send.isDisabled()).toBe(true)
      await button(dialog, '选中全部可用成员').click()
      await button(dialog, '提前 小乔').click()
      const place = (name: string) => dialog.locator('.collab-choice').filter({ hasText: name }).locator('.collab-ordinal').textContent()
      await expect.poll(() => place('小乔')).toBe('1')
      await button(dialog, '提前 Alex').click()
      await expect.poll(() => place('Alex')).toBe('1')
      expect(await place('小乔')).toBe('2')
      // The numbered members are the order; no line below says it again.
      expect(await dialog.locator('.collab-order').textContent()).toBe('')
      for (const viewport of VISUAL_VIEWPORTS) {
        await page.setViewportSize(viewport)
        await reachable(send, { touchTarget: true })
        await reachable(button(dialog, '提前 小乔'), { touchTarget: true })
        await reachable(dialog.getByRole('radio', { name: '依次接力', exact: true }), { touchTarget: true })
        await alignedResponders(dialog)
        await themes(page, 'plan', dialog)
      }
      await page.setViewportSize(desktop)
      await send.click()
      const panel = page.locator('.collab-round')
      await panel.locator('.collab-question').waitFor({ timeout: 10_000 })
      await themes(page, 'round', panel)
      const cue = panel.locator('.collab-cue')
      await reachable(button(cue, '回复'))
      await reachable(button(cue, '先追问'))
      await reachable(button(cue, '更多操作'))
      const pending = await state()
      expect(pending.messages[0]?.plan?.responders).toEqual([alex.id, joe.id])
      expect(pending.room.decision?.count).toBe(1)
      expect(await panel.locator('.collab-step').count()).toBe(2)
      await button(page, '需要你').click()
      const inbox = page.locator('.work-inbox')
      await inbox.getByText('成员需要你确认', { exact: true }).first().waitFor()
      await themes(page, 'inbox', inbox)
      await button(inbox, '回到聊天室回复').click()
      await page.getByRole('heading', { name: title }).waitFor()
      const input = await focusedReply(page)
      expect(await page.locator('.agent-room-reply-bar').innerText()).toContain('小乔')
      await button(page, '取消引用').click()
      for (const viewport of VISUAL_VIEWPORTS) {
        await page.setViewportSize(viewport)
        await settleShell(page)
        if (await panel.isVisible()) {
          if (viewport.touch) await button(page.locator('.agent-room-drawer-overlay'), '关闭').first().click()
          else await button(page, '本轮协作').first().click()
          await panel.waitFor({ state: 'hidden' })
        }
        const strip = page.locator('.collab-decision-strip')
        await strip.waitFor()
        const followUp = button(strip, '先追问')
        await expect
          .poll(() =>
            strip.evaluate(el => {
              const stripBounds = el.getBoundingClientRect()
              return [...document.querySelectorAll('.toast')].every(toast => {
                const box = toast.getBoundingClientRect()
                return !box.height || box.bottom <= stripBounds.top || box.top >= stripBounds.bottom
              })
            }),
          )
          .toBe(true)
        await reachable(followUp)
        await reachable(button(strip, '回复'), { touchTarget: true })
        await reachable(button(strip, '更多操作'), { touchTarget: true })
        await reachable(button(strip, '忽略此问题'), { touchTarget: true })
        if (viewport.name === 'phone') {
          const targets = page.locator('.agent-room-timeline .agent-room-trace-row').last().locator('button')
          const sizes = await targets.evaluateAll(buttons =>
            buttons
              .map(b => b.getBoundingClientRect())
              .filter(b => b.width > 0)
              .map(b => Math.min(b.width, b.height)),
          )
          expect(sizes.length).toBeGreaterThan(0)
          expect(Math.min(...sizes)).toBeGreaterThanOrEqual(44)
        }
        await page.locator('.toast').filter({ hasText: '已发到聊天室' }).first().waitFor({ state: 'hidden' })
        await themes(page, 'question')
        if (!(await panel.isVisible())) await button(page, '本轮协作').first().click()
        await panel.locator('.collab-question').waitFor()
        await themes(page, 'round', panel)
        await reachable(button(panel, '先追问'))
        await reachable(button(panel, '忽略此问题'), { touchTarget: true })
        if (viewport.touch) {
          await page.keyboard.press('Escape')
          await panel.waitFor({ state: 'hidden' })
          await strip.waitFor()
        }
      }
      await button(panel, '先追问').click()
      await focusedReply(page)
      await page.keyboard.insertText(clarification)
      await expect.poll(() => promptValue(input)).toBe(clarification)
      const ask = button(page.locator('.agent-room-composer'), '发送')
      for (const viewport of VISUAL_VIEWPORTS) {
        await page.setViewportSize(viewport)
        await settleShell(page)
        await page.locator('.agent-room-responder-line').filter({ hasText: '全室可见 · 向 小乔 追问' }).waitFor()
        await themes(page, 'clarify', page.locator('.agent-room-composer-wrap'))
        await reachable(ask)
      }
      await page.setViewportSize(desktop)
      await ask.click()
      await page
        .locator('.agent-room-timeline')
        .getByText(/没有历史时建议/u)
        .first()
        .waitFor({ timeout: 10_000 })
      const afterClarification = await state()
      expect(afterClarification.room.decision?.id).toBe(pending.room.decision?.id)
      expect(afterClarification.messages.find(m => m.text === clarification)).toMatchObject({
        replyToId: pending.room.decision!.id,
        plan: { mode: 'clarify', responders: [joe.id] },
      })
      await openRecordOnly(page)
      await dialog.getByRole('textbox').fill(decision)
      for (const viewport of VISUAL_VIEWPORTS) {
        await page.setViewportSize(viewport)
        await themes(page, 'decide', dialog)
        await reachable(button(dialog, '只记录决定'))
        await visibleTerms(button(dialog, '只记录决定'), '全室可见 · 不启动任务')
      }
      await page.setViewportSize(desktop)
      await button(dialog, '只记录决定').click()
      await dialog.waitFor({ state: 'hidden' })
      await expect.poll(async () => (await state()).room.decision).toBeUndefined()
      await page.locator('.collab-decision').waitFor({ state: 'hidden' })
      await themes(page, 'recorded')
      const completed = await state()
      expect(completed.messages.at(-1)?.text).toBe(decision)
      expect(completed.messages.filter(m => m.author.kind === 'agent')).toHaveLength(3)
      await button(page, '带回项目').click()
      await dialog.getByLabel('待办标题').fill('补齐返回时的空历史回归')
      for (const viewport of VISUAL_VIEWPORTS) {
        await page.setViewportSize(viewport)
        await themes(page, 'to-project', dialog)
        await reachable(button(dialog, '只保存待办'))
      }
      await page.setViewportSize(desktop)
      await button(dialog, '只保存待办').click()
      await button(page, '查看原发言').waitFor()
      await themes(page, 'linked-task')
      const record = (await owner.json<AppSnapshot>('snapshot')).items?.find(t => t.title === '补齐返回时的空历史回归')
      expect(record).toMatchObject({
        sessionIds: [],
        private: true,
        roomSource: { roomId: completed.room.id, messageId: completed.messages.at(-1)!.id },
      })
      const other = await host.enroll({ listener: 'loopback-tcp', dataScope: 'files', scopes: ['view', 'run'] })
      expect((await other.json<AppSnapshot>('snapshot')).items?.some(t => t.id === record!.id) ?? false).toBe(false)
      await button(page, '查看原发言').click()
      await page.getByRole('heading', { name: title }).waitFor()
      expect(errors).toEqual([])
    } catch (error) {
      await capture(page, 'last-room').catch(() => {})
      throw error
    }
  } finally {
    await browser.close()
    await host.close()
  }
})

it('answers a quoted question in place and follows the asker and the next member after a reload', async () => {
  const host = await startTestHost({ demo: false, hostName: '演示 Mac' })
  const browser = await chromium.launch(browserLaunchOptions())
  const releaseJoe = join(host.root, 'release-joe')
  const releaseAlex = join(host.root, 'release-alex')
  await mkdir(output, { recursive: true })
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const { state, alex, joe, workspace } = await fixture(host, owner)
    const question = '@你 上一条会话已被移除时，继续找可用的会话，还是回到项目？'
    await writeFile(
      join(host.root, 'verify-answers.json'),
      JSON.stringify([question, { text: '我会跳过已移除的记录。@Alex 请复核空历史时的行为。', until: releaseJoe }]),
    )
    const result = '已核对。没有历史记录时，返回项目首页。'
    await writeFile(join(host.root, 'implement-answers.json'), JSON.stringify([{ text: result, until: releaseAlex }]))
    const context = await browser.newContext({ viewport: desktop, locale: 'zh-CN', timezoneId: 'Asia/Shanghai', reducedMotion: 'reduce' })
    await stillMotion(context)
    const page = await context.newPage()
    await prepare(page, host, owner)
    try {
      await selectRoom(page)
      const composer = page.locator('.agent-room-composer-wrap')
      const input = composer.locator('.agent-room-input-wrap [role="textbox"]')
      const send = button(composer, '发送')
      await input.click()
      await page.keyboard.insertText('@小乔 请核对从待办返回会话的规则。')
      await send.click()
      const strip = page.locator('.collab-decision-strip')
      await button(strip, '回复').waitFor({ timeout: 10000 })
      const before = await state()
      expect(before.room.replies).toEqual({ mode: 'one', agentId: alex.id })
      const questionId = before.room.decision!.id
      const original = page.locator('[data-room-message-id="' + questionId + '"]')
      await original.hover()
      await button(original, '引用').click()
      await focusedReply(page)
      expect(await composer.locator('.agent-room-reply-bar').innerText()).toContain('小乔')
      await page.keyboard.insertText(decision)
      await expect.poll(() => promptValue(input)).toBe(decision)
      for (const viewport of VISUAL_VIEWPORTS) {
        await page.setViewportSize(viewport)
        await settleShell(page)
        await composer.locator('.agent-room-responder-line').filter({ hasText: '全室可见 · 由 小乔 继续' }).waitFor()
        await reachable(send)
        await themes(page, 'answer-input', composer)
      }

      await input.press('Enter')
      const progress = page.locator('.agent-room-answer-progress')
      await expect.poll(() => progress.innerText(), { timeout: 10000 }).toMatch(/小乔\s*正在处理/u)
      await strip.waitFor({ state: 'hidden' })
      const active = await state()
      expect(active.room.decision).toBeUndefined()
      const answers = active.messages.filter(m => m.replyToId === questionId)
      expect(answers).toHaveLength(1)
      expect(answers[0]).toMatchObject({ text: decision, plan: { mode: 'answer', responders: [joe.id] } })
      const started = active.messages.filter(m => m.triggerMessageId === answers[0]!.id)
      expect(started).toMatchObject([{ author: { agentId: joe.id }, status: 'running' }])
      for (const viewport of VISUAL_VIEWPORTS) {
        await page.setViewportSize(viewport)
        await settleShell(page)
        await reachable(progress.getByRole('button').first(), { touchTarget: true })
        await themes(page, 'answer-progress', progress)
      }

      await writeFile(releaseJoe, '')
      await expect.poll(() => progress.innerText(), { timeout: 10000 }).toMatch(/小乔\s*已回复[\s\S]*Alex\s*正在处理/u)
      await themes(page, 'answer-handoff', progress)
      await writeFile(releaseAlex, '')
      await page.locator('.agent-room-timeline').getByText(result, { exact: true }).first().waitFor({ timeout: 10000 })
      await page.reload()
      await connected(page)
      await selectRoom(page)
      await expect.poll(() => progress.innerText()).toMatch(/小乔\s*已回复[\s\S]*Alex\s*已回复/u)
      const completed = await state()
      const relayed = completed.messages.filter(m => m.triggerMessageId === started[0]!.id)
      expect(relayed).toMatchObject([{ author: { agentId: alex.id }, status: 'completed', text: result }])
      await progress.getByRole('button', { name: /Alex/u }).click()
      const anchored = page.locator('[data-room-message-id="' + relayed[0]!.id + '"]')
      await expect.poll(() => anchored.getAttribute('data-anchored')).toBeTruthy()

      // Recording is a separate choice. Copy the human answer, not the latest Agent reply, and start no new turn.
      const decisions = async () => (await owner.json<ProjectLedgerView>('workspaces/' + workspace.id + '/ledger')).decisions
      expect(await decisions()).toEqual([])
      const posted = page.locator('[data-room-message-id="' + answers[0]!.id + '"]')
      await posted.hover()
      await button(posted, '答复操作').click()
      await page.getByRole('menuitem', { name: '记入项目决定', exact: true }).click()
      const record = page.getByRole('dialog', { name: '记入项目决定' })
      await record.getByText(decision, { exact: true }).waitFor()
      await themes(page, 'answer-record', record)
      await button(record, '确认记入').click()
      await button(page.getByRole('dialog', { name: '已记入项目决定' }), '在项目中查看').waitFor()
      await expect.poll(decisions).toMatchObject([{ choice: decision, source: { roomId: completed.room.id, messageId: answers[0]!.id } }])
      expect((await state()).messages).toEqual(completed.messages)
    } catch (error) {
      await capture(page, 'last-answer').catch(() => {})
      throw error
    }
  } finally {
    await Promise.all([writeFile(releaseJoe, ''), writeFile(releaseAlex, '')])
    await browser.close()
    await host.close()
  }
})

it('keeps a separate draft when quoting without answering and retains the quote after a refused post', async () => {
  const host = await startTestHost({ demo: false, hostName: '演示 Mac' })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const { state, room } = await fixture(host, owner)
    const context = await browser.newContext({ viewport: desktop, locale: 'zh-CN', timezoneId: 'Asia/Shanghai', reducedMotion: 'reduce' })
    await stillMotion(context)
    const page = await context.newPage()
    await prepare(page, host, owner)
    await selectRoom(page)
    const path = 'agent-rooms/' + room.room.id + '/messages'
    await owner.json(path, { method: 'POST', body: { requestId: randomUUID(), text: '@小乔 请核对返回时的边界条件。' } })
    const strip = page.locator('.collab-decision-strip')
    await button(strip, '回复').waitFor({ timeout: 10000 })
    const id = (await state()).room.decision!.id
    const composer = page.locator('.agent-room-composer-wrap')
    const input = composer.locator('.agent-room-input-wrap [role="textbox"]')
    const draft = '@Alex 另一件事'
    await input.click()
    await page.keyboard.insertText(draft)
    await button(strip, '回复').click()
    await focusedReply(page)
    const text = '只引用这段作为讨论背景。'
    await page.keyboard.insertText(text)
    const quote = async () => {
      await button(composer, '更多操作').click()
      await page.getByRole('menuitem', { name: '仅引用，不回答问题', exact: true }).click()
    }
    await quote()
    await page
      .getByText(/已有普通草稿或引用/u)
      .first()
      .waitFor()
    expect(await promptValue(input)).toBe(text)
    await button(composer, '取消引用').click()
    await expect.poll(() => promptValue(input)).toBe(draft)
    await input.click()
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.press('Backspace')
    await button(strip, '继续回复').click()
    await focusedReply(page)
    await expect.poll(() => promptValue(input)).toBe(text)
    await quote()
    await strip.waitFor()
    await expect.poll(() => promptValue(input)).toBe(text)
    const posts: unknown[] = []
    await page.route('**/link/api/' + path, async route => {
      posts.push(route.request().postDataJSON())
      if (posts.length > 1) return route.continue()
      return route.fulfill({ status: 409, json: { error: 'room-responder-changed', message: '请重新核对。' } })
    })
    await button(composer, '发送').click()
    await expect.poll(() => posts.length).toBe(1)
    await expect.poll(() => promptValue(input)).toBe(text)
    expect(await composer.locator('.agent-room-reply-bar').innerText()).toContain('小乔')
    await button(composer, '发送').click()
    await composer.locator('.agent-room-reply-bar').waitFor({ state: 'hidden' })
    expect(posts).toHaveLength(2)
    for (const post of posts) {
      expect(post).toMatchObject({ replyToId: id, text })
      expect(post).not.toHaveProperty('plan')
    }
    expect((await state()).room.decision?.id).toBe(id)
  } finally {
    await browser.close()
    await host.close()
  }
})

it('rechecks an answer after losing its receipt without starting the explicitly named member twice', async () => {
  const host = await startTestHost({ demo: false, hostName: '演示 Mac' })
  const browser = await chromium.launch(browserLaunchOptions())
  await mkdir(output, { recursive: true })
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const { state, alex, room } = await fixture(host, owner)
    const context = await browser.newContext({ viewport: desktop, locale: 'zh-CN', timezoneId: 'Asia/Shanghai', reducedMotion: 'reduce' })
    await stillMotion(context)
    const page = await context.newPage()
    await prepare(page, host, owner)
    await selectRoom(page)
    const path = 'agent-rooms/' + room.room.id + '/messages'
    await owner.json(path, { method: 'POST', body: { requestId: randomUUID(), text: '@小乔 请核对返回时的边界条件。' } })
    const reply = button(page.locator('.collab-decision-strip'), '回复')
    await reply.waitFor({ timeout: 10000 })
    const questionId = (await state()).room.decision!.id
    await reply.press('Enter')
    const input = await focusedReply(page)
    const answer = '@Alex 请按这个方案继续。' + decision
    await page.keyboard.insertText(answer)
    await expect.poll(() => promptValue(input)).toBe(answer)
    await page.locator('.agent-room-responder-line').filter({ hasText: '全室可见 · 由 Alex 继续' }).waitFor()
    const posts: unknown[] = []
    await page.route('**/link/api/' + path, async route => {
      posts.push(route.request().postDataJSON())
      if (posts.length > 1) return route.continue()
      // Drop the response only after the Host has committed the answer and started Alex.
      expect((await route.fetch()).status()).toBe(201)
      return route.abort('failed')
    })
    await button(page.locator('.agent-room-composer'), '发送').click()
    const retry = button(page, '核对原请求')
    await retry.waitFor()
    expect(posts).toHaveLength(1)
    const requestId = checkedRequestId(posts[0])
    expect(posts[0]).toMatchObject({ replyToId: questionId, text: answer, plan: { mode: 'answer', responders: [alex.id] } })
    expect((await state()).room.decision).toBeUndefined()
    await themes(page, 'answer-unknown')
    await retry.click()
    await retry.waitFor({ state: 'hidden' })
    expect(posts).toHaveLength(2)
    expect(posts[1]).toEqual(posts[0])
    await expect.poll(() => page.locator('.agent-room-answer-progress').innerText(), { timeout: 10000 }).toMatch(/Alex\s*已回复/u)
    const { messages } = await state()
    const answers = messages.filter(m => m.replyToId === questionId)
    expect(answers).toMatchObject([{ requestId, text: answer }])
    expect(messages.filter(m => m.triggerMessageId === answers[0]!.id)).toMatchObject([
      { author: { agentId: alex.id }, status: 'completed' },
    ])
  } finally {
    await browser.close()
    await host.close()
  }
})

const agentName = 'Luna'
const answer = '空历史的回归用例已通过。还需要你决定，如果上次读到的消息被删了，是找上一条可用消息，还是回到项目？'
const followName = '恢复阅读位置'
const first = '已验证重新打开会话会回到上次读到的消息。'
const next = '补了空历史的回归用例，7 项检查通过。仍需确认返回规则。'
const reviewName = '验证空历史和被删记录'
async function sourceFixture() {
  let sessionId = ''
  const provider: HarnessPlugin = {
    id: 'collaboration-fixture',
    name: 'Collaboration fixture',
    description: '',
    version: '1',
    activate(ctx) {
      ctx.registerProvider({
        id: 'collaboration-fixture',
        name: '本地验收模型',
        model: 'fixture',
        async *stream({ messages }) {
          const prompt = messages.findLast(m => m.role === 'user')?.content ?? ''
          if (prompt === '先确认追加说明' && messages.at(-1)?.role === 'user') {
            yield {
              type: 'tool-call',
              call: { id: randomUUID(), name: 'write_file', arguments: { path: '说明.md', content: '请先核对上一条可用记录。' } },
            }
            yield { type: 'finish', reason: 'tool-calls' }
            return
          }
          if (prompt.includes('inspect_code_session') && messages.at(-1)?.role === 'user') {
            yield { type: 'tool-call', call: { id: randomUUID(), name: 'inspect_code_session', arguments: { sessionId, part: 'summary' } } }
            yield { type: 'finish', reason: 'tool-calls' }
            return
          }
          if (prompt.includes('inspect_code_session') && messages.filter(m => m.role === 'tool').length === 1) {
            yield {
              type: 'tool-call',
              call: { id: randomUUID(), name: 'list_project_sessions', arguments: { project: projectName, view: 'all' } },
            }
            yield { type: 'finish', reason: 'tool-calls' }
            return
          }
          yield {
            type: 'text',
            text:
              prompt === followName
                ? first
                : prompt === reviewName
                  ? '已检查滚动锚点，缺少空历史的断言。'
                  : prompt === '开始下一轮检查'
                    ? next
                    : prompt.includes('请处理这')
                      ? '已补充空历史与记录被删除的断言，回到项目的回归用例通过。'
                      : prompt.includes('inspect_code_session')
                        ? answer
                        : '我还没有核对这个项目的最新执行记录。请选一条会话，我可以据此回答。',
          }
          yield { type: 'finish', reason: 'stop' }
        },
      })
    },
  }
  const host = await startTestHost({ demo: false, hostName: '演示 Mac', providerId: provider.id, plugins: [provider] })
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const { workspace, state } = await fixture(host, owner)
    const agent = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: agentName,
        description: '产品设计与体验检查',
        avatar: { kind: 'matrix', icon: 'cat', tone: 'tint', bracket: 'round', eyes: 'dot', hue: 'wisteria' },
        harnessId: 'standard',
        mode: 'agent',
        instructions: '先给判断，再给依据。',
        skills: [],
      },
    })
    const settled = async (id: string) =>
      expect.poll(async () => (await owner.json<TaskDetail>('tasks/' + id)).summary.status, { timeout: 8000 }).toBe('idle')
    const start = async (prompt: string, customAgentId?: string) => {
      const task = await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          prompt,
          ...(customAgentId ? { customAgentId } : { workspaceId: workspace.id, harnessId: 'standard', mode: 'agent' }),
        },
      })
      await settled(task.sessionId)
      return task.sessionId
    }
    sessionId = await start(followName)
    const other = await start(reviewName)
    const { item } = await owner.json<{ item: { id: string } }>('work/items', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        title: '跨端恢复阅读位置',
        prompt: '切换后回到上次阅读的位置。历史已删除时，找到最近可用的上一条。',
        projectId: workspace.id,
      },
    })
    for (const id of [sessionId, other])
      await owner.json('work/items/' + item.id + '/sessions', { method: 'POST', body: { sessionId: id } })
    const direct = await start('上次的阅读位置现在能保留了吗？', agent.id)
    const advance = async () => {
      await owner.json('tasks/' + sessionId + '/prompt', { method: 'POST', body: { requestId: randomUUID(), prompt: '开始下一轮检查' } })
      await settled(sessionId)
    }
    return { host, owner, sessionId, other, direct, advance, state, item, agent, workspace, start }
  } catch (error) {
    await host.close()
    throw error
  }
}

it('discards an inspected source while reconnecting, including a mismatched read after reconnect', async () => {
  const { host, owner, sessionId, agent, advance } = await sourceFixture()
  const browser = await chromium.launch(browserLaunchOptions())
  await mkdir(output, { recursive: true })
  let release!: () => void
  const held = new Promise<void>(r => {
    release = r
  })
  try {
    const context = await browser.newContext({ viewport: desktop, locale: 'zh-CN', timezoneId: 'Asia/Shanghai', reducedMotion: 'reduce' })
    await stillMotion(context)
    const page = await context.newPage()
    await prepare(page, host, owner)
    await page.getByRole('radio', { name: 'Agent 与聊天室', exact: true }).first().click()
    await page.locator('aside').getByRole('button', { name: /Luna/u }).first().click()
    await button(page, '会话依据').click()
    const dialog = page.locator('.collab-evidence')
    await dialog.locator('[data-project-session-link="' + sessionId + '"]').click()
    const detail = dialog.locator('.collab-evidence-detail')
    const summary = detail.getByText(first, { exact: true })
    const draft = button(detail, '填入主对话草稿')
    const share = button(detail, '请大家一起评审')
    const follow = button(detail, '让 Agent 跟进')
    await summary.waitFor()
    await reachable(draft)
    await reachable(share)
    await context.setOffline(true)
    await dialog.getByText('电脑未连接。重新连接后再核对来源。', { exact: true }).waitFor()
    expect(await summary.count()).toBe(0)
    const path = '**/link/api/agent-context/inspect'
    await page.route(path, async route => {
      await held
      await route.fulfill({ json: { sessionId: 'different', summary: '来自其他会话的答复' } })
    })
    await Promise.all([page.waitForRequest(path), context.setOffline(false)])
    await connected(page)
    const unavailable = async () => {
      expect(await summary.count()).toBe(0)
      expect(await share.count()).toBe(0)
      expect(await draft.isDisabled()).toBe(true)
      expect(await follow.isDisabled()).toBe(true)
    }
    await unavailable()
    await detail.getByText('正在读取依据…', { exact: true }).waitFor()
    release()
    await detail.getByText('会话或访问权限已变化。请重新选择来源。', { exact: true }).waitFor()
    await unavailable()
    expect(await dialog.getByText('来自其他会话的答复').count()).toBe(0)
    await themes(page, 'source-retry', dialog)
    await page.unroute(path)
    // Same timestamp and session, different run. A stale reply must not enable any action or enter the draft.
    await page.route(path, async route => {
      const response = await route.fetch()
      const body = await response.json()
      await route.fulfill({ response, json: { ...body, runId: 'other-turn', summary: '来自另一个轮次' } })
    })
    await Promise.all([page.waitForResponse(path), button(detail, '重新读取').click()])
    await detail.getByText('会话或访问权限已变化。请重新选择来源。', { exact: true }).waitFor()
    await unavailable()
    expect(await dialog.getByText('来自另一个轮次').count()).toBe(0)
    await page.unroute(path)
    await button(detail, '重新读取').click()
    await summary.waitFor()
    await reachable(draft)
    await reachable(share)
    await reachable(follow)
    // After the picker opens, a newer run must invalidate the excerpt without sending it.
    const destination = '来源核对'
    const { room } = await owner.json<{ room: AgentRoomDetail }>('agent-rooms', {
      method: 'POST',
      body: { requestId: randomUUID(), title: destination, memberIds: [agent.id] },
    })
    await share.click()
    const exchange = page.locator('.collab-dialog')
    await exchange.getByText(destination, { exact: true }).click()
    await exchange.getByRole('checkbox', { name: /Luna/u }).check()
    const send = button(exchange, '发到聊天室')
    await reachable(send)
    await advance()
    await expect.poll(() => send.isDisabled()).toBe(true)
    await visibleTerms(send, '全室可见 · 1 位回应 · 摘录已失效')
    expect(await exchange.getByRole('textbox', { name: '要分享的文字' }).count()).toBe(0)
    expect((await owner.json<AgentRoomDetail>('agent-rooms/' + room.room.id)).messages).toEqual([])
  } finally {
    release()
    await browser.close()
    await host.close()
  }
})

it('previews the exact chat source, follows a frozen task, receives its new result privately, and shares only the reviewed excerpt', async () => {
  const { host, owner, sessionId, other, direct, advance, state, agent } = await sourceFixture()
  const browser = await chromium.launch(browserLaunchOptions())
  await mkdir(output, { recursive: true })
  try {
    const context = await browser.newContext({ viewport: desktop, locale: 'zh-CN', timezoneId: 'Asia/Shanghai', reducedMotion: 'reduce' })
    await stillMotion(context)
    const page = await context.newPage()
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await prepare(page, host, owner)
    try {
      await page.getByRole('radio', { name: 'Agent 与聊天室', exact: true }).first().click()
      await page.locator('aside').getByRole('button', { name: /Luna/u }).first().click()
      await button(page, '会话依据').waitFor()
      await themes(page, 'agent')
      const input = page.locator('.composer-dock [role="textbox"]:visible').first()
      await input.click()
      await page.keyboard.insertText('空历史的情况测过了吗？还差什么决定？')
      const dialog = page.locator('.collab-evidence')
      const source = dialog.locator('[data-project-session-link="' + sessionId + '"]')
      await button(page, '会话依据').click()
      expect(await dialog.locator('[data-project-session-link="' + direct + '"]').count()).toBe(0)
      await source.click()
      await dialog.getByText(first, { exact: true }).waitFor()
      const panel = dialog.locator('.collab-evidence-detail')
      await dialog.getByText('改动', { exact: true }).click()
      await dialog.locator('.collab-evidence-reading').waitFor()
      await dialog.getByText('最近对话', { exact: true }).click()
      await dialog.getByText(first, { exact: true }).waitFor()
      await dialog.getByText('摘要', { exact: true }).click()
      await dialog.getByText(first, { exact: true }).waitFor()
      for (const viewport of VISUAL_VIEWPORTS) {
        await page.setViewportSize(viewport)
        await themes(page, 'source', panel)
      }
      await page.setViewportSize(desktop)
      await button(panel, '让 Agent 跟进').click()
      const follow = page.locator('.collab-dialog')
      const startFollow = button(follow, '开始跟进')
      await visibleTerms(startFollow, '1 条会话 · 新结果 · 仅提醒一次')
      const allSessions = follow.getByRole('checkbox', { name: /从待办选择会话.*跨端恢复阅读位置/u })
      await allSessions.click()
      expect(await follow.locator('.collab-source').count()).toBe(2)
      const sources = follow.locator('.collab-follow-scope').getByRole('checkbox')
      await sources.nth(1).uncheck()
      await visibleTerms(startFollow, '1 条会话 · 新结果 · 仅提醒一次')
      await sources.first().uncheck()
      await expect.poll(() => startFollow.isDisabled()).toBe(true)
      await sources.nth(1).check()
      await visibleTerms(startFollow, '1 条会话 · 新结果 · 仅提醒一次')
      await themes(page, 'follow-selected', follow)
      await sources.first().check()
      await follow.getByText('待办完成时', { exact: true }).click()
      await follow.getByText('两者都看', { exact: true }).click()
      await visibleTerms(startFollow, '2 条会话 · 结果与决定 · 至待办完成')
      await allSessions.click()
      await visibleTerms(startFollow, '1 条会话 · 结果与决定 · 仅提醒一次')
      await allSessions.click()
      await follow.getByText('待办完成时', { exact: true }).click()
      await page.setViewportSize({ width: 320, height: 568 })
      await visibleTerms(startFollow, '2 条会话 · 结果与决定 · 至待办完成')
      await reachable(startFollow)
      await themes(page, 'follow', follow)
      for (const viewport of VISUAL_VIEWPORTS) {
        await page.setViewportSize(viewport)
        await themes(page, 'follow', follow)
        await visibleTerms(startFollow, '2 条会话 · 结果与决定 · 至待办完成')
        await reachable(startFollow)
      }
      await page.setViewportSize(desktop)
      await button(follow, '开始跟进').click()
      await follow.waitFor({ state: 'hidden' })
      const snap = () => readSnapshot(page)
      await expect.poll(async () => (await snap()).sessionFollows?.[0]?.sessionIds.toSorted()).toEqual([sessionId, other].toSorted())
      expect((await snap()).sessionFollows?.[0]?.notices).toEqual([])
      await button(page, '会话依据').click()
      await source.click()
      await dialog.getByText(first, { exact: true }).waitFor()
      await advance()
      await button(dialog, '查看新结果').waitFor()
      await themes(page, 'source-updated', dialog)
      await button(dialog, '查看新结果').click()
      await dialog.getByText(next, { exact: true }).waitFor()
      await page.keyboard.press('Escape')
      await page.locator('.collab-updated').waitFor()
      await themes(page, 'notice')
      await page.locator('.collab-updated').click()
      await button(dialog, '标为已读').click()
      await button(follow, '标为已读').click()
      await follow.waitFor({ state: 'hidden' })
      await expect.poll(async () => (await snap()).sessionFollows?.[0]?.notices).toEqual([])
      await button(page, '会话依据').click()
      await source.click()
      await dialog.getByText(next, { exact: true }).waitFor()
      await button(dialog, '填入主对话草稿').click()
      await expect.poll(() => promptValue(input)).toContain(sessionId)
      expect(await promptValue(input)).toContain('空历史的情况测过了吗？还差什么决定？')
      expect(await promptValue(input)).not.toContain(next)
      await input.locator('.prompt-chip[data-kind="inspection"]').waitFor()
      await themes(page, 'source-draft')
      const quotedDraft = await promptValue(input)
      await page.keyboard.press('ControlOrMeta+a')
      await page.keyboard.press('Backspace')
      await expect.poll(() => promptValue(input)).toBe('')
      expect(await input.locator('.prompt-chip[data-kind="inspection"]').count()).toBe(0)
      await page.keyboard.press('ControlOrMeta+z')
      await expect.poll(() => promptValue(input)).toBe(quotedDraft)
      expect(await input.locator('.prompt-chip[data-kind="inspection"]').count()).toBe(1)
      await expect.poll(() => input.evaluate(node => node === document.activeElement || node.contains(document.activeElement))).toBe(true)
      await page.keyboard.press('Enter')
      await page.locator('.project-work-sources').getByText('本次依据', { exact: true }).first().waitFor({ timeout: 10_000 })
      // The sources of this turn are the first page of the profile, one press from the name in the header.
      const who = page.locator('.topbar .agent-frame-who').filter({ visible: true }).first()
      const profile = page.locator('.agent-profile:visible')
      const openEvidence = async () => {
        await who.click()
        await profile.getByRole('radio', { name: '本次依据', exact: true }).click()
      }
      await openEvidence()
      const rail = page.locator('.evidence-rail')
      await rail.locator('.collab-evidence-row').filter({ hasText: next }).waitFor()
      await page.locator('.toast').filter({ hasText: '已标为已读' }).waitFor({ state: 'hidden' })
      await page.locator('.attention-toast-content[data-attention-category="ready"]').first().waitFor({ state: 'hidden', timeout: 10000 })
      await rail.locator('.collab-evidence-row').filter({ hasText: reviewName }).getByText('仅列表', { exact: true }).waitFor()
      // The detail stream can finish between full snapshots. The sidebar must then show the Host's reply preview.
      const preview = page.getByRole('list', { name: '我的 Agent', exact: true }).locator(`[data-agent-id="${agent.id}"]`)
      await expect
        .poll(async () => {
          const slot = (await snap()).agentChats?.[agent.id]
          return slot?.state === 'ready' ? slot.lastMessage : undefined
        })
        .toMatchObject({ role: 'assistant', preview: answer })
      await expect.poll(() => preview.textContent()).toContain(answer)
      expect(await page.locator('.project-work-sources [data-project-session-link="' + sessionId + '"]').count()).toBe(1)
      expect(await page.locator('.transcript').getByText('读取 2 个文件', { exact: true }).count()).toBe(0)
      for (const viewport of VISUAL_VIEWPORTS) {
        await page.setViewportSize(viewport)
        await rail.locator('.collab-evidence-row').filter({ hasText: next }).waitFor()
        await themes(page, 'answer', rail)
      }
      await page.setViewportSize(desktop)
      await rail.waitFor()
      await profile.getByRole('radio', { name: '资料与记忆', exact: true }).click()
      await rail.waitFor({ state: 'hidden' })
      await expect.poll(() => who.getAttribute('aria-expanded')).toBe('true')
      await reachable(button(profile, '身份.md'))
      await themes(page, 'profile', profile)
      await profile.getByRole('radio', { name: '本次依据', exact: true }).click()
      await rail.waitFor()
      await who.click()
      await rail.waitFor({ state: 'hidden' })
      await expect.poll(() => who.getAttribute('aria-expanded')).toBe('false')
      await openEvidence()
      await rail.waitFor()
      await profile.getByRole('radio', { name: '本次依据', exact: true }).focus()
      await page.keyboard.press('Escape')
      await rail.waitFor({ state: 'hidden' })
      await expect.poll(() => who.evaluate(el => el === document.activeElement)).toBe(true)
      await button(page, '请大家一起评审').click()
      await follow.getByRole('button', { name: new RegExp(title, 'u') }).click()
      const excerpt = follow.getByRole('textbox', { name: '要分享的文字' })
      await expect.poll(() => excerpt.inputValue()).toBe(answer)
      await excerpt.fill('@Alex 请讨论历史记录缺失时的返回规则。')
      await button(follow, '选中全部可用成员').click()
      await visibleTerms(button(follow, '发到聊天室'), '全室可见 · 2 位接力 · 含摘录 · @ 不改变回应人')
      await excerpt.fill('测试 ?token=example')
      await follow.getByText(/文字中可能有密钥/u).waitFor()
      expect(await button(follow, '发到聊天室').isDisabled()).toBe(true)
      await excerpt.fill('doc@example.org 与 `@Alex` 是示例')
      await visibleTerms(button(follow, '发到聊天室'), '全室可见 · 2 位接力 · 含摘录')
      await excerpt.fill('请讨论历史记录缺失时的返回规则。')
      const attachment = follow.getByText('带上选中的摘录', { exact: true })
      await visibleTerms(button(follow, '发到聊天室'), '全室可见 · 2 位接力 · 含摘录')
      await attachment.click()
      await visibleTerms(button(follow, '发到聊天室'), '全室可见 · 2 位接力')
      await attachment.click()
      for (const viewport of VISUAL_VIEWPORTS) {
        await page.setViewportSize(viewport)
        await themes(page, 'share', follow)
        await visibleTerms(button(follow, '发到聊天室'), '全室可见 · 2 位接力 · 含摘录')
        await reachable(button(follow, '发到聊天室'), { touchTarget: true })
        expect(await excerpt.inputValue()).toBe('请讨论历史记录缺失时的返回规则。')
      }
      await page.setViewportSize(desktop)
      await button(follow, '发到聊天室').click()
      await page.getByRole('heading', { name: title }).waitFor()
      await expect.poll(async () => (await state()).room.decision?.count, { timeout: 10000 }).toBe(1)
      const person = (await state()).messages[0]
      expect(person.text).toContain('请讨论历史记录缺失时的返回规则。')
      expect(person.text).not.toContain(answer)
      expect(person.text).not.toContain(sessionId)
      expect(person.sessionRefs?.length ?? 0).toBe(0)
      await openRecordOnly(page)
      await follow.getByRole('textbox').fill(decision)
      await button(follow, '只记录决定').click()
      await button(page, '带回项目').click()
      await follow.getByText('选择要继续的会话', { exact: true }).click()
      await page
        .getByText(/跨端恢复阅读位置 · 恢复阅读位置/u)
        .last()
        .click()
      for (const viewport of VISUAL_VIEWPORTS) {
        await page.setViewportSize(viewport)
        expect(await follow.textContent()).not.toContain(sessionId)
        await themes(page, 'return', follow)
        await reachable(button(follow, '加入原会话草稿'), { touchTarget: true })
      }
      await page.setViewportSize(desktop)
      await button(follow, '加入原会话草稿').click()
      await expect.poll(() => promptValue(input)).toContain(decision)
      expect((await owner.json<TaskDetail>('tasks/' + sessionId)).messages.some(m => m.text === decision)).toBe(false)
      await themes(page, 'draft')
      expect((await snap()).items).toHaveLength(1)
      expect((await owner.json<TaskDetail>('tasks/' + direct)).messages.filter(m => m.role === 'user')).toHaveLength(2)
      expect(errors).toEqual([])
    } catch (error) {
      await capture(page, 'last-source').catch(() => {})
      throw error
    }
  } finally {
    await browser.close()
    await host.close()
  }
})

it.each(['direct', 'stale', 'retry', 'search', 'keyboard'] as const)(
  'records a decision and continues only in the explicitly chosen draft (%s)',
  async scenario => {
    const { host, owner, sessionId, other, direct, state, advance, start } = await sourceFixture()
    const browser = await chromium.launch(browserLaunchOptions())
    await mkdir(output, { recursive: true })
    try {
      const context = await browser.newContext({ viewport: desktop, locale: 'zh-CN', timezoneId: 'Asia/Shanghai', reducedMotion: 'reduce' })
      await stillMotion(context)
      const page = await context.newPage()
      const errors: string[] = []
      page.on('pageerror', e => errors.push(e.message))
      if (scenario === 'search') {
        for (const name of ['移动端阅读记录', '附件预览', '深色模式', '滚动动画', '恢复阅读位置']) await start(name)
      }
      await prepare(page, host, owner)
      try {
        await openSession(page, sessionId)
        const input = page.locator('.composer-dock [role="textbox"]:visible').first()
        const previous = '原来的草稿留在这里。'
        await input.click()
        await page.keyboard.insertText(previous)
        await selectRoom(page)
        const dialog = page.locator('.collab-dialog')
        await chooseResponders(page)
        await dialog.getByRole('textbox').fill('返回项目还是上一条会话？请提问。')
        await button(dialog, '选中全部可用成员').click()
        await button(dialog, '发到聊天室').click()
        await expect.poll(async () => (await state()).room.decision?.count, { timeout: 10000 }).toBe(1)
        const origin = await state()
        const postIds: string[] = []
        await page.route('**/link/api/agent-rooms/' + origin.room.id + '/messages', async route => {
          const body = route.request().postDataJSON()
          postIds.push(checkedRequestId(body))
          if (scenario !== 'retry' || postIds.length !== 1) return route.continue()
          await route.fetch()
          return route.abort('failed')
        })
        await openRecordOnly(page)
        await dialog.getByRole('textbox', { name: '你的决定' }).fill(decision)
        const choices = dialog.getByRole('radiogroup', { name: '记录决定后' })
        await choices.getByRole('radio', { name: '留在聊天室', checked: true }).waitFor()
        await button(dialog, '只记录决定').waitFor()
        expect(await choices.getByRole('radio').count()).toBe(3)
        const selected = choices.getByRole('radio', { name: /跨端恢复阅读位置 · 恢复阅读位置/u })
        const search = dialog.getByRole('searchbox', { name: '搜索待办、会话、分支或 Agent' })
        if (scenario === 'search') {
          expect(await selected.count()).toBe(0)
          await page.setViewportSize({ width: 390, height: 844 })
          await search.fill('没有这个会话')
          await dialog.getByText(/没有匹配的会话/u).waitFor()
          await choices.getByRole('radio', { name: '留在聊天室', checked: true }).waitFor()
          await search.fill('跨端 恢复阅读位置')
          await selected.waitFor()
          await expect
            .poll(() =>
              selected.evaluate(option => {
                const box = option.getBoundingClientRect()
                return (
                  option.contains(document.elementFromPoint(box.x + box.width / 2, box.bottom - 5))
                  && box.bottom <= (option.closest('.collab-dialog')?.querySelector('.ui-dialog-footer')?.getBoundingClientRect().top ?? 0)
                )
              }),
            )
            .toBe(true)
          await themes(page, 'decision-search', dialog)
        }
        if (scenario === 'keyboard') {
          await page.setViewportSize({ width: 320, height: 568 })
          await settleShell(page)
          await choices.getByRole('radio', { name: '留在聊天室' }).focus()
          await page.keyboard.press('ArrowDown')
          if (!(await selected.isChecked())) await page.keyboard.press('ArrowDown')
          expect(await selected.isChecked()).toBe(true)
          await changeLanguage(page, 'en')
          await visibleTerms(button(dialog, 'Record and add to draft'), 'Visible to the room · Draft only')
          await noHorizontalOverflow(page, dialog)
          await changeLanguage(page, 'zh-CN')
          expect(await selected.isChecked()).toBe(true)
          expect(await dialog.getByRole('textbox', { name: '你的决定' }).inputValue()).toBe(decision)
          expect(await selected.evaluate(el => document.activeElement === el)).toBe(true)
        } else await selected.click()
        if (scenario === 'search') {
          const draftNotice = dialog.getByText(/追加到原草稿/u)
          await expect
            .poll(() =>
              draftNotice.evaluate(el => {
                const box = el.getBoundingClientRect()
                return el.contains(document.elementFromPoint(box.x + box.width / 2, box.bottom - 2))
              }),
            )
            .toBe(true)
          await search.fill('深色模式')
          await dialog.getByText(/已保留选中的会话/u).waitFor()
          await choices.getByRole('radio', { name: /跨端恢复阅读位置 · 恢复阅读位置/u, checked: true }).waitFor()
          await search.fill('')
          await selected.waitFor()
          await button(dialog, '再显示 4 个会话').click()
          expect(await choices.getByRole('radio').count()).toBe(8)
          expect(postIds).toEqual([])
        }
        const submit = button(dialog, '记录并加入草稿')
        expect(await submit.isEnabled()).toBe(true)
        if (scenario === 'stale') {
          await advance()
          await expect.poll(() => submit.isDisabled()).toBe(true)
          await dialog.getByText(/目标会话已更新/u).waitFor()
          expect(postIds).toEqual([])
          await themes(page, 'decision-stale', dialog)
          await selected.click()
          await expect.poll(() => submit.isEnabled()).toBe(true)
        }
        if (scenario === 'direct') {
          for (const viewport of VISUAL_VIEWPORTS) {
            await page.setViewportSize(viewport)
            await themes(page, 'decision-draft', dialog)
            await reachable(submit, { touchTarget: true })
            await reachable(selected, { touchTarget: true })
            expect(await dialog.textContent()).not.toContain(sessionId)
          }
        }
        const before = await Promise.all([sessionId, other, direct].map(id => owner.json<TaskDetail>('tasks/' + id)))
        if (scenario === 'keyboard') {
          const focused = () => submit.evaluate(el => document.activeElement === el)
          for (let tabs = 0; tabs < 6 && !(await focused()); tabs++) await page.keyboard.press('Tab')
          expect(await focused()).toBe(true)
          await visibleTerms(submit, '全室可见 · 草稿待你发送')
          expect(postIds).toEqual([])
          await page.keyboard.press('Enter')
        } else await submit.click()
        if (scenario === 'retry') {
          await button(dialog, '核对原请求').waitFor()
          expect((await state()).messages.filter(message => message.plan?.mode === 'decision')).toHaveLength(1)
          await button(dialog, '核对原请求').click()
        }
        await dialog.waitFor({ state: 'hidden' })
        await expect.poll(() => promptValue(input)).toContain(decision)
        const text = await promptValue(input)
        expect(text).toContain(previous)
        expect(text.split(decision)).toHaveLength(2)
        expect(text).not.toContain('补充一个边界')
        const settled = await state()
        expect(settled.messages).toHaveLength(origin.messages.length + 1)
        expect(settled.messages.at(-1)).toMatchObject({
          text: decision,
          replyToId: origin.room.decision?.id,
          plan: { mode: 'decision', responders: [] },
        })
        expect(settled.room.decision).toBeUndefined()
        expect(postIds).toHaveLength(scenario === 'retry' ? 2 : 1)
        expect(new Set(postIds).size).toBe(1)
        for (const record of before) {
          const after = await owner.json<TaskDetail>('tasks/' + record.summary.id)
          expect(after.messages).toEqual(record.messages)
        }
        if (scenario === 'direct') await themes(page, 'decision-added')
        expect(errors).toEqual([])
      } catch (error) {
        await capture(page, 'last-decision-' + scenario).catch(() => {})
        throw error
      }
    } finally {
      await browser.close()
      await host.close()
    }
  },
)

it('previews a role, rejects a colliding local name and carries the chosen style into the saved Agent without posting a prompt', async () => {
  const host = await startTestHost({ hostName: '演示 Mac' })
  const browser = await chromium.launch(browserLaunchOptions())
  await mkdir(output, { recursive: true })
  try {
    const owner = await host.enroll({ listener: 'unix' })
    await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: { requestId: randomUUID(), name: 'Luna', harnessId: 'standard', mode: 'agent', skills: [] },
    })
    const context = await browser.newContext({ viewport: desktop, locale: 'zh-CN', timezoneId: 'Asia/Shanghai', reducedMotion: 'reduce' })
    await stillMotion(context)
    const page = await context.newPage()
    await prepare(page, host, owner)
    try {
      await page.getByRole('radio', { name: 'Agent 与聊天室', exact: true }).first().click()
      await button(page, '新建 Agent').filter({ visible: true }).first().click()
      const form = page.getByRole('form', { name: '新建 Agent' })
      const agent = form.getByLabel('名字', { exact: true })
      await agent.fill('luna')
      await form.getByText(/本机已有同名/u).waitFor()
      expect(await button(form, '直接创建').isDisabled()).toBe(true)
      await agent.fill('岚')
      await form.getByLabel('它是谁、做什么', { exact: true }).fill('移动端体验与可用性评审')
      await form.getByLabel('指令', { exact: true }).fill('把每个问题还原为一次操作。')
      await form.getByText('极简干练', { exact: true }).click()
      const trial = button(form, '试用角色')
      await trial.focus()
      await page.keyboard.press('Enter')
      const editor = page.locator('.persona-studio')
      // Trying a role changes how it answers, never what it may use.
      const limits = editor.getByText('设置会影响回答方式。工具、项目和派活权限仍由各自的设置控制。', { exact: true })
      await limits.waitFor()
      await button(editor, '换个问题').click()
      await editor.getByText('这周能把跨设备接力交付吗？', { exact: true }).waitFor()
      await button(editor, '换个问题').click()
      await editor.getByText('评审结束了，可以合并吗？', { exact: true }).waitFor()
      await button(editor, '换个问题').click()
      await button(editor, '测试工程师').click()
      await themes(page, 'role-suggestion', editor)
      expect(await editor.getByLabel('工作边界', { exact: true }).inputValue()).toBe('')
      await button(editor, '填入回复偏好和边界').click()
      expect(await editor.getByLabel('工作边界', { exact: true }).inputValue()).toContain('执行记录')
      await editor.getByText('先提问', { exact: true }).click()
      await editor.getByText(/如果上次读到的消息被删除/u).waitFor()
      await editor.getByText('先列依据', { exact: true }).click()
      await editor.getByLabel('表达偏好').fill('说明验证范围，保留用户原话。')
      const guard = '缺少回归记录时明确说出，不替我验收。'
      await editor.getByLabel('工作边界', { exact: true }).fill(guard)
      for (const viewport of [{ width: 320, height: 568 }, ...VISUAL_VIEWPORTS]) {
        await page.setViewportSize(viewport)
        const pages = editor.getByRole('radiogroup', { name: '试用角色' })
        if (viewport.width < 720) {
          const preview = pages.getByRole('radio', { name: '回答示例' })
          await reachable(preview, { touchTarget: true })
          await themes(page, 'role', editor)
          await preview.click()
          await expect.poll(() => limits.isVisible()).toBe(true)
          expect(await editor.getByLabel('工作边界', { exact: true }).isVisible()).toBe(false)
          const order = editor.getByRole('radiogroup', { name: '先说什么' })
          const question = order.getByRole('radio', { name: '先提问' })
          await reachable(question, { touchTarget: true })
          await question.click()
          await editor.getByText(/如果上次读到的消息被删除/u).waitFor()
          await order.getByRole('radio', { name: '先列依据' }).click()
          await expect
            .poll(() =>
              editor
                .locator('.persona-example-text > p')
                .last()
                .evaluate(example => {
                  const box = example.getBoundingClientRect()
                  return (
                    example.contains(document.elementFromPoint(box.x + box.width / 2, box.top + 2))
                    && example.contains(document.elementFromPoint(box.x + box.width / 2, box.bottom - 2))
                  )
                }),
            )
            .toBe(true)
          await themes(page, 'role-preview', editor)
          await limits.scrollIntoViewIfNeeded()
          await themes(page, 'role-limits', editor)
          await pages.getByRole('radio', { name: '回复偏好' }).click()
          expect(await editor.getByLabel('工作边界', { exact: true }).inputValue()).toBe(guard)
          expect(await editor.getByLabel('表达偏好').inputValue()).toBe('说明验证范围，保留用户原话。')
        } else {
          expect(await pages.count()).toBe(0)
          await limits.waitFor()
          await themes(page, 'role', editor)
        }
        await reachable(button(editor, '应用到表单'), { touchTarget: true })
      }
      await page.setViewportSize(desktop)
      await editor.getByText('查看实际角色指令', { exact: true }).click()
      await editor.locator('blockquote').filter({ hasText: guard }).waitFor()
      const rolePreview = await editor.locator('blockquote').innerText()
      expect(rolePreview).toContain('极简干练')
      expect(rolePreview).toContain('回答顺序')
      expect(rolePreview).toContain('工作方法与指令')
      expect(rolePreview).toContain('先区分已经验证的结果')
      expect(rolePreview).not.toContain('首句直接给结论')
      await themes(page, 'role-instructions', editor)
      await button(editor, '应用到表单').click()
      await form.getByText('先列依据', { exact: true }).waitFor()
      const editRole = button(form, '编辑角色')
      await expect.poll(() => editRole.evaluate(el => el === document.activeElement)).toBe(true)
      await editRole.getByText('先列依据', { exact: true }).click()
      await button(editor, '清空下方偏好').click()
      expect(await editor.getByLabel('工作边界', { exact: true }).inputValue()).toBe('')
      await button(editor, '取消').click()
      await form.getByText('先列依据', { exact: true }).waitFor()
      await expect.poll(() => editRole.evaluate(el => el === document.activeElement)).toBe(true)
      await themes(page, 'create-agent')
      await button(form, '直接创建').click()
      await page.getByRole('textbox', { name: '给岚发消息', exact: true }).waitFor()
      const snapshot = await owner.json<AppSnapshot>('snapshot')
      const created = snapshot.customAgents?.find(a => a.name === '岚')
      expect(created).toBeTruthy()
      expect(created).not.toHaveProperty('persona')
      const detail = await owner.json<{ agent: CustomAgent }>('custom-agents/' + created!.id)
      expect(detail.agent.persona).toMatchObject({
        style: 'concise',
        response: 'evidence',
        voice: '说明验证范围，保留用户原话。',
        boundaries: guard,
      })
      expect(detail.agent.instructions).toBe('把每个问题还原为一次操作。')
      expect(snapshot.tasks.filter(t => t.agent?.customAgentId === created!.id)).toHaveLength(0)
      const opening = page.locator('.agent-opening')
      await opening.getByText('我是 岚。想从哪件事开始？', { exact: true }).waitFor()
      await button(opening, '移动端体验与可用性评审').waitFor()
      await themes(page, 'new-agent')
    } catch (error) {
      await capture(page, 'last-role').catch(() => {})
      throw error
    }
  } finally {
    await browser.close()
    await host.close()
  }
})

async function openProjectItem(page: Page, itemId: string) {
  await button(page, '打开项目 ' + projectName).click()
  const group = page.locator('.pj-group[data-group="done"] .pj-group-label')
  if ((await group.count()) && (await group.getAttribute('aria-expanded')) === 'false') await group.click()
  await page.locator('[data-project-card="' + itemId + '"] .pj-card-main').click()
}

it('pins the inspected session when another member needs approval and opens the exact branch of work', async () => {
  const { host, owner, sessionId, other, item, start } = await sourceFixture()
  const browser = await chromium.launch(browserLaunchOptions())
  await mkdir(output, { recursive: true })
  try {
    const context = await browser.newContext({ viewport: desktop, locale: 'zh-CN', timezoneId: 'Asia/Shanghai', reducedMotion: 'reduce' })
    await stillMotion(context)
    const page = await context.newPage()
    await prepare(page, host, owner)
    await openProjectItem(page, item.id)
    const detail = page.locator('.pj-detail:visible')
    const list = detail.getByRole('group', { name: '会话进展' })
    const row = list.getByRole('button', { pressed: true })
    const before = await row.innerText()
    const onFirst = before.includes(followName)
    const nextId = onFirst ? other : sessionId
    const inspect = list.getByRole('button', { name: new RegExp(onFirst ? reviewName : followName, 'u') })
    const text = detail.locator('.pj-excerpt .message-text')
    const previous = await text.innerText()
    await owner.json('tasks/' + nextId + '/prompt', { method: 'POST', body: { requestId: randomUUID(), prompt: '先确认追加说明' } })
    await expect.poll(() => inspect.innerText()).toContain('审批')
    expect(await row.innerText()).toBe(before)
    expect(await text.innerText()).toBe(previous)
    expect(await detail.locator('[data-approval-id]').count()).toBe(0)
    await themes(page, 'session-compare', detail)
    await inspect.click()
    await detail.locator('[data-approval-id]').first().waitFor()
    expect(await inspect.getAttribute('aria-pressed')).toBe('true')
    await page.setViewportSize({ width: 320, height: 568 })
    await button(page.locator('.pj-phone-tabs'), '任务').click()
    await page.locator('[data-project-card="' + item.id + '"] .pj-card-main').click()
    await detail.locator('[data-approval-id]').first().waitFor()
    await reachable(inspect, { touchTarget: true })
    await themes(page, 'session-compare', detail)
    await list.getByRole('button', { pressed: false }).click()
    await expect.poll(() => text.innerText()).toBe(previous)
    for (const taskName of ['iOS 阅读状态', 'Android 阅读状态', '平板横屏布局']) {
      const id = await start(taskName)
      await owner.json('work/items/' + item.id + '/sessions', { method: 'POST', body: { sessionId: id } })
    }
    const more = detail.getByRole('button', { name: /切换会话/u })
    await reachable(more, { touchTarget: true })
    expect(await text.innerText()).toBe(previous)
    await more.click()
    await page.getByRole('searchbox').filter({ visible: true }).last().fill('平板')
    await page.getByText('平板横屏布局', { exact: true }).filter({ visible: true }).last().click()
    await expect.poll(() => more.innerText()).toContain('平板横屏布局')
    await noHorizontalOverflow(page, detail)
    expect((await owner.json<TaskDetail>('tasks/' + nextId)).summary.status).toBe('waiting-approval')
  } finally {
    await browser.close()
    await host.close()
  }
})

async function openReview(page: Page, itemId: string) {
  await openProjectItem(page, itemId)
  const review = button(page, '查看验收')
  await review.click()
  const dialog = page.locator('.collab-dialog')
  const confirm = button(dialog, '确认完成')
  await dialog.locator('blockquote').first().waitFor()
  const accept = dialog.getByRole('checkbox', { name: '已核对第 1 条结果', exact: true })
  const other = dialog.getByRole('checkbox', { name: '已核对第 2 条结果', exact: true })
  const both = async () => {
    expect(await accept.isChecked()).toBe(false)
    expect(await other.isChecked()).toBe(false)
    await accept.check()
    expect(await confirm.isDisabled()).toBe(true)
    await visibleTerms(confirm, '已核对 1 / 2 条结果')
    await other.check()
    expect(await confirm.isEnabled()).toBe(true)
  }
  expect(await confirm.isDisabled()).toBe(true)
  await accept.waitFor()
  expect(await accept.isChecked()).toBe(false)
  return { review, dialog, confirm, accept, other, both }
}

it('moves from a long review to the next unchecked source without choosing for the user', async () => {
  const { host, owner, item, start } = await sourceFixture()
  const browser = await chromium.launch(browserLaunchOptions())
  await mkdir(output, { recursive: true })
  try {
    const third = await start('补查平板断点')
    await owner.json('work/items/' + item.id + '/sessions', { method: 'POST', body: { sessionId: third } })
    const context = await browser.newContext({ viewport: desktop, locale: 'zh-CN', timezoneId: 'Asia/Shanghai', reducedMotion: 'reduce' })
    await stillMotion(context)
    const page = await context.newPage()
    await prepare(page, host, owner)
    const { dialog, confirm, accept, other } = await openReview(page, item.id)
    await page.setViewportSize({ width: 320, height: 568 })
    const rows = dialog.getByRole('region').filter({ has: page.locator('.collab-result-head') })
    expect(await rows.count()).toBe(3)
    const last = dialog.getByRole('checkbox', { name: '已核对第 3 条结果' })
    await other.check()
    const go = button(dialog, '核对第 1 条')
    await reachable(go, { touchTarget: true })
    await go.click()
    await expect.poll(() => rows.first().evaluate(row => document.activeElement === row)).toBe(true)
    expect(await accept.isChecked()).toBe(false)
    await accept.check()
    await button(dialog, '核对第 3 条').click()
    await expect.poll(() => rows.last().evaluate(row => document.activeElement === row)).toBe(true)
    expect(await confirm.isDisabled()).toBe(true)
    expect(await last.isChecked()).toBe(false)
    await noHorizontalOverflow(page, dialog)
    await themes(page, 'review-next', dialog)
    await last.check()
    expect(await confirm.isEnabled()).toBe(true)
    expect(await dialog.locator('.collab-review-progress').count()).toBe(0)
    await button(dialog, '取消').click()
  } finally {
    await browser.close()
    await host.close()
  }
})

it('keeps the source out of a cross-project question after the user removes the excerpt on a phone', async () => {
  const { host, owner, agent, item, advance } = await sourceFixture()
  const browser = await chromium.launch(browserLaunchOptions())
  await mkdir(output, { recursive: true })
  try {
    const destination = '导航规则讨论'
    const { room } = await owner.json<{ room: AgentRoomDetail }>('agent-rooms', {
      method: 'POST',
      body: { requestId: randomUUID(), title: destination, memberIds: [agent.id] },
    })
    const context = await browser.newContext({
      viewport: desktop,
      locale: 'zh-CN',
      timezoneId: 'Asia/Shanghai',
      reducedMotion: 'reduce',
      hasTouch: true,
    })
    await stillMotion(context)
    const page = await context.newPage()
    await prepare(page, host, owner)
    const currentItem = async () => (await owner.json<AppSnapshot>('snapshot')).items?.find(i => i.id === item.id)
    const before = await currentItem()
    expect(before?.sessionIds).toHaveLength(2)
    const { dialog } = await openReview(page, item.id)
    await button(dialog, '发回聊天室评审').first().click()
    await dialog.getByText(destination, { exact: true }).click()
    await page.setViewportSize({ width: 390, height: 844 })
    const warning = dialog.getByText(/未关联来源项目/u)
    await warning.waitFor()
    const excerpt = dialog.getByRole('textbox', { name: '要分享的文字' })
    expect((await excerpt.inputValue()).length).toBeGreaterThan(0)
    await excerpt.fill('不应进入聊天室的私人记录')
    const send = button(dialog, '发到聊天室')
    await dialog.getByRole('checkbox', { name: /Luna/u }).tap()
    await visibleTerms(send, '全室可见 · 1 位回应 · 含摘录')
    await advance()
    await expect.poll(() => send.isDisabled()).toBe(true)
    await visibleTerms(send, '全室可见 · 1 位回应 · 摘录已失效')
    expect(await excerpt.count()).toBe(0)
    await dialog.getByText(/请返回重新核对，或去掉摘录只发问题/u).waitFor()
    await themes(page, 'expired-excerpt', dialog)
    await dialog.getByText('带上选中的摘录', { exact: true }).tap()
    await warning.waitFor({ state: 'hidden' })
    expect(await excerpt.count()).toBe(0)
    const question = '没有可用历史时，你建议返回哪一页？'
    const field = dialog.getByRole('textbox')
    await field.fill('')
    await field.pressSequentially(question, { delay: 16 })
    await visibleTerms(send, '全室可见 · 1 位回应')
    await reachable(send)
    await themes(page, 'question-only', dialog)
    const path = 'agent-rooms/' + room.room.id
    const [sent] = await Promise.all([
      page.waitForRequest(r => r.method() === 'POST' && r.url().endsWith('/' + path + '/messages')),
      send.tap(),
    ])
    const body: unknown = sent.postDataJSON()
    expect(body).toEqual({
      requestId: checkedRequestId(body),
      text: question,
      plan: { mode: 'single', audience: [agent.id], responders: [agent.id], workspaceId: null, excerptOnly: true },
    })
    await page.getByRole('heading', { name: destination }).waitFor()
    const post = (await owner.json<AgentRoomDetail>(path)).messages[0]
    expect(post.text).toBe(question)
    expect(post.sessionRefs ?? []).toEqual([])
    expect(post.attachments ?? []).toEqual([])
    const after = await currentItem()
    expect(after?.revision).toBe(before?.revision)
    expect(after?.closedAt).toBeUndefined()
  } finally {
    await browser.close()
    await host.close()
  }
})

it('rechecks each project result when it changes, then reconciles a lost completion response with the original receipt', async () => {
  const { host, owner, advance, item, agent, other, workspace } = await sourceFixture()
  const browser = await chromium.launch(browserLaunchOptions())
  await mkdir(output, { recursive: true })
  try {
    const unrelated = await owner.json<{ room: AgentRoomDetail }>('agent-rooms', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        title: '独立的跨项目讨论',
        memberIds: [agent.id],
      },
    })
    const context = await browser.newContext({ viewport: desktop, locale: 'zh-CN', timezoneId: 'Asia/Shanghai', reducedMotion: 'reduce' })
    await stillMotion(context)
    const page = await context.newPage()
    await prepare(page, host, owner)
    try {
      const copiedChecklist = await recordClipboardWrites(page)
      const { review, dialog, confirm, accept, other: secondCheck, both } = await openReview(page, item.id)
      await expect.poll(() => dialog.locator('blockquote').count()).toBe(2)
      expect(await button(dialog, '打开原会话').count()).toBe(2)
      const descriptions = await button(dialog, '打开原会话').evaluateAll(buttons =>
        buttons.map(action => document.getElementById(action.getAttribute('aria-describedby') ?? '')?.textContent),
      )
      for (const sourceName of [followName, reviewName]) expect(descriptions.filter(text => text?.includes(sourceName))).toHaveLength(1)
      await dialog.locator('.collab-requirement').waitFor()
      const checklist = dialog.locator('.pj-review-copy summary')
      expect(await checklist.count()).toBe(0)
      await both()
      await expect.poll(() => confirm.isEnabled()).toBe(true)
      await checklist.click()
      await button(dialog, '复制核对清单').waitFor()
      await context.setOffline(true)
      await dialog.getByText('重新连接后可以继续。', { exact: true }).waitFor()
      expect(await confirm.isDisabled()).toBe(true)
      expect(await dialog.locator('blockquote').count()).toBe(0)
      expect(await checklist.count()).toBe(0)
      await context.setOffline(false)
      await connected(page)
      await accept.waitFor()
      expect(await accept.isChecked()).toBe(false)
      expect(await confirm.isDisabled()).toBe(true)
      await both()
      await button(dialog, '发回聊天室评审').first().click()
      await dialog.getByText('独立的跨项目讨论', { exact: true }).click()
      const warning = dialog.getByText(/未关联来源项目/u)
      await warning.waitFor()
      await themes(page, 'cross-project', dialog)
      await dialog.getByText('带上选中的摘录', { exact: true }).click()
      await warning.waitFor({ state: 'hidden' })
      await button(dialog, '取消').click()
      await dialog.getByText('独立的跨项目讨论', { exact: true }).waitFor()
      await button(dialog, '取消').click()
      await confirm.waitFor()
      expect(await accept.isChecked()).toBe(false)
      await both()
      expect(await confirm.isEnabled()).toBe(true)
      expect((await owner.json<AgentRoomDetail>('agent-rooms/' + unrelated.room.room.id)).messages).toHaveLength(0)
      await advance()
      await dialog.getByText(/任务或会话已有更新/u).waitFor()
      expect(await confirm.isDisabled()).toBe(true)
      expect(await accept.count()).toBe(0)
      await themes(page, 'review-stale', dialog)
      await button(dialog, '取消').click()
      await review.click()
      await dialog.getByText(next, { exact: true }).waitFor()
      const comment = '补一个空历史与记录被删的用例。'
      const feedback = 'tasks/' + other + '/review-notes'
      await owner.json(feedback, {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          root: workspace.folders![0].id,
          path: 'README.md',
          range: { start: 1, end: 1 },
          side: 'new',
          scope: 'turn',
          lines: ['# ' + projectName],
          text: comment,
        },
      })
      await dialog.getByText(/任务或会话已有更新/u).waitFor()
      expect(await confirm.isDisabled()).toBe(true)
      await button(dialog, '取消').click()
      await review.click()
      await dialog.getByText('还有 1 条行级反馈需要你处理').waitFor()
      expect(await confirm.isDisabled()).toBe(true)
      expect(await accept.count()).toBe(0)
      await dialog.getByRole('button', { name: /查看第 [12] 条的阻塞原因/u }).click()
      await expect.poll(() => dialog.locator('.collab-result:focus').textContent()).toContain('还有 1 条行级反馈需要你处理')
      await themes(page, 'review-blocked', dialog)
      await button(dialog, '处理行级反馈').click()
      const changes = page.locator('.pj-git:visible')
      await changes.getByText(comment, { exact: true }).waitFor()
      await page.locator('.attention-toast-content[data-attention-category="ready"]').first().waitFor({ state: 'hidden', timeout: 10000 })
      await themes(page, 'feedback', changes)
      await button(changes, '发给 Agent').click()
      await button(changes, 'Agent 称已修').waitFor()
      await expect.poll(async () => (await owner.json<TaskDetail>('tasks/' + other)).summary.status).toBe('idle')
      await button(changes, 'Agent 称已修').click()
      await button(changes, 'Agent 称已修').waitFor({ state: 'hidden' })
      await button(changes, '标为已复核').click()
      await expect
        .poll(async () => (await owner.json<AppSnapshot>('snapshot')).reviewNotes?.find(r => r.sessionId === other)?.reviewed)
        .toBe(1)
      await button(page.locator('.pj-detail'), '进展').click()
      await review.click()
      await dialog.getByText(/已复核 1 条行级反馈/u).waitFor()
      await dialog.getByText(next, { exact: true }).waitFor()
      expect(await confirm.isDisabled()).toBe(true)
      await visibleTerms(confirm, '已核对 0 / 2 条结果')
      await themes(page, 'review-ready', dialog)
      await both()
      await accept.uncheck()
      expect(await confirm.isDisabled()).toBe(true)
      expect(await secondCheck.isChecked()).toBe(true)
      expect(await checklist.count()).toBe(0)
      await accept.check()
      await checklist.click()
      const preview = dialog.getByRole('region', { name: '核对清单' })
      const text = await preview.innerText()
      expect(text).toContain(reviewName)
      expect(text).toContain(followName)
      for (const hidden of [next, comment, item.id, other]) expect(text).not.toContain(hidden)
      await themes(page, 'checklist', dialog)
      await button(dialog, '复制核对清单').click()
      await expect.poll(copiedChecklist).toEqual([text])
      await page.setViewportSize({ width: 320, height: 568 })
      await reachable(dialog.locator('.pj-review-copy .ui-button'))
      await noHorizontalOverflow(page, preview)
      await themes(page, 'checklist', dialog)
      await checklist.click()
      for (const viewport of VISUAL_VIEWPORTS) {
        await page.setViewportSize(viewport)
        await reachable(accept)
        await reachable(dialog.locator('.collab-review-accept .ui-check-label').first(), { touchTarget: true })
        await reachable(button(dialog, '打开原会话').first(), { touchTarget: true })
        await reachable(secondCheck)
        await visibleTerms(confirm, '只完成待办，不会提交、推送或合并代码')
        await themes(page, 'review', dialog)
        await reachable(confirm, { touchTarget: true })
      }
      await page.setViewportSize(desktop)
      const ids: string[] = []
      const target = 'work/items/' + item.id
      await page.route('**/link/api/' + target + '/review', async route => {
        ids.push(checkedRequestId(route.request().postDataJSON()))
        if (ids.length === 1) {
          const reply = await route.fetch()
          expect(reply.ok()).toBe(true)
          return route.abort('failed')
        }
        return route.continue()
      })
      await confirm.click()
      const retry = button(dialog, '核对原请求')
      await retry.waitFor()
      await page.keyboard.press('Escape')
      await retry.waitFor()
      expect(await dialog.getByText(/任务或会话已有更新/u).count()).toBe(0)
      await themes(page, 'review-receipt', dialog)
      await retry.click()
      await dialog.waitFor({ state: 'hidden' })
      expect(ids).toHaveLength(2)
      expect(ids[0]).toBe(ids[1])
      const result = await owner.json<{ item: { reviewed: { count: number }; closedAt: string } }>(target)
      expect(result.item.reviewed.count).toBe(2)
      expect(result.item.closedAt).toBeTruthy()
      await page.locator('.collab-line').getByText('已验收', { exact: true }).waitFor()
      await themes(page, 'closed')
    } catch (error) {
      await capture(page, 'last-review').catch(() => {})
      throw error
    }
  } finally {
    await browser.close()
    await host.close()
  }
})

it('keeps the draft on touch screens, disallows a mistyped mention and confirms the exact reply before interrupting', async () => {
  const host = await startTestHost({ demo: false, hostName: '演示 Mac' })
  const browser = await chromium.launch(browserLaunchOptions())
  const gate = join(host.root, 'first-reply-ready')
  await mkdir(output, { recursive: true })
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const { state, room } = await fixture(host, owner)
    const context = await browser.newContext({
      viewport: desktop,
      locale: 'zh-CN',
      timezoneId: 'Asia/Shanghai',
      hasTouch: true,
      isMobile: true,
      reducedMotion: 'reduce',
    })
    await stillMotion(context)
    const page = await context.newPage()
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await prepare(page, host, owner)
    try {
      await selectRoom(page)
      await page.setViewportSize({ width: 320, height: 640 })
      const input = page.locator('.agent-room-input-wrap [role="textbox"]')
      const write = async (text: string) => {
        await input.tap()
        await page.keyboard.press('ControlOrMeta+a')
        await page.keyboard.insertText(text)
        await expect.poll(() => promptValue(input)).toBe(text)
      }
      const typo = '@Alxe 看一下切换后空历史的情况'
      const heading = page.locator('.agent-room-header .agent-room-title-btn')
      await heading.waitFor()
      expect(await heading.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
      expect(
        await page.locator('.agent-room-header').evaluate(el => {
          const identity = el.querySelector('.agent-room-identity-text')!.getBoundingClientRect()
          const actions = el.querySelector('.agent-room-header-right')!.getBoundingClientRect()
          return (
            identity.right <= actions.left
            && Array.from(el.querySelectorAll('.agent-room-header-right > button')).every(b => b.getBoundingClientRect().height >= 44)
          )
        }),
      ).toBe(true)
      await write(typo)
      await page.getByText(/找不到 @Alxe/u).waitFor()
      await page.keyboard.press('Enter')
      expect((await state()).messages).toHaveLength(0)
      await themes(page, 'mention-error')
      await write('@Alex 保留这段说明')
      await button(page, '选择回应人').tap()
      const dialog = page.locator('.collab-dialog')
      await expect.poll(() => dialog.getByRole('textbox').inputValue()).toBe('@Alex 保留这段说明')
      await changeLanguage(page, 'en')
      await button(dialog, 'Select all available members').tap()
      await dialog.getByRole('radio', { name: 'Parallel', exact: true }).tap()
      const send = button(dialog, 'Send to room')
      await reachable(send)
      expect(await send.isEnabled()).toBe(true)
      await visibleTerms(send, 'Visible to the room · 2 responders · @names are text only')
      await alignedResponders(dialog)
      await themes(page, 'parallel-en', dialog)
      await button(dialog, 'Cancel').tap()
      await changeLanguage(page, 'zh-CN')
      await expect.poll(() => promptValue(input)).toBe('@Alex 保留这段说明')
      await page.setViewportSize({ width: 390, height: 844 })
      await writeFile(
        join(host.root, 'implement-answers.json'),
        JSON.stringify([{ text: '这次仅记录现状。', until: gate }, '新问题已收到。']),
      )
      await button(page, '发送').tap()
      const active = async () => (await state()).messages.find(m => m.author.kind === 'agent' && m.status === 'running')
      await expect.poll(async () => !!(await active()), { timeout: 10000 }).toBe(true)
      const running = (await active())!
      const path = 'agent-rooms/' + room.room.id + '/messages'
      const stale = await owner.request(path, {
        method: 'POST',
        body: { requestId: randomUUID(), text: '@Alex 检查', interruptMessageIds: [] },
      })
      expect(stale.status).toBe(409)
      expect((await active())?.id).toBe(running.id)
      const question = '@Alex 优先看无历史的情况'
      await write(question)
      const open = button(page.locator('.agent-room-composer'), '打断并发送')
      await open.tap()
      const confirm = page.getByRole('dialog', { name: '打断当前回应？' })
      await confirm.waitFor()
      const stop = button(confirm, '打断并发送')
      await reachable(stop)
      await themes(page, 'interrupt', confirm)
      await button(confirm, '继续等待').tap()
      expect((await active())?.id).toBe(running.id)
      await expect.poll(() => promptValue(input)).toBe(question)
      await open.tap()
      await confirm.waitFor()
      await writeFile(gate, 'ok')
      await expect.poll(() => stop.isDisabled(), { timeout: 10000 }).toBe(true)
      await button(confirm, '继续等待').tap()
      expect((await state()).messages.filter(m => m.author.kind === 'person')).toHaveLength(1)
      await button(page, '发送').tap()
      await expect.poll(async () => (await state()).messages.at(-1)?.text, { timeout: 10000 }).toBe('新问题已收到。')
      expect((await state()).messages.filter(m => m.author.kind === 'person').map(m => m.text)).toEqual(['@Alex 保留这段说明', question])
      expect(errors).toEqual([])
    } catch (error) {
      await capture(page, 'last-touch').catch(() => {})
      throw error
    }
  } finally {
    await writeFile(gate, 'ok').catch(() => {})
    await browser.close()
    await host.close()
  }
})

it('requires a named recipient on a collision and retries only that recipient after a missing response', async () => {
  const host = await startTestHost({ demo: false, hostName: '演示 Mac' })
  const browser = await chromium.launch(browserLaunchOptions())
  await mkdir(output, { recursive: true })
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const { state, room, alex, joe } = await fixture(host, owner)
    const namesake = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: { requestId: randomUUID(), name: alex.name, description: '整理设计资料', harnessId: 'verify', mode: 'agent', skills: [] },
    })
    const context = await browser.newContext({ viewport: desktop, locale: 'zh-CN', timezoneId: 'Asia/Shanghai', reducedMotion: 'reduce' })
    await stillMotion(context)
    const page = await context.newPage()
    await prepare(page, host, owner)
    await selectRoom(page)
    const input = page.locator('.agent-room-input-wrap [role="textbox"]')
    const sent: unknown[] = []
    await page.route('**/link/api/agent-rooms/' + room.room.id + '/messages', async route => {
      sent.push(route.request().postDataJSON())
      if (sent.length === 1) return route.abort('failed')
      return route.continue()
    })
    await input.click()
    await page.keyboard.insertText('@Alex 核对空状态')
    await page.getByText(/有多位 @Alex/u).waitFor()
    expect(await button(page, '发送').isDisabled()).toBe(true)
    await page.keyboard.press('Enter')
    expect(sent).toHaveLength(0)
    expect((await state()).messages).toHaveLength(0)
    await themes(page, 'mention-ambiguous')
    await input.click()
    await page.keyboard.press('ControlOrMeta+a')
    await page.keyboard.insertText('@Al')
    const recipient = page.getByRole('option', { name: /负责实现与回归/u })
    await recipient.waitFor()
    await page.getByRole('option', { name: /整理设计资料/u }).waitFor()
    expect(await page.locator('.collab-address').count()).toBe(0)
    await themes(page, 'mention-pick')
    await recipient.click()
    await page.keyboard.insertText(' 核对空状态')
    await page
      .locator('.agent-room-responder-line')
      .filter({ hasText: /负责实现与回归/u })
      .waitFor()
    await button(page, '发送').click()
    const retry = button(page, '重试同一次提交')
    await retry.waitFor()
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ targetAgentId: alex.id, requestId: expect.any(String) })
    // A later namesake cannot change the recipient or the body of the held request.
    await owner.json('custom-agents/' + namesake.id, {
      method: 'PATCH',
      body: { baseRevision: namesake.revision, requestId: randomUUID(), name: '资料员' },
    })
    await page.locator('aside').getByText('资料员', { exact: true }).first().waitFor()
    await retry.click()
    await expect
      .poll(async () => (await state()).messages.find(m => m.author.kind === 'agent' && m.status === 'completed')?.author, {
        timeout: 10000,
      })
      .toMatchObject({ agentId: alex.id })
    expect(sent).toHaveLength(2)
    expect(sent[1]).toEqual(sent[0])
    const record = await state()
    expect(record.room.memberIds).toEqual([alex.id, joe.id])
    expect(record.messages.filter(m => m.author.kind === 'person')).toHaveLength(1)
  } finally {
    await browser.close()
    await host.close()
  }
})

it('dismisses a question without posting, recovers its receipt and keeps older questions quiet until a new one arrives', async () => {
  const host = await startTestHost({ demo: false, hostName: '演示 Mac' })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    await mkdir(output, { recursive: true })
    const owner = await host.enroll({ listener: 'unix' })
    const { state, room } = await fixture(host, owner)
    const firstQuestion = '@你 没有历史时直接回到项目吗？'
    const secondQuestion = '@你 要保留原来的筛选条件吗？'
    const newQuestion = '@你 需要记住上次的阅读位置吗？'
    await writeFile(join(host.root, 'verify-answers.json'), JSON.stringify([firstQuestion, secondQuestion, newQuestion]))
    const context = await browser.newContext({ viewport: desktop, locale: 'zh-CN', timezoneId: 'Asia/Shanghai', reducedMotion: 'reduce' })
    await stillMotion(context)
    const page = await context.newPage()
    await prepare(page, host, owner)
    const panel = page.locator('.collab-round')
    const input = page.locator('.agent-room-input-wrap [role="textbox"]')
    const strip = page.locator('.collab-decision-strip')
    const ignore = button(strip, '忽略此问题')
    const inbox = button(page, '需要你')
    const badge = inbox.getByText('1', { exact: true })
    const history = button(panel, '已忽略的问题')
    const restore = button(panel, '恢复提醒')
    const ask = async (topic: string, question: string) => {
      await input.click()
      await page.keyboard.press('ControlOrMeta+a')
      await page.keyboard.insertText('@小乔 ' + topic)
      await button(page, '发送').click()
      await expect.poll(async () => (await state()).messages.at(-1), { timeout: 10000 }).toMatchObject({ text: question, asksPerson: true })
      await page
        .locator('.agent-room-timeline')
        .getByText(question.replace(/^@你 /u, ''))
        .first()
        .waitFor()
      await ignore.waitFor()
    }
    try {
      await selectRoom(page)
      await ask('核对空历史的返回规则', firstQuestion)
      const original = await state()
      const id = original.room.decision!.id
      await badge.waitFor()
      await input.click()
      await page.keyboard.insertText(note)
      await ignore.press('Enter')
      await page.getByText('已忽略此问题', { exact: true }).waitFor()
      await ignore.waitFor({ state: 'hidden' })
      await badge.waitFor({ state: 'hidden' })
      expect(await promptValue(input)).toBe(note)
      expect((await state()).ignoredQuestionIds).toEqual([id])
      const undo = button(page, '撤销')
      await expect.poll(() => undo.evaluate(el => el === document.activeElement)).toBe(true)
      await undo.press('Enter')
      await ignore.waitFor()
      await badge.waitFor()
      expect((await state()).room.decision?.id).toBe(id)
      await expect.poll(() => button(strip, '查看原问题').evaluate(el => el === document.activeElement)).toBe(true)

      // Drop only the committed write's response. Reloading must check the original receipt without replaying the mutation.
      const writes: string[] = []
      const path = '**/link/api/agent-rooms/' + room.room.id + '/control'
      await page.route(path, async route => {
        const body: unknown = route.request().postDataJSON()
        expect(body).toMatchObject({ action: 'ignore-question', messageId: id })
        writes.push(checkedRequestId(body))
        expect((await route.fetch()).ok()).toBe(true)
        return route.abort('failed')
      })
      await ignore.click()
      const check = button(page, '核对上次操作')
      await check.waitFor()
      await page.reload()
      await connected(page)
      await check.click()
      await check.waitFor({ state: 'hidden' })
      expect(writes).toHaveLength(1)
      await page.unroute(path)
      const ignored = await state()
      expect(ignored.room.decision).toBeUndefined()
      expect(ignored.ignoredQuestionIds).toEqual([id])
      expect(ignored.messages).toEqual(original.messages)
      await inbox.click()
      await page.getByText('暂时没有需要你的事项', { exact: true }).waitFor()
      await button(page, '返回工作台').click()
      await selectRoom(page)
      await input.waitFor()
      expect(await ignore.count()).toBe(0)
      await button(page, '本轮协作').first().click()
      await history.click()
      await restore.click()
      await panel.locator('.collab-question').filter({ hasText: firstQuestion }).waitFor()
      expect((await state()).messages).toEqual(original.messages)
      await button(page, '本轮协作').first().click()
      await panel.waitFor({ state: 'hidden' })

      await page.locator('.toast').filter({ hasText: '已找到原请求的回执' }).waitFor({ state: 'hidden' })
      await ask('核对筛选条件', secondQuestion)
      const both = await state()
      expect(both.room.decision?.count).toBe(2)
      // Needs You counts the room once. Its row reports the two outstanding questions.
      await badge.waitFor()
      await inbox.click()
      await page.locator('.inbox-list').getByText('成员需要你确认 · 2', { exact: true }).waitFor()
      expect(await page.locator('.inbox-list > button').count()).toBe(1)
      await button(page, '返回工作台').click()
      await selectRoom(page)
      await ignore.waitFor()
      // Keyboard activation must not leave the same close button targeting the next question.
      await button(page, '本轮协作').first().click()
      await button(panel, '忽略此问题').press('Enter')
      await expect.poll(() => button(panel, '撤销').evaluate(el => el === document.activeElement)).toBe(true)
      await page.keyboard.press('Enter')
      await panel.locator('.collab-question').filter({ hasText: secondQuestion }).waitFor()
      await button(page, '本轮协作').first().click()
      await panel.waitFor({ state: 'hidden' })
      await ignore.click()
      const compact = button(page, '还有 1 个问题需要你决定')
      await compact.waitFor()
      await badge.waitFor()
      expect(await ignore.count()).toBe(0)
      const remaining = await state()
      expect(remaining.room.decision).toMatchObject({ id, count: 1 })
      expect(remaining.ignoredQuestionIds).toEqual([both.room.decision!.id])
      expect(remaining.messages).toEqual(both.messages)
      for (const port of VISUAL_VIEWPORTS) {
        await page.setViewportSize(port)
        await settleShell(page)
        await reachable(compact, { touchTarget: true })
        await themes(page, 'questions-compact')
        await compact.press('Enter')
        await panel.locator('.collab-question').filter({ hasText: firstQuestion }).waitFor()
        await expect.poll(() => panel.evaluate(el => el.contains(document.activeElement))).toBe(true)
        await reachable(history, { touchTarget: true })
        await history.click()
        await reachable(restore, { touchTarget: true })
        await themes(page, 'questions-ignored', panel)
        await page.keyboard.press('Escape')
        await panel.waitFor({ state: 'hidden' })
        await expect.poll(() => compact.evaluate(el => el === document.activeElement)).toBe(true)
      }
      await ask('核对阅读位置', newQuestion)
      await openRecordOnly(page, strip)
      const dialog = page.locator('.collab-dialog')
      await dialog.locator('blockquote').filter({ hasText: newQuestion }).waitFor()
      await button(dialog, '取消').click()
      expect((await state()).room.decision?.count).toBe(2)
      await button(page, '已忽略的问题，更多操作').click()
      await page.getByRole('menuitem', { name: '恢复提醒' }).click()
      await openRecordOnly(page, strip)
      await dialog.locator('blockquote').filter({ hasText: secondQuestion }).waitFor()
      expect((await state()).room.decision?.count).toBe(3)
      await button(dialog, '取消').click()
      await inbox.click()
      await page.locator('.inbox-list').getByText('成员需要你确认 · 3', { exact: true }).waitFor()
      await button(page, '回到聊天室回复').click()
      await focusedReply(page)
      expect(await page.locator('.agent-room-reply-bar').innerText()).toContain('需要记住上次的阅读位置吗？')
      await button(page, '取消引用').click()
      await page.setViewportSize({ width: 320, height: 680 })
      await changeLanguage(page, 'en')
      await settleShell(page)
      await reachable(button(strip, 'Ignore this question'), { touchTarget: true })
      await reachable(button(strip, 'Reply'), { touchTarget: true })
      await themes(page, 'question-en', strip)
    } catch (error) {
      await capture(page, 'last-ignored-question').catch(() => {})
      throw error
    }
  } finally {
    await browser.close()
    await host.close()
  }
})

it('keeps the same history page and reading position when dismissing a question in a long room', async () => {
  const roomId = 'rm_' + 'a'.repeat(22)
  const at = '2026-12-25T08:00:00.000Z'
  const messages = Array.from({ length: 160 }, (_, i) => ({
    id: 'rmsg_' + String(i).padStart(16, '0'),
    at,
    author: i % 2 ? { kind: 'agent', agentId: 'general', harnessId: 'standard', sessionId: '' } : { kind: 'person', deviceId: 'test' },
    ...(i % 2 ? { status: 'completed' } : {}),
    ...(i === 159 ? { asksPerson: true, mentionsUser: true } : {}),
    text: i === 159 ? '@你 要保留上一次的筛选条件吗？' : '核对讨论记录 ' + i,
  }))
  const host = await startTestHost({
    async seed({ dataDir }) {
      const dir = join(dataDir, 'agents', 'rooms')
      await mkdir(dir, { recursive: true, mode: 0o700 })
      const record = {
        version: 1,
        id: roomId,
        title,
        members: [{ agentId: 'general', addedAt: at }],
        autoRelay: true,
        relayLimit: 4,
        consecutiveBotTurns: 0,
        revision: 1,
        receipts: [],
        createdAt: at,
        updatedAt: at,
        messages,
      }
      await writeFile(join(dir, roomId + '.json'), JSON.stringify(record), { mode: 0o600 })
    },
  })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const page = await browser.newPage({ viewport: desktop, locale: 'zh-CN', reducedMotion: 'reduce' })
    await prepare(page, host, owner)
    await selectRoom(page)
    const timeline = page.locator('.agent-room-timeline')
    const ignore = button(page.locator('.collab-decision-strip'), '忽略此问题')
    await ignore.waitFor()
    await timeline.hover()
    await page.mouse.wheel(0, -1300)
    await page.locator('.agent-room-timeline-shell > .jump-latest').waitFor()
    const position = () =>
      timeline.evaluate(el => {
        const rows = el.querySelectorAll('[data-room-message-id]')
        const top = el.getBoundingClientRect().top
        const row = [...rows].find(item => item.getBoundingClientRect().bottom > top + 1)
        return {
          count: rows.length,
          id: row?.getAttribute('data-room-message-id'),
          offset: row && Math.round(row.getBoundingClientRect().top - top),
        }
      })
    const before = await position()
    expect(before.id).toBeTruthy()
    const result = page.waitForResponse(r => r.url().endsWith('/' + roomId + '/control'))
    await ignore.click()
    expect(await (await result).json()).toMatchObject({ delta: true, messages: [] })
    await ignore.waitFor({ state: 'hidden' })
    await settleShell(page)
    expect(await position()).toEqual(before)
    await reachable(button(page, '撤销'))
  } finally {
    await browser.close()
    await host.close()
  }
})

it('keeps two parallel questions distinct, rejects a mismatched receipt and rechecks membership before sharing', async () => {
  const host = await startTestHost({ demo: false, hostName: '演示 Mac' })
  const browser = await chromium.launch(browserLaunchOptions())
  await mkdir(output, { recursive: true })
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const { state, room } = await fixture(host, owner)
    const second = '@你 保留原来的筛选条件吗？'
    await writeFile(join(host.root, 'implement-answers.json'), JSON.stringify([second]))
    const context = await browser.newContext({ viewport: desktop, locale: 'zh-CN', timezoneId: 'Asia/Shanghai', reducedMotion: 'reduce' })
    await stillMotion(context)
    const page = await context.newPage()
    await prepare(page, host, owner)
    try {
      await selectRoom(page)
      const dialog = page.locator('.collab-dialog')
      const panel = page.locator('.collab-round')
      await chooseResponders(page)
      await dialog.getByRole('radio', { name: '同时回应', exact: true }).click()
      await dialog.getByRole('textbox').fill('请各自提出一个需要决定的问题。')
      await button(dialog, '选中全部可用成员').click()
      await button(dialog, '发到聊天室').click()
      const cycle = button(panel, '下一条问题')
      await cycle.waitFor({ timeout: 15000 })
      const before = await state()
      expect(before.messages[0]?.plan?.mode).toBe('parallel')
      expect(before.room.decision?.count).toBe(2)
      const options = before.messages.filter(m => m.asksPerson)
      expect(options).toHaveLength(2)
      const earlier = options.find(m => m.id !== before.room.decision?.id)!
      expect(before.room.decision?.earlier).toMatchObject([{ id: earlier.id, preview: earlier.text }])
      await cycle.click()
      await expect.poll(() => panel.locator('.collab-question').textContent()).toContain(earlier.text)
      await themes(page, 'two-questions', panel)
      await button(page, '本轮协作').first().click()
      await panel.waitFor({ state: 'hidden' })
      await button(page.locator('.collab-decision-strip'), '回复').click()
      await focusedReply(page)
      expect(await page.locator('.agent-room-reply-bar').innerText()).toContain(earlier.text.replace(/^@你 /u, ''))
      await button(page, '取消引用').click()
      await button(page, '本轮协作').first().click()
      await panel.waitFor()
      await openRecordOnly(page, panel)
      await dialog.locator('blockquote').filter({ hasText: earlier.text }).waitFor()
      const parked = '只用于第二个问题的答复'
      const message = dialog.getByRole('textbox')
      await message.fill(parked)
      // Closing keeps what was written; there is no button to press first.
      await button(dialog, '取消').click()
      await dialog.waitFor({ state: 'hidden' })
      expect((await state()).messages).toEqual(before.messages)
      await cycle.click()
      await openRecordOnly(page, panel)
      await expect.poll(() => message.inputValue()).toBe('')
      await button(dialog, '取消').click()
      await cycle.click()
      await button(panel, '先追问').click()
      const ask = await focusedReply(page)
      await expect.poll(() => promptValue(ask)).toBe('')
      await button(page, '取消引用').click()
      await button(page, '本轮协作').first().click()
      await openRecordOnly(page, panel, '继续写决定')
      await expect.poll(() => message.inputValue()).toBe(parked)
      await themes(page, 'resume-decision', dialog)
      await message.fill('')
      await page.setViewportSize({ width: 390, height: 844 })
      await reachable(button(dialog, '取消'))
      await button(dialog, '取消').click()
      await expect.poll(() => panel.locator('.collab-question').textContent()).toContain(earlier.text)
      await themes(page, 'two-questions', panel)
      await openRecordOnly(page, panel)
      await dialog.locator('blockquote').filter({ hasText: earlier.text }).waitFor()
      await page.setViewportSize(desktop)
      await dialog.getByRole('textbox').fill(earlier.text === second ? '保留筛选条件。' : decision)
      const path = 'agent-rooms/' + room.room.id
      const keys: string[] = []
      await page.route('**/link/api/' + path + '/messages', async route => {
        const body: unknown = route.request().postDataJSON()
        if (!body || typeof body !== 'object' || !('requestId' in body)) return route.continue()
        keys.push(String(body.requestId))
        if (keys.length !== 1) return route.continue()
        const response = await route.fetch()
        const saved = await response.json()
        return route.fulfill({ response, json: { ...saved, message: { ...saved.message, replyToId: 'wrong' } } })
      })
      await button(dialog, '只记录决定').click()
      await button(dialog, '核对原请求').waitFor()
      await themes(page, 'verify-decision')
      await button(dialog, '核对原请求').click()
      await dialog.waitFor({ state: 'hidden' })
      expect(keys).toHaveLength(2)
      expect(keys[0]).toBe(keys[1])
      const after = await state()
      expect(after.messages.filter(m => m.plan?.mode === 'decision')).toHaveLength(1)
      expect(after.messages.at(-1)?.replyToId).toBe(earlier.id)
      expect(after.room.decision).toMatchObject({ count: 1, id: before.room.decision!.id })
      expect(after.room.decision?.earlier).toBeUndefined()
      await expect.poll(() => cycle.count()).toBe(0)
      await openRecordOnly(page, panel)
      await dialog.getByRole('textbox').fill('仅给原来的两位成员。')
      const observer = await owner.json<CustomAgent>('custom-agents', {
        method: 'POST',
        body: { requestId: randomUUID(), name: '后来加入', harnessId: 'verify', mode: 'agent', skills: [] },
      })
      await owner.json(path, {
        method: 'PATCH',
        body: { requestId: randomUUID(), baseRevision: (await state()).room.revision, addMemberId: observer.id },
      })
      await dialog.getByText(/成员已变化/u).waitFor()
      expect(await button(dialog, '只记录决定').isDisabled()).toBe(true)
      await themes(page, 'audience-changed', dialog)
      await button(dialog, '取消').click()
      expect((await state()).room.decision?.count).toBe(1)
    } catch (error) {
      await capture(page, 'last-two-questions').catch(() => {})
      throw error
    }
  } finally {
    await browser.close()
    await host.close()
  }
})

it('recovers a lost follow on a touch WebKit phone, stops without sending, and clears private source data on revocation', async () => {
  const { host, owner, agent, direct, sessionId, advance } = await sourceFixture()
  let browser: Awaited<ReturnType<typeof webkit.launch>> | undefined
  try {
    browser = await webkit.launch({ headless: true })
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 1,
      locale: 'zh-CN',
      timezoneId: 'Asia/Shanghai',
      isMobile: true,
      hasTouch: true,
      reducedMotion: 'reduce',
    })
    await stillMotion(context)
    await mkdir(output, { recursive: true })
    const page = await context.newPage()
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await prepare(page, host, owner)
    const device = host.host.security.devices.list().find(d => d.name === 'Collaboration screen')!.id
    const view = () => readSnapshot(page)
    try {
      for (const viewport of [
        { width: 320, height: 740 },
        { width: 390, height: 844 },
      ]) {
        await page.setViewportSize(viewport)
        await checkPhoneTabs(page, 3)
        await themes(page, 'webkit-navigation', page.locator('.phone-tabs'))
      }
      await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: 'Agent 与聊天室', exact: true }).tap()
      await page
        .getByRole('list', { name: '我的 Agent', exact: true })
        .locator('[data-agent-id="' + agent.id + '"]')
        .tap()
      const evidence = page.locator('.collab-evidence')
      const detail = evidence.locator('.collab-evidence-detail')
      const choose = async () => {
        await button(page, '会话依据').tap()
        await evidence.locator('[data-project-session-link="' + sessionId + '"]').tap()
        await detail.waitFor()
      }
      await choose()
      await detail.getByText(first, { exact: true }).waitFor()
      await button(evidence, '返回列表').tap()
      await detail.waitFor({ state: 'hidden' })
      await evidence.locator('[data-project-session-link="' + sessionId + '"]').tap()
      await detail.getByText(first, { exact: true }).waitFor()
      await button(detail, '让 Agent 跟进').tap()
      const dialog = page.locator('.collab-dialog')
      await dialog.getByRole('radio', { name: '手动停止', exact: true }).tap()
      await visibleTerms(button(dialog, '开始跟进'), '1 条会话 · 新结果 · 至手动停止')
      const ids: string[] = []
      await page.route('**/link/api/agent-context/follows', async route => {
        const body: unknown = route.request().postDataJSON()
        if (!body || typeof body !== 'object' || !('op' in body) || body.op !== 'start' || !('requestId' in body)) return route.continue()
        ids.push(String(body.requestId))
        if (ids.length !== 1) return route.continue()
        const response = await route.fetch()
        expect(response.ok()).toBe(true)
        return route.abort('failed')
      })
      await button(dialog, '开始跟进').tap()
      const retry = button(dialog, '核对原请求')
      await retry.waitFor()
      const unknown = dialog.getByText(/结果未知。操作可能已完成/u)
      await unknown.waitFor()
      expect(await unknown.evaluate(el => el.getBoundingClientRect().bottom <= window.innerHeight)).toBe(true)
      expect(await button(dialog, '关闭').count()).toBe(0)
      await themes(page, 'webkit-retry', dialog)
      await button(dialog, '放弃核对').tap()
      const cancelCheck = page.getByRole('dialog', { name: '清除本机核对记录？', exact: true })
      await cancelCheck.getByText(/也不会撤销已送达的操作/u).waitFor()
      await themes(page, 'webkit-keep', cancelCheck)
      await button(cancelCheck, '取消').tap()
      await cancelCheck.waitFor({ state: 'hidden' })
      expect(ids).toHaveLength(1)
      await retry.tap()
      await dialog.waitFor({ state: 'hidden' })
      expect(ids).toHaveLength(2)
      expect(ids[1]).toBe(ids[0])
      await expect.poll(async () => (await view()).sessionFollows?.map(f => f.sessionIds)).toEqual([[sessionId]])
      expect((await owner.json<AppSnapshot>('snapshot')).sessionFollows).toBeUndefined()
      await advance()
      const update = page.locator('.collab-updated')
      await update.waitFor({ timeout: 10000 })
      await update.tap()
      await detail.getByText(next, { exact: true }).waitFor()
      await button(detail, '停止跟进').tap()
      await dialog.getByText(/原会话会继续运行/u).waitFor()
      await themes(page, 'webkit-stop', dialog)
      await button(dialog, '取消').tap()
      await button(detail, '停止跟进').tap()
      await button(dialog, '停止跟进').tap()
      await dialog.waitFor({ state: 'hidden' })
      await expect.poll(async () => (await view()).sessionFollows).toBeUndefined()
      await update.waitFor({ state: 'hidden' })
      expect((await owner.json<TaskDetail>('tasks/' + direct)).messages.filter(m => m.role === 'user')).toHaveLength(1)
      expect((await owner.json<TaskDetail>('tasks/' + sessionId)).summary.runOutcome).toBe('completed')
      await choose()
      await detail.getByText(next, { exact: true }).waitFor()
      expect((await owner.request('devices/' + device, { method: 'PATCH', body: { dataScope: 'files' } })).ok).toBe(true)
      await evidence.waitFor({ state: 'detached', timeout: 10000 })
      expect(await page.getByText(next, { exact: true }).count()).toBe(0)
      expect(await button(page, '会话依据').count()).toBe(0)
      expect(errors).toEqual([])
    } catch (error) {
      await capture(page, 'last-webkit').catch(() => {})
      throw error
    }
  } finally {
    await browser?.close()
    await host.close()
  }
})

it.each(['verify', 'clear'])(
  'checks the original room receipt after reload, without storing the discussion or posting it again (%s)',
  async outcome => {
    const host = await startTestHost({ demo: false, hostName: '演示 Mac' })
    const browser = await chromium.launch(browserLaunchOptions())
    try {
      await mkdir(output, { recursive: true })
      const owner = await host.enroll({ listener: 'unix' })
      const { room, state } = await fixture(host, owner)
      const context = await browser.newContext({ viewport: desktop, locale: 'zh-CN', timezoneId: 'Asia/Shanghai', reducedMotion: 'reduce' })
      await stillMotion(context)
      const page = await context.newPage()
      const errors: string[] = []
      page.on('pageerror', e => errors.push(e.message))
      await prepare(page, host, owner)
      const original = '请分别核对这条仅在室内可见的回退规则。'
      const writes: string[] = [],
        reads: string[] = []
      const marker = () =>
        page.evaluate(() => {
          const key = Object.keys(sessionStorage).find(k => k.includes(':collaboration:'))
          return key ? sessionStorage.getItem(key) : null
        })
      await page.route('**/link/api/agent-rooms/' + room.room.id + '/messages', async route => {
        if (route.request().method() !== 'POST') return route.continue()
        writes.push(checkedRequestId(route.request().postDataJSON()))
        const response = await route.fetch()
        expect(response.ok()).toBe(true)
        return route.abort('failed')
      })
      try {
        await selectRoom(page)
        await chooseResponders(page)
        const form = page.locator('.collab-dialog')
        await form.getByRole('radio', { name: '同时回应', exact: true }).click()
        await form.getByRole('textbox').fill(original)
        await button(form, '选中全部可用成员').click()
        await button(form, '发到聊天室').click()
        await button(form, '核对原请求').waitFor()
        expect(writes).toHaveLength(1)
        const record = { kind: 'post', mode: 'parallel', roomId: room.room.id, requestId: writes[0] }
        expect(JSON.parse((await marker())!)).toEqual(record)
        await page.route('**/link/api/agent-context/receipt', async route => {
          const body: unknown = route.request().postDataJSON()
          const id = checkedRequestId(body)
          expect(body).toEqual(record)
          reads.push(id)
          if (reads.length === 1) return route.fulfill({ json: { kind: 'post', requestId: randomUUID(), recorded: true } })
          if (reads.length === 2) return route.fulfill({ json: { kind: 'post', requestId: id, recorded: false } })
          return route.continue()
        })
        await page.reload()
        await connected(page)
        const recovery = page.getByRole('dialog', { name: '上次操作还没有确认' })
        await recovery.waitFor()
        expect(await recovery.textContent()).not.toContain(original)
        expect(await button(recovery, '关闭').count()).toBe(0)
        expect(reads).toHaveLength(0)
        const retry = button(recovery, '核对上次操作')
        await retry.click()
        await recovery.getByText(/暂时无法核对/u).waitFor()
        await retry.click()
        await recovery.getByText(/还没有查到回执/u).waitFor()
        expect(JSON.parse((await marker())!)).toEqual(record)
        if (outcome === 'clear') {
          const clear = button(recovery, '放弃核对')
          await clear.click()
          const ask = page.getByRole('dialog', { name: '清除本机核对记录？', exact: true })
          await ask.getByText(/也不会撤销已送达的操作/u).waitFor()
          expect(await ask.textContent()).not.toContain(original)
          await page.keyboard.press('Escape')
          await ask.waitFor({ state: 'hidden' })
          expect(JSON.parse((await marker())!)).toEqual(record)
          await clear.click()
          await button(ask, '清除记录').click()
          await recovery.waitFor({ state: 'hidden' })
          expect(await marker()).toBeNull()
          expect(reads).toHaveLength(2)
          expect(writes).toHaveLength(1)
          expect((await state()).messages.filter(m => m.author.kind === 'person').map(m => m.text)).toEqual([original])
          expect(errors).toEqual([])
          return
        }
        for (const port of VISUAL_VIEWPORTS) {
          await page.setViewportSize(port)
          await themes(page, 'reload', recovery)
          await reachable(retry)
        }
        await retry.click()
        await recovery.waitFor({ state: 'hidden' })
        expect(reads).toEqual([writes[0], writes[0], writes[0]])
        expect(writes).toHaveLength(1)
        expect((await state()).messages.filter(m => m.author.kind === 'person').map(m => m.text)).toEqual([original])
        expect(await marker()).toBeNull()
        expect(errors).toEqual([])
      } catch (error) {
        await capture(page, 'last-recovery').catch(() => {})
        throw error
      }
    } finally {
      await browser.close()
      await host.close()
    }
  },
)

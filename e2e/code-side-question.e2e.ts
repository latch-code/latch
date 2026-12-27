import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium, type Locator, type Page } from '@playwright/test'
import { expect, it } from 'vitest'
import type { AppSnapshot, CustomAgent, SideQuestionCreate, SideQuestionList, TaskDetail } from '@latch-code/protocol'
import { CODE_CONTEXT_HEADINGS, stripTerminalEscapes } from '@latch-code/protocol'
import type { HarnessPlugin, ModelMessage, ModelProvider } from '@latch-code/sdk'
import { browserLaunchOptions, connected, enrollBrowser } from './helpers/browser.ts'
import { startTestHost } from './helpers/host.ts'
import { noHorizontalOverflow, openPanelTab, openSession, reachable, settleShell } from './helpers/layout.ts'
import { promptValue } from './helpers/prompt.ts'
import { VISUAL_VIEWPORTS, visualContext } from './helpers/visual.ts'

const OUT = 'test-results/code-side-question'
const TARGET = '值班助手'
const DRAFT = '先核对日志里的重试次数。 '
const FIRST_CODE = '用工具读一下重试日志。'
const RUNNING_CODE = '继续跑原来的排查。'
const LOG_SELECTION = 'retry=3 after cache miss'
const LOG_OTHER = 'startup ok'
const DIFF_SELECTION = 'retryLimit = 3'
const DIFF_OTHER = 'const leaseMs = 45000'
const PRIVATE_CHAT = '这里是值班助手自己的聊天。'
const PRIVATE_DRAFT = '已有的助手聊天草稿。'
const CHAT_QUESTION = '到值班助手的聊天里继续核对。'
const CHAT_SOURCE_QUESTION = '把这行差异也带到助手聊天。'
const EMPTY_TARGET = '空聊天助手'
const EMPTY_CHAT_DRAFT = '这个助手还没有发过第一条消息。'
const EMPTY_CHAT_QUESTION = '请用固定聊天帮我继续排查。'
const LOG_QUESTION = '日志里的三次重试是在哪里触发的？'
const DIFF_QUESTION = '改完后重试上限是多少？'
const AT_QUESTION = '这条排查下一步看哪里？'
const LOG_ANSWER = '缓存没有命中时触发。'
const LOG_FOLLOW_UP = '缓存未命中后，第二步怎么验？'
const LOG_FOLLOW_UP_EXCERPT = '缓存没有命中'
const LOG_FOLLOW_UP_QUOTED = `${LOG_FOLLOW_UP}\n\n旁支回答：\n> ${LOG_FOLLOW_UP_EXCERPT}`
const LOG_FOLLOW_UP_ANSWER = '检查第二次尝试的请求号。'
const LOG_FOLLOW_UP_PLAIN = '在哪一行记录请求号？'
const LOG_FOLLOW_UP_PLAIN_ANSWER = '在第二次尝试的日志中。'
const DIFF_ANSWER = '上限是三次。'
const AT_ANSWER = '先核对重试上限，再看缓存命中率。'
const RECOVERY_QUESTION = '回执晚到时，先检查哪条记录？'
const RECOVERY_ANSWER = '先看这次提问的回执。'
const mainInput = (page: Page) => page.getByRole('textbox', { name: '继续对话', exact: true })
const askLabel = '问' + TARGET
const sendLabel = '发送给' + TARGET
const continueLabel = `去${TARGET}的聊天`
const askButton = (surface: Locator, target?: string) =>
  surface.getByRole('button', { name: target ? '问' + target : '问助手', exact: true })
const targetOption = (page: Page) => page.getByRole('option', { name: new RegExp(TARGET, 'u') })
const transcript = ({ messages }: TaskDetail) => messages.map(({ id, role, text }) => ({ id, role, text }))

function initRepo(root: string) {
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Tester', '-c', 'user.email=tester@example.invalid', ...args], {
      cwd: root,
      env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
      stdio: 'pipe',
    })
  git('init', '-q', '--template=', '-b', 'main')
  git('add', '.')
  git('commit', '-q', '-m', 'seed')
}

/** Locates visible glyphs across syntax spans, then makes the selection by dragging in the browser. */
async function selectText(locator: Locator, phrase: string) {
  const page = locator.page()
  await locator.scrollIntoViewIfNeeded()
  await settleShell(page)
  const measure = () =>
    locator.evaluate((element, text) => {
      const offset = element.textContent.indexOf(text)
      if (offset < 0) throw new Error(`Missing selectable text: ${text}`)
      function point(index: number, edge: 'start' | 'end') {
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT)
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const length = node.textContent!.length
          if (index < length) {
            const glyph = document.createRange()
            glyph.setStart(node, index)
            glyph.setEnd(node, index + 1)
            const bounds = glyph.getBoundingClientRect()
            return { x: edge === 'start' ? bounds.left + 1 : bounds.right - 1, y: bounds.top + bounds.height / 2 }
          }
          index -= length
        }
        throw new Error('Selection extends beyond text')
      }
      const start = point(offset, 'start')
      const end = point(offset + text.length - 1, 'end')
      const hit = document.elementFromPoint(start.x, start.y)
      if (!hit || !element.contains(hit)) throw new Error(`Selection start is covered at ${start.x},${start.y} by ${hit?.className}`)
      return { start, end }
    }, phrase)
  // The row may still be moving into place (its panel opening, a font arriving): drag once two looks agree.
  let points = await measure()
  for (;;) {
    await page.waitForTimeout(100)
    const next = await measure()
    const still = JSON.stringify(next) === JSON.stringify(points)
    points = next
    if (still) break
  }
  await page.mouse.move(points.start.x, points.start.y)
  await page.mouse.down()
  await page.mouse.move(points.end.x, points.end.y, { steps: 12 })
  await page.mouse.up()
  await expect.poll(() => page.evaluate(() => document.getSelection()?.toString())).toBe(phrase)
}

async function capture(page: Page, name: string) {
  await page.mouse.move(0, 0)
  await settleShell(page)
  await page.evaluate(() => window.scrollTo({ left: 0, behavior: 'instant' }))
  await noHorizontalOverflow(page)
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme })
    await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe(colorScheme)
    await page.screenshot({
      path: join(OUT, `${name}--${page.viewportSize()!.width}--${colorScheme}.png`),
      animations: 'disabled',
      caret: 'hide',
    })
  }
  await page.emulateMedia({ colorScheme: 'light' })
}

async function loseFirstReceipt(page: Page, sessionId: string) {
  const pattern = `**/link/api/tasks/${sessionId}/side-questions`
  const writes: SideQuestionCreate[] = []
  let firstStatus: number | undefined
  await page.route(pattern, async route => {
    if (route.request().method() === 'POST') {
      writes.push(route.request().postDataJSON() as SideQuestionCreate)
      const first = writes.length === 1
      const response = await route.fetch()
      if (first) {
        firstStatus = response.status()
        await route.abort('failed')
        return
      }
      await route.fulfill({ response })
      return
    }
    const response = await route.fetch()
    const hiddenId = writes.length === 1 ? writes[0]?.requestId : undefined
    if (!response.ok() || !hiddenId) {
      await route.fulfill({ response })
      return
    }
    const list = (await response.json()) as SideQuestionList
    await route.fulfill({ response, json: { ...list, questions: list.questions.filter(item => item.requestId !== hiddenId) } })
  })
  return { writes, firstStatus: () => firstStatus, stop: () => page.unrouteAll({ behavior: 'wait' }) }
}

it('consults an Agent on selected evidence and from @ without steering Code, then sends only after explicit insertion', async () => {
  let release: (() => void) | undefined
  const finishCode = new Promise<void>(resolve => {
    release = resolve
  })
  let replyToFollowUp: (() => void) | undefined
  const finishFollowUp = new Promise<void>(resolve => {
    replyToFollowUp = resolve
  })
  const received: Array<{ model: string | undefined; messages: ModelMessage[]; toolCount: number; sessionId?: string }> = []
  const provider: ModelProvider = {
    id: 'code-side-question-model',
    name: '测试模型',
    model: 'code',
    models: ['code', 'consultation'],
    async *stream({ model, messages, tools, run }) {
      received.push({ model, messages: structuredClone(messages), toolCount: tools.length, sessionId: run?.sessionId })
      const prompt = messages.findLast(message => message.role === 'user')?.content ?? ''
      if (prompt === FIRST_CODE && messages.at(-1)?.role === 'user') {
        yield { type: 'tool-call', call: { id: 'read-retry-log', name: 'read_file', arguments: { path: 'retry.log' } } }
        yield { type: 'finish', reason: 'tool-calls' }
        return
      }
      if (prompt === RUNNING_CODE) {
        yield { type: 'text', text: '正在检查当前代码。' }
        await finishCode
      } else if (prompt.includes(LOG_QUESTION)) yield { type: 'text', text: LOG_ANSWER }
      else if (prompt.includes(LOG_FOLLOW_UP)) {
        await finishFollowUp
        yield { type: 'text', text: `**${LOG_FOLLOW_UP_ANSWER}**` }
      } else if (prompt.includes(LOG_FOLLOW_UP_PLAIN)) yield { type: 'text', text: LOG_FOLLOW_UP_PLAIN_ANSWER }
      else if (prompt.includes(DIFF_QUESTION)) yield { type: 'text', text: DIFF_ANSWER }
      else if (prompt.includes(AT_QUESTION)) yield { type: 'text', text: AT_ANSWER }
      else if (prompt.includes(RECOVERY_QUESTION)) yield { type: 'text', text: RECOVERY_ANSWER }
      else yield { type: 'text', text: '已记录。' }
      yield { type: 'finish', reason: 'stop' }
    },
  }
  const plugin: HarnessPlugin = {
    id: 'code-side-question-fixture',
    name: 'Code side question fixture',
    version: '1',
    description: '',
    activate(ctx) {
      ctx.registerProvider(provider)
    },
  }

  const host = await startTestHost({
    demo: false,
    providerId: provider.id,
    plugins: [plugin],
    hostName: '开发电脑',
  })
  const browser = await chromium.launch(browserLaunchOptions())
  await mkdir(OUT, { recursive: true })
  try {
    const repo = host.workspaceRoot
    await writeFile(join(repo, 'retry.log'), `${LOG_OTHER}\n\u001b[32mretry=3\u001b[0m after cache miss\nrequest closed\n`)
    await writeFile(join(repo, 'retry.ts'), `export const retryLimit = 1\n${DIFF_OTHER}\n`)
    initRepo(repo)
    await writeFile(join(repo, 'retry.ts'), `export const ${DIFF_SELECTION}\n${DIFF_OTHER}\n`)

    const owner = await host.enroll({ listener: 'unix' })
    const createAgent = (name: string) =>
      owner.json<CustomAgent>('custom-agents', {
        method: 'POST',
        body: {
          name,
          description: '排查构建与重试问题',
          instructions: '请用简短的技术说明回答。',
          harnessId: 'standard',
          mode: 'agent',
          model: { providerId: provider.id, model: 'consultation' },
          requestId: randomUUID(),
          skills: [],
        },
      })
    const target = await createAgent(TARGET)
    // A second Agent, so whom to ask is a real choice: the only Agent, once chosen, is plain text.
    await createAgent('文档助手')
    const start = async (prompt: string, customAgentId?: string) => {
      const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: { prompt, mode: 'agent', requestId: randomUUID(), ...(customAgentId ? { customAgentId } : {}) },
      })
      await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status).toBe('idle')
      return sessionId
    }
    const sessionId = await start(FIRST_CODE)
    const otherId = await start('核对另一个 Code 会话。')
    const targetChatId = await start(PRIVATE_CHAT, target.id)
    const getDetail = (id = sessionId) => owner.json<TaskDetail>(`tasks/${id}`)
    const targetBefore = transcript(await getDetail(targetChatId))
    const tool = (await getDetail()).messages.find(message => message.toolName === 'read_file')!
    expect(stripTerminalEscapes(tool.tool?.output ?? tool.text)).toContain(LOG_SELECTION)

    await owner.json(`tasks/${sessionId}/prompt`, { method: 'POST', body: { prompt: RUNNING_CODE, requestId: randomUUID() } })
    await expect.poll(() => received.some(call => call.messages.at(-1)?.content === RUNNING_CODE)).toBe(true)
    const sourceBefore = await getDetail()
    expect(sourceBefore.summary.status).toBe('running')
    const directMessageId = sourceBefore.messages.findLast(message => message.role === 'user' && !message.steered)!.id
    const directAnswer = (page: Page) => page.locator(`[data-turn="${directMessageId}"] .code-side-answer`).filter({ hasText: AT_ANSWER })
    const tasksBefore = (await owner.json<AppSnapshot>('snapshot')).tasks.map(task => task.id).toSorted()
    const codeCallsBefore = received.filter(call => call.sessionId === sessionId).length

    async function open(view: (typeof VISUAL_VIEWPORTS)[number]) {
      const context = await visualContext(browser, view)
      const page = await context.newPage()
      const name = view.name
      await enrollBrowser(page, host, { name, scopes: ['admin'] })
      const id = host.host.security.devices.list().find(device => device.name === name)!.id
      await owner.confirmedJson(`devices/${id}`, { method: 'PATCH', body: { dataScope: 'all' } })
      await page.reload()
      await connected(page)
      await openSession(page, sessionId)
      return page
    }

    function privateReceipts(page: Page) {
      return page.evaluate(async id => {
        const response = await fetch(`/link/api/tasks/${id}/side-questions`)
        return (await response.json()) as unknown
      }, sessionId)
    }

    async function fillQuestion(page: Page, question: string, selected?: string) {
      if (question === LOG_QUESTION) {
        const picker = page.getByRole('form', { name: '问助手', exact: true })
        const trigger = picker.getByRole('button', { name: /^回答的 Agent：/u })
        expect(await trigger.getAttribute('aria-label')).toBe('回答的 Agent：选择 Agent')
        expect(await picker.getByRole('button', { name: '提问', exact: true }).isDisabled()).toBe(true)
        // The picker takes the keys when the form opens: ↓ opens it, the arrows reach the Agent, Enter chooses it and
        // the question field takes the keys next.
        await expect.poll(() => trigger.evaluate(node => node === document.activeElement)).toBe(true)
        await page.keyboard.press('ArrowDown')
        await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('role'))).toBe('menuitemradio')
        for (let step = 0; step < 6; step++) {
          if ((await page.evaluate(() => document.activeElement?.textContent ?? '')).includes(TARGET)) break
          await page.keyboard.press('ArrowDown')
        }
        await page.keyboard.press('Enter')
      }
      const form = page.getByRole('form', { name: askLabel, exact: true })
      await form.waitFor()
      expect(await page.getByRole('dialog', { name: askLabel, exact: true }).count()).toBe(0)
      const field = form.getByRole('textbox', { name: '问题', exact: true })
      await expect.poll(() => field.evaluate(node => node === document.activeElement)).toBe(true)
      if (selected) {
        await form.getByText(selected, { exact: false }).waitFor()
        expect(await form.getByRole('button', { name: /^回答的 Agent：/u }).getAttribute('aria-label')).toBe('回答的 Agent：' + TARGET)
      } else {
        expect(await form.getAttribute('class')).toContain('composer')
      }
      await field.fill(question)
      if (question === AT_QUESTION) await capture(page, 'question')
      const submit = form.getByRole('button', { name: sendLabel, exact: true })
      await reachable(submit)
      return submit
    }

    async function ask(page: Page, question: string, answer: string, selected?: string): Promise<unknown> {
      const submit = await fillQuestion(page, question, selected)
      const sent = page.waitForResponse(
        response => response.request().method() === 'POST' && response.url().endsWith(`/tasks/${sessionId}/side-questions`),
      )
      await submit.click()
      const response = await sent
      expect(response.ok()).toBe(true)
      const responseText = page.locator('.code-side-response').filter({ hasText: answer, visible: true })
      await responseText.waitFor()
      await responseText.scrollIntoViewIfNeeded()
      return response.request().postDataJSON() as unknown
    }

    const page = await open(VISUAL_VIEWPORTS[2])
    const input = mainInput(page)
    await input.fill(DRAFT)
    const row = page.locator(`[data-message-id="${tool.id}"]`)
    async function openTool() {
      const section = page.locator('.steps-row', { has: row }).locator('> .process-row[aria-expanded="false"]')
      if (await section.count()) await section.click()
      if (!(await row.locator('.tool-output').isVisible())) await row.locator('.tool-card-header').click()
    }
    await openTool()
    // Scroll back to read the earlier tool output while this device is following the active Code turn.
    await page.locator('main.workspace .transcript').hover()
    await page.mouse.wheel(0, -500)
    await settleShell(page)
    await row
      .locator('.tool-output .ansi-green')
      .filter({ hasText: /^retry=3$/u })
      .waitFor()
    await selectText(row.locator('.tool-output'), LOG_SELECTION)
    await askButton(row).click()
    const sourcePicker = row.getByRole('form', { name: '问助手', exact: true })
    await sourcePicker.waitFor()
    const sourceTarget = sourcePicker.getByRole('button', { name: /^回答的 Agent：/u })
    await reachable(sourceTarget)
    await capture(page, 'source-question')
    await sourceTarget.press('Escape')
    await sourcePicker.waitFor({ state: 'detached' })
    await expect.poll(() => askButton(row).evaluate(node => node === document.activeElement)).toBe(true)
    expect(await promptValue(input)).toBe(DRAFT)
    expect(await page.evaluate(() => document.getSelection()?.toString())).toBe(LOG_SELECTION)
    await askButton(row).click()
    await expect(ask(page, LOG_QUESTION, LOG_ANSWER, LOG_SELECTION)).resolves.toMatchObject({
      question: LOG_QUESTION,
      targetAgentId: target.id,
      anchor: { kind: 'tool', format: 'terminal', messageId: tool.id, text: LOG_SELECTION },
    })
    await reachable(row.getByRole('button', { name: '插入到 Code 草稿', exact: true }))
    await capture(page, 'tool-result')

    const logExchange = row.locator('.code-side-answer', { hasText: LOG_QUESTION })
    await selectText(logExchange.locator('.code-side-response'), LOG_ANSWER)
    await settleShell(page)
    expect(await page.getByRole('button', { name: '引用这句话', exact: true }).count()).toBe(0)
    await logExchange.getByRole('button', { name: askLabel, exact: true }).click()
    const followUp = logExchange.locator('.code-side-inline')
    const followUpInput = followUp.getByRole('textbox', { name: '问题', exact: true })
    await expect.poll(() => followUpInput.evaluate(node => node === document.activeElement)).toBe(true)
    expect(await page.getByRole('dialog', { name: askLabel, exact: true }).count()).toBe(0)
    expect(await promptValue(input)).toBe(DRAFT)
    await followUp.getByText('本次发送输入框里的文字和原选区。', { exact: true }).waitFor()
    const quoteButton = followUp.getByRole('button', { name: '引用上条回答', exact: true })
    const longQuestion = '问'.repeat(3998)
    await followUpInput.fill(longQuestion)
    await quoteButton.click()
    const answerExcerpt = followUp.getByRole('textbox', { name: '回答摘录', exact: true })
    expect(await answerExcerpt.inputValue()).toBe(LOG_ANSWER)
    expect(await followUpInput.inputValue()).toBe(longQuestion)
    const addQuote = followUp.getByRole('button', { name: '添加引用', exact: true })
    expect(await addQuote.isDisabled()).toBe(true)
    await followUpInput.fill(LOG_FOLLOW_UP)
    await answerExcerpt.fill(LOG_FOLLOW_UP_EXCERPT)
    await addQuote.click()
    expect(await followUpInput.inputValue()).toBe(LOG_FOLLOW_UP_QUOTED)
    expect(received.some(call => call.messages.some(message => message.content.includes(LOG_FOLLOW_UP)))).toBe(false)
    await capture(page, 'follow-up')
    await followUp.getByRole('button', { name: '提问', exact: true }).click()
    await followUp.waitFor({ state: 'detached' })
    const nextExchange = row.locator('.code-side-answer', { hasText: LOG_FOLLOW_UP })
    await nextExchange.getByText('正在回答', { exact: true }).waitFor()
    await input.fill(`${DRAFT}继续写 Code 草稿。`)
    expect(await promptValue(input)).toBe(`${DRAFT}继续写 Code 草稿。`)
    await input.fill(DRAFT)
    replyToFollowUp?.()
    await nextExchange.locator('.code-side-response strong', { hasText: LOG_FOLLOW_UP_ANSWER }).waitFor()
    expect(await row.locator('.code-side-question > p').allTextContents()).toEqual([LOG_QUESTION, LOG_FOLLOW_UP_QUOTED])

    await nextExchange.getByRole('button', { name: askLabel, exact: true }).click()
    const plainFollowUp = nextExchange.locator('.code-side-inline')
    await plainFollowUp.getByRole('textbox', { name: '问题', exact: true }).fill(LOG_FOLLOW_UP_PLAIN)
    await plainFollowUp.getByRole('button', { name: '提问', exact: true }).click()
    await row.getByText(LOG_FOLLOW_UP_PLAIN_ANSWER, { exact: true }).waitFor()
    expect(await row.locator('.code-side-question > p').allTextContents()).toEqual([
      LOG_QUESTION,
      LOG_FOLLOW_UP_QUOTED,
      LOG_FOLLOW_UP_PLAIN,
    ])

    const changes = page.locator('.changes-panel').filter({ visible: true })
    async function openChanges() {
      if (!(await changes.count())) {
        const toggle = page.getByRole('button', { name: '改动', exact: true }).first()
        if (await toggle.isVisible()) await toggle.click()
        else await openPanelTab(page, '改动')
      }
      await changes.locator('.changes-scope-button').click()
      await page.getByRole('menuitemradio', { name: /^未提交/u }).click()
    }
    await openChanges()
    const changed = changes.locator('.diff-add', { hasText: DIFF_SELECTION })
    await changed.waitFor()
    await selectText(changed.locator('.diff-text'), DIFF_SELECTION)
    await askButton(changes, TARGET).click()
    await expect(ask(page, DIFF_QUESTION, DIFF_ANSWER, DIFF_SELECTION)).resolves.toMatchObject({
      question: DIFF_QUESTION,
      targetAgentId: target.id,
      anchor: { kind: 'diff', path: 'retry.ts', text: DIFF_SELECTION },
    })
    await reachable(changes.getByRole('button', { name: '插入到 Code 草稿', exact: true }))
    await capture(page, 'diff-result')
    await writeFile(join(repo, 'retry.ts'), `export const retryLimit = 5\n${DIFF_OTHER}\n`)
    await changes.getByRole('button', { name: '运行中 · 点击刷新', exact: true }).click()
    await changes.locator('.diff-add', { hasText: 'retryLimit = 5' }).waitFor()
    const savedQuote = changes.locator('.code-side-answer', { hasText: DIFF_ANSWER }).locator('.code-side-quote pre')
    await expect.poll(() => savedQuote.textContent()).toBe(DIFF_SELECTION)
    await changes.getByText('差异已变化 · 保留原选区', { exact: true }).waitFor()
    expect(
      await changes.locator('.code-side-answer', { hasText: DIFF_ANSWER }).getByRole('button', { name: askLabel, exact: true }).count(),
    ).toBe(0)

    await input.press('End')
    await input.pressSequentially(`@${TARGET}`)
    await targetOption(page).waitFor()
    await capture(page, 'picker')
    await input.press('ArrowDown')
    await input.press('Enter')
    const directForm = page.getByRole('form', { name: askLabel, exact: true })
    const directField = directForm.getByRole('textbox', { name: '问题', exact: true })
    await expect.poll(() => directField.evaluate(node => node === document.activeElement)).toBe(true)
    await page.keyboard.type('test input')
    expect(await directField.inputValue()).toBe('test input')
    expect(await input.count()).toBe(0)
    await directField.press('Escape')
    await directForm.waitFor({ state: 'detached' })
    await expect.poll(() => input.evaluate(node => node === document.activeElement)).toBe(true)
    expect(await promptValue(input)).toBe(DRAFT)
    await input.fill(`${DRAFT}@${TARGET}`)
    await targetOption(page).click()
    const desktopLost = await loseFirstReceipt(page, sessionId)
    await directField.fill('正在输入')
    await directField.evaluate(node => node.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true })))
    expect(desktopLost.writes).toHaveLength(0)
    await (await fillQuestion(page, AT_QUESTION)).click()
    const unknown = (surface: Page) => surface.getByText('发送结果未知', { exact: true })
    await unknown(page).waitFor()
    expect(desktopLost.firstStatus()).toBe(202)
    expect(desktopLost.writes).toMatchObject([
      {
        question: AT_QUESTION,
        targetAgentId: target.id,
        anchor: { kind: 'session', messageId: directMessageId },
      },
    ])
    await openSession(page, otherId)
    expect(await unknown(page).count()).toBe(0)
    expect(await promptValue(input)).toBe('')
    await openSession(page, sessionId)
    await unknown(page).waitFor()
    await page.getByRole('button', { name: '查看问题', exact: true }).click()
    const retry = page.locator('.code-side-history').getByRole('form', { name: askLabel, exact: true })
    expect(await retry.getByRole('textbox', { name: '问题', exact: true }).inputValue()).toBe(AT_QUESTION)
    expect(await page.getByRole('dialog', { name: askLabel, exact: true }).count()).toBe(0)
    await retry.getByRole('button', { name: '重试', exact: true }).click()
    await directAnswer(page).waitFor()
    expect(desktopLost.writes).toEqual([desktopLost.writes[0], desktopLost.writes[0]])
    await desktopLost.stop()
    await expect.poll(() => promptValue(input)).toBe(DRAFT)
    await directAnswer(page).scrollIntoViewIfNeeded()
    await capture(page, 'answer')

    const consultationCalls = received.filter(call => call.model === 'consultation' && call.sessionId !== targetChatId)
    for (const [question, include, omit] of [
      [LOG_QUESTION, LOG_SELECTION, LOG_OTHER],
      [LOG_FOLLOW_UP_QUOTED, LOG_SELECTION, LOG_QUESTION],
      [LOG_FOLLOW_UP_PLAIN, LOG_SELECTION, LOG_FOLLOW_UP_ANSWER],
      [DIFF_QUESTION, DIFF_SELECTION, DIFF_OTHER],
      [AT_QUESTION, undefined, LOG_SELECTION],
    ] as const) {
      const call = consultationCalls.find(entry =>
        entry.messages.some(message => message.role === 'user' && JSON.parse(message.content).question === question),
      )!
      expect(call, question).toBeDefined()
      const request = call.messages.find(message => message.role === 'user')!
      expect(JSON.parse(request.content)).toEqual({ question, ...(include ? { excerpt: include } : {}) })
      const context = call.messages.map(message => message.content).join('\n')
      expect(context).not.toContain(omit)
      expect(context).not.toContain(DRAFT.trim())
      expect(context).not.toContain(PRIVATE_CHAT)
      expect(context).not.toContain(RUNNING_CODE)
      expect(call.toolCount).toBe(0)
    }
    expect(consultationCalls).toHaveLength(5)
    expect(received.filter(call => call.sessionId === sessionId)).toHaveLength(codeCallsBefore)
    expect(transcript(await getDetail())).toEqual(transcript(sourceBefore))
    expect(transcript(await getDetail(targetChatId))).toEqual(targetBefore)
    expect((await owner.json<AppSnapshot>('snapshot')).tasks.map(task => task.id).toSorted()).toEqual(tasksBefore)

    await openSession(page, otherId)
    await expect.poll(() => page.getByText(AT_ANSWER, { exact: true }).count()).toBe(0)
    expect(await promptValue(input)).toBe('')
    await openSession(page, sessionId)
    await directAnswer(page).waitFor()
    expect(await promptValue(input)).toBe(DRAFT)
    await page.reload()
    await connected(page)
    await directAnswer(page).waitFor()
    expect(await promptValue(input)).toBe(DRAFT)
    expect(await privateReceipts(page)).toMatchObject({
      questions: expect.arrayContaining([
        expect.objectContaining({ question: LOG_QUESTION, answer: LOG_ANSWER }),
        expect.objectContaining({ question: DIFF_QUESTION, answer: DIFF_ANSWER }),
        expect.objectContaining({ question: AT_QUESTION, answer: AT_ANSWER }),
      ]),
    })

    // Hold the original POST before it reaches the Host, and reload while its outcome is still unknown.
    const receiptPath = `/link/api/tasks/${sessionId}/side-questions`
    const postPattern = `**${receiptPath}`
    let blockedBody: { requestId: string } | undefined
    let settlePost: (() => void) | undefined
    const submitted = new Promise<void>(resolve => {
      settlePost = resolve
    })
    await page.route(postPattern, async route => {
      if (route.request().method() !== 'POST') return route.continue()
      blockedBody = route.request().postDataJSON() as { requestId: string }
      await route.abort('connectionreset')
      settlePost?.()
    })
    await input.fill(`${DRAFT}@${TARGET}`)
    await targetOption(page).click()
    await directField.fill(RECOVERY_QUESTION)
    await directForm.getByRole('button', { name: sendLabel, exact: true }).click()
    await submitted
    expect(blockedBody?.requestId).toEqual(expect.any(String))
    const receiptMarkers = await page.evaluate(() =>
      Object.keys(localStorage)
        .filter(key => key.startsWith('latch.side-question-receipt.'))
        .map(key => JSON.parse(localStorage.getItem(key)!) as unknown),
    )
    expect(receiptMarkers).toEqual([{ id: blockedBody?.requestId, expiresAt: expect.any(Number) }])
    await openSession(page, otherId)
    await expect.poll(() => page.getByText('发送结果未知', { exact: true }).count()).toBe(0)
    await openSession(page, sessionId)
    await page.getByText('发送结果未知', { exact: true }).waitFor()
    await page.reload()
    await connected(page)
    await page.getByText('发送结果未知', { exact: true }).waitFor()
    await page.getByRole('button', { name: '放弃等待回执', exact: true }).waitFor()
    expect(await promptValue(input)).toBe(DRAFT)
    await input.fill(`${DRAFT}@${TARGET}`)
    expect(await targetOption(page).count()).toBe(0)
    await input.fill(DRAFT)
    await page.unrouteAll({ behavior: 'wait' })
    // Deliver the packet that was held before reload, with its original identity.
    const originalStatus = await page.evaluate(
      async ({ path, request }) => {
        const response = await fetch(path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(request),
        })
        return response.status
      },
      { path: receiptPath, request: blockedBody },
    )
    expect(originalStatus).toBeLessThan(300)
    await page.locator('.code-side-answer').filter({ hasText: RECOVERY_ANSWER }).waitFor()
    await page.getByText('发送结果未知', { exact: true }).waitFor({ state: 'detached' })
    expect(received.filter(call => call.messages.some(message => message.content.includes(RECOVERY_QUESTION)))).toHaveLength(1)
    expect(await promptValue(input)).toBe(DRAFT)

    for (const view of VISUAL_VIEWPORTS.slice(0, 2)) {
      const narrow = await open(view)
      const narrowInput = mainInput(narrow)
      await narrowInput.fill(`${DRAFT}@${TARGET}`)
      await targetOption(narrow).waitFor()
      expect(await privateReceipts(narrow)).toMatchObject({ questions: [] })
      expect(await narrow.getByText(AT_ANSWER, { exact: true }).count()).toBe(0)
      await capture(narrow, 'picker')
      await targetOption(narrow).click()
      const field = narrow.getByRole('form', { name: askLabel, exact: true }).getByRole('textbox', { name: '问题', exact: true })
      await field.fill('先写一行')
      await field.press('End')
      await field.press('Enter')
      expect(await field.inputValue()).toBe('先写一行\n')
      await ask(narrow, AT_QUESTION, AT_ANSWER)
      await directAnswer(narrow).waitFor()
      await directAnswer(narrow).scrollIntoViewIfNeeded()
      const actions = narrow.locator(`[data-turn="${directMessageId}"] .message-meta`)
      await expect
        .poll(async () => {
          const [card, meta] = await Promise.all([directAnswer(narrow).boundingBox(), actions.boundingBox()])
          return !!card && !!meta && card.y >= meta.y + meta.height
        })
        .toBe(true)
      await capture(narrow, 'answer')
      const continueAsking = directAnswer(narrow).getByRole('button', { name: askLabel, exact: true })
      await continueAsking.click()
      const narrowFollowUp = directAnswer(narrow).locator('.code-side-inline')
      const narrowFollowUpInput = narrowFollowUp.getByRole('textbox', { name: '问题', exact: true })
      await narrowFollowUp.getByText('本次只发送输入框里的文字。', { exact: true }).waitFor()
      await narrowFollowUpInput.fill(LOG_FOLLOW_UP_PLAIN)
      await narrowFollowUp.getByRole('button', { name: '引用上条回答', exact: true }).click()
      expect(await narrowFollowUpInput.inputValue()).toBe(`${LOG_FOLLOW_UP_PLAIN}\n\n旁支回答：\n> ${AT_ANSWER}`)
      await reachable(narrowFollowUp.getByRole('button', { name: '提问', exact: true }))
      await capture(narrow, 'follow-up')
      await narrowFollowUp.getByRole('button', { name: '取消', exact: true }).click()
      expect(await promptValue(narrowInput)).toBe(DRAFT)
      if (view.name === 'tablet') {
        await narrow.getByRole('button', { name: '插入到 Code 草稿', exact: true }).click()
        await expect.poll(() => promptValue(narrowInput)).toContain(AT_ANSWER)
        const id = host.host.security.devices.list().find(device => device.name === view.name)!.id
        await owner.json(`devices/${id}`, { method: 'PATCH', body: { dataScope: 'work' } })
        await narrow.locator('.code-side-answer').waitFor({ state: 'detached' })
        await expect.poll(async () => (await promptValue(narrowInput)).trimEnd()).toBe(DRAFT.trimEnd())
        await narrowInput.fill(`@${TARGET}`)
        expect(await targetOption(narrow).count()).toBe(0)
        const denied = await narrow.evaluate(async taskId => (await fetch(`/link/api/tasks/${taskId}/side-questions`)).status, sessionId)
        expect(denied).toBe(403)
      }
      await narrow.context().close()
    }

    const switchSpace = (name: string) =>
      page
        .getByRole('radio', { name: name === 'Code' ? '项目与代码' : 'Agent 与聊天室', exact: true })
        .filter({ visible: true })
        .first()
        .click()
    await switchSpace('我的 Agent')
    await page.locator(`button[data-agent-id="${target.id}"]`).filter({ visible: true }).first().click()
    await page.locator('.message-user').getByText(PRIVATE_CHAT, { exact: true }).waitFor()
    await input.fill(PRIVATE_DRAFT)
    await switchSpace('Code')
    await openSession(page, sessionId)
    expect(await promptValue(input)).toBe(DRAFT)
    await input.fill(`${DRAFT}@${TARGET}`)
    await targetOption(page).click()
    await directField.fill(CHAT_QUESTION)
    await directForm.getByRole('button', { name: continueLabel, exact: true }).click()
    await page.locator('.message-user').getByText(PRIVATE_CHAT, { exact: true }).waitFor()
    await expect.poll(() => promptValue(input)).toBe(`${PRIVATE_DRAFT}\n\n${CHAT_QUESTION}`)
    expect(transcript(await getDetail(targetChatId))).toEqual(targetBefore)
    await switchSpace('Code')
    await openSession(page, sessionId)
    expect(await promptValue(input)).toBe(DRAFT)
    await openTool()
    await logExchange.getByRole('button', { name: continueLabel, exact: true }).click()
    await page.locator('.message-user').getByText(PRIVATE_CHAT, { exact: true }).waitFor()
    const priorChatText = [PRIVATE_DRAFT, CHAT_QUESTION, LOG_QUESTION].join('\n\n')
    const priorChatQuote = `${CODE_CONTEXT_HEADINGS.zh}\n> 引用原文\n> ${LOG_SELECTION}\n>\n> 回答摘录\n> ${LOG_ANSWER}`
    await expect.poll(() => promptValue(input)).toBe(`${priorChatText}\n\n${priorChatQuote}`)
    expect(transcript(await getDetail(targetChatId))).toEqual(targetBefore)
    await switchSpace('Code')
    await openSession(page, sessionId)
    await openChanges()
    const newSelection = 'retryLimit = 5'
    await selectText(changes.locator('.diff-add', { hasText: newSelection }).locator('.diff-text'), newSelection)
    await changes.locator('.code-side-action > button').click()
    const sourceEditor = changes.locator('form.code-side-compose')
    await sourceEditor.getByRole('button', { name: /^回答的 Agent：/u }).click()
    await page.getByRole('menuitemradio', { name: TARGET, exact: true }).filter({ visible: true }).click()
    await sourceEditor.getByRole('textbox', { name: '问题', exact: true }).fill(CHAT_SOURCE_QUESTION)
    await sourceEditor.getByRole('button', { name: continueLabel, exact: true }).click()
    await page.locator('.message-user').getByText(PRIVATE_CHAT, { exact: true }).waitFor()
    await expect
      .poll(() => promptValue(input))
      .toBe(
        [priorChatText, CHAT_SOURCE_QUESTION, priorChatQuote, `${CODE_CONTEXT_HEADINGS.zh}\n> 引用原文\n> ${newSelection}`].join('\n\n'),
      )
    expect(transcript(await getDetail(targetChatId))).toEqual(targetBefore)
    await input.fill(PRIVATE_DRAFT)
    await switchSpace('Code')
    await openSession(page, sessionId)
    expect(await promptValue(input)).toBe(DRAFT)

    const answerCard = page.locator('.code-side-answer').filter({ has: page.getByText(AT_ANSWER, { exact: true }) })
    await answerCard.getByRole('button', { name: '插入到 Code 草稿', exact: true }).click()
    await expect.poll(() => promptValue(input)).toContain(AT_ANSWER)
    expect(await promptValue(input)).toContain(DRAFT)
    const stillRunning = await getDetail()
    expect(stillRunning.summary.status).toBe('running')
    expect(stillRunning.queue).toEqual(sourceBefore.queue)
    expect(transcript(stillRunning)).toEqual(transcript(sourceBefore))
    expect(received.filter(call => call.sessionId === sessionId)).toHaveLength(codeCallsBefore)
    await capture(page, 'inserted')

    release?.()
    await expect.poll(async () => (await getDetail()).summary.status).toBe('idle')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await expect.poll(async () => (await getDetail()).messages.filter(message => message.role === 'user').at(-1)?.text).toContain(AT_ANSWER)
    await expect.poll(() => received.filter(call => call.sessionId === sessionId)).toHaveLength(codeCallsBefore + 1)
    const forwarded = received.findLast(call => call.sessionId === sessionId)!.messages.findLast(message => message.role === 'user')!
    expect(forwarded).toMatchObject({ content: expect.stringContaining(AT_ANSWER) })
    expect(forwarded.content).toContain(DRAFT)
    expect(forwarded.steered).toBeUndefined()
    expect(transcript(await getDetail(targetChatId))).toEqual(targetBefore)

    const emptyAgent = await createAgent(EMPTY_TARGET)
    const chatOf = async (id: string) => (await owner.json<AppSnapshot>('snapshot')).agentChats?.[id]
    expect(await chatOf(emptyAgent.id)).toMatchObject({ state: 'empty' })
    await switchSpace('我的 Agent')
    await page.locator(`button[data-agent-id="${emptyAgent.id}"]`).filter({ visible: true }).first().click()
    const firstMessage = page.getByRole('textbox', { name: `给${EMPTY_TARGET}发消息`, exact: true })
    await firstMessage.fill(EMPTY_CHAT_DRAFT)
    await switchSpace('Code')
    await openSession(page, sessionId)
    await input.fill(`${DRAFT}@${EMPTY_TARGET}`)
    await page.getByRole('option', { name: new RegExp(EMPTY_TARGET, 'u') }).click()
    const emptyTargetForm = page.getByRole('form', { name: `问${EMPTY_TARGET}`, exact: true })
    await emptyTargetForm.getByRole('textbox', { name: '问题', exact: true }).fill(EMPTY_CHAT_QUESTION)
    await emptyTargetForm.getByRole('button', { name: `去${EMPTY_TARGET}的聊天`, exact: true }).click()
    const firstDraft = `${EMPTY_CHAT_DRAFT}\n\n${EMPTY_CHAT_QUESTION}`
    await expect.poll(() => promptValue(firstMessage)).toBe(firstDraft)
    expect(await chatOf(emptyAgent.id)).toMatchObject({ state: 'empty' })
    await firstMessage.press('Meta+Enter')
    await expect.poll(() => chatOf(emptyAgent.id)).toMatchObject({ state: 'ready' })
    const startedChat = await chatOf(emptyAgent.id)
    expect(startedChat?.state).toBe('ready')
    if (startedChat?.state !== 'ready') throw new Error('The first message did not create the fixed chat')
    expect((await getDetail(startedChat.sessionId)).messages.find(message => message.role === 'user')?.text).toBe(firstDraft)
    await switchSpace('Code')
    await openSession(page, sessionId)
    expect(await promptValue(input)).toBe(DRAFT)
  } finally {
    replyToFollowUp?.()
    release?.()
    await browser.close()
    await host.close()
  }
})

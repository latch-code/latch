import { chromium, type Locator, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { AgentRoomDetail, AttachmentRef, CustomAgent } from '@latch-code/protocol'
import { FAKE_ACP_AGENT, type TestDevice } from '@latch-code/testkit'
import { browserLaunchOptions, connected, enrollBrowser } from './helpers/browser.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { stillMotion, VISUAL_VIEWPORTS } from './helpers/visual.ts'
import { motionEnded, noHorizontalOverflow, reachable, settleShell, showSidebarSpace } from './helpers/layout.ts'

const OUT = 'test-results/agent-rooms'
// The suite's own limit: a shared runner takes these cases past half a minute.
const SLOW = { timeout: 120_000 }

async function fullScopeBrowser(page: Page, host: TestHost, owner: TestDevice, name: string) {
  await enrollBrowser(page, host, { name })
  const id = host.host.security.devices.list().find(device => device.name === name)!.id
  expect((await owner.confirmed(`devices/${id}`, { method: 'PATCH', body: { dataScope: 'all' } })).status).toBe(200)
  await page.reload()
  await connected(page)
}

it(
  'creates an Agent Chat Room, runs live @mention auto-relay, inspects/steers side thread, switches engine mid-task, and stays clean across viewports and dark theme',
  SLOW,
  async () => {
    const host = await startTestHost({ demo: false, hostName: '工作 Mac' })
    const browser = await chromium.launch(browserLaunchOptions())
    await mkdir(OUT, { recursive: true })
    try {
      const owner = await host.enroll({ listener: 'unix' })

      const releaseCoder = join(host.root, 'release-coder')
      const coderReplies = join(host.root, 'e2e-coder.json')
      await writeFile(
        coderReplies,
        JSON.stringify([
          '架构方案已整理好，@老周 请复核并发与错误边界。',
          {
            ui: {
              title: '边界测试结果',
              summary: '收到，已补全空值边界检查。',
              blocks: [{ type: 'metrics', items: [{ label: '通过用例', value: '18 / 18' }] }],
            },
          },
          { text: '小满并行汇报：前端流式渲染与增量同步已就绪。', until: releaseCoder },
          '小满汇总结论：前端流式渲染与后端边界单测均已收敛，可按此上线。',
          '单聊收到！我会优先检查流式渲染和气泡自适应布局。',
          '### 单聊优化摘要\n\n已完成自适应软气泡与流式零跳变改造：\n\n```ts\nexport const surface = "rich"\n```\n\n代码会话仍保持无边框文档流。',
        ]),
      )
      const reviewerReplies = join(host.root, 'e2e-reviewer.json')
      await writeFile(
        reviewerReplies,
        JSON.stringify([
          '### 评审结论\n\n已审查完成：逻辑清晰，建议补充一处重试日志，@小满 确认后即可交付。\n\n```ts\nlogger.warn("retry", { attempt })\n```',
          '老周并行汇报：边界单测与并发锁定已全部通过。',
          '收到直插纠偏：已补充重试日志字段。',
          '老周已收到你上传的截图附件并核对完成。',
          '已记下核对结果，方案和边界检查都已完成。',
        ]),
      )

      expect(
        (
          await owner.confirmed('agents', {
            method: 'POST',
            body: {
              id: 'room-coder',
              name: 'Room Coder',
              command: process.execPath,
              args: [FAKE_ACP_AGENT],
              env: { FAKE_ACP_REPLY_QUEUE: coderReplies },
            },
          })
        ).status,
      ).toBe(201)

      expect(
        (
          await owner.confirmed('agents', {
            method: 'POST',
            body: {
              id: 'room-reviewer',
              name: 'Room Reviewer',
              command: process.execPath,
              args: [FAKE_ACP_AGENT],
              env: { FAKE_ACP_REPLY_QUEUE: reviewerReplies },
            },
          })
        ).status,
      ).toBe(201)

      const makeAgent = async (
        name: string,
        harnessId: string,
        description: string,
        avatar: { kind: 'face'; bracket: 'round' | 'curly' | 'square' | 'angle'; eyes: 'dot' | 'arc'; hue: 'pine' | 'wisteria' },
      ) => {
        const res = await owner.request('custom-agents', {
          method: 'POST',
          body: {
            requestId: randomUUID(),
            name,
            description,
            harnessId,
            mode: 'agent',
            instructions: `你是${name}`,
            skills: [],
            avatar,
          },
        })
        expect(res.status).toBeLessThan(300)
      }
      await makeAgent('小满', 'room-coder', '系统实现', { kind: 'face', bracket: 'round', eyes: 'dot', hue: 'pine' })
      await makeAgent('老周', 'room-reviewer', '代码审查', { kind: 'face', bracket: 'curly', eyes: 'arc', hue: 'wisteria' })

      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
      const page = await context.newPage()
      await fullScopeBrowser(page, host, owner, 'Rooms Desktop')

      // Switch to 我的 Agent space.
      await page.getByRole('radio', { name: 'Agent 与聊天室', exact: true }).first().click()
      await page.getByRole('button', { name: '新建聊天室' }).first().waitFor({ state: 'visible' })

      // Open Create Chat Room dialog and create room.
      await page.getByRole('button', { name: '新建聊天室' }).first().click({ timeout: 5_000 })
      const dialog = page.getByRole('dialog', { name: '新建聊天室' })
      await dialog.waitFor({ state: 'visible', timeout: 5_000 })
      await dialog.getByLabel('名称（选填）').fill('桌面端联调')
      await dialog.getByRole('button', { name: '开始聊天' }).click()

      // Room opens immediately with clean empty state & member avatar stack unified into the single 52px desktop titlebar (no stacked empty double bar!).
      await page.getByRole('heading', { name: '桌面端联调' }).waitFor({ state: 'visible', timeout: 5_000 })
      await expect.poll(() => page.locator('.titlebar .agent-room-titlebar-inner').count(), { timeout: 5_000 }).toBe(1)
      expect(await page.locator('.agent-room-header').count()).toBe(0)
      await expect.poll(() => page.getByRole('button', { name: '2 位成员' }).count(), { timeout: 5_000 }).toBe(1)

      // Type `@小` in PromptEditor to trigger autocomplete popup, pick `@小满`, and verify live highlight chip appears inside composer!
      const composer = page.locator('.agent-room-input-wrap [role="textbox"]')
      await composer.click()
      await page.keyboard.type('@小')
      await page.locator('.agent-room-suggest').waitFor()
      await page.keyboard.press('Shift+Enter')
      await expect.poll(() => composer.locator('.cm-line').count()).toBe(2)
      expect(await composer.locator('.prompt-chip').count()).toBe(0)
      await composer.press('ControlOrMeta+a')
      await page.keyboard.type('@小')
      await page.locator('.agent-room-suggest').waitFor({ state: 'visible', timeout: 5_000 })
      await page.locator('.agent-room-suggest-item').first().click({ timeout: 5_000 })
      await page.locator('.agent-room-input-wrap .prompt-chip[data-kind="member"]').first().waitFor({ state: 'visible', timeout: 5_000 })
      await page.keyboard.type('请给出改造方案并交给 ')
      await page.keyboard.type('@老')
      await page.locator('.agent-room-suggest').waitFor({ state: 'visible', timeout: 5_000 })
      await page.locator('.agent-room-suggest-item').first().click({ timeout: 5_000 })
      await expect.poll(() => page.locator('.agent-room-input-wrap .prompt-chip[data-kind="member"]').count(), { timeout: 5_000 }).toBe(2)
      await page.keyboard.type('复核')
      const preview = page.locator('.agent-room-responder-line')
      await expect.poll(() => preview.textContent()).toBe('小满、老周 同时回应')
      await page.screenshot({ path: join(OUT, 'desktop-light-composing-chips.png') })

      // Address only 小满. The second member should start from the Agent's own mention.
      await composer.press('ControlOrMeta+a')
      await page.keyboard.insertText('@小满 请给出改造方案')
      await expect.poll(() => preview.textContent()).toBe('由 小满 回应')
      await page.getByRole('button', { name: '发送' }).click({ timeout: 5_000 })

      // Wait for automatic `@mention` collaboration (`call` -> `return`): 小满 speaks -> 老周 replies -> 小满 follows up with GenUI summary!
      await expect
        .poll(async () => (await page.locator('.agent-room-timeline').textContent()) ?? '', { timeout: 15_000 })
        .toContain('收到，已补全空值边界检查')
      // The tool-only turn has a plain summary in the room and a separate, lazily read document.
      const ui = page.locator('.agent-room-msg-agent .genui-card').filter({ hasText: '边界测试结果' })
      await ui.getByText('18 / 18', { exact: true }).waitFor({ state: 'visible' })

      // Intermediate steps of the 3-step round fold automatically into a 1-line summary while keeping the final conclusion prominent!
      const round1Fold = page.locator('.agent-room-process-fold').first()
      await round1Fold.waitFor({ state: 'visible', timeout: 5_000 })
      expect(await round1Fold.getAttribute('aria-expanded')).toBe('false')
      expect(await round1Fold.textContent()).toContain('经过 2 步协作 · 小满、老周')

      // Capture calm pure-chat view (folded process + prominent conclusion, drawer closed) in light theme!
      await noHorizontalOverflow(page)
      await page.screenshot({ path: join(OUT, 'desktop-light-chat.png') })

      // Expand the folded intermediate steps to verify inline @mention chips and compact vs rich adaptive bubble widths!
      await round1Fold.click()
      await expect.poll(() => round1Fold.getAttribute('aria-expanded')).toBe('true')
      await expect.poll(() => page.locator('.agent-room-msg-agent').count(), { timeout: 5_000 }).toBeGreaterThanOrEqual(3)
      await expect
        .poll(async () => (await page.locator('.agent-room-timeline').textContent()) ?? '', { timeout: 5_000 })
        .toContain('架构方案已整理好')
      await expect
        .poll(async () => (await page.locator('.agent-room-timeline').textContent()) ?? '', { timeout: 5_000 })
        .toContain('已审查完成')
      // Verify inline @mention highlight chips render with per-agent hues in both user bubble AND Agent replies!
      await expect
        .poll(() => page.locator('.agent-room-msg-person .agent-room-mention-chip[data-hue="pine"]').count(), { timeout: 5_000 })
        .toBeGreaterThanOrEqual(1)
      await expect
        .poll(() => page.locator('.agent-room-msg-agent .agent-room-mention-chip').count(), { timeout: 5_000 })
        .toBeGreaterThanOrEqual(2)

      // Verify Variant D Adaptive Soft Bubbles: short chat reply renders compact (< full width),
      // structured Markdown + code fence reply renders rich (full stream reading width).
      const bubbleMetrics = await page.evaluate(() => {
        const stream = document.querySelector<HTMLElement>('.agent-room-stream')
        const compact = document.querySelector<HTMLElement>('.agent-room-agent-bubble[data-surface="compact"]')
        const rich = document.querySelector<HTMLElement>('.agent-room-agent-bubble[data-surface="rich"]')
        if (!stream || !compact || !rich) return null
        return {
          streamWidth: Math.round(stream.getBoundingClientRect().width),
          compactWidth: Math.round(compact.getBoundingClientRect().width),
          richWidth: Math.round(rich.getBoundingClientRect().width),
        }
      })
      expect(bubbleMetrics).not.toBeNull()
      expect(bubbleMetrics!.compactWidth).toBeLessThan(bubbleMetrics!.streamWidth * 0.88)
      expect(bubbleMetrics!.richWidth).toBeGreaterThanOrEqual(bubbleMetrics!.streamWidth - 4)
      await noHorizontalOverflow(page)

      // A later request to summarize must not serialize the two people addressed at the start.
      await composer.click()
      await page.keyboard.type('@小满 @老周 看看这次改动对线上服务的影响，然后让老周汇总一下结论')
      const send = page.getByRole('button', { name: '发送', exact: true })
      for (const { name, width, height } of VISUAL_VIEWPORTS) {
        await page.setViewportSize({ width, height })
        await settleShell(page)
        await expect.poll(() => preview.textContent()).toBe('小满、老周 同时回应')
        for (const theme of ['dark', 'light'] as const) {
          await page.emulateMedia({ colorScheme: theme })
          await reachable(send)
          await noHorizontalOverflow(page, preview)
          await page.screenshot({ path: join(OUT, `room-mentions--${name}--${theme}.png`), animations: 'disabled' })
        }
      }
      // Hold the first reply until the second has arrived, so a sequential dispatch cannot pass.
      const dispatchCard = page.locator('.agent-room-dispatch-card').first()
      try {
        await send.click({ timeout: 5_000 })
        await expect
          .poll(() => page.locator('.agent-room-msg-person .agent-room-mention-chip[data-hue="wisteria"]').count(), { timeout: 5_000 })
          .toBeGreaterThanOrEqual(1)
        await expect
          .poll(async () => (await page.locator('.agent-room-timeline').textContent()) ?? '', { timeout: 10_000 })
          .toContain('老周并行汇报')
        await expect.poll(() => dispatchCard.locator('.agent-room-dispatch-summary').textContent()).toBe('1 进行中 · 1 已完成')
        await page.screenshot({ path: join(OUT, 'room-mentions-in-progress.png'), animations: 'disabled' })
      } finally {
        await writeFile(releaseCoder, '')
      }
      // Rule 1 automatically gathers both parallel replies into 小满's unified conclusion and folds the 2 intermediate parallel turns!
      await expect
        .poll(async () => (await page.locator('.agent-room-timeline').textContent()) ?? '', { timeout: 15_000 })
        .toContain('小满汇总结论')
      const round2Fold = page.locator('.agent-room-process-fold').nth(1)
      await round2Fold.waitFor({ state: 'visible', timeout: 5_000 })
      expect(await round2Fold.getAttribute('aria-expanded')).toBe('false')
      expect(await round2Fold.textContent()).toContain('经过 2 步协作 ·')
      await round2Fold.click()
      await expect.poll(() => round2Fold.getAttribute('aria-expanded')).toBe('true')
      await expect
        .poll(async () => (await page.locator('.agent-room-timeline').textContent()) ?? '', { timeout: 5_000 })
        .toContain('小满并行汇报')
      // Verify the structured multi-agent dispatch orchestration card renders with both rows and no manual synthesize button.
      await dispatchCard.waitFor({ state: 'visible', timeout: 5_000 })
      await expect.poll(() => dispatchCard.locator('.agent-room-dispatch-row').count(), { timeout: 5_000 }).toBe(2)
      expect(await dispatchCard.getByRole('button', { name: '汇总结果' }).count()).toBe(0)

      // Open contextual activity timeline via quiet `查看过程` link on 老周's parallel turn, toggle Steps/Logs, and send private follow-up!
      await page
        .locator('.agent-room-msg-agent')
        .filter({ hasText: '老周并行汇报' })
        .getByRole('button', { name: '查看过程' })
        .click({ timeout: 5_000 })
      const drawer = page.locator('.agent-room-drawer')
      await drawer.waitFor({ state: 'visible', timeout: 5_000 })
      await drawer.locator('.agent-room-side-step').first().waitFor({ state: 'visible', timeout: 5_000 })
      await drawer.getByRole('radio', { name: '日志', exact: true }).click({ timeout: 5_000 })
      await drawer.locator('.agent-room-side-log-line').first().waitFor({ state: 'visible', timeout: 5_000 })
      await drawer.getByRole('radio', { name: '步骤', exact: true }).click({ timeout: 5_000 })

      await drawer.locator('.agent-room-steer-input').fill('优先补充重试日志字段')
      await drawer.getByRole('button', { name: '补充' }).click({ timeout: 5_000 })
      const steerToast = page.locator('.toast').filter({ hasText: '已发给当前成员继续执行' })
      await steerToast.waitFor({ state: 'visible', timeout: 5_000 })
      // Verify toast lifts strictly above the room composer (never overlaps input).
      const [toastBox, composerBox] = await Promise.all([steerToast.boundingBox(), page.locator('.agent-room-composer').boundingBox()])
      expect(toastBox && composerBox && toastBox.y + toastBox.height <= composerBox.y + 1).toBe(true)

      // Mid-task Harness switch from the member popover.
      await page.getByRole('button', { name: '2 位成员' }).click({ timeout: 5_000 })
      await page.getByRole('button', { name: '更换运行方式' }).first().click({ timeout: 5_000 })
      await page.getByRole('button', { name: 'Room Reviewer', exact: true }).click({ timeout: 5_000 })
      await expect
        .poll(async () => (await page.locator('.agent-room-timeline').textContent()) ?? '', { timeout: 5_000 })
        .toContain('运行方式更换为 Room Reviewer')

      // Wait for popover close animation before taking settled screenshots.
      await motionEnded(page)

      // Desktop light screenshot with contextual activity drawer open.
      await noHorizontalOverflow(page)
      await page.screenshot({ path: join(OUT, 'desktop-light.png') })

      // Desktop dark screenshot with drawer open.
      await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'))
      await motionEnded(page)
      await noHorizontalOverflow(page)
      await page.screenshot({ path: join(OUT, 'desktop-dark.png') })

      // The former backing session was retired by handoff. The room still owns the completed card.
      await ui.getByText('18 / 18', { exact: true }).waitFor({ state: 'visible' })
      // Pure dark chat (close panel).
      await page.getByRole('button', { name: '关闭', exact: true }).click()
      await drawer.waitFor({ state: 'hidden', timeout: 5_000 })
      await motionEnded(page)
      await noHorizontalOverflow(page)
      await page.screenshot({ path: join(OUT, 'desktop-dark-chat.png') })

      // Verify room composer exposes BOTH attachment upload (`+`) AND voice dictation microphone buttons,
      // uploads a real PNG image, sends an attachment-only message, and renders `<MessageAttachments>` in the room!
      await page.locator('.agent-room-composer .attachment-button').waitFor({ state: 'visible', timeout: 5_000 })
      await page.locator('.agent-room-composer .composer-microphone').waitFor({ state: 'visible', timeout: 5_000 })
      const samplePng = join(host.root, 'room-sample.png')
      await writeFile(
        samplePng,
        Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'),
      )
      await page.locator('.agent-room-composer input[type="file"]').setInputFiles(samplePng)
      await page.locator('.agent-room-composer .attachment-draft[data-state="ready"]').waitFor({ state: 'visible', timeout: 5_000 })
      await page.screenshot({ path: join(OUT, 'desktop-dark-attachment-staged.png') })
      await page.getByRole('button', { name: '发送' }).click({ timeout: 5_000 })
      await page
        .locator('.agent-room-msg-person .message-attachments .message-attachment')
        .first()
        .waitFor({ state: 'visible', timeout: 5_000 })
      await expect
        .poll(async () => (await page.locator('.agent-room-timeline').textContent()) ?? '', { timeout: 10_000 })
        .toContain('老周已收到你上传的截图附件并核对完成')
      await page.screenshot({ path: join(OUT, 'desktop-dark-attachment-sent.png') })

      // Reply-quote anchor jump: reply to the first Agent message, then click the inline quote button inside the sent
      // bubble and confirm the timeline scrolls to & anchors the original message with `data-anchored`.
      const firstAgentMsg = page.locator('.agent-room-msg-agent').first()
      const firstAgentId = (await firstAgentMsg.getAttribute('data-room-message-id'))!
      expect(firstAgentId).toBeTruthy()
      await firstAgentMsg.hover()
      await firstAgentMsg.getByRole('button', { name: '引用', exact: true }).click({ timeout: 5_000 })
      await page.locator('.agent-room-reply-bar').waitFor({ state: 'visible', timeout: 5_000 })
      await composer.click()
      const revisitRoom = async () => {
        const chats = page.locator('#session-navigation .unified-chats-section')
        await chats.locator('button[data-agent-id]').filter({ hasText: '小满' }).first().click()
        await page.getByRole('textbox', { name: '给小满发消息', exact: true }).waitFor({ timeout: 5000 })
        await chats.locator('button.agent-room-nav-row').filter({ hasText: '桌面端联调' }).click()
        await composer.waitFor()
      }
      await page.keyboard.type('好的收到，已核对')
      await revisitRoom()
      await page.locator('.agent-room-reply-bar').waitFor({ timeout: 5000 })
      await expect.poll(() => composer.textContent()).toContain('好的收到，已核对')
      await page.getByRole('button', { name: '发送' }).click({ timeout: 5_000 })
      const inlineQuote = page.locator('button.agent-room-quote-inline').last()
      await inlineQuote.waitFor({ state: 'visible', timeout: 5_000 })
      await inlineQuote.click()
      await expect
        .poll(() => page.locator(`[data-room-message-id="${firstAgentId}"]`).getAttribute('data-anchored'), { timeout: 5_000 })
        .toBeTruthy()
      await expect
        .poll(
          async () =>
            page.evaluate(id => {
              const scroller = document.querySelector<HTMLElement>('.agent-room-timeline')
              const target = document.querySelector<HTMLElement>(`[data-room-message-id="${id}"]`)
              if (!scroller || !target) return false
              const sr = scroller.getBoundingClientRect()
              const tr = target.getBoundingClientRect()
              return tr.top >= sr.top - 8 && tr.top < sr.bottom - 20
            }, firstAgentId),
          { timeout: 5_000 },
        )
        .toBe(true)
      await page.screenshot({ path: join(OUT, 'desktop-dark-quote-anchored.png') })
      const readingOffset = () =>
        firstAgentMsg.evaluate(element => {
          const viewport = element.closest('.agent-room-timeline')!
          return Math.round(element.getBoundingClientRect().top - viewport.getBoundingClientRect().top)
        })
      // Let the native smooth jump finish before recording the user's reading position.
      await page.locator('.agent-room-timeline').evaluate(async node => {
        let stable = 0
        let previous = node.scrollTop
        while (stable < 4) {
          await new Promise(requestAnimationFrame)
          stable = previous === node.scrollTop ? stable + 1 : 0
          previous = node.scrollTop
        }
      })
      const previousOffset = await readingOffset()
      await revisitRoom()
      await expect.poll(async () => Math.abs((await readingOffset()) - previousOffset)).toBeLessThanOrEqual(2)

      // Governance assertions: ZERO spurious notifications on the Bell badge, ZERO leaked room sessions in Code sidebar,
      // and in 我的 Agent the left-sidebar toggle sits on the LEFT inside `.titlebar-lead` (never stranded on the far right),
      // while the right-side toggle genuinely opens the room's right process/diff drawer.
      await expect.poll(() => page.locator('[data-testid="notification-center-trigger"] .ui-count').count(), { timeout: 5_000 }).toBe(0)
      const roomTitlebar = await page.evaluate(() => ({
        leadToggle: document.querySelectorAll('.titlebar-lead button[aria-label="收起侧栏"]').length,
        paneToggle: document.querySelectorAll('.workbench-pane-controls button[aria-label="收起侧栏"]').length,
      }))
      expect(roomTitlebar).toEqual({ leadToggle: 1, paneToggle: 0 })
      const roomRightPanel = page.getByRole('button', { name: '展开侧边面板', exact: true })
      await roomRightPanel.waitFor({ state: 'visible', timeout: 5_000 })
      await roomRightPanel.click()
      await drawer.waitFor({ state: 'visible', timeout: 5_000 })
      await drawer.getByRole('button', { name: /^room-sample.png/u }).waitFor({ state: 'visible', timeout: 5000 })
      await motionEnded(page)
      expect(await drawer.getByText('完整会话', { exact: true }).count()).toBe(0)
      // Verify the right drawer can be dragged wider via its ResizeHandle, persists across reopen, and resets on double-click.
      const handle = drawer.getByRole('separator', { name: '调整右侧面板宽度', exact: true })
      await handle.waitFor({ state: 'visible', timeout: 5_000 })
      const initialWidth = Math.round((await drawer.boundingBox())!.width)
      expect(initialWidth).toBe(360)
      const widen = async (separator: Locator, delta: number) => {
        const box = (await separator.boundingBox())!
        const x = box.x + box.width / 2
        const y = box.y + box.height / 2
        await page.mouse.move(x, y)
        await page.mouse.down()
        await page.mouse.move(x - delta, y, { steps: 6 })
        await page.mouse.up()
      }
      // While a handle is dragged the timeline keeps its width and its lines. The release reflows it once, moves
      // nothing sideways, and leaves a reader at the newest message there.
      const timeline = page.locator('.agent-room-timeline')
      const fromNewest = () => timeline.evaluate(element => element.scrollHeight - element.scrollTop - element.clientHeight)
      await timeline.evaluate(element => element.scrollTo(0, element.scrollHeight))
      await expect.poll(fromNewest).toBeLessThanOrEqual(1)
      const stream = page.locator('.agent-room-stream')
      const grip = (await handle.boundingBox())!
      const [gripX, gripY] = [grip.x + grip.width / 2, grip.y + grip.height / 2]
      const before = (await timeline.boundingBox())!.width
      await page.mouse.move(gripX, gripY)
      await page.mouse.down()
      await page.mouse.move(gripX - 220, gripY, { steps: 6 })
      expect(await timeline.getAttribute('data-hold-width')).toBe('')
      expect((await timeline.boundingBox())!.width).toBe(before)
      const dragged = (await stream.boundingBox())!
      await page.mouse.up()
      await expect.poll(() => timeline.getAttribute('data-hold-width')).toBeNull()
      await motionEnded(page)
      const released = (await stream.boundingBox())!
      expect(Math.abs(released.x - dragged.x)).toBeLessThanOrEqual(1)
      expect((await timeline.boundingBox())!.width).toBeLessThan(before)
      await expect.poll(fromNewest).toBeLessThanOrEqual(1)
      const widenedWidth = Math.round((await drawer.boundingBox())!.width)
      expect(widenedWidth).toBeGreaterThanOrEqual(initialWidth + 200)
      await page.screenshot({ path: join(OUT, 'desktop-dark-drawer-resized.png') })
      await page.emulateMedia({ colorScheme: 'light' })
      await page.screenshot({ path: join(OUT, 'desktop-light-drawer-resized.png') })
      await page.emulateMedia({ colorScheme: 'dark' })
      // A system theme flip suppresses every transition for two frames, including the drawer's width and opacity.
      await settleShell(page)
      await page.locator(':root[data-theme-switching]').waitFor({ state: 'detached' })
      // Close and reopen: smooth track slide + fade without inner reflow, warm cache (zero duplicate /files fetch), and persisted width.
      let roomFilesReads = 0
      const countFilesRead = (req: { url(): string }) => {
        if (new URL(req.url()).pathname.endsWith('/files')) roomFilesReads += 1
      }
      page.on('request', countFilesRead)
      try {
        const closeSamples = await page.getByRole('button', { name: '收起侧边面板', exact: true }).evaluate(
          toggle =>
            new Promise<Array<{ slotWidth: number; drawerWidth: number; opacity: number }>>(done => {
              const slot = document.querySelector<HTMLElement>('.agent-room-drawer-slot')!
              const panel = slot.querySelector<HTMLElement>('.agent-room-drawer')!
              const frames: Array<{ slotWidth: number; drawerWidth: number; opacity: number }> = []
              const record = () => {
                frames.push({
                  slotWidth: Math.round(slot.getBoundingClientRect().width),
                  drawerWidth: Math.round(panel.getBoundingClientRect().width),
                  opacity: Number(getComputedStyle(panel).opacity),
                })
              }
              record()
              const end = performance.now() + 260
              const tick = () => {
                record()
                if (performance.now() < end) requestAnimationFrame(tick)
                else done(frames)
              }
              ;(toggle as HTMLElement).click()
              requestAnimationFrame(tick)
            }),
        )
        await drawer.waitFor({ state: 'hidden', timeout: 5_000 })
        expect(closeSamples[0]?.slotWidth).toBe(widenedWidth)
        expect(closeSamples.at(-1)?.slotWidth).toBe(0)
        expect(closeSamples.some(frame => frame.slotWidth > 0 && frame.slotWidth < widenedWidth)).toBe(true)
        expect(closeSamples.some(frame => frame.opacity > 0 && frame.opacity < 1)).toBe(true)
        expect(closeSamples.every(frame => frame.drawerWidth === widenedWidth)).toBe(true)
        const closedDrawerState = await page.evaluate(() => {
          const slot = document.querySelector<HTMLElement>('.agent-room-drawer-slot')!
          const panel = slot.querySelector<HTMLElement>('.agent-room-drawer')!
          return {
            inert: slot.inert,
            slotWidth: Math.round(slot.getBoundingClientRect().width),
            contentVisibility: getComputedStyle(panel).contentVisibility,
          }
        })
        expect(closedDrawerState).toEqual({ inert: true, slotWidth: 0, contentVisibility: 'hidden' })
        await roomRightPanel.click()
        await drawer.waitFor({ state: 'visible', timeout: 5_000 })
        await drawer.getByRole('button', { name: /^room-sample.png/u }).waitFor({ state: 'visible', timeout: 5_000 })
        await motionEnded(page)
        expect(roomFilesReads).toBe(0)
        expect(Math.round((await drawer.boundingBox())!.width)).toBe(widenedWidth)
      } finally {
        page.off('request', countFilesRead)
      }
      // On a wide screen 1800px exceeds both the old 1200px cap and 72% of the room.
      const desktop = page.viewportSize()!
      const wide = { width: 2560, height: desktop.height }
      await page.setViewportSize(wide)
      await settleShell(page)
      await widen(handle, 1800 - widenedWidth)
      await expect.poll(() => drawer.evaluate(el => el.getBoundingClientRect().width)).toBe(1800)
      await page.screenshot({ path: join(OUT, 'desktop-dark-room-wide-2560.png') })
      await handle.dblclick()
      expect(Math.round((await drawer.boundingBox())!.width)).toBe(initialWidth)
      await page.setViewportSize(desktop)
      await settleShell(page)
      await page.getByRole('button', { name: '收起侧边面板', exact: true }).click()
      await drawer.waitFor({ state: 'hidden', timeout: 5_000 })
      await page.keyboard.press('Meta+Shift+Digit1')
      await page.waitForTimeout(200)
      const codeTitlebar = await page.evaluate(() => ({
        leadToggle: document.querySelectorAll('.titlebar-lead button[aria-label="收起侧栏"]').length,
        paneToggle: document.querySelectorAll('.workbench-pane-controls button[aria-label="收起侧栏"]').length,
      }))
      expect(codeTitlebar).toEqual({ leadToggle: 1, paneToggle: 0 })
      expect(await page.locator('aside').filter({ hasText: '桌面端联调 ·' }).count()).toBe(0)
      expect(await page.locator('.titlebar .agent-room-titlebar-inner').count()).toBe(0)
      await page.getByRole('radio', { name: 'Agent 与聊天室', exact: true }).first().click()
      await page
        .locator('aside')
        .getByRole('button', { name: /桌面端联调/u })
        .first()
        .click({ timeout: 5_000 })
      await page.getByRole('heading', { name: '桌面端联调' }).waitFor({ state: 'visible', timeout: 5_000 })
      await expect.poll(() => page.locator('.titlebar .agent-room-titlebar-inner').count(), { timeout: 5_000 }).toBe(1)

      // Unified 52px header parity: Group Chat Room and Single Personal Agent share the exact same desktop height,
      // 32px left avatar anchor, title typography, and single-row midline with top-right window controls.
      const roomHeaderMetrics = await page.evaluate(() => {
        const bar = document.querySelector<HTMLElement>('.titlebar .titlebar-page:has(.agent-room-titlebar-inner)')!
        const avatar = bar.querySelector<HTMLElement>('.agent-room-header-avatar')!
        const title = bar.querySelector<HTMLElement>('.agent-room-title')!
        const stack = bar.querySelector<HTMLElement>('.agent-room-avatar-stack')!
        const views = document.querySelector<HTMLElement>('.titlebar .titlebar-views')!
        const barRect = bar.getBoundingClientRect()
        const avatarRect = avatar.getBoundingClientRect()
        const stackRect = stack.getBoundingClientRect()
        const viewsRect = views.getBoundingClientRect()
        return {
          height: Math.round(barRect.height),
          avatarSize: Math.round(avatarRect.width),
          avatarLeft: Math.round(avatarRect.left),
          titleSize: getComputedStyle(title).fontSize,
          identityText: bar.querySelector('.agent-room-identity-text')?.textContent ?? '',
          stackMidY: Math.round(stackRect.top + stackRect.height / 2),
          viewsMidY: Math.round(viewsRect.top + viewsRect.height / 2),
        }
      })
      expect(Math.abs(roomHeaderMetrics.height - 52)).toBeLessThanOrEqual(2)
      expect(roomHeaderMetrics.avatarSize).toBe(32)
      // The avatar stack is the one place that says who is in the room.
      expect(roomHeaderMetrics.identityText).not.toContain('小满')
      expect(Math.abs(roomHeaderMetrics.stackMidY - roomHeaderMetrics.viewsMidY)).toBeLessThanOrEqual(3)

      // Collapsing the sidebar steps the Group Chat Room header cleanly to row 2 below the shut titlebar (matching Single Agent).
      await page.getByRole('button', { name: '收起侧栏', exact: true }).click()
      await expect.poll(() => page.locator('.titlebar .agent-room-titlebar-inner').count(), { timeout: 5_000 }).toBe(0)
      await expect.poll(() => page.locator('.agent-room-header').count(), { timeout: 5_000 }).toBe(1)
      await page.getByRole('button', { name: '展开侧栏', exact: true }).click()
      await expect.poll(() => page.locator('.titlebar .agent-room-titlebar-inner').count(), { timeout: 5_000 }).toBe(1)

      // Switch to a Single Personal Agent and confirm pixel-level header parity + Variant D 1:1 DM Soft Bubble.
      await page.locator('aside button[data-agent-id]').filter({ hasText: '小满' }).first().click({ timeout: 5_000 })
      await page.locator('.topbar-frame .agent-frame-who').first().waitFor({ state: 'visible', timeout: 5_000 })
      await page.screenshot({ path: join(OUT, 'desktop-dark-single-agent.png') })
      const dmInput = page.locator('.agent-chat-composer [role="textbox"]').first()
      await dmInput.waitFor({ state: 'visible', timeout: 5_000 })
      await dmInput.click()
      await page.keyboard.type('帮我核对下单聊自适应气泡效果')
      await page.locator('.agent-chat-composer').getByRole('button', { name: '发送' }).click({ timeout: 5_000 })
      await page.locator('.turn-reply[data-personal] .agent-dm-bubble').first().waitFor({ state: 'visible', timeout: 10_000 })
      await expect
        .poll(async () => (await page.locator('.turn-reply[data-personal] .agent-dm-bubble').first().textContent()) ?? '', {
          timeout: 10_000,
        })
        .toContain('单聊收到')
      const dmSurface = await page.locator('.turn-reply[data-personal] .agent-dm-bubble').first().getAttribute('data-surface')
      expect(dmSurface).toBe('compact')
      // Send a second 1:1 DM turn returning rich Markdown + fenced code and verify full-width rich soft bubble.
      const followInput = page.locator('.composer [role="textbox"]').first()
      await followInput.waitFor({ state: 'visible', timeout: 5_000 })
      await followInput.click()
      await page.keyboard.type('把单聊气泡改造的完整代码示例也发我看看')
      await page.locator('.composer').getByRole('button', { name: '发送' }).click({ timeout: 5_000 })
      await expect
        .poll(() => page.locator('.turn-reply[data-personal] .agent-dm-bubble[data-surface="rich"]').count(), { timeout: 10_000 })
        .toBe(1)
      const dmMetrics = await page.evaluate(() => {
        const turn = document.querySelector<HTMLElement>('.turn-reply[data-personal]')
        const compact = document.querySelector<HTMLElement>('.turn-reply[data-personal] .agent-dm-bubble[data-surface="compact"]')
        const rich = document.querySelector<HTMLElement>('.turn-reply[data-personal] .agent-dm-bubble[data-surface="rich"]')
        if (!turn || !compact || !rich) return null
        return {
          colWidth: Math.round(turn.getBoundingClientRect().width),
          compactWidth: Math.round(compact.getBoundingClientRect().width),
          richWidth: Math.round(rich.getBoundingClientRect().width),
        }
      })
      expect(dmMetrics).not.toBeNull()
      expect(dmMetrics!.compactWidth).toBeLessThan(dmMetrics!.colWidth * 0.88)
      expect(dmMetrics!.richWidth).toBeGreaterThanOrEqual(dmMetrics!.colWidth - 4)
      await noHorizontalOverflow(page)
      await page.screenshot({ path: join(OUT, 'desktop-dark-dm-bubble.png') })
      await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'))
      await motionEnded(page)
      await page.screenshot({ path: join(OUT, 'desktop-light-dm-bubble.png') })
      await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'))
      await motionEnded(page)
      const agentHeaderMetrics = await page.evaluate(() => {
        const bar = document.querySelector<HTMLElement>('.topbar-frame')!
        const avatar = bar.querySelector<HTMLElement>('.agent-frame-who .agent-avatar')!
        const name = bar.querySelector<HTMLElement>('.agent-frame-name')!
        const tabs = bar.querySelector<HTMLElement>('.agent-view-switch')!
        const views = document.querySelector<HTMLElement>('.titlebar .titlebar-views')!
        const barRect = bar.getBoundingClientRect()
        const avatarRect = avatar.getBoundingClientRect()
        const tabsRect = tabs.getBoundingClientRect()
        const viewsRect = views.getBoundingClientRect()
        return {
          height: Math.round(barRect.height),
          avatarSize: Math.round(avatarRect.width),
          avatarLeft: Math.round(avatarRect.left),
          titleSize: getComputedStyle(name).fontSize,
          tabsMidY: Math.round(tabsRect.top + tabsRect.height / 2),
          viewsMidY: Math.round(viewsRect.top + viewsRect.height / 2),
          tabsRight: Math.round(tabsRect.right),
          viewsLeft: Math.round(viewsRect.left),
        }
      })
      expect(Math.abs(agentHeaderMetrics.height - roomHeaderMetrics.height)).toBeLessThanOrEqual(2)
      expect(agentHeaderMetrics.avatarSize).toBe(roomHeaderMetrics.avatarSize)
      expect(Math.abs(agentHeaderMetrics.avatarLeft - roomHeaderMetrics.avatarLeft)).toBeLessThanOrEqual(2)
      expect(agentHeaderMetrics.titleSize).toBe(roomHeaderMetrics.titleSize)
      expect(Math.abs(agentHeaderMetrics.tabsMidY - agentHeaderMetrics.viewsMidY)).toBeLessThanOrEqual(3)
      expect(agentHeaderMetrics.tabsRight).toBeLessThan(agentHeaderMetrics.viewsLeft)

      // Single Agent profile right drawer: smooth slide/fade enter & exit while holding inner layout width constant
      // across both active 1:1 DM (`.inspector-column > ... > .agent-profile-slot`) and Agent home (`.agent-chat-profile-slot`).
      const verifyProfileDrawerExit = async (slotSelector: string, panelSelector: string) => {
        await page.locator('.topbar-frame').getByRole('button', { name: '小满 的资料', exact: true }).click()
        const dmProfile = page.getByRole('region', { name: '小满 的资料', exact: true })
        await dmProfile.waitFor({ state: 'visible', timeout: 5_000 })
        await motionEnded(page)
        if (slotSelector === '.inspector-column') {
          // Closing the profile mid-drag must not overwrite the width of the session inspector.
          const prefs = () => page.evaluate(() => JSON.parse(localStorage.getItem('latch.preferences')!))
          const sessionPanel = (await prefs()).rightPanel
          const edge = (await page.locator('.inspector-resize').boundingBox())!
          const y = edge.y + edge.height / 2
          await page.mouse.move(edge.x + 3, y)
          await page.mouse.down()
          await page.mouse.move(edge.x + 3 - 180, y, { steps: 6 })
          await page.keyboard.press('Alt+Shift+b')
          await dmProfile.waitFor({ state: 'hidden' })
          await page.mouse.up()
          expect((await prefs()).rightPanel).toEqual(sessionPanel)
          expect((await prefs()).agentProfileWidth).toBe(580)
          await page.keyboard.press('Alt+Shift+b')
          await dmProfile.waitFor()
          await motionEnded(page)
          expect((await page.locator(slotSelector).boundingBox())!.width).toBe(580)
        } else {
          await page.setViewportSize(wide)
          await settleShell(page)
          const separator = page.getByRole('separator', { name: '调整 Agent 资料栏宽度', exact: true })
          const width = () => page.locator(slotSelector).evaluate(el => el.getBoundingClientRect().width)
          await expect.poll(width).toBe(580)
          await widen(separator, 1220)
          await expect.poll(width).toBe(1800)
          await page.setViewportSize(desktop)
          await settleShell(page)
          await separator.click()
          await page.setViewportSize(wide)
          await settleShell(page)
          await expect.poll(width).toBe(1800)
          await separator.press('Shift+ArrowRight')
          await expect.poll(width).toBe(1768)
          await page.screenshot({ path: join(OUT, 'desktop-dark-profile-wide-2560.png') })
          await separator.press('End')
          await expect.poll(() => page.locator('.agent-chat-main').evaluate(el => el.getBoundingClientRect().width)).toBe(440)
          await separator.dblclick()
          await expect.poll(width).toBe(400)
          await page.setViewportSize(desktop)
          await settleShell(page)
          await motionEnded(page)
        }
        const expectedPanelWidth = await page.locator(panelSelector).evaluate(el => Math.round(el.getBoundingClientRect().width))
        const expectedSlotWidth = await page.locator(slotSelector).evaluate(el => Math.round(el.getBoundingClientRect().width))
        expect(expectedPanelWidth).toBeGreaterThan(280)
        const samples = await dmProfile.getByRole('button', { name: '关闭资料', exact: true }).evaluate(
          (closeBtn, { slotSel, panelSel }) =>
            new Promise<Array<{ slotWidth: number; panelWidth: number; opacity: number }>>(done => {
              const slot = document.querySelector<HTMLElement>(slotSel)!
              const panel = document.querySelector<HTMLElement>(panelSel)!
              const frames: Array<{ slotWidth: number; panelWidth: number; opacity: number }> = []
              const record = () => {
                if (!slot.isConnected || !panel.isConnected) return
                frames.push({
                  slotWidth: Math.round(slot.getBoundingClientRect().width),
                  panelWidth: Math.round(panel.getBoundingClientRect().width),
                  opacity: Number(getComputedStyle(panel).opacity),
                })
              }
              record()
              const end = performance.now() + 260
              const tick = () => {
                record()
                if (performance.now() < end && panel.isConnected) requestAnimationFrame(tick)
                else done(frames)
              }
              ;(closeBtn as HTMLElement).click()
              requestAnimationFrame(tick)
            }),
          { slotSel: slotSelector, panelSel: panelSelector },
        )
        await dmProfile.waitFor({ state: 'detached', timeout: 5_000 })
        expect(samples[0]?.slotWidth).toBe(expectedSlotWidth)
        expect(samples.some(frame => frame.slotWidth > 0 && frame.slotWidth < expectedSlotWidth)).toBe(true)
        expect(samples.some(frame => frame.opacity > 0 && frame.opacity < 1)).toBe(true)
        expect(samples.every(frame => frame.panelWidth === expectedPanelWidth)).toBe(true)
      }
      await verifyProfileDrawerExit('.inspector-column', '.inspector-column .agent-profile-slot')

      // Unified right-panel governance on Personal Agent 1:1 chat: no leaked Code git/terminal controls, and top-right
      // 侧边面板 stays synced with 资料 (one click opens 资料, one click closes the open 资料 drawer without swapping to an empty launcher).
      const sidePanelToggle = page.locator('.titlebar-views').getByRole('button', { name: '侧边面板', exact: true })
      const whoButton = page.locator('.topbar-frame').getByRole('button', { name: '小满 的资料', exact: true })
      expect(await page.locator('.topbar-frame').getByRole('button', { name: '改动', exact: true }).count()).toBe(0)
      expect(await page.locator('.titlebar-views').getByRole('button', { name: '终端', exact: true }).count()).toBe(0)
      await expect.poll(() => sidePanelToggle.getAttribute('aria-pressed')).toBe('false')
      await whoButton.click()
      const dmProfile = page.getByRole('region', { name: '小满 的资料', exact: true })
      await dmProfile.waitFor({ state: 'visible', timeout: 5_000 })
      await expect.poll(() => whoButton.getAttribute('aria-expanded')).toBe('true')
      await expect.poll(() => sidePanelToggle.getAttribute('aria-pressed')).toBe('true')
      await sidePanelToggle.click()
      await dmProfile.waitFor({ state: 'detached', timeout: 5_000 })
      await expect.poll(() => sidePanelToggle.getAttribute('aria-pressed')).toBe('false')
      expect(await page.locator('.panel-empty').filter({ visible: true }).count()).toBe(0)
      await sidePanelToggle.click()
      await dmProfile.waitFor({ state: 'visible', timeout: 5_000 })
      await expect.poll(() => sidePanelToggle.getAttribute('aria-pressed')).toBe('true')
      // Session inspection panels remain reachable via 「+」 without Code-only 终端/改动/交付, and closing the last tab returns to 资料.
      await dmProfile.getByRole('button', { name: '打开面板', exact: true }).click()
      expect(await page.getByRole('menuitem', { name: '改动', exact: true }).count()).toBe(0)
      expect(await page.getByRole('menuitem', { name: '交付', exact: true }).count()).toBe(0)
      expect(await page.getByRole('menuitem', { name: '终端', exact: true }).count()).toBe(0)
      await page.getByRole('menuitem', { name: '上下文', exact: true }).click()
      const contextTab = page.locator('.inspector-column').getByRole('tab', { name: '上下文', exact: true })
      await contextTab.waitFor({ state: 'visible' })
      await contextTab.hover()
      await page.locator('.inspector-column').getByRole('button', { name: '关闭上下文', exact: true }).click()
      await dmProfile.waitFor({ state: 'visible', timeout: 5_000 })
      await motionEnded(page)
      // After WorkspacePanel's exit presence settles, ⌥⇧T (browser panel-add) still reaches AgentProfile's live 「+」 trigger.
      await page.keyboard.press('Alt+Shift+KeyT')
      await page.getByRole('menuitem', { name: '上下文', exact: true }).waitFor({ state: 'visible', timeout: 5_000 })
      await page.keyboard.press('Escape')
      await page.getByRole('menuitem', { name: '上下文', exact: true }).waitFor({ state: 'hidden', timeout: 5_000 })
      await sidePanelToggle.click()
      await dmProfile.waitFor({ state: 'detached', timeout: 5_000 })

      await page.locator('.topbar-frame').getByRole('radio', { name: '主页', exact: true }).click()
      await verifyProfileDrawerExit('.agent-chat-profile-slot', '.agent-chat-profile-slot > .agent-chat-profile')
      await sidePanelToggle.click()
      await dmProfile.waitFor({ state: 'visible', timeout: 5_000 })
      await expect.poll(() => sidePanelToggle.getAttribute('aria-pressed')).toBe('true')
      await sidePanelToggle.click()
      await dmProfile.waitFor({ state: 'detached', timeout: 5_000 })
      await expect.poll(() => sidePanelToggle.getAttribute('aria-pressed')).toBe('false')

      // Return to the room for rename + responsive checks.
      await page
        .locator('aside')
        .getByRole('button', { name: /桌面端联调/u })
        .first()
        .click({ timeout: 5_000 })
      await page.getByRole('heading', { name: '桌面端联调' }).waitFor({ state: 'visible', timeout: 5_000 })
      await expect.poll(() => page.locator('.titlebar .agent-room-titlebar-inner').count(), { timeout: 5_000 }).toBe(1)

      // Rename the room inline from the sidebar row menu and verify both sidebar and header update.
      const roomNavRow = page.locator('.agent-room-nav-item').filter({ hasText: '桌面端联调' }).first()
      await roomNavRow.hover()
      await roomNavRow.getByRole('button', { name: '更多操作：桌面端联调' }).click({ timeout: 5_000 })
      await page.getByRole('menuitem', { name: '重命名', exact: true }).click({ timeout: 5_000 })
      const titleField = page.locator('.agent-room-nav-item[data-renaming] input.session-title-field')
      await titleField.waitFor({ state: 'visible', timeout: 5_000 })
      await page.screenshot({ path: join(OUT, 'desktop-dark-sidebar-rename.png') })
      await titleField.fill('联调总控室')
      await titleField.press('Enter')
      await page.getByRole('heading', { name: '联调总控室' }).waitFor({ state: 'visible', timeout: 5_000 })
      await page.locator('.agent-room-nav-item').filter({ hasText: '联调总控室' }).first().waitFor({ state: 'visible', timeout: 5_000 })

      // Tablet viewport layout check.
      await page.setViewportSize({ width: 900, height: 760 })
      await noHorizontalOverflow(page)
      await page.screenshot({ path: join(OUT, 'tablet-dark.png') })

      // Mobile viewport layout check.
      await page.setViewportSize({ width: 390, height: 844 })
      await noHorizontalOverflow(page)
      await page.screenshot({ path: join(OUT, 'phone-dark.png') })

      await context.close()
    } finally {
      await browser.close()
      await host.close()
    }
  },
)

it(
  'keeps New Agent Step 1 completely free of outer vertical scroll jitter on tall screens while expanding the Harness picker smoothly',
  SLOW,
  async () => {
    const host = await startTestHost({ demo: true })
    const browser = await chromium.launch(browserLaunchOptions())
    await mkdir(OUT, { recursive: true })
    try {
      const owner = await host.enroll({ listener: 'unix' })
      // Register 8 extra ACP Harnesses so Step 1 has a realistic multi-row Harness list (10+ cards).
      for (let i = 1; i <= 8; i += 1) {
        expect(
          (
            await owner.confirmed('agents', {
              method: 'POST',
              body: {
                id: `harness-opt-${i}`,
                name: `Engine Option ${i}`,
                command: process.execPath,
                args: [FAKE_ACP_AGENT],
              },
            })
          ).status,
        ).toBe(201)
      }

      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
      const page = await context.newPage()
      await fullScopeBrowser(page, host, owner, 'New Agent Viewport Check')

      await page.getByRole('radio', { name: 'Agent 与聊天室', exact: true }).first().click()
      await page.getByRole('button', { name: '新建 Agent' }).first().click({ timeout: 5_000 })
      await page.locator('.helper-create[data-step="1"] .helper-cards-frame').waitFor({ state: 'visible', timeout: 5_000 })

      const measure = () =>
        page.evaluate(() => {
          const scroll = document.querySelector<HTMLElement>('.agents-page[data-view="new"] .settings-scroll')
          const frame = document.querySelector<HTMLElement>('.helper-create[data-step="1"] .helper-cards-frame')
          return {
            outerOverflow: scroll ? scroll.scrollHeight - scroll.clientHeight : -1,
            frameHeight: frame ? Math.round(frame.getBoundingClientRect().height) : 0,
            frameOverflow: frame ? frame.scrollHeight - frame.clientHeight : -1,
          }
        })

      // At 1440x900: outer page has ZERO vertical overflow/jitter while the Harness frame scrolls internally!
      const at900 = await measure()
      expect(at900.outerOverflow).toBeLessThanOrEqual(1)
      expect(at900.frameHeight).toBeGreaterThanOrEqual(140)
      await noHorizontalOverflow(page)
      await page.screenshot({ path: join(OUT, 'new-agent-1440x900.png') })

      // At 1440x1150: Harness frame expands smoothly to use the taller viewport with ZERO outer overflow!
      await page.setViewportSize({ width: 1440, height: 1150 })
      await page.waitForTimeout(100)
      const at1150 = await measure()
      expect(at1150.outerOverflow).toBeLessThanOrEqual(1)
      expect(at1150.frameHeight).toBeGreaterThan(at900.frameHeight)
      await page.screenshot({ path: join(OUT, 'new-agent-1440x1150.png') })

      // Dragging the instructions textarea taller at 1440x900 must grow the page smoothly downward into
      // .settings-scroll without shrinking the Harness picker, pushing the top up, or overlapping labels.
      await page.setViewportSize({ width: 1440, height: 900 })
      await page.waitForTimeout(100)
      const beforeDrag = await page.evaluate(() => {
        const frame = document.querySelector<HTMLElement>('.helper-create[data-step="1"] .helper-cards-frame')!
        const foot = document.querySelector<HTMLElement>('.helper-create[data-step="1"] .helper-engine-foot')!
        const label = document.querySelector<HTMLElement>('.helper-instructions-field .ui-field-label')!
        const textarea = document.querySelector<HTMLTextAreaElement>('.helper-instructions-field textarea')!
        return {
          frameTop: Math.round(frame.getBoundingClientRect().top),
          frameHeight: Math.round(frame.getBoundingClientRect().height),
          footBottom: Math.round(foot.getBoundingClientRect().bottom),
          labelTop: Math.round(label.getBoundingClientRect().top),
          textareaTop: Math.round(textarea.getBoundingClientRect().top),
        }
      })
      await page.evaluate(() => {
        document.documentElement.setAttribute('data-theme', 'dark')
        const textarea = document.querySelector<HTMLTextAreaElement>('.helper-instructions-field textarea')!
        textarea.style.height = '380px'
      })
      await page.waitForTimeout(80)
      const afterDrag = await page.evaluate(() => {
        const scroll = document.querySelector<HTMLElement>('.agents-page[data-view="new"] .settings-scroll')!
        const frame = document.querySelector<HTMLElement>('.helper-create[data-step="1"] .helper-cards-frame')!
        const foot = document.querySelector<HTMLElement>('.helper-create[data-step="1"] .helper-engine-foot')!
        const label = document.querySelector<HTMLElement>('.helper-instructions-field .ui-field-label')!
        const textarea = document.querySelector<HTMLTextAreaElement>('.helper-instructions-field textarea')!
        return {
          outerOverflow: scroll.scrollHeight - scroll.clientHeight,
          frameTop: Math.round(frame.getBoundingClientRect().top),
          frameHeight: Math.round(frame.getBoundingClientRect().height),
          footBottom: Math.round(foot.getBoundingClientRect().bottom),
          labelTop: Math.round(label.getBoundingClientRect().top),
          textareaTop: Math.round(textarea.getBoundingClientRect().top),
          textareaHeight: Math.round(textarea.getBoundingClientRect().height),
        }
      })
      expect(afterDrag.textareaHeight).toBeGreaterThanOrEqual(370)
      expect(afterDrag.outerOverflow).toBeGreaterThan(200)
      expect(Math.abs(afterDrag.frameTop - beforeDrag.frameTop)).toBeLessThanOrEqual(1)
      expect(Math.abs(afterDrag.frameHeight - beforeDrag.frameHeight)).toBeLessThanOrEqual(1)
      expect(Math.abs(afterDrag.labelTop - beforeDrag.labelTop)).toBeLessThanOrEqual(1)
      expect(Math.abs(afterDrag.textareaTop - beforeDrag.textareaTop)).toBeLessThanOrEqual(1)
      expect(afterDrag.footBottom).toBeLessThanOrEqual(afterDrag.labelTop)
      await page.screenshot({ path: join(OUT, 'new-agent-textarea-resized-dark.png') })

      await context.close()
    } finally {
      await browser.close()
      await host.close()
    }
  },
)

it('retries the same room message once after switching rooms and retains only a check after reload', async () => {
  const host = await startTestHost({ demo: true, hostName: '工作 Mac' })
  const browser = await chromium.launch(browserLaunchOptions())
  const page = await browser.newPage({
    locale: 'zh-CN',
    viewport: { width: 1440, height: 900 },
    reducedMotion: 'reduce',
    colorScheme: 'light',
  })
  page.setDefaultTimeout(8000)
  try {
    await mkdir(OUT, { recursive: true })
    const owner = await host.enroll({ listener: 'unix' })
    const agent = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: { requestId: randomUUID(), name: '联调助手', harnessId: 'standard', mode: 'agent', skills: [] },
    })
    const create = (title: string) =>
      owner.json<{ room: AgentRoomDetail }>('agent-rooms', {
        method: 'POST',
        body: { requestId: randomUUID(), title, memberIds: [agent.id], replies: { mode: 'mentions' } },
      })
    const { room } = await create('重试验收')
    await create('其他讨论')
    const base = 'agent-rooms/' + room.room.id
    const posts: { text: string; requestId: string }[] = []
    const delivered = '已送达，只有回执丢失'
    let accepted = false
    await fullScopeBrowser(page, host, owner, 'Room retry')
    await page.route(`**/link/api/${base}/messages`, async route => {
      if (route.request().method() !== 'POST') return route.continue()
      posts.push(route.request().postDataJSON())
      if (posts.at(-1)?.text === delivered) {
        const response = await route.fetch()
        accepted = response.ok()
        await response.dispose()
        return route.abort('failed')
      }
      return posts.length === 2 ? route.continue() : route.abort('failed')
    })
    const composer = page.locator('.agent-room-input-wrap [role="textbox"]')
    const choose = async (title: string) => {
      const row = page.locator('#session-navigation button.agent-room-nav-row').filter({ hasText: title })
      if (!(await row.isVisible())) await showSidebarSpace(page, 'Agent 与聊天室')
      await row.click()
      await page.getByRole('heading', { name: title, exact: true }).waitFor()
      await composer.waitFor()
    }
    await choose('重试验收')
    const send = page.getByRole('button', { name: '发送', exact: true })
    const retry = page.getByRole('button', { name: '重试同一次提交' })
    await composer.fill('核对原请求')
    await send.click()
    await retry.waitFor()
    await choose('其他讨论')
    expect(await retry.count()).toBe(0)
    expect(await composer.textContent()).not.toContain('核对原请求')
    await composer.fill('另一间的草稿')
    await choose('重试验收')
    await retry.waitFor()
    await composer.fill('暂时不发送这段')
    const selectedRoom = page.locator('#session-navigation .agent-room-nav-row[aria-current="page"]')
    await expect.poll(() => selectedRoom.evaluate(node => getComputedStyle(node).backgroundColor)).toBe('rgb(255, 255, 255)')
    await page.screenshot({ path: join(OUT, 'room-send-unknown.png'), animations: 'disabled' })
    expect(posts).toHaveLength(1)
    await retry.click()
    await retry.waitFor({ state: 'detached' })
    expect(posts).toHaveLength(2)
    expect(posts[0]).toEqual(posts[1])
    expect(await composer.textContent()).toContain('暂时不发送这段')
    const messages = async () => (await owner.json<AgentRoomDetail>(base)).messages.filter(m => m.author.kind === 'person')
    await expect.poll(async () => (await messages()).map(m => m.text)).toEqual(['核对原请求'])
    await expect.poll(() => page.locator('.agent-room-timeline .user-bubble').count()).toBe(1)
    await choose('其他讨论')
    await expect.poll(() => composer.textContent()).toContain('另一间的草稿')
    await choose('重试验收')
    await send.click()
    await retry.waitFor()
    expect(posts).toHaveLength(3)
    expect(posts[2]?.requestId).not.toBe(posts[0]?.requestId)
    const saved = await page.evaluate(() =>
      Object.entries(sessionStorage)
        .filter(([key]) => key.startsWith('latch.room-send.'))
        .map(([, id]) => id),
    )
    expect(saved).toEqual([posts[2]?.requestId])
    await page.reload()
    await connected(page)
    await choose('重试验收')
    await page.getByText('发送结果未确认，Latch 可能已在处理。', { exact: true }).waitFor()
    expect(await retry.count()).toBe(0)
    expect(await composer.textContent()).not.toContain('暂时不发送这段')
    await page.locator('.agent-room-unknown-actions').getByRole('button', { name: '放弃', exact: true }).click()
    await page.locator('.agent-room-unknown-actions').waitFor({ state: 'hidden' })
    expect(posts).toHaveLength(3)
    expect(await messages()).toHaveLength(1)

    // The Host accepted the message but its HTTP response was lost. Its echo must settle the original write.
    await composer.fill(delivered)
    await send.click()
    await expect.poll(() => accepted).toBe(true)
    await expect.poll(async () => (await messages()).map(m => m.text)).toEqual(['核对原请求', delivered])
    await expect.poll(() => page.evaluate(() => Object.keys(sessionStorage).some(key => key.startsWith('latch.room-send.')))).toBe(false)
    await expect.poll(() => page.locator('.agent-room-timeline .user-bubble').filter({ hasText: delivered }).count()).toBe(1)
    expect(await retry.count()).toBe(0)
    expect(posts).toHaveLength(4)
  } finally {
    await browser.close()
    await host.close()
  }
})

it('browses attachments and generated files without opening the member session or preloading its transcript', async () => {
  let workspace = ''
  const model = { providerId: 'files-agent', model: 'fixture' }
  const host = await startTestHost({
    demo: false,
    providerId: model.providerId,
    plugins: [
      {
        id: model.providerId,
        name: 'Fixture',
        version: '1',
        description: '',
        activate(ctx) {
          ctx.registerProvider({
            id: model.providerId,
            name: 'Fixture',
            model: model.model,
            async *stream() {
              await writeFile(join(workspace, 'review.html'), '<!doctype html><title>Review</title><h1>Review complete</h1>')
              yield { type: 'text', text: '已核对联调清单，详见 `review.html`。' }
              yield { type: 'finish', reason: 'stop' }
            },
          })
        },
      },
    ],
  })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    await mkdir(OUT, { recursive: true })
    const owner = await host.enroll({ listener: 'unix' })
    const agent = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: '文档助手',
        harnessId: 'standard',
        mode: 'agent',
        skills: [],
        model,
      },
    })
    workspace = join(host.workspaceRoot, 'helpers', agent.id)
    const { room } = await owner.json<{ room: AgentRoomDetail }>('agent-rooms', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        title: '文件联调',
        memberIds: [agent.id],
      },
    })
    const base = `agent-rooms/${room.room.id}`
    const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
    await stillMotion(context)
    const page = await context.newPage()
    page.setDefaultTimeout(7_000)
    await fullScopeBrowser(page, host, owner, 'Room files')
    await page.getByRole('radio', { name: 'Agent 与聊天室', exact: true }).first().click()
    await page
      .locator('aside')
      .getByRole('button', { name: /文件联调/u })
      .first()
      .click()
    const open = page.getByRole('button', { name: '展开侧边面板', exact: true })
    const panel = page.locator('.agent-room-drawer')
    // Even an empty room with no backing session has a file drawer.
    await open.click()
    await panel.getByText('聊天室里还没有人发送附件。').waitFor()
    await panel.getByRole('button', { name: '关闭', exact: true }).click()

    // Make the read receipt arrive after the file index instead of racing the drawer.
    let acknowledge!: () => void
    const held = new Promise<void>(resolve => {
      acknowledge = resolve
    })
    const attendPath = `/link/api/${base}/attend`
    await page.route(
      '**' + attendPath,
      async route => {
        await held
        await route.continue()
      },
      { times: 1 },
    )
    const text = '本周联调检查项：重试、断线恢复和重复消息。'
    const bytes = Buffer.from(text)
    const { attachment } = await owner.json<{ attachment: AttachmentRef }>('attachments', {
      method: 'POST',
      headers: {
        'content-type': 'application/octet-stream',
        'x-latch-attachment': Buffer.from(
          JSON.stringify({
            requestId: randomUUID(),
            name: '联调清单.txt',
            size: bytes.length,
            selection: { harnessId: 'standard', model },
          }),
        ).toString('base64url'),
      },
      rawBody: bytes,
    })
    await owner.json(`${base}/messages`, {
      method: 'POST',
      body: { requestId: randomUUID(), targetAgentId: agent.id, text: '请核对联调清单。', attachmentIds: [attachment.id] },
    })
    const reply = page.locator('.agent-room-msg-agent[data-status="completed"]')
    await reply.getByText('查看过程', { exact: true }).waitFor()
    expect(await reply.getByRole('button', { name: '打开会话' }).count()).toBe(0)
    const beforeOpen = await owner.json<AgentRoomDetail>(base)
    const sessionId = beforeOpen.members[0]!.sessionId!
    const memberPath = `/link/api/tasks/${sessionId}`
    const filePath = `/link/api/${base}/files`
    const reads: string[] = []
    page.on('request', req => {
      const path = new URL(req.url()).pathname
      if (path === memberPath || path === filePath || path === memberPath + '/outputs') reads.push(path)
    })
    await open.click()
    const file = panel.getByRole('button', { name: /^联调清单.txt/u })
    await file.waitFor()
    expect(reads).toEqual([filePath])
    const marked = page.waitForResponse(response => new URL(response.url()).pathname === attendPath)
    acknowledge()
    expect((await marked).status()).toBe(200)
    // The later paged history must be based on the acknowledged revision, just like the Host snapshot.
    const detail = await owner.json<AgentRoomDetail>(base)
    expect(detail.room.lastMessage?.opened).toBe(true)
    expect(detail.room.revision).toBe(beforeOpen.room.revision + 1)
    const preview = page.getByRole('dialog', { name: '联调清单.txt', exact: true })
    await file.click()
    await preview.getByText(text).first().waitFor()
    // Desktop preview modal starts at 860×740, tracks edge and corner drags 1:1 symmetrically around center,
    // persists across reopen, supports header Expand/Restore, and resets to default on double-click.
    const initialPreviewBox = (await preview.boundingBox())!
    expect([Math.round(initialPreviewBox.width), Math.round(initialPreviewBox.height)]).toEqual([860, 740])
    // Unified single header bar: breadcrumb + file size + one-click download + expand/close in one bar (no duplicate path header).
    expect(await preview.locator('.file-preview-head').count()).toBe(1)
    expect(await preview.locator('.agent-room-attachment-modal-head').count()).toBe(0)
    await preview.getByRole('button', { name: '下载文件', exact: true }).waitFor()
    const widthHandle = preview.getByRole('separator', { name: '调整预览窗口宽度', exact: true })
    const widthBox = (await widthHandle.boundingBox())!
    await page.mouse.move(widthBox.x + widthBox.width / 2, widthBox.y + widthBox.height / 2)
    await page.mouse.down()
    await page.mouse.move(widthBox.x + widthBox.width / 2 + 120, widthBox.y + widthBox.height / 2, { steps: 6 })
    await page.mouse.up()
    const widenedPreviewBox = (await preview.boundingBox())!
    expect([Math.round(widenedPreviewBox.width), Math.round(widenedPreviewBox.height)]).toEqual([1100, 740])
    // Right edge moved by +120px (1:1 with pointer) while staying centred.
    expect(Math.round(widenedPreviewBox.x + widenedPreviewBox.width)).toBe(Math.round(initialPreviewBox.x + initialPreviewBox.width + 120))

    const cornerHandle = preview.locator('.agent-room-preview-corner-se')
    const cornerBox = (await cornerHandle.boundingBox())!
    await page.mouse.move(cornerBox.x + cornerBox.width / 2, cornerBox.y + cornerBox.height / 2)
    await page.mouse.down()
    await page.mouse.move(cornerBox.x + cornerBox.width / 2 + 50, cornerBox.y + cornerBox.height / 2 + 40, { steps: 6 })
    await page.mouse.up()
    const cornerPreviewBox = (await preview.boundingBox())!
    expect([Math.round(cornerPreviewBox.width), Math.round(cornerPreviewBox.height)]).toEqual([1200, 820])
    await page.screenshot({ path: join(OUT, 'room-preview-resized--desktop.png'), animations: 'disabled' })

    await page.keyboard.press('Escape')
    await preview.waitFor({ state: 'hidden' })
    await expect.poll(() => file.evaluate(el => document.activeElement === el)).toBe(true)

    // Reopen and verify custom dimensions persisted, Expand fills viewport margin, Restore returns to custom size,
    // and double-clicking the resize handle resets to default 860×740.
    await file.click()
    await preview.getByText(text).first().waitFor()
    const reopenedBox = (await preview.boundingBox())!
    expect([Math.round(reopenedBox.width), Math.round(reopenedBox.height)]).toEqual([1200, 820])
    await preview.getByRole('button', { name: '铺满', exact: true }).click()
    const expandedBox = (await preview.boundingBox())!
    expect([Math.round(expandedBox.width), Math.round(expandedBox.height)]).toEqual([1408, 868])
    await preview.getByRole('button', { name: '还原', exact: true }).click()
    const restoredBox = (await preview.boundingBox())!
    expect([Math.round(restoredBox.width), Math.round(restoredBox.height)]).toEqual([1200, 820])
    const resetHandleBox = (await widthHandle.boundingBox())!
    await page.mouse.dblclick(resetHandleBox.x + resetHandleBox.width / 2, resetHandleBox.y + resetHandleBox.height / 2)
    const resetBox = (await preview.boundingBox())!
    expect([Math.round(resetBox.width), Math.round(resetBox.height)]).toEqual([860, 740])
    await page.keyboard.press('Escape')
    await preview.waitFor({ state: 'hidden' })
    await expect.poll(() => file.evaluate(el => document.activeElement === el)).toBe(true)
    await panel.getByRole('button', { name: '定位「联调清单.txt」的原消息' }).click()
    await page.locator('.agent-room-msg-person[data-anchored]').waitFor()
    expect(reads).toEqual([filePath])
    await panel.getByRole('radio', { name: 'Agent 生成文件' }).click()
    const generated = panel.getByRole('button', { name: /^review.html/u })
    await generated.waitFor()
    await page.screenshot({ path: join(OUT, 'room-generated--desktop.png'), animations: 'disabled' })
    expect(reads).toEqual([filePath, memberPath + '/outputs'])
    await generated.click()
    const report = page.getByRole('dialog', { name: 'review.html', exact: true })
    await report.waitFor()
    await page.keyboard.press('Escape')
    await report.waitFor({ state: 'hidden' })
    await panel.getByRole('button', { name: '定位「review.html」的原消息' }).click()
    await page.locator('.agent-room-msg-agent[data-anchored]').waitFor()
    await reply.getByRole('button', { name: '预览文件：review.html', exact: true }).click()
    await report.waitFor()
    await page.keyboard.press('Escape')
    await report.waitFor({ state: 'hidden' })
    await panel.getByRole('radio', { name: '聊天室附件' }).click()
    expect(reads.filter(path => path === filePath)).toHaveLength(1)
    const refreshed = page.waitForResponse(response => new URL(response.url()).pathname === filePath)
    await panel.getByRole('button', { name: '刷新聊天室文件', exact: true }).click()
    expect((await refreshed).status()).toBe(200)
    expect(reads.filter(path => path === filePath)).toHaveLength(2)
    expect(await page.getByRole('heading', { name: '文件联调', exact: true }).isVisible()).toBe(true)
    expect(reads.filter(path => path === memberPath)).toHaveLength(0)

    for (const { name, width, height } of [...VISUAL_VIEWPORTS].reverse()) {
      await page.setViewportSize({ width, height })
      await file.waitFor()
      for (const theme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: theme })
        await page.evaluate(scheme => document.documentElement.setAttribute('data-theme', scheme), theme)
        await reachable(file)
        await noHorizontalOverflow(page)
        await page.screenshot({ path: join(OUT, `room-files--${name}--${theme}.png`), animations: 'disabled' })
      }
    }
    await file.click()
    await preview.getByText(text).first().waitFor()
    expect(await preview.getByRole('button', { name: '铺满' }).count()).toBe(0)
    expect(await preview.locator('.agent-room-preview-corner').count()).toBe(0)
    await page.keyboard.press('Escape')
    await preview.waitFor({ state: 'hidden' })
    await panel.getByRole('button', { name: '定位「联调清单.txt」的原消息' }).click()
    await panel.waitFor({ state: 'hidden' })
    await page.locator('.agent-room-msg-person[data-anchored]').waitFor()
    expect(reads.filter(path => path === memberPath)).toHaveLength(0)

    // The real file can also belong to a message outside both the page and the mounted block window.
    const original = detail.messages.find(message => message.attachments?.some(item => item.id === attachment.id))!
    // The four most recent blocks stay mounted. The one immediately above them can leave the window.
    const longIndex = 155
    const later = Array.from({ length: 160 }, (_, i) => ({
      id: 'rmsg_' + randomUUID().replaceAll('-', ''),
      author: original.author,
      at: original.at,
      text: i === longIndex ? '请继续检查这条较长的消息。\n'.repeat(50) : '后续讨论 ' + i,
      status: 'completed',
    }))
    const timeline = [...detail.messages, ...later]
    const pages: string[] = []
    const openHistory = async (target: Page) => {
      await target.route(
        url => url.pathname === '/link/api/' + base,
        route => {
          const query = new URL(route.request().url()).searchParams
          const before = query.get('before')
          const end = before ? timeline.findIndex(message => message.id === before) : timeline.length
          if (before) pages.push(before)
          const start = Math.max(0, end - Number(query.get('limit') ?? 120))
          return route.fulfill({ json: { ...detail, messages: timeline.slice(start, end), hasOlder: start > 0 } })
        },
      )
      await target.setViewportSize({ width: 1440, height: 900 })
      await target.reload()
      await connected(target)
      // A reload comes back to the room with its list already shown.
      await showSidebarSpace(target, 'Agent 与聊天室')
      await target
        .locator('aside')
        .getByRole('button', { name: /文件联调/u })
        .first()
        .click()
      await target.getByText('后续讨论 159', { exact: true }).waitFor()
    }
    await openHistory(page)
    const longId = later[longIndex]!.id
    const longRow = page.locator(`[data-room-message-id="${longId}"]`)
    const checkActions = async (target: Page, touch = false) => {
      const row = target.locator(`[data-room-message-id="${longId}"]`)
      const next = target.locator(`[data-room-message-id="${later[longIndex + 1]!.id}"]`)
      const meta = row.locator('.agent-room-person-meta')
      // Measured from this message's own top: the timeline may still be settling its scroll after the zoom above,
      // and that moves both messages alike.
      const own = `[data-room-message-id="${longId}"]`
      const top = () =>
        next.evaluate(
          (node, selector) => node.getBoundingClientRect().top - node.ownerDocument.querySelector(selector)!.getBoundingClientRect().top,
          own,
        )
      await row.locator('.user-bubble-more').waitFor()
      await row.scrollIntoViewIfNeeded()
      const before = await top()
      if (touch) await row.locator('.user-bubble').tap()
      else await row.hover()
      await expect.poll(() => meta.evaluate(el => getComputedStyle(el).opacity)).toBe('1')
      expect(await top()).toBe(before)
      expect(
        await meta.evaluate(
          (node, selector) => node.getBoundingClientRect().bottom - node.ownerDocument.querySelector(selector)!.getBoundingClientRect().top,
          own,
        ),
      ).toBeLessThanOrEqual(before)
      for (const name of ['复制', '引用']) {
        const button = meta.getByRole('button', { name, exact: true })
        await reachable(button)
        if (touch) expect(await button.evaluate(el => Math.min(el.clientWidth, el.clientHeight))).toBeGreaterThanOrEqual(44)
      }
    }
    await longRow.locator('.user-bubble-more').waitFor()
    // Fractional zoom also reflows offscreen history. Once that settles, the next message must stay put.
    const shift = await longRow.evaluate(async row => {
      const next = row.nextElementSibling!
      const scroller = row.closest('.agent-room-timeline')!
      document.documentElement.style.zoom = String(1 / 1.2)
      let previous = -1
      let stable = 0
      for (let i = 0; i < 30 && stable < 3; i++) {
        await new Promise(requestAnimationFrame)
        stable = previous === scroller.scrollHeight ? stable + 1 : 0
        previous = scroller.scrollHeight
      }
      const tops: number[] = []
      for (let frame = 0; frame < 50; frame++) {
        await new Promise(requestAnimationFrame)
        tops.push(next.getBoundingClientRect().top)
      }
      document.documentElement.style.zoom = ''
      return Math.max(...tops) - Math.min(...tops)
    })
    expect(shift).toBe(0)
    await checkActions(page)
    await open.click()
    await panel.getByRole('button', { name: '定位「联调清单.txt」的原消息' }).click()
    const anchor = page.locator('.agent-room-msg-person[data-anchored]')
    await anchor.waitFor()
    expect(await anchor.getAttribute('data-room-message-id')).toBe(original.id)
    await expect
      .poll(() =>
        anchor.evaluate(node => {
          const bounds = node.getBoundingClientRect()
          const center = document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2)
          return node.contains(center) && document.activeElement === node
        }),
      )
      .toBe(true)
    // Loading older messages crossed the windowing threshold. Return through the slot, measure it, then leave again.
    const slot = page.locator(`[data-room-block-slot="${longId}"]`)
    const block = page.locator(`[data-room-block="${longId}"][data-drawn]`)
    await slot.waitFor({ state: 'attached' })
    await page.getByRole('button', { name: '回到最新', exact: true }).click()
    await block.locator('.user-bubble[data-clamped]').waitFor()
    const geometry = (node: Element) => [node.getBoundingClientRect().height, getComputedStyle(node).marginTop]
    const measured = await block.evaluate(geometry)
    const timelineView = page.locator('.agent-room-timeline')
    // Only the timeline scrolls: a box a message leaves out of it would let a jump push the composer off its place.
    expect(await page.locator('.agent-room-body').evaluate(node => node.scrollHeight - node.clientHeight)).toBe(0)
    await timelineView.hover()
    await page.mouse.wheel(0, -10000)
    await slot.waitFor({ state: 'attached' })
    expect(await slot.evaluate(geometry)).toEqual(measured)
    await page.getByRole('button', { name: '回到最新', exact: true }).click()
    await block.locator('.user-bubble[data-clamped]').waitFor()
    expect(await block.evaluate(geometry)).toEqual(measured)
    await checkActions(page)
    const touch = await browser.newPage({ locale: 'zh-CN', hasTouch: true, isMobile: true, reducedMotion: 'reduce' })
    await stillMotion(touch.context())
    await fullScopeBrowser(touch, host, owner, 'Room touch')
    await openHistory(touch)
    await touch.setViewportSize({ width: 390, height: 844 })
    await checkActions(touch, true)
    await noHorizontalOverflow(touch)
    expect(pages).toHaveLength(1)
    expect(reads.filter(path => path === memberPath)).toHaveLength(0)
  } finally {
    await browser.close()
    await host.close()
  }
})

it('keeps a custom answer and keyboard approval in the room, including a legacy restored member selection', SLOW, async () => {
  const model = { providerId: 'room-requests', model: 'fixture' }
  const answers: string[] = []
  const host = await startTestHost({
    demo: false,
    providerId: model.providerId,
    plugins: [
      {
        id: model.providerId,
        name: 'Requests',
        version: '1',
        description: '',
        activate(ctx) {
          ctx.registerTool({
            name: 'room_check',
            description: 'Fixture check',
            requiresApproval: true,
            parameters: { type: 'object', properties: {}, additionalProperties: false },
            async execute() {
              return { text: 'ok' }
            },
          })
          ctx.registerProvider({
            id: model.providerId,
            name: 'Requests',
            model: model.model,
            async *stream({ messages }) {
              const last = messages.at(-1)
              if (last?.role === 'tool') {
                answers.push(last.content)
                yield { type: 'tool-call', call: { id: randomUUID(), name: 'room_check', arguments: {} } }
              } else {
                yield {
                  type: 'tool-call',
                  call: {
                    id: randomUUID(),
                    name: 'ask_user',
                    arguments: {
                      prompt: '选择开发语言',
                      questions: [{ id: 'lang', label: '使用哪种语言？', options: [{ id: 'ts', label: 'TypeScript' }] }],
                    },
                  },
                }
              }
              yield { type: 'finish', reason: 'tool-calls' }
            },
          })
        },
      },
    ],
  })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const agent = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: { requestId: randomUUID(), name: '研发助手', harnessId: 'standard', mode: 'agent', skills: [], model },
    })
    const { room } = await owner.json<{ room: AgentRoomDetail }>('agent-rooms', {
      method: 'POST',
      body: { requestId: randomUUID(), title: '研发讨论', memberIds: [agent.id] },
    })
    const base = 'agent-rooms/' + room.room.id
    const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1280, height: 840 }, reducedMotion: 'reduce' })
    page.setDefaultTimeout(7000)
    await fullScopeBrowser(page, host, owner, 'Room decisions')
    await owner.json(base + '/messages', {
      method: 'POST',
      body: { requestId: randomUUID(), targetAgentId: agent.id, text: '选定语言后执行检查' },
    })
    const roomState = () => owner.json<AgentRoomDetail>(base)
    await expect.poll(async () => (await roomState()).members[0]?.sessionId).toBeTruthy()
    const sessionId = (await roomState()).members[0]!.sessionId!
    const deviceId = host.host.security.devices.list().find(d => d.name === 'Room decisions')!.id
    await page.evaluate(
      ({ deviceId, sessionId }) => sessionStorage.setItem('latch.selected.' + location.origin + '.' + deviceId, sessionId),
      { deviceId, sessionId },
    )
    await page.reload()
    await connected(page)
    const heading = page.getByRole('heading', { name: '研发讨论', exact: true })
    await heading.waitFor()
    const card = page.locator('.agent-room-timeline .work-decision')
    await card.locator('.question-card').waitFor()
    await expect.poll(() => card.locator('.question-card').getAttribute('data-arming')).toBeNull()
    await card.getByRole('button', { name: '其他…' }).click()
    const dialog = page.getByRole('dialog', { name: '填写其他答案' })
    await dialog.getByRole('textbox').fill('Swift')
    await dialog.getByRole('button', { name: '提交答案' }).click()
    // The provider requests the next approval only after receiving the submitted answer.
    await card.locator('[data-approval-id]').waitFor()
    expect(answers[0]).toContain('Swift')
    await page.keyboard.press('Meta+Shift+Digit1')
    await heading.waitFor({ state: 'hidden' })
    await page.keyboard.press('Alt+Shift+KeyA')
    await heading.waitFor()
    await card.locator('[data-approval-id]').waitFor()
    await expect.poll(() => card.evaluate(node => node.contains(document.activeElement))).toBe(true)
    expect(await card.locator('.work-decision-session').count()).toBe(0)
    expect(await page.locator('.workspace .transcript:visible').count()).toBe(0)
    await noHorizontalOverflow(page)
  } finally {
    await browser.close()
    await host.close()
  }
})

it(
  'preserves room header and composer shell while cold-loading across desktop, tablet, and phone in light and dark themes',
  SLOW,
  async () => {
    const host = await startTestHost({ demo: true })
    const browser = await chromium.launch(browserLaunchOptions())
    await mkdir(OUT, { recursive: true })
    try {
      const owner = await host.enroll({ listener: 'unix' })
      const agent = await owner.json<CustomAgent>('custom-agents', {
        method: 'POST',
        body: { requestId: randomUUID(), name: '小满', harnessId: 'standard', mode: 'agent', skills: [] },
      })
      const { room } = await owner.json<{ room: AgentRoomDetail }>('agent-rooms', {
        method: 'POST',
        body: { requestId: randomUUID(), title: '性能验收聊天室', memberIds: [agent.id] },
      })
      const roomId = room.room.id
      const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
      page.setDefaultTimeout(10_000)
      await fullScopeBrowser(page, host, owner, 'Room loading shell')
      let releaseDetail!: () => void
      const holdDetail = new Promise<void>(resolve => {
        releaseDetail = resolve
      })
      await page.route(`**/link/api/agent-rooms/${roomId}*`, async route => {
        if (route.request().method() !== 'GET') return route.fallback()
        await holdDetail
        return route.continue()
      })
      await page.getByRole('radio', { name: 'Agent 与聊天室', exact: true }).first().click()
      const roomRow = page.getByRole('button', { name: /性能验收聊天室/u }).first()
      await roomRow.waitFor()
      await roomRow.click()
      await page.locator('.agent-room-loading-stream').waitFor()
      await page.locator('.agent-room-composer-skeleton').waitFor()
      await page.getByRole('heading', { name: '性能验收聊天室', exact: true }).waitFor()

      for (const vp of VISUAL_VIEWPORTS) {
        await page.setViewportSize({ width: vp.width, height: vp.height })
        await page.getByRole('heading', { name: '性能验收聊天室', exact: true }).waitFor()
        await page.locator('.agent-room-loading-stream').waitFor()
        await page.locator('.agent-room-composer-skeleton').waitFor()
        if (vp.name === 'phone') {
          await reachable(page.getByRole('button', { name: '返回', exact: true }))
        }
        await noHorizontalOverflow(page)
        for (const theme of ['light', 'dark'] as const) {
          await page.emulateMedia({ colorScheme: theme })
          await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
          await page.screenshot({ path: join(OUT, `room-loading-${vp.name}-${theme}.png`), animations: 'disabled' })
        }
      }

      releaseDetail()
      await page.locator('.agent-room-loading-stream').waitFor({ state: 'detached' })
      await page.locator('.agent-room-composer:not(.agent-room-composer-skeleton)').waitFor()
      await noHorizontalOverflow(page)
    } finally {
      await browser.close()
      await host.close()
    }
  },
)

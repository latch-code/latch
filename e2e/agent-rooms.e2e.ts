import { chromium, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { FAKE_ACP_AGENT, type TestDevice } from '@latch-code/testkit'
import { browserLaunchOptions, connected, enrollBrowser } from './helpers/browser.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { noHorizontalOverflow } from './helpers/layout.ts'

const OUT = 'test-results/agent-rooms'
const SLOW = { timeout: 30_000 }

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
    const host = await startTestHost({ demo: false })
    const browser = await chromium.launch(browserLaunchOptions())
    await mkdir(OUT, { recursive: true })
    try {
      const owner = await host.enroll({ listener: 'unix' })

      const coderReplies = join(host.root, 'e2e-coder.json')
      await writeFile(
        coderReplies,
        JSON.stringify([
          '架构方案已整理好，@老周 请复核并发与错误边界。',
          '收到，已补全空值边界检查。',
          '小满并行汇报：前端流式渲染与增量同步已就绪。',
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
      await page.getByRole('radio', { name: '我的 Agent', exact: true }).first().click()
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
      await page.locator('.agent-room-suggest').waitFor({ state: 'visible', timeout: 5_000 })
      await page.locator('.agent-room-suggest-item').first().click({ timeout: 5_000 })
      await page.locator('.agent-room-input-wrap .prompt-chip[data-kind="member"]').first().waitFor({ state: 'visible', timeout: 5_000 })
      await page.keyboard.type('请给出改造方案并交给 ')
      await page.keyboard.type('@老')
      await page.locator('.agent-room-suggest').waitFor({ state: 'visible', timeout: 5_000 })
      await page.locator('.agent-room-suggest-item').first().click({ timeout: 5_000 })
      await expect.poll(() => page.locator('.agent-room-input-wrap .prompt-chip[data-kind="member"]').count(), { timeout: 5_000 }).toBe(2)
      await page.keyboard.type('复核')
      await page.screenshot({ path: join(OUT, 'desktop-light-composing-chips.png') })
      await page.getByRole('button', { name: '发送' }).click({ timeout: 5_000 })

      // Wait for automatic `@mention` collaboration: 小满 speaks -> 老周 replies -> 小满 follows up!
      await expect.poll(() => page.locator('.agent-room-msg-agent').count(), { timeout: 10_000 }).toBeGreaterThanOrEqual(2)
      await expect
        .poll(async () => (await page.locator('.agent-room-timeline').textContent()) ?? '', { timeout: 10_000 })
        .toContain('架构方案已整理好')
      await expect
        .poll(async () => (await page.locator('.agent-room-timeline').textContent()) ?? '', { timeout: 10_000 })
        .toContain('已审查完成')
      // Verify inline @mention highlight chips render with per-agent hues in both user bubble AND Agent replies!
      await expect
        .poll(() => page.locator('.agent-room-msg-person .agent-room-mention-chip[data-hue="pine"]').count(), { timeout: 5_000 })
        .toBeGreaterThanOrEqual(1)
      await expect
        .poll(() => page.locator('.agent-room-msg-person .agent-room-mention-chip[data-hue="wisteria"]').count(), { timeout: 5_000 })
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

      // Capture calm pure-chat view (primary everyday state, drawer closed) in light theme!
      await noHorizontalOverflow(page)
      await page.screenshot({ path: join(OUT, 'desktop-light-chat.png') })

      // Wait for turn 3 (小满) to settle before running parallel multi-agent dispatch.
      await expect
        .poll(async () => (await page.locator('.agent-room-timeline').textContent()) ?? '', { timeout: 10_000 })
        .toContain('收到，已补全空值边界检查')

      // Verify parallel multi-agent dispatch (`@小满 @老周 各自汇报进度`) launches BOTH in parallel!
      await composer.click()
      await page.keyboard.type('@小满 @老周 各自一句话汇报当前状态')
      await page.getByRole('button', { name: '发送' }).click({ timeout: 5_000 })
      await expect
        .poll(async () => (await page.locator('.agent-room-timeline').textContent()) ?? '', { timeout: 10_000 })
        .toContain('小满并行汇报')
      await expect
        .poll(async () => (await page.locator('.agent-room-timeline').textContent()) ?? '', { timeout: 10_000 })
        .toContain('老周并行汇报')
      // Verify the structured multi-agent dispatch orchestration card renders with both rows & synthesis handoff!
      const dispatchCard = page.locator('.agent-room-dispatch-card').first()
      await dispatchCard.waitFor({ state: 'visible', timeout: 5_000 })
      await expect.poll(() => dispatchCard.locator('.agent-room-dispatch-row').count(), { timeout: 5_000 }).toBe(2)
      await dispatchCard.getByRole('button', { name: '汇总交接' }).waitFor({ state: 'visible', timeout: 5_000 })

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
      await page.getByRole('button', { name: '换 Harness' }).first().click({ timeout: 5_000 })
      await page.getByRole('button', { name: 'Room Reviewer', exact: true }).click({ timeout: 5_000 })
      await expect
        .poll(async () => (await page.locator('.agent-room-timeline').textContent()) ?? '', { timeout: 5_000 })
        .toContain('Harness 切换为 Room Reviewer')

      // Wait for popover close animation before taking settled screenshots.
      await page.evaluate(async () => {
        const finite = document.getAnimations().filter(a => a.effect?.getComputedTiming().iterations !== Infinity)
        await Promise.all(finite.map(a => a.finished.catch(() => undefined)))
      })

      // Desktop light screenshot with contextual activity drawer open.
      await noHorizontalOverflow(page)
      await page.screenshot({ path: join(OUT, 'desktop-light.png') })

      // Desktop dark screenshot with drawer open.
      await page.evaluate(async () => {
        document.documentElement.setAttribute('data-theme', 'dark')
        const finite = document.getAnimations().filter(a => a.effect?.getComputedTiming().iterations !== Infinity)
        await Promise.all(finite.map(a => a.finished.catch(() => undefined)))
      })
      await noHorizontalOverflow(page)
      await page.screenshot({ path: join(OUT, 'desktop-dark.png') })

      // Pure dark chat (close panel).
      await page.getByRole('button', { name: '关闭', exact: true }).click()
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
      await page.keyboard.type('好的收到，已核对')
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
      // Verify the right drawer can be dragged wider via its ResizeHandle, persists across reopen, and resets on double-click.
      const handle = drawer.getByRole('separator', { name: '调整右侧面板宽度', exact: true })
      await handle.waitFor({ state: 'visible', timeout: 5_000 })
      const initialWidth = Math.round((await drawer.boundingBox())!.width)
      expect(initialWidth).toBe(360)
      const handleBox = (await handle.boundingBox())!
      await page.mouse.move(handleBox.x + handleBox.width / 2, handleBox.y + handleBox.height / 2)
      await page.mouse.down()
      await page.mouse.move(handleBox.x + handleBox.width / 2 - 220, handleBox.y + handleBox.height / 2, { steps: 6 })
      await page.mouse.up()
      const widenedWidth = Math.round((await drawer.boundingBox())!.width)
      expect(widenedWidth).toBeGreaterThanOrEqual(initialWidth + 200)
      await page.screenshot({ path: join(OUT, 'desktop-dark-drawer-resized.png') })
      await page.emulateMedia({ colorScheme: 'light' })
      await page.screenshot({ path: join(OUT, 'desktop-light-drawer-resized.png') })
      await page.emulateMedia({ colorScheme: 'dark' })
      // Close and reopen: custom width is persisted.
      await page.getByRole('button', { name: '收起侧边面板', exact: true }).click()
      await drawer.waitFor({ state: 'hidden', timeout: 5_000 })
      await roomRightPanel.click()
      await drawer.waitFor({ state: 'visible', timeout: 5_000 })
      expect(Math.round((await drawer.boundingBox())!.width)).toBe(widenedWidth)
      // Double-clicking the handle resets back to the default width.
      await handle.dblclick()
      expect(Math.round((await drawer.boundingBox())!.width)).toBe(initialWidth)
      await page.getByRole('button', { name: '收起侧边面板', exact: true }).click()
      await drawer.waitFor({ state: 'hidden', timeout: 5_000 })
      await page.getByRole('radio', { name: 'Code', exact: true }).first().click()
      await page.waitForTimeout(200)
      const codeTitlebar = await page.evaluate(() => ({
        leadToggle: document.querySelectorAll('.titlebar-lead button[aria-label="收起侧栏"]').length,
        paneToggle: document.querySelectorAll('.workbench-pane-controls button[aria-label="收起侧栏"]').length,
      }))
      expect(codeTitlebar).toEqual({ leadToggle: 1, paneToggle: 0 })
      expect(await page.locator('aside').filter({ hasText: '桌面端联调 ·' }).count()).toBe(0)
      expect(await page.locator('.titlebar .agent-room-titlebar-inner').count()).toBe(0)
      await page.getByRole('radio', { name: '我的 Agent', exact: true }).first().click()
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
        const subtitle = bar.querySelector<HTMLElement>('.agent-room-subtitle')!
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
          subtitleText: subtitle.textContent?.trim() ?? '',
          stackMidY: Math.round(stackRect.top + stackRect.height / 2),
          viewsMidY: Math.round(viewsRect.top + viewsRect.height / 2),
        }
      })
      expect(Math.abs(roomHeaderMetrics.height - 52)).toBeLessThanOrEqual(2)
      expect(roomHeaderMetrics.avatarSize).toBe(32)
      expect(roomHeaderMetrics.subtitleText).toContain('小满')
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
      await page.evaluate(async () => {
        document.documentElement.setAttribute('data-theme', 'light')
        const finite = document.getAnimations().filter(a => a.effect?.getComputedTiming().iterations !== Infinity)
        await Promise.all(finite.map(a => a.finished.catch(() => undefined)))
      })
      await page.screenshot({ path: join(OUT, 'desktop-light-dm-bubble.png') })
      await page.evaluate(async () => {
        document.documentElement.setAttribute('data-theme', 'dark')
        const finite = document.getAnimations().filter(a => a.effect?.getComputedTiming().iterations !== Infinity)
        await Promise.all(finite.map(a => a.finished.catch(() => undefined)))
      })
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

      await page.getByRole('radio', { name: '我的 Agent', exact: true }).first().click()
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

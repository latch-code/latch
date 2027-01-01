import { chromium } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { TaskDetail, WorkspaceInfo } from '@latch-code/protocol'
import { FAKE_ACP_AGENT } from '@latch-code/testkit'
import { browserLaunchOptions, connected, enrollBrowser } from './helpers/browser.ts'
import { startTestHost } from './helpers/host.ts'
import { noHorizontalOverflow, openSession, reachable, settleShell } from './helpers/layout.ts'

const OUT = 'test-results/session-reviews'
const SLOW = { timeout: 25_000 }

it('drives 1-click cross-agent review, live progress, multi-viewport light/dark layout, selective apply, read-only log modal, and /review re-check', async () => {
  const host = await startTestHost({ demo: false, hostName: '评审工作站' })
  const browser = await chromium.launch(browserLaunchOptions())
  await mkdir(OUT, { recursive: true })
  try {
    const projDir = join(host.root, 'rates-service')
    await mkdir(join(projDir, 'src'), { recursive: true })
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
        cwd: projDir,
        stdio: 'pipe',
      })
    git('init', '-q', '-b', 'main')
    await writeFile(
      join(projDir, 'src/rate.ts'),
      'export function computeRate(total: number, count: number): number {\n  return total / count\n}\n',
    )
    git('add', '.')
    git('commit', '-q', '-m', 'init')

    const owner = await host.enroll({ listener: 'unix' })
    expect((await owner.addFolders({ paths: [projDir], name: 'RatesService' })).status).toBeLessThan(300)
    const project = (await owner.json<{ workspaces: WorkspaceInfo[] }>('workspaces')).workspaces.find(item => item.name === 'RatesService')!

    const sourceEdits = join(host.root, 'codex-edits.json')
    await writeFile(
      sourceEdits,
      JSON.stringify([
        {
          path: 'src/rate.ts',
          content:
            'export function computeRate(total: number, count: number): number {\n  // updated rounding\n  return Math.round((total / count) * 100) / 100\n}\n',
        },
      ]),
    )
    const sourceReplies = join(host.root, 'codex-replies.json')
    await writeFile(
      sourceReplies,
      JSON.stringify(['已完成费率四舍五入改造，无任何除零或溢出隐患。', '已核对审查意见：在 count === 0 时显式返回 0，消除了 NaN 分支。']),
    )

    const firstReviewGate = join(host.root, 'review-1.done')
    const reviewerReplies = join(host.root, 'claude-replies.json')
    await writeFile(
      reviewerReplies,
      JSON.stringify([
        {
          until: firstReviewGate,
          text: [
            'count 为 0 时仍会产出 NaN，原结论中「无任何除零隐患」缺少代码支撑。',
            '```latch-review',
            JSON.stringify({
              findings: [
                {
                  severity: 'must-fix',
                  target: 'code',
                  path: 'src/rate.ts',
                  line: 3,
                  title: 'count 为 0 时返回 NaN',
                  detail: '建议在除法前判断 count <= 0 并返回安全默认值或抛出错误。',
                },
                {
                  severity: 'suggestion',
                  target: 'conclusion',
                  quote: '无任何除零或溢出隐患',
                  title: '结论表述未经边界验证',
                  detail: '建议补充负数与零计数的单元测试后再下结论。',
                },
              ],
            }),
            '```',
          ].join('\n'),
        },
        ['看过了，除零分支已补齐，未发现其他需要修改的问题。', '```latch-review', JSON.stringify({ findings: [] }), '```'].join('\n'),
      ]),
    )

    expect(
      (
        await owner.confirmed('agents', {
          method: 'POST',
          body: {
            id: 'codex-dev',
            name: 'Codex',
            command: process.execPath,
            args: [FAKE_ACP_AGENT],
            env: { FAKE_ACP_EDIT_QUEUE: sourceEdits, FAKE_ACP_REPLY_QUEUE: sourceReplies },
          },
        })
      ).status,
    ).toBe(201)

    expect(
      (
        await owner.confirmed('agents', {
          method: 'POST',
          body: {
            id: 'claude-rev',
            name: 'Claude Code',
            command: process.execPath,
            args: [FAKE_ACP_AGENT],
            env: { FAKE_ACP_MODES: 'build', FAKE_ACP_REPLY_QUEUE: reviewerReplies },
          },
        })
      ).status,
    ).toBe(201)

    const created = await owner.confirmed('tasks', {
      method: 'POST',
      body: {
        prompt: '实现费率两位小数四舍五入',
        requestId: randomUUID(),
        mode: 'agent',
        harnessId: 'codex-dev',
        workspaceId: project.id,
      },
    })
    expect(created.status).toBe(201)
    const { sessionId } = (await created.json()) as { sessionId: string }
    await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status, SLOW).toBe('idle')
    await expect
      .poll(
        async () => (await owner.json<{ turns: Array<{ state: string }> }>(`tasks/${sessionId}/changes/turns`)).turns.map(t => t.state),
        SLOW,
      )
      .toEqual(['settled'])

    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      locale: 'zh-CN',
      reducedMotion: 'reduce',
    })
    const page = await context.newPage()
    page.setDefaultTimeout(20_000)
    const devName = `ReviewDesk ${randomUUID()}`
    await enrollBrowser(page, host, { name: devName, scopes: ['admin'] })
    const devId = (await owner.json<{ devices: Array<{ id: string; name: string }> }>('devices')).devices.find(d => d.name === devName)!.id
    expect((await owner.confirmed(`devices/${devId}`, { method: 'PATCH', body: { dataScope: 'all' } })).status).toBe(200)
    await page.reload()
    await connected(page)
    await openSession(page, sessionId)
    await settleShell(page)

    // Hover the settled turn and click the 1-click zero-config review button.
    const firstTurn = page.locator('.turn').first()
    await firstTurn.hover()
    await firstTurn.locator('[data-turn-actions]').click()
    const choices = page.getByRole('group', { name: '选择其他审查方', exact: true })
    await choices.getByRole('menuitem', { name: /Codex/u }).first().waitFor()
    await noHorizontalOverflow(page)
    await page.screenshot({ path: join(OUT, 'choose--1440--light.png'), animations: 'disabled' })
    await page.keyboard.press('Escape')
    await choices.waitFor({ state: 'hidden' })
    await firstTurn.hover()
    const reviewBtn = firstTurn.getByRole('button', { name: '请 Claude Code 看一眼', exact: true })
    await reachable(reviewBtn)
    const sidebarRows = await page.evaluateHandle(() => {
      const seen = new Set<string>()
      const record = () => {
        for (const row of document.querySelectorAll<HTMLElement>('[data-task-id]')) {
          if (row.dataset.taskId && row.getClientRects().length) seen.add(row.dataset.taskId)
        }
      }
      const observer = new MutationObserver(record)
      observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-task-id'] })
      record()
      return { seen, observer }
    })
    await reviewBtn.click()

    // Live running review card appears immediately beneath the turn; child session never appears in the sidebar.
    const card = page.locator('.session-review-card').first()
    await card.waitFor({ state: 'visible' })
    await expect.poll(() => card.getAttribute('data-status'), SLOW).toBe('running')
    await expect.poll(() => reviewBtn.count()).toBe(0)
    expect(
      await page
        .locator('[data-task-id]')
        .filter({ visible: true })
        .evaluateAll(rows => rows.map(row => row.getAttribute('data-task-id'))),
    ).toEqual([sessionId])
    await page.screenshot({ path: join(OUT, 'running--1440--light.png'), animations: 'disabled' })

    // Release the reviewer gate so findings arrive in real time.
    await writeFile(firstReviewGate, 'ok\n')
    await expect.poll(() => card.getAttribute('data-status'), SLOW).toBe('completed')
    expect(
      await sidebarRows.evaluate(({ seen, observer }) => {
        observer.disconnect()
        return [...seen]
      }),
    ).toEqual([sessionId])
    await sidebarRows.dispose()
    await card.getByText('count 为 0 时返回 NaN', { exact: true }).waitFor()
    await card.getByText('src/rate.ts:3', { exact: true }).waitFor()

    // Verify layout, reachability, and Light/Dark rendering across Desktop (1440), Tablet (820), and Phone (390).
    for (const [width, height, label] of [
      [1440, 900, 'desktop'],
      [820, 1180, 'tablet'],
      [390, 844, 'phone'],
    ] as const) {
      await page.setViewportSize({ width, height })
      await settleShell(page)
      for (const scheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: scheme })
        await noHorizontalOverflow(page)
        await page.screenshot({ path: join(OUT, `completed--${label}--${scheme}.png`), animations: 'disabled' })
      }
    }

    // On Phone (390x844), open the read-only review log sheet via `⋯` -> `查看审查过程`, verify no composer inside, and close.
    await page.emulateMedia({ colorScheme: 'light' })
    await card.getByRole('button', { name: '更多审查操作', exact: true }).click()
    await page.getByRole('group', { name: '换其他审查方', exact: true }).getByRole('menuitem', { name: /Codex/u }).first().waitFor()
    await noHorizontalOverflow(page)
    await page.screenshot({ path: join(OUT, 'choose--390--light.png'), animations: 'disabled' })
    await page.getByRole('menuitem', { name: '查看审查过程', exact: true }).click()
    const logModal = page.getByRole('dialog', { name: 'Claude Code 的审查过程', exact: true })
    await logModal.waitFor({ state: 'visible' })
    await logModal.getByText('只读审查记录', { exact: true }).waitFor()
    await logModal.getByText('count 为 0 时仍会产出 NaN', { exact: false }).waitFor()
    expect(await logModal.innerText()).not.toContain('latch-review')
    await noHorizontalOverflow(page)
    await page.screenshot({ path: join(OUT, 'log-modal--phone--light.png'), animations: 'disabled' })
    await logModal.getByRole('button', { name: '关闭', exact: true }).click()
    await logModal.waitFor({ state: 'hidden' })

    // Return to Desktop width, uncheck the secondary suggestion finding, verify Command Palette excludes hidden review sessions,
    // and ensure background snapshot/review refreshes do NOT reset the unchecked box back to selected!
    await page.setViewportSize({ width: 1440, height: 900 })
    await settleShell(page)
    const suggestionCheckbox = card.getByRole('checkbox', { name: '结论表述未经边界验证', exact: true })
    await suggestionCheckbox.uncheck()
    await card.getByText('已选 1/2 条', { exact: true }).waitFor()

    // Open Command Palette (`⌘K`) and verify the hidden review child session (`审查 · ...`) never appears in palette entries.
    await page.keyboard.press('Meta+k')
    const paletteDialog = page.getByRole('dialog', { name: '命令面板', exact: true })
    await paletteDialog.waitFor({ state: 'visible' })
    expect(await paletteDialog.innerText()).not.toContain('审查 ·')
    await page.keyboard.press('Escape')
    await paletteDialog.waitFor({ state: 'hidden' })

    // Force a Host session metadata update + reviews refetch (`GET /reviews` returns a fresh `findings` array reference)
    // and verify the unchecked finding stays unchecked (`已选 1/2 条`) rather than resetting to `2/2`!
    expect((await owner.request(`tasks/${sessionId}`, { method: 'PATCH', body: { priority: 'high' } })).status).toBe(200)
    await page.waitForTimeout(250)
    expect(await suggestionCheckbox.isChecked()).toBe(false)
    await card.getByText('已选 1/2 条', { exact: true }).waitFor()

    const applyBtn = card.getByRole('button', { name: '交给 Codex 处理', exact: true })
    await reachable(applyBtn)
    await applyBtn.click()

    await expect.poll(() => card.getAttribute('data-status'), SLOW).toBe('applied')
    await card.getByText('已转交 1 条 · 跳过 1 条').waitFor()
    await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status, SLOW).toBe('idle')
    await page.getByText('在 count === 0 时显式返回 0', { exact: false }).first().waitFor()
    await page.screenshot({ path: join(OUT, 'applied--1440--light.png'), animations: 'disabled' })

    // `/review` would be this Harness's own: Latch's review starts from the command palette. Verify the zero-issues card.
    await page.keyboard.press('Meta+k')
    const commands = page.getByRole('dialog', { name: '命令面板', exact: true })
    await commands.getByRole('searchbox').fill('请其他 Agent 审查')
    await commands.getByRole('option', { name: '请其他 Agent 审查', exact: true }).click()

    const secondCard = page.locator('.session-review-card').nth(1)
    await secondCard.waitFor({ state: 'visible' })
    await expect.poll(() => secondCard.getAttribute('data-status'), SLOW).toBe('completed')
    await secondCard.getByText('未发现问题', { exact: true }).waitFor()
    await noHorizontalOverflow(page)
    await page.screenshot({ path: join(OUT, 'recheck-clean--1440--light.png'), animations: 'disabled' })

    await context.close()
  } finally {
    await browser.close()
    await host.close()
  }
}, 90_000)

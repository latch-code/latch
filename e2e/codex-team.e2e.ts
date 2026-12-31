import { randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { chromium, type Locator } from '@playwright/test'
import { expect, it } from 'vitest'
import type { CancelReceipt, TaskDetail, TeamAnswer } from '@latch-code/protocol'
import { FAKE_CODEX_APP_SERVER } from '@latch-code/testkit'
import { browserLaunchOptions, connected, enrollBrowser } from './helpers/browser.ts'
import { noHorizontalOverflow, openPanelTab, openSession, reachable, settleShell } from './helpers/layout.ts'
import { startTestHost } from './helpers/host.ts'
import { promptValue } from './helpers/prompt.ts'

it('delegates from the same Codex chat, opens the actual member approval and restores member results after a reload', async () => {
  const root = await mkdtemp(join(tmpdir(), 'latch-codex-team-ui-'))
  let host: Awaited<ReturnType<typeof startTestHost>> | undefined
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
  const trace = join(root, 'fixture-events.jsonl')
  const stopGate = join(root, 'member-command-settled')
  try {
    const bin = join(root, 'bin')
    const command = join(bin, 'codex')
    await mkdir(bin)
    await writeFile(
      command,
      `#!/bin/sh\nexport FAKE_CODEX_STATE='${join(root, 'threads.json')}' FAKE_ACP_LOG='${trace}' FAKE_CODEX_TEAM_STOP_GATE='${stopGate}' FAKE_CODEX_TEAM_MARKDOWN='1'\nexec '${process.execPath}' '${FAKE_CODEX_APP_SERVER}' "$@"\n`,
    )
    await chmod(command, 0o755)
    host = await startTestHost({
      demo: false,
      hostName: '开发电脑',
      dataDir: join(root, 'data'),
      workspaceRoot: join(root, 'project'),
      uiDir: resolve(process.env.LATCH_E2E_UI_DIR ?? 'dist/web'),
      commandDirectories: () => [bin],
      loginPrograms: name => (name === 'codex' ? command : undefined),
      detectPreset: preset => (preset.id === 'codex' ? { found: true, path: command } : { found: false }),
    })
    const owner = await host.enroll({ listener: 'unix' })
    const registered = await owner.confirmed('agents', {
      method: 'POST',
      body: { id: 'codex', name: 'Codex', presetId: 'codex', command: 'codex', args: [], env: {} },
    })
    expect(registered.status).toBe(201)
    const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { harnessId: 'codex', prompt: 'echo 根会话', requestId: randomUUID() },
    })
    const path = `tasks/${sessionId}`
    const read = () => owner.json<TaskDetail>(path)
    const teamMembers = async () => (await read()).messages.filter(message => message.subagent?.team)
    await expect.poll(async () => (await read()).summary.status).toBe('idle')
    await owner.json(path, { method: 'PATCH', body: { title: '核对手机布局与审批' } })
    await owner.json(`${path}/config`, {
      method: 'POST',
      body: { configId: 'mode', value: 'workspace-write', requestId: randomUUID() },
    })
    browser = await chromium.launch(browserLaunchOptions())
    const page = await browser.newPage({ viewport: { width: 1440, height: 930 }, locale: 'zh-CN', reducedMotion: 'reduce', hasTouch: true })
    page.setDefaultTimeout(15_000)
    await enrollBrowser(page, host)
    await openSession(page, sessionId)
    const entry = page.getByRole('button', { name: '用团队分工', exact: true }).filter({ visible: true })
    const overview = page.getByRole('tabpanel', { name: '会话概要', exact: true })
    const group = (name: string) => overview.getByRole('region', { name, exact: true })
    const team = group('团队成员')
    const autonomous = group('子 Agent')
    const child = page.getByRole('region', { name: '子 Agent 对话', exact: true })
    const memberApproval = child.getByRole('button', { name: '查看此成员的审批', exact: true })
    const row = (group: Locator, name: string) => group.getByRole('listitem').filter({ hasText: name })
    // The group lists four rows until asked for the rest: the oldest of each name is often among the rest.
    const showAll = async () => {
      const more = autonomous.getByRole('button', { name: /^显示其余/u })
      if (await more.isVisible()) await more.click()
    }
    const openOverview = async () => {
      if (!(await overview.isVisible())) {
        const toggle = page.getByRole('button', { name: '侧边面板', exact: true }).filter({ visible: true })
        if ((await toggle.getAttribute('aria-pressed')) !== 'true') await toggle.click()
        await openPanelTab(page, '概要')
      }
      await overview.waitFor()
      await showAll()
    }
    const stop = page.getByRole('button', { name: '停止', exact: true }).filter({ visible: true })
    const cancelResponse = () =>
      page.waitForResponse(response => response.url().endsWith(`/${path}/cancel`) && response.request().method() === 'POST')
    // Codex's own subagents are asked for in the conversation; the team panel only starts Latch sessions.
    await owner.json(`${path}/prompt`, { method: 'POST', body: { prompt: 'team 核对移动端和审批回执', requestId: randomUUID() } })
    await expect.poll(async () => (await read()).summary.status).toBe('waiting-approval')
    // What Codex spawns itself is listed under subagents; team members are Latch sessions only. Later delegations reuse
    // the names, and the newest come first: these rows are the oldest of each name.
    await openOverview()
    const cedar = row(autonomous, 'Cedar').last()
    const maple = row(autonomous, 'Maple').last()
    await maple.getByText('需要你', { exact: true }).waitFor()
    expect(await autonomous.getByRole('listitem').count()).toBe(2)
    expect(await team.count()).toBe(0)
    await page.setViewportSize({ width: 390, height: 844 })
    await page.emulateMedia({ colorScheme: 'dark' })
    await settleShell(page)
    await openOverview()
    await maple.getByRole('button', { name: /Maple/u }).click()
    await child.getByRole('heading', { name: 'Maple', exact: true }).waitFor()
    await child.getByText('核对回执', { exact: true }).waitFor()
    expect(await child.getByRole('textbox').count()).toBe(0)
    await reachable(memberApproval)
    await noHorizontalOverflow(page, child)
    await memberApproval.tap()
    const card = page.getByLabel('待批准操作').filter({ visible: true })
    await card.waitFor()
    await card.getByText('Maple', { exact: false }).first().waitFor()
    await card.getByRole('button', { name: /^拒绝/u }).click()
    await expect.poll(async () => (await read()).summary.status).toBe('idle')
    await page.reload()
    await connected(page)
    await page.setViewportSize({ width: 1440, height: 900 })
    await settleShell(page)
    if (!(await entry.isVisible())) await openSession(page, sessionId)
    await openOverview()
    await cedar.getByText('已完成', { exact: true }).waitFor()
    await maple.getByText('失败', { exact: true }).waitFor()
    const input = page.getByRole('textbox', { name: '继续对话', exact: true })
    const draft = '主会话还未发送的补充说明'
    await input.fill(draft)
    await cedar.getByRole('button', { name: /Cedar/u }).click()
    await child.getByText('检查窄屏', { exact: true }).waitFor()
    const result = child.locator('.subagent-result')
    await result.locator('strong').getByText('已核对手机布局', { exact: true }).waitFor()
    await result.locator('pre').getByText('pnpm test', { exact: true }).waitFor()
    expect(await result.evaluate(element => element.parentElement?.firstElementChild === element)).toBe(true)
    expect(await child.getByText('已核对手机布局', { exact: true }).count()).toBe(1)
    expect(await memberApproval.count()).toBe(0)
    await page.emulateMedia({ colorScheme: 'light' })
    await settleShell(page)
    await noHorizontalOverflow(page, child)
    await page.screenshot({
      path: 'test-results/subagent-conversation/completed--desktop--light.png',
      animations: 'disabled',
      caret: 'hide',
    })
    // Narrow the inspector to 360px alongside a 200px 6-control titlebar in this touch-enabled context:
    // the 44px touch pager stays single-line and stacks cleanly below the title row clear of the window controls.
    const edge = (await page.locator('.inspector-resize').boundingBox())!
    await page.mouse.move(edge.x + edge.width / 2, edge.y + edge.height / 2)
    await page.mouse.down()
    await page.mouse.move(edge.x + 900, edge.y + edge.height / 2, { steps: 4 })
    await page.mouse.up()
    await expect.poll(async () => Math.round((await page.locator('.inspector-column').boundingBox())!.width)).toBe(360)
    await page.locator('.titlebar-views').evaluate(node => {
      ;(node as HTMLElement).style.minWidth = '200px'
    })
    await expect.poll(() => child.locator('.subagent-inspector-nav').getAttribute('data-stacked')).toBe('')
    await noHorizontalOverflow(page, child)
    const narrowControls = (await page.locator('.titlebar-views').boundingBox())!
    const narrowBack = (await child.getByRole('button', { name: '返回', exact: true }).boundingBox())!
    const narrowPager = (await child.locator('.subagent-inspector-pager').boundingBox())!
    const countLines = await child.locator('.subagent-inspector-count').evaluate(node => {
      const range = document.createRange()
      range.selectNodeContents(node)
      return new Set([...range.getClientRects()].map(rect => Math.round(rect.top))).size
    })
    expect(countLines).toBe(1)
    expect(narrowBack.x + narrowBack.width).toBeLessThanOrEqual(narrowControls.x)
    expect(narrowPager.y).toBeGreaterThanOrEqual(narrowControls.y + narrowControls.height)
    await page.screenshot({
      path: 'test-results/subagent-conversation/narrow-360--desktop--light.png',
      animations: 'disabled',
      caret: 'hide',
    })
    await page.locator('.titlebar-views').evaluate(node => {
      ;(node as HTMLElement).style.minWidth = ''
    })
    await page.locator('.inspector-resize').dblclick()
    await expect.poll(() => child.locator('.subagent-inspector-nav').getAttribute('data-stacked')).toBeNull()
    await child.getByRole('button', { name: '下一个子 Agent', exact: true }).click()
    await child.getByRole('heading', { name: 'Maple', exact: true }).waitFor()
    await child.getByText('核对回执', { exact: true }).waitFor()
    expect(await child.getByText('检查窄屏', { exact: true }).count()).toBe(0)
    await child.getByRole('button', { name: '回主对话追问', exact: true }).click()
    await child.waitFor({ state: 'hidden' })
    await expect.poll(() => input.evaluate(element => element === document.activeElement)).toBe(true)
    expect(await promptValue(input)).toBe(draft)
    await input.fill('')

    await owner.json(`${path}/prompt`, {
      method: 'POST',
      body: { prompt: 'team 审批排序夹具', requestId: randomUUID() },
    })
    await expect.poll(async () => (await read()).approvals.length).toBe(3)
    const ordered = (await read()).approvals
    expect(ordered.map(item => item.subagent)).toEqual(['Cedar', 'Maple', 'Pine'])
    // The approvals reach the page one by one and the rows reorder as they do: the newest Maple is the one waiting.
    const waitingMaple = row(autonomous, 'Maple').filter({ hasText: '需要你' })
    await waitingMaple.getByRole('button', { name: /Maple/u }).click()
    await memberApproval.click()
    await expect.poll(() => card.getAttribute('data-approval-id')).toBe(ordered[1]!.id)
    const reject = (id: string) =>
      owner.json(`approvals/${id}`, {
        method: 'POST',
        body: { decision: 'reject', requestId: randomUUID() },
      })
    await reject(ordered[0]!.id)
    await expect.poll(() => card.locator('.approval-pager').textContent()).toMatch(/1\s*[/／]\s*2/u)
    expect(await card.getAttribute('data-approval-id')).toBe(ordered[1]!.id)
    for (const item of ordered.slice(1)) await reject(item.id)
    await expect.poll(async () => (await read()).summary.status).toBe('idle')

    const historicalMembers = await teamMembers()
    await owner.json(`${path}/prompt`, {
      method: 'POST',
      body: { prompt: 'team 后台停止夹具', requestId: randomUUID() },
    })
    await expect
      .poll(async () => {
        const detail = await read()
        return detail.messages
          .filter(message => message.role === 'assistant' && message.state === 'completed')
          .map(message => message.text)
          .join('')
          .includes('Lead finished before Cedar')
          ? detail.summary.status
          : undefined
      })
      .toBe('running')
    const runId = (await read()).summary.runId
    expect(runId).toEqual(expect.any(String))
    await openOverview()
    await row(autonomous, 'Cedar').filter({ hasText: '运行中' }).getByRole('button').first().waitFor()
    await cedar.getByText('已完成', { exact: true }).waitFor()
    expect(await stop.count()).toBe(1)
    await reachable(stop)
    const write = cancelResponse()
    await stop.tap()
    await expect.poll(async () => (await readFile(trace, 'utf8')).includes('background-member-interrupted')).toBe(true)
    expect((await read()).summary.status).toBe('running')
    await expect.poll(() => stop.getAttribute('aria-busy')).toBe('true')
    await writeFile(stopGate, '', { flag: 'wx' })
    const response = await write
    expect(response.ok()).toBe(true)
    const payload = response.request().postDataJSON() as { runId: string; requestId: string }
    expect(payload).toMatchObject({ runId, requestId: expect.any(String) })
    const first = (await response.json()) as { receipt: CancelReceipt }
    expect(first.receipt).toMatchObject({ ...payload, outcome: 'stopped', status: 'cancelled' })
    const replay = (await page.evaluate(
      async ({ path, payload }) =>
        (
          await fetch(`/link/api/${path}/cancel`, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          })
        ).json(),
      { path, payload },
    )) as { receipt: { replay?: true } }
    expect(replay.receipt).toEqual({ ...first.receipt, replay: true })
    const afterDelegation = await teamMembers()
    expect(afterDelegation.filter(message => historicalMembers.some(previous => previous.id === message.id))).toEqual(historicalMembers)
    expect(afterDelegation.filter(message => message.subagent?.status === 'cancelled')).toHaveLength(1)

    await owner.json(`${path}/prompt`, {
      method: 'POST',
      body: { prompt: 'team 孙成员停止夹具', requestId: randomUUID() },
    })
    await expect
      .poll(async () => {
        const detail = await read()
        return detail.messages
          .filter(message => message.role === 'assistant' && message.state === 'completed')
          .map(message => message.text)
          .join('')
          .includes('Lead and direct members have finished')
          ? detail.summary.status
          : undefined
      })
      .toBe('running')
    await row(autonomous, 'Cedar delegate').filter({ hasText: '运行中' }).getByRole('button').first().waitFor()
    await reachable(stop)
    const nestedCancel = cancelResponse()
    await stop.tap()
    expect((await (await nestedCancel).json()).receipt).toMatchObject({ outcome: 'stopped', status: 'cancelled' })

    const settledMembers = await teamMembers()
    await owner.json(`${path}/prompt`, {
      method: 'POST',
      body: { prompt: 'sleep 普通会话运行', requestId: randomUUID() },
    })
    await expect.poll(async () => (await read()).summary.status).toBe('running')
    const ordinaryRunId = (await read()).summary.runId
    expect(ordinaryRunId).toEqual(expect.any(String))
    expect(ordinaryRunId).not.toBe(runId)
    // Stopping a later run from its own composer cannot change these historical members.
    await showAll()
    await cedar.getByText('已完成', { exact: true }).waitFor()
    await reachable(stop)
    const ordinaryCancel = cancelResponse()
    await stop.tap()
    const ordinaryResponse = await ordinaryCancel
    expect(ordinaryResponse.ok()).toBe(true)
    const ordinaryPayload = ordinaryResponse.request().postDataJSON() as { runId: string; requestId: string }
    expect(ordinaryPayload).toMatchObject({ runId: ordinaryRunId, requestId: expect.any(String) })
    expect((await ordinaryResponse.json()).receipt).toMatchObject({ ...ordinaryPayload, outcome: 'stopped', status: 'cancelled' })
    expect(await teamMembers()).toEqual(settledMembers)

    // A Codex session that is a member of a team offers no 「用团队分工」, Codex's own subagents included.
    const other = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { harnessId: 'codex', prompt: 'echo 另一个会话', requestId: randomUUID() },
    })
    await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${other.sessionId}`)).summary.status).toBe('idle')
    const answer = await owner.json<TeamAnswer>(`tasks/${other.sessionId}/team`, {
      method: 'POST',
      body: { requestId: randomUUID(), tasks: [{ title: '成员', prompt: 'echo 成员', harnessId: 'codex' }] },
    })
    const memberId = answer.team.members[0]!.sessionId!
    await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${memberId}`)).codexTeam).toBe('available')
    await cedar.getByRole('button', { name: /Cedar/u }).click()
    await child.getByRole('heading', { name: 'Cedar', exact: true }).waitFor()
    await openSession(page, memberId)
    await page.locator('.team-member-line').waitFor()
    expect(await child.count()).toBe(0)
    expect(await entry.count()).toBe(0)
  } finally {
    await browser?.close()
    await host?.close()
    await rm(root, { recursive: true, force: true })
  }
})

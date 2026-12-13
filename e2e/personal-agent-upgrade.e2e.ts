import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { chromium, type Page } from '@playwright/test'
import { expect, it } from 'vitest'
import type { AppSnapshot, CustomAgent, CustomAgentPatch, TaskDetail, WorkspaceInfo } from '@latch-code/protocol'
import { FAKE_ACP_AGENT } from '@latch-code/testkit'
import type { HarnessPlugin } from '@latch-code/sdk'
import { browserLaunchOptions, connected, enrollBrowser } from './helpers/browser.ts'
import { startTestHost } from './helpers/host.ts'
import { noHorizontalOverflow } from './helpers/layout.ts'
import { stillMotion } from './helpers/visual.ts'

const exec = promisify(execFile)
const OUT = 'test-results/personal-agent-upgrade-ui'
const still = (page: Page) =>
  page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter(animation => Number.isFinite(animation.effect?.getComputedTiming().activeDuration))
        .map(animation => animation.finished.catch(() => undefined)),
    ),
  )

const plugin: HarnessPlugin = {
  id: 'ui-check-plugin',
  name: 'UI check fixture',
  version: '1',
  description: '',
  activate(ctx) {
    ctx.registerProvider({
      id: 'ui-check-model',
      name: 'UI check fixture',
      model: 'fixture',
      async *stream({ messages }) {
        const last = messages.at(-1)
        const lastUser = messages.findLast(item => item.role === 'user')?.content ?? ''
        const dispatchMatch = last?.role === 'user' ? /dispatch:([A-Za-z0-9_-]+)/u.exec(lastUser) : null
        if (dispatchMatch) {
          const projectId = dispatchMatch[1]!
          yield {
            type: 'tool-call',
            call: {
              id: 'call_dispatch_1',
              name: 'start_code_session',
              arguments: {
                projectId,
                requirements: '修复重试幂等与超时告警：在独立工作树定位重试风暴并补齐单测。',
              },
            },
          }
          yield { type: 'finish', reason: 'tool-calls' }
          return
        }
        if (last?.role === 'user' && lastUser.includes('need-approval')) {
          yield {
            type: 'tool-call',
            call: {
              id: 'call_approval_1',
              name: 'ui_gate_tool',
              arguments: { command: 'deploy preview' },
            },
          }
          yield { type: 'finish', reason: 'tool-calls' }
          return
        }
        yield { type: 'text', text: '已在独立工作树派出 Code 任务，可随时点开查看编辑器、差异与终端。' }
        yield { type: 'finish', reason: 'stop' }
      },
    })
    ctx.registerTool({
      name: 'ui_gate_tool',
      description: 'Requires approval',
      requiresApproval: true,
      parameters: { type: 'object', properties: { command: { type: 'string' } } },
      async execute() {
        return { text: 'ok' }
      },
    })
  },
}

it('renders delegated worktree Code tasks, Code-space jump, L3 interval schedule controls, and phone inline decisions across light and dark viewports', async () => {
  await mkdir(OUT, { recursive: true })
  const root = await realpath(await mkdtemp(join(tmpdir(), 'latch-pa-ui-')))
  const host = await startTestHost({ providerId: 'ui-check-model', plugins: [plugin] })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const repoDir = join(root, 'payments-service')
    await exec('git', ['init', '-b', 'main', repoDir])
    await exec('git', ['-C', repoDir, 'config', 'user.email', 'ui@example.com'])
    await exec('git', ['-C', repoDir, 'config', 'user.name', 'UI Check'])
    await writeFile(join(repoDir, 'index.ts'), 'export const retry = 3\n')
    await exec('git', ['-C', repoDir, 'add', '.'])
    await exec('git', ['-C', repoDir, 'commit', '-m', 'init'])

    expect((await owner.addFolders({ paths: [repoDir], name: 'payments-service' })).status).toBeLessThan(300)
    const projectId = (await owner.json<{ workspaces: WorkspaceInfo[] }>('workspaces')).workspaces.find(
      item => item.name === 'payments-service',
    )!.id

    let coordinator = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: {
        name: '研发总管',
        description: '统筹需求与分派工作树任务',
        requestId: randomUUID(),
        harnessId: 'standard',
        mode: 'agent',
        skills: [],
      },
    })
    coordinator = await owner.json<CustomAgent>(`custom-agents/${coordinator.id}`, {
      method: 'PATCH',
      body: { requestId: randomUUID(), baseRevision: coordinator.revision, canDispatchCode: true } satisfies CustomAgentPatch,
    })

    const coordChat = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { requestId: randomUUID(), customAgentId: coordinator.id, mode: 'agent', prompt: `dispatch:${projectId}` },
    })
    await expect
      .poll(
        async () => {
          const detail = await owner.json<TaskDetail>(`tasks/${coordChat.sessionId}`)
          if (detail.summary.status === 'failed') throw new Error(`coordChat failed: ${JSON.stringify(detail.messages)}`)
          return detail.summary.status
        },
        { timeout: 15_000 },
      )
      .toBe('idle')
    expect((await owner.json<AppSnapshot>('snapshot')).handoffs?.length).toBeGreaterThanOrEqual(1)

    await owner.json('automations', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: '代码仓巡检',
        customAgentId: coordinator.id,
        prompt: '检查最近构建与测试',
        schedule: { kind: 'interval', hours: 4, time: '09:00' },
        notify: true,
      },
    })

    await owner.confirmedJson('agents', {
      body: { id: 'claude-acp', name: 'Claude Code', command: process.execPath, args: [FAKE_ACP_AGENT] },
    })
    await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: {
        name: '值班巡检',
        description: '外部 Harness 定时巡检',
        requestId: randomUUID(),
        harnessId: 'claude-acp',
        mode: 'agent',
        skills: [],
      },
    })

    const approvalAgent = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: {
        name: '发布助手',
        description: '灰度与预发验证',
        requestId: randomUUID(),
        harnessId: 'standard',
        mode: 'agent',
        skills: [],
      },
    })
    const approvalSession = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { requestId: randomUUID(), customAgentId: approvalAgent.id, mode: 'agent', prompt: 'need-approval' },
    })
    await expect
      .poll(async () => (await owner.json<TaskDetail>(`tasks/${approvalSession.sessionId}`)).summary.status, { timeout: 15_000 })
      .toBe('waiting-approval')

    for (const scheme of ['light', 'dark'] as const) {
      const context = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        colorScheme: scheme,
        reducedMotion: 'reduce',
      })
      await stillMotion(context)
      const page = await context.newPage()
      const browserName = `ui-desktop-${scheme}`
      await enrollBrowser(page, host, { name: browserName })
      const devId = host.host.security.devices.list().find(d => d.name === browserName)!.id
      await owner.confirmed(`devices/${devId}`, {
        method: 'PATCH',
        body: { dataScope: 'all', scopes: ['view', 'run', 'approve:standard', 'approve:elevated'] },
      })
      await page.reload()
      await connected(page)

      await page.getByRole('radio', { name: '我的 Agent', exact: true }).first().click()
      await page
        .getByRole('button', { name: /^研发总管/u })
        .first()
        .click()
      if (
        !(await page
          .getByRole('region', { name: '研发总管 的资料', exact: true })
          .isVisible()
          .catch(() => false))
      ) {
        await page.getByRole('button', { name: '研发总管 的资料', exact: true }).first().click()
      }
      const profile = page.getByRole('region', { name: '研发总管 的资料', exact: true }).last()
      const delegated = profile.getByRole('group', { name: '派出的代码会话' })
      await delegated.waitFor({ state: 'visible' })
      await profile.getByText(/每 4 小时/u).waitFor({ state: 'visible' })
      await still(page)
      await noHorizontalOverflow(page)
      await page.screenshot({ path: join(OUT, `desktop-1440-delegated-${scheme}.png`) })

      // Verify 1-click jump from AgentProfile into Code space session on light run.
      if (scheme === 'light') {
        await delegated.getByRole('button').first().click()
        await expect.poll(() => page.getByRole('radio', { name: 'Code', exact: true }).first().getAttribute('aria-checked')).toBe('true')
        await page.getByRole('radio', { name: '我的 Agent', exact: true }).first().click()
        await page
          .getByRole('button', { name: /^研发总管/u })
          .first()
          .click()
        if (
          !(await page
            .getByRole('region', { name: '研发总管 的资料', exact: true })
            .isVisible()
            .catch(() => false))
        ) {
          await page.getByRole('button', { name: '研发总管 的资料', exact: true }).first().click()
        }
      }

      const reopenProfile = page.getByRole('region', { name: '研发总管 的资料', exact: true }).last()
      await reopenProfile.getByRole('button', { name: '设置', exact: true }).click()
      const dispatchLabel = reopenProfile.getByText('允许派出代码会话')
      await dispatchLabel.waitFor({ state: 'visible' })
      await dispatchLabel.scrollIntoViewIfNeeded()
      await still(page)
      await noHorizontalOverflow(page)
      await page.screenshot({ path: join(OUT, `desktop-1440-agent-form-${scheme}.png`) })
      await reopenProfile.getByRole('button', { name: '研发总管', exact: true }).click()

      await page
        .getByRole('button', { name: /^值班巡检/u })
        .first()
        .click()
      if (
        !(await page
          .getByRole('region', { name: '值班巡检 的资料', exact: true })
          .isVisible()
          .catch(() => false))
      ) {
        await page.getByRole('button', { name: '值班巡检 的资料', exact: true }).first().click()
      }
      const acpProfile = page.getByRole('region', { name: '值班巡检 的资料', exact: true }).last()
      await acpProfile.getByRole('group', { name: '即将进行' }).getByRole('button').first().click()
      await acpProfile.getByRole('button', { name: '新建定时', exact: true }).click()
      await acpProfile.getByRole('radio', { name: '间隔', exact: true }).click()
      await acpProfile.getByText('起始时间').waitFor({ state: 'visible' })
      await still(page)
      await noHorizontalOverflow(page)
      await page.screenshot({ path: join(OUT, `desktop-1440-l3-schedule-${scheme}.png`) })

      await context.close()
    }

    // Tablet (820x1180) dark
    {
      const context = await browser.newContext({
        viewport: { width: 820, height: 1180 },
        colorScheme: 'dark',
        reducedMotion: 'reduce',
      })
      await stillMotion(context)
      const page = await context.newPage()
      await enrollBrowser(page, host, { name: 'ui-tablet-dark' })
      const devId = host.host.security.devices.list().find(d => d.name === 'ui-tablet-dark')!.id
      await owner.confirmed(`devices/${devId}`, { method: 'PATCH', body: { dataScope: 'all' } })
      await page.reload()
      await connected(page)

      await page.getByRole('button', { name: '我的 Agent', exact: true }).filter({ visible: true }).click()
      await page
        .getByRole('list', { name: '我的 Agent', exact: true })
        .getByRole('button', { name: /^研发总管/u })
        .first()
        .click()
      if (
        !(await page
          .getByRole('region', { name: '研发总管 的资料', exact: true })
          .isVisible()
          .catch(() => false))
      ) {
        await page.getByRole('button', { name: '研发总管 的资料', exact: true }).first().click()
      }
      await page
        .getByRole('region', { name: '研发总管 的资料', exact: true })
        .last()
        .getByRole('group', { name: '派出的代码会话' })
        .waitFor({ state: 'visible' })
      await still(page)
      await noHorizontalOverflow(page)
      await page.screenshot({ path: join(OUT, 'tablet-820-delegated-dark.png') })
      await context.close()
    }

    // Phone (390x844) light & dark inline decision expansion
    for (const scheme of ['light', 'dark'] as const) {
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        colorScheme: scheme,
        reducedMotion: 'reduce',
      })
      await stillMotion(context)
      const page = await context.newPage()
      const browserName = `ui-phone-${scheme}`
      await enrollBrowser(page, host, { name: browserName })
      const devId = host.host.security.devices.list().find(d => d.name === browserName)!.id
      await owner.confirmed(`devices/${devId}`, {
        method: 'PATCH',
        body: { dataScope: 'all', scopes: ['view', 'run', 'approve:standard', 'approve:elevated'] },
      })
      await page.reload()
      await connected(page)

      await page.getByRole('navigation', { name: '主导航' }).getByRole('button', { name: '我的 Agent', exact: true }).click()
      const needsYou = page.locator('[data-group="attention"]')
      await needsYou.waitFor({ state: 'visible' })
      await needsYou.getByRole('button', { name: '允许', exact: true }).waitFor({ state: 'visible' })
      await still(page)
      await noHorizontalOverflow(page)
      await page.screenshot({ path: join(OUT, `phone-390-inline-decision-${scheme}.png`) })
      await context.close()
    }
  } finally {
    await browser.close()
    await host.close()
    await rm(root, { recursive: true, force: true })
  }
})

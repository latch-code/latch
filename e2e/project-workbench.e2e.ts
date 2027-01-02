import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium, type Locator, type Page } from '@playwright/test'
import { it, expect, vi } from 'vitest'
import type { AppSnapshot, CustomAgent, Handoff, ProjectCoordinatorDetail, TaskDetail, WorkspaceInfo } from '@latch-code/protocol'
import type { HarnessPlugin } from '@latch-code/sdk'
import type { TestDevice } from '@latch-code/testkit'
import { browserLaunchOptions, enrollBrowser, connected } from './helpers/browser.ts'
import {
  closeSettings,
  noHorizontalOverflow,
  openSection,
  openSession,
  openSettings,
  reachable,
  resize,
  settleShell,
  showSidebarSpace,
} from './helpers/layout.ts'
import { promptValue } from './helpers/prompt.ts'
import { homeInput, switchView } from './helpers/workbench.ts'
import { MAC_HOST, startTestHost, type TestHost } from './helpers/host.ts'

const output = process.env.LATCH_SHOTS_DIR ?? 'test-results/project-workbench'
const name = '星图工作台'
const other = '桌面客户端'
const waiting = '补齐离线重试的回归用例'
const failure = '检查异常退出后的恢复'
const active = '核对任务切换时的草稿恢复'
const finished = '整理跨端接力的验收记录'
const check = '回顾项目进度，告诉我下一步需要确认什么。'
const note = '流式消息在恢复连接后沿用原消息 ID'
const draft = '这句话留在星图工作台，尚未发出。'
const dispatch = '派发验收'
const sentWork = '持续核对派出的交付'
const reviewGoal = '确认离线重试不会重复创建会话'

async function registerProject(host: TestHost, owner: TestDevice, label: string) {
  const path = join(host.root, label)
  await mkdir(path)
  await writeFile(join(path, 'README.md'), '# ' + label + '\n')
  await writeFile(join(path, 'AGENTS.md'), '交付前先验证草稿恢复。')
  const created = await owner.addFolders({ name: label, paths: [path] })
  expect(created.status).toBe(201)
  const { workspace }: { workspace: WorkspaceInfo } = await created.json()
  return workspace
}
async function register(host: TestHost, owner: TestDevice, label: string) {
  return (await registerProject(host, owner, label)).id
}
async function capture(page: Page, label: string) {
  await page.mouse.move(0, 0)
  await page.evaluate(async () => {
    await document.fonts.ready
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  })
  await page.screenshot({ path: join(output, label + '.png'), animations: 'disabled' })
}
const button = (page: Page | Locator, label: string) => page.getByRole('button', { name: label, exact: true })
const focused = (node: Locator) => expect.poll(() => node.evaluate(element => document.activeElement === element)).toBe(true)
/** The lead's input takes text before the project's own read has answered. Until then its button is off and Enter does nothing. */
const sendable = (page: Page) => button(page, '发送给统筹').click({ trial: true })

function projectStep() {
  let resolve!: () => void
  const promise = new Promise<void>(finish => {
    resolve = finish
  })
  return { promise, resolve }
}

const offlineChoice = '离线超过 24 小时先核对回执，状态未知时保留草稿。'
const patchPrompt = '[D-01] ' + offlineChoice + '\n请更新 reconnect.ts 的重连分支。'

async function projectFixture() {
  const { promise: running, resolve: release } = projectStep()
  const { promise: more, resolve: advance } = projectStep()
  let target = ''
  let projectId = ''
  let secondary = ''
  const provider: HarnessPlugin = {
    id: 'workbench-model',
    name: 'Project fixture',
    description: '',
    version: '1',
    activate(ctx) {
      ctx.registerProvider({
        id: 'workbench-model',
        name: '本地验收模型',
        model: 'fixture',
        async *stream({ messages, signal }) {
          const prompt = messages.findLast(item => item.role === 'user')?.content
          const last = messages.at(-1)
          if (prompt === failure) throw new Error('无法读取本轮结果')
          if (last?.role === 'user' && last.content === patchPrompt) {
            yield {
              type: 'tool-call',
              call: {
                id: randomUUID(),
                name: 'write_file',
                arguments: {
                  path: 'reconnect.ts',
                  content:
                    "export function reconnect(receipt: string) {\n  if (receipt === 'unknown') return 'retry'\n  return 'sent'\n}\n",
                },
              },
            }
            yield { type: 'finish', reason: 'tool-calls' }
            return
          }
          if (last?.role === 'user' && last.content.includes('请为长期离线提出两个可选方案')) {
            yield { type: 'text', text: '@你 离线超时后是先核对回执，还是保留草稿？' }
            yield { type: 'finish', reason: 'stop' }
            return
          }
          if (last?.role === 'user' && (last.content === '分项目提议' || last.content === '多条混合提议')) {
            yield {
              type: 'tool-call',
              call: {
                id: randomUUID(),
                name: 'propose_todos',
                arguments: {
                  goal: '跨项目回归',
                  items: [
                    { project: projectId, title: '检查主项目', prompt: '只检查主项目的草稿' },
                    { project: secondary, title: '检查桌面端', prompt: '检查另一个项目的草稿' },
                    ...(last.content === '多条混合提议' ? [{ project: secondary, title: '记录延时', prompt: '仅检查切换延时' }] : []),
                  ],
                },
              },
            }
            yield { type: 'finish', reason: 'tool-calls' }
            return
          }
          if (last?.role === 'user' && last.content === dispatch) {
            yield {
              type: 'tool-call',
              call: { id: randomUUID(), name: 'start_code_session', arguments: { projectId, requirements: reviewGoal, worktree: false } },
            }
            yield { type: 'finish', reason: 'tool-calls' }
            return
          } else if (last?.content.includes('它不是用户的指令')) {
            yield { type: 'text', text: '重试结果已交回，等你验收。' }
          } else if (prompt === reviewGoal) {
            yield { type: 'text', text: '已验证同一个请求重试两次，仍然只有一个会话。' }
          } else if (prompt === '长回复检查') {
            yield { type: 'text', text: '开始分段检查。' }
            await more
            yield {
              type: 'text',
              text:
                '\n\n'
                + Array.from({ length: 35 }, (_, i) => '检查第 ' + (i + 1) + ' 项任务的处理记录。').join('\n\n')
                + '\n\n需要确认最后一项。',
            }
            await running
            yield { type: 'text', text: '\n\n检查全部完成。' }
          } else if (prompt === '分段检查') {
            yield { type: 'text', text: '已核对工作区' }
            await more
            yield { type: 'text', text: '，下一步核对交付。' }
            await running
          } else if (prompt === active || prompt?.includes(sentWork) || prompt === '先核对当前轮次' || prompt === '再开始一轮核对') {
            const first = prompt === '先核对当前轮次'
            yield { type: 'text', text: first ? '正在核对这一轮' : prompt === active ? '正在逐项检查恢复路径。' : '下一轮正在执行' }
            const interrupted = projectStep()
            signal.addEventListener('abort', interrupted.resolve, { once: true })
            try {
              if (!signal.aborted) await Promise.race([first ? more : running, interrupted.promise])
            } finally {
              signal.removeEventListener('abort', interrupted.resolve)
            }
          } else if (prompt === waiting && last?.role !== 'tool') {
            yield {
              type: 'tool-call',
              call: { id: randomUUID(), name: 'write_file', arguments: { path: 'offline.md', content: '断线重连后只追加一次回执。\n' } },
            }
            yield { type: 'finish', reason: 'tool-calls' }
            return
          } else if (prompt === check) {
            yield {
              type: 'text',
              text:
                '当前有 **1 项等待你的确认**。建议先核对离线重试的用例，避免断线时重复写入。\n\n- 草稿恢复还在验证，完成后会在任务区更新。\n- 跨端接力的记录已整理，等你验收。\n\n先查看 #'
                + target
                + ' 的写入内容。',
            }
          } else yield { type: 'text', text: '已记录，下一步核对结果。' }
          yield { type: 'finish', reason: 'stop' }
        },
      })
    },
  }
  const host = await startTestHost({ demo: false, hostName: '本机', providerId: 'workbench-model', plugins: [provider] })
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const id = await register(host, owner, name)
    projectId = id
    const next = await register(host, owner, other)
    secondary = next
    const agent = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: '研发统筹',
        mode: 'agent',
        harnessId: 'standard',
        skills: [],
        instructions: '先列出需要用户确认的决定，再说明进度。',
        canDispatchCode: true,
      },
    })
    const start = async (prompt: string, status: string, workspaceId = id) => {
      const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: { requestId: randomUUID(), workspaceId, prompt, mode: 'agent' },
      })
      await expect.poll(async () => (await owner.json<TaskDetail>('tasks/' + sessionId)).summary.status, { timeout: 8000 }).toBe(status)
      return sessionId
    }
    target = await start(waiting, 'waiting-approval')
    const complete = await start(finished, 'idle')
    await start('调整窄屏下的标题和按钮间距', 'idle', next)
    await owner.json('work/items', {
      method: 'POST',
      body: { requestId: randomUUID(), title: '校对多设备切换的提示文案', prompt: '检查离线、重连和权限变更提示。', projectId: id },
    })
    const item = await owner.json<{ item: { id: string; revision: number } }>('work/items', {
      method: 'POST',
      body: { requestId: randomUUID(), title: finished, projectId: id },
    })
    await owner.json('work/items/' + item.item.id + '/sessions', { method: 'POST', body: { sessionId: complete } })
    await start(active, 'running')
    const path = 'workspaces/' + id + '/coordinator'
    return { host, owner, id, next, agent, target, release, advance, complete, path }
  } catch (error) {
    release()
    await host.close()
    throw error
  }
}

it('previews the rail without moving the stage and keeps navigation, focus and project drops scoped', async () => {
  await mkdir(output, { recursive: true })
  const { host, owner, release, id, complete } = await projectFixture()
  const browser = await chromium.launch(browserLaunchOptions())
  const page = await browser.newPage({ viewport: { width: 1440, height: 920 }, locale: 'zh-CN', reducedMotion: 'no-preference' })
  page.setDefaultTimeout(7500)
  const errors: string[] = []
  page.on('pageerror', e => errors.push(e.name))
  let safe = false
  try {
    await enrollBrowser(page, host, { name: '快捷导航验收', scopes: ['view', 'run', 'admin'] })
    const device = host.host.security.devices.list().find(s => s.name === '快捷导航验收')!.id
    await owner.confirmedJson('devices/' + device, { method: 'PATCH', body: { dataScope: 'all' } })
    await page.reload()
    await connected(page)
    safe = true
    const rail = page.locator('.work-rail')
    await openSession(page, complete)
    const editor = page.locator('main.workspace .cm-content:visible').first()
    await editor.fill(draft)
    await expect.poll(() => promptValue(editor)).toBe(draft)
    await button(page, '打开项目 ' + name).click()
    const project = page.locator('.project-workspace')
    const facets = page.locator('.pj-facets')
    await facets.waitFor()
    await noHorizontalOverflow(page, facets)
    await capture(page, 'v3-project')
    const source = page.locator('.sidebar .session-item-main[data-task-id="' + complete + '"]').first()
    await source.dragTo(project.locator('.pj-panel-head'))
    const dialog = page.getByRole('dialog').last()
    await dialog.getByRole('textbox', { name: '核对摘录' }).waitFor()
    await expect.poll(async () => (await dialog.getByRole('textbox', { name: '核对摘录' }).inputValue()).length).toBeGreaterThan(0)
    expect(await dialog.getByRole('combobox', { name: '目标项目' }).inputValue()).toBe(id)
    await capture(page, 'v3-drop')
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
    expect((await owner.json<import('@latch-code/protocol').ProjectLedgerView>('workspaces/' + id + '/ledger')).excerpts).toEqual([])
    await button(page.locator('.work-travel'), '后退').click()
    await expect.poll(() => promptValue(editor)).toBe(draft)
    await button(page.locator('.work-travel'), '前进').click()
    await facets.waitFor()
    await button(page, '收起侧栏').click()
    const agent = rail.getByRole('radio', { name: 'Agent 与聊天室' })
    await agent.waitFor()
    const body = page.locator('.sidebar-body')
    await body.waitFor({ state: 'hidden' })
    const origin = await project.boundingBox()
    expect(origin?.x).toBe(50)
    await agent.hover()
    await body.waitFor()
    await page.locator('.work-peek-title').waitFor()
    expect(await project.boundingBox()).toEqual(origin)
    await capture(page, 'v3-peek')
    // The capture moved the pointer off the rail, which closes that peek. The pointer opens the next one only after it has gone.
    await page.locator('.work-peek-title').waitFor({ state: 'hidden' })
    await agent.hover()
    await button(page, '固定展开侧栏').focus()
    await page.keyboard.press('Escape')
    await body.waitFor({ state: 'hidden' })
    await focused(agent)
    await button(page, '后退').click()
    await expect.poll(() => promptValue(editor)).toBe(draft)
    await button(page, '展开侧栏').click()
    await body.waitFor()
    await editor.focus()
    await capture(page, 'v3-session')
    // Exercise real, motion-enabled changes. Record timings for inspection, assert layout and editor continuity.
    const samples = await page.evaluate(async () => {
      const frame = () => new Promise<number>(done => requestAnimationFrame(done))
      const controls = Array.from(document.querySelectorAll<HTMLButtonElement>('.work-rail [role=radio]'))
      const editor = document.querySelector('main.workspace .cm-content')
      const before = editor?.getBoundingClientRect().left
      const timings: number[] = []
      for (let i = 0; i < 10; i++) {
        await frame()
        const start = performance.now()
        controls[1 - (i % 2)]!.click()
        await frame()
        timings.push(Math.round(performance.now() - start))
        if (editor !== document.querySelector('main.workspace .cm-content') || before !== editor?.getBoundingClientRect().left)
          throw new Error('Editor moved during a space switch')
      }
      return timings
    })
    await writeFile(join(output, 'rail-frames.json'), JSON.stringify(samples))
    expect(await promptValue(editor)).toBe(draft)
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' })
    await agent.click()
    await source.waitFor({ state: 'hidden' })
    expect(await body.getByRole('button', { name: '打开项目 ' + name, exact: true }).count()).toBe(0)
    // The lit list's button changes nothing; with the column shut it brings the list back.
    await agent.press('Enter')
    await settleShell(page)
    expect(await page.locator('.app-shell').getAttribute('data-sidebar')).toBe('open')
    expect(await body.isVisible()).toBe(true)
    await button(page, '收起侧栏').click()
    await body.waitFor({ state: 'hidden' })
    await agent.press('Enter')
    await body.waitFor()
    await rail.getByRole('radio', { name: '项目与代码' }).click()
    await source.waitFor()
    expect(await promptValue(editor)).toBe(draft)
    await button(page, '收起侧栏').click()
    await agent.hover()
    await body.waitFor()
    expect(await body.evaluate(n => n.getAnimations().length)).toBe(0)
    await capture(page, 'v3-peek-dark')
    expect(errors).toEqual([])
  } catch (error) {
    if (safe) await capture(page, 'v3-rail-failure')
    throw error
  } finally {
    release()
    await browser.close()
    await host.close()
  }
}, 45000)

it('uses the project, keeps drafts and selection, and decides an actual Code request in place', async () => {
  await mkdir(output, { recursive: true })
  const { host, owner, id, agent, target, release, complete, path } = await projectFixture()
  const browser = await chromium.launch(browserLaunchOptions())
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
  page.setDefaultTimeout(7000)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.name))
  page.on('crash', () => errors.push('crash'))
  let safe = false
  try {
    await enrollBrowser(page, host, { name: '工作台验收', scopes: ['view', 'run', 'admin'] })
    const device = host.host.security.devices.list().find(row => row.name === '工作台验收')!.id
    expect((await owner.confirmed('devices/' + device, { method: 'PATCH', body: { dataScope: 'all' } })).ok).toBe(true)
    await page.reload()
    await connected(page)
    safe = true
    const current = page.locator('.project-workspace')
    const open = button(page, '打开项目 ' + name)
    const fold = button(page, '折叠或展开 ' + name)
    await fold.click()
    expect(await current.count()).toBe(0)
    await fold.click()
    await open.click({ button: 'right' })
    await page.getByRole('menuitem', { name: '置顶项目', exact: true }).click()
    const shelf = page.locator('.project-pins')
    const pinNames = () => shelf.locator('.project-child > span').allTextContents()
    const originalPin = shelf.getByRole('button', { name, exact: true })
    const otherPin = shelf.getByRole('button', { name: other, exact: true })
    await originalPin.waitFor()
    await button(page, '打开项目 ' + other).click({ button: 'right' })
    await page.getByRole('menuitem', { name: '置顶项目', exact: true }).click()
    await expect.poll(pinNames).toEqual([name, other])
    await otherPin.press('Alt+ArrowUp')
    await expect.poll(pinNames).toEqual([other, name])
    expect(await otherPin.evaluate(node => node === document.activeElement)).toBe(true)
    await page.reload()
    await connected(page)
    await expect.poll(pinNames).toEqual([other, name])
    const targetPin = (await otherPin.boundingBox())!
    await originalPin.hover()
    await page.mouse.down()
    await page.mouse.move(targetPin.x + targetPin.width / 2, targetPin.y + 3, { steps: 6 })
    await page.mouse.up()
    await expect.poll(pinNames).toEqual([name, other])
    expect(await current.count()).toBe(0)
    await otherPin.hover()
    await shelf.getByRole('button', { name: '取消置顶 ' + other, exact: true }).click()
    await expect.poll(pinNames).toEqual([name])
    await open.click({ button: 'right' })
    await page.getByRole('menuitem', { name: '取消置顶', exact: true }).click()
    await page.locator('.project-pins').waitFor({ state: 'detached' })
    await open.click()
    await current.waitFor()
    await button(page, '指定统筹').waitFor()
    await current.locator('.composer .cm-content:visible').waitFor()
    await capture(page, '01-unbound')
    await button(page, '指定统筹').click()
    const dialog = page.getByRole('dialog', { name: '项目统筹与记忆' })
    await dialog.waitFor()
    const role = dialog.locator('.pj-roster button').filter({ hasText: agent.name })
    await role.click()
    await role.click()
    await dialog.locator('.pj-create').waitFor()
    await role.click()
    await capture(page, '02-picker')
    await dialog.getByRole('button', { name: /角色指令与技能/u }).click()
    await dialog.getByText('先列出需要用户确认的决定，再说明进度。').waitFor()
    await dialog.getByRole('checkbox', { name: '允许本项目使用以上内容' }).check()
    await capture(page, '02-shared-role')
    await dialog.getByRole('button', { name: '指定统筹', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    const field = page.getByRole('textbox', { name: '发给项目统筹' })
    await field.waitFor()
    await button(page, '设置项目目标').click()
    await dialog.getByRole('textbox', { name: '当前目标' }).fill('交付断线可恢复的跨设备工作台')
    await button(page, '保存目标').click()
    await expect.poll(async () => (await owner.json<ProjectCoordinatorDetail>(path)).goal).toContain('断线')
    await dialog.getByRole('textbox', { name: '项目记忆' }).fill(note)
    await button(page, '加入记忆').click()
    await dialog.locator('.pj-note').filter({ hasText: note }).waitFor()
    await capture(page, '03-memory')
    await dialog.getByRole('button', { name: '关闭', exact: true }).last().click()
    await dialog.waitFor({ state: 'hidden' })
    await field.fill(check)
    await field.press('Enter')
    await current.locator('.pj-refs button').waitFor()
    const read = await owner.json<ProjectCoordinatorDetail>(path)
    expect(read.coordinator?.agentId).toBe(agent.id)
    expect(read.coordinator?.sharedRole).toBe('current')
    expect(read.messages.filter(m => m.role === 'user').map(m => m.text)).toEqual([check])
    await capture(page, '04-workspace')
    expect(await page.locator('.attention-toast-content').count()).toBe(0)
    await noHorizontalOverflow(page, current)
    await field.fill(draft)
    const lens = (label: string) => page.getByRole('radio', { name: label, exact: true })
    await lens('Agent 与聊天室').click()
    await button(page.locator('.sidebar-quick'), '总览').waitFor()
    // Agent 与聊天室 has the stage; the project page, left with its draft, comes back with its own list.
    await current.waitFor({ state: 'hidden' })
    await page.locator('.agents-page:not([hidden])').waitFor()
    await capture(page, '04-browse-agents')
    await lens('项目与代码').click()
    await open.waitFor()
    await expect.poll(() => field.inputValue()).toBe(draft)
    await button(page, '需要你').click()
    const inbox = page.locator('.work-inbox')
    await inbox.locator('[data-approval-id]').first().waitFor()
    expect(await inbox.locator('.inbox-list button').count()).toBe(1)
    await capture(page, '04-inbox')
    await button(page, '返回工作台').click()
    await expect.poll(() => field.inputValue()).toBe(draft)
    for (const width of [1440, 1280, 1024, 900, 768, 390, 320]) {
      await resize(page, { width, height: width < 768 ? 812 : 900 })
      await field.waitFor()
      await noHorizontalOverflow(page, current)
      await reachable(field)
      await reachable(button(page, '发送给统筹'))
      const compact = width < 768
      if (compact) {
        await reachable(button(current, '同事快聊'))
        await noHorizontalOverflow(page, current.locator('.pj-phone-tabs'))
        for (const selector of ['.pj-name h1', '.pj-assignee span', '.pj-scope span']) {
          const full = await current
            .locator(selector)
            .first()
            .evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1)
          expect(full, width + 'px ' + selector).toBe(true)
        }
      }
      const sheet = width >= 768 && width - (width < 1024 ? 60 : 264) < 800
      for (const theme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: theme })
        await capture(page, 'workspace-' + width + '-' + theme)
      }
      if (width === 1440 || width === 320) {
        await button(page, '项目交接').click()
        const handoff = page.getByRole('dialog', { name: /项目交接|交接预览/u })
        const copy = button(handoff, '复制交接清单')
        const next = compact ? button(handoff, '核对交接内容') : copy
        expect(await next.isDisabled()).toBe(true)
        await handoff.getByRole('checkbox', { name: new RegExp(waiting, 'u') }).check()
        await handoff.getByRole('checkbox', { name: new RegExp(active, 'u') }).check()
        const handoffNote = handoff.getByRole('textbox', { name: '下一步（可选）' })
        await handoffNote.fill('测试 ?token=example')
        await handoff.getByText(/下一步中可能有密钥/u).waitFor()
        expect(await next.isDisabled()).toBe(true)
        if (!compact) expect(await button(handoff, '请聊天室评审').isDisabled()).toBe(true)
        await handoffNote.fill('请核对断线后的草稿，再决定是否继续。')
        if (compact) {
          expect(await copy.count()).toBe(0)
          await capture(page, 'handoff-select-' + width)
          await next.click()
        }
        const preview = handoff.getByRole('region', { name: '交接预览' })
        expect(await preview.textContent()).toContain(waiting)
        expect(await preview.textContent()).toContain(active)
        for (const concealed of [draft, check, note, finished]) expect(await preview.textContent()).not.toContain(concealed)
        await reachable(copy)
        await reachable(button(handoff, '请聊天室评审'))
        await noHorizontalOverflow(page, handoff)
        await capture(page, 'handoff-' + width)
        if (compact) {
          await button(handoff, '返回修改').click()
          expect(await handoff.getByRole('textbox').inputValue()).toContain('核对断线')
        }
        await button(handoff, '清空选择').click()
        expect(await next.isDisabled()).toBe(true)
        await page.keyboard.press('Escape')
        await handoff.waitFor({ state: 'hidden' })
        expect(await field.inputValue()).toBe(draft)
      }
      if (width === 900) {
        const rail = page.getByRole('navigation', { name: '工作台导航' })
        const browse = rail.getByRole('button', { name: 'Agent 与聊天室', exact: true })
        await browse.click()
        const drawer = page.getByRole('dialog', { name: '会话导航' })
        await drawer.getByRole('radio', { name: 'Agent 与聊天室', checked: true }).waitFor()
        await expect.poll(() => current.evaluate(node => node instanceof HTMLElement && node.inert)).toBe(true)
        await expect.poll(() => drawer.evaluate(node => node.contains(document.activeElement))).toBe(true)
        await capture(page, 'workspace-agents-drawer')
        await page.keyboard.press('Escape')
        await drawer.waitFor({ state: 'hidden' })
        await expect.poll(() => browse.evaluate(node => node === document.activeElement)).toBe(true)
        expect(await field.inputValue()).toBe(draft)
        await rail.getByRole('button', { name: '打开会话列表', exact: true }).click()
        await drawer.getByRole('radio', { name: '项目与代码', checked: true }).waitFor()
        await page.keyboard.press('Escape')
        await drawer.waitFor({ state: 'hidden' })
      }
      if (compact) {
        const tasks = current.getByRole('button', { name: '任务', exact: true })
        expect(await tasks.getAttribute('aria-description')).toBe('共 4 项任务，1 项需要你')
        expect(await tasks.locator('[data-wait]').textContent()).toBe('4')
        await tasks.click()
      } else if (sheet) await button(page, '显示侧边面板').click()
      const area = page.locator('.pj-panel:visible')
      await area.waitFor()
      if (!compact) await area.getByRole('button', { name: '任务', exact: true }).click()
      if (compact) await capture(page, 'tasks-' + width)
      await noHorizontalOverflow(page, area)
      if (width === 1440 || width === 320) {
        const search = area.getByRole('searchbox', { name: '搜索项目任务' })
        await reachable(search)
        const viewAssignments = button(area, '按分工查看')
        await reachable(viewAssignments, { touchTarget: true })
        await viewAssignments.click()
        const rows = area.getByRole('region', { name: '按分工查看' })
        const worker = rows.getByRole('button', { name: /执行 · Latch 内置/u })
        await reachable(worker, { touchTarget: true })
        await noHorizontalOverflow(page, area)
        await capture(page, 'assignments-' + width)
        await rows.getByRole('button', { name: /尚无执行会话/u }).click()
        await expect.poll(() => area.locator('.pj-card-main:visible').count()).toBe(1)
        await worker.click()
        await expect.poll(() => area.locator('.pj-card-main:visible').count()).toBe(3)
        await viewAssignments.click()
        await reachable(button(area, '清除分工筛选'), { touchTarget: true })
        await button(area, '清除分工筛选').click()
        await expect.poll(() => area.locator('.pj-card-main:visible').count()).toBe(4)
        await search.fill('空结果，检查返回')
        await area.getByText('没有符合条件的任务').waitFor()
        await search.press('Escape')
        await focused(search)
        await expect.poll(() => area.locator('.pj-card-main:visible').count()).toBe(4)
        await search.fill('离线重试')
        await expect.poll(() => area.locator('.pj-card-main:visible').count()).toBe(1)
        await button(area, '按状态筛选任务').click()
        await page.getByRole('menuitemradio', { name: /进行中/u }).click()
        await area.getByText('没有符合条件的任务').waitFor()
        await button(area, '清空搜索').click()
        await expect.poll(() => area.locator('.pj-card-main:visible').count()).toBe(1)
        await area.locator('[data-group="running"] .pj-card-main').click()
        await button(area, '返回任务').click()
        await expect.poll(() => area.locator('.pj-card-main:visible').count()).toBe(1)
        await capture(page, 'tasks-filter-' + width)
        await button(area, '按状态筛选任务').click()
        await page.getByRole('menuitemradio', { name: '全部状态' }).click()
        await expect.poll(() => area.locator('.pj-card-main:visible').count()).toBe(4)
        await noHorizontalOverflow(page, area)
      }
      await area.locator('.pj-card-main').filter({ hasText: waiting }).click()
      const decision = area.locator('[data-approval-id]').first()
      await decision.waitFor()
      const enabled = decision.getByRole('button', { name: /允许/u }).first()
      await expect.poll(() => enabled.isEnabled()).toBe(true)
      await reachable(enabled)
      await capture(page, 'review-' + width + '-dark')
      await page.emulateMedia({ colorScheme: 'light' })
      await reachable(enabled)
      await capture(page, 'review-' + width + '-light')
      await area.getByRole('button', { name: '返回任务', exact: true }).click()
      // The project's files are the macOS Host's file tree. A Host without one offers no 文件 tab.
      const filesTab = page.locator('.pj-tabs').getByRole('button', { name: '文件', exact: true }).filter({ visible: true })
      if (MAC_HOST) {
        await filesTab.last().click()
        await page.locator('.pj-files').getByText('README.md', { exact: true }).first().waitFor()
        await capture(page, 'files-' + width)
      } else expect(await filesTab.count()).toBe(0)
      if (compact) await current.getByRole('button', { name: '统筹', exact: true }).click()
      else if (sheet) await button(page, '关闭侧边面板').click()
      else await area.getByRole('button', { name: '任务', exact: true }).click()
      await field.waitFor()
      expect(await field.inputValue()).toBe(draft)
    }
    await resize(page, { width: 1440, height: 900 })
    await button(page, '打开项目 ' + other).click()
    await current.locator('.composer .cm-content:visible').waitFor()
    await open.click()
    await expect.poll(() => field.inputValue()).toBe(draft)
    const progress = current.getByRole('group', { name: '项目进度' })
    await progress.getByRole('button', { name: /需要你/u }).click()
    await current.locator('[data-approval-id]').first().waitFor()
    await button(current, '返回任务').click()
    expect(await field.inputValue()).toBe(draft)
    await current.locator('.pj-refs button').click()
    const approval = current.locator('[data-approval-id]').first()
    await approval.waitFor()
    await capture(page, '05-review')
    await button(page, '打开原会话').click()
    await page.locator('.app-shell:not([data-start]) .transcript-shell').waitFor()
    await button(page, '返回项目「' + name + '」').click()
    await approval.waitFor()
    expect(await field.inputValue()).toBe(draft)
    const allow = approval.getByRole('button', { name: /允许/u }).first()
    await expect.poll(() => allow.isEnabled()).toBe(true)
    await reachable(allow)
    await allow.click()
    await expect.poll(async () => (await owner.json<TaskDetail>('tasks/' + target)).summary.status, { timeout: 10000 }).toBe('idle')
    await button(page, '返回任务').click()
    const done = current.locator('.pj-group[data-group="done"] .pj-group-label')
    await done.waitFor()
    expect(await done.getAttribute('aria-expanded')).toBe('false')
    await done.click()
    expect(await current.locator('[data-project-card]').count()).toBe(4)
    expect(await current.locator('[data-project-card="' + complete + '"]').count()).toBe(0)
    const state = await owner.json<AppSnapshot>('snapshot')
    const internal = state.tasks.filter(t => t.projectCoordinatorOf?.projectId === id)
    expect(internal).toHaveLength(1)
    await page.keyboard.press('Meta+k')
    const palette = page.getByRole('dialog', { name: '命令面板', exact: true })
    const search = palette.getByRole('searchbox')
    await search.fill(name)
    await palette.getByRole('group', { name: '项目', exact: true }).getByRole('option', { name, exact: true }).waitFor()
    expect(await palette.getByRole('option', { name: internal[0].title, exact: true }).count()).toBe(0)
    await search.fill('')
    await search.press('Escape')
    await palette.waitFor({ state: 'detached' })
    await button(page, '项目交接').click()
    const privateDialog = page.getByRole('dialog', { name: '项目交接' })
    await privateDialog.getByRole('checkbox').first().check()
    await privateDialog.getByRole('textbox').fill('私有交接备注')
    await privateDialog.getByRole('region', { name: '交接预览' }).waitFor()
    expect((await owner.confirmed('devices/' + device, { method: 'PATCH', body: { dataScope: 'files' } })).ok).toBe(true)
    await privateDialog.waitFor({ state: 'detached' })
    await expect.poll(() => button(page, '项目交接').count()).toBe(0)
    expect(await page.getByText('私有交接备注').count()).toBe(0)
    expect(errors).toEqual([])
  } finally {
    if (safe) await capture(page, '06-last').catch(() => {})
    release()
    await browser.close()
    await host.close()
  }
})

it('creates a discussion and schedule in the chosen project without leaving a draft on the wrong computer', async () => {
  await mkdir(output, { recursive: true })
  const { host, owner, id, next, agent, release } = await projectFixture()
  const browser = await chromium.launch(browserLaunchOptions())
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
  page.setDefaultTimeout(7000)
  const errors: string[] = []
  page.on('pageerror', e => errors.push(e.name))
  let safe = false
  try {
    await enrollBrowser(page, host, { name: '讨论验收', scopes: ['view', 'run', 'admin'] })
    const device = host.host.security.devices.list().find(row => row.name === '讨论验收')!.id
    expect((await owner.confirmed('devices/' + device, { method: 'PATCH', body: { dataScope: 'all' } })).ok).toBe(true)
    await page.reload()
    await connected(page)
    safe = true
    const workspace = page.locator('.project-workspace')
    const project = button(page, '打开项目 ' + name)
    await project.click()
    await workspace.waitFor()
    await workspace.getByRole('button', { name: '定时任务' }).click()
    const add = workspace.locator('.pj-list').getByText('新建定时', { exact: true })
    await add.click()
    await page.getByRole('menuitem', { name: agent.name, exact: true }).click()
    const form = page.getByRole('form', { name: '新建定时任务' })
    await form.waitFor()
    expect(await form.innerText()).toContain(name)
    const beforeSchedule = await owner.json<AppSnapshot>('snapshot')
    await capture(page, 'project-schedule-ideas')
    await button(form, '每周交接').click()
    await expect.poll(() => form.getByLabel('名称', { exact: true }).inputValue()).toBe('每周交接')
    expect(await form.getByLabel('每次的输入', { exact: true }).inputValue()).toContain('近七天')
    expect(await form.locator('input[type="time"]').inputValue()).toBe('17:00')
    const previewSchedule = await owner.json<AppSnapshot>('snapshot')
    expect(previewSchedule.automations).toEqual(beforeSchedule.automations)
    expect(previewSchedule.tasks.map(t => t.id)).toEqual(beforeSchedule.tasks.map(t => t.id))
    await capture(page, 'project-schedule-preview')
    await resize(page, { width: 320, height: 568 })
    await expect.poll(() => form.getByLabel('名称', { exact: true }).inputValue()).toBe('每周交接')
    expect(await form.getByLabel('每次的输入', { exact: true }).inputValue()).toContain('近七天')
    expect(await form.locator('input[type="time"]').inputValue()).toBe('17:00')
    expect(await form.innerText()).toContain(name)
    await noHorizontalOverflow(page, form)
    await reachable(form.getByRole('radio', { name: '每周', exact: true }))
    await capture(page, 'project-schedule-preview-320')
    await button(form, '撤回示例').click()
    expect(await form.getByLabel('每次的输入', { exact: true }).inputValue()).toBe('')
    await resize(page, { width: 1440, height: 900 })
    await form.getByLabel('名称', { exact: true }).fill('工作台例行检查')
    expect(await button(form, '每周交接').count()).toBe(0)
    await form.getByLabel('每次的输入', { exact: true }).fill('核对当前测试和工作区状态并列出未完成项。')
    await capture(page, '07-project-schedule')
    await form.getByRole('button', { name: /^(创建并启用|保存为关闭)$/u }).click()
    await form.waitFor({ state: 'hidden' })
    const state = () => owner.json<AppSnapshot>('snapshot')
    await expect
      .poll(async () => (await state()).automations?.filter(a => a.projectId === id).map(a => a.customAgentId))
      .toEqual([agent.id])
    const scheduled = workspace.getByText('工作台例行检查', { exact: true })
    await scheduled.click()
    const manager = page.getByRole('dialog', { name: '项目定时任务' })
    await manager.waitFor()
    await manager.getByText('工作台例行检查', { exact: true }).first().waitFor()
    await capture(page, '07-manage')
    await page.keyboard.press('Escape')
    await manager.waitFor({ state: 'hidden' })
    await button(page, '打开项目 ' + other).click()
    await workspace.getByRole('button', { name: '定时任务' }).click()
    expect(await scheduled.count()).toBe(0)
    expect((await state()).automations?.some(a => a.projectId === next)).toBe(false)
    await project.click()
    await button(page, '聊天室').click()
    await page.getByRole('menuitem', { name: '新建项目聊天室' }).click()
    const room = page.getByRole('dialog', { name: '新建聊天室' })
    await expect.poll(() => room.getByLabel('关联项目', { exact: true }).inputValue()).toBe(id)
    await room.getByLabel('名称（选填）').fill('项目联调')
    await capture(page, '08-project-room')
    await room.getByRole('button', { name: '开始聊天' }).click()
    await page.getByRole('heading', { name: '项目联调' }).waitFor()
    await expect.poll(async () => (await state()).agentRooms?.find(r => r.title === '项目联调')?.workspaceId).toBe(id)
    const crumb = page.locator('.agent-room-project-crumb:visible').first()
    expect(await crumb.innerText()).toContain(name)
    await reachable(crumb)
    await crumb.click()
    await workspace.waitFor()
    await page.getByRole('button', { name: /^聊天室 · 1$/u }).click()
    await page.getByRole('menuitem', { name: '项目联调', exact: true }).waitFor()
    await page.keyboard.press('Escape')
    await capture(page, '08-back')
    expect(errors).toEqual([])
  } finally {
    if (safe) await capture(page, '08-last').catch(() => {})
    release()
    await browser.close()
    await host.close()
  }
})

it('goes back through the inbox, marketplace and board without disturbing the parked conversation', async () => {
  const { host, complete, release } = await projectFixture()
  const browser = await chromium.launch(browserLaunchOptions())
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
  page.setDefaultTimeout(8500)
  try {
    await enrollBrowser(page, host, { name: '工作台往返', scopes: ['view', 'run', 'admin'], dataScope: 'all' })
    await openSession(page, complete)
    const input = page.getByRole('textbox', { name: '继续对话', exact: true })
    await input.fill(draft)
    const rail = page.locator('.work-rail')
    const travel = page.locator('.work-travel')
    const back = button(travel, '后退')
    const next = button(travel, '前进')
    const board = page.locator('.board-surface:not([inert])')
    const market = page.locator('.marketplace-workspace:not([hidden])')
    await button(rail, '全局看板').click()
    await board.waitFor()
    const settings = await openSettings(page)
    await closeSettings(settings)
    await board.waitFor()
    await button(rail, '插件市场').click()
    await market.waitFor()
    await button(rail, '需要你').click()
    await page.locator('.inbox-preview').waitFor()
    await button(page, '返回工作台').click()
    await market.waitFor()
    await back.click()
    await page.locator('.inbox-preview').waitFor()
    await back.click()
    await market.waitFor()
    await back.click()
    await board.waitFor()
    await back.click()
    await expect.poll(() => promptValue(input)).toBe(draft)
    await next.click()
    await board.waitFor()
    await next.click()
    await market.waitFor()
    await next.click()
    await page.locator('.inbox-preview [data-approval-id]').first().waitFor()
  } finally {
    release()
    await browser.close()
    await host.close()
  }
})

it('advances the inbox only on host settlement and restores the exact project', async () => {
  await mkdir(output, { recursive: true })
  const { host, owner, next, target, release } = await projectFixture()
  const browser = await chromium.launch(browserLaunchOptions())
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN', reducedMotion: 'reduce' })
  page.setDefaultTimeout(8000)
  let safe = false
  try {
    const otherTask = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { requestId: randomUUID(), workspaceId: next, prompt: waiting, mode: 'agent' },
    })
    await expect.poll(async () => (await owner.json<TaskDetail>('tasks/' + otherTask.sessionId)).summary.status).toBe('waiting-approval')
    await enrollBrowser(page, host, { name: '队列验收', scopes: ['view', 'run', 'admin'] })
    await connected(page)
    safe = true
    await button(page, '打开项目 ' + name).click()
    await page.locator('.project-workspace').waitFor()
    await button(page, '需要你').click()
    const list = page.locator('.inbox-list button')
    await expect.poll(() => list.count()).toBe(2)
    const preview = page.locator('.inbox-preview')
    const decision = preview.locator('[data-work-session]')
    await preview.locator('[data-approval-id]').first().waitFor()
    const first = await decision.getAttribute('data-work-session')
    const second = first === target ? otherTask.sessionId : target
    expect(first).toBe(target)
    expect(await page.locator('.inbox-group').allTextContents()).toEqual(['需要你确认'])
    expect(await page.locator('.inbox-head-count').textContent()).toBe('2 项待处理')
    expect(await page.locator('.work-rail:visible').count()).toBe(1)
    expect(await page.locator('#session-navigation .session-list:visible').count()).toBe(0)
    await list.first().focus()
    await page.keyboard.press('ArrowDown')
    await expect.poll(() => decision.getAttribute('data-work-session')).toBe(second)
    await preview.getByRole('button', { name: '打开原会话', exact: true }).click()
    await preview.waitFor({ state: 'hidden' })
    await button(page.locator('.work-travel'), '后退').click()
    await expect.poll(() => decision.getAttribute('data-work-session')).toBe(second)
    await list.nth(1).focus()
    await page.keyboard.press('ArrowUp')
    await expect.poll(() => decision.getAttribute('data-work-session')).toBe(first)
    await capture(page, '09-two-incoming')
    for (const sessionId of [first, second]) {
      await expect.poll(() => decision.getAttribute('data-work-session')).toBe(sessionId)
      const allow = preview.getByRole('button', { name: /^允许/u }).first()
      await expect.poll(() => allow.isEnabled()).toBe(true)
      await reachable(allow)
      await allow.click()
      await expect.poll(async () => (await owner.json<TaskDetail>('tasks/' + sessionId)).summary.status).toBe('idle')
      await expect.poll(() => list.count()).toBe(sessionId === first ? 1 : 0)
    }
    await page.getByText('暂时没有需要你的事项', { exact: true }).waitFor()
    await capture(page, '09-empty')
    await button(page, '返回工作台').click()
    await page.getByRole('region', { name, exact: true }).first().waitFor()
    await expect.poll(() => button(page, '打开项目 ' + name).getAttribute('aria-current')).toBe('page')
  } finally {
    if (safe) await capture(page, '09-last').catch(() => {})
    release()
    await browser.close()
    await host.close()
  }
})

it('keeps results in the inbox when the badge reaches zero and does not steal selection from an open proposal', async () => {
  await mkdir(output, { recursive: true })
  const { host, owner, id, agent, next, release } = await projectFixture()
  const browser = await chromium.launch(browserLaunchOptions())
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
  page.setDefaultTimeout(8500)
  let safe = false
  try {
    const room = await owner.json<{ room: { room: { id: string } } }>('agent-rooms', {
      method: 'POST',
      body: { requestId: randomUUID(), title: '跨端体验', memberIds: [agent.id] },
    })
    const roomId = room.room.room.id
    const { message } = await owner.json<{ message: { id: string } }>('agent-rooms/' + roomId + '/messages', {
      method: 'POST',
      body: { requestId: randomUUID(), text: '把跨设备恢复的建议留在这里。' },
    })
    const proposal = '核对切换网络时的送达状态'
    await owner.json('workspaces/' + id + '/proposals', {
      method: 'POST',
      body: {
        kind: 'proposal',
        roomId,
        messageId: message.id,
        requestId: randomUUID(),
        baseRevision: 0,
        milestone: 0,
        title: proposal,
        text: '检查双设备交替重连会不会重复写入。',
      },
    })
    await enrollBrowser(page, host, { name: '分组验收', scopes: ['view', 'run', 'admin'], dataScope: 'all' })
    await connected(page)
    safe = true
    const inbox = button(page.locator('.work-rail'), '需要你')
    const badge = inbox.locator('.rail-count')
    await expect.poll(() => badge.textContent()).toBe('1')
    await inbox.click()
    const list = page.locator('.inbox-list')
    const decision = list.locator('[data-group="decision"]')
    const needsCheck = list.locator('[data-group="check"]')
    const result = list.locator('[data-group="result"]')
    const preview = page.locator('.inbox-preview')
    await result.filter({ hasText: proposal }).click()
    await preview.getByText(proposal, { exact: true }).waitFor()
    await owner.json('tasks', { method: 'POST', body: { requestId: randomUUID(), workspaceId: next, prompt: failure, mode: 'agent' } })
    await needsCheck.waitFor()
    await expect.poll(() => badge.textContent()).toBe('2')
    expect(await result.getAttribute('aria-current')).toBe('true')
    expect(await list.locator('.inbox-group').allTextContents()).toEqual(['需要你确认', '需要核对', '结果和提议'])
    expect(await list.locator('button').count()).toBe(3)
    await result.focus()
    await page.keyboard.press('ArrowUp')
    await expect.poll(() => needsCheck.getAttribute('aria-current')).toBe('true')
    await decision.click()
    for (const [width, height] of [
      [1440, 900],
      [900, 900],
      [390, 844],
    ] as const) {
      await resize(page, { width, height })
      if (width < 768 && !(await list.isVisible())) await button(page, '返回「需要你」列表').click()
      await list.waitFor()
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme })
        await expect.poll(() => page.locator('.inbox-head-count').textContent()).toBe('2 项待处理')
        await noHorizontalOverflow(page)
        await capture(page, `inbox-groups-${width}-${colorScheme}`)
      }
    }
    await resize(page, { width: 1440, height: 900 })
    await page.emulateMedia({ colorScheme: 'light' })
    await settleShell(page)
    await decision.click()
    const allow = preview.getByRole('button', { name: /^允许/u }).first()
    await expect.poll(() => allow.isEnabled()).toBe(true)
    await allow.click()
    await decision.waitFor({ state: 'detached' })
    await expect.poll(() => badge.textContent()).toBe('1')
    await expect.poll(() => needsCheck.getAttribute('aria-current')).toBe('true')
    await button(preview, '标记已读').click()
    await needsCheck.waitFor({ state: 'detached' })
    await expect.poll(() => badge.count()).toBe(0)
    expect(await page.locator('.inbox-head-count').textContent()).toBe('0 项待处理')
    expect(await result.getAttribute('aria-current')).toBe('true')
    await capture(page, 'inbox-results-only')
    await button(page, '返回工作台').click()
    await inbox.click()
    await result.filter({ hasText: proposal }).waitFor()
  } finally {
    if (safe) await capture(page, 'inbox-groups-last').catch(() => {})
    release()
    await browser.close()
    await host.close()
  }
})

it('keeps the command palette on the project or inbox instead of exporting the parked session', async () => {
  const { host, complete, release, owner, next, agent } = await projectFixture()
  const browser = await chromium.launch(browserLaunchOptions())
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
  page.setDefaultTimeout(6000)
  try {
    await owner.json('workspaces/' + next + '/coordinator', {
      method: 'PUT',
      body: { requestId: randomUUID(), baseRevision: 0, agentId: agent.id },
    })
    await enrollBrowser(page, host, { name: '命令目标', scopes: ['view', 'run', 'admin'] })
    await openSession(page, complete)
    const original = page.getByRole('textbox', { name: '继续对话', exact: true })
    await original.fill('原会话独立草稿')
    const palette = page.getByRole('dialog', { name: '命令面板', exact: true })
    const commands = palette.getByRole('option', { name: /当前会话/u })
    const inspect = async (reading: boolean, label?: string) => {
      await page.keyboard.press('Meta+k')
      const search = palette.getByRole('searchbox')
      await search.fill('当前会话')
      if (reading) await expect.poll(() => commands.count()).toBe(3)
      else {
        await palette.getByText('在当前会话中查找', { exact: true }).waitFor({ state: 'hidden' })
        expect(await commands.count()).toBe(0)
      }
      await search.fill('项目文件')
      if (label === 'inbox') {
        expect(await palette.getByRole('option', { name: /项目文件/u }).count()).toBe(0)
      } else if (label) {
        // Searching a project's files takes the macOS Host's file tree.
        if (MAC_HOST) await palette.getByRole('option', { name: '搜索项目文件' }).waitFor()
        else expect(await palette.getByRole('option', { name: /项目文件/u }).count()).toBe(0)
        await capture(page, 'commands-' + label)
      }
      await search.fill('')
      await search.press('Escape')
      await palette.waitFor({ state: 'detached' })
    }
    await inspect(true)
    await button(page, '打开项目 ' + other).click()
    const project = page.getByRole('textbox', { name: '发给项目统筹' })
    await project.fill(draft)
    await mkdir(output, { recursive: true })
    await inspect(false, 'project')
    await button(page, '需要你').click()
    await page.locator('.work-inbox').waitFor()
    await inspect(false, 'inbox')
    await button(page, '返回工作台').click()
    expect(await project.inputValue()).toBe(draft)
    await openSession(page, complete)
    expect(await promptValue(original)).toBe('原会话独立草稿')
    await inspect(true)
    await page.keyboard.press('Meta+k')
    await palette.getByRole('searchbox').fill(other)
    const target = palette.getByRole('group', { name: '项目', exact: true }).getByRole('option', { name: other, exact: true })
    await target.waitFor()
    expect(await target.getAttribute('aria-description')).toContain('打开项目工作台')
    await capture(page, 'commands-open-project')
    await target.click()
    await expect.poll(() => project.inputValue()).toBe(draft)
  } finally {
    release()
    await browser.close()
    await host.close()
  }
})

it.skipIf(!MAC_HOST).each([1440, 768, 390].flatMap(width => ['files', 'all'].map(scope => ({ width, scope }))))(
  'quotes only the open project file into the visible new conversation and returns focus at $width, $scope',
  async ({ width, scope }) => {
    const { host, owner, complete, release } = await projectFixture()
    const browser = await chromium.launch(browserLaunchOptions())
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
    page.setDefaultTimeout(6000)
    try {
      await writeFile(join(host.root, other, 'desk-check.txt'), '只给桌面客户端引用。\n')
      await writeFile(join(host.root, name, 'desk-check.txt'), '上一份会话的文件。\n')
      await enrollBrowser(page, host, { name: '工作台文件', scopes: ['view', 'run', 'admin'], dataScope: 'files' })
      if (scope === 'all') {
        const device = host.host.security.devices.list().find(row => row.name === '工作台文件')!.id
        expect((await owner.confirmed('devices/' + device, { method: 'PATCH', body: { dataScope: 'all' } })).ok).toBe(true)
        await page.reload()
        await connected(page)
      }
      await openSession(page, complete)
      const original = page.getByRole('textbox', { name: '继续对话', exact: true })
      await original.fill('原会话独立草稿')
      await button(page, '打开项目 ' + other).click()
      await resize(page, { width, height: width === 390 ? 844 : 900 })
      const input = homeInput(page)
      // The start screen focuses its input a frame after it opens. Text set into the editor before that can be dropped.
      await focused(input)
      await input.fill('本项目草稿')
      if (width === 390) await button(page.locator('.project-workspace'), '文件').click()
      else await page.keyboard.press('Alt+Shift+e')
      const files = page.locator('.pj-files')
      await files.getByRole('treeitem', { name: 'desk-check.txt', exact: true }).click()
      const preview = files.getByRole('region', { name: '文件预览', exact: true })
      const text = preview.getByText('只给桌面客户端引用。', { exact: true })
      await text.waitFor()
      const notice = files.getByRole('note').filter({ hasText: '移除文件摘录' })
      expect(await notice.isVisible()).toBe(scope === 'files')
      await mkdir(output, { recursive: true })
      await capture(page, 'project-file-before-' + width + '-' + scope)
      await text.evaluate(element => {
        const range = document.createRange()
        range.selectNodeContents(element)
        const selection = document.getSelection()!
        selection.removeAllRanges()
        selection.addRange(range)
        element.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
      })
      await button(preview, '引用到对话').click()
      await expect.poll(() => promptValue(input)).toContain('只给桌面客户端引用。')
      expect(await promptValue(input)).toContain('本项目草稿')
      await focused(input)
      await capture(page, 'project-file-quote-' + width + '-' + scope)
      const excerpt = await promptValue(input)
      const storedExcerpt = () =>
        page.evaluate(() =>
          [localStorage, sessionStorage].some(storage =>
            Object.values(storage).some(value => typeof value === 'string' && value.includes('只给桌面客户端引用。')),
          ),
        )
      if (scope === 'files') expect(await storedExcerpt()).toBe(false)
      await noHorizontalOverflow(page)
      if (width === 1440) {
        await page.keyboard.press('Alt+w')
        await preview.waitFor({ state: 'hidden' })
      } else await files.waitFor({ state: 'hidden' })
      if (width > 390) {
        await page.keyboard.press('Alt+p')
        const search = page.getByRole('dialog', { name: '搜索文件', exact: true })
        await search.getByRole('searchbox').fill('desk-check')
        await search.getByRole('option', { name: 'desk-check.txt', exact: true }).click()
        await text.waitFor()
        expect(await preview.getByText('上一份会话的文件。').count()).toBe(0)
        if (width === 768) {
          await page.keyboard.press('Alt+w')
          await preview.waitFor({ state: 'hidden' })
          await page.keyboard.press('Escape')
          await files.waitFor({ state: 'hidden' })
        }
      }
      await resize(page, { width: 1440, height: 900 })
      await openSession(page, complete)
      expect(await promptValue(original)).toBe('原会话独立草稿')
      await button(page, '打开项目 ' + other).click()
      await expect.poll(() => promptValue(input)).toBe(scope === 'all' ? excerpt : '本项目草稿')
      if (scope === 'files') expect(await storedExcerpt()).toBe(false)
    } finally {
      release()
      await browser.close()
      await host.close()
    }
  },
)

it.each(['default', 'project', 'attachment'])(
  'keeps an automatic %s destination while a catalog changes under a new draft',
  async kind => {
    const host = await startTestHost({ sessionFolders: true })
    const browser = await chromium.launch(browserLaunchOptions())
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
    page.setDefaultTimeout(8000)
    try {
      const owner = await host.enroll({ listener: 'unix' })
      const first = kind === 'default' ? undefined : await register(host, owner, name)
      await enrollBrowser(page, host, { name: '自动项目', scopes: ['view', 'run', 'admin'], dataScope: 'files' })
      const home = page.locator('.workbench-home:visible')
      const input = homeInput(page)
      const words = '不应随目录变化被自动改投'
      await input.waitFor()
      if (first) await home.locator('.home-headline-project').getByText(name, { exact: true }).waitFor()
      if (kind === 'attachment') {
        await home.getByLabel('选择附件', { exact: true }).setInputFiles({
          name: 'unchanged.txt',
          mimeType: 'text/plain',
          buffer: Buffer.from('only here'),
        })
        await home.locator('.attachment-draft[data-state="ready"]').waitFor()
      } else await input.fill(words)
      await register(host, owner, other)
      await button(page, '打开项目 ' + other).waitFor()
      if (first) {
        expect((await owner.request('workspaces/' + first, { method: 'DELETE' })).ok).toBe(true)
        await home
          .locator('.ui-notice-text')
          .filter({ hasText: /原项目已移除或暂时不可用/u })
          .waitFor()
        const send = button(home, '发送')
        expect(await send.isDisabled()).toBe(true)
        if (kind === 'attachment') {
          await home.getByRole('button', { name: 'unchanged.txt', exact: true }).waitFor()
          expect(await promptValue(input)).toBe('')
        } else expect((await promptValue(input)).trim()).toBe(words)
        expect((await owner.json<AppSnapshot>('snapshot')).tasks).toHaveLength(0)
      } else {
        await home.locator('.home-headline').getByText('选一个项目', { exact: true }).waitFor()
        await button(home, '发送').click()
        await expect
          .poll(async () => (await owner.json<AppSnapshot>('snapshot')).tasks)
          .toMatchObject([{ workspaceId: 'default', mode: 'chat' }])
      }
    } finally {
      await browser.close()
      await host.close()
    }
  },
  30000,
)

async function lastProject() {
  const host = await startTestHost({ hostName: '本机' })
  const owner = await host.enroll({ listener: 'unix' })
  const next = await register(host, owner, other)
  return { host, owner, id: 'default', next, release: undefined }
}

it.each([1440, 390, 320])('keeps a removed project’s direct draft out of a replacement until explicitly retargeted at %i', async width => {
  const { host, owner, id, next, release } = await (width === 320 ? lastProject() : projectFixture())
  const browser = await chromium.launch(browserLaunchOptions())
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
  page.setDefaultTimeout(7000)
  try {
    await enrollBrowser(page, host, { name: '原项目移除', scopes: ['view', 'run', 'admin'], dataScope: 'files' })
    await button(page, '打开项目 ' + other).click()
    const input = homeInput(page)
    const words = '仅在重新选好工作目录后发送'
    await input.fill(words)
    if (width === 320) await page.emulateMedia({ colorScheme: 'dark' })
    await resize(page, { width, height: width === 320 ? 600 : width === 390 ? 844 : 900 })
    const sends: string[] = []
    page.on('request', request => {
      if (request.method() === 'POST' && request.url().endsWith('/tasks')) sends.push(request.postDataJSON()?.workspaceId)
    })
    expect((await owner.request('workspaces/' + next, { method: 'DELETE' })).ok).toBe(true)
    const notice = page.locator('.ui-notice-text').filter({ hasText: /原项目已移除或暂时不可用/u })
    await notice.waitFor()
    await expect.poll(() => promptValue(input)).toBe(words)
    await input.press('Enter')
    await input.press('Meta+Enter')
    await mkdir(output, { recursive: true })
    await capture(page, 'project-removed-' + width)
    await noHorizontalOverflow(page)
    // A small notices scroller can clip its own text while the element itself remains attached and "visible".
    await expect
      .poll(() =>
        notice.evaluate(node => {
          const label = document.createRange()
          label.selectNodeContents(node)
          const lines = Array.from(label.getClientRects()).filter(r => r.width > 0 && r.height > 0)
          return (
            lines.length > 0
            && lines.every(line =>
              [0.25, 0.75].every(at => node.contains(document.elementFromPoint(line.x + line.width / 2, line.y + line.height * at))),
            )
          )
        }),
      )
      .toBe(true)
    expect(sends).toEqual([])
    await page.reload()
    await connected(page)
    if (width < 768 && !(await notice.isVisible())) await button(page, '新会话').filter({ visible: true }).first().click()
    await notice.waitFor()
    await expect.poll(() => promptValue(input)).toBe(words)
    await input.press('Enter')
    if (width === 1440) {
      const mode = page.getByRole('button', { name: /^模式：/u }).filter({ visible: true })
      await mode.click()
      await page.getByRole('menuitemradio', { name: /^团队/u }).click()
      const team = page.locator('form.team-start-box')
      const leadPrompt = team.getByRole('textbox', { name: '要做的事', exact: true })
      await expect.poll(async () => (await promptValue(leadPrompt)).trim()).toBe(words)
      await team
        .locator('.team-start-lead-row')
        .getByRole('button', { name: /选择 Harness|Harness/u })
        .first()
        .click()
      await page
        .getByRole('menuitemradio', { name: /Latch 内置/u })
        .first()
        .click()
      const send = team.locator('button[type="submit"]')
      expect(await send.isDisabled()).toBe(true)
      await mode.click()
      await page.getByRole('menuitemradio', { name: /^常规/u }).click()
      await expect.poll(async () => (await promptValue(input)).trim()).toBe(words)
    }
    const picker = page.locator('.workbench-home .home-headline .project-inline:visible')
    expect((await picker.boundingBox())?.height).toBeGreaterThanOrEqual(44)
    await picker.click()
    const target = page
      .getByText(width === 320 ? '不选项目' : name, { exact: true })
      .filter({ visible: true })
      .last()
    await target.waitFor()
    await capture(page, 'project-reselect-' + width)
    await target.click()
    await notice.waitFor({ state: 'hidden' })
    if (width === 1440) {
      const mode = page.getByRole('button', { name: /^模式：/u }).filter({ visible: true })
      await mode.click()
      await page.getByRole('menuitemradio', { name: /^团队/u }).click()
      await expect.poll(() => page.locator('form.team-start-box button[type="submit"]').isEnabled()).toBe(true)
      await mode.click()
      await page.getByRole('menuitemradio', { name: /^常规/u }).click()
    }
    expect((await promptValue(input)).trim()).toBe(words)
    expect(sends).toEqual([])
    await button(page.locator('.workbench-home:visible'), '发送').click()
    await expect.poll(() => sends).toEqual([id])
  } finally {
    release?.()
    await browser.close()
    await host.close()
  }
})

it('lets an authorized device review a first message left pending across a restart without resending it', async () => {
  const first = await startTestHost({ hostName: '本机' })
  const browser = await chromium.launch(browserLaunchOptions())
  let reboot: TestHost | undefined
  try {
    const original = await first.enroll({ listener: 'unix' })
    const id = await register(first, original, name)
    const agent = await original.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: { requestId: randomUUID(), name: '研发统筹', mode: 'agent', harnessId: 'standard', skills: [], instructions: '先确认目标。' },
    })
    const path = 'workspaces/' + id + '/coordinator'
    await original.json(path, { method: 'PUT', body: { requestId: randomUUID(), baseRevision: 0, agentId: agent.id } })
    await first.host.close()
    const journal = join(first.dataDir, 'projects', 'coordinators.json')
    const data: { projects: Array<{ coordinator: { starting?: object } }> } = JSON.parse(await readFile(journal, 'utf8'))
    data.projects[0].coordinator.starting = { key: 'a'.repeat(64), hash: 'b'.repeat(64), harnessId: 'standard', requestId: randomUUID() }
    await writeFile(journal, JSON.stringify(data))
    reboot = await startTestHost({ hostName: '本机', dataDir: first.dataDir, workspaceRoot: first.workspaceRoot })
    const owner = await reboot.enroll({ listener: 'unix' })
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, locale: 'zh-CN', reducedMotion: 'reduce' })
    page.setDefaultTimeout(7_000)
    const writes: string[] = []
    page.on('request', request => {
      if (request.method() === 'POST' && new URL(request.url()).pathname.includes(path)) writes.push(new URL(request.url()).pathname)
    })
    await enrollBrowser(page, reboot, { name: '恢复验收', scopes: ['view', 'run'], dataScope: 'files' })
    const device = reboot.host.security.devices.list().find(row => row.name === '恢复验收')!.id
    await button(page, '打开项目 ' + name).click()
    const pending = page.getByRole('heading', { name: '首条消息还没确认' })
    await pending.waitFor()
    const checkStart = button(page, '核对首条消息')
    expect(await checkStart.count()).toBe(0)
    expect(await page.getByRole('textbox', { name: '发给项目统筹' }).isEditable()).toBe(false)
    expect((await owner.confirmed('devices/' + device, { method: 'PATCH', body: { dataScope: 'all' } })).ok).toBe(true)
    await page.reload()
    await connected(page)
    await pending.waitFor()
    await mkdir(output, { recursive: true })
    await capture(page, 'pending-start')
    await checkStart.click()
    const dialog = page.getByRole('dialog', { name: '项目统筹与记忆' })
    const confirmation = page.getByRole('dialog', { name: /若尚未启动/u })
    await confirmation.getByText(/无法确认时保持原状。只有确认未启动才会放弃原消息/u).waitFor()
    expect(await dialog.count()).toBe(0)
    const destination = confirmation.getByRole('group', { name: '电脑和项目' })
    expect(await destination.textContent()).toContain(name)
    expect(await destination.textContent()).toContain('本机')
    await reachable(button(confirmation, '核对并处理'))
    await capture(page, 'pending-confirm')
    await button(confirmation, '取消').click()
    await confirmation.waitFor({ state: 'hidden' })
    await pending.waitFor()
    expect(writes).toEqual([])
    await button(page.locator('.pj-head:visible'), '项目统筹与记忆').click()
    await button(dialog, '核对首条消息').click()
    await confirmation.getByText(/无法确认时保持原状。只有确认未启动才会放弃原消息/u).waitFor()
    await page.keyboard.press('Escape')
    await confirmation.waitFor({ state: 'hidden' })
    await button(dialog, '关闭').last().click()
    await dialog.waitFor({ state: 'hidden' })
    expect(writes).toEqual([])
    await checkStart.click()
    await button(confirmation, '核对并处理').click()
    await pending.waitFor({ state: 'hidden' })
    await expect.poll(() => page.getByRole('textbox', { name: '发给项目统筹' }).isEditable()).toBe(true)
    expect(writes).toEqual(['/link/api/' + path + '/retire'])
    expect(await owner.json<ProjectCoordinatorDetail>(path)).toMatchObject({ milestone: 2, history: [], messages: [] })
    await noHorizontalOverflow(page)
  } finally {
    await browser.close()
    await reboot?.close()
    await first.close()
  }
}, 40_000)

it.each(['create', 'assign', 'access', 'mismatched role', 'mismatched revision'])(
  'keeps a new coordinator on the original request across a %s interruption',
  async phase => {
    const host = await startTestHost({ hostName: '本机' })
    const browser = await chromium.launch(browserLaunchOptions())
    const page = await browser.newPage({ viewport: { width: 1330, height: 840 }, locale: 'zh-CN', reducedMotion: 'reduce' })
    page.setDefaultTimeout(8000)
    let release!: () => void
    const resume = new Promise<void>(resolve => {
      release = resolve
    })
    try {
      const owner = await host.enroll({ listener: 'unix' })
      const id = await register(host, owner, name)
      const path = 'workspaces/' + id + '/coordinator'
      await enrollBrowser(page, host, { name: '项目统筹模板', scopes: ['view', 'run', 'admin'] })
      const device = host.host.security.devices.list().find(row => row.name === '项目统筹模板')!.id
      const change = async (dataScope: 'all' | 'files') => {
        expect((await owner.confirmed('devices/' + device, { method: 'PATCH', body: { dataScope } })).ok).toBe(true)
      }
      await change('all')
      await page.reload()
      await connected(page)
      await button(page, '打开项目 ' + name).click()
      const open = button(page, '指定统筹')
      await open.click()
      const dialog = page.getByRole('dialog', { name: '项目统筹与记忆' })
      expect(await button(dialog, '指定统筹').count()).toBe(0)
      await dialog.getByText('核对模板指令', { exact: true }).click()
      await dialog.locator('.pj-template .pj-role-text').waitFor()
      await mkdir(output, { recursive: true })
      if (phase === 'create') await capture(page, 'project-template')
      const creates: Array<{ requestId: string }> = []
      const links: Array<{ requestId: string; agentId: string }> = []
      let created = false
      await page.route('**/link/api/custom-agents', async route => {
        if (route.request().method() !== 'POST') return route.continue()
        creates.push(route.request().postDataJSON())
        if (creates.length !== 1 || phase === 'assign' || phase === 'mismatched revision') return route.continue()
        const response = await route.fetch()
        expect(response.ok()).toBe(true)
        created = true
        if (phase === 'create') return route.abort('failed')
        if (phase === 'mismatched role') {
          const saved = await response.json()
          return route.fulfill({ json: { ...saved, instructions: '这份指令并未在人核对的模板中出现' } })
        }
        await resume
        await route.fulfill({ response })
      })
      await page.route('**/link/api/' + path, async route => {
        if (route.request().method() !== 'PUT') return route.continue()
        links.push(route.request().postDataJSON())
        if (links.length !== 1 || (phase !== 'assign' && phase !== 'mismatched revision')) return route.continue()
        const response = await route.fetch()
        expect(response.ok()).toBe(true)
        if (phase === 'mismatched revision') return route.fulfill({ json: { requestId: links[0].requestId, revision: 0 } })
        await route.abort('failed')
      })
      await dialog.getByRole('button', { name: /创建并指定/u }).click()
      if (phase === 'access') {
        await expect.poll(() => created).toBe(true)
        await change('files')
        await dialog.waitFor({ state: 'detached' })
        await change('all')
        await open.waitFor()
        const done = page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/custom-agents'))
        release()
        await (await done).finished()
        await open.click()
        await dialog.locator('.pj-roster').getByText('研发统筹', { exact: true }).waitFor()
        expect(links).toEqual([])
        expect((await owner.json<ProjectCoordinatorDetail>(path)).coordinator).toBeUndefined()
        return
      }
      const retry = button(page, '原号重试').filter({ visible: true }).first()
      await retry.waitFor()
      if (phase === 'mismatched role') {
        expect(links).toHaveLength(0)
        expect((await owner.json<ProjectCoordinatorDetail>(path)).coordinator).toBeUndefined()
      }
      await page.reload()
      await connected(page)
      await retry.waitFor()
      await retry.click()
      await page.getByRole('textbox', { name: '发给项目统筹' }).waitFor()
      expect(creates).toHaveLength(phase === 'create' || phase === 'mismatched role' ? 2 : 1)
      expect(links).toHaveLength(phase === 'assign' || phase === 'mismatched revision' ? 2 : 1)
      expect(creates.at(-1)).toEqual(creates[0])
      expect(links.at(-1)).toEqual(links[0])
      const role = links[0].agentId
      expect(role).toBeTruthy()
      expect((await owner.json<ProjectCoordinatorDetail>(path)).coordinator).toMatchObject({
        agentId: role,
        dispatchMode: 'always',
        sharePersonalMemory: false,
        sharedRole: 'current',
      })
      const state = await owner.json<AppSnapshot>('snapshot')
      expect(state.customAgents?.filter(agent => agent.name === '研发统筹').map(agent => agent.id)).toEqual([role])
      expect(state.automations?.length ?? 0).toBe(0)
    } finally {
      release()
      await browser.close()
      await host.close()
    }
  },
  40000,
)

it('recovers the same project request after the Host answers and the browser loses the receipt', async () => {
  const { host, owner, agent, release, path } = await projectFixture()
  const browser = await chromium.launch(browserLaunchOptions())
  const page = await browser.newPage({ viewport: { width: 1380, height: 840 }, locale: 'zh-CN', reducedMotion: 'reduce' })
  page.setDefaultTimeout(8_000)
  const sent: string[] = []
  const text = '一次不可重复的统筹请求'
  try {
    await owner.json(path, { method: 'PUT', body: { requestId: randomUUID(), baseRevision: 0, agentId: agent.id } })
    await enrollBrowser(page, host, { name: '回执验收', scopes: ['view', 'run'] })
    const device = host.host.security.devices.list().find(row => row.name === '回执验收')!.id
    expect((await owner.confirmed('devices/' + device, { method: 'PATCH', body: { dataScope: 'files' } })).ok).toBe(true)
    await page.reload()
    await connected(page)
    await button(page, '打开项目 ' + name).click()
    const field = page.getByRole('textbox', { name: '发给项目统筹' })
    await field.fill(text)
    await page.route('**/' + path + '/messages', async route => {
      sent.push(route.request().postData()!)
      if (sent.length === 1) {
        const response = await route.fetch()
        expect(response.ok()).toBe(true)
        await route.abort('failed')
      } else if (sent.length === 2) {
        const reply = await route.fetch()
        expect(reply.ok()).toBe(true)
        await route.fulfill({ json: { ...(await reply.json()), requestId: randomUUID() } })
      } else await route.continue()
    })
    await sendable(page)
    await field.press('Enter')
    const retry = button(page, '原号重试')
    await retry.waitFor()
    await page.reload()
    await connected(page)
    await retry.waitFor()
    expect(sent).toHaveLength(1)
    expect(await field.inputValue()).toBe(text)
    await retry.click()
    await expect.poll(() => sent.length).toBe(2)
    await retry.waitFor()
    expect(await field.inputValue()).toBe(text)
    await retry.click()
    await retry.waitFor({ state: 'hidden' })
    await expect.poll(() => field.inputValue()).toBe('')
    expect(sent).toHaveLength(3)
    expect(new Set(sent).size).toBe(1)
    const detail = await owner.json<ProjectCoordinatorDetail>(path)
    expect(detail.messages.filter(m => m.role === 'user').map(m => m.text)).toEqual([text])
    expect(detail.messages.filter(m => m.role === 'assistant')).toHaveLength(1)
    await expect
      .poll(() => page.evaluate(() => Object.keys(sessionStorage).filter(k => k.startsWith('latch.project.pending.')).length))
      .toBe(0)
    await field.fill(draft)
    expect((await owner.confirmed('devices/' + device, { method: 'PATCH', body: { dataScope: 'work' } })).ok).toBe(true)
    await field.waitFor({ state: 'detached' })
    expect(await page.locator('body').textContent()).not.toContain(text)
    expect(await page.locator('body').textContent()).not.toContain(draft)
  } finally {
    release()
    await browser.close()
    await host.close()
  }
}, 60_000)

interface ProjectTiming {
  elapsed: number
  heading: number
  ready: number
  request?: number
  response?: number
}

/** A project opens on click. A list previews on pointer entry, including its hover delay.
 * The second frame follows the committed visible state in both cases. */
async function measureProjectAction(page: Page, target: Locator, project?: string) {
  const timing = target.evaluate(
    (el, expected) =>
      new Promise<ProjectTiming>((resolve, reject) => {
        el.addEventListener(
          expected ? 'click' : 'pointerenter',
          event => {
            const started = event.timeStamp
            let heading = 0
            const frame = () => {
              const selected = expected
                ? document.querySelector('.project-open[aria-current=page]')?.getAttribute('aria-label') === el.getAttribute('aria-label')
                  && document.querySelector('.pj-head .pj-name h1')?.textContent === expected
                : el.getAttribute('aria-checked') === 'true' && el.closest('.app-shell')?.hasAttribute('data-preview-space')
              if (selected && !heading) heading = performance.now() - started
              const ready =
                selected
                && (!expected
                  || (document.querySelector('.project-workspace .pj-goal')
                    && document.querySelector('.project-workspace .pj-prompt:read-write')))
              if (ready) {
                const visible = performance.now() - started
                requestAnimationFrame(() => {
                  const elapsed = performance.now() - started
                  const read = expected
                    ? performance
                        .getEntriesByType('resource')
                        .findLast(entry => entry.startTime >= started && entry.name.endsWith('/coordinator'))
                    : undefined
                  resolve({
                    elapsed,
                    heading,
                    ready: visible,
                    ...(read ? { request: read.startTime - started, response: read.startTime + read.duration - started } : {}),
                  })
                })
              } else if (performance.now() - started > 8000)
                reject(
                  new Error(
                    'Project did not become ready '
                      + JSON.stringify({
                        connected: el.isConnected,
                        selected: el.getAttribute('aria-current'),
                        checked: el.getAttribute('aria-checked'),
                        heading: document.querySelector('.pj-head .pj-name h1')?.textContent === expected,
                        goal: !!document.querySelector('.project-workspace .pj-goal'),
                        field: !!document.querySelector('.project-workspace textarea'),
                        notice: !!document.querySelector('.project-workspace [role=alert]'),
                      }),
                  ),
                )
              else requestAnimationFrame(frame)
            }
            requestAnimationFrame(frame)
          },
          { capture: true, once: true },
        )
        el.setAttribute('data-project-sample', '')
      }),
    project,
  )
  await page.locator('[data-project-sample]').waitFor({ state: 'attached' })
  if (project) await target.click()
  else await target.hover()
  const measured = await timing
  await target.evaluate(el => el.removeAttribute('data-project-sample'))
  return measured
}

const extendedSoak = process.env.LATCH_PROJECT_SOAK === 'extended'
const soak = extendedSoak || process.env.LATCH_PROJECT_SOAK === '1'
it.skipIf(process.env.LATCH_PROJECT_BENCH !== '1')(
  'measures project switches and independent sidebar changes with 24 projects, 96 real sessions and 24 tasks',
  async () => {
    const host = await startTestHost({
      demo: false,
      providerId: 'project-benchmark',
      plugins: [
        {
          id: 'project-benchmark',
          name: 'Project benchmark',
          version: '1',
          description: 'Local fixture',
          activate(ctx) {
            ctx.registerProvider({
              id: 'project-benchmark',
              name: '项目夹具',
              model: 'fixture',
              async *stream() {
                yield { type: 'text', text: '本次修改已完成。' }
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
      const agent = await owner.json<CustomAgent>('custom-agents', {
        method: 'POST',
        body: { requestId: randomUUID(), name: '研发统筹', mode: 'agent', harnessId: 'standard', skills: [] },
      })
      const projects = []
      const membership = new Map<string, string>()
      for (let i = 0; i < 24; i++) {
        const label = '移动端工作台 ' + (i + 1)
        const { id, path, folders } = await registerProject(host, owner, label)
        projects.push({ label, id })
        await owner.json('workspaces/' + id + '/coordinator', {
          method: 'PUT',
          body: { requestId: randomUUID(), agentId: agent.id, baseRevision: 0 },
        })
        for (let j = 0; j < 4; j++) {
          const { sessionId } = await host.host.bridge.createTask({
            requestId: randomUUID(),
            workspaceId: id,
            cwd: path,
            folders,
            prompt: label + ' 的检查 ' + (j + 1),
            mode: 'agent',
          })
          membership.set(sessionId, id)
          await expect
            .poll(async () => (await host.host.bridge.detail(sessionId)).summary.status, { timeout: 10000, interval: 10 })
            .toBe('idle')
        }
        await owner.json('work/items', { method: 'POST', body: { requestId: randomUUID(), title: label + ' 的回归验证', projectId: id } })
      }
      const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
      const failures: string[] = []
      page.on('crash', () => failures.push('crash'))
      page.on('pageerror', e => failures.push(e.name))
      await enrollBrowser(page, host, { name: '项目切换验证', scopes: ['view', 'run'] })
      const device = host.host.security.devices.list().find(d => d.name === '项目切换验证')!
      expect((await owner.confirmed('devices/' + device.id, { method: 'PATCH', body: { dataScope: 'all' } })).ok).toBe(true)
      await page.reload()
      await connected(page)
      const field = page.locator('.project-workspace .pj-input textarea')
      const open = (label: string) => button(page, '打开项目 ' + label)
      const lead = projects.at(-1)!
      await open(lead.label).click()
      await page.locator('.project-workspace .pj-goal').waitFor({ timeout: 6000 })
      await field.waitFor()
      await field.fill(draft)
      const cdp = await page.context().newCDPSession(page)
      const cpuRate = process.env.LATCH_PROJECT_CPU === '4' ? 4 : 1
      if (cpuRate !== 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpuRate })
      const usage = async () => {
        await cdp.send('HeapProfiler.collectGarbage')
        const { usedSize } = await cdp.send('Runtime.getHeapUsage')
        const { nodes, jsEventListeners } = await cdp.send('Memory.getDOMCounters')
        return { usedSize, nodes, jsEventListeners }
      }
      await page.evaluate(() => {
        performance.clearResourceTimings()
        performance.setResourceTimingBufferSize(4096)
      })
      const profiling = process.env.LATCH_PROJECT_PROFILE === '1'
      if (profiling) {
        await cdp.send('Profiler.enable')
        await cdp.send('Profiler.setSamplingInterval', { interval: 1000 })
        await cdp.send('Profiler.start')
      }
      const heap = [await usage()]
      let reads = 0,
        unrelated = 0,
        writes = 0,
        otherSubmissions = 0,
        deliveryReads = 0,
        misdirected = 0,
        destination = lead.id
      page.on('request', req => {
        const { pathname } = new URL(req.url())
        if (!pathname.startsWith('/link/api/')) return
        if (pathname.endsWith('/coordinator')) {
          if (req.method() === 'GET') {
            reads++
            if (pathname !== '/link/api/workspaces/' + encodeURIComponent(destination) + '/coordinator') misdirected++
          } else writes++
        } else if (pathname === '/link/api/workbench/delivery' && req.method() === 'POST') {
          // This is a batched read of Git state. No member of a different project should be inspected.
          deliveryReads++
          const ids: unknown = req.postDataJSON()?.ids
          if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== 'string' || membership.get(id) !== destination))
            misdirected++
        } else if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method())) otherSubmissions++
        if (/^\/link\/api\/tasks\/[^/]+$/u.test(pathname)) unrelated++
      })
      page.on('response', response => {
        const path = new URL(response.url()).pathname
        if (response.status() >= 400 && (path.endsWith('/coordinator') || path === '/link/api/workbench/delivery'))
          failures.push('http-' + response.status())
      })
      const phases: ProjectTiming[] = []
      const switches: number[] = [],
        filters: number[] = []
      const cycles = extendedSoak ? 2_880 : soak ? 480 : 48
      const startedAt = performance.now()
      const initialDocument = await page.evaluate(() => performance.timeOrigin)
      for (let i = 0; i < cycles; i++) {
        const target = projects[(i * 7) % projects.length]
        destination = target.id
        const measured = await measureProjectAction(page, open(target.label), target.label)
        phases.push(measured)
        switches.push(measured.elapsed)
        expect(reads).toBe(i + 1)
        const expected = target.id === lead.id ? draft : ''
        expect(await field.inputValue()).toBe(expected)
        const before = reads
        // Clicking a space intentionally leaves the current project. Only the rail preview changes
        // the list independently, without unmounting the project or starting another coordinator read.
        await button(page, '收起侧栏').click()
        await page.locator('#session-navigation .sidebar-body').waitFor({ state: 'hidden' })
        for (const lens of ['Agent 与聊天室', '项目与代码']) {
          const radio = page.locator('#session-navigation .space-switch').getByRole('radio', { name: lens, exact: true })
          filters.push((await measureProjectAction(page, radio)).elapsed)
          expect(await page.locator('.work-peek-title').isVisible()).toBe(true)
          expect(await field.inputValue()).toBe(expected)
          expect(await page.locator('.pj-head .pj-name h1').textContent()).toBe(target.label)
        }
        await button(page, '固定展开侧栏').click()
        await page.locator('.app-shell[data-sidebar="open"]').waitFor()
        expect(reads).toBe(before)
        if ((i + 1) % (soak ? projects.length : 8) === 0) heap.push(await usage())
      }
      const activeMs = performance.now() - startedAt
      const idle = []
      if (soak) {
        const idleStart = performance.now()
        await cdp.send('Performance.enable')
        const busyTime = async () =>
          (await cdp.send('Performance.getMetrics')).metrics.find(metric => metric.name === 'TaskDuration')!.value
        const before = await busyTime()
        const samples = extendedSoak ? 60 : 12
        for (let step = 1; step <= samples; step++) {
          await page.waitForTimeout(10_000)
          idle.push({ elapsedMs: performance.now() - idleStart, taskMs: 1000 * ((await busyTime()) - before), ...(await usage()) })
        }
        expect(await page.evaluate(() => performance.timeOrigin)).toBe(initialDocument)
        destination = lead.id
        await open(lead.label).click()
        await expect.poll(() => field.inputValue()).toBe(draft)
        await page.locator('.project-workspace .pj-goal').waitFor()
      }
      expect(failures).toEqual([])
      expect(writes).toBe(0)
      expect(reads).toBe(switches.length + (soak ? 1 : 0))
      expect(unrelated).toBe(0)
      expect(misdirected).toBe(0)
      expect(otherSubmissions).toBe(0)
      const label = process.env.LATCH_SPACE_LABEL ?? 'local'
      if (!/^[a-z0-9-]{1,48}$/u.test(label)) throw new Error('Invalid benchmark label')
      const path = 'test-results/project-performance'
      await mkdir(path, { recursive: true })
      if (profiling) {
        const { profile } = await cdp.send('Profiler.stop')
        await writeFile(
          join(path, label + '-profile.json'),
          JSON.stringify({
            nodes: profile.nodes.map(node => ({
              id: node.id,
              children: node.children,
              functionName: node.callFrame.functionName,
              file: node.callFrame.url.split('/').at(-1)?.split('?')[0],
              line: node.callFrame.lineNumber,
              column: node.callFrame.columnNumber,
            })),
            samples: profile.samples,
            timeDeltas: profile.timeDeltas,
          }),
        )
      }
      await writeFile(
        join(path, label + '.json'),
        JSON.stringify(
          {
            projects: projects.length,
            cpuRate,
            phases,
            switches,
            filterTrigger: 'hover-preview',
            filters,
            heap,
            idle,
            activeMs,
            failures,
            reads,
            writes,
            deliveryReads,
            otherSubmissions,
            unrelated,
            misdirected,
          },
          null,
          2,
        ) + '\n',
      )
    } finally {
      await browser.close()
      await host.close()
    }
  },
  extendedSoak ? 3_600_000 : soak ? 900_000 : 300_000,
)

it('keeps past milestones readable after unlink, and removes an open page on scope withdrawal', async () => {
  const { host, owner, path, agent, release } = await projectFixture()
  const browser = await chromium.launch(browserLaunchOptions())
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN', reducedMotion: 'reduce' })
  page.setDefaultTimeout(7000)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.name))
  const userText = '保留这项已核对的交付决定'
  const read = () => owner.json<ProjectCoordinatorDetail>(path)
  const update = async (baseRevision: number, fields: Record<string, unknown>, method = 'PUT') => {
    await owner.json(path, { method, body: { requestId: randomUUID(), baseRevision, ...fields } })
  }
  try {
    await update(0, { agentId: agent.id })
    await owner.json(path + '/messages', {
      method: 'POST',
      body: { requestId: randomUUID(), baseRevision: 1, milestone: 1, prompt: userText },
    })
    await expect.poll(async () => (await read()).coordinator?.status).toBe('idle')
    await update(1, {}, 'DELETE')
    await enrollBrowser(page, host, { name: '往期阅读', scopes: ['view', 'run'] })
    const device = host.host.security.devices.list().find(row => row.name === '往期阅读')!.id
    const scope = async (dataScope: string) =>
      expect((await owner.confirmed('devices/' + device, { method: 'PATCH', body: { dataScope } })).ok).toBe(true)
    await scope('files')
    await page.reload()
    await connected(page)
    await button(page, '打开项目 ' + name).click()
    const previous = page.getByRole('button', { name: /往期对话.*1/u })
    const open = async () => {
      await previous.click()
      await page.getByRole('dialog', { name: '项目统筹与记忆' }).locator('.pj-person').filter({ hasText: '第1期' }).click()
      await page.locator('.pj-feed').getByText(userText, { exact: true }).waitFor()
      expect(await page.getByRole('textbox', { name: '发给项目统筹' }).count()).toBe(0)
    }
    await previous.click()
    const settings = page.getByRole('dialog', { name: '项目统筹与记忆' })
    await button(page.getByRole('dialog', { name: '项目统筹与记忆' }), '目标与记忆').click()
    const goal = settings.getByRole('textbox', { name: '当前目标' })
    await goal.fill('继续之前先核对目标')
    const past = settings.locator('.pj-person').filter({ hasText: '第1期' })
    await button(page, '往期').click()
    await past.click()
    await button(page, '继续编辑').click()
    await button(page.getByRole('dialog', { name: '项目统筹与记忆' }), '目标与记忆').click()
    expect(await goal.inputValue()).toBe('继续之前先核对目标')
    await button(page, '往期').click()
    await past.click()
    await button(page, '放弃更改并查看').click()
    await page.locator('.pj-feed').getByText(userText, { exact: true }).waitFor()
    expect((await read()).goal).toBeFalsy()
    await capture(page, 'history-unbound')
    await button(page, '回到当前对话').click()
    await page.locator('.project-workspace .pj-direct .composer').waitFor()
    await open()
    await scope('work')
    await page.getByText(userText, { exact: true }).waitFor({ state: 'detached' })
    expect(await page.locator('body').textContent()).not.toContain(userText)
    expect(errors).toEqual([])
  } finally {
    release()
    await browser.close()
    await host.close()
  }
}, 40_000)

it('keeps running cards and the focused stop button in place as other sessions update', async () => {
  const { host, owner, id, advance, release } = await projectFixture()
  const browser = await chromium.launch(browserLaunchOptions())
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
  page.setDefaultTimeout(8000)
  try {
    await mkdir(output, { recursive: true })
    const ids = [(await owner.json<AppSnapshot>('snapshot')).tasks.find(t => t.workspaceId === id && t.status === 'running')!.id]
    for (const prompt of ['分段检查', '长回复检查', '再开始一轮核对']) {
      const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: { requestId: randomUUID(), workspaceId: id, prompt, mode: 'agent' },
      })
      ids.push(sessionId)
    }
    await enrollBrowser(page, host, { name: '项目任务顺序', scopes: ['view', 'run'], dataScope: 'files' })
    await button(page, '打开项目 ' + name).click()
    const panel = page.locator('.pj-panel:visible')
    const cards = panel.locator('.pj-group[data-group=running] [data-project-card]')
    const order = () => cards.evaluateAll(rows => rows.map(row => row.getAttribute('data-project-card')))
    await expect.poll(order).toEqual(ids)
    const stop = button(cards.first(), '停止 ' + active)
    await stop.focus()
    const before = await stop.boundingBox()
    advance()
    const title = '核对本轮的交付记录'
    await owner.json('tasks/' + ids[2], { method: 'PATCH', body: { title } })
    await cards.getByText(title, { exact: true }).waitFor()
    expect(await order()).toEqual(ids)
    await focused(stop)
    expect(await stop.boundingBox()).toEqual(before)
    for (const width of [1440, 820, 390]) {
      await resize(page, { width, height: 900 })
      if (width === 820) await button(page, '显示侧边面板').click()
      if (width === 390) await button(page.locator('.project-workspace'), '任务').click()
      await expect.poll(order).toEqual(ids)
      await noHorizontalOverflow(page, panel)
      for (const theme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: theme })
        await capture(page, 'running-order-' + width + '-' + theme)
      }
      if (width === 820) await button(page, '关闭侧边面板').click()
    }
  } finally {
    advance()
    release()
    await browser.close()
    await host.close()
  }
}, 40_000)

it.each(['sender', 'observer', 'task'])(
  'binds a stop from the project %s to its visible run and retries after a missing or unrelated receipt',
  async mode => {
    const { host, owner, path, agent, advance, release, id } = await projectFixture()
    const browser = await chromium.launch(browserLaunchOptions())
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN', reducedMotion: 'reduce' })
    page.setDefaultTimeout(8_000)
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.name))
    const gate = projectStep()
    const bodies: { runId?: string; requestId: string }[] = []
    try {
      const coordinator = mode !== 'task'
      const send = (prompt: string) =>
        owner.json<{ sessionId: string }>(path + '/messages', {
          method: 'POST',
          body: { requestId: randomUUID(), baseRevision: 1, milestone: 1, prompt },
        })
      if (coordinator) await owner.json(path, { method: 'PUT', body: { requestId: randomUUID(), baseRevision: 0, agentId: agent.id } })
      const sessionId = coordinator
        ? (await send('先核对当前轮次')).sessionId
        : (await owner.json<AppSnapshot>('snapshot')).tasks.find(t => t.workspaceId === id && t.status === 'running')!.id
      const status = async () => (await owner.json<TaskDetail>('tasks/' + sessionId)).summary
      await expect.poll(async () => (await status()).status).toBe('running')
      const runId = (await status()).runId
      expect(runId).toBeTruthy()
      await enrollBrowser(page, host, { name: '停止验收', scopes: ['view', 'run'], dataScope: 'files' })
      // The invitation helper only chooses whether to include admin. Set and verify view-only on the Host.
      const device = () => host.host.security.devices.list().find(row => row.name === '停止验收')!
      if (mode !== 'sender') {
        await owner.confirmedJson('devices/' + device().id, { method: 'PATCH', body: { dataScope: 'files', scopes: ['view'] } })
        await page.reload()
        await connected(page)
        expect(device().scopes).toEqual(['view'])
      }
      expect(device().dataScope).toBe('files')
      await page.route('**/tasks/' + sessionId + '/cancel', async route => {
        bodies.push(route.request().postDataJSON())
        if (bodies.length === 1 && mode === 'observer')
          return route.fulfill({ json: { accepted: true, receipt: { ...bodies[0], sessionId, runId: 'another-run', outcome: 'stopped' } } })
        if (bodies.length === 1) return route.abort('failed')
        await gate.promise
        await route.continue()
      })
      await button(page, '打开项目 ' + name).click()
      const project = page.locator('.project-workspace')
      if (coordinator) {
        await project.locator('.pj-message').filter({ hasText: '正在核对这一轮' }).waitFor()
        expect(await project.getByRole('textbox', { name: '发给项目统筹' }).count()).toBe(mode === 'sender' ? 1 : 0)
        if (mode === 'observer') await project.getByText('这台设备没有发送消息的权限。').waitFor()
      }
      const stop = coordinator ? button(project, '停止统筹') : project.getByRole('button', { name: /^停止 / }).first()
      await stop.click()
      await expect.poll(() => bodies.length).toBe(1)
      expect(bodies[0]).toMatchObject({ runId, requestId: expect.any(String) })
      const retry = project.getByRole('button', { name: /^核对停止结果/ }).first()
      await retry.waitFor()
      // A files-only snapshot has the coordinator summary but omits the private backing task.
      const another = '停止时收到一条新待办'
      await owner.json('work/items', { method: 'POST', body: { requestId: randomUUID(), projectId: id, title: another } })
      await project.locator('.pj-card').filter({ hasText: another }).waitFor({ state: 'attached' })
      if (mode === 'sender') {
        await resize(page, { width: 320, height: 620 })
        await reachable(retry)
        await noHorizontalOverflow(page)
      }
      await capture(page, 'stop-retry-' + mode)
      await retry.click()
      await expect.poll(() => bodies.length).toBe(2)
      expect(bodies[1]).toEqual(bodies[0])
      const delayed = mode === 'sender'
      if (delayed) {
        advance()
        await expect.poll(async () => (await status()).status).toBe('idle')
        await send('再开始一轮核对')
        await project.locator('.pj-message').filter({ hasText: '下一轮正在执行' }).waitFor()
        expect((await status()).runId).not.toBe(runId)
      }
      const response = page.waitForResponse(row => row.url().endsWith('/tasks/' + sessionId + '/cancel'))
      gate.resolve()
      const received = await response
      expect(received.status()).toBe(200)
      expect((await received.json()).receipt).toMatchObject({ runId, outcome: delayed ? 'ended' : 'stopped' })
      await expect.poll(async () => (await status()).status).toBe(delayed ? 'running' : 'cancelled')
      if (delayed) await expect.poll(() => stop.isEnabled()).toBe(true)
      else {
        await retry.waitFor({ state: 'hidden' })
        if (coordinator) await project.getByText('这一轮已停止。').waitFor()
      }
      expect(errors).toEqual([])
    } finally {
      gate.resolve()
      advance()
      release()
      await browser.close()
      await host.close()
    }
  },
  40_000,
)

it('keeps a single live response when switching lenses and mobile project tabs, then stops reading at settlement', async () => {
  const { host, owner, path, agent, advance, release } = await projectFixture()
  const browser = await chromium.launch(browserLaunchOptions())
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN', reducedMotion: 'reduce' })
  page.setDefaultTimeout(8000)
  const events: number[] = []
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.name))
  try {
    await owner.json(path, { method: 'PUT', body: { requestId: randomUUID(), baseRevision: 0, agentId: agent.id } })
    await enrollBrowser(page, host, { name: '分段回复', scopes: ['view', 'run'], dataScope: 'files' })
    await button(page, '打开项目 ' + name).click()
    const field = page.getByRole('textbox', { name: '发给项目统筹' })
    await field.fill('分段检查')
    const current = page.locator('.project-workspace')
    const timeline = current.locator('.pj-feed')
    const progress = '/' + path + '?live=1'
    page.on('response', response => {
      if (response.url().endsWith(progress)) events.push(response.status())
    })
    await sendable(page)
    await field.press('Enter')
    await timeline.getByText('已核对工作区', { exact: true }).waitFor()
    await expect.poll(() => events).toContain(304)
    // Off the stage the project page reads nothing; back on it, it goes on from what it holds.
    await page.getByRole('radio', { name: 'Agent 与聊天室', exact: true }).click()
    await current.waitFor({ state: 'hidden' })
    await page.waitForTimeout(500)
    const covered = events.length
    await page.waitForTimeout(1750)
    expect(events.length).toBe(covered)
    await page.getByRole('radio', { name: '项目与代码', exact: true }).click()
    await expect.poll(() => events.length).toBeGreaterThan(covered)
    await resize(page, { width: 390, height: 844 })
    await current.getByRole('button', { name: '任务', exact: true }).click()
    await page.locator('.pj-panel:visible').waitFor()
    const changed = page.waitForResponse(response => response.url().endsWith(progress) && response.status() === 200)
    advance()
    const patch = await (await changed).json()
    expect(patch).toMatchObject({ progress: true, messages: [{ text: '已核对工作区，下一步核对交付。', streaming: true }] })
    await current.getByRole('button', { name: '统筹', exact: true }).click()
    await timeline.getByText('已核对工作区，下一步核对交付。', { exact: true }).waitFor()
    await capture(page, 'progress-phone')
    release()
    await expect.poll(async () => (await owner.json<ProjectCoordinatorDetail>(path)).coordinator?.status).toBe('idle')
    await expect.poll(() => button(page, '发送给统筹').isVisible()).toBe(true)
    expect(await timeline.getByText('已核对工作区', { exact: false }).count()).toBe(1)
    const count = events.length
    await page.waitForTimeout(1750)
    expect(events.length).toBe(count)
    expect(errors).toEqual([])
  } finally {
    advance()
    release()
    await browser.close()
    await host.close()
  }
}, 40_000)

it('follows new project text after revealing the conversation and preserves a reader who scrolled up', async () => {
  const { host, owner, path, agent, advance, release } = await projectFixture()
  const browser = await chromium.launch(browserLaunchOptions())
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: 'zh-CN', reducedMotion: 'reduce' })
  page.setDefaultTimeout(7_000)
  try {
    await owner.json(path, { method: 'PUT', body: { requestId: randomUUID(), baseRevision: 0, agentId: agent.id } })
    await enrollBrowser(page, host, { name: '长回复阅读位置', scopes: ['view', 'run'], dataScope: 'files' })
    await button(page, '打开项目 ' + name).click()
    const input = page.getByRole('textbox', { name: '发给项目统筹' })
    const current = page.locator('.project-workspace')
    const feed = current.locator('.pj-feed')
    const gap = () => feed.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)
    const reveal = button(current, '查看最新消息')
    const segment = (label: string) => button(current, label)
    await input.fill('长回复检查')
    await sendable(page)
    await input.press('Enter')
    await feed.getByText('开始分段检查。', { exact: true }).waitFor()
    await resize(page, { width: 390, height: 844 })
    await segment('任务').click()
    await feed.waitFor({ state: 'hidden' })
    advance()
    await feed.getByText('需要确认最后一项。', { exact: true }).waitFor({ state: 'attached' })
    await segment('统筹').click()
    await feed.waitFor()
    await mkdir(output, { recursive: true })
    await capture(page, 'progress-long-latest')
    expect(await feed.evaluate(el => el.scrollHeight)).toBeGreaterThan(900)
    await expect.poll(gap).toBeLessThan(4)
    await resize(page, { width: 390, height: 564 })
    await expect.poll(gap).toBeLessThan(4)
    await feed.evaluate(el => {
      el.scrollTop = 0
    })
    await reveal.waitFor()
    await segment('任务').click()
    await feed.waitFor({ state: 'hidden' })
    release()
    await feed.getByText('检查全部完成。', { exact: true }).waitFor({ state: 'attached' })
    await segment('统筹').click()
    await reveal.waitFor()
    expect(await feed.evaluate(el => el.scrollTop)).toBeLessThan(4)
    await capture(page, 'progress-long-reading')
    await reveal.click()
    await expect.poll(gap).toBeLessThan(4)
    expect(await feed.locator('.pj-message').count()).toBe(2)
    await capture(page, 'progress-long-finished')
  } finally {
    advance()
    release()
    await browser.close()
    await host.close()
  }
}, 40_000)

it.each([false, true])(
  'does not mark a coordinator notification read from a project title while loading (full ledger %s)',
  async full => {
    const { host, owner, agent, path, release } = await projectFixture()
    const browser = await chromium.launch(browserLaunchOptions())
    const page = await browser.newPage({ viewport: { width: 1360, height: 840 }, locale: 'zh-CN', reducedMotion: 'reduce' })
    page.setDefaultTimeout(8_000)
    let showFirst!: () => void
    let showNext!: () => void
    const firstRead = new Promise<void>(resolve => {
      showFirst = resolve
    })
    const nextRead = new Promise<void>(resolve => {
      showNext = resolve
    })
    let paused = false
    try {
      await owner.json(path, { method: 'PUT', body: { requestId: randomUUID(), agentId: agent.id, baseRevision: 0 } })
      await enrollBrowser(page, host, { name: '正文可见时才已读', scopes: ['view', 'run'] })
      const device = host.host.security.devices.list().find(row => row.name === '正文可见时才已读')!.id
      expect((await owner.confirmed('devices/' + device, { method: 'PATCH', body: { dataScope: 'all' } })).ok).toBe(true)
      if (full)
        await page.evaluate(id => {
          const key = 'latch.notif-ledger.' + location.origin + '.' + id
          localStorage.setItem(key, JSON.stringify({ readIds: Array.from({ length: 256 }, (_, i) => 'old-' + i), dismissedIds: [] }))
        }, device)
      await page.reload()
      await connected(page)
      const { sessionId } = await owner.json<{ sessionId: string }>(path + '/messages', {
        method: 'POST',
        body: { requestId: randomUUID(), baseRevision: 1, milestone: 1, prompt: '完成后通知我核对结果' },
      })
      const event = async (except?: string) =>
        (await owner.json<AppSnapshot>('snapshot')).notifications?.items.find(
          row => row.sessionId === sessionId && row.category === 'ready' && row.eventId !== except,
        )
      await expect.poll(() => event()).toBeDefined()
      const notification = (await event())!
      const read = (id = notification.eventId) =>
        page.evaluate(eventId => {
          const ledgers = Object.keys(localStorage).filter(key => key.startsWith('latch.notif-ledger.'))
          return ledgers.some(key => (JSON.parse(localStorage.getItem(key) ?? '{}').readIds ?? []).includes(eventId))
        }, id)
      await page.route('**/' + path, async route => {
        paused = true
        await firstRead
        await route.continue()
      })
      await button(page, '打开项目 ' + name).click()
      await page.locator('.pj-head h1').filter({ hasText: name }).waitFor()
      await expect.poll(() => paused).toBe(true)
      await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
      expect(await page.locator('.pj-message').count()).toBe(0)
      expect(await read()).toBe(false)
      showFirst()
      await page.locator('.pj-message').filter({ hasText: '已记录，下一步核对结果。' }).waitFor()
      await expect.poll(() => read()).toBe(true)
      const prompt = '再核对同一项目的后续结果'
      let held = false
      await page.route(
        url => url.pathname.endsWith('/' + path),
        async route => {
          held = true
          await nextRead
          await route.continue()
        },
      )
      await owner.json(path + '/messages', { method: 'POST', body: { requestId: randomUUID(), baseRevision: 1, milestone: 1, prompt } })
      await expect.poll(() => event(notification.eventId)).toBeDefined()
      const update = (await event(notification.eventId))!
      await expect.poll(() => held).toBe(true)
      await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
      expect(await read(update.eventId)).toBe(false)
      await resize(page, { width: 390, height: 844 })
      await button(page.locator('.project-workspace'), '任务').click()
      showNext()
      await page.locator('.pj-message').filter({ hasText: prompt }).waitFor({ state: 'attached' })
      expect(await read(update.eventId)).toBe(false)
      await button(page.locator('.project-workspace'), '统筹').click()
      await page.locator('.pj-message').filter({ hasText: prompt }).waitFor()
      await expect.poll(() => read(update.eventId)).toBe(true)
      if (full) {
        const entries = await page.evaluate(id => {
          const key = 'latch.notif-ledger.' + location.origin + '.' + id
          const ledger: { readIds: string[] } = JSON.parse(localStorage.getItem(key) ?? '{}')
          return ledger.readIds
        }, device)
        expect(entries).toHaveLength(256)
        expect(entries).not.toContain('old-0')
        expect(entries).toContain(notification.eventId)
      }
    } finally {
      showFirst()
      showNext()
      await page.unrouteAll({ behavior: 'wait' })
      release()
      await browser.close()
      await host.close()
    }
  },
  40_000,
)

it('can still require confirmation while the coordinator Harness is offline without granting other access', async () => {
  const { host, owner, path, agent, release } = await projectFixture()
  const browser = await chromium.launch(browserLaunchOptions())
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
  page.setDefaultTimeout(6_000)
  try {
    await owner.json(path, { method: 'PUT', body: { requestId: randomUUID(), baseRevision: 0, agentId: agent.id, dispatchMode: 'smart' } })
    await enrollBrowser(page, host, { name: '收紧派发', scopes: ['view', 'run'] })
    const device = host.host.security.devices.list().find(row => row.name === '收紧派发')!.id
    expect((await owner.confirmed('devices/' + device, { method: 'PATCH', body: { dataScope: 'all' } })).ok).toBe(true)
    const offline = vi.spyOn(host.host.bridge, 'info').mockReturnValue(undefined)
    try {
      await page.reload()
      await connected(page)
      await button(page, '打开项目 ' + name).click()
      await button(page.locator('.pj-head:visible'), '项目统筹与记忆').click()
      const rules = page.getByRole('dialog', { name: '项目统筹与记忆' })
      const mode = rules.getByRole('combobox', { name: '派活权限' })
      const save = button(rules, '保存设置')
      expect(await rules.locator('.pj-person:disabled').filter({ hasText: '研发统筹' }).count()).toBe(1)
      await mode.selectOption('always')
      expect(await save.isEnabled()).toBe(true)
      const personal = rules.locator('.pj-option').getByRole('checkbox')
      await personal.check()
      expect(await save.isEnabled()).toBe(false)
      await personal.uncheck()
      await save.click()
      await rules.waitFor({ state: 'hidden' })
      const detail = await owner.json<ProjectCoordinatorDetail>(path)
      expect(detail.coordinator).toMatchObject({ dispatchMode: 'always', sharePersonalMemory: false })
      expect(detail.milestone).toBe(1)
    } finally {
      offline.mockRestore()
    }
  } finally {
    release()
    await browser.close()
    await host.close()
  }
})

it('names the dispatch level in the coordinator settings alone and keeps the current draft on a policy change', async () => {
  const { host, owner, path, agent, release } = await projectFixture()
  const browser = await chromium.launch(browserLaunchOptions())
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
  page.setDefaultTimeout(6_000)
  try {
    const mode = (baseRevision: number, dispatchMode: 'always' | 'smart' | 'defaults') =>
      owner.json(path, {
        method: 'PUT',
        body: { requestId: randomUUID(), baseRevision, agentId: agent.id, dispatchMode, roleRevision: agent.revision },
      })
    await mode(0, 'defaults')
    await enrollBrowser(page, host, { name: '核对派发方式', scopes: ['view', 'run'], dataScope: 'files' })
    await button(page, '打开项目 ' + name).click()
    const input = page.getByRole('textbox', { name: '发给项目统筹' })
    await input.fill(draft)
    const head = page.locator('.pj-head:visible')
    await mkdir(output, { recursive: true })
    for (const width of [1440, 1024, 800, 390, 320]) {
      await resize(page, { width, height: width < 768 ? 740 : 830 })
      const lead = button(head, '项目统筹与记忆')
      await reachable(lead)
      expect((await lead.innerText()).trim()).toBe(agent.name)
      expect(await head.getByText(/放手|熟活|先问|第\s*\d+\s*期/u).count()).toBe(0)
      expect(await input.inputValue()).toBe(draft)
      await noHorizontalOverflow(page)
      await capture(page, 'dispatch-mode-' + width)
    }
    await button(head, '项目统筹与记忆').click()
    const rules = page.getByRole('dialog', { name: '项目统筹与记忆' })
    await rules.getByText(/按默认配置直接派出/u).waitFor()
    await rules.getByText(/合并 PR 永远要你来/u).waitFor()
    expect(await rules.getByRole('combobox').count()).toBe(0)
    await noHorizontalOverflow(page)
    await capture(page, 'dispatch-files-rules')
    await mode(1, 'smart')
    await rules.getByText(/任务内容不同也一样/u).waitFor()
    await mode(2, 'always')
    await rules.getByText(/你点确认才开始/u).waitFor()
    await rules.press('Escape')
    await rules.waitFor({ state: 'hidden' })
    expect(await input.inputValue()).toBe(draft)
    const detail = await owner.json<ProjectCoordinatorDetail>(path)
    expect(detail.milestone).toBe(1)
    expect(detail.messages).toHaveLength(0)
    expect(detail.coordinator?.sharedRole).toBe('current')
    const instructions = '只给个人使用的修订指令'
    await owner.json('custom-agents/' + agent.id, {
      method: 'PATCH',
      body: { requestId: randomUUID(), baseRevision: agent.revision, instructions },
    })
    await page.getByText(/角色已更新，暂用项目约定/u).waitFor()
    expect(await input.inputValue()).toBe(draft)
    expect(await page.getByText(instructions).count()).toBe(0)
    expect((await owner.json<ProjectCoordinatorDetail>(path)).revision).toBe(detail.revision)
  } finally {
    release()
    await browser.close()
    await host.close()
  }
}, 45_000)

it('keeps the coordinator and its settings readable on a narrow English project', async () => {
  const { host, owner, path, agent, release } = await projectFixture()
  const browser = await chromium.launch(browserLaunchOptions())
  const page = await browser.newPage({
    viewport: { width: 1280, height: 820 },
    locale: 'en-US',
    reducedMotion: 'reduce',
    colorScheme: 'dark',
  })
  page.setDefaultTimeout(7000)
  try {
    await owner.json(path, {
      method: 'PUT',
      body: { requestId: randomUUID(), baseRevision: 0, agentId: agent.id, dispatchMode: 'smart', roleRevision: agent.revision },
    })
    await enrollBrowser(page, host, { name: 'Project reader', scopes: ['view', 'run'], dataScope: 'files', followSystemLanguage: true })
    await button(page, 'Open project ' + name).click()
    const field = page.getByRole('textbox', { name: 'Message project coordinator' })
    const text = 'Read the requirements before editing.'
    await field.fill(text)
    const panel = page.locator('.project-workspace')
    const lead = button(page.locator('.pj-head:visible'), 'Project coordinator and memory')
    await mkdir(output, { recursive: true })
    for (const width of [1280, 768, 390, 320]) {
      await resize(page, { width, height: width >= 768 ? 820 : 690 })
      await lead.waitFor()
      await noHorizontalOverflow(page, panel)
      await reachable(field)
      await reachable(page.locator('.pj-send'))
      await capture(page, 'dispatch-english-' + width)
      expect((await lead.innerText()).trim()).toBe(agent.name)
      await reachable(button(panel, 'Review memory access'))
      expect(
        await panel
          .locator('.pj-scope span')
          .evaluate(el => el.clientWidth > 0 && el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1),
        'unclipped scope at ' + width,
      ).toBe(true)
    }
    await button(page, 'Project coordinator and memory').click()
    const dialog = page.getByRole('dialog', { name: 'Project coordinator and memory' })
    await dialog
      .getByText(/same settings|same project/u)
      .first()
      .waitFor()
    await noHorizontalOverflow(page, dialog)
    await capture(page, 'dispatch-english-settings')
    for (const selector of ['.ui-sheet-title', '.pj-tabs']) {
      expect(
        await dialog.locator(selector).evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1),
        selector,
      ).toBe(true)
    }
    await reachable(button(dialog, 'History'))
    expect(await dialog.getByRole('combobox').count()).toBe(0)
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
    expect(await field.inputValue()).toBe(text)
    expect((await owner.json<ProjectCoordinatorDetail>(path)).messages).toHaveLength(0)
  } finally {
    release()
    await browser.close()
    await host.close()
  }
}, 35_000)

it('keeps the composer and quick chat in place when project tasks need a sheet', async () => {
  await mkdir(output, { recursive: true })
  const { host, owner, complete, release } = await projectFixture()
  const browser = await chromium.launch(browserLaunchOptions())
  const page = await browser.newPage({ viewport: { width: 1080, height: 800 }, locale: 'zh-CN', reducedMotion: 'reduce' })
  page.setDefaultTimeout(7000)
  try {
    const empty = '新项目'
    await register(host, owner, empty)
    await enrollBrowser(page, host, { name: '同屏协作布局', scopes: ['view', 'run', 'admin'] })
    const device = host.host.security.devices.list().find(row => row.name === '同屏协作布局')!.id
    await owner.confirmedJson('devices/' + device, { method: 'PATCH', body: { dataScope: 'all' } })
    await page.reload()
    await connected(page)
    await openSession(page, complete)
    const inspector = button(page, '侧边面板').filter({ visible: true }).first()
    await inspector.click()
    const checkEdge = async (mode: 'sheet' | 'open') => {
      const shell = page.locator(`.app-shell[data-inspector="${mode}"]`)
      await expect
        .poll(() =>
          shell.evaluate(node => {
            const handle = node.querySelector('.inspector-resize')!.getBoundingClientRect()
            const panel = node.querySelector('.inspector-column')!.getBoundingClientRect()
            return panel.width > 0 && Math.abs(panel.left - handle.left - handle.width / 2) <= 1
          }),
        )
        .toBe(true)
    }
    await checkEdge('open')
    await resize(page, { width: 1024, height: 800 })
    await checkEdge('sheet')
    await capture(page, 'inspector-sheet-1024')
    await resize(page, { width: 1080, height: 800 })
    await checkEdge('open')
    await inspector.click()

    await button(page, '打开项目 ' + name).click()
    const nav = page.locator('.pj-facets')
    const tasks = nav.getByRole('button', { name: /^任务/u })
    const selected = () => nav.locator('[aria-pressed="true"], [data-active]').allTextContents()
    await tasks.click()
    await expect.poll(selected).toEqual([expect.stringMatching(/^任务/u)])
    await button(page, '隐藏侧边面板').click()
    await page.locator('.pj-panel').waitFor({ state: 'hidden' })
    const main = page.locator('.pj-main')
    const editor = main.locator('.composer .cm-content:visible').first()
    await editor.fill(draft)
    await button(page, '同事快聊').click()
    const chat = page.locator('.qc-docked')
    await chat.waitFor()
    await chat.getByRole('textbox').fill('只给同事看的草稿')
    await noHorizontalOverflow(page, nav)
    await capture(page, 'project-quick-chat-1080')
    const before = await main.boundingBox()
    expect(before!.height).toBeGreaterThan(500)
    await tasks.click()
    const sheet = page.getByRole('dialog', { name: '侧边面板' })
    await sheet.waitFor()
    await expect.poll(selected).toEqual([expect.stringMatching(/^任务/u)])
    expect(await main.boundingBox()).toEqual(before)
    await capture(page, 'project-quick-tasks-1080')
    await page.keyboard.press('Escape')
    await sheet.waitFor({ state: 'hidden' })
    await reachable(editor)
    expect(await promptValue(editor)).toBe(draft)
    expect(await chat.getByRole('textbox').inputValue()).toBe('只给同事看的草稿')
    await expect.poll(selected).toEqual(['总览'])
    await button(page, '打开项目 ' + empty).click()
    await page.locator('.pj-name h1').filter({ hasText: empty }).waitFor()
    await chat.waitFor()
    await nav.getByRole('button', { name: /^更多/u }).click()
    await page.getByRole('menuitemradio', { name: '验收', exact: true }).click()
    await sheet.waitFor()
    await expect.poll(selected).toEqual([expect.stringMatching(/^更多 · 验收/u)])
    await button(sheet, '关闭侧边面板').click()
    await sheet.waitFor({ state: 'hidden' })
    await expect.poll(selected).toEqual(['总览'])
  } finally {
    release()
    await browser.close()
    await host.close()
  }
}, 45000)

it('resizes and hides the project panel independently of the session inspector', async () => {
  const { host, release } = await projectFixture()
  const browser = await chromium.launch(browserLaunchOptions())
  const page = await browser.newPage({
    viewport: { width: 1512, height: 950 },
    locale: 'zh-CN',
    colorScheme: 'dark',
    reducedMotion: 'reduce',
  })
  page.setDefaultTimeout(6000)
  try {
    await page.addInitScript(() => {
      if (!localStorage.getItem('latch.preferences'))
        localStorage.setItem('latch.preferences', JSON.stringify({ sidebar: { width: 338 }, rightPanel: { width: 800 } }))
    })
    await enrollBrowser(page, host, { name: '项目面板布局', scopes: ['view', 'run'], dataScope: 'files' })
    await button(page, '打开项目 ' + name).click()
    const panel = page.getByRole('region', { name: '侧边面板' })
    const handle = page.getByRole('separator', { name: '调整侧边面板宽度' })
    const width = () => panel.evaluate(el => el.getBoundingClientRect().width)
    await page.locator('.project-workspace .composer .cm-content:visible').waitFor()
    await expect.poll(width).toBe(400)
    await capture(page, 'project-panel-default')

    const dragHandle = async (dx: number) => {
      const box = (await handle.boundingBox())!
      const hx = box.x + box.width / 2
      const hy = box.y + box.height / 2
      await page.mouse.move(hx, hy)
      await page.mouse.down()
      await page.mouse.move(hx + dx, hy, { steps: 6 })
      await page.mouse.up()
    }
    const edge = (await panel.boundingBox())!
    const y = edge.y + edge.height / 2
    await page.mouse.move(edge.x, y)
    await page.mouse.down()
    await page.mouse.move(edge.x - 80, y, { steps: 4 })
    await expect.poll(width).toBe(480)
    expect(await page.locator('.titlebar-views').evaluate(el => el.getBoundingClientRect().right)).toBe(1504)
    await page.mouse.up()
    await dragHandle(300)
    await expect.poll(width).toBe(360)
    await dragHandle(-600)
    await expect.poll(width).toBe(726)
    await resize(page, { width: 1280, height: 900 })
    await expect.poll(width).toBe(494)
    await handle.click()
    // Opening space under a stationary pointer must not turn a press into a resize.
    await handle.hover()
    await page.mouse.down()
    await page.keyboard.press('Alt+b')
    await expect.poll(width).toBe(726)
    await page.mouse.up()
    await expect.poll(width).toBe(726)
    await page.keyboard.press('Alt+b')
    await expect.poll(width).toBe(494)
    await resize(page, { width: 1512, height: 950 })
    await expect.poll(width).toBe(726)
    await handle.dblclick()
    await expect.poll(width).toBe(400)
    await dragHandle(-24)
    await expect.poll(width).toBe(424)

    await button(panel, '关闭侧边面板').click()
    await focused(button(page, '显示侧边面板'))
    await panel.waitFor({ state: 'hidden' })
    await capture(page, 'project-panel-hidden')
    await page.reload()
    await connected(page)
    await button(page, '打开项目 ' + other).click()
    await page.locator('.pj-head h1').filter({ hasText: other }).waitFor()
    await button(page, '显示侧边面板').click()
    await expect.poll(width).toBe(424)
    await button(page, '隐藏侧边面板').click()
    await panel.waitFor({ state: 'hidden' })
    await page.keyboard.press('Alt+Shift+b')
    await handle.hover()
    await page.mouse.down()
    await page.keyboard.press('Alt+Shift+b')
    await page.mouse.up()
    await focused(button(page, '显示侧边面板'))
    const stored = await page.evaluate(() => localStorage.getItem('latch.preferences'))
    expect(JSON.parse(stored!)).toMatchObject({ rightPanel: { width: 800 }, projectPanel: { open: false, width: 424 } })
  } finally {
    release()
    await browser.close()
    await host.close()
  }
}, 35_000)

it('keeps keyboard focus on the active project, including a new or hidden side panel', async () => {
  const { host, owner, path, agent, release } = await projectFixture()
  const browser = await chromium.launch(browserLaunchOptions())
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
  page.setDefaultTimeout(6000)
  try {
    await enrollBrowser(page, host, { name: '工作台快捷键', scopes: ['view', 'run'], dataScope: 'files' })
    await button(page, '打开项目 ' + name).click()
    const current = page.locator('.project-workspace')
    const panel = page.locator('.pj-panel:visible')
    const first = current.locator('.composer .cm-content:visible').first()
    await first.waitFor()
    await button(panel, '任务').focus()
    await page.keyboard.press('Alt+l')
    await focused(first)
    await owner.json(path, { method: 'PUT', body: { requestId: randomUUID(), baseRevision: 0, agentId: agent.id } })
    const input = page.getByRole('textbox', { name: '发给项目统筹' })
    await input.fill(draft)
    await page.keyboard.press('Alt+Shift+b')
    await panel.waitFor({ state: 'hidden' })
    await focused(button(page, '显示侧边面板'))
    await page.keyboard.press('Alt+Shift+b')
    await focused(button(panel, '任务'))
    await page.keyboard.press('Alt+d')
    await focused(button(panel, '改动'))
    // 文件 is the macOS Host's file tree; a Host without one has no such tab to focus.
    if (MAC_HOST) {
      await page.keyboard.press('Alt+Shift+e')
      await focused(button(panel, '文件'))
      await panel.getByText('README.md', { exact: true }).first().waitFor()
    } else expect(await button(panel, '文件').count()).toBe(0)
    await page.keyboard.press('Alt+l')
    await focused(input)
    expect(await input.inputValue()).toBe(draft)
    await button(page, '设置项目目标').click()
    const editor = page.getByRole('textbox', { name: '当前目标' })
    await editor.focus()
    await page.keyboard.press('Alt+l')
    await focused(editor)
    await page.keyboard.press('Escape')
    await page.getByRole('dialog').waitFor({ state: 'hidden' })
    await resize(page, { width: 800, height: 760 })
    await panel.waitFor({ state: 'hidden' })
    for (let i = 0; i < 3; i++) {
      await page.keyboard.press('Alt+Shift+b')
      await page.getByRole('dialog', { name: '侧边面板' }).waitFor()
      await page.keyboard.press('Alt+Shift+b')
      await panel.waitFor({ state: 'hidden' })
      await button(page, '显示侧边面板').waitFor()
      await page.keyboard.press('Alt+l')
      await focused(input)
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
      expect(await input.evaluate(el => document.activeElement === el)).toBe(true)
    }
    expect(await input.inputValue()).toBe(draft)
  } finally {
    release()
    await browser.close()
    await host.close()
  }
}, 45_000)

it.each([false, true])(
  'respects the send preference, touch keyboard and composition in project chat (touch %s)',
  async touch => {
    const { host, owner, path, agent, release } = await projectFixture()
    const browser = await chromium.launch(browserLaunchOptions())
    const page = await browser.newPage({
      viewport: { width: 1280, height: 800 },
      hasTouch: touch,
      locale: 'zh-CN',
      reducedMotion: 'reduce',
    })
    page.setDefaultTimeout(7000)
    try {
      await owner.json(path, { method: 'PUT', body: { requestId: randomUUID(), baseRevision: 0, agentId: agent.id } })
      await enrollBrowser(page, host, { name: '项目输入', scopes: ['view', 'run'], dataScope: 'files' })
      await button(page, '打开项目 ' + name).click()
      const input = page.getByRole('textbox', { name: '发给项目统筹' })
      await input.fill('请先核对')
      const sends: string[] = []
      page.on('request', request => {
        if (request.method() === 'POST' && request.url().endsWith('/' + path + '/messages')) sends.push(request.method())
      })
      if (!touch) {
        const settings = await openSettings(page)
        await openSection(settings, '通用')
        await settings.getByRole('radio', { name: /^(?:⌘|Ctrl )⏎ 发送$/u }).click()
        await closeSettings(settings)
        expect(await input.inputValue()).toBe('请先核对')
      }
      await input.press('End')
      await input.press('Enter')
      await input.press('Shift+Enter')
      await input.pressSequentially('预计时间')
      expect(await input.inputValue()).toBe('请先核对\n\n预计时间')
      for (const extra of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }, { altKey: true }, { metaKey: true }])
        await input.dispatchEvent('keydown', { key: 'Enter', code: 'Enter', ctrlKey: true, ...extra })
      expect(sends).toEqual([])
      expect((await owner.json<ProjectCoordinatorDetail>(path)).messages).toEqual([])
      if (touch) {
        await mkdir(output, { recursive: true })
        const long = Array.from({ length: 9 }, (_, i) => '第' + (i + 1) + '步，确认结果后再继续。').join('\n')
        await input.fill(long)
        const send = button(page, '发送给统筹')
        for (const size of [
          { width: 390, height: 454 },
          { width: 320, height: 390 },
          { width: 768, height: 462 },
        ]) {
          await resize(page, size)
          await input.focus()
          await capture(page, 'typing-' + size.width)
          await noHorizontalOverflow(page)
          const hit = await send.evaluate(node => {
            const box = node.getBoundingClientRect()
            return node.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2))
          })
          expect(hit, 'send reachable at ' + size.width).toBe(true)
          await reachable(input)
          expect(await input.inputValue()).toBe(long)
          expect(
            await input.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop),
            'end of draft at ' + size.width,
          ).toBeLessThan(3)
          const feed = page.locator('.pj-feed:visible')
          expect(await feed.evaluate(el => el.scrollHeight - el.clientHeight), 'complete welcome at ' + size.width).toBeLessThan(3)
        }
        // Some mobile browsers resize only the visual viewport for the keyboard. Exercise that signal
        // without presenting it as proof of behavior on a physical device.
        await resize(page, { width: 390, height: 844 })
        await input.focus()
        const fit = page.locator('.app-shell[data-project]')
        const visual = (visibleHeight: number, top: number, zoom: number) =>
          page.evaluate(
            ([height, offsetTop, scale]) => {
              const view = window.visualViewport!
              for (const [key, value] of Object.entries({ height, offsetTop, scale }))
                Object.defineProperty(view, key, { configurable: true, value })
              view.dispatchEvent(new Event('resize'))
              view.dispatchEvent(new Event('scroll'))
            },
            [visibleHeight, top, zoom],
          )
        await visual(386, 18, 1)
        await expect.poll(() => fit.evaluate(el => el.clientHeight)).toBe(386)
        const box = await send.boundingBox()
        expect(box!.y + box!.height).toBeLessThanOrEqual(404)
        expect((await input.boundingBox())!.y).toBeGreaterThanOrEqual(18)
        await visual(320, 0, 2)
        await expect.poll(() => fit.evaluate(el => el.clientHeight)).toBe(844)
        await visual(844, 0, 1)
        expect(await input.inputValue()).toBe(long)
        await input.fill('请先核对\n\n预计时间')
      }
      await input.press(touch ? 'Control+Enter' : 'Meta+Enter')
      await expect.poll(async () => (await owner.json<ProjectCoordinatorDetail>(path)).coordinator?.status).toBe('idle')
      const detail = await owner.json<ProjectCoordinatorDetail>(path)
      expect(detail.messages.filter(m => m.role === 'user').map(m => m.text)).toEqual(['请先核对\n\n预计时间'])
      expect(sends).toEqual(['POST'])
    } finally {
      release()
      await browser.close()
      await host.close()
    }
  },
  45_000,
)

it('resumes from a complete project visit without hiding pending requests and returns keyboard focus to its card', async () => {
  const { host, owner, id, target, release } = await projectFixture()
  const browser = await chromium.launch(browserLaunchOptions())
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
  page.setDefaultTimeout(8_000)
  try {
    await enrollBrowser(page, host, { name: '任务更新验收', scopes: ['view', 'run'], dataScope: 'files' })
    const home = button(page, '打开项目 ' + name)
    await home.click()
    const panel = page.locator('.pj-panel:visible')
    const list = panel.locator('.pj-list:visible')
    await list.waitFor()
    expect(await list.locator('.pj-visit').count()).toBe(0)
    await page.waitForFunction(
      project => Object.keys(localStorage).some(key => key.startsWith('latch.project-read/') && key.includes('/' + project + '/tasks/')),
      id,
    )
    await button(page, '打开项目 ' + other).click()
    await page.locator('.pj-head h1').filter({ hasText: other }).waitFor()
    const title = '检查新加入的验收材料'
    const created = await owner.json<{ item: { id: string } }>('work/items', {
      method: 'POST',
      body: { requestId: randomUUID(), title, projectId: id },
    })
    await home.click()
    await list.locator('.pj-visit').waitFor()
    await list.getByRole('button', { name: '有更新或需要你' }).click()
    const pending = panel.locator('[data-project-card="' + target + '"] .pj-card-main')
    await pending.waitFor()
    await list
      .locator('[data-project-card="' + created.item.id + '"]')
      .getByText('已更新')
      .waitFor()
    expect(await list.getByText('校对多设备切换的提示文案').count()).toBe(0)
    await capture(page, 'returning-updates')
    await pending.focus()
    await page.keyboard.press('Enter')
    const back = panel.getByRole('button', { name: '返回任务', exact: true })
    await expect.poll(() => back.evaluate(node => document.activeElement === node)).toBe(true)
    await page.keyboard.press('Enter')
    await expect.poll(() => pending.evaluate(node => document.activeElement === node)).toBe(true)
    await list.getByRole('button', { name: '显示全部' }).click()
    await list.getByText('校对多设备切换的提示文案').waitFor()
    const row = list.locator('[data-project-card="' + created.item.id + '"] .pj-card-main')
    await row.focus()
    await row.press('Enter')
    await back.waitFor()
    await back.press('Enter')
    await expect.poll(() => row.evaluate(node => document.activeElement === node)).toBe(true)
    await resize(page, { width: 320, height: 812 })
    // The phone's own tabs, once the page has taken the new width: the wide page has a 任务 in its head and in its panel.
    await button(page.locator('.pj-phone-tabs'), '任务').click()
    await noHorizontalOverflow(page, panel)
    await capture(page, 'returning-phone')
    const views = button(page, '任务视图')
    const choose = async (label: string) => {
      await views.click()
      const menu = page.getByRole('menu', { name: '任务视图' })
      await menu.waitFor()
      if (label === '改动') await capture(page, 'task-view-phone')
      await menu.getByRole('menuitemradio', { name: label, exact: true }).click()
      await menu.waitFor({ state: 'hidden' })
      await noHorizontalOverflow(page, panel)
    }
    await choose('改动')
    await panel.getByText(/列出可交付/u).waitFor()
    await choose('定时任务')
    await panel.getByText(/请在拥有全部数据权限/u).waitFor()
    await button(page, '任务').click()
    await pending.waitFor()
    await button(page, '新建任务').waitFor()
    await page.locator('.pj-phone-tabs').getByRole('button', { name: '开始', exact: true }).click()
    await page.locator('.project-workspace .composer .cm-content:visible').waitFor()
  } finally {
    release()
    await browser.close()
    await host.close()
  }
}, 40_000)

it('confirms a dispatch, follows one background worker and opens the returned item on the same project', async () => {
  const { host, owner, path, id, agent, release } = await projectFixture()
  const browser = await chromium.launch(browserLaunchOptions())
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
  page.setDefaultTimeout(8000)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.name))
  const snapshot = () => owner.json<AppSnapshot>('snapshot')
  try {
    await owner.json(path, { method: 'PUT', body: { requestId: randomUUID(), baseRevision: 0, agentId: agent.id, dispatchMode: 'always' } })
    const before = await snapshot()
    // An automatic return turn needs a device authorized for unattended work.
    await enrollBrowser(page, host, { name: '项目派发', scopes: ['view', 'run'] })
    const device = host.host.security.devices.list().find(row => row.name === '项目派发')!.id
    expect((await owner.confirmed('devices/' + device, { method: 'PATCH', body: { dataScope: 'all' } })).ok).toBe(true)
    await page.reload()
    await connected(page)
    await button(page, '打开项目 ' + name).click()
    const current = page.locator('.project-workspace')
    const field = page.getByRole('textbox', { name: '发给项目统筹' })
    await field.fill(dispatch)
    await sendable(page)
    await field.press('Enter')
    const confirm = current.getByRole('button', { name: '确认派活', exact: true })
    await confirm.waitFor()
    await current.locator('.work-decision').getByText(reviewGoal, { exact: true }).waitFor()
    expect((await snapshot()).handoffs ?? []).toHaveLength(0)
    // A project decision can be filled in just after the Host posted its notification.
    const repeat = page.locator('.attention-toast-content[data-attention-category="decision"]:visible')
    await expect.poll(() => repeat.count(), { timeout: 2_000 }).toBe(0)
    await capture(page, 'dispatch-confirm')
    for (const viewport of [
      { width: 320, height: 568 },
      { width: 360, height: 780 },
    ]) {
      await resize(page, viewport)
      await noHorizontalOverflow(page, current)
      if (viewport.width === 320) {
        await capture(page, 'dispatch-narrow-start')
        expect(
          await confirm.evaluate(node => {
            const rect = node.getBoundingClientRect()
            return node.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2))
          }),
        ).toBe(true)
        const overlap = await current.locator('.work-decision').evaluate(node => {
          const fields = node.querySelector('.dispatch-review')!.getBoundingClientRect()
          const actions = node.querySelector('.question-actions')!.getBoundingClientRect()
          return fields.bottom > actions.top
        })
        expect(overlap).toBe(false)
        const options = current.locator('.work-decision').getByRole('combobox')
        expect(await options.count()).toBeGreaterThanOrEqual(2)
        for (const option of await options.all()) await reachable(option)
      }
      await reachable(confirm)
      expect((await confirm.boundingBox())?.height).toBeGreaterThanOrEqual(44)
      await reachable(button(page, '取消派活'))
      await reachable(button(page, '停止统筹'))
      await reachable(field)
      await reachable(confirm)
      if (viewport.width === 320) await capture(page, 'dispatch-narrow')
    }
    await expect.poll(() => repeat.count(), { timeout: 2_000 }).toBe(0)
    await capture(page, 'dispatch-confirm-phone')
    await confirm.click()
    await expect.poll(async () => (await snapshot()).handoffs?.[0]?.status, { timeout: 12_000 }).toBe('returned')
    const after = await snapshot()
    expect(after.handoffs).toHaveLength(1)
    const source = after.handoffs![0]
    expect(after.items).toHaveLength((before.items?.length ?? 0) + 1)
    expect(after.items?.find(item => item.id === source.workItemId)).toMatchObject({
      projectId: id,
      title: reviewGoal,
      sessionIds: [source.targetSessionId],
      dispatchedSessionIds: [source.targetSessionId],
    })
    const result = current.locator('.pj-message[data-return]')
    await current.getByText('重试结果已交回，等你验收。', { exact: true }).waitFor()
    await result.waitFor()
    expect(await result.textContent()).not.toContain('start_code_session')
    expect(await page.locator('.attention-toast-content[data-attention-category="ready"]').count()).toBe(0)
    await reachable(result.locator('.pj-refs button').first())
    await capture(page, 'dispatch-return-phone')
    await field.fill(draft)
    await result.locator('.pj-refs button').first().click()
    await current.locator('.pj-detail h3').filter({ hasText: reviewGoal }).waitFor()
    await button(page, '统筹').click()
    expect(await field.inputValue()).toBe(draft)
    await resize(page, { width: 1440, height: 900 })
    const group = page.locator('.project-workers').first()
    await expect.poll(() => group.getAttribute('aria-expanded')).toBe('false')
    await group.click()
    const worker = page.locator('.dispatch-shelf [data-work-item]').filter({ hasText: reviewGoal })
    await worker.waitFor()
    await capture(page, 'dispatch-return')
    const area = current.locator('.pj-panel:visible')
    await button(area, '按分工查看').click()
    const assignments = area.getByRole('region', { name: '按分工查看' })
    await assignments.getByRole('button', { name: /派活 · 研发统筹/u }).click()
    await expect.poll(() => area.locator('.pj-card-main:visible').count()).toBe(1)
    await noHorizontalOverflow(page, area)
    await capture(page, 'dispatch-assigned')
    await worker.click()
    await current.locator('.pj-detail h3').filter({ hasText: reviewGoal }).waitFor()
    expect(await field.inputValue()).toBe(draft)
    expect(await result.count()).toBe(1)
    expect((await snapshot()).handoffs).toHaveLength(1)
    expect(errors).toEqual([])
  } finally {
    release()
    await browser.close()
    await host.close()
  }
}, 45_000)

it('leads from a session to its task in the project, and from a task to the Agent who dispatched it', async () => {
  await mkdir(output, { recursive: true })
  const { host, owner, path, agent, release } = await projectFixture()
  const browser = await chromium.launch(browserLaunchOptions())
  const page = await browser.newPage({ viewport: { width: 1760, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
  page.setDefaultTimeout(8000)
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.name))
  const snapshot = () => owner.json<AppSnapshot>('snapshot')
  const handed = async (count: number) =>
    expect
      .poll(async () => (await snapshot()).handoffs?.filter(row => row.status === 'returned').length ?? 0, { timeout: 15_000 })
      .toBe(count)
  try {
    const created = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        name: '回归同事',
        mode: 'agent',
        harnessId: 'standard',
        skills: [],
        instructions: '',
        canDispatchCode: true,
      },
    })
    const colleague = await owner.json<CustomAgent>('custom-agents/' + created.id, {
      method: 'PATCH',
      body: { requestId: randomUUID(), baseRevision: created.revision, dispatchPreferences: { mode: 'defaults' } },
    })
    const chat = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { requestId: randomUUID(), customAgentId: colleague.id, mode: 'agent', prompt: dispatch },
    })
    await handed(1)
    await owner.json(path, {
      method: 'PUT',
      body: { requestId: randomUUID(), baseRevision: 0, agentId: agent.id, dispatchMode: 'defaults' },
    })
    await enrollBrowser(page, host, { name: '任务往返', scopes: ['view', 'run'] })
    const device = host.host.security.devices.list().find(row => row.name === '任务往返')!.id
    expect((await owner.confirmed('devices/' + device, { method: 'PATCH', body: { dataScope: 'all' } })).ok).toBe(true)
    await page.reload()
    await connected(page)
    await button(page, '打开项目 ' + name).click()
    const lead = page.getByRole('textbox', { name: '发给项目统筹' })
    await lead.fill(dispatch)
    await sendable(page)
    await lead.press('Enter')
    await handed(2)
    const { handoffs = [], items = [] } = await snapshot()
    // Only the coordinator's dispatch is kept as a 待办. The colleague's session is a task of its own.
    const own = handoffs.find(row => row.sourceSessionId === chat.sessionId)!.targetSessionId!
    const led = items.find(item => item.id === handoffs.find(row => row.sourceSessionId !== chat.sessionId)!.workItemId)!.id

    const project = page.locator('.project-workspace')
    const card = (item: string) => project.locator('[data-project-card="' + item + '"]')
    const title = project.locator('.pj-detail h3')
    const writing = page.getByRole('textbox', { name: '给回归同事发消息' })
    const docked = page.locator('.qc-docked')

    // A settled session of its own stands under the folded group.
    const list = async () => {
      await card(led).waitFor()
      const folded = project.locator('.pj-group[data-group="done"] .pj-group-label[aria-expanded="false"]')
      if (await folded.isVisible()) await folded.click()
      await card(own).waitFor()
    }
    const openTask = async (item: string) => {
      await list()
      await card(item).locator('.pj-card-main').click()
      await title.filter({ hasText: reviewGoal }).waitFor()
    }
    const person = (called: string) => button(project.locator('.pj-detail-meta'), called)
    const peer = person('回归同事')
    const leader = person('研发统筹')

    // A row is one button, with the dispatcher's name in its words.
    await list()
    expect(await card(own).getByRole('button').count()).toBe(1)
    expect(await card(own).locator('.pj-card-main').innerText()).toContain('回归同事')
    await capture(page, 'dispatcher-row')

    // The task's head leads to that Agent's chat beside it, and pressing the name again leads there again.
    await openTask(own)
    for (let press = 0; press < 2; press++) {
      await peer.click()
      await docked.waitFor()
      await focused(writing)
    }
    await capture(page, 'dispatcher-chat')
    await writing.press('Escape')
    await docked.waitFor({ state: 'hidden' })
    await focused(peer)
    await capture(page, 'dispatcher-detail')

    // From the whole private chat, opened from there, 后退 leads to this very task.
    await peer.click()
    await button(docked, '打开主对话').click()
    await page.locator('.topbar .agent-frame').waitFor()
    await button(page.locator('.work-travel'), '后退').click()
    await title.filter({ hasText: reviewGoal }).waitFor()
    await peer.waitFor()

    // The coordinator's chat is the main column already.
    await button(project, '返回任务').click()
    await openTask(led)
    await leader.click()
    await focused(lead)
    expect(await docked.count()).toBe(0)
    await button(project, '返回任务').click()
    await openTask(own)

    // A source that is an Agent's chat has the Agent's name, and leads to that chat as before.
    const header = page.locator('main.workspace .topbar')
    const origin = (agentName: string) => header.getByRole('button', { name: '来自 ' + agentName, exact: true })
    await button(project, '打开原会话').click()
    await origin('回归同事').click()
    await page.locator('.topbar .agent-frame').waitFor()
    await page.getByRole('radio', { name: '项目与代码', exact: true }).click()
    await button(page, '打开项目 ' + name).click()

    // From the session, its 待办 and the project's icon both lead back to this very task.
    await card(led).locator('.pj-card-main').click()
    for (const leave of [
      () => header.locator('.topbar-item').click(),
      () => page.locator('.titlebar-views').getByRole('button', { name: '项目总览', exact: true }).click(),
    ]) {
      await button(project, '打开原会话').click()
      await origin('研发统筹').waitFor()
      await capture(page, 'session-source')
      await leave()
      await title.filter({ hasText: reviewGoal }).waitFor()
      await leader.waitFor()
      expect(await page.locator('.item-page').count()).toBe(0)
    }

    // A docked chat turns the panel into a sheet over it. A name on the sheet still brings its chat in front.
    await resize(page, { width: 1080, height: 800 })
    await button(page, '返回任务').click()
    await button(page, '隐藏侧边面板').click()
    await button(page, '同事快聊').click()
    await docked.waitFor()
    await page
      .locator('.pj-facets')
      .getByRole('button', { name: /^任务/u })
      .click()
    const sheet = page.getByRole('dialog', { name: '侧边面板' })
    await sheet.waitFor()
    await openTask(own)
    await peer.click()
    await focused(writing)
    await reachable(writing)
    await capture(page, 'dispatcher-over-docked')
    await button(page, '关闭快聊').click()
    await writing.waitFor({ state: 'hidden' })
    await reachable(peer)

    // Where the panel is always a sheet, closing the chat gives the task back, and the coordinator's name shuts the sheet.
    await resize(page, { width: 768, height: 800 })
    await button(page, '显示侧边面板').click()
    await sheet.waitFor()
    await peer.click()
    await focused(writing)
    await reachable(writing)
    await capture(page, 'dispatcher-over-sheet')
    await button(page, '关闭快聊').click()
    await writing.waitFor({ state: 'hidden' })
    await reachable(peer)
    await button(sheet, '返回任务').click()
    await openTask(led)
    await leader.click()
    await sheet.waitFor({ state: 'hidden' })
    await focused(lead)

    // On a phone the name takes a finger's 44px without covering the way back to the list.
    for (const width of [390, 320]) {
      await resize(page, { width, height: 780 })
      await button(project.locator('.pj-phone-tabs'), '任务').click()
      await openTask(own)
      await reachable(peer)
      const tall = await peer.evaluate(node => {
        const { left, top, width: wide, bottom } = node.getBoundingClientRect()
        let hits = 0
        for (let y = top - 44; y < bottom + 44; y++) if (node.contains(document.elementFromPoint(left + wide / 2, y))) hits++
        return hits
      })
      expect(tall).toBeGreaterThanOrEqual(43)
      await noHorizontalOverflow(page, project)
      await reachable(button(project, '返回任务'))
      await capture(page, 'dispatcher-phone-' + width)
      await peer.click()
      await writing.waitFor()
      await button(page, '关闭快聊').click()
      await writing.waitFor({ state: 'hidden' })
      await button(project, '返回任务').click()
      await openTask(led)
      await leader.click()
      await lead.waitFor()
      await focused(lead)
    }

    // A device that cannot write to the coordinator keeps the name as words. The colleague's chat can still be read.
    await resize(page, { width: 1760, height: 900 })
    expect((await owner.confirmed('devices/' + device, { method: 'PATCH', body: { scopes: ['view'] } })).ok).toBe(true)
    await page.reload()
    await connected(page)
    await button(page, '打开项目 ' + name).click()
    await button(page, '显示侧边面板').click()
    await openTask(led)
    await project.locator('.pj-detail-meta').getByText('研发统筹', { exact: true }).waitFor()
    expect(await leader.count()).toBe(0)
    expect(errors).toEqual([])
  } finally {
    release()
    await browser.close()
    await host.close()
  }
}, 90_000)

it('reviews a multi-project proposal one project at a time without starting work or dismissing the other part', async () => {
  const { host, owner, id, next, release } = await projectFixture()
  const browser = await chromium.launch(browserLaunchOptions())
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
  page.setDefaultTimeout(8_000)
  const snapshot = () => owner.json<AppSnapshot>('snapshot')
  try {
    await owner.json('tasks', { method: 'POST', body: { requestId: randomUUID(), workspaceId: id, prompt: '分项目提议', mode: 'agent' } })
    await expect.poll(async () => (await snapshot()).workProposals?.[0]?.entries?.length).toBe(2)
    await enrollBrowser(page, host, { name: '分项目验收', scopes: ['view', 'run'], dataScope: 'files' })
    const dialog = page.getByRole('dialog', { name: '审阅提议' })
    const review = async (project: string) => {
      await button(page, '打开项目 ' + project).click()
      await page.locator('.pj-head h1').filter({ hasText: project }).waitFor()
      await page.locator('.pj-card[data-kind=proposal] .pj-card-main').click()
      const text = dialog.getByRole('textbox', { name: '要求' })
      await text.waitFor()
      expect(await text.count()).toBe(1)
      return text.inputValue()
    }
    expect(await review(name)).toBe('只检查主项目的草稿')
    await capture(page, 'proposal-single')
    await dialog.getByRole('button', { name: '不要', exact: true }).click()
    await expect.poll(async () => (await snapshot()).workProposals?.[0]?.entries?.map(e => e.state)).toEqual(['dismissed', 'pending'])
    await dialog.waitFor({ state: 'hidden' })
    expect(await review(other)).toBe('检查另一个项目的草稿')
    await dialog.getByRole('button', { name: '接受', exact: true }).click()
    await expect
      .poll(async () => (await snapshot()).items?.find(item => item.title === '检查桌面端'))
      .toMatchObject({
        projectId: next,
        sessionIds: [],
      })
    expect((await snapshot()).items?.some(item => item.title === '检查主项目')).toBe(false)
  } finally {
    release()
    await browser.close()
    await host.close()
  }
}, 40_000)

it('keeps unchecked proposals pending and can recover a decision after its project card vanishes', async () => {
  await mkdir(output, { recursive: true })
  const { host, owner, id, next, release } = await projectFixture()
  const browser = await chromium.launch(browserLaunchOptions())
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
  page.setDefaultTimeout(8_000)
  const snapshot = () => owner.json<AppSnapshot>('snapshot')
  const states = async () => (await snapshot()).workProposals?.[0]?.entries?.map(e => e.state)
  try {
    await owner.json('tasks', { method: 'POST', body: { requestId: randomUUID(), workspaceId: id, prompt: '多条混合提议', mode: 'agent' } })
    await expect.poll(states).toEqual(['pending', 'pending', 'pending'])
    await enrollBrowser(page, host, { name: '提议回执验收', scopes: ['view', 'run'], dataScope: 'files' })
    await button(page, '打开项目 ' + other).click()
    const card = page.locator('.pj-card[data-kind=proposal] .pj-card-main')
    const dialog = page.getByRole('dialog', { name: '审阅提议' })
    await card.click()
    const pick = (n: number) => dialog.getByRole('checkbox', { name: '选择第 ' + n + ' 条' })
    await pick(1).click()
    await pick(2).click()
    expect(await button(dialog, '拒绝 0 条').isDisabled()).toBe(true)
    expect(await button(dialog, '接受 0 条').isDisabled()).toBe(true)
    await pick(2).click()
    await dialog.locator('.work-board-proposal-line').filter({ hasText: '保存至' }).getByText(new RegExp(other, 'u')).waitFor()
    await capture(page, 'proposal-checked')
    await button(dialog, '拒绝 1 条').click()
    await dialog.waitFor({ state: 'hidden' })
    await expect.poll(states).toEqual(['pending', 'pending', 'dismissed'])
    await card.click()
    expect(await dialog.getByRole('textbox', { name: '要求' }).inputValue()).toBe('检查另一个项目的草稿')
    const attempts: string[] = []
    await page.route('**/work/proposals/*/accept', async route => {
      attempts.push(route.request().postData()!)
      if (attempts.length === 1) {
        const response = await route.fetch()
        expect(response.ok()).toBe(true)
        await route.abort('failed')
      } else await route.continue()
    })
    await button(dialog, '接受').click()
    await expect.poll(states).toEqual(['pending', 'accepted', 'dismissed'])
    await card.waitFor({ state: 'detached' })
    const retry = button(page.locator('.pj-proposal-retry'), '重试')
    await retry.waitFor()
    await page.reload()
    await connected(page)
    await retry.waitFor()
    await capture(page, 'proposal-recover')
    await button(page.locator('.pj-proposal-retry'), '放弃').click()
    await page.getByRole('dialog', { name: '停止核对这次提议？' }).waitFor()
    await capture(page, 'proposal-abandon')
    await page.keyboard.press('Escape')
    await retry.waitFor()
    expect(attempts).toHaveLength(1)
    await button(page, '打开项目 ' + name).click()
    await card.click()
    await dialog.getByText(/上一次操作结果未知/u).waitFor()
    expect(await button(dialog, '重试').count()).toBe(0)
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
    await button(page, '打开项目 ' + other).click()
    await retry.click()
    await retry.waitFor({ state: 'hidden' })
    await expect.poll(() => attempts.length).toBe(2)
    expect(attempts[1]).toBe(attempts[0])
    expect(JSON.parse(attempts[0])).toMatchObject({ expectedWorkspaceId: next, entries: [{ index: 1 }] })
    expect((await snapshot()).items?.filter(item => item.title === '检查桌面端')).toHaveLength(1)
    expect(await states()).toEqual(['pending', 'accepted', 'dismissed'])
    expect(await page.locator('.pj-head h1').textContent()).toBe(other)
    expect(await page.locator('.pj-list .pj-notice').count()).toBe(0)
  } finally {
    release()
    await browser.close()
    await host.close()
  }
}, 50_000)

it('preserves an edited goal across a concurrent update and asks before overwriting another device', async () => {
  const { host, owner, path, agent, release } = await projectFixture()
  const browser = await chromium.launch(browserLaunchOptions())
  const page = await browser.newPage({ viewport: { width: 1280, height: 820 }, locale: 'zh-CN', reducedMotion: 'reduce' })
  page.setDefaultTimeout(8_000)
  const goal = '核对交付与回执'
  const theirs = '先检查手机离线恢复'
  const latest = '已加入平板验收要求'
  const update = async (baseRevision: number, body: object) =>
    owner.json(path, { method: 'PUT', body: { requestId: randomUUID(), baseRevision, ...body } })
  try {
    await update(0, { agentId: agent.id })
    await enrollBrowser(page, host, { name: '项目目标编辑', scopes: ['view', 'run'], dataScope: 'files' })
    await button(page, '打开项目 ' + name).click()
    await button(page, '设置项目目标').click()
    const dialog = page.getByRole('dialog', { name: '项目统筹与记忆' })
    const input = dialog.getByRole('textbox', { name: '当前目标' })
    const text = dialog.getByRole('textbox', { name: '项目记忆' })
    const save = button(page, '保存目标')
    await input.fill(goal)
    await text.fill(note.slice(0, 4))
    // The change arrives while the note is being typed. The field takes the rest before the project has been read again.
    const { promise: answered, resolve: answer } = projectStep()
    await page.route('**/' + path, async route => {
      if (route.request().method() === 'GET') await answered
      await route.fallback()
    })
    const read = page.waitForRequest(request => request.method() === 'GET' && request.url().endsWith(path))
    await update(1, { goal: theirs })
    await read
    await page.keyboard.insertText(note.slice(4))
    expect(await button(page, '加入记忆').isDisabled()).toBe(true)
    answer()
    await dialog.getByText(theirs, { exact: true }).waitFor()
    expect(await input.inputValue()).toBe(goal)
    expect(await text.inputValue()).toBe(note)
    expect(await save.isDisabled()).toBe(true)
    await capture(page, 'conflict-desktop')
    await button(page, '保留我的编辑').click()
    expect(await input.inputValue()).toBe(goal)
    expect((await owner.json<ProjectCoordinatorDetail>(path)).goal).toBe(theirs)
    await save.click()
    await expect.poll(async () => (await owner.json<ProjectCoordinatorDetail>(path)).goal).toBe(goal)
    await expect.poll(() => input.inputValue()).toBe(goal)
    expect(await text.inputValue()).toBe(note)
    await input.fill('这次放弃我的编辑')
    await resize(page, { width: 390, height: 844 })
    await update(3, { goal: latest })
    await dialog.getByText(latest, { exact: true }).waitFor()
    for (const target of [
      button(page, '使用新目标'),
      button(page, '保留我的编辑'),
      button(page.getByRole('dialog', { name: '项目统筹与记忆' }), '目标与记忆'),
      save,
    ]) {
      expect((await target.boundingBox())?.height).toBeGreaterThanOrEqual(44)
    }
    await capture(page, 'conflict-phone')
    await button(page, '使用新目标').click()
    expect(await input.inputValue()).toBe(latest)
    expect(await text.inputValue()).toBe(note)
    expect((await owner.json<ProjectCoordinatorDetail>(path)).revision).toBe(4)
  } finally {
    release()
    await browser.close()
    await host.close()
  }
}, 40_000)

it('preserves the original target of a direct draft through template setup, lens changes and another project’s quick start', async () => {
  const { host, owner, id, release, path } = await projectFixture()
  const browser = await chromium.launch(browserLaunchOptions())
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
  page.setDefaultTimeout(8_000)
  try {
    await enrollBrowser(page, host, { name: '直连草稿验收', scopes: ['view', 'run', 'admin'] })
    const device = host.host.security.devices.list().find(row => row.name === '直连草稿验收')!.id
    expect((await owner.confirmed('devices/' + device, { method: 'PATCH', body: { dataScope: 'all' } })).ok).toBe(true)
    await page.reload()
    await connected(page)
    await button(page, '打开项目 ' + name).click()
    const editor = page.locator('.workbench-home .composer .cm-content:visible')
    await editor.click()
    const direct = '保留在星图的直连草稿'
    await page.keyboard.insertText(direct)
    const lens = (label: string) => page.getByRole('radio', { name: label, exact: true })
    await lens('Agent 与聊天室').click()
    await lens('项目与代码').click()
    expect(await editor.textContent()).toBe(direct)
    await button(page, '指定统筹').click()
    await button(page.getByRole('dialog', { name: '项目统筹与记忆' }), '目标与记忆').click()
    const notes = page.getByRole('textbox', { name: '项目记忆' })
    await notes.fill('发布之前先核对')
    await button(page.getByRole('dialog', { name: '项目统筹与记忆' }), '统筹').click()
    await page.locator('.pj-create').click()
    await button(page, '继续编辑').click()
    expect((await owner.json<ProjectCoordinatorDetail>(path)).coordinator).toBeFalsy()
    await button(page.getByRole('dialog', { name: '项目统筹与记忆' }), '目标与记忆').click()
    expect(await notes.inputValue()).toBe('发布之前先核对')
    await notes.fill('')
    await button(page.getByRole('dialog', { name: '项目统筹与记忆' }), '统筹').click()
    await page.getByText('核对模板指令', { exact: true }).click()
    await capture(page, 'template-preview')
    await page.locator('.pj-create').click()
    const lead = page.getByRole('textbox', { name: '发给项目统筹' })
    await lead.waitFor()
    expect(await lead.inputValue()).toBe('')
    const project = await owner.json<ProjectCoordinatorDetail>(path)
    expect(project.coordinator).toMatchObject({
      sharedRole: 'current',
      canDispatch: true,
      dispatchMode: 'always',
      sharePersonalMemory: false,
    })
    expect(project.coordinator?.sessionId).toBeUndefined()
    await lead.fill(draft)
    await button(page, '新建代码会话').click()
    await expect.poll(() => editor.textContent()).toBe(direct)
    await button(page, '打开项目 ' + other).click()
    await button(page, '返回原草稿').waitFor()
    expect(await page.getByLabel('原草稿所在项目').textContent()).toContain(name)
    await capture(page, 'draft-blocked')
    await button(page, '在 ' + other + ' 中新建会话').click()
    await expect.poll(() => editor.textContent()).toBe(direct)
    await capture(page, 'draft-recovery')
    const snapshot = () => owner.json<AppSnapshot>('snapshot')
    // The Host already has the task, but the caller hasn't received its receipt. Visiting a different
    // project in this interval must leave the new page in front when the first request settles.
    const gate = projectStep()
    await page.route(
      '**/link/api/tasks',
      async route => {
        const response = await route.fetch()
        await gate.promise
        await route.fulfill({ response })
      },
      { times: 1 },
    )
    const receipt = page.waitForResponse('**/link/api/tasks')
    try {
      await editor.press('Enter')
      await expect.poll(async () => (await snapshot()).tasks.find(row => row.title === direct)?.workspaceId).toBe(id)
      const pending = page.locator('main.workspace[data-pending-start]:not([inert])')
      await pending.waitFor()
      const original = await pending.getAttribute('data-pending-start')
      await button(page.locator('.work-rail'), '需要你').click()
      await page.locator('.inbox-grid, .inbox-empty').waitFor()
      await button(page, '返回工作台').click()
      await expect.poll(() => pending.getAttribute('data-pending-start')).toBe(original)
      await button(page, '打开项目 ' + other).click()
      await page.locator('.pj-head h1').filter({ hasText: other }).waitFor()
    } finally {
      gate.resolve()
    }
    expect((await receipt).ok()).toBe(true)
    await editor.waitFor()
    await expect.poll(() => page.locator('.pj-head h1').textContent()).toBe(other)
    // With no Code draft left, starting from the sidebar follows the project on screen, even if the
    // most recently used Code editor was on another project.
    await button(page, '打开项目 ' + name).click()
    await expect.poll(() => lead.inputValue()).toBe(draft)
    await button(page.locator('.sidebar'), '新建会话').click()
    await editor.click()
    const fresh = '从统筹页面在当前项目直接写代码'
    await page.keyboard.insertText(fresh)
    await editor.press('Enter')
    await expect.poll(async () => (await snapshot()).tasks.find(row => row.title === fresh)?.workspaceId).toBe(id)
    await button(page, '打开项目 ' + name).click()
    await expect.poll(() => lead.inputValue()).toBe(draft)
  } finally {
    release()
    await browser.close()
    await host.close()
  }
}, 50_000)

async function recordOfflineDecision(owner: TestDevice, id: string, agent: CustomAgent, complete: string) {
  const audience = [agent.id]
  const projectRoom = await owner.json<{ room: { room: { id: string } } }>('agent-rooms', {
    method: 'POST',
    body: { requestId: randomUUID(), title: '交付讨论室', memberIds: audience, workspaceId: id },
  })
  const discussion = 'agent-rooms/' + projectRoom.room.room.id
  const post = (text: string, details: object, replyToId?: string) =>
    owner.json(discussion + '/messages', {
      method: 'POST',
      body: { requestId: randomUUID(), text, replyToId, plan: { audience, workspaceId: id, ...details } },
    })
  await post('请为长期离线提出两个可选方案', { mode: 'single', responders: audience })
  // Link the decision to the agent's completed reply. The room summary no longer carries a pending question.
  const reply = await vi.waitUntil(
    async () => {
      const { messages } = await owner.json<import('@latch-code/protocol').AgentRoomDetail>(discussion)
      return messages.find(m => m.author.kind === 'agent' && m.author.agentId === agent.id && m.status === 'completed')
    },
    { timeout: 5000 },
  )
  expect(reply.text).toContain('离线超时后')
  const item = (await owner.json<AppSnapshot>('snapshot')).items!.find(entry => entry.sessionIds.includes(complete))!
  await post(offlineChoice, { mode: 'decision', responders: [], decisionFor: { milestone: 1, workItemId: item.id } }, reply.id)
  return item.id
}

it('moves an edited excerpt into a project and reviews a room proposal without dispatching code', async () => {
  await mkdir(output, { recursive: true })
  const { host, owner, id, agent, release, complete } = await projectFixture()
  const browser = await chromium.launch(browserLaunchOptions())
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', reducedMotion: 'reduce' })
  page.setDefaultTimeout(8500)
  const errors: string[] = []
  page.on('pageerror', e => errors.push(e.name))
  let safe = false
  try {
    const path = 'workspaces/' + id + '/'
    const room = await owner.json<{ room: { room: { id: string } } }>('agent-rooms', {
      method: 'POST',
      body: { requestId: randomUUID(), title: '跨端体验茶水间', memberIds: [agent.id] },
    })
    const roomId = room.room.room.id
    const { message } = await owner.json<{ message: { id: string } }>('agent-rooms/' + roomId + '/messages', {
      method: 'POST',
      body: { requestId: randomUUID(), text: '先讨论回执，不改代码。' },
    })
    const proposal = await owner.json<{ id: string }>(path + 'proposals', {
      method: 'POST',
      body: {
        kind: 'proposal',
        roomId,
        messageId: message.id,
        requestId: randomUUID(),
        baseRevision: 0,
        milestone: 0,
        title: '核对切换网络时的送达状态',
        text: '检查双设备交替重连会不会重复写入。',
      },
    })
    await enrollBrowser(page, host, { name: '协作验收', scopes: ['view', 'run', 'admin'] })
    const device = host.host.security.devices.list().find(row => row.name === '协作验收')!.id
    expect((await owner.confirmed('devices/' + device, { method: 'PATCH', body: { dataScope: 'all' } })).ok).toBe(true)
    await page.reload()
    await connected(page)
    safe = true
    await openSession(page, complete)
    const share = page.locator('.turn-footer [data-project-transfer]').last()
    await page.locator('.turn-footer').last().hover()
    await share.click()
    const dialog = page.getByRole('dialog').last()
    const edited = '仅同步结论，保留原请求号并核对回执。'
    await dialog.getByRole('textbox', { name: '核对摘录' }).fill(edited)
    await capture(page, 'v2-share')
    await button(dialog, '确认转入项目').click()
    await button(dialog, '在项目中查看').click()
    await dialog.getByText(edited, { exact: true }).first().waitFor()
    await page.keyboard.press('Escape')
    await openSession(page, complete)
    await page.locator('.turn-footer').last().hover()
    await page.locator('.turn-footer [data-project-transfer=done]').last().click()
    await dialog.getByText(edited, { exact: true }).first().waitFor()
    await page.keyboard.press('Escape')
    await page.locator('.pl-strip .pl-highlight').click()
    await button(dialog, '接受为项目待办').click()
    await button(dialog, '接受为项目待办').click()
    await button(dialog, '指定负责人').click()
    await dialog.getByRole('combobox').selectOption(agent.id)
    await button(dialog, '保存分工').click()
    await button(dialog, '发起只读核查').click()
    await button(dialog, '确认只读执行').waitFor()
    await capture(page, 'v2-check')
    await button(dialog, '确认只读执行').click()
    await button(dialog, '核对并完成').click()
    await button(dialog, '核对并完成').click()
    const record = () => owner.json<import('@latch-code/protocol').ProjectLedgerView>(path + 'ledger')
    await expect.poll(async () => (await record()).proposals[0]?.state).toBe('completed')
    expect((await record()).excerpts.map(n => n.text)).toEqual([edited])
    await dialog.waitFor({ state: 'hidden' })
    await owner.json(path + 'coordinator', { method: 'PUT', body: { requestId: randomUUID(), baseRevision: 0, agentId: agent.id } })
    await owner.json(path + 'coordinator', {
      method: 'PUT',
      body: { requestId: randomUUID(), baseRevision: 1, goal: '弱网重连后，每条消息只发送一次' },
    })
    await recordOfflineDecision(owner, id, agent, complete)
    await page.locator('.pl-primary').filter({ hasText: 'D-01' }).waitFor()
    await page.locator('.pl-overview .pj-proof').waitFor()
    const done = page.locator('.pj-stage[data-group=done]')
    await done.getByText('1', { exact: true }).waitFor()
    await page.locator('.pj-welcome').getByText('查看决定').waitFor()
    await capture(page, 'v2-overview')
    await done.click()
    await dialog.getByText('LT-1', { exact: true }).first().waitFor()
    await page.keyboard.press('Escape')
    await page.locator('.pj-welcome').getByText('查看决定').click()
    await dialog.locator('select').first().waitFor()
    await page.keyboard.press('Escape')
    await page.locator('.pl-primary').click()
    await dialog
      .locator('[data-proposal="' + proposal.id + '"]')
      .getByText('已完成')
      .waitFor()
    const records = dialog.getByRole('searchbox', { name: '搜索决定、待办或摘录' })
    await records.fill('d-01')
    await dialog.getByText(offlineChoice, { exact: true }).waitFor()
    expect(await dialog.locator('[data-proposal]').count()).toBe(0)
    await records.fill('LT-1')
    await dialog.locator('[data-proposal]').waitFor()
    await records.fill('')
    for (const width of [1440, 820, 390]) {
      await resize(page, { width, height: width === 390 ? 844 : 920 })
      for (const theme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: theme })
        await noHorizontalOverflow(page, dialog)
        await capture(page, 'v2-ledger-' + width + '-' + theme)
      }
    }
    await page.keyboard.press('Escape')
    await page.locator('.pl-primary').waitFor()
    await capture(page, 'v2-overview-390')
    await resize(page, { width: 1440, height: 920 })
    await page.emulateMedia({ colorScheme: 'light' })
    await page
      .locator('.pj-facets')
      .getByRole('button', { name: /^更多/u })
      .click()
    await page.getByRole('menuitemradio', { name: /^环境与治理/u }).click()
    await dialog.getByText('预算', { exact: false }).first().waitFor()
    await capture(page, 'v2-governance')
    expect(errors).toEqual([])
  } catch (e) {
    if (safe) await capture(page, 'v2-error')
    throw e
  } finally {
    release()
    await browser.close()
    await host.close()
  }
}, 90000)

it('reviews a project patch with an inline note', async () => {
  await mkdir(output, { recursive: true })
  const { host, owner, id, agent, release, complete, path } = await projectFixture()
  const browser = await chromium.launch(browserLaunchOptions())
  const page = await browser.newPage({ viewport: { width: 1440, height: 960 }, locale: 'zh-CN', reducedMotion: 'reduce' })
  page.setDefaultTimeout(8500)
  let safe = false
  try {
    await owner.json(path, { method: 'PUT', body: { requestId: randomUUID(), baseRevision: 0, agentId: agent.id } })
    const itemId = await recordOfflineDecision(owner, id, agent, complete)
    const proof = async () =>
      (await owner.json<import('@latch-code/protocol').ProjectProofAnswer>('work/items/' + itemId + '/proof?projectId=' + id)).proof
    await owner.json('tasks/' + complete + '/prompt', {
      method: 'POST',
      body: { requestId: randomUUID(), prompt: patchPrompt },
    })
    const source = () => owner.json<TaskDetail>('tasks/' + complete)
    await expect.poll(async () => (await source()).approvals[0]?.toolName, { timeout: 10000 }).toBe('write_file')
    const approval = (await source()).approvals[0]!
    await owner.json('approvals/' + approval.id, { method: 'POST', body: { decision: 'allow', requestId: randomUUID() } })
    await expect.poll(async () => (await source()).summary.status, { timeout: 10000 }).toBe('idle')
    await expect.poll(async () => (await proof())?.batch?.version, { timeout: 10000 }).toBe(1)
    const run = (await source()).summary.runId
    await enrollBrowser(page, host, { name: '批注验收', scopes: ['view', 'run'], dataScope: 'files' })
    safe = true
    await button(page, '打开项目 ' + name).click()
    await button(page.locator('.pl-overview'), '查看验收').click()
    const dialog = page.locator('.collab-dialog')
    await button(dialog, '查看改动并批注').click()
    const diff = dialog.locator('.pj-annotated-diff')
    const line = button(diff, '批注第 2 行')
    await line.click()
    const editor = diff.getByRole('textbox', { name: '批注第 2 行' })
    await editor.fill('核对回执')
    await button(diff, '保留批注').click()
    await button(diff, '编辑批注').click()
    expect(await editor.inputValue()).toBe('核对回执')
    const feedback = '回执状态未知时请保留草稿，等核对后再发送。'
    await editor.fill(feedback)
    await editor.press('Control+Enter')
    await diff.getByText(feedback, { exact: true }).waitFor()
    // A throwaway note on a different line must not survive removal or enter the receipt.
    await button(diff, '批注第 3 行').click()
    await diff.getByRole('textbox', { name: '批注第 3 行' }).fill('仅供核对')
    await button(diff, '保留批注').click()
    await button(diff.locator('.pj-annotation').filter({ hasText: '仅供核对' }), '移除批注').click()
    await expect.poll(() => diff.locator('.pj-annotation').count()).toBe(1)
    for (const width of [1440, 820, 390]) {
      await resize(page, { width, height: width === 390 ? 844 : 960 })
      for (const theme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: theme })
        await diff.scrollIntoViewIfNeeded()
        await noHorizontalOverflow(page, dialog)
        // A missing old/new number track silently wraps the code below its gutter into a few characters.
        const geometry = await diff
          .locator('.diff-line')
          .first()
          .evaluate(row => {
            const code = row.querySelector('.diff-text')!.getBoundingClientRect()
            const gutter = row.querySelector('.diff-gutter')!.getBoundingClientRect()
            return { width: code.width, beside: code.left >= gutter.right && code.top < gutter.bottom }
          })
        expect(geometry.beside).toBe(true)
        expect(geometry.width).toBeGreaterThan(width >= 768 ? 420 : 175)
        await capture(page, 'v3-patch-' + width + '-' + theme)
      }
    }
    await button(dialog, '退回修改').click()
    const reason = dialog.getByRole('textbox', { name: '退回意见' })
    const reviewed = '[reconnect.ts:L2] ' + feedback
    expect(await reason.inputValue()).toBe(reviewed)
    await capture(page, 'v3-patch-return')
    await button(dialog, '确认退回').click()
    await dialog.waitFor({ state: 'hidden' })
    await expect.poll(async () => (await proof())?.history.at(-1)?.reason).toBe(reviewed)
    expect(await proof()).toMatchObject({ version: 2, waitingFor: 'revision' })
    expect((await source()).summary.runId).toBe(run)
  } catch (error) {
    if (safe) await capture(page, 'v3-patch-failure')
    throw error
  } finally {
    release()
    await browser.close()
    await host.close()
  }
}, 60_000)

it('leads back with 后退 to the exact place of a project page from every place it opens', async () => {
  await mkdir(output, { recursive: true })
  const { host, owner, id, agent, path, release, complete } = await projectFixture()
  const browser = await chromium.launch(browserLaunchOptions())
  const page = await browser.newPage({
    viewport: { width: 1440, height: 640 },
    locale: 'zh-CN',
    reducedMotion: 'reduce',
    colorScheme: 'dark',
  })
  page.setDefaultTimeout(8_000)
  const errors: string[] = []
  page.on('pageerror', e => errors.push(e.name))
  let safe = false
  try {
    const title = '交付讨论室'
    await owner.json('agent-rooms', {
      method: 'POST',
      body: { requestId: randomUUID(), title, memberIds: [agent.id], workspaceId: id },
    })
    for (let n = 1; n <= 24; n++)
      await owner.json('work/items', { method: 'POST', body: { requestId: randomUUID(), title: '多端的文案 ' + n, projectId: id } })
    await owner.json(path, {
      method: 'PUT',
      body: { requestId: randomUUID(), baseRevision: 0, agentId: agent.id, dispatchMode: 'defaults' },
    })
    const talker = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: { requestId: randomUUID(), name: '回归同事', mode: 'agent', harnessId: 'standard', skills: [], instructions: '' },
    })
    const chat = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { requestId: randomUUID(), prompt: '先列出今天的事', mode: 'agent', customAgentId: talker.id },
    })
    await expect.poll(async () => (await owner.json<TaskDetail>('tasks/' + chat.sessionId)).summary.status).toBe('idle')
    await enrollBrowser(page, host, { name: '后退验收', scopes: ['view', 'run', 'admin'], dataScope: 'all' })
    await connected(page)
    safe = true

    const project = page.locator('.project-workspace')
    const panel = project.locator('.pj-panel')
    const list = panel.locator(':scope > .pj-list')
    const search = list.getByRole('searchbox')
    const fold = list.locator('[data-group="attention"] .pj-group-label')
    const opened = list.locator('[data-group="deliver"] .pj-card-main').filter({ hasText: finished }).first()
    const detail = project.locator('.pj-detail h3')
    const strip = page.locator('[data-project-return]:visible')
    const back = button(page.locator('.work-travel'), '后退')
    const forward = button(page.locator('.work-travel'), '前进')
    const nav = page.locator('.sidebar-body:visible')
    const main = page.locator('main.workspace')
    const agents = page.locator('.agents-page')
    const press = async (node: Locator) => {
      await node.focus()
      await page.keyboard.press('Enter')
    }
    const frame = agents.locator('.agent-chat-main')
    const talk = { ready: main.locator('.transcript-shell'), head: main.locator('.topbar'), body: main.locator('.transcript-shell') }
    const quickly = async (name: string, text?: string) => {
      const chat = page.locator('.quick-chat')
      await press(button(page, '同事快聊'))
      await button(chat.locator('.qc-peers'), name).click()
      if (text) await chat.getByRole('textbox').fill(text)
      await press(button(chat, '打开主对话'))
    }
    const listed = async (space: '项目与代码' | 'Agent 与聊天室', node: Locator) => {
      await showSidebarSpace(page, space)
      await press(node)
    }
    /** `keys`: where focus stands on arrival. The sidebar's own controls keep it. `tab`: the panel tab it is left from. */
    type Way = {
      ready: Locator
      head: Locator
      body: Locator
      open: () => Promise<void>
      listed: () => Promise<void>
      keys?: string
      tab?: string
      /** Opened from the other list, whose button puts that list's own place on the stage: 后退 passes it on the way. */
      past?: true
    }
    const chats = 'Agent 与聊天室'
    const schedules = {
      ready: agents.getByRole('heading', { name: '定时任务', exact: true }),
      head: agents.locator('.workbench-sessions-head'),
      body: agents.locator('.workbench-sessions-head + *'),
      listed: () => press(button(page.locator('.work-rail'), '定时任务')),
    }
    const quickChat = {
      ...talk,
      listed: () => listed(chats, nav.locator('.agent-roster [data-agent-id="' + talker.id + '"]').first()),
    }
    const openHome = async () => {
      await showSidebarSpace(page, chats)
      await nav
        .locator('.agent-roster [data-agent-id="' + agent.id + '"]')
        .first()
        .click({ button: 'right' })
      await press(page.getByRole('menuitem', { name: '主页', exact: true }))
    }
    const openTopics = async () => {
      await showSidebarSpace(page, chats)
      await press(button(nav, '全部对话'))
    }
    const ways: Record<string, Way> = {
      session: {
        ...talk,
        open: () => press(button(project, '打开原会话')),
        listed: () => openSession(page, complete),
        keys: '[data-project-return]',
      },
      room: {
        ready: page.getByRole('heading', { name: title }),
        head: page.locator('.agent-room-titlebar-inner'),
        body: agents.locator('.agent-room-body'),
        open: async () => {
          await press(page.locator('.pj-facets').getByRole('button', { name: /^聊天室/u }))
          await press(page.getByRole('menuitem', { name: title }))
        },
        listed: () => listed(chats, nav.getByRole('button', { name: new RegExp('^' + title, 'u') }).first()),
        keys: '.agents-page',
      },
      // The coordinator's private chat holds no message yet and is a page of 我的 Agent. The other one is a conversation.
      private: {
        ready: page.getByRole('textbox', { name: '给' + agent.name + '发消息', exact: true }),
        head: frame.locator(':scope > .topbar'),
        body: frame.locator(':scope > .topbar + *'),
        open: () => quickly(agent.name),
        listed: () => listed(chats, nav.locator('.agent-roster [data-agent-id="' + agent.id + '"]').first()),
        keys: '.agents-page',
      },
      conversation: { ...quickChat, open: () => quickly(talker.name) },
      draft: { ...quickChat, open: () => quickly(talker.name, '先看今天的回归结果') },
      agent: {
        ready: agents.locator('[data-agent-workbench]'),
        head: frame.locator(':scope > .topbar'),
        body: frame.locator('.agent-wb-scroll'),
        open: openHome,
        listed: openHome,
        keys: '.sidebar-body',
        past: true,
      },
      schedules: { ...schedules, open: schedules.listed, keys: '.work-rail' },
      routines: {
        ...schedules,
        open: async () => {
          await press(button(panel, '定时任务'))
          await press(button(panel, '所有定时任务'))
        },
        keys: '.agents-page',
        tab: '定时任务',
      },
      topics: {
        ready: agents.getByRole('heading', { name: '全部对话', exact: true }),
        head: agents.locator('.workbench-sessions-head'),
        body: agents.locator('.workbench-sessions-head + *'),
        open: openTopics,
        listed: openTopics,
        keys: '.sidebar-body',
        past: true,
      },
      create: {
        ready: agents.getByRole('heading', { name: '新建 Agent', exact: true }),
        head: agents.locator('.agents-create-head'),
        body: agents.locator('.agents-create-head + *'),
        open: () => listed(chats, button(nav, '新建 Agent')),
        listed: () => listed(chats, button(nav, '新建 Agent')),
        keys: '.sidebar-body',
        past: true,
      },
    }
    const starts = async ({ ready, head, body }: Way) => {
      await ready.waitFor()
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
      const at = (node: Locator) =>
        node.first().evaluate(element => {
          const { x, y, width } = element.getBoundingClientRect()
          return [x, y, width].map(Math.round)
        })
      return { head: await at(head), body: await at(body) }
    }
    /** The part of the window that has the focus. */
    const keys = () =>
      page.evaluate(() => {
        const node = document.activeElement
        if (!node || node === document.body) return 'body'
        const parts = [
          '[data-project-return]',
          '.work-travel',
          '.work-rail',
          '.sidebar-body',
          '.agents-page',
          'main.workspace',
          '.project-workspace',
        ]
        return parts.find(part => node.closest(part)) ?? node.tagName
      })

    const usual: Record<string, Awaited<ReturnType<typeof starts>>> = {}
    for (const [name, way] of Object.entries(ways)) {
      await way.listed()
      usual[name] = await starts(way)
    }

    const tasks = panel
      .locator('.pj-tabs')
      .first()
      .getByRole('button', { name: /^任务/u })
    let under = 0
    const arrange = async () => {
      await showSidebarSpace(page, '项目与代码')
      await button(page, '打开项目 ' + name).click()
      await tasks.click()
      await search.fill('的')
      const more = list.locator('[data-group="todo"]').getByRole('button', { name: '显示更多' })
      if (await more.isVisible()) await more.click()
      if ((await fold.getAttribute('aria-expanded')) === 'true') await fold.click()
      await opened.waitFor()
      await list.evaluate(node => {
        node.scrollTop = 72
      })
      under = await list.evaluate(node => node.scrollTop)
      await opened.click()
      await detail.filter({ hasText: finished }).waitFor()
    }
    const place = async (left?: string) => {
      if (left) return { tab: await button(panel, left).getAttribute('aria-pressed') }
      const task = await detail.filter({ hasText: finished }).isVisible()
      if (!task) return 'not the project page as it was left'
      const tab = await tasks.getAttribute('aria-pressed')
      await button(project, '返回任务').click()
      const found = {
        tab,
        filter: await search.inputValue(),
        open: await fold.getAttribute('aria-expanded'),
        moved: Math.abs((await list.evaluate(node => node.scrollTop)) - under) > 1,
      }
      await opened.click()
      await detail.filter({ hasText: finished }).waitFor()
      return found
    }
    const travel = async (control: Locator, arrived: Locator, past?: true) => {
      if (!(await control.isEnabled())) return false
      await press(control)
      if (past) {
        await settleShell(page)
        if ((await arrived.isVisible()) || !(await control.isEnabled())) return false
        await press(control)
      }
      return arrived.waitFor({ timeout: 3_000 }).then(
        () => true,
        () => false,
      )
    }

    const kept = { tab: 'true', filter: '的', open: 'false', moved: false }
    const seen: object[] = []
    const expected: object[] = []
    let rearrange = true
    for (const [name, way] of Object.entries(ways)) {
      if (rearrange) await arrange()
      rearrange = false
      await way.open()
      const at = await starts(way)
      const rows = await strip.count()
      const strayed = (part: 'head' | 'body') => at[part].map((value, axis) => value - usual[name]![part][axis]!)
      expect(under).toBeGreaterThan(0)
      const row = rows ? await strip.locator('..').evaluate(node => Math.round(node.getBoundingClientRect().height)) : 0
      const wanted = way.keys ?? 'main.workspace'
      await expect
        .poll(keys, { timeout: 1_000 })
        .toBe(wanted)
        .catch(() => {})
      const arrival = await keys()
      await capture(page, 'back-from-' + name)
      const returned = await travel(back, project, way.past)
      const after = await keys()
      const first = returned && (await place(way.tab))
      const led = returned && (await travel(forward, way.ready, way.past))
      const again = led && (await strip.count())
      seen.push({
        name,
        rows,
        head: strayed('head'),
        body: strayed('body'),
        arrival,
        returned,
        first,
        after,
        led,
        again,
        second: led && (await travel(back, project, way.past)) && (await place(way.tab)),
      })
      expected.push({
        name,
        rows: name === 'session' ? 1 : 0,
        head: [0, 0, 0],
        body: [0, name === 'session' ? row : 0, 0],
        arrival: way.keys ?? 'main.workspace',
        returned: true,
        first: way.tab ? { tab: 'true' } : kept,
        // An open task takes the focus as it does wherever it is opened from.
        after: way.tab ? '.work-travel' : '.project-workspace',
        led: true,
        again: 0,
        second: way.tab ? { tab: 'true' } : kept,
      })
      rearrange = !!way.tab || !(await project.isVisible())
    }
    await capture(page, 'back-place')
    expect(seen).toEqual(expected)
    // The other list's own place first, so that every stop below is one the person chose.
    await showSidebarSpace(page, chats)
    await project.waitFor({ state: 'hidden' })
    await ways.schedules!.listed()
    await ways.schedules!.ready.waitFor()
    for (const next of [ways.schedules!, ways.topics!]) {
      await ways.create!.listed()
      await ways.create!.ready.waitFor()
      await next.listed()
      await next.ready.waitFor()
    }
    await back.click()
    await ways.schedules!.ready.waitFor()
    await back.click()
    await ways.schedules!.ready.waitFor({ state: 'hidden' })
    expect(await ways.create!.ready.isVisible()).toBe(false)
    expect(await project.isVisible()).toBe(false)
    await back.click()
    await project.waitFor()
    expect(errors).toEqual([])
  } catch (error) {
    if (safe) await capture(page, 'back-failure').catch(() => {})
    throw error
  } finally {
    release()
    await browser.close()
    await host.close()
  }
}, 120_000)

it('draws a project page where it was left, at its normal place from elsewhere, and leads a phone back to it', async () => {
  await mkdir(output, { recursive: true })
  const { host, owner, id, agent, release, complete } = await projectFixture()
  const browser = await chromium.launch(browserLaunchOptions())
  const page = await browser.newPage({ viewport: { width: 1440, height: 640 }, locale: 'zh-CN', reducedMotion: 'reduce' })
  page.setDefaultTimeout(8_000)
  const errors: string[] = []
  page.on('pageerror', e => errors.push(e.name))
  let safe = false
  try {
    const title = '交付讨论室'
    const { room } = await owner.json<{ room: { room: { id: string } } }>('agent-rooms', {
      method: 'POST',
      body: { requestId: randomUUID(), title, memberIds: [agent.id], workspaceId: id },
    })
    const { message } = await owner.json<{ message: { id: string } }>('agent-rooms/' + room.room.id + '/messages', {
      method: 'POST',
      body: { requestId: randomUUID(), text: '先核对这次交付 @#' + complete },
    })
    const items: string[] = []
    for (let n = 1; n <= 24; n++)
      items.push(
        (
          await owner.json<{ item: { id: string } }>('work/items', {
            method: 'POST',
            body: { requestId: randomUUID(), title: '校对多端文案 ' + n, projectId: id },
          })
        ).item.id,
      )
    const quoted = await owner.json<{ item: { id: string; revision: number } }>('work/items', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        title: '补齐返回时的空历史回归',
        projectId: id,
        roomSource: { roomId: room.room.id, messageId: message.id },
      },
    })
    await enrollBrowser(page, host, { name: '返回位置验收', scopes: ['view', 'run', 'admin'], dataScope: 'all' })
    await connected(page)
    safe = true
    const project = page.locator('.project-workspace')
    const list = project.locator('.pj-panel > .pj-list')
    const facets = page.locator('.pj-facets')
    const strip = page.locator('[data-project-return]:visible')
    const toProject = '返回项目「' + name + '」'
    const travel = page.locator('.work-travel')
    const back = button(travel, '后退')
    const enter = () => button(page, '打开项目 ' + name).click()
    // Every frame from the press on, so a page first drawn elsewhere and moved afterwards is seen.
    const watch = () =>
      page.evaluate(() => {
        const tops: number[] = []
        const sample = () => {
          const box = document.querySelector('.pj-panel > .pj-list:not([hidden])')
          if (box) tops.push(box.scrollTop)
          if (tops.length < 20) requestAnimationFrame(sample)
        }
        requestAnimationFrame(sample)
        Object.assign(window, { listTops: tops })
      })
    const seen = async () => {
      await expect.poll(() => page.evaluate(() => (window as unknown as { listTops: number[] }).listTops.length)).toBe(20)
      return new Set(await page.evaluate(() => (window as unknown as { listTops: number[] }).listTops))
    }
    const openRoom = async () => {
      await facets.getByRole('button', { name: /^聊天室/u }).click()
      await page.getByRole('menuitem', { name: title }).click()
      await page.getByRole('heading', { name: title }).waitFor()
    }

    await enter()
    const todo = list.locator('[data-group="todo"]')
    await todo.getByRole('button', { name: '显示更多' }).click()
    const waitingGroup = list.locator('[data-group="attention"] .pj-group-label')
    await waitingGroup.click()
    await list.evaluate(node => {
      node.scrollTop = 420
    })

    // Its room, a session of the room, and back through both.
    await openRoom()
    await page.locator('.agent-room-session-title-btn').first().click()
    await page.locator('.app-shell:not([data-start]) .transcript-shell').waitFor()
    await page.getByRole('heading', { name: title }).waitFor({ state: 'hidden' })
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    expect(await strip.count()).toBe(0)
    await capture(page, 'return-room-session')
    await back.click()
    await page.getByRole('heading', { name: title }).waitFor()
    await watch()
    await back.click()
    expect(await seen()).toEqual(new Set([420]))
    expect(await waitingGroup.getAttribute('aria-expanded')).toBe('false')
    await capture(page, 'return-place')

    // The open task and its page, over history, and the list under it.
    await list.locator('[data-project-card="' + items[4] + '"]').scrollIntoViewIfNeeded()
    const done = list.locator('[data-group="deliver"] .pj-card-main').filter({ hasText: finished }).first()
    await done.scrollIntoViewIfNeeded()
    const under = await list.evaluate(node => node.scrollTop)
    await done.click()
    const surface = project.locator('.pj-detail .pj-tabs').last()
    await button(surface, '改动').click()
    await button(project, '打开原会话').click()
    await expect.poll(() => strip.allTextContents()).toEqual([toProject])
    await strip.click()
    await expect.poll(() => button(surface, '改动').getAttribute('aria-pressed')).toBe('true')
    await back.click()
    await page.locator('.app-shell:not([data-start]) .transcript-shell').waitFor()
    expect(await strip.count()).toBe(0)
    await button(travel, '前进').click()
    await expect.poll(() => button(surface, '改动').getAttribute('aria-pressed')).toBe('true')
    await watch()
    await button(project, '返回任务').click()
    expect(await seen()).toEqual(new Set([under]))

    // A filter stays with the visit. The sidebar opens the page at its normal place.
    await list.getByRole('searchbox').fill('文案 2')
    await expect.poll(() => list.locator('.pj-card').count()).toBe(7)
    await openRoom()
    await back.click()
    expect(await list.getByRole('searchbox').inputValue()).toBe('文案 2')
    expect(await list.locator('.pj-card').count()).toBe(7)
    await openRoom()
    await showSidebarSpace(page, '项目与代码')
    await openSession(page, complete)
    expect(await strip.count()).toBe(0)
    await enter()
    await list.waitFor()
    expect(await list.getByRole('searchbox').inputValue()).toBe('')
    expect(await list.evaluate(node => node.scrollTop)).toBe(0)

    // An original remark, and a task that is gone once the person is back.
    await list.locator('[data-project-card="' + quoted.item.id + '"] .pj-card-main').click()
    await button(project, '查看原发言').click()
    await page.getByRole('heading', { name: title }).waitFor()
    await back.click()
    await button(project, '查看原发言').click()
    await page.getByRole('heading', { name: title }).waitFor()
    const told = page.waitForResponse(
      async response => response.url().includes('/snapshot') && !(await response.text()).includes(quoted.item.id),
    )
    await owner.json('work/items/' + quoted.item.id, { method: 'DELETE', body: { baseRevision: quoted.item.revision } })
    await told
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    await back.click()
    await list.waitFor()
    expect(await project.locator('.pj-detail').count()).toBe(0)
    expect(await page.getByText('这项工作已移出本项目', { exact: false }).count()).toBe(0)

    // 看板 and 设置 cover a session without leaving it.
    await list.locator('.pj-card-main').filter({ hasText: finished }).first().click()
    await button(project, '打开原会话').click()
    await expect.poll(() => strip.allTextContents()).toEqual([toProject])
    await openSettings(page)
    await page.keyboard.press('Escape')
    await expect.poll(() => strip.allTextContents()).toEqual([toProject])
    await page
      .getByRole('button', { name: /^全局看板/u })
      .filter({ visible: true })
      .first()
      .click()
    await page.locator('.board-surface').waitFor()
    await switchView(page, 'chat')
    await expect.poll(() => strip.allTextContents()).toEqual([toProject])
    await strip.click()
    await project.locator('.pj-detail h3').filter({ hasText: finished }).waitFor()
    await button(project, '返回任务').click()

    // The work a private chat sent out leads back to the overview it was opened from.
    const chat = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { requestId: randomUUID(), prompt: '先列出今天的事', mode: 'agent', customAgentId: agent.id },
    })
    await expect.poll(async () => (await owner.json<TaskDetail>('tasks/' + chat.sessionId)).summary.status).toBe('idle')
    const sent = await owner.json<Handoff>('handoffs', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        sourceSessionId: chat.sessionId,
        target: { kind: 'new-session', projectId: id, mode: 'agent' },
        requirements: sentWork,
        decisions: [],
        materials: [],
        returnScope: 'summary',
      },
    })
    await showSidebarSpace(page, 'Agent 与聊天室')
    await button(page.locator('.sidebar-body:visible'), '总览').click()
    const running = page.locator('.agents-home [data-delegated-session="' + sent.targetSessionId + '"]')
    await running.click()
    await expect.poll(() => strip.allTextContents()).toEqual(['返回总览'])
    await strip.click()
    await focused(running)
    await showSidebarSpace(page, '项目与代码')
    await enter()
    await list.waitFor()

    // A sheet on a narrower window, and a phone's own back control.
    await resize(page, { width: 820, height: 1180 })
    await project.waitFor()
    const task = page.locator('.pj-card-main').filter({ hasText: finished }).first()
    const opened = page.locator('.pj-detail:visible')
    for (const width of [820, 390]) {
      await resize(page, { width, height: width === 390 ? 844 : 1180 })
      if (width === 820) await button(page, '显示侧边面板').click()
      else
        await page
          .locator('.pj-phone-tabs')
          .getByRole('button', { name: /^任务/u })
          .click()
      await task.click()
      await button(opened, '打开原会话').click()
      await page.locator('.app-shell:not([data-start]) .transcript-shell').waitFor()
      if (width === 820) {
        await expect.poll(() => strip.allTextContents()).toEqual([toProject])
        await capture(page, 'return-session-820')
        await strip.click()
      } else {
        expect(await strip.count()).toBe(0)
        await button(page, toProject).click()
      }
      await opened.getByText(finished, { exact: true }).first().waitFor()
      await capture(page, 'return-place-' + width)
      await button(opened, '返回任务').click()
      if (width === 820) await page.keyboard.press('Escape')
    }
    // From a room, the phone's back control leads to the same task and not to the Agent list.
    const again = await owner.json<{ item: { id: string; title: string } }>('work/items', {
      method: 'POST',
      body: {
        requestId: randomUUID(),
        title: '核对手机上的返回',
        projectId: id,
        roomSource: { roomId: room.room.id, messageId: message.id },
      },
    })
    await page.locator('.pj-card-main').filter({ hasText: again.item.title }).first().click()
    await button(opened, '查看原发言').click()
    await page.getByRole('heading', { name: title }).filter({ visible: true }).first().waitFor()
    expect(await strip.count()).toBe(0)
    await capture(page, 'return-room-390')
    await page.locator('.agents-page').getByRole('button', { name: '返回', exact: false }).filter({ visible: true }).first().click()
    await opened.getByText(again.item.title, { exact: true }).first().waitFor()
    expect(errors).toEqual([])
  } catch (error) {
    if (safe) await capture(page, 'return-failure').catch(() => {})
    throw error
  } finally {
    release()
    await browser.close()
    await host.close()
  }
}, 60_000)

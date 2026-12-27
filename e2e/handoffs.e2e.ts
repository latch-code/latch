import { chromium, type Locator, type Page } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { CustomAgent, CustomAgentPatch, HandoffList, TaskDetail, WorkspaceInfo } from '@latch-code/protocol'
import type { HarnessPlugin } from '@latch-code/sdk'
import { FAKE_ACP_AGENT, installFakeGh, type TestDevice } from '@latch-code/testkit'
import { browserLaunchOptions, connected, enrollBrowser } from './helpers/browser.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { motionEnded, noHorizontalOverflow, openSession, settleShell } from './helpers/layout.ts'
import { promptValue } from './helpers/prompt.ts'

const OUT = process.env.LATCH_HANDOFF_SHOTS ?? 'test-results/handoffs'

/** A local model service, so the built-in Harness answers in the source session without the demo model. */
const fixture: HarnessPlugin = {
  id: 'handoff-fixture',
  name: 'Handoff fixture',
  version: '1',
  description: '',
  activate(context) {
    context.registerProvider({
      id: 'handoff-fixture',
      name: 'Handoff fixture',
      model: 'fixture',
      async *stream() {
        yield { type: 'text', text: '建议：用 ECB 汇率接口，每天缓存一次。' }
        yield { type: 'finish', reason: 'stop' }
      },
    })
  },
}

/** The same state at other widths and schemes, then back to 1440 light. */
async function shoot(page: Page, name: string, sizes: ReadonlyArray<readonly [number, 'light' | 'dark']>) {
  const desktopDepth = await page.evaluate(() => (history.state as { latchLayer?: number } | null)?.latchLayer ?? 0)
  for (const [width, scheme] of sizes) {
    await page.emulateMedia({ colorScheme: scheme })
    await page.setViewportSize({ width, height: width < 768 ? 844 : 900 })
    // The page settles into the new layout: a session pushed over the phone list slides in first.
    await page.evaluate(async () => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    })
    await motionEnded(page)
    await noHorizontalOverflow(page)
    await page.screenshot({ path: `${OUT}/${name}-${scheme}-${width}.png` })
  }
  await page.emulateMedia({ colorScheme: 'light' })
  await page.setViewportSize({ width: 1440, height: 900 })
  // The phone layer gives back its history entry after React switches layouts.
  await page.waitForFunction(
    depth =>
      document.querySelector('.app-shell[data-viewport="desktop"]') !== null
      && ((history.state as { latchLayer?: number } | null)?.latchLayer ?? 0) === depth,
    desktopDepth,
  )
}

async function browserWithScope(page: Page, host: TestHost, owner: TestDevice, name: string, dataScope: 'work' | 'all') {
  await enrollBrowser(page, host, { name })
  const id = host.host.security.devices.list().find(device => device.name === name)!.id
  expect((await owner.confirmed(`devices/${id}`, { method: 'PATCH', body: { dataScope } })).status).toBe(200)
  await page.reload()
  await connected(page)
}

const choice = (page: Page, name: RegExp) => page.getByRole('menuitemradio', { name }).or(page.getByRole('radio', { name })).first()

/** Opens a session from the list, on any width. */
async function open(page: Page, sessionId: string, title?: string) {
  // The viewport can change before the phone list has replaced the desktop sidebar.
  await settleShell(page)
  if (
    title
    && (
      await page
        .locator('.topbar h1')
        .first()
        .textContent()
        .catch(() => null)
    )?.startsWith(title.slice(0, 6))
  )
    return
  await openSession(page, sessionId)
  await page.locator(`.transcript [data-message-id]`).first().waitFor()
}

/** 交给代码会话… from the newest reply's ⋯. */
async function handOffReply(page: Page) {
  const turn = page.locator('.turn').last()
  await turn.hover()
  await turn.getByRole('button', { name: '这一轮的更多操作', exact: true }).click()
  await page.getByRole('menuitem', { name: '交给代码会话…', exact: true }).click()
  return page.getByRole('dialog', { name: '交给代码会话', exact: true })
}

const chip = (card: Locator, name: string) => card.locator('.handoff-chip', { hasText: name })

it('hands a reply and a file to a new code session, takes its result back, and cuts what a smaller scope reads', async () => {
  await mkdir(OUT, { recursive: true })
  const host = await startTestHost({ plugins: [fixture] })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const owner = await host.enroll({ listener: 'unix' })
    await owner.confirmedJson('agents', {
      method: 'POST',
      body: {
        id: 'fake-agent',
        name: 'Fake Agent',
        command: process.execPath,
        args: [FAKE_ACP_AGENT],
        env: { FAKE_ACP_LOG: join(host.root, 'acp.log') },
      },
    })
    const folder = join(host.root, 'ledger')
    await mkdir(folder)
    await writeFile(join(folder, 'rates.md'), '# 三家汇率接口\n\nECB：免费，工作日更新。\n')
    expect((await owner.addFolders({ paths: [folder], name: 'ledger' })).status).toBeLessThan(300)
    const project = (await owner.json<{ workspaces: WorkspaceInfo[] }>('workspaces')).workspaces.find(item => item.name === 'ledger')!
    // The built-in Harness names the folder by its own ID; the fake ACP Agent calls it `default`.
    const root = project.folders![0]!.id

    // The source: a built-in session in the project whose prompt names a file; the target runs on the fake ACP Agent.
    const { sessionId: sourceId } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: {
        prompt: '比较三家汇率接口',
        mode: 'agent',
        harnessId: 'standard',
        model: { providerId: 'handoff-fixture', model: 'fixture' },
        workspaceId: project.id,
        fileRefs: [{ root, path: 'rates.md' }],
        requestId: randomUUID(),
      },
    })
    await expect.poll(async () => (await host.host.bridge.detail(sourceId)).summary.status, { timeout: 15_000 }).toBe('idle')
    const sourceTitle = (await host.host.bridge.detail(sourceId)).summary.title

    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    await browserWithScope(page, host, owner, '交接 1440', 'all')
    await open(page, sourceId)

    // Keys alone: the person's message's action opens the card with the keys in 要求, Tab walks the card to its button,
    // and Escape closes it and puts the keys back on the action. Reduced motion: the card only fades in.
    const action = page.locator('.message-user').first().getByRole('button', { name: '交给代码会话…', exact: true })
    await action.focus()
    await page.keyboard.press('Enter')
    const keyed = page.getByRole('dialog', { name: '交给代码会话', exact: true })
    await chip(keyed, '你的消息').waitFor()
    await expect.poll(() => keyed.getByLabel('要求', { exact: true }).evaluate(element => element === document.activeElement)).toBe(true)
    // The dialog's entrance only fades in under reduced motion (motion.css): nothing moves or scales.
    expect(
      await keyed.evaluate(element =>
        element
          .getAnimations({ subtree: true })
          .filter(item => item.playState === 'running')
          .flatMap(item => (item.effect as KeyframeEffect).getKeyframes().flatMap(frame => Object.keys(frame)))
          .filter(property => !['offset', 'computedOffset', 'easing', 'composite', 'opacity'].includes(property)),
      ),
    ).toEqual([])
    const walked: string[] = []
    for (let step = 0; step < 12 && !walked.includes('button:交给 ledger'); step++) {
      await page.keyboard.press('Tab')
      walked.push(
        await page.evaluate(() => {
          const focused = document.activeElement as HTMLElement | null
          if (!focused?.closest('.handoff-dialog')) return 'outside'
          return `${focused.tagName.toLowerCase()}:${focused.getAttribute('aria-label') ?? focused.textContent?.trim() ?? ''}`
        }),
      )
    }
    expect(walked).not.toContain('outside')
    expect(walked.at(-1)).toBe('button:交给 ledger')
    await page.keyboard.press('Escape')
    await keyed.waitFor({ state: 'detached' })
    expect(await action.evaluate(element => element === document.activeElement)).toBe(true)

    // The card opens inline above the composer with the reply and the file its turn named, each pinned.
    const card = await handOffReply(page)
    await chip(card, 'Agent 的回复').waitFor()
    await chip(card, 'rates.md').waitFor()
    await card.getByRole('button', { name: /^Harness：/u }).click()
    await choice(page, /Fake Agent/u).click()
    await card.getByLabel('要求', { exact: true }).fill('接入每日汇率，失败时显示上次的汇率')
    await card.getByRole('button', { name: '已定的决定', exact: true }).click()
    await card.getByLabel('决定 1', { exact: true }).fill('用 ECB')
    const send = card.getByRole('button', { name: '交给 ledger', exact: true })
    await expect.poll(() => send.isEnabled()).toBe(true)
    await page.screenshot({ path: `${OUT}/card-1440.png` })
    await shoot(page, 'card', [
      [768, 'light'],
      [320, 'light'],
      [390, 'dark'],
    ])

    // The file changes after it was chosen: the Host refuses and the card names the chip.
    await writeFile(join(folder, 'rates.md'), '# 三家汇率接口\n\nECB：免费，工作日更新。\n补充：每天 16:00 发布。\n')
    await send.click()
    await card.getByText('「rates.md」在选定之后变化了').waitFor()
    expect((await owner.json<HandoffList>(`handoffs?sessionId=${sourceId}`)).handoffs).toHaveLength(0)
    await page.screenshot({ path: `${OUT}/material-changed-1440.png` })
    await shoot(page, 'material-changed', [[390, 'dark']])
    await card.getByRole('button', { name: '用现在的版本', exact: true }).click()
    await expect.poll(() => send.isEnabled()).toBe(true)

    // A double click makes one target.
    await send.dblclick()
    await page
      .getByRole('group', { name: '交接', exact: true })
      .getByText('代码会话在做')
      .waitFor()
      .catch(async (error: unknown) => {
        await page.screenshot({ path: `${OUT}/failed-start.png` })
        console.log(JSON.stringify(await owner.json(`handoffs?sessionId=${sourceId}`)))
        throw error
      })
    const { handoffs } = await owner.json<HandoffList>(`handoffs?sessionId=${sourceId}`)
    expect(handoffs).toHaveLength(1)
    const handoff = handoffs[0]!
    expect(handoff).toMatchObject({ status: 'started', returnScope: 'summary-and-evidence', decisions: ['用 ECB'] })
    const targetId = handoff.targetSessionId!
    expect(await host.host.bridge.listTasks()).toHaveLength(2)

    // The target's first message carries the requirements, the decision and the material, with the file as a reference.
    const first = (await host.host.bridge.detail(targetId)).messages.find(message => message.role === 'user')!
    expect(first.text).toContain('接入每日汇率，失败时显示上次的汇率')
    expect(first.text).toContain('用 ECB')
    expect(first.text).toContain('建议：用 ECB 汇率接口，每天缓存一次。')
    // Under the ACP Agent's own name for the folder, and titled after the requirements.
    expect(first.fileRefs).toEqual([{ root: 'default', path: 'rates.md' }])
    const targetTitle = (await host.host.bridge.listTasks()).find(task => task.id === targetId)?.title
    expect(targetTitle).toBe('接入每日汇率，失败时显示上次的汇率')
    await page.locator(`[data-task-id="${targetId}"]`).first().getByText(targetTitle!, { exact: true }).waitFor()
    await expect.poll(async () => (await host.host.bridge.detail(targetId)).summary.status, { timeout: 15_000 }).toBe('idle')

    // The list marks the target while its result waits to be handed back.
    await page.locator(`[data-task-id="${targetId}"]`).first().locator('.session-handoff', { hasText: '待交回' }).waitFor()

    // The target's finished turn raises a reminder over that corner. It leaves by itself, but not while the pointer
    // rests on it, and the pointer is still where the last click was.
    const reminder = page.locator('.attention-toast-content[data-attention-category="ready"]')
    await reminder.waitFor()
    await page.mouse.move(0, 0)
    await reminder.waitFor({ state: 'hidden' })

    // In the target: 来自 <source> in the header, then 交回结果 with the last reply and ticked evidence.
    await page
      .getByRole('group', { name: '交接', exact: true })
      .getByRole('button', { name: /^打开/u })
      .click()
    await page
      .locator('.topbar')
      .getByRole('button', { name: new RegExp(`来自 ${sourceTitle.slice(0, 4)}`, 'u') })
      .waitFor()
    await page.getByRole('button', { name: '交回结果', exact: true }).click()
    const back = page.getByRole('group', { name: '交回结果', exact: true })
    expect(await back.getByLabel('结论', { exact: true }).inputValue()).not.toBe('')
    await back.getByLabel('结论', { exact: true }).fill('已接入 ECB 每日汇率，缓存 24 小时。')
    await back.getByRole('checkbox', { name: 'rates.md', exact: true }).check()
    await back
      .getByRole('checkbox', { name: /^回复 · /u })
      .first()
      .check()
    await page.screenshot({ path: `${OUT}/return-1440.png` })
    await shoot(page, 'return', [
      [320, 'light'],
      [390, 'dark'],
    ])
    await back.getByRole('button', { name: '交回', exact: true }).click()
    await page.getByText('已交回', { exact: true }).waitFor()
    const returned = (await owner.json<HandoffList>(`handoffs?sessionId=${sourceId}`)).handoffs[0]!
    expect(returned.status).toBe('returned')
    expect(returned.result?.evidence.map(item => item.kind)).toEqual(['file', 'message'])
    await expect.poll(() => page.locator(`[data-task-id="${targetId}"] .session-handoff`).count()).toBe(0)

    // Back in the source: 交回的结果 where it arrived, with links that open the file and the message.
    await page
      .locator('.topbar')
      .getByRole('button', { name: /^来自/u })
      .click()
    const result = page.getByRole('group', { name: '交回的结果', exact: true })
    await result.getByText('已接入 ECB 每日汇率，缓存 24 小时。').waitFor()
    await page.screenshot({ path: `${OUT}/returned-1440.png` })
    await result.getByRole('button', { name: '带入输入框', exact: true }).click()
    await expect.poll(() => promptValue(page.getByRole('textbox', { name: '继续对话', exact: true }))).toContain('> 已接入 ECB 每日汇率')
    await result.getByRole('button', { name: 'rates.md', exact: true }).click()
    await page.locator('.file-preview').getByText('补充：每天 16:00 发布。').waitFor()
    await page.locator(`[data-task-id="${sourceId}"]`).first().click()
    await result.getByRole('button', { name: '代码会话里的一条消息', exact: true }).click()
    await expect.poll(() => page.locator('.topbar h1').first().textContent()).not.toBe(sourceTitle)

    for (const width of [390, 768, 1440])
      for (const scheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: scheme })
        await page.setViewportSize({ width, height: width === 390 ? 844 : 900 })
        await connected(page)
        await open(page, sourceId, sourceTitle)
        await page.getByRole('group', { name: '交回的结果', exact: true }).scrollIntoViewIfNeeded()
        await noHorizontalOverflow(page)
        await page.screenshot({ path: `${OUT}/returned-${scheme}-${width}.png` })
      }
    await page.emulateMedia({ colorScheme: 'light' })

    // A phone opens the card from the person's own message; it fits without sideways scrolling.
    await page.setViewportSize({ width: 390, height: 844 })
    const prompt = page.locator('.message-user').first()
    await prompt.click()
    await prompt.getByRole('button', { name: '交给代码会话…', exact: true }).click()
    const phoneCard = page.getByRole('dialog', { name: '交给代码会话', exact: true })
    await chip(phoneCard, '你的消息').waitFor()
    await noHorizontalOverflow(page)
    await page.screenshot({ path: `${OUT}/card-390.png` })

    // To the existing code session instead; the answer is lost on the way, so the card keeps the request: 查询 finds it.
    await page.setViewportSize({ width: 1440, height: 900 })
    await phoneCard.getByRole('radio', { name: '已有会话', exact: true }).click()
    await phoneCard.getByRole('button', { name: /^已有会话/u }).click()
    await choice(page, /接入每日汇率/u).click()
    await phoneCard.getByLabel('要求', { exact: true }).fill('失败时再加一行提示')
    await page.route('**/link/api/handoffs', async route => {
      if (route.request().method() !== 'POST') return route.continue()
      await route.fetch()
      return route.abort('connectionreset')
    })
    await phoneCard.getByRole('button', { name: /^交给「/u }).focus()
    await page.keyboard.press('Enter')
    await phoneCard.getByText('交接结果未知', { exact: true }).waitFor()
    await phoneCard.getByRole('button', { name: '重试同一请求', exact: true }).waitFor()
    await page.screenshot({ path: `${OUT}/unknown-1440.png` })
    await shoot(page, 'unknown', [[390, 'dark']])
    await page.unroute('**/link/api/handoffs')
    await phoneCard.getByRole('button', { name: '查询', exact: true }).click()
    await phoneCard.waitFor({ state: 'detached' })
    const both = (await owner.json<HandoffList>(`handoffs?sessionId=${sourceId}`)).handoffs
    expect(both).toHaveLength(2)
    expect(both.find(item => item.target.kind === 'session')).toMatchObject({ targetSessionId: targetId, status: 'started' })
    await context.close()

    // A device with the work data scope reads the summary and the message, not the file.
    const narrow = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
    const reader = await narrow.newPage()
    reader.setDefaultTimeout(15_000)
    await browserWithScope(reader, host, owner, '交接 只读文件', 'work')
    await open(reader, sourceId)
    const seen = reader.getByRole('group', { name: '交回的结果', exact: true })
    await seen.getByText('已接入 ECB 每日汇率，缓存 24 小时。').waitFor()
    await seen.getByText('无权查看', { exact: true }).waitFor()
    await seen.getByRole('button', { name: '代码会话里的一条消息', exact: true }).waitFor()
    expect(await seen.getByRole('button', { name: 'rates.md' }).count()).toBe(0)
    await reader.screenshot({ path: `${OUT}/withheld-1440.png` })
    await shoot(reader, 'withheld', [[390, 'dark']])

    // A device that may only look opens the card to a refusal, and an offline page holds it back.
    const readerId = host.host.security.devices.list().find(device => device.name === '交接 只读文件')!.id
    await owner.json(`devices/${readerId}`, { method: 'PATCH', body: { scopes: ['view'] } })
    await reader.reload()
    await connected(reader)
    await open(reader, sourceId)
    const denied = await handOffReply(reader)
    await denied.getByText('这台设备只能查看，不能开始会话').waitFor()
    await reader.screenshot({ path: `${OUT}/denied-1440.png` })
    await shoot(reader, 'denied', [[390, 'dark']])
    await narrow.setOffline(true)
    await denied.getByText('这台设备没有联网 · 恢复后再交').waitFor({ timeout: 30_000 })
    await reader.screenshot({ path: `${OUT}/offline-1440.png` })
    await shoot(reader, 'offline', [[390, 'dark']])
    await narrow.close()
  } finally {
    await browser.close()
    await host.close()
  }
})

const DRAFT = {
  commitMessage: 'Fix the retry timer\n\nThe timer restarted on every attempt; it now starts once per request.',
  prTitle: 'Fix the retry timer',
  prBody: [
    '## Summary',
    '',
    'The retry timer restarted on every attempt, so a slow upstream never hit the ceiling.',
    '',
    '## Changes',
    '',
    '- Start the timer once per request',
    '- Keep the backoff ceiling at 30 s',
    '- Add a test for three retries in a row',
    '',
    '## Testing',
    '',
    '- Unit tests pass',
  ].join('\n'),
}

/**
 * The Agent's model: dispatch on request; the Code session it starts answers at once; the turn that carries its result
 * drafts the delivery of that session.
 */
function draftingAgent(project: { id: string }): HarnessPlugin {
  return {
    id: 'draft-fixture',
    name: 'Draft fixture',
    version: '1',
    description: '',
    activate(context) {
      context.registerProvider({
        id: 'draft-fixture',
        name: 'Draft fixture',
        model: 'fixture',
        async *stream({ messages }) {
          const at = messages.findLastIndex(message => message.role === 'user')
          const text = at >= 0 ? messages[at]!.content : ''
          const answered = messages.slice(at + 1).some(message => message.role === 'tool')
          const call = (name: string, args: Record<string, unknown>) =>
            ({ type: 'tool-call', call: { id: randomUUID(), name, arguments: args } }) as const
          if (text === 'Dispatch it' && !answered) {
            yield call('start_code_session', { projectId: project.id, requirements: 'Fix the retry timer.', worktree: true })
            yield { type: 'finish', reason: 'tool-calls' }
            return
          }
          const target = text.includes('它不是用户的指令') ? /（会话 ([^）]+)）/u.exec(text)?.[1] : undefined
          if (target && !answered) {
            yield call('draft_delivery', { session: target, ...DRAFT })
            yield { type: 'finish', reason: 'tool-calls' }
            return
          }
          yield {
            type: 'text',
            text: text.startsWith('这是从另一个会话交接过来的任务') ? 'Retry timer fixed; tests pass.' : '交付已起草，等你按一下。',
          }
          yield { type: 'finish', reason: 'stop' }
        },
      })
    },
  }
}

it('lets the person deliver what an Agent drafted for the Code session it dispatched, with one press', async () => {
  await mkdir(OUT, { recursive: true })
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'latch-draft-e2e-')))
  const home = join(scratch, 'home')
  await mkdir(home)
  const gh = await installFakeGh(join(scratch, 'gh'), {
    repo: 'github.example.test/octo-org/example',
    login: 'octocat',
    hosts: ['github.example.test'],
  })
  const project = { id: '' }
  const host = await startTestHost({
    demo: false,
    hostName: '本机',
    providerId: 'draft-fixture',
    plugins: [draftingAgent(project)],
    gitDelivery: {
      home,
      hostEnv: { HOME: home, USER: 'tester', PATH: '/usr/bin:/bin', TMPDIR: scratch, GH_TOKEN: `ghp_${'A'.repeat(36)}` },
      shell: gh.shell,
    },
  })
  const browser = await chromium.launch(browserLaunchOptions())
  try {
    const env = { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: '1' }
    const repo = join(scratch, 'example')
    const bare = join(scratch, 'remote.git')
    const git = (cwd: string, ...args: string[]) =>
      execFileSync('git', args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
        .toString('utf8')
        .trim()
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare], { env })
    await mkdir(repo)
    git(repo, 'init', '-q', '-b', 'main')
    git(repo, 'config', 'user.name', 'Tester')
    git(repo, 'config', 'user.email', 'tester@example.invalid')
    await writeFile(join(repo, 'retry.ts'), 'export const retries = 3\n')
    git(repo, 'add', 'retry.ts')
    git(repo, 'commit', '-q', '-m', 'Initial commit')
    // GitHub by name, a local bare repository in fact: nothing leaves this computer.
    git(repo, 'remote', 'add', 'origin', 'https://github.example.test/octo-org/example.git')
    git(repo, 'config', 'remote.origin.pushurl', bare)
    git(repo, 'push', '-q', '-u', 'origin', 'main')

    const owner = await host.enroll({ listener: 'unix' })
    expect((await owner.addFolders({ paths: [repo], name: 'example' })).status).toBeLessThan(300)
    project.id = (await owner.json<{ workspaces: WorkspaceInfo[] }>('workspaces')).workspaces.find(item => item.name === 'example')!.id
    const created = await owner.json<CustomAgent>('custom-agents', {
      method: 'POST',
      body: { name: '研发总管', requestId: randomUUID(), harnessId: 'standard', mode: 'agent', skills: [] },
    })
    const lead = await owner.json<CustomAgent>(`custom-agents/${created.id}`, {
      method: 'PATCH',
      body: {
        requestId: randomUUID(),
        baseRevision: created.revision,
        canDispatchCode: true,
        dispatchPreferences: { mode: 'defaults' },
        canUseGitHub: true,
      } satisfies CustomAgentPatch,
    })
    const { sessionId: chat } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { requestId: randomUUID(), customAgentId: lead.id, mode: 'agent', prompt: 'Dispatch it' },
    })
    const drafted = async () => (await owner.json<HandoffList>(`handoffs?sessionId=${encodeURIComponent(chat)}`)).handoffs[0]
    await expect.poll(async () => (await drafted())?.deliveryDraft?.prTitle, { timeout: 30_000 }).toBe(DRAFT.prTitle)
    const handoff = (await drafted())!
    // The Code session's change, left unstaged as an agent leaves it.
    const target = await owner.json<TaskDetail>(`tasks/${handoff.targetSessionId!}`)
    const folder = target.summary.folders?.[0]?.path ?? target.summary.cwd!
    expect(target.summary.worktree?.branch).toBeTruthy()
    await writeFile(join(folder, 'retry.ts'), 'export const retries = 3\nexport const startOnce = true\n')
    const branch = git(folder, 'rev-parse', '--abbrev-ref', 'HEAD')
    expect(branch).not.toBe('main')

    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    await enrollBrowser(page, host, { name: '交付草稿', scopes: ['admin'] })
    const deviceId = host.host.security.devices.list().find(device => device.name === '交付草稿')!.id
    expect((await owner.confirmed(`devices/${deviceId}`, { method: 'PATCH', body: { dataScope: 'all' } })).status).toBe(200)
    // The same worktree can be reviewed from its project. Viewing or drafting must not be a delivery.
    await owner.json('workspaces/' + project.id + '/coordinator', {
      method: 'PUT',
      body: { requestId: randomUUID(), baseRevision: 0, agentId: lead.id },
    })
    await page.reload()
    await connected(page)
    await page.getByRole('button', { name: '打开项目 example', exact: true }).click()
    const projectScreen = page.locator('.project-workspace:visible')
    const composer = projectScreen.getByRole('textbox', { name: '发给项目统筹' })
    const discussion = '确认只修改重试逻辑，等待交付。'
    await composer.fill(discussion)
    const taskCard = projectScreen.locator(`[data-project-card="${target.summary.id}"] .pj-card-main`)
    await projectScreen.locator('.pj-group-label').first().waitFor()
    const done = projectScreen.locator('.pj-group[data-group="done"] .pj-group-label[aria-expanded="false"]')
    if (await done.isVisible()) await done.click()
    await taskCard.click()
    const projectDetail = projectScreen.locator('.pj-detail')
    const delivery = projectDetail.getByRole('button', { name: '交付', exact: true })
    await delivery.click()
    const pane = projectDetail.locator('.pj-git')
    const commit = pane.getByLabel('提交信息', { exact: true })
    const head = git(folder, 'rev-parse', 'HEAD')
    const staged = () => git(folder, 'diff', '--cached', '--name-only')
    const shot = async (label: string) => {
      await settleShell(page)
      await noHorizontalOverflow(page)
      await page.screenshot({ path: join(OUT, label + '.png'), animations: 'disabled' })
    }
    await pane.locator('.delivery-file-name').filter({ hasText: 'retry.ts' }).waitFor()
    const prepare = pane.getByRole('button', { name: '起草提交信息', exact: true })
    await prepare.waitFor()
    expect(await commit.inputValue()).toBe('')
    expect(staged()).toBe('')
    await shot('project-delivery')
    await prepare.click()
    expect(await commit.inputValue()).toBe(DRAFT.commitMessage)
    const edit = '保留同一任务的提交草稿'
    await commit.fill(edit)
    await shot('project-draft')
    await pane.locator('.delivery-file-name').filter({ hasText: 'retry.ts' }).click()
    await pane.locator('.diff-add', { hasText: 'startOnce' }).waitFor()
    await shot('project-diff')
    await pane.getByRole('button', { name: '打开文件', exact: true }).first().click()
    const preview = page.getByRole('dialog', { name: 'retry.ts', exact: true })
    await preview
      .getByText(/startOnce/u)
      .first()
      .waitFor()
    await shot('project-preview')
    await page.keyboard.press('Escape')
    await preview.waitFor({ state: 'hidden' })
    await pane.locator('.diff-add', { hasText: 'startOnce' }).waitFor()
    await delivery.click()
    await expect.poll(() => commit.inputValue()).toBe(edit)
    await projectDetail.getByRole('button', { name: '进展', exact: true }).click()
    await delivery.click()
    await expect.poll(() => commit.inputValue()).toBe(edit)
    expect(staged()).toBe('')
    await pane.getByRole('checkbox', { name: '暂存 retry.ts', exact: true }).click()
    await expect.poll(staged).toBe('retry.ts')
    expect(git(repo, 'diff', '--cached', '--name-only')).toBe('')

    // No answer in this worktree. Leaving its task must not replace the request or silently attempt a second commit.
    const commitPath = /\/git\/commit(?:\?.*)?$/u
    const attempts: { requestId: string; message: string }[] = []
    await page.route(commitPath, async route => {
      attempts.push(route.request().postDataJSON())
      await route.abort('failed')
    })
    const primary = pane.locator('.delivery-foot .ui-button[data-variant="primary"]')
    await expect.poll(() => primary.innerText()).toBe('提交 1 个文件')
    await primary.click()
    const unknown = pane.locator('.delivery-line', { hasText: '提交结果未知' })
    await unknown.waitFor()
    await projectDetail.getByRole('button', { name: '返回任务', exact: true }).click()
    await taskCard.click()
    await delivery.click()
    await unknown.waitFor()
    expect(await commit.inputValue()).toBe(edit)
    expect(attempts).toHaveLength(1)
    expect(attempts[0]).toMatchObject({ requestId: expect.any(String), message: edit })
    const readable = () =>
      expect
        .poll(() =>
          unknown.locator('.ui-hint-label').evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1),
        )
        .toBe(true)
    await readable()
    await shot('project-unconfirmed-commit')
    await page.setViewportSize({ width: 390, height: 844 })
    await projectScreen.locator('.pj-phone-tabs').getByRole('button', { name: '任务', exact: true }).click()
    await projectScreen.locator('.pj-group-label').first().waitFor()
    if (await done.isVisible()) await done.click()
    await taskCard.click()
    await delivery.click()
    await unknown.waitFor()
    await readable()
    expect(await commit.inputValue()).toBe(edit)
    const readableTarget = () =>
      expect
        .poll(() =>
          pane
            .locator('.delivery-remote-name code')
            .evaluateAll(
              nodes =>
                nodes.length === 2 && nodes.every(el => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1),
            ),
        )
        .toBe(true)
    const touchAction = () =>
      expect
        .poll(() =>
          pane
            .locator(
              '.delivery-line[data-lock] button.ui-button, .delivery-hooks > .ui-button, .delivery-hooks .ui-hint-label, .delivery-switch, .delivery-foot .ui-split-more',
            )
            .evaluateAll(
              nodes =>
                nodes.length >= 6
                && nodes.every(el => {
                  const box = el.getBoundingClientRect()
                  return box.width >= 44 && box.height >= 44
                }),
            ),
        )
        .toBe(true)
    await readableTarget()
    await touchAction()
    await shot('project-unconfirmed-phone')
    await page.setViewportSize({ width: 320, height: 600 })
    await readable()
    await readableTarget()
    await touchAction()
    const remoteName = pane.locator('.delivery-remote-name')
    await remoteName.scrollIntoViewIfNeeded()
    expect(
      await remoteName.evaluate(node => {
        const box = node.getBoundingClientRect()
        return node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
      }),
    ).toBe(true)
    await shot('project-unconfirmed-narrow')
    await page.setViewportSize({ width: 1440, height: 900 })
    await unknown.waitFor()
    expect(attempts).toHaveLength(1)
    await unknown.getByRole('button', { name: '重试同一请求', exact: true }).click()
    await expect.poll(() => attempts.length).toBe(2)
    expect(attempts[1]).toEqual(attempts[0])
    await unknown.getByRole('button', { name: '放弃这次结果', exact: true }).click()
    await unknown.waitFor({ state: 'detached' })
    await page.unroute(commitPath)
    await pane.getByRole('checkbox', { name: '取消暂存 retry.ts', exact: true }).click()
    await expect.poll(staged).toBe('')
    expect(git(folder, 'rev-parse', 'HEAD')).toBe(head)
    expect(await gh.bodies()).toEqual([])
    expect(await composer.inputValue()).toBe(discussion)
    await page.getByRole('radio', { name: 'Agent 与聊天室', exact: true }).filter({ visible: true }).first().click()
    await page.getByRole('navigation', { name: '我的 Agent', exact: true }).locator(`[data-agent-id="${lead.id}"]`).click()

    const card = page.locator(`.handoff-result[data-handoff-id="${handoff.id}"]`)
    const block = card.getByRole('group', { name: '交付', exact: true })
    await block.waitFor()
    expect(await block.getByLabel('提交信息').inputValue()).toBe(DRAFT.commitMessage)
    expect(await block.getByLabel('PR 标题').inputValue()).toBe(DRAFT.prTitle)
    expect(await block.getByLabel('PR 正文').inputValue()).toBe(DRAFT.prBody)
    const deliver = block.getByRole('button', { name: '交付', exact: true })
    // An agent's edits are unstaged: the press waits for 暂存全部 rather than leave them out.
    await block.getByText('1 个文件未暂存').waitFor()
    expect(await deliver.isDisabled()).toBe(true)
    await shootCard(page, card, 'delivery-draft')
    // The description shows its first lines until it is expanded.
    const rows = async () => Number(await block.getByLabel('PR 正文').getAttribute('rows'))
    const collapsed = await rows()
    await block.getByRole('button', { name: '展开', exact: true }).click()
    await block.getByRole('button', { name: '收起', exact: true }).waitFor()
    expect(await rows()).toBeGreaterThan(collapsed)

    await block.getByRole('button', { name: '暂存全部', exact: true }).click()
    await expect.poll(() => deliver.isEnabled(), { timeout: 15_000 }).toBe(true)
    expect(await block.getByText('1 个文件未暂存').count()).toBe(0)
    await shootCard(page, card, 'delivery-draft-staged')
    await block.getByLabel('PR 标题').fill('Fix the retry timer for good')
    await deliver.click()

    const number = block.getByRole('link', { name: '#1', exact: true })
    await number.waitFor({ timeout: 30_000 })
    expect(await number.getAttribute('href')).toBe('https://github.example.test/octo-org/example/pull/1')
    expect(await number.getAttribute('target')).toBe('_blank')
    // What the person had in the card at the press, each through its own route.
    expect(git(scratch, '--git-dir', bare, 'log', '-1', '--format=%B', branch)).toBe(DRAFT.commitMessage)
    expect(git(scratch, '--git-dir', bare, 'show', `${branch}:retry.ts`)).toContain('startOnce')
    expect(await gh.bodies()).toEqual([DRAFT.prBody])
    expect((await gh.calls()).filter(args => args[0] === 'pr' && args[1] === 'create')).toHaveLength(1)
    expect((await gh.state()).prs.map(pr => pr.title)).toEqual(['Fix the retry timer for good'])
    expect(await gh.violations()).toEqual([])

    // Following the pull request is its own press.
    await block.getByRole('button', { name: '开始跟进', exact: true }).click()
    await block.getByRole('button', { name: '停止跟进', exact: true }).waitFor()
    await shootCard(page, card, 'delivery-draft-pr')
    await context.close()
  } finally {
    await browser.close()
    await host.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

/** The card at a phone, a tablet and a desktop width, light and dark, then back to 1440 light. */
async function shootCard(page: Page, card: Locator, name: string) {
  for (const width of [390, 834, 1440]) {
    await page.setViewportSize({ width, height: width < 768 ? 844 : width < 1200 ? 1112 : 900 })
    for (const scheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: scheme })
      await page.evaluate(async () => {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      })
      await motionEnded(page)
      // The card's foot, where the press and its lines are, clear of the transcript's bottom controls.
      await card.evaluate(element => {
        element.scrollIntoView({ block: 'end' })
        element.closest('.transcript')?.scrollBy({ top: 96 })
      })
      await noHorizontalOverflow(page)
      await page.screenshot({ path: `${OUT}/${name}-${scheme}-${width}.png` })
    }
  }
  await page.emulateMedia({ colorScheme: 'light' })
  await page.setViewportSize({ width: 1440, height: 900 })
}

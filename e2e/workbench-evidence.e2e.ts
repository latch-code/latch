import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import { chromium } from '@playwright/test'
import { expect, it } from 'vitest'
import type { Device, TaskDetail, WorkspaceInfo } from '@latch-code/protocol'
import type { HarnessPlugin } from '@latch-code/sdk'
import { installFakeGh } from '@latch-code/testkit'
import { browserLaunchOptions, connected, enrollBrowser } from './helpers/browser.ts'
import { startTestHost } from './helpers/host.ts'
import { noHorizontalOverflow, openPanelTab, openSession, reachable, settleShell } from './helpers/layout.ts'
import { switchView } from './helpers/workbench.ts'

const OUT = 'test-results/workbench-evidence'
const EDIT = '修正设置页的保存行为'
const ASK = '确认这次发布的方式'
const AFTER = 'export const keepKey = value => value === undefined ? "keep" : value\n'

it('shows real evidence on the board, decides there, and continues the original sessions without inventing delivery readiness', async () => {
  const plugin: HarnessPlugin = {
    id: 'workbench-evidence',
    name: '工作台证据夹具',
    version: '1',
    description: 'Local scripted provider only.',
    activate(context) {
      context.registerProvider({
        id: 'evidence-model',
        name: '本地验收模型',
        model: 'fixture',
        async *stream({ messages }) {
          const prompt = messages.findLast(message => message.role === 'user')?.content
          if (messages.at(-1)?.role !== 'tool' && (prompt === EDIT || prompt === ASK)) {
            yield {
              type: 'text',
              text: prompt === EDIT ? '空值应保留已有配置。需要修改保存条件。' : '发布说明已经准备好，先确认发布方式。',
            }
            yield {
              type: 'tool-call',
              call: {
                id: randomUUID(),
                name: prompt === EDIT ? 'write_file' : 'ask_user',
                arguments:
                  prompt === EDIT
                    ? { path: 'settings.ts', content: AFTER }
                    : {
                        prompt: '这次如何发布？',
                        questions: [
                          {
                            id: 'release',
                            label: '这次如何发布？',
                            options: [
                              { id: 'preview', label: '先做预览' },
                              { id: 'release', label: '直接发布' },
                            ],
                          },
                        ],
                      },
              },
            }
            yield { type: 'finish', reason: 'tool-calls' }
            return
          }
          yield {
            type: 'text',
            text:
              prompt === '整理发布说明'
                ? '参考 [使用说明](https://example.org/guide) · [设置页源码](https://github.com/acme/widgets/blob/main/settings.ts) · [历史改动](https://github.com/acme/other/pull/1)\n\n变更详见 [acme/widgets#1](https://github.com/acme/widgets/pull/1)。'
                : '已按你的选择继续，结果保留在这条会话。',
          }
          yield { type: 'finish', reason: 'stop' }
        },
      })
    },
  }
  const scratch = await mkdtemp(join(tmpdir(), 'latch-workbench-pr-'))
  const gh = await installFakeGh(join(scratch, 'gh'))
  const homeDir = join(scratch, 'home')
  await mkdir(homeDir)
  const host = await startTestHost({
    demo: false,
    plugins: [plugin],
    providerId: 'evidence-model',
    hostName: '验收电脑',
    gitDelivery: {
      home: homeDir,
      hostEnv: { HOME: homeDir, USER: 'fixture', PATH: '/usr/bin:/bin', TMPDIR: scratch },
      shell: gh.shell,
    },
  })
  const browser = await chromium.launch(browserLaunchOptions())
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'zh-CN', reducedMotion: 'reduce' })
  const page = await context.newPage()
  page.setDefaultTimeout(15_000)
  const sessions: string[] = []
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const folder = join(host.root, 'workbench-project')
    await mkdir(folder)
    await writeFile(join(folder, '.gitignore'), '/test-results/\n')
    await writeFile(join(folder, 'settings.ts'), 'export const keepKey = value => value || "clear"\n')
    const git = (...args: string[]) =>
      execFileSync(
        'git',
        [
          '-c',
          'core.hooksPath=/dev/null',
          '-c',
          'commit.gpgsign=false',
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=fixture@example.invalid',
          ...args,
        ],
        { cwd: folder, env: { ...process.env, HOME: homeDir, GIT_CONFIG_NOSYSTEM: '1' }, stdio: 'pipe' },
      )
    git('init', '--initial-branch=main')
    git('add', '.gitignore', 'settings.ts')
    git('commit', '-m', 'Initial fixture')
    const bare = join(scratch, 'remote.git')
    git('init', '--bare', '--initial-branch=main', bare)
    git('remote', 'add', 'origin', 'https://github.com/acme/widgets.git')
    git('config', 'remote.origin.pushurl', bare)
    git('push', '-u', 'origin', 'main')
    git('switch', '-c', 'fix/keep-settings')
    git('commit', '--allow-empty', '-m', 'Preserve settings')
    git('push', '-u', 'origin', 'fix/keep-settings')
    const added = await owner.addFolders({ name: '设置项目', paths: [folder] })
    const { workspace } = (await added.json()) as { workspace: WorkspaceInfo }
    for (const prompt of ['整理发布说明', EDIT, ASK]) {
      const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
        method: 'POST',
        body: { requestId: randomUUID(), prompt, workspaceId: workspace.id, model: { providerId: 'evidence-model', model: 'fixture' } },
      })
      sessions.push(sessionId)
      if (prompt === '整理发布说明') {
        await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status).toBe('idle')
        await gh.update(state => {
          state.headSha = git('rev-parse', 'HEAD').toString('utf8').trim()
        })
        await owner.json(`tasks/${sessionId}/git/pr`, {
          method: 'POST',
          body: { requestId: randomUUID(), title: '保留未填写的配置', body: '本地验收夹具。', base: 'main' },
        })
        await gh.update(state => {
          state.prs[0]!.statusCheckRollup = ['单元测试', '类型检查'].map(name => ({
            __typename: 'CheckRun',
            name,
            status: 'COMPLETED',
            conclusion: 'SUCCESS',
          }))
        })
        await writeFile(join(folder, 'release.md'), '# 发布说明\n\n保留未填写的密钥。\n')
      }
    }
    await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessions[1]}`)).approvals.length).toBe(1)
    await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessions[2]}`)).questions?.length).toBe(1)
    await enrollBrowser(page, host, { name: '工作台证据验收', scopes: ['admin'] })
    const { devices } = await owner.json<{ devices: Device[] }>('devices')
    const device = devices.find(device => device.name === '工作台证据验收')!
    await owner.confirmedJson(`devices/${device.id}`, { method: 'PATCH', body: { dataScope: 'all' } })
    await page.reload()
    await connected(page)
    await switchView(page, 'board')
    const board = page.locator('.work-board')
    const card = (id: string) => board.locator(`.work-board-card[data-work-session="${id}"]`)
    const column = (name: string) => board.getByRole('region', { name, exact: true })
    const released = card(sessions[0]!)
    const approval = card(sessions[1]!)
    const question = card(sessions[2]!)
    // The first plain request is decided on its card; the question is a card that leads to its session.
    await column('需要你').locator(`[data-work-session="${sessions[1]}"] .approval-panel`).waitFor()
    await question.getByText('1 个问题', { exact: true }).waitFor()
    expect(await question.locator('.question-card').count()).toBe(0)
    expect(await approval.textContent()).toContain('settings.ts')
    // The decision leads with the glyph of its kind, never a dot; the tool's ID waits behind the title's hover; and 收起
    // is one of 更多's choices, which leaves a small outlined 查看改动 in the folded card.
    expect(await approval.locator('.approval-dot').count()).toBe(0)
    expect(await approval.locator('.approval-title .approval-kind svg').count()).toBe(1)
    expect(await approval.locator('.workbench-tool-name').filter({ visible: true }).count()).toBe(0)
    await approval.locator('.approval-object').hover()
    await page.getByRole('tooltip').filter({ hasText: 'write_file' }).waitFor()
    await page.mouse.move(0, 0)
    await approval.getByRole('button', { name: '更多', exact: true }).click()
    await page.getByRole('menuitem', { name: '收起', exact: true }).click()
    const see = approval.locator('.ui-button.approval-see')
    expect(await see.innerText()).toBe('查看改动')
    await see.click()
    await expect.poll(() => see.count()).toBe(0)
    expect(await approval.locator('.diff-line').count()).toBeGreaterThan(0)
    // The pull request holds its session in 可交付 (a bound PR, from the Host), and its checks come from the read the
    // board makes for its top 可交付 cards.
    await column('可交付').locator(`[data-work-session="${sessions[0]}"]`).waitFor()
    await expect.poll(() => released.locator('.work-board-card-state').textContent(), { timeout: 10_000 }).toBe('PR #1 · 检查通过 2/2')
    await mkdir(OUT, { recursive: true })
    for (const theme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: theme })
      await settleShell(page)
      await page.evaluate(() => document.fonts.ready)
      await expect.poll(() => approval.getByRole('button', { name: '允许', exact: true }).isDisabled()).toBe(false)
      await noHorizontalOverflow(page)
      await page.screenshot({ path: `${OUT}/board--1440--${theme}.png`, animations: 'disabled' })
    }
    await page.emulateMedia({ colorScheme: 'light' })
    // Test screenshots are genuine watcher events but do not belong to the project's change list.
    const results = join(folder, 'test-results')
    await mkdir(results)
    await Promise.all(Array.from({ length: 105 }, (_, i) => writeFile(join(results, `screen-${i}.txt`), 'fixture')))
    await reachable(approval.getByRole('button', { name: '允许', exact: true }))
    await approval.getByRole('button', { name: '允许', exact: true }).click()
    await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessions[1]}`)).summary.status).toBe('idle')
    expect(await readFile(join(folder, 'settings.ts'), 'utf8')).toBe(AFTER)
    expect((await owner.json<TaskDetail>(`tasks/${sessions[2]}`)).questions).toHaveLength(1)
    expect(await host.host.bridge.listTasks()).toHaveLength(3)

    // In 对话, the session's 概要 reads the same evidence: the folder's two files and the PR's checks.
    await released.locator('.work-board-card-main').click()
    await expect.poll(() => page.locator('.app-shell').getAttribute('data-view')).toBe('chat')
    await page.locator('main.workspace:not([inert]) .transcript-content').waitFor()
    if ((await page.locator('.app-shell').getAttribute('data-inspector')) !== 'open') await page.keyboard.press('Alt+Shift+b')
    await openPanelTab(page, '概要')
    await expect.poll(() => page.locator('.session-overview').textContent(), { timeout: 10_000 }).toContain('2 个文件未提交')
    expect(await page.locator('.session-overview').textContent()).toContain('检查通过 2/2')
    // A message link can reuse this session's observed PR, never one with the same number in another repository.
    const answer = page.locator('main.workspace:not([inert]) .transcript-content .message-content')
    const link = answer.getByRole('link', { name: 'acme/widgets#1' })
    const preview = page.locator('.message-link-preview')
    await answer.getByRole('link', { name: '历史改动' }).hover()
    await preview.getByText('acme/other · PR #1').waitFor()
    expect(await preview.locator('.message-link-state').count()).toBe(0)
    await page.keyboard.press('Escape')
    await link.hover()
    await preview.getByText('保留未填写的配置').waitFor()
    expect(await preview.locator('.message-link-state').innerText()).toBe('开启')
    expect(await preview.innerText()).toContain('fix/keep-settings → main')
    expect(await preview.locator('.message-link-checks').innerText()).toBe('检查通过 2/2')
    expect(await preview.innerText()).toContain('上次同步')
    for (const theme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: theme })
      await noHorizontalOverflow(page, preview)
      await page.screenshot({ path: `${OUT}/link-preview--1440--${theme}.png`, animations: 'disabled' })
      const body = (await answer.filter({ hasText: 'acme/widgets#1' }).boundingBox())!
      const tip = (await preview.boundingBox())!
      await page.screenshot({
        path: `${OUT}/link-detail--${theme}.png`,
        clip: { x: body.x - 20, y: body.y - 12, width: body.width + 40, height: tip.y + tip.height - body.y + 56 },
        animations: 'disabled',
      })
    }
    await page.keyboard.press('Escape')
    await preview.waitFor({ state: 'detached' })
    await page.emulateMedia({ colorScheme: 'light' })
    // The changes link must use the Host's turn identity, not the user message's unrelated identity.
    await page.locator(`[data-task-id="${sessions[1]}"]`).first().click()
    if ((await page.locator('.app-shell').getAttribute('data-inspector')) !== 'open') await page.keyboard.press('Alt+Shift+b')
    await openPanelTab(page, '概要')
    await expect.poll(() => page.locator('.session-overview').textContent()).toContain('settings.ts')
    const detail = await owner.json<TaskDetail>(`tasks/${sessions[1]}`)
    const turnId = detail.messages.findLast(message => message.role === 'user')?.turnId
    expect(turnId).toBeTruthy()
    const changes = page.getByRole('region', { name: '这次改动', exact: true })
    await changes.getByText('1 个文件', { exact: true }).waitFor()
    expect(await changes.getByRole('button').allTextContents()).toEqual(['全部', 'settings.ts'])
    await page.emulateMedia({ colorScheme: 'dark' })
    await settleShell(page)
    await changes.screenshot({ path: `${OUT}/overview-changes--1440--dark.png`, animations: 'disabled' })
    const changesRequest = page.waitForRequest(request => request.url().includes('/changes') && request.url().includes(turnId!))
    await page.locator('.session-overview').getByRole('button', { name: 'settings.ts', exact: true }).click()
    await changesRequest
    for (const theme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: theme })
      await settleShell(page)
      await page.screenshot({ path: `${OUT}/session-evidence--1440--${theme}.png`, animations: 'disabled' })
    }
    await page.emulateMedia({ colorScheme: 'light' })

    // A new head without checks: the card says the checks belong to the old commit, from the next read.
    await switchView(page, 'board')
    await expect.poll(() => released.locator('.work-board-card-state').textContent(), { timeout: 10_000 }).toBe('PR #1 · 检查通过 2/2')
    git('commit', '--allow-empty', '-m', 'Prepare a new head without checks')
    await expect
      .poll(
        async () => {
          await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
          return released.locator('.work-board-card-state').textContent()
        },
        { timeout: 10_000 },
      )
      .toBe('PR #1 · 检查对应旧提交')
    // A revoked read is authoritative even before the device snapshot has caught up: the group stays, the facts go.
    let revokedReads = 0
    await page.route('**/link/api/workbench/delivery', route => {
      revokedReads++
      return route.fulfill({
        status: 403,
        contentType: 'application/json',
        body: JSON.stringify({ code: 'forbidden', message: '读取权限已撤回' }),
      })
    })
    await expect
      .poll(
        async () => {
          await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
          return revokedReads
        },
        { timeout: 10_000 },
      )
      .toBeGreaterThan(0)
    await expect.poll(() => released.locator('.work-board-card-state').textContent()).toBe('可交付')
    await column('可交付').locator(`[data-work-session="${sessions[0]}"]`).waitFor()
    expect(await gh.violations()).toEqual([])
  } finally {
    for (const id of sessions) await host.host.bridge.cancel(id).catch(() => {})
    await context.close()
    await browser.close()
    await host.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

it('renders colored links, state-tinted GitHub summaries, file line ranges, semantic alerts, color swatches and diff rows across breakpoints', async () => {
  const RICH_OUT = 'test-results/rich-rendering'
  const issueUrl = 'https://github.com/latch-code/latch/issues/92'
  const mergedPrUrl = 'https://github.com/latch-code/latch/pull/89'
  const localUrl = 'http://localhost:5173/link/'
  const assistantReply = [
    `已合并关联修复：${mergedPrUrl}（关联外部单号 \`#3597\` / \`#123456\`）。配置入口位于 \`settings.ts:1-2\`（详见 [settings.ts](settings.ts#L2-L3)），主色令牌为 \`#1d52c4\` 与 \`oklch(0.68 0.14 255)\`。`,
    '> [!NOTE]\n> 默认单色外观下仅正文链接与语义块着色，应用壳层保持克制。',
    '> [!WARNING]\n> 悬停卡片仅通过本机只读 `gh` 查询标题与变更统计，不请求外部图片。',
    '::browser-complete{title="Checked browser attachment access"}',
    '::code-comment{title="Keep directive surface quiet" body="Use neutral monochrome tokens for structured assistant markers." file="settings.ts" start=1 end=3 priority=2}',
    '相关入口见 :codex-file-citation[settings.ts]{path="settings.ts" line=1}，后续可 :codex-followup[核对视觉截图]{prompt="Check screenshots"}。',
    '```diff\n@@ -1,2 +1,2 @@\n-color: var(--accent-ink);\n+color: var(--content-link-ink);\n```',
  ].join('\n\n')
  const plugin: HarnessPlugin = {
    id: 'rich-rendering-fixture',
    name: '富文本验收夹具',
    version: '1',
    description: 'Local scripted rich rendering reply.',
    activate(context) {
      context.registerProvider({
        id: 'rich-model',
        name: '本地富文本模型',
        model: 'fixture',
        async *stream() {
          yield { type: 'text', text: assistantReply }
          yield { type: 'finish', reason: 'stop' }
        },
      })
    },
  }
  const scratch = await mkdtemp(join(tmpdir(), 'latch-rich-render-'))
  const nowIso = new Date(Date.now() - 22 * 3600_000).toISOString()
  const gh = await installFakeGh(join(scratch, 'gh'), {
    repo: 'github.com/latch-code/latch',
    prs: [
      {
        number: 89,
        url: mergedPrUrl,
        title: 'fix(web): draw a running session once when its listing answers slowly',
        state: 'MERGED',
        isDraft: false,
        reviewDecision: 'APPROVED',
        headRefName: 'fix/running-session',
        baseRefName: 'main',
        headRefOid: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2',
        isCrossRepository: false,
        statusCheckRollup: [],
        reviews: [],
        comments: [],
        lineComments: [],
        author: { login: 'Nirvana-Jie' },
        additions: 35,
        deletions: 19,
        changedFiles: 5,
        mergedAt: nowIso,
        updatedAt: nowIso,
      },
    ],
    issues: [
      {
        number: 92,
        title: '支持消息富文本与状态链接渲染',
        state: 'OPEN',
        author: { login: 'Nirvana-Jie' },
        updatedAt: nowIso,
      },
    ],
  })
  const homeDir = join(scratch, 'home')
  await mkdir(homeDir)
  const makeAvatarPng = () => {
    const size = 32
    const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const chunk = (type: string, data: Buffer) => {
      const len = Buffer.alloc(4)
      len.writeUInt32BE(data.length, 0)
      const kind = Buffer.from(type, 'ascii')
      const crc = Buffer.alloc(4)
      crc.writeUInt32BE(crc32(Buffer.concat([kind, data])) >>> 0, 0)
      return Buffer.concat([len, kind, data, crc])
    }
    const ihdr = Buffer.alloc(13)
    ihdr.writeUInt32BE(size, 0)
    ihdr.writeUInt32BE(size, 4)
    ihdr[8] = 8
    ihdr[9] = 2
    const stride = 1 + size * 3
    const raw = Buffer.alloc(stride * size)
    for (let y = 0; y < size; y++) {
      raw[y * stride] = 0
      for (let x = 0; x < size; x++) {
        const at = y * stride + 1 + x * 3
        const dx = x - 16
        const dy = y - 14
        const head = dx * dx + dy * dy <= 49
        const body = dx * dx + (y - 29) * (y - 29) <= 121
        const [r, g, b] = head ? [242, 214, 184] : body ? [88, 128, 96] : [238, 241, 232]
        raw[at] = r
        raw[at + 1] = g
        raw[at + 2] = b
      }
    }
    return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
  }
  const avatarPng = makeAvatarPng()
  const avatarFetchUrls: string[] = []
  const host = await startTestHost({
    demo: false,
    plugins: [plugin],
    providerId: 'rich-model',
    hostName: '富文本验收电脑',
    githubCli: {
      hostEnv: { HOME: homeDir, USER: 'fixture', PATH: '/usr/bin:/bin', TMPDIR: scratch },
      shell: gh.shell,
    },
    githubAvatarFetch: async url => {
      avatarFetchUrls.push(url)
      return new Response(new Uint8Array(avatarPng), { status: 200, headers: { 'content-type': 'image/png' } })
    },
  })
  const browser = await chromium.launch(browserLaunchOptions())
  let sessionId = ''
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const folder = join(host.root, 'rich-project')
    await mkdir(folder)
    await writeFile(
      join(folder, 'settings.ts'),
      [
        'export const linkToken = "--content-link-ink"',
        'export const accentToken = "--accent-ink"',
        'export const keepRestrained = true',
        '',
      ].join('\n'),
    )
    const added = await owner.addFolders({ name: '富文本项目', paths: [folder] })
    const { workspace } = (await added.json()) as { workspace: WorkspaceInfo }
    const prompt = `请对照 ${issueUrl}（外部单号 \`#8070\`）和本地预览 ${localUrl} 检查 \`#6b9bfa\` 的富文本渲染。`
    const created = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { requestId: randomUUID(), prompt, workspaceId: workspace.id, model: { providerId: 'rich-model', model: 'fixture' } },
    })
    sessionId = created.sessionId
    await expect.poll(async () => (await owner.json<TaskDetail>(`tasks/${sessionId}`)).summary.status).toBe('idle')
    await mkdir(RICH_OUT, { recursive: true })

    for (const [width, height] of [
      [320, 844],
      [390, 844],
      [768, 1024],
      [1440, 900],
    ] as const) {
      const touch = width < 1000
      const context = await browser.newContext({
        viewport: { width, height },
        isMobile: touch,
        hasTouch: touch,
        locale: 'zh-CN',
        reducedMotion: 'reduce',
      })
      const page = await context.newPage()
      page.setDefaultTimeout(15_000)
      try {
        const external: string[] = []
        await context.route(/^https?:\/\/(?!(?:[^/?#]+\.)?localhost:|127\.0\.0\.1:)/iu, route => {
          external.push(new URL(route.request().url()).host)
          return route.abort()
        })
        const deviceName = `富文本视口-${width}`
        await enrollBrowser(page, host, { name: deviceName, scopes: ['admin'] })
        const { devices } = await owner.json<{ devices: Device[] }>('devices')
        const device = devices.find(item => item.name === deviceName)!
        await owner.confirmedJson(`devices/${device.id}`, { method: 'PATCH', body: { dataScope: 'all' } })
        await page.reload()
        await connected(page)
        await openSession(page, sessionId)
        const bubble = page.locator('.user-bubble-text')
        const reply = page.locator('main.workspace:not([inert]) .transcript-content .message-content')
        await reply.waitFor()

        const issueLink = bubble.getByRole('link', { name: issueUrl, exact: true })
        await expect
          .poll(() => issueLink.locator('.message-link-compact').innerText(), { timeout: 10_000 })
          .toContain('latch-code/latch#92 · 支持消息富文本与状态链接渲染')
        expect(await issueLink.locator('.prompt-chip-token').textContent()).toBe(issueUrl)
        expect(await issueLink.locator('.message-link-icon').getAttribute('data-tone')).toBe('open')
        expect(await bubble.locator('a[data-local-link] .message-link-compact').innerText()).toBe('localhost:5173/link')
        expect(await bubble.locator('.message-color-swatch').count()).toBe(1)

        const prLink = reply.getByRole('link', { name: mergedPrUrl, exact: true })
        await expect
          .poll(() => prLink.locator('.message-link-compact').innerText(), { timeout: 10_000 })
          .toContain('latch-code/latch#89 · fix(web): draw a running session once')
        expect(await prLink.locator('.message-link-icon').getAttribute('data-tone')).toBe('merged')
        expect(await reply.locator('.message-alert[data-alert="note"]').count()).toBe(1)
        expect(await reply.locator('.message-alert[data-alert="warning"]').count()).toBe(1)
        expect(await reply.locator('.message-directive[data-directive="browser-complete"]').count()).toBe(1)
        expect(await reply.locator('.message-directive[data-directive="browser-complete"]').innerText()).toContain(
          'Checked browser attachment access',
        )
        expect(await reply.locator('.message-directive[data-directive="code-comment"]').count()).toBe(1)
        expect(await reply.locator('.message-directive-priority').innerText()).toBe('P2')
        expect(await reply.innerText()).not.toContain('::browser-complete')
        expect(await reply.innerText()).not.toContain('::code-comment')
        expect(await reply.innerText()).not.toContain(':codex-file-citation')
        expect(await reply.innerText()).not.toContain(':codex-followup')
        expect(await reply.locator('.message-color-swatch').count()).toBe(2)
        expect(await reply.locator('.message-diff-line[data-diff="add"]').count()).toBe(1)
        expect(await reply.locator('.message-diff-line[data-diff="del"]').count()).toBe(1)

        const fileChip = reply.locator('.file-chip').first()
        const hashRangeChip = reply.locator('.file-chip').nth(1)
        const commentFileChip = reply.locator('.message-directive[data-directive="code-comment"] .file-chip')
        const citationFileChip = reply.locator('.file-chip').last()
        await expect.poll(() => fileChip.locator('.file-chip-lines').innerText(), { timeout: 10_000 }).toBe('L1–2')
        await expect.poll(() => hashRangeChip.locator('.file-chip-lines').innerText(), { timeout: 10_000 }).toBe('L2–3')
        await expect.poll(() => commentFileChip.locator('.file-chip-lines').innerText(), { timeout: 10_000 }).toBe('L1–3')
        await expect.poll(() => citationFileChip.locator('.file-chip-lines').innerText(), { timeout: 10_000 }).toBe('L1')

        for (const theme of ['light', 'dark'] as const) {
          await page.emulateMedia({ colorScheme: theme })
          await settleShell(page)
          await page.evaluate(() => document.fonts.ready)
          const blueEnough = await prLink.evaluate(el => {
            const nums = (getComputedStyle(el).color.match(/\d+/gu) ?? []).map(Number)
            return nums.length >= 3 && nums[2]! > nums[0]! + 35
          })
          expect(blueEnough).toBe(true)
          await noHorizontalOverflow(page)
          await page.screenshot({ path: `${RICH_OUT}/rich--${width}--${theme}.png`, animations: 'disabled' })
        }

        const card = page.locator('.message-link-preview')
        if (touch) {
          await prLink.scrollIntoViewIfNeeded()
          const point = await prLink.evaluate(el => {
            const rect = el.getClientRects()[0]!
            return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) }
          })
          const client = await context.newCDPSession(page)
          try {
            await client.send('Input.dispatchTouchEvent', {
              type: 'touchStart',
              touchPoints: [point],
            })
            await card.waitFor()
            await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
          } finally {
            await client.detach()
          }
        } else {
          await prLink.hover()
        }
        await card.getByText('fix(web): draw a running session once when its listing answers slowly').waitFor()
        expect(await card.locator('.message-link-state').getAttribute('data-tone')).toBe('merged')
        expect(await card.locator('.message-link-state').innerText()).toBe('已合并')
        expect(await card.locator('.message-link-review').innerText()).toBe('已批准')
        expect(await card.locator('.message-link-author').innerText()).toContain('Nirvana-Jie')
        await expect
          .poll(
            () =>
              card.locator('.message-link-avatar img').evaluateAll(imgs => {
                const img = imgs[0] as HTMLImageElement | undefined
                return img ? { complete: img.complete, width: img.naturalWidth } : null
              }),
            { timeout: 10_000 },
          )
          .toEqual({ complete: true, width: 32 })
        expect(await card.locator('.message-link-add').innerText()).toBe('+35')
        expect(await card.locator('.message-link-del').innerText()).toBe('-19')
        expect(await card.innerText()).toContain('5 个文件')

        for (const theme of ['light', 'dark'] as const) {
          await page.emulateMedia({ colorScheme: theme })
          await noHorizontalOverflow(page, card)
          await page.screenshot({ path: `${RICH_OUT}/pr-card--${width}--${theme}.png`, animations: 'disabled' })
        }
        if (touch) await page.touchscreen.tap(8, 8)
        else await page.keyboard.press('Escape')
        await card.waitFor({ state: 'detached' })

        if (width === 1440) {
          await page.emulateMedia({ colorScheme: 'light' })
          await fileChip.click()
          await expect.poll(() => page.locator('[data-target-line]').count(), { timeout: 10_000 }).toBe(2)
          expect(await page.locator('.file-crumb-current').innerText()).toBe('settings.ts')
          expect(await page.locator('[data-target-line]').first().innerText()).toContain('linkToken')
          await hashRangeChip.click()
          await expect.poll(() => page.locator('[data-target-line]').first().innerText(), { timeout: 10_000 }).toContain('accentToken')
          expect(await page.locator('.file-crumb-current').innerText()).toBe('settings.ts')
          expect(await page.locator('[data-target-line]').count()).toBe(2)
          await page.screenshot({ path: `${RICH_OUT}/file-target-lines--1440--light.png`, animations: 'disabled' })
        }
        expect(external).toEqual([])
      } finally {
        await context.close()
      }
    }
    expect(await gh.violations()).toEqual([])
    // Host warmed Nirvana-Jie's avatar once from link-summaries and served all 4 viewports from memory without re-fetching on hover.
    expect(avatarFetchUrls).toEqual(['https://avatars.githubusercontent.com/Nirvana-Jie?s=64'])
  } finally {
    if (sessionId) await host.host.bridge.cancel(sessionId).catch(() => {})
    await browser.close()
    await host.close()
    await rm(scratch, { recursive: true, force: true })
  }
})

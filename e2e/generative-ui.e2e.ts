import { _electron, chromium, type Browser, type ElectronApplication, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { TaskDetail } from '@latch-code/protocol'
import type { HarnessPlugin } from '@latch-code/sdk'
import { desktopShellEnvironment } from '@latch-code/host/desktop-host'
import { writeHostState } from '@latch-code/host/host-state'
import type { TestDevice } from '@latch-code/testkit'
import { browserLaunchOptions, connected, enrollBrowser } from './helpers/browser.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { noHorizontalOverflow, openSession as openDesktopSession, settleShell } from './helpers/layout.ts'

const OUTPUT = 'test-results/generative-ui'

async function settleLayout(page: Page) {
  await settleShell(page)
  await page.waitForFunction(() =>
    document.getAnimations().every(animation => animation.playState !== 'running' || animation.effect?.getTiming().iterations === Infinity),
  )
}

const agentSource = (gatePath: string) => `
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const gatePath = ${JSON.stringify(gatePath)}
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n')
const update = (sessionId, value) => send({ method: 'session/update', params: { sessionId, update: value } })
const wait = ms => new Promise(done => setTimeout(done, ms))
const gate = () => { try { return readFileSync(gatePath, 'utf8').trim() } catch { return '' } }

async function turn(sessionId, promptText) {
  const say = value => update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } })
  if (promptText.includes('stream-ui')) {
    const full = JSON.stringify({
      title: 'Capacity Planner',
      subtitle: 'Live streaming card',
      state: { replicas: 4, ha: false },
      blocks: [
        {
          type: 'controls',
          items: [
            { type: 'slider', bind: 'replicas', label: 'Replicas', min: 1, max: 16, step: 1, unit: 'pods' },
            { type: 'switch', bind: 'ha', label: 'Multi-AZ' },
          ],
        },
        {
          type: 'metrics',
          items: [
            { label: 'Throughput', value: '{{ fmt(replicas * 250) }} rps', delta: '+{{ replicas * 10 }}%', trend: 'up' },
            { label: 'Topology', value: '{{ ha ? "Active-Active" : "Single-AZ" }}' },
          ],
        },
        { type: 'facts', items: [{ label: 'Pending', value: 'Ready' }] },
        { type: 'progress', items: [{ label: 'Cluster Headroom', value: 25, valueExpr: 'replicas * 6', max: 100 }] },
      ],
    })
    const cut = full.indexOf('Pending') + 4
    say('Here is the live estimator:\\n\\n\`\`\`latch-ui\\n' + full.slice(0, cut))
    while (gate() !== 'finish') await wait(25)
    say(full.slice(cut) + '\\n\`\`\`\\n\\nDone.')
    return { stopReason: 'end_turn' }
  }

  const rich = [
    'Reviewing the service rollout across regions:',
    '',
    '\`\`\`latch-ui',
    JSON.stringify({
      id: 'release-readiness',
      title: 'Release Readiness',
      subtitle: 'Interactive metrics, reactive charts, row-linked table, diff, and safe actions',
      state: { budget: 40, canary: true, env: 'staging', pickedCheck: 'auth-smoke' },
      blocks: [
        {
          type: 'controls',
          items: [
            { type: 'slider', bind: 'budget', label: 'Traffic Slice', min: 10, max: 100, step: 10, unit: '%' },
            { type: 'switch', bind: 'canary', label: 'Canary guardrails' },
            { type: 'segmented', bind: 'env', label: 'Environment', options: [{ value: 'staging', label: 'Staging' }, { value: 'prod', label: 'Prod' }] },
          ],
        },
        {
          type: 'metrics',
          items: [
            { label: 'Routed Share', value: '{{ budget }}%', delta: '+{{ budget / 2 }}%', trend: 'up' },
            { label: 'Target', value: '{{ env }}', detail: '{{ canary ? "Guarded" : "Direct" }}' },
            { label: 'Error Budget', value: '99.96%', trend: 'up' },
          ],
        },
        {
          type: 'chart',
          variant: 'bar-rows',
          title: 'Projected Load by Region ({{ budget }}% slice)',
          unit: 'rps',
          rows: [
            { label: 'us-west', value: 400, valueExpr: 'budget * 10', detail: 'p95' },
            { label: 'eu-central', value: 280, valueExpr: 'budget * 7', detail: 'p95' },
            { label: 'ap-east', value: 200, valueExpr: 'budget * 5', detail: 'p95' },
          ],
        },
        {
          type: 'table',
          caption: 'Canary Checks',
          searchable: true,
          selectBind: 'pickedCheck',
          selectKey: 'check',
          columns: [
            { key: 'check', label: 'Check' },
            { key: 'ms', label: 'Duration', numeric: true },
            { key: 'status', label: 'Status' },
          ],
          rows: [
            { check: 'auth-smoke', ms: 180, status: 'Passed' },
            { check: 'api-contract', ms: 95, status: 'Passed' },
            { check: 'db-migration', ms: 340, status: 'Passed' },
          ],
        },
        {
          type: 'callout',
          when: 'pickedCheck == "db-migration"',
          tone: 'warn',
          text: 'Selected **db-migration** (\`340 ms\`) — review schema lock duration before promoting.',
        },
        {
          type: 'diff',
          path: 'deploy/rollout.yaml',
          oldText: 'canaryWeight: 10\\nmaxSurge: 1',
          newText: 'canaryWeight: 40\\nmaxSurge: 2',
        },
        {
          type: 'actions',
          items: [
            { id: 'draft', label: 'Draft follow-up', action: { type: 'fill-prompt', prompt: 'Summarize canary metrics for {{ env }}' } },
            { id: 'ship', label: 'Promote release', variant: 'primary', action: { type: 'send-prompt', prompt: 'Promote build 2026.12 to {{ env }} at {{ budget }}% traffic' } },
          ],
        },
      ],
    }),
    '\`\`\`',
    '',
    '\`\`\`latch-widget',
    JSON.stringify({
      title: 'Interactive Topology Canvas',
      summary: 'Visualizes live request flow across gateways (scripts run on Mac desktop).',
      html: '<main><h3>Topology Preview</h3><p>3 healthy edges</p></main>',
    }),
    '\`\`\`',
  ].join('\\n')
  say(rich)
  return { stopReason: 'end_turn' }
}

const rl = createInterface({ input: process.stdin })
rl.on('line', async line => {
  const message = JSON.parse(line)
  if (message.id === undefined || message.method === undefined) return
  const reply = result => send({ id: message.id, result })
  if (message.method === 'initialize')
    return reply({ protocolVersion: 1, agentCapabilities: { loadSession: false, promptCapabilities: {} }, authMethods: [], agentInfo: { name: 'GenUI Agent', version: '1.0.0' } })
  if (message.method === 'session/new')
    return reply({ sessionId: 'genui-' + Math.random().toString(36).slice(2) })
  if (message.method === 'session/prompt') {
    const promptText = Array.isArray(message.params.prompt) ? message.params.prompt.map(part => part?.text ?? '').join('') : ''
    return reply(await turn(message.params.sessionId, promptText))
  }
  send({ id: message.id, error: { code: -32601, message: 'Method not found' } })
})
rl.on('close', () => process.exit(0))
`

describe('generative UI end-to-end rendering, streaming state and visual layout', () => {
  let host: TestHost
  let owner: TestDevice
  let browser: Browser
  let scratch = ''
  let gatePath = ''
  let page: Page

  const detail = (id: string) => owner.json<TaskDetail>(`tasks/${id}`)

  async function poll(check: () => Promise<boolean>, what: string): Promise<void> {
    for (let tries = 0; !(await check()); tries++) {
      if (tries > 400) throw new Error(`timed out waiting for ${what}`)
      await new Promise(done => setTimeout(done, 50))
    }
  }

  beforeAll(async () => {
    scratch = await mkdtemp(join(tmpdir(), 'latch-genui-e2e-'))
    gatePath = join(scratch, 'gate')
    const agent = join(scratch, 'genui-agent.mjs')
    await writeFile(agent, agentSource(gatePath))
    host = await startTestHost({ hostName: '开发电脑' })
    owner = await host.enroll({ listener: 'unix' })
    await owner.confirmedJson('agents', {
      method: 'POST',
      body: { id: 'genui-agent', name: 'GenUI Agent', command: process.execPath, args: [agent] },
    })
    browser = await chromium.launch(browserLaunchOptions())
    await mkdir(OUTPUT, { recursive: true })
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, locale: 'zh-CN' })
    page = await context.newPage()
    page.setDefaultTimeout(15_000)
    await enrollBrowser(page, host, { name: 'GenUI E2E Browser' })
    await connected(page)
  })

  afterAll(async () => {
    await browser?.close()
    await host?.close()
    if (scratch) await rm(scratch, { recursive: true, force: true })
  })

  async function openSession(title: string) {
    await page.keyboard.press('Meta+k')
    const palette = page.getByRole('dialog', { name: '命令面板', exact: true })
    await palette.getByRole('searchbox').fill(title)
    await palette.getByRole('option', { name: title, exact: true }).click()
  }

  it('streams progressive latch-ui blocks and preserves user slider edits across later streaming chunks', async () => {
    const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { harnessId: 'genui-agent', prompt: 'stream-ui', requestId: randomUUID() },
    })
    await owner.json(`tasks/${sessionId}`, { method: 'PATCH', body: { title: '流式生成视图测试' } })
    await openSession('流式生成视图测试')
    const card = page.locator('.genui-card').first()
    await card.waitFor({ state: 'visible', timeout: 15_000 })
    await expect.poll(async () => (await card.textContent()) ?? '', { timeout: 8_000 }).toContain('Capacity Planner')
    await expect.poll(async () => (await card.textContent()) ?? '', { timeout: 8_000 }).toContain('1,000 rps')

    // Adjust slider while still streaming: 4 -> 12 replicas (3,000 rps).
    const slider = card.locator('input[type="range"]').first()
    await slider.fill('12')
    await expect.poll(async () => (await card.textContent()) ?? '', { timeout: 5_000 }).toContain('3,000 rps')

    // Release the rest of the streaming JSON.
    await writeFile(gatePath, 'finish')
    await poll(async () => (await detail(sessionId)).summary.status === 'idle', 'streaming turn to settle')

    // User's slider value (3,000 rps) must survive while the newly streamed progress block appears!
    await expect.poll(async () => (await card.textContent()) ?? '', { timeout: 8_000 }).toContain('3,000 rps')
    await expect.poll(async () => (await card.textContent()) ?? '', { timeout: 8_000 }).toContain('Cluster Headroom')
  })

  it('renders full declarative cards and widget fallback cleanly across desktop, tablet, and phone in light and dark themes', async () => {
    const { sessionId } = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: { harnessId: 'genui-agent', prompt: 'rich-ui', requestId: randomUUID() },
    })
    await owner.json(`tasks/${sessionId}`, { method: 'PATCH', body: { title: '完整交互视图测试' } })
    await poll(async () => (await detail(sessionId)).summary.status === 'idle', 'rich ui session to settle')

    await openSession('完整交互视图测试')
    const cards = page.locator('.genui-card')
    await cards.nth(1).waitFor({ state: 'visible', timeout: 15_000 })

    // Verify reactive chart updates live on slider drag, table sort + selectBind cross-filtering, diff block, and Split Stage docking!
    const firstCard = cards.first()
    await expect.poll(async () => (await firstCard.textContent()) ?? '').toContain('400 rps')
    await firstCard.locator('input[type="range"]').first().fill('80')
    await expect.poll(async () => (await firstCard.textContent()) ?? '').toContain('800 rps')
    await firstCard.locator('input[type="range"]').first().fill('40')

    await firstCard.locator('.genui-sort-btn').nth(1).click()
    await expect.poll(async () => (await firstCard.locator('.genui-table tbody tr').first().textContent()) ?? '').toContain('api-contract')
    await firstCard.locator('.genui-table tbody tr').last().click()
    await expect.poll(async () => (await firstCard.textContent()) ?? '').toContain('review schema lock duration')
    await expect.poll(async () => (await firstCard.locator('.genui-diff-path').textContent()) ?? '').toContain('deploy/rollout.yaml')

    await firstCard.getByRole('button', { name: 'Promote release' }).click()
    await expect
      .poll(async () => (await firstCard.locator('.genui-confirm-strip').textContent()) ?? '')
      .toContain('Promote build 2026.12 to staging at 40% traffic')
    await firstCard
      .locator('.genui-confirm-strip')
      .getByRole('button', { name: /取消|Cancel/ })
      .click()

    // Dock card into the Split Interactive Stage: verify docked overlay at 1280px AND side-by-side split at 1520px.
    await firstCard.locator('.genui-pin-btn').click()
    const stage = page.locator('[data-genui-stage]')
    await stage.waitFor({ state: 'visible', timeout: 5_000 })
    await expect.poll(async () => (await stage.textContent()) ?? '').toContain('Release Readiness')
    await settleLayout(page)
    await noHorizontalOverflow(page)
    await page.screenshot({ path: join(OUTPUT, 'desktop-split-stage-sheet.png'), fullPage: false })
    await page.setViewportSize({ width: 1520, height: 860 })
    await settleLayout(page)
    await noHorizontalOverflow(page)
    await page.screenshot({ path: join(OUTPUT, 'desktop-split-stage-wide.png'), fullPage: false })
    await page.setViewportSize({ width: 1280, height: 860 })
    await stage.getByRole('button', { name: /关闭侧边视图|Close side stage/ }).click()
    await expect.poll(async () => await stage.count()).toBe(0)

    // Widget card over TCP browser must stay on Mac-only notice without auto-mounting a script iframe.
    await expect.poll(async () => (await cards.nth(1).textContent()) ?? '').toContain('Interactive Topology Canvas')
    expect(await cards.nth(1).locator('iframe').count()).toBe(0)

    const matrix = [
      { name: 'desktop-light', width: 1280, height: 860, dark: false },
      { name: 'desktop-dark', width: 1280, height: 860, dark: true },
      { name: 'tablet-light', width: 820, height: 1024, dark: false },
      { name: 'tablet-dark', width: 820, height: 1024, dark: true },
      { name: 'phone-light', width: 390, height: 844, dark: false },
      { name: 'phone-dark', width: 390, height: 844, dark: true },
    ] as const

    for (const view of matrix) {
      await page.setViewportSize({ width: view.width, height: view.height })
      await page.emulateMedia({ colorScheme: view.dark ? 'dark' : 'light' })
      await page.evaluate(dark => {
        document.documentElement.dataset.theme = dark ? 'dark' : 'light'
      }, view.dark)
      await settleLayout(page)
      await noHorizontalOverflow(page)
      if (view.name === 'desktop-light') {
        await cards
          .first()
          .locator('.genui-card-head')
          .evaluate(node => node.scrollIntoView({ behavior: 'instant', block: 'center' }))
        await settleLayout(page)
        await page.screenshot({ path: join(OUTPUT, 'desktop-light-top.png'), fullPage: false })
        await cards.nth(1).scrollIntoViewIfNeeded()
        await settleLayout(page)
      }
      await page.screenshot({ path: join(OUTPUT, `${view.name}.png`), fullPage: false })
    }
  })

  it.skipIf(process.env.ELECTRON_E2E !== '1')(
    'runs interactive latch-widget canvases in Electron with live theme preservation, body attributes, shims, PNG export, and 4-slot LRU pool',
    async () => {
      const drumHtml = `<!doctype html><html><body class="drum-body" style="padding:10px"><div class="row">
        <button id="step" class="btn btn-primary">Step</button>
        <span id="count">0</span>
        <span id="shims"></span>
      </div><script>
        let n = 0;
        document.getElementById('step').onclick = () => { document.getElementById('count').textContent = String(++n); };
        history.replaceState({}, '', '#beat-1');
        document.cookie = 'kit=808';
        document.write('<p>ignored</p>');
        document.getElementById('shims').textContent = document.cookie.includes('kit=808') ? 'shims-ok' : 'shims-bad';
      </script></body></html>`

      const posterHtml = `<!doctype html><html><body><div class="stack">
        <canvas id="cv" width="240" height="120"></canvas>
        <button id="export-png" class="btn btn-primary">导出 PNG</button>
      </div><script>
        const cv = document.getElementById('cv');
        const ctx = cv.getContext('2d');
        ctx.fillStyle = '#1f2937'; ctx.fillRect(0, 0, 240, 120);
        document.getElementById('export-png').onclick = () => {
          const a = document.createElement('a');
          a.href = cv.toDataURL('image/png');
          a.download = 'poster.png';
          a.click();
        };
      </script></body></html>`

      const fillerHtml = (label: string) =>
        `<div class="card"><p id="tag">${label}</p></div><script>document.getElementById('tag').textContent='${label}-live';</script>`

      let turns = 0
      const widgetPlugin: HarnessPlugin = {
        id: 'e2e-widget-provider',
        name: 'E2E Widget Provider',
        version: '1.0.0',
        description: '',
        activate(ctx) {
          ctx.registerProvider({
            id: 'widget-e2e',
            name: 'Widget E2E',
            model: 'widget-e2e',
            async *stream() {
              turns++
              if (turns === 1) {
                yield {
                  type: 'tool-call',
                  call: {
                    id: 'w1',
                    name: 'render_ui',
                    arguments: { kind: 'widget', title: '01 填充卡片 A', summary: 'filler a', html: fillerHtml('a') },
                  },
                }
                yield {
                  type: 'tool-call',
                  call: {
                    id: 'w2',
                    name: 'render_ui',
                    arguments: { kind: 'widget', title: '02 填充卡片 B', summary: 'filler b', html: fillerHtml('b') },
                  },
                }
                yield {
                  type: 'tool-call',
                  call: {
                    id: 'w3',
                    name: 'render_ui',
                    arguments: { kind: 'widget', title: '03 八步鼓机', summary: 'drum', html: drumHtml },
                  },
                }
                yield {
                  type: 'tool-call',
                  call: {
                    id: 'w4',
                    name: 'render_ui',
                    arguments: { kind: 'widget', title: '04 日落回声海报', summary: 'poster', html: posterHtml },
                  },
                }
                yield {
                  type: 'tool-call',
                  call: {
                    id: 'w5',
                    name: 'render_ui',
                    arguments: { kind: 'widget', title: '05 填充卡片 C', summary: 'filler c', html: fillerHtml('c') },
                  },
                }
                yield { type: 'finish', reason: 'tool-calls' }
              } else {
                yield { type: 'text', text: '五张交互画布已生成。' }
                yield { type: 'finish', reason: 'stop' }
              }
            },
          })
        },
      }

      const desktopHost = await startTestHost({ demo: false, plugins: [widgetPlugin], presenceMode: 'manual' })
      const electronDir = await mkdtemp(join(tmpdir(), 'latch-genui-electron-'))
      let app: ElectronApplication | undefined
      try {
        const { sessionId } = await desktopHost.host.bridge.createTask({
          prompt: 'Render 5 interactive widgets',
          requestId: randomUUID(),
          mode: 'agent',
          model: { providerId: 'widget-e2e', model: 'widget-e2e' },
        })
        await poll(async () => (await desktopHost.host.bridge.detail(sessionId)).summary.status === 'idle', 'widget turn to settle')
        await writeHostState(desktopHost.dataDir, {
          version: 2,
          pid: process.pid,
          hostId: desktopHost.host.hostId,
          instanceId: desktopHost.host.instanceId,
          socketPath: desktopHost.host.socketPath,
          loopbackOrigin: desktopHost.host.loopbackOrigin,
          tlsOrigin: desktopHost.host.tlsOrigin ?? null,
          startedAt: new Date().toISOString(),
          dataDir: desktopHost.dataDir,
        })
        app = await _electron.launch({
          args: [
            resolve('apps/desktop/src/main.cjs'),
            `--latch-host-state=${join(desktopHost.dataDir, 'host.json')}`,
            `--latch-user-data=${join(electronDir, 'user-data')}`,
            '--latch-onboarding=done',
            '--use-mock-keychain',
          ],
          cwd: process.cwd(),
          env: Object.fromEntries(
            Object.entries(desktopShellEnvironment(process.env)).filter((entry): entry is [string, string] => entry[1] !== undefined),
          ),
        })
        const win = await app.firstWindow()
        win.setDefaultTimeout(20_000)
        await win.getByRole('button', { name: '继续', exact: true }).click()
        await win.locator('.app-shell[data-connection="connected"]').waitFor()
        await openDesktopSession(win, sessionId)
        await win.locator('.genui-card').nth(4).waitFor({ state: 'visible' })
        await expect.poll(() => win.frames().filter(f => f.url().includes('widget.html')).length, { timeout: 10_000 }).toBe(4)

        // Never show stopped document-preview errors.
        expect(await win.getByText('文档预览已停止').count()).toBe(0)
        // First card hibernated cleanly because 4-frame LRU pool is full.
        expect(await win.getByRole('button', { name: '恢复画布' }).count()).toBe(1)

        // Locate drum frame, verify body attributes + shims + click state, then toggle theme and assert state survives!
        const drumFrame = await (async () => {
          for (const frame of win.frames()) {
            if (frame.url().includes('widget.html') && (await frame.locator('#step').count()) > 0) return frame
          }
          return undefined
        })()
        expect(drumFrame).toBeDefined()
        await expect.poll(async () => await drumFrame!.locator('#shims').textContent(), { timeout: 5_000 }).toBe('shims-ok')
        expect(await drumFrame!.evaluate(() => document.body.className)).toBe('drum-body')
        // Compact drum widget must shrink below the old 320px minimum once settled.
        await expect
          .poll(async () => (await win.locator('.genui-card').nth(2).locator('.genui-widget-frame').boundingBox())?.height ?? 999, {
            timeout: 5_000,
          })
          .toBeLessThan(260)
        await settleShell(win)
        // Frame-relative coordinates become stable only after the shell has positioned the transcript.
        await win.locator('.genui-card').nth(2).scrollIntoViewIfNeeded()
        await settleShell(win)
        await drumFrame!.locator('#step').click()
        await expect.poll(async () => await drumFrame!.locator('#count').textContent(), { timeout: 3_000 }).toBe('1')
        await drumFrame!.locator('#step').click()
        await expect.poll(async () => await drumFrame!.locator('#count').textContent(), { timeout: 3_000 }).toBe('2')

        const nonceBefore = new URL(drumFrame!.url()).hash
        await win.evaluate(() => {
          document.documentElement.dataset.theme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'
        })
        await expect.poll(() => drumFrame!.evaluate(() => document.documentElement.dataset.theme)).toBe('dark')
        expect(new URL(drumFrame!.url()).hash).toBe(nonceBefore)
        expect(await drumFrame!.locator('#count').textContent()).toBe('2')
        expect(await drumFrame!.evaluate(() => document.documentElement.dataset.theme)).toBe('dark')

        // Poster PNG export button sends validated widget-download event and shows exported feedback.
        await win.locator('.genui-card').nth(3).scrollIntoViewIfNeeded()
        await settleShell(win)
        const posterFrame = await (async () => {
          for (const frame of win.frames()) {
            if (frame.url().includes('widget.html') && (await frame.locator('#export-png').count()) > 0) return frame
          }
          return undefined
        })()
        expect(posterFrame).toBeDefined()
        await posterFrame!.locator('#export-png').click()
        await expect
          .poll(async () => (await win.locator('.genui-card').nth(3).textContent()) ?? '', { timeout: 5_000 })
          .toContain('已导出 poster.png')

        // Resume hibernated slot 1 and verify it loads cleanly.
        await win.locator('.genui-card').nth(0).scrollIntoViewIfNeeded()
        await win.getByRole('button', { name: '恢复画布' }).first().click()
        await expect
          .poll(async () => await win.locator('.genui-card').nth(0).getByRole('button', { name: '重置画布' }).count(), {
            timeout: 8_000,
          })
          .toBe(1)
        expect(await win.getByText('文档预览已停止').count()).toBe(0)
        // Resuming the first card evicts the next oldest one. Expanding the drum must then keep its inline state.
        await expect.poll(() => win.locator('.genui-card').nth(1).getByRole('button', { name: '恢复画布' }).count()).toBe(1)
        const drum = win.locator('.genui-card').nth(2)
        await drum.getByRole('button', { name: '展开视图' }).click()
        const modal = win.locator('dialog.genui-modal[open]')
        const expanded = modal.locator('.genui-widget-frame')
        await expanded.waitFor({ state: 'visible' })
        const child = expanded.frameLocator('iframe')
        await child.locator('#step').waitFor({ state: 'visible' })
        await expect.poll(() => expanded.evaluate(element => element.hasAttribute('inert'))).toBe(false)
        await expect.poll(() => drum.locator('.genui-widget-frame').evaluate(element => element.hasAttribute('inert'))).toBe(true)
        await modal.evaluate(async el => {
          await Promise.allSettled(el.getAnimations().map(animation => animation.finished))
        })
        await settleShell(win)
        await child.locator('#step').click()
        await expect.poll(() => child.locator('#count').textContent()).toBe('1')
        await expect.poll(() => win.frames().filter(f => f.url().includes('widget.html')).length).toBe(4)
        await modal.locator('[data-layer-close]').click()
        await modal.waitFor({ state: 'hidden' })
        await expect.poll(() => drum.locator('.genui-widget-frame').evaluate(element => element.hasAttribute('inert'))).toBe(false)
        expect(await drumFrame!.locator('#count').textContent()).toBe('2')
      } finally {
        await app?.close()
        await desktopHost.close()
        await rm(electronDir, { recursive: true, force: true })
      }
    },
    60_000,
  )
})

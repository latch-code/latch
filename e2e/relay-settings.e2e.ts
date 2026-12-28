import { createHash } from 'node:crypto'
import { chromium, type Browser, type Page } from '@playwright/test'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  RELAY_SETUP_SESSION,
  type Device,
  type NativeLinkInfo,
  type NativeRelayFile,
  type NativeRelayTest,
  type TerminalSummary,
} from '@latch-code/protocol'
import { latchEnv } from '@latch-code/host/env'
import { browserLaunchOptions, connected, enrollBrowser, fetchUnconditional, fulfillModifiedJson } from './helpers/browser.ts'
import { startTestHost, type TestHost } from './helpers/host.ts'
import { openEntry, tooltipText } from './helpers/layout.ts'

/**
 * 设置 › 连接转发 against a scripted Host: every state a relay row has, 添加转发服务 through a relay file with the check card and
 * the progress line, a file that is refused, and a device that only reads. Screenshots at four widths, light and dark.
 */
const OUTPUT = process.env.LATCH_RELAY_SHOTS ? resolve(process.env.LATCH_RELAY_SHOTS, 'settings') : 'test-results/relay-settings'
const SIZES = [
  { width: 390, height: 844, label: '390' },
  { width: 768, height: 1024, label: '768' },
  { width: 1100, height: 800, label: '1100' },
  { width: 1440, height: 900, label: '1440' },
] as const

const edge = {
  url: 'https://latch-relay-ne.example.workers.dev/',
  relayId: 'e'.repeat(32),
  kind: 'edge' as const,
  relayKey: 'f'.repeat(64),
  registrationKey: `lrt1.${'K'.repeat(43)}`,
}
const self = {
  url: 'https://relay.example/',
  relayId: 'a'.repeat(32),
  spkiHash: 'b'.repeat(64),
  registrationKey: edge.registrationKey,
}
const keyHash = self.spkiHash.slice(0, 8)
const edgeHash = createHash('sha256').update(Buffer.from(edge.relayKey, 'hex')).digest('hex').slice(0, 8)
const fileIdentity = 'a'.repeat(64)
type Relay = NativeLinkInfo['relays'][number]
const row = (relayId: string, status: Relay['status'], extra: Partial<Relay> = {}): Relay => ({
  relayId,
  url: `https://${relayId.slice(0, 6)}.example.com/`,
  kind: 'self',
  status,
  addresses: 1,
  keyHash: 'a1b2c3d4',
  ...extra,
})
const ALL_STATES: Relay[] = [
  row('1'.repeat(32), 'connecting'),
  row('2'.repeat(32), 'connected', { latencyMs: 38, connectedAt: Date.UTC(2026, 10, 18, 2) }),
  row('3'.repeat(32), 'mismatch'),
  row('4'.repeat(32), 'waiting', { retryAt: Date.UTC(2026, 10, 18, 3) }),
  row('5'.repeat(32), 'disabled'),
  row('6'.repeat(32), 'unsupported', { kind: 'edge' }),
  row('7'.repeat(32), 'invalid'),
]

async function scripted(page: Page, local: boolean, relays: Relay[], listening = true, localNetwork?: NativeLinkInfo['localNetwork']) {
  const files: NativeRelayFile[] = [
    {
      name: 'home',
      source: 'legacy',
      relayId: edge.relayId,
      fileIdentity,
      kind: 'edge',
      urls: [edge.url],
      keyHash: edgeHash,
      hasRegistrationKey: true,
    },
  ]
  const state = {
    relays,
    files,
    infoReads: 0,
    fileReads: 0,
    dropAddResponse: false,
    testResult: { reached: 'identity', failure: 'refused' } as NativeRelayTest,
    testBusy: false,
    failAddCode: undefined as string | undefined,
    pendingRelay: undefined as NativeLinkInfo['pendingRelay'],
    posted: [] as unknown[],
    patched: [] as unknown[],
    reordered: [] as string[][],
    deleted: [] as string[],
    abandoned: [] as string[],
    setupStarts: [] as Array<{ provider: string; action: string; name?: string; location?: string; cols: number; rows: number }>,
    setupClosed: [] as Array<{ id: string; force?: boolean }>,
    setupResult: { exitCode: 0, output: '构建 Worker\r\n部署校验 Worker\r\n验收通过。\r\n' },
  }
  let setupTermCount = 0
  const setupTerminals = new Map<string, TerminalSummary>()
  const receipts = new Map<string, string>()
  // This Mac's desktop app: the page is local only inside the shell, on host.sock.
  if (local)
    await page.addInitScript(() => {
      Object.defineProperty(window, 'latchShell', { value: { kind: 'electron', platform: 'darwin' } })
    })
  const info = (): NativeLinkInfo => ({
    version: 1,
    enabled: true,
    directManaged: false,
    listening: listening ? { host: '192.168.1.20', port: 4319 } : null,
    directory: false,
    sourceCheckout: true,
    edgeRelayAvailable: true,
    ...(localNetwork ? { localNetwork } : {}),
    ...(state.pendingRelay ? { pendingRelay: state.pendingRelay } : {}),
    relays: state.relays,
  })
  await page.route('**/link/api/snapshot', async route => {
    const response = await fetchUnconditional(route)
    const snapshot = (await response.json()) as { device: Device; catalog?: { features?: Record<string, unknown> } }
    snapshot.device = {
      ...snapshot.device,
      listener: local ? 'unix' : 'loopback-tcp',
      scopes: ['view', 'run', 'approve:standard', 'admin'],
    }
    if (local && snapshot.catalog) snapshot.catalog.features = { ...snapshot.catalog.features, terminal: true }
    await fulfillModifiedJson(route, response, snapshot)
  })
  await page.route('**/link/api/native/relay-setup-terminal', route => {
    const body = route.request().postDataJSON() as (typeof state.setupStarts)[number]
    state.setupStarts.push(body)
    const id = `term_setup_${++setupTermCount}`
    const terminal: TerminalSummary & { sessionId: string } = {
      id,
      sessionId: RELAY_SETUP_SESSION,
      shell: 'zsh',
      folder: body.action === 'login' ? 'home' : 'latch',
      cols: body.cols,
      rows: body.rows,
      status: 'running',
      busy: true,
      services: [],
      sizeOwner: true,
      createdAt: new Date(Date.UTC(2026, 11, 17, 14, 0, setupTermCount)).toISOString(),
    }
    setupTerminals.set(id, terminal)
    return route.fulfill({ status: 201, json: { terminal } })
  })
  await page.route(`**/link/api/tasks/${RELAY_SETUP_SESSION}/terminals/*/stream*`, route => {
    const url = new URL(route.request().url())
    const id = url.pathname.split('/').at(-2)!
    const current = setupTerminals.get(id)
    if (!current) return route.fulfill({ status: 404, json: { error: 'terminal-not-found', message: '找不到这个终端' } })
    const exited: TerminalSummary = {
      ...current,
      status: 'exited',
      busy: false,
      exitCode: state.setupResult.exitCode,
    }
    setupTerminals.set(id, exited)
    const resumed = url.searchParams.has('from')
    const output = Buffer.from(state.setupResult.output, 'utf8').toString('base64')
    const body = resumed
      ? `event: terminal\ndata: ${JSON.stringify(exited)}\n\n`
      : [
          `event: terminal\ndata: ${JSON.stringify(current)}\n\n`,
          `event: output\ndata: ${JSON.stringify({ offset: 0, data: output })}\n\n`,
          `event: terminal\ndata: ${JSON.stringify(exited)}\n\n`,
        ].join('')
    return route.fulfill({
      status: 200,
      headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' },
      body,
    })
  })
  await page.route(`**/link/api/tasks/${RELAY_SETUP_SESSION}/terminals/*/resize`, route => {
    const id = route.request().url().split('/').at(-2)!
    const current = setupTerminals.get(id)
    return route.fulfill({ json: { terminal: current } })
  })
  await page.route(`**/link/api/tasks/${RELAY_SETUP_SESSION}/terminals/*/close`, route => {
    const id = route.request().url().split('/').at(-2)!
    const body = (route.request().postDataJSON() ?? {}) as { force?: boolean }
    state.setupClosed.push({ id, ...(body.force !== undefined ? { force: body.force } : {}) })
    setupTerminals.delete(id)
    return route.fulfill({ json: { closed: true } })
  })
  await page.route('**/link/api/native/info', route => {
    state.infoReads++
    return route.fulfill({ json: info() })
  })
  await page.route('**/link/api/native/relay-files', route => {
    state.fileReads++
    return route.fulfill({ json: { files: state.files.filter(file => !state.relays.some(relay => relay.relayId === file.relayId)) } })
  })
  await page.route('**/link/api/native/relays', route => {
    const body = route.request().postDataJSON()
    state.posted.push(body)
    if (state.failAddCode) {
      return route.fulfill({
        status: 503,
        json: { error: state.failAddCode, message: '连不上这个中继。请核对地址与网络，再重试或放弃。' },
      })
    }
    const receipt = receipts.get(body.requestId)
    if (receipt) return route.fulfill({ json: { ...info(), addedRelayId: receipt } })
    const node = body.file || body.profile?.relayId === edge.relayId ? edge : self
    const added = row(node.relayId, 'connected', {
      url: node.url,
      kind: 'kind' in node ? 'edge' : 'self',
      keyHash: node === edge ? edgeHash : keyHash,
      latencyMs: 41,
    })
    state.pendingRelay = undefined
    // The new row can be anywhere in a response containing other concurrent registrations.
    state.relays = [added, ...state.relays]
    receipts.set(body.requestId, added.relayId)
    if (state.dropAddResponse) return route.abort()
    return route.fulfill({ status: 201, json: { ...info(), addedRelayId: added.relayId } })
  })
  await page.route('**/link/api/native/relay-requests/*', route => {
    const id = route.request().url().split('/').at(-1)!
    state.abandoned.push(id)
    if (state.pendingRelay?.requestId === id) state.pendingRelay = undefined
    return route.fulfill({ json: info() })
  })
  await page.route('**/link/api/native/relays/order', route => {
    const { order } = route.request().postDataJSON() as { order: string[] }
    state.reordered.push(order)
    const byId = new Map(state.relays.map(relay => [relay.relayId, relay]))
    state.relays = order.map(id => byId.get(id)!)
    return route.fulfill({ json: info() })
  })
  await page.route('**/link/api/native/relays/*', route => {
    const id = route.request().url().split('/').at(-1)!
    if (id === 'order') return route.fallback()
    if (route.request().method() === 'DELETE') {
      state.deleted.push(id)
      state.relays = state.relays.filter(relay => relay.relayId !== id)
    } else {
      const body = route.request().postDataJSON() as { disabled: boolean }
      state.patched.push({ id, ...body })
      state.relays = state.relays.map(relay =>
        relay.relayId === id ? { ...relay, status: body.disabled ? 'disabled' : 'connecting' } : relay,
      )
    }
    return route.fulfill({ json: info() })
  })
  await page.route('**/link/api/native/relays/*/test', route =>
    state.testBusy
      ? route.fulfill({ status: 409, json: { error: 'native-relay-testing', message: '另一项中继测试正在进行，请稍后再试。' } })
      : route.fulfill({ json: state.testResult }),
  )
  return state
}

describe('设置 › 连接转发', () => {
  let host: TestHost
  let browser: Browser
  beforeAll(async () => {
    host = await startTestHost({ demo: true, uiDir: resolve(latchEnv(process.env, 'E2E_UI_DIR') ?? 'dist/web') })
    browser = await chromium.launch(browserLaunchOptions())
    await mkdir(OUTPUT, { recursive: true })
  })
  afterAll(async () => {
    await browser.close()
    await host.close()
  })

  it('stops reading relay status behind the phone settings list and reads it again after reopening', async () => {
    const page = await browser.newPage({ viewport: SIZES[0] })
    try {
      await page.clock.install()
      await enrollBrowser(page, host, { name: '中继状态轮询', scopes: ['admin'] })
      const state = await scripted(page, true, [])
      await page.reload()
      await connected(page)
      await openEntry(page, '连接转发')
      await page.getByTestId('relay-direct').waitFor()
      expect(state.infoReads).toBeGreaterThan(0)

      const settings = page.locator('.settings-page')
      await settings.locator('.settings-panel').getByRole('button', { name: '返回', exact: true }).click()
      await expect.poll(() => settings.locator('.settings-layout').getAttribute('data-level')).toBe('root')
      const reads = state.infoReads
      await page.clock.fastForward(10_100)
      await page.waitForTimeout(100)
      expect(state.infoReads).toBe(reads)
      await openEntry(page, '连接转发')
      await expect.poll(() => state.infoReads).toBeGreaterThan(reads)
    } finally {
      await page.close()
    }
  })

  for (const size of SIZES)
    it(`shows direct first, every relay state, adds from a file and refuses a bad one at ${size.label}`, async () => {
      const context = await browser.newContext({ viewport: { width: size.width, height: size.height } })
      context.setDefaultTimeout(15_000)
      try {
        const page = await context.newPage()
        await enrollBrowser(page, host, { name: `中继 ${size.label}`, scopes: ['admin'] })
        const state = await scripted(page, true, [...ALL_STATES])
        await page.reload()
        await connected(page)
        await openEntry(page, '连接转发')
        const capture = async (name: string) => {
          for (const colorScheme of ['light', 'dark'] as const) {
            await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' })
            await page.waitForTimeout(500)
            await page.screenshot({ path: `${OUTPUT}/${name}-${size.label}-${colorScheme}.png`, animations: 'disabled' })
          }
          await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' })
        }
        const listening = page.getByTestId('relay-direct').getByText('已开启', { exact: true })
        await listening.waitFor()
        expect(await listening.getAttribute('data-tone')).toBe('neutral')
        for (const word of ['连接中', '已连接 · 38 ms', '密钥不符', '等待重连', '已停用', '尚未实现', '地址无效'])
          await page.getByText(word, { exact: true }).first().waitFor()
        await expect.poll(() => page.getByText('官方转发服务').count()).toBe(0)
        await capture('relays-states')

        // ⋯ › 测试 shows the four steps where it stopped; ⋯ › 停用 and 移除 go to the Host.
        const waiting = page.getByTestId('relay-own').nth(3)
        const testWaiting = async () => {
          await waiting.getByRole('button', { name: '更多' }).click()
          await page.getByRole('menuitem', { name: '测试' }).click()
        }
        state.testResult = { reached: 'identity', failure: 'unreachable' }
        await testWaiting()
        await waiting.getByText('上次测试', { exact: true }).waitFor()
        await waiting.getByText('未收到注册回执', { exact: true }).waitFor()
        for (const [step, tone] of [
          ['连上', 'done'],
          ['密钥相符', 'done'],
          ['未收到注册回执', 'failed'],
          ['签发连接信息', 'neutral'],
        ]) {
          expect(await waiting.getByText(step, { exact: true }).getAttribute('data-tone')).toBe(tone)
        }
        await page.mouse.move(0, 0)
        await capture('relays-test')
        state.testResult = { reached: 'identity', failure: 'refused' }
        await testWaiting()
        await waiting.getByText('注册被拒绝', { exact: true }).waitFor()
        state.testBusy = true
        await testWaiting()
        await page.getByText('另一项中继测试正在进行，请稍后再试。', { exact: true }).waitFor()
        expect(await waiting.locator('.relay-steps').count()).toBe(0)
        await page.getByRole('menuitem', { name: '测试', exact: true }).waitFor({ state: 'hidden' })
        const second = page.getByTestId('relay-own').nth(1)
        await second.getByRole('button', { name: '更多' }).click()
        await page.getByRole('menuitem', { name: '停用' }).last().click()
        await expect.poll(() => state.patched).toEqual([{ id: '2'.repeat(32), disabled: true }])
        await page.getByTestId('relay-own').nth(4).getByRole('button', { name: '更多' }).click()
        await page.getByRole('menuitem', { name: '从这台 Mac 移除' }).last().click()
        await page.getByRole('dialog').getByRole('button', { name: '移除', exact: true }).click()
        await expect.poll(() => state.deleted).toEqual(['5'.repeat(32)])
        // A saved address outside the book's grammar can only be removed.
        await page.getByTestId('relay-own').filter({ hasText: '地址无效' }).getByRole('button', { name: '更多' }).click()
        await page.getByRole('menuitem', { name: '从这台 Mac 移除' }).last().waitFor()
        expect(await page.getByRole('menuitem', { name: '测试' }).count()).toBe(0)
        expect(await page.getByRole('menuitem', { name: '启用' }).count()).toBe(0)
        await page.keyboard.press('Escape')

        // 添加转发服务 › 已有配置文件: a file that is not one is refused; a good one shows the check card, never the token.
        await page.getByRole('button', { name: '添加转发服务' }).click()
        const sheet = page.locator('.relay-add-dialog')
        await sheet.getByTestId('relay-ways').waitFor()
        await capture('relays-add-ways')
        expect(await sheet.getByRole('button', { name: /Cloudflare Workers/u }).getAttribute('aria-disabled')).toBeNull()
        // Cloudflare Workers: no pinned Wrangler version; login and deploy run inline in a Host-managed terminal right in the dialog.
        await sheet.getByRole('button', { name: /Cloudflare Workers/u }).click()
        await sheet.getByText('已登录可跳过').waitFor()
        expect(await sheet.getByText(/4\.164\.0|4\.175\.0|临时使用/u).count()).toBe(0)
        await sheet.getByText('wrangler login', { exact: true }).waitFor()
        await sheet.getByText('pnpm latch relay setup cloudflare --name relay', { exact: true }).waitFor()
        await sheet.getByRole('button', { name: '登录 Cloudflare', exact: true }).waitFor()
        await sheet.getByRole('button', { name: '开始部署并验收', exact: true }).waitFor()
        await capture('relays-cloudflare-ready')
        await sheet.getByLabel('名称').fill('new-relay')
        await sheet.getByText('pnpm latch relay setup cloudflare --name new-relay', { exact: true }).waitFor()
        // Run deploy inline: Host spawns setup.ts in Latch code root, streams live output, and marks verification passed on exit 0.
        await sheet.getByRole('button', { name: '开始部署并验收', exact: true }).click()
        const inlineTerminal = sheet.getByTestId('relay-setup-terminal')
        await inlineTerminal.waitFor()
        await inlineTerminal.getByText('验收已通过', { exact: true }).waitFor()
        expect(state.setupStarts.at(-1)).toMatchObject({ provider: 'cloudflare', action: 'deploy', name: 'new-relay' })
        await capture('relays-cloudflare-inline-terminal')
        await inlineTerminal.getByRole('button', { name: '收起', exact: true }).click()
        await inlineTerminal.waitFor({ state: 'detached' })
        await sheet.getByLabel('名称').fill('a'.repeat(40))
        expect(
          await sheet.locator('.relay-command code').evaluateAll(nodes => nodes.every(node => node.scrollWidth <= node.clientWidth)),
        ).toBe(true)
        await sheet.getByLabel('名称').fill('bad-')
        await sheet.getByText(/首尾不能是连字符/u).waitFor()
        expect(await sheet.getByText(/relay setup cloudflare/u).count()).toBe(0)
        await sheet.getByLabel('名称').fill('home')
        await sheet.getByText(/已找到同名配置/u).waitFor()
        expect(await sheet.getByText(/relay setup cloudflare/u).count()).toBe(0)
        expect(await sheet.getByText(/东京|新加坡|relay-edge/u).count()).toBe(0)
        const found = sheet.getByTestId('relay-found')
        await found.getByText(edgeHash, { exact: true }).waitFor()
        await sheet.getByTestId('relay-drop').getByText('或选择其他配置文件', { exact: true }).waitFor()
        await capture('relays-cloudflare')
        await found.getByRole('button', { name: '核对并连接' }).click()
        await sheet.getByTestId('relay-candidate').getByText('已包含', { exact: true }).waitFor()
        await capture('relays-check-card-found')
        await sheet.getByTestId('relay-candidate').getByRole('button', { name: '确认并连接' }).click()
        await sheet.getByRole('button', { name: '完成' }).click()
        // The Host reads the named legacy file and verifies its ID; the page only submits the selection.
        expect(state.posted.at(-1)).toMatchObject({ file: 'home', fileSource: 'legacy', fileRelayId: edge.relayId, fileIdentity })
        expect(state.posted.at(-1)).not.toHaveProperty('profile')
        state.posted.length = 0
        // 自己的服务器: interactive default command before filling fields, then one Mac setup command for automatic TLS, reverse-proxy or custom certificates.
        await page.getByRole('button', { name: '添加转发服务' }).click()
        await sheet.getByRole('button', { name: '自己的服务器' }).click()
        await sheet.getByText('pnpm latch relay setup linux', { exact: true }).waitFor()
        await capture('relays-server-guide')
        await sheet.getByLabel('服务器', { exact: true }).fill('me@relay.example.com')
        await sheet.getByText('pnpm latch relay setup linux --server me@relay.example.com', { exact: true }).waitFor()
        await sheet.getByLabel('服务器地址').fill('relay.example.com')
        await sheet
          .getByText('pnpm latch relay setup linux --server me@relay.example.com --domain relay.example.com', { exact: true })
          .waitFor()
        await capture('relays-server-auto')
        await sheet.getByRole('radio', { name: '反向代理' }).click()
        await sheet.getByLabel('内部监听端口').waitFor()
        await sheet
          .getByText('pnpm latch relay setup linux --server me@relay.example.com --domain relay.example.com --behind-proxy', {
            exact: true,
          })
          .waitFor()
        await capture('relays-server-proxy')
        await sheet.getByRole('radio', { name: '自有证书' }).click()
        await sheet.getByTestId('relay-command-preview').waitFor()
        await sheet.getByLabel('证书链').fill('/etc/ssl/relay/fullchain.pem')
        await sheet.getByLabel('私钥').fill('/etc/ssl/relay/key.pem')
        await sheet
          .getByText(
            'pnpm latch relay setup linux --server me@relay.example.com --domain relay.example.com --cert /etc/ssl/relay/fullchain.pem --key /etc/ssl/relay/key.pem',
            { exact: true },
          )
          .waitFor()
        await capture('relays-server')
        await sheet.getByRole('button', { name: '返回', exact: true }).click()
        await sheet.getByRole('button', { name: '已有配置文件' }).click()
        await sheet.getByTestId('relay-file-guide').getByText('pnpm latch relay setup linux', { exact: true }).waitFor()
        await capture('relays-file-guide')
        await sheet
          .getByTestId('relay-file')
          .setInputFiles({ name: 'x.json', mimeType: 'application/json', buffer: Buffer.from('{"version":9}') })
        await sheet.getByText('请选择由转发服务导出的连接配置。').waitFor()
        await capture('relays-file-rejected')
        await sheet.getByTestId('relay-file').setInputFiles({
          name: 'latch-relay.json',
          mimeType: 'application/json',
          buffer: Buffer.from(JSON.stringify({ version: 2, profile: edge })),
        })
        // A Workers relay file shows its relay key's short hash, the one the Mac's confirmation sheet shows.
        await sheet.getByTestId('relay-candidate').getByText(edgeHash, { exact: true }).waitFor()
        await capture('relays-check-card-edge')
        // Back to the ways and the file step again: the check card replaced it.
        await sheet.getByRole('button', { name: '返回', exact: true }).click()
        await sheet.getByRole('button', { name: '已有配置文件' }).click()
        await sheet.getByTestId('relay-file').setInputFiles({
          name: 'underscore.json',
          mimeType: 'application/json',
          buffer: Buffer.from(JSON.stringify({ version: 1, profile: { ...self, url: 'https://a_b.example/' } })),
        })
        await sheet.getByText('请选择由转发服务导出的连接配置。').waitFor()
        await sheet.getByTestId('relay-file').setInputFiles({
          name: 'latch-relay.json',
          mimeType: 'application/json',
          buffer: Buffer.from(JSON.stringify({ version: 1, profile: self })),
        })
        const card = sheet.getByTestId('relay-candidate')
        await card.getByText(keyHash, { exact: true }).waitFor()
        await card.getByText('已包含', { exact: true }).waitFor()
        expect((await sheet.innerText()).includes(self.registrationKey)).toBe(false)
        await capture('relays-check-card')
        await card.getByRole('button', { name: '确认并连接' }).click()
        await card.getByText('注册', { exact: true }).waitFor()
        await sheet.getByRole('button', { name: '完成' }).waitFor()
        expect(state.posted).toHaveLength(1)
        expect(state.posted[0]).toMatchObject({ profile: self, saveFile: true })
        await capture('relays-connected')
      } finally {
        await context.close()
      }
    })

  it('manages a discovered Worker on this Mac from the main list and can reconnect it from its preserved file', async () => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } })
    try {
      const page = await context.newPage()
      await enrollBrowser(page, host, { name: '本机 Workers', scopes: ['admin'] })
      const state = await scripted(page, true, [])
      await page.reload()
      await connected(page)
      await openEntry(page, '连接转发')
      const localFile = page.getByTestId('relay-local-file')
      await localFile.getByText('未添加', { exact: true }).waitFor()
      const address = localFile.getByText(new URL(edge.url).host, { exact: false }).first()
      await address.waitFor()
      const details = await address.boundingBox()
      const review = localFile.getByRole('button', { name: '核对并连接' })
      const action = await review.boundingBox()
      expect(details).not.toBeNull()
      expect(action).not.toBeNull()
      expect(action!.y).toBeGreaterThanOrEqual(details!.y + details!.height)
      expect(state.posted).toEqual([])
      expect(await page.getByTestId('relay-own').count()).toBe(0)
      const sheet = page.locator('.relay-add-dialog')
      await review.click()
      await sheet.getByTestId('relay-candidate').getByText(edgeHash, { exact: true }).waitFor()
      expect(state.posted).toHaveLength(0)
      await sheet.getByRole('button', { name: '关闭', exact: true }).click()
      await localFile.getByRole('button', { name: '更多' }).click()
      await page.getByRole('menuitem', { name: '从列表隐藏' }).click()
      await localFile.waitFor({ state: 'detached' })
      await page.getByRole('button', { name: '添加转发服务' }).click()
      await sheet.getByRole('button', { name: '已有配置文件' }).click()
      await sheet.getByTestId('relay-found').getByRole('button', { name: '核对并连接' }).click()
      await sheet.getByTestId('relay-candidate').getByText(edgeHash, { exact: true }).waitFor()
      await sheet.getByRole('button', { name: '确认并连接' }).click()
      await sheet.getByRole('button', { name: '完成' }).click()
      expect(state.posted).toEqual([
        { requestId: expect.any(String), file: 'home', fileSource: 'legacy', fileRelayId: edge.relayId, fileIdentity },
      ])
      const added = page.getByTestId('relay-own')
      await added.getByText('Cloudflare Workers', { exact: true }).waitFor()
      await added.getByRole('button', { name: '更多' }).click()
      await page.getByRole('menuitem', { name: '停用' }).click()
      await added.getByText('已停用', { exact: true }).waitFor()
      await added.getByRole('button', { name: '更多' }).click()
      await page.getByRole('menuitem', { name: '启用' }).click()
      await added.getByText('连接中', { exact: true }).waitFor()
      await added.getByRole('button', { name: '更多' }).click()
      await page.getByRole('menuitem', { name: '从这台 Mac 移除' }).click()
      await page.getByRole('dialog').getByRole('button', { name: '移除', exact: true }).click()
      await added.waitFor({ state: 'detached' })
      await page.reload()
      await connected(page)
      await openEntry(page, '连接转发')
      await page.getByRole('button', { name: '添加转发服务' }).click()
      await sheet.getByRole('button', { name: '已有配置文件' }).click()
      await sheet.getByTestId('relay-found').getByText(edgeHash, { exact: true }).waitFor()
      expect(await localFile.count()).toBe(0)
      expect(state.deleted).toEqual([edge.relayId])
      expect(state.patched).toEqual([
        { id: edge.relayId, disabled: true },
        { id: edge.relayId, disabled: false },
      ])
      expect(state.posted).toHaveLength(1)
    } finally {
      await context.close()
    }
  })

  it('shows a recovered add receipt without reviving a relay removed in the meantime', async () => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } })
    try {
      const page = await context.newPage()
      await enrollBrowser(page, host, { name: '中继回执', scopes: ['admin'] })
      const state = await scripted(page, true, [])
      state.dropAddResponse = true
      await page.reload()
      await connected(page)
      await openEntry(page, '连接转发')

      const localFile = page.getByTestId('relay-local-file')
      await localFile.getByRole('button', { name: '核对并连接' }).click()
      const sheet = page.locator('.relay-add-dialog')
      const candidate = sheet.getByTestId('relay-candidate')
      await candidate.getByRole('button', { name: '确认并连接' }).click()
      await candidate.getByText('添加结果待确认', { exact: true }).waitFor()
      expect(state.relays.map(relay => relay.relayId)).toEqual([edge.relayId])
      state.relays = []
      await sheet.getByRole('button', { name: '关闭', exact: true }).click()
      await page.getByRole('button', { name: '添加转发服务' }).click()
      await candidate.getByRole('button', { name: '重试', exact: true }).click()
      await candidate.getByText('本次添加已完成。该转发服务已从这台 Mac 移除。', { exact: true }).waitFor()
      expect(await candidate.locator('.relay-steps').count()).toBe(0)
      const { requestId } = state.posted[0] as { requestId: string }
      expect(state.posted).toEqual([
        { requestId, file: 'home', fileSource: 'legacy', fileRelayId: edge.relayId, fileIdentity },
        { requestId },
      ])

      await sheet.getByRole('button', { name: '完成' }).click()
      expect(await page.getByTestId('relay-own').count()).toBe(0)
      await page.getByRole('button', { name: '添加转发服务' }).click()
      await sheet.getByRole('button', { name: '已有配置文件' }).click()
      await sheet.getByTestId('relay-found').getByText(edgeHash, { exact: true }).waitFor()
      expect(await localFile.count()).toBe(0)
    } finally {
      await context.close()
    }
  })

  it('spaces a pending relay card above the add ways, shows its address on retry failure, and lets the user abandon it', async () => {
    const requestId = '11111111-2222-4333-8444-555555555555'
    for (const width of [390, 1440] as const) {
      const context = await browser.newContext({ viewport: { width, height: width === 390 ? 844 : 900 } })
      try {
        const page = await context.newPage()
        await enrollBrowser(page, host, { name: `待确认-${width}`, scopes: ['admin'] })
        const state = await scripted(page, true, [])
        state.pendingRelay = { requestId, url: 'https://203.0.113.10/', canRetry: true }
        state.failAddCode = 'native-relay-unconfirmed'
        await page.reload()
        await connected(page)
        await openEntry(page, '连接转发')

        const pendingRow = page.getByTestId('relay-pending-row')
        await pendingRow.getByText('203.0.113.10', { exact: true }).waitFor()
        await pendingRow.getByText('添加结果待确认', { exact: true }).waitFor()

        await page.getByRole('button', { name: '添加转发服务' }).click()
        const sheet = page.locator('.relay-add-dialog')
        const pendingCard = sheet.getByTestId('relay-pending-card')
        const ways = sheet.getByTestId('relay-ways')
        await pendingCard.getByText('上次的添加结果待确认', { exact: true }).waitFor()
        await pendingCard.getByText('203.0.113.10', { exact: true }).waitFor()
        const cardBox = await pendingCard.boundingBox()
        const waysBox = await ways.boundingBox()
        expect(cardBox).not.toBeNull()
        expect(waysBox).not.toBeNull()
        expect(waysBox!.y - (cardBox!.y + cardBox!.height)).toBeGreaterThanOrEqual(12)

        for (const colorScheme of ['light', 'dark'] as const) {
          await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' })
          await page.waitForTimeout(200)
          await page.screenshot({ path: `${OUTPUT}/relays-pending-ways-${width}-${colorScheme}.png`, animations: 'disabled' })
        }

        await pendingCard.getByRole('button', { name: '重试', exact: true }).click()
        const pendingProgress = sheet.getByTestId('relay-pending-progress')
        await pendingProgress.getByText('203.0.113.10', { exact: true }).waitFor()
        await pendingProgress.getByText('还无法确认中继可用。请核对地址、证书和注册令牌，然后继续验证。', { exact: true }).waitFor()
        await sheet.getByRole('button', { name: '返回', exact: true }).waitFor()

        for (const colorScheme of ['light', 'dark'] as const) {
          await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' })
          await page.waitForTimeout(200)
          await page.screenshot({ path: `${OUTPUT}/relays-pending-failed-${width}-${colorScheme}.png`, animations: 'disabled' })
        }

        await pendingProgress.getByRole('button', { name: '放弃', exact: true }).click()
        await pendingCard.waitFor({ state: 'detached' })
        await ways.waitFor()
        expect(state.abandoned).toEqual([requestId])
        await sheet.getByRole('button', { name: '关闭', exact: true }).click()
        expect(await pendingRow.count()).toBe(0)
        expect(await page.getByTestId('relay-local-file').getByRole('button', { name: '核对并连接' }).isEnabled()).toBe(true)
      } finally {
        await context.close()
      }
    }
  })

  it('shows the top-to-bottom priority hint and reorders relays by drag, keyboard and menu', async () => {
    const first = row('a'.repeat(32), 'connected', {
      url: 'https://latch-relay-ne.example.workers.dev/',
      kind: 'edge',
      latencyMs: 2840,
    })
    const second = row('b'.repeat(32), 'connected', {
      url: 'https://203.0.113.10/',
      kind: 'self',
      latencyMs: 84,
    })
    for (const width of [390, 1440] as const) {
      const context = await browser.newContext({ viewport: { width, height: width === 390 ? 844 : 900 } })
      try {
        const page = await context.newPage()
        await enrollBrowser(page, host, { name: `排序-${width}`, scopes: ['admin'] })
        const state = await scripted(page, true, [first, second])
        state.files = []
        await page.reload()
        await connected(page)
        await openEntry(page, '连接转发')

        const directRow = page.locator('.settings-card > .settings-row').first()
        // The order is the direct row's tooltip, not a line under the list.
        expect(await page.locator('.settings-caption').count()).toBe(0)
        expect(await tooltipText(page, directRow.locator('.settings-row-title'))).toBe(
          '始终先尝试直接连接；转发服务按从上到下的顺序优先连接，可拖动调整。',
        )
        await expect.poll(() => directRow.innerText()).toContain('直接连接')
        expect(await directRow.locator('.relay-row-grip').count()).toBe(0)
        const rows = page.getByTestId('relay-own')
        await expect.poll(() => rows.nth(0).innerText()).toContain('latch-relay-ne.example.workers.dev')
        await expect.poll(() => rows.nth(1).innerText()).toContain('203.0.113.10')
        // The section pushes in on a phone and rises into place on a desktop: measure the rows where they come to rest.
        await page.locator('.settings-page').evaluate(element =>
          Promise.all(
            element
              .getAnimations({ subtree: true })
              .filter(animation => animation.effect?.getComputedTiming().endTime !== Infinity)
              .map(animation => animation.finished.catch(() => undefined)),
          ),
        )

        // Drag the faster bare-IP server all the way toward 直接连接: it clamps below 直接连接 and lands at relay #1, never above 直接连接.
        const directBox = await directRow.boundingBox()
        const firstRelayBox = await rows.nth(0).boundingBox()
        const gripBox = await page.getByRole('button', { name: '调整 203.0.113.10 的顺序' }).boundingBox()
        expect(directBox).not.toBeNull()
        expect(firstRelayBox).not.toBeNull()
        expect(gripBox).not.toBeNull()
        await page.mouse.move(gripBox!.x + gripBox!.width / 2, gripBox!.y + gripBox!.height / 2)
        await page.mouse.down()
        await page.mouse.move(gripBox!.x + gripBox!.width / 2, directBox!.y + directBox!.height / 2, { steps: 6 })
        const draggedBox = await rows.nth(1).boundingBox()
        expect(draggedBox).not.toBeNull()
        expect(draggedBox!.y).toBeGreaterThanOrEqual(firstRelayBox!.y - 1)
        await page.mouse.up()
        await expect.poll(() => state.reordered).toEqual([[second.relayId, first.relayId]])
        await expect.poll(() => rows.nth(0).innerText()).toContain('203.0.113.10')
        await expect.poll(() => rows.nth(1).innerText()).toContain('latch-relay-ne.example.workers.dev')
        const directAfter = await directRow.boundingBox()
        const topRelayAfter = await rows.nth(0).boundingBox()
        expect(directAfter!.y + directAfter!.height).toBeLessThanOrEqual(topRelayAfter!.y + 1)

        for (const colorScheme of ['light', 'dark'] as const) {
          await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' })
          await page.waitForTimeout(200)
          await page.screenshot({ path: `${OUTPUT}/relays-reordered-${width}-${colorScheme}.png`, animations: 'disabled' })
        }

        // Keyboard ArrowDown on the top grip moves it down; ⋯ › 上移 moves it back to the top.
        await page.getByRole('button', { name: '调整 203.0.113.10 的顺序' }).focus()
        await page.keyboard.press('ArrowDown')
        await expect.poll(() => state.reordered).toHaveLength(2)
        expect(state.reordered[1]).toEqual([first.relayId, second.relayId])

        await rows.nth(1).getByRole('button', { name: '更多' }).click()
        await page.getByRole('menuitem', { name: '上移' }).click()
        await expect.poll(() => state.reordered).toHaveLength(3)
        expect(state.reordered[2]).toEqual([second.relayId, first.relayId])
      } finally {
        await context.close()
      }
    }
  })

  it('says 本地网络未允许 on the direct row: a button in the desktop app, the settings path in a browser', async () => {
    const shots = process.env.LATCH_LOCAL_NETWORK_SHOTS ?? OUTPUT
    await mkdir(shots, { recursive: true })
    for (const [local, place] of [
      [true, 'app'],
      [false, 'browser'],
    ] as const)
      for (const width of [390, 1440]) {
        const context = await browser.newContext({ viewport: { width, height: width === 390 ? 844 : 900 } })
        try {
          const page = await context.newPage()
          await enrollBrowser(page, host, { name: `本地网络-${place}-${width}`, scopes: ['admin'] })
          await scripted(page, local, [], true, 'denied')
          await page.reload()
          await connected(page)
          await openEntry(page, '连接转发')
          const hint = page.getByTestId('local-network-hint')
          await hint.getByText('本地网络未允许').waitFor()
          if (local) {
            const open = page.getByRole('link', { name: '打开系统设置' })
            expect(await open.getAttribute('href')).toBe('x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork')
          } else {
            await hint.getByText('系统设置 › 隐私与安全性 › 本地网络').waitFor()
            expect(await page.getByRole('link', { name: '打开系统设置' }).count()).toBe(0)
          }
          expect(await page.getByTestId('relay-direct').count()).toBe(0)
          for (const colorScheme of ['light', 'dark'] as const) {
            await page.emulateMedia({ colorScheme })
            await page.screenshot({ path: `${shots}/local-network-${place}-${width}-${colorScheme}.png`, animations: 'disabled' })
          }
        } finally {
          await context.close()
        }
      }
  })

  it('shows another admin device the list without any way to change it, and no relays at all as empty', async () => {
    const context = await browser.newContext({ viewport: { width: 1100, height: 800 } })
    try {
      const page = await context.newPage()
      await enrollBrowser(page, host, { name: '只读设备', scopes: ['admin'] })
      const state = await scripted(page, false, [row('2'.repeat(32), 'connected', { latencyMs: 38 })], false)
      await page.reload()
      await connected(page)
      await openEntry(page, '连接转发')
      const settings = page.locator('.settings-page')
      await settings.getByText('已连接 · 38 ms', { exact: true }).waitFor()
      await settings.getByTestId('relay-direct').getByText('未开启').waitFor()
      expect(await settings.getByRole('button', { name: '添加转发服务' }).count()).toBe(0)
      expect(await settings.getByRole('button', { name: '更多' }).count()).toBe(0)
      expect(state.fileReads).toBe(0)
      expect(await settings.getByTestId('relay-local-file').count()).toBe(0)
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme })
        await page.screenshot({ path: `${OUTPUT}/relays-read-only-1100-${colorScheme}.png`, animations: 'disabled' })
      }
    } finally {
      await context.close()
    }
    const empty = await browser.newContext({ viewport: { width: 390, height: 844 } })
    try {
      const page = await empty.newPage()
      await enrollBrowser(page, host, { name: '空的', scopes: ['admin'] })
      const state = await scripted(page, true, [])
      state.files = []
      await page.reload()
      await connected(page)
      await openEntry(page, '连接转发')
      await page.getByRole('button', { name: '添加转发服务' }).waitFor()
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme })
        await page.screenshot({ path: `${OUTPUT}/relays-empty-390-${colorScheme}.png`, animations: 'disabled' })
      }
    } finally {
      await empty.close()
    }
  })
})

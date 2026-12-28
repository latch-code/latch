// 检查更新 in the sidebar's foot (`shell/UpdateCheck.tsx`, `core/build.ts`): the page's build against the one the Host
// serves now and the one it started beside, the desktop app's own updater, and saved external Harnesses; one icon state
// and the actions it offers.
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HarnessInfo, TerminalSummary } from '@latch-code/protocol'
import {
  buildStatus,
  buildStatusWords,
  harnessUpdateItems,
  readServedBuild,
  type BuildStatus,
  type HarnessUpdateItem,
} from '../src/core/build.ts'
import { pageApi } from '../src/core/api.ts'
import { UpdateCheckBody } from '../src/shell/UpdateCheck.tsx'
import type { UpdateView } from '../src/core/shell.ts'
import { DETACHED, DetachedPlace } from '../src/panel/terminal/fills.ts'
import { commandRuns } from '../src/panel/terminal/runs.ts'

afterEach(() => {
  vi.unstubAllGlobals()
})

const page = '20261116T101500Z-abcdef'
const older = '20261115T080000Z-123456'
const newer = '20261116T120000Z-fedcba'
const status = (input: Partial<Parameters<typeof buildStatus>[0]>) =>
  buildStatus({ page, host: page, served: page, checking: false, ...input })
const release: NonNullable<UpdateView['release']> = {
  version: '0.2.0',
  publishedAt: '2026-11-12T00:00:00.000Z',
  notes: { 'zh-CN': '更快的启动。', en: 'Faster start.' },
  size: 52 * 1024 * 1024,
  plan: 'host',
  incompatiblePlugins: [],
}
const appView = (overrides: Partial<UpdateView>): UpdateView => ({
  state: 'idle',
  appVersion: '0.1.0',
  autoDownload: false,
  installAtQuit: false,
  heldPlugins: [],
  ...overrides,
})
const update = (overrides: Partial<UpdateView>) => ({
  view: appView(overrides),
  actions: { check() {}, download() {}, install() {}, cancelWaiting() {} },
})
const body = (
  value: BuildStatus,
  extra: {
    appUpdate?: ReturnType<typeof update>
    harnesses?: readonly HarnessUpdateItem[]
    restart?: () => void
    openAbout?: () => void
    openHarnesses?: () => void
    openAgent?: (id: string) => void
  } = {},
  place?: string,
) =>
  renderToStaticMarkup(
    createElement(
      DetachedPlace.Provider,
      { value: place },
      createElement(UpdateCheckBody, {
        status: value,
        computer: '这台 Mac',
        ...(place === undefined ? {} : { runPlace: { workspaceId: 'default' } }),
        ...extra,
      }),
    ),
  )

function harnessInfo(id: string, label: string, extra: Partial<HarnessInfo> = {}): HarnessInfo {
  return {
    id,
    editable: true,
    status: 'ready',
    modes: ['agent'],
    level: 'L3',
    capabilities: {
      display: { label, mark: id },
      permission: { enforcement: 'harness', rejectionNote: false },
      models: { owner: 'harness', catalogue: 'none', wires: [] },
      tools: { shell: true, fileMentions: true },
    },
    ...extra,
  }
}

describe('检查更新', () => {
  it('is quiet and names the build when page, Host and served page are the same', () => {
    const current = status({})
    expect(current).toEqual({ kind: 'current', build: page })
    expect(buildStatusWords(current)).toEqual({ tooltip: '已是最新 · 构建 abcdef', dot: false })
    expect(body(current)).toContain('已是最新')
    expect(body(current)).not.toContain('<button')
  })

  it('spins while it checks, whether the read, the desktop updater or a Harness check is still out', () => {
    expect(status({ checking: true }).kind).toBe('checking')
    expect(status({ harnessChecking: true }).kind).toBe('checking')
    expect(status({ app: { state: 'checking' } }).kind).toBe('checking')
    expect(buildStatusWords({ kind: 'checking' }).dot).toBe(false)
    // Existing Harness rows stay visible while rechecking so the popover does not collapse and jump back.
    const checkingWithHarnesses = body(
      { kind: 'checking' },
      {
        harnesses: harnessUpdateItems([
          harnessInfo('codex', 'Codex', { update: { current: '0.167.0', latest: '0.170.0', command: 'npm i -g @openai/codex@latest' } }),
        ]),
      },
      DETACHED,
    )
    expect(checkingWithHarnesses).toContain('正在检查')
    expect(checkingWithHarnesses).toContain('Codex')
    expect(checkingWithHarnesses).toContain('0.167.0 → 0.170.0')
  })

  it('offers a reload when the Host serves a newer page than this one, or started beside one', () => {
    for (const value of [status({ served: newer }), status({ host: newer, served: newer })]) {
      expect(value).toEqual({ kind: 'page' })
      expect(buildStatusWords(value).dot).toBe(true)
      expect(body(value)).toMatch(/有新版页面.*重新载入<\/button>/u)
    }
  })

  it('offers 重启 Latch only where the app on that Mac can restart its Host, and says how elsewhere', () => {
    const value = status({ host: older })
    expect(value).toEqual({ kind: 'host' })
    expect(buildStatusWords(value)).toEqual({ tooltip: 'Latch 服务是旧版本 · 重启 Latch', dot: true })
    const app = body(value, { restart: () => {} })
    expect(app).toContain('这台 Mac 上的 Latch 还是旧版本')
    expect(app).toMatch(/重启 Latch<\/button>/u)
    const browser = body(value)
    expect(browser).not.toMatch(/重启 Latch<\/button>/u)
    expect(browser).toContain('重启 Latch 后才能用新功能')
  })

  it('puts a release of the desktop app before anything about builds, and keeps it while a download or install failed', () => {
    for (const state of ['available', 'downloading', 'ready', 'waiting', 'installing'] as const) {
      const value = status({ host: older, app: { state, version: '0.2.0' } })
      expect(value).toEqual({ kind: 'app', version: '0.2.0' })
      expect(buildStatusWords(value)).toEqual({ tooltip: 'Latch 0.2.0 可更新', dot: true })
    }
    for (const failed of ['download', 'verify', 'install', 'gate'] as const)
      expect(status({ app: { state: 'failed', version: '0.2.0', failed } }).kind).toBe('app')
    // Nothing on its way: the builds decide.
    expect(status({ app: { state: 'up-to-date' } }).kind).toBe('current')
    expect(status({ app: { state: 'failed', failed: 'check' } }).kind).toBe('current')
    expect(status({ app: { state: 'failed', version: '0.2.0', failed: 'check' } }).kind).toBe('current')
  })

  it("moves the desktop app's release on inside the layer, with its notes, instead of sending the person to Settings", () => {
    const app = { kind: 'app', version: '0.2.0' } as const
    const available = body(app, { appUpdate: update({ state: 'available', release }), openAbout: () => {} })
    expect(available).toMatch(/Latch 0\.2\.0 可更新.*52 MB.*下载<\/button>/u)
    expect(available).not.toContain('查看</button>')
    expect(available).toMatch(/aria-label="更新日志".*更快的启动。/u)
    // What an install changes is said before the button that starts it.
    expect(available).toContain('包含 Latch 服务的更新')
    expect(body(app, { appUpdate: update({ state: 'available', release: { ...release, plan: 'app' } }) })).not.toContain(
      '包含 Latch 服务的更新',
    )
    const turnsOff = body(app, {
      appUpdate: update({ state: 'ready', release: { ...release, incompatiblePlugins: [{ id: 'daily', name: '日报' }] } }),
    })
    expect(turnsOff).toContain('这些插件与新版本不兼容，安装后会停用，资产保留：日报')

    const downloading = body(app, {
      appUpdate: update({ state: 'downloading', release, progress: { received: 26 * 1024 * 1024, total: 52 * 1024 * 1024 } }),
    })
    expect(downloading).toMatch(/正在下载 0\.2\.0.*26 MB \/ 52 MB/u)
    expect(downloading).toContain('role="meter"')
    expect(downloading).not.toContain('下载</button>')

    const ready = body(app, { appUpdate: update({ state: 'ready', release }) })
    expect(ready).toMatch(/0\.2\.0 已下载.*下次退出时安装<\/button>.*重启并安装<\/button>/u)
    const atQuit = body(app, { appUpdate: update({ state: 'ready', release, installAtQuit: true }) })
    expect(atQuit).toContain('将在下次退出 Latch 时安装')
    expect(atQuit).not.toContain('下次退出时安装</button>')

    const waiting = body(app, {
      appUpdate: update({
        state: 'waiting',
        release,
        waiting: { count: 2, running: 1, waiting: 1, unknown: 0, queued: 0, terminals: 0, services: 0 },
      }),
    })
    expect(waiting).toMatch(/等 2 项结束.*运行中 1 · 需要你处理 1.*取消<\/button>/u)

    const failed = body(app, { appUpdate: update({ state: 'failed', release, failure: { stage: 'download', code: 'network' } }) })
    expect(failed).toMatch(/下载中断，当前版本照常可用.*重试<\/button>/u)
  })

  it("links the running version's release from 已是最新, only where the app is a release", () => {
    const current = { kind: 'current', build: page } as const
    const release = body(current, { appUpdate: update({ state: 'up-to-date', appVersion: '0.1.1' }) })
    expect(release).toMatch(/href="https:\/\/github\.com\/latch-code\/latch\/releases\/tag\/v0\.1\.1"[^>]*>更新日志<\/a>/u)
    // A browser or a source run has no release of its own to point at.
    expect(body(current)).not.toContain('更新日志')
  })

  it('does not falsely flag headless or decoupled compatible-API remote Hosts as older than local Mac UI', () => {
    expect(status({ host: undefined, apiVersion: 1, uiMode: 'headless', remote: true })).toEqual({ kind: 'current', build: page })
    expect(status({ host: older, apiVersion: 1, uiMode: 'bundled', remote: true })).toEqual({ kind: 'current', build: page })
    expect(status({ host: newer, apiVersion: 1, uiMode: 'bundled', remote: true })).toEqual({ kind: 'current', build: page })
    expect(status({ host: undefined, apiVersion: 0, uiMode: 'headless', remote: true })).toEqual({ kind: 'host' })
  })

  it('compares nothing in a page without a build, and says when the served build could not be read', () => {
    expect(status({ page: '', host: undefined })).toEqual({ kind: 'dev' })
    expect(buildStatusWords({ kind: 'dev' }).dot).toBe(false)
    const failed = status({ served: null })
    expect(failed).toEqual({ kind: 'failed', build: page })
    expect(buildStatusWords(failed)).toEqual({ tooltip: '未能检查 · 构建 abcdef', dot: false })
    // Before the first read, nothing has failed.
    expect(status({ served: undefined }).kind).toBe('current')
  })

  it('reads the served build afresh and takes only a build ID', async () => {
    const calls: Array<[string, RequestInit | undefined]> = []
    const answer = (value: unknown, ok = true) =>
      vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
        calls.push([url, init])
        return { ok, json: async () => value }
      })
    answer({ build: newer })
    expect(await readServedBuild()).toBe(newer)
    expect(calls[0]![0]).toBe('/link/build.json')
    expect(calls[0]![1]).toMatchObject({ cache: 'no-store', credentials: 'same-origin' })
    expect(calls[0]![1]?.signal).toBeInstanceOf(AbortSignal)
    answer({ build: 'latest' })
    expect(await readServedBuild()).toBeNull()
    answer({ build: newer }, false)
    expect(await readServedBuild()).toBeNull()
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('offline')
    })
    expect(await readServedBuild()).toBeNull()
  })

  it('collects only editable Harnesses for admin devices, ordering blocking states before optional updates', () => {
    const list: HarnessInfo[] = [
      harnessInfo('standard', 'Latch 内置', { editable: undefined, update: { current: '0.1.0', latest: '0.2.0' } }),
      harnessInfo('codex', 'Codex', { update: { current: '0.167.0', latest: '0.170.0', command: 'npm i -g @openai/codex@latest' } }),
      harnessInfo('agy', 'Antigravity', {
        status: 'unavailable',
        statusReason: 'outdated',
        outdated: { need: '需要 1.5.8 或更高版本（当前 1.5.0）', upgrade: 'agy update' },
      }),
      harnessInfo('dsh', 'DeepSeek Harness', { status: 'unavailable', statusReason: 'moved' }),
    ]
    expect(harnessUpdateItems(list, false)).toEqual([])
    const items = harnessUpdateItems(list, true)
    expect(items.map(item => `${item.id}:${item.kind}`)).toEqual(['agy:outdated', 'dsh:moved', 'codex:update'])

    const current = status({})
    expect(buildStatusWords(current, [items[2]!])).toEqual({ tooltip: 'Codex 0.170.0 可更新', dot: true })
    expect(buildStatusWords(current, [items[0]!])).toEqual({ tooltip: 'Antigravity 需要升级', dot: true })
    expect(buildStatusWords(current, [items[1]!])).toEqual({ tooltip: 'DeepSeek Harness 需要确认新程序', dot: true })
    expect(buildStatusWords(current, [items[0]!, items[1]!])).toEqual({ tooltip: '2 个 Harness 需要处理', dot: true })
    expect(buildStatusWords(current, items)).toEqual({ tooltip: '3 个 Harness 可更新', dot: true })
    expect(buildStatusWords({ kind: 'page' }, [items[2]!])).toEqual({ tooltip: '有新版页面 · 重新载入 · 另有 1 个 Harness', dot: true })

    const html = body(current, {
      harnesses: items,
      openHarnesses: () => {},
      openAgent: () => {},
    })
    expect(html).toContain('已是最新')
    expect(html).toContain('0.167.0 → 0.170.0')
    expect(html).toContain('需要升级')
    expect(html).toContain('需要确认')
    expect(html).toContain('复制升级命令')
    expect(html).toMatch(/确认<\/button>/u)
    // Without Latch's terminals on this device, copy is the only action and it always shows.
    expect(html).not.toContain('更新 Codex')
    expect(html).not.toContain('全部更新')
    expect(html).not.toContain('data-quiet')
  })

  it('offers 更新 on each row with a command and 全部更新 for two or more, where this device has Latch terminals', () => {
    const list: HarnessInfo[] = [
      harnessInfo('codex', 'Codex', { update: { current: '0.167.0', latest: '0.170.0', command: 'npm i -g @openai/codex@latest' } }),
      harnessInfo('goose', 'goose', { update: { current: '1.57.0', latest: '1.61.1', command: 'brew upgrade block-goose-cli' } }),
      harnessInfo('qwen', 'Qwen Code', { update: { current: '0.26.8', latest: '0.27.4' } }),
      harnessInfo('dsh', 'DeepSeek Harness', { status: 'unavailable', statusReason: 'moved' }),
      harnessInfo('agy', 'Antigravity', {
        status: 'unavailable',
        statusReason: 'outdated',
        outdated: { need: '需要 1.5.8 或更高版本（当前 1.5.0）', upgrade: 'agy update' },
      }),
    ]
    const items = harnessUpdateItems(list, true)
    const html = body(status({}), { harnesses: items, openAgent: () => {} }, DETACHED)
    expect(html).toContain('1.57.0 → 1.61.1')
    for (const name of ['Codex', 'goose', 'Antigravity']) expect(html).toContain(`aria-label="更新 ${name}"`)
    // No command, or a moved binary: nothing to run.
    expect(html).not.toContain('更新 Qwen Code')
    expect(html).not.toContain('更新 DeepSeek Harness')
    expect(html).toMatch(/全部更新<\/span><\/button>|全部更新<\/button>/u)
    // Copy stays reachable beside 更新, quiet until hover or focus.
    expect(html.match(/复制升级命令/gu)?.length).toBeGreaterThanOrEqual(3)
    expect(html).toContain('data-quiet="true"')

    // The exact line each runs is on its hover; 全部更新 joins them with `;`, each command once.
    expect(html).toContain('agy update; npm i -g @openai/codex@latest; brew upgrade block-goose-cli')
    const twice = harnessUpdateItems(
      [
        list[0]!,
        harnessInfo('codex-work', 'Codex 工作', {
          update: { current: '0.167.0', latest: '0.170.0', command: 'npm i -g @openai/codex@latest' },
        }),
      ],
      true,
    )
    const shared = body(status({}), { harnesses: twice }, DETACHED)
    expect(shared).toContain('全部更新')
    expect(shared).not.toContain('npm i -g @openai/codex@latest; npm i -g @openai/codex@latest')

    const one = body(status({}), { harnesses: harnessUpdateItems([list[0]!], true) }, DETACHED)
    expect(one).toContain('更新 Codex')
    expect(one).not.toContain('全部更新')
  })

  it('runs 「更新」 out of view via the Host update terminal and, when the Harness still needs it, says so beside 「查看输出」', async () => {
    const terminal = (status: TerminalSummary['status'], exitCode?: number): TerminalSummary & { workspaceId: string } => ({
      id: 't1',
      workspaceId: 'default',
      shell: 'zsh',
      folder: 'default',
      cols: 80,
      rows: 24,
      status,
      ...(exitCode === undefined ? {} : { exitCode }),
      busy: status === 'running',
      services: [],
      sizeOwner: true,
      createdAt: '2026-12-04T00:00:00.000Z',
    })
    let listed = [terminal('running')]
    const asked: string[] = []
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      asked.push(`${init?.method ?? 'GET'} ${url}`)
      const body =
        url.endsWith('/harnesses/update-terminal') && init?.method === 'POST'
          ? { terminal: listed[0], keys: ['codex'] }
          : { terminals: listed }
      return Response.json(body)
    })
    const items = harnessUpdateItems(
      [harnessInfo('codex', 'Codex', { update: { current: '0.167.0', latest: '0.170.0', command: 'npm i -g @openai/codex@latest' } })],
      true,
    )
    await commandRuns.run(pageApi, {
      place: { workspaceId: 'default' },
      title: 'Codex',
      keys: ['codex'],
      onFinished: async () => ['codex'],
    })
    // Host starts the update terminal directly: no bracketed-paste wait or client input call.
    expect(asked).toEqual(['POST /link/api/harnesses/update-terminal'])
    const running = body(status({}), { harnesses: items }, DETACHED)
    expect(running).toContain('aria-label="查看输出"')
    expect(running).not.toContain('未能更新')
    listed = [terminal('exited', 1)]
    await commandRuns.poll()
    await vi.waitFor(() => expect(commandRuns.failed(pageApi, 'codex')).toBe(true))
    const failed = body(status({}), { harnesses: items }, DETACHED)
    expect(failed).toMatch(/data-failed="true">未能更新</u)
    expect(failed).toContain('aria-label="查看输出"')
    expect(failed).toContain('aria-label="更新 Codex"')
    // A later check that no longer lists it: the kept terminal goes.
    commandRuns.settle(pageApi, [])
    expect(commandRuns.failed(pageApi, 'codex')).toBe(false)
    expect(asked.at(-1)).toBe('POST /link/api/workspaces/default/terminals/t1/close')
  })

  it('never offers to run a command that could not be typed in as one plain line', () => {
    const items = harnessUpdateItems(
      [harnessInfo('codex', 'Codex', { update: { current: '0.1.0', latest: '0.2.0', command: 'npm i -g x\nrm -rf ~' } })],
      true,
    )
    const html = body(status({}), { harnesses: items }, DETACHED)
    expect(html).not.toContain('更新 Codex')
    expect(html).toContain('复制升级命令')
  })
})

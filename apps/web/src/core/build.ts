import { HOST_API_VERSION, type HarnessInfo, type HostUiMode } from '@latch-code/protocol'
import { LATCH_COMMAND } from './commands.ts'
import type { UpdateState } from './shell.ts'
import { defineCopy, plural } from './i18n.ts'

const COPY = defineCopy(
  {
    oldTitle: (computer: string) => `${computer} 上的 Latch 还是旧版本`,
    oldLabel: '重启 Latch 后才能用新功能',
    oldRemoteLabel: '重启远端 Latch 后才能用新功能',
    restart: (computer: string) =>
      `在 ${computer} 上停止 Latch 服务；开发确认组件更新后运行 ${LATCH_COMMAND} presence repin；再启动 Latch。`,
    restartHeadless: (computer: string) => `在 ${computer} 上运行 ${LATCH_COMMAND} host restart（或停止 Latch 服务后重新启动）。`,
    restartRemote: '点「重启远端 Latch」。有会话在运行、等你处理或终端在跑命令时，会先提示确认。',
    restartHere: '点「重启 Latch」。有会话在运行或等你审批时，要等它们结束才会重启。',
    checking: '正在检查更新…',
    version: (version: string) => `Latch ${version} 可更新`,
    available: 'Latch 有更新',
    newPage: '有新版页面 · 重新载入',
    oldService: 'Latch 服务是旧版本 · 重启 Latch',
    development: '检查更新 · 开发运行，无构建号',
    failed: (build: string) => `未能检查 · 构建 ${build}`,
    current: (build: string) => `已是最新 · 构建 ${build}`,
    harnessUpdate: (name: string, version: string) => `${name} ${version} 可更新`,
    harnessOutdated: (name: string) => `${name} 需要升级`,
    harnessMoved: (name: string) => `${name} 需要确认新程序`,
    harnessesAvailable: (count: number) => `${count} 个 Harness 可更新`,
    harnessesAttention: (count: number) => `${count} 个 Harness 需要处理`,
    withHarnesses: (base: string, count: number) => `${base} · 另有 ${count} 个 Harness`,
  },
  {
    oldTitle: (computer: string) => `Latch on ${computer} is out of date`,
    oldLabel: 'Restart Latch to use new features',
    oldRemoteLabel: 'Restart remote Latch to use new features',
    restart: (computer: string) =>
      `Stop the Latch service on ${computer}. If you updated the development confirmation helper, run ${LATCH_COMMAND} presence repin. Then start Latch again.`,
    restartHeadless: (computer: string) =>
      `Run ${LATCH_COMMAND} host restart on ${computer} (or stop the Latch service and start it again).`,
    restartRemote:
      'Press Restart remote Latch. If sessions or terminal commands are still active, Latch asks for confirmation before restarting.',
    restartHere: 'Press Restart Latch. While a session is running or waiting for your approval, the restart waits until it ends.',
    checking: 'Checking for updates…',
    version: (version: string) => `Latch ${version} available`,
    available: 'Latch update available',
    newPage: 'New page version · Reload',
    oldService: 'Latch service is out of date · Restart Latch',
    development: 'Check for updates · Development build, no build number',
    failed: (build: string) => `Couldn’t check for updates · Build ${build}`,
    current: (build: string) => `Up to date · Build ${build}`,
    harnessUpdate: (name: string, version: string) => `${name} ${version} available`,
    harnessOutdated: (name: string) => `${name} needs an update`,
    harnessMoved: (name: string) => `${name} needs confirmation`,
    harnessesAvailable: (count: number) => plural(count, { one: '{n} harness update available', other: '{n} harness updates available' }),
    harnessesAttention: (count: number) => plural(count, { one: '{n} harness needs attention', other: '{n} harnesses need attention' }),
    withHarnesses: (base: string, count: number) => `${base} · +${plural(count, { one: '{n} harness', other: '{n} harnesses' })}`,
  },
)

declare const __LATCH_BUILD__: string | undefined

/** This page's build ID (vite.config.ts); empty in the development server and in tests. */
export const PAGE_BUILD = typeof __LATCH_BUILD__ === 'string' ? __LATCH_BUILD__ : ''

/** A build ID as `vite.config.ts` writes it: its UTC time, then six hex digits. */
const BUILD_ID = /^\d{8}T\d{6}Z-[0-9a-f]{6}$/u

/**
 * Whether the Host is running an older build than this page: it reports the build of the page that was there when it
 * started (`AppSnapshot.build`), and a Host from before builds were reported reports none. Decoupled Hosts (headless
 * Linux Host Servers and remote Hosts whose UI is served locally by Mac Desktop) negotiate compatibility by
 * `apiVersion` instead of comparing static UI build timestamps.
 */
export function hostIsOlder(
  hostBuild: string | undefined,
  pageBuild: string = PAGE_BUILD,
  options?: { apiVersion?: number | undefined; uiMode?: HostUiMode | undefined; remote?: boolean | undefined },
): boolean {
  if (options?.apiVersion !== undefined) {
    if (options.apiVersion < HOST_API_VERSION) return true
    if (options.uiMode === 'headless' || options.remote) return false
  }
  if (!pageBuild) return false
  if (hostBuild === undefined) return true
  return hostBuild !== pageBuild && hostBuild < pageBuild
}

/**
 * The notice's words for `computer` (`computerLabel`): what, what to do, and how behind ⓘ. Where the notice carries
 * 「重启 Latch」 (`canRestart`, the desktop app on that computer) or 「重启远端 Latch」 (`canRemoteRestart`, an SSH-managed
 * computer) the how is that button; headless hosts without remote control show CLI steps instead of macOS helper instructions.
 */
export function oldHostWords(
  computer: string,
  canRestart = false,
  options?: { headless?: boolean; canRemoteRestart?: boolean },
): { title: string; label: string; detail: string } {
  if (options?.canRemoteRestart) {
    return {
      title: COPY.oldTitle(computer),
      label: COPY.oldRemoteLabel,
      detail: COPY.restartRemote,
    }
  }
  return {
    title: COPY.oldTitle(computer),
    label: COPY.oldLabel,
    detail: canRestart ? COPY.restartHere : options?.headless ? COPY.restartHeadless(computer) : COPY.restart(computer),
  }
}

/**
 * The build of the page the Host serves now (`build.json` beside it, read again on every call): a rebuild since this
 * page loaded shows here. Null when it cannot be read or is not a build ID.
 */
export async function readServedBuild(): Promise<string | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 10_000)
  try {
    const response = await fetch('/link/build.json', { cache: 'no-store', credentials: 'same-origin', signal: controller.signal })
    if (!response.ok) return null
    const value = ((await response.json()) as { build?: unknown }).build
    return typeof value === 'string' && BUILD_ID.test(value) ? value : null
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/** A build ID as people read it: its random part. */
export function shortBuild(id: string): string {
  return id.slice(id.lastIndexOf('-') + 1)
}

/**
 * What 检查更新 found. `app`: the desktop app's own updater has a release (moved on where it is shown); `page`: the Host
 * serves a newer page than this one (reload); `host`: this page is newer than the Host (restart Latch); `dev`: a page
 * without a build ID, nothing to compare; `failed`: the served build could not be read.
 */
export type BuildStatus =
  | { kind: 'checking' }
  | { kind: 'app'; version: string | undefined }
  | { kind: 'page' }
  | { kind: 'host' }
  | { kind: 'current'; build: string }
  | { kind: 'dev' }
  | { kind: 'failed'; build: string }

/** One saved, enabled external Harness with a newer release or a binary state that needs action. */
export type HarnessUpdateItem =
  | {
      id: string
      name: string
      mark?: string
      kind: 'outdated'
      need: string
      command: string
    }
  | {
      id: string
      name: string
      mark?: string
      kind: 'moved'
    }
  | {
      id: string
      name: string
      mark?: string
      kind: 'update'
      current: string
      latest: string
      command?: string
    }

const HARNESS_ORDER: Record<HarnessUpdateItem['kind'], number> = { outdated: 0, moved: 1, update: 2 }

/**
 * External Harnesses on this Host that have an update or need upgrade/confirmation, ordered with blocking states first.
 * Only a device that manages the Host (`canManage`) sees them; turned-off definitions are not in `harnesses`.
 */
export function harnessUpdateItems(harnesses: readonly HarnessInfo[] | undefined, canManage = true): HarnessUpdateItem[] {
  if (!canManage || !harnesses) return []
  const items: HarnessUpdateItem[] = []
  for (const harness of harnesses) {
    if (!harness.editable) continue
    const name = harness.capabilities.display.label || harness.id
    const mark = harness.capabilities.display.mark
    if (harness.outdated) {
      items.push({
        id: harness.id,
        name,
        ...(mark ? { mark } : {}),
        kind: 'outdated',
        need: harness.outdated.need,
        command: harness.outdated.upgrade,
      })
    } else if (harness.statusReason === 'moved') {
      items.push({ id: harness.id, name, ...(mark ? { mark } : {}), kind: 'moved' })
    } else if (harness.update) {
      items.push({
        id: harness.id,
        name,
        ...(mark ? { mark } : {}),
        kind: 'update',
        current: harness.update.current,
        latest: harness.update.latest,
        ...(harness.update.command ? { command: harness.update.command } : {}),
      })
    }
  }
  return items.toSorted((a, b) => HARNESS_ORDER[a.kind] - HARNESS_ORDER[b.kind])
}

/** The desktop updater's states that hold a release on its way to being installed. */
const APP_RELEASE: ReadonlySet<UpdateState> = new Set(['available', 'downloading', 'ready', 'waiting', 'installing'])

/**
 * The desktop updater as 检查更新 reads it. A release whose download or install failed is still that release, with the
 * retry beside it; a check that failed found nothing, and the builds decide.
 */
export interface AppUpdateStatus {
  state: UpdateState
  version?: string | undefined
  failed?: 'check' | 'download' | 'verify' | 'install' | 'gate' | undefined
}

function appHasRelease(app: AppUpdateStatus): boolean {
  if (APP_RELEASE.has(app.state)) return true
  return app.state === 'failed' && app.version !== undefined && app.failed !== undefined && app.failed !== 'check'
}

/**
 * One answer from the three builds and the desktop updater. `served` is undefined before the first read, null when it
 * failed. A newer page wins over an older Host: after the reload the page itself says the Host is older.
 */
export function buildStatus(input: {
  page: string
  host: string | undefined
  served: string | null | undefined
  checking: boolean
  harnessChecking?: boolean | undefined
  app?: AppUpdateStatus | null | undefined
  apiVersion?: number | undefined
  uiMode?: HostUiMode | undefined
  remote?: boolean | undefined
}): BuildStatus {
  const { page, host, served, app, apiVersion, uiMode, remote } = input
  if (input.checking || input.harnessChecking || app?.state === 'checking') return { kind: 'checking' }
  if (app && appHasRelease(app)) return { kind: 'app', version: app.version }
  if (!page) return { kind: 'dev' }
  const decoupled = apiVersion !== undefined && (uiMode === 'headless' || remote === true)
  if ((served && served > page) || (!decoupled && host && host > page)) return { kind: 'page' }
  if (hostIsOlder(host, page, { apiVersion, uiMode, remote })) return { kind: 'host' }
  if (served === null) return { kind: 'failed', build: page }
  return { kind: 'current', build: page }
}

function harnessWords(harnesses: readonly HarnessUpdateItem[]): string {
  if (harnesses.length === 1) {
    const item = harnesses[0]!
    if (item.kind === 'outdated') return COPY.harnessOutdated(item.name)
    if (item.kind === 'moved') return COPY.harnessMoved(item.name)
    return COPY.harnessUpdate(item.name, item.latest)
  }
  return harnesses.every(item => item.kind !== 'update')
    ? COPY.harnessesAttention(harnesses.length)
    : COPY.harnessesAvailable(harnesses.length)
}

/** The icon's tooltip for a status; the ones that ask for something carry the dot. */
export function buildStatusWords(status: BuildStatus, harnesses: readonly HarnessUpdateItem[] = []): { tooltip: string; dot: boolean } {
  if (status.kind === 'checking') return { tooltip: COPY.checking, dot: false }
  const base = ((): { tooltip: string; dot: boolean } => {
    switch (status.kind) {
      case 'app':
        return { tooltip: status.version ? COPY.version(status.version) : COPY.available, dot: true }
      case 'page':
        return { tooltip: COPY.newPage, dot: true }
      case 'host':
        return { tooltip: COPY.oldService, dot: true }
      case 'dev':
        return { tooltip: COPY.development, dot: false }
      case 'failed':
        return { tooltip: COPY.failed(shortBuild(status.build)), dot: false }
      case 'current':
        return { tooltip: COPY.current(shortBuild(status.build)), dot: false }
    }
  })()
  if (harnesses.length === 0) return base
  if (base.dot) return { tooltip: COPY.withHarnesses(base.tooltip, harnesses.length), dot: true }
  return { tooltip: harnessWords(harnesses), dot: true }
}

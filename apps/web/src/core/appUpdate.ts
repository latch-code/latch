import { defineCopy, formatNumber, plural } from './i18n.ts'
import type { UpdateView } from './shell.ts'

// The desktop app's own update in words, shared by Settings › 关于 and 检查更新 (apps/desktop/src/updater.cjs decides the
// state; these only name it).
export const UPDATE_COPY = defineCopy(
  {
    versions: '版本',
    app: 'Latch 应用',
    hostHere: '这台 Mac',
    hostOn: (name: string) => name,
    older: '版本较旧',
    olderDetail: '在那台电脑上更新 Latch。这台 Mac 不会替它更新或重启。',
    updates: '更新',
    check: '检查更新',
    checking: '正在检查…',
    notChecked: '尚未检查',
    upToDate: '已是最新版本',
    checkedAt: (when: string) => `检查于 ${when}`,
    newVersion: (version: string) => `新版本 ${version}`,
    download: '下载',
    downloading: (version: string) => `正在下载 ${version}`,
    progress: (received: string, total: string) => `${received} / ${total}`,
    ready: (version: string) => `${version} 已下载`,
    restartInstall: '重启并安装',
    later: '稍后',
    atQuit: '下次退出时安装',
    atQuitChosen: '将在下次退出 Latch 时安装',
    appOnly: '只重启 Latch 应用，会话不受影响',
    hostChange: '包含 Latch 服务的更新',
    hostChangeDetail:
      '安装前会等这台 Mac 上运行中、需要你处理和结果未知的会话、排队的消息与终端里的命令结束；等待期间不能开始新会话。安装后数据目录不变。',
    waiting: (count: number) => `等 ${count} 项结束`,
    waitingDetail: (counts: NonNullable<UpdateView['waiting']>) =>
      [
        counts.running && `运行中 ${counts.running}`,
        counts.waiting && `需要你处理 ${counts.waiting}`,
        counts.unknown && `结果未知 ${counts.unknown}`,
        counts.queued && `排队 ${counts.queued}`,
        counts.terminals && `终端命令 ${counts.terminals}`,
        counts.backgroundTasks && `后台任务 ${counts.backgroundTasks}`,
        counts.services && `本地服务 ${counts.services}（随终端结束）`,
        counts.backgroundCommands && `后台命令 ${counts.backgroundCommands}（随安装结束）`,
      ]
        .filter(Boolean)
        .join(' · '),
    view: '查看会话',
    hide: '收起',
    cancel: '取消',
    installing: '正在安装…',
    retry: '重试',
    notes: (version: string) => `${version} 更新日志`,
    changelog: '更新日志',
    autoDownload: '自动下载更新',
    autoDownloadDetail: '在后台下载，安装前仍会问你',
    incompatible: (names: string) => `这些插件与新版本不兼容，安装后会停用，资产保留：${names}`,
    held: (names: string) => `更新后已停用不兼容的插件：${names}。资产仍保留，更新插件后可在「插件」中重新启用。`,
    unsupported: '不支持自动更新',
    reason: {
      development: '源码运行，不支持自动更新',
      'not-configured': '这个版本没有配置更新来源',
      unsigned: '这个版本没有签名，macOS 不允许它自行安装更新',
      platform: '目前只在 macOS 上支持自动更新',
    },
    failed: {
      check: '无法检查更新，当前版本照常可用',
      untrusted: '更新信息无法验证，已忽略',
      download: '下载中断，当前版本照常可用',
      verify: '下载的文件校验失败，已删除，没有安装',
      install: '安装没有完成，当前版本照常可用，数据未改动',
      installDetail: '可以重试；仍失败时，退出 Latch 后重新打开再试。',
      hostExternal: '这台 Mac 的 Latch 服务不是由 Latch 应用启动的，请在启动它的终端停止后再安装',
      hostUnreachable: '无法联系这台 Mac 的 Latch 服务，没有安装',
    },
  },
  {
    versions: 'Versions',
    app: 'Latch app',
    hostHere: 'This Mac',
    hostOn: (name: string) => name,
    older: 'Older version',
    olderDetail: 'Open Latch on that computer to update it there.',
    updates: 'Updates',
    check: 'Check for updates',
    checking: 'Checking…',
    notChecked: 'Not checked yet',
    upToDate: 'Up to date',
    checkedAt: (when: string) => `Checked ${when}`,
    newVersion: (version: string) => `Version ${version} is available`,
    download: 'Download',
    downloading: (version: string) => `Downloading ${version}`,
    progress: (received: string, total: string) => `${received} / ${total}`,
    ready: (version: string) => `${version} downloaded`,
    restartInstall: 'Restart and install',
    later: 'Later',
    atQuit: 'Install on quit',
    atQuitChosen: 'Will install the next time you quit Latch',
    appOnly: 'Latch will restart. Sessions will continue.',
    hostChange: 'This update includes the Latch service',
    hostChangeDetail:
      'Installation waits for running sessions, pending decisions, unknown results, queued messages and terminal commands on this Mac. New sessions are paused while you wait. Installation keeps your data directory.',
    waiting: (count: number) => plural(count, { one: 'Waiting for {n} item to finish', other: 'Waiting for {n} items to finish' }),
    waitingDetail: (counts: NonNullable<UpdateView['waiting']>) =>
      [
        counts.running && `${formatNumber(counts.running)} running`,
        counts.waiting && `${formatNumber(counts.waiting)} waiting for you`,
        counts.unknown && `${formatNumber(counts.unknown)} unresolved`,
        counts.queued && `${formatNumber(counts.queued)} queued`,
        counts.terminals && plural(counts.terminals, { one: '{n} terminal command', other: '{n} terminal commands' }),
        counts.backgroundTasks && plural(counts.backgroundTasks, { one: '{n} background task', other: '{n} background tasks' }),
        counts.services
          && plural(counts.services, {
            one: '{n} local service ends with the terminal',
            other: '{n} local services end with the terminal',
          }),
        counts.backgroundCommands
          && plural(counts.backgroundCommands, {
            one: '{n} background command ends with the install',
            other: '{n} background commands end with the install',
          }),
      ]
        .filter(Boolean)
        .join(' · '),
    view: 'View sessions',
    hide: 'Show less',
    cancel: 'Cancel',
    installing: 'Installing…',
    retry: 'Retry',
    notes: (version: string) => `${version} release notes`,
    changelog: 'Release notes',
    autoDownload: 'Download updates automatically',
    autoDownloadDetail: 'Downloads run in the background. You confirm each installation.',
    incompatible: (names: string) => `The update will turn off these incompatible plugins and keep their assets: ${names}`,
    held: (names: string) =>
      `The update turned off these incompatible plugins and kept their assets: ${names}. Update them, then turn them back on in Plugins.`,
    unsupported: 'Automatic updates are unavailable',
    reason: {
      development: 'Updates are unavailable when running from source',
      'not-configured': 'This version has no configured update source',
      unsigned: 'macOS requires a signed app to install updates',
      platform: 'Automatic updates are available on macOS',
    },
    failed: {
      check: 'Couldn’t check for updates. You can keep using this version.',
      untrusted: 'Update details could not be verified and were ignored.',
      download: 'The download was interrupted. You can keep using this version.',
      verify: 'Verification failed. The downloaded file was removed and the update was skipped.',
      install: 'The update didn’t finish. The current version and your data are available.',
      installDetail: 'Try again. If installation still fails, quit Latch and reopen it.',
      hostExternal:
        'This Mac’s Latch service was started outside the app. Stop it in the terminal where it’s running, then install the update.',
      hostUnreachable: 'Installation stopped because this Mac’s Latch service could not be reached.',
    },
  },
)

export interface UpdateActions {
  check(): void
  download(): void
  install(when: 'now' | 'at-quit'): void
  cancelWaiting(): void
  setAutoDownload(enabled: boolean): void
}

const UNTRUSTED = new Set(['signature', 'feed-format', 'no-asset', 'asset-url'])

/** The failure in a few words, with the detail behind ⓘ for an install that did not finish. */
export function failureText(failure: NonNullable<UpdateView['failure']>): { text: string; detail?: string } {
  const copy = UPDATE_COPY.failed
  if (failure.code === 'host-external') return { text: copy.hostExternal }
  if (failure.code === 'host-unreachable') return { text: copy.hostUnreachable }
  if (failure.stage === 'check') return { text: UNTRUSTED.has(failure.code) ? copy.untrusted : copy.check }
  if (failure.stage === 'download') return { text: copy.download }
  if (failure.stage === 'verify') return { text: copy.verify }
  return { text: copy.install, detail: copy.installDetail }
}

/**
 * What 重试 does after a failure. A file that failed verification is not fetched again as it was: the retry reads the
 * feed again first.
 */
export function retryUpdate(view: UpdateView, actions: Pick<UpdateActions, 'check' | 'download' | 'install'>): () => void {
  const stage = view.failure?.stage ?? 'check'
  return stage === 'check' || stage === 'verify' ? actions.check : stage === 'download' ? actions.download : () => actions.install('now')
}

/** Where a download stands, in bytes: what main last reported, against the release's size until it reports a total. */
export function downloadProgress(view: UpdateView): { received: number; total: number } {
  return { received: view.progress?.received ?? 0, total: view.progress?.total ?? view.release?.size ?? 0 }
}

/** The public page of one version's release, with everything it changed. */
export function releasePage(version: string): string {
  return `https://github.com/latch-code/latch/releases/tag/v${encodeURIComponent(version)}`
}

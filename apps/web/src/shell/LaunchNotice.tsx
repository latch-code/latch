import { useState } from 'react'
import { isLocalListener, type AppSnapshot, type HostView } from '@latch-code/protocol'
import { InlineNotice } from '@latch-code/ui'
import { Banner } from '../components/Banner.tsx'
import { defineCopy } from '../core/i18n.ts'
import { storageScope, type HostRef } from '../core/apiHost.ts'
import { DEVELOPMENT_PROFILE, isInstalledDistribution, localLatchCommand, shellWord } from '../core/commands.ts'
import { useApi } from '../core/hostScope.tsx'
import { storageGet, storageSet } from '../preferences.ts'

const COPY = defineCopy(
  {
    flags: (flags: string[]) => `这次启动的 ${flags.join('、')} 没有生效`,
    environment: '这次启动时环境变量里的 Latch 服务设置没有生效',
    both: (flags: string[]) => `这次启动的 ${flags.join('、')} 和环境变量里的 Latch 服务设置没有生效`,
    why: (stop: string) => `，因为 Latch 服务已经在运行。先运行 ${stop}，再启动 Latch，新的设置才会生效。`,
    whyInstalled: (stop: string) => `，因为 Latch 服务已经在运行。先在终端运行 ${stop}，再重新打开 Latch，新的设置才会生效。`,
    close: '关闭提示',
    release: '当前连接的是正式版服务，源码版服务没有启动。',
    other: '当前连接的是另一构建的服务，本次构建没有启动。',
    separate: '要同时运行，请用 pnpm desktop:dev。',
    switch: '要切换构建，请先退出开发窗口并运行 pnpm stop -- --dev。',
  },
  {
    flags: (flags: string[]) => `${flags.join(', ')} from this launch did not apply`,
    environment: 'Latch service settings from the environment did not apply to this launch',
    both: (flags: string[]) => `${flags.join(', ')} and Latch service settings from the environment did not apply to this launch`,
    why: (stop: string) => ` because the Latch service was already running. Run ${stop}, then start Latch again to use them.`,
    whyInstalled: (stop: string) =>
      ` because the Latch service was already running. Run ${stop} in Terminal, then reopen Latch to use them.`,
    close: 'Dismiss notice',
    release: 'Connected to the release service. The service from this checkout did not start.',
    other: 'Connected to another build of the service. This build did not start.',
    separate: 'Use pnpm desktop:dev to run both.',
    switch: 'To switch builds, quit the development app and run pnpm stop -- --dev.',
  },
)

/**
 * The stop that ends this Latch 服务 and no other: by its data directory when the Host names it, since another one
 * (the default) may run beside it and a bare `pnpm stop` stops that one instead.
 */
export const stopCommand = (dataDir: string | undefined) => {
  if (isInstalledDistribution()) {
    const command = `${localLatchCommand()} stop`
    return dataDir ? `${command} --data-dir ${shellWord(dataDir)}` : command
  }
  if (DEVELOPMENT_PROFILE) return dataDir ? `pnpm stop -- --dev --data-dir ${shellWord(dataDir)}` : 'pnpm stop -- --dev'
  return dataDir ? `pnpm stop -- --data-dir ${shellWord(dataDir)}` : 'pnpm stop'
}

/** What the notice says of a launch that reused the running Host; undefined when it brought nothing. */
export function launchNoticeText(ignored: HostView['ignoredLaunch'], devMode?: boolean): string | undefined {
  if (!ignored) return undefined
  const head = ignored.flags.length
    ? ignored.environment
      ? COPY.both(ignored.flags)
      : COPY.flags(ignored.flags)
    : ignored.environment
      ? COPY.environment
      : undefined
  const why = isInstalledDistribution() ? COPY.whyInstalled : COPY.why
  const flags = head && head + why(stopCommand(ignored.dataDir))
  if (!ignored.otherBuild) return flags
  return [devMode === false ? COPY.release : COPY.other, flags ?? (DEVELOPMENT_PROFILE ? COPY.switch : COPY.separate)].join(' ')
}

/** The launch this device closed the notice for last, by the Host's `at`: each launch is said once. */
export const launchNoticeKey = (api: HostRef, hostId: string) => `latch.launch-notice.${storageScope(api)}.${hostId}`

/**
 * On this computer only (the desktop app over host.sock): once per launch that reused the running Host, which of the
 * flags it brought, by name, and the Host settings from its environment did not apply, and what makes them apply.
 */
export function LaunchNotice({ snapshot, hidden = false }: { snapshot: AppSnapshot; hidden?: boolean }) {
  const api = useApi()
  const ignored = snapshot.host?.ignoredLaunch
  const hostId = snapshot.host?.hostId ?? ''
  const [closed, setClosed] = useState(() => storageGet(launchNoticeKey(api, hostId)))
  const text = isLocalListener(snapshot.device.listener) ? launchNoticeText(ignored, snapshot.host?.devMode) : undefined
  const show = !hidden && text !== undefined && ignored !== undefined && closed !== ignored.at
  return (
    <Banner show={show}>
      {text && (
        <InlineNotice
          tone="warn"
          onClose={() => {
            if (!ignored) return
            storageSet(launchNoticeKey(api, hostId), ignored.at)
            setClosed(ignored.at)
          }}
          closeLabel={COPY.close}>
          {text}
        </InlineNotice>
      )}
    </Banner>
  )
}

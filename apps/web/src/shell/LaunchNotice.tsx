import { useState } from 'react'
import { isLocalListener, type AppSnapshot, type HostView } from '@latch-code/protocol'
import { InlineNotice } from '@latch-code/ui'
import { Banner } from '../components/Banner.tsx'
import { defineCopy } from '../core/i18n.ts'
import { storageGet, storageSet } from '../preferences.ts'

const COPY = defineCopy(
  {
    flags: (flags: string[]) => `这次启动的 ${flags.join('、')} 没有生效`,
    environment: '这次启动时环境变量里的 Latch 服务设置没有生效',
    both: (flags: string[]) => `这次启动的 ${flags.join('、')} 和环境变量里的 Latch 服务设置没有生效`,
    why: '，因为 Latch 服务已经在运行。先运行 pnpm stop，再启动 Latch，新的设置才会生效。',
    close: '关闭提示',
  },
  {
    flags: (flags: string[]) => `${flags.join(', ')} from this launch did not apply`,
    environment: 'Latch service settings from the environment did not apply to this launch',
    both: (flags: string[]) => `${flags.join(', ')} and Latch service settings from the environment did not apply to this launch`,
    why: ' because the Latch service was already running. Run pnpm stop, then start Latch again to use them.',
    close: 'Dismiss notice',
  },
)

/** What the notice says of a launch that reused the running Host; undefined when it brought nothing. */
export function launchNoticeText(ignored: HostView['ignoredLaunch']): string | undefined {
  if (!ignored) return undefined
  const head = ignored.flags.length
    ? ignored.environment
      ? COPY.both(ignored.flags)
      : COPY.flags(ignored.flags)
    : ignored.environment
      ? COPY.environment
      : undefined
  return head && head + COPY.why
}

/** The launch this device closed the notice for last, by the Host's `at`: each launch is said once. */
export const launchNoticeKey = (hostId: string) =>
  `latch.launch-notice.${typeof location === 'undefined' ? 'browser' : location.origin}.${hostId}`

/**
 * On this computer only (the desktop app over host.sock): once per launch that reused the running Host, which of the
 * flags it brought, by name, and the Host settings from its environment did not apply, and what makes them apply.
 */
export function LaunchNotice({ snapshot, hidden = false }: { snapshot: AppSnapshot; hidden?: boolean }) {
  const ignored = snapshot.host?.ignoredLaunch
  const hostId = snapshot.host?.hostId ?? ''
  const [closed, setClosed] = useState(() => storageGet(launchNoticeKey(hostId)))
  const text = isLocalListener(snapshot.device.listener) ? launchNoticeText(ignored) : undefined
  const show = !hidden && text !== undefined && ignored !== undefined && closed !== ignored.at
  return (
    <Banner show={show}>
      {text && (
        <InlineNotice
          tone="warn"
          onClose={() => {
            if (!ignored) return
            storageSet(launchNoticeKey(hostId), ignored.at)
            setClosed(ignored.at)
          }}
          closeLabel={COPY.close}>
          {text}
        </InlineNotice>
      )}
    </Banner>
  )
}

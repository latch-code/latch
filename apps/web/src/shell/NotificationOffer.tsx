import { useEffect, useMemo, useState } from 'react'
import { Button, InlineNotice } from '@latch-code/ui'
import { Banner } from '../components/Banner.tsx'
import { useApi } from '../core/hostScope.tsx'
import { browserNotificationsFor, type BrowserNotificationView } from '../core/browserNotifications.ts'
import { defineCopy } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    off: '浏览器通知未开启',
    enable: '开启',
    notAgain: '不再提示',
    blocked: '浏览器已阻止通知',
    close: '关闭',
  },
  {
    off: 'Browser notifications are off',
    enable: 'Turn on',
    notAgain: 'Don’t ask again',
    blocked: 'Notifications blocked by the browser',
    close: 'Close',
  },
)

/**
 * In a browser, once a decision came while this page was in the background and the site was never given or refused
 * permission: one line to turn notifications on. Only the press asks the browser, and a refusal says so here; closing
 * the line means not asking again on this device. The desktop app has notifications of its own and never shows it.
 */
export function NotificationOffer({ deviceId, hidden = false }: { deviceId: string; hidden?: boolean }) {
  const host = useApi()
  const api = useMemo(() => browserNotificationsFor(host, deviceId), [host, deviceId])
  const [view, setView] = useState<BrowserNotificationView>()
  const [blocked, setBlocked] = useState(false)
  useEffect(() => {
    if (!api) return undefined
    let alive = true
    void api.get().then(next => {
      if (alive) setView(next)
    })
    const stop = api.subscribeState(setView)
    return () => {
      alive = false
      stop()
    }
  }, [api])
  if (!api) return null
  const offered = view?.offer === true
  return (
    <Banner show={!hidden && (offered || blocked)}>
      {blocked ? (
        <InlineNotice tone="warn" title={COPY.blocked} onClose={() => setBlocked(false)} closeLabel={COPY.close} />
      ) : (
        <InlineNotice
          tone="neutral"
          title={COPY.off}
          action={
            <Button
              size="xs"
              onClick={() => {
                // Asked inside the press: a browser refuses a permission prompt that no gesture started.
                void api.enableFromOffer().then(next => {
                  if (next?.permission === 'denied') setBlocked(true)
                })
              }}>
              {COPY.enable}
            </Button>
          }
          onClose={() => {
            setView(api.declineOffer())
          }}
          closeLabel={COPY.notAgain}
        />
      )}
    </Banner>
  )
}

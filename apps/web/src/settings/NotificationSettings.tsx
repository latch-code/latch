import { useEffect, useMemo, useState } from 'react'
import { Bell } from 'lucide-react'
import { Button, ExternalGlyph, Icon, InlineNotice, StatusWord, SwitchRow } from '@latch-code/ui'
import { browserNotificationsFor, type BrowserNotificationView } from '../core/browserNotifications.ts'
import { currentShell, type NotificationPreferences } from '../core/shell.ts'
import { defineCopy, useLocale } from '../core/i18n.ts'
import { SettingsGroup } from './common.tsx'
import { SETTINGS_COPY } from './settings.copy.ts'

const NOTIFY_COPY = defineCopy(
  {
    title: '通知',
    readFailed: '无法读取通知设置。',
    saveFailed: '无法保存通知设置。',
    unsupported: '当前系统不支持通知。',
    browserBlocked: '浏览器已关闭此站点的通知权限，请在浏览器地址栏中允许后再开启。',
    browserScope: '标签页保持打开时，切到后台标签或最小化窗口可收到浏览器通知。',
    decision: '需要我决策时通知',
    decisionDetail: '审批、方案确认、提问与阻塞',
    completion: '会话完成或异常时通知',
    completionDetail: '会话完成、团队汇总、失败与结果未知',
    showTitle: '通知中显示会话标题',
    test: '发送测试通知',
    sent: '已发送',
    notSent: '未发送',
    systemSettings: '打开系统设置',
  },
  {
    title: 'Notifications',
    readFailed: 'Couldn’t read notification settings.',
    saveFailed: 'Couldn’t save notification settings.',
    unsupported: 'This system doesn’t support notifications.',
    browserBlocked: 'Browser notifications are blocked for this site. Allow them in the address bar to turn them on.',
    browserScope: 'Works while this tab stays open, including in background tabs or minimized windows.',
    decision: 'Notify when my decision is needed',
    decisionDetail: 'Approvals, plan reviews, questions and blockers',
    completion: 'Notify when a session finishes or fails',
    completionDetail: 'Completions, team rounds, failures and unverified outcomes',
    showTitle: 'Show session titles',
    test: 'Send test notification',
    sent: 'Sent',
    notSent: 'Not sent',
    systemSettings: 'Open System Settings',
  },
)

type Switches = Pick<NotificationPreferences, 'completion' | 'approval' | 'title'>

/**
 * The switches as they will act. Nobody has chosen yet (`unasked`) and the first background event turns both kinds on
 * by itself (the desktop app's main process when the system supports notifications; a browser that already has the
 * site's permission), so they show on: what the person sees is what will happen.
 */
export function effectiveSwitches(value: BrowserNotificationView, desktop: boolean): Switches {
  const automatic = value.consent === 'unasked' && (desktop ? value.supported : value.permission === 'granted')
  return {
    completion: automatic || value.completion,
    approval: automatic || value.approval,
    title: value.title,
  }
}

/** This device's notification preferences: the desktop app's main process, or this browser's own store. */
export function useNotificationPreferences(deviceId?: string) {
  const shellNotifications = currentShell()?.notifications
  const browserNotifications = useMemo(
    () => (shellNotifications ? undefined : browserNotificationsFor(deviceId)),
    [shellNotifications, deviceId],
  )
  const api = shellNotifications ?? browserNotifications
  const [value, setValue] = useState<BrowserNotificationView>(),
    [error, setError] = useState('')
  useEffect(() => {
    let active = true
    void api
      ?.get()
      .then(next => {
        if (active) setValue(next)
      })
      .catch(() => {
        if (active) setError(NOTIFY_COPY.readFailed)
      })
    const stop = api?.subscribeState?.(setValue)
    return () => {
      active = false
      stop?.()
    }
  }, [api])
  const desktop = Boolean(shellNotifications)
  const save = async (next: Switches): Promise<boolean> => {
    if (!api) return false
    setError('')
    try {
      const result = await api.set(next)
      if (result) setValue(result)
      else setError(NOTIFY_COPY.saveFailed)
      return result !== undefined
    } catch {
      setError(NOTIFY_COPY.saveFailed)
      return false
    }
  }
  const browserDenied = !desktop && value?.permission === 'denied'
  const disabled = !value?.supported || browserDenied
  // What stops them, with what to do: a line on the page. Where browser notifications reach is the switches' tooltip.
  const caption = !value ? undefined : !value.supported ? NOTIFY_COPY.unsupported : browserDenied ? NOTIFY_COPY.browserBlocked : undefined
  const scope = value && !desktop && !caption ? NOTIFY_COPY.browserScope : undefined
  return { api, value, desktop, error, save, disabled, browserDenied, caption, scope }
}

/** The three switches; each change goes to `onChange` with all three, as they are shown. */
export function NotificationSwitches({
  value,
  disabled,
  tooltip,
  onChange,
}: {
  value: Switches
  disabled: boolean
  /** Where they act (a browser's open tab), on each switch's hover. */
  tooltip?: string | undefined
  onChange: (next: Switches) => void
}) {
  useLocale()
  return (
    <>
      <SwitchRow
        className="settings-row"
        title={NOTIFY_COPY.decision}
        description={NOTIFY_COPY.decisionDetail}
        checked={value.approval}
        disabled={disabled}
        {...(tooltip ? { tooltip } : {})}
        onCheckedChange={checked => onChange({ ...value, approval: checked })}
      />
      <SwitchRow
        className="settings-row"
        title={NOTIFY_COPY.completion}
        description={NOTIFY_COPY.completionDetail}
        checked={value.completion}
        disabled={disabled}
        {...(tooltip ? { tooltip } : {})}
        onCheckedChange={checked => onChange({ ...value, completion: checked })}
      />
      <SwitchRow
        className="settings-row"
        title={NOTIFY_COPY.showTitle}
        checked={value.title}
        disabled={disabled}
        {...(tooltip ? { tooltip } : {})}
        onCheckedChange={checked => onChange({ ...value, title: checked })}
      />
    </>
  )
}

/**
 * 「发送测试通知」 and 「打开系统设置」, in the desktop app only. Main shows the test with its own words; Latch cannot read
 * whether macOS allows or shows it, so the line after it says only that it was sent.
 */
export function NotificationTools() {
  useLocale()
  const notifications = currentShell()?.notifications
  const [state, setState] = useState<'idle' | 'sending' | 'sent' | 'refused'>('idle')
  if (!notifications?.test && !notifications?.openSettings) return null
  const test = notifications.test
  const open = notifications.openSettings
  return (
    <div className="notification-tools">
      {test && (
        <Button
          size="sm"
          icon={Bell}
          loading={state === 'sending'}
          onClick={() => {
            setState('sending')
            void test()
              .catch(() => false)
              .then(sent => setState(sent ? 'sent' : 'refused'))
          }}>
          {NOTIFY_COPY.test}
        </Button>
      )}
      {state === 'sent' && <StatusWord tone="neutral">{NOTIFY_COPY.sent}</StatusWord>}
      {state === 'refused' && <StatusWord tone="warn">{NOTIFY_COPY.notSent}</StatusWord>}
      {open && (
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            void open().catch(() => false)
          }}>
          {NOTIFY_COPY.systemSettings}
          <Icon icon={ExternalGlyph} size={12} />
        </Button>
      )}
    </div>
  )
}

export function NotificationSettings({ deviceId }: { deviceId?: string }) {
  const { api, value, desktop, error, save, disabled, browserDenied, caption, scope } = useNotificationPreferences(deviceId)
  if (!api || !value) return error ? <InlineNotice tone="error">{error}</InlineNotice> : null
  if (!desktop && !value.supported) return null
  return (
    <>
      <SettingsGroup
        title={NOTIFY_COPY.title}
        anchor="notifications"
        meta={SETTINGS_COPY.onlyHere}
        caption={caption}
        captionIcon={browserDenied ? 'info' : null}>
        <NotificationSwitches
          value={effectiveSwitches(value, desktop)}
          disabled={disabled}
          tooltip={scope}
          onChange={next => void save(next)}
        />
        {desktop && <NotificationTools />}
      </SettingsGroup>
      {error && <InlineNotice tone="error">{error}</InlineNotice>}
    </>
  )
}

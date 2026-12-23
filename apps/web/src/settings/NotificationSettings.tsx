import { useEffect, useMemo, useState } from 'react'
import { Bell } from 'lucide-react'
import { Button, ExternalGlyph, Icon, InlineNotice, StatusWord, SwitchRow } from '@latch-code/ui'
import { useApi } from '../core/hostScope.tsx'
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
    browserUnasked: '尚未授予浏览器通知权限，授权后切到后台标签页或最小化窗口也能收到提醒。',
    browserScope: '标签页保持打开时，切到后台标签或最小化窗口可收到浏览器通知。',
    enableBrowser: '允许浏览器通知',
    decision: '需要我决策时通知',
    decisionDetail: '审批、方案确认、提问与阻塞',
    completion: '会话完成时通知',
    completionDetail: '会话完成、团队汇总、定时结果与 PR 反馈',
    failure: '会话异常或失败时通知',
    failureDetail: '执行失败、意外中断、结果未知与定时暂停',
    sound: '提醒提示音',
    soundDetail: '发送系统通知时播放提示音，应用内提醒保持静音',
    showTitle: '系统通知中显示会话标题与消息预览',
    showTitleDetail: '开启时显示会话标题与最新回复预览；关闭时仅显示通用状态提醒',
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
    browserUnasked: 'Browser permission hasn’t been granted yet. Allow it to receive alerts in background tabs or minimized windows.',
    browserScope: 'Works while this tab stays open, including in background tabs or minimized windows.',
    enableBrowser: 'Allow browser notifications',
    decision: 'Notify when my decision is needed',
    decisionDetail: 'Approvals, plan reviews, questions and blockers',
    completion: 'Notify when a session finishes',
    completionDetail: 'Completions, team rounds, scheduled results and PR feedback',
    failure: 'Notify when a session fails or stops abnormally',
    failureDetail: 'Failures, unexpected exits, unverified outcomes and paused schedules',
    sound: 'Notification sound',
    soundDetail: 'Play a sound for system notifications; in-app reminders stay silent',
    showTitle: 'Show session titles and message previews',
    showTitleDetail:
      'When on, system alerts show the session title and latest reply preview. When off, only generic status alerts are shown.',
    test: 'Send test notification',
    sent: 'Sent',
    notSent: 'Not sent',
    systemSettings: 'Open System Settings',
  },
)

export type NotificationSwitchesValue = {
  completion: boolean
  failure: boolean
  approval: boolean
  title: boolean
  sound: boolean
}

/**
 * The switches as they will act. Nobody has chosen yet (`unasked`) and the first background event turns all three event
 * switches on by itself (the desktop app's main process when the system supports notifications; a browser that already
 * has the site's permission), so they show on: what the person sees is what will happen.
 */
export function effectiveSwitches(value: BrowserNotificationView, desktop: boolean): NotificationSwitchesValue {
  const automatic = value.consent === 'unasked' && (desktop ? value.supported : value.permission === 'granted')
  const failure = value.failure ?? value.completion
  return {
    completion: automatic || value.completion,
    failure: automatic || failure,
    approval: automatic || value.approval,
    title: value.title,
    sound: value.sound ?? true,
  }
}

/** This device's notification preferences: the desktop app's main process, or this browser's own store. */
export function useNotificationPreferences(deviceId?: string) {
  const host = useApi()
  const shellNotifications = currentShell()?.notifications
  const browserNotifications = useMemo(
    () => (shellNotifications ? undefined : browserNotificationsFor(host, deviceId)),
    [shellNotifications, host, deviceId],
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
  const save = async (next: NotificationSwitchesValue): Promise<boolean> => {
    if (!api) return false
    setError('')
    try {
      const result = await api.set(next as Pick<NotificationPreferences, 'completion' | 'failure' | 'approval' | 'title' | 'sound'>)
      if (result) setValue(result)
      else setError(NOTIFY_COPY.saveFailed)
      return result !== undefined
    } catch {
      setError(NOTIFY_COPY.saveFailed)
      return false
    }
  }
  const browserDenied = !desktop && value?.permission === 'denied'
  const browserNeedsPermission = !desktop && value?.supported === true && value.permission === 'default'
  const disabled = !value?.supported || browserDenied
  // What stops them, with what to do: a line on the page. Where browser notifications reach is the switches' tooltip.
  const caption = !value
    ? undefined
    : !value.supported
      ? NOTIFY_COPY.unsupported
      : browserDenied
        ? NOTIFY_COPY.browserBlocked
        : browserNeedsPermission
          ? NOTIFY_COPY.browserUnasked
          : undefined
  const scope = value && !desktop && !caption ? NOTIFY_COPY.browserScope : undefined
  return { api, value, desktop, error, save, disabled, browserDenied, browserNeedsPermission, caption, scope }
}

/** The switches; each change goes to `onChange` with all five, as they are shown. */
export function NotificationSwitches({
  value,
  disabled,
  tooltip,
  onChange,
}: {
  value: NotificationSwitchesValue
  disabled: boolean
  /** Where they act (a browser's open tab), on each switch's hover. */
  tooltip?: string | undefined
  onChange: (next: NotificationSwitchesValue) => void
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
        title={NOTIFY_COPY.failure}
        description={NOTIFY_COPY.failureDetail}
        checked={value.failure}
        disabled={disabled}
        {...(tooltip ? { tooltip } : {})}
        onCheckedChange={checked => onChange({ ...value, failure: checked })}
      />
      <SwitchRow
        className="settings-row"
        title={NOTIFY_COPY.sound}
        description={NOTIFY_COPY.soundDetail}
        checked={value.sound}
        disabled={disabled}
        {...(tooltip ? { tooltip } : {})}
        onCheckedChange={checked => onChange({ ...value, sound: checked })}
      />
      <SwitchRow
        className="settings-row"
        title={NOTIFY_COPY.showTitle}
        description={NOTIFY_COPY.showTitleDetail}
        checked={value.title}
        disabled={disabled}
        {...(tooltip ? { tooltip } : {})}
        onCheckedChange={checked => onChange({ ...value, title: checked })}
      />
    </>
  )
}

/**
 * 「发送测试通知」, 「允许浏览器通知」 (when unasked in browser) and 「打开系统设置」 (macOS desktop).
 */
export function NotificationTools({
  deviceId,
  browserNeedsPermission,
  onEnableBrowser,
}: {
  deviceId?: string
  browserNeedsPermission?: boolean
  onEnableBrowser?: () => void
} = {}) {
  useLocale()
  const host = useApi()
  const shellNotifications = currentShell()?.notifications
  const browserNotifications = useMemo(
    () => (shellNotifications ? undefined : browserNotificationsFor(host, deviceId)),
    [shellNotifications, host, deviceId],
  )
  const test = shellNotifications?.test ?? (browserNotifications ? () => browserNotifications.test() : undefined)
  const open = shellNotifications?.openSettings
  const [state, setState] = useState<'idle' | 'sending' | 'sent' | 'refused'>('idle')
  if (!test && !open && !browserNeedsPermission) return null
  return (
    <div className="notification-tools">
      {browserNeedsPermission && onEnableBrowser && (
        <Button size="sm" variant="primary" icon={Bell} onClick={onEnableBrowser}>
          {NOTIFY_COPY.enableBrowser}
        </Button>
      )}
      {test && !browserNeedsPermission && (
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
  const { api, value, desktop, error, save, disabled, browserDenied, browserNeedsPermission, caption, scope } =
    useNotificationPreferences(deviceId)
  if (!api || !value) return error ? <InlineNotice tone="error">{error}</InlineNotice> : null
  if (!desktop && !value.supported) return null
  const shown = effectiveSwitches(value, desktop)
  return (
    <>
      <SettingsGroup
        title={NOTIFY_COPY.title}
        anchor="notifications"
        meta={SETTINGS_COPY.onlyHere}
        caption={caption}
        captionIcon={browserDenied || browserNeedsPermission ? 'info' : null}>
        <NotificationSwitches value={shown} disabled={disabled} tooltip={scope} onChange={next => void save(next)} />
        <NotificationTools
          {...(deviceId ? { deviceId } : {})}
          browserNeedsPermission={browserNeedsPermission}
          onEnableBrowser={() => {
            void save({ ...shown, approval: true, completion: true, failure: true })
          }}
        />
      </SettingsGroup>
      {error && <InlineNotice tone="error">{error}</InlineNotice>}
    </>
  )
}

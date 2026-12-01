import { useEffect, useMemo, useState } from 'react'
import { InlineNotice, SwitchRow } from '@latch-code/ui'
import { browserNotificationsFor, type BrowserNotificationView } from '../core/browserNotifications.ts'
import { currentShell, type NotificationPreferences } from '../core/shell.ts'
import { defineCopy } from '../core/i18n.ts'
import { SettingsGroup } from './common.tsx'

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
  },
)

export function NotificationSettings({ deviceId }: { deviceId?: string }) {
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
  if (!api || !value) return error ? <InlineNotice tone="error">{error}</InlineNotice> : null
  if (!shellNotifications && !value.supported) return null
  const change = async (patch: Partial<Pick<NotificationPreferences, 'completion' | 'approval' | 'title'>>) => {
    setError('')
    try {
      const result = await api.set({ completion: value.completion, approval: value.approval, title: value.title, ...patch })
      if (result) setValue(result)
      else setError(NOTIFY_COPY.saveFailed)
    } catch {
      setError(NOTIFY_COPY.saveFailed)
    }
  }
  const browserDenied = !shellNotifications && value.permission === 'denied'
  const switchesDisabled = !value.supported || browserDenied
  const caption = !value.supported
    ? NOTIFY_COPY.unsupported
    : browserDenied
      ? NOTIFY_COPY.browserBlocked
      : !shellNotifications
        ? NOTIFY_COPY.browserScope
        : undefined
  return (
    <>
      <SettingsGroup title={NOTIFY_COPY.title} caption={caption} captionIcon={browserDenied ? 'info' : null}>
        <SwitchRow
          className="settings-row"
          title={NOTIFY_COPY.decision}
          description={NOTIFY_COPY.decisionDetail}
          checked={value.approval}
          disabled={switchesDisabled}
          onCheckedChange={checked => change({ approval: checked })}
        />
        <SwitchRow
          className="settings-row"
          title={NOTIFY_COPY.completion}
          description={NOTIFY_COPY.completionDetail}
          checked={value.completion}
          disabled={switchesDisabled}
          onCheckedChange={checked => change({ completion: checked })}
        />
        <SwitchRow
          className="settings-row"
          title={NOTIFY_COPY.showTitle}
          checked={value.title}
          disabled={switchesDisabled}
          onCheckedChange={checked => change({ title: checked })}
        />
      </SettingsGroup>
      {error && <InlineNotice tone="error">{error}</InlineNotice>}
    </>
  )
}

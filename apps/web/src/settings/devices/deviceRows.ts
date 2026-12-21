import { escapeSecurityText, type AppSnapshot, type Device } from '@latch-code/protocol'
import type { DeviceAccess } from '../../core/permissions.ts'
import { DEVICES_COPY as COPY, GRANTED_TEXT } from '../../core/securityCopy.ts'
import type { LatchShell } from '../../core/shell.ts'
import { defineCopy, listText } from '../../core/i18n.ts'
import { relativeTime } from '../../format.ts'

/** A count of minutes, hours or days reads as time ago; 刚刚, 昨天 and dates read as they are. */
const SEEN_COPY = defineCopy(
  { ago: (time: string) => (/\d (?:分钟|小时|天)$/u.test(time) ? `${time}前` : time) },
  { ago: (time: string) => (/\d (?:min|h|d)$/u.test(time) ? `${time} ago` : time) },
)

/** Names recorded before the Host checked them may still hide characters, so they are shown escaped. */
export const deviceLabel = (name: string): string => escapeSecurityText(name) || COPY.unnamed

/**
 * The devices this page lists, the most recently seen first. The desktop app reading it is the Mac itself, not a device
 * that connects to it; any other desktop device (say, left behind by a wiped keychain) still holds what a desktop holds,
 * so it stays here to be removed. A removed device has left the page (its removal stays in the audit log).
 */
export function listedDevices(devices: readonly Device[], currentId: string): Device[] {
  return devices
    .filter(device => device.status !== 'revoked' && !(device.listener === 'unix' && device.id === currentId))
    .toSorted((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt))
}

export const isPhoneDevice = (device: Pick<Device, 'listener' | 'native'>): boolean =>
  device.native !== undefined || device.listener === 'native-direct' || device.listener === 'native-relay'

export const isBrowserDevice = (device: Pick<Device, 'listener' | 'native'>): boolean =>
  !isPhoneDevice(device) && device.listener !== 'unix'

/**
 * When a device was last seen, and only that: the Host reports no live connection for another device, so 「在线」 is said
 * only of the device reading this page.
 */
export function seenText(device: Pick<Device, 'lastSeenAt'>, self: boolean, now = new Date()): string {
  if (self) return COPY.online
  return SEEN_COPY.ago(relativeTime(device.lastSeenAt, now))
}

/** The body of the remove dialog: what happens, in words that fit how the device connects, and what else it takes with it. */
export function removeBody(target: Device, self: boolean, devices: readonly Device[]): string {
  const first = self
    ? COPY.removeSelf
    : target.listener === 'unix'
      ? COPY.removeDesktop
      : isBrowserDevice(target)
        ? COPY.removeBrowser
        : COPY.removePhone
  const invited = devices.some(device => device.pairedBy.deviceId === target.id && device.status !== 'revoked')
  return invited ? `${first}${COPY.removeCascade}` : first
}

/**
 * The ways 连接新设备 offers, only those that work here: all of them on the Latch app on this Mac with 管理, none
 * elsewhere. The app's main process makes each link and hands it on (the browser it opens, the clipboard), so the page
 * never holds one, and only the macOS app does that. Another computer also needs the Host's HTTPS entry.
 */
export function connectWays(
  shell: Pick<LatchShell, 'platform' | 'openInBrowser' | 'copyComputerLink'> | null,
  access: Pick<DeviceAccess, 'local' | 'admin'>,
  tls: AppSnapshot['host']['tls'],
) {
  const here = access.local && access.admin
  const app = here && shell?.platform === 'darwin' ? shell : undefined
  return {
    pair: here,
    openInBrowser: app?.openInBrowser,
    copyLink: tls ? app?.copyComputerLink : undefined,
  }
}

/** A change to what a device may do or see: its scopes, its data scope, or both. */
export type ScopeChange = { scopes?: Device['scopes']; dataScope?: Device['dataScope'] }

/**
 * The switches' requests: 管理 adds or drops `admin`; 项目文件 moves the data scope between `work` and `files`, 私有内容
 * between `files` and `all`.
 */
export const manageChange = (device: Pick<Device, 'scopes'>, on: boolean): ScopeChange => ({
  scopes: on ? [...device.scopes, 'admin'] : device.scopes.filter(item => item !== 'admin'),
})
export const filesChange = (on: boolean): ScopeChange => ({ dataScope: on ? 'files' : 'work' })
export const privateChange = (on: boolean): ScopeChange => ({ dataScope: on ? 'all' : 'files' })

/**
 * Which of a device's switches this page draws, and whether an off one is locked. Only a browser gets 项目文件: a phone
 * and a desktop device see everything from the start. 管理 also stays on a phone that kept it, so it can be taken away.
 * Turning either on takes this Mac's confirmation, so elsewhere an off switch is locked; turning off works anywhere.
 */
export function deviceSwitches(device: Device, self: boolean, access: DeviceAccess) {
  const open = device.status === 'active' && access.admin && !self
  const admin = device.scopes.includes('admin')
  return {
    manage: open && (isBrowserDevice(device) || (isPhoneDevice(device) && admin)),
    files: open && isBrowserDevice(device),
    raise: access.local,
  }
}

/** The 「可以」 line: what the device may do, in the words of the connection details, without what a switch says. */
export function grantedText(device: Pick<Device, 'scopes'>, manageSwitch: boolean): string {
  return listText(
    device.scopes.filter(scope => !(manageSwitch && scope === 'admin')).map(scope => GRANTED_TEXT[scope] ?? scope),
    'unit',
  )
}

const PUSH_COPY = defineCopy(
  {
    title: '锁屏提醒',
    on: '已开启',
    off: '未开启',
    offDetail: '在手机 Latch 的 设置 › 通知 里打开「这台电脑的锁屏提醒」。',
    notConfigured: '未配置',
    notConfiguredDetail: (computer: string) =>
      `${computer} 没有 Apple 推送密钥，也没有带推送桥的中继，发不了 Apple 锁屏推送。在这台 Mac 的 设置 › 通用 › 手机推送 添加 Bark / ntfy / Webhook，或填写 Apple 密钥。`,
    unusable: '配置无法使用',
    unusableDetail: '请核对 identity/apns.json 的内容和权限，host.log 里写了原因；在 设置 › 通用 › 手机推送 重新保存或移除密钥。',
  },
  {
    title: 'Lock-screen alerts',
    on: 'On',
    off: 'Off',
    offDetail: 'Turn on lock-screen alerts for this computer in Settings › Notifications in Latch on the phone.',
    notConfigured: 'Not set up',
    notConfiguredDetail: (computer: string) =>
      `${computer} has no Apple push key and no relay with a push bridge, so it can't send Apple lock-screen push. In Settings › General › Phone push on this Mac, add Bark, ntfy or a webhook, or add the Apple key.`,
    unusable: "Setup can't be used",
    unusableDetail:
      'Check the contents and permissions of identity/apns.json; host.log says why. Save or remove the key again in Settings › General › Phone push.',
  },
)

export const LOCK_SCREEN_PUSH_TITLE = PUSH_COPY.title

/**
 * 锁屏提醒 on a phone's page: whether this Host can send Apple push at all (`HostView.native.attentionPushState`), and
 * whether this phone subscribed (`Device.native.lockScreenPush`). Undefined for a device that is not a phone, or an
 * older Host that says neither.
 */
export function lockScreenPushWords(
  host: Pick<AppSnapshot['host'], 'native'>,
  device: Pick<Device, 'listener' | 'native'>,
  computer: string,
): { value: string; detail?: string; tone?: 'warn' } | undefined {
  if (!isPhoneDevice(device)) return undefined
  const state = host.native?.attentionPushState ?? (host.native?.attentionPush ? 'ready' : undefined)
  if (state === 'not-configured') return { value: PUSH_COPY.notConfigured, detail: PUSH_COPY.notConfiguredDetail(computer) }
  if (state === 'unusable') return { value: PUSH_COPY.unusable, detail: PUSH_COPY.unusableDetail, tone: 'warn' }
  if (state !== 'ready') return undefined
  return device.native?.lockScreenPush ? { value: PUSH_COPY.on } : { value: PUSH_COPY.off, detail: PUSH_COPY.offDetail }
}

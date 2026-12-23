import { useEffect, useRef, useState, type FormEvent } from 'react'

import { isAcceptableDeviceName, readsProjectFiles, type Device } from '@latch-code/protocol'
import { Button, Hint, Icon, InlineNotice, StatusWord, SwitchRow, EyeGlyph, LockGlyph } from '@latch-code/ui'
import { InlineConfirm } from '../../components/InlineConfirm.tsx'
import { VisibleText } from '../../components/VisibleText.tsx'
import { errorMessage, inlineError } from '../../core/api.ts'
import { useApi } from '../../core/hostScope.tsx'
import { withConfirmation } from '../../core/confirmations.ts'
import { BASE_SCOPES } from '../../core/enrollment.ts'
import { defineCopy } from '../../core/i18n.ts'
import type { DeviceAccess } from '../../core/permissions.ts'
import { CONNECTION_DETAILS_COPY, DEVICES_COPY as COPY, NOTICE_COPY } from '../../core/securityCopy.ts'
import { SettingsGroup, SettingsRow } from '../common.tsx'
import { deviceIcon } from './deviceIcon.ts'
import {
  deviceSwitches,
  filesChange,
  grantedText,
  LOCK_SCREEN_PUSH_TITLE as PUSH_TITLE,
  manageChange,
  privateChange,
  seenText,
  type ScopeChange,
} from './deviceRows.ts'
import { ReservedAttachments } from './ReservedAttachments.tsx'

const FILE_ACCESS_COPY = defineCopy(
  {
    guide: (computer: string, setting: string) => `在 ${computer} 的 设置 › 设备 里为这台设备开启「${setting}」。`,
    on: '已开启',
    off: '未开启',
  },
  {
    guide: (computer: string, setting: string) => `Turn on ${setting} for this device in Settings › Devices on ${computer}.`,
    on: 'On',
    off: 'Off',
  },
)

export function SeenLine({ device, self }: { device: Device; self: boolean }) {
  return (
    <span className="device-seen">
      {self && <span className="device-dot" aria-hidden="true" />}
      {seenText(device, self)}
    </span>
  )
}

/** The name, saved on Enter or on leaving the field. Elsewhere than this Mac another device's name can only be read. */
function NameRow({ device, self, canRename, onSaved }: { device: Device; self: boolean; canRename: boolean; onSaved: () => void }) {
  const api = useApi()
  const [name, setName] = useState(device.name)
  const [error, setError] = useState('')
  const trimmed = name.trim()
  const invalid = trimmed !== '' && !isAcceptableDeviceName(trimmed)
  const saving = useRef(false)
  const save = async (event?: FormEvent) => {
    event?.preventDefault()
    if (!trimmed || invalid || trimmed === device.name || saving.current) return
    saving.current = true
    setError('')
    try {
      await api(self ? 'devices/current' : `devices/${encodeURIComponent(device.id)}/name`, { method: 'PATCH', body: { name: trimmed } })
      onSaved()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      saving.current = false
    }
  }
  if (!canRename)
    return (
      <SettingsRow
        title={COPY.name}
        trailing={
          <span className="settings-row-value">
            <VisibleText text={device.name} />
          </span>
        }
      />
    )
  return (
    <form
      className="settings-row device-name-row"
      onSubmit={event => {
        void save(event)
      }}>
      <label className="settings-row-text" htmlFor={`device-name-${device.id}`}>
        <span className="settings-row-title">{COPY.name}</span>
        {(invalid || error) && (
          <span className="settings-row-description device-name-error">{invalid ? NOTICE_COPY.deviceNameInvalid : error}</span>
        )}
      </label>
      <span className="settings-row-end">
        <input
          id={`device-name-${device.id}`}
          className="ui-input device-name-input"
          aria-label={COPY.nameLabel}
          aria-invalid={invalid || undefined}
          data-device-name=""
          value={name}
          maxLength={80}
          autoComplete="off"
          onChange={event => {
            setName(event.target.value)
          }}
          onBlur={() => {
            void save()
          }}
        />
      </span>
    </form>
  )
}

/** Raising takes this Mac's Touch ID, so it starts only here; lowering works from any device that manages it. */
function useScopeChange(device: Device, onChanged: () => void) {
  const api = useApi()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const change = async (body: ScopeChange) => {
    setPending(true)
    setError('')
    try {
      await withConfirmation(confirmation =>
        api(`devices/${encodeURIComponent(device.id)}`, { method: 'PATCH', body, ...(confirmation ? { confirmation } : {}) }),
      )
      onChanged()
    } catch (cause) {
      setError(inlineError(cause))
    } finally {
      setPending(false)
    }
  }
  return { pending, error, change }
}

/**
 * One device's page inside 设置 › 设备: its name, when it was last seen, what it may do, what needs doing about it, the
 * switches for a browser (可以管理, 可以看项目文件, 也能看私有内容), and 移除. On a wide window it names the device above the rows; a
 * phone's bar does that. Elsewhere than this Mac the switches name the computer (`computer`).
 */
export function DevicePage({
  device,
  self,
  access,
  computer,
  phone,
  renaming,
  push,
  onAskRemove,
  onChanged,
}: {
  device: Device
  self: boolean
  access: DeviceAccess
  computer: string
  phone: boolean
  renaming: number
  /** 锁屏提醒 for a phone (`lockScreenPushWords`), absent for any other device or an older Host. */
  push?: { value: string; detail?: string; tone?: 'warn' } | undefined
  onAskRemove: () => void
  onChanged: () => void
}) {
  const scope = useScopeChange(device, onChanged)
  const admin = device.scopes.includes('admin')
  const body = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (renaming > 0) body.current?.querySelector<HTMLInputElement>('[data-device-name]')?.select()
  }, [renaming])
  const restore = device.status === 'review' && access.admin && !self
  const switches = deviceSwitches(device, self, access)
  const locked = switches.raise ? undefined : COPY.raiseOnMac(computer)
  const files = readsProjectFiles(device.dataScope)
  const all = device.dataScope === 'all'
  const granted = grantedText(device, switches.manage)
  const statusText =
    device.status === 'review'
      ? COPY.review
      : device.status === 'legacy-pending'
        ? COPY.legacy
        : device.native?.input === 'verification-required'
          ? COPY.verificationRequired
          : null
  return (
    <div ref={body} className="device-detail">
      {!phone && (
        <header className="settings-heading device-title">
          <Icon icon={deviceIcon(device)} size={16} />
          <h2>{device.name ? <VisibleText text={device.name} /> : COPY.unnamed}</h2>
        </header>
      )}
      <SettingsGroup>
        <NameRow
          key={device.id}
          device={device}
          self={self}
          canRename={device.status !== 'legacy-pending' && (self || (access.local && access.admin))}
          onSaved={onChanged}
        />
        <SettingsRow
          title={self ? COPY.state : COPY.lastSeen}
          trailing={
            <span className="settings-row-value">
              <SeenLine device={device} self={self} />
            </span>
          }
        />
        {statusText && (
          <SettingsRow
            title={COPY.state}
            description={device.status === 'review' ? <Hint label={COPY.reviewNote.label}>{COPY.reviewNote.detail}</Hint> : undefined}
            trailing={
              restore ? (
                <Button
                  loading={scope.pending}
                  disabled={!access.local}
                  title={locked}
                  onClick={() => {
                    void scope.change({ scopes: BASE_SCOPES })
                  }}>
                  {COPY.restore}
                </Button>
              ) : (
                <span className="settings-row-value">{statusText}</span>
              )
            }
          />
        )}
        {push && (
          <SettingsRow
            title={PUSH_TITLE}
            description={push.detail}
            trailing={
              push.tone ? <StatusWord tone={push.tone}>{push.value}</StatusWord> : <span className="settings-row-value">{push.value}</span>
            }
          />
        )}
        {granted && (
          <SettingsRow
            className="device-granted-row"
            title={CONNECTION_DETAILS_COPY.granted}
            trailing={<span className="settings-row-value device-granted">{granted}</span>}
          />
        )}
      </SettingsGroup>
      {(switches.manage || switches.files) && (
        <SettingsGroup secure>
          {switches.manage && (
            <SwitchRow
              className="settings-row"
              title={COPY.manageOf(access.local, computer)}
              description={
                <Hint lead={<Icon icon={LockGlyph} size={12} />} label={COPY.manageNote.label}>
                  {COPY.manageNote.detail}
                </Hint>
              }
              checked={admin}
              locked={admin ? undefined : locked}
              disabled={scope.pending}
              onCheckedChange={next => {
                void scope.change(manageChange(device, next))
              }}
            />
          )}
          {switches.files && (
            <SwitchRow
              className="settings-row"
              title={COPY.files}
              description={
                <Hint lead={<Icon icon={EyeGlyph} size={12} />} label={COPY.filesNote.label}>
                  {COPY.filesNote.detail}
                </Hint>
              }
              checked={files}
              locked={files ? undefined : locked}
              disabled={scope.pending}
              onCheckedChange={next => {
                void scope.change(filesChange(next))
              }}
            />
          )}
          {switches.files && files && (
            <SwitchRow
              className="settings-row"
              title={COPY.private}
              description={
                <Hint lead={<Icon icon={LockGlyph} size={12} />} label={COPY.privateNote.label}>
                  {COPY.privateNote.detail}
                </Hint>
              }
              checked={all}
              locked={all ? undefined : locked}
              disabled={scope.pending}
              onCheckedChange={next => {
                void scope.change(privateChange(next))
              }}
            />
          )}
        </SettingsGroup>
      )}
      {!switches.files && device.listener !== 'unix' && (
        // Where it cannot be switched here, the device still sees what it may do: @ 文件 depends on it.
        <SettingsGroup>
          <SettingsRow
            title={COPY.files}
            description={
              files ? (
                <Hint lead={<Icon icon={EyeGlyph} size={12} />} label={COPY.filesNote.label}>
                  {COPY.filesNote.detail}
                </Hint>
              ) : (
                <Hint label={COPY.raiseOnMac(computer)}>{FILE_ACCESS_COPY.guide(computer, COPY.files)}</Hint>
              )
            }
            trailing={<span className="settings-row-value">{files ? FILE_ACCESS_COPY.on : FILE_ACCESS_COPY.off}</span>}
          />
        </SettingsGroup>
      )}
      {self && <ReservedAttachments deviceId={device.id} />}
      <InlineConfirm active={scope.pending} list />
      {scope.error && <InlineNotice tone="error">{scope.error}</InlineNotice>}
      {(self || access.admin) && (
        <SettingsGroup>
          <SettingsRow
            title={COPY.remove}
            trailing={
              <Button variant="danger" onClick={onAskRemove}>
                {COPY.remove}…
              </Button>
            }
          />
        </SettingsGroup>
      )}
    </div>
  )
}

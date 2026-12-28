import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { Bell, FileKey, KeyRound, Pencil, Plus, Send, Smartphone, Trash2, Webhook } from 'lucide-react'
import type { PushChannelEvents, PushChannelKind, PushChannelView, PushStatusResponse } from '@latch-code/protocol'
import {
  Button,
  ConfirmDialog,
  Dialog,
  IconButton,
  InlineNotice,
  SegmentedControl,
  StatusWord,
  Switch,
  SwitchRow,
  TextField,
} from '@latch-code/ui'
import { inlineError } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { currentLocale, defineCopy, useLocale } from '../core/i18n.ts'
import { IconTile, SettingsGroup, SettingsRow } from './common.tsx'

const COPY = defineCopy(
  {
    sectionTitle: '手机推送',
    sectionMeta: '本机生效',
    sectionTip: '手机锁屏或离开 App 超过 30 秒后，中继通道会自动休眠省电；完成、异常与审批提醒通过推送通道即时送达，无需保持后台长连接。',
    apnsTitle: 'Apple 锁屏推送',
    apnsViaDirect: '本机密钥',
    apnsViaBridge: '经中继',
    apnsViaAutomatic: '经你的中继',
    apnsPhones: (count: number) => (count > 0 ? `${count} 台手机` : '手机未开启'),
    apnsNotConfigured: '未配置 Apple 推送密钥；可添加 Bark / ntfy / Webhook 零门槛接收手机提醒。',
    apnsUnusable: '配置无法使用 · 见 host.log',
    environmentLabels: { production: '正式', sandbox: '开发' } as Record<'production' | 'sandbox', string>,
    appleKey: 'Apple 密钥',
    appleKeyTitle: 'Apple 推送密钥',
    teamId: 'Team ID',
    keyId: 'Key ID',
    idFormatPlaceholder: '10 位字母或数字',
    environment: '环境',
    keyFile: '.p8 密钥',
    chooseKey: '选择 .p8 文件',
    keyChosen: (name: string) => `已选 ${name}`,
    keyKept: '已保存 · 重新选择才会替换',
    keyNotP8: '不是 .p8 密钥文件',
    removeKey: '移除密钥',
    confirmRemoveKeyTitle: '移除 Apple 推送密钥？',
    confirmRemoveKeyMessage: '移除后，这台 Mac 将停止直接发送 Apple 锁屏提醒（若配置了支持推送桥的转发服务会自动回退）。',
    confirmRemoveChannelTitle: (name: string) => `删除推送通道「${name}」？`,
    confirmRemoveChannelMessage: '删除后该通道将不再接收完成、异常与审批推送，已保存的令牌也会一并清除。',
    testPhones: '测试',
    testPhonesSent: (count: number) => `已发往 ${count} 台手机`,
    statusReady: '已就绪',
    statusOff: '未配置',
    statusWarn: '配置异常',
    lastDelivered: (time: string) => `最近送达：${time}`,
    lastFailed: (reason: string) => `最近失败：${reason}`,
    noChannels: 'Bark · ntfy · Webhook',
    noChannelsHint: '经你自己的推送服务送达，失败重试 3 次。',
    addChannel: '添加推送通道',
    editChannel: '编辑推送通道',
    test: '测试',
    testing: '发送中…',
    testSent: '测试推送已发出',
    testFailed: (reason: string) => `发送失败：${reason}`,
    edit: '编辑',
    remove: '删除',
    enable: '启用推送通道',
    kind: '通道类型',
    kindLabels: { bark: 'Bark', ntfy: 'ntfy', webhook: 'Webhook' } as Record<PushChannelKind, string>,
    name: '名称',
    namePlaceholder: '例如：我的 iPhone',
    barkServer: 'Bark 服务地址',
    barkServerPlaceholder: 'https://api.day.app',
    barkKey: 'Device Key',
    barkKeyPlaceholder: '从 Bark App 复制设备 Key',
    barkKeyKeepPlaceholder: '留空则保留已保存的 Key',
    barkGroup: '通知分组（可选）',
    barkSound: '提示音（可选）',
    ntfyServer: 'ntfy 服务地址',
    ntfyServerPlaceholder: 'https://ntfy.sh',
    ntfyTopic: 'Topic 主题名',
    ntfyTopicPlaceholder: '建议使用不易猜到的随机主题名',
    ntfyToken: '访问令牌（可选）',
    ntfyTokenPlaceholder: '私有服务填写 Bearer Token',
    ntfyTokenKeepPlaceholder: '留空则保留已保存的令牌',
    webhookUrl: 'Webhook URL',
    webhookUrlPlaceholder: 'https://example.com/latch-hook',
    webhookToken: 'Bearer Token（可选）',
    webhookTokenPlaceholder: '以 Authorization: Bearer 发送',
    webhookTokenKeepPlaceholder: '留空则保留已保存的令牌',
    eventsHeading: '触发提醒的事件',
    privacyHeading: '隐私与网络',
    eventApproval: '待审批与方案确认',
    eventQuestion: 'Agent 提问与阻塞',
    eventCompleted: '会话完成与汇总',
    eventFailed: '执行异常与失败',
    eventTags: {
      approval: '审批',
      question: '提问',
      completed: '完成',
      failed: '异常',
    } as Record<keyof PushChannelEvents, string>,
    includeTitle: '推送中包含非私有会话标题',
    includeTitleDetail: '关闭时仅发送类型与项目名；私有会话永远不会包含会话标题。',
    allowPrivate: '允许局域网 / Tailscale 内网地址',
    allowPrivateDetail: '仅在自建内网 Bark / ntfy / Webhook 时开启；云主机元数据地址始终禁止。',
    cancel: '取消',
    save: '保存',
    saving: '保存中…',
    loadFailed: '无法读取手机推送状态。',
  },
  {
    sectionTitle: 'Phone push',
    sectionMeta: 'This Mac',
    sectionTip:
      'When your phone leaves the app for over 30 s, the relay tunnel sleeps to save battery and completion, failure, and approval alerts arrive via push channels.',
    apnsTitle: 'Apple lock-screen push',
    apnsViaDirect: 'Key on this Mac',
    apnsViaBridge: 'Via relay',
    apnsViaAutomatic: 'Via your relay',
    apnsPhones: (count: number) => (count > 0 ? `${count} phone(s)` : 'No phone turned it on'),
    apnsNotConfigured: 'No Apple push key. Add Bark, ntfy, or a custom webhook without an Apple Developer account.',
    apnsUnusable: "Setup can't be used · see host.log",
    environmentLabels: { production: 'Production', sandbox: 'Development' } as Record<'production' | 'sandbox', string>,
    appleKey: 'Apple key',
    appleKeyTitle: 'Apple push key',
    teamId: 'Team ID',
    keyId: 'Key ID',
    idFormatPlaceholder: '10 letters or digits',
    environment: 'Environment',
    keyFile: '.p8 key',
    chooseKey: 'Choose .p8 file',
    keyChosen: (name: string) => `Chosen: ${name}`,
    keyKept: 'Saved · choose a file to replace it',
    keyNotP8: 'Not a .p8 key file',
    removeKey: 'Remove key',
    confirmRemoveKeyTitle: 'Remove Apple push key?',
    confirmRemoveKeyMessage:
      'This Mac will stop sending direct Apple lock-screen pushes (falling back to a relay push bridge if configured).',
    confirmRemoveChannelTitle: (name: string) => `Delete push channel “${name}”?`,
    confirmRemoveChannelMessage: 'This channel will stop receiving alerts and its saved token will be removed.',
    testPhones: 'Test',
    testPhonesSent: (count: number) => `Sent to ${count} phone(s)`,
    statusReady: 'Ready',
    statusOff: 'Not configured',
    statusWarn: 'Unusable',
    lastDelivered: (time: string) => `Last delivered: ${time}`,
    lastFailed: (reason: string) => `Last error: ${reason}`,
    noChannels: 'Bark · ntfy · Webhook',
    noChannelsHint: 'Through your own push service; a failed delivery is tried 3 times.',
    addChannel: 'Add push channel',
    editChannel: 'Edit push channel',
    test: 'Test',
    testing: 'Sending…',
    testSent: 'Test push sent',
    testFailed: (reason: string) => `Failed: ${reason}`,
    edit: 'Edit',
    remove: 'Delete',
    enable: 'Enable push channel',
    kind: 'Channel type',
    kindLabels: { bark: 'Bark', ntfy: 'ntfy', webhook: 'Webhook' } as Record<PushChannelKind, string>,
    name: 'Name',
    namePlaceholder: 'e.g. My iPhone',
    barkServer: 'Bark server URL',
    barkServerPlaceholder: 'https://api.day.app',
    barkKey: 'Device Key',
    barkKeyPlaceholder: 'Paste your Bark device key',
    barkKeyKeepPlaceholder: 'Leave blank to keep saved key',
    barkGroup: 'Notification group (optional)',
    barkSound: 'Sound (optional)',
    ntfyServer: 'ntfy server URL',
    ntfyServerPlaceholder: 'https://ntfy.sh',
    ntfyTopic: 'Topic',
    ntfyTopicPlaceholder: 'Use a hard-to-guess topic name',
    ntfyToken: 'Auth token (optional)',
    ntfyTokenPlaceholder: 'Bearer token for private servers',
    ntfyTokenKeepPlaceholder: 'Leave blank to keep saved token',
    webhookUrl: 'Webhook URL',
    webhookUrlPlaceholder: 'https://example.com/latch-hook',
    webhookToken: 'Bearer token (optional)',
    webhookTokenPlaceholder: 'Sent as Authorization: Bearer',
    webhookTokenKeepPlaceholder: 'Leave blank to keep saved token',
    eventsHeading: 'Events to push',
    privacyHeading: 'Privacy & network',
    eventApproval: 'Approvals & plan reviews',
    eventQuestion: 'Agent questions & blockers',
    eventCompleted: 'Session completions & summaries',
    eventFailed: 'Failures & unexpected stops',
    eventTags: {
      approval: 'Approval',
      question: 'Question',
      completed: 'Done',
      failed: 'Error',
    } as Record<keyof PushChannelEvents, string>,
    includeTitle: 'Include non-private session titles',
    includeTitleDetail: 'When off, only event type and project name are sent. Private sessions never include titles.',
    allowPrivate: 'Allow LAN / Tailscale private addresses',
    allowPrivateDetail: 'Enable only for self-hosted private Bark/ntfy/Webhook servers. Cloud metadata IPs are always blocked.',
    cancel: 'Cancel',
    save: 'Save',
    saving: 'Saving…',
    loadFailed: 'Could not load phone push status.',
  },
)

const DEFAULT_EVENTS: PushChannelEvents = {
  approval: true,
  question: true,
  completed: true,
  failed: true,
}

type ChannelFormState = {
  editingId: string | null
  kind: PushChannelKind
  name: string
  serverUrl: string
  deviceKey: string
  group: string
  sound: string
  topic: string
  token: string
  url: string
  includeTitle: boolean
  allowPrivate: boolean
  events: PushChannelEvents
}

function emptyForm(kind: PushChannelKind = 'bark'): ChannelFormState {
  return {
    editingId: null,
    kind,
    name: '',
    serverUrl: kind === 'bark' ? 'https://api.day.app' : 'https://ntfy.sh',
    deviceKey: '',
    group: 'Latch',
    sound: '',
    topic: '',
    token: '',
    url: '',
    includeTitle: false,
    allowPrivate: false,
    events: { ...DEFAULT_EVENTS },
  }
}

function editFormFor(channel: PushChannelView): ChannelFormState {
  return {
    editingId: channel.id,
    kind: channel.kind,
    name: channel.name,
    serverUrl: channel.serverUrl ?? (channel.kind === 'bark' ? 'https://api.day.app' : 'https://ntfy.sh'),
    deviceKey: '',
    group: channel.group ?? '',
    sound: channel.sound ?? '',
    topic: channel.topic ?? '',
    token: '',
    url: channel.kind === 'webhook' ? channel.endpointSummary : '',
    includeTitle: channel.includeTitle,
    allowPrivate: channel.allowPrivate,
    events: { ...channel.events },
  }
}

function formatTime(value: string | number): string {
  const ms = typeof value === 'number' ? value : Date.parse(value)
  return Number.isFinite(ms) ? new Date(ms).toLocaleString(currentLocale()) : String(value)
}

function channelIcon(kind: PushChannelKind) {
  if (kind === 'webhook') return Webhook
  return kind === 'bark' ? Smartphone : Bell
}

type AppleKeyForm = { teamId: string; keyId: string; environment: 'production' | 'sandbox'; privateKey: string; fileName: string }

/**
 * Phone push on this Mac: Apple lock-screen push (its state, and its key, entered only in the Mac app) and the person's
 * own Bark / ntfy / webhook channels.
 */
export function PushChannelsSection({ enabled, appleKey = false }: { enabled: boolean; appleKey?: boolean }) {
  const api = useApi()
  useLocale()
  const formId = useId()
  const [status, setStatus] = useState<PushStatusResponse | null>(null)
  const [error, setError] = useState('')
  const [busyId, setBusyId] = useState<string | null>(null)
  const [testState, setTestState] = useState<Record<string, { busy: boolean; ok?: boolean; message?: string }>>({})
  const [dialogOpen, setDialogOpen] = useState(false)
  const [form, setForm] = useState<ChannelFormState>(() => emptyForm('bark'))
  const [saving, setSaving] = useState(false)
  const [formError, setFormError] = useState('')
  const [keyOpen, setKeyOpen] = useState(false)
  const [keyForm, setKeyForm] = useState<AppleKeyForm>({ teamId: '', keyId: '', environment: 'production', privateKey: '', fileName: '' })
  const [keyBusy, setKeyBusy] = useState(false)
  const [keyError, setKeyError] = useState('')
  const [confirmRemoveKey, setConfirmRemoveKey] = useState(false)
  const [confirmRemoveChannel, setConfirmRemoveChannel] = useState<PushChannelView | null>(null)
  const [phoneTest, setPhoneTest] = useState<{ busy: boolean; ok?: boolean; message?: string }>({ busy: false })
  const keyInput = useRef<HTMLInputElement>(null)

  const load = useCallback(async () => {
    if (!enabled) return
    try {
      const next = await api<PushStatusResponse>('native/push/status')
      setStatus(next)
      setError('')
    } catch (cause) {
      setError(inlineError(cause) || COPY.loadFailed)
    }
  }, [api, enabled])

  useEffect(() => {
    if (!enabled) return undefined
    void load()
    const onVisible = () => {
      if (!document.hidden) void load()
    }
    window.addEventListener('focus', onVisible)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      window.removeEventListener('focus', onVisible)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [enabled, load])

  if (!enabled) return null

  const apns = status?.health.apns
  const channels = status?.channels ?? []

  const openCreate = () => {
    setForm(emptyForm('bark'))
    setFormError('')
    setDialogOpen(true)
  }

  const openEdit = (channel: PushChannelView) => {
    setForm(editFormFor(channel))
    setFormError('')
    setDialogOpen(true)
  }

  const toggleChannel = async (channel: PushChannelView, nextEnabled: boolean) => {
    setBusyId(channel.id)
    setError('')
    try {
      await api(`native/push-channels/${channel.id}`, { method: 'PUT', body: { enabled: nextEnabled } })
      await load()
    } catch (cause) {
      setError(inlineError(cause))
    } finally {
      setBusyId(null)
    }
  }

  const deleteChannel = async (channel: PushChannelView) => {
    setBusyId(channel.id)
    setError('')
    try {
      await api(`native/push-channels/${channel.id}`, { method: 'DELETE' })
      await load()
    } catch (cause) {
      setError(inlineError(cause))
    } finally {
      setBusyId(null)
    }
  }

  const testChannel = async (channel: PushChannelView) => {
    setTestState(current => ({ ...current, [channel.id]: { busy: true } }))
    try {
      const result = await api<{ ok: boolean; error?: string }>('native/push/test', {
        method: 'POST',
        body: { target: 'channel', channelId: channel.id },
      })
      setTestState(current => ({
        ...current,
        [channel.id]: {
          busy: false,
          ok: result.ok,
          message: result.ok ? COPY.testSent : COPY.testFailed(result.error ?? 'error'),
        },
      }))
      await load()
    } catch (cause) {
      setTestState(current => ({
        ...current,
        [channel.id]: { busy: false, ok: false, message: COPY.testFailed(inlineError(cause)) },
      }))
    }
  }

  const submitForm = async () => {
    setSaving(true)
    setFormError('')
    try {
      const base = {
        name: form.name.trim(),
        events: form.events,
        includeTitle: form.includeTitle,
        allowPrivate: form.allowPrivate,
      }
      if (form.editingId) {
        const patch: Record<string, unknown> = { ...base }
        if (form.kind === 'bark') {
          patch.serverUrl = form.serverUrl.trim()
          if (form.deviceKey.trim()) patch.deviceKey = form.deviceKey.trim()
          patch.group = form.group.trim() || null
          patch.sound = form.sound.trim() || null
        } else if (form.kind === 'ntfy') {
          patch.serverUrl = form.serverUrl.trim()
          patch.topic = form.topic.trim()
          if (form.token.trim()) patch.authToken = form.token.trim()
        } else {
          if (form.url.trim()) patch.url = form.url.trim()
          if (form.token.trim()) patch.bearerToken = form.token.trim()
        }
        await api(`native/push-channels/${form.editingId}`, { method: 'PUT', body: patch })
      } else {
        const payload =
          form.kind === 'bark'
            ? {
                kind: 'bark',
                ...base,
                serverUrl: form.serverUrl.trim() || 'https://api.day.app',
                deviceKey: form.deviceKey.trim(),
                ...(form.group.trim() ? { group: form.group.trim() } : {}),
                ...(form.sound.trim() ? { sound: form.sound.trim() } : {}),
              }
            : form.kind === 'ntfy'
              ? {
                  kind: 'ntfy',
                  ...base,
                  serverUrl: form.serverUrl.trim() || 'https://ntfy.sh',
                  topic: form.topic.trim(),
                  ...(form.token.trim() ? { authToken: form.token.trim() } : {}),
                }
              : {
                  kind: 'webhook',
                  ...base,
                  url: form.url.trim(),
                  ...(form.token.trim() ? { bearerToken: form.token.trim() } : {}),
                }
        await api('native/push-channels', { method: 'POST', body: payload })
      }
      setDialogOpen(false)
      await load()
    } catch (cause) {
      setFormError(inlineError(cause))
    } finally {
      setSaving(false)
    }
  }

  const apnsDescription = () => {
    // 未配置 stands at the row's end; what to use instead is the row's tip.
    if (!apns || apns.state === 'not-configured') return undefined
    if (apns.state === 'unusable') return COPY.apnsUnusable
    const via = apns.mode === 'relay-bridge' ? (apns.automatic ? COPY.apnsViaAutomatic : COPY.apnsViaBridge) : COPY.apnsViaDirect
    const environment = apns.file?.mode === 'direct' ? COPY.environmentLabels[apns.file.environment] : undefined
    const base = [via, environment, COPY.apnsPhones(apns.subscribedDevices)].filter(Boolean).join(' · ')
    if (apns.lastError) return `${base} · ${COPY.lastFailed(apns.lastError)}`
    if (apns.lastSentAt) return `${base} · ${COPY.lastDelivered(formatTime(apns.lastSentAt))}`
    return base
  }

  const savedKey = apns?.file?.mode === 'direct' ? apns.file : undefined

  const openKey = () => {
    setKeyForm({
      teamId: savedKey?.teamId ?? '',
      keyId: savedKey?.keyId ?? '',
      environment: savedKey?.environment ?? 'production',
      privateKey: '',
      fileName: '',
    })
    setKeyError('')
    setKeyOpen(true)
  }

  const chooseKey = async (file: File | undefined) => {
    if (!file) return
    // A .p8 is a few hundred bytes of PEM; anything large is not one.
    const text = file.size <= 4096 ? await file.text() : ''
    if (!text.includes('PRIVATE KEY')) {
      setKeyError(COPY.keyNotP8)
      return
    }
    setKeyForm(current => ({ ...current, privateKey: text, fileName: file.name }))
    setKeyError('')
  }

  const saveKey = async () => {
    setKeyBusy(true)
    setKeyError('')
    try {
      await api('native/push/apns', {
        method: 'PUT',
        body: {
          teamId: keyForm.teamId.trim().toUpperCase(),
          keyId: keyForm.keyId.trim().toUpperCase(),
          environment: keyForm.environment,
          ...(keyForm.privateKey.length > 0 ? { privateKey: keyForm.privateKey } : {}),
        },
      })
      setKeyForm(current => ({ ...current, privateKey: '', fileName: '' }))
      setKeyOpen(false)
      await load()
    } catch (cause) {
      setKeyError(inlineError(cause))
    } finally {
      setKeyBusy(false)
    }
  }

  const removeKey = async () => {
    setKeyBusy(true)
    setKeyError('')
    try {
      await api('native/push/apns', { method: 'DELETE' })
      setKeyOpen(false)
      await load()
    } catch (cause) {
      setKeyError(inlineError(cause))
    } finally {
      setKeyBusy(false)
    }
  }

  const testPhones = async () => {
    setPhoneTest({ busy: true })
    try {
      const result = await api<{ ok: boolean; delivery: string; devices?: number }>('native/push/test', {
        method: 'POST',
        body: { target: 'apns' },
      })
      setPhoneTest({
        busy: false,
        ok: result.ok,
        message: result.ok ? COPY.testPhonesSent(result.devices ?? 1) : COPY.testFailed(result.delivery),
      })
      await load()
    } catch (cause) {
      setPhoneTest({ busy: false, ok: false, message: COPY.testFailed(inlineError(cause)) })
    }
  }

  const keyComplete =
    /^[A-Za-z0-9]{10}$/u.test(keyForm.teamId.trim())
    && /^[A-Za-z0-9]{10}$/u.test(keyForm.keyId.trim())
    && (Boolean(savedKey) || keyForm.privateKey.length > 0)

  const canSubmit =
    form.name.trim().length > 0
    && (form.kind === 'bark'
      ? form.serverUrl.trim().length > 0 && (form.editingId !== null || form.deviceKey.trim().length > 0)
      : form.kind === 'ntfy'
        ? form.serverUrl.trim().length > 0 && form.topic.trim().length > 0
        : form.url.trim().length > 0)

  return (
    <>
      <SettingsGroup title={COPY.sectionTitle} anchor="mobile-push" meta={COPY.sectionMeta} tip={COPY.sectionTip}>
        <div className="push-channel-row" data-testid="push-apns-row">
          <SettingsRow
            leading={<IconTile icon={Smartphone} />}
            title={COPY.apnsTitle}
            record
            description={apnsDescription()}
            tip={!apns || apns.state === 'not-configured' ? COPY.apnsNotConfigured : undefined}
            trailing={
              <span className="push-channel-actions">
                <StatusWord tone={apns?.state === 'unusable' ? 'warn' : 'neutral'}>
                  {apns?.state === 'ready' ? COPY.statusReady : apns?.state === 'unusable' ? COPY.statusWarn : COPY.statusOff}
                </StatusWord>
                {apns?.state === 'ready' && apns.subscribedDevices > 0 && (
                  <Button size="xs" icon={Send} loading={phoneTest.busy} disabled={phoneTest.busy} onClick={() => void testPhones()}>
                    {phoneTest.busy ? COPY.testing : COPY.testPhones}
                  </Button>
                )}
                {appleKey && (
                  <Button size="xs" icon={KeyRound} onClick={openKey}>
                    {COPY.appleKey}
                  </Button>
                )}
              </span>
            }
          />
          {!phoneTest.busy && phoneTest.message && (
            <div className="push-channel-feedback">
              <StatusWord tone={phoneTest.ok ? 'done' : 'failed'}>{phoneTest.message}</StatusWord>
            </div>
          )}
        </div>
        {channels.length === 0 ? (
          <SettingsRow
            className="push-channel-empty-row"
            leading={<IconTile icon={Bell} />}
            title={COPY.noChannels}
            record
            tip={COPY.noChannelsHint}
            trailing={
              <Button size="sm" icon={Plus} onClick={openCreate}>
                {COPY.addChannel}
              </Button>
            }
          />
        ) : (
          <>
            {channels.map(channel => {
              const test = testState[channel.id]
              const rowBusy = busyId === channel.id || test?.busy === true
              const activeEvents = (Object.keys(COPY.eventTags) as Array<keyof PushChannelEvents>)
                .filter(key => channel.events[key])
                .map(key => COPY.eventTags[key])
              const deliveryLine = channel.lastError
                ? COPY.lastFailed(channel.lastError)
                : channel.lastSentAt
                  ? COPY.lastDelivered(formatTime(channel.lastSentAt))
                  : undefined
              return (
                <div key={channel.id} className="push-channel-row" data-testid="push-channel-row">
                  <SettingsRow
                    leading={<IconTile icon={channelIcon(channel.kind)} />}
                    title={`${channel.name} · ${COPY.kindLabels[channel.kind]}`}
                    record
                    description={
                      <span className="push-channel-meta">
                        <span>{channel.endpointSummary}</span>
                        {activeEvents.length > 0 && <span className="push-channel-events">{activeEvents.join(' · ')}</span>}
                        {deliveryLine && <span>{deliveryLine}</span>}
                      </span>
                    }
                    trailing={
                      <span className="push-channel-actions">
                        <Button
                          size="xs"
                          icon={Send}
                          loading={test?.busy === true}
                          disabled={rowBusy}
                          onClick={() => void testChannel(channel)}>
                          {test?.busy ? COPY.testing : COPY.test}
                        </Button>
                        <IconButton size="xs" icon={Pencil} label={COPY.edit} disabled={rowBusy} onClick={() => openEdit(channel)} />
                        <IconButton
                          size="xs"
                          icon={Trash2}
                          label={COPY.remove}
                          disabled={rowBusy}
                          onClick={() => setConfirmRemoveChannel(channel)}
                        />
                        <Switch
                          label={COPY.enable}
                          checked={channel.enabled}
                          disabled={rowBusy}
                          onCheckedChange={checked => void toggleChannel(channel, checked)}
                        />
                      </span>
                    }
                  />
                  {test && !test.busy && test.message && (
                    <div className="push-channel-feedback">
                      <StatusWord tone={test.ok ? 'done' : 'failed'}>{test.message}</StatusWord>
                    </div>
                  )}
                </div>
              )
            })}
            <div className="push-channel-footer">
              <Button size="sm" icon={Plus} onClick={openCreate}>
                {COPY.addChannel}
              </Button>
            </div>
          </>
        )}
      </SettingsGroup>
      {error && <InlineNotice tone="error">{error}</InlineNotice>}
      <Dialog
        open={keyOpen}
        size="md"
        title={COPY.appleKeyTitle}
        onClose={() => {
          if (!keyBusy) setKeyOpen(false)
        }}
        footer={
          <>
            {savedKey && (
              <Button size="md" variant="danger" icon={Trash2} disabled={keyBusy} onClick={() => setConfirmRemoveKey(true)}>
                {COPY.removeKey}
              </Button>
            )}
            <Button size="md" disabled={keyBusy} onClick={() => setKeyOpen(false)}>
              {COPY.cancel}
            </Button>
            <Button size="md" variant="primary" loading={keyBusy} disabled={!keyComplete || keyBusy} onClick={() => void saveKey()}>
              {keyBusy ? COPY.saving : COPY.save}
            </Button>
          </>
        }>
        <div className="push-channel-form" data-testid="apple-key-form">
          <div className="push-channel-grid">
            <TextField
              label={COPY.teamId}
              placeholder={COPY.idFormatPlaceholder}
              value={keyForm.teamId}
              maxLength={10}
              autoComplete="off"
              spellCheck={false}
              disabled={keyBusy}
              onChange={event => {
                const teamId = event.currentTarget.value
                setKeyForm(current => ({ ...current, teamId }))
              }}
            />
            <TextField
              label={COPY.keyId}
              placeholder={COPY.idFormatPlaceholder}
              value={keyForm.keyId}
              maxLength={10}
              autoComplete="off"
              spellCheck={false}
              disabled={keyBusy}
              onChange={event => {
                const keyId = event.currentTarget.value
                setKeyForm(current => ({ ...current, keyId }))
              }}
            />
          </div>
          <div className="push-channel-kind-field">
            <span className="push-channel-kind-label">{COPY.environment}</span>
            <SegmentedControl<'production' | 'sandbox'>
              label={COPY.environment}
              size="md"
              value={keyForm.environment}
              options={[
                { value: 'production', label: COPY.environmentLabels.production },
                { value: 'sandbox', label: COPY.environmentLabels.sandbox },
              ]}
              onValueChange={environment => setKeyForm(current => ({ ...current, environment }))}
            />
          </div>
          <SettingsRow
            leading={<IconTile icon={FileKey} />}
            title={COPY.keyFile}
            description={keyForm.fileName ? COPY.keyChosen(keyForm.fileName) : savedKey ? COPY.keyKept : undefined}
            trailing={
              <Button size="sm" disabled={keyBusy} onClick={() => keyInput.current?.click()}>
                {COPY.chooseKey}
              </Button>
            }
          />
          <input
            ref={keyInput}
            type="file"
            accept=".p8"
            hidden
            data-testid="apple-key-file"
            onChange={event => {
              const chosen = event.currentTarget.files?.[0]
              event.currentTarget.value = ''
              void chooseKey(chosen)
            }}
          />
          {keyError && <InlineNotice tone="error">{keyError}</InlineNotice>}
        </div>
      </Dialog>
      {confirmRemoveKey && (
        <ConfirmDialog
          title={COPY.confirmRemoveKeyTitle}
          message={COPY.confirmRemoveKeyMessage}
          confirmLabel={COPY.removeKey}
          danger
          onConfirm={async () => {
            setConfirmRemoveKey(false)
            await removeKey()
          }}
          onClose={() => setConfirmRemoveKey(false)}
        />
      )}
      {confirmRemoveChannel && (
        <ConfirmDialog
          title={COPY.confirmRemoveChannelTitle(confirmRemoveChannel.name)}
          message={COPY.confirmRemoveChannelMessage}
          confirmLabel={COPY.remove}
          danger
          onConfirm={async () => {
            const target = confirmRemoveChannel
            setConfirmRemoveChannel(null)
            await deleteChannel(target)
          }}
          onClose={() => setConfirmRemoveChannel(null)}
        />
      )}
      <Dialog
        open={dialogOpen}
        size="lg"
        title={form.editingId ? COPY.editChannel : COPY.addChannel}
        onClose={() => {
          if (!saving) setDialogOpen(false)
        }}
        footer={
          <>
            <Button size="md" disabled={saving} onClick={() => setDialogOpen(false)}>
              {COPY.cancel}
            </Button>
            <Button size="md" variant="primary" type="submit" form={formId} loading={saving} disabled={!canSubmit || saving}>
              {saving ? COPY.saving : COPY.save}
            </Button>
          </>
        }>
        <form
          id={formId}
          className="push-channel-form"
          onSubmit={event => {
            event.preventDefault()
            if (canSubmit && !saving) void submitForm()
          }}>
          {!form.editingId && (
            <div className="push-channel-kind-field">
              <span className="push-channel-kind-label">{COPY.kind}</span>
              <SegmentedControl<PushChannelKind>
                label={COPY.kind}
                size="md"
                value={form.kind}
                options={[
                  { value: 'bark', label: COPY.kindLabels.bark },
                  { value: 'ntfy', label: COPY.kindLabels.ntfy },
                  { value: 'webhook', label: COPY.kindLabels.webhook },
                ]}
                onValueChange={nextKind => {
                  setForm(current => ({
                    ...emptyForm(nextKind),
                    name: current.name,
                    events: current.events,
                    includeTitle: current.includeTitle,
                    allowPrivate: current.allowPrivate,
                  }))
                  setFormError('')
                }}
              />
            </div>
          )}
          <TextField
            label={COPY.name}
            placeholder={COPY.namePlaceholder}
            value={form.name}
            disabled={saving}
            onChange={event => {
              const name = event.currentTarget.value
              setForm(current => ({ ...current, name }))
            }}
          />
          {form.kind === 'bark' && (
            <>
              <TextField
                label={COPY.barkServer}
                placeholder={COPY.barkServerPlaceholder}
                value={form.serverUrl}
                disabled={saving}
                onChange={event => {
                  const serverUrl = event.currentTarget.value
                  setForm(current => ({ ...current, serverUrl }))
                }}
              />
              <TextField
                label={COPY.barkKey}
                type="password"
                placeholder={form.editingId ? COPY.barkKeyKeepPlaceholder : COPY.barkKeyPlaceholder}
                value={form.deviceKey}
                disabled={saving}
                onChange={event => {
                  const deviceKey = event.currentTarget.value
                  setForm(current => ({ ...current, deviceKey }))
                }}
              />
              <div className="push-channel-grid">
                <TextField
                  label={COPY.barkGroup}
                  value={form.group}
                  disabled={saving}
                  onChange={event => {
                    const group = event.currentTarget.value
                    setForm(current => ({ ...current, group }))
                  }}
                />
                <TextField
                  label={COPY.barkSound}
                  value={form.sound}
                  disabled={saving}
                  onChange={event => {
                    const sound = event.currentTarget.value
                    setForm(current => ({ ...current, sound }))
                  }}
                />
              </div>
            </>
          )}
          {form.kind === 'ntfy' && (
            <>
              <TextField
                label={COPY.ntfyServer}
                placeholder={COPY.ntfyServerPlaceholder}
                value={form.serverUrl}
                disabled={saving}
                onChange={event => {
                  const serverUrl = event.currentTarget.value
                  setForm(current => ({ ...current, serverUrl }))
                }}
              />
              <TextField
                label={COPY.ntfyTopic}
                placeholder={COPY.ntfyTopicPlaceholder}
                value={form.topic}
                disabled={saving}
                onChange={event => {
                  const topic = event.currentTarget.value
                  setForm(current => ({ ...current, topic }))
                }}
              />
              <TextField
                label={COPY.ntfyToken}
                type="password"
                placeholder={form.editingId ? COPY.ntfyTokenKeepPlaceholder : COPY.ntfyTokenPlaceholder}
                value={form.token}
                disabled={saving}
                onChange={event => {
                  const token = event.currentTarget.value
                  setForm(current => ({ ...current, token }))
                }}
              />
            </>
          )}
          {form.kind === 'webhook' && (
            <>
              <TextField
                label={COPY.webhookUrl}
                placeholder={COPY.webhookUrlPlaceholder}
                value={form.url}
                disabled={saving}
                onChange={event => {
                  const url = event.currentTarget.value
                  setForm(current => ({ ...current, url }))
                }}
              />
              <TextField
                label={COPY.webhookToken}
                type="password"
                placeholder={form.editingId ? COPY.webhookTokenKeepPlaceholder : COPY.webhookTokenPlaceholder}
                value={form.token}
                disabled={saving}
                onChange={event => {
                  const token = event.currentTarget.value
                  setForm(current => ({ ...current, token }))
                }}
              />
            </>
          )}
          <SettingsGroup title={COPY.eventsHeading}>
            <SwitchRow
              className="settings-row"
              title={COPY.eventApproval}
              checked={form.events.approval}
              disabled={saving}
              onCheckedChange={approval => setForm(current => ({ ...current, events: { ...current.events, approval } }))}
            />
            <SwitchRow
              className="settings-row"
              title={COPY.eventQuestion}
              checked={form.events.question}
              disabled={saving}
              onCheckedChange={question => setForm(current => ({ ...current, events: { ...current.events, question } }))}
            />
            <SwitchRow
              className="settings-row"
              title={COPY.eventCompleted}
              checked={form.events.completed}
              disabled={saving}
              onCheckedChange={completed => setForm(current => ({ ...current, events: { ...current.events, completed } }))}
            />
            <SwitchRow
              className="settings-row"
              title={COPY.eventFailed}
              checked={form.events.failed}
              disabled={saving}
              onCheckedChange={failed => setForm(current => ({ ...current, events: { ...current.events, failed } }))}
            />
          </SettingsGroup>
          <SettingsGroup title={COPY.privacyHeading}>
            <SwitchRow
              className="settings-row"
              title={COPY.includeTitle}
              tooltip={COPY.includeTitleDetail}
              checked={form.includeTitle}
              disabled={saving}
              onCheckedChange={includeTitle => setForm(current => ({ ...current, includeTitle }))}
            />
            <SwitchRow
              className="settings-row"
              title={COPY.allowPrivate}
              tooltip={COPY.allowPrivateDetail}
              checked={form.allowPrivate}
              disabled={saving}
              onCheckedChange={allowPrivate => setForm(current => ({ ...current, allowPrivate }))}
            />
          </SettingsGroup>
          {formError && <InlineNotice tone="error">{formError}</InlineNotice>}
        </form>
      </Dialog>
    </>
  )
}

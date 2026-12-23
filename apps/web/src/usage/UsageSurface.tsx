import { useEffect, type ReactNode } from 'react'
import type { AppSnapshot, HarnessInfo } from '@latch-code/protocol'
import { Button, Modal, ModalHeader, Spinner } from '@latch-code/ui'
import { harnessName } from '../composerChoice.ts'
import { deferredComponent } from '../components/DeferredContent.tsx'
import { formatTokens } from '../format.ts'
import { costsText } from '../settings/modelSpend.ts'
import { useApi } from '../core/hostScope.tsx'
import { hostView, type DeviceAccess } from '../core/permissions.ts'
import { computerName } from '../core/securityCopy.ts'
import type { UsageTotals } from './usage.ts'
import { bindQuotaResetAuthority, closeUsage, openUsage, refreshLimits, useUsageRequest } from './surface.ts'
import type { UsageBody as UsageBodyView } from './UsageSurfaceBody.tsx'
import { defineCopy, formatNumber, plural, useLocale } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    title: '额度与用量',
    titleOf: (computer: string) => `${computer} 的额度与用量`,
    reading: '正在读取额度',
    signedOut: '未登录',
    missingKey: '无 API 密钥',
    readFailed: '读取失败',
    retry: '重试',
    afterTurn: '只在对话中报告',
    notAdded: '未添加',
    noReport: '尚未报告额度',
    recent: '近 7 天',
    turns: (value1: string | number) => `${value1} 轮`,
    tokens: (value1: string | number) => `${value1} tokens`,
    recentTip: (name: string) => `${name} 经 Latch 的用量`,
  },
  {
    title: 'Limits and usage',
    titleOf: (computer: string) => `Limits and usage on ${computer}`,
    reading: 'Reading limits',
    signedOut: 'Signed out',
    missingKey: 'No API key',
    readFailed: "Couldn't read limits",
    retry: 'Retry',
    afterTurn: 'Reported during conversations',
    notAdded: 'Not added',
    noReport: 'No limits reported yet',
    recent: 'Last 7 days',
    turns: (value1: string | number) => `${value1} turns`,
    tokens: (value1: string | number) => `${value1} tokens`,
    recentTip: (name: string) => `${name} usage through Latch`,
  },
)

function UsageSurfaceFallback({ children }: { children: ReactNode }) {
  useLocale()
  const api = useApi()
  return (
    <>
      <ModalHeader title={COPY.title} onClose={() => closeUsage(api)} />
      <div className="ui-modal-body usage-body usage-surface-fallback">{children}</div>
    </>
  )
}

const UsageSurfaceBody = deferredComponent<Parameters<typeof UsageBodyView>[0]>(
  () => import('./UsageSurfaceBody.tsx').then(module => ({ default: module.UsageBody })),
  () => COPY.title,
  (_props, body) => <UsageSurfaceFallback>{body}</UsageSurfaceFallback>,
)

export function preloadUsageSurface(): void {
  UsageSurfaceBody.preload()
}

/** Who is asking: Host, device, data scope and scopes. */
function audienceOf(snapshot: AppSnapshot, access: DeviceAccess): string {
  return JSON.stringify([
    hostView(snapshot)?.hostId,
    snapshot.instanceId,
    snapshot.device.id,
    snapshot.device.dataScope,
    [...access.scopes].toSorted(),
  ])
}

/**
 * 额度与用量: one surface for a Harness's subscription limits and for what model requests used. Opened by click from the
 * composer's chip (scoped to that Harness or service), from the global entry and by its shortcut.
 */
export function UsageSurface({
  snapshot,
  access,
  offline,
  phone,
}: {
  snapshot: AppSnapshot
  access: DeviceAccess
  offline: boolean
  phone: boolean
}) {
  useLocale()
  const request = useUsageRequest()
  const api = useApi()
  const audience = audienceOf(snapshot, access)
  useEffect(() => {
    bindQuotaResetAuthority(api, audience)
  }, [api, audience])
  const viewing = access.scopes.has('view')
  useEffect(() => {
    if (!viewing) closeUsage(api)
  }, [api, viewing])
  if (!viewing || !request) return null
  return (
    <Modal
      label={api.own ? COPY.title : COPY.titleOf(computerName(snapshot.hostName))}
      variant={phone ? 'sheet' : 'dialog'}
      size="xl"
      className="usage-surface"
      onClose={() => closeUsage(api)}>
      <UsageSurfaceBody
        key={audience}
        request={request}
        snapshot={snapshot}
        offline={offline}
        phone={phone}
        asks={access.scopes.has('run')}
      />
    </Modal>
  )
}

/**
 * What a Harness's row says while it has no figure: reading, why there is none, or that it reports only in a turn.
 * `reading`: this view asked the Host to read it and has not heard the end of that yet.
 */
export function NoLimits({ harness, asks, reading }: { harness: HarnessInfo; asks: boolean; reading: boolean }) {
  const api = useApi()
  const read = harness.quotaRead
  if (read?.running)
    return (
      <p className="usage-muted usage-reading">
        <Spinner size={12} label={COPY.reading} />
      </p>
    )
  if (read?.failed?.reason === 'login') return <p className="usage-muted">{COPY.signedOut}</p>
  if (read?.failed?.reason === 'no-key') return <p className="usage-muted">{COPY.missingKey}</p>
  if (read?.failed)
    return (
      <p className="usage-muted usage-retry">
        <span>{COPY.readFailed}</span>
        {asks && (
          <>
            <span aria-hidden="true">·</span>
            <Button
              size="xs"
              variant="link"
              onClick={() => {
                void refreshLimits(api, [harness.id], true)
              }}>
              {COPY.retry}
            </Button>
          </>
        )}
      </p>
    )
  if (read?.afterTurn) return <p className="usage-muted">{COPY.afterTurn}</p>
  if (reading)
    return (
      <p className="usage-muted usage-reading">
        <Spinner size={12} label={COPY.reading} />
      </p>
    )
  // A preset not added yet is never read.
  if (harness.offer) return <p className="usage-muted">{COPY.notAdded}</p>
  return <p className="usage-muted">{COPY.noReport}</p>
}

/** A Harness with no figure of its plan: what it used through Latch lately, opening its usage. */
export function RecentUse({ harness, totals }: { harness: HarnessInfo; totals: UsageTotals }) {
  const api = useApi()
  const parts = [
    COPY.recent,
    totals.turns > 0 ? COPY.turns(formatNumber(totals.turns)) : undefined,
    totals.tokens !== undefined ? COPY.tokens(formatTokens(totals.tokens)) : undefined,
    costsText(totals.cost),
  ].filter((part): part is string => part !== undefined)
  return (
    <Button
      size="xs"
      variant="link"
      className="usage-recent"
      title={COPY.recentTip(harnessName(harness))}
      onClick={() => {
        openUsage(api, { view: 'usage', harnessId: harness.id })
      }}>
      {parts.join(' · ')}
    </Button>
  )
}

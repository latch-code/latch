import { useEffect } from 'react'
import type { AppSnapshot } from '@latch-code/protocol'
import { Modal } from '@latch-code/ui'
import { useApi } from '../core/hostScope.tsx'
import { hostView, type DeviceAccess } from '../core/permissions.ts'
import { computerName } from '../core/securityCopy.ts'
import { bindQuotaResetAuthority, closeUsage, useUsageRequest } from './surface.ts'
import { NoLimits, RecentUse, UsageBody as UsageSurfaceBody } from './UsageSurfaceBody.tsx'
import { defineCopy, useLocale } from '../core/i18n.ts'

export { NoLimits, RecentUse }

const COPY = defineCopy(
  {
    title: '额度与用量',
    titleOf: (computer: string) => `${computer} 的额度与用量`,
  },
  {
    title: 'Limits and usage',
    titleOf: (computer: string) => `Limits and usage on ${computer}`,
  },
)

export function preloadUsageSurface(): void {}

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

import { Fragment, useEffect, useState, type CSSProperties } from 'react'
import type { AppSnapshot, HarnessInfo, UsageSummary } from '@latch-code/protocol'
import { Button, Modal, ModalHeader, SegmentedControl, Spinner } from '@latch-code/ui'
import { HarnessTile } from '../components/BrandTile.tsx'
import { harnessName } from '../composerChoice.ts'
import { dateTime, formatTokens } from '../format.ts'
import { costsText } from '../settings/modelSpend.ts'
import { hostNow, useTicker } from '../core/hostClock.ts'
import { hostView, type DeviceAccess } from '../core/permissions.ts'
import { LimitWindow } from './LimitWindow.tsx'
import { QuotaResetCard } from './QuotaResetCard.tsx'
import { harnessLimits, LIMIT_WORDS, type LimitView } from './limits.ts'
import { usageTotals, type UsageTotals } from './usage.ts'
import {
  bindQuotaResetAuthority,
  closeUsage,
  openUsage,
  readUsage,
  refreshLimits,
  useUsageRequest,
  type UsageRequest,
  type UsageView as View,
} from './surface.ts'
import { UsageView } from './UsageView.tsx'
import { defineCopy, formatNumber, listText, useLocale } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    only: (name: string) => `只看 ${name}`,
    quota: '额度',
    usage: '用量',
    title: '额度与用量',
    view: '视图',
    allHarnesses: '全部 Harness',
    allServices: '全部服务',
    reading: '正在读取额度',
    signedOut: '未登录',
    missingKey: '无 API 密钥',
    readFailed: '读取失败',
    retry: '重试',
    afterTurn: '只在对话中报告',
    notAdded: '未添加',
    noReport: '尚未报告额度',
    offline: '连接中断，显示上次收到的额度',
    noDirect: '没有用自己登录的 Harness',
    observed: (value1: string | number) => `${value1} 读到`,
    unsupported: '不报告额度',
    recent: '近 7 天',
    turns: (value1: string | number) => `${value1} 轮`,
    tokens: (value1: string | number) => `${value1} tokens`,
    recentTip: (name: string) => `${name} 经 Latch 的用量`,
  },
  {
    only: (name: string) => `Showing only ${name}`,
    quota: 'Limits',
    usage: 'Usage',
    title: 'Limits and usage',
    view: 'View',
    allHarnesses: 'All Harnesses',
    allServices: 'All services',
    reading: 'Reading limits',
    signedOut: 'Signed out',
    missingKey: 'No API key',
    readFailed: "Couldn't read limits",
    retry: 'Retry',
    afterTurn: 'Reported during conversations',
    notAdded: 'Not added',
    noReport: 'No limits reported yet',
    offline: 'Disconnected. Showing the last reported limits',
    noDirect: 'No Harnesses with their own sign-in',
    observed: (value1: string | number) => `Read ${value1}`,
    unsupported: 'Limits unavailable',
    recent: 'Last 7 days',
    turns: (value1: string | number) => `${value1} turns`,
    tokens: (value1: string | number) => `${value1} tokens`,
    recentTip: (name: string) => `${name} usage through Latch`,
  },
)

const VIEWS: ReadonlyArray<{ value: View; label: string }> = [
  {
    value: 'limits',
    get label() {
      return COPY.quota
    },
  },
  {
    value: 'usage',
    get label() {
      return COPY.usage
    },
  },
]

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
 * The Harnesses the 额度 view lists: those that run on their own login (a subscription can have limits), and any that
 * reported limits; the ones with limits first, then those that can report them but have not yet. Those whose program
 * never reports limits are named together in one line at the end.
 */
function limitHarnesses(harnesses: readonly HarnessInfo[], now: number) {
  const own = harnesses.filter(harness => harness.quota || (harness.capabilities.models.owner === 'harness' && harness.status === 'ready'))
  const listed = own
    .filter(harness => harness.quota || harness.capabilities.models.quota)
    .map(harness => {
      const limits = harnessLimits(harness.quota, now)
      return limits ? { harness, limits } : { harness }
    })
    .toSorted((a, b) => Number(!a.limits) - Number(!b.limits))
  const silent = own.filter(harness => !harness.quota && !harness.capabilities.models.quota)
  return { listed, silent }
}

/**
 * 额度与用量: one surface for a Harness's subscription limits and for what model requests used. Opened by click from the
 * composer's chip (scoped to that Harness or service), from the global entry and by its shortcut. A dialog that fits its
 * content under a fixed top edge on a wide window, so a switch of view grows or shrinks it downward only; the shared
 * sheet on a phone. Mounted once by the shell.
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
  // A new audience starts the body afresh: nothing read for the last one is shown while the new reads are on their way.
  const audience = audienceOf(snapshot, access)
  useEffect(() => {
    bindQuotaResetAuthority(audience)
  }, [audience])
  const viewing = access.scopes.has('view')
  // A device that may no longer view has nothing here: the surface closes rather than waiting to come back.
  useEffect(() => {
    if (!viewing) closeUsage()
  }, [viewing])
  if (!viewing || !request) return null
  return (
    <Modal label={COPY.title} variant={phone ? 'sheet' : 'dialog'} size="xl" className="usage-surface" onClose={closeUsage}>
      <UsageBody key={audience} request={request} snapshot={snapshot} offline={offline} phone={phone} asks={access.scopes.has('run')} />
    </Modal>
  )
}

function UsageBody({
  request,
  snapshot,
  offline,
  phone,
  asks,
}: {
  request: UsageRequest
  snapshot: AppSnapshot
  offline: boolean
  phone: boolean
  /** The device may have the limits asked for: the same right as starting a session. */
  asks: boolean
}) {
  const usageOffered = snapshot.catalog?.features?.modelUsage === true
  const view: View = usageOffered ? request.view : 'limits'
  // The usage view is mounted, hidden, from the moment the surface opens, with the request it last showed: its first
  // read lands while the limits are looked at, and a switch draws the last answer at once, then reads afresh.
  const [usageRequest, setUsageRequest] = useState<UsageRequest>()
  if (view === 'usage' && usageRequest !== request) setUsageRequest(request)
  const usageShown = usageRequest ?? request
  const views = usageOffered && (
    <SegmentedControl
      label={COPY.view}
      size="md"
      className="usage-views"
      value={view}
      options={VIEWS}
      onValueChange={next => {
        openUsage({ view: next })
      }}
    />
  )
  // Opened on one Harness or one service: a row says which, with the way to all of them.
  const scoped =
    view === 'limits' && request.harnessId
      ? {
          name: harnessName(
            snapshot.catalog?.harnesses.find(harness => harness.id === request.harnessId)
              ?? ({ capabilities: { display: { label: request.harnessId } } } as HarnessInfo),
          ),
          label: COPY.allHarnesses,
        }
      : view === 'usage' && request.providerId
        ? {
            name: snapshot.catalog?.providers.find(item => item.id === request.providerId)?.name ?? request.providerId,
            label: COPY.allServices,
          }
        : undefined
  return (
    <>
      <ModalHeader title={COPY.title} onClose={closeUsage} actions={phone ? undefined : views} />
      <div className="ui-modal-body usage-body" data-view={view}>
        {phone && views}
        {scoped && (
          <div className="usage-scope">
            <span className="usage-scope-name">{COPY.only(scoped.name)}</span>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                openUsage({ view })
              }}>
              {scoped.label}
            </Button>
          </div>
        )}
        {view === 'limits' && (
          <LimitsView
            request={request}
            harnesses={snapshot.catalog?.harnesses ?? []}
            offline={offline}
            phone={phone}
            asks={asks}
            quotaResetOffered={snapshot.catalog?.features?.quotaReset === true}
          />
        )}
        {usageOffered && <UsageView request={usageShown} snapshot={snapshot} active={view === 'usage'} />}
      </div>
    </>
  )
}

/** How long a row waits on a read this view asked for: the Host bounds one at 30 seconds. */
const READ_WAIT_MS = 35_000

/**
 * What a Harness's row says while it has no figure: reading, why there is none, or that it reports only in a turn.
 * `reading`: this view asked the Host to read it and has not heard the end of that yet.
 */
export function NoLimits({ harness, asks, reading }: { harness: HarnessInfo; asks: boolean; reading: boolean }) {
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
                void refreshLimits([harness.id], true)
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

/** What each Harness ran through Latch in the last 7 days, read once as the limits are looked at; nothing on failure. */
function useRecentUse(enabled: boolean): ReadonlyMap<string, UsageTotals> {
  const [byHarness, setByHarness] = useState<ReadonlyMap<string, UsageTotals>>(() => new Map())
  useEffect(() => {
    if (!enabled) return undefined
    const abort = new AbortController()
    void readUsage<UsageSummary>('usage', { period: '7', group: 'harness', by: 'all' }, abort.signal).then(
      summary => {
        const rows = new Map<string, Array<(typeof summary.rows)[number]>>()
        for (const row of summary.rows) if (row.harness) rows.set(row.harness, [...(rows.get(row.harness) ?? []), row])
        const next = new Map<string, UsageTotals>()
        for (const [id, list] of rows) {
          const totals = usageTotals(list)
          if (totals.turns + totals.requests > 0) next.set(id, totals)
        }
        setByHarness(next)
      },
      () => {},
    )
    return () => abort.abort()
  }, [enabled])
  return byHarness
}

/** A Harness with no figure of its plan: what it used through Latch lately, opening its usage. */
export function RecentUse({ harness, totals }: { harness: HarnessInfo; totals: UsageTotals }) {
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
        openUsage({ view: 'usage', harnessId: harness.id })
      }}>
      {parts.join(' · ')}
    </Button>
  )
}

/** Dual concentric Apple-Activity-style ring preview for compact multi-window cards in dense desktop grids. */
function ConcentricRings({ harness, outer, inner }: { harness: HarnessInfo; outer: LimitView; inner: LimitView }) {
  const [live, setLive] = useState(false)
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      setLive(true)
    })
    return () => cancelAnimationFrame(frame)
  }, [])
  const outerVal = Math.min(Math.max(outer.percent ?? 0, 0), 100)
  const innerVal = Math.min(Math.max(inner.percent ?? 0, 0), 100)
  return (
    <span className="usage-concentric" data-live={live ? '' : undefined} aria-hidden="true">
      <svg className="usage-concentric-svg" viewBox="0 0 60 60">
        <circle className="usage-concentric-track" cx="30" cy="30" r="25" />
        <circle
          className="usage-concentric-fill"
          data-state={outer.state}
          data-nonzero={outerVal > 0 ? '' : undefined}
          cx="30"
          cy="30"
          r="25"
          pathLength={100}
          strokeDasharray="100"
          style={{ strokeDashoffset: `${100 - outerVal}` }}
          transform="rotate(-90 30 30)"
        />
        <circle className="usage-concentric-track" cx="30" cy="30" r="17.5" />
        <circle
          className="usage-concentric-fill"
          data-state={inner.state}
          data-secondary=""
          data-nonzero={innerVal > 0 ? '' : undefined}
          cx="30"
          cy="30"
          r="17.5"
          pathLength={100}
          strokeDasharray="100"
          style={{ strokeDashoffset: `${100 - innerVal}` }}
          transform="rotate(-90 30 30)"
        />
      </svg>
      <span className="usage-concentric-mark">
        <HarnessTile harness={harness} size={16} />
      </span>
    </span>
  )
}

function LimitsView({
  request,
  harnesses,
  offline,
  phone,
  asks,
  quotaResetOffered,
}: {
  request: UsageRequest
  harnesses: readonly HarnessInfo[]
  offline: boolean
  phone: boolean
  asks: boolean
  quotaResetOffered: boolean
}) {
  useTicker('minute')
  // Looking is what asks: each time the view opens, or is narrowed to one Harness, while connected. Until the Host
  // answers, every row it may read waits; then only those it said it asked, until the read's bound has passed.
  const [pending, setPending] = useState<ReadonlySet<string> | 'all'>(() => new Set())
  useEffect(() => {
    if (offline || !asks) return undefined
    let live = true
    setPending('all')
    void refreshLimits(request.harnessId ? [request.harnessId] : undefined).then(asked => {
      if (live) setPending(new Set(asked))
    })
    const timer = setTimeout(() => {
      if (live) setPending(new Set())
    }, READ_WAIT_MS)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [offline, asks, request.harnessId])
  // A window past its reset is gone at once, not at the next minute.
  const [, expire] = useState(0)
  const now = hostNow()
  const nextReset = Math.min(
    ...harnesses.flatMap(
      harness =>
        harness.quota?.windows.flatMap(window => {
          const at = Date.parse(window.resetsAt ?? '')
          return at > now && at <= now + 61_000 ? [at] : []
        }) ?? [],
    ),
  )
  useEffect(() => {
    if (!Number.isFinite(nextReset)) return undefined
    const timer = setTimeout(() => expire(version => version + 1), Math.max(0, nextReset - hostNow()) + 1)
    return () => clearTimeout(timer)
  }, [nextReset])
  const recent = useRecentUse(!offline)
  const { listed, silent } = limitHarnesses(harnesses, now)
  const shown = request.harnessId ? listed.filter(item => item.harness.id === request.harnessId) : listed
  const quiet = request.harnessId ? silent.filter(harness => harness.id === request.harnessId) : silent
  const dense = !phone && shown.length >= 4
  return (
    <div className="usage-limits">
      {offline && <p className="usage-muted">{COPY.offline}</p>}
      {shown.length === 0 && quiet.length === 0 && <p className="usage-muted">{COPY.noDirect}</p>}
      {shown.length > 0 && (
        <div className="usage-deck" data-dense={dense ? '' : undefined} data-phone={phone ? '' : undefined}>
          {shown.map(({ harness, limits }) => {
            const windowCount = limits?.windows.length ?? 0
            // When each model group carries a single window (e.g. Gemini + Claude/GPT), show its group name inline as an
            // eyebrow so sibling vertical vessels stand side by side without a full-row header breaking the alignment.
            const groupCounts = new Map<string, number>()
            for (const item of limits?.windows ?? []) {
              if (item.group) groupCounts.set(item.group, (groupCounts.get(item.group) ?? 0) + 1)
            }
            const hasGroups = groupCounts.size > 0
            const inlineGroups = hasGroups && windowCount > 0 && windowCount <= 3 && [...groupCounts.values()].every(count => count === 1)
            const hasGroupHeaders = hasGroups && !inlineGroups
            const maxGroupSize = hasGroupHeaders ? Math.max(...groupCounts.values(), 1) : windowCount
            const windowCols = Math.max(1, Math.min(maxGroupSize, 3))
            const span = Math.max(1, Math.min(windowCols, 3))
            const singleRow = !hasGroupHeaders && !limits?.account && windowCount > 1 && windowCount <= 3
            const windowsKind = windowCount >= 3 ? 'many' : windowCount === 2 ? 'multi' : 'one'
            const numericWindows = limits?.windows.filter(item => item.percent !== undefined) ?? []
            const outerRing = limits?.tightest && limits.tightest.percent !== undefined ? limits.tightest : numericWindows[0]
            const innerRing = outerRing ? numericWindows.find(item => item.key !== outerRing.key) : undefined
            const useConcentric = dense && !hasGroupHeaders && !limits?.account && outerRing !== undefined && innerRing !== undefined
            return (
              <section
                className="usage-harness"
                data-state={limits?.state}
                data-windows={limits && windowCount > 0 ? windowsKind : 'none'}
                data-concentric={useConcentric ? '' : undefined}
                style={{ '--harness-span': String(span) } as CSSProperties}
                key={harness.id}
                aria-label={harnessName(harness)}>
                <header className="usage-harness-head">
                  <HarnessTile harness={harness} size={20} />
                  <h3>{harnessName(harness)}</h3>
                  {limits && harness.quotaRead?.running && <Spinner size={12} label={COPY.reading} />}
                  {limits && limits.facts.length > 0 && (
                    <span className="usage-facts">
                      {limits.facts.map((fact, index) => (
                        <Fragment key={fact}>
                          {index > 0 && <span aria-hidden="true">·</span>}
                          <span className={fact === limits.who ? 'usage-fact-who' : 'usage-fact'}>{fact}</span>
                        </Fragment>
                      ))}
                    </span>
                  )}
                </header>
                {limits ? (
                  <>
                    {(limits.account || limits.windows.length > 0) && (
                      <div
                        className="usage-windows"
                        data-single-row={singleRow && !useConcentric ? '' : undefined}
                        data-concentric={useConcentric ? '' : undefined}
                        style={{ '--window-cols': String(useConcentric ? 1 : windowCols) } as CSSProperties}
                        title={harness.quota ? COPY.observed(dateTime(harness.quota.observedAt)) : undefined}>
                        {limits.account && (
                          <p className="usage-account" data-state="limited">
                            {COPY.quota}
                            {LIMIT_WORDS.limited}
                          </p>
                        )}
                        {useConcentric ? (
                          <div className="usage-concentric-row">
                            <ConcentricRings harness={harness} outer={outerRing} inner={innerRing} />
                            <div className="usage-concentric-list">
                              {limits.windows.map(window => (
                                <LimitWindow
                                  key={window.key}
                                  view={window}
                                  groupLabel={inlineGroups ? window.group : undefined}
                                  variant="ring"
                                  secondary={window.key !== outerRing.key}
                                />
                              ))}
                            </div>
                          </div>
                        ) : (
                          limits.windows.map((window, index) => (
                            <Fragment key={window.key}>
                              {hasGroupHeaders && window.group && window.group !== limits.windows[index - 1]?.group && (
                                <p className="usage-group">{window.group}</p>
                              )}
                              <LimitWindow view={window} groupLabel={inlineGroups ? window.group : undefined} variant="ring" />
                            </Fragment>
                          ))
                        )}
                      </div>
                    )}
                    <QuotaResetCard
                      harness={harness}
                      limits={limits}
                      asks={asks}
                      offline={offline}
                      supported={quotaResetOffered && harness.capabilities.models.quotaReset === true}
                      autoArm={request.armReset === true && request.harnessId === harness.id}
                    />
                  </>
                ) : (
                  <div className="usage-nolimits">
                    <NoLimits
                      harness={harness}
                      asks={asks && !offline}
                      reading={!offline && (pending === 'all' ? harness.offer === undefined : pending.has(harness.id))}
                    />
                    {recent.get(harness.id) && <RecentUse harness={harness} totals={recent.get(harness.id)!} />}
                  </div>
                )}
              </section>
            )
          })}
        </div>
      )}
      {quiet.length > 0 && (
        <p className="usage-silent">
          <span>{COPY.unsupported}</span>
          <span>{listText(quiet.map(harnessName), 'unit')}</span>
        </p>
      )}
    </div>
  )
}

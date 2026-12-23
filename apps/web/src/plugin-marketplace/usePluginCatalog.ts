import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useMounted } from '../hooks/useMounted.ts'
import type {
  PluginCatalogCheckResult,
  PluginCatalogList,
  PluginCatalogListEntry,
  PluginCatalogListing,
  PluginCatalogLocaleListing,
  PluginCatalogPreview,
  PluginCatalogStage,
  PluginPackageSummary,
} from '@latch-code/protocol'
import { ApiError, ApiTimeoutError, inlineError, newRequestId, NoAnswerError, type HostApi } from '../core/api.ts'
import { useApi } from '../core/hostScope.tsx'
import { defineCopy } from '../core/i18n.ts'
import { isPluginPackageReview } from '../settings/PluginMutationReview.tsx'
import {
  dropCatalogPreview,
  peekCatalogCheck,
  peekCatalogList,
  peekCatalogPreview,
  readCatalogPreview,
  seedCatalogCheck,
  seedCatalogList,
  type CatalogCheckMemo,
  type CatalogListMemo,
} from '../settings/pluginCache.ts'
import {
  dataObject,
  digest,
  forgetReceipt,
  marketRequest,
  receipt,
  receiptUnsettled,
  rememberPending,
  useMarketReceipt,
  useMarketWriteScope,
} from './marketReceipts.ts'

const ROUTE = 'plugin-packages/catalog'
const LIST_ROUTE = 'plugin-catalog'
const COPY = defineCopy(
  {
    reviewUnavailable: '工作台未提供完整的插件审阅信息。更新运行工作台的 Latch 后重试。',
    listUnavailable: '工作台未提供完整的官方插件目录。更新运行工作台的 Latch 后重试。',
  },
  {
    reviewUnavailable: 'The workbench did not provide a complete plugin review. Update Latch on the computer running it and try again.',
    listUnavailable:
      'The workbench did not provide a complete official plugin catalog. Update Latch on the computer running it and try again.',
  },
)

interface OfficialCheck {
  /** `checking` only while there is something to wait for: a person's own check, or the first answer. */
  status: 'checking' | 'checked' | 'failed'
  result?: PluginCatalogCheckResult
  failure?: 'connection' | { status: number; code: string }
}
/** A catalog answer this recent is shown as it is; an older one is asked again, quietly, when the market is shown. */
const AUTO_CHECK_AFTER = 60_000
const updateStatuses = ['available', 'current', 'older', 'different-source', 'local-changes', 'same-version-changed']
const catalogErrors = new Set([
  'plugin-external-github-rate-limit',
  'plugin-external-github-unreachable',
  'plugin-external-github-unavailable',
  'plugin-external-github-invalid',
  'plugin-external-content-invalid',
  'plugin-catalog-same-version-changed',
  'plugin-catalog-older',
  'egress-denied',
  'scope-required',
  'local-only',
  'plugin-package-scope',
  'rate-limited',
])

const catalogFacets = new Set(['skill', 'panel', 'app', 'tool'])
const localeFields = ['name', 'kind', 'summary', 'use', 'agent', 'access'] as const

function validLocaleListing(value: unknown): value is PluginCatalogLocaleListing {
  return (
    dataObject(value)
    && Object.keys(value).length === localeFields.length
    && localeFields.every(field => typeof value[field] === 'string' && value[field].trim().length > 0)
  )
}

function validCatalogListing(value: unknown): value is PluginCatalogListing {
  return (
    dataObject(value)
    && Object.keys(value).length === 3
    && Array.isArray(value.facets)
    && value.facets.length > 0
    && value.facets.length <= 4
    && new Set(value.facets).size === value.facets.length
    && value.facets.every(facet => typeof facet === 'string' && catalogFacets.has(facet))
    && validLocaleListing(value.zh)
    && validLocaleListing(value.en)
  )
}

/** What every device sees of one entry: the checks a device that may install adds its own fields to. */
function listedEntry(entry: unknown): entry is Record<string, unknown> & PluginCatalogListEntry {
  return (
    dataObject(entry)
    && typeof entry.id === 'string'
    && /^[a-z0-9-]{1,64}$/u.test(entry.id)
    && (entry.name === undefined || (typeof entry.name === 'string' && entry.name.trim().length > 0))
    && typeof entry.version === 'string'
    && entry.version.length > 0
    && validCatalogListing(entry.listing)
  )
}

const distinct = (plugins: ReadonlyArray<{ id: string }>) => new Set(plugins.map(plugin => plugin.id)).size === plugins.length

/** An empty list is an answer too: a Host that has never read the official repository has nothing to list. */
function completeList(value: unknown): value is PluginCatalogList {
  return (
    dataObject(value)
    && Array.isArray(value.plugins)
    && value.plugins.length <= 64
    && value.plugins.every(entry => listedEntry(entry) && Object.keys(entry).length === (entry.name === undefined ? 3 : 4))
    && distinct(value.plugins)
  )
}

function completeCatalog(value: unknown): value is PluginCatalogCheckResult {
  if (!dataObject(value) || !Array.isArray(value.plugins) || value.plugins.length > 64) return false
  const { failure } = value
  if (failure !== undefined && (!dataObject(failure) || !Number.isInteger(failure.status) || typeof failure.code !== 'string')) return false
  return (
    value.plugins.every(
      entry =>
        listedEntry(entry)
        && digest(entry.revision)
        && typeof entry.commit === 'string'
        && /^[a-f0-9]{40}$/u.test(entry.commit)
        && (entry.updateStatus === undefined || (typeof entry.updateStatus === 'string' && updateStatuses.includes(entry.updateStatus))),
    ) && distinct(value.plugins)
  )
}

/** The same catalog keeps the same object, so nothing that depends on it reads again after a check that found no change. */
function settledCatalog(previous: PluginCatalogCheckResult | undefined, plugins: PluginCatalogCheckResult['plugins']) {
  return previous && JSON.stringify(previous.plugins) === JSON.stringify(plugins) ? previous : { plugins }
}

/**
 * The official catalog as the Host holds it, for every device that may view it. Reading it asks GitHub nothing, so it is
 * what the market shows first; a device that may install checks on top of it (`useOfficialPluginCheck`). It is read when
 * the market is shown without a recent answer, and whenever the connection has returned.
 */
export function useOfficialPluginList(shown: boolean, connected: boolean, audience: string) {
  const api = useApi()
  const active = shown && connected
  const [settled, setSettled] = useState<{ audience: string; memo?: CatalogListMemo; error?: string } | null>(() => {
    const memo = peekCatalogList(audience)
    return memo ? { audience, memo } : null
  })
  const [attempt, setAttempt] = useState(0)
  const forced = useRef(false)
  const dropped = useRef(false)
  useEffect(() => {
    if (!connected) dropped.current = true
  }, [connected])
  useEffect(() => {
    if (!active) return
    const known = peekCatalogList(audience)
    const asked = dropped.current || forced.current
    dropped.current = false
    forced.current = false
    if (known && !asked && performance.now() - known.at < AUTO_CHECK_AFTER) {
      setSettled(current =>
        current?.audience === audience && current.memo === known && !current.error ? current : { audience, memo: known },
      )
      return
    }
    const abort = new AbortController()
    void api<unknown>(LIST_ROUTE, { signal: abort.signal }).then(
      answer => {
        if (abort.signal.aborted) return
        const previous = peekCatalogList(audience)
        if (!completeList(answer)) {
          setSettled({ audience, ...(previous ? { memo: previous } : {}), error: COPY.listUnavailable })
          return
        }
        // The same list keeps the same object, so the cards on screen are not drawn again for an answer that changed nothing.
        const plugins = previous && JSON.stringify(previous.plugins) === JSON.stringify(answer.plugins) ? previous.plugins : answer.plugins
        const memo = { plugins, at: performance.now() }
        seedCatalogList(audience, memo)
        setSettled({ audience, memo })
      },
      cause => {
        if (abort.signal.aborted) return
        const previous = peekCatalogList(audience)
        setSettled({ audience, ...(previous ? { memo: previous } : {}), error: inlineError(cause) })
      },
    )
    return () => abort.abort()
  }, [api, active, attempt, audience])
  const current = settled?.audience === audience ? settled : null
  return {
    /** `undefined` until the Host has answered once; an empty list is the Host saying it holds no catalog. */
    plugins: current?.memo?.plugins,
    error: current?.error,
    /** Nothing has answered yet, and something is being asked. */
    loading: active && !current,
    retry: () => {
      forced.current = true
      setSettled(previous => (previous?.memo ? { audience: previous.audience, memo: previous.memo } : null))
      setAttempt(value => value + 1)
    },
  }
}

/**
 * The official catalog as the Host goes by it. An automatic check runs when the market is shown without a recent
 * answer, and whenever the connection has returned; it never holds anything back, and after the first answer it is
 * not shown at all. Only a person's own 「检查更新」 asks GitHub regardless (`force`) and is waited for (`waiting`).
 */
export function useOfficialPluginCheck(shown: boolean, connected: boolean, audience: string) {
  const api = useApi()
  const active = shown && connected
  const [settled, setSettled] = useState<{ audience: string; memo: CatalogCheckMemo } | null>(() => {
    const memo = peekCatalogCheck(audience)
    return memo ? { audience, memo } : null
  })
  const [running, setRunning] = useState<{ audience: string; manual: boolean } | null>(null)
  const manual = useRef<(() => void) | null>(null)
  // A check cut short by leaving the page has no answer: the next visit asks again whatever the last answer's age.
  const interrupted = useRef(false)
  // What the Host goes by may have changed while it could not be reached, and a check may have died with the
  // connection: the first check after it returns always asks. The Host answers from memory unless its own answer is old.
  const dropped = useRef(false)
  useEffect(() => {
    if (!connected) dropped.current = true
  }, [connected])
  useEffect(() => {
    if (!active) return
    let request: AbortController | undefined
    const run = async (force: boolean) => {
      request?.abort()
      const own = new AbortController()
      request = own
      const { signal } = own
      setRunning({ audience, manual: force })
      let memo: CatalogCheckMemo
      try {
        const answer = await api<unknown>(ROUTE + '/check', {
          method: 'POST',
          body: force ? { force: true } : {},
          signal,
          timeoutMs: 60_000,
        })
        if (signal.aborted) return
        const previous = peekCatalogCheck(audience)?.result
        if (completeCatalog(answer)) {
          const { failure } = answer
          memo = {
            result: settledCatalog(previous, answer.plugins),
            failed: failure !== undefined,
            ...(failure && catalogErrors.has(failure.code) ? { failure: { status: failure.status, code: failure.code } } : {}),
            at: performance.now(),
          }
        } else memo = { ...(previous ? { result: previous } : {}), failed: true, at: performance.now() }
      } catch (cause) {
        if (signal.aborted) return
        const previous = peekCatalogCheck(audience)?.result
        let failure: CatalogCheckMemo['failure']
        if (cause instanceof ApiError && catalogErrors.has(cause.code)) failure = { status: cause.status, code: cause.code }
        if (cause instanceof NoAnswerError || cause instanceof ApiTimeoutError) failure = 'connection'
        memo = { ...(previous ? { result: previous } : {}), failed: true, ...(failure ? { failure } : {}), at: performance.now() }
      }
      request = undefined
      seedCatalogCheck(audience, memo)
      setSettled({ audience, memo })
      setRunning(null)
    }
    manual.current = () => void run(true)
    const known = peekCatalogCheck(audience)
    if (dropped.current || interrupted.current || !known || performance.now() - known.at >= AUTO_CHECK_AFTER) void run(false)
    dropped.current = false
    interrupted.current = false
    return () => {
      manual.current = null
      if (request) {
        interrupted.current = true
        request.abort()
      }
      setRunning(null)
    }
  }, [api, active, audience])
  const memo = settled?.audience === audience ? settled.memo : null
  const current = running?.audience === audience ? running : null
  const waiting = current?.manual === true
  /** How the last check ended, also while another one runs. */
  const outcome: 'checked' | 'failed' | null = memo ? (memo.failed ? 'failed' : 'checked') : null
  const status: OfficialCheck['status'] | null = waiting || (current && !memo) ? 'checking' : outcome
  const check: OfficialCheck | null = status
    ? { status, ...(memo?.result ? { result: memo.result } : {}), ...(memo?.failure ? { failure: memo.failure } : {}) }
    : null
  return { check, outcome, waiting, refresh: () => manual.current?.() }
}

/** What a catalog preview depends on: the release the Host goes by for this plugin, and what is saved and applied here. */
export function catalogPreviewKey(
  pluginId: string,
  checkedCatalog: PluginCatalogCheckResult | undefined,
  local: Pick<PluginPackageSummary, 'revision' | 'appliedRevision'> | undefined,
): string {
  const release = checkedCatalog?.plugins.find(plugin => plugin.id === pluginId)
  return JSON.stringify([
    pluginId,
    release?.revision ?? '',
    release?.commit ?? '',
    release?.updateStatus ?? '',
    local?.revision ?? '',
    local?.appliedRevision ?? '',
  ])
}

class IncompleteReview extends Error {}

/** The bundle follows from the review's revision, so two previews that agree on the rest say the same thing. */
function samePreview(a: PluginCatalogPreview, b: PluginCatalogPreview): boolean {
  const facts = (value: PluginCatalogPreview) => JSON.stringify([value.review, value.installed, value.updateStatus, value.updateAvailable])
  return a === b || facts(a) === facts(b)
}

async function loadCatalogPreview(api: HostApi, pluginId: string): Promise<PluginCatalogPreview> {
  const value = await api<PluginCatalogPreview>(ROUTE + '/preview', { method: 'POST', body: { pluginId } })
  if (
    !isPluginPackageReview(value?.review)
    || value.review.source.kind !== 'catalog'
    || !digest(value.review.revision)
    || value.bundle?.manifest?.id !== pluginId
    || value.bundle.manifest.version !== value.review.version
  )
    throw new IncompleteReview()
  return value
}

/** Reads a card's preview before it is opened (pointer or keyboard focus), so the dialog opens with its review. */
export function prefetchCatalogPreview(api: HostApi, audience: string, pluginId: string, key: string): void {
  if (peekCatalogPreview(audience, key)) return
  void readCatalogPreview(audience, key, () => loadCatalogPreview(api, pluginId)).catch(() => {})
}

function validStage(value: unknown): value is PluginCatalogStage {
  if (
    !dataObject(value)
    || typeof value.pluginId !== 'string'
    || !/^[A-Za-z0-9_-]{1,64}$/u.test(value.pluginId)
    || !receipt(value.requestId)
    || !digest(value.revision)
  )
    return false
  const { update } = value
  return update === undefined
    ? Object.keys(value).length === 3
    : Object.keys(value).length === 4
        && dataObject(update)
        && Object.keys(update).length === 2
        && typeof update.installId === 'string'
        && /^[A-Za-z0-9_-]{22}$/u.test(update.installId)
        && digest(update.baseRevision)
}

export function usePluginCatalog({
  selectedId,
  local,
  checkedCatalog,
  active,
  editable,
  connected,
  storageKey,
  audience,
  onStage,
}: {
  selectedId: string | undefined
  /** The package saved here under the selected ID, as the package list last read it. */
  local: Pick<PluginPackageSummary, 'revision' | 'appliedRevision'> | undefined
  checkedCatalog?: PluginCatalogCheckResult | undefined
  active: boolean
  editable: boolean
  connected: boolean
  storageKey: string
  audience: string
  onStage: (pluginId: string, revision: string) => void
}) {
  const api = useApi()
  const previewKey = selectedId ? catalogPreviewKey(selectedId, checkedCatalog, local) : ''
  const [previewData, setPreviewData] = useState<{
    scope: string
    pluginId: string
    key: string
    value: PluginCatalogPreview
  } | null>(null)
  const [previewBusy, setPreviewBusy] = useState(false)
  const [previewError, setPreviewError] = useState('')
  const [read, setRead] = useState(0)
  const [stagePending, setStagePending] = useMarketReceipt(storageKey, editable, validStage)
  const writeSignal = useMarketWriteScope(storageKey, editable && connected)
  const [stageBusy, setStageBusy] = useState(false)
  const [stageError, setStageError] = useState('')
  const stageRunning = useRef(false)
  const mounted = useMounted()
  const onStageRef = useRef(onStage)
  useLayoutEffect(() => {
    onStageRef.current = onStage
  }, [onStage])

  useEffect(() => {
    setPreviewError('')
    if (!selectedId || !active || !editable || !connected) {
      setPreviewData(null)
      setPreviewBusy(false)
      return
    }
    // A preview already read for this release and this saved state is shown at once. Otherwise the open plugin's last
    // verified preview stays on screen while a catalog check or stage refreshes it in place.
    const known = peekCatalogPreview(audience, previewKey)
    setPreviewData(previous => {
      if (!known) return previous?.scope === storageKey && previous.pluginId === selectedId ? previous : null
      if (previous?.scope === storageKey && previous.pluginId === selectedId && samePreview(previous.value, known))
        return previous.key === previewKey ? previous : { ...previous, key: previewKey }
      return { scope: storageKey, pluginId: selectedId, key: previewKey, value: known }
    })
    setPreviewBusy(!known)
    const abort = new AbortController()
    // Read again even when one is shown: the Host answers from memory, and what it holds now is what a stage must match.
    void readCatalogPreview(audience, previewKey, () => loadCatalogPreview(api, selectedId), abort.signal).then(
      value => {
        if (abort.signal.aborted) return
        setPreviewBusy(false)
        // The same review keeps the object on screen: nothing below it draws again for an answer that changed nothing.
        setPreviewData(previous =>
          previous?.scope === storageKey && previous.pluginId === selectedId && samePreview(previous.value, value)
            ? previous.key === previewKey
              ? previous
              : { ...previous, key: previewKey }
            : { scope: storageKey, pluginId: selectedId, key: previewKey, value },
        )
      },
      cause => {
        if (abort.signal.aborted) return
        setPreviewBusy(false)
        setPreviewData(null)
        setPreviewError(cause instanceof IncompleteReview ? COPY.reviewUnavailable : inlineError(cause))
      },
    )
    return () => abort.abort()
  }, [api, active, audience, connected, editable, previewKey, read, selectedId, storageKey])

  const retryPreview = () => {
    dropCatalogPreview(audience, previewKey)
    setRead(current => current + 1)
  }
  const stage = async (input: PluginCatalogStage) => {
    const signal = writeSignal()
    if (!active || !signal || stageRunning.current) return
    stageRunning.current = true
    setStageBusy(true)
    setStageError('')
    rememberPending(storageKey, input)
    try {
      const { package: saved } = await marketRequest<{ package: PluginPackageSummary }>(api, signal, ROUTE + '/stage', {
        method: 'POST',
        body: input,
      })
      forgetReceipt(storageKey, input.requestId)
      if (mounted.current) {
        setStagePending(null)
        retryPreview()
        onStageRef.current(saved.id, saved.revision)
      }
    } catch (cause) {
      const uncertain = signal.aborted || receiptUnsettled(cause, stagePending?.requestId === input.requestId)
      if (!uncertain) forgetReceipt(storageKey, input.requestId)
      if (mounted.current) {
        setStagePending(uncertain ? input : null)
        if (!signal.aborted) setStageError(inlineError(cause))
        if (!uncertain) retryPreview()
      }
    } finally {
      stageRunning.current = false
      if (mounted.current) setStageBusy(false)
    }
  }

  const preview =
    active && editable && connected && previewData?.scope === storageKey && previewData.pluginId === selectedId ? previewData.value : null
  const previewReady = preview !== null && previewData !== null && !previewBusy && previewData.key === previewKey
  return {
    preview,
    previewReady,
    previewError,
    retryPreview,
    stagePending,
    stageBusy,
    stageError,
    retryStage: () => {
      if (stagePending) void stage(stagePending)
    },
    stageSelected: () => {
      if (!selectedId || !preview || !previewReady || stagePending || (preview.installed && preview.updateAvailable !== true)) return
      const installed = preview.installed
      void stage({
        requestId: newRequestId(),
        pluginId: selectedId,
        revision: preview.review.revision,
        ...(installed ? { update: { installId: installed.installId, baseRevision: installed.revision } } : {}),
      })
    },
  }
}

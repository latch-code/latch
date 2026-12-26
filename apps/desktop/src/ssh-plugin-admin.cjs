'use strict'

// Only this set of trusted workbench requests can use the SSH plugin administration channel.
const {
  PLUGIN_DRAFT_BODY_LIMIT,
  ProxyError,
  REQUEST_BODY_LIMIT,
  discardRequestBody,
  errorResponse,
  forwardResponseHeaders,
  readRequestBody,
} = require('./proxy.cjs')

const PLUGIN_ID = /^[A-Za-z0-9_-]{1,64}$/u
const FORBIDDEN = Object.freeze({ ok: false, error: 'forbidden', message: '只接受该 SSH 电脑页面的请求。' })
const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

const SSH_PLUGIN_READ_POSTS = new Set([
  '/link/api/plugin-packages/review',
  '/link/api/plugin-packages/catalog/check',
  '/link/api/plugin-packages/catalog/preview',
  '/link/api/plugin-packages/npm/preview',
  '/link/api/plugin-packages/external/preview',
])

const SSH_PLUGIN_APP_PAGE_ROUTE =
  /^\/link\/api\/ssh-plugin-settings\/([A-Za-z0-9_-]{1,64})\/pages\/([A-Za-z0-9_-]{1,64})\/(?:methods\/([^/]+)|(settings|status)|services\/([A-Za-z0-9_-]{1,64})\/restart)$/u

/**
 * Classifies whether an HTTP API request for an SSH-bound remote Host belongs to the privileged plugin administration /
 * approved plugin settings-page plane routed over the main-process SSH `host.sock` bridge.
 * Returns `undefined` for all ordinary data-plane requests.
 */
function classifySshPluginAdminRoute(method, pathname) {
  if (
    typeof method !== 'string'
    || typeof pathname !== 'string'
    || (!pathname.startsWith('/link/api/plugin') && !pathname.startsWith('/link/api/ssh-plugin-settings/'))
  )
    return undefined
  if (pathname === '/link/api/plugin-packages/import' || pathname === '/link/api/plugin-packages/session-draft') return undefined
  const idPath = /^\/link\/api\/plugin-packages\/[A-Za-z0-9_-]{1,64}$/u.test(pathname)
  const isPackages =
    (pathname === '/link/api/plugin-packages' && (method === 'GET' || method === 'POST'))
    || (idPath && ['GET', 'PUT', 'DELETE'].includes(method))
    || (method === 'GET' && /^\/link\/api\/plugin-packages\/[A-Za-z0-9_-]{1,64}\/(?:review|build|export)$/u.test(pathname))
    || (['GET', 'HEAD'].includes(method) && /^\/link\/api\/plugin-packages\/[A-Za-z0-9_-]{1,64}\/builds\/[a-f0-9]{64}\.js$/u.test(pathname))
    || (method === 'POST' && /^\/link\/api\/plugin-packages\/[A-Za-z0-9_-]{1,64}\/(?:build|apply|rollback|enabled)$/u.test(pathname))
    || (method === 'POST'
      && /^\/link\/api\/plugin-packages\/(?:review|catalog\/check|external\/find|(?:catalog|npm|external)\/(?:preview|stage))$/u.test(
        pathname,
      ))
    || (pathname === '/link/api/plugin-packages/npm/registry' && ['GET', 'PUT'].includes(method))
  const isCatalog = pathname === '/link/api/plugin-catalog' && (method === 'GET' || method === 'HEAD')
  const autoReply = pathname === '/link/api/plugins/lark/auto-reply' && (method === 'GET' || method === 'PUT')
  const isPlugins =
    autoReply
    || (pathname === '/link/api/plugins' && (method === 'GET' || method === 'HEAD'))
    || (/^\/link\/api\/plugins\/[^/]+$/u.test(pathname) && method === 'POST')
    || (/^\/link\/api\/plugins\/[^/]+\/provides$/u.test(pathname) && (method === 'GET' || method === 'HEAD'))
    || (/^\/link\/api\/plugins\/[^/]+\/settings$/u.test(pathname) && (method === 'GET' || method === 'HEAD' || method === 'PUT'))
    || (/^\/link\/api\/plugins\/[^/]+\/services$/u.test(pathname) && (method === 'GET' || method === 'HEAD'))
    || (/^\/link\/api\/plugins\/[^/]+\/services\/[^/]+\/logs$/u.test(pathname) && (method === 'GET' || method === 'HEAD'))
    || (/^\/link\/api\/plugins\/[^/]+\/services\/[^/]+\/(?:restart|port)$/u.test(pathname) && method === 'POST')
    || (/^\/link\/api\/plugins\/[^/]+\/tool-trust$/u.test(pathname) && (method === 'GET' || method === 'HEAD' || method === 'PUT'))
  const appMatch = SSH_PLUGIN_APP_PAGE_ROUTE.exec(pathname)
  const isAppAdmin =
    appMatch
    && (appMatch[4] === 'settings' ? method === 'GET' || method === 'PUT' : appMatch[4] === 'status' ? method === 'GET' : method === 'POST')
  const isAppMethod = Boolean(isAppAdmin && appMatch[3] !== undefined)

  if (!isPackages && !isCatalog && !isPlugins && !isAppAdmin) return undefined

  const isRead = method === 'GET' || method === 'HEAD' || (method === 'POST' && SSH_PLUGIN_READ_POSTS.has(pathname))
  const isDraftBody =
    (method === 'POST' && (pathname === '/link/api/plugin-packages' || pathname === '/link/api/plugin-packages/review'))
    || (method === 'PUT' && /^\/link\/api\/plugin-packages\/[A-Za-z0-9_-]{1,64}$/u.test(pathname))
  const requiresGesture =
    !isRead && !isAppMethod && !(method === 'POST' && /^\/link\/api\/plugin-packages\/[A-Za-z0-9_-]{1,64}\/build$/u.test(pathname))

  const timeoutMs = isAppMethod
    ? 125_000
    : pathname.endsWith('/build')
      ? 95_000
      : pathname.includes('/catalog/') || pathname.includes('/npm/') || pathname.includes('/external/')
        ? 60_000
        : 35_000

  return {
    cliPath: isAppAdmin
      ? '/link/api/cli/ssh/apps/' + pathname.slice('/link/api/ssh-plugin-settings/'.length)
      : '/link/api/cli/ssh/' + pathname.slice('/link/api/'.length),
    isRead,
    mutatesHost: !isRead,
    autoReply,
    isAppMethod,
    requiresGesture,
    bodyLimit: isDraftBody ? PLUGIN_DRAFT_BODY_LIMIT : REQUEST_BODY_LIMIT,
    timeoutMs,
  }
}

const CATALOG = '/link/api/plugin-packages/catalog/'
const REMOTE_CATALOG = '/link/api/cli/ssh/plugin-packages/catalog/'
const CATALOG_UNREACHABLE = new Set([
  'plugin-external-github-unreachable',
  'plugin-external-github-rate-limit',
  'plugin-external-github-unavailable',
])

function parseJson(bytes) {
  try {
    return JSON.parse(bytes.toString('utf8'))
  } catch {
    return undefined
  }
}

// The Mac supplies only its own verified archive. The remote Host owns installation IDs,
// version precedence, capability comparisons and the decision to stage a particular revision.
async function offlineCatalogFallback({ action, input, response, local, remote }) {
  const result = parseJson(response.body)
  if (action === 'check') {
    if (!CATALOG_UNREACHABLE.has(result?.failure?.code) || result.plugins?.length !== 0) return response
  } else if (action === 'preview') {
    if (!CATALOG_UNREACHABLE.has(result?.error)) return response
  } else if (action === 'stage') {
    if (!['plugin-package-changed', 'plugin-catalog-not-found'].includes(result?.error)) return response
  } else return response

  const checked = await local('POST', CATALOG + 'check', { force: action === 'check' && input.force === true })
  if (checked?.status !== 200 || !Array.isArray(checked.json?.plugins) || !checked.json.plugins.length) return response
  const entries = checked.json.plugins
  const catalog = entries.map(({ id, version, revision, commit }) => ({ id, version, revision, commit }))
  const ids = new Set()
  for (const item of catalog) {
    if (
      !PLUGIN_ID.test(item.id)
      || !item.version
      || !/^[a-f0-9]{64}$/u.test(item.revision)
      || !/^(?!0+$)[a-f0-9]{40}$/u.test(item.commit)
      || item.commit !== catalog[0].commit
      || ids.has(item.id)
    )
      return response
    ids.add(item.id)
  }
  const release = catalog.find(item => item.id === input.pluginId)
  if (action !== 'check' && (!release || (action === 'stage' && input.revision !== release.revision))) return response
  const comparison = await remote('POST', REMOTE_CATALOG + 'check', { offlineCatalog: catalog })
  if (!comparison.ok || comparison.status !== 200) return comparison
  const compared = parseJson(comparison.body)?.plugins
  if (!Array.isArray(compared) || compared.length !== catalog.length) return response
  const statuses = new Map(compared.map(item => [item.id, item.updateStatus]))
  if (catalog.some(item => !statuses.has(item.id))) return response
  if (action === 'check') {
    const plugins = entries.map(({ updateStatus: _localStatus, ...entry }) => ({ ...entry, updateStatus: statuses.get(entry.id) }))
    return {
      ok: true,
      status: 200,
      body: Buffer.from(JSON.stringify({ plugins, failure: checked.json.failure })),
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    }
  }
  const preview = await local('POST', CATALOG + 'preview', { pluginId: release.id })
  const { bundle, review } = preview?.json ?? {}
  if (
    preview?.status !== 200
    || bundle?.manifest?.id !== release.id
    || bundle.manifest.version !== release.version
    || review?.revision !== release.revision
    || review.source?.kind !== 'catalog'
    || review.source.commit !== release.commit
    || review.source.version !== release.version
    || review.source.modified
  )
    return response
  return remote('POST', REMOTE_CATALOG + action, { ...input, offlineCatalog: { bundle, commit: release.commit } })
}

function createSshPluginAdminHandler({ control, sshBinding, localRequest, onMutated }) {
  return async function handleSshPluginRequest({ hostId, request, hasGesture, current, origin, deviceId, prepareAutoReply }) {
    const url = new URL(request.url)
    const route = classifySshPluginAdminRoute(request.method, url.pathname)
    if (!route) return undefined
    const binding = sshBinding(hostId)
    if (!binding) return undefined
    if (typeof deviceId !== 'string' || !/^dev_[A-Za-z0-9_-]{22}$/u.test(deviceId)) {
      await discardRequestBody(request)
      return errorResponse(403, 'ssh-device-required', '无法确认配对设备，请重新连接这台电脑。')
    }
    const valid = () => current() && sshBinding(hostId)?.sshTarget === binding.sshTarget
    const from = request.headers.get('origin')
    const dest = request.headers.get('sec-fetch-dest')
    if (!valid() || (from && from !== origin) || (dest && dest !== 'empty')) {
      await discardRequestBody(request)
      return errorResponse(403, 'untrusted-frame', '只接受 Latch 工作台的插件管理请求。')
    }

    let body
    try {
      body = await readRequestBody(request, route.bodyLimit)
    } catch (error) {
      if (error instanceof ProxyError && error.status === 413) return errorResponse(413, 'body-too-large', '请求内容过长。')
      return errorResponse(400, 'invalid-body', '无法读取请求内容。')
    }
    const action = url.pathname.startsWith(CATALOG) && request.method === 'POST' ? url.pathname.slice(CATALOG.length) : undefined
    const find = url.pathname === '/link/api/plugin-packages/external/find'
    const input = action || find ? parseJson(body) : undefined
    if (action && (!isPlainObject(input) || Object.hasOwn(input, 'offlineCatalog')))
      return errorResponse(400, 'invalid-input', '无效的目录请求。')
    // Refreshing a previously bound source uses only its ID. A typed address may
    // authorize an outbound destination or use SSH credentials on that computer.
    const refresh = find && isPlainObject(input) && Object.keys(input).length === 1 && typeof input.pluginId === 'string'
    if (route.requiresGesture && !refresh && !hasGesture()) return errorResponse(403, 'gesture-required', '请在 Latch 页面上点按后再试。')

    if (route.autoReply && route.mutatesHost) {
      if (!valid() || !prepareAutoReply) return errorResponse(403, 'ssh-device-required', '请重新连接这台电脑。')
      const ready = await prepareAutoReply(body)
      if (!ready.ok) return ready
      await ready.body?.cancel()
      if (ready.status !== 202 || !valid() || request.signal.aborted)
        return errorResponse(409, 'device-scope-changed', '未能核对这次修改，请在配对设备上重试。')
    }

    const headers = {}
    for (const key of ['accept', 'content-type', 'accept-language', 'sec-fetch-dest']) {
      const value = request.headers.get(key)
      if (value) headers[key] = value
    }
    const remote = async (method, path, payload, methodGesture = false) => {
      if (!valid()) return { ...FORBIDDEN, status: 403 }
      const internal = payload !== undefined && !Buffer.isBuffer(payload)
      const bytes = internal ? Buffer.from(JSON.stringify(payload)) : payload
      if (bytes?.length > PLUGIN_DRAFT_BODY_LIMIT) return { ok: false, status: 413, error: 'body-too-large', message: '插件包过大。' }
      return control.adminRequest({
        hostId,
        deviceId,
        methodGesture,
        sshTarget: binding.sshTarget,
        managedKey: binding.managedKey === true,
        method,
        path,
        body: bytes,
        signal: request.signal,
        current: valid,
        timeoutMs: route.timeoutMs,
        headers: internal ? { accept: 'application/json', 'content-type': 'application/json' } : headers,
      })
    }
    const local = async (method, path, payload) => {
      if (!valid() || request.signal.aborted) return undefined
      return localRequest(method, path, payload, { signal: request.signal, timeoutMs: 30_000 }).catch(() => undefined)
    }
    const path = route.cliPath + url.search
    let response = await remote(request.method, path, body)
    // Only the Host knows whether the registered method writes. A view call takes no
    // gesture. The explicit pre-execution refusal is the only safe reason to resubmit.
    let mutation = route.mutatesHost && !route.isAppMethod
    if (
      route.isAppMethod
      && response.ok
      && response.status === 403
      && response.headers?.['x-latch-ssh-gesture'] === 'required'
      && parseJson(response.body)?.error === 'gesture-required'
      && valid()
      && !request.signal.aborted
      && hasGesture()
    ) {
      mutation = true
      response = await remote(request.method, path, body, true)
    }
    if (localRequest && response.ok) {
      if (action) {
        response = await offlineCatalogFallback({ action, input, response, local, remote })
      } else if (
        url.pathname === '/link/api/plugin-catalog'
        && response.status === 200
        && parseJson(response.body)?.plugins?.length === 0
      ) {
        const list = await local('GET', '/link/api/plugin-catalog')
        if (list?.status === 200 && Array.isArray(list.json?.plugins) && list.json.plugins.length && valid())
          return Response.json({ plugins: list.json.plugins }, { headers: { 'cache-control': 'no-store' } })
      }
    }
    if (!valid() || (mutation && response.status === 403 && parseJson(response.body)?.error === 'device-scope-changed')) {
      // Never release a stale response. Once sent, a write may have committed even
      // when the paired data connection disappeared while the SSH channel stayed up.
      if (mutation && (response.ok || response.status >= 500))
        return errorResponse(502, 'ssh-unreachable', '未能确认操作结果。请重新连接后重试同一请求。')
      return errorResponse(403, FORBIDDEN.error, FORBIDDEN.message)
    }
    if (!response.ok)
      return errorResponse(response.status ?? 502, response.error ?? 'ssh-unreachable', response.message ?? '无法连接远端 Host。')
    if (mutation && response.status >= 200 && response.status < 300) onMutated?.(hostId)
    const empty = request.method === 'HEAD' || [204, 205, 304].includes(response.status)
    return new Response(empty ? null : response.body, { status: response.status, headers: forwardResponseHeaders(response.headers) })
  }
}

module.exports = { classifySshPluginAdminRoute, createSshPluginAdminHandler }

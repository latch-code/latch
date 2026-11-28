import { createHash, timingSafeEqual } from 'node:crypto'
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http'
import { request as httpsRequest } from 'node:https'

/** A server on 127.0.0.1; `close` ends open connections too, streaming ones included. */
export interface LoopbackServer {
  port: number
  /** `http://127.0.0.1:<port>`. */
  url: string
  close(): Promise<void>
}

export interface LoopbackRelayOptions {
  /** 0 picks a free port. */
  port: number
  /** `http://` or `https://` origin, optionally with a path prefix, e.g. `http://127.0.0.1:9000/api`. */
  upstream: string
  /**
   * When set, a request needs `Authorization: Bearer <token>` or `x-api-key: <token>`, else 401; both headers are
   * removed before the request goes upstream.
   */
  token?: string
}

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])
const digest = (text: string) => createHash('sha256').update(text).digest()

/** Whether the request carries `token`, compared in constant time. */
function carries(headers: IncomingHttpHeaders, token: Buffer): boolean {
  const authorization = headers.authorization
  const bearer = typeof authorization === 'string' && /^Bearer /iu.test(authorization) ? authorization.slice(7).trim() : undefined
  const key = headers['x-api-key']
  const candidates = [bearer, typeof key === 'string' ? key.trim() : undefined]
  let found = false
  // Both are compared, so the time does not say which header was tried.
  for (const candidate of candidates) if (timingSafeEqual(digest(candidate ?? ''), token) && candidate !== undefined) found = true
  return found
}

function forwarded(headers: IncomingHttpHeaders, removeAuth: boolean): Record<string, string | string[]> {
  const connection = typeof headers.connection === 'string' ? headers.connection.split(',').map(name => name.trim().toLowerCase()) : []
  const result: Record<string, string | string[]> = {}
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || HOP_BY_HOP.has(name) || connection.includes(name) || name === 'host') continue
    if (removeAuth && (name === 'authorization' || name === 'x-api-key')) continue
    result[name] = value
  }
  return result
}

/** Private to this module, so no published declaration names one of Node's types. */
function listen(server: Server, port: number): Promise<LoopbackServer> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject)
      const address = server.address()
      const bound = typeof address === 'object' && address ? address.port : port
      resolve({
        port: bound,
        url: `http://127.0.0.1:${bound}`,
        close: () =>
          new Promise<void>(done => {
            server.close(() => done())
            server.closeAllConnections()
          }),
      })
    })
  })
}

/**
 * An HTTP reverse proxy on 127.0.0.1 to `upstream`, streaming request and response bodies as they come (server-sent
 * events included). WebSocket upgrades are not relayed. With `token`, only requests that carry it are forwarded.
 */
export function startLoopbackRelay(options: LoopbackRelayOptions): Promise<LoopbackServer> {
  const upstream = new URL(options.upstream)
  if (upstream.protocol !== 'http:' && upstream.protocol !== 'https:')
    return Promise.reject(new TypeError('upstream 要是 http 或 https 地址'))
  if (upstream.username || upstream.password || upstream.search || upstream.hash)
    return Promise.reject(new TypeError('upstream 不能带登录信息、查询或片段'))
  if (options.token !== undefined && !options.token) return Promise.reject(new TypeError('token 不能为空'))
  const token = options.token === undefined ? undefined : digest(options.token)
  const prefix = upstream.pathname.replace(/\/+$/u, '')
  const send = upstream.protocol === 'https:' ? httpsRequest : httpRequest
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (token && !carries(req.headers, token)) {
      req.resume()
      res.writeHead(401, { 'content-type': 'application/json', 'www-authenticate': 'Bearer' })
      res.end(JSON.stringify({ error: { message: 'unauthorized', type: 'invalid_request_error' } }))
      return
    }
    const outgoing = send(
      {
        protocol: upstream.protocol,
        hostname: upstream.hostname.replace(/^\[|\]$/gu, ''),
        port: upstream.port || undefined,
        method: req.method,
        path: prefix + (req.url ?? '/'),
        headers: { ...forwarded(req.headers, token !== undefined), host: upstream.host },
      },
      incoming => {
        res.writeHead(incoming.statusCode ?? 502, forwarded(incoming.headers, false))
        // Server-sent events and other streams reach the client chunk by chunk.
        res.flushHeaders()
        incoming.pipe(res)
        incoming.on('error', () => res.destroy())
      },
    )
    outgoing.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(502, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'upstream unavailable', type: 'upstream_error' } }))
      } else res.destroy()
    })
    res.on('close', () => {
      if (!res.writableFinished) outgoing.destroy()
    })
    req.pipe(outgoing)
  })
  return listen(server, options.port)
}

export interface ServeHealthOptions {
  /** 0 picks a free port. */
  port: number
  /** Default `/healthz`. */
  path?: string
  /** Healthy unless it returns false or throws; called for each request, at most 5 s. Default always healthy. */
  check?: () => boolean | void | Promise<boolean | void>
}

const CHECK_MS = 5000

/**
 * A health endpoint on 127.0.0.1 for a managed service's `health.path`: `GET <path>` answers 200 `ok` or 503 `unhealthy`,
 * anything else 404.
 */
export function serveHealth(options: ServeHealthOptions): Promise<LoopbackServer> {
  const path = options.path ?? '/healthz'
  if (!path.startsWith('/')) return Promise.reject(new TypeError('path 要以 / 开头'))
  const server = createServer((req, res) => {
    req.resume()
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname !== path || (req.method !== 'GET' && req.method !== 'HEAD')) {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('not found')
      return
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const verdict = Promise.race([
      Promise.resolve()
        .then(() => options.check?.())
        .then(
          value => value !== false,
          () => false,
        ),
      new Promise<boolean>(resolve => {
        timer = setTimeout(() => resolve(false), CHECK_MS)
      }),
    ])
    void verdict.then(healthy => {
      clearTimeout(timer)
      res.writeHead(healthy ? 200 : 503, { 'content-type': 'text/plain', 'cache-control': 'no-store' }).end(healthy ? 'ok' : 'unhealthy')
    })
  })
  return listen(server, options.port)
}

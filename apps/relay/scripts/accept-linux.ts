import { constants, createHash, createHmac, randomBytes, X509Certificate } from 'node:crypto'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import { checkServerIdentity, connect as tlsConnect } from 'node:tls'
import { equal, holder, issuePass, routeKey, UTC_DAY } from '@latch-code/link-wire'
import { connectRelayTunnel, nodeCrypto, RelayClosed, RelayControl, type RelayEndpoint, type RelayTunnel } from '@latch-code/link-client'

export type AcceptedRelayProfile =
  | { relayId: string; url: string; spkiHash: string; registrationKey?: string | null }
  | {
      relayId: string
      url: string
      kind: 'edge'
      relayKey: string
      extraUrls?: string[]
      shard?: number
      registrationKey?: string | null
    }

export interface LinuxAcceptanceItem {
  name: string
  result: 'pass' | 'fail'
  detail: string
}

export interface LinuxAcceptanceOptions {
  ca?: string | Buffer
  address?: string
  healthAttempts?: number
  healthRetryDelayMs?: number
  progress?(item: LinuxAcceptanceItem): void
}

type PinnedHealthProbe =
  | { ok: true; pem: string }
  | { ok: false; kind: 'not-self-signed' | 'mismatch' | 'identity' | 'expired' | 'timeout' | 'error'; code?: string }

function unhex(text: string): Buffer {
  return Buffer.from(text, 'hex')
}

function secretBytes(value: string): Buffer {
  return Buffer.from(value.slice(value.indexOf('.') + 1), 'base64url')
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms)
    timer.unref()
  })
}

function describeTransportFailure(code?: string, timedOut = false): string {
  if (timedOut || code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT') return '连接超时（请确认安全组与防火墙已放行端口）'
  if (code === 'ECONNREFUSED') return '连接被拒绝（端口未开放或服务未监听）'
  if (code === 'ECONNRESET' || code === 'EPIPE') return '连接被重置（若服务器 443 端口受限，可改用 --port 8443）'
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return '网络不可达（请检查本机网络、代理或路由）'
  if (code && (/^ERR_(?:SSL|TLS)_/u.test(code) || /CERT/u.test(code))) return `TLS 握手或证书校验失败（${code}）`
  return code ? `连不上（${code}）` : '连不上'
}

function describeProbeFailure(probe: Exclude<PinnedHealthProbe, { ok: true }>): { detail: string; retryable: boolean } {
  if (probe.kind === 'mismatch') return { detail: '证书公钥与配置文件不一致（可能连到了其他服务或反代）', retryable: false }
  if (probe.kind === 'identity') return { detail: '证书地址与服务器地址不匹配', retryable: false }
  if (probe.kind === 'expired') return { detail: '服务器证书已过期', retryable: false }
  if (probe.kind === 'timeout') return { detail: describeTransportFailure(undefined, true), retryable: true }
  return { detail: describeTransportFailure(probe.code, false), retryable: true }
}

function probePinnedHealthAnchor(url: URL, expectedSpkiHash: string, options: LinuxAcceptanceOptions): Promise<PinnedHealthProbe> {
  return new Promise(resolve => {
    const host = url.hostname.replace(/^\[|\]$/gu, '')
    const port = Number(url.port || 443)
    let settled = false
    const finish = (result: PinnedHealthProbe) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const socket = tlsConnect({
      host,
      port,
      ...(options.address
        ? {
            lookup: (_name, lookupOpts, cb) => {
              const family = isIP(options.address!)
              if (typeof lookupOpts === 'object' && lookupOpts.all) cb(null, [{ address: options.address!, family }])
              else cb(null, options.address!, family)
            },
          }
        : {}),
      ...(isIP(host) ? {} : { servername: host }),
      minVersion: 'TLSv1.3',
      maxVersion: 'TLSv1.3',
      ALPNProtocols: ['http/1.1'],
      secureOptions: constants.SSL_OP_NO_TICKET,
      rejectUnauthorized: false,
    })
    const timer = setTimeout(() => {
      socket.destroy()
      finish({ ok: false, kind: 'timeout' })
    }, 10_000)
    timer.unref()
    socket.once('error', (err: NodeJS.ErrnoException) => {
      finish({ ok: false, kind: 'error', ...(err.code ? { code: err.code } : {}) })
    })
    socket.once('secureConnect', () => {
      try {
        const peer = socket.getPeerCertificate(true)
        socket.destroy()
        if (!peer?.raw || peer.raw.length === 0 || peer.raw.length > 16_384) {
          finish({ ok: false, kind: 'mismatch' })
          return
        }
        const cert = new X509Certificate(peer.raw)
        const spki = cert.publicKey.export({ type: 'spki', format: 'der' })
        if (!equal(createHash('sha256').update(spki).digest(), unhex(expectedSpkiHash))) {
          finish({ ok: false, kind: 'mismatch' })
          return
        }
        if (checkServerIdentity(host, peer) !== undefined) {
          finish({ ok: false, kind: 'identity' })
          return
        }
        const now = Date.now()
        if (now < Date.parse(cert.validFrom) || now > Date.parse(cert.validTo)) {
          finish({ ok: false, kind: 'expired' })
          return
        }
        if (!cert.verify(cert.publicKey)) {
          finish({ ok: false, kind: 'not-self-signed' })
          return
        }
        finish({ ok: true, pem: cert.toString() })
      } catch {
        socket.destroy()
        finish({ ok: false, kind: 'mismatch' })
      }
    })
  })
}

async function checkHealth(url: URL, options: LinuxAcceptanceOptions, expectedSpkiHash?: string): Promise<{ ok: boolean; detail: string }> {
  const host = url.hostname.replace(/^\[|\]$/gu, '')
  const requestOnce = (ca?: string | Buffer): Promise<{ ok: boolean; status: number; detail: string; code?: string; timedOut?: boolean }> =>
    new Promise(resolve => {
      let settled = false
      const finish = (result: { ok: boolean; status: number; detail: string; code?: string; timedOut?: boolean }) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(result)
      }
      const req = httpsRequest(
        new URL('/healthz', url),
        {
          method: 'GET',
          agent: false,
          ...(ca ? { ca } : {}),
          ...(options.address
            ? {
                lookup: (_name, lookupOpts, cb) => {
                  const family = options.address!.includes(':') ? 6 : 4
                  if (typeof lookupOpts === 'object' && lookupOpts.all) cb(null, [{ address: options.address!, family }])
                  else cb(null, options.address!, family)
                },
              }
            : {}),
          servername: isIP(host) ? undefined : host,
          minVersion: 'TLSv1.3',
          ...{ ALPNProtocols: ['http/1.1'] },
        },
        res => {
          let body = ''
          res.on('data', (chunk: Buffer) => {
            if (body.length < 64) body += chunk.toString('utf8')
          })
          res.on('end', () => {
            const status = res.statusCode ?? 0
            if (status === 200 && body === 'ok\n') {
              finish({ ok: true, status: 200, detail: 'HTTP 200' })
            } else if (status === 200) {
              finish({ ok: false, status: 200, detail: 'HTTP 200（响应正文不是中继健康检查）' })
            } else {
              finish({ ok: false, status, detail: status ? `HTTP ${status}` : '连不上' })
            }
          })
        },
      )
      const timer = setTimeout(() => {
        req.destroy()
        finish({ ok: false, status: 0, detail: describeTransportFailure(undefined, true), timedOut: true })
      }, 10_000)
      timer.unref()
      req.on('error', (err: NodeJS.ErrnoException) => {
        finish({
          ok: false,
          status: 0,
          detail: describeTransportFailure(err.code, false),
          ...(err.code ? { code: err.code } : {}),
        })
      })
      req.on('close', () => clearTimeout(timer))
      req.end()
    })

  const checkOnce = async (): Promise<{ ok: boolean; detail: string; retryable: boolean }> => {
    // Bare-IP relays with a pinned SPKI almost always present Latch's self-signed IP-SAN certificate; probing first avoids
    // wasting a round trip on DEPTH_ZERO_SELF_SIGNED_CERT while still falling back to WebPKI for CA-issued IP certs.
    if (isIP(host) !== 0 && expectedSpkiHash && !options.ca) {
      const probe = await probePinnedHealthAnchor(url, expectedSpkiHash, options)
      if (probe.ok) {
        const verified = await requestOnce(probe.pem)
        return { ok: verified.ok, detail: verified.detail, retryable: verified.status === 0 }
      }
      if (probe.kind !== 'not-self-signed') {
        const failed = describeProbeFailure(probe)
        return { ok: false, detail: failed.detail, retryable: failed.retryable }
      }
      const webPki = await requestOnce(undefined)
      return { ok: webPki.ok, detail: webPki.detail, retryable: webPki.status === 0 }
    }

    const first = await requestOnce(options.ca)
    if (first.status !== 0 || options.ca || !expectedSpkiHash) {
      const certCode = first.code && (/CERT/u.test(first.code) || /^ERR_TLS_/u.test(first.code))
      return { ok: first.ok, detail: first.detail, retryable: first.status === 0 && !certCode }
    }
    if (first.code !== 'DEPTH_ZERO_SELF_SIGNED_CERT' && first.code !== 'SELF_SIGNED_CERT_IN_CHAIN') {
      return { ok: false, detail: first.detail, retryable: true }
    }
    const probe = await probePinnedHealthAnchor(url, expectedSpkiHash, options)
    if (!probe.ok) {
      if (probe.kind === 'not-self-signed') return { ok: false, detail: first.detail, retryable: false }
      const failed = describeProbeFailure(probe)
      return { ok: false, detail: failed.detail, retryable: failed.retryable }
    }
    const second = await requestOnce(probe.pem)
    return { ok: second.ok, detail: second.detail, retryable: second.status === 0 }
  }

  const maxAttempts = Math.max(1, options.healthAttempts ?? 3)
  const retryDelayMs = options.healthRetryDelayMs ?? 800
  let last: { ok: boolean; detail: string; retryable: boolean } = { ok: false, detail: '连不上', retryable: false }
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    last = await checkOnce()
    if (last.ok || !last.retryable || attempt === maxAttempts) return { ok: last.ok, detail: last.detail }
    if (retryDelayMs > 0) await sleep(retryDelayMs)
  }
  return { ok: last.ok, detail: last.detail }
}

function endpointOf(profile: AcceptedRelayProfile, options: LinuxAcceptanceOptions, overrideKey?: Uint8Array): RelayEndpoint {
  const url = new URL(profile.url)
  const relayId = unhex(profile.relayId)
  return {
    url,
    relayId,
    ...('relayKey' in profile
      ? { edge: { relayKey: overrideKey ?? unhex(profile.relayKey), shard: profile.shard ?? 0 } }
      : { spki: overrideKey ?? unhex(profile.spkiHash) }),
    profile: 'outer-pad-v2',
    ...(options.ca ? { ca: options.ca } : {}),
    ...(options.address ? { resolveAddress: async () => options.address! } : {}),
  }
}

/**
 * Verifies a deployed Linux relay from this Mac without leaking secrets or addresses in failure details:
 * 1. `healthz`: `/healthz` answers HTTP 200 `ok`.
 * 2. `wrong-credentials`: wrong node key and wrong registration token are rejected before route allocation.
 * 3. `register-and-splice`: registers a deterministic acceptance route, issues a short-lived pass, opens a client
 *    tunnel and splices bidirectional DATA payloads end to end.
 */
export async function runLinuxAcceptance(
  profile: AcceptedRelayProfile,
  options: LinuxAcceptanceOptions = {},
): Promise<LinuxAcceptanceItem[]> {
  const items: LinuxAcceptanceItem[] = []
  const record = (name: string, result: 'pass' | 'fail', detail: string) => {
    const item = { name, result, detail }
    items.push(item)
    options.progress?.(item)
  }

  const url = new URL(profile.url)
  const health = await checkHealth(url, options, 'spkiHash' in profile ? profile.spkiHash : undefined)
  record('healthz', health.ok ? 'pass' : 'fail', health.detail)
  if (!health.ok) return items

  const token = profile.registrationKey ? secretBytes(profile.registrationKey) : undefined
  let wrongKeyRejected = false
  try {
    const badKey = randomBytes(32)
    const control = await RelayControl.connect({ ...endpointOf(profile, options, badKey), registrationToken: token })
    control.close()
    await control.closed
  } catch (error) {
    wrongKeyRejected = error instanceof Error && ['Relay identity rejected', 'Relay certificate identity mismatch'].includes(error.message)
  }

  let wrongTokenRejected = token === undefined
  if (token !== undefined) {
    let control: RelayControl | undefined
    try {
      const relayId = unhex(profile.relayId)
      const day = Math.floor(Date.now() / 1000 / UTC_DAY)
      const key = await routeKey(nodeCrypto, randomBytes(32), relayId, day)
      control = await RelayControl.connect({ ...endpointOf(profile, options), registrationToken: randomBytes(32) })
      await control.register({ routeKey: key, day, alternate: false })
    } catch (error) {
      wrongTokenRejected = error instanceof RelayClosed && error.closeCode === 4100
    } finally {
      control?.close()
      await control?.closed.catch(() => {})
    }
  }
  record(
    'wrong-credentials',
    wrongKeyRejected && wrongTokenRejected ? 'pass' : 'fail',
    `错误密钥${wrongKeyRejected ? '已拒' : '未拒'}，错误令牌${wrongTokenRejected ? '已拒' : '未拒'}`,
  )

  let control: RelayControl | undefined
  try {
    const relayId = unhex(profile.relayId)
    const nowSec = Math.floor(Date.now() / 1000)
    const day = Math.floor(nowSec / UTC_DAY)
    const seedBase = token ?? relayId
    const routeSeed = createHmac('sha256', seedBase).update(`latch-linux-accept-v1:${day}`).digest()
    const rKey = await routeKey(nodeCrypto, routeSeed, relayId, day)
    const rPub = await nodeCrypto.publicKey(rKey)
    const device = await holder(nodeCrypto, routeSeed, relayId, Buffer.from('accept'), day)
    const pass = await issuePass(nodeCrypto, rKey, {
      pairing: false,
      relayId,
      day,
      notBefore: Math.max(day * UTC_DAY, nowSec - 60),
      notAfter: Math.min((day + 1) * UTC_DAY, nowSec + 300),
      routePub: rPub,
      holderPub: await nodeCrypto.publicKey(device.seed),
      tag: device.tag,
    })

    const ep = endpointOf(profile, options)
    control = await RelayControl.connect({ ...ep, registrationToken: token })
    await control.register({ routeKey: rKey, day, alternate: false })

    const pingPayload = randomBytes(64)
    const pongPayload = randomBytes(64)
    const pendingAccept = control.accept()
    let serverStream: RelayTunnel | undefined
    const serverSide = (async () => {
      const setup = await Promise.race([
        pendingAccept,
        new Promise<never>((_, reject) => {
          const timer = setTimeout(() => reject(new Error('accept timeout')), 10_000)
          timer.unref()
        }),
      ])
      serverStream = setup.stream
      setup.finishSetup()
      const received = await new Promise<Buffer>((resolve, reject) => {
        const chunks: Buffer[] = []
        let len = 0
        const timer = setTimeout(() => reject(new Error('timeout')), 8_000)
        setup.stream.on('data', (chunk: Buffer) => {
          chunks.push(chunk)
          len += chunk.length
          if (len >= pingPayload.length) {
            clearTimeout(timer)
            resolve(Buffer.concat(chunks, len))
          }
        })
        setup.stream.once('error', err => {
          clearTimeout(timer)
          reject(err)
        })
      })
      if (!received.subarray(0, pingPayload.length).equals(pingPayload)) throw new Error('payload mismatch')
      await new Promise<void>((resolve, reject) => setup.stream.write(pongPayload, err => (err ? reject(err) : resolve())))
    })()
    // Prevent an unhandled rejection if `connectRelayTunnel` fails before `serverSide` is awaited.
    serverSide.catch(() => {})

    let clientStream: RelayTunnel | undefined
    try {
      clientStream = await connectRelayTunnel({ ...ep, pass, holderKey: device.seed })
      await new Promise<void>((resolve, reject) => clientStream!.write(pingPayload, err => (err ? reject(err) : resolve())))
      const echoed = await new Promise<Buffer>((resolve, reject) => {
        const chunks: Buffer[] = []
        let len = 0
        const timer = setTimeout(() => reject(new Error('timeout')), 8_000)
        clientStream!.on('data', (chunk: Buffer) => {
          chunks.push(chunk)
          len += chunk.length
          if (len >= pongPayload.length) {
            clearTimeout(timer)
            resolve(Buffer.concat(chunks, len))
          }
        })
        clientStream!.once('error', err => {
          clearTimeout(timer)
          reject(err)
        })
      })
      await serverSide
      record(
        'register-and-splice',
        echoed.subarray(0, pongPayload.length).equals(pongPayload) ? 'pass' : 'fail',
        '登记与双向端到端字节拼接正常',
      )
    } finally {
      clientStream?.destroy()
      serverStream?.destroy()
      await serverSide.catch(() => {})
    }
  } catch (error) {
    record('register-and-splice', 'fail', error instanceof RelayClosed ? `连接关闭（${error.closeCode}）` : '登记或双向拼接失败')
  } finally {
    await control?.depart(1).catch(() => {})
    control?.close()
    await control?.closed.catch(() => {})
  }

  return items
}

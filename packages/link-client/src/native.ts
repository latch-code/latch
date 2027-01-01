import { createHash, createPublicKey, verify, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import type { Duplex } from 'node:stream'
import { connect, type TLSSocket } from 'node:tls'
import { constants } from 'node:crypto'
import {
  ascii,
  concat,
  equal,
  field,
  fixed,
  hex,
  knock,
  Reader,
  serverBinding,
  uint,
  verifyKnock,
  type KnockBinding,
  type PaddingMode,
} from '@latch-code/link-wire'
import { nodeCrypto } from './crypto.ts'
import { createDeviceTrustAnchor } from './certificate.ts'
import { acceptNativeTls, type NativeTlsConnection } from './native-helper.ts'
import { PaddedStream } from './padding.ts'
import { RelayTunnel } from './tunnel.ts'

function rootInput(spki: Uint8Array, nonce: Uint8Array, notBefore: number, notAfter: number): Uint8Array {
  return concat(ascii('latch-host-proof-v1\0'), field(spki), fixed(nonce, 16), uint(notBefore, 8), uint(notAfter, 8))
}
async function readExact(stream: Duplex, size: number, timeoutMs: number): Promise<Buffer> {
  const signal = AbortSignal.timeout(timeoutMs)
  for (;;) {
    const chunk = stream.read(size) as Buffer | null
    if (chunk) {
      if (chunk.length !== size) throw new Error('Native transport closed')
      return chunk
    }
    if (stream.destroyed || stream.readableEnded) throw new Error('Native transport closed')
    const waiting = new AbortController(),
      ready = AbortSignal.any([signal, waiting.signal])
    try {
      await Promise.race([
        once(stream, 'readable', { signal: ready }),
        once(stream, 'close', { signal: ready }).then(() => {
          throw new Error('Native transport closed')
        }),
      ])
    } finally {
      waiting.abort()
    }
  }
}
async function record(stream: Duplex, timeoutMs = 3000): Promise<Buffer> {
  const header = await readExact(stream, 2, timeoutMs),
    size = header.readUInt16BE()
  if (size < 1 || size > 8192) throw new RangeError('Invalid native record size')
  return readExact(stream, size, timeoutMs)
}
async function writeRecord(stream: Duplex, bytes: Uint8Array): Promise<void> {
  if (bytes.length > 8192) throw new RangeError('Native record too large')
  await new Promise<void>((resolve, reject) =>
    stream.write(concat(uint(bytes.length, 2), bytes), error => (error ? reject(new Error('Native transport write failed')) : resolve())),
  )
}
function hash(bytes: Uint8Array): Buffer {
  return createHash('sha256').update(bytes).digest()
}
export type NativeDevice = { id: string; knockKey: Uint8Array } & ({ kind: 'registered'; certificate: string } | { kind: 'pairing' })
export interface NativeHostOptions {
  tlsBinary: string
  certificate: { cert: string; key: string; der: Uint8Array; spki: Uint8Array }
  identity: { publicKeySpki: Uint8Array; sign(input: Uint8Array): Uint8Array }
  devices(): readonly NativeDevice[]
  isActive(id: string): boolean
  now?(): number
  replay: Map<string, number>
  onKnock?(deviceId: string): void
  paddingMode?: PaddingMode
}

/** No application callback runs until the knock, platform mutual TLS and current device check pass. */
export async function acceptNative(
  stream: Duplex,
  binding: KnockBinding,
  options: NativeHostOptions,
): Promise<{ socket: Duplex; padding?: PaddedStream; deviceId: string; pairing: boolean; closed: Promise<void> }> {
  let secure: Duplex | undefined, helper: NativeTlsConnection | undefined
  try {
    const now = options.now?.() ?? Date.now(),
      devices = options.devices(),
      handshakeTimeoutMs = binding.path === 'relay' ? 8000 : 3000
    if (devices.length > 1032) throw new RangeError('Native device limit')
    const opening = await readExact(stream, 32, handshakeTimeoutMs)
    let device: NativeDevice | undefined
    for (const candidate of devices) if (await verifyKnock(nodeCrypto, candidate.knockKey, binding, now, opening)) device = candidate
    if (!device || !options.isActive(device.id)) throw new Error('Native authentication failed')
    for (const [key, expires] of options.replay) if (expires < now) options.replay.delete(key)
    const prefix = `${device.id}:`,
      replayKey = `${prefix}${hex(opening.slice(0, 16))}`
    const identityEntries = [...options.replay.keys()].filter(key => key.startsWith(prefix)).length
    if (options.replay.has(replayKey)) throw new Error('Native authentication failed')
    // A pairing QR's holder can mint knocks, so its entries guard nothing against it, and refusing here would let it lock
    // the real phone out for the QR's whole life. The oldest gives way; other identities keep the hard limit.
    if (device.kind === 'pairing' && identityEntries >= 32)
      options.replay.delete([...options.replay.keys()].find(key => key.startsWith(prefix))!)
    else if (options.replay.size >= 4096 || identityEntries >= 32) throw new Error('Native authentication failed')
    options.onKnock?.(device.id)
    options.replay.set(replayKey, now + 180_000)
    const mac = await serverBinding(nodeCrypto, device.knockKey, binding, opening.slice(0, 16), options.certificate.der)
    await writeRecord(stream, concat(field(options.certificate.der), mac))
    const expectedSpki =
      device.kind === 'registered' ? new X509Certificate(device.certificate).publicKey.export({ format: 'der', type: 'spki' }) : undefined
    helper = await acceptNativeTls(stream, {
      binary: options.tlsBinary,
      certificate: options.certificate.cert,
      key: options.certificate.key,
      pairing: device.kind === 'pairing',
      authorities: expectedSpki
        ? [createDeviceTrustAnchor(expectedSpki, options.identity), device.kind === 'registered' ? device.certificate : '']
        : [],
      peerSpki: expectedSpki?.toString('base64url') ?? '',
      protocol: binding.path === 'relay' ? 'latch-pad/1' : 'h2',
      handshakeTimeoutMs,
    })
    secure = helper.socket
    if (!options.isActive(device.id)) throw new Error('Native authentication failed')
    const before = now - 60_000,
      after = now + 300_000,
      root = options.identity.publicKeySpki
    const input = rootInput(options.certificate.spki, opening.slice(0, 16), before, after)
    const signature = options.identity.sign(input)
    await writeRecord(secure, concat(field(root), uint(before, 8), uint(after, 8), fixed(signature, 64)))
    if (!options.isActive(device.id)) throw new Error('Native authentication failed')
    const outerCovered = stream instanceof RelayTunnel ? stream.outerCoverActive() : false
    const padding =
      binding.path === 'relay' ? new PaddedStream(secure, 'host', { mode: options.paddingMode ?? 'adaptive', outerCovered }) : undefined
    return {
      socket: padding ?? secure,
      ...(padding ? { padding } : {}),
      deviceId: device.id,
      pairing: device.kind === 'pairing',
      closed: helper.closed,
    }
  } catch {
    secure?.destroy()
    stream.destroy()
    helper?.close()
    await helper?.closed
    throw new Error('Native authentication failed')
  }
}

export async function connectNative(
  stream: Duplex,
  binding: KnockBinding,
  options: { rootSpki: Uint8Array; knockKey: Uint8Array; paddingMode?: PaddingMode } & (
    | { pairing: true; certificate?: never; key?: never }
    | { pairing?: false; certificate: string; key: string }
  ),
): Promise<TLSSocket | PaddedStream> {
  let secure: TLSSocket | undefined
  try {
    if (!options.pairing && (!options.certificate || !options.key)) throw new Error('Native device identity required')
    const now = Date.now(),
      handshakeTimeoutMs = binding.path === 'relay' ? 8000 : 3000,
      opening = await knock(nodeCrypto, options.knockKey, binding, now)
    stream.write(opening)
    const preflight = new Reader(await record(stream, handshakeTimeoutMs)),
      certificate = preflight.field(4096),
      mac = preflight.take(32)
    preflight.done()
    const expected = await serverBinding(nodeCrypto, options.knockKey, binding, opening.slice(0, 16), certificate)
    if (!equal(mac, expected)) throw new Error('Native server binding failed')
    const parsed = new X509Certificate(certificate)
    secure = connect({
      socket: stream,
      ca: parsed.toString(),
      ...(options.pairing ? {} : { cert: options.certificate, key: options.key }),
      servername: 'transport.latch.invalid',
      minVersion: 'TLSv1.3',
      maxVersion: 'TLSv1.3',
      ALPNProtocols: [binding.path === 'relay' ? 'latch-pad/1' : 'h2'],
      secureOptions: constants.SSL_OP_NO_TICKET,
    })
    await once(secure, 'secureConnect', { signal: AbortSignal.timeout(handshakeTimeoutMs) })
    if (!secure.authorized || secure.alpnProtocol !== (binding.path === 'relay' ? 'latch-pad/1' : 'h2'))
      throw new Error('Native TLS failed')
    const proof = new Reader(await record(secure, handshakeTimeoutMs)),
      root = proof.field(256),
      before = proof.number(8),
      after = proof.number(8),
      signature = proof.take(64)
    proof.done()
    const transport = new X509Certificate(secure.getPeerCertificate(true).raw).publicKey.export({ format: 'der', type: 'spki' })
    if (
      !equal(hash(transport), hash(parsed.publicKey.export({ format: 'der', type: 'spki' })))
      || !equal(root, options.rootSpki)
      || now < before
      || now > after
      || after - before > 360_000
      || !verify(
        'sha256',
        rootInput(transport, opening.slice(0, 16), before, after),
        { key: createPublicKey({ key: Buffer.from(root), format: 'der', type: 'spki' }), dsaEncoding: 'ieee-p1363' },
        signature,
      )
    )
      throw new Error('Native Host identity mismatch')
    const outerCovered = stream instanceof RelayTunnel ? stream.outerCoverActive() : false
    return binding.path === 'relay' ? new PaddedStream(secure, 'client', { mode: options.paddingMode ?? 'adaptive', outerCovered }) : secure
  } catch {
    secure?.destroy()
    stream.destroy()
    throw new Error('Native Host authentication failed')
  }
}

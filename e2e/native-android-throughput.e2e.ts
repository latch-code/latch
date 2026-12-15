import { spawn } from 'node:child_process'
import { createHash, randomBytes, X509Certificate } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { createTransportCertificate, PaddedStream } from '@latch-code/link-client'
import { startRelay } from '@latch-code/relay'
import { androidFixturePath, androidToolchainEnv, buildAndroidFixture, resolveAndroidJavaHome } from '@latch-code/testkit'
import { startTestHost } from './helpers/host.ts'
import { startShapedProxy, type ShapedLink } from './helpers/shaped-proxy.ts'

/**
 * Explicit-download, attachment-upload, and control-read latency benchmark between the Kotlin Android native client
 * and Latch Host through a local relay with a shaped phone leg (counterpart to `e2e/native-swift-throughput.e2e.ts`).
 */
const single = /^(\d+),(\d+),(\d+)$/u.exec(process.env.LATCH_TRANSFER_CASE ?? '')
const directions = (['download', 'upload', 'control'] as const).filter(
  direction => !process.env.LATCH_TRANSFER_DIRECTION || process.env.LATCH_TRANSFER_DIRECTION === direction,
)
const links: Array<ShapedLink & { bytes: number }> = single
  ? [{ rttMs: Number(single[1]), mbps: Number(single[2]), bytes: Number(single[3]) }]
  : [{ rttMs: 50, mbps: 50, bytes: 4_194_304 }]
const cases = directions.flatMap(direction => (direction === 'control' ? links.slice(0, 1) : links).map(link => ({ ...link, direction })))
const median = (values: number[]) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)]!

describe.skipIf(!resolveAndroidJavaHome())('Kotlin Android native relay throughput', () => {
  beforeAll(async () => {
    await buildAndroidFixture()
  }, 600_000)

  const rows: Array<Record<string, unknown>> = []

  it.each(cases)(
    'measures Android $direction of $bytes bytes at RTT $rttMs ms and $mbps Mbit/s',
    async ({ rttMs, mbps, bytes, direction }) => {
      const directory = await mkdtemp(join(tmpdir(), 'latch-android-throughput-'))
      const tls = createTransportCertificate(Date.now(), 3_600_000, 'localhost')
      const relayId = randomBytes(16)
      const token = randomBytes(32)
      const relay = await startRelay({
        host: '127.0.0.1',
        port: 0,
        cert: tls.cert,
        key: tls.key,
        relayId,
        registrationToken: token,
        maxConnections: 32,
        gateway: {
          binary: resolve('dist/relay/latch-relay-tls'),
          maxHandshakes: 8,
          handshakesPerSecond: 100,
          handshakeBurst: 8,
          prefixFraction: 1,
        },
        registrationWork: { softRoutesPerPrefix: 1, minBits: 0, maxBits: 0, maxConcurrent: 2 },
      })
      const proxy = await startShapedProxy({ host: '127.0.0.1', port: relay.port }, { rttMs, mbps })
      const bulkStreams: PaddedStream[] = []
      const originalBulk = PaddedStream.prototype.enableBulk
      const bulkSpy = vi.spyOn(PaddedStream.prototype, 'enableBulk').mockImplementation(function (this: PaddedStream) {
        bulkStreams.push(this)
        originalBulk.call(this)
      })
      let host: Awaited<ReturnType<typeof startTestHost>> | undefined
      try {
        const dataDir = join(directory, 'data')
        const nativeDir = join(dataDir, 'native')
        await mkdir(nativeDir, { recursive: true, mode: 0o700 })
        await writeFile(
          join(nativeDir, 'relays.json'),
          JSON.stringify({
            version: 1,
            generation: 0,
            discoveryKey: `lnd1.${randomBytes(32).toString('base64url')}`,
            profiles: [
              {
                relayId: relayId.toString('hex'),
                url: `https://localhost:${relay.port}/`,
                spkiHash: createHash('sha256').update(tls.spki).digest('hex'),
                registrationKey: `lrt1.${token.toString('base64url')}`,
                seeds: [`lrs1.${randomBytes(32).toString('base64url')}`, `lrs1.${randomBytes(32).toString('base64url')}`],
                activeSlot: 0,
                rotationDay: 0,
                rotations: 0,
              },
            ],
          }),
          { mode: 0o600 },
        )
        host = await startTestHost({
          dataDir,
          workspaceRoot: join(directory, 'workspace'),
          nativeRelayCa: tls.cert,
          native: { host: '127.0.0.1', port: 0 },
          egressLookup: (_hostname, _options, callback) => callback(null, [{ address: '127.0.0.1', family: 4 }]),
        })
        const desktop = await host.enroll({ listener: 'unix' })
        expect(
          (await desktop.confirmed('policy', { method: 'PATCH', body: { hostEgressAllow: { add: [`localhost:${relay.port}`] } } })).status,
        ).toBe(200)
        await vi.waitFor(() => expect(relay.status().routes).toBe(3), { timeout: 3000 })
        const invited = await desktop.request('native/pairings', { method: 'POST', body: {} })
        const { invitation } = (await invited.json()) as { invitation: { payload: string } }
        await writeFile(join(host.workspaceRoot, 'notes.txt'), 'Kotlin relay file fixture')
        await writeFile(join(host.workspaceRoot, 'large.bin'), Buffer.alloc(bytes))

        const input = {
          operation:
            direction === 'upload'
              ? 'nativeRelayUploadThroughput'
              : direction === 'control'
                ? 'nativeRelayControlLatency'
                : 'nativeRelayThroughput',
          requestId: crypto.randomUUID(),
          payload: invitation.payload,
          trustAnchor: new X509Certificate(tls.cert).raw.toString('hex'),
          relayPort: proxy.port,
          bytes,
        }

        const response = await new Promise<{
          bulkMs?: number
          partsMs?: number[]
          uploadMs?: number
          coverMs?: number
          controlMs?: number
          idleMs?: number[]
          busyMs?: number[]
          bytes?: number
        }>((done, reject) => {
          const child = spawn(androidFixturePath(), [], {
            stdio: ['pipe', 'pipe', 'pipe'],
            env: androidToolchainEnv(),
          })
          let output = ''
          let diagnostic = ''
          const timer = setTimeout(() => {
            child.kill('SIGKILL')
            reject(new Error(`Android throughput fixture timeout: ${diagnostic}`))
          }, 300_000)
          child.stdout.on('data', (data: Buffer) => {
            output += data.toString()
            if (output.length > 1_048_576) child.kill('SIGKILL')
          })
          child.stderr.on('data', (data: Buffer) => {
            diagnostic = (diagnostic + data.toString()).slice(0, 4096)
          })
          child.once('error', error => {
            clearTimeout(timer)
            reject(error)
          })
          child.once('close', code => {
            clearTimeout(timer)
            if (code !== 0) reject(new Error(diagnostic || 'Android throughput fixture failed'))
            else {
              try {
                done(JSON.parse(output) as never)
              } catch {
                reject(new Error('Android throughput fixture returned invalid JSON'))
              }
            }
          })
          child.stdin.end(JSON.stringify(input))
        })

        if (direction === 'control') {
          const row = {
            client: 'android-kotlin',
            direction,
            rttMs,
            mbps,
            idleMedianMs: median(response.idleMs!),
            idleMs: response.idleMs!.join(' '),
            busyMedianMs: median(response.busyMs!),
            busyMs: response.busyMs!.join(' '),
          }
          rows.push(row)
          console.info('Android control request latency', row)
          expect(response.idleMs).toHaveLength(8)
          return
        }

        expect(direction === 'upload' ? proxy.stats().up : proxy.stats().down).toBeGreaterThan(bytes)
        const cells = bulkStreams.map(stream => stream.traffic())
        const total = cells.reduce((sum, item) => sum + item.cells, 0)
        const dummies = cells.reduce((sum, item) => sum + item.dummyCells, 0)
        const row =
          direction === 'upload'
            ? {
                client: 'android-kotlin',
                direction,
                rttMs,
                mbps,
                bytes,
                uploadMs: Math.round(response.uploadMs!),
                uploadKiBps: Math.round(bytes / 1024 / (response.uploadMs! / 1000)),
                coverMs: Math.round(response.coverMs ?? 0),
                bulkConnections: bulkStreams.length,
                uplinkBytes: proxy.stats().up,
              }
            : {
                client: 'android-kotlin',
                direction,
                rttMs,
                mbps,
                bytes,
                bulkMs: Math.round(response.bulkMs!),
                partsMs: response.partsMs!.join(' '),
                bulkKiBps: Math.round(bytes / 1024 / (response.bulkMs! / 1000)),
                coverMs: Math.round(response.coverMs ?? 0),
                controlMs: Math.round(response.controlMs!),
                controlKiBps: Math.round(1024 / (response.controlMs! / 1000)),
                bulkConnections: bulkStreams.length,
                cells: total,
                dummyRatio: total ? Number((dummies / total).toFixed(3)) : 0,
              }
        rows.push(row)
        console.info('Android transfer throughput', row)
        expect(bulkStreams.length).toBeGreaterThanOrEqual(1)
        expect(response.bytes).toBe(bytes)
      } finally {
        bulkSpy.mockRestore()
        await host?.close()
        await proxy.close()
        await relay.close()
        await rm(directory, { recursive: true, force: true })
      }
    },
    360_000,
  )
})

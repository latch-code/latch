import type { LookupAddress, LookupOptions } from 'node:dns'
import { lstat, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer as createNetServer, type AddressInfo } from 'node:net'
import { createServer as createTlsServer, type TLSSocket } from 'node:tls'
import { generateKeyPairSync, sign } from 'node:crypto'
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https'
import { Readable } from 'node:stream'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { HOST_PROOF_SIGNING_VECTOR, makeTestTls } from '@latch-code/testkit'
import { startTestHost, type TestHost } from './helpers/host.ts'

const require = createRequire(import.meta.url)

it('accepts only bounded directory activity for named projects and never passes through the remote record', () => {
  const { directoryOf } = require('../src/computer-directory.cjs') as {
    directoryOf: (snapshot: unknown, hostId: string) => { projects: unknown[] }
  }
  const state = {
    host: { hostId: 'box' },
    device: { scopes: ['view'], dataScope: 'files' },
    catalog: {
      workspaces: [
        { id: 'web', name: '官网' },
        { id: 'api', name: '服务端' },
      ],
    },
    directory: {
      version: 1,
      sessionIds: [],
      projectActivity: [
        { id: 'web', hasCoordinator: true, waiting: 2, running: 5, agent: 'hidden', path: '/private' },
        { id: 'api', waiting: 1.5, running: -8, hasCoordinator: 1 },
        { id: 'removed', waiting: 2 },
      ],
    },
  }
  expect(directoryOf(state, 'box').projects).toEqual([
    { id: 'web', name: '官网', waiting: 2, running: 5, hasCoordinator: true },
    { id: 'api', name: '服务端' },
  ])
  state.device.dataScope = 'work'
  expect(directoryOf(state, 'box').projects[0]).toEqual({ id: 'web', name: '官网', waiting: 2, running: 5 })
})

type Binding = { kind?: 'https'; origin: string; certificate: string } | { kind: 'ssh'; sshTarget: string; origin: string }

interface Store {
  hostId: string
  file: string
  current(): { deviceId: string; credential: string } | undefined
  commit(input: { key: unknown; deviceId: string; credential: string; binding?: Binding }): Promise<void>
  binding(): Binding | undefined
  clear(): Promise<void>
}
interface Exchange {
  request: { destroy(): void }
  response: { statusCode: number; headers: Record<string, unknown> }
}
type Init = {
  method?: string
  path: string
  headers?: Record<string, string>
  body?: Buffer
  bodyStream?: ReadableStream<Uint8Array>
  bodyLimit?: number
  signal?: AbortSignal
  timeoutMs?: number
}
type Send = ((origin: string, init: Init) => Promise<Exchange>) & { close?: () => void; retire?: () => void }
interface SshTunnel {
  connect(signal?: AbortSignal): Promise<string>
  close(): void
}
interface RemoteProxy {
  acceptCertificate(options?: { compared?: boolean }): Promise<{ ok: boolean; reason?: string; certificate?: string }>
  handle(request: Request, signal?: AbortSignal): Promise<Response>
  previewFrame(request: Request): Promise<Response>
  probe(options?: { force?: boolean; after?: string }): Promise<{ state: string; name?: string; version?: string }>
  renew(): Promise<boolean>
  revokeSelf(): Promise<boolean>
  state(): { verified: boolean; revoked: boolean; sockets: { active: number; idle: number; busy: number } }
  close(): void
}
interface Enrolled {
  hostId: string
  certificate?: string
  key: unknown
  deviceId: string
  credential: string
}

const remote = require('../src/remote-proxy.cjs') as {
  tlsOptions: (origin: string) => { ca: string[]; lookup?: unknown }
  httpsRequest: Send
  createSshRequest(tunnel: SshTunnel): Send
  parseComputerLink(text: unknown): { origin: string; code: string } | undefined
  parseSshTunnelLink(text: unknown): { origin: string; hostId: string; port: number; code: string } | undefined
  computerNameOf(name: unknown): string | undefined
  certificateProofText(hostId: string, nonce: string, certificate: string): string
  verifyCertificateProof(answer: unknown, hostId: string, nonce: string, certificate: string): boolean
  credentialFromSetCookie(headers: Record<string, unknown>, name: string): string | undefined
  createHostStateReader(onState: (state: Record<string, unknown>) => void): (chunk: Buffer | string) => void
  remoteRequestHeaders(headers: HeadersInit, cookie?: string): Record<string, string>
  enrollRemote(options: {
    link: { origin: string; code: string }
    name: string
    key?: unknown
    transport?: 'https' | 'ssh'
    request?: Send
    wait?: (ms: number) => Promise<void>
    refuse?: (hostId: string) => { code: string; message: string } | undefined
    onWaiting?: (state: { fingerprint: string }) => void
  }): Promise<Enrolled>
  createRemoteProxy(options: {
    hostId: string
    origin: string
    kind?: 'https' | 'ssh'
    store: Store
    request?: Send
    onStatus?: (event: { kind: string }) => void
  }): RemoteProxy
}
const computers = require('../src/computers.cjs') as {
  createSenderOf(options: Record<string, unknown>): (event: unknown) => { kind: string; hostId?: string } | undefined
  createWorkComputerHandler(
    options: Record<string, unknown>,
  ): (event: unknown, hostId: unknown, agentId?: unknown, owner?: unknown) => Promise<unknown>
  createStartHandler(options: Record<string, unknown>): (event: unknown, hostId: unknown, draftText?: unknown) => unknown
  whenLoaded(contents: unknown, send: () => void): void
  parseComputers(value: unknown): { version: 1; computers: Array<Record<string, unknown>> } | undefined
  readComputers(directory: string): Promise<{ computers: Array<Record<string, unknown>>; damaged: boolean }>
  writeComputers(directory: string, list: unknown[], options?: { damaged?: boolean }): Promise<number>
  parseComputer(value: unknown): Record<string, unknown> | undefined
  createWindowOpener(options: {
    existing(hostId: string): unknown
    create(hostId: string): Promise<unknown>
    focus(window: unknown): void
  }): (hostId: string) => Promise<unknown>
  nextState(current: Record<string, unknown>, event: Record<string, unknown>, at: number): Record<string, unknown>
  probeDelay(current: Record<string, unknown>, failures: number, at: number, focused?: boolean): number | undefined
  distinctNames<T extends { name: string; hostId: string; local?: boolean }>(items: T[]): T[]
  createViewSender(
    send: (target: unknown, view: unknown) => void,
  ): ((target: unknown, view: unknown) => boolean) & { seen(target: unknown, view: unknown): unknown }
  createComputers(options: Record<string, unknown>): {
    start(): Promise<void>
    isListed(): boolean
    sshBinding(hostId: string): { sshTarget: string; managedKey: boolean; loopbackPort?: number } | undefined
    sshToolsBinding(hostId: string): { sshTarget: string } | undefined
    sshPluginBinding(hostId: string): { sshTarget: string } | undefined
    sshMaster(hostId: string): string | undefined
    stateOf(hostId: string): string | undefined
    answerSshPrompt(id: string, input: unknown): { ok: boolean }
    olderSessions(hostId: string, after: string): Promise<{ items: { taskId: string }[]; hasMore: boolean } | undefined>
    cancelAdd(): void
    whenListed(): Promise<unknown>
    view(options?: { full?: boolean }): { computers: Array<Record<string, unknown>>; adding?: unknown; complete?: true }
    add(
      text: string | undefined,
      via?: {
        alias?: string
        sshTarget?: string
        existingId?: string
        generateKey?: () => unknown
        parseTunnelLink?: (value: string) => unknown
        read: (
          signal: AbortSignal,
          publicKey?: string,
          prompt?: (input: unknown) => Promise<unknown>,
        ) => Promise<
          | string
          | {
              primary: string
              tunnel?: string
              managedKeyInstalled?: boolean
              temporaryAuth?: string
              controlPath?: string
              closeControlMaster?: () => Promise<void>
            }
        >
      },
    ): Promise<{ ok: boolean; hostId?: string; error?: string; message?: string }>
    known(hostId: string): boolean
    remove(hostId: string): Promise<{ ok: boolean; revokedThere?: boolean; error?: string }>
    proxyFor(hostId: string): RemoteProxy | undefined
    probe(hostId: string): Promise<void>
    waitingTotal(): number
    waits(hostId: string, taskId: string): boolean
    refocus(): void
    retry(hostId: string): Promise<string | undefined>
    nameOf(hostId: string): string | undefined
    view(options?: { full?: boolean }): { computers: Array<Record<string, unknown>> }
    stop(): void
    settled(): Promise<void>
  }
}
const ssh = require('../src/ssh-computers.cjs') as {
  fetchInvitation(options: { alias: string; signal?: AbortSignal; sshPath: string }): Promise<string>
}
const credentials = require('../src/credentials.cjs') as {
  generateDeviceKey(): { publicKey: string; fingerprint: string; sign(text: string): string; exportPem(): string }
  openCredentialStore(options: { directory: string; hostId: string; safeStorage: unknown }): Promise<Store>
}
const proxyModule = require('../src/proxy.cjs') as {
  isAllowedRendererDetails(details: Record<string, unknown>, options: { packaged: boolean; home?: string }): boolean
  allowsFrameNavigation(navigation: Record<string, unknown>, home?: string): boolean
  isAppUrl(url: string, home?: string): boolean
  isPreviewFrameUrl(url: string, home?: string): boolean
  isAppFrameUrl(url: string, home?: string): boolean
}

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  vi.useRealTimers()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function directory() {
  const path = await mkdtemp(join(tmpdir(), 'latch-computers-'))
  cleanups.push(() => rm(path, { recursive: true, force: true }))
  return path
}

function fakeSafeStorage() {
  const mask = (data: Buffer) => Buffer.from(data.map(byte => byte ^ 0x5a))
  return {
    isEncryptionAvailable: () => true,
    encryptString: (text: string) => Buffer.concat([Buffer.from('fake1'), mask(Buffer.from(text, 'utf8'))]),
    decryptString: (data: Buffer) => mask(data.subarray(5)).toString('utf8'),
  }
}

const HOST_A = 'a'.repeat(52)
const HOST_B = 'b'.repeat(52)
const record = (hostId: string, extra: Record<string, unknown> = {}) => ({
  hostId,
  kind: 'https',
  origin: 'https://build-mini.example.ts.net',
  name: 'build-mini',
  addedAt: '2026-11-12T08:00:00.000Z',
  ...extra,
})

describe('SSH management identity', () => {
  it.each([true, false])('keeps an SSH management binding for the verified HTTPS identity only (same Host: %s)', async same => {
    const userData = await directory()
    const openStore = (hostId: string) =>
      credentials.openCredentialStore({ directory: join(userData, 'latch-devices'), hostId, safeStorage: fakeSafeStorage() })
    const deviceId = `dev_${'A'.repeat(22)}`
    const key = credentials.generateDeviceKey()
    const origin = 'https://test.invalid'
    const certificate = Array.from({ length: 32 }, () => '5A').join(':')
    let state = 'online'
    let runtime: { platform: string; headless: boolean } | undefined
    const make = () =>
      computers.createComputers({
        directory: userData,
        localHostId: HOST_A,
        local: () => ({ state: 'online' }),
        openStore,
        makeProxy: () => ({
          deviceId: () => deviceId,
          probe: async () => ({
            state,
            snapshot: {
              host: { hostId: HOST_B, runtime },
              uiMode: 'bundled',
              device: { id: deviceId, scopes: ['view', 'run'], dataScope: 'all' },
              directory: { version: 1, sessionIds: [] },
              tasks: [],
              approvals: [],
            },
          }),
        }),
        parseLink: () => ({ origin, code: 'fixture' }),
        enroll: async () => ({ hostId: HOST_B, key, deviceId, certificate, credential: `ldc1.${deviceId}.${'x'.repeat(43)}` }),
      })
    const first = make()
    const close = vi.fn(async () => {})
    try {
      await first.start()
      const result = await first.add(undefined, {
        sshTarget: 'test-alias',
        generateKey: () => key,
        parseTunnelLink: () => ({ hostId: same ? HOST_B : HOST_A }),
        read: async () => ({
          primary: 'https',
          tunnel: 'ssh',
          managedKeyInstalled: true,
          temporaryAuth: 'key-unverified',
          controlPath: '/private/control',
          closeControlMaster: close,
        }),
      })
      expect(result.ok).toBe(true)
      const expected = same ? { sshTarget: 'test-alias', managedKey: true } : undefined
      expect(first.sshBinding(HOST_B)).toEqual(expected)
      // Older Hosts and Macs keep SSH tools and normal device plugin requests. Linux can also have bundled Web assets.
      await first.probe(HOST_B)
      expect(first.sshToolsBinding(HOST_B)).toEqual(expected)
      expect(first.sshPluginBinding(HOST_B)).toBeUndefined()
      runtime = { platform: 'darwin', headless: false }
      await first.probe(HOST_B)
      expect(first.sshToolsBinding(HOST_B)).toEqual(expected)
      expect(first.sshPluginBinding(HOST_B)).toBeUndefined()
      runtime = { platform: 'linux', headless: true }
      await first.probe(HOST_B)
      expect(first.sshPluginBinding(HOST_B)).toEqual(expected)
      expect(first.sshMaster(HOST_B)).toBe(same ? '/private/control' : undefined)
      expect(first.view({ full: true }).computers[1]?.origin).toBe(origin)
      expect(first.view({ full: true }).computers[1]?.sshTarget).toBe(expected?.sshTarget)
      expect(first.view().computers[1]).not.toHaveProperty('sshTarget')
      expect(first.view().computers[1]).not.toHaveProperty('sshAuth')
      await first.settled()
      const saved = (await computers.readComputers(userData)).computers[0]!
      expect(saved.kind).toBe('https')
      expect(saved).not.toHaveProperty('sshTarget')
      expect((await openStore(HOST_B)).binding()).toEqual({ origin, certificate, ...(expected ?? {}) })
      state = 'revoked'
      await first.probe(HOST_B)
      expect(first.sshBinding(HOST_B)).toBeUndefined()
      expect(first.sshPluginBinding(HOST_B)).toBeUndefined()
      expect(first.sshMaster(HOST_B)).toBeUndefined()
      expect(close).toHaveBeenCalledOnce()
    } finally {
      first.stop()
      await first.settled()
    }
  })

  it('cannot grant management through an unbound SSH entry in the editable list', async () => {
    const userData = await directory()
    const origin = `http://h-${HOST_B}.localhost:4317`
    await computers.writeComputers(userData, [record(HOST_B, { origin, kind: 'ssh', sshTarget: 'fake' })])
    const registry = computers.createComputers({
      directory: userData,
      localHostId: HOST_A,
      local: () => ({ state: 'online' }),
      openStore: async () => ({ current: () => ({ deviceId: 'fixture' }), binding: () => undefined }),
      makeProxy: () => ({ probe: async () => ({ state: 'offline' }) }),
      parseLink: () => undefined,
      enroll: vi.fn(),
    })
    try {
      await registry.start()
      expect(registry.sshBinding(HOST_B)).toBeUndefined()
      expect(registry.view({ full: true }).computers[1]).not.toHaveProperty('sshTarget')
    } finally {
      registry.stop()
      await registry.settled()
    }
  })
})

describe('computers.json', () => {
  it('accepts only the strict shape, at most 16 computers, each once, and no credential', () => {
    expect(
      computers.parseComputers({
        version: 1,
        computers: [
          record(HOST_A),
          { hostId: HOST_B, kind: 'local', name: 'studio', addedAt: '2026-11-12T08:00:00Z' },
          {
            hostId: 'c'.repeat(52),
            kind: 'ssh',
            sshTarget: 'ubuntu@10.0.0.12:2222',
            origin: `http://h-${'c'.repeat(52)}.localhost:4317`,
            name: 'gpu-box',
            addedAt: '2026-11-12T08:00:00Z',
          },
        ],
      }),
    ).toBeDefined()
    for (const bad of [
      { version: 2, computers: [] },
      { version: 1, computers: [], extra: true },
      { version: 1, computers: [{ ...record(HOST_A), credential: 'ldc1.x' }] },
      { version: 1, computers: [{ ...record(HOST_A), origin: 'http://build-mini.example.ts.net' }] },
      { version: 1, computers: [{ ...record(HOST_A), origin: 'https://build-mini.example.ts.net/link/' }] },
      { version: 1, computers: [{ ...record(HOST_A), origin: undefined }] },
      {
        version: 1,
        computers: [
          { hostId: HOST_A, kind: 'ssh', origin: `http://h-${HOST_A}.localhost:4317`, name: 'x', addedAt: '2026-11-12T08:00:00Z' },
        ],
      },
      {
        version: 1,
        computers: [
          {
            hostId: HOST_A,
            kind: 'ssh',
            sshTarget: '-oProxyCommand=x',
            origin: `http://h-${HOST_A}.localhost:4317`,
            name: 'x',
            addedAt: '2026-11-12T08:00:00Z',
          },
        ],
      },
      {
        version: 1,
        computers: [
          {
            hostId: HOST_A,
            kind: 'ssh',
            sshTarget: 'ubuntu@10.0.0.12',
            origin: `http://h-${HOST_B}.localhost:4317`,
            name: 'x',
            addedAt: '2026-11-12T08:00:00Z',
          },
        ],
      },
      {
        version: 1,
        computers: [{ hostId: HOST_A, kind: 'local', origin: 'https://x.example', name: 'x', addedAt: '2026-11-12T08:00:00Z' }],
      },
      { version: 1, computers: [record('not-a-host-id')] },
      { version: 1, computers: [record(HOST_A, { name: 'a\nb' })] },
      { version: 1, computers: [record(HOST_A), record(HOST_A)] },
      { version: 1, computers: Array.from({ length: 17 }, (_, index) => record(String.fromCharCode(97 + (index % 26)).repeat(51) + 'a')) },
    ])
      expect(computers.parseComputers(bad), JSON.stringify(bad).slice(0, 80)).toBeUndefined()
  })

  it('writes 0600 atomically, reads it back, and moves a damaged file aside instead of guessing', async () => {
    const dir = await directory()
    expect(await computers.readComputers(dir)).toEqual({ computers: [], damaged: false })
    await computers.writeComputers(dir, [record(HOST_A)])
    expect((await stat(join(dir, 'computers.json'))).mode & 0o777).toBe(0o600)
    expect((await computers.readComputers(dir)).computers).toEqual([record(HOST_A)])
    // One bad record never costs the others: it is left out and the rest is written.
    expect(await computers.writeComputers(dir, [{ ...record(HOST_A), token: 'x' }, record(HOST_B)])).toBe(1)
    expect((await computers.readComputers(dir)).computers).toEqual([record(HOST_B)])
    await computers.writeComputers(dir, [record(HOST_A)])

    await writeFile(join(dir, 'computers.json'), '{"version":1,"computers":[{"hostId":"', { mode: 0o600 })
    expect(await computers.readComputers(dir)).toEqual({ computers: [], damaged: true })
    await computers.writeComputers(dir, [record(HOST_B)], { damaged: true })
    expect(await readFile(join(dir, 'computers.json.damaged'), 'utf8')).toContain('"hostId":"')
    expect((await computers.readComputers(dir)).computers).toEqual([record(HOST_B)])
  })
})

describe('the computer state machine', () => {
  const at = 1_000_000
  it('keeps revoked until removal, holds an announced stop until its retryAfter, and wakes to connecting', () => {
    const revoked = computers.nextState({ state: 'online', lastSeenAt: 1 }, { kind: 'revoked' }, at)
    expect(revoked.state).toBe('revoked')
    for (const kind of ['online', 'offline', 'connecting', 'wrong-host']) expect(computers.nextState(revoked, { kind }, at)).toBe(revoked)

    const stopping = computers.nextState(
      { state: 'online' },
      { kind: 'host-state', state: 'stopping', reason: 'update', retryAfter: 20 },
      at,
    )
    expect(stopping).toEqual({ state: 'stopping', reason: 'update', until: at + 20_000, lastSeenAt: at })
    expect(computers.nextState(stopping, { kind: 'offline' }, at + 5_000)).toBe(stopping)
    expect(computers.nextState(stopping, { kind: 'offline' }, at + 25_000)).toEqual({ state: 'offline', lastSeenAt: at })
    expect(computers.nextState(stopping, { kind: 'host-state', state: 'awake' }, at + 1)).toEqual({
      state: 'connecting',
      lastSeenAt: at + 1,
    })
    expect(computers.nextState({ state: 'offline', lastSeenAt: 5 }, { kind: 'online' }, at)).toEqual({ state: 'online', lastSeenAt: at })
    expect(computers.nextState({ state: 'online', lastSeenAt: 5 }, { kind: 'cert-error' }, at)).toEqual({
      state: 'cert-error',
      lastSeenAt: 5,
    })
  })

  it('looks again every 15 seconds in front and every minute behind while online, backs off to five minutes while not, never at a revoked computer', () => {
    expect(computers.probeDelay({ state: 'online' }, 0, at)).toBe(15_000)
    expect(computers.probeDelay({ state: 'online' }, 0, at, false)).toBe(60_000)
    expect(computers.probeDelay({ state: 'connecting' }, 0, at, true)).toBe(15_000)
    expect(computers.probeDelay({ state: 'offline' }, 20, at, true)).toBe(300_000)
    expect(computers.probeDelay({ state: 'offline' }, 1, at)).toBe(15_000)
    expect(computers.probeDelay({ state: 'offline' }, 3, at)).toBe(60_000)
    expect(computers.probeDelay({ state: 'offline' }, 20, at)).toBe(300_000)
    expect(computers.probeDelay({ state: 'sleeping', until: at + 30_000 }, 0, at)).toBe(31_000)
    expect(computers.probeDelay({ state: 'revoked' }, 0, at)).toBeUndefined()
  })

  it('tells look-alike names apart: another width or case, a variation selector or an invisible character', () => {
    for (const twin of ['build-mini\uFE0F', 'BUILD-MINI', 'ｂｕｉｌｄ-mini', 'build\u200B-mini'])
      expect(
        computers
          .distinctNames([
            { hostId: HOST_A, name: 'build-mini' },
            { hostId: HOST_B, name: twin },
          ])
          .map(item => item.name),
        twin,
      ).toEqual([`build-mini ${HOST_A.slice(0, 4)}`, `${twin} ${HOST_B.slice(0, 4)}`])
    expect(remote.computerNameOf('build\u202Emini\u2028x.local')).toBe('buildminix')
  })

  it('always marks a name that mixes Latin with a script of Latin look-alikes, not one with Han or kana', () => {
    expect(
      computers
        .distinctNames([
          { hostId: HOST_A, name: 'build-mini' },
          { hostId: HOST_B, name: 'build-m\u0456ni' },
          { hostId: 'c'.repeat(52), name: '王的 MacBook' },
          { hostId: 'd'.repeat(52), name: 'ビルド mini' },
          { hostId: 'e'.repeat(52), name: '\u03b2uild-mini' },
        ])
        .map(item => item.name),
    ).toEqual(['build-mini', `build-m\u0456ni ${HOST_B.slice(0, 4)}`, '王的 MacBook', 'ビルド mini', `\u03b2uild-mini eeee`])
  })

  it('tells two computers of one name apart by their hostId', () => {
    expect(
      computers
        .distinctNames([
          { hostId: HOST_A, name: 'mini' },
          { hostId: HOST_B, name: 'mini' },
          { hostId: 'c'.repeat(52), name: 'studio' },
          { hostId: 'd'.repeat(52), name: 'studio', local: true },
        ])
        .map(item => item.name),
    ).toEqual(['mini aaaa', 'mini bbbb', 'studio', 'studio'])
  })
})

describe('computer links and the remote request policy', () => {
  it('accepts only an HTTPS /link/ address with an invitation fragment', () => {
    const code = `lpi1-${'A'.repeat(26)}`
    expect(remote.parseComputerLink(` https://mini.example.ts.net/link/#pair=${code}\n`)).toEqual({
      origin: 'https://mini.example.ts.net',
      code,
    })
    expect(remote.parseComputerLink(`https://mini.example.ts.net:8443/link/#pair=${code}`)?.origin).toBe('https://mini.example.ts.net:8443')
    for (const bad of [
      `http://mini.example.ts.net/link/#pair=${code}`,
      `https://user@mini.example.ts.net/link/#pair=${code}`,
      `https://mini.example.ts.net/link/?x=1#pair=${code}`,
      `https://mini.example.ts.net/other/#pair=${code}`,
      `https://mini.example.ts.net/link/#pair=lpi1-short`,
      `https://mini.example.ts.net/link/#pair=${code} and more`,
      `latch://app/link/#pair=${code}`,
      undefined,
    ])
      expect(remote.parseComputerLink(bad), String(bad)).toBeUndefined()

    expect(remote.parseSshTunnelLink(`http://h-${HOST_A}.localhost:4317/link/#pair=${code}`)).toEqual({
      origin: `http://h-${HOST_A}.localhost:4317`,
      hostId: HOST_A,
      port: 4317,
      code,
    })
    for (const bad of [
      `https://h-${HOST_A}.localhost:4317/link/#pair=${code}`,
      `http://127.0.0.1:4317/link/#pair=${code}`,
      `http://h-${HOST_A}.localhost/link/#pair=${code}`,
      `http://h-short.localhost:4317/link/#pair=${code}`,
      `http://h-${HOST_A}.localhost:4317/other/#pair=${code}`,
    ])
      expect(remote.parseSshTunnelLink(bad), String(bad)).toBeUndefined()
  })

  it('drops the page cookies, credentials, origin and fetch metadata, and adds only the given cookie', () => {
    expect(
      remote.remoteRequestHeaders(
        {
          cookie: '__Host-latch_aaaaaaaa=stolen',
          authorization: 'Latch-Device x',
          origin: 'latch://h-x',
          referer: 'latch://h-x/link/',
          'sec-fetch-site': 'same-origin',
          'x-latch-ssh-device-id': 'dev_' + 'x'.repeat(22),
          'x-latch-ssh-gesture': '1',
          'content-type': 'application/json',
          'x-forwarded-for': '1.2.3.4',
        },
        '__Host-latch_bbbbbbbb=mine',
      ),
    ).toEqual({ 'content-type': 'application/json', cookie: '__Host-latch_bbbbbbbb=mine' })
    expect(
      remote.credentialFromSetCookie(
        { 'set-cookie': ['other=1', '__Host-latch_bbbbbbbb=ldc1.x; Secure; HttpOnly'] },
        '__Host-latch_bbbbbbbb',
      ),
    ).toBe('ldc1.x')
    expect(remote.credentialFromSetCookie({ 'set-cookie': ['__Host-latch_bbbbbbbb=; Max-Age=0'] }, '__Host-latch_bbbbbbbb')).toBeUndefined()
  })

  it('reads the Host’s own host-state frames from an event stream split anywhere', () => {
    const seen: Array<Record<string, unknown>> = []
    const read = remote.createHostStateReader(state => seen.push(state))
    const frame =
      'event: host-state\ndata: {"type":"host-state","instanceId":"i","state":"stopping","reason":"update","retryAfter":20,"at":"x"}\n\n'
    read(': heartbeat\n\nevent: refresh\ndata: {"type":"refresh"}\n\n' + frame.slice(0, 30))
    read(frame.slice(30))
    read('event: host-state\ndata: not json\n\n')
    expect(seen).toEqual([{ state: 'stopping', reason: 'update', retryAfter: 20 }])
  })

  it('keeps each window inside its own computer: requests, navigation and frames', () => {
    const home = `h-${HOST_B}`
    expect(proxyModule.isAppUrl(`latch://${home}/link/`, home)).toBe(true)
    expect(proxyModule.isAppUrl('latch://app/link/', home)).toBe(false)
    expect(proxyModule.isAppUrl(`latch://${home}/link/`)).toBe(false)
    const top = (url: string, frameUrl: string) => ({ url, resourceType: 'xhr', frame: { parent: null, url: frameUrl } })
    expect(
      proxyModule.isAllowedRendererDetails(top(`latch://${home}/link/api/snapshot`, `latch://${home}/link/`), { packaged: true, home }),
    ).toBe(true)
    expect(
      proxyModule.isAllowedRendererDetails(top('latch://app/link/api/snapshot', `latch://${home}/link/`), { packaged: true, home }),
    ).toBe(false)
    expect(
      proxyModule.isAllowedRendererDetails(top(`latch://h-${HOST_A}/link/api/snapshot`, `latch://${home}/link/`), { packaged: true, home }),
    ).toBe(false)
    expect(
      proxyModule.isAllowedRendererDetails(top(`latch://${home}/link/api/snapshot`, `latch://${home}/link/`), { packaged: true }),
    ).toBe(false)
    expect(proxyModule.isPreviewFrameUrl(`latch-frame://${home}/preview/office.html`, home)).toBe(true)
    // A script-running HTML preview stays on this Mac's own page.
    expect(proxyModule.isPreviewFrameUrl(`latch-frame://${home}/preview/html-script.html`, home)).toBe(false)
    expect(proxyModule.isPreviewFrameUrl('latch-frame://preview/office.html', home)).toBe(false)
    expect(proxyModule.isPreviewFrameUrl(`latch-frame://${home}/preview/office.html`)).toBe(false)
    expect(proxyModule.isAppFrameUrl(`latch-frame://${home}/app/runtime.html`, home)).toBe(true)
    expect(proxyModule.isAppFrameUrl('latch-frame://app/runtime.html', home)).toBe(false)
  })

  it('points frames only at bootstraps of the window’s own computer, and at another computer’s only from this Mac’s page', () => {
    const own = `h-${HOST_B}`
    const elsewhere = `h-${HOST_A}`
    const page = (home: string) => ({ url: `latch://${home}/link/`, parent: null })
    const allowed = (url: string, home: string, initiator: unknown = page(home), frame: unknown = { url: 'about:blank' }) =>
      proxyModule.allowsFrameNavigation({ url, frame, initiator }, home)
    const bootstraps = (home: string) => [`latch-frame://${home}/app/runtime.html#nonce=x`, `latch-frame://${home}/preview/office.html`]
    for (const url of bootstraps(own)) {
      expect(allowed(url, own), url).toBe(true)
      expect(allowed(url, 'app'), url).toBe(true)
      // Not from a frame inside this Mac's page, nor for another computer's window.
      expect(allowed(url, 'app', { url: 'latch://app/link/', parent: {} }), url).toBe(false)
      expect(allowed(url, 'app', { url: 'latch-frame://preview/html.html', parent: {} }), url).toBe(false)
      expect(allowed(url, 'app', null), url).toBe(false)
    }
    for (const url of [...bootstraps(elsewhere), 'latch-frame://app/runtime.html', 'latch-frame://preview/html.html']) {
      expect(allowed(url, own), url).toBe(false)
      expect(proxyModule.isAllowedRendererDetails({ url, resourceType: 'subFrame' }, { packaged: true, home: own }), url).toBe(false)
    }
    expect(allowed('latch-frame://app/runtime.html', 'app')).toBe(true)
    expect(allowed('latch-frame://preview/html.html', 'app')).toBe(true)
    for (const url of [
      `latch-frame://${own}/preview/html-script.html`,
      `latch://${own}/link/`,
      'latch://app/link/',
      'https://example.test/',
    ])
      expect(allowed(url, 'app'), url).toBe(false)
    // A plugin page frame stays where it is, whichever computer it belongs to.
    for (const frame of ['latch-frame://app/runtime.html#nonce=x', `latch-frame://${own}/app/runtime.html#nonce=x`])
      for (const url of [frame, 'latch-frame://preview/html-script.html', `latch-frame://${own}/preview/office.html`])
        expect(allowed(url, 'app', page('app'), { url: frame }), `${frame} → ${url}`).toBe(false)
  })
})

/** `latch-test.localhost` is 127.0.0.1 for the test certificates. */
function localhostLookup(
  _hostname: string,
  options: LookupOptions,
  callback: (error: Error | null, address: string | LookupAddress[], family?: number) => void,
) {
  if (options.all) callback(null, [{ address: '127.0.0.1', family: 4 }])
  else callback(null, '127.0.0.1', 4)
}

describe('another computer’s Host over HTTPS', () => {
  let a: TestHost
  let b: TestHost
  const original = remote.tlsOptions
  // Both test certificates name latch-test.localhost, so each origin trusts its own Host's alone.
  const trustBoth = (origin: string) => ({ ca: [origin === a.host.tlsOrigin ? a.tlsCa! : b.tlsCa!], lookup: localhostLookup })
  beforeAll(async () => {
    a = await startTestHost({ tls: true })
    b = await startTestHost({ tls: true })
    remote.tlsOptions = trustBoth
    return async () => {
      remote.tlsOptions = original
      await Promise.all([a.close(), b.close()])
    }
  })

  /** What each Host received: the headers main sent, by origin. */
  function recorder() {
    const sent: Array<{ origin: string; path: string; headers: Record<string, string> }> = []
    const request: Send = (origin, init) => {
      sent.push({ origin, path: init.path, headers: { ...init.headers } })
      return remote.httpsRequest(origin, init)
    }
    return { sent, request }
  }

  it.each([
    ['presence-busy', 'presence-busy'],
    ['service-maintenance', 'add-failed'],
  ])('reports a local enrollment failure for %s', async (remoteCode, expectedCode) => {
    const link = remote.parseComputerLink((await a.invite()).url)!
    const request: Send = (origin, init) => {
      if (init.path !== '/link/api/enrollments') return remote.httpsRequest(origin, init)
      const body = JSON.stringify({ error: remoteCode, message: 'Maintenance window' })
      const response = Object.assign(Readable.from([Buffer.from(body)]), {
        statusCode: 503,
        headers: { 'content-type': 'application/json' },
      })
      return Promise.resolve({ request: { destroy() {} }, response })
    }
    await expect(remote.enrollRemote({ link, name: 'Test computer', request })).rejects.toMatchObject({
      code: expectedCode,
      message: '无法添加这台电脑，请重试。',
    })
  })

  async function addComputer(host: TestHost, request: Send) {
    const invitation = await host.invite()
    const link = remote.parseComputerLink(invitation.url)!
    let fingerprint = ''
    const enrolled = await remote.enrollRemote({
      link,
      name: 'studio 上的 Latch',
      request,
      wait: () => new Promise(done => setTimeout(done, 20)),
      onWaiting: state => {
        fingerprint = state.fingerprint
      },
    })
    const store = await credentials.openCredentialStore({
      directory: await directory(),
      hostId: enrolled.hostId,
      safeStorage: fakeSafeStorage(),
    })
    await store.commit({ ...enrolled, binding: { origin: link.origin, certificate: enrolled.certificate! } })
    return { enrolled, store, fingerprint, origin: link.origin }
  }

  const snapshotDevice = async (proxy: RemoteProxy, hostId: string) => {
    const response = await proxy.handle(new Request(`latch://h-${hostId}/link/api/snapshot`))
    expect(response.status).toBe(200)
    return ((await response.json()) as { device: { id: string } }).device.id
  }

  it('adds a computer with a fresh key, and picks each Host’s credential by the request’s origin alone', async () => {
    const { sent, request } = recorder()
    const first = await addComputer(a, request)
    const second = await addComputer(b, request)
    expect(first.enrolled.hostId).toBe(a.host.hostId)
    expect(second.enrolled.hostId).toBe(b.host.hostId)
    expect(first.fingerprint).toMatch(/^[A-Z2-7]{4}( [A-Z2-7]{4}){4}$/)
    // Never one key for two Hosts.
    expect(first.fingerprint).not.toBe(second.fingerprint)
    expect(first.enrolled.key).not.toBe(second.enrolled.key)
    // The invitation and the credential never travel as a cookie to the other Host.
    expect(sent.filter(item => item.headers.cookie !== undefined)).toEqual([])

    const proxyA = remote.createRemoteProxy({ hostId: a.host.hostId, origin: first.origin, store: first.store, request })
    const proxyB = remote.createRemoteProxy({ hostId: b.host.hostId, origin: second.origin, store: second.store, request })
    // Interleaved and concurrent: each answer belongs to the Host the origin names.
    const ids = await Promise.all([
      snapshotDevice(proxyA, a.host.hostId),
      snapshotDevice(proxyB, b.host.hostId),
      snapshotDevice(proxyA, a.host.hostId),
      snapshotDevice(proxyB, b.host.hostId),
    ])
    expect(ids).toEqual([first.enrolled.deviceId, second.enrolled.deviceId, first.enrolled.deviceId, second.enrolled.deviceId])
    for (const item of sent.filter(entry => entry.headers.cookie)) {
      const own = item.origin === first.origin ? a.host.hostId : b.host.hostId
      expect(item.headers.cookie.startsWith(`__Host-latch_${own.slice(0, 8)}=`)).toBe(true)
      const store = item.origin === first.origin ? first.store : second.store
      expect(item.headers.cookie).toBe(`__Host-latch_${own.slice(0, 8)}=${store.current()!.credential}`)
    }
    // A handler only answers its own origin.
    expect((await proxyA.handle(new Request(`latch://h-${b.host.hostId}/link/api/snapshot`))).status).toBe(404)
    expect((await proxyA.handle(new Request('latch://app/link/api/snapshot'))).status).toBe(404)

    // The page's own cookies and credentials never reach the Host; main's credential does, and no Set-Cookie comes back.
    const forged = await proxyB.handle(
      new Request(`latch://h-${b.host.hostId}/link/api/snapshot`, {
        headers: { cookie: `__Host-latch_${b.host.hostId8}=${first.store.current()!.credential}`, authorization: 'Latch-Device nope' },
      }),
    )
    expect(((await forged.json()) as { device: { id: string } }).device.id).toBe(second.enrolled.deviceId)
    const renewedBefore = second.store.current()!.credential
    expect(await proxyB.renew()).toBe(true)
    expect(second.store.current()!.credential).not.toBe(renewedBefore)
    const after = await proxyB.handle(new Request(`latch://h-${b.host.hostId}/link/api/snapshot`))
    expect(after.headers.get('set-cookie')).toBeNull()
    expect(after.status).toBe(200)

    // What only this Mac's own Host does with the app is refused on another computer's origin.
    for (const [method, path] of [
      ['POST', 'enrollments'],
      ['POST', 'credentials/challenge'],
      ['POST', 'pairings'],
      ['POST', 'folder-grants'],
      ['POST', 'host/state'],
      ['POST', 'work/items/item/posts/remote'],
      ['PATCH', 'WORK/items/item/posts/post/%72emote?dispatch=1'],
    ]) {
      const response = await proxyB.handle(new Request(`latch://h-${b.host.hostId}/link/api/${path}`, { method, body: '{}' }))
      expect(response.status, path).toBe(403)
    }
    // Its preview bootstraps come from its own Host and may be framed only by its own page.
    const frame = await proxyB.previewFrame(new Request(`latch-frame://h-${b.host.hostId}/preview/office.html`))
    expect(frame.status).toBe(200)
    expect(frame.headers.get('content-security-policy')).toContain(`frame-ancestors latch://h-${b.host.hostId}`)
    expect((await proxyB.previewFrame(new Request(`latch-frame://h-${b.host.hostId}/preview/html-script.html`))).status).toBe(404)

    const probed = await proxyB.probe()
    expect(probed.state).toBe('online')
    expect(probed.name).toBeTruthy()
  })

  it('streams parts to the selected computer and lets the page bound attachment verification', async () => {
    const { request } = recorder()
    const added = await addComputer(b, request)
    const sent: Init[] = []
    const proxy = remote.createRemoteProxy({
      hostId: b.host.hostId,
      origin: added.origin,
      store: added.store,
      request: (origin, init) => {
        if (!init.path.startsWith('/link/api/attachments/')) return request(origin, init)
        sent.push(init)
        const response = Object.assign(Readable.from([Buffer.from('{}')]), {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
        })
        return Promise.resolve({ request: { destroy() {} }, response })
      },
    })
    cleanups.push(async () => proxy.close())
    const root = `latch://h-${b.host.hostId}/link/api/attachments`
    const id = '0123456789abcdefghij_-'
    const part = new Request(`${root}/uploads/${id}/parts/7`, {
      method: 'PUT',
      headers: { 'content-type': 'application/octet-stream' },
      body: new Uint8Array(1024 * 1024 + 1),
    })
    const controller = new AbortController()
    expect(await (await proxy.handle(part, controller.signal)).json()).toEqual({})
    const upload = sent[0]!
    expect(upload.method).toBe('PUT')
    expect(upload.bodyStream).toBe(part.body)
    expect(upload.body).toBeUndefined()
    expect(upload.bodyLimit).toBe(8 * 1024 * 1024)
    expect(upload.timeoutMs).toBe(60_000)
    controller.abort()
    expect(upload.signal?.aborted).toBe(true)
    for (const path of ['uploads', `uploads/${id}/complete`, `${id}/reuse`]) {
      const post = new Request(`${root}/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
      expect(await (await proxy.handle(post)).json()).toEqual({})
      const forwarded = sent.at(-1)!
      expect(forwarded.body?.toString()).toBe('{}')
      expect(forwarded.bodyStream).toBeUndefined()
      expect(forwarded.signal).toBe(post.signal)
      expect(forwarded.timeoutMs).toBe(path === 'uploads' ? 30_000 : undefined)
    }
    for (const [method, path, timeout] of [
      ['GET', `${id}/content`, undefined],
      ['HEAD', `${id}/content`, undefined],
      ['GET', `${id}/content?variant=thumb&max=360`, 30_000],
      ['GET', `${id}x/content`, 30_000],
      ['POST', `${id}/content`, 30_000],
    ] as const) {
      const read = new Request(`${root}/${path}`, { method })
      const response = await proxy.handle(read)
      expect(response.status).toBe(200)
      await response.arrayBuffer()
      const forwarded = sent.at(-1)!
      expect(forwarded.signal).toBe(read.signal)
      expect(forwarded.timeoutMs, `${method} ${path}`).toBe(timeout)
    }
  })

  it('keeps a computer online when one answer is late on a standing connection, and calls it offline when it cannot be reached', async () => {
    const { request: real } = recorder()
    const added = await addComputer(b, real)
    const statuses: string[] = []
    let failure: Record<string, unknown> | undefined
    const request: Send = (origin, init) => {
      if (failure && init.path === '/link/api/snapshot') return Promise.reject(Object.assign(new Error('Latch 服务响应超时'), failure))
      return remote.httpsRequest(origin, init)
    }
    const proxy = remote.createRemoteProxy({
      hostId: b.host.hostId,
      origin: added.origin,
      store: added.store,
      request,
      onStatus: event => statuses.push(event.kind),
    })
    const read = () => proxy.handle(new Request(`latch://h-${b.host.hostId}/link/api/snapshot`))
    expect((await read()).status).toBe(200)
    statuses.length = 0

    // The connection stood and the answer did not come in time: this request fails, the computer is not called gone.
    failure = { code: 'ETIMEDOUT', answering: true }
    const late = await read()
    expect(late.status).toBe(504)
    expect(((await late.json()) as { error: string }).error).toBe('host-timeout')
    expect(statuses).not.toContain('offline')

    // No connection at all within the limit: that is a computer that cannot be reached.
    failure = { code: 'ETIMEDOUT' }
    const gone = await read()
    expect(((await gone.json()) as { error: string }).error).toBe('host-unavailable')
    expect(statuses).toContain('offline')
  })

  it('sends no credential to a different Host at the address and calls it wrong-host', async () => {
    const { sent, request } = recorder()
    const added = await addComputer(b, request)
    const statuses: string[] = []
    // The record says Host A, but the address answers as Host B.
    const store = await credentials.openCredentialStore({
      directory: await directory(),
      hostId: a.host.hostId,
      safeStorage: fakeSafeStorage(),
    })
    await store.commit({ ...added.enrolled, binding: { origin: added.origin, certificate: added.enrolled.certificate! } })
    const proxy = remote.createRemoteProxy({
      hostId: a.host.hostId,
      origin: added.origin,
      store,
      request,
      onStatus: event => statuses.push(event.kind),
    })
    sent.length = 0
    const response = await proxy.handle(new Request(`latch://h-${a.host.hostId}/link/api/snapshot`))
    expect(response.status).toBe(502)
    expect(((await response.json()) as { error: string }).error).toBe('wrong-host')
    expect(statuses).toContain('wrong-host')
    expect(sent.map(item => item.path)).toEqual(['/link/api/health'])
    expect(sent.every(item => item.headers.cookie === undefined)).toBe(true)
    expect((await proxy.probe()).state).toBe('wrong-host')
    expect(await proxy.revokeSelf()).toBe(false)
    expect(sent.every(item => item.headers.cookie === undefined)).toBe(true)
  })

  it('calls an untrusted certificate cert-error and sends nothing over it', async () => {
    const { request } = recorder()
    const added = await addComputer(b, request)
    remote.tlsOptions = () => ({ ca: [a.tlsCa!], lookup: localhostLookup })
    try {
      const proxy = remote.createRemoteProxy({ hostId: b.host.hostId, origin: added.origin, store: added.store })
      expect((await proxy.probe()).state).toBe('cert-error')
      const response = await proxy.handle(new Request(`latch://h-${b.host.hostId}/link/api/snapshot`))
      expect(((await response.json()) as { error: string }).error).toBe('cert-error')
    } finally {
      remote.tlsOptions = trustBoth
    }
  })

  it('turns revoked when that Host removes this device, and forgets the credential', async () => {
    const { request } = recorder()
    const added = await addComputer(b, request)
    const statuses: string[] = []
    const proxy = remote.createRemoteProxy({
      hostId: b.host.hostId,
      origin: added.origin,
      store: added.store,
      request,
      onStatus: event => statuses.push(event.kind),
    })
    expect((await proxy.probe()).state).toBe('online')
    const revoked = await b.raw('unix', `api/devices/${added.enrolled.deviceId}`, { method: 'DELETE' })
    expect(revoked.status).toBe(200)
    const response = await proxy.handle(new Request(`latch://h-${b.host.hostId}/link/api/snapshot`))
    expect(response.status).toBe(401)
    expect(statuses).toContain('revoked')
    expect(added.store.current()).toBeUndefined()
    await expect(lstat(added.store.file)).rejects.toThrow()
    expect((await proxy.probe()).state).toBe('revoked')
    // The page then shows what to do instead of an enrollment it cannot finish.
    const page = await proxy.handle(new Request(`latch://h-${b.host.hostId}/link/`))
    expect(await page.text()).toContain('设置 › 电脑')
  })

  it('returns 499 on caller abort without marking a healthy remote Host offline', async () => {
    const { request: realRequest } = recorder()
    const added = await addComputer(b, realRequest)
    const statuses: string[] = []
    let holdSnapshot = false
    let holdAbort!: () => void
    let abortObserved = false
    const customRequest = (origin: string, opts: Init & { signal?: AbortSignal }) => {
      if (holdSnapshot && opts.path.includes('/snapshot')) {
        return new Promise<Exchange>((_resolve, reject) => {
          holdAbort = () => reject(new Error('aborted'))
          opts.signal?.addEventListener(
            'abort',
            () => {
              abortObserved = true
              reject(Object.assign(new Error('aborted'), { code: 'ABORT_ERR' }))
            },
            { once: true },
          )
        })
      }
      return realRequest(origin, opts)
    }
    const proxy = remote.createRemoteProxy({
      hostId: b.host.hostId,
      origin: added.origin,
      store: added.store,
      request: customRequest as never,
      onStatus: event => statuses.push(event.kind),
    })
    expect((await proxy.probe()).state).toBe('online')
    statuses.length = 0
    holdSnapshot = true
    const abort = new AbortController()
    const pending = proxy.handle(new Request(`latch://h-${b.host.hostId}/link/api/snapshot`, { signal: abort.signal }))
    await vi.waitFor(() => expect(holdAbort).toBeTypeOf('function'))
    abort.abort()
    const response = await pending
    expect(response.status).toBe(499)
    expect(abortObserved).toBe(true)
    expect(statuses).not.toContain('offline')
  })

  it('adds and removes through the registry: record, credential and partition go, and that Host revokes this device', async () => {
    const userData = await directory()
    const forgotten: string[] = []
    const changes: number[] = []
    const registry = computers.createComputers({
      directory: userData,
      localHostId: a.host.hostId,
      local: () => ({ name: 'studio', state: 'online' }),
      openStore: (hostId: string) =>
        credentials.openCredentialStore({ directory: join(userData, 'latch-devices'), hostId, safeStorage: fakeSafeStorage() }),
      makeProxy: (input: { hostId: string; origin: string; store: Store; onStatus: (event: { kind: string }) => void }) =>
        remote.createRemoteProxy(input),
      enroll: (link: { origin: string; code: string }, hooks: Record<string, never>) =>
        remote.enrollRemote({ link, name: 'studio 上的 Latch', wait: () => new Promise(done => setTimeout(done, 20)), ...hooks }),
      parseLink: (text: string) => remote.parseComputerLink(text),
      forgetPartition: (hostId: string) => {
        forgotten.push(hostId)
      },
      onChange: () => changes.push(1),
    })
    cleanups.push(async () => {
      registry.stop()
      await registry.settled()
    })
    await registry.start()
    expect(registry.view().computers).toEqual([{ hostId: a.host.hostId, name: 'studio', local: true, state: 'online' }])

    // This Mac's own Host is never added as another computer.
    const own = await registry.add((await a.invite()).url)
    expect(own).toMatchObject({ ok: false, error: 'computer-self' })
    expect(await registry.add('not a link')).toMatchObject({ ok: false, error: 'invalid-link' })

    const added = await registry.add((await b.invite()).url)
    expect(added).toEqual({ ok: true, hostId: b.host.hostId })
    await registry.settled()
    const saved = JSON.parse(await readFile(join(userData, 'computers.json'), 'utf8')) as { computers: Array<Record<string, unknown>> }
    expect(saved.computers).toHaveLength(1)
    expect(saved.computers[0]).toMatchObject({ hostId: b.host.hostId, kind: 'https', origin: b.host.tlsOrigin })
    expect(JSON.stringify(saved)).not.toContain('ldc1.')
    const view = registry.view({ full: true })
    expect(view.computers[1]).toMatchObject({ hostId: b.host.hostId, local: false, state: 'online', origin: b.host.tlsOrigin })
    // Another computer's page gets no address.
    expect(registry.view().computers[1]).not.toHaveProperty('origin')
    expect(await registry.add((await b.invite()).url)).toMatchObject({ ok: false, error: 'computer-added' })
    const credentialFile = join(userData, 'latch-devices', `${b.host.hostId}.json`)
    expect((await stat(credentialFile)).mode & 0o777).toBe(0o600)

    const activeHere = async () =>
      ((await (await b.raw('unix', 'api/devices')).json()) as { devices: Array<{ id: string; status: string; name: string }> }).devices
        .filter(device => device.status === 'active')
        .map(device => device.id)
    const before = await activeHere()
    const removed = await registry.remove(b.host.hostId)
    expect(removed).toEqual({ ok: true, revokedThere: true })
    await registry.settled()
    expect(forgotten).toEqual([b.host.hostId])
    await expect(lstat(credentialFile)).rejects.toThrow()
    expect(JSON.parse(await readFile(join(userData, 'computers.json'), 'utf8'))).toEqual({ version: 1, computers: [] })
    const after = await activeHere()
    expect(after).toHaveLength(before.length - 1)
    expect(before.filter(id => !after.includes(id))).toHaveLength(1)
    expect(changes.length).toBeGreaterThan(0)
  })

  it('adds a computer over SSH the way it adds a copied link: the link only passes through main', async () => {
    const userData = await directory()
    const logs: string[] = []
    const registry = computers.createComputers({
      directory: userData,
      localHostId: a.host.hostId,
      local: () => ({ name: 'studio', state: 'online' }),
      openStore: (hostId: string) =>
        credentials.openCredentialStore({ directory: join(userData, 'latch-devices'), hostId, safeStorage: fakeSafeStorage() }),
      makeProxy: (input: { hostId: string; origin: string; store: Store; onStatus: (event: { kind: string }) => void }) =>
        remote.createRemoteProxy(input),
      enroll: (link: { origin: string; code: string }, hooks: Record<string, never>) =>
        remote.enrollRemote({ link, name: 'studio 上的 Latch', wait: () => new Promise(done => setTimeout(done, 20)), ...hooks }),
      parseLink: (text: string) => remote.parseComputerLink(text),
      log: (line: string) => logs.push(line),
    })
    cleanups.push(async () => {
      registry.stop()
      await registry.settled()
    })
    await registry.start()
    // A fake ssh that prints what B's `latch device invite --code-file` would have written.
    const invitation = await b.invite()
    const bin = await directory()
    await writeFile(join(bin, 'link'), invitation.url, { mode: 0o600 })
    await writeFile(join(bin, 'ssh'), `#!/bin/sh\ncat "${join(bin, 'link')}"\n`, { mode: 0o700 })
    const views: unknown[] = []
    const added = await registry.add(undefined, {
      alias: 'build-mini',
      read: signal => {
        views.push(registry.view({ full: true }).adding)
        return ssh.fetchInvitation({ alias: 'build-mini', signal, sshPath: join(bin, 'ssh') })
      },
    })
    expect(added).toEqual({ ok: true, hostId: b.host.hostId })
    expect(views).toEqual([{ stage: 'ssh', alias: 'build-mini' }])
    expect(registry.view({ full: true }).computers[1]).toMatchObject({ hostId: b.host.hostId, state: 'online', origin: b.host.tlsOrigin })
    // The same refusals as a copied link: B again, and this Mac itself.
    await writeFile(join(bin, 'link'), (await b.invite()).url)
    const again = await registry.add(undefined, {
      alias: 'build-mini',
      read: signal => ssh.fetchInvitation({ alias: 'build-mini', signal, sshPath: join(bin, 'ssh') }),
    })
    expect(again).toMatchObject({ ok: false, error: 'computer-added' })
    const own = (await a.invite()).url
    await writeFile(join(bin, 'link'), own)
    expect(
      await registry.add(undefined, {
        alias: 'studio',
        read: signal => ssh.fetchInvitation({ alias: 'studio', signal, sshPath: join(bin, 'ssh') }),
      }),
    ).toMatchObject({ ok: false, error: 'computer-self' })
    const saved = await readFile(join(userData, 'computers.json'), 'utf8')
    for (const code of [invitation.code, remote.parseComputerLink(own)!.code]) {
      expect(saved).not.toContain(code)
      expect(logs.join('\n')).not.toContain(code)
    }
    await registry.remove(b.host.hostId)
  })
})

describe('names, opening windows and a list that cannot be saved', () => {
  it('cuts a long name by code points, so the record stays valid and the list is still written', async () => {
    const long = `${'a'.repeat(79)}😀more`
    const name = remote.computerNameOf(long)!
    expect([...name]).toHaveLength(80)
    expect(name.endsWith('😀')).toBe(true)
    expect(computers.parseComputer(record(HOST_A, { name }))).toBeDefined()
    const dir = await directory()
    expect(await computers.writeComputers(dir, [record(HOST_A, { name })])).toBe(0)
    expect((await computers.readComputers(dir)).computers[0]?.name).toBe(name)
  })

  it('opens one window per computer however many opens race, and brings an open one forward', async () => {
    const windows = new Map<string, object>()
    let created = 0
    let focused = 0
    let release!: () => void
    const gate = new Promise<void>(done => (release = done))
    const open = computers.createWindowOpener({
      existing: hostId => windows.get(hostId),
      focus: () => {
        focused += 1
      },
      async create(hostId) {
        created += 1
        await gate
        const window = { hostId }
        windows.set(hostId, window)
        return window
      },
    })
    const racing = Array.from({ length: 5 }, () => open(HOST_A))
    release()
    const opened = await Promise.all(racing)
    expect(created).toBe(1)
    expect(new Set(opened).size).toBe(1)
    await open(HOST_A)
    expect(created).toBe(1)
    expect(focused).toBe(1)
  })

  it('keeps the list read-only when a computer’s credentials cannot be opened: nothing written over, nothing removed', async () => {
    const userData = await directory()
    await computers.writeComputers(userData, [record(HOST_B)])
    const before = await readFile(join(userData, 'computers.json'), 'utf8')
    const registry = computers.createComputers({
      directory: userData,
      localHostId: HOST_A,
      local: () => ({ state: 'online' }),
      openStore: () => Promise.reject(new Error('keychain locked')),
      makeProxy: () => {
        throw new Error('not reached')
      },
      enroll: () => Promise.reject(new Error('not reached')),
      parseLink: (text: string) => remote.parseComputerLink(text),
    })
    await registry.start()
    expect(registry.view({ full: true })).toMatchObject({ problem: 'credentials' })
    expect(registry.known(HOST_B)).toBe(true)
    expect(await registry.add(`https://mini.example.ts.net/link/#pair=lpi1-${'A'.repeat(26)}`)).toMatchObject({
      ok: false,
      error: 'computers-read-only',
    })
    expect(await registry.remove(HOST_B)).toMatchObject({ ok: false, error: 'computers-read-only' })
    await registry.settled()
    expect(await readFile(join(userData, 'computers.json'), 'utf8')).toBe(before)
    registry.stop()
  })

  it('says the list is whole only when every saved computer was read, so only then is one missing from it gone', async () => {
    const cases = [
      { saved: undefined, whole: true },
      { saved: [record(HOST_B)], whole: true },
      { saved: '{"version":1,"computers":[{', whole: false },
      { saved: [record(HOST_B)], whole: false, locked: true },
    ]
    for (const { saved, whole, locked } of cases) {
      const userData = await directory()
      if (typeof saved === 'string') await writeFile(join(userData, 'computers.json'), saved)
      else if (saved) await computers.writeComputers(userData, saved)
      const registry = computers.createComputers({
        directory: userData,
        localHostId: HOST_A,
        local: () => ({ state: 'online' }),
        openStore: async (hostId: string) => {
          if (locked) throw new Error('keychain locked')
          return { hostId, current: () => undefined, binding: () => undefined, commit: async () => {}, clear: async () => {} }
        },
        makeProxy: () => ({ probe: async () => ({ state: 'offline' }), revokeSelf: async () => true }),
        enroll: () => Promise.reject(new Error('not reached')),
        parseLink: () => undefined,
      })
      expect(registry.view({ full: true })).not.toHaveProperty('complete')
      await registry.start()
      expect(registry.view({ full: true }).complete).toBe(whole || undefined)
      expect(registry.view()).not.toHaveProperty('complete')
      // The page storage of a computer that could not be read is not taken for a removed one's.
      expect(registry.known('d'.repeat(52))).toBe(typeof saved === 'string')
      registry.stop()
      await registry.settled()
    }
  })

  it('adds and removes computers only once the saved list is read, so nothing saved is written over', async () => {
    const userData = await directory()
    const HOST_D = 'd'.repeat(52)
    await computers.writeComputers(userData, [record(HOST_B)])
    let unlock!: () => void
    const keychain = new Promise<void>(done => (unlock = done))
    const store = (hostId: string) => ({
      hostId,
      current: () => ({ deviceId: 'device', credential: 'ldc1.test' }),
      binding: () => undefined,
      commit: async () => {},
      clear: async () => {},
    })
    const registry = computers.createComputers({
      directory: userData,
      localHostId: HOST_A,
      local: () => ({ state: 'online' }),
      // The saved computer's credential opens slowly, as a keychain may at the first start.
      openStore: async (hostId: string) => {
        if (hostId === HOST_B) await keychain
        return store(hostId)
      },
      makeProxy: () => ({ probe: async () => ({ state: 'offline' }), revokeSelf: async () => true }),
      enroll: async () => ({ hostId: HOST_D, key: {}, deviceId: 'device', credential: 'ldc1.test' }),
      parseLink: (text: string) => remote.parseComputerLink(text),
    })
    cleanups.push(async () => {
      registry.stop()
      await registry.settled()
    })
    // The window is open and a person adds a computer before the list has been read.
    const adding = registry.add(`https://mini.example.ts.net/link/#pair=lpi1-${'A'.repeat(26)}`)
    // What main answers from the list (list, open, switch) waits for the same read: until then only this Mac is known.
    const listed = registry.whenListed().then(() => registry.view().computers.map(item => item.hostId))
    expect(registry.isListed()).toBe(false)
    expect(registry.view().computers.map(item => item.hostId)).toEqual([HOST_A])
    const starting = registry.start()
    unlock()
    await starting
    expect(registry.isListed()).toBe(true)
    expect(await listed).toEqual(expect.arrayContaining([HOST_A, HOST_B]))
    expect(await adding).toEqual({ ok: true, hostId: HOST_D })
    await registry.settled()
    const saved = JSON.parse(await readFile(join(userData, 'computers.json'), 'utf8')) as { computers: Array<{ hostId: string }> }
    expect(saved.computers.map(item => item.hostId).sort()).toEqual([HOST_B, HOST_D])

    const later = computers.createComputers({
      directory: userData,
      localHostId: HOST_A,
      local: () => ({ state: 'online' }),
      openStore: async (hostId: string) => store(hostId),
      makeProxy: () => ({ probe: async () => ({ state: 'offline' }), revokeSelf: async () => true }),
      enroll: () => Promise.reject(new Error('not reached')),
      parseLink: () => undefined,
    })
    cleanups.push(async () => {
      later.stop()
      await later.settled()
    })
    const removing = later.remove(HOST_B)
    await later.start()
    expect(await removing).toMatchObject({ ok: true })
    await later.settled()
    const left = JSON.parse(await readFile(join(userData, 'computers.json'), 'utf8')) as { computers: Array<{ hostId: string }> }
    expect(left.computers.map(item => item.hostId)).toEqual([HOST_D])
  })
})

async function freePort(): Promise<number> {
  const server = createNetServer()
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  const { port } = server.address() as AddressInfo
  await new Promise<void>(done => server.close(() => done()))
  return port
}

describe('a computer bound to its certificate', () => {
  it('writes nothing to another server, refuses an impostor and a relay, and trusts a renewal its Host proves', async () => {
    const root = await directory()
    const first = await makeTestTls(join(root, 'first'))
    const second = await makeTestTls(join(root, 'second'))
    const stranger = await makeTestTls(join(root, 'stranger'))
    const port = await freePort()
    const listener = (tls: { certPath: string; keyPath: string; hostname: string }, at = port) => ({
      host: '127.0.0.1',
      port: at,
      certPath: tls.certPath,
      keyPath: tls.keyPath,
      publicOrigin: `https://${tls.hostname}:${at}`,
      allowLocalPeers: true,
    })
    const dataDir = join(root, 'data')
    const workspaceRoot = join(root, 'workspace')
    await mkdir(workspaceRoot, { recursive: true })
    const original = remote.tlsOptions
    const trust = (ca: string) => {
      remote.tlsOptions = () => ({ ca: [ca], lookup: localhostLookup })
    }
    let host: TestHost | undefined = await startTestHost({ tls: listener(first), dataDir, workspaceRoot })
    const servers: Array<{ close(done: () => void): void; closeAllConnections?(): void }> = []
    const stop = (server: (typeof servers)[number]) =>
      new Promise<void>(done => {
        server.closeAllConnections?.()
        server.close(() => done())
      })
    cleanups.push(async () => {
      remote.tlsOptions = original
      for (const server of servers) await stop(server).catch(() => {})
      await host?.close()
    })
    trust(first.ca)
    const invitation = await host.invite()
    const link = remote.parseComputerLink(invitation.url)!
    const enrolled = await remote.enrollRemote({ link, name: 'studio 上的 Latch', wait: () => new Promise(done => setTimeout(done, 20)) })
    expect(enrolled.certificate).toMatch(/^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/u)
    const store = await credentials.openCredentialStore({
      directory: await directory(),
      hostId: enrolled.hostId,
      safeStorage: fakeSafeStorage(),
    })
    await store.commit({ ...enrolled, binding: { origin: link.origin, certificate: enrolled.certificate! } })
    const statuses: string[] = []
    const proxy = remote.createRemoteProxy({
      hostId: enrolled.hostId,
      origin: link.origin,
      store,
      onStatus: event => statuses.push(event.kind),
    })
    expect((await proxy.probe()).state).toBe('online')
    // The snapshot's connection, checked against the pin, is kept for the next read of this computer.
    await vi.waitFor(() => expect(proxy.state().sockets).toMatchObject({ idle: 1, busy: 0 }))

    // Within the minute the hostId check is trusted, another server takes the address (a DNS or port swap) with a
    // certificate this Mac also trusts: the handshake ends before the request, so the credential never reaches it.
    await host.close()
    host = undefined
    const received: Buffer[] = []
    const raw = createTlsServer({ cert: await readFile(stranger.certPath), key: await readFile(stranger.keyPath) }, socket => {
      socket.on('data', chunk => {
        received.push(chunk)
        socket.destroy()
      })
      socket.on('error', () => {})
    })
    await new Promise<void>(done => raw.listen(port, '127.0.0.1', done))
    trust(stranger.ca)
    const response = await proxy.handle(new Request(`latch://h-${enrolled.hostId}/link/api/snapshot`))
    expect(response.status).toBe(502)
    const sent = Buffer.concat(received).toString('latin1')
    expect(sent).not.toContain('__Host-latch_')
    expect(sent).not.toContain(store.current()!.credential)
    await stop(raw)

    // An impostor with a certificate this Mac trusts answers with the public hostId: 证书变了, and its proof fails.
    const impostor = createHttpsServer({ cert: await readFile(stranger.certPath), key: await readFile(stranger.keyPath) }, (req, res) => {
      res.setHeader('content-type', 'application/json')
      if (req.url === '/link/api/health') res.end(JSON.stringify({ ok: true, hostId: enrolled.hostId }))
      else if (req.url === '/link/api/host-proof') {
        // A key of its own: it signs, but its key does not hash to the hostId it claims.
        const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
        let body = ''
        req.on('data', chunk => (body += String(chunk)))
        req.on('end', () => {
          const { nonce } = JSON.parse(body) as { nonce: string }
          const text = `latch-cert-proof-v1\n${enrolled.hostId}\n${nonce}\n${req.socket && (req.socket as TLSSocket).getCertificate() ? ((req.socket as TLSSocket).getCertificate() as { fingerprint256: string }).fingerprint256 : ''}`
          res.end(
            JSON.stringify({
              publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
              signature: sign('sha256', Buffer.from(text), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url'),
            }),
          )
        })
        return
      } else res.writeHead(404).end('{}')
    })
    servers.push(impostor)
    await new Promise<void>(done => impostor.listen(port, '127.0.0.1', done))
    expect((await proxy.probe()).state).toBe('cert-changed')
    expect(await proxy.acceptCertificate()).toMatchObject({ ok: false, reason: 'refused' })
    expect((store.binding() as { certificate?: string } | undefined)?.certificate).toBe(enrolled.certificate)
    await stop(impostor)

    // An impostor that answers the proof with 404 does not downgrade it: refused as outdated, nothing pinned.
    const silent = createHttpsServer({ cert: await readFile(stranger.certPath), key: await readFile(stranger.keyPath) }, (req, res) => {
      res.setHeader('content-type', 'application/json')
      if (req.url === '/link/api/health') res.end(JSON.stringify({ ok: true, hostId: enrolled.hostId }))
      else res.writeHead(404).end(JSON.stringify({ error: 'not-found' }))
    })
    servers.push(silent)
    await new Promise<void>(done => silent.listen(port, '127.0.0.1', done))
    expect((await proxy.probe()).state).toBe('cert-changed')
    expect(await proxy.acceptCertificate()).toMatchObject({ ok: false, reason: 'outdated' })
    expect((store.binding() as { certificate?: string } | undefined)?.certificate).toBe(enrolled.certificate)
    await stop(silent)

    // A relay with a trusted certificate of its own in front of the real Host: the Host proves the certificate it serves
    // itself, so the answer does not match the one the relay shows.
    const realPort = await freePort()
    host = await startTestHost({ tls: listener(first, realPort), dataDir, workspaceRoot })
    const relay = createHttpsServer({ cert: await readFile(stranger.certPath), key: await readFile(stranger.keyPath) }, (req, res) => {
      const upstream = httpsRequest(
        {
          host: '127.0.0.1',
          port: realPort,
          servername: 'latch-test.localhost',
          ca: first.ca,
          method: req.method,
          path: req.url,
          headers: { ...req.headers, host: `latch-test.localhost:${realPort}` },
        },
        answer => {
          res.writeHead(answer.statusCode ?? 502, answer.headers)
          answer.pipe(res)
        },
      )
      upstream.on('error', () => res.writeHead(502).end())
      req.pipe(upstream)
    })
    servers.push(relay)
    await new Promise<void>(done => relay.listen(port, '127.0.0.1', done))
    expect((await proxy.probe()).state).toBe('cert-changed')
    expect(await proxy.acceptCertificate()).toMatchObject({ ok: false, reason: 'refused' })
    expect((store.binding() as { certificate?: string } | undefined)?.certificate).toBe(enrolled.certificate)
    await stop(relay)
    await host.close()
    host = undefined

    // The same Host comes back with a renewed certificate: 证书变了, no credential, until it proves the new one.
    host = await startTestHost({ tls: listener(second), dataDir, workspaceRoot })
    expect(host.host.hostId).toBe(enrolled.hostId)
    trust(second.ca)
    expect((await proxy.probe()).state).toBe('cert-changed')
    expect(statuses).toContain('cert-changed')
    const refused = await proxy.handle(new Request(`latch://h-${enrolled.hostId}/link/api/snapshot`))
    expect(((await refused.json()) as { error: string }).error).toBe('cert-changed')
    expect(await proxy.acceptCertificate()).toEqual({ ok: true })
    expect(store.binding()).toEqual({ origin: link.origin, certificate: expect.not.stringMatching(enrolled.certificate!) as unknown })
    expect((await proxy.probe()).state).toBe('online')
    // Accepting is spent: nothing more to accept.
    expect(await proxy.acceptCertificate()).toMatchObject({ ok: false, reason: 'nothing' })
    // A removed computer keeps no connection.
    proxy.close()
    expect(proxy.state().sockets).toMatchObject({ active: 0, idle: 0 })
  })

  it('never trusts a certificate on first sight, and takes the address from the encrypted record, not computers.json', async () => {
    const userData = await directory()
    const store = await credentials.openCredentialStore({
      directory: join(userData, 'latch-devices'),
      hostId: HOST_B,
      safeStorage: fakeSafeStorage(),
    })
    const key = (require('../src/credentials.cjs') as { generateDeviceKey(): unknown }).generateDeviceKey()
    const deviceId = `dev_${'A'.repeat(22)}`
    const credential = `ldc1.${deviceId}.${'c'.repeat(43)}`
    const pin = Array.from({ length: 32 }, () => 'AB').join(':')
    await store.commit({ key, deviceId, credential, binding: { origin: 'https://mini.example.ts.net', certificate: pin } })
    // Another process of this user rewrites the list to send the credential elsewhere.
    await computers.writeComputers(userData, [record(HOST_B, { origin: 'https://attacker.example' })])
    const made: Array<{ origin: string }> = []
    const registry = computers.createComputers({
      directory: userData,
      localHostId: HOST_A,
      local: () => ({ state: 'online' }),
      openStore: (hostId: string) =>
        credentials.openCredentialStore({ directory: join(userData, 'latch-devices'), hostId, safeStorage: fakeSafeStorage() }),
      makeProxy: (input: { origin: string }) => {
        made.push(input)
        return { probe: async () => ({ state: 'offline' }), startRenewalTimer: () => () => {} }
      },
      enroll: () => Promise.reject(new Error('not reached')),
      parseLink: (text: string) => remote.parseComputerLink(text),
    })
    await registry.start()
    expect(made.map(item => item.origin)).toEqual(['https://mini.example.ts.net'])
    await registry.settled()
    expect((await computers.readComputers(userData)).computers[0]?.origin).toBe('https://mini.example.ts.net')
    registry.stop()

    // A ciphertext changed on disk is not read as another address: the binding is checked against the device key.
    const file = JSON.parse(await readFile(store.file, 'utf8')) as Record<string, string>
    const forged = fakeSafeStorage().encryptString(JSON.stringify({ origin: 'https://attacker.example', certificate: pin, mac: 'x' }))
    await writeFile(store.file, JSON.stringify({ ...file, binding: forged.toString('base64') }), { mode: 0o600 })
    const reread = await credentials.openCredentialStore({
      directory: join(userData, 'latch-devices'),
      hostId: HOST_B,
      safeStorage: fakeSafeStorage(),
    })
    expect(reread.binding()).toBeUndefined()

    // Without a pin the proxy sends nothing: the computer is 证书变了 until its Host proves a certificate.
    const sent: Array<Record<string, string>> = []
    const proxy = remote.createRemoteProxy({
      hostId: HOST_B,
      origin: 'https://mini.example.ts.net',
      store: reread,
      request: async (_origin, init) => {
        sent.push({ ...init.headers })
        const body = JSON.stringify({ ok: true, hostId: HOST_B })
        const response = Object.assign(Readable.from([Buffer.from(body)]), {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
        })
        return { request: { destroy() {} }, response, certificate: pin } as unknown as Exchange
      },
    })
    expect((await proxy.probe()).state).toBe('cert-changed')
    expect(sent.every(headers => headers.cookie === undefined)).toBe(true)
  })

  it('connects to an IPv6 address without the brackets of its URL', async () => {
    const root = await directory()
    const tls = await makeTestTls(join(root, 'tls'))
    let connected = 0
    const server = createTlsServer({ cert: await readFile(tls.certPath), key: await readFile(tls.keyPath) }, socket => socket.destroy())
    server.on('connection', () => {
      connected += 1
    })
    await new Promise<void>(done => server.listen(0, '::1', done))
    cleanups.push(() => new Promise<void>(done => server.close(() => done())))
    const { port } = server.address() as AddressInfo
    const original = remote.tlsOptions
    remote.tlsOptions = () => ({ ca: [tls.ca] })
    cleanups.push(async () => {
      remote.tlsOptions = original
    })
    // The test certificate names latch-test.localhost, not ::1: the address is reached and the name check refuses it.
    const failure = await remote
      .httpsRequest(`https://[::1]:${port}`, { path: '/link/api/health', timeoutMs: 5_000 })
      .catch((error: unknown) => error)
    expect(connected).toBe(1)
    expect(String((failure as { code?: string }).code)).toMatch(/CERT|ALTNAME|IP/u)
  })
})

describe('a stalled handshake', () => {
  it('ends at once when the request times out, not at the handshake limit', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let accept!: () => void
    let close!: () => void
    const connected = new Promise<void>(resolve => (accept = resolve))
    const closed = new Promise<void>(resolve => (close = resolve))
    const sockets = new Set<import('node:net').Socket>()
    const server = createNetServer(socket => {
      sockets.add(socket)
      // Accepts the connection and reads the TLS hello but never answers it.
      socket.resume()
      socket.on('close', close)
      socket.on('error', () => {})
      accept()
    })
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
    cleanups.push(
      () =>
        new Promise<void>(done => {
          for (const socket of sockets) socket.destroy()
          server.close(() => done())
        }),
    )
    const { port } = server.address() as AddressInfo
    const request = remote
      .httpsRequest(`https://127.0.0.1:${port}`, { path: '/link/api/health', timeoutMs: 300 })
      .catch((error: unknown) => error)
    await connected
    await vi.advanceTimersByTimeAsync(300)
    const failure = await request
    expect((failure as { code?: string }).code).toBe('ETIMEDOUT')
    // No further timer advances: request expiry itself must close the live TLS connection.
    await closed
  })
})

describe('kept connections to another computer', () => {
  interface Pool {
    retire(): void
    drop(): void
    close(): void
    sockets(): { active: number; idle: number; busy: number }
  }
  type PooledInit = Init & { pin?: string; pool?: Pool; signal?: AbortSignal }
  const pooled = remote as unknown as {
    createConnectionPool(options?: { maxSockets?: number; idleMs?: number }): Pool
    httpsRequest(origin: string, init: PooledInit): Promise<Exchange & { certificate?: string }>
  }
  const read = async (exchange: Exchange) => {
    const response = exchange.response as unknown as Readable
    const chunks: Buffer[] = []
    for await (const chunk of response) chunks.push(chunk as Buffer)
    return Buffer.concat(chunks).toString('utf8')
  }

  /** An HTTPS server for the test certificate that counts its TLS connections and what each request asked. */
  async function server(handle?: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void) {
    const root = await directory()
    const tls = await makeTestTls(join(root, 'tls'))
    const seen: Array<{ method: string; url: string; connection: number }> = []
    let connections = 0
    const numbers = new WeakMap<object, number>()
    const https = createHttpsServer({ cert: await readFile(tls.certPath), key: await readFile(tls.keyPath) }, (req, res) => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', connection: numbers.get(req.socket) ?? 0 })
      if (handle) handle(req, res)
      else res.end('ok')
    })
    https.on('secureConnection', socket => {
      connections += 1
      numbers.set(socket, connections)
    })
    await new Promise<void>(done => https.listen(0, '127.0.0.1', done))
    const { port } = https.address() as AddressInfo
    const original = remote.tlsOptions
    remote.tlsOptions = () => ({ ca: [tls.ca], lookup: localhostLookup })
    cleanups.push(async () => {
      remote.tlsOptions = original
      https.closeAllConnections()
      await new Promise<void>(done => https.close(() => done()))
    })
    const origin = `https://${tls.hostname}:${port}`
    const pin = (await pooled.httpsRequest(origin, { path: '/pin' }).then(async answer => (await read(answer), answer.certificate)))!
    seen.length = 0
    return { origin, pin, seen, connections: () => connections, numbers }
  }

  it('reuses one checked connection for a computer’s pinned reads, and never one of another computer', async () => {
    const test = await server()
    const pool = pooled.createConnectionPool()
    const before = test.connections()
    for (const path of ['/a', '/b', '/c']) {
      const answer = await pooled.httpsRequest(test.origin, { path, pin: test.pin, pool })
      expect(answer.certificate).toBe(test.pin)
      expect(await read(answer)).toBe('ok')
      await new Promise(done => setImmediate(done))
    }
    expect(test.connections() - before).toBe(1)
    expect(pool.sockets()).toMatchObject({ idle: 1, busy: 0 })
    // Another computer's pool shares nothing, even at the same address.
    const other = pooled.createConnectionPool()
    await read(await pooled.httpsRequest(test.origin, { path: '/d', pin: test.pin, pool: other }))
    expect(test.connections() - before).toBe(2)
    // JSON writes reuse the warm pool, while event streams and streamed request bodies take a connection of their own.
    await read(await pooled.httpsRequest(test.origin, { method: 'POST', path: '/f', pin: test.pin, pool, body: Buffer.from('{}') }))
    expect(test.connections() - before).toBe(2)
    expect(test.seen.find(item => item.url === '/f')?.connection).toBe(test.seen.find(item => item.url === '/a')?.connection)
    await read(await pooled.httpsRequest(test.origin, { path: '/e', pin: test.pin, pool, headers: { accept: 'text/event-stream' } }))
    await read(
      await pooled.httpsRequest(test.origin, {
        method: 'POST',
        path: '/g',
        pin: test.pin,
        pool,
        bodyLimit: 1024,
        bodyStream: Readable.toWeb(Readable.from([Buffer.from('{}')])) as ReadableStream<Uint8Array>,
      }),
    )
    expect(test.connections() - before).toBe(4)
    expect(new Set(test.seen.map(item => item.connection)).size).toBe(4)
    pool.close()
    other.close()
  })

  it('checks the pin on every new connection before writing, and drops kept ones on retire, drop and close', async () => {
    const test = await server()
    const pool = pooled.createConnectionPool()
    await read(await pooled.httpsRequest(test.origin, { path: '/a', pin: test.pin, pool }))
    await new Promise(done => setImmediate(done))
    expect(pool.sockets().idle).toBe(1)
    // Another pin is never served by a connection that showed this one, and its own connection ends before a request.
    const wrong = Array.from({ length: 32 }, () => 'AB').join(':')
    const failure = await pooled.httpsRequest(test.origin, { path: '/secret', pin: wrong, pool }).catch((error: unknown) => error)
    expect((failure as { code?: string }).code).toBe('ERR_LATCH_CERTIFICATE_CHANGED')
    expect(test.seen.map(item => item.url)).toEqual(['/a'])
    pool.retire()
    expect(pool.sockets()).toMatchObject({ idle: 0, active: 0 })
    const before = test.connections()
    await read(await pooled.httpsRequest(test.origin, { path: '/b', pin: test.pin, pool }))
    expect(test.connections() - before).toBe(1)
    await new Promise(done => setImmediate(done))
    pool.drop()
    await read(await pooled.httpsRequest(test.origin, { path: '/c', pin: test.pin, pool }))
    expect(test.connections() - before).toBe(2)
    pool.close()
    await read(await pooled.httpsRequest(test.origin, { path: '/d', pin: test.pin, pool }))
    await read(await pooled.httpsRequest(test.origin, { path: '/e', pin: test.pin, pool }))
    expect(test.connections() - before).toBe(4)
    expect(pool.sockets()).toEqual({ active: 0, idle: 0, busy: 0 })
  })

  it('lets a retired connection finish the response under way before it closes', async () => {
    let release!: () => void
    const held = new Promise<void>(resolve => (release = resolve))
    const test = await server((req, res) => {
      if (req.url !== '/slow') return void res.end('ok')
      res.writeHead(200)
      res.flushHeaders()
      void held.then(() => res.end('late'))
    })
    const pool = pooled.createConnectionPool()
    const slow = await pooled.httpsRequest(test.origin, { path: '/slow', pin: test.pin, pool })
    pool.retire()
    release()
    expect(await read(slow)).toBe('late')
    await new Promise(done => setImmediate(done))
    expect(pool.sockets()).toMatchObject({ idle: 0, active: 0 })
  })

  it('sends a request beyond the limit over a connection of its own rather than waiting, and keeps at most the limit', async () => {
    let release!: () => void
    const held = new Promise<void>(resolve => (release = resolve))
    const test = await server((req, res) => (req.url === '/pin' ? res.end('ok') : void held.then(() => res.end('ok'))))
    const pool = pooled.createConnectionPool({ maxSockets: 2 })
    const answers = Promise.all(['/1', '/2', '/3'].map(path => pooled.httpsRequest(test.origin, { path, pin: test.pin, pool })))
    // All three reach the Host while the first two hold the pool's connections.
    await vi.waitFor(() => expect(test.seen).toHaveLength(3))
    expect(pool.sockets().busy).toBe(2)
    release()
    for (const answer of await answers) expect(await read(answer)).toBe('ok')
    await vi.waitFor(() => expect(pool.sockets()).toMatchObject({ busy: 0, idle: 2 }))
    pool.close()
  })

  it('sends a read once more over a new connection when the Host closed the kept one as it was picked, but never replays a write', async () => {
    const served = new WeakSet<object>()
    const test = await server((req, res) => {
      if (served.has(req.socket)) {
        req.socket.destroy()
        return
      }
      served.add(req.socket)
      res.end('ok')
    })
    const pool = pooled.createConnectionPool()
    await read(await pooled.httpsRequest(test.origin, { path: '/a', pin: test.pin, pool }))
    await new Promise(done => setImmediate(done))
    const before = test.connections()
    expect(await read(await pooled.httpsRequest(test.origin, { path: '/b', pin: test.pin, pool }))).toBe('ok')
    expect(test.connections() - before).toBe(1)
    expect(test.seen.filter(item => item.url === '/b')).toHaveLength(2)
    // Put a fresh served connection back in the pool, then verify a POST write is never replayed when it resets.
    expect(await read(await pooled.httpsRequest(test.origin, { path: '/c', pin: test.pin, pool }))).toBe('ok')
    await new Promise(done => setImmediate(done))
    await expect(
      pooled.httpsRequest(test.origin, { method: 'POST', path: '/write', pin: test.pin, pool, body: Buffer.from('{}') }),
    ).rejects.toThrow()
    expect(test.seen.filter(item => item.url === '/write').length).toBeLessThanOrEqual(1)
    pool.close()
  })
})

describe('another computer’s Host over an SSH tunnel without HTTPS', () => {
  /** A local Unix domain socket forwarding to `127.0.0.1:remotePort`, just like `ssh -L <sock>:127.0.0.1:<port>`. */
  async function unixForwarder(remotePort: number): Promise<SshTunnel> {
    const { connect } = await import('node:net')
    const socketPath = join(await directory(), 't.sock')
    const server = createNetServer(client => {
      const upstream = connect({ host: '127.0.0.1', port: remotePort })
      client.pipe(upstream)
      upstream.pipe(client)
      client.on('error', () => upstream.destroy())
      upstream.on('error', () => client.destroy())
    })
    await new Promise<void>(done => server.listen(socketPath, done))
    const stop = () =>
      new Promise<void>(done => {
        server.close(() => done())
      })
    cleanups.push(stop)
    return {
      connect: async () => socketPath,
      close: () => {
        void stop()
      },
    }
  }

  it('pairs in one step without HTTPS or a remote confirmation, grants dataScope all, and keeps remote device isolation', async () => {
    const linux = await startTestHost()
    cleanups.push(() => linux.close())
    expect(linux.host.tlsOrigin).toBeUndefined()
    const key = credentials.generateDeviceKey()
    const pairedRes = await linux.raw('unix', 'api/pairings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        target: 'ssh',
        publicKey: key.publicKey,
        scopes: ['view', 'run', 'approve:standard', 'approve:elevated'],
      }),
    })
    expect(pairedRes.status).toBe(201)
    const paired = (await pairedRes.json()) as {
      invitation: { url: string; code: string }
      sshTunnelInvitation?: { url: string; code: string }
    }
    expect(paired.sshTunnelInvitation).toBeUndefined()
    const link = remote.parseSshTunnelLink(paired.invitation.url)!
    expect(link).toMatchObject({ hostId: linux.host.hostId, origin: linux.host.loopbackOrigin })

    const tunnel = await unixForwarder(link.port)
    const request = remote.createSshRequest(tunnel)
    let waited = false
    const enrolled = await remote.enrollRemote({
      link,
      name: 'studio 上的 Latch',
      key,
      transport: 'ssh',
      request,
      onWaiting: () => {
        waited = true
      },
    })
    expect(waited).toBe(false)
    expect(enrolled.hostId).toBe(linux.host.hostId)

    const safeStorage = fakeSafeStorage()
    const storeDir = await directory()
    const store = await credentials.openCredentialStore({
      directory: storeDir,
      hostId: enrolled.hostId,
      safeStorage,
    })
    await store.commit({
      ...enrolled,
      binding: { kind: 'ssh', sshTarget: 'ubuntu@10.0.0.12:2222', origin: link.origin },
    })
    const reopened = await credentials.openCredentialStore({
      directory: storeDir,
      hostId: enrolled.hostId,
      safeStorage,
    })
    expect(reopened.binding()).toEqual({
      kind: 'ssh',
      sshTarget: 'ubuntu@10.0.0.12:2222',
      origin: link.origin,
    })

    const proxy = remote.createRemoteProxy({
      hostId: linux.host.hostId,
      origin: link.origin,
      kind: 'ssh',
      store: reopened,
      request,
    })
    cleanups.push(async () => proxy.close())
    const snapRes = await proxy.handle(new Request(`latch://h-${linux.host.hostId}/link/api/snapshot`))
    expect(snapRes.status).toBe(200)
    const snap = (await snapRes.json()) as { device: { id: string; dataScope: string; scopes: string[] } }
    expect(snap.device).toMatchObject({
      id: enrolled.deviceId,
      dataScope: 'all',
      scopes: ['view', 'run', 'approve:standard', 'approve:elevated'],
    })
    expect((await proxy.probe()).state).toBe('online')
    expect(await proxy.renew()).toBe(true)

    // Tunneling to loopback-tcp never grants host.sock privileges.
    for (const [method, path] of [
      ['POST', 'pairings'],
      ['POST', 'folder-grants'],
      ['POST', 'host/state'],
      ['GET', 'presence/pending'],
      ['POST', 'presence/decide'],
    ]) {
      const response = await proxy.handle(
        new Request(`latch://h-${linux.host.hostId}/link/api/${path}`, {
          method,
          ...(method === 'POST' ? { headers: { 'content-type': 'application/json' }, body: '{}' } : {}),
        }),
      )
      expect([403, 404]).toContain(response.status)
    }

    // Without an encrypted SSH binding in the credential store, passing `kind: 'ssh'` (e.g. from a tampered computers.json)
    // fails closed and never sends the credential over unpinned HTTP.
    const unboundStore = await credentials.openCredentialStore({
      directory: await directory(),
      hostId: enrolled.hostId,
      safeStorage,
    })
    await unboundStore.commit({ key: enrolled.key, deviceId: enrolled.deviceId, credential: enrolled.credential })
    let leakedCookie = false
    const unpinnedProxy = remote.createRemoteProxy({
      hostId: linux.host.hostId,
      origin: link.origin,
      kind: 'ssh',
      store: unboundStore,
      request: (origin, init) => {
        if (init.headers?.cookie) leakedCookie = true
        return request(origin, init)
      },
    })
    cleanups.push(async () => unpinnedProxy.close())
    expect((await unpinnedProxy.probe()).state).toBe('cert-error')
    expect(leakedCookie).toBe(false)

    expect(await proxy.revokeSelf()).toBe(true)
  })

  it('falls back from unreachable or untrusted HTTPS to the SSH tunnel and invalidates the sibling TLS invitation', async () => {
    const local = await startTestHost()
    const remoteHost = await startTestHost({ tls: true })
    cleanups.push(async () => {
      await Promise.all([local.close(), remoteHost.close()])
    })
    const key = credentials.generateDeviceKey()
    let paired!: {
      invitation: { url: string; code: string }
      sshTunnelInvitation: { url: string; code: string }
    }
    const tunnels = new Map<number, Send>()
    const getTunnelRequest = async (remotePort: number) => {
      let existing = tunnels.get(remotePort)
      if (!existing) {
        const tunnel = await unixForwarder(remotePort)
        existing = remote.createSshRequest({
          connect: signal => tunnel.connect(signal),
          close: () => {},
        })
        tunnels.set(remotePort, existing)
      }
      return existing
    }

    // Pre-open the forwarder for remoteHost's loopback port so synchronous `openTunnel` can return a Send immediately.
    const loopbackPort = Number(new URL(remoteHost.host.loopbackOrigin).port)
    const sshRequest = await getTunnelRequest(loopbackPort)

    const userData = await directory()
    const registry = computers.createComputers({
      directory: userData,
      localHostId: local.host.hostId,
      local: () => ({ name: 'studio', state: 'online' }),
      openStore: (hostId: string) =>
        credentials.openCredentialStore({ directory: join(userData, 'latch-devices'), hostId, safeStorage: fakeSafeStorage() }),
      makeProxy: (input: {
        hostId: string
        origin: string
        kind?: 'https' | 'ssh'
        store: Store
        onStatus: (event: { kind: string }) => void
      }) =>
        remote.createRemoteProxy({
          ...input,
          ...(input.kind === 'ssh' ? { request: sshRequest } : {}),
        }),
      enroll: (
        link: { origin: string; code: string },
        hooks: {
          key?: unknown
          transport?: 'https' | 'ssh'
          request?: Send
          onWaiting?: (state: { fingerprint: string }) => void
        },
      ) =>
        remote.enrollRemote({
          link,
          name: 'studio 上的 Latch',
          ...hooks,
        }),
      parseLink: (text: string) => remote.parseComputerLink(text),
    })
    cleanups.push(async () => {
      registry.stop()
      await registry.settled()
    })
    await registry.start()
    const added = await registry.add(undefined, {
      sshTarget: 'ubuntu@10.0.0.12:2222',
      generateKey: () => key,
      parseTunnelLink: (text: string) => remote.parseSshTunnelLink(text),
      openTunnel: () => sshRequest,
      read: async (_signal: AbortSignal, publicKey?: string) => {
        const pairedRes = await remoteHost.raw('unix', 'api/pairings', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            target: 'ssh',
            publicKey,
            scopes: ['view', 'run', 'approve:standard', 'approve:elevated'],
          }),
        })
        paired = (await pairedRes.json()) as typeof paired
        return { primary: paired.invitation.url, tunnel: paired.sshTunnelInvitation.url }
      },
    } as never)
    expect(added).toEqual({ ok: true, hostId: remoteHost.host.hostId })
    await registry.settled()
    const saved = JSON.parse(await readFile(join(userData, 'computers.json'), 'utf8')) as {
      computers: Array<Record<string, unknown>>
    }
    expect(saved.computers[0]).toMatchObject({
      hostId: remoteHost.host.hostId,
      kind: 'ssh',
      sshTarget: 'ubuntu@10.0.0.12:2222',
      origin: remoteHost.host.loopbackOrigin,
    })
    expect(registry.view({ full: true }).computers[1]).toMatchObject({
      hostId: remoteHost.host.hostId,
      state: 'online',
      sshTarget: 'ubuntu@10.0.0.12:2222',
    })
    expect(registry.view({ full: true }).computers[1]).not.toHaveProperty('origin')
    expect(registry.sshBinding(remoteHost.host.hostId)?.loopbackPort).toBe(loopbackPort)
    const changed = await registry.add(undefined, {
      existingId: remoteHost.host.hostId,
      sshTarget: 'ubuntu@10.0.0.12:2222',
      read: async () => ({ primary: 'ready', port: loopbackPort === 65535 ? 65534 : loopbackPort + 1 }),
    })
    expect(changed).toMatchObject({ ok: false, error: 'ssh-port-changed' })
    expect(registry.sshBinding(remoteHost.host.hostId)?.loopbackPort).toBe(loopbackPort)
    expect(registry.stateOf(remoteHost.host.hostId)).toBe('online')
    // Remote computer windows never learn sshTarget or origin.
    expect(registry.view().computers[1]).not.toHaveProperty('sshTarget')
    expect(registry.view().computers[1]).not.toHaveProperty('origin')

    // Spending the SSH tunnel invitation atomically consumed the sibling HTTPS invitation too.
    const original = remote.tlsOptions
    remote.tlsOptions = () => ({ ca: [remoteHost.tlsCa!], lookup: localhostLookup })
    try {
      await expect(
        remote.enrollRemote({
          link: remote.parseComputerLink(paired.invitation.url)!,
          name: 'replay',
        }),
      ).rejects.toMatchObject({ code: 'invitation-invalid' })
    } finally {
      remote.tlsOptions = original
    }
    await registry.remove(remoteHost.host.hostId)
  })
})

describe('the certificate proof (security vector)', () => {
  it('builds the shared text and accepts only the vector’s signature by the key the hostId names', () => {
    const vector = HOST_PROOF_SIGNING_VECTOR.example
    expect(remote.certificateProofText(vector.hostId, vector.nonce, vector.certificate)).toBe(vector.text)
    const answer = { publicKey: vector.publicKey, signature: vector.signature }
    expect(remote.verifyCertificateProof(answer, vector.hostId, vector.nonce, vector.certificate)).toBe(true)
    // Another certificate, nonce or hostId, or a key that the hostId does not name, is refused.
    const other = vector.certificate.replace(/^00/u, 'FF')
    expect(remote.verifyCertificateProof(answer, vector.hostId, vector.nonce, other)).toBe(false)
    expect(remote.verifyCertificateProof(answer, vector.hostId, `${vector.nonce}x`, vector.certificate)).toBe(false)
    expect(remote.verifyCertificateProof(answer, HOST_A, vector.nonce, vector.certificate)).toBe(false)
    const stranger = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const forged = {
      publicKey: stranger.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
      signature: sign('sha256', Buffer.from(vector.text), { key: stranger.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url'),
    }
    expect(remote.verifyCertificateProof(forged, vector.hostId, vector.nonce, vector.certificate)).toBe(false)
  })
})

describe('what waits on other computers', () => {
  type Answer = { state: string; snapshot?: unknown; name?: string; version?: string }
  const HOST_C = 'c'.repeat(52)
  const snapshotOf = (approvals: number, running = 0) => ({
    hostName: 'build-mini.local',
    version: '0.9.1',
    tasks: [
      ...Array.from({ length: approvals }, (_, index) => ({
        id: `wait-${index}`,
        title: `会话 ${index}`,
        status: 'waiting-approval',
        updatedAt: new Date(1_000 + index).toISOString(),
      })),
      ...Array.from({ length: running }, (_, index) => ({
        id: `run-${index}`,
        title: '跑着',
        status: 'running',
        updatedAt: '2026-11-12T08:00:00Z',
      })),
    ],
    approvals: Array.from({ length: approvals }, (_, index) => ({
      id: `approval-${index}`,
      sessionId: `wait-${index}`,
      toolName: 'write',
      reason: '写入 /secret/path',
      arguments: '{"path":"/secret/path"}',
      requestedAt: new Date(2_000 + index).toISOString(),
    })),
  })

  async function registry(
    answers: Map<string, () => { state: string; snapshot?: unknown; name?: string; version?: string }>,
    focus = { value: true },
  ) {
    const userData = await directory()
    await computers.writeComputers(userData, [record(HOST_B), record(HOST_C, { origin: 'https://other.example.ts.net', name: 'other' })])
    const timers: Array<{ at: number; run: () => void; cleared: boolean; ms: number; hostId?: string }> = []
    const snapshots: Array<[string, unknown]> = []
    let changes = 0
    let time = 1_000_000
    const hooks: { change?: (kind: string) => void } = {}
    const reg = computers.createComputers({
      directory: userData,
      localHostId: HOST_A,
      local: () => ({ state: 'online' }),
      openStore: async (hostId: string) => ({
        hostId,
        current: () => ({ deviceId: 'device', credential: 'ldc1.test' }),
        binding: () => undefined,
        clear: async () => {},
      }),
      makeProxy: ({ hostId }: { hostId: string }) => ({
        probe: async () => answers.get(hostId)!(),
        revokeSelf: async () => true,
      }),
      enroll: () => Promise.reject(new Error('not reached')),
      parseLink: () => undefined,
      focused: () => focus.value,
      onSnapshot: (hostId: string, snapshot: unknown) => snapshots.push([hostId, snapshot]),
      onChange: (kind: string) => {
        changes += 1
        hooks.change?.(kind)
      },
      now: () => time,
      setTimer: (run: () => void, ms: number) => {
        const timer = { at: time + ms, run, cleared: false, ms }
        timers.push(timer)
        return timer
      },
      clearTimer: (timer: { cleared: boolean }) => {
        timer.cleared = true
      },
    })
    cleanups.push(async () => {
      reg.stop()
      // Stopping probes does not finish the last atomic metadata write; keep its directory until it settles.
      await reg.settled()
    })
    return {
      reg,
      snapshots,
      timers,
      changes: () => changes,
      hooks,
      advance: (ms: number) => {
        time += ms
      },
    }
  }

  it('lists the newest 50 titles and kinds of each computer to this Mac’s page alone, and counts only computers that answer', async () => {
    const answers = new Map<string, () => Answer>([
      [HOST_B, () => ({ state: 'online', name: 'build-mini', version: '0.9.1', snapshot: snapshotOf(60, 2) })],
      [HOST_C, () => ({ state: 'online', name: 'other', snapshot: snapshotOf(1) })],
    ])
    const { reg, snapshots } = await registry(answers)
    await reg.start()
    await vi.waitFor(() => expect(reg.waitingTotal()).toBe(61))
    const full = reg.view({ full: true }).computers.find(item => item.hostId === HOST_B)!
    const waiting = full.waiting as Array<Record<string, unknown>>
    expect(waiting).toHaveLength(50)
    expect(full.running).toBe(2)
    expect(waiting[0]).toEqual({
      hostId: HOST_B,
      taskId: 'wait-59',
      title: '会话 59',
      kind: 'approval',
      since: new Date(2_059).toISOString(),
    })
    // Nothing of the request itself crosses: no reason, argument or path.
    expect(JSON.stringify(reg.view({ full: true }))).not.toContain('/secret/path')
    // Another computer's page gets names and states only, never what waits elsewhere.
    for (const item of reg.view().computers) {
      expect(item.waiting).toBeUndefined()
      expect(item.running).toBeUndefined()
    }
    expect(reg.waits(HOST_B, 'wait-59')).toBe(true)
    expect(reg.waits(HOST_B, 'wait-0')).toBe(false)
    expect(reg.waits(HOST_C, 'wait-59')).toBe(false)
    expect(snapshots.map(([hostId]) => hostId).sort()).toEqual([HOST_B, HOST_C].sort())
    expect(reg.nameOf(HOST_B)).toBe('build-mini')

    // B stops answering: what waited stays as 离线前, and the Dock no longer counts it.
    answers.set(HOST_B, () => ({ state: 'offline' }))
    await reg.probe(HOST_B)
    const away = reg.view({ full: true }).computers.find(item => item.hostId === HOST_B)!
    expect(away.state).toBe('offline')
    expect(away.waiting).toHaveLength(50)
    expect(reg.waitingTotal()).toBe(1)

    // B removed this device: nothing it said before stands.
    answers.set(HOST_B, () => ({ state: 'revoked' }))
    await reg.probe(HOST_B)
    expect(reg.view({ full: true }).computers.find(item => item.hostId === HOST_B)!.waiting).toBeUndefined()
  })

  it('keeps each computer’s Code sessions for this Mac’s page alone: ID, title, status, time and project, nothing else', async () => {
    const snapshot = {
      catalog: {
        workspaces: [
          { id: 'web', name: '官网', path: '/secret/path/web' },
          { id: 'default', name: '默认' },
        ],
      },
      tasks: [
        { id: 'a', title: '首页改版', status: 'running', workspaceId: 'web', cwd: '/secret/path/web', updatedAt: '2026-11-12T08:00:03Z' },
        { id: 'b', title: '修登录\u202e', status: 'waiting-approval', updatedAt: '2026-11-12T08:00:02Z', model: { model: 'secret-model' } },
        { id: 'c', title: '归档的', status: 'idle', archived: true, updatedAt: '2026-11-12T08:00:04Z' },
        { id: 'd', title: '我的 Agent', status: 'idle', agent: { customAgentId: 'agt' }, updatedAt: '2026-11-12T08:00:05Z' },
        {
          id: 'lead',
          title: '项目的内部对话',
          workspaceId: 'web',
          status: 'idle',
          updatedAt: '2026-11-12T08:00:07Z',
          projectCoordinatorOf: { projectId: 'web', agentId: 'general', milestone: 1, personalMemoryTainted: true },
        },
        { id: 'has space', title: 'x', status: 'idle', updatedAt: '2026-11-12T08:00:06Z' },
        { id: 'e', title: '失败的', status: 'failed', workspaceId: 'gone', updatedAt: '2026-11-12T08:00:01Z' },
      ],
      approvals: [],
    }
    const answers = new Map<string, () => Answer>([
      [HOST_B, () => ({ state: 'online', name: 'build-mini', snapshot })],
      [HOST_C, () => ({ state: 'online', name: 'other', snapshot: snapshotOf(0) })],
    ])
    const { reg } = await registry(answers)
    await reg.start()
    await vi.waitFor(() => expect(reg.view({ full: true }).computers.find(item => item.hostId === HOST_B)!.sessions).toBeDefined())
    const sessions = reg.view({ full: true }).computers.find(item => item.hostId === HOST_B)!.sessions
    const expected = [
      { taskId: 'a', title: '首页改版', status: 'running', updatedAt: '2026-11-12T08:00:03.000Z', project: { id: 'web', name: '官网' } },
      { taskId: 'b', title: '修登录', status: 'waiting', updatedAt: '2026-11-12T08:00:02.000Z' },
      { taskId: 'e', title: '失败的', status: 'failed', updatedAt: '2026-11-12T08:00:01.000Z' },
    ]
    expect(sessions).toEqual(expected)
    expect(JSON.stringify(reg.view({ full: true }))).not.toContain('/secret/path')
    expect(JSON.stringify(reg.view({ full: true }))).not.toContain('secret-model')
    for (const item of reg.view().computers) expect(item.sessions).toBeUndefined()
    // Each computer's rows are its own; a session is opened on the computer main saw it on, never another.
    expect(reg.waits(HOST_B, 'a')).toBe(true)
    expect(reg.waits(HOST_C, 'a')).toBe(false)
    expect(reg.waits(HOST_B, 'c')).toBe(false)
    expect(reg.waits(HOST_B, 'lead')).toBe(false)
    // A directory cursor cannot turn the coordinator's private topic into an ordinary Code session either.
    answers.set(HOST_B, () => ({
      state: 'online',
      name: 'build-mini',
      snapshot: {
        ...snapshot,
        host: { hostId: HOST_B },
        device: { id: 'device', scopes: ['view'], dataScope: 'all' },
        directory: { version: 1, sessionIds: ['lead', 'b', 'a', 'e'] },
      },
    }))
    await reg.probe(HOST_B)
    const projected = reg.view({ full: true }).computers.find(item => item.hostId === HOST_B)!
    expect(projected.sessions).toEqual([expected[1], expected[0], expected[2]])
    expect(reg.waits(HOST_B, 'lead')).toBe(false)
    expect(JSON.stringify(projected)).not.toContain('项目的内部对话')
    // Away, the rows stay as main last read them; removed, they go.
    answers.set(HOST_B, () => ({ state: 'offline' }))
    await reg.probe(HOST_B)
    expect(reg.view({ full: true }).computers.find(item => item.hostId === HOST_B)!.sessions).toHaveLength(3)
    answers.set(HOST_B, () => ({ state: 'revoked' }))
    await reg.probe(HOST_B)
    expect(reg.view({ full: true }).computers.find(item => item.hostId === HOST_B)!.sessions).toBeUndefined()
    expect(reg.waits(HOST_B, 'a')).toBe(false)
  })

  it('uses Host order for page boundaries and drops old-page targets on a scope change', async () => {
    const make = (ids: string[]) => ({
      host: { hostId: HOST_B },
      device: { id: 'device', dataScope: 'all', scopes: ['view', 'run'] },
      tasks: ids.toReversed().map(id => ({ id, title: id, status: 'idle', updatedAt: '2026-12-01T12:00:00.000Z' })),
      approvals: [],
      directory: { version: 1, sessionIds: ids, hasMore: true },
    })
    const first = make(['one', 'two'])
    let response = first
    const answers = new Map<string, () => Answer>([
      [HOST_B, () => ({ state: 'online', snapshot: response })],
      [HOST_C, () => ({ state: 'offline' })],
    ])
    const { reg } = await registry(answers)
    await reg.start()
    await reg.probe(HOST_B)
    const shown = () => reg.view({ full: true }).computers.find(item => item.hostId === HOST_B)!
    const generation = shown().generation
    expect(shown().sessions).toMatchObject([{ taskId: 'one' }, { taskId: 'two' }])
    response = make(['three', 'four'])
    expect(await reg.olderSessions(HOST_B, 'one')).toBeUndefined()
    expect(await reg.olderSessions(HOST_B, 'two')).toMatchObject({ items: [{ taskId: 'three' }, { taskId: 'four' }] })
    expect(reg.waits(HOST_B, 'four')).toBe(true)
    // Advancing to page 3 MUST keep page 2 sessions openable until authority changes or scope is revoked.
    response = make(['five', 'six'])
    expect(await reg.olderSessions(HOST_B, 'four')).toMatchObject({ items: [{ taskId: 'five' }, { taskId: 'six' }] })
    expect(reg.waits(HOST_B, 'one')).toBe(true)
    expect(reg.waits(HOST_B, 'three')).toBe(true)
    expect(reg.waits(HOST_B, 'four')).toBe(true)
    expect(reg.waits(HOST_B, 'six')).toBe(true)
    expect(reg.waits(HOST_B, 'unverified-arbitrary-id')).toBe(false)
    response = first
    await reg.probe(HOST_B)
    expect(shown().generation).toBe(generation)
    expect(reg.waits(HOST_B, 'four')).toBe(true)
    expect(reg.waits(HOST_B, 'six')).toBe(true)
    // A changed answer is a new object: the proxy parses each one that is not a 304.
    response = { ...first, device: { ...first.device, dataScope: 'work' } }
    await reg.probe(HOST_B)
    expect(shown().generation).not.toBe(generation)
    expect(reg.waits(HOST_B, 'four')).toBe(false)
    expect(reg.waits(HOST_B, 'six')).toBe(false)
  })

  it('gives only the local sidebar the bound Host’s directory, clearing private rows on narrowing and everything on revocation', async () => {
    const agentId = 'agt_11111111-1111-1111-1111-111111111111'
    const snapshot = {
      host: { hostId: HOST_B },
      tasks: [],
      approvals: [],
      device: { id: 'device', scopes: ['view', 'run'], dataScope: 'all' },
      catalog: {
        workspaces: [
          { id: 'empty', name: 'Empty', path: '/private/data' },
          { id: 'default', name: 'Default' },
        ],
      },
      directory: {
        version: 1,
        sessionIds: [],
        agents: [{ id: agentId, name: 'Review', available: true, status: 'running', activeCodeCount: 2, instructions: 'secret' }],
        rooms: [
          { id: 'rm_1111111111111111111111', title: 'Group', updatedAt: '2026-12-01T12:00:00Z', status: 'waiting', preview: 'secret' },
        ],
      },
    }
    const answers = new Map<string, () => Answer>([
      [HOST_B, () => ({ state: 'online', snapshot })],
      [HOST_C, () => ({ state: 'online', snapshot })],
    ])
    const { reg } = await registry(answers)
    await reg.start()
    await Promise.all([reg.probe(HOST_B), reg.probe(HOST_C)])
    const shown = () => reg.view({ full: true }).computers.find(item => item.hostId === HOST_B)!
    expect(shown().projects).toEqual([{ id: 'empty', name: 'Empty' }])
    expect(shown().agents).toEqual([{ id: agentId, name: 'Review', available: true, status: 'running', activeCodeCount: 2 }])
    expect(shown().rooms).toHaveLength(1)
    expect(JSON.stringify(shown())).not.toContain('secret')
    expect(reg.view().computers.every(item => !item.agents && !item.rooms && !item.projects)).toBe(true)
    expect(reg.view({ full: true }).computers.find(item => item.hostId === HOST_C)?.agents).toBeUndefined()
    const narrowed = { ...snapshot, device: { ...snapshot.device, dataScope: 'work' } }
    answers.set(HOST_B, () => ({ state: 'online', snapshot: narrowed }))
    await reg.probe(HOST_B)
    expect(shown().agents).toBeUndefined()
    expect(shown().rooms).toBeUndefined()
    expect(shown().projects).toHaveLength(1)
    answers.set(HOST_B, () => ({ state: 'revoked' }))
    await reg.probe(HOST_B)
    expect(shown().projects).toBeUndefined()
  })

  it('keeps looking at a computer whose snapshot is malformed or whose look fails, and applies its looks in order', async () => {
    let answer: () => Promise<Answer> | Answer = () => ({
      state: 'online',
      snapshot: { tasks: [null, 'x', { id: 'has space' }], approvals: [null] },
    })
    const answers = new Map<string, () => Answer>([
      [HOST_B, () => answer() as Answer],
      [HOST_C, () => ({ state: 'online', snapshot: snapshotOf(0) })],
    ])
    const { reg, timers } = await registry(answers)
    await reg.start()
    const forB = () => timers.filter(timer => !timer.cleared).length
    await vi.waitFor(() => expect(reg.view({ full: true }).computers.find(item => item.hostId === HOST_B)!.state).toBe('online'))
    expect(reg.view({ full: true }).computers.find(item => item.hostId === HOST_B)!.waiting).toEqual([])
    expect(forB()).toBe(2)
    // A look that throws or rejects: the computer is looked at again all the same.
    answer = () => {
      throw new Error('broken')
    }
    await reg.probe(HOST_B)
    expect(reg.view({ full: true }).computers.find(item => item.hostId === HOST_B)!.state).toBe('offline')
    expect(forB()).toBe(2)
    // Two looks at once apply in the order they were asked for: the later snapshot is the one that stands.
    let release: () => void = () => {}
    const gate = new Promise<void>(done => {
      release = done
    })
    const sequence = [
      async () => {
        await gate
        return { state: 'online', snapshot: snapshotOf(1) }
      },
      async () => ({ state: 'online', snapshot: snapshotOf(2) }),
    ]
    answer = () => sequence.shift()!() as unknown as Answer
    const first = reg.probe(HOST_B)
    const second = reg.probe(HOST_B)
    release()
    await Promise.all([first, second])
    expect(reg.view({ full: true }).computers.find(item => item.hostId === HOST_B)!.waiting).toHaveLength(2)
  })

  it('sends another computer’s window nothing while what waits elsewhere comes and goes, as probes move time on', async () => {
    let waiting = 0
    const answers = new Map<string, () => Answer>([
      [HOST_B, () => ({ state: 'online', name: 'build-mini', snapshot: snapshotOf(waiting) })],
      [HOST_C, () => ({ state: 'online', name: 'other', snapshot: snapshotOf(0) })],
    ])
    const { reg, hooks, advance } = await registry(answers)
    // As main.cjs broadcasts: this Mac's page always, other computers' windows never for `attention`.
    const pushes: Array<[unknown, unknown]> = []
    const send = computers.createViewSender((target, view) => pushes.push([target, view]))
    const windowOfC = {}
    const freshC = {}
    await reg.start()
    await vi.waitFor(() => expect(reg.view({ full: true }).computers.every(item => item.local || item.state === 'online')).toBe(true))
    // C's window has read the list (list() records what it answered); a window opened just now has too.
    send.seen(windowOfC, reg.view())
    hooks.change = kind => {
      if (kind === 'attention') return
      send(windowOfC, reg.view())
      send(freshC, reg.view())
    }
    send.seen(freshC, reg.view())
    for (const count of [1, 3, 0, 2, 0]) {
      waiting = count
      advance(15_000)
      await reg.probe(HOST_B)
      await reg.probe(HOST_C)
      expect(reg.waitingTotal()).toBe(count)
    }
    expect(pushes).toEqual([])
    // A change C can see (B goes away) still reaches it, with when B was last seen to the minute.
    answers.set(HOST_B, () => ({ state: 'offline' }))
    advance(15_000)
    await reg.probe(HOST_B)
    expect(pushes).toHaveLength(2)
    const seen = (pushes[0]![1] as { computers: Array<Record<string, unknown>> }).computers.find(item => item.hostId === HOST_B)!
    expect(Date.parse(String(seen.lastSeenAt)) % 60_000).toBe(0)
    expect(reg.view().computers.find(item => item.hostId === HOST_C)!.lastSeenAt).toBeUndefined()
  })

  it('does not read an answer again that the proxy hands back unchanged, and reads a new one', async () => {
    const userData = await directory()
    await computers.writeComputers(userData, [record(HOST_B)])
    let reads = 0
    const answer = (title: string) => {
      const snapshot = { host: { hostId: HOST_B }, hostName: 'build-mini', approvals: [] } as Record<string, unknown>
      Object.defineProperty(snapshot, 'tasks', {
        enumerable: true,
        get() {
          reads += 1
          return [{ id: 't1', title, status: 'waiting-approval', updatedAt: '2026-12-24T01:00:00.000Z' }]
        },
      })
      return snapshot
    }
    let snapshot = answer('第一版')
    const seen: unknown[] = []
    const changes: string[] = []
    const reg = computers.createComputers({
      directory: userData,
      localHostId: HOST_A,
      local: () => ({ state: 'online' }),
      openStore: async (hostId: string) => ({
        hostId,
        current: () => ({ credential: 'c', deviceId: 'dev_1' }),
        binding: () => undefined,
        clear: async () => {},
      }),
      makeProxy: () => ({ probe: async () => ({ state: 'online', name: 'build-mini', snapshot }), revokeSelf: async () => true }),
      enroll: () => Promise.reject(new Error('not reached')),
      parseLink: () => undefined,
      focused: () => true,
      onSnapshot: (_hostId: string, value: unknown) => seen.push(value),
      onChange: (kind: string) => changes.push(kind),
      setTimer: () => ({}),
      clearTimer: () => {},
    })
    cleanups.push(async () => {
      reg.stop()
      await reg.settled()
    })
    await reg.start()
    await vi.waitFor(() => expect(reg.view().computers.find(item => item.hostId === HOST_B)).toMatchObject({ state: 'online' }))
    const firstReads = reads
    expect(firstReads).toBeGreaterThan(0)
    const firstChanges = changes.length

    // The same object again: nothing of it is read, nothing is told to the page, and notifications still hear of the look.
    await reg.probe(HOST_B)
    await reg.probe(HOST_B)
    expect(reads).toBe(firstReads)
    expect(changes.length).toBe(firstChanges)
    expect(seen.length).toBeGreaterThanOrEqual(3)
    expect(seen.at(-1)).toBe(snapshot)

    // A new answer is read, and what changed in it reaches the page.
    snapshot = answer('第二版')
    await reg.probe(HOST_B)
    expect(reads).toBeGreaterThan(firstReads)
    expect(changes.length).toBeGreaterThan(firstChanges)
  })

  it('looks at a silent computer at once on a person’s retry, and asks nothing of one that answers or is not listed', async () => {
    const userData = await directory()
    await computers.writeComputers(userData, [record(HOST_B)])
    let answer = 'offline'
    const probe = vi.fn(async () => ({ state: answer }))
    const reg = computers.createComputers({
      directory: userData,
      localHostId: HOST_A,
      local: () => ({ state: 'online' }),
      openStore: async (hostId: string) => ({
        hostId,
        current: () => ({ credential: 'c', deviceId: 'dev_1' }),
        binding: () => undefined,
        clear: async () => {},
      }),
      makeProxy: () => ({ probe, revokeSelf: async () => true }),
      enroll: () => Promise.reject(new Error('not reached')),
      parseLink: () => undefined,
      focused: () => true,
      onSnapshot: () => {},
      onChange: () => {},
      setTimer: () => ({}),
      clearTimer: () => {},
    })
    cleanups.push(async () => {
      reg.stop()
      await reg.settled()
    })
    await reg.start()
    await vi.waitFor(() => expect(reg.view().computers.find(item => item.hostId === HOST_B)).toMatchObject({ state: 'offline' }))
    const asked = probe.mock.calls.length

    // Still silent: one look, and the answer says so.
    expect(await reg.retry(HOST_B)).toBe('offline')
    expect(probe).toHaveBeenCalledTimes(asked + 1)
    // Back: the same press finds it.
    answer = 'online'
    expect(await reg.retry(HOST_B)).toBe('online')
    expect(probe).toHaveBeenCalledTimes(asked + 2)
    // Answering already: nothing more is asked of it.
    expect(await reg.retry(HOST_B)).toBe('online')
    expect(probe).toHaveBeenCalledTimes(asked + 2)
    expect(await reg.retry(HOST_C)).toBeUndefined()
  })

  it('says on removal that a computer set up with Latch’s SSH key still has that key, and nothing of the kind for others', async () => {
    const userData = await directory()
    // Reached over its HTTPS link and managed over SSH: the key was installed there all the same.
    const managed = record(HOST_B)
    await computers.writeComputers(userData, [managed, record(HOST_C)])
    const reg = computers.createComputers({
      directory: userData,
      localHostId: HOST_A,
      local: () => ({ state: 'online' }),
      openStore: async (hostId: string) => ({
        hostId,
        current: () => ({ credential: 'c', deviceId: 'dev_1' }),
        binding: () => (hostId === HOST_B ? { origin: managed.origin, sshTarget: 'dev@box', managedKey: true } : { sshTarget: 'dev@c' }),
        clear: async () => {},
      }),
      makeProxy: () => ({ probe: async () => ({ state: 'online' }), revokeSelf: async () => true, close: () => {} }),
      enroll: () => Promise.reject(new Error('not reached')),
      parseLink: () => undefined,
      focused: () => true,
      onSnapshot: () => {},
      onChange: () => {},
      setTimer: () => ({}),
      clearTimer: () => {},
    })
    cleanups.push(async () => {
      reg.stop()
      await reg.settled()
    })
    await reg.start()
    expect(await reg.remove(HOST_B)).toEqual({ ok: true, revokedThere: true, keyLeftThere: true })
    expect(await reg.remove(HOST_C)).toEqual({ ok: true, revokedThere: true })
  })

  it('says that this Mac lost a computer’s credential instead of calling it removed over there', async () => {
    const userData = await directory()
    await computers.writeComputers(userData, [record(HOST_B)])
    const probe = vi.fn(async () => ({ state: 'online' }))
    const reg = computers.createComputers({
      directory: userData,
      localHostId: HOST_A,
      local: () => ({ state: 'online' }),
      // As after a restore: the list of computers came back, the credential files (kept out of backups) did not.
      openStore: async (hostId: string) => ({ hostId, current: () => undefined, binding: () => undefined, clear: async () => {} }),
      makeProxy: () => ({ probe, revokeSelf: async () => true }),
      enroll: () => Promise.reject(new Error('not reached')),
      parseLink: () => undefined,
      focused: () => true,
      onSnapshot: () => {},
      onChange: () => {},
      setTimer: () => ({}),
      clearTimer: () => {},
    })
    cleanups.push(async () => {
      reg.stop()
      await reg.settled()
    })
    await reg.start()
    const listed = reg.view({ full: true }).computers.find(item => item.hostId === HOST_B)!
    expect(listed).toMatchObject({ state: 'revoked', reason: 'credential-missing' })
    // Nothing to connect with: coming back to the window asks nothing more of that computer.
    const asked = probe.mock.calls.length
    reg.refocus()
    await new Promise(resolve => setImmediate(resolve))
    expect(probe).toHaveBeenCalledTimes(asked)
    // That computer still lists this device, and without the credential it cannot be told: the person is.
    expect(await reg.remove(HOST_B)).toEqual({ ok: true, revokedThere: false })
  })

  it('looks every 15 seconds in front, every minute behind, sooner again when a window comes forward, and backs off while away', async () => {
    const focus = { value: false }
    const answers = new Map<string, () => Answer>([
      [HOST_B, () => ({ state: 'online', snapshot: snapshotOf(1) })],
      [HOST_C, () => ({ state: 'offline' })],
    ])
    const { reg, timers, advance } = await registry(answers, focus)
    await reg.start()
    await vi.waitFor(() => expect(reg.waitingTotal()).toBe(1))
    const live = () => timers.filter(timer => !timer.cleared)
    // B answers and no window is in front: a minute. C is away: 15 seconds, then longer.
    expect(
      live()
        .map(timer => timer.ms)
        .sort((a, b) => a - b),
    ).toEqual([15_000, 60_000])
    focus.value = true
    advance(1_000)
    reg.refocus()
    expect(
      live()
        .map(timer => timer.ms)
        .sort((a, b) => a - b),
    ).toEqual([15_000, 15_000])
    // A second refocus does not push the next look further away.
    const before = live().map(timer => timer.at)
    advance(1_000)
    reg.refocus()
    expect(live().map(timer => timer.at)).toEqual(before)
    // C keeps not answering: 15 s, 30 s, 60 s … five minutes.
    const delays: number[] = []
    for (let index = 0; index < 8; index++) {
      await reg.probe(HOST_C)
      delays.push(live().at(-1)!.ms)
    }
    expect(delays.slice(0, 3)).toEqual([30_000, 60_000, 120_000])
    expect(delays.at(-1)).toBe(300_000)

    // The person comes back to Latch while C waits out its five minutes: it is asked now, and only once per interval.
    let asked = 0
    answers.set(HOST_C, () => {
      asked += 1
      return { state: 'offline' }
    })
    advance(20_000)
    reg.refocus()
    await vi.waitFor(() => expect(asked).toBe(1))
    // The backoff starts over at 15 seconds instead of staying at five minutes.
    await vi.waitFor(() => expect(live().at(-1)!.ms).toBe(15_000))
    advance(1_000)
    reg.refocus()
    await new Promise(resolve => setImmediate(resolve))
    expect(asked).toBe(1)

    // After a wake the first look is usually too early: two more follow soon, and stop once the computer answers.
    ;(reg as unknown as { resume(): void }).resume()
    await vi.waitFor(() => expect(asked).toBe(2))
    const retries = live().filter(timer => timer.ms === 3_000 || timer.ms === 8_000)
    expect(retries.map(timer => timer.ms)).toEqual([3_000, 8_000, 3_000, 8_000])
    retries[2]!.run()
    await vi.waitFor(() => expect(asked).toBe(3))
    answers.set(HOST_C, () => ({ state: 'online', snapshot: snapshotOf(0) }))
    await reg.probe(HOST_C)
    retries[3]!.run()
    await new Promise(resolve => setImmediate(resolve))
    expect(asked).toBe(3)
  })
})

describe('the computers preload', () => {
  type Shell = {
    remote?: true
    about?: { setAppearance(value: unknown): void }
    computers: {
      list(): Promise<{ computers: Array<Record<string, unknown>>; complete?: true } | undefined>
      subscribe(callback: (view: { computers: Array<Record<string, unknown>>; complete?: true }) => void): () => void
      open(hostId: string, taskId?: string): Promise<unknown>
      subscribeShellNavigate?(callback: (hostId: string, destination?: unknown, draftText?: string) => void): () => void
      subscribeSession?(callback: (id: string) => void): () => void
    }
  }
  async function load(href: string, isMainFrame = true, argv: string[] = []) {
    const listeners = new Map<string, (event: unknown, value: unknown, ...rest: unknown[]) => void>()
    const invoke = vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ ok: true }))
    const send = vi.fn()
    let shell: Shell | undefined
    runInNewContext(await readFile('apps/desktop/src/preload.cjs', 'utf8'), {
      process: { platform: 'darwin', isMainFrame, argv },
      location: { href },
      URL,
      require: () => ({
        contextBridge: {
          exposeInMainWorld: (_name: string, value: Shell) => {
            shell = value
          },
        },
        ipcRenderer: {
          invoke,
          send,
          on: (name: string, listener: (event: unknown, value: unknown) => void) => listeners.set(name, listener),
          removeListener: (name: string) => listeners.delete(name),
        },
        webUtils: { getPathForFile: () => '' },
      }),
    })
    return { shell: shell!, invoke, send, listeners }
  }

  it('tells this Mac’s page alone that the list is whole, and only when main says so', async () => {
    const local = await load('latch://app/link/')
    const remoteWindow = await load(`latch://h-${HOST_B}/link/`)
    const payload = {
      computers: [
        { hostId: HOST_A, name: 'studio', local: true, state: 'online' },
        { hostId: HOST_B, name: 'build-mini', local: false, state: 'online' },
      ],
      complete: true,
    }
    local.invoke.mockResolvedValueOnce(payload)
    expect((await local.shell.computers.list())?.complete).toBe(true)
    local.invoke.mockResolvedValueOnce({ ...payload, complete: 'yes' })
    expect((await local.shell.computers.list())?.complete).toBeUndefined()
    remoteWindow.invoke.mockResolvedValueOnce(payload)
    expect((await remoteWindow.shell.computers.list())?.complete).toBeUndefined()
    expect(remoteWindow.shell.computers.subscribeShellNavigate).toBeUndefined()
  })

  it('takes this Mac’s page to a checked place on a computer, and holds the newest one asked before the page listens', async () => {
    const { shell, listeners } = await load('latch://app/link/')
    const channel = 'latch:computers:shell-navigate'
    const tell = (...message: [unknown, ...unknown[]]) => listeners.get(channel)!({}, ...message)
    const start = { kind: 'new-session' }
    const session = { kind: 'session', taskId: 'wait-1', messageId: 'reply-1' }
    tell(HOST_A, session)
    tell(HOST_B, start, '早期到达的草稿')
    // A refused message does not push out the one that waits.
    tell(HOST_B, { kind: 'session', taskId: '../x' })
    const went = vi.fn()
    const stop = shell.computers.subscribeShellNavigate!(went)
    expect(went.mock.calls).toEqual([[HOST_B, start, '早期到达的草稿']])
    went.mockClear()

    tell(HOST_B)
    tell(HOST_B, { ...session, url: 'file:///private' })
    tell(HOST_B, { ...session, messageId: '../x' })
    // A draft goes only with a new session, as plain text within the limit; without a usable one the place still opens.
    tell(HOST_B, session, '不该带走')
    for (const bad of [undefined, '  ', { text: 'x' }, 'x'.repeat(64_001)]) tell(HOST_B, start, bad)
    tell(HOST_B, start, 'x'.repeat(64_000))
    expect(went.mock.calls).toEqual([
      [HOST_B, undefined],
      [HOST_B, session],
      [HOST_B, { kind: 'session', taskId: 'wait-1' }],
      [HOST_B, session],
      ...Array.from({ length: 4 }, () => [HOST_B, start]),
      [HOST_B, start, 'x'.repeat(64_000)],
    ])
    went.mockClear()
    tell('not a host', start)
    for (const bad of [null, '/link/', { kind: 'url' }]) tell(HOST_B, bad)
    expect(went).not.toHaveBeenCalled()
    // The menu bar opens 「需要你」 on this Mac's page, with nothing chosen in it.
    tell(HOST_A, { kind: 'inbox', key: '["x","session","y"]' })
    expect(went.mock.calls).toEqual([[HOST_A, { kind: 'inbox' }]])
    went.mockClear()
    stop()
    expect(listeners.has(channel)).toBe(false)
  })

  it('forwards only a checked About palette from a local or remote top-level page', async () => {
    const appearance = 'dark #2f2f2f #f0f0f0 #adadad #a0a0a0'
    for (const origin of ['app', `h-${HOST_B}`]) {
      const href = `latch://${origin}/link/`
      const { shell, send } = await load(href)
      for (const bad of [null, { appearance }, `${appearance}\n`, `${appearance};`, appearance.replace('#a0a0a0', 'red')])
        shell.about!.setAppearance(bad)
      expect(send).not.toHaveBeenCalled()
      shell.about!.setAppearance(appearance)
      expect(send).toHaveBeenCalledExactlyOnceWith('latch:about:appearance', appearance)
      expect((await load(href, false)).shell.about).toBeUndefined()
    }
    expect((await load('https://app/link/')).shell.about).toBeUndefined()
  })
  const item = { hostId: HOST_B, taskId: 'wait-1', title: '添加币种筛选', kind: 'approval', since: '2026-11-12T08:00:00.000Z' }
  const view = {
    computers: [
      { hostId: HOST_A, name: 'studio', local: true, state: 'online' },
      { hostId: HOST_B, name: 'build-mini', local: false, state: 'online', waiting: [item], running: 2 },
    ],
  }

  it('gives this Mac’s page what waits elsewhere, checked field by field, and opens a session only from it', async () => {
    const { shell, invoke } = await load('latch://app/link/')
    invoke.mockResolvedValueOnce(view)
    expect((await shell.computers.list())!.computers[1]).toMatchObject({ waiting: [item], running: 2 })
    for (const bad of [
      { ...item, hostId: HOST_A },
      { ...item, kind: 'message' },
      { ...item, title: 'a\u0000b' },
      { ...item, title: 'x'.repeat(81) },
      { ...item, taskId: '../x' },
      { ...item, body: undefined, since: 'yesterday' },
    ]) {
      invoke.mockResolvedValueOnce({ computers: [view.computers[0], { ...view.computers[1], waiting: [bad] }] })
      expect((await shell.computers.list())!.computers[1]!.waiting, JSON.stringify(bad)).toBeUndefined()
    }
    // One malformed item or count drops what waits on that computer alone; the list stays.
    for (const bad of [{ waiting: [{ ...item, taskId: 'has space' }] }, { running: 1e12 }, { waiting: 'x' }]) {
      invoke.mockResolvedValueOnce({ computers: [view.computers[0], { ...view.computers[1], ...bad }] })
      const listed = await shell.computers.list()
      expect(listed!.computers, JSON.stringify(bad)).toHaveLength(2)
      expect(listed!.computers[1]).toEqual({ hostId: HOST_B, name: 'build-mini', local: false, state: 'online' })
    }
    invoke.mockResolvedValueOnce({ computers: [{ ...view.computers[0], waiting: [item] }] })
    expect((await shell.computers.list())!.computers[0]!.waiting).toBeUndefined()
    await shell.computers.open(HOST_B, 'wait-1')
    expect(invoke).toHaveBeenLastCalledWith('latch:computers:open', HOST_B, 'wait-1')
    await shell.computers.open(HOST_B, '../x')
    expect(invoke).toHaveBeenLastCalledWith('latch:computers:open', HOST_B)
    expect(shell.computers.subscribeSession).toBeUndefined()
  })

  it('gives this Mac’s page each computer’s sessions checked field by field, and another computer’s page none', async () => {
    const session = {
      taskId: 'a',
      title: '首页改版',
      status: 'running',
      mark: 'codex',
      updatedAt: '2026-11-12T08:00:00.000Z',
      project: { id: 'web', name: '官网' },
    }
    const withSessions = { computers: [view.computers[0], { ...view.computers[1], sessions: [session] }] }
    const local = await load('latch://app/link/')
    local.invoke.mockResolvedValueOnce(withSessions)
    expect((await local.shell.computers.list())!.computers[1]!.sessions).toEqual([session])
    // An icon name it cannot draw is left out; the session stays.
    const { mark: _mark, ...unmarked } = session
    local.invoke.mockResolvedValueOnce({
      computers: [view.computers[0], { ...view.computers[1], sessions: [{ ...session, mark: 'javascript:x' }] }],
    })
    expect((await local.shell.computers.list())!.computers[1]!.sessions).toEqual([unmarked])
    for (const bad of [
      { ...session, status: 'thinking' },
      { ...session, title: 'a\u0000b' },
      { ...session, taskId: '../x' },
      { ...session, project: { id: 'a/b', name: 'x' } },
      { ...session, project: { id: 'web', name: '' } },
      { ...session, updatedAt: 'soon' },
    ]) {
      local.invoke.mockResolvedValueOnce({ computers: [view.computers[0], { ...view.computers[1], sessions: [bad] }] })
      const listed = await local.shell.computers.list()
      expect(listed!.computers[1]!.sessions, JSON.stringify(bad)).toBeUndefined()
      expect(listed!.computers[1]!.waiting).toEqual([item])
    }
    local.invoke.mockResolvedValueOnce({ computers: [{ ...view.computers[0], sessions: [session] }] })
    expect((await local.shell.computers.list())!.computers[0]!.sessions).toBeUndefined()
    const remote = await load(`latch://h-${HOST_B}/link/`)
    remote.invoke.mockResolvedValueOnce(withSessions)
    expect((await remote.shell.computers.list())!.computers.every(computer => computer.sessions === undefined)).toBe(true)
  })

  it('starts a new session on a computer from any window, carries optional plain-text drafts, and holds a start asked before the page listens', async () => {
    const { shell, invoke, listeners } = await load(`latch://h-${HOST_B}/link/`)
    const computers = shell.computers as Shell['computers'] & {
      start(hostId: string, draftText?: string): Promise<unknown>
      subscribeStart(callback: (agentId?: string, draftText?: string) => void): () => void
    }
    await computers.start(HOST_A)
    expect(invoke).toHaveBeenLastCalledWith('latch:computers:start', HOST_A)
    await computers.start(HOST_A, '带走的纯文字草稿')
    expect(invoke).toHaveBeenLastCalledWith('latch:computers:start', HOST_A, '带走的纯文字草稿')
    invoke.mockClear()
    await computers.start(HOST_A, '   ')
    expect(invoke).toHaveBeenLastCalledWith('latch:computers:start', HOST_A)
    invoke.mockClear()
    await computers.start('not a host')
    expect(invoke).not.toHaveBeenCalled()
    await computers.start(HOST_A, { bad: true } as unknown as string)
    expect(invoke).not.toHaveBeenCalled()
    listeners.get('latch:computers:start-here')!({}, undefined, '早期到达的草稿')
    const started = vi.fn()
    const stop = computers.subscribeStart(started)
    expect(started).toHaveBeenCalledTimes(1)
    expect(started).toHaveBeenLastCalledWith(undefined, '早期到达的草稿')
    listeners.get('latch:computers:start-here')!({}, undefined)
    expect(started).toHaveBeenCalledTimes(2)
    expect(started).toHaveBeenLastCalledWith()
    stop()
    expect(listeners.has('latch:computers:start-here')).toBe(false)
  })

  it('keeps the native picker and cross-computer navigation local, and forwards only the selected target', async () => {
    const target = 'agt_00000000-0000-4000-8000-000000000001'
    const local = await load('latch://app/link/')
    const api = local.shell.computers as Shell['computers'] & {
      pickWorkAgent(id: string): Promise<unknown>
      openWorkAgent(hostId: string, agentId: string, owner: string): Promise<unknown>
    }
    local.invoke.mockResolvedValueOnce({ ok: true, hostId: HOST_B, agentId: target, name: 'private name', secret: 'private' })
    expect(await api.pickWorkAgent(HOST_B)).toEqual({ ok: true, hostId: HOST_B, agentId: target })
    await api.openWorkAgent(HOST_B, target, target)
    expect(local.invoke).toHaveBeenLastCalledWith('latch:computers:work-agent', HOST_B, target, target)
    local.invoke.mockClear()
    await api.openWorkAgent(HOST_B, 'general', target)
    expect(local.invoke).not.toHaveBeenCalled()
    const remote = await load(`latch://h-${HOST_B}/link/`)
    expect(remote.shell.computers).not.toHaveProperty('pickWorkAgent')
    expect(remote.shell.computers).not.toHaveProperty('openWorkAgent')
    for (const action of ['delegateWorkPost', 'retryWorkPost', 'refreshWorkPost', 'openWorkPost']) {
      expect(remote.shell.computers).not.toHaveProperty(action)
      expect(local.shell.computers).toHaveProperty(action)
    }
    remote.listeners.get('latch:computers:start-here')!({}, target)
    const go = vi.fn()
    ;(remote.shell.computers as Shell['computers'] & { subscribeStart(cb: typeof go): void }).subscribeStart(go)
    expect(go.mock.calls).toEqual([[target]])
    remote.listeners.get('latch:computers:start-here')!({}, '../outside')
    expect(go).toHaveBeenCalledTimes(1)
  })

  it('never gives another computer’s page what waits elsewhere, and opens there only sessions main sends', async () => {
    const { shell, invoke, listeners } = await load(`latch://h-${HOST_B}/link/`)
    expect(shell.remote).toBe(true)
    invoke.mockResolvedValueOnce(view)
    const listed = await shell.computers.list()
    expect(listed!.computers.every(computer => computer.waiting === undefined && computer.running === undefined)).toBe(true)
    await shell.computers.open(HOST_A, 'wait-1')
    expect(invoke).toHaveBeenLastCalledWith('latch:computers:open', HOST_A)
    // A session main asks it to open before the page subscribes waits for the first subscriber, once.
    listeners.get('latch:computers:session')!({}, 'not a session id!')
    listeners.get('latch:computers:session')!({}, 'wait-1', 'reply-1')
    const opened = vi.fn()
    const stop = shell.computers.subscribeSession!(opened)
    expect(opened.mock.calls).toEqual([['wait-1', 'reply-1']])
    listeners.get('latch:computers:session')!({}, 'wait-2')
    expect(opened.mock.calls).toEqual([['wait-1', 'reply-1'], ['wait-2']])
    stop()
    expect(listeners.has('latch:computers:session')).toBe(false)
  })
})

describe('a manual request’s configured work computer', () => {
  const target = 'agt_00000000-0000-4000-8000-000000000001'
  const localOwner = 'agt_00000000-0000-4000-8000-000000000003'
  const further = 'agt_00000000-0000-4000-8000-000000000002'
  const snapshot = {
    host: { hostId: HOST_B },
    catalog: { features: { agentWorkComputer: true } },
    device: { dataScope: 'all', scopes: ['view', 'run'] },
    customAgents: [
      { id: target, name: '云端助手', available: true },
      { id: further, name: '已转向第三台', available: true, workComputer: { hostId: HOST_A, agentId: target } },
    ],
  }
  function fixture() {
    const proxy = { probe: vi.fn(async (): Promise<{ state: string; snapshot?: unknown }> => ({ state: 'online', snapshot })) }
    const choose = vi.fn(async (): Promise<string | undefined> => target)
    const navigate = vi.fn(async () => ({ ok: true }))
    const gestureOf = vi.fn(() => true)
    const localSnapshot = vi.fn(async (): Promise<unknown> => ({
      ...snapshot,
      host: { hostId: HOST_A },
      customAgents: [{ id: localOwner, workComputer: { hostId: HOST_B, agentId: target } }],
    }))
    const run = computers.createWorkComputerHandler({
      localHostId: HOST_A,
      proxyFor: (id: string) => (id === HOST_B ? proxy : undefined),
      senderOf: (kind: string) => ({ kind }),
      gestureOf,
      localSnapshot,
      choose,
      navigate,
    })
    return { run, choose, navigate, gestureOf, proxy, localSnapshot }
  }
  it('returns just the selected ID and opens only the runnable assistant on that paired Host', async () => {
    const test = fixture()
    expect(await test.run('full', HOST_B)).toEqual({ ok: true, hostId: HOST_B, agentId: target })
    expect(test.choose).toHaveBeenCalledWith(HOST_B, [{ id: target, name: '云端助手' }])
    expect(test.navigate).not.toHaveBeenCalled()
    await test.run('full', HOST_B, target, localOwner)
    expect(test.navigate).toHaveBeenCalledWith(HOST_B, target)
    test.choose.mockResolvedValueOnce('new')
    expect(await test.run('full', HOST_B)).toEqual({ ok: true })
    expect(test.navigate).toHaveBeenLastCalledWith(HOST_B, 'new')
  })
  it('refuses a remote caller, a missing gesture, a changed scope, an old Host, an offline or redirected target, and a revoked source', async () => {
    const test = fixture()
    expect(await test.run('remote', HOST_B, target, localOwner)).toMatchObject({ error: 'forbidden' })
    expect(await test.run('full', HOST_A, target, localOwner)).toMatchObject({ error: 'computer-not-found' })
    test.gestureOf.mockReturnValueOnce(false)
    expect(await test.run('full', HOST_B, target, localOwner)).toMatchObject({ error: 'gesture-required' })
    expect(test.proxy.probe).not.toHaveBeenCalled()
    // Each says what this Mac can know: that the computer is away, what this device may do there, how old that Latch is.
    for (const [changed, error] of [
      [{ state: 'offline' }, 'work-computer-offline'],
      [{ state: 'online', snapshot: { ...snapshot, host: { hostId: HOST_A } } }, 'work-computer-unavailable'],
      [{ state: 'online', snapshot: { ...snapshot, catalog: { features: {} } } }, 'work-computer-outdated'],
      [{ state: 'online', snapshot: { ...snapshot, device: { dataScope: 'all', scopes: ['view'] } } }, 'work-computer-access'],
      [{ state: 'online', snapshot: { ...snapshot, device: { dataScope: 'work', scopes: ['view', 'run'] } } }, 'work-computer-access'],
    ] as const) {
      test.proxy.probe.mockResolvedValueOnce(changed)
      expect(await test.run('full', HOST_B, target, localOwner)).toMatchObject({ ok: false, error })
    }
    // What became of one assistant on that computer's roster stays one answer.
    expect(await test.run('full', HOST_B, further, localOwner)).toMatchObject({ ok: false, error: 'work-computer-unavailable' })
    test.proxy.probe.mockResolvedValueOnce({ state: 'online', snapshot: { ...snapshot, customAgents: [] } })
    expect(await test.run('full', HOST_B, target, localOwner)).toMatchObject({ ok: false, error: 'work-computer-unavailable' })
    test.choose.mockResolvedValueOnce(undefined)
    expect(await test.run('full', HOST_B)).toMatchObject({ ok: false, error: 'canceled' })
    test.choose.mockImplementationOnce(async () => {
      test.proxy.probe.mockResolvedValueOnce({ state: 'revoked' })
      return target
    })
    expect(await test.run('full', HOST_B)).toMatchObject({ ok: false })
    test.localSnapshot.mockResolvedValueOnce({
      ...snapshot,
      host: { hostId: HOST_A },
      customAgents: [{ id: localOwner, workComputer: { hostId: HOST_B, agentId: further } }],
    })
    expect(await test.run('full', HOST_B, target, localOwner)).toMatchObject({ ok: false })
    test.localSnapshot.mockResolvedValueOnce(undefined)
    expect(await test.run('full', HOST_B, target, localOwner)).toMatchObject({ ok: false })
    expect(test.navigate).not.toHaveBeenCalled()
  })
})

describe('main’s 新会话 on a computer (latch:computers:start)', () => {
  const { isAppUrl } = require('../src/proxy.cjs') as { isAppUrl(url: string, home?: string): boolean }
  const mainContents = { id: 'main' }
  const bContents = { id: 'b' }
  const homes = new Map<unknown, string>([
    [mainContents, 'app'],
    [bContents, `h-${HOST_B}`],
  ])
  const senderOf = computers.createSenderOf({
    homeOf: (contents: unknown) => homes.get(contents) ?? 'app',
    isAppUrl,
    localHome: 'app',
    mainContents: () => mainContents,
    isRemoteContents: (hostId: string, contents: unknown) => hostId === HOST_B && contents === bContents,
    has: (hostId: string) => hostId === HOST_A || hostId === HOST_B || hostId === HOST_C,
  })
  const HOST_C = 'c'.repeat(52)
  const event = (sender: unknown, url: string, parent: unknown = null) => ({ sender, senderFrame: { url, parent } })
  function handler(gesture = true) {
    const started: string[] = []
    const drafts: unknown[] = []
    const start = computers.createStartHandler({
      senderOf,
      gestureOf: () => gesture,
      has: (hostId: string) => hostId === HOST_A || hostId === HOST_B || hostId === HOST_C,
      localHostId: HOST_A,
      startOn: (hostId: string, draft?: string) => {
        started.push(hostId)
        drafts.push(draft)
        return { ok: true }
      },
    })
    return { start, started, drafts }
  }

  it('starts on a listed computer from this Mac’s page after a real gesture', () => {
    const { start, started } = handler()
    expect(start(event(mainContents, 'latch://app/link/'), HOST_B)).toEqual({ ok: true })
    expect(start(event(bContents, `latch://h-${HOST_B}/link/`), HOST_A)).toEqual({ ok: true })
    expect(start(event(bContents, `latch://h-${HOST_B}/link/`), HOST_B)).toEqual({ ok: true })
    expect(started).toEqual([HOST_B, HOST_A, HOST_B])
  })

  it('carries only a plain-text draft, cut to the limit', () => {
    const { start, drafts } = handler()
    const page = event(mainContents, 'latch://app/link/')
    for (const draft of ['带走的草稿', '   ', 'x'.repeat(64_001)]) expect(start(page, HOST_B, draft)).toEqual({ ok: true })
    expect(drafts).toEqual(['带走的草稿', undefined, 'x'.repeat(64_000)])
    expect(start(page, HOST_B, { text: 'x' })).toMatchObject({ error: 'forbidden' })
    expect(drafts).toHaveLength(3)
  })

  it('refuses an unknown frame, a child frame, a null origin, no gesture, an unknown computer and another’s computer', () => {
    const { start, started } = handler()
    const refused = { ok: false, error: 'forbidden' }
    expect(start(event({ id: 'stranger' }, 'latch://app/link/'), HOST_B)).toMatchObject(refused)
    expect(start(event(mainContents, 'latch://app/link/', { url: 'latch://app/link/' }), HOST_B)).toMatchObject(refused)
    expect(start(event(mainContents, 'null'), HOST_B)).toMatchObject(refused)
    expect(start(event(mainContents, 'about:blank'), HOST_B)).toMatchObject(refused)
    expect(start(event(mainContents, `latch://h-${HOST_B}/link/`), HOST_B)).toMatchObject(refused)
    expect(start({ sender: mainContents }, HOST_B)).toMatchObject(refused)
    expect(start(event(mainContents, 'latch://app/link/'), 'z'.repeat(52))).toMatchObject({ error: 'computer-not-found' })
    expect(start(event(mainContents, 'latch://app/link/'), 42)).toMatchObject({ error: 'computer-not-found' })
    // A remote computer's page starts only on itself or this Mac, never on a third computer.
    expect(start(event(bContents, `latch://h-${HOST_B}/link/`), HOST_C)).toMatchObject(refused)
    expect(handler(false).start(event(mainContents, 'latch://app/link/'), HOST_B)).toMatchObject({ error: 'gesture-required' })
    expect(started).toEqual([])
  })

  it('checks the computer before it uses up the gesture', () => {
    let gestures = 1
    const start = computers.createStartHandler({
      senderOf,
      gestureOf: () => gestures-- > 0,
      has: (hostId: string) => hostId === HOST_A || hostId === HOST_B,
      localHostId: HOST_A,
      startOn: () => ({ ok: true }),
    })
    expect(start(event(mainContents, 'latch://app/link/'), 'z'.repeat(52))).toMatchObject({ error: 'computer-not-found' })
    expect(start(event(bContents, `latch://h-${HOST_B}/link/`), 'c'.repeat(52))).toMatchObject({ error: 'computer-not-found' })
    expect(start(event(mainContents, 'latch://app/link/'), HOST_B)).toEqual({ ok: true })
  })

  it('sends once a page loads, and leaves no handler behind when the load fails or the window goes', async () => {
    const { EventEmitter } = await import('node:events')
    const make = (loading: boolean) => Object.assign(new EventEmitter(), { isLoading: () => loading })
    const sent: string[] = []
    const now = make(false)
    computers.whenLoaded(now, () => sent.push('now'))
    const later = make(true)
    computers.whenLoaded(later, () => sent.push('later'))
    expect(sent).toEqual(['now'])
    later.emit('did-finish-load')
    expect(sent).toEqual(['now', 'later'])
    for (const ending of ['did-fail-load', 'destroyed']) {
      const failing = make(true)
      computers.whenLoaded(failing, () => sent.push(ending))
      failing.emit(ending)
      expect(failing.eventNames()).toEqual([])
    }
    expect(later.eventNames()).toEqual([])
    expect(sent).toEqual(['now', 'later'])
  })
})

describe('the connections kept through an SSH tunnel', () => {
  it('are dropped when the proxy retires its pool, so a request after a silent one opens its own', async () => {
    const { createServer } = await import('node:http')
    const dir = await mkdtemp(join(tmpdir(), 'latch-ssh-keep-'))
    const socketPath = join(dir, 's')
    let opened = 0
    let open = 0
    const server = createServer((_req, res) => res.end('{}'))
    server.on('connection', socket => {
      opened += 1
      open += 1
      socket.on('close', () => (open -= 1))
    })
    await new Promise<void>(resolve => server.listen(socketPath, resolve))
    const request = remote.createSshRequest({ connect: async () => socketPath, close: () => {} })
    cleanups.push(async () => {
      request.close?.()
      await new Promise(resolve => server.close(resolve))
      await rm(dir, { recursive: true, force: true })
    })
    const ask = async () => {
      const { response } = await request('http://h.localhost:4317', { path: '/link/api/health' } as Init)
      for await (const _chunk of response as unknown as AsyncIterable<Buffer>) void _chunk
    }
    await ask()
    await ask()
    // Kept and reused.
    expect(opened).toBe(1)
    await vi.waitFor(() => expect(open).toBe(1))

    expect(typeof request.retire).toBe('function')
    request.retire!()
    await vi.waitFor(() => expect(open).toBe(0))
    await ask()
    expect(opened).toBe(2)
  })
})

describe('remote probe 1-RTT fast path and per-computer asset cache', () => {
  const pin = Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, '0').toUpperCase()).join(':')
  const deviceId = `dev_${'A'.repeat(22)}`
  const credential = `ldc1.${deviceId}.${'c'.repeat(43)}`

  async function pinnedStore(hostId: string, origin: string) {
    const store = await credentials.openCredentialStore({
      directory: join(await directory(), 'latch-devices'),
      hostId,
      safeStorage: fakeSafeStorage(),
    })
    await store.commit({ key: credentials.generateDeviceKey(), deviceId, credential, binding: { origin, certificate: pin } })
    return store
  }

  function jsonExchange(statusCode: number, body: unknown, extraHeaders: Record<string, string> = {}, certificate = pin) {
    const payload = typeof body === 'string' ? body : JSON.stringify(body)
    const response = Object.assign(Readable.from([Buffer.from(payload)]), {
      statusCode,
      headers: { 'content-type': 'application/json', ...extraHeaders },
    })
    return { request: { destroy() {} }, response, certificate } as unknown as Exchange
  }

  it('asks the Host only whether anything changed once it holds an answer, and reuses that answer on 304', async () => {
    const origin = 'https://mini.example.ts.net'
    const store = await pinnedStore(HOST_B, origin)
    const asked: Array<{ match: string | undefined; after: string | undefined }> = []
    let tag = '"snap-1"'
    let name = 'build-mini'
    const request: Send = async (_origin, init) => {
      if (init.path === '/link/api/health') return jsonExchange(200, { ok: true, hostId: HOST_B })
      if (init.path.startsWith('/link/api/snapshot')) {
        const headers = (init as { headers?: Record<string, string> }).headers ?? {}
        asked.push({ match: headers['if-none-match'], after: headers['x-latch-directory-after'] })
        if (headers['if-none-match'] === tag) return jsonExchange(304, '', { etag: tag })
        return jsonExchange(200, { host: { hostId: HOST_B }, hostName: name, version: '1.2.3', tasks: [], approvals: [] }, { etag: tag })
      }
      return jsonExchange(404, {})
    }
    const proxy = remote.createRemoteProxy({ hostId: HOST_B, origin, store, request } as Parameters<typeof remote.createRemoteProxy>[0])
    cleanups.push(async () => proxy.close())

    const first = await proxy.probe()
    expect(first).toMatchObject({ state: 'online', name: 'build-mini' })
    expect(asked.at(-1)).toEqual({ match: undefined, after: undefined })

    // Unchanged there: the same answer object comes back, read from no body at all.
    const second = await proxy.probe()
    expect(asked.at(-1)?.match).toBe('"snap-1"')
    expect(second).toMatchObject({ state: 'online', name: 'build-mini' })
    expect((second as { snapshot?: unknown }).snapshot).toBe((first as { snapshot?: unknown }).snapshot)

    // Changed there: a full answer, which becomes the one held.
    tag = '"snap-2"'
    name = 'build-mini-2'
    expect(await proxy.probe()).toMatchObject({ state: 'online', name: 'build-mini-2' })
    expect((await proxy.probe()).name).toBe('build-mini-2')
    expect(asked.at(-1)?.match).toBe('"snap-2"')

    // Another page of the directory is another answer: the tag of the first page is not offered for it.
    await proxy.probe({ after: 'task-9' })
    expect(asked.at(-1)).toEqual({ match: undefined, after: 'task-9' })
  })

  it('uses 1 RTT on steady-state 15s/60s probes after initial verification, and falls back on force, offline, cert-changed, or wrong-host', async () => {
    const origin = 'https://mini.example.ts.net'
    const store = await pinnedStore(HOST_B, origin)
    const calls: string[] = []
    let time = 1_000_000
    let mode: 'ok' | 'offline' | 'cert-changed' | 'wrong-host-snapshot' | 'unauthorized-wrong-host' = 'ok'
    const newPin = Array.from({ length: 32 }, () => 'FF').join(':')
    const statuses: string[] = []

    const request: Send = async (_origin, init) => {
      calls.push(init.path)
      if (init.path === '/link/api/health') {
        if (mode === 'cert-changed') return jsonExchange(200, { ok: true, hostId: HOST_B }, {}, newPin)
        if (mode === 'unauthorized-wrong-host') return jsonExchange(200, { ok: true, hostId: HOST_A })
        return jsonExchange(200, { ok: true, hostId: HOST_B })
      }
      if (init.path.startsWith('/link/api/snapshot')) {
        if (mode === 'offline') throw Object.assign(new Error('network down'), { code: 'ECONNRESET' })
        if (mode === 'cert-changed') throw Object.assign(new Error('cert changed'), { code: 'ERR_LATCH_CERTIFICATE_CHANGED' })
        if (mode === 'wrong-host-snapshot') {
          return jsonExchange(200, { host: { hostId: HOST_A }, hostName: 'impostor', tasks: [], approvals: [] })
        }
        if (mode === 'unauthorized-wrong-host') {
          return jsonExchange(401, { error: 'unauthorized' })
        }
        return jsonExchange(200, { host: { hostId: HOST_B }, hostName: 'build-mini.local', version: '1.2.3', tasks: [], approvals: [] })
      }
      return jsonExchange(404, {})
    }

    const proxy = remote.createRemoteProxy({
      hostId: HOST_B,
      origin,
      store,
      request,
      now: () => time,
      onStatus: event => statuses.push(event.kind),
    } as Parameters<typeof remote.createRemoteProxy>[0] & { now: () => number })
    cleanups.push(async () => proxy.close())

    // Initial probe (unverified): verifies /health then fetches /snapshot (2 RTTs).
    expect((await proxy.probe()).state).toBe('online')
    expect(calls).toEqual(['/link/api/health', '/link/api/snapshot?part=attention'])
    expect(proxy.state().verified).toBe(true)

    // Steady-state 15s foreground probe: 1 RTT only (/snapshot, NO /health)!
    calls.length = 0
    time += 15_000
    expect((await proxy.probe()).state).toBe('online')
    expect(calls).toEqual(['/link/api/snapshot?part=attention'])

    // Steady-state 60s+ background probe: STILL 1 RTT only (/snapshot refreshes verifiedAt)!
    calls.length = 0
    time += 65_000
    expect((await proxy.probe()).state).toBe('online')
    expect(calls).toEqual(['/link/api/snapshot?part=attention'])

    // Explicit forced probe (e.g. wake/reconnect): verifies /health before /snapshot.
    calls.length = 0
    expect((await proxy.probe({ force: true })).state).toBe('online')
    expect(calls).toEqual(['/link/api/health', '/link/api/snapshot?part=attention'])

    // Connection failure resets verifiedAt so the recovery probe runs /health again.
    calls.length = 0
    mode = 'offline'
    expect((await proxy.probe()).state).toBe('offline')
    expect(proxy.state().verified).toBe(false)
    expect(calls).toEqual(['/link/api/snapshot?part=attention'])
    calls.length = 0
    mode = 'ok'
    expect((await proxy.probe()).state).toBe('online')
    expect(calls).toEqual(['/link/api/health', '/link/api/snapshot?part=attention'])

    // Certificate change during fast-path probe falls back to /health and reports cert-changed.
    calls.length = 0
    mode = 'cert-changed'
    expect((await proxy.probe()).state).toBe('cert-changed')
    expect(calls).toEqual(['/link/api/snapshot?part=attention', '/link/api/health'])
    expect(statuses).toContain('cert-changed')

    // Re-verify cleanly, then verify snapshot hostId mismatch is caught immediately in 1 RTT.
    mode = 'ok'
    expect((await proxy.probe()).state).toBe('online')
    calls.length = 0
    mode = 'wrong-host-snapshot'
    expect((await proxy.probe()).state).toBe('wrong-host')
    expect(proxy.state().verified).toBe(false)
    expect(calls).toEqual(['/link/api/snapshot?part=attention'])

    // Re-verify cleanly, then verify 401 unauthorized on fast path falls back to /health and catches wrong-host.
    mode = 'ok'
    expect((await proxy.probe()).state).toBe('online')
    calls.length = 0
    mode = 'unauthorized-wrong-host'
    expect((await proxy.probe()).state).toBe('wrong-host')
    expect(calls).toEqual(['/link/api/snapshot?part=attention', '/link/api/health'])
  })

  it('reads again when what this device may see changed during the read, instead of calling the computer offline', async () => {
    const origin = 'https://mini.example.ts.net'
    const store = await pinnedStore(HOST_B, origin)
    const calls: string[] = []
    const statuses: string[] = []
    let changing = 0
    const request: Send = async (_origin, init) => {
      calls.push(init.path)
      if (init.path === '/link/api/health') return jsonExchange(200, { ok: true, hostId: HOST_B })
      if (changing > 0) {
        changing -= 1
        return jsonExchange(403, { error: 'device-scope-changed' })
      }
      return jsonExchange(200, { host: { hostId: HOST_B }, hostName: 'build-mini.local', device: { dataScope: 'work' }, tasks: [] })
    }
    const proxy = remote.createRemoteProxy({ hostId: HOST_B, origin, store, request, onStatus: event => statuses.push(event.kind) })
    cleanups.push(async () => proxy.close())
    expect((await proxy.probe()).state).toBe('online')

    calls.length = 0
    statuses.length = 0
    changing = 1
    expect(await proxy.probe()).toMatchObject({ state: 'online', snapshot: { device: { dataScope: 'work' } } })
    expect(calls).toEqual(['/link/api/snapshot?part=attention', '/link/api/snapshot?part=attention'])
    expect(statuses).not.toContain('offline')

    // Once: a computer that keeps refusing is looked at later, as any other that does not answer.
    calls.length = 0
    changing = Number.POSITIVE_INFINITY
    expect((await proxy.probe()).state).toBe('offline')
    expect(calls.filter(path => path.startsWith('/link/api/snapshot'))).toHaveLength(2)
  })

  it('opens multiple remote credential stores concurrently in start() and forces re-verification on resume()', async () => {
    const userData = await directory()
    const HOST_C = 'c'.repeat(52)
    await computers.writeComputers(userData, [
      record(HOST_B, { name: 'first-box' }),
      record(HOST_C, { origin: 'https://second.example.ts.net', name: 'second-box' }),
    ])
    let arrived = 0
    let releaseBarrier!: () => void
    const barrier = new Promise<void>(resolve => {
      releaseBarrier = resolve
    })
    const probeArgs = new Map<string, Array<unknown>>()
    const registry = computers.createComputers({
      directory: userData,
      localHostId: HOST_A,
      local: () => ({ state: 'online' }),
      // Both openStore calls must enter concurrently to open the barrier (would deadlock if sequential).
      openStore: async (hostId: string) => {
        arrived += 1
        if (arrived === 2) releaseBarrier()
        await barrier
        return {
          hostId,
          current: () => ({ deviceId, credential }),
          binding: () => undefined,
          clear: async () => {},
        }
      },
      makeProxy: ({ hostId }: { hostId: string }) => ({
        probe: async (opts?: { force?: boolean }) => {
          const list = probeArgs.get(hostId) ?? []
          list.push(opts)
          probeArgs.set(hostId, list)
          return { state: 'online', snapshot: { tasks: [], approvals: [] } }
        },
        revokeSelf: async () => true,
      }),
      enroll: () => Promise.reject(new Error('not reached')),
      parseLink: () => undefined,
    }) as ReturnType<typeof computers.createComputers> & { resume(): void; onlineRemotes(): Set<string> }
    cleanups.push(async () => {
      registry.stop()
      await registry.settled()
    })

    await registry.start()
    expect(arrived).toBe(2)
    // Preserves saved list ordering despite parallel openStore.
    expect(registry.view().computers.map(c => c.hostId)).toEqual([HOST_A, HOST_B, HOST_C])
    await vi.waitFor(() => expect(registry.onlineRemotes().size).toBe(2))

    registry.resume()
    await vi.waitFor(() => {
      expect(probeArgs.get(HOST_B)?.at(-1)).toEqual({ force: true })
      expect(probeArgs.get(HOST_C)?.at(-1)).toEqual({ force: true })
    })
  })

  it('caches immutable hashed assets per remote computer when verified, handles 304 and encoding, and clears on close', async () => {
    const origin = 'https://mini.example.ts.net'
    const store = await pinnedStore(HOST_B, origin)
    const asked: string[] = []
    const request: Send = async (_origin, init) => {
      asked.push(`${init.method ?? 'GET'} ${init.path}`)
      if (init.path === '/link/api/health') return jsonExchange(200, { ok: true, hostId: HOST_B })
      if (init.path.startsWith('/link/api/assets/') || init.path.startsWith('/link/assets/')) {
        const response = Object.assign(Readable.from([Buffer.from('console.log(1)')]), {
          statusCode: 200,
          complete: true,
          headers: {
            'content-type': 'text/javascript',
            'cache-control': 'public, max-age=31536000, immutable',
            'content-encoding': 'br',
            etag: '"v1-hash"',
          },
        })
        return { request: { destroy() {} }, response, certificate: pin } as unknown as Exchange
      }
      return jsonExchange(404, {})
    }

    const proxy = remote.createRemoteProxy({ hostId: HOST_B, origin, store, request })
    cleanups.push(async () => proxy.close())
    const assetUrl = `latch://h-${HOST_B}/link/assets/chunk-AbCdEf12.js`

    const first = await proxy.handle(new Request(assetUrl, { headers: { 'accept-encoding': 'br, gzip' } }))
    expect(first.status).toBe(200)
    expect(await first.text()).toBe('console.log(1)')
    expect(asked).toEqual(['GET /link/api/health', 'GET /link/assets/chunk-AbCdEf12.js'])

    // Second request with compatible Accept-Encoding is served from cache in 0 RTT.
    const second = await proxy.handle(new Request(assetUrl, { headers: { 'accept-encoding': 'br' } }))
    expect(second.status).toBe(200)
    expect(await second.text()).toBe('console.log(1)')
    expect(asked).toHaveLength(2)

    // Matching If-None-Match returns 304 without upstream traffic.
    const notModified = await proxy.handle(new Request(assetUrl, { headers: { 'accept-encoding': 'br', 'if-none-match': '"v1-hash"' } }))
    expect(notModified.status).toBe(304)
    expect(asked).toHaveLength(2)

    // Incompatible Accept-Encoding bypasses the br-encoded cache entry.
    const identity = await proxy.handle(new Request(assetUrl, { headers: { 'accept-encoding': 'gzip' } }))
    expect(identity.status).toBe(200)
    await identity.text()
    expect(asked).toHaveLength(3)

    // Closing clears the isolated cache.
    proxy.close()
    const afterClose = await proxy.handle(new Request(assetUrl, { headers: { 'accept-encoding': 'br' } }))
    await afterClose.text()
    expect(asked).toHaveLength(4)
  })

  it('verifies evicted deep-history sessions on demand while immediately rejecting after scope loss, and persists systemdStatus (A5/A6)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'latch-verify-task-'))
    cleanups.push(async () => rm(dir, { recursive: true, force: true }))
    let scopes = ['view', 'run']
    let taskVisible = true
    const registry = computers.createComputers({
      directory: dir,
      localHostId: HOST_A,
      local: () => ({ name: 'studio', state: 'online' }),
      openStore: async (hostId: string) => ({
        hostId,
        current: () => ({ deviceId: 'dev_1111111111111111111111', credential: 'cred' }),
        binding: () => ({ kind: 'ssh', sshTarget: 'linux-box', origin: `http://h-${HOST_B}.localhost:4317` }),
        commit: async () => {},
        clear: async () => {},
      }),
      makeProxy: () => ({
        deviceId: () => 'dev_1111111111111111111111',
        probe: async () => ({
          state: 'online',
          name: 'linux-box',
          snapshot: {
            instanceId: 'inst-1',
            host: { hostId: HOST_B },
            device: { id: 'dev_1111111111111111111111', scopes, dataScope: 'all' },
            directory: { version: 1, sessionIds: ['sess-latest'], hasMore: true },
            catalog: { workspaces: [], features: { agentDelivery: true } },
            tasks: [{ id: 'sess-latest', title: 'Latest', status: 'idle', updatedAt: '2026-12-22T00:00:00.000Z' }],
            approvals: [],
          },
        }),
        handle: async (req: Request) => {
          const url = new URL(req.url)
          if (url.pathname === '/link/api/tasks/sess-old-evicted' && taskVisible) {
            return Response.json({
              summary: { id: 'sess-old-evicted', title: 'Old Page 2', status: 'idle', archived: false },
            })
          }
          return Response.json({ error: 'not-found' }, { status: 404 })
        },
        revokeSelf: async () => true,
      }),
      enroll: async () => ({
        hostId: HOST_B,
        deviceId: 'dev_1111111111111111111111',
        credential: 'cred',
        key: { publicKey: 'pub', privateKey: 'priv' },
      }),
      parseLink: () => undefined,
    }) as ReturnType<typeof computers.createComputers> & {
      verifyTask(hostId: string, taskId: string): Promise<boolean>
    }
    cleanups.push(async () => {
      registry.stop()
      await registry.settled()
    })
    await registry.start()

    // Add via SSH returning systemdStatus=failed -> persisted on ComputerSummary for the card even after Add panel collapses.
    const added = await (registry.add as (text: string | undefined, ssh: Record<string, unknown>) => Promise<unknown>)(undefined, {
      sshTarget: 'linux-box',
      parseTunnelLink: () => ({ origin: `http://h-${HOST_B}.localhost:4317`, port: 4317, code: 'code-1', hostId: HOST_B }),
      openTunnel: () => ({ close() {} }),
      read: async () => ({ primary: '', tunnel: 'tunnel-link', systemdStatus: 'failed' }),
    })
    expect(added).toMatchObject({ ok: true, hostId: HOST_B, systemdStatus: 'failed' })
    const summary = registry.view({ full: true }).computers.find(c => c.hostId === HOST_B) as Record<string, unknown>
    expect(summary.systemdStatus).toBe('failed')
    expect(summary.canDeliverAgent).toBe(true)

    // Session evicted past the 2,000-item cache is verified on-demand and then admitted to waits().
    expect(registry.waits(HOST_B, 'sess-old-evicted')).toBe(false)
    expect(await registry.verifyTask(HOST_B, 'sess-old-evicted')).toBe(true)
    expect(registry.waits(HOST_B, 'sess-old-evicted')).toBe(true)

    // Once scope is revoked (`view` removed), both waits() and verifyTask() reject immediately.
    scopes = []
    await (registry.probe as (hostId: string, opts?: { force?: boolean }) => Promise<void>)(HOST_B, { force: true })
    expect(registry.waits(HOST_B, 'sess-old-evicted')).toBe(false)
    expect(await registry.verifyTask(HOST_B, 'sess-old-evicted')).toBe(false)
    taskVisible = false
  })

  it('re-checks authority after reading verifyTask JSON body so mid-body scope narrowing rejects and does not cache (S6)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'latch-verify-body-auth-'))
    cleanups.push(async () => rm(dir, { recursive: true, force: true }))
    let scopes = ['view', 'run']
    let releaseJson!: (body: unknown) => void
    const jsonReading = new Promise<void>(resolve => {
      releaseJson = () => resolve()
    })
    let bodyReadStarted!: () => void
    const bodyStarted = new Promise<void>(resolve => {
      bodyReadStarted = resolve
    })
    const registry = computers.createComputers({
      directory: dir,
      localHostId: HOST_A,
      local: () => ({ name: 'studio', state: 'online' }),
      openStore: async (hostId: string) => ({
        hostId,
        current: () => ({ deviceId: 'dev_2222222222222222222222', credential: 'cred' }),
        binding: () => ({ kind: 'ssh', sshTarget: 'linux-box', origin: `http://h-${HOST_B}.localhost:4317` }),
        commit: async () => {},
        clear: async () => {},
      }),
      makeProxy: () => ({
        deviceId: () => 'dev_2222222222222222222222',
        probe: async () => ({
          state: 'online',
          name: 'linux-box',
          snapshot: {
            instanceId: 'inst-1',
            host: { hostId: HOST_B },
            device: { id: 'dev_2222222222222222222222', scopes, dataScope: 'all' },
            directory: { version: 1, sessionIds: ['sess-latest'], hasMore: true },
            catalog: { workspaces: [] },
            tasks: [{ id: 'sess-latest', title: 'Latest', status: 'idle', updatedAt: '2026-12-22T00:00:00.000Z' }],
            approvals: [],
          },
        }),
        handle: async () => ({
          status: 200,
          json: async () => {
            bodyReadStarted()
            await jsonReading
            return { summary: { id: 'sess-narrow-body', title: 'Old', status: 'idle', archived: false } }
          },
        }),
        revokeSelf: async () => true,
      }),
      enroll: async () => ({
        hostId: HOST_B,
        deviceId: 'dev_2222222222222222222222',
        credential: 'cred',
        key: { publicKey: 'pub', privateKey: 'priv' },
      }),
      parseLink: () => undefined,
    }) as ReturnType<typeof computers.createComputers> & {
      verifyTask(hostId: string, taskId: string): Promise<boolean>
    }
    cleanups.push(async () => {
      registry.stop()
      await registry.settled()
    })
    await registry.start()
    await (registry.add as (text: string | undefined, ssh: Record<string, unknown>) => Promise<unknown>)(undefined, {
      sshTarget: 'linux-box',
      parseTunnelLink: () => ({ origin: `http://h-${HOST_B}.localhost:4317`, port: 4317, code: 'code-1', hostId: HOST_B }),
      openTunnel: () => ({ close() {} }),
      read: async () => ({ primary: '', tunnel: 'tunnel-link' }),
    })

    const verifying = registry.verifyTask(HOST_B, 'sess-narrow-body')
    await bodyStarted
    // Narrow authority WHILE `response.json()` is suspended!
    scopes = []
    await (registry.probe as (hostId: string, opts?: { force?: boolean }) => Promise<void>)(HOST_B, { force: true })
    releaseJson(undefined)

    expect(await verifying).toBe(false)
    expect(registry.waits(HOST_B, 'sess-narrow-body')).toBe(false)
  })
})

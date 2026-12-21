import { createDecipheriv, createHmac, generateKeyPairSync, randomBytes, randomUUID, verify } from 'node:crypto'
import { connect, createServer, type IncomingHttpHeaders } from 'node:http2'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import {
  approvalPresentation,
  NativePush,
  pushChange,
  type PartialPending,
  type PendingPush,
  type SettlementPush,
} from '../src/native-push.ts'
import { appleSender, applePayload, type AppleMessage, type AppleSend } from '../src/apple-push.ts'
import type { DeviceScope, FileDiff } from '@latch-code/protocol'

const instances: NativePush[] = []

function approvalPreview(...args: Parameters<typeof approvalPresentation>) {
  return approvalPresentation(...args).preview
}

function openPreview(message: Pick<AppleMessage, 'route' | 'ticket' | 'approvalSession'>, key: Buffer): unknown {
  const bytes = Buffer.from(message.approvalSession!, 'base64')
  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
  decipher.setAAD(Buffer.from(`latch-ios-approval-session:v1\n${message.route}\n${message.ticket}`))
  decipher.setAuthTag(bytes.subarray(-16))
  return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString('utf8'))
}
afterEach(async () => {
  await Promise.all(instances.splice(0).map(instance => instance.close()))
})

function scenario(deliver?: AppleSend, persist: () => Promise<void> = async () => {}) {
  const route = randomUUID(),
    key = randomBytes(32)
  const messages: AppleMessage[] = []
  const access = new Map<string, { private: boolean; scopes: DeviceScope[] }>([
    ['phone', { private: false, scopes: ['view', 'run', 'approve:standard'] }],
  ])
  const privateNow = new Set<string>()
  const settled = new Set<string>()
  const pending: PendingPush[] = [
    {
      sessionId: 'sensitive-session-name',
      kind: 'approval',
      id: 'decision-A',
      private: false,
      scope: 'approve:standard',
      approvalPreview: approvalPreview(
        { toolName: 'write_file', tool: { diffs: [{ path: 'private-folder/Package.swift', previous: 'none', newText: 'private text' }] } },
        undefined,
        true,
      ),
    },
  ]
  const settlements: SettlementPush[] = []
  let settlementSeq = 0
  /** Set to make the list partial: what it then says of the sessions it speaks for. */
  const listing: { partial?: Omit<PartialPending, 'partial' | 'items'> } = {}
  const push = new NativePush(
    {
      pending: async () => (listing.partial ? { partial: true, items: pending.slice(), ...listing.partial } : pending),
      active: id => access.get(id),
      privateNow: id => privateNow.has(id),
      settledApproval: id => settled.has(id),
      settlements: () => ({ sequence: settlementSeq, items: settlements }),
    },
    async (message, signal) => {
      messages.push(message)
      return deliver ? deliver(message, signal) : 'accepted'
    },
    key,
    {},
    persist,
  )
  instances.push(push)
  const token = randomBytes(32).toString('hex'),
    start = randomBytes(32).toString('hex')
  const register = (previewKey?: string, completions?: boolean, failures?: boolean, badgeMode?: 'all' | 'urgent' | 'off') =>
    push.change(
      'phone',
      {
        route,
        token,
        start,
        ...(previewKey ? { previewKey } : {}),
        ...(completions !== undefined ? { completions } : {}),
        ...(failures !== undefined ? { failures } : {}),
        ...(badgeMode !== undefined ? { badgeMode } : {}),
      },
      () => {},
    )
  const addSettlement = (entry: Omit<SettlementPush, 'seq'>) => {
    const record: SettlementPush = { ...entry, seq: ++settlementSeq }
    settlements.push(record)
    return record
  }
  return { push, access, pending, listing, settlements, addSettlement, privateNow, settled, route, messages, register, token, start }
}

it('sends a withdraw from this Mac as a silent background push to the environment the phone is in', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'latch-test-apple-dismiss-'))
  const server = createServer()
  try {
    const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    await mkdir(join(dir, 'identity'), { mode: 0o700 })
    await writeFile(
      join(dir, 'identity', 'apns.json'),
      JSON.stringify({
        environment: 'sandbox',
        teamId: 'ABCDEFGHIJ',
        keyId: '1234567890',
        privateKey: keys.privateKey.export({ format: 'pem', type: 'pkcs8' }),
      }),
      { mode: 0o600 },
    )
    const seen: Array<{ headers: IncomingHttpHeaders; body: string }> = []
    server.on('stream', (stream, headers) => {
      let body = ''
      stream.setEncoding('utf8')
      stream.on('data', chunk => (body += chunk))
      stream.on('end', () => {
        seen.push({ headers, body })
        stream.respond({ ':status': 200 })
        stream.end()
      })
    })
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('test listener unavailable')
    const origins: string[] = []
    const send = await appleSender(dir, origin => {
      origins.push(String(origin))
      return connect('http://127.0.0.1:' + address.port)
    })
    const route = randomUUID()
    const tickets = [randomBytes(16).toString('hex'), randomBytes(16).toString('hex')]
    expect(
      await send!(
        {
          kind: 'dismiss',
          token: 'a'.repeat(64),
          route,
          ticket: tickets[0]!,
          attention: 'approval',
          dismiss: tickets,
          badge: 1,
          environment: 'production',
        },
        new AbortController().signal,
      ),
    ).toBe('accepted')
    send?.close?.()
    // The phone's environment wins over the file's.
    expect(origins).toEqual(['https://api.push.apple.com'])
    expect(seen[0]!.headers).toMatchObject({ 'apns-push-type': 'background', 'apns-priority': '5', 'apns-topic': 'codes.latch.ios' })
    expect(seen[0]!.headers['apns-collapse-id']).toBeUndefined()
    expect(JSON.parse(seen[0]!.body)).toEqual({ aps: { 'content-available': 1 }, route, dismiss: tickets, badgeCount: 1 })
  } finally {
    server.close()
    await rm(dir, { recursive: true, force: true })
  }
})
it('does not withdraw for a phone that did not ask to, and sends a backlog in one pass', async () => {
  const s = scenario()
  await s.push.change('phone', { route: s.route, token: s.token, completions: true }, () => {})
  await s.push.flush()
  for (const n of [1, 2, 3])
    s.addSettlement({ eventId: `cmp:s${n}:r1`, sessionId: `s${n}`, kind: 'completed', private: false, scope: 'view' })
  s.pending.length = 0
  await s.push.flush()
  expect(s.messages.map(m => m.kind)).toEqual(['alert', 'alert', 'alert', 'alert'])
})
it('withdraws an alert decided elsewhere or opened elsewhere with one bounded background push per phone', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    const s = scenario()
    await s.push.change('phone', { route: s.route, token: s.token, completions: true, withdraw: true }, () => {})
    await s.push.flush()
    expect(s.messages.map(m => m.kind)).toEqual(['alert'])
    const decisionTicket = s.messages[0]!.ticket

    // Decided elsewhere: the next pass withdraws it, with no text and the badge as it now stands.
    s.pending.length = 0
    await s.push.flush()
    expect(s.messages[1]).toMatchObject({ kind: 'dismiss', dismiss: [decisionTicket], route: s.route, badge: 0 })
    expect(applePayload(s.messages[1]!, 100)).toEqual({
      aps: { 'content-available': 1 },
      route: s.route,
      dismiss: [decisionTicket],
      badgeCount: 0,
    })

    // A completion alerted and then opened on another device is withdrawn too, but not within 30 s of the last one.
    const done = s.addSettlement({ eventId: 'cmp:s1:r1', sessionId: 's1', kind: 'completed', private: false, scope: 'view' })
    await s.push.flush()
    expect(s.messages[2]).toMatchObject({ kind: 'alert', attention: 'completed' })
    done.active = false
    await s.push.flush()
    expect(s.messages).toHaveLength(3)
    vi.setSystemTime(Date.now() + 30_001)
    await s.push.flush()
    expect(s.messages[3]).toMatchObject({ kind: 'dismiss', dismiss: [s.messages[2]!.ticket] })
    await s.push.flush()
    expect(s.messages).toHaveLength(4)
  } finally {
    vi.useRealTimers()
  }
})
it('sends to the environment a phone names, and learns it from the first answer when it names none', async () => {
  const named = scenario(async () => 'invalid')
  await named.push.change('phone', { route: named.route, token: named.token, environment: 'sandbox' }, () => {})
  await named.push.flush()
  // A named environment is not second-guessed: one invalid-token answer removes the subscription.
  expect(named.messages.map(m => [m.kind, m.environment])).toEqual([['alert', 'sandbox']])
  expect(named.push.subscribed('phone')).toBe(false)

  const learned = scenario(async m => (m.environment === 'sandbox' ? 'accepted' : 'invalid'))
  await learned.push.change('phone', { route: learned.route, token: learned.token }, () => {})
  await learned.push.flush()
  expect(learned.messages.map(m => m.environment)).toEqual(['production', 'sandbox'])
  learned.pending.push({ sessionId: 's2', kind: 'question', id: 'question-B', private: false, scope: 'view' })
  await learned.push.flush()
  // Once sandbox answered, the phone's alerts go there first.
  expect(learned.messages.map(m => m.environment)).toEqual(['production', 'sandbox', 'sandbox'])
  expect(learned.push.subscribed('phone')).toBe(true)
})
it('projects only known operations and names a known manifest only for a single structured target', () => {
  for (const name of ['Package.swift', 'package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod']) {
    expect(approvalPreview({ toolName: 'apply_patch', tool: { locations: [`secret/path/${name}`] } })).toEqual({
      approvalOperation: 'editFile',
      approvalManifest: name,
    })
  }
  const content = { title: 'secret title', input: 'Package.swift', output: 'secret output' }
  for (const locations of [['Package.swift/'], [''], ['secret/path/Settings.swift:24']]) {
    expect(approvalPreview({ toolName: 'write_file', tool: { ...content, locations } })).toEqual({ approvalOperation: 'editFile' })
  }
  expect(
    approvalPreview({ toolName: 'apply_patch', tool: { locations: ['private/a.swift', 'private/b.swift', 'private/c.swift'] } }),
  ).toEqual({
    approvalOperation: 'editFile',
    approvalTargetCount: 3,
    approvalFileType: 'Swift',
  })
  expect(approvalPreview({ toolName: 'apply_patch', tool: { locations: ['private/Package.swift', 'private/a.ts'] } })).toEqual({
    approvalOperation: 'editFile',
    approvalTargetCount: 2,
  })
  expect(
    approvalPreview({
      toolName: 'apply_patch',
      tool: { locations: ['Package.swift'], diffs: [{ path: '/private/Package.swift', newText: 'private diff' }] },
    }),
  ).toEqual({ approvalOperation: 'editFile' })
  const locations = Array.from({ length: 64 }, (_, index) => `private/${index}.swift`)
  expect(approvalPreview({ toolName: 'apply_patch', advisory: true, tool: { locations } })).toEqual({ approvalOperation: 'editFile' })
  expect(
    approvalPreview({ toolName: 'write_file', arguments: JSON.stringify({ path: 'secret/path/config.ts', content: 'private text' }) }),
  ).toEqual({
    approvalOperation: 'editFile',
    approvalTargetCount: 1,
    approvalFileType: 'TypeScript',
  })
  const claude = {
    toolName: 'Edit',
    advisory: true as const,
    tool: { kind: 'edit' as const, input: JSON.stringify({ file_path: 'private/Package.swift', new_string: 'private source' }) },
  }
  expect(approvalPreview(claude, 'claude-agent')).toEqual({
    approvalOperation: 'editFile',
    approvalAgent: 'claude-agent',
    approvalManifest: 'Package.swift',
  })
  expect(approvalPreview(claude, 'custom agent name')).toEqual({ approvalOperation: 'editFile' })
  expect(approvalPreview({ toolName: 'shell', tool: { ...content, kind: 'execute', locations: ['Package.swift'] } })).toEqual({
    approvalOperation: 'runCommand',
  })
  expect(approvalPreview({ toolName: 'unrecognized', tool: content })).toBeUndefined()
})

it('projects complete known commands and separates Codex permission requests from commands', () => {
  const execute = (input: Record<string, unknown>) => ({
    toolName: 'execute',
    tool: { kind: 'execute' as const, input: JSON.stringify(input) },
  })
  for (const command of ['pnpm test', 'swift test', 'git status --short']) {
    expect(approvalPreview(execute({ command }))).toEqual({ approvalOperation: 'runCommand', approvalCommand: command })
  }
  expect(approvalPreview({ ...execute({ command: 'git', args: ['status', '--short'] }), risk: 'R2' })).toEqual({
    approvalOperation: 'runCommand',
    approvalCommand: 'git status --short',
    approvalRisk: 'elevated',
  })
  for (const command of [
    'pnpm test --bad-argument',
    'pnpm test\ntrue',
    'pnpm test > redirect',
    'pnpm test && whoami',
    'pnpm test $(printenv)',
    'TOKEN=secret pnpm test',
  ]) {
    expect(approvalPreview(execute({ command }))).toEqual({ approvalOperation: 'runCommand' })
  }
  expect(approvalPreview({ ...execute({ command: 'pnpm test' }), arguments: JSON.stringify({ command: 'git status' }) })).toEqual({
    approvalOperation: 'runCommand',
  })

  const codex = (input: Record<string, unknown>) => ({ ...execute(input), advisory: true as const, risk: 'R2' as const })
  const request = { command: 'pnpm test', cwd: '/private/path', grants: ['允许后，这条命令在沙箱之外运行'] }
  expect(approvalPreview(codex(request), 'codex')).toEqual({
    approvalOperation: 'runCommand',
    approvalCommand: 'pnpm test',
    approvalOutsideSandbox: true,
    approvalAgent: 'codex',
  })
  expect(approvalPreview(codex({ ...request, network: { host: 'private.example' } }), 'codex')).toEqual({
    approvalOperation: 'allowNetwork',
    approvalAgent: 'codex',
  })
  expect(approvalPreview(codex({ ...request, grantRoot: '/private/path' }), 'codex')).toEqual({
    approvalOperation: 'grantAccess',
    approvalAgent: 'codex',
  })
  expect(approvalPreview(codex({ ...request, grants: ['允许后，Codex 向这个正在运行的命令写入内容'] }), 'codex')).toEqual({
    approvalOperation: 'provideInput',
    approvalAgent: 'codex',
  })
  expect(approvalPreview(codex({ ...request, network: { host: 'private.example' } }), 'cursor')).toEqual({
    approvalOperation: 'runCommand',
    approvalAgent: 'cursor',
  })
})

it('uses only confirmed previous file states from the built-in writer', () => {
  const request = (diff: Partial<FileDiff>, path = 'private/test.swift') => ({
    toolName: 'write_file',
    tool: { locations: [path], diffs: [{ path: 'private/test.swift', newText: 'proposed content', ...diff }] },
  })
  expect(approvalPreview(request({ previous: 'text', oldText: '' }), undefined, true)).toEqual({
    approvalOperation: 'editFile',
    approvalFileChange: 'modify',
    approvalTargetCount: 1,
    approvalFileType: 'Swift',
  })
  for (const diff of [
    {},
    { previous: 'unavailable' },
    { previous: 'text' },
    { previous: 'text', oldText: 'proposed content' },
    { previous: 'none', oldText: 'contradictory content' },
  ] satisfies Partial<FileDiff>[])
    expect(approvalPreview(request(diff), undefined, true)).not.toHaveProperty('approvalFileChange')
  const created = request({ previous: 'none' })
  expect(approvalPreview(created, 'codex')).not.toHaveProperty('approvalFileChange')
  expect(approvalPreview({ ...created, advisory: true }, 'codex', true)).not.toHaveProperty('approvalFileChange')
  expect(approvalPreview(request({ previous: 'none' }, 'other/test.swift'), undefined, true)).not.toHaveProperty('approvalFileChange')
})

it('seals the real session line and a single safe filename to one phone and activity', async () => {
  const approval = (locations: string[]) => ({ toolName: 'apply_patch', advisory: true as const, tool: { locations } })
  const safe = approvalPresentation(approval(['repo/docs/README.md']), 'codex')
  expect(safe.fileName).toBe('README.md')
  expect(approvalPresentation(approval(['repo/AuthView.swift']), 'codex').fileName).toBe('AuthView.swift')
  expect(approvalPresentation(approval(['repo/AuthView.swift'])).fileName).toBeUndefined()
  for (const paths of [
    ['left/README.md', 'right/README.md'],
    ['repo/.env'],
    ['repo/credentials.json'],
    ['repo/.ssh/settings.json'],
    ['repo/notes.txt'],
  ])
    expect(approvalPresentation(approval(paths), 'codex').fileName).toBeUndefined()

  const s = scenario()
  const key = randomBytes(32)
  const title = 'Add Lody to README'
  s.pending[0]!.sessionPreview = { title: `${title}\u200B sk-${'a'.repeat(24)}`, fileName: safe.fileName }
  expect(pushChange.safeParse({ route: s.route, token: s.token, previewKey: randomBytes(33).toString('base64') }).success).toBe(false)
  await s.register(key.toString('base64'))
  await s.push.flush()
  const m = s.messages[0]!
  const payload = applePayload(m, 100)
  expect(payload.aps).toMatchObject({ 'content-state': { approvalSession: m.approvalSession } })
  for (const sensitive of [title, 'README.md', key.toString('base64'), 'repo/docs']) expect(JSON.stringify(m)).not.toContain(sensitive)
  expect(openPreview(m, key)).toEqual({ title: `${title}\\u{200B} [redacted]`, fileName: 'README.md' })
  expect(() => openPreview(m, randomBytes(32))).toThrow()
  expect(() => openPreview({ ...m, route: randomUUID() }, key)).toThrow()
  expect(() => openPreview({ ...m, ticket: 'f'.repeat(32) }, key)).toThrow()
  expect(applePayload({ ...m, kind: 'alert' }, 100).aps).not.toHaveProperty('content-state')
  expect(applePayload({ ...m, kind: 'end' }, 100).aps).toHaveProperty('content-state', {})
  expect(applePayload({ ...m, attention: 'question' }, 100).aps).toHaveProperty('content-state', {})
})

it('includes a public operation in a live start and resolves the opaque decision only on its own phone', async () => {
  const s = scenario()
  s.pending[0]!.sessionPreview = { title: 'Edit the manifest' }
  await s.register()
  await s.push.flush()
  await s.push.flush()
  expect(s.messages).toHaveLength(2)
  const m = s.messages[0]!
  expect(m.kind).toBe('start')
  expect(s.messages[1]).toMatchObject({ kind: 'badge', badge: 1 })
  const payload = applePayload(m, 100)
  expect(m.approvalSession).toBeUndefined()
  expect(payload.aps).toMatchObject({
    'content-state': { approvalOperation: 'editFile', approvalManifest: 'Package.swift', approvalFileChange: 'create' },
  })
  for (const secret of [s.token, s.start, s.pending[0]!.id, s.pending[0]!.sessionId, 'private-folder', 'private text']) {
    expect(JSON.stringify(payload)).not.toContain(secret)
  }
  const extraField = { ...m.approvalPreview!, path: 'private-folder/Package.swift' }
  expect(applePayload({ ...m, approvalPreview: extraField }, 100).aps).toHaveProperty('content-state', {})
  const hint = { route: s.route, ticket: m.ticket }
  expect(await s.push.resolve('phone', hint, () => {})).toEqual(s.pending[0])
  expect(await s.push.resolve('other', hint, () => {})).toBeUndefined()
  s.pending[0] = { ...s.pending[0]!, id: 'decision-B' }
  expect(await s.push.resolve('phone', hint, () => {})).toBeUndefined()
  await s.push.flush()
  expect(s.messages[2]!.kind).toBe('start')
  expect(s.messages[2]!.ticket).not.toBe(m.ticket)
})
it('applies fresh risk, privacy and device authorization at delivery and at lookup', async () => {
  const s = scenario()
  await s.register()
  s.pending[0]!.scope = 'approve:elevated'
  await s.push.flush()
  expect(s.messages).toHaveLength(0)
  s.access.get('phone')!.scopes.push('approve:elevated')
  s.pending[0]!.private = true
  await s.push.flush()
  expect(s.messages).toHaveLength(0)
  s.access.get('phone')!.private = true
  await s.push.flush()
  expect(s.messages).toHaveLength(2)
  expect(s.messages[0]!.kind).toBe('start')
  expect(s.messages[1]).toMatchObject({ kind: 'badge', badge: 1 })
  expect(applePayload(s.messages[0]!, 100).aps).toHaveProperty('content-state', {})
  expect(s.messages[0]!.approvalPreview).toBeUndefined()
  const hint = { route: s.route, ticket: s.messages[0]!.ticket }
  s.access.get('phone')!.scopes = ['view', 'run']
  expect(await s.push.resolve('phone', hint, () => {})).toBeUndefined()
  s.access.delete('phone')
  expect(await s.push.resolve('phone', hint, () => {})).toBeUndefined()
  await s.push.remove('phone')
  await s.push.flush()
  expect(s.messages).toHaveLength(2)
})
it('uses the Host receipt even when driver detail still shows the settled request', async () => {
  const s = scenario()
  await s.register()
  await s.push.flush()
  const first = s.messages[0]!
  expect(s.messages[1]).toMatchObject({ kind: 'badge', badge: 1 })
  const hint = { route: s.route, ticket: first.ticket }
  const update = randomBytes(32).toString('hex')
  await s.push.change('phone', { ...hint, update }, () => {})
  const resolving = s.push.resolve('phone', hint, () => {})
  s.settled.add(s.pending[0]!.id)
  expect(await resolving).toBeUndefined()
  await s.push.flush()
  expect(s.messages[2]).toMatchObject({ kind: 'end', token: update, ticket: hint.ticket })
  expect(s.messages[3]).toMatchObject({ kind: 'badge', badge: 0 })
  await s.push.flush()
  expect(s.messages).toHaveLength(4)

  s.pending.push({ ...s.pending[0]!, id: 'decision-B' })
  await s.push.flush()
  expect(s.messages[4]!.kind).toBe('start')
  expect(s.messages[4]!.ticket).not.toBe(hint.ticket)
  expect(s.messages[5]).toMatchObject({ kind: 'badge', badge: 1 })
  expect(await s.push.resolve('phone', hint, () => {})).toBeUndefined()
})
it('withdraws an in-flight sealed preview if a session becomes private, even for a phone that can read private sessions', async () => {
  let ready!: (signal: AbortSignal) => void, accept!: () => void
  const started = new Promise<AbortSignal>(resolve => {
    ready = resolve
  })
  const s = scenario((message, signal) =>
    message.approvalSession
      ? new Promise(resolve => {
          accept = () => resolve('accepted')
          ready(signal)
        })
      : Promise.resolve('accepted'),
  )
  s.access.get('phone')!.private = true
  s.pending[0]!.approvalPreview = undefined
  s.pending[0]!.sessionPreview = { title: 'Session about to go private' }
  await s.register(randomBytes(32).toString('base64'))
  const inflight = s.push.flush()
  const signal = await started
  s.privateNow.add(s.pending[0]!.sessionId)
  s.push.schedule()
  expect(signal.aborted).toBe(true)
  accept()
  await inflight
  await s.push.flush()
  expect(s.messages).toHaveLength(3)
  expect(s.messages[1]!.kind).toBe('start')
  expect(s.messages[1]!.approvalPreview).toBeUndefined()
  expect(s.messages[1]!.approvalSession).toBeUndefined()
  expect(applePayload(s.messages[1]!, 100).aps).toHaveProperty('content-state', {})
  expect(s.messages[2]).toMatchObject({ kind: 'badge', badge: 1 })
})
it('withdraws an in-flight preview on a sweep, which plans no pass of its own', async () => {
  let ready!: (signal: AbortSignal) => void, accept!: () => void
  const started = new Promise<AbortSignal>(resolve => {
    ready = resolve
  })
  const s = scenario((message, signal) =>
    message.approvalSession
      ? new Promise(resolve => {
          accept = () => resolve('accepted')
          ready(signal)
        })
      : Promise.resolve('accepted'),
  )
  s.access.get('phone')!.private = true
  s.pending[0]!.approvalPreview = undefined
  s.pending[0]!.sessionPreview = { title: 'Session about to go private' }
  await s.register(randomBytes(32).toString('base64'))
  const inflight = s.push.flush()
  const signal = await started
  s.privateNow.add(s.pending[0]!.sessionId)
  s.push.sweep()
  expect(signal.aborted).toBe(true)
  accept()
  await inflight
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    // Let the passes the flush planned run, then sweep as every streamed chunk does.
    await vi.advanceTimersByTimeAsync(31_000)
    const pending = vi.spyOn(Reflect.get(s.push, 'options') as { pending: () => Promise<PendingPush[]> }, 'pending')
    for (let chunk = 0; chunk < 50; chunk++) s.push.sweep()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(pending).not.toHaveBeenCalled()
    s.push.schedule()
    await vi.advanceTimersByTimeAsync(400)
    // One pass: it reads the decisions once per round, and a round follows only a send.
    expect(pending).toHaveBeenCalled()
  } finally {
    vi.useRealTimers()
  }
})
it('cancels an in-flight preview when the phone rotates its preview key on the same route', async () => {
  let begin!: (signal: AbortSignal) => void, finish!: () => void
  const started = new Promise<AbortSignal>(resolve => {
    begin = resolve
  })
  let attempts = 0
  const s = scenario(async (_message, signal) => {
    if (++attempts === 1)
      await new Promise<void>(resolve => {
        finish = resolve
        begin(signal)
      })
    return 'accepted'
  })
  const rotatedKey = randomBytes(32)
  s.pending[0]!.sessionPreview = { title: 'Verify project' }
  await s.register(randomBytes(32).toString('base64'))
  const inflight = s.push.flush()
  const signal = await started
  await s.register(rotatedKey.toString('base64'))
  expect(signal.aborted).toBe(true)
  finish()
  await inflight
  await s.push.flush()
  expect(s.messages).toHaveLength(3)
  expect(s.messages[1]!.kind).toBe('start')
  expect(s.messages[1]!.ticket).toBe(s.messages[0]!.ticket)
  expect(openPreview(s.messages[1]!, rotatedKey)).toEqual({ title: 'Verify project' })
  expect(s.messages[2]).toMatchObject({ kind: 'badge', badge: 1 })
})
it('ends an activity using its own rotated update token when the question settles', async () => {
  const s = scenario()
  s.pending[0] = { ...s.pending[0]!, kind: 'question', scope: 'run' }
  await s.register()
  await s.push.flush()
  const first = s.messages[0]!,
    update = randomBytes(32).toString('hex')
  expect(s.messages[1]).toMatchObject({ kind: 'badge', badge: 1 })
  await s.push.change('phone', { route: s.route, ticket: first.ticket, update }, () => {})
  s.pending.length = 0
  await s.push.flush()
  expect(s.messages[2]).toMatchObject({ kind: 'end', token: update, ticket: first.ticket })
  expect(s.messages[3]).toMatchObject({ kind: 'badge', badge: 0 })
  expect(await s.push.resolve('phone', first, () => {})).toBeUndefined()
})
it('falls back to normal Apple alerts on a permanent start-token rejection, with no duplicate on refresh', async () => {
  const s = scenario(async m => (m.kind === 'start' ? 'invalid' : 'accepted'))
  await s.register()
  await s.push.flush()
  await s.push.flush()
  await s.push.flush()
  // The phone named no environment: the start is tried in the other one before it counts as rejected.
  expect(s.messages.map(m => m.kind)).toEqual(['start', 'start', 'alert'])
  expect(s.messages.map(m => m.environment)).toEqual(['production', 'sandbox', 'production'])
  expect(applePayload(s.messages[2]!, 100).aps).not.toHaveProperty('content-state')
})
it('does not transmit after a failed registration write', async () => {
  const save = vi.fn().mockRejectedValueOnce(new Error('disk full')).mockResolvedValue(undefined)
  const s = scenario(undefined, save)
  await expect(s.register()).rejects.toThrow('disk full')
  await s.push.flush()
  expect(s.messages).toEqual([])
})

it('signs a real HTTP/2 request for the fixed Apple sandbox topic, and processes the APNs reply without a real account', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'latch-test-apple-push-'))
  const server = createServer()
  try {
    const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const identity = join(dir, 'identity')
    await mkdir(identity, { mode: 0o700 })
    await writeFile(
      join(identity, 'apns.json'),
      JSON.stringify({
        environment: 'sandbox',
        teamId: 'ABCDEFGHIJ',
        keyId: '1234567890',
        privateKey: keys.privateKey.export({ format: 'pem', type: 'pkcs8' }),
      }),
      { mode: 0o600 },
    )
    let headers: IncomingHttpHeaders = {}
    const payloads: string[] = []
    server.on('stream', (stream, received) => {
      headers = received
      let payload = ''
      stream.setEncoding('utf8')
      stream.on('data', chunk => {
        payload += chunk
      })
      stream.on('end', () => {
        payloads.push(payload)
        stream.respond({ ':status': 200 })
        stream.end()
      })
    })
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('test listener unavailable')
    const local: typeof connect = origin => {
      expect(origin).toBe('https://api.sandbox.push.apple.com')
      return connect('http://127.0.0.1:' + address.port)
    }
    const send = await appleSender(dir, local)
    const token = randomBytes(32).toString('hex')
    const message: AppleMessage = {
      kind: 'start',
      attention: 'approval',
      token,
      route: randomUUID(),
      ticket: randomBytes(16).toString('hex'),
      approvalPreview: approvalPreview(
        { toolName: 'execute', tool: { kind: 'execute', input: JSON.stringify({ command: 'swift test', cwd: '/private/work' }) } },
        'codex',
      ),
    }
    expect(await send!(message, new AbortController().signal)).toBe('accepted')
    send?.close?.()
    expect(headers['apns-topic']).toBe('codes.latch.ios.push-type.liveactivity')
    expect(headers['apns-push-type']).toBe('liveactivity')
    expect(headers[':path'] === '/3/device/' + token).toBe(true)
    const [head, claims, signature] = String(headers.authorization)
      .replace(/^bearer /u, '')
      .split('.')
    expect(JSON.parse(Buffer.from(head!, 'base64url').toString())).toEqual({ alg: 'ES256', kid: '1234567890' })
    expect(JSON.parse(Buffer.from(claims!, 'base64url').toString()).iss).toBe('ABCDEFGHIJ')
    expect(
      verify(
        'sha256',
        Buffer.from(head + '.' + claims),
        { key: keys.publicKey, dsaEncoding: 'ieee-p1363' },
        Buffer.from(signature!, 'base64url'),
      ),
    ).toBe(true)
    expect(JSON.parse(payloads[0]!).aps).toMatchObject({
      event: 'start',
      'attributes-type': 'LatchQuestionAttributes',
      attributes: { approval: true, route: message.route, ticket: message.ticket },
      'content-state': { approvalOperation: 'runCommand', approvalCommand: 'swift test', approvalAgent: 'codex' },
    })
    expect(payloads[0]).not.toContain('/private/work')

    // Reopen the real vault and send both restored registrations to the local fake Apple service.
    const wait: PendingPush = {
      kind: 'approval',
      id: 'private-decision',
      sessionId: 'private-session',
      private: false,
      scope: 'approve:standard',
      sessionPreview: { title: 'Run project checks' },
    }
    const options = {
      active: () => ({ private: true, scopes: ['view', 'run', 'approve:standard'] as DeviceScope[] }),
      settledApproval: () => false,
      pending: async () => [wait],
    }
    const route = randomUUID(),
      device = 'phone-test'
    const initial = await NativePush.open(dir, options, local)
    const previewKey = randomBytes(32).toString('base64')
    const legacyRoute = randomUUID()
    await initial!.change(device, { route, token, start: randomBytes(32).toString('hex'), previewKey }, () => {})
    await initial!.change(
      'old-phone',
      { route: legacyRoute, token: randomBytes(32).toString('hex'), start: randomBytes(32).toString('hex') },
      () => {},
    )
    await initial!.close()
    const privateStore = join(identity, 'apns-devices.enc')
    expect((await stat(privateStore)).mode & 0o077).toBe(0)
    const file = Buffer.from(await readFile(privateStore, 'utf8'), 'base64')
    expect(file.includes(token)).toBe(false)
    expect(file.includes(previewKey)).toBe(false)
    const key = Buffer.from(await readFile(join(identity, 'apns-devices.key'), 'utf8'), 'base64')
    const ticket = createHmac('sha256', key)
      .update(JSON.stringify([device, route, wait.sessionId, wait.kind, wait.id]))
      .digest('hex')
      .slice(0, 32)
    const restored = await NativePush.open(dir, options, local)
    expect(await restored!.resolve(device, { route, ticket }, () => {})).toEqual(wait)
    await restored!.flush()
    expect(payloads).toHaveLength(5)
    const sentAps = payloads.slice(1).map(body => JSON.parse(body).aps)
    const starts = sentAps.filter(aps => aps.event === 'start')
    expect(starts).toHaveLength(2)
    expect(sentAps.filter(aps => aps.badge === 1)).toHaveLength(2)
    const current = starts.find(aps => aps.attributes.route === route)
    expect(
      openPreview({ route, ticket, approvalSession: current['content-state'].approvalSession }, Buffer.from(previewKey, 'base64')),
    ).toEqual(wait.sessionPreview)
    expect(starts.find(aps => aps.attributes.route === legacyRoute)['content-state']).toEqual({})
    await restored!.change(device, { disabled: true }, () => {})
    await restored!.close()
    const disabled = await NativePush.open(dir, options, local)
    expect(await disabled!.resolve(device, { route, ticket }, () => {})).toBeUndefined()
    await disabled!.close()
  } finally {
    await new Promise<void>(done => server.close(() => done()))
    await rm(dir, { recursive: true, force: true })
  }
})

it('cancels an in-flight request on removal and never uses its late result', async () => {
  let ready!: () => void, finish!: (result: 'accepted') => void, signal: AbortSignal | undefined
  const started = new Promise<void>(resolve => {
    ready = resolve
  })
  const s = scenario((_message, current) => {
    signal = current
    ready()
    return new Promise(resolve => {
      finish = resolve
    })
  })
  await s.register()
  const inflight = s.push.flush()
  await started
  s.access.get('phone')!.scopes = ['view']
  s.push.schedule()
  expect(signal?.aborted).toBe(true)
  await s.push.remove('phone')
  expect(signal?.aborted).toBe(true)
  finish('accepted')
  await inflight
  const m = s.messages[0]!
  expect(await s.push.resolve('phone', m, () => {})).toBeUndefined()
})

it('backs off a temporary Apple failure and rechecks that the decision still exists before retrying', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(20_000)
  try {
    const s = scenario(async () => 'retry')
    await s.register()
    await s.push.flush()
    clock.mockReturnValue(20_100)
    await s.push.flush()
    expect(s.messages).toHaveLength(1)
    s.pending.length = 0
    clock.mockReturnValue(52_000)
    await s.push.flush()
    expect(s.messages).toHaveLength(1)
  } finally {
    clock.mockRestore()
  }
})

it('pushes concurrent decisions across sessions independently without head-of-line blocking and ends only settled slots', async () => {
  const s = scenario()
  s.pending.push({
    sessionId: 'second-session',
    kind: 'question',
    id: 'question-B',
    private: false,
    scope: 'run',
  })
  await s.register()
  await s.push.flush()
  await s.push.flush()
  expect(s.messages).toHaveLength(3)
  const [first, second, badgeUp] = s.messages
  expect(first!.attention).toBe('approval')
  expect(second!.attention).toBe('question')
  expect(first!.ticket).not.toBe(second!.ticket)
  expect(badgeUp).toMatchObject({ kind: 'badge', badge: 2 })

  const updateA = randomBytes(32).toString('hex')
  const updateB = randomBytes(32).toString('hex')
  await s.push.change('phone', { route: s.route, ticket: first!.ticket, update: updateA }, () => {})
  await s.push.change('phone', { route: s.route, ticket: second!.ticket, update: updateB }, () => {})

  // Settle ONLY Session 1's approval on Mac; Session 2's question stays live and badge drops 2 -> 1!
  s.settled.add('decision-A')
  await s.push.flush()
  expect(s.messages).toHaveLength(5)
  expect(s.messages[3]).toMatchObject({ kind: 'end', token: updateA, ticket: first!.ticket })
  expect(s.messages[4]).toMatchObject({ kind: 'badge', badge: 1 })
  expect(await s.push.resolve('phone', { route: s.route, ticket: first!.ticket }, () => {})).toBeUndefined()
  expect(await s.push.resolve('phone', { route: s.route, ticket: second!.ticket }, () => {})).toMatchObject({
    sessionId: 'second-session',
    id: 'question-B',
    kind: 'question',
  })
})

it('delivers privacy-preserving Session Ready and failure alerts when completions are enabled and rechecks privacy on tap', async () => {
  const s = scenario()
  // Historical settlement before opt-in must not replay.
  s.addSettlement({
    eventId: 'cmp:old:r0',
    sessionId: 'old-session',
    kind: 'completed',
    private: false,
    scope: 'view',
  })
  await s.register(undefined, true)
  s.pending.length = 0
  await s.push.flush()
  expect(s.messages).toHaveLength(0)

  s.addSettlement({
    eventId: 'cmp:ready-session:r1',
    sessionId: 'ready-session',
    kind: 'completed',
    private: false,
    scope: 'view',
  })
  s.addSettlement({
    eventId: 'fld:failed-session',
    sessionId: 'failed-session',
    kind: 'failed',
    private: false,
    scope: 'view',
  })
  await s.push.flush()
  await s.push.flush()
  expect(s.messages).toHaveLength(2)
  expect(s.messages[0]).toMatchObject({ kind: 'alert', token: s.token, attention: 'completed' })
  expect(s.messages[1]).toMatchObject({ kind: 'alert', token: s.token, attention: 'failed' })
  expect(applePayload(s.messages[0]!, 100)).toEqual({
    aps: {
      alert: { title: '会话已完成', body: '一个会话已完成，点按查看结果。' },
      sound: 'default',
      'thread-id': `latch.${s.route}.ready`,
      'interruption-level': 'active',
      'relevance-score': 0.65,
      category: 'latch.session.ready',
      badge: 3,
    },
    route: s.route,
    ticket: s.messages[0]!.ticket,
  })
  expect(applePayload(s.messages[1]!, 100)).toEqual({
    aps: {
      alert: { title: '执行异常', body: '一个会话需要你查看。' },
      sound: 'default',
      'thread-id': `latch.${s.route}.problem`,
      'interruption-level': 'time-sensitive',
      'relevance-score': 0.85,
      category: 'latch.session.problem',
      badge: 3,
    },
    route: s.route,
    ticket: s.messages[1]!.ticket,
  })

  expect(await s.push.resolve('phone', { route: s.route, ticket: s.messages[0]!.ticket }, () => {})).toMatchObject({
    sessionId: 'ready-session',
    id: 'cmp:ready-session:r1',
    kind: 'completed',
  })

  // If the session turns private and the phone lacks private dataScope, resolving the ticket refuses to disclose it.
  s.privateNow.add('ready-session')
  expect(await s.push.resolve('phone', { route: s.route, ticket: s.messages[0]!.ticket }, () => {})).toBeUndefined()
})

it('supports independent completion vs failure switches, closed-vocabulary detail, and strips detail for private sessions', async () => {
  const s = scenario()
  s.access.get('phone')!.private = true
  await s.register(undefined, false, true)
  s.pending.length = 0

  // Completed session should be skipped because completions=false.
  s.addSettlement({
    eventId: 'cmp:skip:r1',
    sessionId: 'done-session',
    kind: 'completed',
    private: false,
    scope: 'view',
    detail: 'schedule-result',
  })
  // Public failure keeps closed-vocabulary detail.
  s.addSettlement({
    eventId: 'fld:login:r1',
    sessionId: 'login-session',
    kind: 'failed',
    private: false,
    scope: 'view',
    detail: 'login-required',
  })
  // Private failure strips detail back to generic wording.
  s.addSettlement({
    eventId: 'fld:priv:r1',
    sessionId: 'priv-session',
    kind: 'failed',
    private: true,
    scope: 'view',
    detail: 'process-exited',
  })
  await s.push.flush()
  await s.push.flush()

  expect(s.messages).toHaveLength(2)
  expect(applePayload(s.messages[0]!, 100).aps).toMatchObject({
    alert: { title: '需要重新登录', body: '一个会话需要重新登录才能继续。' },
    'interruption-level': 'time-sensitive',
    'relevance-score': 0.85,
    category: 'latch.session.problem',
    badge: 3,
  })
  expect(applePayload(s.messages[1]!, 100).aps).toMatchObject({
    alert: { title: '执行异常', body: '一个会话需要你查看。' },
    'interruption-level': 'time-sensitive',
    'relevance-score': 0.85,
    category: 'latch.session.problem',
    badge: 3,
  })
})

it('respects badgeMode (all / urgent / off) and omits model/Latch prefixes from fallback APNs alerts', async () => {
  const s = scenario()
  s.access.get('phone')!.private = true
  await s.register(undefined, true, true, 'all')
  s.pending.length = 0

  s.addSettlement({
    eventId: 'cmp:codex:r1',
    sessionId: 'codex-session',
    kind: 'completed',
    private: false,
    scope: 'view',
    agent: 'codex',
  })
  s.addSettlement({
    eventId: 'cmp:priv:r1',
    sessionId: 'priv-codex',
    kind: 'completed',
    private: true,
    scope: 'view',
    agent: 'codex',
  })
  await s.push.flush()
  await s.push.flush()

  expect(s.messages).toHaveLength(2)
  expect(s.messages[0]!.agent).toBeUndefined()
  expect(applePayload(s.messages[0]!, 100).aps).toMatchObject({
    alert: { title: '会话已完成', body: '一个会话已完成，点按查看结果。' },
    category: 'latch.session.ready',
    'relevance-score': 0.65,
    badge: 2,
  })
  expect(applePayload(s.messages[1]!, 100).aps).toMatchObject({
    alert: { title: '会话已完成', body: '一个会话已完成，点按查看结果。' },
    badge: 2,
  })

  // Switching badgeMode to `off` sends badge: 0 even with completed & failed alerts.
  await s.register(undefined, true, true, 'off')
  s.addSettlement({
    eventId: 'cmp:quiet:r2',
    sessionId: 'quiet-session',
    kind: 'completed',
    private: false,
    scope: 'view',
  })
  await s.push.flush()
  expect(applePayload(s.messages[2]!, 100).aps).toMatchObject({ badge: 0 })
})

it('keeps pushing the decisions a partial list has, and ends only what that list speaks for', async () => {
  const s = scenario()
  s.pending.push({ sessionId: 'second-session', kind: 'question', id: 'question-B', private: false, scope: 'run' })
  // One session of a Harness could not be read: the list has every other.
  s.listing.partial = { present: new Set(['sensitive-session-name', 'second-session']), held: new Set(['unreadable-session']) }
  await s.register()
  await s.push.flush()
  await s.push.flush()
  expect(s.messages.map(message => [message.kind, message.attention])).toEqual([
    ['start', 'approval'],
    ['start', 'question'],
    ['badge', 'completed'],
  ])
  expect(s.messages[2]).toMatchObject({ kind: 'badge', badge: 2 })
  const [first, second] = s.messages
  const updateA = randomBytes(32).toString('hex')
  const updateB = randomBytes(32).toString('hex')
  await s.push.change('phone', { route: s.route, ticket: first!.ticket, update: updateA }, () => {})
  await s.push.change('phone', { route: s.route, ticket: second!.ticket, update: updateB }, () => {})
  // Settled on the Mac: its session is one the list speaks for, so it ends (partial list does not lower badge prematurely).
  s.settled.add('decision-A')
  await s.push.flush()
  expect(s.messages[3]).toMatchObject({ kind: 'end', token: updateA, ticket: first!.ticket })
  // A Harness not listed at all: its session's question is absent, but nothing says it is over.
  s.pending.splice(
    s.pending.findIndex(item => item.id === 'question-B'),
    1,
  )
  s.listing.partial = { present: new Set(['sensitive-session-name']) }
  await s.push.flush()
  expect(s.messages).toHaveLength(4)
  // A whole list that no longer has it: now it ends.
  delete s.listing.partial
  await s.push.flush()
  expect(s.messages[4]).toMatchObject({ kind: 'end', token: updateB, ticket: second!.ticket })
  expect(s.messages[5]).toMatchObject({ kind: 'badge', badge: 0 })
})

it('skips pushing settlements whose session already resumed running and deduplicates APNs badge counts across multi-turn sessions', async () => {
  const s = scenario()
  await s.register(undefined, true, true, 'all')
  s.pending.length = 0

  // Session A settled turn 1, then immediately resumed running (`active: false`) before flush -> must NOT push a stale completion alert!
  s.addSettlement({
    eventId: 'rdy:sess-a:r1',
    sessionId: 'sess-a',
    kind: 'completed',
    active: false,
    private: false,
    scope: 'view',
  })
  await s.push.flush()
  expect(s.messages).toHaveLength(0)

  // Session B completes turn 1 (`active: true`) -> pushed with badge 1.
  s.addSettlement({
    eventId: 'rdy:sess-b:r1',
    sessionId: 'sess-b',
    kind: 'completed',
    active: true,
    private: false,
    scope: 'view',
  })
  await s.push.flush()
  expect(s.messages).toHaveLength(1)
  expect(applePayload(s.messages[0]!, 100).aps).toMatchObject({ badge: 1 })

  // Session B runs turn 2 (`rdy:sess-b:r1` becomes `active: false`) and settles turn 2 (`rdy:sess-b:r2`, `active: true`).
  // Badge stays 1 (one unread finished session, never 2 for two turns of the same session!).
  s.settlements[1]!.active = false
  s.addSettlement({
    eventId: 'rdy:sess-b:r2',
    sessionId: 'sess-b',
    kind: 'completed',
    active: true,
    private: false,
    scope: 'view',
  })
  await s.push.flush()
  expect(s.messages).toHaveLength(2)
  expect(applePayload(s.messages[1]!, 100).aps).toMatchObject({ badge: 1 })
})

it('does not swallow completions after Host restart resets notification sequence to 1 and deduplicates already delivered events', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'latch-test-push-restart-'))
  try {
    const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const identity = join(dir, 'identity')
    await mkdir(identity, { mode: 0o700 })
    await writeFile(
      join(identity, 'apns.json'),
      JSON.stringify({
        environment: 'sandbox',
        teamId: 'ABCDEFGHIJ',
        keyId: '1234567890',
        privateKey: keys.privateKey.export({ format: 'pem', type: 'pkcs8' }),
      }),
      { mode: 0o600 },
    )
    const delivered: AppleMessage[] = []
    let seq = 14
    let items: SettlementPush[] = []
    const openPush = async () => {
      const instance = new NativePush(
        {
          pending: async () => [],
          active: () => ({ private: true, scopes: ['view', 'run'] }),
          settledApproval: () => false,
          settlements: () => ({ sequence: seq, items }),
        },
        async message => {
          delivered.push(message)
          return 'accepted'
        },
        randomBytes(32),
        {},
        async () => {},
      )
      instances.push(instance)
      return instance
    }
    const push = await openPush()
    const route = randomUUID()
    const token = randomBytes(32).toString('hex')
    await push.change('phone', { route, token, completions: true, failures: true }, () => {})
    // Deliver seq 15 before simulated Host restart.
    seq = 15
    items = [{ seq: 15, eventId: 'cmp:before:r1', sessionId: 's1', kind: 'completed', private: false, scope: 'view' }]
    await push.flush()
    expect(delivered).toHaveLength(1)

    // Simulate Host restart: HostNotificationHub sequence resets to 1 (less than saved watermark 15)!
    seq = 2
    items = [
      // Duplicate eventId from before restart must be skipped.
      { seq: 1, eventId: 'cmp:before:r1', sessionId: 's1', kind: 'completed', private: false, scope: 'view' },
      // Brand new completion after restart MUST be delivered instead of swallowed!
      { seq: 2, eventId: 'cmp:after:r1', sessionId: 's2', kind: 'completed', private: false, scope: 'view' },
    ]
    await push.flush()
    expect(delivered).toHaveLength(2)
    expect(delivered[1]).toMatchObject({ kind: 'alert', attention: 'completed' })

    // Window-exempt token rotation updates token only when route matches and preserves subscription preferences.
    const nextToken = randomBytes(32).toString('hex')
    await expect(push.refreshToken('phone', { route: randomUUID(), token: nextToken }, () => {})).rejects.toThrow()
    await push.refreshToken('phone', { route, token: nextToken }, () => {})
    seq = 3
    items.push({ seq: 3, eventId: 'cmp:rotated:r1', sessionId: 's3', kind: 'completed', private: false, scope: 'view' })
    await push.flush()
    expect(delivered).toHaveLength(3)
    expect(delivered[2]!.token).toBe(nextToken)

    // Test push updates health summary.
    const testResult = await push.sendTest('phone')
    expect(testResult).toEqual({ ok: true, delivery: 'accepted' })
    expect(push.health('phone')).toMatchObject({
      subscribedDevices: 1,
      deviceSubscribed: true,
      lastStatus: 'ok',
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

it('reuses one persistent HTTP/2 session across multiple pushes, uses tiered 24h TTL for completions, and supports relay-bridge mode', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'latch-test-apple-pool-'))
  const server = createServer()
  try {
    const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const identity = join(dir, 'identity')
    await mkdir(identity, { mode: 0o700 })
    await writeFile(
      join(identity, 'apns.json'),
      JSON.stringify({
        environment: 'sandbox',
        teamId: 'ABCDEFGHIJ',
        keyId: '1234567890',
        privateKey: keys.privateKey.export({ format: 'pem', type: 'pkcs8' }),
      }),
      { mode: 0o600 },
    )
    const receivedHeaders: IncomingHttpHeaders[] = []
    server.on('stream', (stream, headers) => {
      receivedHeaders.push(headers)
      stream.resume()
      stream.on('end', () => {
        stream.respond({ ':status': 200 })
        stream.end()
      })
    })
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('test listener unavailable')
    let dials = 0
    const local: typeof connect = () => {
      dials++
      return connect('http://127.0.0.1:' + address.port)
    }
    const send = await appleSender(dir, local)
    expect(send?.mode).toBe('direct')
    const token = randomBytes(32).toString('hex')
    const before = Math.floor(Date.now() / 1000)
    expect(
      await send!(
        { kind: 'alert', attention: 'completed', token, route: randomUUID(), ticket: randomBytes(16).toString('hex') },
        new AbortController().signal,
      ),
    ).toBe('accepted')
    expect(
      await send!(
        { kind: 'alert', attention: 'approval', token, route: randomUUID(), ticket: randomBytes(16).toString('hex') },
        new AbortController().signal,
      ),
    ).toBe('accepted')
    send?.close?.()
    // Two pushes must share ONE single persistent HTTP/2 session!
    expect(dials).toBe(1)
    const expCompleted = Number(receivedHeaders[0]!['apns-expiration'])
    const expApproval = Number(receivedHeaders[1]!['apns-expiration'])
    expect(expCompleted - before).toBeGreaterThanOrEqual(86_390)
    expect(expApproval - before).toBeGreaterThanOrEqual(3_590)
    expect(expApproval - before).toBeLessThan(86_000)

    // Relay Push Bridge mode forwards closed-vocabulary payload to POST /v1/push with Bearer auth.
    const bridgeDir = await mkdtemp(join(tmpdir(), 'latch-test-bridge-push-'))
    try {
      await mkdir(join(bridgeDir, 'identity'), { mode: 0o700 })
      const bridgeToken = 'b'.repeat(40)
      await writeFile(
        join(bridgeDir, 'identity', 'apns.json'),
        JSON.stringify({ mode: 'relay-bridge', url: 'https://relay.example/', token: bridgeToken }),
        { mode: 0o600 },
      )
      const calls: Array<{ url: string; redirect?: RequestRedirect; auth: string | null; body: Record<string, unknown> }> = []
      const fakeFetch = vi.fn(async (input: string, init?: RequestInit) => {
        const headers = new Headers(init?.headers)
        calls.push({ url: input, redirect: init?.redirect, auth: headers.get('authorization'), body: JSON.parse(String(init?.body)) })
        return new Response(JSON.stringify({ delivery: calls.length === 2 ? 'invalid-token' : 'accepted' }), { status: 200 })
      })
      const bridgeSend = await appleSender(bridgeDir, connect, fakeFetch)
      expect(bridgeSend?.mode).toBe('relay-bridge')
      expect(
        await bridgeSend!(
          { kind: 'alert', attention: 'completed', token, route: randomUUID(), ticket: randomBytes(16).toString('hex'), badge: 1 },
          new AbortController().signal,
        ),
      ).toBe('accepted')
      expect(
        await bridgeSend!(
          { kind: 'alert', attention: 'failed', token, route: randomUUID(), ticket: randomBytes(16).toString('hex') },
          new AbortController().signal,
        ),
      ).toBe('invalid')
      expect(
        await bridgeSend!(
          {
            kind: 'start',
            attention: 'approval',
            token,
            route: randomUUID(),
            ticket: randomBytes(16).toString('hex'),
            approvalPreview: { approvalOperation: 'runCommand', approvalCommand: 'pnpm test' },
            approvalSession: 'C'.repeat(64),
          },
          new AbortController().signal,
        ),
      ).toBe('accepted')
      expect(
        await bridgeSend!(
          { kind: 'end', attention: 'approval', token, route: randomUUID(), ticket: randomBytes(16).toString('hex') },
          new AbortController().signal,
        ),
      ).toBe('accepted')
      expect(calls[0]!.url).toBe('https://relay.example/v1/push')
      expect(calls[0]!.redirect).toBe('error')
      expect(calls[0]!.auth).toBe(`Bearer ${bridgeToken}`)
      expect(calls[0]!.body).toMatchObject({ kind: 'alert', attention: 'completed', deviceToken: token, ttlSeconds: 86_400, badge: 1 })
      expect(calls[2]!.body).toMatchObject({
        kind: 'live-activity-start',
        attention: 'approval',
        deviceToken: token,
        ttlSeconds: 3_600,
        approvalPreview: { approvalOperation: 'runCommand', approvalCommand: 'pnpm test' },
        approvalSession: 'C'.repeat(64),
      })
      expect(calls[3]!.body).toMatchObject({ kind: 'live-activity-end', deviceToken: token, ttlSeconds: 300 })
      expect(calls[3]!.body.attention).toBeUndefined()
    } finally {
      await rm(bridgeDir, { recursive: true, force: true })
    }
  } finally {
    await new Promise<void>(done => server.close(() => done()))
    await rm(dir, { recursive: true, force: true })
  }
})

it('seals non-private alert titles for NSE, resets restart watermarks on instanceId change even above old watermark, syncs badge drops silently, and supports custom apns topic', async () => {
  const key = randomBytes(32)
  const delivered: AppleMessage[] = []
  let instanceId = 'host-inst-1'
  let seq = 2
  const pending: PendingPush[] = []
  let settlements: SettlementPush[] = []
  const push = new NativePush(
    {
      pending: async () => pending,
      active: () => ({ private: true, scopes: ['view', 'run', 'approve:standard'] }),
      settledApproval: () => false,
      settlements: () => ({ instanceId, sequence: seq, items: settlements }),
    },
    async message => {
      delivered.push(message)
      return 'accepted'
    },
    randomBytes(32),
    {},
    async () => {},
  )
  instances.push(push)
  const route = randomUUID()
  const token = randomBytes(32).toString('hex')
  await push.change(
    'phone',
    { route, token, previewKey: key.toString('base64'), completions: true, failures: true, badgeMode: 'all' },
    () => {},
  )

  // 1. Public completion carries AES-GCM sealed title + latest reply excerpt (`mutable-content: 1`); private stays generic.
  const openAlert = (msg: AppleMessage) => {
    const payload = applePayload(msg, 100) as Record<string, unknown>
    const raw = payload.alertSession as string
    expect(raw.length).toBeLessThanOrEqual(768)
    const bytes = Buffer.from(raw, 'base64')
    const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
    decipher.setAAD(Buffer.from(`latch-ios-alert-session:v1\n${route}\n${msg.ticket}`))
    decipher.setAuthTag(bytes.subarray(-16))
    return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString('utf8')) as {
      title: string
      excerpt?: string
    }
  }
  settlements = [
    {
      seq: 3,
      eventId: 'rdy:pub-1:r1',
      sessionId: 'pub-1',
      kind: 'completed',
      active: true,
      private: false,
      scope: 'view',
      agent: 'codex',
      sessionTitle: '修复 iOS 通知中心读秒 sk-' + 'x'.repeat(24),
      projectName: 'latch',
      excerpt: '### 完成\n已移除模型与项目前缀，sk-' + 'y'.repeat(24) + ' 不会泄露。',
    },
    {
      seq: 4,
      eventId: 'rdy:priv-1:r1',
      sessionId: 'priv-1',
      kind: 'completed',
      active: true,
      private: true,
      scope: 'view',
      agent: 'codex',
      sessionTitle: '私有 Agent 指令',
      projectName: 'secret-proj',
      excerpt: '私密最新回复绝不封入推送',
    },
    {
      seq: 5,
      eventId: 'rdy:cjk-long:r1',
      sessionId: 'cjk-long',
      kind: 'completed',
      active: true,
      private: false,
      scope: 'view',
      sessionTitle: '超长中文标题'.repeat(20),
      excerpt: '这是一段很长的中文最新回复内容用于验证字节预算截断效果'.repeat(8),
    },
    {
      seq: 6,
      eventId: 'err:fail-1:r1',
      sessionId: 'fail-1',
      kind: 'failed',
      detail: 'process-exited',
      active: true,
      private: false,
      scope: 'view',
      sessionTitle: 'Fix Copilot Harness Error',
      excerpt: '正在准备运行验证命令',
    },
  ]
  seq = 6
  await push.flush()
  expect(delivered).toHaveLength(4)

  const pubPayload = applePayload(delivered[0]!, 100) as Record<string, unknown>
  expect(pubPayload.aps).toMatchObject({ 'mutable-content': 1, badge: 4 })
  expect(pubPayload.alertSession).toBeTypeOf('string')
  expect(JSON.stringify(pubPayload)).not.toContain('修复 iOS 通知中心读秒')
  expect(JSON.stringify(pubPayload)).not.toContain('sk-xxxx')
  expect(JSON.stringify(pubPayload)).not.toContain('sk-yyyy')
  expect(openAlert(delivered[0]!)).toEqual({
    title: '修复 iOS 通知中心读秒 [redacted]',
    excerpt: '完成 已移除模型与项目前缀，[redacted] 不会泄露。',
  })

  const privPayload = applePayload(delivered[1]!, 100)
  expect(privPayload.aps).not.toHaveProperty('mutable-content')
  expect(privPayload).not.toHaveProperty('alertSession')
  expect(privPayload.aps).toMatchObject({ badge: 4 })

  // Long CJK title + excerpt stay strictly within 768-char relay wire limit and both end cleanly with `…`.
  const cjkDetails = openAlert(delivered[2]!)
  expect([...cjkDetails.title].length).toBeLessThanOrEqual(80)
  expect(cjkDetails.title.endsWith('…')).toBe(true)
  expect(cjkDetails.excerpt?.endsWith('…')).toBe(true)

  // Failed settlement with excerpt prefixes the failure label so it is never mistaken for a completion.
  expect(openAlert(delivered[3]!)).toEqual({
    title: 'Fix Copilot Harness Error',
    excerpt: '进程异常退出：正在准备运行验证命令',
  })

  // Question alerts without Live Activities also seal the session title and sanitized question prompt.
  pending.push({
    sessionId: 'ask-1',
    id: 'q-1',
    kind: 'question',
    private: false,
    scope: 'run',
    sessionPreview: { title: 'Confirm Migration' },
    excerpt: '是否把 **schema** 同步到生产库？',
  })
  await push.flush()
  expect(delivered).toHaveLength(5)
  expect(openAlert(delivered[4]!)).toEqual({
    title: 'Confirm Migration',
    excerpt: '是否把 schema 同步到生产库？',
  })
  pending.length = 0

  // 2. Opening all sessions on Mac (`opened: true`) triggers ONE silent badge-sync push (`aps: { badge: 0 }`) and stops.
  for (const item of settlements) item.opened = true
  await push.flush()
  await push.flush()
  expect(delivered).toHaveLength(6)
  expect(delivered[5]).toMatchObject({ kind: 'badge', badge: 0 })
  expect(applePayload(delivered[5]!, 100)).toEqual({ aps: { badge: 0 } })

  // 3. Host restart (`instanceId` changes) with a burst reaching `seq = 7` (>= old watermark 6!) still delivers seq 1!
  instanceId = 'host-inst-2'
  seq = 7
  settlements = [
    { seq: 1, eventId: 'rdy:after-restart:r1', sessionId: 'after-1', kind: 'completed', active: true, private: false, scope: 'view' },
  ]
  await push.flush()
  expect(delivered).toHaveLength(7)
  expect(delivered[6]).toMatchObject({ kind: 'alert', attention: 'completed', badge: 1 })

  // 4. Custom `topic` in apns.json overrides hardcoded `codes.latch.ios` for direct APNs and silent badge pushes.
  const dir = await mkdtemp(join(tmpdir(), 'latch-test-custom-topic-'))
  const server = createServer()
  try {
    const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const identity = join(dir, 'identity')
    await mkdir(identity, { mode: 0o700 })
    await writeFile(
      join(identity, 'apns.json'),
      JSON.stringify({
        environment: 'sandbox',
        teamId: 'ABCDEFGHIJ',
        keyId: '1234567890',
        topic: 'com.custom.latch.ios',
        privateKey: keys.privateKey.export({ format: 'pem', type: 'pkcs8' }),
      }),
      { mode: 0o600 },
    )
    const headersSeen: IncomingHttpHeaders[] = []
    server.on('stream', (stream, headers) => {
      headersSeen.push(headers)
      stream.resume()
      stream.on('end', () => {
        stream.respond({ ':status': 200 })
        stream.end()
      })
    })
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('test listener unavailable')
    const send = await appleSender(dir, () => connect('http://127.0.0.1:' + address.port))
    expect(
      await send!(
        { kind: 'badge', attention: 'completed', token, route, ticket: randomBytes(16).toString('hex'), badge: 0 },
        new AbortController().signal,
      ),
    ).toBe('accepted')
    send?.close?.()
    expect(headersSeen[0]).toMatchObject({
      'apns-topic': 'com.custom.latch.ios',
      'apns-push-type': 'alert',
      'apns-priority': '5',
      'apns-collapse-id': `badge:${route}`,
    })
  } finally {
    await new Promise<void>(done => server.close(() => done()))
    await rm(dir, { recursive: true, force: true })
  }

  // 5. Mid-flight settlement with sealed alertSession is aborted immediately by `sweep()` if the session turns private.
  let flippedPrivate = false
  let abortedMidFlight = false
  let markFlightStarted!: () => void
  const flightStarted = new Promise<void>(resolve => {
    markFlightStarted = resolve
  })
  let sweepSeq = 0
  let sweepItems: SettlementPush[] = []
  const sweepPush = new NativePush(
    {
      active: () => ({ scopes: ['view', 'run'], private: false }),
      pending: async () => [],
      settledApproval: () => false,
      privateNow: id => id === 'ses-turn-priv' && flippedPrivate,
      settlements: () => ({ instanceId: 'inst-sweep', sequence: sweepSeq, items: sweepItems }),
    },
    async (_message, signal) => {
      markFlightStarted()
      await new Promise<void>(resolve => {
        signal.addEventListener('abort', () => {
          abortedMidFlight = true
          resolve()
        })
      })
      return 'retry'
    },
    randomBytes(32),
    {},
    async () => {},
  )
  instances.push(sweepPush)
  await sweepPush.change(
    'dev_sweep',
    {
      token,
      route,
      previewKey: key.toString('base64'),
      completions: true,
      badgeMode: 'all',
    },
    () => {},
  )
  sweepSeq = 1
  sweepItems = [
    {
      seq: 1,
      eventId: 'rdy:ses-turn-priv:r1',
      sessionId: 'ses-turn-priv',
      kind: 'completed',
      active: true,
      private: false,
      scope: 'view',
      sessionTitle: '后来变私密的会话',
    },
  ]
  const flushing = sweepPush.flush()
  await flightStarted
  flippedPrivate = true
  sweepPush.sweep()
  await flushing
  expect(abortedMidFlight).toBe(true)
})

it('still withdraws opened settled tickets and lowers badge after completions/failures are toggled off', async () => {
  const s = scenario()
  s.pending.length = 0
  await s.push.change('phone', { route: s.route, token: s.token, completions: true, badgeMode: 'all', withdraw: true }, () => {})
  await s.push.flush()

  const done = s.addSettlement({ eventId: 'rdy:s-toggle:r1', sessionId: 's-toggle', kind: 'completed', private: false, scope: 'view' })
  await s.push.flush()
  expect(s.messages).toHaveLength(1)
  expect(s.messages[0]).toMatchObject({ kind: 'alert', attention: 'completed', badge: 1 })
  const deliveredTicket = s.messages[0]!.ticket

  // User turns off completions, then opens the session on Mac: Host must still withdraw the prior ticket and lower badge to 0.
  await s.push.change(
    'phone',
    { route: s.route, token: s.token, completions: false, failures: false, badgeMode: 'all', withdraw: true },
    () => {},
  )
  done.opened = true
  await s.push.flush()
  expect(s.messages).toHaveLength(2)
  expect(s.messages[1]).toMatchObject({ kind: 'dismiss', dismiss: [deliveredTicket], badge: 0 })
})

it('defaults omitted badgeMode to all, counts all active feed completions beyond settledTickets, and respects urgent mode', async () => {
  const s = scenario()
  s.pending.length = 0
  // Legacy subscription without explicit `badgeMode`: completed alert must still carry badge >= 1, never 0.
  await s.push.change('phone', { route: s.route, token: s.token, completions: true }, () => {})
  s.addSettlement({ eventId: 'rdy:legacy-1:r1', sessionId: 'legacy-1', kind: 'completed', private: false, scope: 'view' })
  await s.push.flush()
  expect(s.messages).toHaveLength(1)
  expect(applePayload(s.messages[0]!, 100).aps).toMatchObject({ badge: 1 })

  // 18 unread completed sessions already active in feed (exceeding the 16-entry settledTickets cap).
  for (let i = 2; i <= 18; i++) {
    s.addSettlement({ eventId: `rdy:legacy-${i}:r1`, sessionId: `legacy-${i}`, kind: 'completed', private: false, scope: 'view' })
  }
  await s.push.flush()
  expect(s.messages.at(-1)).toMatchObject({ kind: 'alert', attention: 'completed', badge: 18 })

  // Switching to `urgent` excludes completed sessions from badge while keeping failures and pending decisions.
  await s.push.change('phone', { route: s.route, token: s.token, completions: true, failures: true, badgeMode: 'urgent' }, () => {})
  await s.push.flush()
  expect(s.messages.at(-1)).toMatchObject({ kind: 'badge', badge: 0 })
  s.addSettlement({ eventId: 'err:urgent-fail:r1', sessionId: 'urgent-fail', kind: 'failed', private: false, scope: 'view' })
  await s.push.flush()
  expect(s.messages.at(-1)).toMatchObject({ kind: 'alert', attention: 'failed', badge: 1 })
})

it('syncs completions, failures, badgeMode, and withdraw via window-exempt refreshToken without violating route or key boundaries', async () => {
  const s = scenario()
  s.pending.length = 0
  // Pre-existing settlement before enabling must not trigger an unsolicited alert when opting in via refreshToken.
  s.addSettlement({ eventId: 'rdy:pre-existing:r1', sessionId: 'pre-existing', kind: 'completed', private: false, scope: 'view' })
  await s.push.change('phone', { route: s.route, token: s.token, start: s.start, badgeMode: 'off' }, () => {})
  await s.push.flush()
  expect(s.messages).toHaveLength(0)

  // Window-exempt refreshToken updates preferences and widens badgeMode off -> all, syncing the active badge count.
  await s.push.refreshToken(
    'phone',
    {
      route: s.route,
      token: s.token,
      start: s.start,
      completions: false,
      failures: true,
      badgeMode: 'all',
      withdraw: true,
    },
    () => {},
  )
  await s.push.flush()
  expect(s.messages).toHaveLength(1)
  expect(s.messages[0]).toMatchObject({ kind: 'badge', badge: 1 })

  // A new completion with `completions: false` and `badgeMode: 'all'` raises the badge silently without sending an alert.
  s.addSettlement({ eventId: 'rdy:quiet-done:r1', sessionId: 'quiet-done', kind: 'completed', private: false, scope: 'view' })
  await s.push.flush()
  expect(s.messages).toHaveLength(2)
  expect(s.messages[1]).toMatchObject({ kind: 'badge', badge: 2 })

  // Mismatched route is still rejected on refreshToken.
  await expect(s.push.refreshToken('phone', { route: randomUUID(), token: s.token, badgeMode: 'off' }, () => {})).rejects.toThrow()
})

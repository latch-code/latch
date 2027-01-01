import { spawn } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { createTransportCertificate } from '@latch-code/link-client'
import { nodeCrypto } from '@latch-code/link-client/crypto'
import { ascii, concat, field, hex, routeId, uint } from '@latch-code/link-wire'
import { FAKE_ACP_AGENT, androidFixturePath, androidToolchainEnv, buildAndroidFixture, resolveAndroidJavaHome } from '@latch-code/testkit'
import { loadOrCreateHostIdentity } from '../src/identity.ts'
import { NativeNetwork } from '../src/native-network.ts'
import { startTestHost } from './helpers/host.ts'
import { mixedProjectProposal } from './helpers/project-proposal.ts'

const inspectionMessage = (runId: string) => ({
  role: 'tool',
  id: 'read',
  state: 'completed',
  toolName: 'mcp__latch-browser__inspect_code_session',
  text: JSON.stringify({
    source: 'Host Code session: read-only inspection data',
    status: 'ok',
    part: 'summary',
    runId,
    sessionId: 'one',
    project: { id: 'shared' },
    updatedAt: '2026-12-03T23:00:00Z',
  }),
})

const root = fileURLToPath(new URL('../../../', import.meta.url))
const hasJdk = Boolean(resolveAndroidJavaHome())

async function invokeAndroid(input: Record<string, unknown>, timeoutMs = 45_000): Promise<Record<string, unknown>> {
  const binary = androidFixturePath()
  return new Promise((done, reject) => {
    const child = spawn(binary, [], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: androidToolchainEnv(),
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`Android fixture timed out after ${timeoutMs}ms: ${stderr}`))
    }, timeoutMs)
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
      if (stdout.length > 4 * 1024 * 1024) child.kill('SIGKILL')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(0, 8192)
    })
    child.once('error', error => {
      clearTimeout(timer)
      reject(error)
    })
    child.once('close', code => {
      clearTimeout(timer)
      if (code !== 0) reject(new Error(stderr.trim() || `Android fixture exited with code ${code}`))
      else {
        try {
          done(JSON.parse(stdout) as Record<string, unknown>)
        } catch {
          reject(new Error(`Android fixture returned invalid JSON: ${stdout.slice(0, 400)}`))
        }
      }
    })
    child.stdin.end(JSON.stringify(input))
  })
}

describe.skipIf(!hasJdk)('Kotlin Android native wire, streaming projection, and Host interoperability', () => {
  beforeAll(async () => {
    if (!existsSync(androidFixturePath())) {
      await buildAndroidFixture()
    }
  }, 600_000)

  it('keeps Android Harness answer bodies out of the index and updates a same-text steering receipt', async () => {
    const messages = [
      { id: 'm1', role: 'user', text: 'Test' },
      { id: 'm2', role: 'user', text: 'More', steered: true, steerDelivery: 'pending' },
      { id: 'm3', role: 'assistant', text: 'Which?', suggestedQuestions: [{ title: 'Which?', options: ['One', 'Two'] }] },
      { id: 'm4', role: 'assistant', text: 'Test the answer', proposedPlan: true },
    ]
    for (const answer of [
      { requestId: 'original', answers: [{ questionId: 'q0', optionIds: ['blue'], other: 'Add a test' }] },
      { requestId: 'original', answers: [], decline: true },
    ]) {
      expect(await invokeAndroid({ operation: 'harnessQuestions', messages, answer })).toEqual({
        updated: true,
        delivery: 'not-delivered',
        choice: 'One',
        plan: true,
        locked: true,
        retry: answer,
        mismatch: true,
      })
    }
  })

  it('preserves original Android outbox and cursor timestamps including same-millisecond saves', async () => {
    expect(await invokeAndroid({ operation: 'outboxTimes' })).toEqual({
      controls: true,
      writes: true,
      indexes: true,
      cursors: true,
      sameRequest: true,
      legacy: true,
    })
  })

  it('ties the Android source links to completed tool results and replaces same-length, newer receipts', async () => {
    const user = { role: 'user', id: 'ask', text: 'Progress?' }
    const list = {
      role: 'tool',
      id: 'list',
      state: 'completed',
      toolName: 'list_project_sessions',
      text: JSON.stringify({
        source: 'Host Code project sessions: summary data',
        status: 'ok',
        project: { id: 'shared' },
        sessions: [{ sessionId: 'one' }, { sessionId: 'two' }],
      }),
    }
    const args = {
      operation: 'sessionEvidence',
      messages: [user, inspectionMessage('next'), list],
      candidates: [
        {},
        { projectCoordinatorOf: {} },
        { agent: {} },
        { roomOf: {} },
        { agentPrivate: true },
        { personal: {} },
        { origin: {} },
        { automationId: 'tick' },
      ],
    }
    const repeats = [list, { ...list, id: 'list2' }, { ...list, id: 'list3' }, { ...list, id: 'list4' }]
    const valid = {
      ...args,
      messages: [user, inspectionMessage('next'), ...repeats],
      revised: [user, inspectionMessage('past'), ...repeats],
    }
    expect(await invokeAndroid(valid)).toEqual({
      replaced: true,
      stable: true,
      eligible: [true, false, false, false, false, false, false, false],
      sessions: [
        { id: 'one', part: 'summary', changed: true },
        { id: 'two', part: 'listed', changed: false },
      ],
    })
    expect(
      await invokeAndroid({ ...args, revised: [user, { ...list, role: 'assistant' }, { ...inspectionMessage('next'), state: 'failed' }] }),
    ).toMatchObject({ sessions: [] })
  })

  it('keeps body-only updates out of Android Harness cards and drops stale projections after a new answer or window', async () => {
    const frame = {
      summary: { id: 'session', status: 'running' },
      messages: [{ id: 'steer', role: 'user', text: 'Check', steered: true, steerDelivery: 'pending' }],
      questions: [{ id: 'first', prompt: 'A' }],
      cursor: 4,
    }
    const delivered = { ...frame, messages: [{ ...frame.messages[0], steerDelivery: 'consumed' }] }
    expect(
      await invokeAndroid({
        operation: 'questionProjection',
        frames: [
          frame,
          { ...frame, liveText: 'working', cursor: 5 },
          delivered,
          { ...delivered, questions: [{ id: 'other', prompt: 'B' }] },
        ],
      }),
    ).toEqual({ bodyOnly: true, received: true, isolated: true, liveWins: true })
  })

  it('matches shared link-v1 knock, serverBinding, outer-pad-v2, HKDF pairing, P-256 verification and hostProof vectors', async () => {
    const vectors = JSON.parse(await readFile(join(root, 'packages/testkit/vectors/link-v1.json'), 'utf8')) as {
      knock: string
      serverBinding: string
      pairing: { knockSecret: string }
      nativeVerification: { text: string; recoverySecret: string }
      outerRelayV2: { knock: string; serverBinding: string }
      relayId: string
      routePub: string
    }

    expect(await invokeAndroid({ ...vectors, operation: 'vectors' })).toEqual({
      knock: vectors.knock,
      serverBinding: vectors.serverBinding,
      knockSecret: vectors.pairing.knockSecret,
      verificationText: vectors.nativeVerification.text,
      recoverySecret: vectors.nativeVerification.recoverySecret,
      verified: true,
    })

    const outerV2 = await invokeAndroid({ ...vectors, operation: 'vectors', binding: 'relay-pad-v2' })
    expect(outerV2.knock).toBe(vectors.outerRelayV2.knock)
    expect(outerV2.serverBinding).toBe(vectors.outerRelayV2.serverBinding)

    // Verify Host Root Proof gate accepts authentic P-256 signature and rejects tampered transport SPKI or root SPKI
    const dir = await mkdtemp(join(tmpdir(), 'latch-android-proof-'))
    try {
      const identity = await loadOrCreateHostIdentity(dir)
      const transportTls = createTransportCertificate(Date.now(), 60_000, 'transport.latch.invalid')
      const nonce = randomBytes(16)
      const nowMs = Date.now()
      const before = nowMs - 30_000
      const after = nowMs + 120_000
      const rootSpki = Buffer.from(identity.publicKeySpki)
      const transportSpki = Buffer.from(transportTls.spki)
      const statement = concat(ascii('latch-host-proof-v1\0'), field(transportSpki), nonce, uint(before, 8), uint(after, 8))
      const sig = Buffer.from(identity.sign(statement))
      const record = hex(concat(field(rootSpki), uint(before, 8), uint(after, 8), sig))
      const base = {
        operation: 'hostProof',
        proof: record,
        rootSpki: rootSpki.toString('hex'),
        transportSpki: transportSpki.toString('hex'),
        nonce: nonce.toString('hex'),
        timeMs: nowMs,
      }
      expect(await invokeAndroid(base)).toEqual({ verified: true })
      await expect(invokeAndroid({ ...base, transportSpki: rootSpki.toString('hex') })).rejects.toThrow('rejected')
      await expect(invokeAndroid({ ...base, timeMs: after + 5000 })).rejects.toThrow('rejected')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('shows attachment metadata for large files and skips malformed references without dropping adjacent files', async () => {
    const clip = {
      id: 'a'.repeat(22),
      sha256: 'b'.repeat(64),
      name: 'clip\u202e.MOV',
      kind: 'file',
      mime: 'video/quicktime',
      size: 3 * 1024 ** 3 + 1,
    }
    const pdf = { ...clip, id: 'c'.repeat(22), name: 'spec.pdf', mime: 'application/pdf', size: 2 * 1024 ** 2 }
    const result = await invokeAndroid({
      operation: 'attachmentLabels',
      messages: [
        { role: 'assistant', text: '', attachments: [clip] },
        { role: 'user', text: 'Compare', attachments: [pdf, { ...clip, size: -1 }, clip] },
        { role: 'user', text: 'Follow-up' },
      ],
    })
    const video = { name: 'clip\\u{202E}.MOV', format: 'MOV', size: '3.0 GB' }
    expect(result.labels).toEqual([[video], [{ name: 'spec.pdf', format: 'PDF', size: '2 MB' }, video], []])
  })

  it('replays all task-delta-v1 UTF-8 scalar, delta-v1/delta-v2 stream, and publication gate vectors identically', async () => {
    const vectors = JSON.parse(await readFile(join(root, 'packages/testkit/vectors/task-delta-v1.json'), 'utf8')) as {
      strings: Array<{ bytes: number | null }>
      streams: Array<{
        name: string
        actions: Array<{ expect?: Record<string, unknown>; nativeExpect?: Record<string, unknown> }>
      }>
    }
    const result = (await invokeAndroid({ ...vectors, operation: 'taskStream' })) as {
      strings: Array<number | null>
      streams: Array<{ name: string; steps: Array<Record<string, unknown>> }>
      priorValuesUnchanged: boolean
    }
    expect(result.priorValuesUnchanged).toBe(true)
    expect(result.strings).toEqual(vectors.strings.map(item => item.bytes))
    expect(result.streams).toHaveLength(vectors.streams.length)
    for (const [groupIdx, group] of vectors.streams.entries()) {
      const actualGroup = result.streams[groupIdx]!
      expect(actualGroup.name).toBe(group.name)
      for (const [stepIdx, action] of group.actions.entries()) {
        const expected = action.nativeExpect ?? action.expect
        if (!expected) continue
        const step = actualGroup.steps[stepIdx]!
        if ('kind' in expected) expect(step.kind, `${group.name} #${stepIdx}`).toBe(expected.kind)
        if ('published' in expected) expect(step.published, `${group.name} #${stepIdx}`).toBe(expected.published)
        if ('displayedText' in expected) expect(step.displayedText, `${group.name} #${stepIdx}`).toBe(expected.displayedText)
      }
    }
  })

  it('pairs over LAN direct TLS 1.3 mTLS, enforces 10-min verification window, streams delta-v2, hits 304 ETag, and manages board & agents', async () => {
    const host = await startTestHost({ native: { host: '127.0.0.1', port: 0 } })
    try {
      await writeFile(join(host.workspaceRoot, 'README-android.md'), 'Pure Kotlin Android file preview verified')
      const desktop = await host.enroll({ listener: 'unix' })
      const folder = join(host.root, 'android-project')
      await mkdir(folder)
      await writeFile(join(folder, '项目记录.md'), 'Only the project file')
      const { workspace }: { workspace: { id: string } } = await (await desktop.addFolders({ paths: [folder] })).json()
      await mixedProjectProposal(host, desktop, workspace.id)
      const reviewer = await desktop.json<{ id: string }>('custom-agents', {
        method: 'POST',
        body: { requestId: randomUUID(), name: '项目组员', harnessId: 'standard', mode: 'agent', skills: [] },
      })
      const schedule = await desktop.json<{ id: string; revision: number }>('automations', {
        method: 'POST',
        body: {
          requestId: randomUUID(),
          customAgentId: reviewer.id,
          name: '安卓验收',
          prompt: '本机回归检查',
          notify: false,
          enabled: false,
          schedule: { kind: 'daily', time: '09:00' },
        },
      })
      const { room } = await desktop.json<{ room: { room: { id: string } } }>('agent-rooms', {
        method: 'POST',
        body: { requestId: randomUUID(), title: '验收讨论', memberIds: [reviewer.id], workspaceId: workspace.id, autoRelay: false },
      })
      const path = 'agent-rooms/' + room.room.id
      const moved = await desktop.request(path + '/messages', {
        method: 'POST',
        body: { requestId: randomUUID(), text: '不能写到其他项目', targetAgentId: reviewer.id, expectedWorkspaceId: 'somewhere-else' },
      })
      expect(moved.status).toBe(409)
      await desktop.confirmedJson('agents', {
        body: {
          id: 'android-settings',
          name: 'Test Harness',
          command: process.execPath,
          args: [FAKE_ACP_AGENT],
          env: {
            FAKE_ACP_CONFIG: 'options',
            FAKE_ACP_MODES: 'build,plan',
            FAKE_ACP_SETUP_COMMANDS: '1',
            FAKE_ACP_COMMANDS: JSON.stringify([{ name: 'clear', description: 'Project command' }]),
          },
        },
      })
      const { sessionId: settingsSession } = await desktop.confirmedJson<{ sessionId: string }>('tasks', {
        body: { prompt: 'echo settings', requestId: randomUUID(), harnessId: 'android-settings', mode: 'agent', workspaceId: workspace.id },
      })
      await expect.poll(async () => (await host.host.bridge.summary(settingsSession))?.status).toBe('idle')
      const { invitation } = await desktop.json<{ invitation: { payload: string } }>('native/pairings', {
        method: 'POST',
        body: {},
      })

      const result = await invokeAndroid({
        operation: 'nativePairAndWorkspace',
        payload: invitation.payload,
        deviceName: 'Kotlin Pixel 9 Pro',
        discussion: room.room.id,
        member: reviewer.id,
        schedule: schedule.id,
        scheduleVersion: schedule.revision,
        harnessId: 'standard',
        prompt: 'Verify Kotlin Android live workspace',
        fileToRead: 'README-android.md',
        settingsSession,
        desk: workspace.id,
      })

      expect(result).toMatchObject({
        hostId: host.host.hostId,
        comparisonCode: null,
        persistCalls: 2,
        revoked: false,
        deviceStatus: 'active',
        requiresWindowBeforeVerify: true,
        firstNotModified: false,
        secondNotModified304: true,
        readFileText: 'Pure Kotlin Android file preview verified',
        controls: {
          settings: ['large', 'high', 'plan'],
          draftCommand: 'clear',
          warm: 'ok',
          stopBackground: 'background-not-stoppable',
          moveCommand: 'command-not-movable',
          interrupt: 'queue-not-found',
          endNow: 'ok',
        },
        project: {
          startsReconciled: true,
          reviewedPlan: true,
          archived: true,
          released: true,
          discussionSent: true,
          remembered: true,
          sameReceipt: true,
          expectedProject: true,
          chatVerified: true,
          scheduleGuard: true,
          followVerified: true,
          noLeak: true,
          progress: true,
          text: 'Only the project file',
          rejectedMixedRoute: true,
        },
        workItemPatchedRevision: 2,
        resumedWithoutBiometricPrompt: true,
        pathKind: 'direct',
      })
      expect(Number(result.messageCount)).toBeGreaterThanOrEqual(2)
      expect(String(result.agentId)).toMatch(/^agt_/u)
      expect(host.host.security.devices.get(String(result.deviceId))).toMatchObject({
        status: 'active',
        name: 'Kotlin Pixel 9 Pro',
      })
    } finally {
      await host.close()
    }
  }, 30_000)

  it('computes the identical 6-digit comparison code on cross-subnet pairing and awaits Mac approval', async () => {
    const gate = vi
      .spyOn(NativeNetwork.prototype, 'pairingNearby')
      .mockImplementation(async (opening, gateway, compareCode) =>
        opening.pairing && opening.listener.listener === 'native-direct' && gateway === undefined && compareCode
          ? { compareCode: true }
          : false,
      )
    const host = await startTestHost({
      native: { host: '127.0.0.1', port: 0 },
      nativeNearby: undefined,
      nativeNetwork: async () => {
        throw new Error('No physical network in this fixture')
      },
    })
    try {
      const desktop = await host.enroll({ listener: 'unix' })
      const { invitation } = await desktop.json<{ invitation: { payload: string } }>('native/pairings', {
        method: 'POST',
        body: {},
      })
      host.presence.mode = 'manual'
      const marker = join(host.root, 'android-compare-code.txt')

      const approveComparisonOnMac = async () => {
        await vi.waitFor(() => expect(existsSync(marker)).toBe(true), { timeout: 8000 })
        const androidCode = (await readFile(marker, 'utf8')).trim()
        expect(androidCode).toMatch(/^[0-9]{6}$/u)
        const preview = host.presence.requests.at(-1)!.preview
        expect(preview.subject.form).toBe('device.enroll-native-compare')
        const macCode = /^核对手机上的 ([0-9]{6})，相同才允许连接这台 Mac$/u.exec(preview.reason)?.[1]
        expect(macCode).toBe(androidCode)
        expect(createHash('sha256').update(androidCode).digest('hex')).toHaveLength(64)
        host.presence.approveNext()
        return macCode
      }

      const [result, verifiedCode] = await Promise.all([
        invokeAndroid(
          {
            operation: 'nativePairAndWorkspace',
            payload: invitation.payload,
            deviceName: 'Cross-Subnet Android',
            comparisonMarker: marker,
            harnessId: 'standard',
          },
          45_000,
        ),
        approveComparisonOnMac(),
      ])

      expect(result.comparisonCode).toBe(verifiedCode)
      expect(result.secondNotModified304).toBe(true)
      expect(result.resumedWithoutBiometricPrompt).toBe(true)
      expect(gate).toHaveBeenCalled()
      expect(await routeId(nodeCrypto, randomBytes(32))).toHaveLength(16)
    } finally {
      gate.mockRestore()
      await host.close()
    }
  }, 45_000)

  it('verifies Mac-signed device revocation tombstone under pinned Root SPKI and acknowledges removal', async () => {
    const host = await startTestHost({ native: { host: '127.0.0.1', port: 0 } })
    try {
      const desktop = await host.enroll({ listener: 'unix' })
      const { invitation } = await desktop.json<{ invitation: { payload: string } }>('native/pairings', {
        method: 'POST',
        body: {},
      })
      const pairedMarker = join(host.root, 'paired-device-id')
      const revokedMarker = join(host.root, 'device-revoked-done')

      const revokeOnMac = async () => {
        await vi.waitFor(() => expect(existsSync(pairedMarker)).toBe(true), { timeout: 8000 })
        const deviceId = (await readFile(pairedMarker, 'utf8')).trim()
        const del = await desktop.confirmed(`devices/${deviceId}`, { method: 'DELETE' })
        expect(del.status).toBe(200)
        await writeFile(revokedMarker, 'ok')
      }

      const [result] = await Promise.all([
        invokeAndroid({
          operation: 'nativeRevocation',
          payload: invitation.payload,
          pairedMarker,
          revokedMarker,
        }),
        revokeOnMac(),
      ])
      expect(result.revoked).toBe(true)
    } finally {
      await host.close()
    }
  }, 25_000)

  it('renews its reading window in place near the end and still reads after the original deadline', async () => {
    let offset = 0
    const host = await startTestHost({ native: { host: '127.0.0.1', port: 0 }, now: () => Date.now() + offset })
    try {
      const desktop = await host.enroll({ listener: 'unix' })
      const { invitation } = await desktop.json<{ invitation: { payload: string } }>('native/pairings', {
        method: 'POST',
        body: {},
      })
      const marker = (name: string) => join(host.root, `renewal-${name}`)
      const driveClock = async () => {
        await vi.waitFor(() => expect(existsSync(marker('opened'))).toBe(true), { timeout: 10_000 })
        // Four minutes of the window are left: inside the Host's five-minute renewal lead.
        offset = 6 * 60_000
        await writeFile(marker('near-end'), 'ok')
        await vi.waitFor(() => expect(existsSync(marker('renewed'))).toBe(true), { timeout: 10_000 })
        // One minute past the deadline the window was opened with.
        offset = 11 * 60_000
        await writeFile(marker('past-original'), 'ok')
      }

      const [result] = await Promise.all([
        invokeAndroid({
          operation: 'nativeRenewal',
          payload: invitation.payload,
          openedMarker: marker('opened'),
          nearEndMarker: marker('near-end'),
          renewedMarker: marker('renewed'),
          pastOriginalMarker: marker('past-original'),
        }),
        driveClock(),
      ])

      expect(result).toMatchObject({
        earlyReturnedNull: true,
        signedForEarlyAttempt: 0,
        signedForRenewal: 1,
        sameWindowToken: true,
        sameAppOpenId: true,
      })
      const opened = Number(result.openedExpiresAtMs)
      const renewed = Number(result.renewedExpiresAtMs)
      // Ten minutes from the Host's clock at renewal, which stood six minutes after the window was opened.
      expect(renewed - opened).toBeGreaterThanOrEqual(6 * 60_000 - 5000)
      expect(renewed - opened).toBeLessThanOrEqual(6 * 60_000 + 15_000)
      expect(result.clientLeaseExpiresAtMs).toBe(renewed)
      expect(result.probeHttpStatusAfterOriginalDeadline).toBe(404)
      expect(host.host.security.devices.get(String(result.deviceId))).toMatchObject({ status: 'active' })
    } finally {
      await host.close()
    }
  }, 45_000)

  it('measures 100ms coalesced delta-v2 streaming publication cadence against a live Host', async () => {
    const host = await startTestHost({ native: { host: '127.0.0.1', port: 0 } })
    try {
      const desktop = await host.enroll({ listener: 'unix' })
      const { invitation } = await desktop.json<{ invitation: { payload: string } }>('native/pairings', {
        method: 'POST',
        body: {},
      })
      const cadence = await invokeAndroid({
        operation: 'nativeCadence',
        payload: invitation.payload,
        harnessId: 'standard',
        prompt: 'Measure Android delta-v2 streaming cadence',
      })
      expect(Number(cadence.rawCandidates)).toBeGreaterThanOrEqual(1)
      expect(Number(cadence.coalescedApplies)).toBeGreaterThanOrEqual(1)
      expect(Number(cadence.coalescedApplies)).toBeLessThanOrEqual(Number(cadence.rawCandidates))
      expect(Number(cadence.finalBytes)).toBeGreaterThan(200)
      console.info('Android native streaming cadence', cadence)
    } finally {
      await host.close()
    }
  }, 25_000)
})

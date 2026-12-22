import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, appendFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { canonicalJson, sha256Hex } from '@latch-code/core/node-kit'
import { AuditLog, splitTornTail, verifyAuditFile, type AuditFs } from '../src/audit.ts'

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function directory(): string {
  const path = mkdtempSync(join(tmpdir(), 'latch-audit-'))
  cleanups.push(() => rmSync(path, { recursive: true, force: true }))
  return join(path, 'audit')
}

async function openLog(path: string, options?: Parameters<typeof AuditLog.open>[1]): Promise<AuditLog> {
  const log = await AuditLog.open(path, options)
  cleanups.push(() => log.close())
  return log
}

const hash = (text: string) => sha256Hex(text)
const deviceId = `dev_${'A'.repeat(22)}`

async function populated(): Promise<{ path: string; file: string; lines: string[] }> {
  const path = directory()
  const log = await openLog(path, { now: () => Date.UTC(2026, 9, 23, 10) })
  await log.append({
    action: 'host.started',
    actor: { listener: 'host', via: 'startup' },
    detail: { hostId: 'a'.repeat(52), version: '0.1.0', policyHash: hash('p'), settingsHash: hash('s'), devMode: true },
  })
  await log.append({
    action: 'device.revoked',
    actor: { deviceId, listener: 'loopback-tcp', via: 'http' },
    target: deviceId,
    detail: { deviceId, reason: 'manual', cascaded: 0 },
  })
  await log.append({ action: 'task.cancelled', actor: { listener: 'unix', via: 'cli' }, target: 'task-1', detail: { sessionId: 'task-1' } })
  await log.append({
    action: 'approval.decided',
    actor: { deviceId, listener: 'unix', via: 'http' },
    stepup: 'lpc-local',
    detail: {
      approvalId: 'a-1',
      sessionId: 'task-1',
      harnessId: 'standard',
      risk: 'R2',
      advisory: false,
      decision: 'allow',
      optionKind: 'allow_once',
      previewHash: hash('x'),
    },
  })
  const file = join(path, 'audit.jsonl')
  return { path, file, lines: readFileSync(file, 'utf8').trimEnd().split('\n') }
}

describe('audit chain', () => {
  it('writes a verifiable chain with private permissions', async () => {
    const { path, file, lines } = await populated()
    expect(lines).toHaveLength(4)
    const first = JSON.parse(lines[0]!)
    expect(first).toMatchObject({
      v: 1,
      seq: 1,
      at: '2026-10-23T10:00:00.000Z',
      actor: { listener: 'host', via: 'startup' },
      action: 'host.started',
      target: '',
      stepup: 'none',
      prev: '0'.repeat(64),
    })
    const { hash: recorded, ...body } = first
    expect(recorded).toBe(sha256Hex(canonicalJson(body)))
    expect(JSON.parse(lines[1]!).prev).toBe(recorded)
    const verified = await verifyAuditFile(file)
    expect(verified).toEqual({ ok: true, head: { seq: 4, hash: JSON.parse(lines[3]!).hash }, records: 4 })
    expect(statSync(path).mode & 0o777).toBe(0o700)
    expect(statSync(file).mode & 0o777).toBe(0o600)
  })

  it('continues the chain after reopening and answers checkpoints', async () => {
    const { path, lines } = await populated()
    const log = await openLog(path)
    expect(log.head()).toEqual({ seq: 4, hash: JSON.parse(lines[3]!).hash })
    expect(await log.hashAt(2)).toBe(JSON.parse(lines[1]!).hash)
    expect(await log.hashAt(5)).toBeUndefined()
    expect(await log.hashAt(0)).toBeUndefined()
    expect(log.latest(['device.revoked', 'task.cancelled'])?.seq).toBe(3)
    expect(log.latest(['policy.changed'])).toBeUndefined()
    const next = await log.append({ action: 'approval.stale', actor: { listener: 'host' }, detail: { approvalId: 'a-1' } })
    expect(next.seq).toBe(5)
    expect(await verifyAuditFile(join(path, 'audit.jsonl'))).toMatchObject({ ok: true, records: 5 })
  })

  it('detects a change to any single field of any line', async () => {
    const { path, file, lines } = await populated()
    const mutate = (value: unknown): unknown => {
      if (typeof value === 'boolean') return !value
      if (typeof value === 'number') return value + 1
      if (typeof value === 'string')
        return value.length && /^[0-9a-f]+$/u.test(value) ? `${value.slice(0, -1)}${value.endsWith('0') ? '1' : '0'}` : `${value}x`
      if (Array.isArray(value)) return [...value, 'x']
      if (value && typeof value === 'object') return { ...value, injected: 1 }
      return value
    }
    for (const [index, line] of lines.entries()) {
      const record = JSON.parse(line) as Record<string, unknown>
      for (const field of Object.keys(record)) {
        const changed = [...lines]
        changed[index] = JSON.stringify({ ...record, [field]: mutate(record[field]) })
        writeFileSync(file, `${changed.join('\n')}\n`)
        const result = await verifyAuditFile(file)
        expect(result.ok, `${field} on line ${index + 1}`).toBe(false)
        if (!result.ok) expect(result.line, `${field} on line ${index + 1}`).toBe(index + 1)
      }
      for (const field of Object.keys(record.detail as object)) {
        const changed = [...lines]
        const detail = record.detail as Record<string, unknown>
        changed[index] = JSON.stringify({ ...record, detail: { ...detail, [field]: mutate(detail[field]) } })
        writeFileSync(file, `${changed.join('\n')}\n`)
        const result = await verifyAuditFile(file)
        expect(result.ok ? 0 : result.line, `detail.${field} on line ${index + 1}`).toBe(index + 1)
      }
    }
    writeFileSync(file, `${lines.join('\n').replace('"listener":"host"', '"listener":"cli"')}\n`)
    await expect(AuditLog.open(path)).rejects.toMatchObject({
      status: 500,
      code: 'audit-chain-broken',
      message: '审计记录在第 1 行校验失败。原文件已保留，请核对数据来源或恢复完整备份。',
    })
    // The broken file is left in place.
    expect(readFileSync(file, 'utf8')).toContain('"listener":"cli"')
  })

  it('rejects unknown newer records without discarding the audit trail or suggesting deletion', async () => {
    const { path, file, lines } = await populated()
    const last = JSON.parse(lines.at(-1)!)
    const { hash: _ignored, ...body } = { ...last, action: 'future.action' }
    const newer = JSON.stringify({ ...body, hash: sha256Hex(canonicalJson(body)) })
    const original = [...lines.slice(0, -1), newer].join('\n') + '\n'
    writeFileSync(file, original)
    await expect(AuditLog.open(path)).rejects.toMatchObject({
      code: 'audit-chain-broken',
      message: expect.stringContaining('更新 Latch'),
    })
    expect(readFileSync(file, 'utf8')).toBe(original)
  })

  it('detects deleted, swapped and forged lines', async () => {
    const { file, lines } = await populated()
    writeFileSync(file, `${[lines[0], lines[2], lines[3]].join('\n')}\n`)
    expect(await verifyAuditFile(file)).toEqual({ ok: false, line: 2, reason: 'seq' })
    writeFileSync(file, `${[lines[0], lines[2], lines[1], lines[3]].join('\n')}\n`)
    expect(await verifyAuditFile(file)).toEqual({ ok: false, line: 2, reason: 'seq' })
    const last = JSON.parse(lines[3]!)
    const forged = { ...last, seq: 5, prev: '1'.repeat(64) }
    const { hash: _ignored, ...body } = forged
    forged.hash = sha256Hex(canonicalJson(body))
    writeFileSync(file, `${[...lines, JSON.stringify(forged)].join('\n')}\n`)
    expect(await verifyAuditFile(file)).toEqual({ ok: false, line: 5, reason: 'prev' })
    writeFileSync(file, `${[...lines, '{not json'].join('\n')}\n`)
    expect(await verifyAuditFile(file)).toEqual({ ok: false, line: 5, reason: 'json' })
    writeFileSync(file, `${[lines[0], '', lines[1]].join('\n')}\n`)
    expect(await verifyAuditFile(file)).toEqual({ ok: false, line: 2, reason: 'json' })
  })

  it('moves a torn final line aside and audits its removal', async () => {
    const { path, file, lines } = await populated()
    const torn = '{"v":1,"seq":5,"at":"2026'
    appendFileSync(file, torn)
    expect(await verifyAuditFile(file)).toEqual({ ok: false, line: 5, reason: 'json' })
    const log = await openLog(path, { now: () => 1_700_000_000_000 })
    expect(log.head().seq).toBe(5)
    expect(readFileSync(join(path, 'audit.jsonl.torn-1700000000000'), 'utf8')).toBe(torn)
    const text = readFileSync(file, 'utf8')
    expect(text.startsWith(`${lines.join('\n')}\n`)).toBe(true)
    const record = JSON.parse(text.trimEnd().split('\n')[4]!)
    expect(record).toMatchObject({ seq: 5, action: 'audit.torn-tail-removed', detail: { bytes: Buffer.byteLength(torn) } })
    expect(await verifyAuditFile(file)).toMatchObject({ ok: true, records: 5 })
  })

  it('measures a torn tail in bytes on disk, even when it ends inside a UTF-8 sequence', () => {
    // Ten bytes of complete lines, then one byte that starts a three-byte character: the cut is at byte 10, not 8.
    const sample = Buffer.concat([Buffer.from('{"a":1}\n0\n', 'utf8'), Buffer.from([0xe4])])
    expect(sample.length).toBe(11)
    expect(splitTornTail(sample)).toEqual({ complete: 10, tail: Buffer.from([0xe4]) })
    expect(splitTornTail(Buffer.from('中\n文', 'utf8'))).toEqual({ complete: 4, tail: Buffer.from('文', 'utf8') })
    expect(splitTornTail(Buffer.from('无换行', 'utf8')).complete).toBe(0)
    expect(splitTornTail(Buffer.alloc(0))).toEqual({ complete: 0, tail: Buffer.alloc(0) })
  })

  it.each([
    ['one byte of a three-byte character', Buffer.from([0xe4])],
    [
      'two bytes of a three-byte character after text',
      Buffer.concat([Buffer.from('{"v":1,"seq":5,"note":"审', 'utf8'), Buffer.from([0xe8, 0xae])]),
    ],
    ['whole multi-byte characters', Buffer.from('{"v":1,"seq":5,"note":"审计中文', 'utf8')],
  ])('cuts a torn tail of %s at the last newline and keeps the record before it', async (_name, torn) => {
    const { path, file, lines } = await populated()
    appendFileSync(file, torn)
    const log = await openLog(path, { now: () => 1_700_000_000_001 })
    expect(log.head().seq).toBe(5)
    expect(readFileSync(join(path, 'audit.jsonl.torn-1700000000001')).equals(torn)).toBe(true)
    const text = readFileSync(file, 'utf8')
    expect(text.startsWith(`${lines.join('\n')}\n`)).toBe(true)
    const record = JSON.parse(text.trimEnd().split('\n')[4]!)
    expect(record).toMatchObject({ seq: 5, action: 'audit.torn-tail-removed', detail: { bytes: torn.length } })
    expect(await verifyAuditFile(file)).toMatchObject({ ok: true, records: 5 })
    await log.close()
    cleanups.pop()
    // The next start sees an unbroken chain.
    expect((await openLog(path)).head().seq).toBe(5)
  })

  it('refuses the action when the append cannot be made durable, without moving the head', async () => {
    const path = directory()
    let failSync = 0
    const fs: AuditFs = {
      async open(file) {
        const handle = await open(file, 'a', 0o600)
        return {
          write: data => handle.write(data),
          sync: async () => {
            if (failSync > 0) {
              failSync -= 1
              throw Object.assign(new Error('EIO'), { code: 'EIO' })
            }
            await handle.sync()
          },
          truncate: length => handle.truncate(length),
          close: () => handle.close(),
        }
      },
    }
    const log = await openLog(path, { fs })
    await log.append({ action: 'task.cancelled', actor: { listener: 'host' }, detail: { sessionId: 's-1' } })
    const head = log.head()
    failSync = 1
    await expect(log.append({ action: 'task.cancelled', actor: { listener: 'host' }, detail: { sessionId: 's-2' } })).rejects.toMatchObject(
      { status: 503, code: 'audit-unavailable', message: '审计记录写入失败，操作未执行' },
    )
    expect(log.head()).toEqual(head)
    // The unacknowledged line was cut back, so the chain stays valid and later appends continue it.
    await log.append({ action: 'task.cancelled', actor: { listener: 'host' }, detail: { sessionId: 's-3' } })
    expect(await verifyAuditFile(join(path, 'audit.jsonl'))).toMatchObject({ ok: true, records: 2 })

    failSync = 2
    await expect(log.append({ action: 'task.cancelled', actor: { listener: 'host' }, detail: { sessionId: 's-4' } })).rejects.toMatchObject(
      { code: 'audit-unavailable' },
    )
    // Recovery failed too: every later append is refused until the Host restarts.
    await expect(log.append({ action: 'task.cancelled', actor: { listener: 'host' }, detail: { sessionId: 's-5' } })).rejects.toMatchObject(
      { code: 'audit-unavailable' },
    )
  })

  it('treats a short write as a failed append, so an acknowledged record is always complete', async () => {
    const path = directory()
    let short = false
    const fs: AuditFs = {
      async open(file) {
        const handle = await open(file, 'a', 0o600)
        return {
          // A disk that fills up mid-write reports a short count, not an error.
          write: async data => (short ? handle.write(data.subarray(0, data.length - 7)) : handle.write(data)),
          sync: () => handle.sync(),
          truncate: length => handle.truncate(length),
          close: () => handle.close(),
        }
      },
    }
    const log = await openLog(path, { fs })
    await log.append({ action: 'task.cancelled', actor: { listener: 'host' }, detail: { sessionId: 's-1' } })
    const head = log.head()
    short = true
    await expect(
      log.append({
        action: 'policy.changed',
        actor: { listener: 'host' },
        detail: { before: hash('a'), after: hash('b'), fields: ['remote.maxLevel'], lowering: false },
      }),
    ).rejects.toMatchObject({ status: 503, code: 'audit-unavailable' })
    expect(log.head()).toEqual(head)
    short = false
    await log.append({ action: 'task.cancelled', actor: { listener: 'host' }, detail: { sessionId: 's-2' } })
    const file = join(path, 'audit.jsonl')
    expect(readFileSync(file, 'utf8')).not.toContain('\u0000')
    expect(await verifyAuditFile(file)).toMatchObject({ ok: true, records: 2 })
    await log.close()
    cleanups.pop()
    const reopened = await openLog(path)
    expect(reopened.latest(['audit.torn-tail-removed'])).toBeUndefined()
    expect(readdirSync(path)).toEqual(['audit.jsonl'])
  })

  it('accepts the workspace and settings records and returns the last record of an action', async () => {
    const log = await openLog(directory())
    const actor = { listener: 'host' as const, via: 'startup' as const }
    const started = (settingsHash: string) => ({
      hostId: 'a'.repeat(52),
      version: '0.1.0',
      policyHash: hash('p'),
      settingsHash,
      devMode: true,
    })
    await log.append({ action: 'host.started', actor, detail: started(hash('s1')) })
    await log.append({ action: 'host.started', actor, detail: started(hash('s2')) })
    await log.append({ action: 'settings.changed', actor, detail: { before: hash('s2'), after: hash('s3') } })
    await log.append({ action: 'settings.changed-outside', actor, detail: { expected: hash('s3'), actual: hash('s4') } })
    await log.append({ action: 'settings.changed-outside', actor, detail: { expected: '', actual: hash('s4') } })
    for (const reason of ['overlap', 'code-root', 'protected', 'invalid'] as const) {
      await log.append({ action: 'workspace.disabled', actor, target: 'w-1', detail: { workspaceId: 'w-1', reason } })
    }
    await log.append({ action: 'device.revocations.torn-tail-removed', actor, detail: { bytes: 14 } })
    expect(log.lastOf('host.started')?.detail).toEqual(started(hash('s2')))
    expect(log.lastOf('workspace.disabled')).toMatchObject({ seq: 9, detail: { workspaceId: 'w-1', reason: 'invalid' } })
    expect(log.lastOf('policy.changed')).toBeUndefined()
    const invalid = expect.objectContaining({ code: 'audit-detail-invalid' })
    await expect(
      log.append({ action: 'workspace.disabled', actor, detail: { workspaceId: 'w-1', reason: 'other' } as never }),
    ).rejects.toEqual(invalid)
    await expect(
      log.append({ action: 'workspace.disabled', actor, detail: { workspaceId: '/Users/me/project', reason: 'overlap' } }),
    ).rejects.toEqual(invalid)
    await expect(log.append({ action: 'settings.changed-outside', actor, detail: { expected: 'x', actual: hash('s') } })).rejects.toEqual(
      invalid,
    )
  })

  it('accepts the credential issue and full-access intent records with their strict details', async () => {
    const log = await openLog(directory())
    const actor = { deviceId: `dev_${'a'.repeat(22)}`, listener: 'unix' as const, via: 'http' as const }
    await log.append({ action: 'device.credential.issued', actor, target: actor.deviceId, detail: { deviceId: actor.deviceId } })
    await log.append({
      action: 'task.l3.start-requested',
      actor,
      stepup: 'lpc-local',
      detail: { harnessId: 'codex', launchHash: hash('launch') },
    })
    expect(log.lastOf('task.l3.start-requested')).toMatchObject({
      seq: 2,
      stepup: 'lpc-local',
      detail: { harnessId: 'codex', launchHash: hash('launch') },
    })
    const invalid = expect.objectContaining({ code: 'audit-detail-invalid' })
    await expect(
      log.append({ action: 'device.credential.issued', actor, detail: { deviceId: actor.deviceId, credential: 'x' } as never }),
    ).rejects.toEqual(invalid)
    await expect(
      log.append({ action: 'task.l3.start-requested', actor, detail: { harnessId: 'codex', launchHash: 'abc' } }),
    ).rejects.toEqual(invalid)
    await expect(
      log.append({
        action: 'task.l3.start-requested',
        actor,
        detail: { harnessId: 'codex', launchHash: hash('launch'), sessionId: 's' } as never,
      }),
    ).rejects.toEqual(invalid)
  })

  it('knows what earlier confirmed full-access starts had in common with a new one, also after reopening', async () => {
    const path = directory()
    const log = await openLog(path)
    const actor = { deviceId: `dev_${'a'.repeat(22)}`, listener: 'unix' as const, via: 'http' as const }
    const started = (launch: string, stepup: 'lpc-local' | 'none', definition?: string, harnessId = 'codex') =>
      log.append({
        action: 'task.l3.started',
        actor,
        target: 's-1',
        stepup,
        detail: { sessionId: 's-1', harnessId, launchHash: hash(launch), ...(definition ? { definitionHash: hash(definition) } : {}) },
      })
    // An intent alone is not a start.
    await log.append({
      action: 'task.l3.start-requested',
      actor,
      stepup: 'lpc-local',
      detail: { harnessId: 'intent-only', launchHash: hash('intent') },
    })
    await started('confirmed', 'lpc-local', 'definition')
    // A record from before definitions were recorded still counts for its fingerprint and harness.
    await started('older', 'lpc-local', undefined, 'goose')
    await started('unconfirmed', 'none', 'unconfirmed-definition', 'pi')
    const ask = (launch: string, harnessId: string, definition?: string) =>
      log.startedBefore({ launchHash: hash(launch), harnessId, ...(definition ? { definitionHash: hash(definition) } : {}) })
    expect(ask('confirmed', 'codex', 'definition')).toBe('launch')
    // The same definition with another project configuration.
    expect(ask('with-project-config', 'codex', 'definition')).toBe('definition')
    expect(ask('changed', 'codex', 'changed-definition')).toBe('harness')
    expect(ask('older', 'goose')).toBe('launch')
    expect(ask('new', 'goose', 'new-definition')).toBe('harness')
    // A start takes no confirmation now, and counts all the same.
    expect(ask('unconfirmed', 'pi', 'unconfirmed-definition')).toBe('launch')
    expect(ask('intent', 'intent-only')).toBe('never')
    await log.close()
    const reopened = await openLog(path)
    expect(reopened.startedBefore({ launchHash: hash('confirmed'), harnessId: 'codex' })).toBe('launch')
    expect(reopened.startedBefore({ launchHash: hash('other'), harnessId: 'codex', definitionHash: hash('definition') })).toBe('definition')
    expect(reopened.startedBefore({ launchHash: hash('other'), harnessId: 'qwen' })).toBe('never')
  })

  it('rejects details with extra keys or values that are not ids, hashes, enums, booleans or counts', async () => {
    const log = await openLog(directory())
    const invalid = expect.objectContaining({ status: 500, code: 'audit-detail-invalid' })
    const actor = { listener: 'host' as const }
    await expect(log.append({ action: 'task.cancelled', actor, detail: { sessionId: 's', extra: 1 } as never })).rejects.toEqual(invalid)
    await expect(log.append({ action: 'task.cancelled', actor, detail: { sessionId: '/Users/me/secret' } })).rejects.toEqual(invalid)
    await expect(log.append({ action: 'task.cancelled', actor, detail: { sessionId: 'has space' } })).rejects.toEqual(invalid)
    await expect(log.append({ action: 'workspace.added', actor, detail: { workspaceId: 'w', pathHash: '/tmp/project' } })).rejects.toEqual(
      invalid,
    )
    await expect(log.append({ action: 'device.renamed', actor, detail: { deviceId: '我的手机' } })).rejects.toEqual(invalid)
    await expect(
      log.append({ action: 'device.revoked', actor, detail: { deviceId, reason: 'because', cascaded: 0 } as never }),
    ).rejects.toEqual(invalid)
    await expect(log.append({ action: 'task.cancelled', actor, target: '../etc', detail: { sessionId: 's' } })).rejects.toEqual(invalid)
    await expect(
      log.append({ action: 'task.cancelled', actor: { listener: 'host', name: 'x' } as never, detail: { sessionId: 's' } }),
    ).rejects.toEqual(invalid)
    await expect(log.append({ action: 'nope' as never, actor, detail: {} as never })).rejects.toEqual(invalid)
    expect(log.head().seq).toBe(0)
    await expect(log.append({ action: 'task.cancelled', actor, detail: { sessionId: 'task-1' } })).resolves.toMatchObject({ seq: 1 })
  })

  it.each(['-', '_'])('records an attachment whose random id starts with %s, and the log still verifies', async first => {
    const path = directory()
    const log = await openLog(path)
    const actor = { deviceId, listener: 'loopback-tcp', via: 'http' } as const
    const attachmentId = first + 'a'.repeat(21)
    const detail = { attachmentId, contentHash: hash('c'), bytes: 1, type: 'image' } as const
    await log.append({ action: 'attachment.add', actor, target: attachmentId, detail })
    await log.append({ action: 'attachment.view', actor, target: attachmentId, detail })
    expect(await verifyAuditFile(join(path, 'audit.jsonl'))).toMatchObject({ ok: true, records: 2 })
  })

  it('accepts a leading dash or underscore only in the shape of a random id', async () => {
    const log = await openLog(directory())
    const actor = { listener: 'unix', via: 'cli' } as const
    for (const target of ['-rf', `-${'a'.repeat(22)}`, `_${'a'.repeat(20)}`, `-${'a'.repeat(20)}.`])
      await expect(log.append({ action: 'task.cancelled', actor, target, detail: { sessionId: 's' } }), target).rejects.toMatchObject({
        code: 'audit-detail-invalid',
      })
  })

  it('writes and syncs appends made together once, each answered with its own place in the chain', async () => {
    const path = directory()
    const calls = { write: 0, sync: 0 }
    let failSync = 0
    const fs: AuditFs = {
      async open(file) {
        const handle = await open(file, 'a', 0o600)
        return {
          write: data => (calls.write++, handle.write(data)),
          sync: async () => {
            calls.sync++
            if (failSync > 0 && failSync--) throw Object.assign(new Error('EIO'), { code: 'EIO' })
            await handle.sync()
          },
          truncate: length => handle.truncate(length),
          close: () => handle.close(),
        }
      },
    }
    const log = await openLog(path, { fs })
    const cancel = (sessionId: string) => log.append({ action: 'task.cancelled', actor: { listener: 'host' }, detail: { sessionId } })
    const invalid = expect(
      log.append({ action: 'task.cancelled', actor: { listener: 'host' }, detail: { sessionId: 's-x', extra: 1 } as never }),
    ).rejects.toMatchObject({ code: 'audit-detail-invalid' })
    const heads = await Promise.all(Array.from({ length: 40 }, (_, index) => cancel(`s-${index}`)))
    await invalid
    expect(heads.map(head => head.seq)).toEqual(Array.from({ length: 40 }, (_, index) => index + 1))
    expect(calls).toEqual({ write: 1, sync: 1 })
    expect(log.head()).toEqual(heads.at(-1))
    expect(await log.hashAt(7)).toBe(heads[6]!.hash)
    expect(await verifyAuditFile(join(path, 'audit.jsonl'))).toMatchObject({ ok: true, records: 40 })

    // A batch whose sync fails is refused as a whole and cut back; the chain continues from the last acknowledged record.
    failSync = 1
    await Promise.all(
      [cancel('t-1'), cancel('t-2'), cancel('t-3')].map(result => expect(result).rejects.toMatchObject({ code: 'audit-unavailable' })),
    )
    expect(log.head()).toEqual(heads.at(-1))
    expect((await cancel('t-4')).seq).toBe(41)
    expect((await log.readBefore(42, 2)).map(record => record.detail.sessionId)).toEqual(['s-39', 't-4'])
    expect(await verifyAuditFile(join(path, 'audit.jsonl'))).toMatchObject({ ok: true, records: 41 })
  })

  describe('the checkpoint of a large log', () => {
    async function large(): Promise<{ path: string; file: string; lines: string[] }> {
      const path = directory()
      const log = await AuditLog.open(path, { checkpointMinBytes: 1 })
      await Promise.all(
        Array.from({ length: 30 }, (_, index) =>
          log.append({
            action: 'task.cancelled',
            actor: { listener: 'host' },
            target: `task-${index}`,
            detail: { sessionId: `task-${index}` },
          }),
        ),
      )
      await log.close()
      const file = join(path, 'audit.jsonl')
      return { path, file, lines: readFileSync(file, 'utf8').trimEnd().split('\n') }
    }
    const rewrite = (file: string, lines: string[]) => writeFileSync(file, `${lines.join('\n')}\n`)
    const forgeCheckpoint = (path: string, file: string, lines: string[]) => {
      const bytes = readFileSync(file)
      const last = JSON.parse(lines.at(-1)!)
      writeFileSync(
        join(path, 'audit.jsonl.checkpoint'),
        JSON.stringify({ v: 1, bytes: bytes.length, seq: last.seq, hash: last.hash, digest: sha256Hex(bytes) }),
      )
    }

    it('starts from where the chain was verified and verifies only the lines after it before opening', async () => {
      const { path, file, lines } = await large()
      expect(readdirSync(path).toSorted()).toEqual(['audit.jsonl', 'audit.jsonl.checkpoint'])
      const log = await openLog(path, { checkpointMinBytes: 1 })
      expect(log.head()).toEqual({ seq: 30, hash: JSON.parse(lines[29]!).hash })
      expect(log.latest(['task.cancelled'])?.detail).toEqual({ sessionId: 'task-29' })
      expect(await log.hashAt(3)).toBe(JSON.parse(lines[2]!).hash)
      await log.append({ action: 'task.cancelled', actor: { listener: 'host' }, detail: { sessionId: 'after' } })
      await log.close()
      cleanups.pop()
      // A line after the checkpoint is still verified before the log opens.
      const after = readFileSync(file, 'utf8').trimEnd().split('\n')
      after[30] = after[30]!.replace('"after"', '"other"')
      rewrite(file, after)
      await expect(AuditLog.open(path)).rejects.toMatchObject({ code: 'audit-chain-broken', message: expect.stringContaining('第 31 行') })
    })

    it('verifies the whole file again when the file no longer matches the checkpoint', async () => {
      const { path, file, lines } = await large()
      const changed = [...lines]
      changed[4] = changed[4]!.replace('"task-4"}', '"task-x"}')
      rewrite(file, changed)
      await expect(AuditLog.open(path)).rejects.toMatchObject({ code: 'audit-chain-broken', message: expect.stringContaining('第 5 行') })
      rewrite(file, lines.slice(0, 20))
      // Shorter than the checkpoint: verified from the start, and found whole.
      const log = await openLog(path)
      expect(log.head().seq).toBe(20)
    })

    it('refuses every append when a line the checkpoint covers does not verify, even with a checkpoint made to match it', async () => {
      const { path, file, lines } = await large()
      // The content changes and the record keeps its hash, and the checkpoint is redone for the changed bytes.
      const changed = [...lines]
      changed[2] = changed[2]!.replace('"sessionId":"task-2"', '"sessionId":"task-y"')
      rewrite(file, changed)
      forgeCheckpoint(path, file, changed)
      const log = await openLog(path, { checkpointMinBytes: 1 })
      await expect(log.assertVerified()).rejects.toMatchObject({ code: 'audit-chain-broken' })
      await expect(
        log.append({ action: 'task.cancelled', actor: { listener: 'host' }, detail: { sessionId: 'next' } }),
      ).rejects.toMatchObject({
        status: 500,
        code: 'audit-chain-broken',
        message: '审计记录在第 3 行校验失败。原文件已保留，请核对数据来源或恢复完整备份。',
      })
      await expect(
        log.append({ action: 'task.cancelled', actor: { listener: 'host' }, detail: { sessionId: 'later' } }),
      ).rejects.toMatchObject({ code: 'audit-chain-broken' })
      expect(readFileSync(file, 'utf8')).toBe(`${changed.join('\n')}\n`)
      await log.close()
      cleanups.pop()
      // Nothing was acknowledged on it, and no new checkpoint vouches for it.
      expect(JSON.parse(readFileSync(join(path, 'audit.jsonl.checkpoint'), 'utf8')).seq).toBe(30)
    })

    it('treats a checkpoint whose head is not the chain it covers as none', async () => {
      const { path, file, lines } = await large()
      const bytes = readFileSync(file)
      writeFileSync(
        join(path, 'audit.jsonl.checkpoint'),
        JSON.stringify({ v: 1, bytes: bytes.length, seq: 30, hash: '1'.repeat(64), digest: sha256Hex(bytes) }),
      )
      const log = await openLog(path)
      expect(log.head()).toEqual({ seq: 30, hash: JSON.parse(lines[29]!).hash })
      expect((await log.append({ action: 'task.cancelled', actor: { listener: 'host' }, detail: { sessionId: 'next' } })).seq).toBe(31)
    })
  })

  it('leaves no stray files behind on a clean run', async () => {
    const { path } = await populated()
    expect(readdirSync(path)).toEqual(['audit.jsonl'])
  })
})

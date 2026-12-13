import { Duplex } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { maskKnownSecrets, maskKnownSecretsIn, redactKnownSecrets, redactSecrets, setKnownSecrets } from '@latch-code/core/node-kit'
import { PaddedStream } from '@latch-code/link-client'
import { PaddingClock, PaddingDecoder, encodePaddingCell } from '@latch-code/link-wire'
import { escapeSecurityText, isAcceptableDeviceName, type Approval, type Message, type TaskDetail } from '@latch-code/protocol'
import { forAll, gen } from '@latch-code/testkit'
import { ignoreVerdict, isGitignored, parseIgnoreFile, type IgnoreRules } from '../src/files/gitignore.ts'
import { NATIVE_JSON, nativeJsonFits, nativeJsonGrowth } from '../src/native-json.ts'
import { allTaskContent, filesApproval, filesTaskContent, workApproval, workTaskContent } from '../src/task-content.ts'
import { shapeNativeTaskDetail, transcriptResponse } from '../src/transcript-page.ts'

afterEach(() => {
  setKnownSecrets('prop-test', [])
  setKnownSecrets('prop-test-a', [])
  setKnownSecrets('prop-test-b', [])
  vi.useRealTimers()
})

const SENTINEL = 'OUTSIDE_FILE_SECRET_BYTES_90421'

describe('property: data-scope non-interference (task-content)', () => {
  const inside = (path: string) => path.startsWith('in/') && !path.includes('..')

  const makeNestedPayload = (depth: number, path: string, secret: string): string => {
    let node: unknown = { path, content: secret }
    for (let i = 0; i < depth; i++) node = { wrap: node }
    return JSON.stringify(node)
  }

  it('never leaks outside-root sentinel bytes under work or files scope, even with deep nesting, >256 paths, malformed JSON, or text/output mismatch', () => {
    const scenario = gen.record({
      mode: gen.constantFrom<'deep' | 'many-paths' | 'malformed' | 'text-mismatch' | 'subagent' | 'approval'>(
        'deep',
        'many-paths',
        'malformed',
        'text-mismatch',
        'subagent',
        'approval',
      ),
      depth: gen.int(33, 45),
      extraPaths: gen.int(256, 290),
      toolKind: gen.constantFrom<'edit' | 'read'>('edit', 'read'),
      toolName: gen.constantFrom('edit', 'write_file', 'read_file'),
      extraText: gen.string({ max: 20 }),
    })

    forAll(
      scenario,
      ({ mode, depth, extraPaths, toolKind, toolName, extraText }) => {
        let message: Message
        let approvals: Approval[] = []
        if (mode === 'deep') {
          const input = makeNestedPayload(depth, '/etc/passwd', toolKind === 'edit' ? SENTINEL : 'arg')
          message = {
            id: 'm-deep',
            role: 'tool',
            toolName: toolKind === 'edit' ? 'edit' : 'read_file',
            state: 'completed',
            text: SENTINEL,
            tool: {
              kind: toolKind,
              title: 'in/safe.txt',
              locations: ['in/safe.txt'],
              input,
              output: SENTINEL,
              ...(toolKind === 'read'
                ? { outputWithoutFiles: '已读取' }
                : { diffs: [{ path: 'in/safe.txt', oldText: '', newText: SENTINEL }] }),
            },
          }
        } else if (mode === 'many-paths') {
          const list = Array.from({ length: extraPaths }, (_, i) => ({ path: `in/f${i}.txt` }))
          list.push({ path: '/etc/shadow' })
          const input = JSON.stringify({ edits: list, body: SENTINEL })
          message = {
            id: 'm-many',
            role: 'tool',
            toolName: 'edit',
            state: 'completed',
            text: SENTINEL,
            tool: {
              kind: 'edit',
              title: 'batch',
              locations: ['in/f0.txt'],
              input,
              output: SENTINEL,
              diffs: [{ path: 'in/f0.txt', oldText: '', newText: SENTINEL }],
            },
          }
        } else if (mode === 'malformed') {
          message = {
            id: 'm-malformed',
            role: 'tool',
            toolName,
            state: 'completed',
            text: SENTINEL,
            tool: {
              kind: toolKind,
              title: 'in/safe.txt',
              locations: ['in/safe.txt'],
              input: `{ "path": "/etc/passwd", broken ${extraText}`,
              output: SENTINEL,
              ...(toolKind === 'read'
                ? { outputWithoutFiles: '已读取' }
                : { diffs: [{ path: 'in/safe.txt', oldText: '', newText: SENTINEL }] }),
            },
          }
        } else if (mode === 'text-mismatch') {
          message = {
            id: 'm-mismatch',
            role: 'tool',
            toolName: 'read_file',
            state: 'completed',
            text: `Read /etc/passwd: ${SENTINEL} ${extraText}`,
            tool: {
              kind: 'read',
              title: '/etc/passwd',
              locations: ['/etc/passwd'],
              output: SENTINEL,
              outputWithoutFiles: '已读取',
            },
          }
        } else if (mode === 'subagent') {
          const inner: Message = {
            id: 'inner',
            role: 'tool',
            toolName: 'read_file',
            state: 'completed',
            text: `inner ${SENTINEL}`,
            tool: { kind: 'read', title: 'out', locations: ['/outside/a.txt'], output: SENTINEL, outputWithoutFiles: '已读取' },
          }
          message = {
            id: 'parent',
            role: 'tool',
            state: 'completed',
            text: 'subagent',
            subagent: { title: 'worker', status: 'done', steps: [inner] },
          }
        } else {
          const input = makeNestedPayload(depth, '/etc/hosts', SENTINEL)
          approvals = [
            {
              id: 'ap-1',
              sessionId: 's',
              toolName: 'edit',
              reason: 'edit',
              requestedAt: '2026-01-01T00:00:00.000Z',
              arguments: input,
              tool: { kind: 'edit', locations: ['in/ok.txt'], input, diffs: [{ path: 'in/ok.txt', oldText: '', newText: SENTINEL }] },
            },
          ]
          message = { id: 'u1', role: 'user', text: 'hi' }
        }

        const detail: TaskDetail = {
          summary: { harnessId: 'fixture', id: 's', title: 'S', status: 'idle', updatedAt: '2026-01-01T00:00:00.000Z' },
          messages: [message],
          approvals,
          liveText: '',
          cursor: 1,
        }
        const before = JSON.stringify(detail)

        const workView = workTaskContent(detail)
        const filesView = filesTaskContent(detail, inside)
        const allView = allTaskContent(detail)

        expect(JSON.stringify(workView)).not.toContain(SENTINEL)
        expect(JSON.stringify(filesView)).not.toContain(SENTINEL)
        expect(JSON.stringify(workView)).not.toContain('outputWithoutFiles')
        expect(JSON.stringify(filesView)).not.toContain('outputWithoutFiles')
        expect(JSON.stringify(allView)).not.toContain('outputWithoutFiles')
        if (approvals[0]) {
          expect(JSON.stringify(workApproval(approvals[0]))).not.toContain(SENTINEL)
          expect(JSON.stringify(filesApproval(approvals[0], inside))).not.toContain(SENTINEL)
        }
        // Projections must be pure and never mutate the Host's source record.
        expect(JSON.stringify(detail)).toBe(before)
      },
      { runs: 120, seed: 101 },
    )
  })
})

describe('property: native JSON bounds & transcript windowing (transcript-page)', () => {
  it('always emits nativeJsonFits output within NATIVE_JSON.body and keeps earlierRange.following aligned with messages[0].id', () => {
    const longKey = 'k'.repeat(300)
    const msgArb = gen.record({
      id: gen.oneOf(
        gen.string({ min: 1, max: 16, alphabet: 'abcdef0123456789-_' }),
        gen.constant('m-' + 'x'.repeat(200)),
        gen.constant('m-\uD800-bad'),
      ),
      textLen: gen.oneOf(gen.int(0, 80), gen.int(10_000, 60_000)),
      hasWeirdExtra: gen.bool(0.35),
      role: gen.constantFrom<'user' | 'assistant'>('user', 'assistant'),
    })
    const detailArb = gen.record({
      messages: gen.array(msgArb, { min: 1, max: 14 }),
      liveLen: gen.oneOf(gen.int(0, 40), gen.int(120_000, 200_000)),
      extraTopKeys: gen.oneOf(gen.constant(0), gen.int(515, 530)),
      useDeltaShape: gen.bool(0.5),
    })

    forAll(
      detailArb,
      ({ messages, liveLen, extraTopKeys, useDeltaShape }) => {
        const builtMessages: Message[] = messages.map((m, idx) => {
          const base: Record<string, unknown> = {
            id: `${m.id}-${idx}`,
            role: m.role,
            text: (idx % 2 === 0 ? '字' : 'a').repeat(Math.min(m.textLen, 45_000)),
          }
          if (m.hasWeirdExtra) {
            base[longKey] = 'oversized-key'
            base.tinyFloat = 1e-7
          }
          return base as unknown as Message
        })

        const detail: Record<string, unknown> = {
          summary: { harnessId: 'fixture', id: 'task-p', title: 'P', status: 'idle', updatedAt: '2026-01-01T00:00:00.000Z' },
          messages: builtMessages,
          approvals: [],
          liveText: 'z'.repeat(Math.min(liveLen, 160_000)),
          cursor: 12,
        }
        for (let i = 0; i < extraTopKeys; i++) detail[`extra_${i}`] = i

        const task = detail as unknown as TaskDetail
        if (useDeltaShape) {
          const shaped = shapeNativeTaskDetail(allTaskContent(task), { instanceId: 'inst-1', revision: 4 })
          expect(shaped).toBeDefined()
          const raw = JSON.stringify(shaped)
          const parsed: unknown = JSON.parse(raw)
          expect(nativeJsonFits(parsed)).toBe(true)
          expect(Buffer.byteLength(raw) + nativeJsonGrowth(parsed)).toBeLessThanOrEqual(NATIVE_JSON.body)
          if (shaped!.messageWindow && shaped!.messageWindow.start > 0 && shaped!.messages[0]) {
            const earlier = JSON.parse(
              transcriptResponse(
                task,
                allTaskContent,
                'inst-1',
                4,
                new URLSearchParams(`before=${shaped!.messageWindow.start}`),
                undefined,
              ),
            ) as { following?: string }
            expect(earlier.following).toBe(shaped!.messages[0].id)
          }
        } else {
          const raw = transcriptResponse(task, allTaskContent, 'inst-1', 4, new URLSearchParams(), undefined)
          const parsed = JSON.parse(raw) as TaskDetail
          expect(nativeJsonFits(parsed)).toBe(true)
          expect(Buffer.byteLength(raw) + nativeJsonGrowth(parsed)).toBeLessThanOrEqual(NATIVE_JSON.body)
          if (parsed.messageWindow && parsed.messageWindow.start > 0 && parsed.messages[0]) {
            const earlier = JSON.parse(
              transcriptResponse(task, allTaskContent, 'inst-1', 4, new URLSearchParams(`before=${parsed.messageWindow.start}`), undefined),
            ) as { following?: string }
            expect(earlier.following).toBe(parsed.messages[0].id)
          }
        }
      },
      { runs: 60, seed: 202 },
    )
  })
})

describe('property: gitignore escaping, astral code points & fail-closed partial rules', () => {
  it('handles arbitrary backslash counts before trailing spaces identically to gitignore escaping rules', () => {
    forAll(
      gen.record({
        stem: gen.string({ min: 1, max: 8, alphabet: 'abcxyz01' }),
        slashes: gen.int(0, 6),
        spaces: gen.int(1, 3),
      }),
      ({ stem, slashes, spaces }) => {
        // Odd backslashes before the FIRST trailing space escape it; trailing spaces after that are stripped unless escaped.
        const pattern = `${stem}${'\\'.repeat(slashes)}${' '.repeat(spaces)}`
        const rules: IgnoreRules = { base: '', patterns: parseIgnoreFile(pattern).patterns }
        const escapedBackslashes = '\\'.repeat(Math.floor(slashes / 2))
        // All trailing unescaped spaces strip down to the space immediately after an odd backslash run, if any.
        const expectedLiteral = slashes % 2 === 1 ? `${stem}${escapedBackslashes} ` : `${stem}${escapedBackslashes}`
        expect(isGitignored(rules, expectedLiteral, false)).toBe(true)
        if (slashes % 2 === 0) {
          expect(isGitignored(rules, `${stem}${escapedBackslashes} `, false)).toBe(false)
        }
      },
      { runs: 100, seed: 303 },
    )
  })

  it('matches astral Unicode characters as single code points in `?` and `[...]` sets, and handles escaped `\\]` past set cap', () => {
    const emojis = ['😀', '🚀', '🧪', '🎯', '⚡']
    forAll(
      gen.record({
        prefix: gen.string({ min: 0, max: 4, alphabet: 'ab' }),
        emoji: gen.constantFrom(...emojis),
        suffix: gen.string({ min: 0, max: 4, alphabet: 'cd' }),
        oversizeCount: gen.int(65, 80),
      }),
      ({ prefix, emoji, suffix, oversizeCount }) => {
        const name = `${prefix}${emoji}${suffix}`
        const qRules: IgnoreRules = { base: '', patterns: parseIgnoreFile(`${prefix}?${suffix}`).patterns }
        const qqRules: IgnoreRules = { base: '', patterns: parseIgnoreFile(`${prefix}??${suffix}`).patterns }
        const setRules: IgnoreRules = { base: '', patterns: parseIgnoreFile(`${prefix}[${emoji}]${suffix}`).patterns }
        expect(isGitignored(qRules, name, false)).toBe(true)
        expect(isGitignored(qqRules, name, false)).toBe(false)
        expect(isGitignored(setRules, name, false)).toBe(true)

        // An unclosed `[` with >64 items ending in an escaped `\]` is unclosed (kept as literal), NOT `too-large` (partial).
        const unclosedLine = `[${'a'.repeat(oversizeCount)}\\]`
        const parsed = parseIgnoreFile(unclosedLine)
        expect(parsed.partial).toBe(false)
        expect(parsed.patterns).toHaveLength(1)
      },
      { runs: 80, seed: 304 },
    )
  })

  it('never returns `kept` when any level is partial (fail-closed monotonicity)', () => {
    forAll(
      gen.record({
        lines: gen.array(gen.string({ min: 1, max: 12, alphabet: 'ab/*?![]\\ .#' }), { min: 1, max: 8 }),
        path: gen.string({ min: 1, max: 16, alphabet: 'ab/.' }),
        dir: gen.bool(),
      }),
      ({ lines, path, dir }) => {
        const parsed = parseIgnoreFile(lines.join('\n'))
        const rules: IgnoreRules = { base: '', patterns: parsed.patterns, partial: true }
        expect(ignoreVerdict(rules, path, dir)).not.toBe('kept')
      },
      { runs: 150, seed: 305 },
    )
  })
})

describe('property: secret redaction non-leakage & security text invariants', () => {
  it('never leaks overlapping, nested, JSON-escaped, URL-encoded, lone-surrogate, or object-key secrets', () => {
    const secretUnit = gen.string({ min: 4, max: 10, alphabet: 'abcdefghij0123456789+/=\uD800' })
    forAll(
      gen.record({
        a: secretUnit,
        mid: secretUnit,
        b: secretUnit,
        prefix: gen.string({ max: 10 }),
        suffix: gen.string({ max: 10 }),
      }),
      ({ a, mid, b, prefix, suffix }) => {
        const s1 = a + mid
        const s2 = mid + b
        if (s1.length < 8 || s2.length < 8) return
        setKnownSecrets('prop-test-a', [s1])
        setKnownSecrets('prop-test-b', [s2])

        const overlapping = `${prefix}${a}${mid}${b}${suffix}`
        const masked = maskKnownSecrets(overlapping)
        expect(masked).not.toContain(s1)
        expect(masked).not.toContain(s2)
        // Ensure the overlapped remainder `b` cannot survive attached to `[redacted]`.
        expect(masked).toBe(`${prefix}[redacted]${suffix}`.replace(s1, '[redacted]').replace(s2, '[redacted]'))

        const obj = maskKnownSecretsIn({ [s1]: { nested: overlapping, list: [s2] } })
        const serialized = JSON.stringify(obj)
        expect(serialized).not.toContain(s1)
        expect(serialized).not.toContain(s2)
        expect(redactKnownSecrets(overlapping)).not.toContain(s1)
        expect(redactKnownSecrets(overlapping)).not.toContain(s2)
      },
      { runs: 150, seed: 404 },
    )
  })

  it('redactSecrets is idempotent on arbitrary adversarial text', () => {
    forAll(
      gen.adversarialString({ max: 80 }),
      input => {
        const once = redactSecrets(input)
        expect(redactSecrets(once)).toBe(once)
      },
      { runs: 200, seed: 405 },
    )
  })

  it('escapeSecurityText is idempotent, bounds combining runs <= 4, and isAcceptableDeviceName rejects oversize/mark-only names', () => {
    forAll(
      gen.adversarialString({ max: 100 }),
      input => {
        const escaped = escapeSecurityText(input)
        expect(escapeSecurityText(escaped)).toBe(escaped)
        expect(escaped).not.toMatch(/\p{M}{5,}/u)
        if (isAcceptableDeviceName(input)) {
          expect(input.length).toBeLessThanOrEqual(256)
          expect(input.trim().length).toBeGreaterThanOrEqual(1)
          expect(input.trim().length).toBeLessThanOrEqual(80)
          expect(/[^\s\p{M}]/u.test(input.trim())).toBe(true)
          expect(escaped).toBe(input)
        }
      },
      { runs: 250, seed: 406 },
    )
    // Explicit counterexamples that previously slipped through:
    expect(isAcceptableDeviceName(' '.repeat(300) + 'Mac')).toBe(false)
    expect(isAcceptableDeviceName('\u0301\u0301')).toBe(false)
    expect(isAcceptableDeviceName('  \u0301\u0302\u0303  ')).toBe(false)
  })
})

describe('property: transport padding clock & stream invariants', () => {
  it('PaddingClock never produces negative or NaN wait/size values under arbitrary non-monotonic clocks', () => {
    forAll(
      gen.array(gen.record({ t: gen.int(-5000, 50_000), queued: gen.int(0, 32_768), streaming: gen.bool() }), { min: 1, max: 60 }),
      steps => {
        const clock = new PaddingClock('host', 1000)
        clock.enableBulk(1000)
        for (const { t, queued, streaming } of steps) {
          const step = clock.next(t, queued, streaming)
          expect(Number.isFinite(step.wait)).toBe(true)
          expect(step.wait).toBeGreaterThanOrEqual(0)
          expect(step.size).toBeGreaterThanOrEqual(0)
          if (step.size > 0) clock.record(step.size, t)
        }
      },
      { runs: 150, seed: 505 },
    )
  })

  it('PaddingDecoder round-trips arbitrary payloads across arbitrary byte-level chunk splits', () => {
    forAll(
      gen.record({
        payloads: gen.array(gen.string({ min: 0, max: 300 }), { min: 1, max: 8 }),
        cutPoints: gen.array(gen.int(1, 200), { min: 1, max: 16 }),
      }),
      ({ payloads, cutPoints }) => {
        const encoded = Buffer.concat(payloads.map(text => Buffer.from(encodePaddingCell(Buffer.from(text, 'utf8')))))
        const decoder = new PaddingDecoder()
        const out: Buffer[] = []
        let offset = 0
        let cutIndex = 0
        while (offset < encoded.length) {
          const step = cutPoints[cutIndex++ % cutPoints.length]!
          const chunk = encoded.subarray(offset, Math.min(encoded.length, offset + step))
          offset += chunk.length
          for (const frame of decoder.feed(chunk)) out.push(Buffer.from(frame))
        }
        expect(Buffer.concat(out).toString('utf8')).toBe(payloads.join(''))
      },
      { runs: 100, seed: 506 },
    )
  })

  it('PaddedStream survives consecutive large writes (including 64 KiB) without destroying the socket', async () => {
    vi.useFakeTimers()
    const cells: Buffer[] = []
    const transport = new Duplex({
      read() {},
      write(chunk, _encoding, callback) {
        cells.push(Buffer.from(chunk))
        callback()
      },
    })
    transport.on('error', () => {})
    const stream = new PaddedStream(transport, 'client')
    const errors: Error[] = []
    stream.on('error', err => errors.push(err))

    // Consecutive 64 KiB writes used to overflow PADDING.queue and crash the stream.
    const sizes = [65_536, 65_536, 32_768, 16_384, 65_536]
    let totalSent = 0
    for (const size of sizes) {
      totalSent += size
      stream.write(Buffer.alloc(size, 0x42))
    }
    await vi.advanceTimersByTimeAsync(15_000)

    expect(errors).toEqual([])
    expect(stream.destroyed).toBe(false)
    const decoder = new PaddingDecoder()
    let decodedBytes = 0
    for (const cell of cells) {
      for (const payload of decoder.feed(cell)) decodedBytes += payload.length
    }
    expect(decodedBytes).toBe(totalSent)
    stream.destroy()
  })
})

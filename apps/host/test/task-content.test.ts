import { mkdir, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Message, TaskDetail } from '@latch-code/protocol'
import { createInsideRootsChecker, insideRootsSync, rootsStatFingerprintSync } from '../src/paths.ts'
import {
  allApproval,
  allTaskContent,
  deepFreezePlain,
  filesTaskContent,
  isDeepFrozen,
  replayProjectionSource,
  workApproval,
  workTaskContent,
} from '../src/task-content.ts'
import { transcriptResponse } from '../src/transcript-page.ts'
import { NativeReplay } from '../src/native-replay.ts'

const secret = 'FILE_BODY_SENTINEL_4896'
const note = 'TOOL_OUTCOME_UNKNOWN: 结果未知，请先核对它做了什么。Latch 不会自动重做。'
const source = (messages: Message[]): TaskDetail => ({
  summary: { harnessId: 'fixture', id: 'task', title: 'Task', status: 'interrupted', updatedAt: '2026-11-14T00:00:00.000Z' },
  messages,
  approvals: [],
  liveText: '',
  cursor: 9,
})
const edit = (changes: Partial<Message> = {}): Message => ({
  id: 'edit-1',
  role: 'tool',
  toolName: 'edit',
  state: 'failed',
  text: `${secret}\n\n${note}`,
  tool: {
    kind: 'edit',
    title: 'Edit notes.txt',
    locations: ['notes.txt'],
    input: JSON.stringify({ path: 'notes.txt', oldText: secret, newText: secret }),
    output: `${secret}\n\n${note}`,
    diffs: [{ path: 'notes.txt', oldText: secret, newText: secret }],
    decision: { outcome: 'allowed', at: '2026-11-14T00:00:00.000Z', via: 'other-device' },
  },
  ...changes,
})

describe('restricted tool presentation', () => {
  it('retains text without disclosing unsafe legacy MCP view addresses in any projection', () => {
    const row = edit({
      state: 'completed',
      text: 'Readable result',
      tool: {
        title: 'View',
        mcpApp: {
          serverId: 'mcp_' + 'A'.repeat(22),
          serverName: 'Example',
          toolName: 'view',
          resourceUri: 'ui://example/report?%74oken=fixture',
        },
      },
    })
    const detail = source([row])
    for (const projected of [allTaskContent(detail), filesTaskContent(detail, () => true), workTaskContent(detail)]) {
      expect(projected.messages[0]?.tool?.mcpApp).toBeUndefined()
      expect(projected.messages[0]?.text).toBe('Readable result')
    }
    expect(row.tool?.mcpApp).toBeDefined()
  })
  it('pages the current device projection including the earliest message, all metadata and surrogate boundaries', () => {
    const older = 'a'.repeat(11_999) + '😀' + 'z'.repeat(40_000)
    const original = source([{ id: 'first', role: 'user', text: older }, edit()])
    original.liveReasoning = 'x'.repeat(1_050_000)
    const page = (q: string, match?: string) =>
      JSON.parse(transcriptResponse(original, workTaskContent, 'host', 4, new URLSearchParams(q), match))
    // Live reasoning past what a phone decodes keeps its tail; the conversation itself comes whole.
    const opened = page('')
    expect(opened.bodyFormat).toBeUndefined()
    expect(opened.messages.map((message: Message) => message.id)).toEqual(['first', 'edit-1'])
    expect(opened.messageWindow).toEqual({ start: 0, total: 2, clipped: ['liveReasoning'] })
    expect(opened.liveReasoning.length).toBeLessThan(131_072)
    expect(page('row=1')).toMatchObject({ index: 1, count: 2, role: 'tool', messageId: 'edit-1', bodyFormat: 'transcript-v1' })
    const initial = page('row=0')
    const value = [initial.text]
    for (let i = 1; i < initial.parts; i++) value.push(page('row=0&part=' + i, '"' + initial.version + '"').text)
    expect(value.join('')).toBe(older)
    expect(value[0]).toMatch(/😀$/u)
    expect(page('row=1&fields=details').text).not.toContain(secret)
    const state = page('row=state')
    expect(state.parts).toBeGreaterThan(80)
    expect(state.text).toContain('"summary"')
    original.messages[0]!.text = 'b' + older.slice(1)
    expect(() => page('row=0&part=1', '"' + initial.version + '"')).toThrow()
    expect(() => page('row=0&part=1')).toThrow()
    expect(() => page('row=0&part=123456')).toThrow()
    expect(() => page('row=3')).toThrow()
    original.messages[0]!.text = String.fromCharCode(0xd800) + older
    const malformed = page('row=0')
    expect(malformed.encoding).toBe('json-string')
    expect(JSON.parse(malformed.text).charCodeAt(0)).toBe(0xd800)
    original.messages[0]!.text = '�' + older
    expect(() => page('row=0&part=1', '"' + malformed.version + '"')).toThrow()
  })

  it('opens a long session on its newest messages sized by what the device may see, and pages only what cannot fit', () => {
    // 228 messages of file edits with 12 KB results and path-heavy replies: over 1 MiB, like an ordinary agent session.
    const messages: Message[] = Array.from({ length: 228 }, (_, index) =>
      index % 2
        ? edit({ id: `edit-${index}`, tool: { ...edit().tool!, output: `${secret} ${'/'.repeat(4_000)}${'x'.repeat(8_000)}` } })
        : { id: `reply-${index}`, role: 'assistant', text: `[file](file:///Users/me/project/src/${index}.ts) **done**` },
    )
    const original = source(messages)
    const read = (project: (detail: TaskDetail) => TaskDetail, q = '') => {
      const body = transcriptResponse(original, project, 'host', 7, new URLSearchParams(q), undefined)
      return { body, value: JSON.parse(body) as TaskDetail & { bodyFormat?: string } }
    }
    const all = read(allTaskContent)
    expect(all.value.bodyFormat).toBeUndefined()
    expect(Buffer.byteLength(all.body)).toBeLessThanOrEqual(393_216)
    expect(all.value.messages.at(-1)!.id).toBe('edit-227')
    expect(all.value.messageWindow).toEqual({ start: 228 - all.value.messages.length, total: 228 })
    expect(all.value.messages[0]!.id).toBe(messages[all.value.messageWindow!.start]!.id)
    expect(all.value).toMatchObject({ sync: { instanceId: 'host', revision: 7 }, liveText: '', cursor: 9 })
    // The edit results this device may not see do not count: it gets more of the newest messages, never hidden bytes.
    const work = read(workTaskContent)
    expect(work.body).not.toContain(secret)
    expect(work.value.messageWindow?.start ?? 0).toBeLessThan(all.value.messageWindow!.start)
    expect(work.value.messages.length).toBeGreaterThan(all.value.messages.length)
    // Earlier messages keep their indices for the one-by-one reader.
    const earlier = JSON.parse(
      transcriptResponse(original, allTaskContent, 'host', 7, new URLSearchParams(`row=${all.value.messageWindow!.start - 1}`), undefined),
    )
    expect(earlier).toMatchObject({ bodyFormat: 'transcript-v1', index: all.value.messageWindow!.start - 1, count: 228 })
    // Asked for directly, even a session that fits whole is marked as a window; a window never goes with a row.
    const short = source(messages.slice(-4))
    const tail = JSON.parse(transcriptResponse(short, allTaskContent, 'host', 7, new URLSearchParams('window=tail'), undefined))
    expect(tail.messages).toHaveLength(4)
    expect(tail.messageWindow).toEqual({ start: 0, total: 4 })
    expect(() => transcriptResponse(short, allTaskContent, 'host', 7, new URLSearchParams('window=tail&row=1'), undefined)).toThrow()
    expect(() => transcriptResponse(short, allTaskContent, 'host', 7, new URLSearchParams('window=head'), undefined)).toThrow()
    // A single newest message too large to show comes as a clipped stand-in, still a conversation one can reply in.
    const huge = source([...messages.slice(0, 3), { id: 'huge', role: 'assistant', text: '字'.repeat(400_000) + '末', createdAt: 'then' }])
    const clipped = JSON.parse(transcriptResponse(huge, allTaskContent, 'host', 7, new URLSearchParams(), undefined)) as TaskDetail
    expect(clipped.messageWindow).toEqual({ start: 0, total: 4 })
    expect(clipped.messages.at(-1)).toMatchObject({ id: 'huge', role: 'assistant', createdAt: 'then', clipped: ['text'] })
    expect(clipped.messages.at(-1)!.text).toMatch(/^字+\n\n…\n\n字+末$/u)
  })

  it('shows a call named as simulator input with its real arguments unless they have the tool’s exact shape', () => {
    const approval = (args: Record<string, unknown>) => ({
      id: 'approval-1',
      sessionId: 'task',
      toolName: 'latch-browser.device_tap',
      reason: 'Tap',
      arguments: JSON.stringify(args),
      requestedAt: '2026-11-14T00:00:00.000Z',
    })
    const odd = approval({ udid: '22222222-2222-4222-8222-222222222222', x: 1, y: 1, path: '/etc/hosts' })
    for (const project of [allApproval, workApproval]) {
      expect(project(odd).arguments).toBe(odd.arguments)
      expect(project(approval({ udid: '22222222-2222-4222-8222-222222222222', x: 1, y: 1 })).arguments).toBe('1 个触点')
    }
    const row: Message = {
      id: 'tool-1',
      role: 'tool',
      toolName: 'latch-browser.device_type_text',
      state: 'completed',
      text: 'typed',
      tool: { kind: 'other', input: JSON.stringify({ udid: 'not-a-udid', text: 'secret words' }) },
    }
    for (const project of [allTaskContent, workTaskContent])
      expect(project(source([row])).messages[0]?.tool?.input).toContain('secret words')
  })

  it('keeps projection provenance off every all-data message, child step and approval without changing original content', () => {
    const original = edit()
    original.tool!.outputWithoutFiles = 'PRIVATE_PROJECTION_HINT'
    const parent: Message = { id: 'parent', role: 'tool', text: 'Parent', subagent: { title: 'Child', status: 'done', steps: [original] } }
    const approval = { id: 'ask', sessionId: 'task', toolName: 'edit', reason: 'Write', requestedAt: 'now', tool: original.tool }
    const detail = { ...source([original, parent]), approvals: [approval] }
    const saved = structuredClone(detail),
      shown = allTaskContent(detail)
    expect(JSON.stringify(shown)).not.toContain('PRIVATE_PROJECTION_HINT')
    expect(JSON.stringify(shown)).not.toContain('outputWithoutFiles')
    expect(shown.messages[0]!.text).toBe(original.text)
    expect(shown.messages[0]!.tool!.diffs).toEqual(original.tool!.diffs)
    expect(allApproval(approval).tool).not.toHaveProperty('outputWithoutFiles')
    expect(detail).toEqual(saved)
    const replay = replayProjectionSource(structuredClone(shown), detail)
    expect(workTaskContent(replay)).toEqual(workTaskContent(detail))
    for (const inside of [true, false]) expect(filesTaskContent(replay, () => inside)).toEqual(filesTaskContent(detail, () => inside))
    expect(JSON.stringify(shown)).not.toContain('outputWithoutFiles')
  })

  it('retains the live outcome code when the safe summary exceeds its file output', () => {
    const text = 'TOOL_OUTCOME_UNKNOWN:'
    const detail = source([edit({ text, tool: { kind: 'read', output: text, outputWithoutFiles: note } })])
    const replay = replayProjectionSource(allTaskContent(detail), detail)
    expect(workTaskContent(replay)).toEqual(workTaskContent(detail))
    expect(workTaskContent(replay).messages[0]?.text).toBe(text)
  })

  it('does not expand small withheld results beyond the existing native event limit', () => {
    const detail = source(
      Array.from({ length: 9000 }, (_, index) => ({
        id: `tiny-${index}`,
        role: 'tool' as const,
        state: 'completed' as const,
        text: 'x',
        tool: { kind: 'edit' as const, output: 'x' },
      })),
    )
    const event = new NativeReplay('instance').publish({
      type: 'task-state',
      instanceId: 'instance',
      revision: 1,
      sessionId: 'task',
      detail,
    })
    expect(event.type).toBe('task-state')
    if (event.type !== 'task-state') throw new Error('The fixture itself exceeded the native limit')
    expect(Buffer.byteLength(JSON.stringify({ ...event, detail: workTaskContent(event.detail) }))).toBeLessThanOrEqual(1_048_000)
  })

  it('withholds legacy edit bodies and copies while preserving paths, identity and unknown outcome', () => {
    const detail = source([edit()]),
      saved = structuredClone(detail)
    const shown = workTaskContent(detail)
    expect(JSON.stringify(shown)).not.toContain(secret)
    expect(shown.messages[0]).toMatchObject({
      id: 'edit-1',
      state: 'failed',
      tool: { locations: ['notes.txt'], decision: saved.messages[0]!.tool!.decision },
    })
    expect(shown.messages[0]!.tool!.output).toContain(note)
    expect(shown.messages[0]!.text).toContain(note)
    expect(shown.messages[0]!.tool!.diffs).toBeUndefined()
    expect(detail).toEqual(saved)
  })

  it('keeps exact safe numeric lexemes and escaped paths, but never numeric file content or opaque keys', () => {
    const input =
      '{ "file\\u0050ath": "notes.txt", "content": [70,73,76,69], "bytes":9007199254740993,"offset":-0,"length":0.10000000000000001,"'
      + secret
      + '":"opaque" }'
    const approval = workApproval({
      id: 'ask',
      sessionId: 'task',
      toolName: 'edit',
      reason: 'Review the write',
      requestedAt: 'now',
      arguments: input,
      tool: { kind: 'edit', input },
    })
    expect(approval.arguments).toContain('"file\\u0050ath":"notes.txt"')
    expect(approval.arguments).toContain('"bytes":9007199254740993')
    expect(approval.arguments).toContain('"offset":-0')
    expect(approval.arguments).toContain('"length":0.10000000000000001')
    expect(approval.arguments).not.toContain('[70,73,76,69]')
    expect(JSON.stringify(approval)).not.toContain(secret)
    expect(JSON.parse(approval.arguments!)).toHaveProperty('filePath', 'notes.txt')
  })

  it('uses the producer safe result without losing its ordinary output or unknown note', () => {
    const message = edit()
    message.text = message.tool!.output = `The write result is not confirmed.\n${secret}\n\n${note}`
    message.tool!.outputWithoutFiles = `The write result is not confirmed.\n\n${note}`
    const shown = workTaskContent(source([message])).messages[0]!
    expect(shown.tool!.output).toBe(message.tool!.outputWithoutFiles)
    expect(shown.text).toBe(message.tool!.outputWithoutFiles)
    expect(shown.tool).not.toHaveProperty('outputWithoutFiles')
    expect(JSON.stringify(shown)).not.toContain(secret)
  })

  it('refuses a producer summary that would expand the encoded edit result', () => {
    const message = edit({ text: 'x', tool: { kind: 'edit', output: 'x', outputWithoutFiles: 'longer invented summary' } })
    const shown = workTaskContent(source([message])).messages[0]!
    expect(shown.text).toBe('')
    expect(shown.tool!.output).toBe('')
    expect(JSON.stringify(shown)).not.toContain('longer invented summary')
  })

  it('projects nested subagent edits but leaves ordinary commands, MCP results and chat text intact', () => {
    const ordinary: Message = {
      id: 'command',
      role: 'tool',
      state: 'completed',
      text: secret,
      toolName: 'mcp.read',
      tool: { kind: 'execute', input: `echo '${secret}'`, output: secret },
    }
    const parent: Message = {
      id: 'child',
      role: 'tool',
      text: 'Subagent',
      subagent: {
        title: 'Helper',
        status: 'failed',
        steps: [edit()],
      },
    }
    const result = workTaskContent(source([ordinary, { id: 'chat', role: 'assistant', text: secret }, parent]))
    expect(result.messages[0]).toEqual(ordinary)
    expect(result.messages[1]!.text).toBe(secret)
    expect(JSON.stringify(result.messages[2])).not.toContain(secret)
    expect(result.messages[2]!.subagent!.steps[0]!.id).toBe('edit-1')
  })

  it('preserves historical rejection and error evidence without interpreting code as a final result', () => {
    const messages = ['APPROVAL_REJECTED: no', `TOOL_ERROR: ${secret}`, `${secret}\n+const note = 'TOOL_OUTCOME_UNKNOWN:'`].map((text, i) =>
      edit({ id: `old-${i}`, text, tool: { kind: 'edit', output: text } }),
    )
    const shown = workTaskContent(source(messages)).messages
    expect(shown[0]!.tool!.output).toMatch(/^APPROVAL_REJECTED:/u)
    expect(shown[1]!.tool!.output).toContain('TOOL_ERROR:')
    expect(shown[2]!.tool!.output).not.toContain('TOOL_OUTCOME_UNKNOWN')
    expect(JSON.stringify(shown)).not.toContain(secret)
  })

  it('retains enriched subagent brief, role, stats and result under work scope while stripping nested file diffs', () => {
    const child: Message = {
      id: 'subagent:worker-1',
      role: 'tool',
      state: 'completed',
      text: 'Subagent',
      subagent: {
        title: 'Output 123 Worker',
        role: 'research',
        model: 'Gemini 4 Carbon',
        workspaceMode: 'branch',
        observability: 'streamed',
        async: true,
        prompt: 'Inspect notes.txt and reply 123',
        result: '123',
        status: 'done',
        stats: { toolCount: 1, usage: { inputTokens: 80, outputTokens: 12 } },
        steps: [edit()],
      },
    }
    const projected = workTaskContent(source([child])).messages[0]!
    expect(projected.subagent).toMatchObject({
      title: 'Output 123 Worker',
      role: 'research',
      model: 'Gemini 4 Carbon',
      workspaceMode: 'branch',
      observability: 'streamed',
      prompt: 'Inspect notes.txt and reply 123',
      result: '123',
      stats: { toolCount: 1, usage: { inputTokens: 80, outputTokens: 12 } },
    })
    expect(projected.subagent!.steps[0]!.tool!.diffs).toBeUndefined()
    expect(JSON.stringify(projected)).not.toContain(secret)
  })
})

describe('filesTaskContent memoization and insideRoots checker', () => {
  const clean: Array<() => Promise<void>> = []
  afterEach(async () => {
    for (const step of clean.splice(0).reverse()) await step()
  })

  it('memoizes deep-frozen messages (including nested subagents) per cacheScope and invalidates when scope changes', () => {
    const insideMsg = deepFreezePlain(edit({ id: 'edit-in' }))
    const outsideMsg = deepFreezePlain(
      edit({
        id: 'edit-out',
        tool: {
          ...edit().tool!,
          locations: ['/outside/secret.txt'],
          diffs: [{ path: '/outside/secret.txt', oldText: secret, newText: secret }],
        },
      }),
    )
    const parentMsg = deepFreezePlain<Message>({
      id: 'parent-frozen',
      role: 'tool',
      text: 'Parent',
      subagent: { title: 'Worker', status: 'done', steps: [insideMsg, outsideMsg] },
    })
    const detail = source([insideMsg, outsideMsg, parentMsg])
    const insideSpy = vi.fn((path: string) => path === 'notes.txt')

    // First call populates WeakMap under scope-1.
    const first = filesTaskContent(detail, insideSpy, 'scope-1')
    const callsAfterFirst = insideSpy.mock.calls.length
    expect(callsAfterFirst).toBeGreaterThan(0)
    expect(first.messages[0]!.tool!.diffs).toBeDefined()
    expect(first.messages[1]!.tool!.diffs).toBeUndefined()
    expect(first.messages[2]!.subagent!.steps[0]!.tool!.diffs).toBeDefined()
    expect(first.messages[2]!.subagent!.steps[1]!.tool!.diffs).toBeUndefined()
    expect(isDeepFrozen(first.messages[2])).toBe(true)

    // Repeated SSE ticks under the same scope hit the WeakMap in O(1) with ZERO inside() calls and identical refs.
    const second = filesTaskContent({ ...detail, liveText: 'streaming...' }, insideSpy, 'scope-1')
    expect(insideSpy).toHaveBeenCalledTimes(callsAfterFirst)
    expect(second.messages[0]).toBe(first.messages[0])
    expect(second.messages[1]).toBe(first.messages[1])
    expect(second.messages[2]).toBe(first.messages[2])

    // Without cacheScope (direct HTTP GET), inside() always evaluates fresh.
    const uncached = filesTaskContent(detail, insideSpy)
    expect(insideSpy.mock.calls.length).toBeGreaterThan(callsAfterFirst)
    expect(uncached.messages[0]!.tool!.diffs).toBeDefined()

    // Changing cacheScope (e.g. after root stat fingerprint changes or TTL expires) invalidates and catches escapes.
    const denyAll = vi.fn(() => false)
    const afterRootChange = filesTaskContent(detail, denyAll, 'scope-2')
    expect(denyAll).toHaveBeenCalled()
    expect(afterRootChange.messages[0]!.tool!.diffs).toBeUndefined()
    expect(afterRootChange.messages[2]!.subagent!.steps[0]!.tool!.diffs).toBeUndefined()
    expect(JSON.stringify(afterRootChange)).not.toContain(secret)
  })

  it('follows every link below a root, wherever it leads, as insideRootsSync does', async () => {
    const base = await mkdtemp(join(tmpdir(), 'latch-roots-links-'))
    clean.push(() => rm(base, { recursive: true, force: true }))
    const workspace = join(base, 'workspace')
    const second = join(base, 'second')
    const outside = join(base, 'outside')
    for (const folder of [join(workspace, 'src', 'deep'), second, join(outside, 'deep')]) await mkdir(folder, { recursive: true })
    for (const folder of [join(workspace, 'src'), second, outside, join(outside, 'deep')]) await writeFile(join(folder, 'a.txt'), '')
    await symlink(join(outside, 'deep'), join(workspace, 'src', 'out'))
    await symlink(join(workspace, 'src'), join(outside, 'back'))
    await symlink(second, join(workspace, 'second'))
    await symlink('out', join(workspace, 'src', 'chain'))
    await symlink('loop', join(workspace, 'src', 'loop'))
    await symlink(join(base, 'gone'), join(workspace, 'src', 'dangling'))
    const inside = {
      'src/a.txt': true,
      'SRC/A.txt': true,
      'src/out/a.txt': false,
      'src/chain/a.txt': false,
      'src/out/../a.txt': false,
      'src/deep/../a.txt': true,
      'src/loop/a.txt': true,
      'src/dangling/a.txt': true,
      'src/a.txt/below': true,
      'src/missing/../../../outside/a.txt': false,
      'second/a.txt': true,
      [join(outside, 'back', 'a.txt')]: true,
      [join(outside, 'back', 'out', 'a.txt')]: false,
      [join(outside, 'a.txt')]: false,
    }
    const roots = [workspace, second]
    const checker = createInsideRootsChecker(roots)
    for (const [path, expected] of Object.entries(inside)) {
      expect(insideRootsSync(path, roots), path).toBe(expected)
      expect(checker.check(path), path).toBe(expected)
    }
    // Asked again, a link is where it leads now.
    await unlink(join(workspace, 'src', 'out'))
    await symlink(join(workspace, 'src'), join(workspace, 'src', 'out'))
    expect(checker.freshCheck()('src/out/a.txt')).toBe(true)
  })

  it('matches insideRootsSync semantics in createInsideRootsChecker and changes root stat fingerprint on symlink swap', async () => {
    const base = await mkdtemp(join(tmpdir(), 'latch-roots-check-'))
    clean.push(() => rm(base, { recursive: true, force: true }))
    const workspace = join(base, 'workspace')
    const outside = join(base, 'outside')
    await mkdir(join(workspace, 'src'), { recursive: true })
    await mkdir(outside, { recursive: true })
    await writeFile(join(workspace, 'src', 'ok.ts'), 'ok\n')
    await writeFile(join(outside, 'secret.txt'), 'secret\n')
    await symlink(join(outside, 'secret.txt'), join(workspace, 'escape-link'))

    const checker = createInsideRootsChecker([workspace])
    const cases = [
      'src/ok.ts',
      'src/missing.ts',
      '../outside/secret.txt',
      'escape-link',
      '~/secret.txt',
      join(workspace, 'src', 'ok.ts'),
      join(outside, 'secret.txt'),
      'src/\0bad',
    ]
    for (const candidate of cases) {
      expect(checker.check(candidate), candidate).toBe(insideRootsSync(candidate, [workspace]))
      expect(checker.freshCheck()(candidate), `fresh:${candidate}`).toBe(insideRootsSync(candidate, [workspace]))
    }

    // Creating/repointing a symlink directly under the workspace root mutates the root stat fingerprint immediately.
    const fpBefore = rootsStatFingerprintSync([workspace])
    const link = join(workspace, 'dynamic.txt')
    await writeFile(link, 'inside\n')
    expect(checker.freshCheck()('dynamic.txt')).toBe(true)
    await unlink(link)
    await symlink(join(outside, 'secret.txt'), link)
    const fpAfter = rootsStatFingerprintSync([workspace])
    expect(fpAfter).not.toBe(fpBefore)
    expect(checker.freshCheck()('dynamic.txt')).toBe(false)
  })
})

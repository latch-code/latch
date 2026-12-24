/**
 * `pnpm perf:harness`: measures the five in-process hot paths of `@latch-code/harness-acp` over deterministic synthetic
 * data in an isolated temporary directory and prints one JSON document. Zero network, zero real CLI.
 */
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { arch, cpus, platform, release, tmpdir, totalmem } from 'node:os'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { parseArgs } from 'node:util'
import { deepFreeze } from '@latch-code/core/node-kit'
import type { Message } from '@latch-code/protocol'
import { mergeTool, toolMessage, type ToolState } from '../../src/mapping.ts'
import { fingerprintProjectConfig } from '../../src/project-config.ts'
import type { ToolFields } from '../../src/protocol.ts'
import { editableRow, type StoredRow } from '../../src/rows.ts'
import { RowBytesBySession, sessionJson } from '../../src/row-json.ts'
import { createAcpStore, emptyAcpState, type AcpState } from '../../src/store.ts'
import { editableSteps, findStep, subagentRow, upsertStep } from '../../src/subagents.ts'
import { eventStreamReader } from '../../src/wires/event-stream.ts'
import { traceLine, tracePseudonyms } from '../../src/wires/trace.ts'

const USAGE = `用法：pnpm --silent perf:harness [--quick] [--out <文件>]

在临时目录里测量 @latch-code/harness-acp 的五条核心热路径（事件流分帧、协议轨迹脱敏、工具与子 Agent 映射、会话存储增量落盘、项目配置向上指纹扫描），将一份 JSON 写到标准输出（或 --out 的文件）。`

const round = (value: number, digits = 2) => {
  const scale = 10 ** digits
  return Math.round(value * scale) / scale
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[index]!
}

function benchmarkEventStream(quick: boolean) {
  const eventCount = quick ? 5_000 : 20_000
  const payload = JSON.stringify({
    sessionId: 'sess_bench_0001',
    update: {
      sessionUpdate: 'agent_message_chunk',
      messageId: 'msg_bench_0001',
      content: {
        type: 'text',
        text: 'The harness streams incremental assistant output chunks and tool call progress across local pipes with bounded line sizes.',
      },
    },
  })
  const wireText = Array.from({ length: eventCount }, (_, idx) => `event: message\nid: ${idx}\ndata: ${payload}\n\n`).join('')
  const chunks: string[] = []
  const chunkChars = 512
  for (let offset = 0; offset < wireText.length; offset += chunkChars) {
    chunks.push(wireText.slice(offset, offset + chunkChars))
  }
  const bytes = Buffer.byteLength(wireText, 'utf8')
  let received = 0
  let overflowed = false
  const feed = eventStreamReader({
    maxLineBytes: 1024 * 1024,
    onEvent: () => {
      received++
    },
    onOverflow: () => {
      overflowed = true
    },
  })
  // Warmup
  for (let i = 0; i < Math.min(64, chunks.length); i++) feed(chunks[i]!)
  received = 0
  const feedMeasured = eventStreamReader({
    maxLineBytes: 1024 * 1024,
    onEvent: () => {
      received++
    },
    onOverflow: () => {
      overflowed = true
    },
  })
  const started = performance.now()
  for (const chunk of chunks) feedMeasured(chunk)
  const totalMs = performance.now() - started
  if (overflowed || received !== eventCount) {
    throw new Error(`eventStream expected ${eventCount} events, got ${received} (overflow=${String(overflowed)})`)
  }
  return {
    events: eventCount,
    bytes,
    totalMs: round(totalMs),
    eventsPerSec: Math.round((eventCount / totalMs) * 1_000),
    mbPerSec: round(bytes / (1024 * 1024) / (totalMs / 1_000)),
  }
}

function benchmarkProtocolTrace(quick: boolean) {
  const iterations = quick ? 2_500 : 10_000
  const frames = [
    JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess_trace_alpha_01',
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'msg_trace_01',
          content: { type: 'text', text: 'Streaming incremental explanation of module boundaries and protocol invariants.' },
        },
      },
    }),
    JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess_trace_alpha_01',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call_trace_edit_42',
          kind: 'edit',
          status: 'in_progress',
          content: [
            { type: 'content', content: { type: 'text', text: 'Updated runtime/config-writes.ts (+14/-3)' } },
            { type: 'diff', path: 'src/runtime.ts', oldText: 'const x = 1\n', newText: 'const x = 2\n' },
          ],
          locations: [{ path: 'src/runtime.ts', line: 128 }],
        },
      },
    }),
    JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess_trace_alpha_01',
        update: {
          sessionUpdate: 'usage_update',
          used: 48_120,
          size: 200_000,
          cost: { amount: 0.042, currency: 'USD' },
        },
      },
    }),
    JSON.stringify({
      jsonrpc: '2.0',
      id: 17,
      result: {
        stopReason: 'end_turn',
        usage: { inputTokens: 18_400, outputTokens: 920, cachedReadTokens: 14_000 },
      },
    }),
  ]
  const redact = (text: string) => text.replace(/secret_token_[a-z0-9]+/gu, '[redacted]')
  const pseudonym = tracePseudonyms()
  for (let i = 0; i < 100; i++) traceLine(frames[i % frames.length]!, redact, 'acp', pseudonym)

  const samplesUs: number[] = new Array(iterations)
  let bytes = 0
  const started = performance.now()
  for (let i = 0; i < iterations; i++) {
    const line = frames[i % frames.length]!
    bytes += line.length
    const t0 = performance.now()
    const out = traceLine(line, redact, 'acp', pseudonym)
    samplesUs[i] = (performance.now() - t0) * 1_000
    if (!out) throw new Error('empty trace output')
  }
  const totalMs = performance.now() - started
  samplesUs.sort((a, b) => a - b)
  return {
    lines: iterations,
    bytes,
    totalMs: round(totalMs),
    linesPerSec: Math.round((iterations / totalMs) * 1_000),
    p50Us: round(percentile(samplesUs, 50)),
    p95Us: round(percentile(samplesUs, 95)),
  }
}

function benchmarkToolAndSubagentMapping(quick: boolean) {
  const updates = quick ? 300 : 1_200
  const largeInput = {
    command: 'pnpm test --filter @latch-code/harness-acp',
    payload: 'x'.repeat(1024 * 1024),
  }
  const fixedContent = Array.from({ length: 16 }, (_, idx) => ({
    type: 'content' as const,
    content: { type: 'text' as const, text: `chunk-${idx}: compiler check passed without warnings` },
  }))
  const fixedLocations = Array.from({ length: 8 }, (_, idx) => ({
    path: `packages/harness-acp/src/file-${idx}.ts`,
    line: idx * 20 + 1,
  }))
  const state: ToolState = {
    id: 'tool:1:call_heavy',
    content: [],
    locations: [],
    awaiting: 0,
  }
  const at = '2026-12-24T00:00:00.000Z'
  mergeTool(
    state,
    {
      toolCallId: 'call_heavy',
      title: 'Run test suite',
      name: 'bash',
      kind: 'execute',
      status: 'in_progress',
      rawInput: largeInput,
      content: fixedContent,
      locations: fixedLocations,
    } satisfies ToolFields,
    at,
  )
  toolMessage(state)

  const toolSamplesUs: number[] = new Array(updates)
  const toolStart = performance.now()
  for (let i = 0; i < updates; i++) {
    const t0 = performance.now()
    // Every 4th update replaces content (simulating growing output), while intermediate updates report status/title/progress.
    const fields: ToolFields =
      i % 4 === 0
        ? {
            toolCallId: 'call_heavy',
            status: i === updates - 1 ? 'completed' : 'in_progress',
            content: [
              ...fixedContent,
              { type: 'content', content: { type: 'text', text: `progress line ${i}` } },
            ],
          }
        : {
            toolCallId: 'call_heavy',
            status: 'in_progress',
            title: `Run test suite (${i}/${updates})`,
          }
    mergeTool(state, fields, at)
    const msg = toolMessage(state)
    toolSamplesUs[i] = (performance.now() - t0) * 1_000
    if (!msg.tool) throw new Error('missing tool detail')
  }
  const toolTotalMs = performance.now() - toolStart
  toolSamplesUs.sort((a, b) => a - b)

  const stepCount = quick ? 100 : 200
  const passes = quick ? 6 : 12
  let row: StoredRow = subagentRow(
    'subagent:1',
    { sessionUpdate: 'subagent_update', sessionId: 'child_1', title: 'Researcher', state: { state: 'running' } },
    t => t,
    at,
  )
  const subStart = performance.now()
  let ops = 0
  for (let pass = 0; pass < passes; pass++) {
    // Freeze between passes as `shownRows` freezes snapshots read by clients.
    deepFreeze(row)
    row = { ...row, subagent: { ...row.subagent! } }
    editableSteps(row)
    for (let s = 0; s < stepCount; s++) {
      const id = `step:${s}`
      const existing = findStep(row, id)
      upsertStep(row, {
        id,
        role: 'tool',
        toolName: 'read',
        text: `read file ${s} pass ${pass} (${existing ? 'updated' : 'new'})`,
        state: pass === passes - 1 ? 'completed' : 'running',
        createdAt: at,
      })
      ops++
    }
  }
  const subTotalMs = performance.now() - subStart
  return {
    largeInputStreaming: {
      updates,
      rawInputBytes: 1024 * 1024,
      totalMs: round(toolTotalMs),
      p50Us: round(percentile(toolSamplesUs, 50)),
      p95Us: round(percentile(toolSamplesUs, 95)),
    },
    subagentSteps: {
      steps: stepCount,
      passes,
      operations: ops,
      totalMs: round(subTotalMs),
      opsPerSec: Math.round((ops / subTotalMs) * 1_000),
    },
  }
}

async function benchmarkAcpStore(root: string, quick: boolean) {
  const dataDir = join(root, 'store-bench')
  await mkdir(dataDir, { recursive: true })
  const rowCount = quick ? 600 : 2_000
  const chunkBody = 'const value = computeSegmentState(input, options) // deterministic filler row payload\n'.repeat(80)
  const sessionId = 'task-bench-huge'
  const at = '2026-12-24T00:00:00.000Z'
  const messages: StoredRow[] = Array.from({ length: rowCount }, (_, index) => {
    if (index % 3 === 0) {
      return {
        id: `msg-u-${index}`,
        role: 'user',
        text: `Turn ${index}: inspect module and verify invariants`,
        createdAt: at,
      }
    }
    if (index % 3 === 1) {
      return {
        id: `msg-t-${index}`,
        role: 'tool',
        toolName: 'edit',
        state: 'completed',
        text: chunkBody,
        createdAt: at,
        completedAt: at,
        tool: {
          kind: 'edit',
          title: `Edit src/module-${index % 32}.ts`,
          output: chunkBody,
          diffs: [{ path: `src/module-${index % 32}.ts`, oldText: 'old\n', newText: chunkBody.slice(0, 2048), previous: 'text' }],
        },
      }
    }
    return {
      id: `msg-a-${index}`,
      role: 'assistant',
      state: 'completed',
      text: chunkBody,
      createdAt: at,
      completedAt: at,
    }
  })
  for (const row of messages) deepFreeze(row)

  const state: AcpState<StoredRow> = {
    ...emptyAcpState(),
    tasks: {
      [sessionId]: {
        summary: {
          id: sessionId,
          title: 'Benchmark huge session',
          status: 'idle',
          updatedAt: at,
          createdAt: at,
          cwd: root,
          mode: 'agent',
        },
        messages,
        revision: 1,
        acp: {
          acpSessionId: 'native-bench-1',
          cwd: root,
          turnSeq: Math.floor(rowCount / 3),
        },
      },
    },
  }

  const writer = createAcpStore(dataDir)
  await writer.load()
  const fullStart = performance.now()
  await writer.write(state as unknown as AcpState<Message>, { sessions: 'all', header: true })
  const fullWriteMs = performance.now() - fullStart

  const commits = quick ? 10 : 20
  const commitSamplesMs: number[] = []
  const cpuPrepareSamplesUs: number[] = []
  const cpuCache = new RowBytesBySession()
  const task = state.tasks[sessionId]!
  // Prime RowBytesBySession once, then measure warm single-row incremental CPU serialization vs full JSON.stringify.
  const fullJsonStart = performance.now()
  JSON.stringify(task)
  const fullJsonMs = performance.now() - fullJsonStart
  sessionJson(task, cpuCache.rows(sessionId, true)!, '{"task":', '}\n')
  for (let i = 0; i < commits; i++) {
    const edited = editableRow(task.messages, task.messages.length - 1)
    edited.text = `${chunkBody}\ncommit-${i}`
    deepFreeze(edited)
    task.revision++
    const c0 = performance.now()
    sessionJson(task, cpuCache.rows(sessionId, true)!, '{"task":', '}\n')
    cpuPrepareSamplesUs.push((performance.now() - c0) * 1_000)
    const t0 = performance.now()
    await writer.write(state as unknown as AcpState<Message>, { sessions: new Set([sessionId]), header: false })
    commitSamplesMs.push(performance.now() - t0)
  }
  await writer.close()

  const reader = createAcpStore(dataDir)
  const loadStart = performance.now()
  const loaded = await reader.load()
  const coldLoadMs = performance.now() - loadStart
  const sizes = reader.sizes()
  await reader.close()
  if (loaded.tasks[sessionId]?.messages.length !== rowCount) {
    throw new Error(`store loaded ${loaded.tasks[sessionId]?.messages.length ?? 0} rows, expected ${rowCount}`)
  }
  commitSamplesMs.sort((a, b) => a - b)
  cpuPrepareSamplesUs.sort((a, b) => a - b)
  const avgCommitMs = commitSamplesMs.reduce((sum, v) => sum + v, 0) / commitSamplesMs.length
  const avgCpuUs = cpuPrepareSamplesUs.reduce((sum, v) => sum + v, 0) / cpuPrepareSamplesUs.length
  const fileBytes = sizes.get(sessionId) ?? 0
  return {
    rows: rowCount,
    fileBytes,
    coldLoadMs: round(coldLoadMs),
    fullWriteMs: round(fullWriteMs),
    fullJsonMs: round(fullJsonMs),
    incrementalCommit: {
      commits,
      cpuPrepareAvgUs: round(avgCpuUs),
      cpuPrepareP50Us: round(percentile(cpuPrepareSamplesUs, 50)),
      cpuSpeedupVsFullJson: round((fullJsonMs * 1_000) / Math.max(1, avgCpuUs)),
      avgMs: round(avgCommitMs),
      p50Ms: round(percentile(commitSamplesMs, 50)),
      p95Ms: round(percentile(commitSamplesMs, 95)),
      speedupVsFull: round(fullWriteMs / Math.max(0.01, avgCommitMs)),
    },
  }
}

async function benchmarkProjectConfig(root: string, quick: boolean) {
  const home = join(root, 'fake-home')
  const segments = ['workspace', 'org', 'monorepo', 'packages', 'domain', 'service', 'src', 'feature']
  let current = home
  await mkdir(current, { recursive: true })
  for (const segment of segments) {
    current = join(current, segment)
    await mkdir(current, { recursive: true })
  }
  const repoRoot = join(home, 'workspace', 'org', 'monorepo')
  const pkgRoot = join(repoRoot, 'packages', 'domain', 'service')
  await mkdir(join(repoRoot, '.claude'), { recursive: true })
  await writeFile(join(repoRoot, 'AGENTS.md'), '# Repo instructions\n'.repeat(40))
  await writeFile(join(repoRoot, '.claude', 'settings.json'), JSON.stringify({ permissions: { allow: ['Read'] } }))
  await writeFile(join(repoRoot, '.mcp.json'), JSON.stringify({ mcpServers: {} }))
  await writeFile(join(pkgRoot, 'CLAUDE.md'), '# Package notes\n'.repeat(20))

  const candidatePaths = [
    '.claude',
    'CLAUDE.md',
    'CLAUDE.local.md',
    '.mcp.json',
    '.codex',
    'AGENTS.md',
    'AGENTS.override.md',
    '.opencode.json',
  ]
  const warmup = await fingerprintProjectConfig(current, candidatePaths, {}, home)
  if (!warmup.digest || warmup.entries.length !== 4) {
    throw new Error(`unexpected projectConfig warmup entries=${warmup.entries.length}`)
  }

  const runs = quick ? 15 : 50
  const samplesMs: number[] = new Array(runs)
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now()
    const res = await fingerprintProjectConfig(current, candidatePaths, {}, home)
    samplesMs[i] = performance.now() - t0
    if (res.digest !== warmup.digest) throw new Error('non-deterministic projectConfig digest')
  }
  samplesMs.sort((a, b) => a - b)
  const avgMs = samplesMs.reduce((sum, v) => sum + v, 0) / runs
  return {
    runs,
    depth: segments.length,
    candidatePaths: candidatePaths.length,
    matchedEntries: warmup.entries.length,
    avgMs: round(avgMs),
    p50Ms: round(percentile(samplesMs, 50)),
    p95Ms: round(percentile(samplesMs, 95)),
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      quick: { type: 'boolean', default: false },
      out: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  })
  if (values.help) {
    process.stdout.write(`${USAGE}\n`)
    return
  }
  const quick = Boolean(values.quick)
  const rawTmp = await mkdtemp(join(tmpdir(), 'latch-perf-harness-'))
  const root = await realpath(rawTmp)
  try {
    const eventStream = benchmarkEventStream(quick)
    const protocolTrace = benchmarkProtocolTrace(quick)
    const toolAndSubagentMapping = benchmarkToolAndSubagentMapping(quick)
    const acpStore = await benchmarkAcpStore(root, quick)
    const projectConfigFingerprint = await benchmarkProjectConfig(root, quick)
    const cpuList = cpus()
    const report = {
      benchmark: 'harness-acp',
      mode: quick ? 'quick' : 'full',
      at: new Date().toISOString(),
      environment: {
        node: process.version,
        platform: platform(),
        release: release(),
        arch: arch(),
        cpuModel: cpuList[0]?.model ?? 'unknown',
        cpus: cpuList.length,
        memoryGb: round(totalmem() / (1024 * 1024 * 1024), 1),
      },
      results: {
        eventStream,
        protocolTrace,
        toolAndSubagentMapping,
        acpStore,
        projectConfigFingerprint,
      },
    }
    const json = `${JSON.stringify(report, null, 2)}\n`
    if (values.out) {
      const outPath = resolve(values.out)
      await writeFile(outPath, json, 'utf8')
      const info = await stat(outPath)
      if (!info.size) throw new Error(`failed writing ${outPath}`)
    }
    process.stdout.write(json)
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => {})
  }
}

await main()

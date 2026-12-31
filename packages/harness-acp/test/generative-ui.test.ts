import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GENERATIVE_UI_PROMPT_HINT, validateLatchUiDocument } from '@latch-code/protocol'
import type { Bridge, HarnessDriver } from '@latch-code/sdk'
import { FAKE_ACP_AGENT } from '@latch-code/testkit'
import { createAcpAgentPlugin } from '../src/index.ts'
import { toolDetail, type ToolState } from '../src/mapping.ts'
import { ownTool } from '../src/runtime.ts'
import { skillsServer, writeSessionSkills } from '../src/skills-server.ts'
import { ClaudeWire, type ClaudeQuery, type ClaudeQueryFunction } from '../src/wires/claude.ts'
import type { SpawnSpec } from '../src/wires/process.ts'
import type { WireHandlers } from '../src/wires/types.ts'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
})

function completedTool(overrides: Partial<ToolState>): ToolState {
  return {
    id: 'tool:1:call-1',
    kind: 'other',
    status: 'completed',
    content: [],
    locations: [],
    awaiting: 0,
    ...overrides,
  }
}

describe('harness-acp Generative UI MCP server, mapping, and permissions', () => {
  it('exposes initialize instructions, id schema property, and strict validation errors on latch-skills render_ui', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'latch-genui-skills-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    await writeSessionSkills(dir, [])
    const server = skillsServer(dir, false, 0, false, 15_000, undefined, true)
    const child = spawn(server.command, server.args, { cwd: dir, stdio: ['pipe', 'pipe', 'inherit'] })
    cleanups.push(async () => {
      if (child.exitCode === null) {
        child.stdin.end()
        await once(child, 'exit').catch(() => {})
      }
    })
    const lines: Array<Record<string, unknown>> = []
    let buffer = ''
    child.stdout.on('data', chunk => {
      buffer += String(chunk)
      for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
        lines.push(JSON.parse(buffer.slice(0, end)) as Record<string, unknown>)
        buffer = buffer.slice(end + 1)
      }
    })
    const ask = async (id: number, method: string, params?: unknown) => {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      await vi.waitFor(() => expect(lines.some(line => line.id === id)).toBe(true))
      return lines.find(line => line.id === id)!
    }

    const init = (await ask(1, 'initialize', { protocolVersion: '2025-06-18' })).result as { instructions?: string }
    expect(init.instructions).toContain('render_ui')
    expect(init.instructions).toContain('latch-generative-ui')

    const listed = (await ask(2, 'tools/list')).result as {
      tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }>
    }
    const renderUi = listed.tools.find(tool => tool.name === 'render_ui')
    expect(renderUi).toBeDefined()
    expect(renderUi?.inputSchema.properties).toHaveProperty('id')

    const okWidget = (
      await ask(3, 'tools/call', {
        name: 'render_ui',
        arguments: { id: 'drum-1', kind: 'widget', title: 'Drum Machine', summary: '8-step beat', html: '<p>hi</p>' },
      })
    ).result as { isError?: boolean; content: Array<{ text: string }> }
    expect(okWidget.isError).toBeUndefined()
    expect(okWidget.content[0]?.text).toContain('Drum Machine')

    const badBlock = (
      await ask(4, 'tools/call', {
        name: 'render_ui',
        arguments: { kind: 'declarative', title: 'Bad', blocks: [{ type: 'unknown-widget' }] },
      })
    ).result as { isError?: boolean; content: Array<{ text: string }> }
    expect(badBlock.isError).toBe(true)
    expect(badBlock.content[0]?.text).toContain('blocks[0].type')

    const badKey = (
      await ask(5, 'tools/call', {
        name: 'render_ui',
        arguments: { kind: 'widget', title: 'Bad', summary: 'x', html: '<p>1</p>', bogus: 123 },
      })
    ).result as { isError?: boolean; content: Array<{ text: string }> }
    expect(badKey.isError).toBe(true)
    expect(badKey.content[0]?.text).toContain('bogus')

    const documents = [
      { blocks: [{ type: 'chart', variant: 'bar' }] },
      { blocks: [{ type: 'collapse', title: 'Details', blocks: [{ type: 'metrics', items: [{ label: 'p95', value: 45 }] }] }] },
      { state: { rate: 3 }, blocks: [{ type: 'chart', variant: 'bar-rows', rows: [{ label: 'A', valueExpr: '{{ rate * 2 }}' }] }] },
      { blocks: [{ type: 'text', text: 'Hello' }] },
    ]
    for (const [index, doc] of documents.entries()) {
      const checked = validateLatchUiDocument(doc)
      const answer = (await ask(6 + index, 'tools/call', { name: 'render_ui', arguments: doc })).result as {
        isError?: boolean
        content: Array<{ text: string }>
      }
      expect(answer.isError === true).toBe(!checked.ok)
      if (!checked.ok) expect(answer.content[0]?.text).toContain(checked.error)
      const projected = toolDetail(completedTool({ name: 'mcp__latch-skills__render_ui', rawInput: doc }))
      expect(projected.ui).toEqual(checked.ok ? checked.document : undefined)
    }
  })

  it('extracts ToolDetail.ui across Claude, Codex, OpenCode single-underscore, localized titles, and stringified rawInput', () => {
    const docInput = {
      id: 'budget-1',
      title: 'Latency Budget',
      blocks: [{ type: 'metrics', items: [{ label: 'p95', value: '42 ms' }] }],
    }

    const cases: Array<Partial<ToolState>> = [
      { name: 'mcp__latch-skills__render_ui', title: '调用交互视图', rawInput: docInput },
      { title: 'latch-skills.render_ui', rawInput: docInput },
      { title: '调用 latch-skills.render_ui', rawInput: JSON.stringify({ arguments: JSON.stringify(docInput) }) },
      { name: 'latch-skills_render_ui', title: 'latch-skills_render_ui', rawInput: docInput },
      { name: 'latch-skills: render_ui', title: 'Render UI', rawInput: JSON.stringify(docInput) },
      { name: 'mcp__latch-skills__render_ui', title: 'mcp__latch-skills__render_ui', rawInput: { arguments: docInput } },
      {
        name: 'call_mcp_tool',
        title: 'Run call_mcp_tool',
        rawInput: { ServerName: 'latch-skills', ToolName: 'render_ui', Arguments: docInput },
      },
      {
        title: 'Run call_mcp_tool',
        rawInput: JSON.stringify({ ServerName: 'latch-skills', ToolName: 'render_ui', Arguments: JSON.stringify(docInput) }),
      },
    ]
    for (const item of cases) {
      const detail = toolDetail(completedTool(item))
      expect(detail.ui?.kind).toBe('declarative')
      expect(detail.ui?.title).toBe('Latency Budget')
    }

    expect(
      toolDetail(completedTool({ name: 'other-server_render_ui', title: 'latch-skills.render_ui', rawInput: docInput })).ui,
    ).toBeUndefined()
    expect(toolDetail(completedTool({ title: 'latch-skills.other_render_ui', rawInput: docInput })).ui).toBeUndefined()
    expect(
      toolDetail(
        completedTool({
          name: 'call_mcp_tool',
          rawInput: { ServerName: 'other-server', ToolName: 'render_ui', Arguments: docInput },
        }),
      ).ui,
    ).toBeUndefined()

    // OpenCode single-underscore naming and Antigravity lazy `call_mcp_tool` wrapper are recognized as Latch's own skills server tools.
    expect(ownTool({ toolName: 'latch-skills_render_ui', tool: { kind: 'other' } })).toBe(true)
    expect(ownTool({ toolName: 'latch-skills_read_skill', tool: { kind: 'other' } })).toBe(true)
    expect(ownTool({ toolName: 'other-server_render_ui', tool: { kind: 'other' } })).toBe(false)
    expect(
      ownTool({
        toolName: 'call_mcp_tool',
        tool: {
          kind: 'other',
          input: JSON.stringify({ ServerName: 'latch-skills', ToolName: 'propose_memory', Arguments: { content: 'note' } }),
        },
      }),
    ).toBe(true)
    expect(
      ownTool({
        toolName: 'call_mcp_tool',
        tool: {
          kind: 'other',
          input: JSON.stringify({ ServerName: 'latch-browser', ToolName: 'use_personal_skill', Arguments: {} }),
        },
      }),
    ).toBe(true)
    expect(
      ownTool({
        toolName: 'call_mcp_tool',
        tool: {
          kind: 'other',
          input: JSON.stringify({ ServerName: 'cua', ToolName: 'propose_memory', Arguments: {} }),
        },
      }),
    ).toBe(false)
  })

  it('appends GENERATIVE_UI_PROMPT_HINT to ClaudeWire systemPrompt only when latch-skills has ui mode', async () => {
    const seenOptions: Array<Record<string, unknown>> = []
    const spec: SpawnSpec = {
      command: '/fake/claude',
      args: [],
      cwd: tmpdir(),
      env: {},
      maxLineBytes: 1024 * 1024,
      redact: text => text,
    }
    const handlers: WireHandlers = {
      request: async () => ({}),
      notification() {},
      exit() {},
    }
    const query: ClaudeQueryFunction = ({ options }) => {
      seenOptions.push(options)
      const q: ClaudeQuery = {
        async *[Symbol.asyncIterator]() {},
        async interrupt() {},
        async setPermissionMode() {},
        async setModel() {},
        async applyFlagSettings() {},
        async stopTask() {},
        async initializationResult() {
          return { models: [], commands: [] }
        },
        async supportedCommands() {
          return []
        },
        async getContextUsage() {
          return undefined
        },
        close() {},
      }
      return q
    }

    const withUi = ClaudeWire.spawn(spec, handlers, undefined, { query })
    await withUi.request('session/new', {
      cwd: tmpdir(),
      mcpServers: [skillsServer('/tmp/skills', false, 0, false, 15_000, undefined, true)],
    })
    await withUi.stop('stop', 100)
    expect(seenOptions[0]?.systemPrompt).toEqual({
      type: 'preset',
      preset: 'claude_code',
      append: GENERATIVE_UI_PROMPT_HINT,
    })

    const withoutUi = ClaudeWire.spawn(spec, handlers, undefined, { query })
    await withoutUi.request('session/new', {
      cwd: tmpdir(),
      mcpServers: [skillsServer('/tmp/skills', false, 0, false, 15_000, undefined, false)],
    })
    await withoutUi.stop('stop', 100)
    expect(seenOptions[1]?.systemPrompt).toEqual({
      type: 'preset',
      preset: 'claude_code',
    })
  })

  it.each(['connected', 'restored'])('upgrades a %s session without replacing its original skills', async kind => {
    const dataDir = await mkdtemp(join(tmpdir(), 'latch-genui-acp-'))
    const cwd = await mkdtemp(join(tmpdir(), 'latch-genui-cwd-'))
    const tmpRoot = join(dataDir, 'run-tmp')
    await mkdir(tmpRoot, { mode: 0o700 })
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }))
    cleanups.push(() => rm(cwd, { recursive: true, force: true }))

    let driver: HarnessDriver | undefined
    const plugin = createAcpAgentPlugin(
      {
        id: 'fake-genui',
        name: 'Fake GenUI',
        command: process.execPath,
        args: [FAKE_ACP_AGENT],
        enabled: true,
        env: { FAKE_ACP_STATE: join(dataDir, 'agent-state.json'), FAKE_ACP_MCP: 'dsh', FAKE_ACP_CAPS: 'resume' },
      },
      { cancelGraceMs: 300, stopGraceMs: 200, restartDelayMs: 0, requestTimeoutMs: 5_000 },
    )
    await plugin.activate({
      registerHarness(h: HarnessDriver) {
        driver = h
      },
      onDispose(fn: () => void | Promise<void>) {
        cleanups.push(fn)
      },
    } as never)
    expect(driver).toBeDefined()

    const openBridge = async (): Promise<Bridge> => {
      const bridge = driver!.create({
        dataDir,
        workspaceRoot: cwd,
        tmpRoot,
        providerId: 'unused',
        registry: {
          acquire() {
            throw new Error('ACP sessions do not lease Host providers')
          },
        },
        projects: () => [{ id: 'default', name: 'default', folders: [{ id: 'default', path: cwd }] }],
      })
      await bridge.start()
      return bridge
    }

    const bridge = await openBridge()
    cleanups.push(() => bridge.close())
    const launch = await bridge.launchPreview!({ cwd })

    // 1. New session with generativeUi exposes render_ui on latch-skills immediately.
    const { sessionId: uiSession } = await bridge.createTask({
      prompt: 'mcp-list latch-skills',
      requestId: randomUUID(),
      cwd,
      generativeUi: true,
      expectedLaunchHash: launch.launchHash,
    })
    await vi.waitFor(async () => expect((await bridge.detail(uiSession)).summary.status).toBe('idle'), { timeout: 10_000 })
    expect((await bridge.detail(uiSession)).messages.at(-1)?.text).toContain('render_ui')

    // 2. Older session created without generativeUi upgrades cleanly when prompt() passes generativeUi: true and reattaches.
    const { sessionId: oldSession } = await bridge.createTask({
      prompt: 'skills',
      agentContext: {
        agent: { customAgentId: 'agt_' + randomUUID() },
        instructions: '',
        revision: 'a'.repeat(64),
        skillBodies: [{ id: 'plugin:list', name: 'Checklist', description: 'Review', content: 'list of checks' }],
      },
      requestId: randomUUID(),
      cwd,
      expectedLaunchHash: launch.launchHash,
    })
    await vi.waitFor(async () => expect((await bridge.detail(oldSession)).summary.status).toBe('idle'), { timeout: 10_000 })
    expect((await bridge.detail(oldSession)).messages.at(-1)?.text).toContain('plugin:list')
    if (kind === 'restored') await bridge.close()
    const current = kind === 'connected' ? bridge : await openBridge()
    if (kind === 'restored') cleanups.push(() => current.close())
    await current.prompt(oldSession, 'mcp-list latch-skills', randomUUID(), { generativeUi: true })
    await vi.waitFor(async () => expect((await current.detail(oldSession)).summary.status).toBe('idle'), { timeout: 10_000 })
    expect((await current.detail(oldSession)).messages.at(-1)?.text).toContain('render_ui')
    await current.prompt(oldSession, 'skills', randomUUID(), { generativeUi: true })
    await vi.waitFor(async () => expect((await current.detail(oldSession)).summary.status).toBe('idle'), { timeout: 10_000 })
    const listing = (await current.detail(oldSession)).messages.at(-1)?.text
    expect(listing).toContain('plugin:list')
    expect(listing).toContain('latch-generative-ui-examples')
  })

  it('omits disabled mode schemas from the stdio script and rejects single-chunk oversized JSON-RPC lines while keeping framing intact', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'latch-skills-oversized-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    await writeSessionSkills(dir, [])
    const minimal = skillsServer(dir)
    const script = minimal.args[2] ?? ''
    expect(script).not.toContain('propose_todo')
    expect(script).not.toContain('send_to_members')
    expect(script).not.toContain('render_ui')

    const child = spawn(minimal.command, minimal.args, { cwd: dir, stdio: ['pipe', 'pipe', 'inherit'] })
    cleanups.push(async () => {
      if (child.exitCode === null) {
        child.stdin.end()
        await once(child, 'exit').catch(() => {})
      }
    })
    const lines: Array<Record<string, unknown>> = []
    let buffer = ''
    child.stdout.on('data', chunk => {
      buffer += String(chunk)
      for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
        lines.push(JSON.parse(buffer.slice(0, end)) as Record<string, unknown>)
        buffer = buffer.slice(end + 1)
      }
    })

    // Single complete line larger than 1 MiB delivered with its trailing newline must be rejected with -32600,
    // and the following normal ping request must still be answered cleanly.
    const oversized = JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/call', params: { pad: 'x'.repeat(1024 * 1024 + 256) } })
    child.stdin.write(`${oversized}\n${JSON.stringify({ jsonrpc: '2.0', id: 100, method: 'ping' })}\n`)
    await vi.waitFor(() => expect(lines.some(line => line.id === 100)).toBe(true))
    expect(lines.find(line => line.id === 99)).toMatchObject({
      error: { code: -32600, message: 'Request exceeds maximum line size' },
    })
    expect(lines.find(line => line.id === 100)).toMatchObject({ result: {} })
  })
})

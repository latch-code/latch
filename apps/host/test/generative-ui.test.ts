import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HarnessPlugin, ModelMessage, ToolDefinition } from '@latch-code/sdk'
import { startTestHost } from './helpers/host.ts'
import { createGenerativeUiPlugin } from '../src/plugins/tools/generative-ui/index.ts'
import { MAX_MCP_UI_RESOURCE_BYTES, McpRemoteSession, extractMcpUiUri } from '../src/mcp-remote.ts'
import { readPreviewFrame } from '../src/preview-frames.ts'

const dirs: string[] = []
afterEach(async () => {
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true })
})

describe('Host generative-ui support', () => {
  it('validates and returns inline UI from the built-in render_ui plugin while rejecting secrets', async () => {
    let tool: ToolDefinition | undefined
    const skills: Array<{ id: string; content: string }> = []
    await createGenerativeUiPlugin().activate({
      registerTool(next: ToolDefinition) {
        tool = next
      },
      registerSkill(skill: { id: string; content: string }) {
        skills.push(skill)
      },
    } as never)

    expect(tool?.name).toBe('render_ui')
    expect(skills.some(skill => skill.id === 'latch-generative-ui')).toBe(true)

    const ctx = {
      sessionId: 's1',
      callId: 'c1',
      workspaceRoot: '/tmp',
      signal: new AbortController().signal,
    }
    const ok = await tool!.execute(
      {
        title: 'Latency Breakdown',
        state: { multiplier: 2 },
        blocks: [{ type: 'metrics', items: [{ label: 'Budget', value: '{{ multiplier * 100 }} ms' }] }],
      },
      ctx,
    )
    expect(ok.ui?.kind).toBe('declarative')
    expect(ok.text).toContain('Latency Breakdown')
    expect(ok.textWithoutFiles).toBe('Rendered interactive UI "Latency Breakdown".')

    await expect(tool!.execute({ blocks: [{ type: 'text', text: 'secret sk-ant-1234567890abcdef123456' }] }, ctx)).rejects.toThrow(
      /secret|credential/iu,
    )
  })

  it('serves and hash-verifies preview-frame/widget.html with strict opaque no-network CSP', async () => {
    const root = await mkdtemp(join(tmpdir(), 'latch-widget-frame-'))
    dirs.push(root)
    await mkdir(join(root, 'preview-frame'))
    const script = 'console.log("widget")'
    const hash = `sha256-${createHash('sha256').update(script).digest('base64')}`
    await writeFile(join(root, 'preview-frame/widget.html'), `<!doctype html><html><body><script>${script}</script></body></html>`)
    await writeFile(join(root, 'preview-frame/widget.json'), JSON.stringify({ file: 'widget.html', scriptHash: hash }))

    const frame = await readPreviewFrame(root, 'widget')
    expect(frame.hash).toBe(hash)
    expect(frame.csp).toContain('sandbox allow-scripts')
    expect(frame.csp).toContain("connect-src 'none'")
    expect(frame.csp).toContain("frame-src 'none'")

    await writeFile(join(root, 'preview-frame/widget.html'), '<!doctype html><html><body><script>tampered()</script></body></html>')
    await expect(readPreviewFrame(root, 'widget')).rejects.toThrow()
  })

  it('extracts SEP-1865 ui:// URIs and enforces URI scheme, HTML MIME, and size limits on resources/read', async () => {
    expect(extractMcpUiUri({ ui: { resourceUri: 'ui://metrics/dashboard' } })).toBe('ui://metrics/dashboard')
    expect(extractMcpUiUri({ 'ui/resourceUri': 'ui://legacy/card' })).toBe('ui://legacy/card')
    expect(extractMcpUiUri({ ui: { resourceUri: 'https://evil.example/x.html' } })).toBeUndefined()

    const fetchMock = async (_input: string | URL, init?: RequestInit): Promise<Response> => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method?: string; params?: { uri?: string } }
      if (body.method === 'initialize') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18', capabilities: {} } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (body.method === 'notifications/initialized') return new Response(null, { status: 202 })
      if (body.method === 'resources/read') {
        const uri = body.params?.uri
        if (uri === 'ui://demo/chart') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: { contents: [{ uri, mimeType: 'text/html;profile=mcp-app', text: '<div>ok</div>' }] },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        if (uri === 'ui://demo/bad-mime' || uri === 'ui://demo/bad-html') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                contents: [
                  { uri, mimeType: uri.endsWith('bad-html') ? 'text/htmlx' : 'application/javascript', text: '<p>invalid subtype</p>' },
                ],
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        if (uri === 'ui://demo/huge') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: { contents: [{ uri, mimeType: 'text/html', text: 'x'.repeat(MAX_MCP_UI_RESOURCE_BYTES + 10) }] },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'nope' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    const session = new McpRemoteSession({ url: 'https://mcp.example/rpc', headers: {}, fetch: fetchMock as never })
    const loaded = await session.readUiResource('ui://demo/chart')
    expect(loaded).toEqual({ uri: 'ui://demo/chart', mimeType: 'text/html;profile=mcp-app', html: '<div>ok</div>' })
    await expect(session.readUiResource('https://mcp.example/evil')).rejects.toMatchObject({ reason: 'refused' })
    await expect(session.readUiResource('ui://demo/bad-mime')).rejects.toMatchObject({ reason: 'refused' })
    await expect(session.readUiResource('ui://demo/bad-html')).rejects.toMatchObject({ reason: 'refused' })
    await expect(session.readUiResource('ui://demo/huge')).rejects.toMatchObject({ reason: 'output-too-large' })
  })

  it('delivers tool-aware Generative UI guidance in standard agent mode and fence-only guidance in chat mode', async () => {
    const seen: Array<{ messages: ModelMessage[]; tools: string[] }> = []
    const spyPlugin: HarnessPlugin = {
      id: 'genui-prompt-spy',
      name: 'GenUI Prompt Spy',
      version: '1.0.0',
      description: '',
      activate(ctx) {
        ctx.registerProvider({
          id: 'spy',
          name: 'Spy',
          model: 'spy-1',
          async *stream(request) {
            seen.push({
              messages: structuredClone(request.messages),
              tools: request.tools.map(t => t.name),
            })
            yield { type: 'text', text: 'ok' }
            yield { type: 'finish', reason: 'stop' }
          },
        })
      },
    }
    const host = await startTestHost({ demo: false, plugins: [spyPlugin] })
    try {
      const agentSession = await host.host.bridge.createTask({
        prompt: 'Compare latency options',
        requestId: randomUUID(),
        mode: 'agent',
        model: { providerId: 'spy', model: 'spy-1' },
      })
      while ((await host.host.bridge.detail(agentSession.sessionId)).summary.status !== 'idle') {
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      const agentCall = seen[0]!
      expect(agentCall.tools).toContain('render_ui')
      expect(agentCall.messages[0]?.role).toBe('system')
      const guidance = agentCall.messages
        .filter(m => m.role === 'system')
        .map(m => m.content)
        .join('\n')
      expect(guidance).toContain('render_ui')
      expect(guidance).toContain('```latch-ui')
      expect(guidance).not.toContain('read_skill')

      const chatSession = await host.host.bridge.createTask({
        prompt: 'Compare latency options',
        requestId: randomUUID(),
        mode: 'chat',
        model: { providerId: 'spy', model: 'spy-1' },
      })
      while ((await host.host.bridge.detail(chatSession.sessionId)).summary.status !== 'idle') {
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      const chatCall = seen[1]!
      expect(chatCall.tools).toEqual([])
      expect(chatCall.messages[0]?.role).toBe('system')
      expect(chatCall.messages[0]?.content).toContain('```latch-ui')
      expect(chatCall.messages[0]?.content).not.toContain('render_ui')
      // Chat mode must not inject the tool-preferring skill into system messages.
      expect(chatCall.messages.filter(m => m.role === 'system')).toHaveLength(1)

      await host.host.bridge.createTask({
        prompt: 'Compare latency options',
        requestId: randomUUID(),
        mode: 'agent',
        agentContext: { agent: { customAgentId: 'agt_' + randomUUID() }, instructions: '', revision: 'a'.repeat(64), skillIds: [] },
        model: { providerId: 'spy', model: 'spy-1' },
      })
      await vi.waitFor(() => expect(seen).toHaveLength(3))
      expect(seen[2]!.tools).toContain('render_ui')
      expect(seen[2]!.messages[0]?.content).toContain('render_ui')
      expect(seen[2]!.messages[0]?.content).not.toContain('read_skill')
    } finally {
      await host.close()
    }
  })
})

import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { ProviderSettings, TaskDetail } from '@latch-code/protocol'
import { wireNameOf } from '../src/model-gateway/tools.ts'
import { startTestHost } from './helpers/host.ts'

const binary = process.env.LATCH_CODEX_GATEWAY_BINARY
afterEach(() => vi.unstubAllEnvs())

const TOOLS = 600
const SEARCH = 'latch_tool_search'
const WEATHER = wireNameOf({ name: 'tool_490', namespace: 'mcp__fake', kind: 'function' })

/** A stdio MCP server with many small tools; only `tool_490` is about the weather. */
const MCP_SERVER = `
import { createInterface } from 'node:readline'
const topics = ['invoice ledger', 'image resize', 'calendar slot', 'git branch', 'database index', 'queue backlog', 'printer status', 'font cache']
const verbs = ['List', 'Inspect', 'Archive', 'Count', 'Rename', 'Validate']
const tools = Array.from({ length: ${TOOLS} }, (_, i) => ({
  name: 'tool_' + String(i).padStart(3, '0'),
  description: i === 490 ? 'Weather forecast for a city: temperature and chance of rain.' : verbs[i % verbs.length] + ' the ' + topics[i % topics.length] + ' number ' + i + '.',
  inputSchema: { type: 'object', properties: { city: { type: 'string' } } },
  annotations: { readOnlyHint: true },
}))
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n')
createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line)
  if (message.id === undefined) return
  if (message.method === 'initialize')
    send({ id: message.id, result: { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1.0.0' } } })
  else if (message.method === 'tools/list') send({ id: message.id, result: { tools } })
  else if (message.method === 'tools/call') send({ id: message.id, result: { content: [{ type: 'text', text: 'sunny, 21 degrees' }] } })
  else send({ id: message.id, result: {} })
})
`

interface Seen {
  /** The tools of each request that offered the search, as the service saw them. */
  tools: string[][]
  /** What Codex reported finding for each search, as the gateway gave it to the service. */
  results: string[]
  /** The found tool's call reached Codex and its result came back. */
  answered: boolean
  /** How many tools the service saw in the turn's first request. */
  offered?: number
  status: string
  errors: string[]
}

type Kind = 'openai-responses' | 'openai-compatible'

/** One turn of real Codex: search for agents, search for the weather, call the found tool, answer. */
async function turn(kind: Kind, catalog: boolean): Promise<Seen> {
  const root = await mkdtemp(join(tmpdir(), 'latch-codex-search-'))
  for (const [key, leaf] of Object.entries({
    HOME: 'home',
    CODEX_HOME: 'codex',
    XDG_CONFIG_HOME: 'config',
    XDG_DATA_HOME: 'data-home',
    XDG_CACHE_HOME: 'cache',
  })) {
    const path = join(root, leaf)
    await mkdir(path, { recursive: true })
    vi.stubEnv(key, path)
  }
  const server = join(root, 'mcp.mjs')
  await writeFile(server, MCP_SERVER)
  await writeFile(
    join(root, 'codex', 'config.toml'),
    `[mcp_servers.fake]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(server)}]\n`,
  )
  const seen: Seen = { tools: [], results: [], answered: false, status: '', errors: [] }
  let step = 0
  const chat = kind === 'openai-compatible'
  const upstream = createServer(async (req, res) => {
    let text = ''
    for await (const chunk of req) text += chunk.toString()
    const body = JSON.parse(text) as {
      tools?: Array<{ name?: string; type?: string; tools?: unknown[]; function?: { name: string } }>
      input?: Array<Record<string, unknown>>
      messages?: Array<Record<string, unknown>>
    }
    const names = (body.tools ?? []).flatMap(tool =>
      chat
        ? [tool.function!.name]
        : tool.type === 'namespace'
          ? (tool.tools as Array<{ name: string }>).map(inner => `${tool.name}.${inner.name}`)
          : [String(tool.name)],
    )
    const searchable = names.includes(SEARCH)
    seen.offered ??= names.length
    if (searchable) seen.tools.push(names)
    const results = chat
      ? (body.messages ?? []).filter(message => message.role === 'tool').map(message => JSON.stringify(message.content))
      : (body.input ?? []).filter(item => item.type === 'function_call_output').map(item => JSON.stringify(item.output))
    // A side request of Codex's own, or a session without the search: a plain answer.
    let call: { name: string; namespace?: string; arguments: string } | undefined
    if (searchable && step === 0) call = { name: SEARCH, arguments: JSON.stringify({ query: 'spawn agent', limit: 4 }) }
    else if (searchable && step === 1) call = { name: SEARCH, arguments: JSON.stringify({ query: 'weather forecast', limit: 3 }) }
    else if (searchable && step === 2) {
      seen.results = results.slice(0, 2)
      // The found tool, under the name this service is offered it.
      if (!chat) call = { name: 'tool_490', namespace: 'mcp__fake', arguments: '{"city":"Paris"}' }
      else if (names.includes(WEATHER)) call = { name: WEATHER, arguments: '{"city":"Paris"}' }
    } else if (searchable && step === 3) seen.answered = results.some(result => result.includes('sunny'))
    if (searchable) step++
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    if (chat) {
      const delta = call
        ? { tool_calls: [{ index: 0, id: `call_${step}`, type: 'function', function: { name: call.name, arguments: call.arguments } }] }
        : { content: 'done' }
      const frames = [
        { choices: [{ index: 0, delta, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }] },
        { choices: [], usage: { prompt_tokens: 100, completion_tokens: 5 } },
      ]
      res.end(`${frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('')}data: [DONE]\n\n`)
      return
    }
    const item = call
      ? { type: 'function_call', id: `fc_${step}`, call_id: `call_${step}`, status: 'completed', ...call }
      : {
          type: 'message',
          id: `msg_${step}`,
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'done', annotations: [] }],
        }
    const id = `resp_${step}_${randomUUID()}`
    const events = [
      { type: 'response.created', sequence_number: 0, response: { id, object: 'response', status: 'in_progress', output: [] } },
      {
        type: 'response.output_item.added',
        sequence_number: 1,
        output_index: 0,
        item: call ? { ...item, arguments: '', status: 'in_progress' } : item,
      },
      ...(call
        ? [
            {
              type: 'response.function_call_arguments.delta',
              sequence_number: 2,
              item_id: item.id,
              output_index: 0,
              delta: call.arguments,
            },
            {
              type: 'response.function_call_arguments.done',
              sequence_number: 3,
              item_id: item.id,
              output_index: 0,
              arguments: call.arguments,
            },
          ]
        : []),
      { type: 'response.output_item.done', sequence_number: 4, output_index: 0, item },
      {
        type: 'response.completed',
        sequence_number: 5,
        response: {
          id,
          object: 'response',
          status: 'completed',
          output: [item],
          usage: { input_tokens: 100, output_tokens: 5, total_tokens: 105 },
        },
      },
    ]
    res.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''))
  })
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve))
  const host = await startTestHost({
    demo: false,
    dataDir: join(root, 'host'),
    workspaceRoot: join(root, 'project'),
    commandDirectories: () => [dirname(binary!)],
    loginPrograms: name => (catalog && name === 'codex' ? binary : undefined),
    detectPreset: preset => (preset.id === 'codex' ? { found: true, path: binary! } : { found: false }),
  })
  try {
    const owner = await host.enroll({ listener: 'unix' })
    const model = 'service-only-model'
    const added = await owner.confirmed('providers', {
      method: 'POST',
      body: {
        name: 'Temporary service',
        kind,
        baseURL: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`,
        apiKey: 'sk-test-codex-search-0123456789',
        models: [model],
        defaultModel: model,
        confirmOrigin: true,
      },
    })
    expect(added.status).toBe(201)
    const provider = ((await added.json()) as { provider: ProviderSettings }).provider
    const agent = await owner.confirmed('agents', {
      method: 'POST',
      body: { id: 'codex', name: 'Codex', presetId: 'codex', command: binary!, args: [], env: {} },
    })
    expect(agent.status).toBe(201)
    const started = await owner.json<{ sessionId: string }>('tasks', {
      method: 'POST',
      body: {
        harnessId: 'codex',
        requestId: randomUUID(),
        prompt: 'What is the weather in Paris?',
        model: { providerId: provider.id, model },
        config: [{ configId: '~mode', value: 'agent-full-access' }],
      },
    })
    const detail = () => owner.json<TaskDetail>(`tasks/${started.sessionId}`)
    await vi.waitFor(async () => expect(['idle', 'failed']).toContain((await detail()).summary.status), { timeout: 90_000, interval: 200 })
    const result = await detail()
    seen.status = result.summary.status
    seen.errors = result.messages.filter(message => message.role === 'system').map(message => message.text)
    return seen
  } finally {
    await host.close()
    upstream.closeAllConnections()
    await new Promise<void>(resolve => upstream.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  }
}

it.skipIf(!binary).each(['openai-responses', 'openai-compatible'] as const)(
  "keeps an MCP server's tools behind client tool search on real Codex through %s",
  async kind => {
    const seen = await turn(kind, true)
    const [first = []] = seen.tools
    // Counts only: the tools' names and the results are the fixture's own.
    console.log(
      JSON.stringify({
        kind,
        offered: seen.tools.map(tools => tools.length),
        fakeTools: seen.tools.map(tools => tools.filter(name => /tool_\d{3}/u.test(name)).length),
        results: seen.results,
      }),
    )
    expect(seen.status, seen.errors.join('\n')).toBe('idle')
    expect(first.length).toBeLessThan(40)
    expect(first.some(name => /tool_\d{3}/u.test(name))).toBe(false)
    // Codex's multi-agent tools left the request too, and a search finds them.
    expect(first.some(name => /spawn_agent/u.test(name))).toBe(false)
    expect(seen.results[0]).toMatch(chat(kind) ? /latch_[0-9a-f]{56}/u : /spawn_agent/u)
    expect(seen.results[1]).toContain(chat(kind) ? WEATHER : 'mcp__fake.tool_490')
    expect(seen.tools.at(-1)!.length).toBeGreaterThan(first.length)
    expect(seen.answered).toBe(true)
  },
  180_000,
)

const chat = (kind: Kind) => kind === 'openai-compatible'

it.skipIf(!binary)(
  'offers every MCP tool to the service when Codex has no catalog entry for the model',
  async () => {
    const seen = await turn('openai-responses', false)
    console.log(JSON.stringify({ kind: 'openai-responses', catalog: false, offered: seen.offered }))
    expect(seen.status, seen.errors.join('\n')).toBe('idle')
    expect(seen.tools).toEqual([])
    expect(seen.offered).toBeGreaterThan(TOOLS)
  },
  180_000,
)

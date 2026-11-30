import { describe, expect, it } from 'vitest'
import { ModelGatewayServer, type GatewayService } from '../src/model-gateway.ts'
import { SEARCH_TOOL, SearchReply, searchAsFunction } from '../src/model-gateway/tool-search.ts'
import { wireNameOf } from '../src/model-gateway/tools.ts'

const searchTool = {
  type: 'tool_search',
  execution: 'client',
  description: '# Tool discovery\n\nSearches over deferred tool metadata.',
  parameters: {
    type: 'object',
    properties: { limit: { type: 'number' }, query: { type: 'string' } },
    required: ['query'],
    additionalProperties: false,
  },
}
const weather = {
  type: 'function',
  name: 'forecast',
  description: 'Weather forecast',
  strict: false,
  defer_loading: true,
  parameters: { type: 'object', properties: { city: { type: 'string' } } },
}
const found = (tools: unknown[] = [weather]) => [
  { type: 'namespace', name: 'mcp__weather', description: 'Tools in the mcp__weather namespace.', tools },
]
const searchCall = (id: string, query = 'weather forecast') => ({
  type: 'tool_search_call',
  id: `tsc_${id}`,
  call_id: id,
  status: 'completed',
  execution: 'client',
  arguments: { query, limit: 3 },
})
const searchOutput = (id: string, tools: unknown[] = found()) => ({
  type: 'tool_search_output',
  id: `tso_${id}`,
  call_id: id,
  status: 'completed',
  execution: 'client',
  tools,
})
const shell = { type: 'function', name: 'shell', parameters: { type: 'object', properties: {} } }
const searched = (extra: Record<string, unknown> = {}) => ({
  model: 'service-model',
  stream: true,
  input: [
    { role: 'user', content: [{ type: 'input_text', text: 'weather?' }] },
    searchCall('call_a'),
    searchOutput('call_a'),
    // A second search finds the same tool again and one more: each is offered once.
    searchCall('call_b', 'more weather'),
    searchOutput('call_b', found([weather, { ...weather, name: 'radar' }])),
  ],
  tools: [shell, searchTool],
  ...extra,
})

describe('client tool search as a function', () => {
  it('offers the search as a function, its history as calls and results, and every found tool once', () => {
    const body = searchAsFunction(searched())
    const tools = body.tools as Array<Record<string, unknown>>
    expect(tools.map(tool => tool.name)).toEqual(['shell', SEARCH_TOOL, 'mcp__weather'])
    expect(tools[1]).toEqual({
      type: 'function',
      name: SEARCH_TOOL,
      description: searchTool.description,
      parameters: searchTool.parameters,
      strict: false,
    })
    const space = tools[2] as { tools: Array<Record<string, unknown>> }
    expect(space.tools.map(tool => tool.name)).toEqual(['forecast', 'radar'])
    expect(space.tools[0]).not.toHaveProperty('defer_loading')
    const input = body.input as Array<Record<string, unknown>>
    expect(input[1]).toEqual({
      type: 'function_call',
      call_id: 'call_a',
      name: SEARCH_TOOL,
      arguments: '{"query":"weather forecast","limit":3}',
    })
    expect(input[2]).toEqual({
      type: 'function_call_output',
      call_id: 'call_a',
      output: 'Loaded 1 tools, callable from now on: mcp__weather.forecast',
    })
    expect(input[4]?.output).toBe('Loaded 2 tools, callable from now on: mcp__weather.forecast, mcp__weather.radar')
  })

  it('adds found tools to a namespace the request already declares, and found top-level functions', () => {
    const declared = { type: 'namespace', name: 'mcp__weather', tools: [{ ...weather, defer_loading: undefined }] }
    const body = searchAsFunction({
      model: 'm',
      input: [searchCall('a'), searchOutput('a', [...found([weather, { ...weather, name: 'radar' }]), { ...shell, name: 'spawn_agent' }])],
      tools: [declared, searchTool],
    })
    const tools = body.tools as Array<{ name: string; tools?: Array<{ name: string }> }>
    expect(tools.map(tool => tool.name)).toEqual(['mcp__weather', SEARCH_TOOL, 'spawn_agent'])
    expect(tools[0]!.tools!.map(tool => tool.name)).toEqual(['forecast', 'radar'])
    expect(declared.tools).toHaveLength(1)
  })

  it('refuses a harness tool or call under the reserved name, and a search without object arguments', () => {
    expect(() => searchAsFunction(searched({ tools: [{ ...shell, name: SEARCH_TOOL }, searchTool] }))).toThrow('无歧义')
    expect(() =>
      searchAsFunction({
        model: 'm',
        input: [{ type: 'function_call', call_id: 'x', name: SEARCH_TOOL, arguments: '{}' }],
        tools: [searchTool],
      }),
    ).toThrow('无歧义')
    expect(() =>
      searchAsFunction({ model: 'm', input: [{ ...searchCall('a'), arguments: '{"query":"x"}' }], tools: [searchTool] }),
    ).toThrow('参数格式无效')
  })

  it('keeps a hosted search as it is', () => {
    const hosted = { type: 'tool_search' }
    const body = searchAsFunction({ model: 'm', input: 'hi', tools: [hosted] })
    expect(body.tools).toEqual([hosted])
  })
})

describe('search calls in a passed-through Responses stream', () => {
  const call = { type: 'function_call', id: 'fc_1', call_id: 'call_s', name: SEARCH_TOOL, arguments: '' }
  const done = { ...call, arguments: '{"query":"weather","limit":9007199254740993}', status: 'completed' }
  const frames = [
    { type: 'response.created', sequence_number: 0, response: { id: 'r', status: 'in_progress', output: [] } },
    { type: 'response.output_item.added', sequence_number: 1, output_index: 0, item: call },
    { type: 'response.function_call_arguments.delta', sequence_number: 2, item_id: 'fc_1', output_index: 0, delta: done.arguments },
    { type: 'response.function_call_arguments.done', sequence_number: 3, item_id: 'fc_1', output_index: 0, arguments: done.arguments },
    { type: 'response.output_item.done', sequence_number: 4, output_index: 0, item: done },
    { type: 'response.completed', sequence_number: 5, response: { id: 'r', status: 'completed', output: [done] } },
  ]
  const text = frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join('')

  it('turns the call into a tool_search_call, drops its argument events, and splits nowhere', () => {
    const reply = new SearchReply(true)
    const bytes = new TextEncoder().encode(text)
    let output = ''
    for (let i = 0; i < bytes.length; i += 7) output += reply.feed(bytes.slice(i, i + 7))
    output += reply.end()
    const events = output
      .trim()
      .split('\n\n')
      .map(
        frame =>
          JSON.parse(
            frame
              .split('\n')
              .find(line => line.startsWith('data: '))!
              .slice(6),
          ) as Record<string, unknown>,
      )
    expect(events.map(event => event.type)).toEqual([
      'response.created',
      'response.output_item.added',
      'response.output_item.done',
      'response.completed',
    ])
    expect(events[2]!.item).toEqual({
      type: 'tool_search_call',
      id: 'fc_1',
      call_id: 'call_s',
      status: 'completed',
      execution: 'client',
      arguments: { query: 'weather', limit: 9007199254740992 },
    })
    // Exact numbers stay exact on the wire.
    expect(output).toContain('"limit":9007199254740993')
    expect((events[3]!.response as { output: unknown[] }).output[0]).toMatchObject({ type: 'tool_search_call' })
    expect(output.startsWith(`event: response.created\ndata: ${JSON.stringify(frames[0])}\n\n`)).toBe(true)
  })

  it('refuses a finished call whose arguments are not a JSON object', () => {
    const reply = new SearchReply(true)
    const bad = { ...frames[4], item: { ...done, arguments: '{"query":' } }
    expect(() => reply.feed(new TextEncoder().encode(`data: ${JSON.stringify(bad)}\n\n`))).toThrow('不是完整 JSON')
  })
})

const usage = { input_tokens: 10, output_tokens: 2, total_tokens: 12 }
const chatUsage = { prompt_tokens: 10, completion_tokens: 2 }
const sse = (values: unknown[], done = false) =>
  values.map(value => `data: ${JSON.stringify(value)}\n\n`).join('') + (done ? 'data: [DONE]\n\n' : '')

async function fixture(kind: GatewayService['kind'], replies: Array<{ body: string; stream: boolean }>) {
  const calls: string[] = []
  const service: GatewayService = {
    kind,
    baseURL: 'https://service.example.test/v1',
    apiKey: 'sk-test-tool-search-key-0123',
    models: ['service-model'],
    fingerprint: 'fixed',
  }
  const gateway = new ModelGatewayServer({
    service: () => service,
    fetchFor: () => async (_url, init) => {
      calls.push(Buffer.from(init!.body as Uint8Array).toString('utf8'))
      const next = replies[Math.min(calls.length - 1, replies.length - 1)]!
      return new Response(next.body, { headers: { 'content-type': next.stream ? 'text/event-stream' : 'application/json' } })
    },
    log: () => {},
  })
  await gateway.start()
  const wire = kind === 'openai-responses' ? 'responses' : kind === 'anthropic' ? 'anthropic-messages' : 'chat-completions'
  const lease = gateway.open({
    sessionId: 's',
    route: { providerId: 'p', model: 'service-model', origin: 'https://service.example.test:443', wire: 'responses', upstream: wire },
  })
  return {
    calls,
    post: (body: string) =>
      fetch(`${lease.baseURL}/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${lease.token}` },
        body,
      }),
    close: async () => {
      lease.close()
      await gateway.close()
    },
  }
}

const sent = (text: string) => JSON.parse(text) as { tools?: Array<Record<string, unknown>>; input?: unknown[]; messages?: unknown[] }
const items = (stream: string) =>
  stream
    .split('\n\n')
    .flatMap(frame => frame.split('\n').filter(line => line.startsWith('data: ')))
    .map(line => JSON.parse(line.slice(6)) as Record<string, unknown>)

describe('client tool search over the loopback gateway', () => {
  it('passes a request without client search through byte for byte', async () => {
    const reply = { id: 'r', object: 'response', status: 'completed', output: [], usage }
    const f = await fixture('openai-responses', [{ body: JSON.stringify(reply), stream: false }])
    try {
      const body = JSON.stringify({ model: 'service-model', input: 'hi', tools: [shell, { type: 'tool_search' }], n: 1.5 })
      expect((await f.post(body)).status).toBe(200)
      expect(f.calls[0]).toBe(body)
    } finally {
      await f.close()
    }
  })

  it('rewrites a passed-through request and its streamed and whole replies', async () => {
    const done = {
      type: 'function_call',
      id: 'fc_1',
      call_id: 'call_c',
      name: SEARCH_TOOL,
      arguments: '{"query":"radar"}',
      status: 'completed',
    }
    const found = {
      type: 'function_call',
      id: 'fc_2',
      call_id: 'call_d',
      name: 'forecast',
      namespace: 'mcp__weather',
      arguments: '{}',
      status: 'completed',
    }
    const stream = sse([
      { type: 'response.output_item.added', sequence_number: 0, output_index: 0, item: { ...done, arguments: '', status: 'in_progress' } },
      { type: 'response.function_call_arguments.delta', sequence_number: 1, item_id: 'fc_1', output_index: 0, delta: done.arguments },
      { type: 'response.output_item.done', sequence_number: 2, output_index: 0, item: done },
      { type: 'response.output_item.done', sequence_number: 3, output_index: 1, item: found },
      { type: 'response.completed', sequence_number: 4, response: { id: 'r', status: 'completed', output: [done, found], usage } },
    ])
    const whole = JSON.stringify({ id: 'r', object: 'response', status: 'completed', output: [done], usage })
    const f = await fixture('openai-responses', [
      { body: stream, stream: true },
      { body: whole, stream: false },
    ])
    try {
      const streamed = await f.post(JSON.stringify(searched()))
      expect(streamed.status).toBe(200)
      const upstream = sent(f.calls[0]!)
      expect(upstream.tools!.map(tool => tool.name)).toEqual(['shell', SEARCH_TOOL, 'mcp__weather'])
      expect(upstream.input!.map(item => (item as { type?: string }).type ?? 'message')).toEqual([
        'message',
        'function_call',
        'function_call_output',
        'function_call',
        'function_call_output',
      ])
      const events = items(await streamed.text())
      expect(events.map(event => event.type)).toEqual([
        'response.output_item.added',
        'response.output_item.done',
        'response.output_item.done',
        'response.completed',
      ])
      expect(events[1]!.item).toMatchObject({ type: 'tool_search_call', execution: 'client', arguments: { query: 'radar' } })
      // A found tool's call stays the namespaced function call the service made.
      expect(events[2]!.item).toEqual(found)
      const output = (events[3]!.response as { output: Array<{ type: string }> }).output
      expect(output.map(item => item.type)).toEqual(['tool_search_call', 'function_call'])

      const plain = await f.post(JSON.stringify(searched({ stream: false })))
      expect(plain.status).toBe(200)
      const body = (await plain.json()) as { output: unknown[]; usage: unknown }
      expect(body.output).toEqual([
        {
          type: 'tool_search_call',
          id: 'fc_1',
          call_id: 'call_c',
          status: 'completed',
          execution: 'client',
          arguments: { query: 'radar' },
        },
      ])
      expect(body.usage).toEqual(usage)
    } finally {
      await f.close()
    }
  })

  it('ends a passed-through stream as failed when the search call has broken arguments', async () => {
    const bad = { type: 'function_call', id: 'fc_1', call_id: 'call_c', name: SEARCH_TOOL, arguments: 'not json', status: 'completed' }
    const stream = sse([
      { type: 'response.output_item.done', sequence_number: 0, output_index: 0, item: bad },
      { type: 'response.completed', sequence_number: 1, response: { id: 'r', status: 'completed', output: [bad], usage } },
    ])
    const f = await fixture('openai-responses', [{ body: stream, stream: true }])
    try {
      const text = await (await f.post(JSON.stringify(searched()))).text()
      expect(text).toContain('response.failed')
      expect(text).not.toContain('response.completed')
      expect(text).not.toContain('tool_search_call')
    } finally {
      await f.close()
    }
  })

  it('translates the search for a Chat service, with found tools under the names the service sees', async () => {
    const toolCall = (args: string) => ({ index: 0, id: 'call_s', type: 'function', function: { name: SEARCH_TOOL, arguments: args } })
    const stream = sse(
      [
        { choices: [{ index: 0, delta: { tool_calls: [toolCall('{"query":"radar",')] }, finish_reason: null }] },
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"limit":2}' } }] }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
        { choices: [], usage: chatUsage },
      ],
      true,
    )
    const whole = (args: string) =>
      JSON.stringify({
        choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [toolCall(args)] }, finish_reason: 'tool_calls' }],
        usage: chatUsage,
      })
    const f = await fixture('openai-compatible', [
      { body: stream, stream: true },
      { body: whole('{"query":"radar"}'), stream: false },
      { body: whole('{"query":'), stream: false },
    ])
    try {
      const streamed = await f.post(JSON.stringify(searched()))
      expect(streamed.status).toBe(200)
      const upstream = sent(f.calls[0]!) as { tools: Array<{ function: { name: string } }>; messages: Array<Record<string, unknown>> }
      const forecast = wireNameOf({ name: 'forecast', namespace: 'mcp__weather', kind: 'function' })
      const radar = wireNameOf({ name: 'radar', namespace: 'mcp__weather', kind: 'function' })
      expect(upstream.tools.map(tool => tool.function.name)).toEqual(['shell', SEARCH_TOOL, forecast, radar])
      const results = upstream.messages.filter(message => message.role === 'tool').map(message => message.content)
      expect(results).toEqual([
        `Loaded 1 tools, callable from now on: ${forecast}`,
        `Loaded 2 tools, callable from now on: ${forecast}, ${radar}`,
      ])
      const events = items(await streamed.text())
      const done = events.filter(event => event.type === 'response.output_item.done').map(event => event.item)
      expect(done).toEqual([
        expect.objectContaining({
          type: 'tool_search_call',
          call_id: 'call_s',
          execution: 'client',
          arguments: { query: 'radar', limit: 2 },
        }),
      ])
      expect(events.some(event => String(event.type).startsWith('response.function_call_arguments'))).toBe(false)
      expect(events.at(-1)!.type).toBe('response.completed')

      const plain = await f.post(JSON.stringify(searched({ stream: false })))
      expect(((await plain.json()) as { output: unknown[] }).output).toEqual([
        expect.objectContaining({ type: 'tool_search_call', call_id: 'call_s', status: 'completed', arguments: { query: 'radar' } }),
      ])

      const broken = await f.post(JSON.stringify(searched({ stream: false })))
      expect(broken.status).toBe(502)
    } finally {
      await f.close()
    }
  })

  it('translates the search for an Anthropic service', async () => {
    const reply = {
      type: 'message',
      id: 'msg_1',
      model: 'service-model',
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'toolu_s', name: SEARCH_TOOL, input: { query: 'radar', limit: 2 } }],
      stop_reason: 'tool_use',
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 2 },
    }
    const f = await fixture('anthropic', [{ body: JSON.stringify(reply), stream: false }])
    try {
      const result = await f.post(JSON.stringify(searched({ stream: false })))
      expect(result.status).toBe(200)
      const upstream = JSON.parse(f.calls[0]!) as { tools: Array<{ name: string }> }
      expect(upstream.tools.map(tool => tool.name)).toContain(SEARCH_TOOL)
      expect(upstream.tools).toHaveLength(4)
      expect(((await result.json()) as { output: unknown[] }).output).toEqual([
        expect.objectContaining({
          type: 'tool_search_call',
          call_id: 'toolu_s',
          execution: 'client',
          arguments: { query: 'radar', limit: 2 },
        }),
      ])
    } finally {
      await f.close()
    }
  })

  it('fails a translated stream whose search call has broken arguments', async () => {
    const stream = sse(
      [
        {
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [{ index: 0, id: 'call_s', type: 'function', function: { name: SEARCH_TOOL, arguments: '{"query":' } }],
              },
              finish_reason: null,
            },
          ],
        },
        { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
        { choices: [], usage: chatUsage },
      ],
      true,
    )
    const f = await fixture('openai-compatible', [{ body: stream, stream: true }])
    try {
      const text = await (await f.post(JSON.stringify(searched()))).text()
      expect(text).toContain('response.failed')
      expect(text).not.toContain('tool_search_call')
    } finally {
      await f.close()
    }
  })

  it('rewrites a passed-through request whose history has a search though the tool is gone', async () => {
    const reply = { id: 'r', object: 'response', status: 'completed', output: [], usage }
    const f = await fixture('openai-responses', [{ body: JSON.stringify(reply), stream: false }])
    try {
      expect((await f.post(JSON.stringify(searched({ stream: false, tools: [shell] })))).status).toBe(200)
      const upstream = sent(f.calls[0]!)
      expect(upstream.tools!.map(tool => tool.name)).toEqual(['shell', 'mcp__weather'])
      expect(upstream.input!.some(item => String((item as { type?: string }).type).startsWith('tool_search'))).toBe(false)
    } finally {
      await f.close()
    }
  })

  it('refuses a request whose own tool takes the reserved name, before sending it', async () => {
    const f = await fixture('openai-compatible', [{ body: '{}', stream: false }])
    try {
      const result = await f.post(JSON.stringify(searched({ tools: [{ ...shell, name: SEARCH_TOOL }, searchTool] })))
      expect(result.status).toBe(400)
      expect(f.calls).toHaveLength(0)
    } finally {
      await f.close()
    }
  })
})

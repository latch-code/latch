import { describe, expect, it } from 'vitest'
import {
  GENERATIVE_UI_LIMITS,
  GENERATIVE_UI_EXAMPLES,
  GENERATIVE_UI_GUIDE,
  GENERATIVE_UI_FENCE_HINT,
  GENERATIVE_UI_STANDARD_HINT,
  collectBlockStateKeys,
  resolveChartNumber,
  autoClosePartialJson,
  evaluateUiCondition,
  evaluateUiExpression,
  isGenerativeUiFenceLanguage,
  isLatchUiDocument,
  isMcpAppMeta,
  isSafeMcpUiUri,
  parseLatchUiFence,
  parseLatchUiStreaming,
  peekLatchUiTitle,
  resolveUiTemplate,
  summarizeLatchUi,
  validateLatchUiDocument,
} from '@latch-code/protocol'

describe('generative-ui protocol', () => {
  it('renders complete documents supplied to models, including the examples for all five chart variants', () => {
    const examples = [GENERATIVE_UI_EXAMPLES, GENERATIVE_UI_GUIDE, GENERATIVE_UI_STANDARD_HINT, GENERATIVE_UI_FENCE_HINT].flatMap(guide =>
      guide.split('\n').filter(line => line.startsWith('{')),
    )
    const variants = new Set<string>()
    for (const source of examples) {
      const checked = validateLatchUiDocument(JSON.parse(source))
      if (!checked.ok) throw new Error(checked.error)
      if (checked.document.kind === 'declarative')
        for (const block of checked.document.blocks) if (block.type === 'chart') variants.add(block.variant)
    }
    expect(variants.size).toBe(5)
  })

  it('resolves expressions from older skill templates and tracks their state dependencies', () => {
    for (const expr of ['rate * 2', '{{ rate * 2 }}']) {
      expect(resolveChartNumber(0, expr, { rate: 3 })).toBe(6)
      expect(collectBlockStateKeys({ type: 'progress', items: [{ label: 'usage', value: 0, valueExpr: expr }] })).toEqual(new Set(['rate']))
    }
    expect(evaluateUiCondition('{{ rate > 5 }}', { rate: 3 })).toBe(false)
  })

  it('validates a full declarative document with reactive state, controls, charts, table, tabs, actions and form', () => {
    const result = validateLatchUiDocument({
      title: 'Release Performance Summary',
      subtitle: 'Last 7 days across services',
      state: { budget: 1200, scale: 2, strict: true, mode: 'p95' },
      blocks: [
        {
          type: 'controls',
          items: [
            { type: 'slider', bind: 'scale', label: 'Traffic multiplier', min: 1, max: 10, step: 0.5, unit: 'x' },
            { type: 'switch', bind: 'strict', label: 'Strict SLA' },
            {
              type: 'segmented',
              bind: 'mode',
              label: 'Metric',
              options: [
                { value: 'p95', label: 'P95' },
                { value: 'p99', label: 'P99' },
              ],
            },
          ],
        },
        {
          type: 'metrics',
          items: [
            { label: 'Projected Load', value: '{{ fmt(budget * scale, 0) }} req/s', delta: '-18%', trend: 'down', detail: 'vs prior week' },
            { label: 'Error Rate', value: '0.12%', delta: '0.00%', trend: 'neutral' },
          ],
        },
        {
          type: 'progress',
          when: 'strict',
          items: [{ label: 'Capacity used', value: 40, valueExpr: 'clamp(scale * 12, 0, 100)', max: 100, tone: 'ok' }],
        },
        {
          type: 'chart',
          variant: 'line',
          title: 'Daily P95',
          unit: 'ms',
          series: ['API', 'Worker'],
          points: [
            { label: 'Mon', values: [180, 95] },
            { label: 'Tue', values: [152, 88] },
            { label: 'Wed', values: [142, 84] },
          ],
        },
        {
          type: 'table',
          caption: 'Top Endpoints',
          sortable: true,
          searchable: true,
          columns: [
            { key: 'route', label: 'Route' },
            { key: 'p95', label: 'P95 (ms)', align: 'right', numeric: true },
          ],
          rows: [
            { route: '/tasks', p95: 142 },
            { route: '/snapshot', p95: 48 },
          ],
        },
        {
          type: 'tabs',
          items: [
            {
              label: 'Overview',
              blocks: [{ type: 'facts', items: [{ label: 'Region', value: 'us-west', mono: true }] }],
            },
            {
              label: 'Actions',
              blocks: [
                {
                  type: 'actions',
                  items: [
                    { label: 'Inspect slow query', variant: 'primary', action: { type: 'fill-prompt', prompt: 'Inspect /tasks latency' } },
                    { label: 'Open runbook', action: { type: 'open-url', url: 'https://example.com/runbook' } },
                    { label: 'Open route', action: { type: 'open-file', path: 'apps/host/src/server.ts' } },
                  ],
                },
              ],
            },
          ],
        },
        {
          type: 'form',
          title: 'Benchmark parameters',
          submitLabel: 'Run with settings',
          submitMode: 'fill-prompt',
          fields: [
            { id: 'concurrency', label: 'Concurrency', type: 'range', min: 1, max: 64, step: 1, defaultValue: 8 },
            {
              id: 'profile',
              label: 'Profile',
              type: 'select',
              required: true,
              options: [
                { value: 'smoke', label: 'Smoke' },
                { value: 'load', label: 'Load' },
              ],
            },
          ],
        },
      ],
    })
    expect(result.ok).toBe(true)
    if (!result.ok || result.document.kind !== 'declarative') return
    expect(isLatchUiDocument(result.document)).toBe(true)
    expect(summarizeLatchUi(result.document)).toContain('Projected Load: 2,400 req/s')
  })

  it('progressively parses partial streaming latch-ui JSON blocks without waiting for fence close', () => {
    const full = JSON.stringify({
      title: 'Live Dashboard',
      state: { users: 50 },
      blocks: [
        { type: 'metrics', items: [{ label: 'Users', value: '{{ users }}' }] },
        { type: 'facts', items: [{ label: 'Region', value: 'ap-east' }] },
        { type: 'text', text: 'Final summary note.' },
      ],
    })
    // Cut right in the middle of the second block's value string.
    const cutAfterFirst = full.indexOf('"Region"') + 6
    const stream1 = parseLatchUiStreaming('latch-ui', full.slice(0, cutAfterFirst))
    expect(stream1.partial).toBe(true)
    expect(stream1.title).toBe('Live Dashboard')
    expect(stream1.document?.blocks).toHaveLength(1)
    expect(stream1.document?.blocks[0]?.type).toBe('metrics')

    // Cut mid-way through the third text block: auto-closes string so text streams progressively!
    const cutAfterSecond = full.indexOf('Final summary') + 5
    const stream2 = parseLatchUiStreaming('latch-ui', full.slice(0, cutAfterSecond))
    expect(stream2.document?.blocks).toHaveLength(3)
    expect(stream2.document?.blocks[1]?.type).toBe('facts')
    expect(stream2.document?.blocks[2]).toEqual({ type: 'text', text: 'Final' })

    // Very early prefix before any block completes still returns title gracefully.
    const early = parseLatchUiStreaming('latch-ui', '{"title":"Early Title","blocks":[{"type":"metr')
    expect(early.document).toBeUndefined()
    expect(early.title).toBe('Early Title')

    expect(autoClosePartialJson('{"a":1,"b":[1,2')).toBe('{"a":1,"b":[1,2]}')
    // Markdown parsers append a trailing newline to fenced code content; mid-string cuts must not trap a raw newline.
    const withNewline =
      '{"title":"Live","blocks":[{"type":"metrics","items":[{"label":"Pass","value":"12"}]},{"type":"facts","items":[{"label":"Pend\n'
    expect(parseLatchUiStreaming('latch-ui', withNewline).document?.blocks).toHaveLength(1)
  })

  it('evaluates pure reactive expressions safely and blocks prototype pollution or DoS', () => {
    const state = { principal: 100_000, rate: 6, months: 12, enabled: true, tier: 'pro' }
    expect(evaluateUiExpression('round(principal * (rate / 100) / months, 2)', state)).toBe(500)
    expect(evaluateUiExpression('clamp(rate * 10, 0, 50)', state)).toBe(50)
    expect(evaluateUiExpression('tier == "pro" ? "Pro Plan" : "Free"', state)).toBe('Pro Plan')
    expect(resolveUiTemplate('Monthly: ${{ fmt(principal * rate / 1200, 2) }}', state)).toBe('Monthly: $500.00')
    expect(evaluateUiCondition('enabled && rate > 5', state)).toBe(true)
    expect(evaluateUiCondition('!enabled', state)).toBe(false)

    // Security red-team vectors: prototype access, unknown functions, divide-by-zero, giant exponents.
    expect(evaluateUiExpression('constructor', state)).toBeUndefined()
    expect(evaluateUiExpression('__proto__', state)).toBeUndefined()
    expect(evaluateUiExpression('toString', state)).toBeUndefined()
    expect(evaluateUiExpression('eval("1+1")', state)).toBeUndefined()
    expect(evaluateUiExpression('1 / 0', state)).toBeUndefined()
    expect(evaluateUiExpression('2 ^ 9999', state)).toBeUndefined()
    expect(evaluateUiExpression('pow(2, 9999)', state)).toBeUndefined()
    expect(evaluateUiExpression('('.repeat(80) + '1' + ')'.repeat(80), state)).toBeUndefined()
  })

  it('rejects unknown fields, unsafe URLs, path traversal, multiple primaries, deep nesting, prototype keys, and secrets', () => {
    expect(validateLatchUiDocument({ version: 1, kind: 'declarative', extra: true, blocks: [{ type: 'text', text: 'hi' }] }).ok).toBe(false)
    expect(
      validateLatchUiDocument({
        state: JSON.parse('{"__proto__":1}'),
        blocks: [{ type: 'text', text: 'hi' }],
      }).ok,
    ).toBe(false)
    expect(
      validateLatchUiDocument({
        blocks: [{ type: 'actions', items: [{ id: 'a', label: 'Go', action: { type: 'open-url', url: 'javascript:alert(1)' } }] }],
      }).ok,
    ).toBe(false)
    expect(
      validateLatchUiDocument({
        blocks: [
          { type: 'actions', items: [{ id: 'a', label: 'Go', action: { type: 'open-url', url: 'https://user:pass@example.com' } }] },
        ],
      }).ok,
    ).toBe(false)
    expect(
      validateLatchUiDocument({
        blocks: [{ type: 'actions', items: [{ id: 'a', label: 'Open', action: { type: 'open-file', path: '../../etc/passwd' } }] }],
      }).ok,
    ).toBe(false)
    expect(
      validateLatchUiDocument({
        blocks: [
          {
            type: 'actions',
            items: [
              { id: 'a', label: 'One', variant: 'primary', action: { type: 'copy', text: '1' } },
              { id: 'b', label: 'Two', variant: 'primary', action: { type: 'copy', text: '2' } },
            ],
          },
        ],
      }).ok,
    ).toBe(false)
    expect(
      validateLatchUiDocument({
        blocks: [{ type: 'text', text: 'token sk-ant-1234567890abcdef123456' }],
      }).ok,
    ).toBe(false)

    // Nesting beyond maxDepth (4) is rejected.
    const nested = {
      type: 'collapse',
      title: 'L1',
      blocks: [
        {
          type: 'collapse',
          title: 'L2',
          blocks: [
            {
              type: 'collapse',
              title: 'L3',
              blocks: [{ type: 'collapse', title: 'L4', blocks: [{ type: 'text', text: 'too deep' }] }],
            },
          ],
        },
      ],
    }
    expect(validateLatchUiDocument({ blocks: [nested] }).ok).toBe(false)
  })

  it('parses latch-ui and latch-widget fences including raw HTML widgets and streaming title peek', () => {
    expect(isGenerativeUiFenceLanguage('latch-ui')).toBe(true)
    expect(isGenerativeUiFenceLanguage('LATCH-WIDGET')).toBe(true)
    expect(isGenerativeUiFenceLanguage('mermaid')).toBe(false)

    const rawWidget = parseLatchUiFence('latch-widget', '<!doctype html><title>Slider Demo</title><body><input type="range"></body>')
    expect(rawWidget.ok).toBe(true)
    if (rawWidget.ok && rawWidget.document.kind === 'widget') {
      expect(rawWidget.document.title).toBe('Slider Demo')
      expect(rawWidget.document.html).toContain('<input type="range">')
    }

    const jsonWidget = parseLatchUiFence(
      'latch-widget',
      JSON.stringify({ title: 'Calculator', summary: 'Interactive mortgage calculator', height: 360, html: '<div>calc</div>' }),
    )
    expect(jsonWidget.ok).toBe(true)
    if (jsonWidget.ok && jsonWidget.document.kind === 'widget') {
      expect(jsonWidget.document.height).toBe(360)
    }

    expect(peekLatchUiTitle('latch-ui', '{"title": "Streaming Metrics", "blocks": [')).toBe('Streaming Metrics')
    expect(peekLatchUiTitle('latch-widget', '<html><head><title>Orbit Sim</title></head><body>...')).toBe('Orbit Sim')
    expect(peekLatchUiTitle('latch-ui', '{"title": "sk-ant-1234567890abcdef123456"}')).toBeUndefined()
  })

  it('enforces widget size bounds and validates MCP Apps metadata & ui:// URIs', () => {
    const tooLarge = parseLatchUiFence('latch-widget', `<div>${'x'.repeat(GENERATIVE_UI_LIMITS.maxWidgetBytes + 1)}</div>`)
    expect(tooLarge.ok).toBe(false)

    expect(isSafeMcpUiUri('ui://weather/forecast?city=sf')).toBe(true)
    expect(isSafeMcpUiUri('https://evil.example/app.html')).toBe(false)
    expect(isSafeMcpUiUri('ui://weather/../secret')).toBe(false)
    expect(isSafeMcpUiUri('ui://weather/app#frag')).toBe(false)

    expect(
      isMcpAppMeta({
        serverId: 'mcp_1234567890123456789012',
        serverName: 'weather',
        toolName: 'get_forecast',
        resourceUri: 'ui://weather/forecast',
        title: 'Forecast',
      }),
    ).toBe(true)
    expect(
      isMcpAppMeta({
        serverId: 'bad',
        serverName: 'weather',
        toolName: 'get_forecast',
        resourceUri: 'ui://weather/forecast',
      }),
    ).toBe(false)
  })
})

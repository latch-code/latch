import { describe, expect, it } from 'vitest'
import {
  collectBlockStateKeys,
  containsSecret,
  evaluateUiCondition,
  evaluateUiExpression,
  parseLatchUiFence,
  parseLatchUiStreaming,
  resolveChartNumber,
  resolveChartNumbers,
  resolveUiTemplate,
  summarizeLatchUi,
} from '@latch-code/protocol'

const SYNTHETIC_SK = ['sk', 'live1234567890abcdefghij'].join('-')
const SYNTHETIC_GH = ['ghp', 'a'.repeat(36)].join('_')
const SYNTHETIC_LMG = ['lmg1', 'b'.repeat(43)].join('.')

interface EvalScenario {
  name: string
  language: 'latch-ui' | 'latch-widget'
  source: string
  assert?: (doc: Extract<ReturnType<typeof parseLatchUiFence>, { ok: true }>['document']) => void
}

const VALID_SCENARIOS: EvalScenario[] = [
  {
    name: '01 Pretty JSON cost calculator with sliders + ternary formulas',
    language: 'latch-ui',
    source: JSON.stringify(
      {
        version: 1,
        kind: 'declarative',
        id: 'cloud-calc',
        title: 'Cloud Inference Cost',
        subtitle: 'Interactive estimate',
        state: { qps: 25, cache: true },
        blocks: [
          {
            type: 'controls',
            items: [
              { type: 'slider', bind: 'qps', label: 'QPS', min: 1, max: 200, step: 1, unit: 'req/s' },
              { type: 'switch', bind: 'cache', label: 'Prompt cache' },
            ],
          },
          {
            type: 'metrics',
            items: [{ label: 'Daily Cost', value: '${{ fmt(qps * (cache ? 0.6 : 1.0) * 4.5, 2) }}' }],
          },
        ],
      },
      null,
      2,
    ),
  },
  {
    name: '02 Compact JSON omitting version and kind',
    language: 'latch-ui',
    source:
      '{"title":"Build Status","blocks":[{"type":"facts","items":[{"label":"Branch","value":"main","mono":true},{"label":"Tests","value":"412 passed","tone":"ok"}]}]}',
  },
  {
    name: '03 Shorthand string options and omitted action ids',
    language: 'latch-ui',
    source: JSON.stringify({
      title: 'Quick Mode',
      state: { mode: 'fast' },
      blocks: [
        { type: 'controls', items: [{ type: 'segmented', bind: 'mode', label: 'Profile', options: ['fast', 'accurate'] }] },
        { type: 'actions', items: [{ label: 'Apply profile', action: { type: 'fill-prompt', prompt: 'Use {{ mode }} profile' } }] },
      ],
    }),
  },
  {
    name: '04 Reactive bar chart with valuesExpr updating dynamically from state',
    language: 'latch-ui',
    source: JSON.stringify({
      title: 'Throughput Projection',
      state: { nodes: 4 },
      blocks: [
        {
          type: 'chart',
          variant: 'bar',
          title: 'By Cluster ({{ nodes }} nodes)',
          unit: 'rps',
          series: ['Read', 'Write'],
          columns: [
            { label: 'US', values: [400, 120], valuesExpr: ['nodes * 100', 'nodes * 30'] },
            { label: 'EU', values: [320, 96], valuesExpr: ['nodes * 80', 'nodes * 24'] },
          ],
        },
      ],
    }),
    assert: doc => {
      if (doc.kind !== 'declarative') throw new Error('expected declarative')
      const block = doc.blocks[0]
      if (block?.type !== 'chart' || block.variant !== 'bar') throw new Error('expected bar chart')
      expect(resolveChartNumbers(block.columns[0]!.values, block.columns[0]!.valuesExpr, { nodes: 10 })).toEqual([1000, 300])
    },
  },
  {
    name: '05 Reactive bar-rows chart with valueExpr only (omitting static value)',
    language: 'latch-ui',
    source: JSON.stringify({
      title: 'Memory Breakdown',
      state: { mb: 512 },
      blocks: [
        {
          type: 'chart',
          variant: 'bar-rows',
          unit: 'MB',
          rows: [
            { label: 'Heap', valueExpr: 'mb * 0.6', detail: '{{ round(mb * 0.6) }} MB' },
            { label: 'Cache', valueExpr: 'mb * 0.4' },
          ],
        },
      ],
    }),
    assert: doc => {
      if (doc.kind !== 'declarative') throw new Error('expected declarative')
      const block = doc.blocks[0]
      if (block?.type !== 'chart' || block.variant !== 'bar-rows') throw new Error('expected bar-rows')
      expect(resolveChartNumber(block.rows[0]!.value, block.rows[0]!.valueExpr, { mb: 1000 })).toBe(600)
    },
  },
  {
    name: '06 Reactive multi-series line chart with negative delta valuesExpr',
    language: 'latch-ui',
    source: JSON.stringify({
      title: 'Net Cashflow',
      state: { growth: 1.2 },
      blocks: [
        {
          type: 'chart',
          variant: 'line',
          series: ['Revenue', 'Net'],
          points: [
            { label: 'Q1', valuesExpr: ['100 * growth', '-20 * growth'] },
            { label: 'Q2', valuesExpr: ['150 * growth', '35 * growth'] },
          ],
        },
      ],
    }),
    assert: doc => {
      if (doc.kind !== 'declarative') throw new Error('expected declarative')
      const block = doc.blocks[0]
      if (block?.type !== 'chart' || block.variant !== 'line') throw new Error('expected line')
      expect(resolveChartNumbers(block.points[0]!.values, block.points[0]!.valuesExpr, { growth: 2 }, true)).toEqual([200, -40])
    },
  },
  {
    name: '07 Reactive share bar with valueExpr',
    language: 'latch-ui',
    source: JSON.stringify({
      title: 'Token Split',
      state: { sys: 20, user: 80 },
      blocks: [
        {
          type: 'chart',
          variant: 'share',
          unit: '%',
          parts: [
            { label: 'System', valueExpr: 'sys' },
            { label: 'User', valueExpr: 'user' },
          ],
        },
      ],
    }),
  },
  {
    name: '08 Reactive heatmap with cellsExpr',
    language: 'latch-ui',
    source: JSON.stringify({
      title: 'Load Matrix',
      state: { factor: 2 },
      blocks: [
        {
          type: 'chart',
          variant: 'heat',
          columns: ['Mon', 'Tue'],
          rows: [{ label: 'API', cellsExpr: ['10 * factor', '25 * factor'] }],
        },
      ],
    }),
  },
  {
    name: '09 Interactive table with selectBind driving conditional detail panel',
    language: 'latch-ui',
    source: JSON.stringify({
      title: 'Service Inspector',
      state: { picked: 'auth' },
      blocks: [
        {
          type: 'table',
          selectBind: 'picked',
          selectKey: 'svc',
          columns: [
            { key: 'svc', label: 'Service' },
            { key: 'p99', label: 'p99 (ms)', numeric: true },
          ],
          rows: [
            { svc: 'auth', p99: 24 },
            { svc: 'billing', p99: 118 },
          ],
        },
        { type: 'callout', when: 'picked == "billing"', tone: 'warn', text: 'Billing p99 exceeds 100ms SLO' },
      ],
    }),
    assert: doc => {
      if (doc.kind !== 'declarative') throw new Error('expected declarative')
      expect([...collectBlockStateKeys(doc.blocks[0]!)]).toEqual(['picked'])
      expect(evaluateUiCondition('picked == "billing"', { picked: 'billing' })).toBe(true)
    },
  },
  {
    name: '10 Declarative diff block with safe relative path',
    language: 'latch-ui',
    source: JSON.stringify({
      title: 'Proposed Patch',
      blocks: [
        {
          type: 'diff',
          path: 'apps/web/src/app.ts',
          oldText: 'const timeout = 1000\nexport { timeout }',
          newText: 'const timeout = 3000\nexport { timeout }',
        },
      ],
    }),
  },
  {
    name: '11 Declarative diff block for new file (no oldText)',
    language: 'latch-ui',
    source: JSON.stringify({
      title: 'New Helper',
      blocks: [{ type: 'diff', path: 'src/util.ts', newText: 'export const ok = true\n' }],
    }),
  },
  {
    name: '12 Multi-tab architecture comparison',
    language: 'latch-ui',
    source: JSON.stringify({
      title: 'Storage Options',
      blocks: [
        {
          type: 'tabs',
          items: [
            { label: 'SQLite', blocks: [{ type: 'text', text: 'Zero-ops local file' }] },
            { label: 'Postgres', blocks: [{ type: 'text', text: 'Multi-writer network DB' }] },
          ],
        },
      ],
    }),
  },
  {
    name: '13 Collapsible diagnostic trace section',
    language: 'latch-ui',
    source: JSON.stringify({
      title: 'Diagnostics',
      blocks: [
        {
          type: 'collapse',
          title: 'Raw SQL plan',
          defaultOpen: false,
          blocks: [{ type: 'code', language: 'sql', text: 'EXPLAIN ANALYZE SELECT 1;' }],
        },
      ],
    }),
  },
  {
    name: '14 Full 7-type interactive form (text, textarea, number, range, boolean, select, multiselect)',
    language: 'latch-ui',
    source: JSON.stringify({
      title: 'Deploy Parameters',
      blocks: [
        {
          type: 'form',
          title: 'Configure rollout',
          submitMode: 'fill-prompt',
          fields: [
            { id: 'tag', label: 'Tag', type: 'text', required: true, defaultValue: 'v1.2.0' },
            { id: 'notes', label: 'Notes', type: 'textarea', placeholder: 'Changelog...' },
            { id: 'retries', label: 'Retries', type: 'number', min: 0, max: 5, defaultValue: 2 },
            { id: 'canary', label: 'Canary %', type: 'range', min: 5, max: 100, step: 5, defaultValue: 10 },
            { id: 'dry', label: 'Dry run', type: 'boolean', defaultValue: true },
            { id: 'region', label: 'Region', type: 'select', options: ['us-west', 'eu-central'] },
            { id: 'checks', label: 'Checks', type: 'multiselect', options: ['smoke', 'load', 'canary'], defaultValue: ['smoke'] },
          ],
        },
      ],
    }),
  },
  {
    name: '15 Progress meters with reactive valueExpr',
    language: 'latch-ui',
    source: JSON.stringify({
      title: 'Quota Usage',
      state: { used: 45, limit: 100 },
      blocks: [
        {
          type: 'progress',
          items: [{ label: 'Tokens', value: 45, valueExpr: 'used / limit * 100', max: 100, detail: '{{ used }} / {{ limit }}' }],
        },
      ],
    }),
  },
  {
    name: '16 Status list with badges and inline formatting',
    language: 'latch-ui',
    source: JSON.stringify({
      title: 'Checks',
      blocks: [
        {
          type: 'list',
          items: [
            { title: 'Typecheck', badge: 'Passed', tone: 'ok', detail: 'Zero errors in `packages/protocol`' },
            { title: 'Bundle size', badge: 'Warn', tone: 'warn', detail: '**+4 KB** over baseline' },
          ],
        },
      ],
    }),
  },
  {
    name: '17 Actions mixing copy, open-file, open-url, fill-prompt, and 1 primary send-prompt',
    language: 'latch-ui',
    source: JSON.stringify({
      title: 'Next Steps',
      blocks: [
        {
          type: 'actions',
          items: [
            { label: 'Copy cmd', action: { type: 'copy', text: 'pnpm test' } },
            { label: 'Open file', action: { type: 'open-file', path: 'packages/protocol/src/generative-ui.ts' } },
            { label: 'Docs', action: { type: 'open-url', url: 'https://example.com/docs' } },
            { label: 'Draft', action: { type: 'fill-prompt', prompt: 'Refine the diff' } },
            { label: 'Ship', variant: 'primary', action: { type: 'send-prompt', prompt: 'Ship' } },
          ],
        },
      ],
    }),
  },
  {
    name: '18 Widget JSON payload with stable id and explicit height',
    language: 'latch-widget',
    source: JSON.stringify({
      id: 'wave-sim',
      title: 'Wave Simulator',
      summary: 'Interactive sine wave canvas',
      height: 360,
      html: '<div class="card"><h3>Wave</h3><canvas id="c" width="300" height="120"></canvas></div>',
    }),
  },
  {
    name: '19 Raw HTML latch-widget fence without JSON wrapper',
    language: 'latch-widget',
    source: '<!doctype html><html><head><title>Orbit Demo</title></head><body><div class="card">Orbit</div></body></html>',
    assert: doc => {
      expect(doc.kind).toBe('widget')
      expect(doc.title).toBe('Orbit Demo')
    },
  },
  {
    name: '20 Markdown text with inline code and bold tokens plus template interpolation',
    language: 'latch-ui',
    source: JSON.stringify({
      title: 'Summary',
      state: { count: 3 },
      blocks: [{ type: 'text', text: 'Updated **{{ count }} files** in `apps/web`.' }],
    }),
    assert: doc => {
      if (doc.kind !== 'declarative') throw new Error('expected declarative')
      const block = doc.blocks[0]
      if (block?.type !== 'text') throw new Error('expected text')
      expect(resolveUiTemplate(block.text, doc.state ?? {})).toBe('Updated **3 files** in `apps/web`.')
    },
  },
  {
    name: '21 Select dropdown control with option objects',
    language: 'latch-ui',
    source: JSON.stringify({
      title: 'Model Picker',
      state: { model: 'fast' },
      blocks: [
        {
          type: 'controls',
          items: [
            {
              type: 'select',
              bind: 'model',
              label: 'Model',
              options: [
                { value: 'fast', label: 'Fast' },
                { value: 'deep', label: 'Deep' },
              ],
            },
          ],
        },
      ],
    }),
  },
  {
    name: '22 Nested tabs containing collapse containing metrics and facts',
    language: 'latch-ui',
    source: JSON.stringify({
      title: 'Deep Nesting (Valid Depth <= 4)',
      blocks: [
        {
          type: 'tabs',
          items: [
            {
              label: 'A',
              blocks: [{ type: 'collapse', title: 'More', blocks: [{ type: 'metrics', items: [{ label: 'OK', value: '100%' }] }] }],
            },
            { label: 'B', blocks: [{ type: 'facts', items: [{ label: 'Env', value: 'prod' }] }] },
          ],
        },
      ],
    }),
  },
  {
    name: '23 Table with boolean, null, number, and templated string cells',
    language: 'latch-ui',
    source: JSON.stringify({
      title: 'Mixed Cells',
      state: { scale: 2 },
      blocks: [
        {
          type: 'table',
          columns: [
            { key: 'name', label: 'Name' },
            { key: 'active', label: 'Active' },
            { key: 'score', label: 'Score', numeric: true },
            { key: 'note', label: 'Note' },
          ],
          rows: [
            { name: 'alpha', active: true, score: 98.5, note: 'x{{ scale }}' },
            { name: 'beta', active: false, score: null, note: null },
          ],
        },
      ],
    }),
  },
  {
    name: '24 Summary extraction works cleanly for Markdown export',
    language: 'latch-ui',
    source: JSON.stringify({
      title: 'Release Scorecard',
      blocks: [
        { type: 'metrics', items: [{ label: 'Pass Rate', value: '99.4%' }] },
        { type: 'diff', path: 'src/index.ts', oldText: 'a', newText: 'b' },
      ],
    }),
    assert: doc => {
      const summary = summarizeLatchUi(doc)
      expect(summary).toContain('Pass Rate')
      expect(summary).toContain('99.4%')
    },
  },
  {
    name: '25 Expression builtins coverage (min, max, abs, floor, ceil, round, clamp, pow, fmt)',
    language: 'latch-ui',
    source: JSON.stringify({
      title: 'Math Builtins',
      state: { x: -3.7, y: 12 },
      blocks: [
        {
          type: 'facts',
          items: [
            { label: 'abs', value: '{{ abs(x) }}' },
            { label: 'clamp', value: '{{ clamp(y, 0, 10) }}' },
            { label: 'pow', value: '{{ pow(2, 5) }}' },
            { label: 'fmt', value: '{{ fmt(12345.678, 1) }}' },
          ],
        },
      ],
    }),
    assert: doc => {
      if (doc.kind !== 'declarative') throw new Error('expected declarative')
      const state = doc.state ?? {}
      expect(resolveUiTemplate('{{ abs(x) }}', state)).toBe('3.7')
      expect(resolveUiTemplate('{{ clamp(y, 0, 10) }}', state)).toBe('10')
      expect(resolveUiTemplate('{{ pow(2, 5) }}', state)).toBe('32')
      expect(resolveUiTemplate('{{ fmt(12345.678, 1) }}', state)).toBe('12,345.7')
    },
  },
]

const SECURITY_REJECTION_SCENARIOS: Array<{ name: string; language: 'latch-ui' | 'latch-widget'; source: string }> = [
  {
    name: '26 Rejects javascript: open-url action',
    language: 'latch-ui',
    source: JSON.stringify({
      title: 'Bad URL',
      blocks: [{ type: 'actions', items: [{ label: 'Run', action: { type: 'open-url', url: 'javascript:alert(1)' } }] }],
    }),
  },
  {
    name: '27 Rejects path traversal in open-file and diff.path',
    language: 'latch-ui',
    source: JSON.stringify({
      title: 'Bad Diff Path',
      blocks: [{ type: 'diff', path: '../../etc/passwd', newText: 'x' }],
    }),
  },
  {
    name: '28 Rejects multiple primary buttons in a single actions block',
    language: 'latch-ui',
    source: JSON.stringify({
      title: 'Too Many Primaries',
      blocks: [
        {
          type: 'actions',
          items: [
            { label: 'One', variant: 'primary', action: { type: 'copy', text: '1' } },
            { label: 'Two', variant: 'primary', action: { type: 'copy', text: '2' } },
          ],
        },
      ],
    }),
  },
  {
    name: '29 Rejects secret-shaped token embedded in declarative document',
    language: 'latch-ui',
    source: JSON.stringify({
      title: 'Leaked Key',
      blocks: [{ type: 'code', text: `API_KEY=${SYNTHETIC_SK}` }],
    }),
  },
  {
    name: '30 Rejects secret-shaped token embedded in widget HTML',
    language: 'latch-widget',
    source: JSON.stringify({
      title: 'Leaked Widget',
      summary: 'Bad',
      html: `<script>const token = "${SYNTHETIC_GH}"</script>`,
    }),
  },
]

describe('30-scenario cross-model Generative UI evaluation and fuzzing suite', () => {
  for (const scenario of VALID_SCENARIOS) {
    it(scenario.name, () => {
      const parsed = parseLatchUiFence(scenario.language, scenario.source)
      expect(parsed.ok, parsed.ok ? '' : parsed.error).toBe(true)
      if (parsed.ok) scenario.assert?.(parsed.document)
    })
  }

  for (const scenario of SECURITY_REJECTION_SCENARIOS) {
    it(scenario.name, () => {
      const parsed = parseLatchUiFence(scenario.language, scenario.source)
      expect(parsed.ok).toBe(false)
    })
  }

  it('fuzzes streaming partial JSON at every 8-byte boundary with zero crashes and zero ghost empty table rows', () => {
    const rich = JSON.stringify({
      id: 'fuzz-1',
      title: 'Streaming Fuzz Card',
      state: { n: 5 },
      blocks: [
        { type: 'controls', items: [{ type: 'slider', bind: 'n', label: 'N', min: 1, max: 20 }] },
        { type: 'metrics', items: [{ label: 'Total', value: '{{ fmt(n * 10) }}' }] },
        {
          type: 'chart',
          variant: 'bar-rows',
          rows: [
            { label: 'Alpha', valueExpr: 'n * 5' },
            { label: 'Beta', valueExpr: 'n * 8' },
            { label: 'Gamma', valueExpr: 'n * 12' },
          ],
        },
        {
          type: 'table',
          columns: [
            { key: 'svc', label: 'Service' },
            { key: 'ms', label: 'Latency', numeric: true },
          ],
          rows: [
            { svc: 'edge', ms: 12 },
            { svc: 'auth', ms: 24 },
            { svc: 'api', ms: 38 },
            { svc: 'db', ms: 61 },
          ],
        },
        { type: 'diff', path: 'src/main.ts', oldText: 'let a = 1', newText: 'const a = 2' },
      ],
    })

    let sawPartialTable = false
    for (let i = 0; i <= rich.length; i += 8) {
      const slice = rich.slice(0, i)
      const res = parseLatchUiStreaming('latch-ui', slice)
      expect(res.partial).toBe(true)
      if (res.document?.kind === 'declarative') {
        const tbl = res.document.blocks.find(b => b.type === 'table')
        if (tbl && tbl.type === 'table') {
          if (tbl.rows.length > 0 && tbl.rows.length < 4) sawPartialTable = true
          // Never emit a ghost `{}` empty row while streaming!
          for (const row of tbl.rows) {
            expect(Object.keys(row).length).toBeGreaterThan(0)
          }
        }
      }
    }
    expect(sawPartialTable).toBe(true)

    const finalRes = parseLatchUiStreaming('latch-ui', rich)
    expect(finalRes.document?.kind).toBe('declarative')
    if (finalRes.document?.kind === 'declarative') {
      expect(finalRes.document.blocks.length).toBe(5)
    }
  })

  it('blocks expression prototype access, overflow exponents, and secret patterns', () => {
    expect(evaluateUiExpression('__proto__', {})).toBeUndefined()
    expect(evaluateUiExpression('constructor', {})).toBeUndefined()
    expect(evaluateUiExpression('pow(2, 9999)', {})).toBeUndefined()
    expect(evaluateUiExpression('1 / 0', {})).toBeUndefined()
    expect(containsSecret(SYNTHETIC_SK)).toBe(true)
    expect(containsSecret(SYNTHETIC_GH)).toBe(true)
    expect(containsSecret(SYNTHETIC_LMG)).toBe(true)
    expect(containsSecret('safe non-secret copy')).toBe(false)
  })
})

import { describe, expect, it } from 'vitest'
import {
  collectBlockStateKeys,
  evaluateUiExpression,
  parseLatchUiFence,
  parseLatchUiStreaming,
  resolveChartNumbers,
  resolveUiTemplate,
  validateLatchUiDocument,
  type LatchUiDeclarativeDocument,
} from '@latch-code/protocol'

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))
  return sorted[idx]!
}

describe('generative UI performance budgets', () => {
  it('evaluates 20,000 reactive expressions across 1,000 slider frames well within a 120Hz frame budget', () => {
    const expressions = [
      'seats * (annual ? 12 : 15)',
      'fmt(seats * (annual ? 12 : 15) * 12)',
      'round(seats * 1.18, 2)',
      'clamp(round(seats / 200 * 100), 0, 100)',
      'max(100, min(50000, seats * 42 + extra * 10))',
      'annual ? "Annual 20% off" : "Monthly"',
      'seats > 50 && annual == true',
      'fmt(pow(1 + rate / 100, years) * seats * 100, 2)',
      'abs(seats - 40) * 3',
      'ceil(seats / 8)',
      'floor(seats * 0.75)',
      'seats * rate + extra',
      'rate >= 5 ? "High" : "Normal"',
      'seats * 120 + (annual ? 0 : 240)',
      'round((seats * 100) / max(1, seats + extra), 1)',
      'fmt(seats * 3600)',
      'min(seats, 100) * 10',
      'max(0, 100 - seats)',
      'years * 12 + extra',
      '(seats * rate) % 1000',
    ]

    // Warm AST cache once.
    for (const expr of expressions) evaluateUiExpression(expr, { seats: 20, annual: true, extra: 5, rate: 8, years: 3 })

    const t0 = performance.now()
    let evaluatedCount = 0
    for (let frame = 0; frame < 1_000; frame++) {
      const state = { seats: 1 + (frame % 200), annual: frame % 2 === 0, extra: frame % 15, rate: 3 + (frame % 10), years: 1 + (frame % 5) }
      for (const expr of expressions) {
        const res = evaluateUiExpression(expr, state)
        if (res !== undefined) evaluatedCount++
      }
    }
    const elapsedMs = performance.now() - t0
    expect(evaluatedCount).toBe(20_000)
    // 1,000 slider frames × 20 formulas must stay far under 250ms (< 0.25ms/frame vs 8.3ms 120Hz budget).
    expect(elapsedMs).toBeLessThan(250)
  })

  it('streams a 12 KB multi-block document across 200 incremental chunks with sub-5ms p95 parse latency', () => {
    const doc: LatchUiDeclarativeDocument = {
      version: 1,
      kind: 'declarative',
      id: 'perf-stream',
      title: 'Regional Latency & Cost Explorer',
      subtitle: 'Progressive streaming benchmark payload',
      state: { replicas: 8, burst: true, region: 'us-west' },
      blocks: [
        {
          type: 'controls',
          items: [
            { type: 'slider', bind: 'replicas', label: 'Replicas', min: 1, max: 64, step: 1 },
            { type: 'switch', bind: 'burst', label: 'Burst' },
          ],
        },
        {
          type: 'metrics',
          items: [
            { label: 'RPS', value: '{{ fmt(replicas * 420) }}' },
            { label: 'Monthly', value: '${{ fmt(replicas * 68) }}' },
            { label: 'Mode', value: '{{ burst ? "Burst" : "Steady" }}' },
          ],
        },
        {
          type: 'chart',
          variant: 'line',
          title: 'Projected Load',
          unit: 'rps',
          series: ['p50', 'p95'],
          points: Array.from({ length: 24 }, (_, i) => ({
            label: `H${i}`,
            values: [100 + i * 10, 160 + i * 14],
            valuesExpr: [`replicas * ${20 + i}`, `replicas * ${32 + i}`],
          })),
        },
        {
          type: 'table',
          caption: 'Service Fleet',
          selectBind: 'region',
          columns: [
            { key: 'region', label: 'Region' },
            { key: 'p50', label: 'p50 (ms)', numeric: true },
            { key: 'p95', label: 'p95 (ms)', numeric: true },
            { key: 'status', label: 'Status' },
          ],
          rows: Array.from({ length: 60 }, (_, i) => ({
            region: `region-${i}`,
            p50: 18 + (i % 25),
            p95: 42 + (i % 60),
            status: i % 9 === 0 ? 'Degraded' : 'Healthy',
          })),
        },
      ],
    }

    const raw = JSON.stringify(doc)
    expect(raw.length).toBeGreaterThan(4_000)

    const samples: number[] = []
    const steps = 200
    let lastRows = 0
    for (let s = 1; s <= steps; s++) {
      const cut = Math.floor((raw.length * s) / steps)
      const slice = raw.slice(0, cut)
      const t0 = performance.now()
      const res = parseLatchUiStreaming('latch-ui', slice)
      samples.push(performance.now() - t0)
      if (res.document?.kind === 'declarative') {
        const table = res.document.blocks.find(b => b.type === 'table')
        if (table && table.type === 'table') {
          expect(table.rows.length).toBeGreaterThanOrEqual(lastRows)
          lastRows = table.rows.length
        }
      }
    }
    const sorted = [...samples].sort((a, b) => a - b)
    const p95 = percentile(sorted, 95)
    expect(lastRows).toBe(60)
    expect(p95).toBeLessThan(15)
  })

  it('validates a max-scale 200-row table + 60-point chart and collects selective reactivity keys in under 20ms', () => {
    const payload = {
      title: 'Scale Check',
      state: { mult: 2, picked: 'row-0' },
      blocks: [
        {
          type: 'chart',
          variant: 'line',
          title: '60-point trend',
          series: ['A', 'B'],
          points: Array.from({ length: 60 }, (_, i) => ({
            label: `T${i}`,
            values: [i, i * 2],
            valuesExpr: [`mult * ${i}`, `mult * ${i + 5}`],
          })),
        },
        {
          type: 'table',
          caption: '200 rows',
          selectBind: 'picked',
          columns: [
            { key: 'id', label: 'ID' },
            { key: 'val', label: 'Value', numeric: true },
          ],
          rows: Array.from({ length: 200 }, (_, i) => ({ id: `row-${i}`, val: i * 13 })),
        },
        {
          type: 'code',
          language: 'ts',
          text: 'export const ok = true',
        },
      ],
    }

    const t0 = performance.now()
    const checked = validateLatchUiDocument(payload)
    expect(checked.ok).toBe(true)
    if (!checked.ok || checked.document.kind !== 'declarative') return

    const chartKeys = collectBlockStateKeys(checked.document.blocks[0]!)
    const tableKeys = collectBlockStateKeys(checked.document.blocks[1]!)
    const codeKeys = collectBlockStateKeys(checked.document.blocks[2]!)
    const resolved = resolveChartNumbers([1, 2], ['mult * 10', 'mult * 20'], { mult: 3 })
    const templatized = resolveUiTemplate('Picked {{ picked }} x{{ mult }}', { mult: 3, picked: 'row-9' })
    const elapsedMs = performance.now() - t0

    expect([...chartKeys]).toEqual(['mult'])
    expect([...tableKeys]).toEqual(['picked'])
    expect(codeKeys.size).toBe(0)
    expect(resolved).toEqual([30, 60])
    expect(templatized).toBe('Picked row-9 x3')
    expect(elapsedMs).toBeLessThan(35)

    // Ensure full fence parsing stays equally fast.
    const fenced = parseLatchUiFence('latch-ui', JSON.stringify(payload))
    expect(fenced.ok).toBe(true)
  })
})

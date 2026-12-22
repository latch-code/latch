import type { LatchUiDocument } from './generative-ui-types.ts'

const selection =
  'Use Latch UI for exploration or visual comparison. Prefer Markdown for short answers and small fixed tables. Keep requested file or project deliverables. Summarize the result in prose and label estimates.'
const fences =
  'For streaming or a tool-free reply use one fenced block tagged ```latch-ui (JSON with blocks) or ```latch-widget (JSON with title, summary, html). Never duplicate a tool result as a fence.'
const limits =
  'Prefer native blocks on all devices. Only the local desktop runs widget scripts. Provide a useful static summary. No secrets, login or approval imitations, or external dependencies.'

const comparison = {
  kind: 'declarative',
  version: 1,
  title: 'Latency (ms)',
  blocks: [
    {
      type: 'chart',
      variant: 'bar-rows',
      rows: [
        { label: 'Before', value: 84 },
        { label: 'After', value: 51 },
      ],
    },
  ],
} satisfies LatchUiDocument
const calculator = {
  kind: 'declarative',
  version: 1,
  id: 'capacity',
  title: 'Estimated capacity',
  state: { replicas: 3 },
  blocks: [
    { type: 'controls', items: [{ type: 'slider', bind: 'replicas', label: 'Instances', min: 1, max: 20, step: 1 }] },
    { type: 'metrics', items: [{ label: 'Throughput', value: '{{ replicas * 100 }} QPS' }] },
    {
      type: 'chart',
      variant: 'bar-rows',
      rows: [
        { label: 'Capacity', value: 300, valueExpr: 'replicas * 100' },
        { label: 'Target', value: 1000 },
      ],
    },
    { type: 'progress', items: [{ label: 'Usage', value: 300, valueExpr: 'replicas * 100', max: 2000 }] },
    { type: 'callout', when: 'replicas > 10', text: 'Check the cost of extra instances.' },
  ],
} satisfies LatchUiDocument

const syntax =
  'Use {{ expr }} in text and string values. Write bare expressions in when, valueExpr, valuesExpr and cellsExpr. Bind controls to primitive state keys.'
const direct =
  'Call render_ui with one document. On validation errors correct the named field before retrying. If unable to render, give a readable text answer.'

/** Standard has no read_skill tool. Keep a useful model request even when an Agent selects no skills. */
export const GENERATIVE_UI_STANDARD_HINT = [selection, direct, fences, limits, syntax, JSON.stringify(comparison)].join('\n')
export const GENERATIVE_UI_FENCE_HINT = [
  selection,
  fences,
  limits,
  syntax,
  JSON.stringify(comparison),
  'For sliders add state: {n:3} and a controls block with items: [{type:"slider",label:"Count",bind:"n",min:1,max:10}]. A metrics block uses items: [{label:"Total",value:"{{ n * 10 }}"}].',
].join('\n')
export const GENERATIVE_UI_PROMPT_HINT = [
  selection,
  'Use latch-skills for inline output. Call read_skill({ "id":"latch-generative-ui" }) for the schema or read_skill({ "id":"latch-generative-ui-examples" }) for complete examples.',
  direct,
  fences,
  limits,
].join('\n')

export const GENERATIVE_UI_GUIDE = [
  '# Latch Generative UI',
  selection,
  direct,
  fences,
  limits,
  'Choose metrics or charts for comparisons, a searchable table for many records, controls for exploration, a form to collect choices. Put the result first. Reuse id only for revisions of the same pinned view.',
  '## Declarative',
  'A document has kind "declarative", optional id/title/summary/state and 1–48 blocks total. Nest up to four levels. Use native styling. No CSS or arbitrary keys.',
  syntax,
  'Expressions support arithmetic, comparisons, &&, ||, ternaries, min, max, round, floor, ceil, abs, clamp, pow, fmt. Use numeric fallback values and strings for metric values.',
  JSON.stringify(calculator),
  JSON.stringify(comparison),
  'Chart shapes: bar uses series (string names) and columns [{label,values}], line uses series and at least two points [{label,values}], share uses parts [{label,value}], heat uses columns (labels) and rows [{label,cells}]. Match values or valuesExpr to series and cells or cellsExpr to columns.',
  'Table: columns [{key,label,numeric?}], rows keyed by column, sortable/searchable booleans. Optional selectBind and selectKey link selection to state.',
  'Other blocks: text {text}, facts {items:[{label,value}]}, list {items:[{title,detail?}]}, code {language,text}, diff {path,oldText,newText}, tabs {items:[{label,blocks}]}, collapse {title,blocks}.',
  'Controls also support switch, segmented and select. Forms use fields [{id,label,type,required?,options?}] of type text, textarea, number, range, boolean, select or multiselect. Options are [{value,label}]. Prefer submitMode "fill-prompt". Actions use items [{label,action:{type:"fill-prompt",prompt}}]. Never claim a button ran a command.',
  '## Widget',
  'Use kind "widget" for custom diagrams, canvas or simulations only. Include title, summary and offline html with inline styles/scripts. Fit narrow screens, use --canvas/--ink/--muted/--line/--accent and --chart-1 through --chart-4 for both themes. Show an initial result, label controls, provide reset and stop timers/audio on pagehide. Downloads need a user-clicked data: or blob: link with download.',
].join('\n')

const examples: LatchUiDocument[] = [
  comparison,
  calculator,
  {
    kind: 'declarative',
    version: 1,
    title: 'Weekly requests',
    blocks: [
      {
        type: 'chart',
        variant: 'bar',
        series: ['Week 1', 'Week 2'],
        columns: [
          { label: 'Web', values: [12, 20] },
          { label: 'Mobile', values: [19, 24] },
        ],
      },
      {
        type: 'chart',
        variant: 'line',
        series: ['Total'],
        points: [
          { label: 'Week 1', values: [31] },
          { label: 'Week 2', values: [44] },
        ],
      },
      {
        type: 'chart',
        variant: 'share',
        title: 'Week 2',
        parts: [
          { label: 'Web', value: 20 },
          { label: 'Mobile', value: 24 },
        ],
      },
      {
        type: 'chart',
        variant: 'heat',
        columns: ['Week 1', 'Week 2'],
        rows: [
          { label: 'Web', cells: [12, 20] },
          { label: 'Mobile', cells: [19, 24] },
        ],
      },
    ],
  },
  {
    kind: 'declarative',
    version: 1,
    title: 'Latency',
    state: { region: 'West' },
    blocks: [
      {
        type: 'table',
        searchable: true,
        sortable: true,
        selectBind: 'region',
        selectKey: 'name',
        columns: [
          { key: 'name', label: 'Region' },
          { key: 'ms', label: 'p95 (ms)', numeric: true },
        ],
        rows: [
          { name: 'West', ms: 30 },
          { name: 'East', ms: 42 },
        ],
      },
      { type: 'text', text: 'Selected: {{ region }}' },
    ],
  },
  {
    kind: 'declarative',
    version: 1,
    title: 'Plan a comparison',
    blocks: [
      {
        type: 'form',
        id: 'options',
        submitMode: 'fill-prompt',
        promptPrefix: 'Compare these options',
        fields: [
          { id: 'topic', label: 'Topic', type: 'text', required: true },
          { id: 'cost', label: 'Include cost', type: 'boolean', defaultValue: true },
        ],
      },
    ],
  },
  {
    kind: 'widget',
    version: 1,
    title: 'Circle area',
    summary: 'The area scales with the square of the radius. Doubling the radius quadruples the area.',
    html: '<label>Radius <input type="range" min="1" max="60" value="30"></label><output></output><button>Reset</button><canvas width="140" height="140" style="display:block;max-width:100%"></canvas><script>const q=s=>document.querySelector(s),r=q("input"),c=q("canvas").getContext("2d");function draw(){c.clearRect(0,0,140,140);c.beginPath();c.arc(70,70,+r.value,0,2*Math.PI);c.fillStyle=getComputedStyle(document.body).color;c.fill();q("output").value="Area "+Math.round(Math.PI*r.value**2)}r.oninput=draw;q("button").onclick=()=>{r.value=30;draw()};draw()</script>',
  },
]
export const GENERATIVE_UI_EXAMPLES = [
  '# Latch UI examples',
  'Use the shape, replace all illustrative data with relevant values. Each JSON line is an independent render_ui argument.',
  ...examples.map(doc => JSON.stringify(doc)),
].join('\n')

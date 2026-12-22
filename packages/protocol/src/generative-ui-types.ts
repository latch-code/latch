export const GENERATIVE_UI_FENCE_LANGUAGES = ['latch-ui', 'latch-widget'] as const
export type GenerativeUiFenceLanguage = (typeof GENERATIVE_UI_FENCE_LANGUAGES)[number]

export type LatchUiTone = 'neutral' | 'ok' | 'warn' | 'error'
export type LatchUiTrend = 'up' | 'down' | 'neutral'
export type LatchUiStateValue = string | number | boolean
export type LatchUiStateMap = Record<string, LatchUiStateValue>

export interface LatchUiMetricItem {
  label: string
  /** Static text or `{{ expr }}` reactive template referencing `state` keys. */
  value: string
  delta?: string
  trend?: LatchUiTrend
  detail?: string
}

export interface LatchUiFactItem {
  label: string
  value: string
  mono?: boolean
  tone?: LatchUiTone
}

export interface LatchUiTableColumn {
  key: string
  label: string
  align?: 'left' | 'right' | 'center'
  numeric?: boolean
}

export type LatchUiCellValue = string | number | boolean | null

export interface LatchUiTableBlock {
  type: 'table'
  caption?: string
  columns: LatchUiTableColumn[]
  rows: Array<Record<string, LatchUiCellValue>>
  sortable?: boolean
  searchable?: boolean
  /** Optional state key updated when the user clicks a row, enabling cross-block detail/filter binding. */
  selectBind?: string
  /** Column key whose value is written to `selectBind` (defaults to the first column). */
  selectKey?: string
}

export interface LatchUiBarChartBlock {
  type: 'chart'
  variant: 'bar'
  title?: string
  unit?: string
  height?: number
  series: string[]
  columns: Array<{ key?: string; label: string; title?: string; values: number[]; valuesExpr?: string[] }>
}

export interface LatchUiBarRowsChartBlock {
  type: 'chart'
  variant: 'bar-rows'
  title?: string
  unit?: string
  rows: Array<{ label: string; value: number; valueExpr?: string; detail?: string }>
}

export interface LatchUiLineChartBlock {
  type: 'chart'
  variant: 'line'
  title?: string
  unit?: string
  height?: number
  series: string[]
  points: Array<{ label: string; title?: string; values: number[]; valuesExpr?: string[] }>
}

export interface LatchUiShareChartBlock {
  type: 'chart'
  variant: 'share'
  title?: string
  unit?: string
  parts: Array<{ label: string; value: number; valueExpr?: string }>
}

export interface LatchUiHeatChartBlock {
  type: 'chart'
  variant: 'heat'
  title?: string
  unit?: string
  columns: string[]
  rows: Array<{ label: string; cells: number[]; cellsExpr?: string[] }>
}

export type LatchUiChartBlock =
  | LatchUiBarChartBlock
  | LatchUiBarRowsChartBlock
  | LatchUiLineChartBlock
  | LatchUiShareChartBlock
  | LatchUiHeatChartBlock

export interface LatchUiProgressItem {
  label: string
  value: number
  /** Optional reactive expression bound to `state`, overriding `value` when evaluated to a finite number. */
  valueExpr?: string
  max?: number
  detail?: string
  tone?: LatchUiTone
}

export interface LatchUiListItem {
  title: string
  detail?: string
  badge?: string
  tone?: LatchUiTone
}

export type LatchUiControlItem =
  | {
      type: 'slider'
      bind: string
      label: string
      min: number
      max: number
      step?: number
      unit?: string
    }
  | {
      type: 'switch'
      bind: string
      label: string
      description?: string
    }
  | {
      type: 'segmented'
      bind: string
      label: string
      options: LatchUiFormOption[]
    }
  | {
      type: 'select'
      bind: string
      label: string
      options: LatchUiFormOption[]
    }

export interface LatchUiControlsBlock {
  type: 'controls'
  items: LatchUiControlItem[]
}

export type LatchUiAction =
  | { type: 'fill-prompt'; prompt: string }
  | { type: 'send-prompt'; prompt: string }
  | { type: 'copy'; text: string }
  | { type: 'open-file'; path: string }
  | { type: 'open-url'; url: string }

export interface LatchUiActionItem {
  id: string
  label: string
  variant?: 'primary' | 'secondary' | 'ghost'
  action: LatchUiAction
}

export type LatchUiFormFieldType = 'text' | 'textarea' | 'number' | 'select' | 'multiselect' | 'boolean' | 'range'

export interface LatchUiFormOption {
  value: string
  label: string
}

export interface LatchUiFormField {
  id: string
  label: string
  type: LatchUiFormFieldType
  required?: boolean
  placeholder?: string
  description?: string
  defaultValue?: string | number | boolean | string[]
  min?: number
  max?: number
  step?: number
  options?: LatchUiFormOption[]
}

export interface LatchUiFormBlock {
  type: 'form'
  id: string
  title?: string
  submitLabel?: string
  submitMode?: 'fill-prompt' | 'send-prompt'
  promptPrefix?: string
  fields: LatchUiFormField[]
}

export interface LatchUiTabItem {
  id: string
  label: string
  blocks: LatchUiBlock[]
}

export interface LatchUiDiffBlock {
  type: 'diff'
  path?: string
  oldText?: string
  newText: string
}

export type LatchUiBlock =
  | { type: 'text'; text: string; when?: string }
  | { type: 'callout'; tone?: 'neutral' | 'warn' | 'error'; title?: string; text: string; when?: string }
  | { type: 'metrics'; items: LatchUiMetricItem[]; when?: string }
  | { type: 'facts'; items: LatchUiFactItem[]; when?: string }
  | (LatchUiTableBlock & { when?: string })
  | (LatchUiChartBlock & { when?: string })
  | (LatchUiControlsBlock & { when?: string })
  | { type: 'progress'; items: LatchUiProgressItem[]; when?: string }
  | { type: 'list'; items: LatchUiListItem[]; when?: string }
  | { type: 'code'; language?: string; text: string; when?: string }
  | (LatchUiDiffBlock & { when?: string })
  | { type: 'tabs'; items: LatchUiTabItem[]; when?: string }
  | { type: 'collapse'; title: string; defaultOpen?: boolean; blocks: LatchUiBlock[]; when?: string }
  | { type: 'actions'; items: LatchUiActionItem[]; when?: string }
  | (LatchUiFormBlock & { when?: string })

export interface LatchUiDeclarativeDocument {
  version: 1
  kind: 'declarative'
  /** Optional stable logical ID so later turns can update a pinned side-stage view in place. */
  id?: string
  title?: string
  subtitle?: string
  summary?: string
  /** Optional local reactive state for zero-round-trip sliders, switches, segmented controls, and `{{ expr }}` templates. */
  state?: LatchUiStateMap
  blocks: LatchUiBlock[]
}

export interface LatchUiWidgetDocument {
  version: 1
  kind: 'widget'
  /** Optional stable logical ID so later turns can update a pinned side-stage widget in place. */
  id?: string
  title: string
  summary: string
  html: string
  height?: number
}

export type LatchUiDocument = LatchUiDeclarativeDocument | LatchUiWidgetDocument

/** Host-verified metadata linking an MCP tool call to its SEP-1865 `ui://` app resource. */
export interface McpAppMeta {
  serverId: string
  serverName: string
  toolName: string
  resourceUri: string
  /** Absent on legacy cards, which can show saved text but cannot be relaunched. */
  viewId?: string
  specHash?: string
  title?: string
}

export type LatchUiValidationResult = { ok: true; document: LatchUiDocument } | { ok: false; error: string }

export interface LatchUiStreamingResult {
  /** Validated partial declarative document ready for immediate progressive rendering while streaming. */
  document?: LatchUiDeclarativeDocument
  /** Best-effort title when the first block has not completed yet. */
  title?: string
  /** True when the fence is still receiving tokens. */
  partial: true
}

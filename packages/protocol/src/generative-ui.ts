import { containsSecret } from './secrets.ts'

/** Hard bounds shared by the Host, browser, desktop and native clients; well inside NativeJSON limits. */
export const GENERATIVE_UI_LIMITS = {
  maxDeclarativeBytes: 65_536,
  maxWidgetBytes: 262_144,
  maxBlocks: 48,
  maxDepth: 4,
  maxIdChars: 64,
  maxTitleChars: 120,
  maxSubtitleChars: 240,
  maxSummaryChars: 400,
  maxTextChars: 8_000,
  maxCodeChars: 32_000,
  maxPromptChars: 4_000,
  maxCopyChars: 16_000,
  maxPathChars: 512,
  maxUrlChars: 2_048,
  maxMetrics: 8,
  maxFacts: 24,
  maxTableColumns: 12,
  maxTableRows: 200,
  maxChartSeries: 4,
  maxChartPoints: 60,
  maxHeatRows: 24,
  maxHeatColumns: 24,
  maxTabs: 6,
  maxProgressItems: 12,
  maxListItems: 32,
  maxActions: 6,
  maxFormFields: 16,
  maxFormOptions: 24,
  maxStateKeys: 32,
  maxControls: 12,
  maxExprChars: 256,
  maxExprSteps: 128,
  minWidgetHeight: 120,
  maxWidgetHeight: 720,
  maxMcpUriChars: 512,
} as const

export const RENDER_UI_TOOL_NAME = 'render_ui'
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

const TONES = new Set<string>(['neutral', 'ok', 'warn', 'error'])
const CALLOUT_TONES = new Set<string>(['neutral', 'warn', 'error'])
const TRENDS = new Set<string>(['up', 'down', 'neutral'])
const ALIGNS = new Set<string>(['left', 'right', 'center'])
const ACTION_VARIANTS = new Set<string>(['primary', 'secondary', 'ghost'])
const FIELD_TYPES = new Set<string>(['text', 'textarea', 'number', 'select', 'multiselect', 'boolean', 'range'])
const SAFE_ID = /^[A-Za-z0-9_.:-]{1,64}$/u
const STATE_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,47}$/u
const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor', 'toString', 'valueOf'])
const SAFE_HTTPS_URL = /^https:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?(?:\/[^\s<>"{}|\\^`]*)?$/u
const SAFE_MCP_UI_URI =
  /^ui:\/\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}(?:\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]*)?(?:\?[A-Za-z0-9._~!$&'()*+,;=:@%/?-]*)?$/u
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u
const ONE_LINE_CONTROL = /[\u0000-\u001f\u007f\u2028\u2029]/u

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function unknownKey(value: Record<string, unknown>, allowed: readonly string[]): string | undefined {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) return key
  }
  return undefined
}

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function checkString(value: unknown, max: number, label: string, options?: { oneLine?: boolean; nonEmpty?: boolean }): string | undefined {
  if (typeof value !== 'string') return `${label} must be a string.`
  if (value.length > max) return `${label} exceeds ${max} characters.`
  if (options?.nonEmpty && value.trim().length === 0) return `${label} must not be empty.`
  if (options?.oneLine ? ONE_LINE_CONTROL.test(value) : CONTROL_CHARS.test(value)) return `${label} contains control characters.`
  if (containsSecret(value)) return `${label} appears to contain a credential or secret.`
  return undefined
}

function optionalString(
  value: unknown,
  max: number,
  label: string,
  options?: { oneLine?: boolean; nonEmpty?: boolean },
): string | undefined {
  if (value === undefined) return undefined
  return checkString(value, max, label, options)
}

function checkId(value: unknown, label: string): string | undefined {
  if (typeof value !== 'string' || !SAFE_ID.test(value)) return `${label} must be an identifier matching ${SAFE_ID.source}.`
  return undefined
}

function checkStateKey(value: unknown, label: string): string | undefined {
  if (typeof value !== 'string' || !STATE_KEY.test(value) || FORBIDDEN_KEYS.has(value)) {
    return `${label} must be a valid state key.`
  }
  return undefined
}

function checkExpr(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined
  return checkString(value, GENERATIVE_UI_LIMITS.maxExprChars, label, { oneLine: true, nonEmpty: true })
}

function checkSafeUrl(value: unknown, label: string): string | undefined {
  const err = checkString(value, GENERATIVE_UI_LIMITS.maxUrlChars, label, { oneLine: true, nonEmpty: true })
  if (err) return err
  const url = value as string
  if (!SAFE_HTTPS_URL.test(url) || url.includes('@')) return `${label} must be a plain https:// URL without credentials.`
  return undefined
}

function checkSafeRelativePath(value: unknown, label: string): string | undefined {
  const err = checkString(value, GENERATIVE_UI_LIMITS.maxPathChars, label, { oneLine: true, nonEmpty: true })
  if (err) return err
  const path = (value as string).trim()
  if (path.startsWith('/') || path.startsWith('~') || /^[A-Za-z]:/u.test(path) || path.includes('..') || path.includes('\\')) {
    return `${label} must be a relative workspace path without traversal.`
  }
  return undefined
}

function validateOptionsList(value: unknown, path: string): string | undefined {
  if (!Array.isArray(value) || value.length < 1 || value.length > GENERATIVE_UI_LIMITS.maxFormOptions) {
    return `${path} must have 1 to ${GENERATIVE_UI_LIMITS.maxFormOptions} items.`
  }
  const seenValues = new Set<string>()
  for (let i = 0; i < value.length; i++) {
    const raw = value[i]
    if (typeof raw === 'string') {
      const valErr = checkString(raw, 120, `${path}[${i}]`, { oneLine: true, nonEmpty: true })
      if (valErr) return valErr
      if (seenValues.has(raw)) return `${path}[${i}] is duplicated.`
      seenValues.add(raw)
      value[i] = { value: raw, label: raw }
      continue
    }
    if (!isRecord(raw)) return `${path}[${i}] must be an object or string.`
    const optBad = unknownKey(raw, ['value', 'label'])
    if (optBad) return `${path}[${i}] has unknown field "${optBad}".`
    const valErr = checkString(raw.value, 120, `${path}[${i}].value`, { oneLine: true, nonEmpty: true })
    if (valErr) return valErr
    const optLabelErr = checkString(raw.label, 160, `${path}[${i}].label`, { oneLine: true, nonEmpty: true })
    if (optLabelErr) return optLabelErr
    if (seenValues.has(raw.value as string)) return `${path}[${i}].value is duplicated.`
    seenValues.add(raw.value as string)
  }
  return undefined
}

function validateStateMap(value: unknown): { ok: true; state: LatchUiStateMap } | { ok: false; error: string } {
  if (!isRecord(value)) return { ok: false, error: 'state must be an object.' }
  const entries = Object.entries(value)
  if (entries.length > GENERATIVE_UI_LIMITS.maxStateKeys) {
    return { ok: false, error: `state exceeds ${GENERATIVE_UI_LIMITS.maxStateKeys} keys.` }
  }
  const clean: LatchUiStateMap = Object.create(null) as LatchUiStateMap
  for (const [key, item] of entries) {
    const keyErr = checkStateKey(key, `state.${key}`)
    if (keyErr) return { ok: false, error: keyErr }
    if (typeof item === 'boolean') {
      clean[key] = item
    } else if (typeof item === 'number') {
      if (!Number.isFinite(item)) return { ok: false, error: `state.${key} must be a finite number.` }
      clean[key] = item
    } else if (typeof item === 'string') {
      const strErr = checkString(item, 400, `state.${key}`)
      if (strErr) return { ok: false, error: strErr }
      clean[key] = item
    } else {
      return { ok: false, error: `state.${key} must be a string, finite number, or boolean.` }
    }
  }
  return { ok: true, state: { ...clean } }
}

interface ValidationState {
  blocks: number
}

function validateAction(value: unknown, path: string): string | undefined {
  if (!isRecord(value)) return `${path} must be an object.`
  switch (value.type) {
    case 'fill-prompt':
    case 'send-prompt': {
      const bad = unknownKey(value, ['type', 'prompt'])
      if (bad) return `${path} has unknown field "${bad}".`
      return checkString(value.prompt, GENERATIVE_UI_LIMITS.maxPromptChars, `${path}.prompt`, { nonEmpty: true })
    }
    case 'copy': {
      const bad = unknownKey(value, ['type', 'text'])
      if (bad) return `${path} has unknown field "${bad}".`
      return checkString(value.text, GENERATIVE_UI_LIMITS.maxCopyChars, `${path}.text`, { nonEmpty: true })
    }
    case 'open-file': {
      const bad = unknownKey(value, ['type', 'path'])
      if (bad) return `${path} has unknown field "${bad}".`
      return checkSafeRelativePath(value.path, `${path}.path`)
    }
    case 'open-url': {
      const bad = unknownKey(value, ['type', 'url'])
      if (bad) return `${path} has unknown field "${bad}".`
      return checkSafeUrl(value.url, `${path}.url`)
    }
    default:
      return `${path}.type is unsupported.`
  }
}

function validateChart(value: Record<string, unknown>, path: string): string | undefined {
  const titleErr = optionalString(value.title, GENERATIVE_UI_LIMITS.maxTitleChars, `${path}.title`, { oneLine: true })
  if (titleErr) return titleErr
  const unitErr = optionalString(value.unit, 24, `${path}.unit`, { oneLine: true })
  if (unitErr) return unitErr
  if (value.height !== undefined) {
    if (!finiteNumber(value.height) || value.height < 100 || value.height > 400) return `${path}.height must be between 100 and 400.`
  }
  switch (value.variant) {
    case 'bar': {
      const bad = unknownKey(value, ['type', 'variant', 'title', 'unit', 'height', 'series', 'columns', 'when'])
      if (bad) return `${path} has unknown field "${bad}".`
      if (!Array.isArray(value.series) || value.series.length < 1 || value.series.length > GENERATIVE_UI_LIMITS.maxChartSeries) {
        return `${path}.series must have 1 to ${GENERATIVE_UI_LIMITS.maxChartSeries} names.`
      }
      for (const [i, name] of value.series.entries()) {
        const err = checkString(name, 48, `${path}.series[${i}]`, { oneLine: true, nonEmpty: true })
        if (err) return err
      }
      if (!Array.isArray(value.columns) || value.columns.length < 1 || value.columns.length > GENERATIVE_UI_LIMITS.maxChartPoints) {
        return `${path}.columns must have 1 to ${GENERATIVE_UI_LIMITS.maxChartPoints} items.`
      }
      for (const [i, col] of value.columns.entries()) {
        if (!isRecord(col)) return `${path}.columns[${i}] must be an object.`
        const colBad = unknownKey(col, ['key', 'label', 'title', 'values', 'valuesExpr'])
        if (colBad) return `${path}.columns[${i}] has unknown field "${colBad}".`
        if (col.key !== undefined) {
          const err = checkString(col.key, 64, `${path}.columns[${i}].key`, { oneLine: true, nonEmpty: true })
          if (err) return err
        }
        const labelErr = checkString(col.label, 48, `${path}.columns[${i}].label`, { oneLine: true, nonEmpty: true })
        if (labelErr) return labelErr
        const colTitleErr = optionalString(col.title, 80, `${path}.columns[${i}].title`, { oneLine: true })
        if (colTitleErr) return colTitleErr
        if (col.valuesExpr !== undefined) {
          if (!Array.isArray(col.valuesExpr) || col.valuesExpr.length !== value.series.length) {
            return `${path}.columns[${i}].valuesExpr must match series length (${value.series.length}).`
          }
          for (const [j, expr] of col.valuesExpr.entries()) {
            const exprErr = checkExpr(expr, `${path}.columns[${i}].valuesExpr[${j}]`)
            if (exprErr) return exprErr
          }
          if (col.values === undefined) col.values = Array.from({ length: value.series.length }, () => 0)
        }
        if (!Array.isArray(col.values) || col.values.length !== value.series.length) {
          return `${path}.columns[${i}].values must match series length (${value.series.length}).`
        }
        for (const [j, num] of col.values.entries()) {
          if (!finiteNumber(num) || num < 0) return `${path}.columns[${i}].values[${j}] must be a non-negative finite number.`
        }
      }
      return undefined
    }
    case 'bar-rows': {
      const bad = unknownKey(value, ['type', 'variant', 'title', 'unit', 'rows', 'when'])
      if (bad) return `${path} has unknown field "${bad}".`
      if (!Array.isArray(value.rows) || value.rows.length < 1 || value.rows.length > GENERATIVE_UI_LIMITS.maxChartPoints) {
        return `${path}.rows must have 1 to ${GENERATIVE_UI_LIMITS.maxChartPoints} items.`
      }
      for (const [i, row] of value.rows.entries()) {
        if (!isRecord(row)) return `${path}.rows[${i}] must be an object.`
        const rowBad = unknownKey(row, ['label', 'value', 'valueExpr', 'detail'])
        if (rowBad) return `${path}.rows[${i}] has unknown field "${rowBad}".`
        const labelErr = checkString(row.label, 80, `${path}.rows[${i}].label`, { oneLine: true, nonEmpty: true })
        if (labelErr) return labelErr
        const exprErr = checkExpr(row.valueExpr, `${path}.rows[${i}].valueExpr`)
        if (exprErr) return exprErr
        if (row.value === undefined && row.valueExpr !== undefined) row.value = 0
        if (!finiteNumber(row.value) || row.value < 0) return `${path}.rows[${i}].value must be a non-negative finite number.`
        const detailErr = optionalString(row.detail, 120, `${path}.rows[${i}].detail`, { oneLine: true })
        if (detailErr) return detailErr
      }
      return undefined
    }
    case 'line': {
      const bad = unknownKey(value, ['type', 'variant', 'title', 'unit', 'height', 'series', 'points', 'when'])
      if (bad) return `${path} has unknown field "${bad}".`
      if (!Array.isArray(value.series) || value.series.length < 1 || value.series.length > GENERATIVE_UI_LIMITS.maxChartSeries) {
        return `${path}.series must have 1 to ${GENERATIVE_UI_LIMITS.maxChartSeries} names.`
      }
      for (const [i, name] of value.series.entries()) {
        const err = checkString(name, 48, `${path}.series[${i}]`, { oneLine: true, nonEmpty: true })
        if (err) return err
      }
      if (!Array.isArray(value.points) || value.points.length < 2 || value.points.length > GENERATIVE_UI_LIMITS.maxChartPoints) {
        return `${path}.points must have 2 to ${GENERATIVE_UI_LIMITS.maxChartPoints} items.`
      }
      for (const [i, pt] of value.points.entries()) {
        if (!isRecord(pt)) return `${path}.points[${i}] must be an object.`
        const ptBad = unknownKey(pt, ['label', 'title', 'values', 'valuesExpr'])
        if (ptBad) return `${path}.points[${i}] has unknown field "${ptBad}".`
        const labelErr = checkString(pt.label, 48, `${path}.points[${i}].label`, { oneLine: true, nonEmpty: true })
        if (labelErr) return labelErr
        const ptTitleErr = optionalString(pt.title, 80, `${path}.points[${i}].title`, { oneLine: true })
        if (ptTitleErr) return ptTitleErr
        if (pt.valuesExpr !== undefined) {
          if (!Array.isArray(pt.valuesExpr) || pt.valuesExpr.length !== value.series.length) {
            return `${path}.points[${i}].valuesExpr must match series length (${value.series.length}).`
          }
          for (const [j, expr] of pt.valuesExpr.entries()) {
            const exprErr = checkExpr(expr, `${path}.points[${i}].valuesExpr[${j}]`)
            if (exprErr) return exprErr
          }
          if (pt.values === undefined) pt.values = Array.from({ length: value.series.length }, () => 0)
        }
        if (!Array.isArray(pt.values) || pt.values.length !== value.series.length) {
          return `${path}.points[${i}].values must match series length (${value.series.length}).`
        }
        for (const [j, num] of pt.values.entries()) {
          if (!finiteNumber(num)) return `${path}.points[${i}].values[${j}] must be a finite number.`
        }
      }
      return undefined
    }
    case 'share': {
      const bad = unknownKey(value, ['type', 'variant', 'title', 'unit', 'parts', 'when'])
      if (bad) return `${path} has unknown field "${bad}".`
      if (!Array.isArray(value.parts) || value.parts.length < 1 || value.parts.length > 8) {
        return `${path}.parts must have 1 to 8 items.`
      }
      for (const [i, part] of value.parts.entries()) {
        if (!isRecord(part)) return `${path}.parts[${i}] must be an object.`
        const partBad = unknownKey(part, ['label', 'value', 'valueExpr'])
        if (partBad) return `${path}.parts[${i}] has unknown field "${partBad}".`
        const labelErr = checkString(part.label, 64, `${path}.parts[${i}].label`, { oneLine: true, nonEmpty: true })
        if (labelErr) return labelErr
        const exprErr = checkExpr(part.valueExpr, `${path}.parts[${i}].valueExpr`)
        if (exprErr) return exprErr
        if (part.value === undefined && part.valueExpr !== undefined) part.value = 0
        if (!finiteNumber(part.value) || part.value < 0) return `${path}.parts[${i}].value must be a non-negative finite number.`
      }
      return undefined
    }
    case 'heat': {
      const bad = unknownKey(value, ['type', 'variant', 'title', 'unit', 'columns', 'rows', 'when'])
      if (bad) return `${path} has unknown field "${bad}".`
      if (!Array.isArray(value.columns) || value.columns.length < 1 || value.columns.length > GENERATIVE_UI_LIMITS.maxHeatColumns) {
        return `${path}.columns must have 1 to ${GENERATIVE_UI_LIMITS.maxHeatColumns} labels.`
      }
      for (const [i, col] of value.columns.entries()) {
        const err = checkString(col, 32, `${path}.columns[${i}]`, { oneLine: true, nonEmpty: true })
        if (err) return err
      }
      if (!Array.isArray(value.rows) || value.rows.length < 1 || value.rows.length > GENERATIVE_UI_LIMITS.maxHeatRows) {
        return `${path}.rows must have 1 to ${GENERATIVE_UI_LIMITS.maxHeatRows} items.`
      }
      for (const [i, row] of value.rows.entries()) {
        if (!isRecord(row)) return `${path}.rows[${i}] must be an object.`
        const rowBad = unknownKey(row, ['label', 'cells', 'cellsExpr'])
        if (rowBad) return `${path}.rows[${i}] has unknown field "${rowBad}".`
        const labelErr = checkString(row.label, 48, `${path}.rows[${i}].label`, { oneLine: true, nonEmpty: true })
        if (labelErr) return labelErr
        if (row.cellsExpr !== undefined) {
          if (!Array.isArray(row.cellsExpr) || row.cellsExpr.length !== value.columns.length) {
            return `${path}.rows[${i}].cellsExpr must match columns length (${value.columns.length}).`
          }
          for (const [j, expr] of row.cellsExpr.entries()) {
            const exprErr = checkExpr(expr, `${path}.rows[${i}].cellsExpr[${j}]`)
            if (exprErr) return exprErr
          }
          if (row.cells === undefined) row.cells = Array.from({ length: value.columns.length }, () => 0)
        }
        if (!Array.isArray(row.cells) || row.cells.length !== value.columns.length) {
          return `${path}.rows[${i}].cells must match columns length (${value.columns.length}).`
        }
        for (const [j, num] of row.cells.entries()) {
          if (!finiteNumber(num) || num < 0) return `${path}.rows[${i}].cells[${j}] must be a non-negative finite number.`
        }
      }
      return undefined
    }
    default:
      return `${path}.variant must be bar, bar-rows, line, share, or heat.`
  }
}

function validateControl(value: unknown, path: string): string | undefined {
  if (!isRecord(value)) return `${path} must be an object.`
  const bindErr = checkStateKey(value.bind, `${path}.bind`)
  if (bindErr) return bindErr
  const labelErr = checkString(value.label, 80, `${path}.label`, { oneLine: true, nonEmpty: true })
  if (labelErr) return labelErr
  switch (value.type) {
    case 'slider': {
      const bad = unknownKey(value, ['type', 'bind', 'label', 'min', 'max', 'step', 'unit'])
      if (bad) return `${path} has unknown field "${bad}".`
      if (!finiteNumber(value.min) || !finiteNumber(value.max) || value.min >= value.max) {
        return `${path}.min and max must be finite numbers with min < max.`
      }
      if (value.step !== undefined && (!finiteNumber(value.step) || value.step <= 0)) {
        return `${path}.step must be a positive number.`
      }
      return optionalString(value.unit, 24, `${path}.unit`, { oneLine: true })
    }
    case 'switch': {
      const bad = unknownKey(value, ['type', 'bind', 'label', 'description'])
      if (bad) return `${path} has unknown field "${bad}".`
      return optionalString(value.description, 160, `${path}.description`, { oneLine: true })
    }
    case 'segmented':
    case 'select': {
      const bad = unknownKey(value, ['type', 'bind', 'label', 'options'])
      if (bad) return `${path} has unknown field "${bad}".`
      return validateOptionsList(value.options, `${path}.options`)
    }
    default:
      return `${path}.type must be slider, switch, segmented, or select.`
  }
}

function validateFormField(value: unknown, path: string): string | undefined {
  if (!isRecord(value)) return `${path} must be an object.`
  const bad = unknownKey(value, [
    'id',
    'label',
    'type',
    'required',
    'placeholder',
    'description',
    'defaultValue',
    'min',
    'max',
    'step',
    'options',
  ])
  if (bad) return `${path} has unknown field "${bad}".`
  const idErr = checkId(value.id, `${path}.id`)
  if (idErr) return idErr
  const labelErr = checkString(value.label, 120, `${path}.label`, { oneLine: true, nonEmpty: true })
  if (labelErr) return labelErr
  if (typeof value.type !== 'string' || !FIELD_TYPES.has(value.type)) return `${path}.type is unsupported.`
  if (value.required !== undefined && typeof value.required !== 'boolean') return `${path}.required must be boolean.`
  const placeholderErr = optionalString(value.placeholder, 160, `${path}.placeholder`, { oneLine: true })
  if (placeholderErr) return placeholderErr
  const descErr = optionalString(value.description, 240, `${path}.description`)
  if (descErr) return descErr
  if (value.min !== undefined && !finiteNumber(value.min)) return `${path}.min must be a finite number.`
  if (value.max !== undefined && !finiteNumber(value.max)) return `${path}.max must be a finite number.`
  if (value.step !== undefined && (!finiteNumber(value.step) || value.step <= 0)) return `${path}.step must be a positive number.`
  if (value.min !== undefined && value.max !== undefined && value.min > value.max) return `${path}.min must not exceed max.`

  if (value.type === 'select' || value.type === 'multiselect') {
    const optErr = validateOptionsList(value.options, `${path}.options`)
    if (optErr) return optErr
  } else if (value.options !== undefined) {
    return `${path}.options is only allowed for select or multiselect fields.`
  }

  if (value.defaultValue !== undefined) {
    switch (value.type) {
      case 'text':
      case 'textarea':
      case 'select': {
        const err = checkString(value.defaultValue, 1_000, `${path}.defaultValue`)
        if (err) return err
        break
      }
      case 'number':
      case 'range':
        if (!finiteNumber(value.defaultValue)) return `${path}.defaultValue must be a finite number.`
        break
      case 'boolean':
        if (typeof value.defaultValue !== 'boolean') return `${path}.defaultValue must be boolean.`
        break
      case 'multiselect':
        if (!Array.isArray(value.defaultValue) || value.defaultValue.length > GENERATIVE_UI_LIMITS.maxFormOptions) {
          return `${path}.defaultValue must be an array of strings.`
        }
        for (const [i, item] of value.defaultValue.entries()) {
          const err = checkString(item, 120, `${path}.defaultValue[${i}]`, { oneLine: true, nonEmpty: true })
          if (err) return err
        }
        break
    }
  }
  return undefined
}

function validateBlocks(blocks: unknown, path: string, depth: number, state: ValidationState): string | undefined {
  if (depth > GENERATIVE_UI_LIMITS.maxDepth) return `${path} exceeds maximum nesting depth (${GENERATIVE_UI_LIMITS.maxDepth}).`
  if (!Array.isArray(blocks) || blocks.length < 1) return `${path} must be a non-empty array.`
  for (const [index, block] of blocks.entries()) {
    const err = validateBlock(block, `${path}[${index}]`, depth, state)
    if (err) return err
  }
  return undefined
}

function validateBlock(value: unknown, path: string, depth: number, state: ValidationState): string | undefined {
  if (++state.blocks > GENERATIVE_UI_LIMITS.maxBlocks) return `Document exceeds maximum block count (${GENERATIVE_UI_LIMITS.maxBlocks}).`
  if (!isRecord(value)) return `${path} must be an object.`
  const whenErr = checkExpr(value.when, `${path}.when`)
  if (whenErr) return whenErr
  switch (value.type) {
    case 'text': {
      const bad = unknownKey(value, ['type', 'text', 'when'])
      if (bad) return `${path} has unknown field "${bad}".`
      return checkString(value.text, GENERATIVE_UI_LIMITS.maxTextChars, `${path}.text`, { nonEmpty: true })
    }
    case 'callout': {
      const bad = unknownKey(value, ['type', 'tone', 'title', 'text', 'when'])
      if (bad) return `${path} has unknown field "${bad}".`
      if (value.tone !== undefined && (typeof value.tone !== 'string' || !CALLOUT_TONES.has(value.tone))) {
        return `${path}.tone must be neutral, warn, or error.`
      }
      const titleErr = optionalString(value.title, GENERATIVE_UI_LIMITS.maxTitleChars, `${path}.title`, { oneLine: true })
      if (titleErr) return titleErr
      return checkString(value.text, GENERATIVE_UI_LIMITS.maxTextChars, `${path}.text`, { nonEmpty: true })
    }
    case 'metrics': {
      const bad = unknownKey(value, ['type', 'items', 'when'])
      if (bad) return `${path} has unknown field "${bad}".`
      if (!Array.isArray(value.items) || value.items.length < 1 || value.items.length > GENERATIVE_UI_LIMITS.maxMetrics) {
        return `${path}.items must have 1 to ${GENERATIVE_UI_LIMITS.maxMetrics} items.`
      }
      for (const [i, item] of value.items.entries()) {
        if (!isRecord(item)) return `${path}.items[${i}] must be an object.`
        const itemBad = unknownKey(item, ['label', 'value', 'delta', 'trend', 'detail'])
        if (itemBad) return `${path}.items[${i}] has unknown field "${itemBad}".`
        const labelErr = checkString(item.label, 80, `${path}.items[${i}].label`, { oneLine: true, nonEmpty: true })
        if (labelErr) return labelErr
        const valErr = checkString(item.value, 200, `${path}.items[${i}].value`, { oneLine: true, nonEmpty: true })
        if (valErr) return valErr
        const deltaErr = optionalString(item.delta, 120, `${path}.items[${i}].delta`, { oneLine: true })
        if (deltaErr) return deltaErr
        if (item.trend !== undefined && (typeof item.trend !== 'string' || !TRENDS.has(item.trend))) {
          return `${path}.items[${i}].trend must be up, down, or neutral.`
        }
        const detailErr = optionalString(item.detail, 200, `${path}.items[${i}].detail`, { oneLine: true })
        if (detailErr) return detailErr
      }
      return undefined
    }
    case 'facts': {
      const bad = unknownKey(value, ['type', 'items', 'when'])
      if (bad) return `${path} has unknown field "${bad}".`
      if (!Array.isArray(value.items) || value.items.length < 1 || value.items.length > GENERATIVE_UI_LIMITS.maxFacts) {
        return `${path}.items must have 1 to ${GENERATIVE_UI_LIMITS.maxFacts} items.`
      }
      for (const [i, item] of value.items.entries()) {
        if (!isRecord(item)) return `${path}.items[${i}] must be an object.`
        const itemBad = unknownKey(item, ['label', 'value', 'mono', 'tone'])
        if (itemBad) return `${path}.items[${i}] has unknown field "${itemBad}".`
        const labelErr = checkString(item.label, 100, `${path}.items[${i}].label`, { oneLine: true, nonEmpty: true })
        if (labelErr) return labelErr
        const valErr = checkString(item.value, 2_000, `${path}.items[${i}].value`, { nonEmpty: true })
        if (valErr) return valErr
        if (item.mono !== undefined && typeof item.mono !== 'boolean') return `${path}.items[${i}].mono must be boolean.`
        if (item.tone !== undefined && (typeof item.tone !== 'string' || !TONES.has(item.tone))) {
          return `${path}.items[${i}].tone must be neutral, ok, warn, or error.`
        }
      }
      return undefined
    }
    case 'table': {
      const bad = unknownKey(value, ['type', 'caption', 'columns', 'rows', 'sortable', 'searchable', 'selectBind', 'selectKey', 'when'])
      if (bad) return `${path} has unknown field "${bad}".`
      const capErr = optionalString(value.caption, GENERATIVE_UI_LIMITS.maxTitleChars, `${path}.caption`, { oneLine: true })
      if (capErr) return capErr
      if (value.sortable !== undefined && typeof value.sortable !== 'boolean') return `${path}.sortable must be boolean.`
      if (value.searchable !== undefined && typeof value.searchable !== 'boolean') return `${path}.searchable must be boolean.`
      if (value.selectBind !== undefined) {
        const bindErr = checkStateKey(value.selectBind, `${path}.selectBind`)
        if (bindErr) return bindErr
      }
      if (!Array.isArray(value.columns) || value.columns.length < 1 || value.columns.length > GENERATIVE_UI_LIMITS.maxTableColumns) {
        return `${path}.columns must have 1 to ${GENERATIVE_UI_LIMITS.maxTableColumns} columns.`
      }
      const colKeys = new Set<string>()
      for (const [i, col] of value.columns.entries()) {
        if (!isRecord(col)) return `${path}.columns[${i}] must be an object.`
        const colBad = unknownKey(col, ['key', 'label', 'align', 'numeric'])
        if (colBad) return `${path}.columns[${i}] has unknown field "${colBad}".`
        const keyErr = checkId(col.key, `${path}.columns[${i}].key`)
        if (keyErr) return keyErr
        const labelErr = checkString(col.label, 80, `${path}.columns[${i}].label`, { oneLine: true, nonEmpty: true })
        if (labelErr) return labelErr
        if (col.align !== undefined && (typeof col.align !== 'string' || !ALIGNS.has(col.align))) {
          return `${path}.columns[${i}].align must be left, right, or center.`
        }
        if (col.numeric !== undefined && typeof col.numeric !== 'boolean') return `${path}.columns[${i}].numeric must be boolean.`
        if (colKeys.has(col.key as string)) return `${path}.columns[${i}].key is duplicated.`
        colKeys.add(col.key as string)
      }
      if (value.selectKey !== undefined && (typeof value.selectKey !== 'string' || !colKeys.has(value.selectKey))) {
        return `${path}.selectKey must match a declared column key.`
      }
      if (!Array.isArray(value.rows) || value.rows.length > GENERATIVE_UI_LIMITS.maxTableRows) {
        return `${path}.rows must be an array of at most ${GENERATIVE_UI_LIMITS.maxTableRows} rows.`
      }
      const allowedKeys = [...colKeys]
      for (const [i, row] of value.rows.entries()) {
        if (!isRecord(row)) return `${path}.rows[${i}] must be an object.`
        const rowBad = unknownKey(row, allowedKeys)
        if (rowBad) return `${path}.rows[${i}] has unknown column "${rowBad}".`
        for (const [k, cell] of Object.entries(row)) {
          if (cell === null || typeof cell === 'boolean') continue
          if (typeof cell === 'number') {
            if (!Number.isFinite(cell)) return `${path}.rows[${i}].${k} must be finite.`
            continue
          }
          const cellErr = checkString(cell, 1_000, `${path}.rows[${i}].${k}`)
          if (cellErr) return cellErr
        }
      }
      return undefined
    }
    case 'chart':
      return validateChart(value, path)
    case 'controls': {
      const bad = unknownKey(value, ['type', 'items', 'when'])
      if (bad) return `${path} has unknown field "${bad}".`
      if (!Array.isArray(value.items) || value.items.length < 1 || value.items.length > GENERATIVE_UI_LIMITS.maxControls) {
        return `${path}.items must have 1 to ${GENERATIVE_UI_LIMITS.maxControls} controls.`
      }
      for (const [i, item] of value.items.entries()) {
        const err = validateControl(item, `${path}.items[${i}]`)
        if (err) return err
      }
      return undefined
    }
    case 'progress': {
      const bad = unknownKey(value, ['type', 'items', 'when'])
      if (bad) return `${path} has unknown field "${bad}".`
      if (!Array.isArray(value.items) || value.items.length < 1 || value.items.length > GENERATIVE_UI_LIMITS.maxProgressItems) {
        return `${path}.items must have 1 to ${GENERATIVE_UI_LIMITS.maxProgressItems} items.`
      }
      for (const [i, item] of value.items.entries()) {
        if (!isRecord(item)) return `${path}.items[${i}] must be an object.`
        const itemBad = unknownKey(item, ['label', 'value', 'valueExpr', 'max', 'detail', 'tone'])
        if (itemBad) return `${path}.items[${i}] has unknown field "${itemBad}".`
        const labelErr = checkString(item.label, 100, `${path}.items[${i}].label`, { oneLine: true, nonEmpty: true })
        if (labelErr) return labelErr
        if (!finiteNumber(item.value) || item.value < 0) return `${path}.items[${i}].value must be a non-negative finite number.`
        const exprErr = checkExpr(item.valueExpr, `${path}.items[${i}].valueExpr`)
        if (exprErr) return exprErr
        if (item.max !== undefined && (!finiteNumber(item.max) || item.max <= 0)) {
          return `${path}.items[${i}].max must be a positive finite number.`
        }
        const detailErr = optionalString(item.detail, 200, `${path}.items[${i}].detail`, { oneLine: true })
        if (detailErr) return detailErr
        if (item.tone !== undefined && (typeof item.tone !== 'string' || !TONES.has(item.tone))) {
          return `${path}.items[${i}].tone must be neutral, ok, warn, or error.`
        }
      }
      return undefined
    }
    case 'list': {
      const bad = unknownKey(value, ['type', 'items', 'when'])
      if (bad) return `${path} has unknown field "${bad}".`
      if (!Array.isArray(value.items) || value.items.length < 1 || value.items.length > GENERATIVE_UI_LIMITS.maxListItems) {
        return `${path}.items must have 1 to ${GENERATIVE_UI_LIMITS.maxListItems} items.`
      }
      for (const [i, item] of value.items.entries()) {
        if (!isRecord(item)) return `${path}.items[${i}] must be an object.`
        const itemBad = unknownKey(item, ['title', 'detail', 'badge', 'tone'])
        if (itemBad) return `${path}.items[${i}] has unknown field "${itemBad}".`
        const titleErr = checkString(item.title, 200, `${path}.items[${i}].title`, { oneLine: true, nonEmpty: true })
        if (titleErr) return titleErr
        const detailErr = optionalString(item.detail, 1_000, `${path}.items[${i}].detail`)
        if (detailErr) return detailErr
        const badgeErr = optionalString(item.badge, 40, `${path}.items[${i}].badge`, { oneLine: true })
        if (badgeErr) return badgeErr
        if (item.tone !== undefined && (typeof item.tone !== 'string' || !TONES.has(item.tone))) {
          return `${path}.items[${i}].tone must be neutral, ok, warn, or error.`
        }
      }
      return undefined
    }
    case 'code': {
      const bad = unknownKey(value, ['type', 'language', 'text', 'when'])
      if (bad) return `${path} has unknown field "${bad}".`
      const langErr = optionalString(value.language, 40, `${path}.language`, { oneLine: true })
      if (langErr) return langErr
      return checkString(value.text, GENERATIVE_UI_LIMITS.maxCodeChars, `${path}.text`)
    }
    case 'diff': {
      const bad = unknownKey(value, ['type', 'path', 'oldText', 'newText', 'when'])
      if (bad) return `${path} has unknown field "${bad}".`
      if (value.path !== undefined) {
        const pathErr = checkSafeRelativePath(value.path, `${path}.path`)
        if (pathErr) return pathErr
      }
      if (value.oldText !== undefined) {
        const oldErr = checkString(value.oldText, GENERATIVE_UI_LIMITS.maxCodeChars, `${path}.oldText`)
        if (oldErr) return oldErr
      }
      return checkString(value.newText, GENERATIVE_UI_LIMITS.maxCodeChars, `${path}.newText`)
    }
    case 'tabs': {
      const bad = unknownKey(value, ['type', 'items', 'when'])
      if (bad) return `${path} has unknown field "${bad}".`
      if (!Array.isArray(value.items) || value.items.length < 2 || value.items.length > GENERATIVE_UI_LIMITS.maxTabs) {
        return `${path}.items must have 2 to ${GENERATIVE_UI_LIMITS.maxTabs} tabs.`
      }
      const seenIds = new Set<string>()
      for (const [i, tab] of value.items.entries()) {
        if (!isRecord(tab)) return `${path}.items[${i}] must be an object.`
        const tabBad = unknownKey(tab, ['id', 'label', 'blocks'])
        if (tabBad) return `${path}.items[${i}] has unknown field "${tabBad}".`
        const resolvedId = tab.id === undefined ? `tab_${i}` : tab.id
        const idErr = checkId(resolvedId, `${path}.items[${i}].id`)
        if (idErr) return idErr
        if (seenIds.has(resolvedId as string)) return `${path}.items[${i}].id is duplicated.`
        seenIds.add(resolvedId as string)
        tab.id = resolvedId
        const labelErr = checkString(tab.label, 48, `${path}.items[${i}].label`, { oneLine: true, nonEmpty: true })
        if (labelErr) return labelErr
        const blocksErr = validateBlocks(tab.blocks, `${path}.items[${i}].blocks`, depth + 1, state)
        if (blocksErr) return blocksErr
      }
      return undefined
    }
    case 'collapse': {
      const bad = unknownKey(value, ['type', 'title', 'defaultOpen', 'blocks', 'when'])
      if (bad) return `${path} has unknown field "${bad}".`
      const titleErr = checkString(value.title, GENERATIVE_UI_LIMITS.maxTitleChars, `${path}.title`, { oneLine: true, nonEmpty: true })
      if (titleErr) return titleErr
      if (value.defaultOpen !== undefined && typeof value.defaultOpen !== 'boolean') return `${path}.defaultOpen must be boolean.`
      return validateBlocks(value.blocks, `${path}.blocks`, depth + 1, state)
    }
    case 'actions': {
      const bad = unknownKey(value, ['type', 'items', 'when'])
      if (bad) return `${path} has unknown field "${bad}".`
      if (!Array.isArray(value.items) || value.items.length < 1 || value.items.length > GENERATIVE_UI_LIMITS.maxActions) {
        return `${path}.items must have 1 to ${GENERATIVE_UI_LIMITS.maxActions} actions.`
      }
      const seenIds = new Set<string>()
      let primaryCount = 0
      for (const [i, item] of value.items.entries()) {
        if (!isRecord(item)) return `${path}.items[${i}] must be an object.`
        const itemBad = unknownKey(item, ['id', 'label', 'variant', 'action'])
        if (itemBad) return `${path}.items[${i}] has unknown field "${itemBad}".`
        const resolvedId = item.id === undefined ? `act_${i}` : item.id
        const idErr = checkId(resolvedId, `${path}.items[${i}].id`)
        if (idErr) return idErr
        if (seenIds.has(resolvedId as string)) return `${path}.items[${i}].id is duplicated.`
        seenIds.add(resolvedId as string)
        item.id = resolvedId
        const labelErr = checkString(item.label, 64, `${path}.items[${i}].label`, { oneLine: true, nonEmpty: true })
        if (labelErr) return labelErr
        if (item.variant !== undefined) {
          if (typeof item.variant !== 'string' || !ACTION_VARIANTS.has(item.variant)) {
            return `${path}.items[${i}].variant must be primary, secondary, or ghost.`
          }
          if (item.variant === 'primary' && ++primaryCount > 1) return `${path} allows at most one primary action.`
        }
        const actErr = validateAction(item.action, `${path}.items[${i}].action`)
        if (actErr) return actErr
      }
      return undefined
    }
    case 'form': {
      const bad = unknownKey(value, ['type', 'id', 'title', 'submitLabel', 'submitMode', 'promptPrefix', 'fields', 'when'])
      if (bad) return `${path} has unknown field "${bad}".`
      const resolvedId = value.id === undefined ? 'form_0' : value.id
      const idErr = checkId(resolvedId, `${path}.id`)
      if (idErr) return idErr
      value.id = resolvedId
      const titleErr = optionalString(value.title, GENERATIVE_UI_LIMITS.maxTitleChars, `${path}.title`, { oneLine: true })
      if (titleErr) return titleErr
      const submitErr = optionalString(value.submitLabel, 48, `${path}.submitLabel`, { oneLine: true, nonEmpty: true })
      if (submitErr) return submitErr
      if (value.submitMode !== undefined && value.submitMode !== 'fill-prompt' && value.submitMode !== 'send-prompt') {
        return `${path}.submitMode must be fill-prompt or send-prompt.`
      }
      const prefixErr = optionalString(value.promptPrefix, 400, `${path}.promptPrefix`)
      if (prefixErr) return prefixErr
      if (!Array.isArray(value.fields) || value.fields.length < 1 || value.fields.length > GENERATIVE_UI_LIMITS.maxFormFields) {
        return `${path}.fields must have 1 to ${GENERATIVE_UI_LIMITS.maxFormFields} fields.`
      }
      const seenFieldIds = new Set<string>()
      for (const [i, field] of value.fields.entries()) {
        const fieldErr = validateFormField(field, `${path}.fields[${i}]`)
        if (fieldErr) return fieldErr
        const fieldId = (field as Record<string, unknown>).id as string
        if (seenFieldIds.has(fieldId)) return `${path}.fields[${i}].id is duplicated.`
        seenFieldIds.add(fieldId)
      }
      return undefined
    }
    default:
      return `${path}.type is unsupported.`
  }
}

/**
 * Validates and normalizes an untrusted Generative UI payload (declarative component tree or sandboxed widget).
 * Rejects unknown fields, excessive size/depth, unsafe URLs/paths, and credential-shaped strings.
 */
export function validateLatchUiDocument(value: unknown): LatchUiValidationResult {
  if (!isRecord(value)) return { ok: false, error: 'Document must be a JSON object.' }
  const version = value.version === undefined ? 1 : value.version
  if (version !== 1) return { ok: false, error: 'version must be 1.' }

  const inferredKind =
    value.kind !== undefined
      ? value.kind
      : typeof value.html === 'string'
        ? 'widget'
        : Array.isArray(value.blocks)
          ? 'declarative'
          : undefined

  if (inferredKind === 'widget') {
    const bad = unknownKey(value, ['version', 'kind', 'id', 'title', 'summary', 'html', 'height'])
    if (bad) return { ok: false, error: `Widget document has unknown field "${bad}".` }
    if (value.id !== undefined) {
      const idErr = checkId(value.id, 'id')
      if (idErr) return { ok: false, error: idErr }
    }
    const titleErr = checkString(value.title, GENERATIVE_UI_LIMITS.maxTitleChars, 'title', { oneLine: true, nonEmpty: true })
    if (titleErr) return { ok: false, error: titleErr }
    const summaryErr = checkString(value.summary, GENERATIVE_UI_LIMITS.maxSummaryChars, 'summary', { nonEmpty: true })
    if (summaryErr) return { ok: false, error: summaryErr }
    if (typeof value.html !== 'string' || value.html.trim().length === 0) return { ok: false, error: 'html must be a non-empty string.' }
    if (value.html.length > GENERATIVE_UI_LIMITS.maxWidgetBytes) {
      return { ok: false, error: `html exceeds ${GENERATIVE_UI_LIMITS.maxWidgetBytes} characters.` }
    }
    if (containsSecret(value.html)) return { ok: false, error: 'html appears to contain a credential or secret.' }
    if (value.height !== undefined) {
      if (
        !finiteNumber(value.height)
        || value.height < GENERATIVE_UI_LIMITS.minWidgetHeight
        || value.height > GENERATIVE_UI_LIMITS.maxWidgetHeight
      ) {
        return {
          ok: false,
          error: `height must be between ${GENERATIVE_UI_LIMITS.minWidgetHeight} and ${GENERATIVE_UI_LIMITS.maxWidgetHeight}.`,
        }
      }
    }
    const doc: LatchUiWidgetDocument = {
      version: 1,
      kind: 'widget',
      ...(typeof value.id === 'string' ? { id: value.id } : {}),
      title: (value.title as string).trim(),
      summary: (value.summary as string).trim(),
      html: value.html,
      ...(value.height !== undefined ? { height: Math.round(value.height) } : {}),
    }
    return { ok: true, document: doc }
  }

  if (inferredKind === 'declarative') {
    const bad = unknownKey(value, ['version', 'kind', 'id', 'title', 'subtitle', 'summary', 'state', 'blocks'])
    if (bad) return { ok: false, error: `Declarative document has unknown field "${bad}".` }
    if (value.id !== undefined) {
      const idErr = checkId(value.id, 'id')
      if (idErr) return { ok: false, error: idErr }
    }
    const titleErr = optionalString(value.title, GENERATIVE_UI_LIMITS.maxTitleChars, 'title', { oneLine: true })
    if (titleErr) return { ok: false, error: titleErr }
    const subErr = optionalString(value.subtitle, GENERATIVE_UI_LIMITS.maxSubtitleChars, 'subtitle', { oneLine: true })
    if (subErr) return { ok: false, error: subErr }
    const sumErr = optionalString(value.summary, GENERATIVE_UI_LIMITS.maxSummaryChars, 'summary')
    if (sumErr) return { ok: false, error: sumErr }
    let initialState: LatchUiStateMap | undefined
    if (value.state !== undefined) {
      const checked = validateStateMap(value.state)
      if (!checked.ok) return checked
      initialState = checked.state
    }
    let clonedBlocks: unknown
    try {
      clonedBlocks = JSON.parse(JSON.stringify(value.blocks))
    } catch {
      return { ok: false, error: 'blocks could not be serialized as JSON.' }
    }
    const state: ValidationState = { blocks: 0 }
    const blocksErr = validateBlocks(clonedBlocks, 'blocks', 1, state)
    if (blocksErr) return { ok: false, error: blocksErr }
    const doc: LatchUiDeclarativeDocument = {
      version: 1,
      kind: 'declarative',
      ...(typeof value.id === 'string' ? { id: value.id } : {}),
      ...(typeof value.title === 'string' && value.title.trim() ? { title: value.title.trim() } : {}),
      ...(typeof value.subtitle === 'string' && value.subtitle.trim() ? { subtitle: value.subtitle.trim() } : {}),
      ...(typeof value.summary === 'string' && value.summary.trim() ? { summary: value.summary.trim() } : {}),
      ...(initialState ? { state: initialState } : {}),
      blocks: clonedBlocks as LatchUiBlock[],
    }
    const serialized = JSON.stringify(doc)
    if (serialized.length > GENERATIVE_UI_LIMITS.maxDeclarativeBytes) {
      return { ok: false, error: `Declarative document exceeds ${GENERATIVE_UI_LIMITS.maxDeclarativeBytes} characters.` }
    }
    return { ok: true, document: doc }
  }

  return { ok: false, error: 'kind must be "declarative" or "widget".' }
}

export function isLatchUiDocument(value: unknown): value is LatchUiDocument {
  return validateLatchUiDocument(value).ok
}

export function isGenerativeUiFenceLanguage(language: string | undefined): language is GenerativeUiFenceLanguage {
  if (!language) return false
  const lower = language.toLowerCase()
  return lower === 'latch-ui' || lower === 'latch-widget'
}

const HTML_TITLE = /<title[^>]*>([^<]{1,120})<\/title>/iu

/**
 * Parses a fenced Markdown block (`latch-ui` or `latch-widget`). `latch-widget` accepts either a JSON envelope
 * (`{ title, summary, html, height? }`) or a standalone HTML document, so every Harness (including ones without MCP)
 * can emit interactive widgets cleanly.
 */
export function parseLatchUiFence(language: string, source: string): LatchUiValidationResult {
  const lower = language.toLowerCase()
  const trimmed = source.trim()
  if (!trimmed) return { ok: false, error: 'Empty UI block.' }
  if (lower === 'latch-widget' && !trimmed.startsWith('{')) {
    if (!trimmed.startsWith('<')) return { ok: false, error: 'latch-widget must contain a JSON object or HTML markup.' }
    const titleMatch = HTML_TITLE.exec(trimmed)
    const rawTitle = titleMatch?.[1]?.replace(/\s+/gu, ' ').trim()
    const title = rawTitle && rawTitle.length > 0 && !ONE_LINE_CONTROL.test(rawTitle) ? rawTitle.slice(0, 120) : '交互画布'
    return validateLatchUiDocument({
      version: 1,
      kind: 'widget',
      title,
      summary: `${title}（内联交互画布）`,
      html: trimmed,
    })
  }
  if (trimmed.length > GENERATIVE_UI_LIMITS.maxWidgetBytes + 4_096) {
    return { ok: false, error: 'UI block exceeds maximum byte size.' }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return { ok: false, error: 'Invalid JSON syntax.' }
  }
  if (lower === 'latch-widget' && isRecord(parsed) && parsed.kind === undefined) {
    return validateLatchUiDocument({ ...parsed, kind: 'widget' })
  }
  return validateLatchUiDocument(parsed)
}

const STREAM_JSON_TITLE = /"title"\s*:\s*"((?:[^"\\]|\\["\\/bfnrt]){1,120})"/u

/**
 * Best-effort O(1) prefix scan used while a `latch-ui` / `latch-widget` fence is still streaming so the UI can show
 * a calm fixed-height placeholder with the emerging title without repeatedly parsing incomplete JSON.
 */
export function peekLatchUiTitle(language: string, partialSource: string): string | undefined {
  const head = partialSource.slice(0, 2_048)
  if (language.toLowerCase() === 'latch-widget' && head.trimStart().startsWith('<')) {
    const match = HTML_TITLE.exec(head)
    const title = match?.[1]?.replace(/\s+/gu, ' ').trim()
    return title && !ONE_LINE_CONTROL.test(title) && !containsSecret(title) ? title : undefined
  }
  const match = STREAM_JSON_TITLE.exec(head)
  if (!match?.[1]) return undefined
  try {
    const decoded = JSON.parse(`"${match[1]}"`) as unknown
    if (typeof decoded === 'string' && decoded.trim() && !ONE_LINE_CONTROL.test(decoded) && !containsSecret(decoded)) {
      return decoded.trim()
    }
  } catch {
    /* Incomplete escape sequence while streaming. */
  }
  return undefined
}

/**
 * Closes a truncated JSON prefix so completed top-level `blocks[]` in a streaming `latch-ui` fence can be extracted
 * and rendered progressively before the model finishes typing. Pure O(n) single pass; never runs code.
 */
export function autoClosePartialJson(raw: string): string | undefined {
  // Markdown parsers (remark/hast) append a trailing newline to fenced code content; trim trailing line breaks
  // so an unclosed JSON string cut mid-token never encloses a literal newline that breaks JSON.parse.
  const input = raw.trimStart().replace(/[\r\n]+$/u, '')
  if (!input.startsWith('{') || input.length > GENERATIVE_UI_LIMITS.maxDeclarativeBytes) return undefined
  const stack: Array<'{' | '['> = []
  let inString = false
  let escaped = false
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') inString = true
    else if (ch === '{' || ch === '[') {
      stack.push(ch)
      if (stack.length > 32) return undefined
    } else if (ch === '}' || ch === ']') {
      const open = stack.pop()
      if ((ch === '}' && open !== '{') || (ch === ']' && open !== '[')) return undefined
    }
  }
  let patched = input
  if (inString) {
    if (escaped) patched = patched.slice(0, -1)
    patched += '"'
  }
  // Drop a dangling trailing colon or partial object key/comma before closing open containers.
  patched = patched.replace(/,\s*$/u, '')
  patched = patched.replace(/,\s*"(?:[^"\\]|\\.)*"\s*:\s*$/u, '')
  patched = patched.replace(/\{\s*"(?:[^"\\]|\\.)*"\s*:\s*$/u, '{')
  patched = patched.replace(/,\s*"(?:[^"\\]|\\.)*"\s*$/u, '')
  patched = patched.replace(/:\s*(?:tru|tr|t|fals|fal|fa|f|nul|nu|n|-|\d+\.)$/u, ': null')
  patched = patched.replace(/,\s*$/u, '')
  for (let i = stack.length - 1; i >= 0; i--) {
    patched += stack[i] === '{' ? '}' : ']'
  }
  return patched
}

/**
 * Progressive streaming parser for open `latch-ui` fences: extracts every completed valid block so the UI renders
 * progressively while the model is still streaming (preserving user state on earlier blocks).
 */
const STREAM_ARRAY_FIELD: Record<string, string> = {
  metrics: 'items',
  facts: 'items',
  controls: 'items',
  progress: 'items',
  list: 'items',
  actions: 'items',
  table: 'rows',
  chart: 'rows',
}

/**
 * While a large trailing block (e.g. a 40-row table or 12-item metrics/chart block) is still streaming, salvage every
 * completed leading row/item by trimming only the incomplete trailing element instead of hiding the entire block.
 */
function salvageStreamingTailBlock(candidate: unknown, path: string, state: ValidationState): LatchUiBlock | undefined {
  if (!isRecord(candidate) || typeof candidate.type !== 'string') return undefined
  const arrayKey =
    candidate.type === 'chart'
      ? candidate.variant === 'bar'
        ? 'columns'
        : candidate.variant === 'line'
          ? 'points'
          : candidate.variant === 'share'
            ? 'parts'
            : 'rows'
      : STREAM_ARRAY_FIELD[candidate.type]
  if (!arrayKey) return undefined
  const rawArr = candidate[arrayKey]
  if (!Array.isArray(rawArr) || rawArr.length <= 1) return undefined
  const trimmed = { ...candidate, [arrayKey]: rawArr.slice(0, -1) }
  const snapshot = state.blocks
  let cloned: unknown
  try {
    cloned = JSON.parse(JSON.stringify(trimmed))
  } catch {
    return undefined
  }
  if (!validateBlock(cloned, path, 1, state)) return cloned as LatchUiBlock
  state.blocks = snapshot
  return undefined
}

/**
 * Progressive streaming parser for open `latch-ui` fences: extracts every completed valid block — and completed rows
 * or items inside a still-streaming trailing table, list, metrics, or chart block — so UI renders live while tokens arrive.
 */
export function parseLatchUiStreaming(language: string, partialSource: string): LatchUiStreamingResult {
  const title = peekLatchUiTitle(language, partialSource)
  if (language.toLowerCase() !== 'latch-ui') return { partial: true, ...(title ? { title } : {}) }
  const closed = autoClosePartialJson(partialSource)
  if (!closed) return { partial: true, ...(title ? { title } : {}) }
  let parsed: unknown
  try {
    parsed = JSON.parse(closed)
  } catch {
    return { partial: true, ...(title ? { title } : {}) }
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.blocks) || parsed.blocks.length === 0) {
    return { partial: true, ...(title ? { title } : {}) }
  }
  // Keep every completed valid block prefix; on the trailing incomplete block, salvage completed rows/items first.
  const validBlocks: LatchUiBlock[] = []
  const state: ValidationState = { blocks: 0 }
  for (const [index, candidate] of parsed.blocks.entries()) {
    const snapshot = state.blocks
    let cloned: unknown
    try {
      cloned = JSON.parse(JSON.stringify(candidate))
    } catch {
      break
    }
    const err = validateBlock(cloned, `blocks[${index}]`, 1, state)
    if (err) {
      state.blocks = snapshot
      if (index === parsed.blocks.length - 1) {
        const salvaged = salvageStreamingTailBlock(candidate, `blocks[${index}]`, state)
        if (salvaged) validBlocks.push(salvaged)
      }
      break
    }
    const block = cloned as LatchUiBlock
    // Trim a trailing ghost `{}` row created when auto-closing a freshly opened table row mid-stream.
    if (
      index === parsed.blocks.length - 1
      && block.type === 'table'
      && block.rows.length >= 2
      && Object.keys(block.rows[block.rows.length - 1] ?? {}).length === 0
    ) {
      validBlocks.push({ ...block, rows: block.rows.slice(0, -1) })
    } else {
      validBlocks.push(block)
    }
  }
  if (validBlocks.length === 0) return { partial: true, ...(title ? { title } : {}) }
  const checked = validateLatchUiDocument({
    version: 1,
    kind: 'declarative',
    ...(typeof parsed.id === 'string' && parsed.id.trim() ? { id: parsed.id.trim() } : {}),
    ...(typeof parsed.title === 'string' && parsed.title.trim() ? { title: parsed.title } : {}),
    ...(typeof parsed.subtitle === 'string' && parsed.subtitle.trim() ? { subtitle: parsed.subtitle } : {}),
    ...(typeof parsed.summary === 'string' && parsed.summary.trim() ? { summary: parsed.summary } : {}),
    ...(isRecord(parsed.state) ? { state: parsed.state } : {}),
    blocks: validBlocks,
  })
  if (checked.ok && checked.document.kind === 'declarative') {
    return {
      partial: true,
      document: checked.document,
      ...(checked.document.title ? { title: checked.document.title } : title ? { title } : {}),
    }
  }
  return { partial: true, ...(title ? { title } : {}) }
}

// ---- Pre-compiled zero-eval reactive expression engine (AST cache for 120fps slider drags) ----

type ExprNode =
  | { k: 'lit'; v: LatchUiStateValue }
  | { k: 'var'; name: string }
  | { k: 'un'; op: '+' | '-' | '!'; arg: ExprNode }
  | { k: 'bin'; op: string; left: ExprNode; right: ExprNode }
  | { k: 'tern'; cond: ExprNode; yes: ExprNode; no: ExprNode }
  | { k: 'call'; fn: string; args: ExprNode[] }

interface CompiledExpr {
  ast: ExprNode
  keys: readonly string[]
}

const EXPR_AST_CACHE = new Map<string, CompiledExpr | null>()
const EXPR_CACHE_MAX = 512
const ALLOWED_BUILTINS = new Set(['min', 'max', 'abs', 'floor', 'ceil', 'round', 'clamp', 'pow', 'fmt'])

type ExprToken =
  | { kind: 'num'; value: number }
  | { kind: 'str'; value: string }
  | { kind: 'id'; value: string }
  | { kind: 'op'; value: string }

function tokenizeExpr(source: string): ExprToken[] | undefined {
  if (source.length > GENERATIVE_UI_LIMITS.maxExprChars) return undefined
  const out: ExprToken[] = []
  let i = 0
  while (i < source.length) {
    const ch = source[i]!
    if (/\s/u.test(ch)) {
      i++
      continue
    }
    if (ch >= '0' && ch <= '9') {
      let end = i + 1
      let dot = false
      while (end < source.length) {
        const next = source[end]!
        if (next >= '0' && next <= '9') end++
        else if (next === '.' && !dot) {
          dot = true
          end++
        } else break
      }
      const num = Number(source.slice(i, end))
      if (!Number.isFinite(num)) return undefined
      out.push({ kind: 'num', value: num })
      i = end
      continue
    }
    if (ch === "'" || ch === '"') {
      const quote = ch
      let end = i + 1
      let str = ''
      while (end < source.length && source[end] !== quote) {
        if (source[end] === '\\' && end + 1 < source.length) {
          str += source[end + 1]!
          end += 2
        } else {
          str += source[end]!
          end++
        }
      }
      if (end >= source.length) return undefined
      out.push({ kind: 'str', value: str })
      i = end + 1
      continue
    }
    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_') {
      let end = i + 1
      while (end < source.length && /[A-Za-z0-9_]/u.test(source[end]!)) end++
      out.push({ kind: 'id', value: source.slice(i, end) })
      i = end
      continue
    }
    const two = source.slice(i, i + 2)
    if (two === '==' || two === '!=' || two === '<=' || two === '>=' || two === '&&' || two === '||') {
      out.push({ kind: 'op', value: two })
      i += 2
      continue
    }
    if ('+-*/%^<>!?:(),'.includes(ch)) {
      out.push({ kind: 'op', value: ch })
      i++
      continue
    }
    return undefined
  }
  return out
}

function compileUiExpression(source: string): CompiledExpr | null {
  const key = source.trim()
  const hit = EXPR_AST_CACHE.get(key)
  if (hit !== undefined) {
    EXPR_AST_CACHE.delete(key)
    EXPR_AST_CACHE.set(key, hit)
    return hit
  }
  const compiled = parseExprAst(key)
  EXPR_AST_CACHE.set(key, compiled)
  if (EXPR_AST_CACHE.size > EXPR_CACHE_MAX) {
    const oldest = EXPR_AST_CACHE.keys().next().value
    if (oldest !== undefined) EXPR_AST_CACHE.delete(oldest)
  }
  return compiled
}

function parseExprAst(source: string): CompiledExpr | null {
  const tokens = tokenizeExpr(source)
  if (!tokens || tokens.length === 0) return null
  let pos = 0
  let steps = 0
  const keys = new Set<string>()

  const tick = () => {
    if (++steps > GENERATIVE_UI_LIMITS.maxExprSteps) throw new Error('limit')
  }
  const peek = () => tokens[pos]
  const eatOp = (op: string): boolean => {
    const t = peek()
    if (t?.kind === 'op' && t.value === op) {
      pos++
      return true
    }
    return false
  }

  const parseTernary = (): ExprNode => {
    tick()
    const cond = parseOr()
    if (!eatOp('?')) return cond
    const yes = parseTernary()
    if (!eatOp(':')) throw new Error('ternary')
    const no = parseTernary()
    return { k: 'tern', cond, yes, no }
  }
  const parseOr = (): ExprNode => {
    let left = parseAnd()
    while (eatOp('||')) {
      tick()
      left = { k: 'bin', op: '||', left, right: parseAnd() }
    }
    return left
  }
  const parseAnd = (): ExprNode => {
    let left = parseEquality()
    while (eatOp('&&')) {
      tick()
      left = { k: 'bin', op: '&&', left, right: parseEquality() }
    }
    return left
  }
  const parseEquality = (): ExprNode => {
    let left = parseComparison()
    for (;;) {
      if (eatOp('==')) {
        tick()
        left = { k: 'bin', op: '==', left, right: parseComparison() }
      } else if (eatOp('!=')) {
        tick()
        left = { k: 'bin', op: '!=', left, right: parseComparison() }
      } else break
    }
    return left
  }
  const parseComparison = (): ExprNode => {
    let left = parseAdd()
    for (;;) {
      if (eatOp('<')) {
        tick()
        left = { k: 'bin', op: '<', left, right: parseAdd() }
      } else if (eatOp('<=')) {
        tick()
        left = { k: 'bin', op: '<=', left, right: parseAdd() }
      } else if (eatOp('>')) {
        tick()
        left = { k: 'bin', op: '>', left, right: parseAdd() }
      } else if (eatOp('>=')) {
        tick()
        left = { k: 'bin', op: '>=', left, right: parseAdd() }
      } else break
    }
    return left
  }
  const parseAdd = (): ExprNode => {
    let left = parseMul()
    for (;;) {
      if (eatOp('+')) {
        tick()
        left = { k: 'bin', op: '+', left, right: parseMul() }
      } else if (eatOp('-')) {
        tick()
        left = { k: 'bin', op: '-', left, right: parseMul() }
      } else break
    }
    return left
  }
  const parseMul = (): ExprNode => {
    let left = parsePow()
    for (;;) {
      if (eatOp('*')) {
        tick()
        left = { k: 'bin', op: '*', left, right: parsePow() }
      } else if (eatOp('/')) {
        tick()
        left = { k: 'bin', op: '/', left, right: parsePow() }
      } else if (eatOp('%')) {
        tick()
        left = { k: 'bin', op: '%', left, right: parsePow() }
      } else break
    }
    return left
  }
  const parsePow = (): ExprNode => {
    const base = parseUnary()
    if (!eatOp('^')) return base
    tick()
    return { k: 'bin', op: '^', left: base, right: parsePow() }
  }
  const parseUnary = (): ExprNode => {
    tick()
    if (eatOp('-')) return { k: 'un', op: '-', arg: parseUnary() }
    if (eatOp('+')) return { k: 'un', op: '+', arg: parseUnary() }
    if (eatOp('!')) return { k: 'un', op: '!', arg: parseUnary() }
    return parsePrimary()
  }
  const parsePrimary = (): ExprNode => {
    tick()
    const t = peek()
    if (!t) throw new Error('eof')
    if (t.kind === 'num' || t.kind === 'str') {
      pos++
      return { k: 'lit', v: t.value }
    }
    if (t.kind === 'id') {
      pos++
      if (t.value === 'true') return { k: 'lit', v: true }
      if (t.value === 'false') return { k: 'lit', v: false }
      if (eatOp('(')) {
        if (!ALLOWED_BUILTINS.has(t.value)) throw new Error('fn')
        const args: ExprNode[] = []
        if (!eatOp(')')) {
          for (;;) {
            args.push(parseTernary())
            if (args.length > 8) throw new Error('args')
            if (eatOp(')')) break
            if (!eatOp(',')) throw new Error('comma')
          }
        }
        return { k: 'call', fn: t.value, args }
      }
      if (FORBIDDEN_KEYS.has(t.value)) throw new Error('id')
      keys.add(t.value)
      return { k: 'var', name: t.value }
    }
    if (eatOp('(')) {
      const inner = parseTernary()
      if (!eatOp(')')) throw new Error('paren')
      return inner
    }
    throw new Error('token')
  }

  try {
    const ast = parseTernary()
    return pos === tokens.length ? { ast, keys: [...keys] } : null
  } catch {
    return null
  }
}

function asExprNum(v: LatchUiStateValue): number {
  const n = typeof v === 'number' ? v : typeof v === 'boolean' ? (v ? 1 : 0) : Number(v)
  if (!Number.isFinite(n)) throw new Error('nan')
  return n
}

function isExprTruthy(v: LatchUiStateValue): boolean {
  return typeof v === 'boolean' ? v : typeof v === 'number' ? v !== 0 : v.length > 0
}

function evalAstNode(node: ExprNode, state: Readonly<LatchUiStateMap>): LatchUiStateValue {
  switch (node.k) {
    case 'lit':
      return node.v
    case 'var':
      if (!Object.prototype.hasOwnProperty.call(state, node.name)) throw new Error('id')
      return state[node.name]!
    case 'un': {
      const val = evalAstNode(node.arg, state)
      if (node.op === '-') return -asExprNum(val)
      if (node.op === '+') return asExprNum(val)
      return !isExprTruthy(val)
    }
    case 'tern':
      return isExprTruthy(evalAstNode(node.cond, state)) ? evalAstNode(node.yes, state) : evalAstNode(node.no, state)
    case 'bin': {
      if (node.op === '||') {
        const left = evalAstNode(node.left, state)
        return isExprTruthy(left) ? left : evalAstNode(node.right, state)
      }
      if (node.op === '&&') {
        const left = evalAstNode(node.left, state)
        return isExprTruthy(left) ? evalAstNode(node.right, state) : left
      }
      const left = evalAstNode(node.left, state)
      const right = evalAstNode(node.right, state)
      switch (node.op) {
        case '==':
          return left === right
        case '!=':
          return left !== right
        case '<':
          return asExprNum(left) < asExprNum(right)
        case '<=':
          return asExprNum(left) <= asExprNum(right)
        case '>':
          return asExprNum(left) > asExprNum(right)
        case '>=':
          return asExprNum(left) >= asExprNum(right)
        case '+':
          return typeof left === 'string' || typeof right === 'string' ? `${left}${right}` : asExprNum(left) + asExprNum(right)
        case '-':
          return asExprNum(left) - asExprNum(right)
        case '*':
          return asExprNum(left) * asExprNum(right)
        case '/': {
          const d = asExprNum(right)
          if (d === 0) throw new Error('div0')
          return asExprNum(left) / d
        }
        case '%': {
          const d = asExprNum(right)
          if (d === 0) throw new Error('div0')
          return asExprNum(left) % d
        }
        case '^': {
          const exp = asExprNum(right)
          if (Math.abs(exp) > 100) throw new Error('exp')
          const out = asExprNum(left) ** exp
          if (!Number.isFinite(out)) throw new Error('overflow')
          return out
        }
        default:
          throw new Error('op')
      }
    }
    case 'call': {
      const args = node.args.map(arg => evalAstNode(arg, state))
      switch (node.fn) {
        case 'min':
          if (args.length < 1) throw new Error('args')
          return Math.min(...args.map(asExprNum))
        case 'max':
          if (args.length < 1) throw new Error('args')
          return Math.max(...args.map(asExprNum))
        case 'abs':
          if (args.length !== 1) throw new Error('args')
          return Math.abs(asExprNum(args[0]!))
        case 'floor':
          if (args.length !== 1) throw new Error('args')
          return Math.floor(asExprNum(args[0]!))
        case 'ceil':
          if (args.length !== 1) throw new Error('args')
          return Math.ceil(asExprNum(args[0]!))
        case 'round': {
          if (args.length < 1 || args.length > 2) throw new Error('args')
          const digits = args.length === 2 ? Math.max(0, Math.min(6, Math.trunc(asExprNum(args[1]!)))) : 0
          const factor = 10 ** digits
          return Math.round(asExprNum(args[0]!) * factor) / factor
        }
        case 'clamp':
          if (args.length !== 3) throw new Error('args')
          return Math.min(asExprNum(args[2]!), Math.max(asExprNum(args[1]!), asExprNum(args[0]!)))
        case 'pow': {
          if (args.length !== 2) throw new Error('args')
          const exp = asExprNum(args[1]!)
          if (Math.abs(exp) > 100) throw new Error('exp')
          const out = asExprNum(args[0]!) ** exp
          if (!Number.isFinite(out)) throw new Error('overflow')
          return out
        }
        case 'fmt': {
          if (args.length < 1 || args.length > 2) throw new Error('args')
          const num = asExprNum(args[0]!)
          const digits = args.length === 2 ? Math.max(0, Math.min(6, Math.trunc(asExprNum(args[1]!)))) : 0
          return num.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })
        }
        default:
          throw new Error('fn')
      }
    }
  }
}

/**
 * Pure, bounded AST-cached evaluator for reactive UI expressions (`{{ expr }}`, `when`, `valueExpr`).
 * Zero `eval`, zero property/prototype access: identifiers resolve strictly against own keys of `state`.
 */
export function evaluateUiExpression(source: string, state: Readonly<LatchUiStateMap>): LatchUiStateValue | undefined {
  const compiled = compileUiExpression(source)
  if (!compiled) return undefined
  try {
    return evalAstNode(compiled.ast, state)
  } catch {
    return undefined
  }
}

const TEMPLATE_INTERPOLATION = /\{\{([^{}]{1,256})\}\}/gu

/** Evaluates a reactive chart number expression against `state`, falling back to the static number if invalid. */
export function resolveChartNumber(
  fallback: number,
  expr: string | undefined,
  state: Readonly<LatchUiStateMap> | undefined,
  allowNegative = false,
): number {
  if (!expr || !state) return fallback
  const evaluated = evaluateUiExpression(expr, state)
  if (typeof evaluated !== 'number' || !Number.isFinite(evaluated)) return fallback
  return allowNegative ? evaluated : Math.max(0, evaluated)
}

export function resolveChartNumbers(
  fallback: readonly number[],
  exprs: readonly string[] | undefined,
  state: Readonly<LatchUiStateMap> | undefined,
  allowNegative = false,
): number[] {
  if (!exprs || !state) return [...fallback]
  return fallback.map((num, idx) => resolveChartNumber(num, exprs[idx], state, allowNegative))
}

function collectTemplateKeys(text: string | undefined, out: Set<string>): void {
  if (!text || !text.includes('{{')) return
  for (const match of text.matchAll(TEMPLATE_INTERPOLATION)) {
    const compiled = compileUiExpression(match[1]!)
    if (compiled) for (const k of compiled.keys) out.add(k)
  }
}

function collectExprKeyList(expr: string | undefined, out: Set<string>): void {
  if (!expr) return
  const compiled = compileUiExpression(expr)
  if (compiled) for (const k of compiled.keys) out.add(k)
}

/**
 * Returns every `state` key a block reads or binds, enabling selective block memoization so 120Hz slider updates only
 * re-render blocks that actually depend on the changed key.
 */
export function collectBlockStateKeys(block: LatchUiBlock): ReadonlySet<string> {
  const keys = new Set<string>()
  collectExprKeyList(block.when, keys)
  switch (block.type) {
    case 'text':
      collectTemplateKeys(block.text, keys)
      break
    case 'callout':
      collectTemplateKeys(block.title, keys)
      collectTemplateKeys(block.text, keys)
      break
    case 'metrics':
      for (const item of block.items) {
        collectTemplateKeys(item.value, keys)
        collectTemplateKeys(item.delta, keys)
        collectTemplateKeys(item.detail, keys)
      }
      break
    case 'facts':
      for (const item of block.items) collectTemplateKeys(item.value, keys)
      break
    case 'controls':
      for (const item of block.items) keys.add(item.bind)
      break
    case 'table':
      collectTemplateKeys(block.caption, keys)
      if (block.selectBind) keys.add(block.selectBind)
      for (const row of block.rows) {
        for (const val of Object.values(row)) if (typeof val === 'string') collectTemplateKeys(val, keys)
      }
      break
    case 'chart':
      collectTemplateKeys(block.title, keys)
      if (block.variant === 'bar') {
        for (const col of block.columns) for (const expr of col.valuesExpr ?? []) collectExprKeyList(expr, keys)
      } else if (block.variant === 'bar-rows') {
        for (const row of block.rows) {
          collectExprKeyList(row.valueExpr, keys)
          collectTemplateKeys(row.detail, keys)
        }
      } else if (block.variant === 'line') {
        for (const pt of block.points) for (const expr of pt.valuesExpr ?? []) collectExprKeyList(expr, keys)
      } else if (block.variant === 'share') {
        for (const part of block.parts) collectExprKeyList(part.valueExpr, keys)
      } else {
        for (const row of block.rows) for (const expr of row.cellsExpr ?? []) collectExprKeyList(expr, keys)
      }
      break
    case 'progress':
      for (const item of block.items) {
        collectExprKeyList(item.valueExpr, keys)
        collectTemplateKeys(item.detail, keys)
      }
      break
    case 'list':
      for (const item of block.items) {
        collectTemplateKeys(item.title, keys)
        collectTemplateKeys(item.detail, keys)
      }
      break
    case 'tabs':
      for (const tab of block.items) for (const child of tab.blocks) for (const k of collectBlockStateKeys(child)) keys.add(k)
      break
    case 'collapse':
      for (const child of block.blocks) for (const k of collectBlockStateKeys(child)) keys.add(k)
      break
    case 'actions':
      for (const item of block.items) {
        if (item.action.type === 'fill-prompt' || item.action.type === 'send-prompt') collectTemplateKeys(item.action.prompt, keys)
        else if (item.action.type === 'copy') collectTemplateKeys(item.action.text, keys)
      }
      break
    default:
      break
  }
  return keys
}

/** Resolves `{{ expr }}` placeholders against `state`; invalid expressions leave the original text untouched. */
export function resolveUiTemplate(text: string, state: Readonly<LatchUiStateMap> | undefined): string {
  if (!state || !text.includes('{{')) return text
  return text.replace(TEMPLATE_INTERPOLATION, (raw, expr: string) => {
    const evaluated = evaluateUiExpression(expr, state)
    if (evaluated === undefined) return raw
    return typeof evaluated === 'number' && !Number.isInteger(evaluated) ? Number(evaluated.toFixed(4)).toString() : String(evaluated)
  })
}

export function evaluateUiCondition(when: string | undefined, state: Readonly<LatchUiStateMap> | undefined): boolean {
  if (!when) return true
  if (!state) return false
  const evaluated = evaluateUiExpression(when, state)
  if (evaluated === undefined) return true
  return typeof evaluated === 'boolean' ? evaluated : typeof evaluated === 'number' ? evaluated !== 0 : evaluated.length > 0
}

/** Validates an MCP Apps (SEP-1865) `ui://` resource URI. */
export function isSafeMcpUiUri(uri: unknown): uri is string {
  if (typeof uri !== 'string' || uri.length === 0 || uri.length > GENERATIVE_UI_LIMITS.maxMcpUriChars) return false
  if (uri.includes('..') || uri.includes('#') || uri.includes('\\')) return false
  return SAFE_MCP_UI_URI.test(uri)
}

export function isMcpAppMeta(value: unknown): value is McpAppMeta {
  if (!isRecord(value)) return false
  const bad = unknownKey(value, ['serverId', 'serverName', 'toolName', 'resourceUri', 'title'])
  if (bad) return false
  if (typeof value.serverId !== 'string' || !/^mcp_[A-Za-z0-9_-]{22}$/u.test(value.serverId)) return false
  if (typeof value.serverName !== 'string' || value.serverName.length === 0 || value.serverName.length > 64) return false
  if (typeof value.toolName !== 'string' || value.toolName.length === 0 || value.toolName.length > 128) return false
  if (!isSafeMcpUiUri(value.resourceUri)) return false
  if (value.title !== undefined && (typeof value.title !== 'string' || value.title.length > 120 || ONE_LINE_CONTROL.test(value.title))) {
    return false
  }
  return true
}

/** Plain-text summary for Markdown export, search, accessibility and fallback surfaces. */
export function summarizeLatchUi(doc: LatchUiDocument): string {
  if (doc.kind === 'widget') {
    return doc.summary ? `${doc.title} — ${doc.summary}` : doc.title
  }
  const parts: string[] = []
  if (doc.title) parts.push(doc.title)
  if (doc.summary) parts.push(doc.summary)
  else if (doc.subtitle) parts.push(doc.subtitle)
  for (const block of doc.blocks) {
    if (parts.length >= 6) break
    switch (block.type) {
      case 'metrics':
        parts.push(
          block.items
            .map(
              item =>
                `${item.label}: ${resolveUiTemplate(item.value, doc.state)}${item.delta ? ` (${resolveUiTemplate(item.delta, doc.state)})` : ''}`,
            )
            .join(' · '),
        )
        break
      case 'facts':
        parts.push(
          block.items
            .slice(0, 4)
            .map(item => `${item.label}: ${resolveUiTemplate(item.value, doc.state)}`)
            .join('; '),
        )
        break
      case 'table':
        parts.push(`${block.caption ? `${block.caption}: ` : ''}${block.rows.length} rows × ${block.columns.length} columns`)
        break
      case 'chart':
        parts.push(`${block.title ?? block.variant} chart`)
        break
      case 'controls':
        parts.push(`Controls: ${block.items.map(item => item.label).join(', ')}`)
        break
      case 'form':
        parts.push(`${block.title ?? 'Form'} (${block.fields.length} fields)`)
        break
      case 'callout':
        parts.push(
          block.title
            ? `${block.title}: ${resolveUiTemplate(block.text, doc.state).slice(0, 120)}`
            : resolveUiTemplate(block.text, doc.state).slice(0, 120),
        )
        break
      case 'diff':
        parts.push(`Diff: ${block.path ?? 'snippet'}`)
        break
      default:
        break
    }
  }
  return parts.filter(Boolean).join('\n')
}

/**
 * Concise guidance given to Agents (built-in and external Harnesses) so they use Generative UI tastefully and emit
 * valid schemas across every Harness, including ones without MCP.
 */
export const GENERATIVE_UI_GUIDE = [
  '# Latch Generative UI',
  '',
  'When structured visual output genuinely improves clarity (KPI comparisons, sortable tables, charts, interactive sliders/calculators, structured forms, or custom simulations), render inline Generative UI in Latch conversations.',
  'Skip Generative UI for short, plain prose answers.',
  '',
  '## How to emit',
  '1. Preferred when available: call the `render_ui` tool with a validated `declarative` or `widget` document.',
  '2. Universal fallback (works on every Harness including ones without MCP, and streams progressively block-by-block): emit a fenced Markdown block:',
  '   - ```` ```latch-ui ```` containing compact JSON (`{ title, summary?, state?, blocks }`).',
  '   - ```` ```latch-widget ```` containing either `{ title, summary, height?, html }` or self-contained HTML/CSS/JS (no external scripts/CDN/network calls).',
  '',
  '## Declarative blocks (`blocks[]`, max 48 blocks, max depth 4, <= 64 KiB)',
  '- Strong defaults: never specify CSS, margins, or colors; Latch maps blocks to native desktop/web/iOS/Android views.',
  '- Reuse a stable `id` (e.g. `"perf-budget"`) across turns when updating an interactive view pinned to the side stage.',
  '- Reactive local state: declare `state: { rate: 4.5, years: 30, selected: "us" }`, add a `controls` block (`slider`/`switch`/`segmented`/`select` with `bind`), and reference `{{ expr }}` in `metrics`, `facts`, `text`, `callout`, table cells, `progress.valueExpr`, live chart `valueExpr`/`valuesExpr`/`cellsExpr`, or conditional `when` (supports `+ - * / ^ == != < <= > >= && || ? :` and `min, max, round, floor, ceil, abs, clamp, pow, fmt`).',
  '- `metrics`: `{ type: "metrics", items: [{ label, value, delta?, trend?: "up"|"down"|"neutral", detail? }] }`',
  '- `controls`: `{ type: "controls", items: [{ type: "slider", bind, label, min, max, step?, unit? } | { type: "switch", bind, label, description? } | { type: "segmented"|"select", bind, label, options: [{ value, label }] }] }`',
  '- `facts`: `{ type: "facts", items: [{ label, value, mono?, tone?: "neutral"|"ok"|"warn"|"error" }] }`',
  '- `table`: `{ type: "table", caption?, sortable?: true, searchable?: true, selectBind?, selectKey?, columns: [{ key, label, align?, numeric? }], rows: [{ ... }] }` (setting `selectBind` lets clicking a row update `state` for cross-block details)',
  '- `chart`: `variant` in `"bar"`, `"bar-rows"`, `"line"`, `"share"`, or `"heat"` (max 4 series). Supports live reactive `valueExpr` / `valuesExpr` / `cellsExpr` bound to `state`.',
  '- `progress`: `{ type: "progress", items: [{ label, value, valueExpr?, max?, detail?, tone? }] }`',
  '- `list`: `{ type: "list", items: [{ title, detail?, badge?, tone? }] }`',
  '- `diff`: `{ type: "diff", path?, oldText?, newText }` (inline before/after code diff)',
  '- `tabs`: `{ type: "tabs", items: [{ id?, label, blocks }] }`',
  '- `collapse`: `{ type: "collapse", title, defaultOpen?, blocks }`',
  '- `callout`: `{ type: "callout", tone?: "neutral"|"warn"|"error", title?, text }`',
  '- `code`: `{ type: "code", language?, text }`',
  '- `text`: `{ type: "text", text }` (supports safe inline `**bold**` and `` `code` ``)',
  '- `actions`: `{ type: "actions", items: [{ id?, label, variant?: "primary"|"secondary"|"ghost", action: { type: "fill-prompt"|"send-prompt", prompt } | { type: "copy", text } | { type: "open-file", path } | { type: "open-url", url } }] }` (max 1 primary)',
  '- `form`: `{ type: "form", id?, title?, submitLabel?, submitMode?: "fill-prompt"|"send-prompt", promptPrefix?, fields: [{ id, label, type: "text"|"textarea"|"number"|"select"|"multiselect"|"boolean"|"range", required?, defaultValue?, min?, max?, step?, options?: [{ value, label }] }] }`',
  '',
  '## Interactive widget (`kind: "widget"`, <= 256 KiB)',
  '- Use only when declarative blocks + reactive `controls` cannot express the visualization (custom Canvas/SVG physics, interactive diagrams).',
  '- Always provide `title` and `summary` (mobile and fallback views show them). No external URLs/CDNs (`connect-src none`). Built-in Latch tokens (`--canvas`, `--ink`, `--muted`, `--line`, `--accent`, `--chart-1..4`), utility classes (`.card`, `.grid`, `.row`, `.stack`, `.kpi`, `.badge`, `.btn`, `.btn-primary`, `.table`), and `window.latchUi` helpers (`fmt`, `sparkline`, `bars`) are preloaded.',
  '- Never put secrets, tokens, or fake approval/login dialogs in any UI.',
].join('\n')

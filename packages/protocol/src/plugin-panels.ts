// What a client session panel module (`panels[].entry` in latch-plugin.json) is given, written without React's types so
// that `@latch-code/plugin-sdk` has no dependencies. The workbench passes its React instance and the `@latch-code/ui` controls
// (packages/ui/src/plugins.ts); apps/web/src/components/ClientPluginPanel.tsx renders every module through these types,
// so its type check fails when the real props stop fitting them.
import type { SessionContext, UiPanelDocument } from './ui.ts'
import type { TaskSummary } from './sessions.ts'

/**
 * An element made with `react.createElement`. Panels pass it on and never look inside; `type` is spelled as React spells
 * an element's type, so that elements go back into React's controls as children.
 */
export interface PanelElement {
  // oxlint-disable-next-line typescript/no-explicit-any -- React's own element type takes any props and returns any.
  readonly type: string | ((props: any) => any) | (new (props: any) => any)
  readonly props: unknown
  readonly key: string | null
}

/** What a component or a child can be: elements, text, numbers, nothing, or lists of them. */
export type PanelNode = PanelElement | string | number | bigint | boolean | null | undefined | Iterable<PanelNode>

/** A component a panel renders with `react.createElement`, its own or one of the workbench's controls. */
export type PanelComponent<Props> = (props: Props) => PanelNode

/** `react.Fragment` and the other built-in element types React marks with `$$typeof`. */
export interface PanelExoticComponent {
  readonly $$typeof: symbol
}

export type PanelSetState<State> = (next: State | ((previous: State) => State)) => void

export interface PanelRef<Value> {
  current: Value
}

/** What every element takes besides its component's props: `key` tells siblings in a list apart. */
export interface PanelAttributes {
  key?: string | number | bigint | null
}

/** The part of the workbench's React instance a panel may use. Hooks follow React's rules. */
export interface PanelReact {
  createElement<Props>(
    type: string | PanelComponent<Props> | PanelExoticComponent,
    props?: (Props & PanelAttributes) | null,
    ...children: PanelNode[]
  ): PanelElement
  readonly Fragment: PanelExoticComponent
  useState<State>(initial: State | (() => State)): [State, PanelSetState<State>]
  useState<State = undefined>(): [State | undefined, PanelSetState<State | undefined>]
  useReducer<State, Action>(reducer: (state: State, action: Action) => State, initial: State): [State, (action: Action) => void]
  useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void
  useLayoutEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void
  useMemo<Value>(factory: () => Value, deps: readonly unknown[]): Value
  useCallback<Callback extends (...args: never[]) => unknown>(callback: Callback, deps: readonly unknown[]): Callback
  useRef<Value>(initial: Value): PanelRef<Value>
  useId(): string
}

/** The event a control's handler receives; `currentTarget` is the control's element. */
export interface PanelEvent<Target> {
  readonly currentTarget: Target
  preventDefault(): void
  stopPropagation(): void
}

/** A field's or checkbox's change: `target` and `currentTarget` are both the control's input element. */
export interface PanelChangeEvent<Target> extends PanelEvent<Target> {
  readonly target: Target
}

interface PanelClassName {
  className?: string
}

export interface PanelButtonProps extends PanelClassName {
  children?: PanelNode
  /** primary is the one action that executes or creates; ghost has no fill until hovered. */
  variant?: 'primary' | 'secondary' | 'outline' | 'ghost' | 'link' | 'danger'
  size?: 'xs' | 'sm' | 'md' | 'lg'
  disabled?: boolean
  loading?: boolean
  loadingLabel?: PanelNode
  tooltip?: PanelNode
  block?: boolean
  type?: 'button' | 'submit' | 'reset'
  title?: string
  'aria-label'?: string
  onClick?(event: PanelEvent<unknown>): void
}

export interface PanelCheckboxProps extends PanelClassName {
  label?: PanelNode
  description?: PanelNode
  checked?: boolean
  defaultChecked?: boolean
  disabled?: boolean
  name?: string
  value?: string
  onChange?(event: PanelChangeEvent<{ readonly checked: boolean; readonly value: string }>): void
}

interface PanelFieldProps extends PanelClassName {
  label: PanelNode
  hint?: PanelNode
  error?: PanelNode
  value?: string
  defaultValue?: string
  placeholder?: string
  disabled?: boolean
  readOnly?: boolean
  required?: boolean
  maxLength?: number
  name?: string
  autoFocus?: boolean
  onChange?(event: PanelChangeEvent<{ readonly value: string }>): void
}

export interface PanelTextFieldProps extends PanelFieldProps {
  type?: 'text' | 'search' | 'url' | 'email' | 'number'
}

export interface PanelTextAreaFieldProps extends PanelFieldProps {
  rows?: number
}

export interface PanelInlineNoticeProps extends PanelClassName {
  tone?: 'neutral' | 'warn' | 'error'
  title?: PanelNode
  children?: PanelNode
  action?: PanelNode
}

export interface PanelStatusPillProps extends PanelClassName {
  tone?: 'neutral' | 'warn' | 'err' | 'ok'
  children: PanelNode
}

export interface PanelLoadingProps extends PanelClassName {
  label: PanelNode
}

/** The controls every React panel receives, in the workbench's design. */
export interface PanelControls {
  Button: PanelComponent<PanelButtonProps>
  Checkbox: PanelComponent<PanelCheckboxProps>
  TextField: PanelComponent<PanelTextFieldProps>
  TextAreaField: PanelComponent<PanelTextAreaFieldProps>
  InlineNotice: PanelComponent<PanelInlineNoticeProps>
  StatusPill: PanelComponent<PanelStatusPillProps>
  Loading: PanelComponent<PanelLoadingProps>
}

export interface PanelBarColumn {
  key: string
  label: string
  title?: string
  values: readonly number[]
}

export interface PanelBarChartProps extends PanelClassName {
  label: string
  series: readonly string[]
  columns: readonly PanelBarColumn[]
  format(value: number): string
  height?: number
  selected?: string
  onSelect?(key: string | undefined): void
}

export interface PanelLinePoint {
  key: string
  label: string
  title?: string
  value?: number
  note?: string
}

export interface PanelLineChartProps extends PanelClassName {
  label: string
  points: readonly PanelLinePoint[]
  format(value: number): string
  max?: number
  height?: number
  active?: string
}

export interface PanelSharePart {
  key: string
  label: PanelNode
  name: string
  value: number
  /** A chart colour by index, or the neutral colour for the rest. */
  series?: number | 'rest'
}

export interface PanelShareBarProps extends PanelClassName {
  label: string
  parts: readonly PanelSharePart[]
  format(value: number): string
}

export interface PanelMeterProps extends PanelClassName {
  value: number
  max: number
  label: string
  valueText?: string
  cells?: number
  size?: 'sm' | 'md'
}

/** A context panel's controls: the common ones and the charts. */
export interface ContextPanelControls extends PanelControls {
  BarChart: PanelComponent<PanelBarChartProps>
  LineChart: PanelComponent<PanelLineChartProps>
  ShareBar: PanelComponent<PanelShareBarProps>
  Meter: PanelComponent<PanelMeterProps>
}

/** An `AbortSignal`, named by the one property this module needs so that it builds without the DOM's types. */
export interface PanelAbortSignal {
  readonly aborted: boolean
}

/** What `readData` resolves to: the data panel's document, rendered by the Host for this session. */
export interface PanelData {
  panel: UiPanelDocument
}

/** Props of a session panel module's default export (a panel without `context: true`). */
export interface SessionPanelProps<Session = TaskSummary> {
  /** A copy of the session's summary. */
  session: Session
  react: PanelReact
  ui: PanelControls
  canCompose: boolean
  /** Adds a draft to the current conversation. The person reviews and sends it with the normal composer. */
  compose(text: string): void
  /** Reads a data panel of this package, by its ID, for this session with the same view authorization. Pass an
   * `AbortController`'s signal to stop waiting. */
  readData(id: string, signal?: PanelAbortSignal): Promise<PanelData>
}

/** Props of a panel declared with `context: true`: the workbench's read-only context projection of the session. */
export interface ContextPanelProps<Context = SessionContext> {
  react: PanelReact
  ui: ContextPanelControls
  locale: 'zh-CN' | 'en'
  context: Context
  /** Scrolls to a turn referenced in the current projection. Invalid or stale references are ignored. */
  revealTurn(ref: string): void
  /** Scrolls to the tool row referenced in the current projection. Invalid or stale references are ignored. */
  revealTool?(ref: string): void
  /** Opens the file or diff referenced in the current projection. Invalid or stale references are ignored. */
  revealFile?(ref: string): void
}

/** The default export of a session panel module. */
export type SessionPanel = (props: SessionPanelProps) => PanelNode
/** The default export of a context panel module. */
export type ContextPanel = (props: ContextPanelProps) => PanelNode

import { Fragment, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react'

import { promptInputOf } from './PromptEditor.tsx'
import type { Approval, ApprovalOption, FileDiff, Message } from '@latch-code/protocol'
import {
  Button,
  ChevronLeftGlyph,
  ChevronRightGlyph,
  Drawer,
  EditGlyph,
  Hint,
  Icon,
  ICON_STROKE,
  IconButton,
  InlineNotice,
  LockGlyph,
  Menu,
  TerminalGlyph,
  Tooltip,
  type MenuItem,
  type MenuTriggerProps,
  WaitingGlyph,
  WarningGlyph,
} from '@latch-code/ui'
import { ClipboardList } from 'lucide-react'
import { useViewport } from '../breakpoints.ts'
import { renderMarkdown } from '../MessageContent.tsx'
import { gfm } from '../markdown/gfm.ts'
import { escapeIsLeftover } from '../escapeGrace.ts'
import { previousState } from '../diff.ts'
import { argumentView } from '../format.ts'
import { approvalCommand, diffStat, linesBelow, toolHeading, toolHeadingPath } from '../conversation.ts'
import { retryApprovalOption, type UncertainChoice } from '../core/approvalDecision.ts'
import type { ApprovalGate } from '../core/permissions.ts'
import { APPROVAL_COPY, APPROVAL_OPTION_LABELS, CONFIRMATION_COPY, RISK_CLAUSE } from '../core/securityCopy.ts'
import { ArgumentList } from '../components/ArgumentList.tsx'
import { DiffView, PREVIOUS_NOTES } from '../components/DiffView.tsx'
import { escapeHiddenCharacters, hasHiddenCharacters, VisibleText } from '../components/VisibleText.tsx'
import { cardTakesKeys, useArmed } from './useArmed.ts'
import { defineCopy, plural, useLocale } from '../core/i18n.ts'

const DEFAULT_APPROVAL_REASON = '该工具可能修改项目文件或产生外部副作用，需要你确认本次操作。'

const COPY = defineCopy(
  {
    remaining: (count: number) => plural(count, { other: '还有 {n} 行' }),
    writeFile: (value1: string) => `写入文件 ${value1}`,
    runCommand: '想运行一条命令',
    sendScreenshot: '截取受保护的网页并发送给模型服务',
    noScreenshotOrigin: '无法完整显示网站来源，已阻止截图。请在电脑上查看网页。',
    screenshotNotice: '已识别的敏感输入框会被遮挡，网页其他位置仍可能显示个人信息。请先检查网页再决定。',
    editFile: (value1: string) => `想改 ${value1}`,
    perform: (value1: string) => `想执行：${value1}`,
    needsReview: DEFAULT_APPROVAL_REASON,
    pending: '待批准操作',
    through: '经 ',
    subagent: '子 Agent · ',
    inspectSubagent: '查看上下文',
    previous: '上一个',
    next: '下一个',
    proposed: '拟议改动',
    pluginToolSource: (plugin: string) => `插件 · ${plugin}`,
    pluginTrustAutoAction: '不再询问…',
    pluginTrustAutoTooltip: '在 Mac 确认后将此插件工具设为「不再询问」，并立即允许本次调用',
    pluginTrustAutoMenu: '允许，且此工具以后不再询问…',
    pluginTrustSessionMenu: '允许，并设为按会话允许…',
    pluginTrustOnMac: '可在 Mac 上将此工具设为「不再询问」',
    viewDevicePermissions: '查看设备权限',
  },
  {
    remaining: (count: number) => plural(count, { one: '{n} more line', other: '{n} more lines' }),
    writeFile: (value1: string) => `Write file ${value1}`,
    runCommand: 'Wants to run a command',
    sendScreenshot: 'Capture the protected page and send it to the model service',
    noScreenshotOrigin: 'Capture blocked because the full site origin cannot be shown. Check the page on the computer.',
    screenshotNotice:
      'Recognized sensitive fields will be masked. Personal information may still appear elsewhere. Check the page before deciding.',
    editFile: (value1: string) => `Wants to change ${value1}`,
    perform: (value1: string) => `Wants to run ${value1}`,
    needsReview: 'This tool may change project files or have external side effects. Review the action before allowing it.',
    pending: 'Pending approval',
    through: 'Via ',
    subagent: 'Sub-agent · ',
    inspectSubagent: 'View context',
    previous: 'Previous',
    next: 'Next',
    proposed: 'Proposed changes',
    pluginToolSource: (plugin: string) => `Plugin · ${plugin}`,
    pluginTrustAutoAction: 'Don’t ask again…',
    pluginTrustAutoTooltip: 'Confirm on this Mac to run this plugin tool without asking and allow this call immediately',
    pluginTrustAutoMenu: 'Allow and never ask for this tool…',
    pluginTrustSessionMenu: 'Allow and enable per-session trust…',
    pluginTrustOnMac: 'You can set “Don’t ask” for this tool on your Mac',
    viewDevicePermissions: 'Device permissions',
  },
)

/**
 * A press on one of the card's choices. `retry`: the same choice sent again after an unknown outcome, with the note a
 * rejection carried, so it goes as it was and never waits for a note again.
 */
type DecideHandler = (approval: Approval, decision: 'allow' | 'reject', optionId: string | undefined, retry?: { note?: string }) => void

/** What this device's last choice on an approval is doing, when the card has to say more than its buttons do. */
export interface ApprovalStatus {
  /** The outcome is unknown; the card offers to send the same choice again. */
  uncertain?: UncertainChoice
  /** Why the choice did not go through: a confirmation that did not pass (error) or could not start (warn). */
  failure?: { text: string; tone: 'error' | 'warn' }
}

/** Whether any text the approver reviews hides characters (see VisibleText). */
function approvalHidesText(approval: Approval, title: string, diffs: readonly FileDiff[]): boolean {
  return (
    [title, approval.toolName, approval.reason, approval.subagent, approval.tool?.input ?? approval.arguments].some(text =>
      hasHiddenCharacters(text),
    ) || diffs.some(diff => hasHiddenCharacters(diff.path) || hasHiddenCharacters(diff.newText) || hasHiddenCharacters(diff.oldText))
  )
}

/**
 * The command an approval asks about, whole. A long one scrolls in its own box so the choices stay in reach; while any
 * of it lies below what the box shows, the box fades out at its foot and a line under it counts the lines still to
 * read, measured from the box itself, so a command's last line is never out of sight without a word.
 */
function ApprovalCommand({ text, hint }: { text: string; hint: string | undefined }) {
  const box = useRef<HTMLSpanElement>(null)
  const [below, setBelow] = useState(0)
  useLayoutEffect(() => {
    const element = box.current
    if (!element) return undefined
    const measure = () => {
      setBelow(linesBelow(element, parseFloat(getComputedStyle(element).lineHeight)))
    }
    measure()
    const resized = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : undefined
    resized?.observe(element)
    element.addEventListener('scroll', measure, { passive: true })
    return () => {
      resized?.disconnect()
      element.removeEventListener('scroll', measure)
    }
  }, [text])
  return (
    <span className="approval-command-box">
      <Tooltip content={hint}>
        <span ref={box} className="approval-object is-command" data-more={below > 0 ? '' : undefined} tabIndex={0}>
          <VisibleText text={text} />
        </span>
      </Tooltip>
      {below > 0 && <span className="approval-more-lines">{COPY.remaining(below)}</span>}
    </span>
  )
}

const isAllow = (option: ApprovalOption) => option.kind.startsWith('allow')

/**
 * The words on an option: an agent's question shows the product's words for its kind, never the agent's own (which
 * may be in another language); built-in choices also use the product’s words even when the Host persisted its source-language label.
 */
function optionLabel(option: ApprovalOption, gate: ApprovalGate, builtin: boolean): string {
  if (option.kind === 'allow_once') return APPROVAL_COPY.allow
  if (option.kind === 'allow_always') return APPROVAL_COPY.allowSession
  if (builtin && option.kind === 'reject_once' && option.id === 'reject_once' && option.label === '拒绝')
    return APPROVAL_OPTION_LABELS.reject_once
  return gate.kind === 'advisory' && Object.hasOwn(APPROVAL_OPTION_LABELS, option.kind) ? APPROVAL_OPTION_LABELS[option.kind] : option.label
}

/**
 * What 本会话始终允许 covers, under it in 更多: the built-in harness remembers the tool, an agent says in its own label
 * (「Always Allow git status:*」), which the card's product words would otherwise hide.
 */
function allowScope(option: ApprovalOption, builtin: boolean, toolName: string): string | undefined {
  if (option.kind !== 'allow_always') return undefined
  if (builtin) return APPROVAL_COPY.allowSessionTool(escapeHiddenCharacters(toolName))
  const label = option.label.trim()
  return label && label !== APPROVAL_COPY.allowSession ? APPROVAL_COPY.allowSessionHarness(escapeHiddenCharacters(label)) : undefined
}

/** The words on a plan's two answers; the harness's own words for them are in the button's tooltip. */
export const PLAN_COPY = defineCopy(
  { go: '按计划执行', keepPlanning: '继续规划', heading: '计划' },
  { go: 'Execute plan', keepPlanning: 'Keep planning', heading: 'Plan' },
)

/**
 * A plan the harness asks to go on with, read in full: its Markdown as text, with no links, pictures or markup of its
 * own (the plan is the harness's untrusted words).
 */
export function PlanText({ text }: { text: string }) {
  const rendered = renderMarkdown({
    children: text,
    remarkPlugins: [gfm],
    allowedElements: [
      ...['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'ul', 'ol', 'li', 'strong', 'em', 'del', 'code', 'pre', 'blockquote', 'hr', 'br'],
      ...['table', 'thead', 'tbody', 'tr', 'th', 'td'],
    ],
    skipHtml: true,
    unwrapDisallowed: true,
  })
  return (
    <div className="approval-plan" role="region" aria-label={PLAN_COPY.heading} tabIndex={0}>
      {rendered ?? (
        <pre>
          <VisibleText text={text} />
        </pre>
      )}
    </div>
  )
}

/** A phone's preview starts folded; a longer one would push the input off the screen. */
const FOLD_ROWS = 7
const FOLD_ROWS_PHONE = 6

/**
 * A heading can be whatever the tool wrote about itself, so a request starts unfolded unless what it does is a diff of a
 * routine write: anything risky, any agent's ask, and any call whose arguments or reason are the only true account of it.
 */
function opensUnfolded(input: { hidden: boolean; risky: boolean; advisory: boolean; diffs: number; hasDetail: boolean }): boolean {
  return input.hidden || input.risky || input.advisory || (input.diffs === 0 && input.hasDetail)
}

/** The two buttons a drawer shows (one reject, then allow once or the first allow) and the rest of the offered choices. */
function approvalChoices(options: readonly ApprovalOption[]): {
  reject?: ApprovalOption
  allow?: ApprovalOption
  more: ApprovalOption[]
} {
  const rejects = options.filter(option => !isAllow(option))
  const allows = options.filter(isAllow)
  const reject = rejects.find(option => option.kind === 'reject_once') ?? rejects[0]
  const allow = allows.find(option => option.kind === 'allow_once') ?? allows[0]
  return {
    ...(reject ? { reject } : {}),
    ...(allow ? { allow } : {}),
    more: options.filter(option => option !== reject && option !== allow),
  }
}

const typingOutsideComposer = (target: EventTarget | null) =>
  target instanceof Element
  && target.closest('input, textarea, select, [contenteditable="true"], [role="menu"], [role="dialog"], .ui-popover') !== null
  && !target.closest('.composer .cm-content')

/** Closed Sheets retain their dialog node; only open layers take Esc for themselves. */
const layerOpen = () => document.querySelector(':popover-open:not([role="tooltip"]), dialog[open]') !== null

/** Whether an Esc pressed where focus is now would refuse: not from another field or layer, nor over written text. */
function escapeRefusesAt(target: EventTarget | null): boolean {
  if (typingOutsideComposer(target)) return false
  if (layerOpen()) return false
  // Only the input that has the keys: its own words, not a draft somewhere on the page.
  const input = target instanceof Element ? target.closest('.cm-content') : null
  return !promptInputOf(input)?.value.trim()
}

/** Where ⌘⏎ is taken: inside the card, and never from a field or a menu in it. */
const takesKeysAt = (target: EventTarget | null) =>
  !(target instanceof Element && target.closest('input, textarea, [role="menu"], .ui-popover'))

/** Esc refuses once: never while another layer is open or text is being written, and never by a held key. */
function useEscapeRefuses(active: boolean, card: RefObject<HTMLElement | null>, refuse: () => void): void {
  useEffect(() => {
    if (!active) return undefined
    const keydown = (event: globalThis.KeyboardEvent) => {
      if (!cardTakesKeys(card.current)) return
      if (event.key !== 'Escape' || event.repeat || event.defaultPrevented || event.isComposing) return
      if (escapeIsLeftover(event)) return
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
      if (!escapeRefusesAt(event.target)) return
      event.preventDefault()
      refuse()
    }
    document.addEventListener('keydown', keydown)
    return () => {
      document.removeEventListener('keydown', keydown)
    }
  }, [active, card, refuse])
}

/**
 * Whether ⌘⏎ may press this allow: a plain allow once of an ordinary request (R1, or any request of an older Host).
 * Never a high-risk request and never an agent's ask, which the Host treats as high risk.
 */
export function allowsByKey(gate: Pick<ApprovalGate, 'kind'>, allow: Pick<ApprovalOption, 'kind'>): boolean {
  return allow.kind === 'allow_once' && (gate.kind === 'R1' || gate.kind === 'legacy')
}

export function isApprovalAllowKey(
  event: Pick<globalThis.KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'isComposing' | 'keyCode' | 'repeat'>,
): boolean {
  return (
    event.key === 'Enter'
    && event.metaKey !== event.ctrlKey
    && !event.altKey
    && !event.shiftKey
    && !event.isComposing
    && event.keyCode !== 229
    && !event.repeat
  )
}

/**
 * The key caps on 拒绝 and 允许: each only while its key would do that now. ⌘⏎ allows an ordinary request of Latch 内置
 * (or an older Host's) from inside the card, never from a field, and never a high-risk request or an agent's ask; Esc
 * refuses from anywhere but another field or layer, and not while a note to send with the rejection is being written.
 * A phone draws none (touch screens hide them in `Button` too).
 */
export function approvalKeyCaps(input: {
  phone: boolean
  /** ⌘⏎ would allow: an armed, idle card whose plain allow is its one clear action (`shortcut`). */
  shortcut: boolean
  /** Esc would refuse: armed, idle, with a reject option. */
  escapes: boolean
  /** Focus is inside the card and not in a field or menu of it. */
  inCard: boolean
  /** Focus is where an Esc refuses. */
  escapeRefuses: boolean
  rejectWithNote?: boolean | undefined
}): { allow?: string[]; reject?: string[] } {
  if (input.phone) return {}
  return {
    ...(input.shortcut && input.inCard ? { allow: ['mod', 'enter'] } : {}),
    ...(input.escapes && input.escapeRefuses && !input.rejectWithNote ? { reject: ['esc'] } : {}),
  }
}

/**
 * Where focus is, for the key caps: a cap is drawn only on a button its key presses at this moment. Read again whenever
 * focus moves or text is typed, from the same tests the key handlers use, so a cap and its key cannot disagree.
 */
function useKeyPlaces(card: RefObject<HTMLElement | null>, armed: boolean): { inCard: boolean; escapeRefuses: boolean; numeric: boolean } {
  const [places, setPlaces] = useState({ inCard: false, escapeRefuses: false, numeric: false })
  useEffect(() => {
    const read = () => {
      const active = document.activeElement
      const inCard = armed && card.current?.contains(active) === true && cardTakesKeys(card.current, active) && takesKeysAt(active)
      const escapeRefuses = escapeRefusesAt(active)
      const numeric =
        armed
        && cardTakesKeys(card.current, active)
        && !(
          active instanceof Element
          && active.closest('input, textarea, select, [contenteditable="true"], [role="dialog"], [role="menu"], .ui-popover')
        )
      setPlaces(places =>
        places.inCard === inCard && places.escapeRefuses === escapeRefuses && places.numeric === numeric
          ? places
          : { inCard, escapeRefuses, numeric },
      )
    }
    read()
    const events = ['focusin', 'focusout', 'input', 'toggle'] as const
    for (const name of events) document.addEventListener(name, read, true)
    return () => {
      for (const name of events) document.removeEventListener(name, read, true)
    }
  }, [armed, card])
  return places
}

export interface ApprovalDrawerProps {
  /** Independent workbench cards show their evidence and only take keys while focused. */
  presentation?: 'workbench' | 'conversation'
  emphasis?: boolean
  numberKeys?: boolean
  context?: ReactNode
  /** A personal Agent's name; its actual tool title and parameters stay visible. */
  requester?: string
  builtin?: boolean
  approvals: readonly Approval[]
  /** The tool rows of the transcript, for the words of what a request does. */
  messages: readonly Message[]
  /** Which request shows; the owner keeps it, since the composer writes to the same one. */
  index: number
  onIndex: (index: number) => void
  gateFor: (approval: Approval) => ApprovalGate
  busy: ReadonlyMap<string, string>
  statuses: ReadonlyMap<string, ApprovalStatus>
  onDecide: DecideHandler
  canRetry?: ((choice: UncertainChoice) => boolean) | undefined
  /** Reads the session from the Host again: the one step left when an unknown choice cannot be retried here. */
  onCheck?: (() => Promise<unknown>) | undefined
  /** While a note is being written for the shown request, whether rejecting will send it. */
  rejectWithNote?: boolean | undefined
  /** 更多 › 拒绝并说明…: opens the note a rejection of the shown request carries. */
  onRejectWithNote?: (() => void) | undefined
  /** A note for the shown request is being written: Esc there leaves the note and refuses nothing. */
  noting?: boolean | undefined
  onStop?: (() => void) | undefined
  onInspectSubagent?: ((subagentId: string) => void) | undefined
  /** Whether this device can widen a third-party plugin tool's persistent trust level on Mac. */
  canTrustPluginTool?: boolean | undefined
  /** Confirm a third-party plugin tool trust change on Mac and immediately allow this pending approval. */
  onTrustPluginTool?: ((approval: Approval, trust: 'session' | 'auto') => Promise<unknown> | void) | undefined
  /** Opens Settings › Devices when this device lacks a required scope. */
  onOpenDevices?: (() => void) | undefined
}

/**
 * The request the session waits on, joined to the composer and as wide as it: its title is what it asks to do, after
 * the amber glyph of its kind (a pencil for a write, a terminal for a command), with 查看改动 and the pager under it, and
 * 更多 · 拒绝 · 允许 beside it; a card on the workbench or in a conversation (red glyph when risky) sets the action in
 * words and the path as code, keeps the tool's ID behind the title's tooltip, puts 更多 at the row's leading edge and
 * folds its preview from 更多. A risky request
 * adds its red reason and the Host's sentence on a line of their own, an agent's ask the line that it is only advisory.
 * Buttons arm after 320ms, Enter does nothing, Esc refuses once and ⌘⏎ allows an ordinary request from inside the card;
 * a key's cap is drawn only while that key would do it. A routine diff unfolds in place on request; everything else
 * starts unfolded (see `opensUnfolded`), and content that hides characters never offers the broadest choices. A device
 * that may not allow sees why, under the request.
 */
export function ApprovalDrawer({
  approvals,
  messages,
  index,
  onIndex,
  gateFor,
  busy,
  statuses,
  onDecide,
  canRetry,
  onCheck,
  rejectWithNote,
  onRejectWithNote,
  noting = false,
  onStop,
  onInspectSubagent,
  canTrustPluginTool = false,
  onTrustPluginTool,
  onOpenDevices,
  presentation,
  emphasis = true,
  numberKeys = false,
  context,
  requester,
  builtin = false,
}: ApprovalDrawerProps) {
  useLocale()
  const approval = approvals[Math.min(index, approvals.length - 1)]
  if (!approval) return null
  const targetId = approval.toolCallId ? `tool:${approval.toolCallId}` : undefined
  const findTool = (rows: readonly Message[]): Message | null => {
    if (!targetId) return null
    for (const item of rows) {
      if (item.id === targetId || (approval.toolCallId && item.id.endsWith(`:${approval.toolCallId}`))) return item
      if (item.subagent) {
        const nested = findTool(item.subagent.steps)
        if (nested) return nested
      }
    }
    return null
  }
  const message = findTool(messages)
  return (
    <ApprovalPanel
      key={approval.id}
      approval={approval}
      message={message}
      position={Math.min(index, approvals.length - 1)}
      total={approvals.length}
      onIndex={onIndex}
      gate={gateFor(approval)}
      busy={busy.get(approval.id)}
      status={statuses.get(approval.id)}
      onDecide={onDecide}
      canRetry={canRetry}
      onCheck={onCheck}
      rejectWithNote={rejectWithNote}
      onRejectWithNote={onRejectWithNote}
      noting={noting}
      onStop={onStop}
      onInspectSubagent={onInspectSubagent}
      canTrustPluginTool={canTrustPluginTool}
      onTrustPluginTool={onTrustPluginTool}
      onOpenDevices={onOpenDevices}
      presentation={presentation}
      emphasis={emphasis}
      numberKeys={numberKeys}
      context={context}
      requester={requester}
      builtin={builtin}
    />
  )
}

function ApprovalPanel({
  approval,
  message,
  position,
  total,
  onIndex,
  gate,
  busy,
  status,
  onDecide,
  canRetry,
  onCheck,
  rejectWithNote,
  onRejectWithNote,
  noting,
  onStop,
  onInspectSubagent,
  canTrustPluginTool,
  onTrustPluginTool,
  onOpenDevices,
  presentation,
  emphasis,
  numberKeys,
  context,
  requester,
  builtin,
}: {
  presentation?: 'workbench' | 'conversation'
  emphasis: boolean
  numberKeys: boolean
  context?: ReactNode
  requester?: string | undefined
  builtin: boolean
  approval: Approval
  message: Message | null
  position: number
  total: number
  onIndex: (index: number) => void
  gate: ApprovalGate
  busy: string | undefined
  status: ApprovalStatus | undefined
  onDecide: DecideHandler
  canRetry?: ((choice: UncertainChoice) => boolean) | undefined
  onCheck?: (() => Promise<unknown>) | undefined
  rejectWithNote?: boolean | undefined
  onRejectWithNote?: (() => void) | undefined
  noting: boolean
  onStop?: (() => void) | undefined
  onInspectSubagent?: ((subagentId: string) => void) | undefined
  canTrustPluginTool: boolean
  onTrustPluginTool?: ((approval: Approval, trust: 'session' | 'auto') => Promise<unknown> | void) | undefined
  onOpenDevices?: (() => void) | undefined
}) {
  const phone = useViewport() === 'phone'
  const armed = useArmed(approval.id)
  const card = useRef<HTMLElement>(null)
  const places = useKeyPlaces(card, armed)
  const tool = message?.tool ?? approval.tool
  const toolName = message?.toolName ?? approval.toolName
  const headingPath = toolHeadingPath(tool)
  // Only the built-in screenshot preview carries the Host's confirmed origin. External titles stay as reported.
  const protectedCapture = builtin && toolName === 'browser_screenshot' && approval.risk === 'R2' && !approval.plugin && !approval.advisory
  const captureOrigin = / · (https?:\/\/[^\s/?#@]+)$/u.exec(approval.tool?.title ?? '')?.[1]
  const action = protectedCapture
    ? captureOrigin
      ? COPY.sendScreenshot + ' · ' + captureOrigin
      : COPY.noScreenshotOrigin
    : builtin && toolName === 'write_file' && tool?.kind === 'edit' && tool.toolTitle === '写入文件' && headingPath !== undefined
      ? COPY.writeFile(headingPath)
      : toolHeading(tool, toolName, !builtin)
  // Show the command carried by the approval in full, with its shell below and the Agent's description on hover.
  const plan = approval.plan
  const command =
    !plan && (approval.tool?.kind ?? tool?.kind) === 'execute' ? approvalCommand(approval.tool, approval.arguments) : undefined
  const what = command?.command ?? action
  const diffs = tool?.diffs ?? approval.tool?.diffs ?? []
  const path = diffs.length === 1 ? diffs[0]?.path : tool?.locations?.[0]
  const file = path?.split(/[\\/]/u).at(-1)
  // Legacy write titles are supplied by the Driver in the source language.
  const legacyWriteTitle = toolName === 'write_file' && (tool?.title === `写入 ${path}` || tool?.title === `写入文件 ${path}`)
  const fileInHeading =
    diffs.length === 1
    && !!path
    && what === action
    && (headingPath === path || (!tool?.toolTitle && (tool?.title === path || legacyWriteTitle)))
  const heading = plan
    ? approval.reason.startsWith('计划：')
      ? approval.reason
      : PLAN_COPY.heading
    : requester && !command
      ? `${requester} ${tool?.kind === 'execute' ? COPY.runCommand : tool?.kind === 'edit' && file ? COPY.editFile(file) : COPY.perform(action)}`
      : what
  const hidden = approvalHidesText(approval, action, diffs) || hasHiddenCharacters(command?.reported)
  const quietReason = presentation && approval.risk === 'R1' && !approval.advisory && !hidden && approval.reason === DEFAULT_APPROVAL_REASON
  // Against a previous file nobody could read, a count of removed lines would be made up.
  const stat = diffs.some(diff => ['unavailable', 'unknown'].includes(previousState(diff))) ? undefined : diffStat(tool)
  const running = busy !== undefined
  const uncertain = status?.uncertain
  const failure = running ? undefined : status?.failure
  const args = argumentView(approval.tool?.input ?? approval.arguments)
  const commandOnly = command && command.reported === command.command && args.kind === 'entries' && args.entries.length === 1
  const risky = gate.kind === 'R2'
  // A high-risk request's sentence is the Host's own; it stands beside the red reason, word for word.
  const reason = approval.reason === DEFAULT_APPROVAL_REASON ? COPY.needsReview : approval.reason
  const otherReason = reason && reason !== action ? reason : undefined
  const riskSentence = risky ? otherReason : undefined
  const previewReason = !quietReason && !risky ? otherReason : undefined
  const hasDetail = commandOnly ? previewReason !== undefined : args.kind !== 'empty' || otherReason !== undefined
  const hasPreview = hasDetail || diffs.length > 0
  const covered = diffs.flatMap(diff => [diff.path, diff.newText])
  const [open, setOpen] = useState(
    () =>
      presentation !== undefined
      || opensUnfolded({
        hidden,
        risky: risky || approval.risk === 'R2',
        advisory: approval.advisory === true,
        diffs: diffs.length,
        hasDetail,
      }),
  )
  const previewOpen = hasPreview && open && !uncertain
  const { reject, allow, more } = approvalChoices(
    protectedCapture && !captureOrigin ? gate.options.filter(option => !isAllow(option)) : gate.options,
  )
  const choose = (option: ApprovalOption) => {
    onDecide(approval, isAllow(option) ? 'allow' : 'reject', gate.explicit ? option.id : undefined)
  }
  // A risky request's allow is still the drawer's one clear action; hidden characters take that away.
  const primary = allow !== undefined && !hidden && uncertain === undefined
  const shortcut = primary && allowsByKey(gate, allow)
  const numbered = numberKeys && shortcut && armed && !running
  useEffect(() => {
    if (!numbered) return
    const keydown = (event: globalThis.KeyboardEvent) => {
      if (!cardTakesKeys(card.current, event.target) || event.defaultPrevented || event.repeat || event.isComposing) return
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
      if (
        event.target instanceof Element
        && event.target.closest('input, textarea, select, [contenteditable="true"], [role="dialog"], [role="menu"], .ui-popover')
      )
        return
      const option = event.key === '1' ? reject : event.key === '2' ? allow : undefined
      if (!option) return
      event.preventDefault()
      choose(option)
    }
    document.addEventListener('keydown', keydown)
    return () => document.removeEventListener('keydown', keydown)
  }, [numbered, reject, allow, approval, gate, onDecide])
  // Content that may read as something else, or a choice in doubt, keeps the broadest choices out of reach.
  const offerMore = !hidden && uncertain === undefined
  // ⌘⏎ allows only while the card is ready, and Esc refuses only then; while a note is written, Esc leaves the note.
  const escapes = armed && !running && !uncertain && !noting && reject !== undefined && (presentation !== 'workbench' || places.inCard)
  useEscapeRefuses(escapes, card, () => {
    if (reject) choose(reject)
  })
  const caps = approvalKeyCaps({ phone, shortcut: shortcut && armed && !running, escapes, ...places, rejectWithNote })
  const keys = (event: KeyboardEvent<HTMLElement>) => {
    if (running || !armed || event.defaultPrevented) return
    if (!cardTakesKeys(card.current, event.target)) return
    if (!takesKeysAt(event.target)) return
    if (shortcut && allow && isApprovalAllowKey(event.nativeEvent)) {
      event.preventDefault()
      choose(allow)
    }
  }
  const previousNotes = (['unavailable', 'unknown'] as const)
    .filter(state => diffs.some(diff => previousState(diff) === state))
    .map(state => PREVIOUS_NOTES[state]!)
  // Read the already projected diff as a document for an ordinary one-file edit. Requests with additional safety
  // information retain the ordinary card and its complete preview.
  const documentReview =
    presentation === 'workbench'
    && requester === undefined
    && approval.risk === 'R1'
    && gate.kind === 'R1'
    && !approval.advisory
    && !hidden
    && !uncertain
    && !gate.note
    && !gate.hint
    && tool?.kind === 'edit'
    && diffs.length === 1
    && previousNotes.length === 0
  const uncertainOption = uncertain && retryApprovalOption(gate, uncertain)
  const retry = uncertain && uncertainOption && canRetry?.(uncertain) !== false && (!hidden || uncertainOption.kind.endsWith('_once'))
  // Without a retry here the outcome still ends only with the Host's evidence: reading the session again shows it.
  const [checking, setChecking] = useState(false)
  const check = () => {
    if (!onCheck || checking) return
    setChecking(true)
    void onCheck()
      .catch(() => {})
      .finally(() => setChecking(false))
  }
  const offerPluginTrust = Boolean(approval.plugin && allow && !hidden && !uncertain && approval.risk === 'R2')
  const menuItems: MenuItem[] = [
    ...(reject && onRejectWithNote && !noting && !uncertain && !plan
      ? [
          {
            id: '~note',
            label: APPROVAL_COPY.rejectWithNote,
            ...(running ? { disabledReason: APPROVAL_COPY.moreBusy } : {}),
            onSelect: onRejectWithNote,
          },
        ]
      : []),
    ...(offerMore
      ? more.map(option => {
          const scope = allowScope(option, builtin, approval.toolName)
          return {
            id: option.id,
            label: optionLabel(option, gate, builtin),
            ...(scope ? { description: scope } : {}),
            ...(running ? { disabledReason: APPROVAL_COPY.moreBusy } : {}),
            onSelect: () => {
              choose(option)
            },
          }
        })
      : []),
    ...(offerPluginTrust && canTrustPluginTool && onTrustPluginTool
      ? [
          {
            id: '~trust-session',
            label: COPY.pluginTrustSessionMenu,
            ...(running ? { disabledReason: APPROVAL_COPY.moreBusy } : {}),
            onSelect: () => {
              void onTrustPluginTool(approval, 'session')
            },
          },
          {
            id: '~trust-auto',
            label: COPY.pluginTrustAutoMenu,
            ...(running ? { disabledReason: APPROVAL_COPY.moreBusy } : {}),
            onSelect: () => {
              void onTrustPluginTool(approval, 'auto')
            },
          },
        ]
      : offerPluginTrust
        ? [
            {
              id: '~trust-mac-only',
              label: COPY.pluginTrustAutoMenu,
              disabledReason: COPY.pluginTrustOnMac,
              onSelect: () => {},
            },
          ]
        : []),
    ...(previewOpen ? [{ id: '~fold', label: APPROVAL_COPY.hidePreview, onSelect: () => setOpen(false) }] : []),
    ...(onStop ? [{ id: '~stop', label: APPROVAL_COPY.stopTurn, onSelect: onStop }] : []),
  ]
  const toolId = presentation && toolName && toolName !== action ? toolName : undefined
  // The title's own words, cut where the action ends and its path begins: the action reads as words, the path as code
  // with its folder quieter. The text is the same string, only spanned.
  const titlePath =
    !command && headingPath !== undefined && heading === action && heading.endsWith(` ${headingPath}`) ? headingPath : undefined
  const titleVerb = titlePath === undefined ? undefined : heading.slice(0, heading.length - titlePath.length - 1)
  const titleCut = titlePath === undefined ? -1 : Math.max(titlePath.lastIndexOf('/'), titlePath.lastIndexOf('\\'))
  const headingHint = [
    // A long folder may be cut short in the title; the whole path stays in its tooltip.
    titleCut >= 0 ? titlePath : undefined,
    command && action !== command.reported && action !== command.command ? action : undefined,
    toolId,
  ]
    .filter((value): value is string => !!value)
    .map(escapeHiddenCharacters)
    .join('\n')
  // A work-scope device receives the location without the diff.
  const singleWriteTarget =
    headingPath !== undefined
    && (tool?.locations?.length ?? 0) <= 1
    && (fileInHeading || (diffs.length === 0 && tool?.locations?.[0] === headingPath))
  const fileReview =
    presentation === 'workbench'
    && requester === undefined
    && approval.risk === 'R1'
    && gate.kind === 'R1'
    && !approval.advisory
    && !hidden
    && !uncertain
    && !gate.note
    && !gate.hint
    && tool?.kind === 'edit'
    && toolName === 'write_file'
    && diffs.length === 0
    && singleWriteTarget
    && action === COPY.writeFile(headingPath)
  // A phone can read the known file tool in 更多 when the complete action is visible and the menu is available.
  const toolInMenu =
    presentation === 'workbench'
    && phone
    && quietReason
    && offerMore
    && !running
    && toolId === 'write_file'
    && tool?.kind === 'edit'
    && singleWriteTarget
    && action === COPY.writeFile(headingPath)
    && menuItems.length > 0
  // The glyph says what kind of decision this is; any other tool's request takes the mark of waiting.
  const kindIcon = plan
    ? ClipboardList
    : tool?.kind === 'execute'
      ? TerminalGlyph
      : tool?.kind === 'edit' || diffs.length > 0
        ? EditGlyph
        : WaitingGlyph
  // One name at every width: a quiet button with its chevron at the row's leading edge (a sheet on a phone), as tall as
  // the two decisions.
  const moreTrigger = (props: MenuTriggerProps) => (
    <Button {...props} variant="ghost" size={phone ? 'lg' : 'md'} menu className="approval-more" disabled={running}>
      {APPROVAL_COPY.moreChoices}
    </Button>
  )
  const moreMenu =
    menuItems.length > 0 ? (
      <Menu
        label={APPROVAL_COPY.moreChoices}
        className="approval-options"
        align="start"
        side="top"
        {...(toolInMenu ? { header: { title: toolId } } : {})}
        sections={[{ id: 'more', items: menuItems }]}
        trigger={moreTrigger}
      />
    ) : null
  const button = (option: ApprovalOption, variant: 'primary' | 'outline', label: string, keys: string[] | undefined): ReactNode => {
    const pressed = busy === option.id
    return (
      <Button
        key={option.id}
        variant={variant === 'primary' && !emphasis ? 'outline' : variant}
        size={phone ? 'lg' : 'md'}
        keys={keys}
        showKeys={false}
        tooltip={label === option.label ? undefined : option.label}
        loading={pressed}
        disabled={!armed || (running && !pressed)}
        onClick={() => {
          choose(option)
        }}>
        {label}
      </Button>
    )
  }
  return (
    <Drawer
      className="approval-panel"
      secure
      data-presentation={presentation}
      data-document-review={documentReview && previewOpen ? '' : undefined}
      data-file-review={fileReview ? '' : undefined}
      data-single-file={fileInHeading ? '' : undefined}
      data-risky={risky ? '' : undefined}
      data-approval-id={approval.id}
      data-risk={approval.advisory ? 'advisory' : approval.risk}
      data-arming={armed ? undefined : ''}
      label={COPY.pending}
      ref={card}
      onKeyDown={keys}>
      <div className="approval-row">
        <div className="approval-what">
          <div className="approval-title">
            <span className="approval-kind" aria-hidden="true">
              <Icon icon={kindIcon} size={16} />
            </span>
            {command ? (
              <ApprovalCommand text={heading} hint={headingHint || undefined} />
            ) : (
              <Tooltip content={headingHint || undefined}>
                {titlePath !== undefined && titleVerb !== undefined ? (
                  <span className="approval-object" data-split="" data-whole={hidden ? '' : undefined}>
                    <span className="approval-action">
                      <VisibleText text={titleVerb} />
                    </span>{' '}
                    <span className="approval-path">
                      {titleCut >= 0 && (
                        <>
                          <span className="approval-path-folder">
                            {/* A wrapped folder breaks after a separator, not inside a name. */}
                            {(titlePath.slice(0, titleCut + 1).match(/[^/\\]*[/\\]/gu) ?? []).map((part, index) => (
                              <Fragment key={index}>
                                {index > 0 && <wbr />}
                                <VisibleText text={part} />
                              </Fragment>
                            ))}
                          </span>
                          <wbr />
                        </>
                      )}
                      <span className="approval-path-name">
                        <VisibleText text={titlePath.slice(titleCut + 1)} />
                      </span>
                    </span>
                  </span>
                ) : (
                  <span className="approval-object" data-code={heading === toolName ? '' : undefined}>
                    <VisibleText text={heading} />
                  </span>
                )}
              </Tooltip>
            )}
            {stat && (
              <span className="approval-stat">
                <span className="stat-add">+{stat.add}</span>
                {stat.del > 0 && <span className="stat-del"> −{stat.del}</span>}
              </span>
            )}
            {toolId && !toolInMenu && (
              <code className="workbench-tool-name">
                <VisibleText text={toolId} />
              </code>
            )}
          </div>
          <div className="approval-meta">
            {requester && (command || heading !== what) && (
              <span>
                <VisibleText text={command ? requester : what} />
              </span>
            )}
            {command?.shell && (
              <span className="approval-shell">
                {COPY.through}
                {command.shell}
              </span>
            )}
            {context}
            {!presentation && toolName && toolName !== action && (
              <code className="tool-card-name">
                <VisibleText text={toolName} />
              </code>
            )}
            {approval.subagent && (
              <span className="approval-subagent">
                {COPY.subagent}
                <VisibleText text={approval.subagent} />
              </span>
            )}
            {onInspectSubagent && approval.subagentId && !uncertain && (
              <Button
                variant="ghost"
                size="xs"
                onClick={() => {
                  onInspectSubagent(approval.subagentId!)
                }}>
                {COPY.inspectSubagent}
              </Button>
            )}
            {hasPreview && !open && !uncertain && (
              <Button
                variant="outline"
                size="xs"
                className="approval-see"
                aria-expanded={false}
                onClick={() => {
                  setOpen(true)
                }}>
                {diffs.length > 0 ? APPROVAL_COPY.viewChange : APPROVAL_COPY.viewDetail}
              </Button>
            )}
            {total > 1 && (
              <span className="approval-pager">
                <IconButton
                  size="xs"
                  icon={ChevronLeftGlyph}
                  label={COPY.previous}
                  disabled={position === 0}
                  onClick={() => {
                    onIndex(position - 1)
                  }}
                />
                <span>{APPROVAL_COPY.drawerCount(position + 1, total)}</span>
                <IconButton
                  size="xs"
                  icon={ChevronRightGlyph}
                  label={COPY.next}
                  disabled={position === total - 1}
                  onClick={() => {
                    onIndex(position + 1)
                  }}
                />
              </span>
            )}
          </div>
        </div>
        {!uncertain && (
          <div className="approval-buttons" data-single={allow === undefined ? '' : undefined}>
            {moreMenu}
            {reject
              && button(
                reject,
                'outline',
                plan
                  ? PLAN_COPY.keepPlanning
                  : rejectWithNote === undefined
                    ? optionLabel(reject, gate, builtin)
                    : rejectWithNote
                      ? APPROVAL_COPY.rejectAndSend
                      : APPROVAL_COPY.reject,
                numbered ? (!phone && places.numeric ? ['1'] : undefined) : caps.reject,
              )}
            {allow
              && button(
                allow,
                primary ? 'primary' : 'outline',
                plan ? PLAN_COPY.go : optionLabel(allow, gate, builtin),
                numbered ? (!phone && places.numeric ? ['2'] : undefined) : caps.allow,
              )}
          </div>
        )}
      </div>
      {(risky || gate.note || hidden || previousNotes.length > 0 || gate.hint) && (
        <div className="approval-notes">
          {risky && (
            <div className="approval-clause">
              <span className="approval-clause-reason">{RISK_CLAUSE(approval.riskReason)}</span>
              {approval.plugin && (
                <span className="approval-plugin-tag">
                  <VisibleText text={COPY.pluginToolSource(approval.plugin.name)} />
                </span>
              )}
              {/* The short fact stays in sight; the Host's own sentence is one press away. */}
              {riskSentence ? (
                <Hint inline className="approval-clause-sentence" label={APPROVAL_COPY.confirmEachTime}>
                  <VisibleText text={riskSentence} />
                </Hint>
              ) : (
                <span className="approval-clause-sentence">{APPROVAL_COPY.confirmEachTime}</span>
              )}
              {offerPluginTrust && canTrustPluginTool && onTrustPluginTool && (
                <Button
                  variant="ghost"
                  size="xs"
                  className="approval-trust-quick"
                  tooltip={COPY.pluginTrustAutoTooltip}
                  loading={busy === 'trust:auto'}
                  disabled={!armed || running}
                  onClick={() => {
                    void onTrustPluginTool(approval, 'auto')
                  }}>
                  {COPY.pluginTrustAutoAction}
                </Button>
              )}
            </div>
          )}
          {protectedCapture && captureOrigin && (
            <p className="approval-reason" role="note">
              {COPY.screenshotNotice}
            </p>
          )}
          {gate.note && (
            <Hint inline className="approval-note" lead={<Icon icon={WarningGlyph} size={12} />} label={gate.note.label}>
              {gate.note.detail}
            </Hint>
          )}
          {hidden && (
            <p className="approval-warning" role="note">
              {APPROVAL_COPY.hiddenCharacters}
            </p>
          )}
          {previousNotes.map(note => (
            <p key={note} className="approval-warning" role="note">
              {note}
            </p>
          ))}
          {gate.hint && (
            <p className="approval-hint">
              <LockGlyph size={14} nonScalingStroke strokeWidth={ICON_STROKE[14]} aria-hidden="true" />
              <span>{gate.hint}</span>
              {onOpenDevices && (
                <Button variant="ghost" size="xs" className="approval-hint-action" onClick={onOpenDevices}>
                  {COPY.viewDevicePermissions}
                </Button>
              )}
            </p>
          )}
        </div>
      )}
      {previewOpen && (
        <div className="approval-preview" data-open="">
          <div className="approval-preview-inner">
            {documentReview && (
              <div className="approval-document-header">
                {fileInHeading && path && (
                  <code>
                    <VisibleText text={path} />
                  </code>
                )}
                <span>{COPY.proposed}</span>
              </div>
            )}
            {plan ? (
              <>
                <PlanText text={plan} />
                {/* Whatever else the call carries is still shown: the answer covers all of it. */}
                <ArgumentList text={approval.tool?.input ?? approval.arguments} covered={[plan]} quiet />
              </>
            ) : (
              <>
                {previewReason && (
                  <p className="approval-reason">
                    <VisibleText text={previewReason} />
                  </p>
                )}
                {!commandOnly && (
                  <ArgumentList text={approval.tool?.input ?? approval.arguments} covered={covered} quiet={diffs.length > 0} />
                )}
              </>
            )}
            <DiffView diffs={diffs} fold={phone ? FOLD_ROWS_PHONE : FOLD_ROWS} />
          </div>
        </div>
      )}
      {failure && (
        <InlineNotice tone={failure.tone} className="approval-failure">
          {failure.text}
        </InlineNotice>
      )}
      {uncertain && (
        <InlineNotice
          tone="warn"
          className="approval-uncertain"
          title={
            uncertainOption ? APPROVAL_COPY.uncertainTitle(optionLabel(uncertainOption, gate, builtin)) : APPROVAL_COPY.uncertainApproval
          }
          action={
            retry ? (
              <Button
                size="xs"
                disabled={!armed || running}
                onClick={() => {
                  onDecide(approval, uncertain.decision, uncertain.optionId, uncertain.note === undefined ? {} : { note: uncertain.note })
                }}>
                {APPROVAL_COPY.retry}
              </Button>
            ) : (
              onCheck && (
                <Button size="xs" disabled={checking} onClick={check}>
                  {APPROVAL_COPY.recheck}
                </Button>
              )
            )
          }
        />
      )}
    </Drawer>
  )
}

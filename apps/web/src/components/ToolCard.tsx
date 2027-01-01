import { BrowserLinksContext, browserTarget } from '../panel/browser/BrowserLinks.tsx'
import { Fragment, memo, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Camera, CircleDashed, FolderOpen, Images, RotateCcw, TimerOff } from 'lucide-react'
import {
  sideQuestionToolOutput,
  type Approval,
  type AttachmentRef,
  type FileDiff,
  type Message,
  type ToolDecision,
  type ToolDetail,
} from '@latch-code/protocol'
import { previousState } from '../diff.ts'
import {
  appliedDiffs,
  blockedLine,
  blockedReason,
  approvalCommand,
  commandLine,
  decisionLine,
  diffStat,
  failureReason,
  isReview,
  isScreenshot,
  ranDespite,
  rowKind,
  shownToolOutput,
  withoutToolCode,
  shownToolState,
  toolDuration,
  toolHeading,
  toolLabel,
  unrunOutcome,
  type CommandLine,
  type ShownToolState,
} from '../conversation.ts'
import { useHostNow, useTicker } from '../core/hostClock.ts'
import { argumentView, basename, formatDuration } from '../format.ts'
import { TerminalFillButton } from './TerminalFillButton.tsx'
import { PlanText } from '../composer/ApprovalDrawer.tsx'
import { ArgumentList } from './ArgumentList.tsx'
import { DiffView } from './DiffView.tsx'
import { FileChip, FileRootContext, FileSession, type FileSessionInfo } from './FileChip.tsx'
import { toolFileTargets, useKnownFiles } from './FileReferences.tsx'
import { DecisionRecord, DecisionWords } from './DecisionRecord.tsx'
import { MessageAttachments } from './MessageAttachments.tsx'
import { useHeightTransition } from '../hooks/useHeightTransition.ts'
import { JUDGED_COPY } from '../core/securityCopy.ts'
import {
  Button,
  Collapse,
  Hint,
  Icon,
  ICON_STROKE,
  StatusGlyph,
  StatusWords,
  CopyButton,
  useCopy,
  ChevronRightGlyph,
  BlockedGlyph,
  AlertGlyph,
  DiffGlyph,
  CloseGlyph,
  CheckGlyph,
  ChevronDownGlyph,
  ChevronUpGlyph,
  Tooltip,
  WarningGlyph,
} from '@latch-code/ui'
import { bypassesComputer } from '../conversation/computerBypass.ts'
import { SyntaxLine, useHighlightedTokens } from '../preview/HighlightedCode.tsx'
import { canHighlight } from '../preview/highlight-protocol.ts'
import { useSeen } from '../preview/viewportGate.ts'
import { TranscriptHydrationContext } from './transcriptHydration.ts'
import { colouredRowCount, outputGrammar, readOutputLanguage, sourceView } from './toolOutputCode.ts'
import { VisibleText } from './VisibleText.tsx'
import { stripAnsi } from '../conversation/ansi.ts'
import { AnsiText, CommandHeading, compactCommandHeading, ShellLine } from '../conversation/CommandText.tsx'
import { commandFolder, redirectedOutput, reportedFolder } from '../conversation/commandView.ts'
import { KindGlyph, type RowKind } from '../conversation/KindGlyph.tsx'
import { ToolDiffOpenContext } from '../conversation/changesLink.ts'
import { CodeSideAnswers, CodeSideTextQuestion } from '../conversation/CodeSideQuestions.tsx'
import { defineCopy, useLocale, formatNumber, plural } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    cancelled: '已取消',
    denied: '已拒绝',
    expired: '已过期',
    unknown: '结果未知',
    copyOutput: '复制输出',
    less: '收起',
    allLines: (count: number) => `展开全部 ${formatNumber(count)} 行`,
    hiddenLines: (count: number) => `${formatNumber(count)} 行已收起`,
    moreLines: (count: number) => `+${formatNumber(count)} 行`,
    copyRaw: (value1: string | number) => `复制原始命令：${value1}`,
    copiedRaw: '已复制原始命令',
    copyUnavailable: '复制不可用',
    done: '完成',
    failed: '失败',
    noOutput: '没有输出',
    noRecordedOutput: '导入的记录未包含文本输出',
    noFailureDetail: '工具未返回错误详情',
    stdout: (path: string) => `命令将标准输出重定向到 ${path}`,
    stderr: (path: string) => `命令将错误输出重定向到 ${path}`,
    both: (path: string) => `命令将标准输出和错误输出重定向到 ${path}`,
    copyCommand: '复制命令',
    outsideControl: '直接运行 Cua，没有经过「操控这台 Mac」的开关与记录',
    bypassedMac: '绕过操控这台 Mac',
    interruptedUnknown: '已中断 · 结果未知',
    interrupted: '已中断',
    screenshotTitle: '截图会发给模型服务',
    screenshotInfo: 'Agent 的截图会作为工具结果发送给模型服务。截图中仍可能包含个人信息。',
    viewPage: '查看页面',
    browserShots: (count: number) => `浏览器截图 · ${formatNumber(count)} 张`,
    deviceShots: (count: number) => `模拟器截图 · ${formatNumber(count)} 张`,
    showSteps: '查看步骤',
    hideSteps: '收起步骤',
    retry: '重试',
    fullDiff: '查看完整改动',
  },
  {
    cancelled: 'Cancelled',
    denied: 'Denied',
    expired: 'Expired',
    unknown: 'Outcome unknown',
    copyOutput: 'Copy output',
    less: 'Show less',
    allLines: (count: number) => `Show all ${plural(count, { one: '{n} line', other: '{n} lines' })}`,
    hiddenLines: (count: number) => plural(count, { one: '{n} line collapsed', other: '{n} lines collapsed' }),
    moreLines: (count: number) => plural(count, { one: '+{n} line', other: '+{n} lines' }),
    copyRaw: (value1: string | number) => `Copy original command: ${value1}`,
    copiedRaw: 'Original command copied',
    copyUnavailable: 'Can’t copy',
    done: 'Done',
    failed: 'Failed',
    noOutput: 'No output',
    noRecordedOutput: 'The imported record contains no text output',
    noFailureDetail: 'The tool returned no error details',
    stdout: (path: string) => `The command redirects standard output to ${path}`,
    stderr: (path: string) => `The command redirects standard error to ${path}`,
    both: (path: string) => `The command redirects standard output and standard error to ${path}`,
    copyCommand: 'Copy command',
    outsideControl: 'Cua ran directly, outside the Control this Mac switch and activity log.',
    bypassedMac: 'Bypassed Control this Mac',
    interruptedUnknown: 'Interrupted · Outcome unknown',
    interrupted: 'Interrupted',
    screenshotTitle: 'Screenshots go to the model service',
    screenshotInfo: 'Agent screenshots go to the model service as tool results. They may still contain personal information.',
    viewPage: 'View page',
    browserShots: (count: number) => plural(count, { one: '{n} browser screenshot', other: '{n} browser screenshots' }),
    deviceShots: (count: number) => plural(count, { one: '{n} simulator screenshot', other: '{n} simulator screenshots' }),
    showSteps: 'Show steps',
    hideSteps: 'Hide steps',
    retry: 'Retry',
    fullDiff: 'View full diff',
  },
)

type ToolState = NonNullable<Message['state']>
type ToolQuestionSource = { messageId: string; raw: string; terminal?: string | undefined }

/**
 * Words for the states a row names; a running or finished tool says it through its icon and duration instead. A call its
 * approval kept from running is not a failure: it reads by its record (「已拒绝 · 14:32」), never red, and so does one the
 * harness refused itself (拦下, who and why on the line under it).
 */
const stateWords: Partial<Record<ShownToolState, string>> = {
  get cancelled() {
    return COPY.cancelled
  },
  get rejected() {
    return COPY.denied
  },
  get expired() {
    return COPY.expired
  },
  get blocked() {
    return JUDGED_COPY.denied
  },
  get unknown() {
    return COPY.unknown
  },
}

const sameDiffs = (a: FileDiff[] | undefined, b: FileDiff[] | undefined) =>
  a === b
  || (a?.length === b?.length
    && (a ?? []).every((diff, index) => {
      const other = b![index]!
      return (
        diff.path === other.path && diff.oldText === other.oldText && diff.newText === other.newText && diff.previous === other.previous
      )
    }))
const sameActions = (a: ToolDetail['actions'], b: ToolDetail['actions']) =>
  a === b
  || (a?.length === b?.length
    && (a ?? []).every(
      (action, index) => action.kind === b![index]!.kind && action.path === b![index]!.path && action.query === b![index]!.query,
    ))
const sameDecision = (a: ToolDecision | undefined, b: ToolDecision | undefined) =>
  a === b || (a?.outcome === b?.outcome && a?.at === b?.at && a?.via === b?.via)
const sameTool = (a: ToolDetail | undefined, b: ToolDetail | undefined) =>
  a === b
  || (a !== undefined
    && b !== undefined
    && a.kind === b.kind
    && a.title === b.title
    && a.toolTitle === b.toolTitle
    && a.input === b.input
    && a.output === b.output
    && a.exitCode === b.exitCode
    && a.locations?.join('\n') === b.locations?.join('\n')
    && sameActions(a.actions, b.actions)
    && sameDiffs(a.diffs, b.diffs)
    && sameDecision(a.decision, b.decision)
    && a.judged?.outcome === b.judged?.outcome
    && a.judged?.by === b.judged?.by
    && a.judged?.reason === b.judged?.reason
    && a.blocked?.by === b.blocked?.by
    && a.blocked?.source === b.blocked?.source
    && a.blocked?.reason === b.blocked?.reason)

const PATH_KEYS = ['path', 'file', 'file_path', 'filePath']
/** How many of a command's last lines its block shows while it is folded: screen lines, because none of them wraps. */
export const COMMAND_TAIL_LINES = 5
/** A tail line is one screen line and fades out at the block's edge, so the page holds no more of it than could show. */
const TAIL_LINE_CHARS = 400

/**
 * The whole path behind a row whose object is a file's name, so the row can show where it is: the folder quieter than the
 * name. Inside one of the session's folders it is written from there; a row whose object is not a file has none.
 */
export function rowPath(
  tool: ToolDetail | undefined,
  object: string,
  session: Pick<FileSessionInfo, 'folder' | 'folders'> | undefined,
): { folder: string; name: string } | undefined {
  const diffs = tool?.diffs ?? []
  let input: string | undefined
  const view = argumentView(tool?.input)
  if (view.kind === 'entries')
    input = view.entries.find(([key, value]) => PATH_KEYS.includes(key) && value.trim() && !value.includes('\n'))?.[1]
  const acted = tool?.actions?.length === 1 ? tool.actions[0]!.path?.replace(/[\\/]+$/u, '') : undefined
  const candidates = [diffs.length === 1 ? diffs[0]!.path : undefined, tool?.locations?.[0], input, acted]
  for (const path of candidates) {
    if (!path) continue
    const name = basename(path)
    // A new file's object carries its length after its name: 「a.ts · 42 行」.
    if (object !== name && !object.startsWith(`${name} · `)) continue
    const roots = [session?.folder, ...(session?.folders ?? []).map(folder => folder.path)].filter((root): root is string => !!root)
    const root = roots.find(root => path.startsWith(root.endsWith('/') ? root : `${root}/`))
    const shown = root ? path.slice(root.length).replace(/^[\\/]+/u, '') : path
    const cut = Math.max(shown.lastIndexOf('/'), shown.lastIndexOf('\\')) + 1
    return { folder: shown.slice(0, cut), name: object }
  }
  return undefined
}

/** A command's last lines, as its folded block shows them, each cut to what one line can show; trailing blank lines say nothing. */
export function commandTail(output: string, lines = COMMAND_TAIL_LINES): string {
  const all = stripAnsi(output).replace(/\s+$/u, '').split(/\n/u)
  return all
    .slice(-lines)
    .map(line => (line.length > TAIL_LINE_CHARS ? line.slice(0, TAIL_LINE_CHARS) : line))
    .join('\n')
}

/** How long a command runs as a row before it is drawn as a well with its output's tail. */
const WELL_AFTER_MS = 1000

/** How long the tool ran, ticking every second while it runs and frozen once it settles; nothing under a second. */
function ToolTime({ message, frozen }: { message: Message; frozen: boolean }) {
  useTicker(message.state === 'running' && !frozen ? 'second' : false)
  const duration = toolDuration(message, useHostNow())
  const text = duration ? formatDuration(duration.ms, duration.live) : undefined
  if (!text) return null
  return <span className="process-time">{text}</span>
}

/** The lines an output shows before 展开全部: about a dozen, so a long one never pushes the answer away. */
const OUTPUT_LINES = 12
/** Past this many lines a settled output's box draws only its first and last lines until it is opened whole. */
const CUT_LINES = 400
const CUT_HEAD_LINES = 200
const CUT_TAIL_LINES = 100

/**
 * The first `headLines` and last `tailLines` lines of an output, and how many lie between, when any do. Cut at line
 * ends, so no colour code is split; trailing blank lines are not counted, as the box's line count does not.
 */
export function outputCut(
  text: string,
  headLines = CUT_HEAD_LINES,
  tailLines = CUT_TAIL_LINES,
): { head: string; tail: string; hidden: number } | undefined {
  let headEnd = -1
  for (let line = 0; line < headLines; line++) {
    headEnd = text.indexOf('\n', headEnd + 1)
    if (headEnd === -1) return undefined
  }
  let end = text.length
  while (end > 0 && text.charCodeAt(end - 1) === 0x0a) end--
  let tailStart = end
  for (let line = 0; line < tailLines; line++) {
    tailStart = text.lastIndexOf('\n', tailStart - 1)
    if (tailStart <= headEnd) return undefined
  }
  let hidden = 1
  for (let at = text.indexOf('\n', headEnd + 1); at !== -1 && at < tailStart; at = text.indexOf('\n', at + 1)) hidden++
  return { head: text.slice(0, headEnd), tail: text.slice(tailStart + 1), hidden }
}

/**
 * Live output keeps its newest lines in view while it streams without writing a scroll position: the box is laid out
 * from its end (column-reverse), so it stays at the bottom until the reader scrolls up inside it, and stays where the
 * reader left it after that. Settled, a long output shows its first dozen lines and opens whole; all of it stays in
 * the page, to be found and selected, except that a very long one draws only its first and last lines until it is
 * opened or in-session find is open. A command's terminal colours are kept, and its copy is the whole text without them.
 */
function ToolOutput({
  text,
  running,
  language,
  flush = false,
  question,
}: {
  text: string
  running: boolean
  language?: string
  flush?: boolean
  question?: ToolQuestionSource | undefined
}) {
  const box = useRef<HTMLDivElement>(null)
  const prepareHeight = useHeightTransition(box)
  const seen = useSeen(box)
  const source = useRef<HTMLPreElement>(null)
  const id = useId()
  const [expanded, setExpanded] = useState(false)
  const { forceMount } = useContext(TranscriptHydrationContext)
  const plain = useMemo(() => stripAnsi(text), [text])
  const lines = useMemo(() => plain.replace(/\n+$/u, '').split('\n').length, [plain])
  const long = !running && lines > OUTPUT_LINES
  const cut = useMemo(
    () => (long && !expanded && !forceMount && lines > CUT_LINES ? outputCut(text) : undefined),
    [long, expanded, forceMount, lines, text],
  )
  // The ends of an output too large to colour stay plain, as the whole of it is once opened.
  const colour = seen && (!cut || canHighlight(text))
  const draw = (part: string) => (language ? <SourceOutput text={part} language={language} enabled={colour} /> : <AnsiText text={part} />)
  return (
    <div className={`tool-output-box${flush ? ' is-flush' : ''}`}>
      <div ref={box} id={id} className={`tool-output-scroll${running ? ' is-live' : ''}${long && !expanded ? ' is-capped' : ''}`}>
        <pre ref={source} className="tool-pre tool-output">
          {cut ? (
            <>
              {draw(cut.head)}
              {/* Its words are drawn by CSS, so the text that find, selection and copy read stays the output's own. */}
              <span className="tool-output-gap" data-gap={COPY.hiddenLines(cut.hidden)} />
              {draw(cut.tail)}
            </>
          ) : (
            draw(text)
          )}
        </pre>
        {!running && <CopyButton text={plain} label={COPY.copyOutput} size="xs" className="tool-output-copy" />}
      </div>
      {question && <CodeSideTextQuestion kind="tool" {...question} source={source} answers={false} />}
      {long && (
        <button
          type="button"
          className="tool-output-more"
          aria-expanded={expanded}
          aria-controls={id}
          onClick={() => {
            prepareHeight(!expanded)
            setExpanded(!expanded)
          }}>
          {expanded ? COPY.less : COPY.allLines(lines)}
          {expanded ? (
            <ChevronUpGlyph size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} aria-hidden="true" />
          ) : (
            <ChevronDownGlyph size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} aria-hidden="true" />
          )}
        </button>
      )}
    </div>
  )
}

/** Prepare the complete output on the first expansion; a running row shows just its tail until then. */
function ReportedOutput({
  message,
  running,
  command,
  question,
}: {
  message: Message
  running: boolean
  command?: string
  question?: ToolQuestionSource | undefined
}) {
  const output = message.state === 'running' ? (message.tool?.output ?? '') : shownToolOutput(message)
  const flush = command !== undefined
  if (!output) {
    const state = shownToolState(message)
    if ((state !== 'completed' && state !== 'failed') || message.attachments?.length) return null
    const redirect = command && redirectedOutput(command)
    const text = redirect
      ? COPY[redirect.stream](redirect.path)
      : message.imported
        ? COPY.noRecordedOutput
        : state === 'failed'
          ? COPY.noFailureDetail
          : COPY.noOutput
    return (
      <p className={flush ? 'command-empty' : 'muted-line'}>
        <VisibleText text={text} />
      </p>
    )
  }
  const language = !flush && (message.state ?? 'completed') === 'completed' ? readOutputLanguage(message) : undefined
  return <ToolOutput text={output} running={running} language={language} flush={flush} question={question} />
}

function ToolFailure({ message, onRetry }: { message: Message; onRetry?: () => void }) {
  return (
    <p className="tool-failure">
      <VisibleText text={failureReason(message)} />
      {onRetry && (
        <Button size="xs" variant="ghost" icon={RotateCcw} onClick={onRetry}>
          {COPY.retry}
        </Button>
      )}
    </p>
  )
}

function ToolFiles({ message, settled, rootId }: { message: Message; settled: boolean; rootId?: string }) {
  const files = useKnownFiles(toolFileTargets(message), settled, rootId)
  if (files.length === 0) return null
  return (
    <p className="tool-files">
      {files.map(path => (
        <FileChip key={path} path={path} />
      ))}
    </p>
  )
}

/**
 * A file's text as a read reported it: plain until its tokens arrive, and the same characters afterwards, so colour lands
 * without moving anything. An agent's line numbers and wrapper lines stay out of the grammar.
 */
const SourceOutput = memo(function SourceOutput({ text, language, enabled }: { text: string; language: string; enabled: boolean }) {
  const view = useMemo(() => sourceView(text), [text])
  const grammar = useMemo(() => outputGrammar(text, language), [text, language])
  const tokens = useHighlightedTokens(view.body, grammar, enabled)
  return useMemo(() => {
    if (!tokens) return <VisibleText text={view.text} />
    const count = colouredRowCount(view.rows, tokens)
    const coloured = view.rows.slice(0, count)
    const rest = view.rows.slice(count)
    return (
      <>
        {coloured.map((row, index) => (
          <Fragment key={index}>
            {row.gutter && (
              <span className="syn-comment">
                <VisibleText text={row.gutter} />
              </span>
            )}
            <SyntaxLine text={row.text} tokens={row.line === undefined ? undefined : tokens[row.line]} />
            {index < view.rows.length - 1 && '\n'}
          </Fragment>
        ))}
        {rest.length > 0 && <VisibleText text={rest.map(row => row.gutter + row.text).join('\n')} />}
      </>
    )
  }, [tokens, view])
})

/** The wrapper a command came in, by its program's name; pressing it copies the line exactly as the agent reported it. */
function ShellTag({ shell, reported }: { shell: string; reported: string }) {
  const { state, copy } = useCopy()
  return (
    <button
      type="button"
      className="command-shell"
      title={reported}
      aria-label={COPY.copyRaw(reported)}
      onClick={() => {
        void copy(reported)
      }}>
      {state === 'copied' ? COPY.copiedRaw : state === 'failed' ? COPY.copyUnavailable : shell.split('/').at(-1)}
    </button>
  )
}

const sessionRoots = (session: Pick<FileSessionInfo, 'folder' | 'folders'> | undefined): string[] =>
  [session?.folder, ...(session?.folders ?? []).map(folder => folder.path)].filter((root): root is string => !!root)

/**
 * What a command did, on one surface the way a terminal shows it: the folder when it is not the project's, the command the
 * agent meant (a shell wrapper's quoting undone) coloured as shell, its output in its own colours, and at its foot how it
 * ended (how long it took stays on the row), with copy and 填入终端. A wrapper it came in is named there; the reported line copies whole.
 * The `$` line is drawn only when the row above could not show the command whole: cut short, or on several lines.
 */
function CommandEvidence({
  line,
  showLine,
  folder,
  state,
  settled,
  running,
  outputMessage,
  question,
}: {
  line: CommandLine
  showLine: boolean
  folder: string | undefined
  state: ShownToolState
  settled: boolean
  running: boolean
  outputMessage: Message | null
  question: ToolQuestionSource | undefined
}) {
  const ended =
    state === 'completed' ? (
      <span className="command-ended is-ok">
        <CheckGlyph size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} aria-hidden="true" />
        {COPY.done}
      </span>
    ) : state === 'failed' ? (
      <span className="command-ended is-failed">
        <CloseGlyph size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} aria-hidden="true" />
        {COPY.failed}
      </span>
    ) : null
  return (
    <div className="command-evidence">
      {folder && (
        <p className="command-folder" title={folder}>
          <FolderOpen size={12} strokeWidth={ICON_STROKE[12]} aria-hidden="true" />
          <VisibleText text={folder} />
        </p>
      )}
      {showLine && (
        <pre className="command-line" title={line.shell ? line.reported : undefined}>
          <span className="command-dollar" aria-hidden="true">
            ${' '}
          </span>
          <ShellLine command={line.command} wraps />
        </pre>
      )}
      {outputMessage && <ReportedOutput message={outputMessage} running={running} command={line.command} question={question} />}
      {settled && (
        <div className="command-foot">
          {ended}
          {line.shell && <ShellTag shell={line.shell} reported={line.reported} />}
          <span className="process-fill" />
          <CopyButton text={line.command} label={COPY.copyCommand} size="xs" />
          <TerminalFillButton command={line.command} />
        </div>
      )}
    </div>
  )
}

/** A tool edit stays compact in the transcript and opens the file's full diff in the side panel when one is available. */
function ToolDiff({ diffs, messageId, rootId }: { diffs: FileDiff[]; messageId?: string; rootId?: string }) {
  const openToolDiff = useContext(ToolDiffOpenContext)
  const [full, setFull] = useState(false)
  const canOpenSidePanel = openToolDiff !== null && messageId !== undefined
  const source = messageId ? { toolSource: { messageId } } : {}
  if (full || (!canOpenSidePanel && diffs.length > 1)) return <DiffView diffs={diffs} mode="full" {...source} />
  return (
    <DiffView
      diffs={diffs}
      mode="compact"
      {...source}
      fileActions={(diff, index) => (
        <Button
          size="xs"
          variant="ghost"
          icon={DiffGlyph}
          onClick={() => {
            if (canOpenSidePanel) openToolDiff({ messageId, diffIndex: index, diff, ...(rootId ? { rootId } : {}) })
            else setFull(true)
          }}>
          {COPY.fullDiff}
        </Button>
      )}
    />
  )
}

/**
 * One tool call as a work row on the turn's rail: its kind's glyph, the verb, the object (a file's path in mono with its
 * folder quieter than its name), the lines it changed, and at the row's end its state (a spinner while it runs, a red ✕
 * when it failed) and its duration under the pointer. A command whose command line is known shows the command a shell
 * wrapper carried, with the first program accented (the reported line in its tooltip). Settled, it is a row like any other and its
 * output opens with it. A running, interrupted or unknown command previews its last lines, with a caret only while running.
 * A failed command shows its reason and any retry action inside its details. Opening a row
 * shows what it did under its words: the diff this call reported, a command's evidence, or its arguments and output.
 * A pending approval is decided in the drawer above the composer; here the row only says what it is.
 */
export const ToolCard = memo(
  function ToolCard({
    message,
    approval,
    onRetry,
    frozen = false,
    inline = false,
    imagesGrouped = false,
  }: {
    message: Message | null
    approval?: Approval
    /** Resends the turn; present when this device may, on the latest turn. */
    onRetry?: () => void
    /** Nothing is known to move: the connection is down, so the row stops spinning and ticking. */
    frozen?: boolean
    /** A step of a subagent: a command stays a row there, under its name, and is not a block of its own. */
    inline?: boolean
    /** The pictures and their disclosure are already shown once above these calls. */
    imagesGrouped?: boolean
  }) {
    useLocale()
    const bodyId = useId()
    const tailRef = useRef<HTMLPreElement>(null)
    const session = useContext(FileSession)
    const state: ToolState = message?.state ?? (approval ? 'awaiting-approval' : 'completed')
    const facts = message ? { ...message, state } : undefined
    // What the row says: a call its approval kept from running reads by how the approval ended. A call that started
    // keeps its own state whatever its record says (an agent's ask is advisory).
    const shown: ShownToolState = facts ? shownToolState(facts) : state
    const unrun = facts ? unrunOutcome(facts) : undefined
    const contradicted = facts ? ranDespite(facts) : undefined
    const decision = message?.tool?.decision
    const tool = message?.tool ?? approval?.tool
    const toolName = message?.toolName ?? approval?.toolName ?? ''
    const title = toolHeading(tool, toolName)
    const label = toolLabel({ tool, toolName, state })
    // A command its Harness classified as reads, listings or searches is drawn as one of those rows.
    const kind = rowKind({ tool, toolName, state })
    const diffs = message && !approval ? appliedDiffs(message) : []
    const running = state === 'running' && !frozen
    const [expanded, setExpanded] = useState(false)
    const applied = diffs.length > 0
    const newFile = diffs.length === 1 && previousState(diffs[0]!) === 'none'
    // A new file says its length in its words; its added lines would only repeat that.
    const stat = useMemo(() => (applied && !newFile ? diffStat(tool) : undefined), [applied, newFile, tool])
    const open = !approval && expanded
    const showOutput = message !== null && state !== 'awaiting-approval' && state !== 'queued'
    // In the desktop app, the files a finished tool read or wrote become path chips once the Host says they are files.
    const input = argumentView(tool?.input)
    const browserLinks = useContext(BrowserLinksContext)
    const pageId =
      message
      && !approval
      && !inline
      && browserTarget(toolName, input.kind === 'entries' ? input.entries.find(([key]) => key === 'tabId')?.[1] : undefined, message.text)
    const linked = pageId ? browserLinks?.tabs.get(pageId) : undefined
    const folder = input.kind === 'entries' ? input.entries.find(([key]) => key === 'folder')?.[1] : undefined
    const rootId = folder && /^[A-Za-z0-9_-]{1,32}$/u.test(folder) ? folder : undefined
    const failed = shown === 'failed'
    const failedCommand = failed && kind === 'execute'
    const block = shown === 'blocked' ? tool?.blocked : undefined
    const wholeReason = block ? blockedReason(block) : undefined
    const judged = tool?.judged
    const review = isReview(tool)
    // Show a known command in place of the verb and object used by other work rows.
    const command = kind === 'execute' && label.mono && label.verb !== undefined && !review && !inline
    const line = kind === 'execute' && label.mono && label.verb !== undefined ? commandLine(tool) : undefined
    const object = label.object
    const abbreviated =
      command && !approval && state !== 'awaiting-approval' && state !== 'queued' && line?.command === object
        ? compactCommandHeading(object)
        : undefined
    // What an opened command shows: its line, or a command on several lines whole, as its approval card would.
    const evidence = review ? undefined : (line ?? (kind === 'execute' ? approvalCommand(tool) : undefined))
    const cwd = evidence ? reportedFolder(input) : undefined
    // Whether the row shows the command whole: it is the row's object, on one line, and not cut at the row's end.
    const objectRef = useRef<HTMLSpanElement>(null)
    const trayRef = useRef<HTMLDivElement>(null)
    const prepareTray = useHeightTransition(trayRef)
    const [cut, setCut] = useState(false)
    const headed = evidence !== undefined && !abbreviated && object === evidence.command && !evidence.command.includes('\n')
    const syncCut = () => {
      const element = objectRef.current
      if (headed && element) setCut(element.scrollWidth > element.clientWidth + 1)
    }
    useLayoutEffect(() => {
      const element = objectRef.current
      if (!open || !headed || !element) return undefined
      const measure = () => {
        setCut(element.scrollWidth > element.clientWidth + 1)
      }
      measure()
      const observer = new ResizeObserver(measure)
      observer.observe(element)
      return () => {
        observer.disconnect()
      }
    }, [open, headed, object])
    // Most commands end within a moment: one drawn as a well and then as a row again moved every row under it twice.
    // A running command is a row first, and a well once the Host's clock says it has run a second.
    const now = useHostNow()
    const ranMs = command && state === 'running' && message?.startedAt !== undefined ? toolDuration(message, now)?.ms : undefined
    const wellIn = ranMs === undefined ? 0 : Math.max(0, WELL_AFTER_MS - ranMs)
    const rowId = message?.id
    const [waitedFor, setWaitedFor] = useState<string>()
    useEffect(() => {
      if (wellIn <= 0) return undefined
      const timer = setTimeout(() => {
        setWaitedFor(rowId)
      }, wellIn)
      return () => {
        clearTimeout(timer)
      }
    }, [wellIn, rowId])
    const brief = wellIn > 0 && waitedFor !== rowId
    const well = command && ((state === 'running' && !brief) || shown === 'interrupted' || shown === 'unknown')
    const swapsTail = well && Boolean(tool?.output)
    // A judgement's words, once its call settled: the review's verdict, or that the call ran without an ask.
    // Latch 内置's own judgement says 放行 only; a call its model left to the person reads as the person's decision.
    const judgedWords =
      judged
      && (state === 'completed' || state === 'failed')
      && !(state === 'failed' && judged.outcome === 'unasked')
      && !(judged.own && judged.outcome !== 'approved')
        ? JUDGED_COPY[judged.outcome]
        : undefined
    // The verb says the kind; the glyph at the row's end says only a state the words do not already make plain.
    const glyph = failed ? (
      <CloseGlyph className="process-failed" size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} />
    ) : shown === 'interrupted' || shown === 'unknown' ? (
      <AlertGlyph className="process-unknown" size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} />
    ) : shown === 'cancelled' || shown === 'rejected' || shown === 'blocked' ? (
      <BlockedGlyph size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} />
    ) : shown === 'expired' ? (
      <TimerOff size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} />
    ) : state === 'queued' ? (
      <CircleDashed size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} />
    ) : null
    // The row's tooltip: the call's full heading when the row shortens it, a titled tool's ID, and an allowance's record.
    const tooltip = [
      title !== (abbreviated ?? object) ? title : undefined,
      line && line.reported !== title && line.reported !== (abbreviated ?? object) ? line.reported : undefined,
      tool?.toolTitle && toolName && toolName !== label.object ? toolName : undefined,
      decision?.outcome === 'allowed' ? decisionLine(decision, 0).full : undefined,
      // Latch 内置's model judged this call: who decided and why.
      judged?.own ? [JUDGED_COPY.ownBrief(judged.outcome, judged.reason).label, judged.reason].filter(Boolean).join('：') : undefined,
    ]
      .filter(Boolean)
      .join('\n')
    // Who decided a call no person was asked about: a few words in the opened row, the whole note behind ⓘ.
    const judgedNote = block
      ? block.source === 'model'
        ? JUDGED_COPY.reviewBrief(block.by)
        : JUDGED_COPY.ruleBrief(block.by)
      : judged?.own
        ? JUDGED_COPY.ownBrief(judged.outcome, judged.reason)
        : judged && (review || judgedWords)
          ? review
            ? JUDGED_COPY.reviewBrief(judged.by)
            : JUDGED_COPY.unaskedBrief(judged.by)
          : undefined
    const path = label.mono ? undefined : rowPath(tool, label.object, session)
    // A state change the page saw happen: the spinner and the result icon cross-fade and the new words fade in.
    const glyphKind: RowKind = review ? 'other' : newFile ? 'new' : applied ? 'edit' : kind
    const heading = (
      <>
        {linked?.icon ? (
          <span className="kind-glyph" aria-hidden="true">
            <img alt="" src={linked.icon} width={14} height={14} />
          </span>
        ) : (
          <KindGlyph kind={linked ? 'fetch' : glyphKind} />
        )}
        <StatusWords state={label.verb ? 'row' : 'title'} className="process-label">
          {label.verb ? <span className={command ? 'process-verb sr-only' : 'process-verb'}>{label.verb}</span> : null}
          {path ? (
            <span className="process-object is-path">
              {path.folder && (
                <span className="process-folder">
                  <VisibleText text={path.folder} />
                </span>
              )}
              <span className="process-name">
                <VisibleText text={path.name} />
              </span>
            </span>
          ) : (
            <span ref={objectRef} className={label.mono ? 'process-object is-mono' : 'process-object'}>
              {abbreviated && '… '}
              {(line && line.command === object) || (command && label.more) ? (
                <CommandHeading command={abbreviated ?? object} />
              ) : (
                <VisibleText text={object} />
              )}
            </span>
          )}
          {label.more !== undefined && <span className="process-more">{COPY.moreLines(label.more)}</span>}
        </StatusWords>
        {stat && (
          <span className="process-stat">
            <span className="stat-add">+{stat.add}</span> <span className="stat-del">−{stat.del}</span>
          </span>
        )}
        {kind === 'execute' && bypassesComputer(evidence?.command ?? object) && (
          <Tooltip content={COPY.outsideControl}>
            <span className="process-bypass" data-computer-bypass="" tabIndex={0} aria-label={COPY.bypassedMac}>
              <Icon icon={WarningGlyph} size={12} />
            </span>
          </Tooltip>
        )}
      </>
    )
    const primaryStateWords =
      stateWords[shown] ?? (shown === 'interrupted' ? (state === 'failed' ? COPY.interruptedUnknown : COPY.interrupted) : undefined)
    // Auto/model-judged tiers without per-call verdicts mark every call `unasked`; reveal that label only on hover/focus.
    const hoverRevealState =
      state !== 'awaiting-approval'
      && !(decision && unrun)
      && primaryStateWords === undefined
      && judged?.outcome === 'unasked'
      && judgedWords !== undefined
    const stateSlot = (
      <StatusWords
        state={shown}
        className={`tool-card-state state-${shown}`}
        // A result that is unknown looks the same under every customisation (tokens.css).
        data-lock={shown === 'unknown' || shown === 'interrupted' ? '' : undefined}
        data-hover-reveal={hoverRevealState ? '' : undefined}>
        {/* An allowance is on record in the row's tooltip; the slot says only a call its approval kept from running. */}
        {state === 'awaiting-approval' ? null : decision && unrun ? (
          <DecisionWords decision={decision} />
        ) : failedCommand ? (
          <>
            {COPY.failed}
            {judgedWords && <span className="tool-card-state">{judgedWords}</span>}
          </>
        ) : (
          (primaryStateWords ?? judgedWords)
        )}
      </StatusWords>
    )
    // Only what the tool itself reported is output: a command's plain-text form is not.
    const tail = well && !open && tool?.output ? commandTail(withoutToolCode(tool.output)) : ''
    const rawQuestionOutput = message && !inline && (open || tail) ? sideQuestionToolOutput(message) : undefined
    const question =
      message && rawQuestionOutput
        ? { messageId: message.id, raw: rawQuestionOutput, terminal: sideQuestionToolOutput(message, 'terminal') }
        : undefined
    const failure = failed && message && <ToolFailure message={message} onRetry={onRetry} />
    return (
      <FileRootContext.Provider value={rootId}>
        <article
          className={`tool-card tool-${shown}${command ? ' is-command' : ''}${well ? ' is-block' : ''}`}
          data-kind={newFile ? 'new' : kind}
          data-open={open ? '' : undefined}
          {...(message ? { 'data-message-id': message.id } : {})}>
          <div ref={trayRef} className="tool-tray" data-browser-link={linked ? '' : undefined}>
            <button
              type="button"
              className="tool-card-header"
              aria-expanded={open}
              aria-controls={bodyId}
              title={tooltip || undefined}
              onClick={() => {
                syncCut()
                if (swapsTail) prepareTray(!open)
                setExpanded(!open)
              }}>
              {heading}
              <ChevronRightGlyph className="process-chevron" size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} aria-hidden="true" />
              <span className="process-fill" />
              <span className="process-end">
                {message && <ToolTime message={message} frozen={frozen} />}
                <StatusGlyph className="tool-card-icon" running={running} state={shown}>
                  {glyph}
                </StatusGlyph>
                {stateSlot}
              </span>
            </button>
            {linked && pageId && browserLinks && (
              <Button
                size="xs"
                variant="outline"
                className="browser-page-link"
                onClick={() => browserLinks.open(pageId)}
                tooltip={linked.host || undefined}>
                {linked.host && <bdi dir="ltr">{linked.host}</bdi>}
                {COPY.viewPage}
              </Button>
            )}
            {/* The folded tail repeats the output the opened body holds whole, so find and readers take it from there. */}
            {tail && (
              <pre ref={tailRef} className="command-tail" aria-hidden="true">
                <VisibleText text={tail} />
                {running && <span className="command-caret" />}
              </pre>
            )}
            {tail && question && <CodeSideTextQuestion kind="tool" {...question} source={tailRef} answers={false} />}
            {!imagesGrouped && message?.attachments?.length ? (
              isScreenshot(message) ? (
                <ToolImages attachments={message.attachments} />
              ) : (
                // Drawn and opened as the image tool's: at its own size, stepping with the turn's other pictures.
                <div className="tool-images">
                  <MessageAttachments attachments={message.attachments} output inline />
                </div>
              )
            ) : null}
            {block && (
              <p className="tool-block-line">
                <VisibleText text={blockedLine(block)} />
              </p>
            )}
            {!failedCommand && failure}
            <Collapse
              id={bodyId}
              open={open}
              lazy
              immediate={swapsTail}
              onReveal={() => {
                syncCut()
                if (swapsTail) prepareTray(true)
                setExpanded(true)
              }}>
              <div className="tool-card-body">
                {failedCommand && failure}
                {evidence && (
                  <CommandEvidence
                    line={evidence}
                    showLine={!headed || cut}
                    folder={commandFolder(cwd, sessionRoots(session))}
                    state={shown}
                    settled={state !== 'awaiting-approval' && state !== 'queued'}
                    running={running}
                    outputMessage={showOutput ? message : null}
                    question={question}
                  />
                )}
                {applied && <ToolDiff diffs={diffs} {...(message ? { messageId: message.id } : {})} {...(rootId ? { rootId } : {})} />}
                {!applied && message && (
                  <ToolFiles message={message} settled={state === 'completed' || state === 'failed'} rootId={rootId} />
                )}
                {wholeReason && (
                  <p className="tool-block-reason">
                    <VisibleText text={wholeReason} />
                  </p>
                )}
                {judgedNote && (
                  <Hint inline className="tool-judged-note" label={judgedNote.label}>
                    {judgedNote.detail}
                  </Hint>
                )}
                {/* A review's input is the agent's whole event, its status still the one it began with: its own words say it. */}
                {/* A command shown without its wrapper keeps the reported line here, whole. */}
                {/* What else a call was given; a command's line and folder are shown above. */}
                {tool?.plan && <PlanText text={tool.plan} />}
                {!review && !applied && (
                  <ArgumentList
                    text={tool?.input}
                    covered={[...(evidence ? [evidence.reported, cwd ?? ''] : [label.object]), ...(tool?.plan ? [tool.plan] : [])]}
                    quiet
                  />
                )}
                {showOutput && !applied && !evidence && <ReportedOutput message={message} running={running} question={question} />}
              </div>
            </Collapse>
          </div>
          {message && !inline && <CodeSideAnswers match={anchor => anchor.kind === 'tool' && anchor.messageId === message.id} />}
          {/* A call the agent reports as run after it was not allowed: one line under the row says so. */}
          {contradicted && <DecisionRecord decision={contradicted} />}
        </article>
      </FileRootContext.Provider>
    )
  },
  (a, b) =>
    a.approval === b.approval
    && a.onRetry === b.onRetry
    && a.frozen === b.frozen
    && a.inline === b.inline
    && a.imagesGrouped === b.imagesGrouped
    && (a.message === b.message
      || (a.message !== null
        && b.message !== null
        && a.message.id === b.message.id
        && a.message.text === b.message.text
        && a.message.state === b.message.state
        && a.message.imported === b.message.imported
        && a.message.toolName === b.message.toolName
        && a.message.createdAt === b.message.createdAt
        && a.message.startedAt === b.message.startedAt
        && a.message.completedAt === b.message.completedAt
        && a.message.attachments === b.message.attachments
        && sameTool(a.message.tool, b.message.tool))),
)

function ToolImages({ attachments, children }: { attachments: AttachmentRef[]; children?: ReactNode }) {
  return (
    <div className="tool-images">
      <MessageAttachments attachments={attachments} output />
      <Hint className="tool-images-note" lead={<Icon icon={Camera} size={12} />} label={COPY.screenshotTitle}>
        {COPY.screenshotInfo}
      </Hint>
      {children}
    </div>
  )
}

/** Show the pictures first. Find and message jumps still reach the original tool rows through both disclosures. */
export function ScreenshotGroup({ messages, frozen }: { messages: Message[]; frozen: boolean }) {
  useLocale()
  const galleryId = useId()
  const detailsId = useId()
  const [open, setOpen] = useState(true)
  const [details, setDetails] = useState(false)
  const pictures = messages.flatMap(message => message.attachments ?? [])
  const title = messages[0]!.toolName === 'device_screenshot' ? COPY.deviceShots(pictures.length) : COPY.browserShots(pictures.length)
  return (
    <div className="reads-row screenshot-group">
      <button
        type="button"
        className="process-row screenshot-toggle"
        aria-expanded={open}
        aria-controls={galleryId}
        onClick={() => setOpen(!open)}>
        <span className="kind-glyph" aria-hidden="true">
          <Icon icon={Images} size={14} />
        </span>
        <span className="process-label">
          <span className="process-object">{title}</span>
        </span>
        <ChevronRightGlyph className="process-chevron" size={12} nonScalingStroke strokeWidth={ICON_STROKE[12]} aria-hidden="true" />
      </button>
      <Collapse id={galleryId} open={open} onReveal={() => setOpen(true)}>
        <ToolImages attachments={pictures}>
          <Button
            className="screenshot-details-toggle"
            variant="ghost"
            size="xs"
            aria-expanded={details}
            aria-controls={detailsId}
            onClick={() => setDetails(!details)}>
            {details ? COPY.hideSteps : COPY.showSteps}
          </Button>
        </ToolImages>
        <Collapse id={detailsId} open={details} onReveal={() => setDetails(true)}>
          <div className="reads-rows">
            {messages.map(message => (
              <ToolCard key={message.id} message={message} frozen={frozen} imagesGrouped />
            ))}
          </div>
        </Collapse>
      </Collapse>
    </div>
  )
}

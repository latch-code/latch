import { quotedExcerpt } from '../composer/quotedExcerpt.ts'
import {
  HANDOFF_LIMITS,
  candidateResultRequestId,
  isBackingSession,
  type AppSnapshot,
  type FileMention,
  type Handoff,
  type HandoffCreate,
  type HandoffEvidence,
  type HandoffMaterial,
  type HandoffReturn,
  type HandoffReturnScope,
  type HandoffSummary,
  type Message,
  type PersonalAgentChat,
  type TaskSummary,
  type DataScope,
  readsProjectFiles,
} from '@latch-code/protocol'
import { ApiError, isUncertain, MessageError } from '../core/api.ts'
import { defineCopy, formatNumber } from '../core/i18n.ts'
import { computerName } from '../core/securityCopy.ts'

const COPY = defineCopy(
  {
    noReturn: '不交回',
    summary: '结论',
    withEvidence: '加证据',
    noReturnLine: '不回到这里',
    returnLine: '交回到这个会话',
    noReturnFact: '代码会话照常运行，结果不回到这里；在那边用「结束交接」收尾。',
    summaryFact: '代码会话结束后，由你在那边把结论交回这个会话。',
    evidenceFact: '代码会话结束后，由你在那边把结论连同选中的文件与消息交回这个会话，各带链接。',
    selection: (value1: string | number) => `选中的文字 · ${value1}`,
    userMessage: '你的消息',
    agentReply: 'Agent 的回复',
    chipProblem: (label: string, problem: string) => `「${label}」${problem}`,
    pinning: '正在固定材料的版本',
    materialsLimit: (value1: string | number) => `材料最多 ${value1} 项`,
    noHash: '这个页面不能核对文件版本，请用 HTTPS 或这台电脑上的 Latch 打开。',
    empty: '选一项材料或写下要求',
    chooseExisting: '选一个已有会话',
    chooseHarness: '先选 Harness',
    newWorktree: '新工作树里没有选定的文件版本：去掉文件，或改用当前文件夹',
    requirementsLimit: (value1: string | number) => `要求最多 ${value1} KB`,
    acceptanceLimit: (value1: string | number) => `验收标准最多 ${value1} 字`,
    selectionLimit: (value1: string | number) => `选中的文字合计最多 ${value1} KB`,
    unknown: (computer: string) => `已发出，${computer} 没有回答；重试不会多建一个会话。`,
    failed: '没有交接，请重试。',
    starting: '正在开始',
    started: '已开始',
    working: '代码会话在做',
    statusUnknown: '结果未知',
    startFailed: '没有开始',
    returned: '已交回',
    withdrawn: '已撤回',
    closed: '已结束',
    untitled: '未命名会话',
    message: '消息',
    reply: '回复',
    withheld: '无权查看',
    codeMessage: '代码会话里的一条消息',
  },
  {
    noReturn: 'No return',
    summary: 'Summary',
    withEvidence: 'With evidence',
    noReturnLine: 'No result returns here',
    returnLine: 'Return to this session',
    noReturnFact: 'The code session runs as usual. Use “End handoff” there to finish without returning a result.',
    summaryFact: 'When the code session finishes, return its summary from that session.',
    evidenceFact: 'When the code session finishes, return its summary with links to selected files and messages.',
    selection: (value1: string | number) => `Selected text · ${value1}`,
    userMessage: 'Your message',
    agentReply: 'Agent reply',
    chipProblem: (label: string, problem: string) => `“${label}” · ${problem}`,
    pinning: 'Pinning material versions',
    materialsLimit: (value1: string | number) => `Up to ${value1} materials`,
    noHash: "This page can't verify file versions. Open it over HTTPS or in Latch on this computer.",
    empty: 'Select a material or enter requirements',
    chooseExisting: 'Choose an existing session',
    chooseHarness: 'Choose a Harness first',
    newWorktree: "The new worktree doesn't have the selected file versions. Remove the files or use the current folder.",
    requirementsLimit: (value1: string | number) => `Requirements can be up to ${value1} KB`,
    acceptanceLimit: (value1: string | number) => `Acceptance criteria can be up to ${value1} characters`,
    selectionLimit: (value1: string | number) => `Selected text can total up to ${value1} KB`,
    unknown: (computer: string) => `No answer from ${computer}. Retrying won't create a duplicate session.`,
    failed: 'Handoff failed. Try again.',
    starting: 'Starting',
    started: 'Started',
    working: 'Code session working',
    statusUnknown: 'Outcome unknown',
    startFailed: "Couldn't start",
    returned: 'Returned',
    withdrawn: 'Withdrawn',
    closed: 'Closed',
    untitled: 'Untitled session',
    message: 'Message',
    reply: 'Reply',
    withheld: 'Unavailable to this device',
    codeMessage: 'Message in the code session',
  },
)

/** 交回: what the target may hand back. The Host keeps three scopes, so the page offers three. */
export const RETURN_SCOPES: ReadonlyArray<{ value: HandoffReturnScope; label: string }> = [
  {
    value: 'none',
    get label() {
      return COPY.noReturn
    },
  },
  {
    value: 'summary',
    get label() {
      return COPY.summary
    },
  },
  {
    value: 'summary-and-evidence',
    get label() {
      return COPY.withEvidence
    },
  },
]

/** Where the result goes, in a few words beside the choice. */
export const SCOPE_LINES: Record<HandoffReturnScope, string> = {
  get none() {
    return COPY.noReturnLine
  },
  get summary() {
    return COPY.returnLine
  },
  get 'summary-and-evidence'() {
    return COPY.returnLine
  },
}

/** The fact behind each scope's ⓘ. */
export const SCOPE_FACTS: Record<HandoffReturnScope, string> = {
  get none() {
    return COPY.noReturnFact
  },
  get summary() {
    return COPY.summaryFact
  },
  get 'summary-and-evidence'() {
    return COPY.evidenceFact
  },
}

/** 「交回：结论」 in a few words, for lines that only say what was agreed. */
export const scopeWords = (scope: HandoffReturnScope) => RETURN_SCOPES.find(item => item.value === scope)?.label ?? scope

const fileKey = (file: FileMention) => `${file.root}\u0000${file.path}`
export const fileName = (file: FileMention) => file.path.split('/').at(-1) ?? file.path

/** Files a session names: what the person mentioned and what its turns wrote, once each, deleted ones left out. */
export function sessionFiles(messages: readonly Message[]): FileMention[] {
  const seen = new Map<string, FileMention>()
  for (const message of messages) {
    for (const ref of message.fileRefs ?? [])
      if (!ref.directory && !seen.has(fileKey(ref))) seen.set(fileKey(ref), { root: ref.root, path: ref.path })
    for (const change of message.outputs ?? [])
      if (change.change !== 'deleted' && !seen.has(fileKey(change))) seen.set(fileKey(change), { root: change.root, path: change.path })
  }
  return [...seen.values()]
}

/** One line of a message, for a chip or a checklist row. */
export function messageLine(text: string, max = 40): string {
  const line =
    text
      .split('\n')
      .map(part => part.trim())
      .find(Boolean) ?? ''
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

export class HandoffMessageError extends MessageError {
  constructor(copy: () => string) {
    super('')
    Object.defineProperty(this, 'message', { configurable: true, get: copy })
  }
}

/**
 * A chip of 材料. A message or file chip is pinned to the version it had when chosen, by SHA-256 of its text or bytes;
 * `pinning` while that is computed, `failed` when it could not be read.
 */
export type MaterialChip =
  | { key: string; kind: 'text'; text: string }
  | {
      key: string
      kind: 'message'
      messageId: string
      role: 'user' | 'assistant'
      line: string
      hash?: string
      problem?: string | (() => string)
    }
  | { key: string; kind: 'file'; file: FileMention; hash?: string; problem?: string | (() => string) }

export const chipKey = {
  text: (index: number) => `text:${index}`,
  message: (id: string) => `message:${id}`,
  file: (file: FileMention) => `file:${fileKey(file)}`,
}

export function chipLabel(chip: MaterialChip): string {
  if (chip.kind === 'text') return COPY.selection(messageLine(chip.text, 24))
  if (chip.kind === 'message') return `${chip.role === 'user' ? COPY.userMessage : COPY.agentReply} · ${chip.line}`
  return fileName(chip.file)
}

/** More Agent replies than this read as one row with their count; the materials themselves are unchanged. */
export const REPLY_ROWS = 3

/**
 * The Agent replies among the chips when there are enough to read as one row, with whether that row must stay open
 * because one of them blocks sending (could not be read, or changed since it was chosen). Undefined: show every chip.
 */
export function replyGroup(
  chips: readonly MaterialChip[],
  changed: readonly string[] = [],
): { keys: Set<string>; open: boolean; pinning: boolean } | undefined {
  const replies = chips.filter(chip => chip.kind === 'message' && chip.role === 'assistant')
  if (replies.length <= REPLY_ROWS) return undefined
  return {
    keys: new Set(replies.map(chip => chip.key)),
    open: replies.some(chip => changed.includes(chip.key) || (chip.kind !== 'text' && chip.problem !== undefined)),
    pinning: replies.some(chip => chip.kind !== 'text' && !chip.hash && !chip.problem),
  }
}

/** The materials as the Host takes them, or why not yet: a chip still pinning or one that could not be read. */
export function materialsOf(chips: readonly MaterialChip[]): { materials: HandoffMaterial[] } | { problem: string } {
  const materials: HandoffMaterial[] = []
  for (const chip of chips) {
    if (chip.kind === 'text') materials.push({ kind: 'text', text: chip.text })
    else if (chip.problem)
      return { problem: COPY.chipProblem(chipLabel(chip), typeof chip.problem === 'function' ? chip.problem() : chip.problem) }
    else if (!chip.hash) return { problem: COPY.pinning }
    else if (chip.kind === 'message') materials.push({ kind: 'message', messageId: chip.messageId, hash: chip.hash })
    else materials.push({ kind: 'file', file: chip.file, hash: chip.hash })
  }
  if (materials.length > HANDOFF_LIMITS.materials) return { problem: COPY.materialsLimit(formatNumber(HANDOFF_LIMITS.materials)) }
  return { materials }
}

const utf8 = new TextEncoder()
export const utf8Bytes = (text: string) => utf8.encode(text).length

/** SHA-256 in lowercase hex, as the Host names versions. */
export async function sha256Hex(
  input: string | ArrayBuffer,
  subtle: SubtleCrypto | undefined = globalThis.crypto?.subtle,
): Promise<string> {
  if (!subtle) throw new HandoffMessageError(() => COPY.noHash)
  const data = typeof input === 'string' ? utf8.encode(input) : new Uint8Array(input)
  const digest = new Uint8Array(await subtle.digest('SHA-256', data))
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')
}

/** What the person filled in, before it becomes a request. */
export interface HandoffForm {
  target:
    | {
        kind: 'new-session'
        projectId?: string
        harnessId?: string
        model?: { providerId: string; model: string }
        worktree: boolean
        mode: 'chat' | 'agent'
      }
    | { kind: 'session'; sessionId?: string }
  requirements: string
  acceptance?: string
  decisions: string[]
  returnScope: HandoffReturnScope
}

/** Why the form cannot be sent as it is, in a few words; undefined when it can. */
export function formProblem(form: HandoffForm, chips: readonly MaterialChip[]): string | undefined {
  const pinned = materialsOf(chips)
  if ('problem' in pinned) return pinned.problem
  if (!pinned.materials.length && !form.requirements.trim()) return COPY.empty
  if (form.target.kind === 'session' && !form.target.sessionId) return COPY.chooseExisting
  if (form.target.kind === 'new-session' && !form.target.harnessId) return COPY.chooseHarness
  if (form.target.kind === 'new-session' && form.target.worktree && chips.some(chip => chip.kind === 'file')) return COPY.newWorktree
  if (utf8Bytes(form.requirements) > HANDOFF_LIMITS.requirementsBytes)
    return COPY.requirementsLimit(formatNumber(HANDOFF_LIMITS.requirementsBytes / 1024))
  if (form.acceptance && [...form.acceptance.trim()].length > HANDOFF_LIMITS.acceptanceChars)
    return COPY.acceptanceLimit(formatNumber(HANDOFF_LIMITS.acceptanceChars))
  const text = chips.reduce((sum, chip) => sum + (chip.kind === 'text' ? utf8Bytes(chip.text) : 0), 0)
  if (text > HANDOFF_LIMITS.materialBytes) return COPY.selectionLimit(formatNumber(HANDOFF_LIMITS.materialBytes / 1024))
  return undefined
}

/** The request for `POST /handoffs`. The locale is always named, so the record says exactly what was asked. */
export function createBody(requestId: string, sourceSessionId: string, form: HandoffForm, materials: HandoffMaterial[]): HandoffCreate {
  const decisions = form.decisions.map(item => item.trim()).filter(Boolean)
  const target: HandoffCreate['target'] =
    form.target.kind === 'session'
      ? { kind: 'session', sessionId: form.target.sessionId! }
      : {
          kind: 'new-session',
          ...(form.target.projectId ? { projectId: form.target.projectId } : {}),
          ...(form.target.harnessId ? { harnessId: form.target.harnessId } : {}),
          mode: form.target.mode,
          ...(form.target.model ? { model: form.target.model } : {}),
          ...(form.target.worktree ? { worktree: true as const } : {}),
        }
  return {
    requestId,
    sourceSessionId,
    target,
    materials,
    requirements: form.requirements.trim(),
    ...(form.acceptance?.trim() ? { acceptance: form.acceptance.trim() } : {}),
    decisions,
    returnScope: form.returnScope,
    locale: 'zh-CN',
  }
}

/**
 * The same request again, rebuilt from the record: the Host's receipt compares a canonical hash of what was asked, so a
 * retry with the record's own fields is the same request. Undefined when this reader cannot see the source's fields.
 */
export function retryBody(handoff: Handoff, requestId = handoff.requestId): HandoffCreate | undefined {
  // A task the person started for an Agent has settings no plain handoff takes: sent again from here it would be another.
  if (handoff.direct) return undefined
  if (handoff.materials === undefined || handoff.requirements === undefined || handoff.decisions === undefined) return undefined
  return {
    requestId,
    sourceSessionId: handoff.sourceSessionId,
    target: handoff.target,
    materials: handoff.materials,
    requirements: handoff.requirements,
    ...(handoff.acceptance ? { acceptance: handoff.acceptance } : {}),
    decisions: handoff.decisions,
    returnScope: handoff.returnScope,
    locale: handoff.locale,
  }
}

/** How a write ended, when it did not answer with its result. */
export type WriteFailure =
  | { kind: 'unknown'; message: string }
  | { kind: 'denied'; message: string; code: string }
  | { kind: 'refused'; message: string; code?: string; items?: number[] }

/** `hostName` names the computer in the words for a write whose result is unknown. */
export function writeFailure(error: unknown, hostName?: string): WriteFailure {
  if (error instanceof ApiError && error.code === 'agent-write-unknown')
    return {
      kind: 'unknown',
      get message() {
        return error.message
      },
    }
  if (isUncertain(error))
    return {
      kind: 'unknown',
      get message() {
        return COPY.unknown(computerName(hostName))
      },
    }
  if (error instanceof ApiError) {
    if (error.status === 403)
      return {
        kind: 'denied',
        get message() {
          return error.message
        },
        code: error.code,
      }
    const listed = (error.details as Record<string, unknown>).materials ?? (error.details as Record<string, unknown>).evidence
    const items = Array.isArray(listed) ? listed.filter((value): value is number => Number.isInteger(value)) : undefined
    return {
      kind: 'refused',
      get message() {
        return error.message
      },
      code: error.code,
      ...(items?.length ? { items } : {}),
    }
  }
  return {
    kind: 'refused',
    get message() {
      return error instanceof Error ? error.message : COPY.failed
    },
  }
}

/** The chips a refusal names, by the materials' order in the request. */
export function namedChips(chips: readonly MaterialChip[], items: readonly number[] | undefined): MaterialChip[] {
  return (items ?? []).flatMap(index => (chips[index] ? [chips[index]!] : []))
}

/** A handoff's state as a status word: amber only where it waits for the person. */
export function statusWords(handoff: Pick<Handoff, 'status' | 'returnScope'>): {
  tone: 'neutral' | 'waiting' | 'running' | 'failed' | 'done' | 'warn'
  words: string
} {
  switch (handoff.status) {
    case 'starting':
      return { tone: 'running', words: COPY.starting }
    case 'started':
      return handoff.returnScope === 'none' ? { tone: 'done', words: COPY.started } : { tone: 'running', words: COPY.working }
    case 'start-unknown':
      return { tone: 'warn', words: COPY.statusUnknown }
    case 'start-failed':
      return { tone: 'failed', words: COPY.startFailed }
    case 'returned':
      return { tone: 'done', words: COPY.returned }
    case 'withdrawn':
      return { tone: 'neutral', words: COPY.withdrawn }
    case 'closed':
      return { tone: 'neutral', words: COPY.closed }
  }
}

/** The handoff this session received, as the Host lists it in the snapshot: the newest, if any. */
export function incomingHandoff(snapshot: Pick<AppSnapshot, 'handoffs'>, sessionId: string | undefined): HandoffSummary | undefined {
  if (!sessionId) return undefined
  return (snapshot.handoffs ?? [])
    .filter(item => item.targetSessionId === sessionId)
    .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]
}

/** 「来自 <来源会话>」: the source's title when this device lists it, else nothing to link to. */
export function sourceCrumb(
  snapshot: Pick<AppSnapshot, 'handoffs' | 'tasks'>,
  sessionId: string | undefined,
): { sourceId: string; title?: string } | undefined {
  const incoming = incomingHandoff(snapshot, sessionId)
  if (!incoming) return undefined
  const source = snapshot.tasks.find(task => task.id === incoming.sourceSessionId)
  return { sourceId: incoming.sourceSessionId, ...(source ? { title: source.title || COPY.untitled } : {}) }
}

/** A dispatch stays on its original chat. Only a Host-linked successor of that same Agent can receive the return. */
export function codeReturnRequests(rows: readonly HandoffSummary[] | undefined, source: string | undefined, slot?: PersonalAgentChat) {
  if (!source || !rows?.length) return undefined
  const history = slot?.history ?? []
  const end = slot?.state === 'ready' && slot.sessionId === source ? history.length : history.findIndex(chat => chat.sessionId === source)
  const origins = new Set([source])
  for (let index = 0; index < end; index++) {
    const chat = history[index]!
    if (chat.reason === 'harness-changed') origins.add(chat.sessionId)
  }
  const requests = new Set<string>()
  for (const row of rows)
    if (
      origins.has(row.sourceSessionId)
      && row.agentDispatched
      && row.targetSessionId
      && row.status === 'returned'
      && row.agentDelivery?.state === 'sent'
      && row.resultTurnRequestId
    )
      requests.add(row.resultTurnRequestId)
  return requests.size ? requests : undefined
}

export function isCodeReturn(message: Message | undefined, requests: ReadonlySet<string> | undefined): boolean {
  const id = requests && candidateResultRequestId(message)
  return !!(id && requests.has(id))
}

const running = (task: Pick<TaskSummary, 'status'>) => task.status === 'running' || task.status === 'waiting-approval'

/** A target whose result the person has yet to hand back: started, a return agreed, and its turn has ended. */
export function awaitsReturn(
  handoff: Pick<HandoffSummary, 'status' | 'returnScope'>,
  target: Pick<TaskSummary, 'status'> | undefined,
): boolean {
  return handoff.status === 'started' && handoff.returnScope !== 'none' && target !== undefined && !running(target)
}

/** Sessions where a return waits for the person, for the session list's marker. The Host returns an Agent's itself. */
export function sessionsAwaitingReturn(snapshot: Pick<AppSnapshot, 'handoffs' | 'tasks'>): ReadonlySet<string> {
  const waiting = new Set<string>()
  for (const item of snapshot.handoffs ?? []) {
    if (!item.targetSessionId || item.autoReturn) continue
    const target = snapshot.tasks.find(task => task.id === item.targetSessionId)
    if (awaitsReturn(item, target)) waiting.add(item.targetSessionId)
  }
  return waiting
}

/** The text of the target's last reply, which 交回结果 starts from. */
export function defaultSummary(messages: readonly Message[]): string {
  const last = messages.findLast(message => message.role === 'assistant' && message.text.trim())
  return (last?.text.trim() ?? '').slice(0, HANDOFF_LIMITS.summaryChars)
}

/** What 交回结果 may offer as evidence: the session's files (with the full data scope) and its replies. */
export type EvidenceChoice =
  | { key: string; kind: 'file'; file: FileMention; label: string }
  | { key: string; kind: 'message'; messageId: string; label: string }

export function evidenceChoices(messages: readonly Message[], dataScope: DataScope | undefined): EvidenceChoice[] {
  const files: EvidenceChoice[] = readsProjectFiles(dataScope)
    ? sessionFiles(messages).map(file => ({ key: chipKey.file(file), kind: 'file', file, label: file.path }))
    : []
  const replies: EvidenceChoice[] = messages
    .filter(message => (message.role === 'assistant' || message.role === 'user') && message.text.trim())
    .slice(-8)
    .map(message => ({
      key: chipKey.message(message.id),
      kind: 'message',
      messageId: message.id,
      label: `${message.role === 'user' ? COPY.message : COPY.reply} · ${messageLine(message.text, 48)}`,
    }))
  return [...files, ...replies].slice(0, HANDOFF_LIMITS.evidence)
}

/** The return request; evidence goes along only when the agreed scope keeps it. */
export function returnBody(
  requestId: string,
  summary: string,
  scope: HandoffReturnScope,
  evidence: Array<{ choice: EvidenceChoice; hash: string }>,
): HandoffReturn {
  return {
    requestId,
    summary: summary.trim(),
    evidence:
      scope === 'summary-and-evidence'
        ? evidence.map(({ choice, hash }) =>
            choice.kind === 'file' ? { kind: 'file', file: choice.file, hash } : { kind: 'message', messageId: choice.messageId, hash },
          )
        : [],
  }
}

/** The summary into the composer as quoted text, after what is already there. */
export function quotedSummary(previous: string, summary: string): string {
  return `${previous.trimEnd()}${previous.trim() ? '\n\n' : ''}${quotedExcerpt('handoff', summary)}\n\n`
}

/** One evidence row as its reader may see it. */
export function evidenceRow(
  item: HandoffEvidence,
): { kind: 'file'; label: string } | { kind: 'message'; label: string } | { kind: 'withheld'; label: string } {
  if (item.kind === 'withheld') return { kind: 'withheld', label: COPY.withheld }
  if (item.kind === 'file') return { kind: 'file', label: item.file.path }
  return { kind: 'message', label: COPY.codeMessage }
}

/**
 * Where each returned result sits in the source's timeline: after the last turn that began before it arrived, so later
 * turns follow it. Results before every turn go first (key '').
 */
export function placeByTime<T extends { at: string }>(
  turns: ReadonlyArray<{ key: string; at: number | undefined }>,
  items: readonly T[],
): Map<string, T[]> {
  const placed = new Map<string, T[]>()
  for (const item of items.toSorted((a, b) => a.at.localeCompare(b.at))) {
    const at = Date.parse(item.at)
    const turn = Number.isNaN(at) ? turns.at(-1) : turns.findLast(entry => entry.at !== undefined && entry.at <= at)
    const key = turn?.key ?? ''
    placed.set(key, [...(placed.get(key) ?? []), item])
  }
  return placed
}

/** Whether a session reads as private, so a handoff from it may only go to a session that is private too. */
export const privateSession = (task: Pick<TaskSummary, 'agent' | 'agentPrivate'>) => task.agent !== undefined || task.agentPrivate === true

/** Sessions an existing-session handoff may go to: listed, not archived, not the source, and private only with private. */
export function sessionTargets(tasks: readonly TaskSummary[], source: TaskSummary): TaskSummary[] {
  const isPrivate = privateSession(source)
  return tasks
    .filter(
      task => task.id !== source.id && !task.archived && !task.personal && !isBackingSession(task) && (!isPrivate || privateSession(task)),
    )
    .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}

/** The messages of the turn a message belongs to: from its prompt up to the next one. */
export function turnAround(messages: readonly Message[], messageId: string): Message[] {
  const index = messages.findIndex(message => message.id === messageId)
  if (index < 0) return []
  const start = messages.findLastIndex((message, at) => at <= index && message.role === 'user' && !message.steered)
  const next = messages.findIndex((message, at) => at > index && message.role === 'user' && !message.steered)
  return messages.slice(Math.max(0, start), next < 0 ? messages.length : next)
}

/** The chips a message action starts with: the chosen messages, the selected text, and the files their turns name. */
export function initialChips(
  messages: readonly Message[],
  chosen: readonly string[],
  text: string | undefined,
  withFiles: boolean,
): MaterialChip[] {
  const chips: MaterialChip[] = []
  if (text?.trim()) chips.push({ key: chipKey.text(0), kind: 'text', text: text.trim() })
  for (const id of chosen) {
    const message = messages.find(item => item.id === id)
    if (!message || (message.role !== 'user' && message.role !== 'assistant') || !message.text.trim()) continue
    chips.push({ key: chipKey.message(id), kind: 'message', messageId: id, role: message.role, line: messageLine(message.text) })
  }
  if (withFiles) {
    const files = sessionFiles(chosen.flatMap(id => turnAround(messages, id)))
    for (const file of files)
      if (!chips.some(chip => chip.key === chipKey.file(file))) chips.push({ key: chipKey.file(file), kind: 'file', file })
  }
  return chips.slice(0, HANDOFF_LIMITS.materials)
}

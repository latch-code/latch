import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { relative, sep } from 'node:path'
import type { ServerResponse } from 'node:http'
import { z } from 'zod'
import {
  HANDOFF_LIMITS,
  TEAM_LIMITS,
  isFileMention,
  MODEL_EFFORT,
  type FileMention,
  type Handoff,
  type HandoffAgentDelivery,
  type HandoffEvidence,
  type HandoffLocale,
  type HandoffMaterial,
  type HandoffSummary,
  type HandoffTarget,
  type ProjectCoordinatorMembership,
  type TaskDetail,
  type TaskSummary,
  type WaitingTask,
  type DataScope,
  readsProjectFiles,
} from '@latch-code/protocol'
import { AppError } from '@latch-code/sdk'
import { canonicalJson, sha256Hex, type AtomicWriteFs } from '@latch-code/core/node-kit'
import { AgentJournal } from './agent-journal.ts'
import { batchResultRequestId, resultRequestId } from './agent-return-id.ts'
import { looksSecret } from './custom-agents.ts'
import { projectIdOf } from './session-lifecycle.ts'
import { dispatchDecisions, projectWorkDecision, type ProjectWorkIntent, type ProjectWorkResult } from './project-work.ts'
import type { AuditActor, AuditLog } from './audit.ts'
import { checkedFileMentions } from './file-mentions.ts'
import { ProtectedPaths, realRoots, resolveRecorded, type FileRoot } from './files/resolve.ts'
import { isInsidePath } from './paths.ts'
import { MESSAGE_LIMIT } from './git-delivery.ts'
import { BODY_LIMIT, validTitle } from './git-pr.ts'
import { RUN_ID } from './session-meta.ts'
import type { DeviceCaller } from './routes/registry.ts'

/** A new target's title, cut from the requirements or the first material: at most this many code points. */
export const HANDOFF_TITLE_CHARS = 60
/** Settled handoffs are pruned, oldest first, once the file passes this; the journal itself stops at 32 MB. */
const PRUNE_BYTES = 8 * 1024 * 1024
const MAX_VOID_STARTS = 4096
const DELETION_RETRY_MS = 1000
const MAX_RECEIPTS = 4096
/** A file named as material or evidence is hashed whole; larger ones are refused rather than read. */
export const HANDOFF_FILE_BYTES = 4 * 1024 * 1024
/** Sessions read when asking whether a start whose answer was lost made one. */
const LOOKUP_CANDIDATES = 32
/** Clock skew between the record's stamp and the driver's. */
const LOOKUP_SLACK_MS = 60_000

const rid = z.string().regex(/^[A-Za-z0-9_-]{8,128}$/u)
const hash = z.string().regex(/^[a-f0-9]{64}$/u)
const sessionId = z.string().min(1).max(256)
const handoffId = z.string().regex(/^hof_[a-f0-9-]{36}$/u)
const at = z.string().datetime()
const mention = z.custom<FileMention>(isFileMention, '文件引用无效')
/** Line breaks and tabs stay; other control characters are refused. */
const plain = (value: string) => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)
const bytes = (value: string) => Buffer.byteLength(value, 'utf8')
const material = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('text'), text: z.string().min(1).max(HANDOFF_LIMITS.materialBytes).refine(plain, '文字含有控制字符') }),
  z.strictObject({ kind: z.literal('message'), messageId: z.string().min(1).max(256), hash }),
  z.strictObject({ kind: z.literal('file'), file: mention, hash }),
])
const target = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('new-session'),
    projectId: z.string().min(1).max(64).optional(),
    harnessId: z
      .string()
      .regex(/^[a-zA-Z0-9_-]{1,64}$/u)
      .optional(),
    mode: z.enum(['chat', 'agent']).optional(),
    model: z
      .strictObject({
        providerId: z.string().min(1).max(64),
        model: z.string().min(1).max(200),
        effort: z.string().regex(MODEL_EFFORT).optional(),
      })
      .optional(),
    worktree: z.literal(true).optional(),
  }),
  z.strictObject({ kind: z.literal('session'), sessionId }),
])
const decision = z.string().min(1).max(HANDOFF_LIMITS.decisionChars).refine(plain, '决定含有控制字符')
const acceptance = z.string().trim().min(1).max(TEAM_LIMITS.acceptanceChars).refine(plain, '验收标准含有控制字符')
const requirements = z
  .string()
  .refine(value => bytes(value) <= HANDOFF_LIMITS.requirementsBytes, `要求最多 ${HANDOFF_LIMITS.requirementsBytes / 1024} KB`)
  .refine(plain, '要求含有控制字符')
const returnScope = z.enum(['none', 'summary', 'summary-and-evidence'])
const locale = z.enum(['zh-CN', 'en'])
const evidenceItem = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('file'), file: mention, hash }),
  z.strictObject({ kind: z.literal('message'), messageId: z.string().min(1).max(256), hash }),
])
const summary = z.string().min(1).max(HANDOFF_LIMITS.summaryChars).refine(plain, '摘要含有控制字符')
const status = z.enum(['starting', 'started', 'start-unknown', 'start-failed', 'returned', 'withdrawn', 'closed'])
/**
 * Where handing an Agent its returned result stands. `pending`: to be sent to its chat as a turn; `sending`: on its way,
 * on record first so a restart looks in the chat before sending again; `carry`: no turn may run, so the person's next
 * turn in that chat takes it; `sent`, `carried`, `dropped` (the Agent or its chat is gone, or works elsewhere): done.
 */
const deliveryState = z.enum(['pending', 'sending', 'sent', 'carry', 'carried', 'dropped'])
export type HandoffDeliveryState = z.infer<typeof deliveryState>
/**
 * A person's turn takes what is held for it (`carry`) in steps, so it reads as the Agent's only once the chat accepted
 * that very message: `claim` puts the turn's request ID on record (`turn`, still `carry`, taken by no other turn);
 * `taken` makes it `carried`; `back` frees it again. A restart finds the claim and asks the chat whether it holds that
 * message before it says either.
 */
export type CarryStep = 'claim' | 'taken' | 'back'
/** Why a result waits for the person's turn (`carry`) or was dropped, as the snapshot tells the person. */
const deliveryReason = z.enum(['stale', 'hourly-limit', 'unattended', 'refused', 'gone'])
export type HandoffDeliveryReason = z.infer<typeof deliveryReason>
/** One line, no control characters: what sits outside a fence in a turn the Host writes. */
const oneLine = (value: string) => !/[\u0000-\u001f\u007f\u2028\u2029]/u.test(value)
/**
 * News of the pull request of an Agent's dispatched Code session (`AgentCodeReturns`), as the Host keeps it until it is
 * handed on: redacted and cut before it is written. `revision` and `urlHash` name the follow it was read under.
 */
const prNewsSchema = z.strictObject({
  noticeAt: at,
  revision: rid,
  urlHash: hash,
  number: z.number().int().positive(),
  url: z.string().min(1).max(2048).refine(oneLine),
  prState: z.enum(['open', 'closed', 'merged']),
  title: z.string().min(1).max(200).refine(oneLine).optional(),
  comments: z.number().int().nonnegative(),
  failures: z.number().int().nonnegative(),
  checks: z.array(z.string().min(1).max(200).refine(oneLine)).max(15),
  bodies: z
    .array(
      z.strictObject({
        author: z.string().min(1).max(100).refine(oneLine),
        kind: z.enum(['review', 'comment', 'line']),
        body: z.string().max(850).refine(plain),
      }),
    )
    .max(8),
  outcome: z.enum(['sent', 'busy', 'policy', 'changed', 'unknown']).optional(),
})
export type PrNews = z.infer<typeof prNewsSchema>
/**
 * The commit message and pull request an Agent drafted for its dispatched Code session (`draft_delivery`): text only,
 * delivered by nobody but a person's press. Bounded as the commit and create-PR routes bound them.
 */
const deliveryDraftSchema = z.strictObject({
  commitMessage: z
    .string()
    .min(1)
    .refine(value => bytes(value) <= MESSAGE_LIMIT)
    .refine(plain),
  prTitle: z.string().min(1).refine(validTitle),
  prBody: z
    .string()
    .refine(value => bytes(value) <= BODY_LIMIT)
    .refine(plain),
  at,
  hash,
})

/** Turns a chat was sent this way, for the hourly bound: kept an hour, at most this many. */
const MAX_SENT_STAMPS = 1024
const SENT_WINDOW_MS = 60 * 60_000

const createSchema = z.strictObject({
  requestId: rid,
  sourceSessionId: sessionId,
  target,
  materials: z.array(material).max(HANDOFF_LIMITS.materials),
  requirements,
  acceptance: acceptance.max(HANDOFF_LIMITS.acceptanceChars).optional(),
  decisions: z.array(decision).max(HANDOFF_LIMITS.decisions),
  returnScope,
  locale: locale.optional(),
})
// A team lead carries its full preset criteria, while public handoffs keep their own shorter limit.
const teamCreateSchema = createSchema.extend({ acceptance: acceptance.optional() })
const returnSchema = z.strictObject({
  requestId: rid,
  summary,
  evidence: z.array(evidenceItem).max(HANDOFF_LIMITS.evidence),
})
const withdrawSchema = z.strictObject({ requestId: rid })

// Resolved only by the Host. Public handoff requests cannot supply arbitrary Harness options.
const executionSchema = z.strictObject({
  config: z
    .array(z.strictObject({ configId: z.string().min(1).max(128), value: z.string().max(1024) }))
    .max(16)
    .optional(),
  ownModel: z.literal(true).optional(),
  edits: z.literal(true).optional(),
})
type DispatchExecution = z.infer<typeof executionSchema>
const record = z.strictObject({
  id: handoffId,
  requestId: rid,
  /** The device that made it: its request IDs are its own. */
  deviceId: z.string().min(1).max(256),
  sourceSessionId: sessionId,
  target,
  targetSessionId: sessionId.optional(),
  /**
   * What the target's start or first input is sent with, so the driver's receipt answers every retry. Random and never
   * returned: nobody else can make a session that carries it.
   */
  startRequestId: z.string().uuid(),
  /** SHA-256 of the first message: a session found by the request ID must also carry exactly this text. */
  promptHash: hash,
  /** Its length: an input may arrive with the Host's undo note ahead of it, and the text after the note is what counts. */
  promptLength: z.number().int().min(1).max(1_000_000),
  /** `new-session`: the Harness and project the target must have, for the same check. */
  harnessId: z
    .string()
    .regex(/^[a-zA-Z0-9_-]{1,64}$/u)
    .optional(),
  projectId: z.string().min(1).max(64).optional(),
  /** Once private, always: a deleted session or a restart without its driver must not make its content readable. */
  sourcePrivate: z.boolean(),
  /** Whether even the source ID belongs to a restricted project conversation. Survives removal of its materials. */
  coordinatorScope: z.enum(['files', 'all']).optional(),
  targetPrivate: z.boolean(),
  /** One of the two sessions was deleted, and the materials, requirements, decisions and result went with it. */
  contentRemoved: z.literal(true).optional(),
  materials: z.array(material).max(HANDOFF_LIMITS.materials),
  requirements,
  acceptance: acceptance.optional(),
  decisions: z.array(decision).max(HANDOFF_LIMITS.decisions),
  returnScope,
  locale,
  status,
  failure: z.strictObject({ code: z.string().min(1).max(128), message: z.string().max(500) }).optional(),
  result: z
    .strictObject({
      summary,
      evidence: z.array(evidenceItem).max(HANDOFF_LIMITS.evidence),
      at,
      requestId: rid,
      deviceId: z.string().min(1).max(256),
      /** Built and returned by the Host when the target settled, not by a person. */
      byHost: z.literal(true).optional(),
      runId: z.string().regex(RUN_ID).optional(),
      outcome: z.enum(['completed', 'failed', 'cancelled', 'interrupted', 'unknown']).optional(),
    })
    .optional(),
  /**
   * The Agent whose `start_code_session` made this handoff (set by the Host only, never from a request body): the Host
   * returns the result itself when the target settles, and hands it to this Agent's chat (`sourceSessionId`).
   */
  agentId: z.string().min(1).max(128).optional(),
  batchId: z.string().uuid().optional(),
  projectWork: z
    .strictObject({
      itemId: z.string().regex(/^itm_[A-Za-z0-9_-]{22}$/u),
      title: z.string().min(1).max(240),
      decision: projectWorkDecision.optional(),
      revision: z.number().int().positive().optional(),
      state: z.enum(['pending', 'linked', 'separate']),
    })
    .optional(),
  /** With `agentId` only: the dispatch started under the Agent's saved level, with no review card. */
  unasked: z.literal(true).optional(),
  /** With `agentId` only: the person pressed 派活 themselves (`POST /custom-agents/:id/dispatch`), and no turn proposed it. */
  direct: z.literal(true).optional(),
  /** `turn`: the request ID of the person's turn that claimed it while `carry` (`CarryStep`). */
  delivery: z.strictObject({ state: deliveryState, at, reason: deliveryReason.optional(), turn: rid.optional() }).optional(),
  /**
   * PR news for `agentId`, in the same states as `delivery`: at most one not yet sent, a newer notice merged into it.
   * `next`: a notice that came while this one was `sending` or claimed by a turn, merged in or sent after it once that
   * settles. `turn` as for `delivery`.
   */
  prNews: z.strictObject({ state: deliveryState, at, news: prNewsSchema, next: prNewsSchema.optional(), turn: rid.optional() }).optional(),
  /** The Agent's draft of this target's delivery: one per handoff, the newest replacing the last; gone when it closes. */
  deliveryDraft: deliveryDraftSchema.optional(),
  /** The first message exactly as sent, kept until the start has an answer, so a retry sends the same. */
  pending: z
    .strictObject({
      prompt: z.string().min(1).max(1_000_000),
      fileRefs: z.array(mention).max(HANDOFF_LIMITS.materials),
      privateFrom: sessionId.optional(),
      /** A new target's title: a short line, not the template's opening. */
      title: z
        .string()
        .min(1)
        .refine(value => [...value].length <= HANDOFF_TITLE_CHARS)
        .optional(),
      /**
       * A user message among the materials: any device may have typed it, and the session records none, so the start
       * carries no simulator-input grant.
       */
      withoutDeviceGrant: z.literal(true).optional(),
      execution: executionSchema.optional(),
    })
    .optional(),
  createdAt: at,
  updatedAt: at,
})
const stateSchema = z
  .strictObject({
    version: z.literal(1),
    handoffs: z.array(record),
    /** By the hash of device and request ID: the hash of what was asked, and the handoff it made or changed. */
    receipts: z.record(hash, z.strictObject({ hash, id: handoffId })),
    /** Hashes of start request IDs given up on: a session carrying one is never bound to anything. */
    voidStarts: z.array(hash).max(MAX_VOID_STARTS),
    /** Results sent to an Agent's chat as a turn, by chat, in the last hour. */
    sent: z.array(z.strictObject({ sessionId, at })).max(MAX_SENT_STAMPS).default([]),
  })
  .superRefine((state, ctx) => {
    if (new Set(state.handoffs.map(item => item.id)).size !== state.handoffs.length)
      ctx.addIssue({ code: 'custom', message: 'Duplicate handoff' })
  })
type State = z.infer<typeof stateSchema>
export type HandoffRecord = z.infer<typeof record>
type Material = z.infer<typeof material>
type Target = z.infer<typeof target>

const digest = (value: unknown) => sha256Hex(canonicalJson(value))
/** A result's delivery as the snapshot shows it: the steps on its way read as one `waiting`. */
function agentDeliveryOf(delivery: { state: HandoffDeliveryState; at: string; reason?: HandoffDeliveryReason }): HandoffAgentDelivery {
  const state = delivery.state === 'pending' || delivery.state === 'sending' ? 'waiting' : delivery.state
  return {
    state,
    ...(delivery.reason && (state === 'carry' || state === 'dropped') ? { reason: delivery.reason } : {}),
    since: delivery.at,
  }
}
/** How the target's run ended, as the Host's return records it. */
export type HostReturnOutcome = 'completed' | 'failed' | 'cancelled' | 'interrupted' | 'unknown'
/** One returned result on its way to the Agent that dispatched it. */
export interface HandoffDelivery {
  batchId?: string
  id: string
  agentId: string
  /** The device whose turn dispatched it: the one an unattended turn runs as, as a schedule runs as its owner. */
  deviceId: string
  sourceSessionId: string
  targetSessionId?: string
  locale: HandoffLocale
  summary: string
  state: HandoffDeliveryState
  /** When it entered this state. */
  since: string
  /** While `carry`: the person's turn that claimed it, not yet known to be accepted (`CarryStep`). */
  turn?: string
  /** What the person asked for, when they started it themselves: the Agent never saw this task before its result. */
  asked?: string
}
/** PR news on its way to the Agent whose dispatched Code session it is about. */
export interface HandoffPrNews extends Omit<HandoffDelivery, 'summary' | 'targetSessionId'> {
  targetSessionId: string
  news: PrNews
}
/** A newer notice of the same follow adds to an older one not yet sent; one of another follow or PR replaces it. */
function mergedNews(older: PrNews, newer: PrNews): PrNews {
  if (older.revision !== newer.revision || older.urlHash !== newer.urlHash) return newer
  return {
    ...newer,
    ...(newer.title || older.title ? { title: (newer.title ?? older.title)! } : {}),
    comments: older.comments + newer.comments,
    failures: older.failures + newer.failures,
    checks: [...new Set([...older.checks, ...newer.checks])].slice(0, 15),
    bodies: [...older.bodies, ...newer.bodies].slice(-8),
  }
}
function deliveryRequest(item: HandoffRecord) {
  if (!item.agentId || item.status !== 'returned' || !item.result || item.contentRemoved || !item.targetSessionId) return undefined
  return item.batchId ? batchResultRequestId(item.batchId, item.agentId, item.deviceId, item.sourceSessionId) : resultRequestId(item.id)
}
function isAgentDispatch(item: HandoffRecord): boolean {
  return item.agentId !== undefined && !item.contentRemoved && (item.status === 'started' || item.status === 'returned')
}
/** How it started says something of the source's Agent, so only a reader of the source is told. */
function startedUnasked(item: Pick<HandoffRecord, 'agentId' | 'unasked' | 'contentRemoved'>): boolean {
  return item.unasked === true && item.agentId !== undefined && !item.contentRemoved
}
/** The person's own press started it: said, as `startedUnasked`, only to a reader of the source. */
function startedDirect(item: Pick<HandoffRecord, 'agentId' | 'direct' | 'contentRemoved'>): boolean {
  return item.direct === true && item.agentId !== undefined && !item.contentRemoved
}
/** An Agent handoff that expects a result: the Host returns it itself. */
function returnsItself(item: Pick<HandoffRecord, 'agentId' | 'returnScope'>): boolean {
  return item.agentId !== undefined && item.returnScope !== 'none'
}
/** The Host's return has no request of a device: a fixed ID per handoff, in the format a device's would have. */
function hostRequestId(id: string): string {
  return `host-${sha256Hex(id).slice(0, 32)}`
}
/**
 * Whether a stored message is this handoff's first message: exactly it, or it after the note the Host puts ahead of an
 * input to a session with an undo pending (`${note}\n\n${prompt}`, hub.ts `withNote`).
 */
function carriesPrompt(text: string, item: Pick<HandoffRecord, 'promptHash' | 'promptLength'>): boolean {
  if (text.length < item.promptLength) return false
  if (text.length > item.promptLength && text.slice(-item.promptLength - 2, -item.promptLength) !== '\n\n') return false
  return sha256Hex(text.slice(text.length - item.promptLength)) === item.promptHash
}

/** Nothing more can happen to it, so it may be pruned. A result still on its way to an Agent is not done. */
function finished(item: HandoffRecord): boolean {
  if (item.projectWork?.state === 'pending' && item.status !== 'start-failed' && item.status !== 'withdrawn') return false
  if (
    item.delivery?.state === 'pending'
    || item.delivery?.state === 'sending'
    || item.prNews?.state === 'pending'
    || item.prNews?.state === 'sending'
  )
    return item.contentRemoved === true
  return (
    item.contentRemoved === true
    || item.status === 'returned'
    || item.status === 'withdrawn'
    || item.status === 'closed'
    || item.status === 'start-failed'
    || (item.status === 'started' && item.returnScope === 'none')
  )
}

/** One material as the first message carries it. */
export type ComposedMaterial =
  | { kind: 'text'; text: string }
  | { kind: 'message'; role: 'user' | 'assistant'; text: string }
  | { kind: 'file'; file: FileMention }

const TEMPLATE: Record<
  HandoffLocale,
  {
    intro: string
    requirements: string
    acceptance: string
    verify: string
    none: string
    decisions: string
    materials: string
    text: (n: number) => string
    message: (n: number, role: 'user' | 'assistant') => string
    file: (n: number) => string
    fileNote: string
  }
> = {
  'zh-CN': {
    intro: '这是从另一个会话交接过来的任务。请按「要求」完成；「已定的决定」不要再改；「材料」原样附上，供参考。',
    requirements: '## 要求',
    acceptance: '## 验收标准（Done means）',
    verify: '请逐项说明通过、未通过或未验证，附上可复查的依据，未验证的说明原因。',
    none: '（没有写）',
    decisions: '## 已定的决定',
    materials: '## 材料',
    text: n => `### 材料 ${n}：选出的文字`,
    message: (n, role) => `### 材料 ${n}：来源会话中${role === 'user' ? '用户' : 'Agent'}的一条消息`,
    file: n => `### 材料 ${n}：文件`,
    fileNote: '已作为文件引用附上。',
  },
  en: {
    intro:
      'This task was handed over from another session. Do what the Requirements ask; treat the Decisions as settled; the Materials are attached verbatim for reference.',
    requirements: '## Requirements',
    acceptance: '## Acceptance Criteria (Done means)',
    verify: 'For each criterion report pass, fail or unverified with evidence or a reason it could not be checked.',
    none: '(none given)',
    decisions: '## Decisions',
    materials: '## Materials',
    text: n => `### Material ${n}: selected text`,
    message: (n, role) => `### Material ${n}: a message from the ${role === 'user' ? 'user' : 'agent'} in the source session`,
    file: n => `### Material ${n}: file`,
    fileNote: 'Attached as a file reference.',
  },
}

/** A fence longer than any run of backticks in the text, so material can never close it. */
export function fenced(text: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/gu)].map(match => match[0].length))
  const fence = '`'.repeat(Math.max(3, longest + 1))
  return `${fence}\n${text}\n${fence}`
}

/** The target's first message, written by the Host from a fixed template; nothing in it comes from the client but the fields. */
export function handoffPrompt(
  language: HandoffLocale,
  input: { requirements: string; acceptance?: string; decisions: readonly string[]; materials: readonly ComposedMaterial[] },
  projectDecisionFirst = false,
): string {
  const words = TEMPLATE[language]
  const parts = [words.intro]
  const decisions = input.decisions.map((item, index) => `${index + 1}. ${item.trim()}`)
  // A turn review receives a bounded excerpt of the first prompt. Keep the ledger marker intact at its start.
  if (projectDecisionFirst && decisions.length) parts.push('', words.decisions, decisions.shift()!)
  parts.push('', words.requirements, input.requirements.trim() || words.none)
  if (input.acceptance?.trim()) parts.push('', words.acceptance, input.acceptance.trim(), words.verify)
  if (decisions.length) parts.push('', words.decisions, ...decisions)
  if (input.materials.length) {
    parts.push('', words.materials)
    input.materials.forEach((item, index) => {
      const n = index + 1
      parts.push('')
      if (item.kind === 'text') parts.push(words.text(n), fenced(item.text))
      else if (item.kind === 'message') parts.push(words.message(n, item.role), fenced(item.text))
      else parts.push(words.file(n), `\`${item.file.root}:${item.file.path}\` — ${words.fileNote}`)
    })
  }
  return parts.join('\n')
}

/** A new target's title: the first line of the requirements, else of the first material, else the file's name. */
export function handoffTitle(requirements: string, materials: readonly ComposedMaterial[]): string | undefined {
  const firstLine = (text: string) =>
    text
      .split('\n')
      .map(line => line.replace(/^[#>*\-\s]+/u, '').trim())
      .find(Boolean)
  const first = materials[0]
  const line =
    firstLine(requirements)
    ?? (first === undefined ? undefined : first.kind === 'file' ? first.file.path.split('/').at(-1) : firstLine(first.text))
  if (!line) return undefined
  if ([...line].length <= HANDOFF_TITLE_CHARS) return line
  // Cut between whole characters as seen (an emoji sequence stays whole), with room for the ellipsis, counting code points.
  let cut = '',
    points = 0
  for (const { segment } of TITLE_GRAPHEMES.segment(line)) {
    const size = [...segment].length
    if (points + size > HANDOFF_TITLE_CHARS - 1) break
    cut += segment
    points += size
  }
  return `${cut}…`
}
const TITLE_GRAPHEMES = new Intl.Segmenter('und', { granularity: 'grapheme' })

/** SHA-256 of a file's bytes, opened without following a link; undefined when it is not a readable regular file. */
export async function hashFile(path: string): Promise<string | undefined> {
  let handle
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch {
    return undefined
  }
  try {
    const stat = await handle.stat()
    if (!stat.isFile()) return undefined
    if (stat.size > HANDOFF_FILE_BYTES)
      throw new AppError(413, 'handoff-file-too-large', `作为材料或证据的文件最多 ${HANDOFF_FILE_BYTES / 1024 / 1024} MB。`)
    const sum = createHash('sha256'),
      buffer = Buffer.alloc(64 * 1024)
    let total = 0
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null)
      if (!bytesRead) break
      total += bytesRead
      if (total > HANDOFF_FILE_BYTES)
        throw new AppError(413, 'handoff-file-too-large', `作为材料或证据的文件最多 ${HANDOFF_FILE_BYTES / 1024 / 1024} MB。`)
      sum.update(buffer.subarray(0, bytesRead))
    }
    return sum.digest('hex')
  } finally {
    await handle.close()
  }
}

export interface HandoffOptions {
  joinProjectWork?: (input: ProjectWorkResult) => Promise<boolean>
  dataDir: string
  audit: Pick<AuditLog, 'append'>
  now?: () => number
  atomicFs?: AtomicWriteFs
  guardedPaths: readonly string[]
  home: string
  log(text: string): void
  actor(caller: DeviceCaller): AuditActor
  /** Re-checks the caller's credential and, given one, its scope. */
  recheck(caller: DeviceCaller, scope?: 'view' | 'run'): void
  /** The caller's data scope as the Host records it now. */
  dataScope(caller: DeviceCaller): DataScope | undefined
  /** Whether a session holds private context: reading it takes data scope `all`. */
  isPrivate(sessionId: string): boolean
  coordinatorOf?(sessionId: string): ProjectCoordinatorMembership | undefined
  /** The detail of a session the caller may read; throws as `GET /tasks/:id` does. */
  readSession(caller: DeviceCaller, sessionId: string): Promise<TaskDetail>
  /** What a device must pass to send new input to a session. */
  assertSessionInput(caller: DeviceCaller, sessionId: string): Promise<void>
  sessionRoots(sessionId: string): Promise<FileRoot[] | 'removed' | undefined>
  /** The Harness a new session without one gets. */
  defaultHarnessId(): string
  /** Before anything is on record: the Harness is ready and the project exists. The start checks them again. */
  checkNewTarget(target: Extract<Target, { kind: 'new-session' }>): Promise<void>
  /** The folders a new session's file references resolve in. */
  newTargetRoots(target: Extract<Target, { kind: 'new-session' }>): FileRoot[]
  /** The session start path of `POST /tasks`. `withoutDeviceGrant`: its first turn gets no simulator-input grant. */
  start(
    caller: DeviceCaller,
    input: {
      requestId: string
      prompt: string
      fileRefs: FileMention[]
      target: Extract<Target, { kind: 'new-session' }>
      privateFrom?: string
      title?: string
      withoutDeviceGrant?: true
      execution?: DispatchExecution
    },
    res: ServerResponse | undefined,
  ): Promise<{ sessionId: string }>
  /** The input path of `POST /tasks/:id/prompt`. */
  send(
    caller: DeviceCaller,
    sessionId: string,
    input: { requestId: string; prompt: string; fileRefs: FileMention[]; withoutDeviceGrant?: true },
  ): Promise<void>
  /** Every session the Host can reach now; one missing from it is treated as unreadable. */
  listTasks(): Promise<TaskSummary[]>
  /**
   * The session's user messages as the Host keeps them, which may come with other rows, without a caller: only to find a
   * start's own message by its request ID.
   */
  inputs(sessionId: string): Promise<Pick<TaskDetail, 'messages'>>
  changed(sessionIds: readonly string[]): void
}

type Outcome = Pick<HandoffRecord, 'status' | 'targetSessionId' | 'failure'>

/**
 * Handoffs between two sessions on this Host, in `handoffs/handoffs.json`. The source is never written; the target is
 * an ordinary session started (or sent to) through the same path as any other, with a random request ID only this
 * handoff knows, so the driver's own receipt answers a retry and a start whose answer was lost can be found again.
 */
export class Handoffs {
  private readonly starting = new Map<string, Promise<void>>()
  /** Deleted sessions whose handoffs are not stripped yet. */
  private readonly deletions = new Set<string>()
  private deletionRetry?: ReturnType<typeof setTimeout>
  private workRetry?: ReturnType<typeof setTimeout>
  private readonly joining = new Map<string, Promise<void>>()
  private closed = false
  private constructor(
    private readonly options: HandoffOptions,
    private readonly journal: AgentJournal<State>,
  ) {}

  static async open(options: HandoffOptions): Promise<Handoffs> {
    const journal = await AgentJournal.open(
      options.dataDir,
      'handoffs.json',
      stateSchema,
      { version: 1, handoffs: [], receipts: {}, voidStarts: [], sent: [] },
      { directory: 'handoffs', maximumBytes: 32 * 1024 * 1024, ...(options.atomicFs ? { atomicFs: options.atomicFs } : {}) },
    )
    const service = new Handoffs(options, journal)
    // A start that was on its way when the Host stopped has no answer: it may or may not have made a session.
    await journal.change('startup', 'startup', draft => {
      let changed = false
      for (const item of draft.handoffs) {
        if (item.status === 'starting') {
          item.status = 'start-unknown'
          changed = true
        }
        if (item.contentRemoved && item.acceptance !== undefined) {
          delete item.acceptance
          changed = true
        }
      }
      return { value: true, changed }
    })
    return service
  }

  hasPending(): boolean {
    return this.journal.hasPending()
  }

  /** Summaries for the snapshot: handoffs whose source or target the reader can see. Only IDs and states. */
  summaries(visible: Pick<ReadonlySet<string>, 'has'>): HandoffSummary[] | undefined {
    if (this.journal.hasPending()) return undefined
    return this.journal.read(state =>
      state.handoffs
        .filter(
          item =>
            visible.has(item.sourceSessionId)
            || (!item.coordinatorScope && item.targetSessionId !== undefined && visible.has(item.targetSessionId)),
        )
        .map(item => ({
          id: item.id,
          sourceSessionId: item.sourceSessionId,
          ...(item.targetSessionId ? { targetSessionId: item.targetSessionId } : {}),
          ...(item.projectWork?.state === 'linked' && item.targetSessionId && visible.has(item.targetSessionId)
            ? { workItemId: item.projectWork.itemId }
            : {}),
          status: item.status,
          returnScope: item.returnScope,
          ...(isAgentDispatch(item) && visible.has(item.sourceSessionId) ? { agentDispatched: true as const } : {}),
          ...(returnsItself(item) ? { autoReturn: true as const } : {}),
          ...(startedUnasked(item) && visible.has(item.sourceSessionId) ? { unasked: true as const } : {}),
          ...(startedDirect(item) && visible.has(item.sourceSessionId) ? { direct: true as const } : {}),
          ...(item.deliveryDraft
          && !item.contentRemoved
          && (item.status === 'started' || item.status === 'returned')
          && item.targetSessionId !== undefined
          && visible.has(item.targetSessionId)
            ? { hasDeliveryDraft: true as const }
            : {}),
          ...(item.agentId && item.delivery && !item.contentRemoved ? { agentDelivery: agentDeliveryOf(item.delivery) } : {}),
          ...(item.delivery?.state === 'sent'
          && visible.has(item.sourceSessionId)
          && item.targetSessionId
          && visible.has(item.targetSessionId)
            ? { resultTurnRequestId: deliveryRequest(item) }
            : {}),
          updatedAt: item.updatedAt,
        })),
    )
  }

  /** Handoffs with this session as source or target, as this caller may read them. */
  async list(caller: DeviceCaller, session: string, requests?: ReadonlySet<string>): Promise<Handoff[]> {
    sessionId.parse(session)
    await this.options.readSession(caller, session)
    await this.journal.recover()
    await this.sweepDeletions()
    const matching = () =>
      this.journal.read(state =>
        state.handoffs.filter(
          item => (item.sourceSessionId === session || item.targetSessionId === session) && (!requests || requests.has(item.requestId)),
        ),
      )
    const initial = matching()
    if (!initial.length) {
      this.options.recheck(caller, 'view')
      return []
    }
    for (const item of initial) if (this.unresolved(item)) await this.lookup(item.id)
    const live = await this.live()
    this.options.recheck(caller, 'view')
    return matching().flatMap(item => this.view(caller, item, live) ?? [])
  }

  async get(caller: DeviceCaller, id: string): Promise<Handoff> {
    handoffId.parse(id)
    await this.journal.recover()
    await this.sweepDeletions()
    let live = await this.live()
    const found = this.find(this.journal.read(), id)
    if (!this.view(caller, found, live)) throw notFound()
    if (this.unresolved(found)) {
      await this.lookup(id)
      live = await this.live()
    }
    this.options.recheck(caller, 'view')
    return this.visibleView(caller, this.find(this.journal.read(), id), live)
  }

  /**
   * `POST /handoffs`. Checks, then the audit, then the record, then the start. A retry of the same request answers with the
   * same handoff; for one whose start has no answer it first looks for the session, and only then starts again with the
   * same request ID, which the driver's receipt turns into the session it already made, if it made one.
   */
  async create(
    caller: DeviceCaller,
    body: unknown,
    res?: ServerResponse,
    options?: {
      withoutDeviceGrant?: boolean
      agentId?: string
      batchId?: string
      teamPreset?: true
      projectWork?: ProjectWorkIntent
      /** Scoped Host dispatch only. No transcript, personal context or materials pass into a regular Code task. */
      sharedProject?: string
      /** The Agent's dispatch started with no review card. Kept only with `agentId`. */
      unasked?: boolean
      /**
       * The person's own press on an Agent's task card, by the hash of what they pressed: the receipt is of that, since
       * what its choices resolve to can change before a retry. Kept only with `agentId`.
       */
      pressed?: string
      execution?: DispatchExecution
      authorize?: () => void
      /** Called once, when a new handoff is on record: what may follow only then. The start waits for none of it. */
      recorded?: () => Promise<void>
    },
  ): Promise<{ value: Handoff; created: boolean }> {
    const input = (options?.teamPreset ? teamCreateSchema : createSchema).parse(body)
    const execution = options?.execution && executionSchema.parse(options.execution)
    const work = options?.agentId && input.target.kind === 'new-session' ? options.projectWork : undefined
    const decisions = dispatchDecisions(work, input.decisions)
    // Preserve the receipt identity of materialized decisions from earlier versions.
    const submitted = work?.decision ? { ...input, decisions } : input
    const unasked = options?.unasked === true && !!options.agentId
    const direct = options?.pressed !== undefined && !!options.agentId
    const authorize = () => {
      this.options.recheck(caller, 'run')
      options?.authorize?.()
    }
    const deviceId = caller.device.id,
      receiptKey = digest(['handoff', deviceId, input.requestId]),
      payload = options?.pressed ?? digest(execution ? ['create', submitted, execution] : ['create', submitted])
    const prior = await this.replay(caller, input.requestId, payload, res)
    if (prior) return { value: prior, created: false }
    if (input.acceptance && looksSecret(input.acceptance)) throw new AppError(422, 'dispatch-secret', '验收标准不能包含密钥或凭据。')
    if (!input.materials.length && !input.requirements.trim()) throw new AppError(400, 'handoff-empty', '请至少选一项材料或写下要求。')
    if (input.target.kind === 'session' && input.target.sessionId === input.sourceSessionId)
      throw new AppError(400, 'handoff-same-session', '不能交接给来源会话自己。')
    // A shared coordinator is a private backing session with an explicitly shared *text-only* projection.
    // Its tools can hand over requirements in the same project. No API consumer can set these Host options.
    const shared = options?.sharedProject
    const member = this.options.coordinatorOf?.(input.sourceSessionId)
    // Only a dispatch authorized by this project's current coordinator can start from its internal conversation.
    if (
      member
      && (!options?.authorize
        || !options.withoutDeviceGrant
        || options.agentId !== member.agentId
        || (!member.personalMemoryTainted && shared !== member.projectId))
    )
      throw notFound()
    if (shared) {
      if (
        !options?.agentId
        || member?.projectId !== shared
        || member.agentId !== options.agentId
        || member.personalMemoryTainted
        || !options.authorize
        || !options.withoutDeviceGrant
        || input.materials.length
        || !readsProjectFiles(this.options.dataScope(caller))
        || (input.target.kind === 'new-session'
          ? !work || input.target.projectId !== shared
          : !this.wasDispatchedByAgent(options.agentId, input.target.sessionId, id => id === input.sourceSessionId))
      )
        throw new AppError(403, 'handoff-project-required', '只能派出本项目的代码任务。')
      authorize()
    }
    const source = shared ? undefined : await this.options.readSession(caller, input.sourceSessionId)
    const privateSource = !!member || this.options.isPrivate(input.sourceSessionId)
    const carriesPrivate = privateSource && !shared
    const files = input.materials.filter(item => item.kind === 'file')
    if (files.length && !readsProjectFiles(this.options.dataScope(caller)))
      throw new AppError(403, 'file-scope', '此设备不能浏览项目文件。')
    if (input.target.kind === 'new-session') {
      await this.options.checkNewTarget(input.target)
      if (files.length && input.target.worktree)
        throw new AppError(
          400,
          'handoff-worktree-files',
          '新工作树里只有已提交的文件，与选定的文件版本可能不同。请交给项目文件夹里的会话，或把内容作为文字附上。',
        )
    } else {
      await this.options.assertSessionInput(caller, input.target.sessionId)
      if (shared && this.options.isPrivate(input.target.sessionId)) throw notFound()
      if (carriesPrivate && !this.options.isPrivate(input.target.sessionId))
        throw new AppError(403, 'handoff-private-target', '来源会话含私有内容，只能交给新会话，或同样私有的会话。')
    }
    const composed = source ? await this.materials(input.materials, source, input.sourceSessionId, input.target) : []
    const language = input.locale ?? 'zh-CN'
    const prompt = handoffPrompt(
      language,
      {
        requirements: input.requirements,
        ...(input.acceptance ? { acceptance: input.acceptance } : {}),
        decisions,
        materials: composed,
      },
      !!work?.decision,
    )
    // Under the names the target's Harness uses for its folders.
    const fileRefs = composed.flatMap(item => (item.kind === 'file' ? [item.file] : []))
    const title = input.target.kind === 'new-session' ? handoffTitle(input.requirements, composed) : undefined
    const targetPrivate = input.target.kind === 'session' ? this.options.isPrivate(input.target.sessionId) : carriesPrivate
    this.options.recheck(caller, 'run')
    const id = `hof_${randomUUID()}`,
      stamp = this.stamp()
    const written = await this.journal.change(
      receiptKey,
      payload,
      async draft => {
        const again = draft.receipts[receiptKey]
        if (again) {
          if (again.hash !== payload) throw conflict()
          return { value: again.id, changed: false }
        }
        this.prune(draft)
        await this.options.audit.append({
          action: 'handoff.created',
          actor: this.options.actor(caller),
          target: id,
          detail: {
            handoffId: id,
            ...(work ? { itemId: work.itemId } : {}),
            sourceSessionId: input.sourceSessionId,
            target: input.target.kind,
            ...(input.target.kind === 'session' ? { targetSessionId: input.target.sessionId } : {}),
            materials: input.materials.length,
            files: files.length,
            decisions: decisions.length,
            returnScope: input.returnScope,
            promptHash: sha256Hex(prompt),
            ...(unasked ? { unasked: true as const } : {}),
            ...(direct ? { direct: true as const } : {}),
          },
        })
        draft.handoffs.push({
          id,
          requestId: input.requestId,
          deviceId,
          sourceSessionId: input.sourceSessionId,
          target: input.target,
          startRequestId: randomUUID(),
          promptHash: sha256Hex(prompt),
          promptLength: prompt.length,
          ...(input.target.kind === 'new-session'
            ? {
                harnessId: input.target.harnessId ?? this.options.defaultHarnessId(),
                projectId: input.target.projectId ?? 'default',
              }
            : {}),
          sourcePrivate: privateSource,
          ...(member ? { coordinatorScope: member.personalMemoryTainted ? ('all' as const) : ('files' as const) } : {}),
          targetPrivate,
          materials: input.materials,
          requirements: input.requirements,
          ...(input.acceptance ? { acceptance: input.acceptance } : {}),
          decisions: input.decisions,
          returnScope: input.returnScope,
          ...(options?.agentId ? { agentId: options.agentId } : {}),
          ...(options?.batchId && options.agentId ? { batchId: options.batchId } : {}),
          ...(work ? { projectWork: { ...work, state: 'pending' as const } } : {}),
          ...(unasked ? { unasked: true as const } : {}),
          ...(direct ? { direct: true as const } : {}),
          locale: language,
          status: 'starting',
          pending: {
            ...(execution ? { execution } : {}),
            prompt,
            fileRefs,
            ...(options?.withoutDeviceGrant || composed.some(item => item.kind === 'message' && item.role === 'user')
              ? { withoutDeviceGrant: true as const }
              : {}),
            ...(carriesPrivate ? { privateFrom: input.sourceSessionId } : {}),
            ...(title ? { title } : {}),
          },
          createdAt: stamp,
          updatedAt: stamp,
        })
        draft.receipts[receiptKey] = { hash: payload, id }
        this.trimReceipts(draft)
        return { value: id }
      },
      authorize,
    )
    this.options.changed([input.sourceSessionId])
    const created = written === id
    await Promise.all([this.runStart(caller, written, res, created), created ? options?.recorded?.() : undefined])
    return { value: this.visibleView(caller, this.find(this.journal.read(), written), await this.live()), created }
  }

  /**
   * What a request already on record has to say, before anything about it is checked again. For a start without an answer
   * it first looks for the session, and only then sends the same start again, once `authorize` still allows one.
   */
  async replay(
    caller: DeviceCaller,
    requestId: string,
    payload: string,
    res?: ServerResponse,
    authorize?: () => void,
  ): Promise<Handoff | undefined> {
    await this.journal.recover()
    await this.sweepDeletions()
    const prior = this.journal.read().receipts[digest(['handoff', caller.device.id, requestId])]
    if (!prior) return undefined
    if (prior.hash !== payload) throw conflict()
    if (this.unresolved(this.find(this.journal.read(), prior.id))) {
      await this.lookup(prior.id)
      if (this.unresolved(this.find(this.journal.read(), prior.id))) {
        authorize?.()
        await this.runStart(caller, prior.id, res, false)
      }
    }
    return this.visibleView(caller, this.find(this.journal.read(), prior.id), await this.live())
  }

  /** `POST /handoffs/:id/return`: the target's result, cut to the agreed scope, onto the handoff record. */
  async returnResult(caller: DeviceCaller, id: string, body: unknown): Promise<Handoff> {
    handoffId.parse(id)
    const input = returnSchema.parse(body)
    const authorize = () => this.options.recheck(caller, 'run')
    await this.journal.recover()
    await this.sweepDeletions()
    const current = this.find(this.journal.read(), id)
    if (!current.targetSessionId) throw stateError(current)
    const detail = await this.options.readSession(caller, current.targetSessionId)
    const receiptKey = digest(['handoff-return', caller.device.id, input.requestId]),
      payload = digest(['return', id, input])
    const prior = this.journal.read().receipts[receiptKey]
    if (prior) {
      if (prior.hash !== payload || prior.id !== id) throw conflict()
      return this.visibleView(caller, this.find(this.journal.read(), id), await this.live())
    }
    if (current.status !== 'started' || current.contentRemoved) throw stateError(current)
    if (current.returnScope === 'none') throw new AppError(409, 'handoff-no-return', '这次交接约定不交回结果。')
    const evidence = current.returnScope === 'summary' ? [] : input.evidence
    if (evidence.some(item => item.kind === 'file') && !readsProjectFiles(this.options.dataScope(caller)))
      throw new AppError(403, 'file-scope', '此设备不能浏览项目文件。')
    const changed: number[] = []
    let roots: FileRoot[] | undefined
    for (const [index, item] of evidence.entries()) {
      if (item.kind === 'message') {
        const message = detail.messages.find(entry => entry.id === item.messageId)
        if (!message) throw new AppError(404, 'handoff-evidence-missing', '证据中的消息不在目标会话里。', { evidence: [index] })
        if (sha256Hex(message.text) !== item.hash) changed.push(index)
      } else {
        roots ??= await this.roots(current.targetSessionId)
        if ((await this.fileHash(roots, item.file)) !== item.hash) changed.push(index)
      }
    }
    if (changed.length) throw new AppError(409, 'handoff-evidence-changed', '证据中的内容已经变化，请重新选择。', { evidence: changed })
    const targetPrivate = this.options.isPrivate(current.targetSessionId),
      sourcePrivate = this.options.isPrivate(current.sourceSessionId)
    this.options.recheck(caller, 'run')
    await this.journal.change(
      receiptKey,
      payload,
      async draft => {
        const again = draft.receipts[receiptKey]
        if (again) {
          if (again.hash !== payload || again.id !== id) throw conflict()
          return { value: true, changed: false }
        }
        const item = this.find(draft, id)
        if (item.status !== 'started' || item.contentRemoved) throw stateError(item)
        this.prune(draft, id)
        await this.options.audit.append({
          action: 'handoff.returned',
          actor: this.options.actor(caller),
          target: id,
          detail: {
            handoffId: id,
            sourceSessionId: item.sourceSessionId,
            targetSessionId: item.targetSessionId!,
            evidence: evidence.length,
            summaryHash: sha256Hex(input.summary),
          },
        })
        const stamp = this.stamp()
        item.result = { summary: input.summary, evidence, at: stamp, requestId: input.requestId, deviceId: caller.device.id }
        item.status = 'returned'
        // A person returned it before the target settled: the Agent that dispatched it gets it all the same.
        if (item.agentId) item.delivery = { state: 'pending', at: stamp }
        item.targetPrivate ||= targetPrivate
        item.sourcePrivate ||= sourcePrivate
        item.updatedAt = stamp
        draft.receipts[receiptKey] = { hash: payload, id }
        this.trimReceipts(draft)
        return { value: true }
      },
      authorize,
    )
    this.options.changed([current.sourceSessionId, current.targetSessionId])
    return this.visibleView(caller, this.find(this.journal.read(), id), await this.live())
  }

  /**
   * `POST /handoffs/:id/withdraw`. A handoff whose start failed is withdrawn; a started one is closed, its target left as
   * it is; one whose start has no answer is looked for first: found, it is bound and the answer says so; not found, it is
   * withdrawn and its start request ID void for good. An audit failure does not hold any of it back.
   */
  async withdraw(caller: DeviceCaller, id: string, body: unknown): Promise<{ value: Handoff; audited: boolean }> {
    handoffId.parse(id)
    const input = withdrawSchema.parse(body)
    const authorize = () => this.options.recheck(caller, 'run')
    await this.journal.recover()
    await this.sweepDeletions()
    const current = this.find(this.journal.read(), id)
    await this.options.readSession(caller, current.sourceSessionId)
    const receiptKey = digest(['handoff-withdraw', caller.device.id, input.requestId]),
      payload = digest(['withdraw', id])
    if (!this.journal.read().receipts[receiptKey] && this.unresolved(current)) {
      await this.lookup(id)
      const found = this.find(this.journal.read(), id)
      if (found.status === 'started')
        throw new AppError(409, 'handoff-start-found', '目标会话其实已经开始，交接已与它关联。要结束交接，请再关闭一次。', {
          targetSessionId: found.targetSessionId,
        })
    }
    let audited = true
    await this.journal.change(
      receiptKey,
      payload,
      async draft => {
        const again = draft.receipts[receiptKey]
        if (again) {
          if (again.hash !== payload || again.id !== id) throw conflict()
          return { value: true, changed: false }
        }
        const item = this.find(draft, id)
        if (item.status === 'withdrawn' || item.status === 'closed') return { value: true, changed: false }
        // Inside the write, so a retry whose start began after any earlier look cannot slip past it.
        if (this.starting.has(id)) throw stateError({ status: 'starting' })
        this.prune(draft, id)
        const from = item.status
        if (from !== 'start-failed' && from !== 'start-unknown' && from !== 'starting' && from !== 'started') throw stateError(item)
        try {
          await this.options.audit.append({
            action: 'handoff.withdrawn',
            actor: this.options.actor(caller),
            target: id,
            detail: { handoffId: id, from: from === 'starting' ? 'start-unknown' : from },
          })
        } catch {
          audited = false
        }
        delete item.deliveryDraft
        if (from === 'started') item.status = 'closed'
        else {
          item.status = 'withdrawn'
          if (from !== 'start-failed') {
            draft.voidStarts = [...draft.voidStarts, sha256Hex(item.startRequestId)].slice(-MAX_VOID_STARTS)
            delete item.pending
          }
        }
        item.updatedAt = this.stamp()
        draft.receipts[receiptKey] = { hash: payload, id }
        this.trimReceipts(draft)
        return { value: true }
      },
      authorize,
    )
    this.options.changed([current.sourceSessionId, ...(current.targetSessionId ? [current.targetSessionId] : [])])
    return { value: this.visibleView(caller, this.find(this.journal.read(), id), await this.live()), audited }
  }

  /** Whether this Agent previously dispatched `targetSessionId` and the handoff record is still intact. */
  wasDispatchedByAgent(agentId: string, targetSessionId: string, from: (id: string) => boolean): boolean {
    if (this.journal.hasPending()) return false
    return this.journal.read(state =>
      state.handoffs.some(
        item => item.agentId === agentId && item.targetSessionId === targetSessionId && from(item.sourceSessionId) && isAgentDispatch(item),
      ),
    )
  }

  /** The source chat can already contain the automatic input before the delivery moves from sending to sent. */
  isResultTurn(sourceSessionId: string, requestId: string): boolean {
    if (this.journal.hasPending()) return false
    return this.journal.read(state =>
      state.handoffs.some(
        item =>
          item.sourceSessionId === sourceSessionId
          && (item.delivery?.state === 'sent' || item.delivery?.state === 'sending')
          && deliveryRequest(item) === requestId,
      ),
    )
  }

  dispatchedBy(sourceSessionId: string): string[] {
    if (this.journal.hasPending()) return []
    return this.journal.read(state =>
      state.handoffs.flatMap(item =>
        item.sourceSessionId === sourceSessionId && item.targetSessionId && isAgentDispatch(item) ? [item.targetSessionId] : [],
      ),
    )
  }

  /**
   * What became of one task the person pressed in this chat. `is` picks its presses out: the same words can be pressed
   * again under another request, and one that started counts before one that did not. Undefined: none is on record.
   */
  pressedTask(
    sourceSessionId: string,
    is: (item: Pick<HandoffRecord, 'deviceId' | 'requestId' | 'requirements'>) => boolean,
  ): WaitingTask | undefined {
    if (this.journal.hasPending()) return 'unconfirmed'
    return this.journal.read(state => {
      const found = new Set(
        state.handoffs.flatMap((item): WaitingTask[] => {
          if (item.sourceSessionId !== sourceSessionId || !item.direct || !is(item)) return []
          switch (item.status) {
            case 'started':
            case 'returned':
              return [returnsItself(item) && !item.contentRemoved ? 'dispatched' : 'kept']
            case 'closed':
              return ['kept']
            case 'starting':
            case 'start-unknown':
              return ['unconfirmed']
            case 'withdrawn':
              // Given up on without an answer: it may have begun, and nothing will say.
              return [state.voidStarts.includes(sha256Hex(item.startRequestId)) ? 'unconfirmed' : 'not-started']
            case 'start-failed':
              return ['not-started']
          }
        }),
      )
      return (['dispatched', 'kept', 'unconfirmed', 'not-started'] as const).find(item => found.has(item))
    })
  }

  /** Agent handoffs whose target started and has no result yet: the Host returns each once its target settles. */
  awaitingReturn(): Array<{
    id: string
    batchId?: string
    requestId: string
    startRequestId: string
    targetSessionId: string
    returnScope: HandoffRecord['returnScope']
    acceptance?: string
    locale: HandoffLocale
  }> {
    if (this.journal.hasPending()) return []
    return this.journal
      .read()
      .handoffs.filter(item => returnsItself(item) && item.status === 'started' && !item.result && !item.contentRemoved)
      .flatMap(item =>
        item.targetSessionId
          ? [
              {
                id: item.id,
                requestId: item.requestId,
                startRequestId: item.startRequestId,
                ...(item.batchId ? { batchId: item.batchId } : {}),
                targetSessionId: item.targetSessionId,
                returnScope: item.returnScope,
                ...(item.acceptance ? { acceptance: item.acceptance } : {}),
                locale: item.locale,
              },
            ]
          : [],
      )
  }

  /**
   * The Host's own return of an Agent handoff whose target settled: the record a person's 交回结果 makes, with the Host
   * as its author, on record once (the audit first, inside the same write). Nothing when a person returned it first, or
   * it is no longer started. Whether this call made the record.
   */
  async returnByHost(
    id: string,
    input: { summary: string; evidence: Array<z.infer<typeof evidenceItem>>; outcome: HostReturnOutcome; runId?: string },
  ): Promise<boolean> {
    handoffId.parse(id)
    const summaryText = summary.parse(input.summary)
    await this.journal.recover()
    const current = this.find(this.journal.read(), id)
    if (!current.targetSessionId) return false
    const targetPrivate = this.options.isPrivate(current.targetSessionId),
      sourcePrivate = this.options.isPrivate(current.sourceSessionId)
    const made = await this.journal.change(`host-return:${id}`, digest(['host-return', id]), async draft => {
      const item = this.find(draft, id)
      if (!returnsItself(item) || item.status !== 'started' || item.result || item.contentRemoved || !item.targetSessionId)
        return { value: false, changed: false }
      const evidence = item.returnScope === 'summary' ? [] : input.evidence.slice(0, HANDOFF_LIMITS.evidence)
      this.prune(draft, id)
      await this.options.audit.append({
        action: 'handoff.returned',
        actor: { listener: 'host' },
        target: id,
        detail: {
          handoffId: id,
          sourceSessionId: item.sourceSessionId,
          targetSessionId: item.targetSessionId,
          evidence: evidence.length,
          summaryHash: sha256Hex(summaryText),
          by: 'host',
          outcome: input.outcome,
        },
      })
      const stamp = this.stamp()
      item.result = {
        summary: summaryText,
        evidence,
        at: stamp,
        requestId: hostRequestId(id),
        deviceId: 'host',
        byHost: true,
        outcome: input.outcome,
        ...(input.runId && item.batchId && RUN_ID.test(input.runId) ? { runId: input.runId } : {}),
      }
      item.status = 'returned'
      item.delivery = { state: 'pending', at: stamp }
      item.targetPrivate ||= targetPrivate
      item.sourcePrivate ||= sourcePrivate
      item.updatedAt = stamp
      return { value: true }
    })
    if (made) this.options.changed([current.sourceSessionId, current.targetSessionId])
    return made
  }

  /** Returned results on their way to the Agent that dispatched them, oldest first. */
  batchWaiting(batchId: string): boolean {
    return this.journal.read(state =>
      state.handoffs.some(
        item =>
          item.batchId === batchId
          && !item.contentRemoved
          && returnsItself(item)
          && (item.status === 'starting' || item.status === 'started' || item.status === 'start-unknown'),
      ),
    )
  }

  batchInfo(owner: string, session: string, requests: ReadonlySet<string>) {
    return this.journal.read(state =>
      state.handoffs
        .filter(
          item =>
            item.agentId === owner
            && item.sourceSessionId === session
            && item.target.kind === 'new-session'
            && !item.contentRemoved
            && requests.has(item.requestId),
        )
        .map(item => ({
          id: item.id,
          startRequestId: item.startRequestId,
          outcome: item.result?.outcome,
          runId: item.result?.runId,
          delivery: item.delivery?.state,
        })),
    )
  }

  /** Restrict cloning to the single-session returns actually present in a project page. */
  projectReplies(session: string, wanted: (id: string) => boolean) {
    if (this.journal.hasPending()) return []
    return this.journal.read(state =>
      state.handoffs.flatMap(item =>
        item.sourceSessionId === session
        && !item.batchId
        && item.targetSessionId
        && !item.contentRemoved
        && item.result?.byHost
        && item.delivery
        && wanted(item.id)
          ? [{ id: item.id, targetSessionId: item.targetSessionId, locale: item.locale, summary: item.result.summary }]
          : [],
      ),
    )
  }

  deliveries(): HandoffDelivery[] {
    if (this.journal.hasPending()) return []
    return this.journal
      .read()
      .handoffs.filter(item => item.agentId && item.result && item.delivery && !item.contentRemoved)
      .filter(item => ['pending', 'sending', 'carry'].includes(item.delivery!.state))
      .map(item => ({
        id: item.id,
        agentId: item.agentId!,
        ...(item.batchId ? { batchId: item.batchId } : {}),
        deviceId: item.deviceId,
        sourceSessionId: item.sourceSessionId,
        ...(item.targetSessionId ? { targetSessionId: item.targetSessionId } : {}),
        locale: item.locale,
        summary: item.result!.summary,
        state: item.delivery!.state,
        since: item.delivery!.at,
        ...(item.delivery!.turn ? { turn: item.delivery!.turn } : {}),
        ...(item.direct ? { asked: item.requirements } : {}),
      }))
      .toSorted((a, b) => a.since.localeCompare(b.since))
  }

  /**
   * Moves a delivery from one of `from` to `to`, with why when it is held for the person or dropped; false when it was
   * not in one of them (another write got there first).
   */
  async moveDelivery(
    id: string,
    from: readonly HandoffDeliveryState[],
    to: HandoffDeliveryState,
    reason?: HandoffDeliveryReason,
    groupIds: readonly string[] = [id],
  ): Promise<boolean> {
    handoffId.parse(id)
    await this.journal.recover()
    let source: string | undefined
    const moved = await this.journal.change(`delivery:${id}`, digest(['delivery', id, from, to, reason ?? null, groupIds]), draft => {
      const item = draft.handoffs.find(entry => entry.id === id)
      const ids = new Set(groupIds)
      const members = draft.handoffs.filter(entry => ids.has(entry.id))
      if (
        !item?.delivery
        || !ids.has(id)
        || members.length !== ids.size
        || members.some(
          entry =>
            !entry.delivery
            || !from.includes(entry.delivery.state)
            || entry.contentRemoved
            || entry.sourceSessionId !== item.sourceSessionId
            || entry.deviceId !== item.deviceId
            || entry.agentId !== item.agentId
            || (entry !== item && (!item.batchId || entry.batchId !== item.batchId)),
        )
      )
        return { value: false, changed: false }
      const stamp = this.stamp()
      // Only what the snapshot shows tells clients to read again: `pending` and `sending` both read as waiting.
      if (agentDeliveryOf(item.delivery).state !== agentDeliveryOf({ state: to, at: stamp }).state) source = item.sourceSessionId
      for (const member of members)
        member.delivery = { state: to, at: stamp, ...(reason && (to === 'carry' || to === 'dropped') ? { reason } : {}) }
      if (to === 'sent') {
        const since = Date.parse(stamp) - SENT_WINDOW_MS
        draft.sent = [...draft.sent.filter(entry => Date.parse(entry.at) > since), { sessionId: item.sourceSessionId, at: stamp }].slice(
          -MAX_SENT_STAMPS,
        )
      }
      return { value: true }
    })
    if (moved && source) this.options.changed([source])
    return moved
  }

  /** One `CarryStep` of a held result for the person's turn `requestId`; false when it is not in that step's state. */
  async carryDelivery(id: string, requestId: string, step: CarryStep): Promise<boolean> {
    handoffId.parse(id)
    rid.parse(requestId)
    await this.journal.recover()
    let source: string | undefined
    const moved = await this.journal.change(`delivery-carry:${id}`, digest(['delivery-carry', id, requestId, step]), draft => {
      const item = draft.handoffs.find(entry => entry.id === id)
      const current = item?.delivery
      if (!item || !current || current.state !== 'carry' || item.contentRemoved) return { value: false, changed: false }
      if (step === 'claim' ? current.turn !== undefined : current.turn !== requestId) return { value: false, changed: false }
      if (step === 'claim') current.turn = requestId
      else if (step === 'back') delete current.turn
      else {
        item.delivery = { state: 'carried', at: this.stamp() }
        source = item.sourceSessionId
      }
      return { value: true }
    })
    if (moved && source) this.options.changed([source])
    return moved
  }

  /**
   * The Agent handoff whose target this session is, and that Agent: the newest one started or returned, with its content.
   * Undefined for any other session.
   */
  agentTarget(session: string): { id: string; agentId: string } | undefined {
    if (this.journal.hasPending()) return undefined
    const item = this.journal.read().handoffs.findLast(entry => entry.targetSessionId === session && isAgentDispatch(entry))
    return item && { id: item.id, agentId: item.agentId! }
  }

  /**
   * Keeps `agentId`'s draft of the delivery of `session` on the handoff that made it (`draft_delivery`), replacing any
   * earlier draft: only the newest started or returned handoff whose target is that session, dispatched by this very
   * Agent. Anything else is refused alike, saying nothing of which. `audit` runs inside the write, before anything is
   * kept: when it throws, nothing is. `authorize` checks the Agent's switches again at the write.
   */
  async saveDeliveryDraft(input: {
    session: string
    agentId: string
    draft: { commitMessage: string; prTitle: string; prBody: string; hash: string }
    authorize: () => void
    audit: (handoff: { id: string; sourceSessionId: string; targetSessionId: string }) => Promise<void>
    refused: () => AppError
  }): Promise<{ id: string; sourceSessionId: string }> {
    if (!sessionId.safeParse(input.session).success) throw input.refused()
    await this.journal.recover()
    await this.sweepDeletions()
    const at = this.stamp()
    const draft = deliveryDraftSchema.parse({
      commitMessage: input.draft.commitMessage,
      prTitle: input.draft.prTitle,
      prBody: input.draft.prBody,
      hash: input.draft.hash,
      at,
    })
    const written = await this.journal.change(
      `delivery-draft:${input.session}:${draft.hash}`,
      digest(['delivery-draft', input.session, input.agentId, draft.hash, at]),
      async state => {
        const item = state.handoffs.findLast(entry => entry.targetSessionId === input.session && isAgentDispatch(entry))
        if (!item || item.agentId !== input.agentId || !item.targetSessionId) throw input.refused()
        await input.audit({ id: item.id, sourceSessionId: item.sourceSessionId, targetSessionId: item.targetSessionId })
        item.deliveryDraft = draft
        item.updatedAt = at
        return { value: { id: item.id, sourceSessionId: item.sourceSessionId } }
      },
      input.authorize,
    )
    this.options.changed([written.sourceSessionId, input.session])
    return written
  }

  /**
   * Keeps PR news for the Agent a handoff belongs to: new when none waits, merged into one not yet sent, held as `next`
   * behind one on its way. Whether anything changed.
   */
  async queuePrNews(id: string, input: PrNews): Promise<boolean> {
    handoffId.parse(id)
    const news = prNewsSchema.parse(input)
    await this.journal.recover()
    return this.journal.change(`pr-news:${id}:${news.noticeAt}`, digest(['pr-news', id, news]), draft => {
      const item = draft.handoffs.find(entry => entry.id === id)
      if (!item?.agentId || item.contentRemoved) return { value: false, changed: false }
      const current = item.prNews
      const seen = (value: PrNews | undefined) => value?.noticeAt === news.noticeAt
      if (seen(current?.news) || seen(current?.next)) return { value: false, changed: false }
      if (!current || current.state === 'sent' || current.state === 'carried' || current.state === 'dropped')
        item.prNews = { state: 'pending', at: this.stamp(), news }
      else if (current.state === 'sending' || current.turn)
        // On its way, or claimed by a turn: what that turn carries stays what it was built from.
        current.next = current.next ? mergedNews(current.next, news) : news
      else current.news = mergedNews(current.news, news)
      return { value: true }
    })
  }

  /** PR news on its way to an Agent, oldest first. */
  prNewsDeliveries(): HandoffPrNews[] {
    if (this.journal.hasPending()) return []
    return this.journal
      .read()
      .handoffs.filter(item => item.agentId && item.targetSessionId && item.prNews && !item.contentRemoved)
      .filter(item => ['pending', 'sending', 'carry'].includes(item.prNews!.state))
      .map(item => ({
        id: item.id,
        agentId: item.agentId!,
        deviceId: item.deviceId,
        sourceSessionId: item.sourceSessionId,
        targetSessionId: item.targetSessionId!,
        locale: item.locale,
        news: item.prNews!.news,
        state: item.prNews!.state,
        since: item.prNews!.at,
        ...(item.prNews!.turn ? { turn: item.prNews!.turn } : {}),
        ...(item.direct ? { asked: item.requirements } : {}),
      }))
      .toSorted((a, b) => a.since.localeCompare(b.since))
  }

  /**
   * Moves the PR news of this notice from one of `from` to `to`; false when it is another notice's, or in another state.
   * News held behind a send that settles is sent next (`sent`), dropped with it (`dropped`), or merged into it.
   */
  async movePrNews(id: string, noticeAt: string, from: readonly HandoffDeliveryState[], to: HandoffDeliveryState): Promise<boolean> {
    handoffId.parse(id)
    await this.journal.recover()
    return this.journal.change(`pr-news-move:${id}`, digest(['pr-news-move', id, noticeAt, from, to]), draft => {
      const item = draft.handoffs.find(entry => entry.id === id)
      const current = item?.prNews
      if (!item || !current || current.news.noticeAt !== noticeAt || !from.includes(current.state) || item.contentRemoved)
        return { value: false, changed: false }
      const stamp = this.stamp()
      if (to === 'sent') {
        const since = Date.parse(stamp) - SENT_WINDOW_MS
        draft.sent = [...draft.sent.filter(entry => Date.parse(entry.at) > since), { sessionId: item.sourceSessionId, at: stamp }].slice(
          -MAX_SENT_STAMPS,
        )
      }
      const next = current.next
      if (next && to === 'sent') item.prNews = { state: 'pending', at: stamp, news: next }
      else if (next && to !== 'dropped') item.prNews = { state: to, at: stamp, news: mergedNews(current.news, next) }
      else item.prNews = { state: to, at: stamp, news: current.news }
      return { value: true }
    })
  }

  /**
   * One `CarryStep` of held PR news of this notice for the person's turn `requestId`; false when it is another notice's
   * or not in that step's state. News that came meanwhile (`next`) is sent next once this is `carried`, or joins it.
   */
  async carryPrNews(id: string, noticeAt: string, requestId: string, step: CarryStep): Promise<boolean> {
    handoffId.parse(id)
    rid.parse(requestId)
    await this.journal.recover()
    return this.journal.change(`pr-news-carry:${id}`, digest(['pr-news-carry', id, noticeAt, requestId, step]), draft => {
      const item = draft.handoffs.find(entry => entry.id === id)
      const current = item?.prNews
      if (!item || !current || current.news.noticeAt !== noticeAt || current.state !== 'carry' || item.contentRemoved)
        return { value: false, changed: false }
      if (step === 'claim' ? current.turn !== undefined : current.turn !== requestId) return { value: false, changed: false }
      const { next } = current
      if (step === 'claim') current.turn = requestId
      else if (step === 'back') item.prNews = { state: 'carry', at: current.at, news: next ? mergedNews(current.news, next) : current.news }
      else
        item.prNews = next ? { state: 'pending', at: this.stamp(), news: next } : { state: 'carried', at: this.stamp(), news: current.news }
      return { value: true }
    })
  }

  /** One shared hourly budget across a chat's segments. Never clone the handoff bodies to count stamps. */
  sentWithinHour(...sessions: string[]): number {
    if (this.journal.hasPending()) return Number.POSITIVE_INFINITY
    const since = (this.options.now ?? Date.now)() - SENT_WINDOW_MS
    const ids = new Set(sessions)
    return this.journal.read(state => state.sent.filter(entry => ids.has(entry.sessionId) && Date.parse(entry.at) > since).length)
  }

  /**
   * A session was deleted: the handoffs naming it keep their IDs and states and lose everything else, so nothing of a
   * private session outlives it here. They count as settled and may be pruned.
   */
  async sessionDeleted(session: string): Promise<void> {
    this.deletions.add(session)
    await this.sweepDeletions()
  }

  /**
   * Strips the handoffs of every deleted session not yet done. A deletion whose write could not be made (another write's
   * result still unknown, a full disk) stays queued: every later operation sweeps again, and so does a timer, until it lands.
   */
  private async sweepDeletions(): Promise<void> {
    for (const session of [...this.deletions]) {
      const done = await this.strip(session)
      if (done) this.deletions.delete(session)
    }
    clearTimeout(this.deletionRetry)
    this.deletionRetry = undefined
    if (this.deletions.size && !this.closed) {
      this.deletionRetry = setTimeout(() => void this.sweepDeletions(), DELETION_RETRY_MS)
      this.deletionRetry.unref()
    }
  }

  private async strip(session: string): Promise<boolean> {
    return this.journal
      .change(`deleted:${session}`, digest(['deleted', session]), draft => {
        let changed = false
        for (const item of draft.handoffs) {
          if (item.contentRemoved || (item.sourceSessionId !== session && item.targetSessionId !== session)) continue
          item.materials = []
          item.requirements = ''
          delete item.acceptance
          item.decisions = []
          delete item.result
          delete item.pending
          delete item.failure
          delete item.prNews
          delete item.deliveryDraft
          delete item.projectWork
          item.contentRemoved = true
          item.updatedAt = this.stamp()
          changed = true
        }
        if (changed) this.prune(draft)
        return { value: changed, changed }
      })
      .then(changed => {
        if (changed) this.options.changed([session])
        return true
      })
      .catch(error => {
        this.options.log(`会话 ${session} 删除后交接内容未能清除，稍后重试：${error instanceof Error ? error.message : String(error)}`)
        return false
      })
  }

  async close(): Promise<void> {
    this.closed = true
    clearTimeout(this.deletionRetry)
    clearTimeout(this.workRetry)
    await Promise.allSettled([...this.starting.values()])
    await Promise.allSettled(this.joining.values())
    await this.journal.close()
  }

  /** Each material checked against the version the request names, as the target will receive it. */
  private async materials(
    materials: readonly Material[],
    source: TaskDetail,
    sourceId: string,
    targetChoice: Target,
  ): Promise<ComposedMaterial[]> {
    const changed: number[] = [],
      composed: ComposedMaterial[] = []
    let sourceRoots: FileRoot[] | undefined, targetRoots: FileRoot[] | undefined
    let total = 0
    for (const [index, item] of materials.entries()) {
      if (item.kind === 'text') {
        total += bytes(item.text)
        composed.push(item)
      } else if (item.kind === 'message') {
        const message = source.messages.find(entry => entry.id === item.messageId)
        if (!message || (message.role !== 'user' && message.role !== 'assistant'))
          throw new AppError(404, 'handoff-material-missing', '材料中的消息不在来源会话里。', { materials: [index] })
        if (sha256Hex(message.text) !== item.hash) changed.push(index)
        total += bytes(message.text)
        composed.push({ kind: 'message', role: message.role, text: message.text })
      } else {
        sourceRoots ??= await this.roots(sourceId)
        targetRoots ??=
          targetChoice.kind === 'session' ? await this.roots(targetChoice.sessionId) : this.options.newTargetRoots(targetChoice)
        const chosen = await this.fileVersion(sourceRoots, item.file)
        if (chosen?.hash !== item.hash) {
          changed.push(index)
          composed.push({ kind: 'file', file: item.file })
          continue
        }
        // Harnesses name the same folder differently: the file is found in the target's folders by its real path, then
        // read there again under the target's own name through every check, and must be this very file and version.
        const named = await this.inFolders(targetRoots, chosen.realPath)
        const there = named && (await this.fileVersion(targetRoots, named, true))
        if (!named || there?.realPath !== chosen.realPath || there.hash !== item.hash)
          throw new AppError(409, 'handoff-file-elsewhere', '这个文件不在目标会话的文件夹里，请改交给来源会话所在的项目。', {
            materials: [index],
          })
        composed.push({ kind: 'file', file: named })
      }
    }
    if (changed.length) throw new AppError(409, 'handoff-material-changed', '有材料在选定之后变化了，请重新选择。', { materials: changed })
    if (total > HANDOFF_LIMITS.materialBytes)
      throw new AppError(413, 'handoff-too-large', `材料的文字合计最多 ${HANDOFF_LIMITS.materialBytes / 1024} KB。`)
    return composed
  }

  private async roots(session: string): Promise<FileRoot[]> {
    const roots = await this.options.sessionRoots(session)
    if (roots === undefined) throw new AppError(404, 'task-not-found', '找不到该任务')
    if (roots === 'removed') throw new AppError(409, 'workspace-changed', '会话的文件夹已不在项目中。')
    return roots
  }

  private async fileHash(roots: readonly FileRoot[], ref: FileMention, quiet = false): Promise<string | undefined> {
    return (await this.fileVersion(roots, ref, quiet))?.hash
  }

  /** Through the `@` reference checks first: a file they refuse is never read. Its real path and the hash of its bytes. */
  private async fileVersion(
    roots: readonly FileRoot[],
    ref: FileMention,
    quiet = false,
  ): Promise<{ realPath: string; hash: string | undefined } | undefined> {
    let checked: FileMention
    try {
      ;[checked] = (await checkedFileMentions([ref], roots, this.options.guardedPaths, this.options.home, undefined, undefined, {
        allowDirectories: false,
      })) as [FileMention]
    } catch (error) {
      if (quiet) return undefined
      throw error
    }
    const resolved = await resolveRecorded(checked.root, checked.path, {
      roots,
      protectedPaths: new ProtectedPaths(this.options.guardedPaths),
      home: this.options.home,
    })
    if (resolved.status !== 'ok' || resolved.file.secret) return undefined
    return { realPath: resolved.file.realPath, hash: await hashFile(resolved.file.realPath) }
  }

  /** The reference that names a real path inside one of these folders, under the folder's own name; nothing outside them. */
  private async inFolders(roots: readonly FileRoot[], realPath: string): Promise<FileMention | undefined> {
    for (const root of await realRoots(roots)) {
      if (realPath === root.path || !isInsidePath(realPath, root.path)) continue
      const named = { root: root.id, path: relative(root.path, realPath).split(sep).join('/') }
      if (isFileMention(named)) return named
    }
    return undefined
  }

  /**
   * Sends the start once at a time per handoff and records its answer. `first`: this handoff's first attempt, the only one
   * a refusal settles as `start-failed`; after an attempt without an answer, a refusal says nothing about that attempt.
   */
  private runStart(caller: DeviceCaller, id: string, res: ServerResponse | undefined, first: boolean): Promise<void> {
    const running = this.starting.get(id)
    if (running) return running
    const task = this.startOnce(caller, id, res, first).finally(() => this.starting.delete(id))
    this.starting.set(id, task)
    return task
  }

  private async startOnce(caller: DeviceCaller, id: string, res: ServerResponse | undefined, first: boolean): Promise<void> {
    const item = this.find(this.journal.read(), id)
    if ((item.status !== 'starting' && item.status !== 'start-unknown') || !item.pending) return
    const { prompt, fileRefs, privateFrom, title, withoutDeviceGrant } = item.pending
    let outcome: Outcome
    try {
      if (item.target.kind === 'new-session') {
        const created = await this.options.start(
          caller,
          {
            requestId: item.startRequestId,
            prompt,
            fileRefs,
            target: item.target,
            ...(item.pending.execution ? { execution: item.pending.execution } : {}),
            ...(privateFrom ? { privateFrom } : {}),
            ...(title ? { title } : {}),
            ...(withoutDeviceGrant ? { withoutDeviceGrant } : {}),
          },
          res,
        )
        outcome = { status: 'started', targetSessionId: created.sessionId }
      } else {
        await this.options.send(caller, item.target.sessionId, {
          requestId: item.startRequestId,
          prompt,
          fileRefs,
          ...(withoutDeviceGrant ? { withoutDeviceGrant } : {}),
        })
        outcome = { status: 'started', targetSessionId: item.target.sessionId }
      }
    } catch (error) {
      // A definite refusal of the first attempt: nothing started. Anything else may have started a session that only the
      // receipt or a lookup can name.
      const refused = error instanceof AppError && error.status >= 400 && error.status < 500 && error.status !== 408
      const failure = refused ? { code: error.code.slice(0, 128), message: error.message.slice(0, 500) } : undefined
      outcome =
        refused && first ? { status: 'start-failed', failure: failure! } : { status: 'start-unknown', ...(failure ? { failure } : {}) }
    }
    await this.settle(id, outcome)
  }

  /**
   * Asks the driver's records, without sending anything, whether a start whose answer was lost made a session. A session
   * counts only if its first user message carries this handoff's secret request ID and exactly its first message, and (for
   * a new session) it runs on the chosen Harness in the chosen project.
   */
  private async lookup(id: string): Promise<void> {
    const item = this.find(this.journal.read(), id)
    if (!this.unresolved(item)) return
    if (this.journal.read().voidStarts.includes(sha256Hex(item.startRequestId))) return
    const since = Date.parse(item.createdAt) - LOOKUP_SLACK_MS
    const tasks = await this.options.listTasks().catch(() => [] as TaskSummary[])
    const candidates =
      item.target.kind === 'session'
        ? tasks.filter(task => task.id === (item.target as { sessionId: string }).sessionId)
        : tasks
            .filter(
              task =>
                task.harnessId === item.harnessId
                && projectIdOf(task) === item.projectId
                && (task.createdAt === undefined || Date.parse(task.createdAt) >= since),
            )
            .toSorted((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''))
            .slice(0, LOOKUP_CANDIDATES)
    for (const candidate of candidates) {
      const inputs = await this.options.inputs(candidate.id).catch(() => undefined)
      if (!inputs) continue
      const users = inputs.messages.filter(message => message.role === 'user')
      const carrying = item.target.kind === 'session' ? users.find(message => message.requestId === item.startRequestId) : users[0]
      if (carrying?.requestId === item.startRequestId && carriesPrompt(carrying.text, item)) {
        await this.settle(id, { status: 'started', targetSessionId: candidate.id })
        return
      }
    }
  }

  /**
   * Records a start's answer. A failed write is logged and leaves the handoff `starting` or `start-unknown` with no start
   * on its way, which the next read or retry resolves by lookup.
   */
  private async settle(id: string, outcome: Outcome): Promise<void> {
    const targetPrivate = outcome.targetSessionId ? this.options.isPrivate(outcome.targetSessionId) : false
    try {
      const changed = await this.journal.change(`settle:${id}`, digest(outcome), draft => {
        const item = this.find(draft, id)
        if (item.status !== 'starting' && item.status !== 'start-unknown') return { value: undefined, changed: false }
        if (outcome.targetSessionId && draft.voidStarts.includes(sha256Hex(item.startRequestId)))
          return { value: undefined, changed: false }
        this.prune(draft, id)
        item.status = outcome.status
        if (outcome.targetSessionId) item.targetSessionId = outcome.targetSessionId
        item.targetPrivate ||= targetPrivate
        if (outcome.failure) item.failure = outcome.failure
        else delete item.failure
        if (outcome.status !== 'start-unknown') delete item.pending
        item.updatedAt = this.stamp()
        return { value: [item.sourceSessionId, ...(item.targetSessionId ? [item.targetSessionId] : [])] }
      })
      if (changed && outcome.targetSessionId && this.journal.read(state => !!state.handoffs.find(row => row.id === id)?.projectWork))
        await this.linkProjectWork(id)
      if (changed) this.options.changed(changed)
    } catch (error) {
      this.retryProjectWork()
      this.options.log(`交接 ${id} 的开始结果未能写入，读取时会重新查找：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** A start and a card live in different journals. Reconcile the saved answer, never replay execution. */
  async recoverProjectWork(): Promise<void> {
    if (!this.options.joinProjectWork || this.closed) return
    try {
      await this.journal.recover()
      const ids = this.journal.read(state =>
        state.handoffs.flatMap(h => (h.projectWork?.state === 'pending' && (h.targetSessionId || this.unresolved(h)) ? [h.id] : [])),
      )
      for (const id of ids) {
        if (this.closed) return
        await this.lookup(id)
        await this.linkProjectWork(id)
      }
    } catch {
      this.retryProjectWork()
    }
  }

  private retryProjectWork(): void {
    if (this.closed || this.workRetry || !this.options.joinProjectWork) return
    this.workRetry = setTimeout(() => {
      this.workRetry = undefined
      void this.recoverProjectWork()
    }, 5000)
    this.workRetry.unref()
  }

  private linkProjectWork(id: string) {
    const pending = this.joining.get(id)
    if (pending) return pending
    const task = this.linkOnce(id)
      .catch(() => {
        this.options.log('统筹派出的任务等待关联待办，将在本机重新核对。')
        this.retryProjectWork()
      })
      .finally(() => this.joining.delete(id))
    this.joining.set(id, task)
    return task
  }

  private async linkOnce(id: string) {
    const item = this.journal.read(state => state.handoffs.find(row => row.id === id))
    if (
      !item
      || !item.targetSessionId
      || !item.harnessId
      || !item.projectId
      || item.target.kind !== 'new-session'
      || item.projectWork?.state !== 'pending'
      || item.contentRemoved
      || !this.options.joinProjectWork
    )
      return
    const linked = await this.options.joinProjectWork({
      intent: item.projectWork,
      handoffId: id,
      projectId: item.projectId,
      sourceSessionId: item.sourceSessionId,
      sessionId: item.targetSessionId,
      requirements: item.requirements,
      harnessId: item.harnessId,
      worktree: !!item.target.worktree,
      private: item.targetPrivate,
    })
    await this.journal.change('project-item:' + id, digest([id, linked]), draft => {
      const row = draft.handoffs.find(h => h.id === id)
      if (row?.projectWork?.state !== 'pending') return { value: undefined, changed: false }
      row.projectWork.state = linked ? 'linked' : 'separate'
      return { value: undefined }
    })
    this.options.changed([item.sourceSessionId, item.targetSessionId])
  }

  /** A start with no answer and none on its way: one whose record or answer was not written, or from before a restart. */
  private unresolved(item: HandoffRecord): boolean {
    return (item.status === 'start-unknown' || item.status === 'starting') && !this.starting.has(item.id)
  }

  /** The sessions that exist now. A session gone, or whose driver is not mounted, reads as unreadable. */
  private async live(): Promise<ReadonlySet<string>> {
    return new Set((await this.options.listTasks().catch(() => [] as TaskSummary[])).map(task => task.id))
  }

  /** The record's mark or the live one: privacy never lapses, and a session that is not there is not readable. */
  private canRead(caller: DeviceCaller, session: string, recorded: boolean, live: ReadonlySet<string>): boolean {
    if (!live.has(session)) return false
    return !(recorded || this.options.isPrivate(session)) || this.options.dataScope(caller) === 'all'
  }

  private visibleView(caller: DeviceCaller, item: HandoffRecord, live: ReadonlySet<string>): Handoff {
    const value = this.view(caller, item, live)
    if (!value) throw notFound()
    return value
  }

  /** The handoff as this caller may read it: each side's fields only to a reader of that side. */
  private view(caller: DeviceCaller, item: HandoffRecord, live: ReadonlySet<string>): Handoff | undefined {
    const source = this.canRead(caller, item.sourceSessionId, item.sourcePrivate, live),
      targetReadable =
        item.targetSessionId !== undefined && this.canRead(caller, item.targetSessionId, item.targetPrivate || item.sourcePrivate, live),
      files = readsProjectFiles(this.options.dataScope(caller))
    // A device keeps its own ordinary receipt even if both sides are gone. A coordinator's ID has its own scope.
    if (item.coordinatorScope && (!files || (item.coordinatorScope === 'all' && this.options.dataScope(caller) !== 'all'))) return undefined
    if (!source && !targetReadable && item.deviceId !== caller.device.id) return undefined
    const evidence = (list: NonNullable<HandoffRecord['result']>['evidence']): HandoffEvidence[] =>
      list.map(entry => (targetReadable && (entry.kind !== 'file' || files) ? entry : { kind: 'withheld' as const }))
    return {
      id: item.id,
      requestId: item.requestId,
      sourceSessionId: item.sourceSessionId,
      target: item.target as HandoffTarget,
      ...(item.projectWork?.state === 'linked' && targetReadable ? { workItemId: item.projectWork.itemId } : {}),
      ...(item.targetSessionId ? { targetSessionId: item.targetSessionId } : {}),
      ...((source || targetReadable) && !item.contentRemoved && item.acceptance ? { acceptance: item.acceptance } : {}),
      ...(source && !item.contentRemoved
        ? {
            materials: item.materials as HandoffMaterial[],
            requirements: item.requirements,
            decisions: dispatchDecisions(item.projectWork, item.decisions),
          }
        : {}),
      returnScope: item.returnScope,
      ...(returnsItself(item) ? { autoReturn: true as const } : {}),
      ...(source && startedUnasked(item) ? { unasked: true as const } : {}),
      ...(source && startedDirect(item) ? { direct: true as const } : {}),
      locale: item.locale,
      status: item.status,
      ...(item.contentRemoved ? { contentRemoved: true as const } : {}),
      ...(item.failure ? { failure: item.failure } : {}),
      ...(targetReadable && item.deliveryDraft && !item.contentRemoved && (item.status === 'started' || item.status === 'returned')
        ? {
            deliveryDraft: {
              commitMessage: item.deliveryDraft.commitMessage,
              prTitle: item.deliveryDraft.prTitle,
              prBody: item.deliveryDraft.prBody,
              hash: item.deliveryDraft.hash,
              at: item.deliveryDraft.at,
            },
          }
        : {}),
      ...(item.result
        ? {
            result: {
              ...(targetReadable ? { summary: item.result.summary } : { summaryWithheld: true as const }),
              ...(targetReadable && !item.contentRemoved && item.result.byHost ? { byHost: true as const } : {}),
              evidence: evidence(item.result.evidence),
              at: item.result.at,
              requestId: item.result.requestId,
            },
          }
        : {}),
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    }
  }

  /**
   * Room by size, at every write that settles a handoff as well as at a new one: the oldest settled
   * handoffs go first, with their receipts. `keep`: the handoff this write is about, which stays whatever it becomes.
   */
  private prune(draft: State, keep?: string): void {
    // Measured once; each record removed takes about its own size with it.
    let size = Buffer.byteLength(JSON.stringify(draft))
    while (size > PRUNE_BYTES) {
      const oldest = draft.handoffs.findIndex(item => item.id !== keep && finished(item))
      if (oldest < 0) return
      const [gone] = draft.handoffs.splice(oldest, 1)
      size -= Buffer.byteLength(JSON.stringify(gone))
      // Keep the request receipt until its own retirement, so a retry cannot start the work again.
    }
  }

  private trimReceipts(draft: State): void {
    const keys = Object.keys(draft.receipts)
    for (const old of keys.slice(0, Math.max(0, keys.length - MAX_RECEIPTS))) delete draft.receipts[old]
  }

  private find(state: State, id: string): HandoffRecord {
    const found = state.handoffs.find(item => item.id === id)
    if (!found) throw notFound()
    return found
  }

  private stamp(): string {
    return new Date((this.options.now ?? Date.now)()).toISOString()
  }
}

function notFound(): AppError {
  return new AppError(404, 'handoff-not-found', '找不到这次交接。')
}
function conflict(): AppError {
  return new AppError(409, 'request-conflict', '同一个请求标识不能用于不同的交接。')
}
function stateError(item: Pick<HandoffRecord, 'status'> & { contentRemoved?: true }): AppError {
  if (item.contentRemoved) return new AppError(409, 'handoff-session-deleted', '交接的一个会话已删除。')
  switch (item.status) {
    case 'starting':
      return new AppError(409, 'handoff-starting', '目标会话正在开始，请稍后再试。')
    case 'start-unknown':
      return new AppError(409, 'handoff-start-unknown', '目标会话是否已开始还不确定，请先查询。')
    case 'start-failed':
      return new AppError(409, 'handoff-start-failed', '目标会话没有开始。')
    case 'returned':
      return new AppError(409, 'handoff-returned', '结果已经交回。')
    case 'withdrawn':
      return new AppError(409, 'handoff-withdrawn', '这次交接已撤回。')
    case 'closed':
      return new AppError(409, 'handoff-closed', '这次交接已关闭。')
    default:
      return new AppError(409, 'handoff-started', '目标会话已经开始。')
  }
}

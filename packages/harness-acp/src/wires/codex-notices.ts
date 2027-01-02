/**
 * What Codex says beside its answer: warnings, a model it moved the turn to, a hook that stopped something. Each is one
 * line of the conversation, said once in a turn.
 */
import { redactKnownSecrets } from '@latch-code/core/node-kit'
import { clip } from '../mapping.ts'
import { isRecord } from './process.ts'

export interface CodexNotice {
  severity: 'info' | 'warning'
  title: string
  description?: string
}

/** What is kept for the next turn, and what one turn may say. */
const HELD = 8
const PER_TURN = 20

const words = (value: unknown, limit: number) => (typeof value === 'string' ? clip(redactKnownSecrets(value.trim()), limit) : '')

/** A first line and what follows it. */
function lines(message: unknown, details?: unknown): Pick<CodexNotice, 'title' | 'description'> | undefined {
  const [title = '', ...rest] = words(message, 2_000).split('\n')
  if (!title.trim()) return undefined
  const description = [rest.join('\n').trim(), words(details, 2_000)].filter(Boolean).join('\n')
  return { title: clip(title.trim(), 300), ...(description ? { description: clip(description, 2_000) } : {}) }
}

/** What Codex reports that says nothing to a person, or that Latch reads where it asks for it. */
export const LEFT_OUT: ReadonlySet<string> = new Set([
  'account/login/completed',
  'account/updated',
  'app/list/updated',
  'configWarning',
  'deprecationNotice',
  'guardianWarning',
  'hook/completed',
  'hook/started',
  'item/fileChange/outputDelta',
  'item/fileChange/patchUpdated',
  'item/reasoning/summaryPartAdded',
  'mcpServer/oauthLogin/completed',
  'model/rerouted',
  'modelProvider/authRecoveryCompleted',
  'modelProvider/authRecoveryStarted',
  'project/changed',
  'rawResponse/completed',
  'rawResponseItem/completed',
  'remoteControl/status/changed',
  'thread/archived',
  'thread/attachment/updated',
  'thread/closed',
  'thread/compacted',
  'thread/deleted',
  'thread/environment/connected',
  'thread/environment/disconnected',
  'thread/prediction/updated',
  'thread/project/updated',
  'thread/queue/changed',
  'thread/readState/changed',
  'thread/section/changed',
  'thread/unarchived',
  'turn/diff/updated',
  'turn/moderationMetadata',
  'warning',
])

const HOOK_ENDED: Readonly<Record<string, string>> = { failed: '失败', blocked: '拦下了这一步' }

/** Undefined for a notification that is none of these, or that cannot be read. */
export function codexNotice(method: string, params: Record<string, unknown>): CodexNotice | undefined {
  switch (method) {
    case 'model/rerouted': {
      const from = words(params.fromModel, 100)
      const to = words(params.toModel, 100)
      return from && to ? { severity: 'info', title: `模型从 ${from} 换成了 ${to}` } : undefined
    }
    case 'warning':
    case 'guardianWarning': {
      const said = lines(params.message)
      return said && { severity: 'warning', ...said }
    }
    case 'configWarning': {
      const said = lines(params.summary, params.details)
      return said && { severity: 'warning', ...said }
    }
    case 'deprecationNotice': {
      // One that names the protocol's requests is about the client, which is Latch.
      if (typeof params.summary === 'string' && /`thread\/[a-z]/iu.test(params.summary)) return undefined
      const said = lines(params.summary, params.details)
      return said && { severity: 'warning', ...said }
    }
    case 'model/safetyBuffering/updated': {
      if (params.showBufferingUi !== true) return undefined
      const faster = words(params.fasterModel, 100)
      return { severity: 'info', title: '安全检查中，正文稍后显示', ...(faster ? { description: `可换用更快的模型：${faster}` } : {}) }
    }
    case 'autoApprovalReview/strictReviewRequired':
      return { severity: 'info', title: '自动审阅改为严格审阅' }
    case 'model/verification': {
      // The one kind Codex has (0.180): it slowed the answers down, and names its own programme as the way out.
      const kinds = Array.isArray(params.verifications) ? params.verifications : []
      if (!kinds.includes('trustedAccessForCyber')) return undefined
      return {
        severity: 'warning',
        title: '对话被标记为可能涉及网络安全风险，回复可能变慢',
        description: '可在 Codex 里申请 Trusted Access for Cyber',
      }
    }
    case 'hook/completed': {
      const run = isRecord(params.run) ? params.run : {}
      const ended = typeof run.status === 'string' && Object.hasOwn(HOOK_ENDED, run.status) ? HOOK_ENDED[run.status] : undefined
      if (!ended) return undefined
      const event = typeof run.eventName === 'string' && /^[A-Za-z]{1,40}$/u.test(run.eventName) ? ` ${run.eventName}` : ''
      const entries = Array.isArray(run.entries) ? run.entries.slice(0, 20).filter(isRecord) : []
      const said = entries
        .filter(entry => entry.kind !== 'context')
        .map(entry => words(entry.text, 500))
        .filter(Boolean)
        .join('\n')
      const description = said || words(run.statusMessage, 500)
      return { severity: 'warning', title: `钩子${event} ${ended}`, ...(description ? { description: clip(description, 2_000) } : {}) }
    }
  }
}

/** What the model typed into a running command, as one entry of its row; undefined for a write of nothing, which only waits. */
export function typedText(stdin: unknown): string | undefined {
  if (typeof stdin !== 'string' || !stdin) return undefined
  const text = redactKnownSecrets(stdin)
    .replace(/\r\n?/gu, '\n')
    .replace(/\n$/u, '')
    // Keys that print nothing, as a terminal echoes them: Ctrl-C is ^C.
    .replace(/[^\P{Cc}\n\t]/gu, key => (key < '\x80' ? `^${String.fromCharCode(key.charCodeAt(0) ^ 64)}` : ''))
  return `输入：${clip(text, 500) || '⏎'}`
}

/** What a hook told Codex to go on with (its `hookPrompt` item). */
export function hookPrompt(item: Record<string, unknown>): CodexNotice | undefined {
  const fragments = Array.isArray(item.fragments) ? item.fragments.slice(0, 20).filter(isRecord) : []
  const description = fragments
    .map(fragment => words(fragment.text, 2_000))
    .filter(Boolean)
    .join('\n')
  return description ? { severity: 'info', title: '钩子让它继续', description: clip(description, 2_000) } : undefined
}

export class CodexNotices {
  private running = false
  private readonly held: CodexNotice[] = []
  private readonly inTurn = new Set<string>()
  /** What it says while no turn runs is about how it started: once for the process, with the turn that follows. */
  private readonly outside = new Set<string>()

  constructor(private readonly say: (notice: CodexNotice) => void) {}

  /** `ofTurn`: its kind, for one about the running turn: said once however its words change, and never kept for another turn. */
  add(notice: CodexNotice, ofTurn?: string): void {
    if (ofTurn !== undefined && !this.running) return
    const key = ofTurn ?? JSON.stringify([notice.title, notice.description])
    if (this.outside.has(key)) return
    if (!this.running) {
      if (this.held.length >= HELD) return
      this.outside.add(key)
      this.held.push(notice)
      return
    }
    if (this.inTurn.has(key) || this.inTurn.size >= PER_TURN) return
    this.inTurn.add(key)
    this.say(notice)
  }

  turnBegan(): void {
    this.running = true
    this.inTurn.clear()
    for (const notice of this.held.splice(0)) this.say(notice)
  }

  turnEnded(): void {
    this.running = false
  }
}

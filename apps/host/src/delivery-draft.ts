// `draft_delivery`: an Agent writes the commit message and the pull request of a Code session it dispatched, and the
// Host keeps them on that handoff for the person. Nothing runs: only a person's press commits, pushes or opens the pull
// request, through the existing Git routes, with the text as it stands then.
import { z } from 'zod'
import { AppError } from '@latch-code/sdk'
import { containsSecret } from '@latch-code/protocol'
import { canonicalJson, sha256Hex } from '@latch-code/core/node-kit'
import { MESSAGE_LIMIT } from './git-delivery.ts'
import { BODY_LIMIT, TITLE_LIMIT, validTitle } from './git-pr.ts'

export const DRAFT_DELIVERY_TOOL = 'draft_delivery'
/** Drafts one run may save. */
export const DRAFTS_PER_RUN = 10

export const DRAFT_DELIVERY_DEFINITION = {
  name: DRAFT_DELIVERY_TOOL,
  title: '起草交付',
  description:
    "Save a draft of the commit message and the pull request for a Code session you dispatched with start_code_session; `session` is its ID, as the returned result or the pull request news names it. Nothing is committed, pushed or opened: the draft waits on that session's card in this chat, where the person can edit it and deliver it with one press. A new draft replaces the last one. `prTitle` is one line.",
  parameters: {
    type: 'object',
    properties: {
      session: { type: 'string', maxLength: 256, description: 'The ID of the Code session you dispatched.' },
      commitMessage: { type: 'string', description: 'The commit message: a subject line, then an optional body.' },
      prTitle: { type: 'string', maxLength: TITLE_LIMIT, description: 'The pull request title, one line.' },
      prBody: { type: 'string', description: 'The pull request description, in Markdown.' },
    },
    required: ['session', 'commitMessage', 'prTitle', 'prBody'],
    additionalProperties: false,
  },
} as const

const inputSchema = z.strictObject({
  session: z.string().min(1).max(256),
  commitMessage: z.string(),
  prTitle: z.string(),
  prBody: z.string(),
})

/** What the Host keeps: the three texts as the press will send them. */
interface DeliveryDraftText {
  commitMessage: string
  prTitle: string
  prBody: string
}

export interface DeliveryDraftRequest extends DeliveryDraftText {
  session: string
  /** SHA-256 of the canonical text, what the audit records instead of it. */
  hash: string
}

/** Line breaks and tabs stay; any other control character is refused. */
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u
const bytes = (value: string) => Buffer.byteLength(value, 'utf8')

const invalid = () =>
  new AppError(
    400,
    'delivery-draft-invalid',
    `draft_delivery 需要会话 ID、提交信息（不为空，最多 ${MESSAGE_LIMIT / 1024} KB）、PR 标题（一行，最多 ${TITLE_LIMIT} 个字符）与 PR 正文（最多 ${BODY_LIMIT / 1024} KB），不能含控制字符。`,
  )

/** The hash of a draft's text, as the record and the audit name it. */
function deliveryDraftHash(text: DeliveryDraftText): string {
  return sha256Hex(canonicalJson({ commitMessage: text.commitMessage, prTitle: text.prTitle, prBody: text.prBody }))
}

/**
 * The call's arguments, or a refusal: trimmed, within the limits the commit and create-PR routes take (in bytes, as
 * they count), no control characters but line breaks and tabs, and nothing shaped like a credential, since what is
 * drafted here is meant to become public.
 */
export function parseDeliveryDraft(args: unknown): DeliveryDraftRequest {
  const parsed = inputSchema.safeParse(args)
  if (!parsed.success) throw invalid()
  const commitMessage = parsed.data.commitMessage.trim()
  const prTitle = parsed.data.prTitle.trim()
  const prBody = parsed.data.prBody.trim()
  if (!commitMessage || bytes(commitMessage) > MESSAGE_LIMIT || bytes(prBody) > BODY_LIMIT || !validTitle(prTitle)) throw invalid()
  if ([commitMessage, prBody].some(text => CONTROL.test(text))) throw invalid()
  if ([commitMessage, prTitle, prBody].some(containsSecret))
    throw new AppError(400, 'delivery-draft-secret', '草稿看起来含有密钥，没有保存。')
  const text = { commitMessage, prTitle, prBody }
  return { session: parsed.data.session, ...text, hash: deliveryDraftHash(text) }
}

/** The one refusal for a session that is unknown, another Agent's, or whose handoff is closed: it says none of which. */
export function draftSessionRefused(): AppError {
  return new AppError(404, 'delivery-draft-session', '没有找到你派出的这个代码会话，没有保存草稿。')
}

/** What the tool tells the model: saved, waiting for the person; never that anything shipped. */
export function draftSavedText(session: string): string {
  return `Draft saved for Code session ${session}. Nothing was committed, pushed or opened: it waits on that session's card in this chat until the person edits it or delivers it with one press.`
}

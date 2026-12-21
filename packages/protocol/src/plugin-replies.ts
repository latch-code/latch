/** Display data from the connector. Authority and routing always come from the original binding. */
export interface PluginChatMessage {
  kind: 'private' | 'group'
  title?: string
  sender?: string
  body: string
  truncated?: true
}

export type PluginReplyFormat = 'text' | 'markdown'

export interface PartialPluginReplyFence {
  /**
   * `outside`: no valid opening `latch-reply` fence yet (internal assistant prose stays in Latch).
   * `streaming`: an opening `latch-reply` fence is open and its visible body can stream.
   * `complete`: the outer `latch-reply` fence is cleanly closed with a valid body.
   */
  state: 'outside' | 'streaming' | 'complete'
  body?: string
}

/** Extract the complete final reply. A longer outer fence can contain shorter code blocks. */
export function parsePluginReplyFence(answer: string): string | undefined {
  const envelope = /^(`{3,})latch-reply\r?\n([\s\S]+?)\r?\n\1$/u.exec(answer.trim())
  if (!envelope) return undefined
  const outer = envelope[1]!.length
  const body = envelope[2]!.trim().replace(/\r\n/gu, '\n')
  let codeFence: string | undefined
  for (const marker of body.matchAll(/^ {0,3}(`{3,}|~{3,})(.*)$/gmu)) {
    const run = marker[1]!
    if (run.startsWith('`') && run.length >= outer) return undefined
    const suffix = marker[2]!
    if (codeFence) {
      if (run.startsWith(codeFence) && /^[ \t]*$/u.test(suffix)) codeFence = undefined
    } else if (run.startsWith('~') || !suffix.includes('`')) codeFence = run
  }
  return body && !codeFence ? body : undefined
}

/**
 * Inspect an in-progress or completed answer for an opening `latch-reply` fence. Ordinary prose outside the fence
 * always reports `'outside'` so internal reasoning never streams externally.
 */
export function parsePartialPluginReplyFence(answer: string): PartialPluginReplyFence {
  const complete = parsePluginReplyFence(answer)
  if (complete !== undefined) return { state: 'complete', body: complete }
  const opening = /^(`{3,})latch-reply\r?\n([\s\S]*)$/u.exec(answer.replace(/^\s+/u, ''))
  if (!opening) return { state: 'outside' }
  const outer = opening[1]!.length
  const lines = opening[2]!.replace(/\r\n/gu, '\n').split('\n')
  let codeFence: string | undefined
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!
    const last = index === lines.length - 1
    // While streaming, hide an incomplete closing-fence prefix on the trailing line so raw backticks do not flicker.
    if (last && !codeFence && /^`{1,}$/u.test(line) && line.length <= outer) {
      lines.pop()
      break
    }
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line)
    if (!marker) continue
    const run = marker[1]!
    const suffix = marker[2]!
    if (run.startsWith('`') && run.length >= outer) return { state: 'outside' }
    if (codeFence) {
      if (run.startsWith(codeFence) && /^[ \t]*$/u.test(suffix)) codeFence = undefined
    } else if (run.startsWith('~') || !suffix.includes('`')) codeFence = run
  }
  const body = lines.join('\n').trim()
  return body ? { state: 'streaming', body } : { state: 'outside' }
}

/** The private view of a reply to one original plugin message. Routing data stays with the Host. */
export interface PluginReplyView {
  id: string
  pluginId: string
  sessionId: string
  turnRequestId: string
  account: string
  destination: string
  message: string
  chat?: PluginChatMessage
  expiresAt: string
  revision: number
  status: 'available' | 'draft' | 'sending' | 'unknown' | 'sent' | 'unavailable' | 'rejected' | 'expired'
  text?: string
  receipt?: string
  /** Content format confirmed by the sending connector. Older receipts omit it. */
  format?: PluginReplyFormat
  /** This delivery was claimed under the conversation grant. */
  automatic?: true
  /** Current setting for future messages. An existing draft still needs its own decision. */
  policy?: { mode: 'review' | 'direct'; revision: number; audience: 'private' | 'group-mention' }
  /**
   * Present when this event named a verified sender and its connector can show an Agent's question in the conversation.
   * `granted`: this person may answer such questions there for the owner, for messages that arrive from now on.
   */
  decider?: { name?: string; granted: boolean; revision: number }
  /** Choices made in the original conversation during this turn, oldest first. `by` is that person's masked name. */
  decided?: { at: string; choice: string; by?: string }[]
}

/** A whole topic can be listed inside a native content window without reading every private draft. */
export type PluginReplySummary = Pick<
  PluginReplyView,
  'id' | 'sessionId' | 'turnRequestId' | 'destination' | 'expiresAt' | 'revision' | 'status' | 'automatic'
> & { pluginId?: string }

/** A private inbox row, read on demand. Message previews never travel in a general snapshot. */
export interface LarkConversationPreview {
  sessionId: string
  /** Opaque display group within the receiving Agent. Never a delivery target or an authorization. */
  conversationId?: string
  /** Includes uncertain deliveries from earlier turns of this topic. Omitted when none. */
  unknownCount?: number
  kind?: PluginChatMessage['kind']
  title?: string
  sender?: string
  preview: string
  outgoing: boolean
  status: PluginReplyView['status']
}

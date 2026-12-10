/** Display data from the connector. Authority and routing always come from the original binding. */
export interface PluginChatMessage {
  kind: 'private' | 'group'
  title?: string
  sender?: string
  body: string
  truncated?: true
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
  /** This delivery was claimed under the conversation grant. */
  automatic?: true
  /** Current setting for future messages. An existing draft still needs its own decision. */
  policy?: { mode: 'review' | 'direct'; revision: number; audience: 'private' | 'group-mention' }
}

/** A whole topic can be listed inside a native content window without reading every private draft. */
export type PluginReplySummary = Pick<
  PluginReplyView,
  'id' | 'sessionId' | 'turnRequestId' | 'destination' | 'expiresAt' | 'revision' | 'status' | 'automatic'
> & { pluginId?: string }

/** A private inbox row, read on demand. Message previews never travel in a general snapshot. */
export interface LarkConversationPreview {
  sessionId: string
  kind?: PluginChatMessage['kind']
  title?: string
  sender?: string
  preview: string
  outgoing: boolean
  status: PluginReplyView['status']
}
